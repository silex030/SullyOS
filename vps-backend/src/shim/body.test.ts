// @ts-nocheck —— 直接测 JS 侧 vps-backend/src/shim/body.js（仓库未开 allowJs），
// 与 vps-backend 其它 JS 测试同口径；避免给根 tsc 新增基线错误。
import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import { readBodyCapped } from './body.js';

const streamOf = (chunks, headers = {}) => {
  const stream = Readable.from(chunks);
  stream.headers = headers;
  return stream;
};

describe('readBodyCapped', () => {
  it('上限内正常拼出完整 body', async () => {
    const result = await readBodyCapped(streamOf([Buffer.from('ab'), Buffer.from('cd')]), 10);
    expect(result).toEqual({ ok: true, body: Buffer.from('abcd') });
  });

  it('Content-Length 超过上限直接拒绝，不读流', async () => {
    let read = false;
    const stream = new Readable({
      read() {
        read = true;
        this.push(null);
      },
    });
    stream.headers = { 'content-length': '999' };
    const result = await readBodyCapped(stream, 10);
    expect(result).toEqual({ ok: false, reason: 'too_large' });
    expect(read).toBe(false);
  });

  it('实际流超过上限 → too_large（chunked 无 Content-Length 也挡住）', async () => {
    const result = await readBodyCapped(streamOf([Buffer.alloc(8), Buffer.alloc(8)], {}), 10);
    expect(result).toEqual({ ok: false, reason: 'too_large' });
  });
});
