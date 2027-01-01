/**
 * MCP CORS 代理（worker/mcp-proxy/worker.js）。
 *
 * 锁住：
 *   - 未配置 PROXY_KEY → 401 fail-closed，上游不发
 *   - PROXY_KEY 对不上 → 403，上游不发
 *   - 内网/本机/非 http(s) 目标 → 400，上游不发（SSRF 收敛）
 *   - OPTIONS 净化回显任意合法请求头（非法字符/超长丢弃）
 *   - X-MCP-Forward-Headers 自定义透传头封顶（数量/长度）
 *   - 公网 target → 透传 method/headers/body
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
// @ts-expect-error mcp 代理 worker 是纯 JS，仓库没开 allowJs
import worker from './worker.js';

const stubUpstream = (status = 200, body = '{"ok":true}') => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fake = vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fake);
    return calls;
};

const ENV = { PROXY_KEY: 'k' };

const callProxy = (
    target: string | null,
    env: Record<string, string> = ENV,
    init: RequestInit = {},
    proxyKey = 'k',
) => {
    const url = target === null
        ? 'https://mcp-proxy.test/'
        : `https://mcp-proxy.test/?target=${encodeURIComponent(target)}`;
    const headers = new Headers(init.headers);
    if (proxyKey !== '') headers.set('X-Proxy-Key', proxyKey);
    return worker.fetch(new Request(url, { ...init, headers }), env, { waitUntil: () => {} });
};

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('mcp-proxy worker', () => {
    it('公网 target → 透传 method/headers/body', async () => {
        const calls = stubUpstream();
        const res = await callProxy('https://mcp.example.com/mcp', ENV, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 's1' },
            body: '{"jsonrpc":"2.0"}',
        });
        expect(res.status).toBe(200);
        expect(calls).toHaveLength(1);
        expect(new Headers(calls[0].init.headers).get('Mcp-Session-Id')).toBe('s1');
    });

    it('未配置 PROXY_KEY → 401 fail-closed，上游不发', async () => {
        const calls = stubUpstream();
        const res = await callProxy('https://mcp.example.com/mcp', {}, {}, '');
        expect(res.status).toBe(401);
        expect(calls).toHaveLength(0);
    });

    it('PROXY_KEY 对不上 → 403，上游不发', async () => {
        const calls = stubUpstream();
        const res = await callProxy('https://mcp.example.com/mcp', ENV, {}, 'wrong');
        expect(res.status).toBe(403);
        expect(calls).toHaveLength(0);
    });

    it('内网/非 http(s) 目标 → 400，上游不发', async () => {
        const calls = stubUpstream();
        for (const bad of [
            'http://localhost:3000/mcp',
            'http://127.0.0.1/mcp',
            'http://192.168.0.1/mcp',
            'ftp://mcp.example.com/x',
        ]) {
            const res = await callProxy(bad);
            expect(res.status, bad).toBe(400);
        }
        expect(calls).toHaveLength(0);
    });

    it('IPv6 映射回环 / 未压缩 IPv6 回环 / 尾部点 localhost 同样被拒', async () => {
        const calls = stubUpstream();
        for (const bad of [
            'http://[::ffff:127.0.0.1]/mcp',
            'http://[::ffff:7f00:1]/mcp',
            'http://[0:0:0:0:0:0:0:1]/mcp',
            'http://localhost./mcp',
            'http://[fe80::1]/mcp',
        ]) {
            const res = await callProxy(bad);
            expect(res.status, bad).toBe(400);
        }
        expect(calls).toHaveLength(0);
    });

    it('上游 302 指向内网 → 400，不跟随重定向', async () => {
        const calls: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (url: any, init: any) => {
            calls.push(String(url));
            expect(init.redirect).toBe('manual');
            return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9000/secret' } });
        }));
        const res = await callProxy('https://mcp.example.com/mcp');
        expect(res.status).toBe(400);
        expect(calls).toHaveLength(1);
    });

    it('上游 302 指向公网 → 校验后跟随一次', async () => {
        const calls: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (url: any, init: any) => {
            calls.push(String(url));
            expect(init.redirect).toBe('manual');
            if (calls.length === 1) {
                return new Response(null, { status: 302, headers: { location: 'https://other.example.com/mcp' } });
            }
            return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }));
        const res = await callProxy('https://mcp.example.com/mcp');
        expect(res.status).toBe(200);
        expect(calls).toEqual(['https://mcp.example.com/mcp', 'https://other.example.com/mcp']);
    });

    it('OPTIONS 回显任意合法请求头，非法头被丢弃', async () => {
        stubUpstream();
        const res = await worker.fetch(new Request('https://mcp-proxy.test/', {
            method: 'OPTIONS',
            headers: { 'access-control-request-headers': 'X-New-Feature, bad header!' },
        }), ENV, { waitUntil: () => {} });
        expect(res.status).toBe(204);
        const echoed = res.headers.get('Access-Control-Allow-Headers') || '';
        expect(echoed).toContain('X-New-Feature');
        expect(echoed).toContain('Authorization');
        expect(echoed).not.toContain('bad header!');
    });

    it('自定义透传头封顶：超量/超长被丢弃，合法直通头不受影响', async () => {
        const calls = stubUpstream();
        const many = Array.from({ length: 12 }, (_, i) => `X-Custom-${i}`).join(',');
        const res = await callProxy('https://mcp.example.com/mcp', ENV, {
            method: 'POST',
            headers: { 'X-MCP-Forward-Headers': many, 'X-Custom-0': 'v', Authorization: 'Bearer t' },
        });
        expect(res.status).toBe(200);
        const sent = new Headers(calls[0].init.headers);
        expect(sent.get('Authorization')).toBe('Bearer t');
        // 前 8 个放行，第 9 个起丢弃
        expect(sent.get('X-Custom-0')).toBe('v');
        expect(sent.get('X-Custom-11')).toBeNull();
    });
});
