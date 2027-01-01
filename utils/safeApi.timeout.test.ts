import { describe, it, expect, vi, afterEach } from 'vitest';
import { safeFetchJson } from './safeApi';

// 锁住「超时覆盖到响应体读完 + 流式空闲 watchdog」：
//  - 非流式：响应头秒回但正文挂死时，timeoutMs 仍在生效（之前拿到头就 clearTimeout → 永久 await）
//  - 流式：没有终止事件也没有断开的连接不会无限等（空闲超时中止 + cancel）
//  - 流式：只要还在持续吐数据就不会被 idleTimeoutMs 误杀

const neverEndingBody = () => new ReadableStream<Uint8Array>({
    start() { /* 永不入队、永不 close */ },
});

afterEach(() => vi.restoreAllMocks());

describe('safeFetchJson 超时覆盖响应体', () => {
    it('非流式：响应头已到但正文永不结束 → 按 timeoutMs 拒绝并抛 TimeoutError', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(neverEndingBody(), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })));
        const startedAt = Date.now();
        await expect(
            safeFetchJson('https://api.test/v1/chat/completions', { method: 'POST', body: '{}' }, 0, 80),
        ).rejects.toMatchObject({ name: 'TimeoutError' });
        expect(Date.now() - startedAt).toBeLessThan(2000);
    });

    it('非流式：正文正常读完时 timeoutMs 不误杀，且之后不会再触发', async () => {
        const json = { choices: [{ message: { role: 'assistant', content: '正常回复' }, finish_reason: 'stop' }] };
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(json), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })));
        const data = await safeFetchJson('https://api.test/v1/chat/completions', { method: 'POST', body: '{}' }, 0, 200);
        expect(data.choices[0].message.content).toBe('正常回复');
    });
});

describe('safeFetchJson 流式空闲超时', () => {
    it('流式长时间没有新数据 → 空闲超时中止并取消连接，抛 TimeoutError', async () => {
        const cancelled = vi.fn();
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"开始"}}]}\n\n'));
                // 之后不再有任何数据，也不 close，也没有 [DONE]/finish_reason
            },
            cancel() { cancelled(); },
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
        })));
        const deltas: string[] = [];
        await expect(
            safeFetchJson('https://api.test/v1/chat/completions', { method: 'POST', body: '{"stream":true}' }, 0, 0, undefined, {
                idleTimeoutMs: 80,
                onDelta: (delta) => { deltas.push(delta); },
            }),
        ).rejects.toMatchObject({ name: 'TimeoutError' });
        expect(deltas).toEqual(['开始']);
        expect(cancelled).toHaveBeenCalled();
    });

    it('持续有新数据的正常长生成不被空闲超时误杀', async () => {
        const enc = new TextEncoder();
        const chunks = ['a', 'b', 'c', 'd', 'e'];
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                let i = 0;
                const timer = setInterval(() => {
                    if (i < chunks.length) {
                        controller.enqueue(enc.encode(`data: {"choices":[{"delta":{"content":"${chunks[i++]}"}}]}\n\n`));
                        return;
                    }
                    clearInterval(timer);
                    controller.enqueue(enc.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
                    controller.enqueue(enc.encode('data: [DONE]\n\n'));
                    controller.close();
                }, 25);
            },
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
        })));
        // 总耗时约 150ms，远大于 idleTimeoutMs=70ms；但每段都有数据 → 不应超时。
        const data = await safeFetchJson('https://api.test/v1/chat/completions', { method: 'POST', body: '{"stream":true}' }, 0, 0, undefined, {
            idleTimeoutMs: 70,
            onDelta: () => {},
        });
        expect(data.choices[0].message.content).toBe('abcde');
        expect(data.choices[0].finish_reason).toBe('stop');
    });

    it('外部 signal abort 时立即取消流读取并抛 AbortError', async () => {
        const cancelled = vi.fn();
        const stream = new ReadableStream<Uint8Array>({
            start() { /* 永不产出 */ },
            cancel() { cancelled(); },
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
        })));
        const controller = new AbortController();
        const promise = safeFetchJson('https://api.test/v1/chat/completions', {
            method: 'POST',
            body: '{"stream":true}',
            signal: controller.signal,
        }, 0, 0, undefined, { idleTimeoutMs: 5000, onDelta: () => {} });
        setTimeout(() => controller.abort(), 30);
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
        expect(cancelled).toHaveBeenCalled();
    });
});
