/**
 * 读取 HTTP 请求体并强制大小上限（防超大 body 撑爆常驻 Node 进程内存）。
 *
 * - 先看 Content-Length：声明已超限直接拒绝，不读流。
 * - 流式累计：一旦超过 maxBytes 就暂停并返回 too_large，只保留已读字节由调用方丢弃。
 */
export const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;

export function readBodyCapped(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      resolve({ ok: false, reason: 'too_large' });
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      resolve(result);
    };
    const onData = (raw) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      total += chunk.length;
      if (total > maxBytes) {
        chunks.length = 0;
        if (typeof req.pause === 'function') req.pause();
        finish({ ok: false, reason: 'too_large' });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish({ ok: true, body: Buffer.concat(chunks) });
    const onError = () => finish({ ok: false, reason: 'aborted' });
    const onAborted = () => finish({ ok: false, reason: 'aborted' });

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}
