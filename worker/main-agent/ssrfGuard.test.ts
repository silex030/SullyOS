/**
 * main-agent 的 SSRF 守卫（/v1/models、/v1/mcp-relay）：
 *  - IPv4 映射 IPv6 / 未压缩 IPv6 回环 / 尾部点 localhost 等绕过形态被拒
 *  - 上游重定向改为 redirect:'manual' 逐跳校验，302 回内网不跟随
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
// @ts-expect-error VPS 单文件 worker，仓库没开 allowJs
import mainAgent from './src/index.js';

const TOKEN = 'tok';
const env = { AMSG_CLIENT_TOKEN: TOKEN };

const stubFetch = (handler?: (url: string, init: any) => Response | Promise<Response>) => {
  const calls: Array<{ url: string; init: any }> = [];
  const fake = vi.fn(async (input: any, init: any = {}) => {
    calls.push({ url: String(input), init });
    if (handler) return handler(String(input), init);
    return new Response('{"data":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fake);
  return calls;
};

const call = (path: string) =>
  mainAgent.fetch(
    new Request(`http://127.0.0.1:8830${path}`, { method: 'GET', headers: { 'x-client-token': TOKEN } }),
    env,
  );

afterEach(() => vi.unstubAllGlobals());

describe('main-agent SSRF 守卫', () => {
  it('坏 target（IPv6 映射回环/未压缩回环/localhost.）→ 400 且不触网', async () => {
    const calls = stubFetch();
    for (const bad of [
      'http://[::ffff:127.0.0.1]:8080/v1/models',
      'http://[::ffff:7f00:1]/v1/models',
      'http://[0:0:0:0:0:0:0:1]/v1/models',
      'http://localhost.:8080/v1/models',
      'http://foo.internal./x',
      'http://[fe80::1]/x',
      'file:///etc/passwd',
    ]) {
      const res = await call(`/v1/models?target=${encodeURIComponent(bad)}`);
      expect(res.status, bad).toBe(400);
      const mcp = await call(`/v1/mcp-relay?target=${encodeURIComponent(bad)}`);
      expect(mcp.status, bad).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it('公网 target → 放行并转发；且请求带 redirect:manual 与超时 signal', async () => {
    const calls = stubFetch();
    const res = await call(`/v1/models?target=${encodeURIComponent('https://api.example.com/v1/models')}`);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.redirect).toBe('manual');
    expect(calls[0].init.signal).toBeTruthy();
  });

  it('上游 302 指向内网 → 拒绝，不跟随', async () => {
    const calls = stubFetch((url) => {
      if (calls.length === 1 || url.includes('api.example.com')) {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9000/admin' } });
      }
      return new Response('{"secret":true}', { status: 200 });
    });
    const res = await call(`/v1/models?target=${encodeURIComponent('https://api.example.com/v1/models')}`);
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error).toBe('upstream_redirect_blocked');
    expect(calls).toHaveLength(1);
    expect(calls[0].init.redirect).toBe('manual');
  });

  it('上游 302 指向另一公网地址 → 逐跳校验后跟随一次', async () => {
    const calls = stubFetch((url) => {
      if (calls.length === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://other.example.com/models' } });
      }
      return new Response('{"data":[1]}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const res = await call(`/v1/models?target=${encodeURIComponent('https://api.example.com/v1/models')}`);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe('https://other.example.com/models');
    expect(calls[1].init.redirect).toBe('manual');
  });
});
