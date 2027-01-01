/**
 * 中心 worker 的 /netease 中转边缘缓存分桶：
 * 带 cookie 的请求按 cookie 哈希分桶，不同账号不能共用同一条缓存。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
// @ts-expect-error 中心 worker 是纯 JS 单文件
import worker from './index.js';

const stubUpstream = (status = 200, body = '{"code":200,"lrc":{"lyric":"x"}}') => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  }));
  return calls;
};

const stubCaches = () => {
  const store = new Map<string, Response>();
  vi.stubGlobal('caches', {
    default: {
      match: vi.fn(async (req: Request) => store.get(req.url)),
      put: vi.fn(async (req: Request, res: Response) => { store.set(req.url, res); }),
    },
  });
  return store;
};

const callNetease = (action: string, body: any, cookie = '') => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookie) headers['X-Netease-Cookie'] = cookie;
  return worker.fetch(
    new Request(`https://proxy.test/netease/${action}`, { method: 'POST', headers, body: JSON.stringify(body) }),
    {},
    { waitUntil: () => {} },
  );
};

afterEach(() => vi.unstubAllGlobals());

describe('/netease 缓存按 cookie 哈希分桶', () => {
  it('不同账号同一首歌词互不串缓存，明文 cookie 不进 key', async () => {
    const store = stubCaches();
    stubUpstream();
    const cookieA = 'MUSIC_U=AAAA; __csrf=1';
    const cookieB = 'MUSIC_U=BBBB; __csrf=2';

    const r1 = await callNetease('lyric', { id: '1' }, cookieA);
    const r2 = await callNetease('lyric', { id: '1' }, cookieB);
    expect(r1.headers.get('X-Sully-Cache')).toBe('MISS');
    expect(r2.headers.get('X-Sully-Cache')).toBe('MISS');
    const r3 = await callNetease('lyric', { id: '1' }, cookieA);
    expect(r3.headers.get('X-Sully-Cache')).toBe('HIT');

    const keys = [...store.keys()];
    expect(keys.length).toBeGreaterThanOrEqual(2);
    for (const k of keys) {
      expect(k).not.toContain('MUSIC_U=AAAA');
      expect(k).not.toContain('MUSIC_U=BBBB');
    }
  });
});
