/**
 * 中心 worker SSRF 守卫 / 日志脱敏 / body 上限 / cookie 分桶哈希。
 * 覆盖审计里的绕过形态：IPv4 映射 IPv6、未压缩 IPv6 回环/私网、尾部点 localhost.。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
// @ts-expect-error 中心 worker 是纯 JS 单文件
import worker, { __ssrfTest } from './index.js';

const { isUnsafeFetchTarget, isUnsafePublicHost, redactUrlForLog, readBytesCapped, cookieBucketHash, buildCacheKey, downloadXhsImage } = __ssrfTest;

afterEach(() => vi.unstubAllGlobals());

describe('isUnsafeFetchTarget / isUnsafePublicHost', () => {
  it('拒绝 IPv6 映射 IPv4 回环/私网与未压缩 IPv6 回环/私网', () => {
    for (const bad of [
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://[0:0:0:0:0:0:0:1]/',
      'http://[::1]/',
      'http://[::]/',
      'http://[::ffff:a9fe:a9fe]/', // 169.254.169.254
      'http://[::ffff:192.168.1.1]/',
      'http://[fe80::1]/',
      'http://[fd00::1]/',
      'http://[0:0:0:0:0:0:0:1]:8080/',
    ]) {
      expect(isUnsafeFetchTarget(new URL(bad)), bad).toBe(true);
    }
  });

  it('尾部点内网域名同样拒绝', () => {
    for (const bad of ['http://localhost./', 'http://foo.local./', 'http://a.internal./', 'http://127.0.0.1./']) {
      expect(isUnsafeFetchTarget(new URL(bad)), bad).toBe(true);
    }
    expect(isUnsafePublicHost('LOCALHOST.')).toBe(true);
    expect(isUnsafePublicHost('foo.local')).toBe(true);
  });

  it('公网 http(s) 地址放行（含公网 IPv4 映射 IPv6）', () => {
    for (const ok of [
      'https://www.xiaohongshu.com/explore',
      'https://api.example.com/v1',
      'http://8.8.8.8/',
      'http://[::ffff:8.8.8.8]/',
      'https://[2606:4700:4700::1111]/',
    ]) {
      expect(isUnsafeFetchTarget(new URL(ok)), ok).toBe(false);
    }
    expect(isUnsafeFetchTarget(new URL('ftp://example.com/'))).toBe(true);
  });

  it('/fetch-webpage 对 IPv6 映射回环地址直接 400 且不触网', async () => {
    const fake = vi.fn();
    vi.stubGlobal('fetch', fake);
    const res = await worker.fetch(
      new Request('https://proxy.test/fetch-webpage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'http://[::ffff:127.0.0.1]/admin' }),
      }),
      {},
      { waitUntil: () => {} },
    );
    expect(res.status).toBe(400);
    expect(fake).not.toHaveBeenCalled();
  });
});

describe('xhs image_url 下载守卫', () => {
  it('内网 URL 直接拒绝且不触网', async () => {
    const fake = vi.fn();
    vi.stubGlobal('fetch', fake);
    const out = await downloadXhsImage('http://[::ffff:127.0.0.1]/secret.png');
    expect(out.error).toContain('只允许下载公网');
    expect(fake).not.toHaveBeenCalled();
  });

  it('非图片 Content-Type 拒绝', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not an image', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })));
    const out = await downloadXhsImage('https://cdn.example.com/x');
    expect(out.error).toContain('内容类型不受支持');
  });

  it('超过 10MB 上限拒绝', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(10 * 1024 * 1024 + 1), {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': String(10 * 1024 * 1024 + 1) },
    })));
    const out = await downloadXhsImage('https://cdn.example.com/big.png');
    expect(out.error).toContain('图片过大');
  });

  it('正常公网图片返回字节与类型', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })));
    const out = await downloadXhsImage('https://cdn.example.com/ok.png');
    expect(out.contentType).toBe('image/png');
    expect(Array.from(out.bytes)).toEqual([1, 2, 3]);
  });
});

describe('redactUrlForLog', () => {
  it('去掉 userinfo / query / hash', () => {
    expect(redactUrlForLog('https://user:pw@restapi.amap.com/v3/geocode/geo?key=SECRET#x'))
      .toBe('https://restapi.amap.com/v3/geocode/geo');
    expect(redactUrlForLog('https://api.github.com/repos/a/b?access_token=SECRET'))
      .toBe('https://api.github.com/repos/a/b');
  });
});

describe('readBytesCapped', () => {
  it('上限内返回原字节，超过上限抛错', async () => {
    const res = new Response(new Uint8Array([1, 2, 3, 4]));
    expect(Array.from(await readBytesCapped(res, 4))).toEqual([1, 2, 3, 4]);
    const res2 = new Response(new Uint8Array([1, 2, 3, 4]));
    await expect(readBytesCapped(res2, 3)).rejects.toThrow('response too large');
  });
});

describe('cookieBucketHash / buildCacheKey', () => {
  it('同一 cookie 稳定同哈希，不同 cookie 不同桶；不含明文', async () => {
    const a = await cookieBucketHash('token=abc;userid=1');
    const b = await cookieBucketHash('token=def;userid=2');
    expect(a).toBe(await cookieBucketHash('token=abc;userid=1'));
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    const keyA = buildCacheKey('kugou', 'lyric', { id: '1' }, `c-${a}`);
    const keyB = buildCacheKey('kugou', 'lyric', { id: '1' }, `c-${b}`);
    expect(keyA.url).not.toBe(keyB.url);
    expect(keyA.url).not.toContain('token=abc');
  });
});
