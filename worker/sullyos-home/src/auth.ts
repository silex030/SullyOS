export interface AuthFailure {
  ok: false;
  status: 401 | 503;
  error: string;
  hint?: string;
}

export type AuthResult = { ok: true } | AuthFailure;

export function checkAuth(req: Request, env: any): AuthResult {
  const token = String(env?.AMSG_CLIENT_TOKEN ?? '').trim();
  if (!token) {
    // 未配置令牌 = fail-closed（生产默认拒绝）；显式开发开关才允许匿名。
    if (String(env?.SULLYOS_HOME_ALLOW_ANONYMOUS ?? '').trim().toLowerCase() === 'true') return { ok: true };
    return {
      ok: false,
      status: 503,
      error: 'unauthorized',
      hint: 'AMSG_CLIENT_TOKEN not configured (fail-closed); set SULLYOS_HOME_ALLOW_ANONYMOUS=true only for local dev',
    };
  }
  const h = req.headers.get('x-client-token')
    ?? req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  if ((h ?? '').trim() === token) return { ok: true };
  return { ok: false, status: 401, error: 'unauthorized' };
}
