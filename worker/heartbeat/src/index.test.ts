import { describe, it, expect } from 'vitest';
// @ts-expect-error VPS 单文件 worker，仓库没开 allowJs
import heartbeat from './index.js';

const call = (path: string, env: Record<string, any> = {}, headers: Record<string, string> = {}, init: RequestInit = {}) =>
  heartbeat.fetch(
    new Request(`https://hb.test${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } }),
    env,
    { waitUntil: () => {} },
  );

describe('heartbeat 鉴权 fail-closed', () => {
  it('未配置 AMSG_CLIENT_TOKEN 且无显式开关 → 503 + hint，不碰 DB', async () => {
    const res = await call('/ping', {}, {}, { method: 'POST', body: '{}' });
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).hint).toContain('HEARTBEAT_ALLOW_ANONYMOUS');
  });

  it('只有显式 HEARTBEAT_ALLOW_ANONYMOUS=true 才放行匿名', async () => {
    expect((await call('/nope', { HEARTBEAT_ALLOW_ANONYMOUS: 'true' })).status).toBe(404);
    expect((await call('/nope', { HEARTBEAT_ALLOW_ANONYMOUS: 'yes' })).status).toBe(503);
  });

  it('配置了 token：缺/错凭据 403，正确凭据放行到路由', async () => {
    const env = { AMSG_CLIENT_TOKEN: 'hb-secret' };
    expect((await call('/nope', env)).status).toBe(403);
    expect((await call('/nope', env, { 'x-client-token': 'bad' })).status).toBe(403);
    expect((await call('/nope', env, { 'x-client-token': 'hb-secret' })).status).toBe(404);
    expect((await call('/nope', env, { authorization: 'Bearer hb-secret' })).status).toBe(404);
  });

  it('/health 仍免鉴权', async () => {
    const res = await call('/health', {});
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).service).toBe('heartbeat');
  });
});
