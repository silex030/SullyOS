import { describe, it, expect } from 'vitest';
import { decodeGzipRequestBody, MAX_DECOMPRESSED_BODY_BYTES } from './index';

const gzipBytes = async (text: string): Promise<ArrayBuffer> => {
  const stream = new Response(new TextEncoder().encode(text)).body!
    .pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
};

const gzipRequest = async (text: string): Promise<Request> =>
  new Request('https://worker.test/instant-chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-amsg-request-encoding': 'gzip' },
    body: await gzipBytes(text),
  });

describe('decodeGzipRequestBody 解压上限', () => {
  it('正常 gzip 请求体解压后原样返回', async () => {
    const payload = JSON.stringify({ hello: 'world' });
    const decoded = await decodeGzipRequestBody(await gzipRequest(payload));
    expect(await decoded.text()).toBe(payload);
  });

  it('解压后超过 8MB → 抛 BODY_TOO_LARGE（不把整份炸弹读进内存）', async () => {
    const huge = 'x'.repeat(MAX_DECOMPRESSED_BODY_BYTES + 1024 * 1024);
    await expect(decodeGzipRequestBody(await gzipRequest(huge))).rejects.toThrow('BODY_TOO_LARGE');
  });

  it('没有 gzip 标记头的请求原样返回', async () => {
    const req = new Request('https://worker.test/x', { method: 'POST', body: '{"a":1}' });
    expect(await decodeGzipRequestBody(req)).toBe(req);
  });
});
