import { describe, it, expect } from 'vitest';
import worker from './index';

const req = (path: string, method = 'GET', headers: Record<string, string> = {}) =>
  new Request(`https://pp.test${path}`, { method, headers });

const call = (path: string, env: any = {}, method = 'GET', headers: Record<string, string> = {}) =>
  (worker as any).fetch(req(path, method, headers), env, { waitUntil: () => {} } as any);

describe('proactive-push 鉴权 fail-closed', () => {
  it('未配置 CLIENT_TOKEN 且无显式开关 → 503 + hint', async () => {
    const res = await call('/subscribe', {}, 'POST', { 'content-type': 'application/json' });
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).hint).toContain('PROACTIVE_PUSH_ALLOW_ANONYMOUS');
  });

  it('只有显式 PROACTIVE_PUSH_ALLOW_ANONYMOUS=true 才放行匿名', async () => {
    expect((await call('/nope', { PROACTIVE_PUSH_ALLOW_ANONYMOUS: 'true' })).status).toBe(404);
    expect((await call('/nope', { PROACTIVE_PUSH_ALLOW_ANONYMOUS: '1' })).status).toBe(503);
  });

  it('配置了 CLIENT_TOKEN：缺/错凭据 401，正确凭据放行到路由', async () => {
    const env = { CLIENT_TOKEN: 'pp-secret' };
    expect((await call('/nope', env)).status).toBe(401);
    expect((await call('/nope', env, 'GET', { 'X-Client-Token': 'bad' })).status).toBe(401);
    expect((await call('/nope', env, 'GET', { 'X-Client-Token': 'pp-secret' })).status).toBe(404);
  });

  it('/health 与 /vapid-public-key 仍免鉴权', async () => {
    expect((await call('/health', {})).status).toBe(200);
    expect((await call('/vapid-public-key', { VAPID_PUBLIC_KEY: 'pk' })).status).toBe(200);
  });
});
