/**
 * 隔离 preview 图片仓：dbPromise 打开失败（blocked/error）后必须清空缓存，
 * 后续读写重新尝试打开，不能一次失败让整个会话图片读写报废。
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import { makeIndexedDbImagePort } from './imageBlobs';

const realIndexedDb = (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB;

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('makeIndexedDbImagePort dbPromise 失败重试', () => {
    it('首次 open 失败后缓存清空，下一次保存/读取可重新打开成功', async () => {
        expect(realIndexedDb).toBeTruthy();
        let openCalls = 0;
        vi.stubGlobal('indexedDB', {
            open(name: string, version?: number) {
                openCalls += 1;
                if (openCalls === 1) {
                    const req: { error?: unknown; onerror?: () => void } = {
                        error: new Error('blocked'),
                    };
                    queueMicrotask(() => req.onerror?.());
                    return req;
                }
                return realIndexedDb!.open(name, version);
            },
        });
        const port = makeIndexedDbImagePort(`preview-blobs-retry-${Date.now()}`);
        const file = new File(['png-bytes'], 'a.png', { type: 'image/png' });

        await expect(port.saveImage(file)).rejects.toThrow();
        expect(openCalls).toBe(1);

        const ref = await port.saveImage(file);
        expect(ref).toMatch(/^localimg:/);
        expect(openCalls).toBe(2);

        const loaded = await port.loadImage(ref);
        expect(loaded).toBeInstanceOf(Blob);
        expect(await loaded!.text()).toBe('png-bytes');
        expect(openCalls).toBe(2);
    });
});
