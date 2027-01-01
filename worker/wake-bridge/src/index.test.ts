import { describe, it, expect, vi, afterEach } from 'vitest';
// @ts-expect-error VPS 单文件 worker，仓库没开 allowJs
import wakeBridge from './index.js';

const stubFetch = (status = 200, body = '{"ok":true}') => {
  const calls: Array<{ url: string; init: any }> = [];
  const fake = vi.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fake);
  return calls;
};

const post = (path: string, body: unknown, env: Record<string, string> = {}, headers: Record<string, string> = {}) =>
  wakeBridge.fetch(
    new Request(`https://bridge.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
    env,
    { waitUntil: () => {} },
  );

afterEach(() => vi.unstubAllGlobals());

describe('wake-bridge 鉴权 fail-closed', () => {
  it('未配置 WAKE_BRIDGE_TOKEN 且无显式开关 → 503，不转发', async () => {
    const calls = stubFetch();
    const res = await post('/wake', { message: 'hi' }, {});
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).hint).toContain('WAKE_BRIDGE_ALLOW_ANONYMOUS');
    expect(calls).toHaveLength(0);
  });

  it('只有显式 WAKE_BRIDGE_ALLOW_ANONYMOUS=true 才放行匿名', async () => {
    const calls = stubFetch();
    const ok = await post('/wake', { message: 'hi' }, { WAKE_BRIDGE_ALLOW_ANONYMOUS: 'true' });
    expect(ok.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect((await post('/wake', { message: 'hi' }, { WAKE_BRIDGE_ALLOW_ANONYMOUS: '1' })).status).toBe(503);
  });

  it('配置了 token：缺/错凭据 403，正确 X-Wake-Token / Bearer 放行', async () => {
    stubFetch();
    const env = { WAKE_BRIDGE_TOKEN: 'wake-secret' };
    expect((await post('/wake', { message: 'x' }, env)).status).toBe(403);
    expect((await post('/wake', { message: 'x' }, env, { 'x-wake-token': 'nope' })).status).toBe(403);
    expect((await post('/wake', { message: 'x' }, env, { 'x-wake-token': 'wake-secret' })).status).toBe(200);
    expect((await post('/wake', { message: 'x' }, env, { authorization: 'Bearer wake-secret' })).status).toBe(200);
  });
});

describe('wake-bridge /relay 路径白名单', () => {
  const env = {
    WAKE_BRIDGE_TOKEN: 'wake-secret',
    AMSG_CLIENT_TOKEN: 'internal-token',
    INSTANT_PUSH_URL: 'http://127.0.0.1:8831',
    PROACTIVE_PUSH_URL: 'http://127.0.0.1:8833',
  };
  const auth = { 'x-wake-token': 'wake-secret' };

  it('白名单之外的 path 一律 400 且不转发（不能借道拿内部令牌打任意路径）', async () => {
    const calls = stubFetch();
    for (const bad of [
      { to: 'instant-push', path: '/health' },
      { to: 'instant-push', path: '/debug' },
      { to: 'proactive-push', path: '/vapid-public-key' },
      { to: 'instant-push', path: '//evil.example.com/x' },
      { to: 'instant-push', path: '/instant-chat/../health' },
      { to: 'instant-push', path: '/blob/abc' },
    ]) {
      const res = await post('/relay', bad, env, auth);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it('白名单路径转发并附带内部 X-Client-Token', async () => {
    const calls = stubFetch();
    const res = await post('/relay', {
      to: 'instant-push',
      path: '/instant-chat',
      payload: { hello: 'world' },
    }, env, auth);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:8831/instant-chat');
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get('x-client-token')).toBe('internal-token');
    expect(calls[0].init.redirect).toBeUndefined();
    expect(calls[0].init.signal).toBeTruthy();

    const res2 = await post('/relay', {
      to: 'proactive-push',
      path: '/status?endpoint=e1',
      payload: {},
    }, env, auth);
    expect(res2.status).toBe(200);
    expect(calls[1].url).toBe('http://127.0.0.1:8833/status?endpoint=e1');
    expect(new Headers(calls[1].init.headers).get('x-client-token')).toBe('internal-token');
  });

  it('未配置 AMSG_CLIENT_TOKEN 时不附带该头', async () => {
    const calls = stubFetch();
    await post('/relay', { to: 'instant-push', path: '/instant-chat', payload: {} }, {
      ...env,
      AMSG_CLIENT_TOKEN: '',
    }, auth);
    expect(new Headers(calls[0].init.headers).get('x-client-token')).toBeNull();
  });
});
