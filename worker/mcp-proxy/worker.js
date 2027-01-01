/**
 * SullyOS MCP CORS 代理 — 部署到「你自己的」Cloudflare 账号
 *
 * 作用：浏览器直连远程 MCP 服务器时经常被 CORS 拦住（读不到 Mcp-Session-Id
 * 响应头，MCP 握手直接失败）。这个 Worker 做透明转发并补上正确的 CORS 头。
 *
 * 部署（二选一）：
 *   A. Cloudflare Dashboard → Workers → Create → 粘贴本文件 → Deploy
 *   B. 本目录下执行 `wrangler deploy`
 *
 * 用法：在 SullyOS 设置的 MCP 服务器「代理 URL」里填你的 Worker 地址，
 *      例如 https://mcp-proxy.<你的子域>.workers.dev
 *      前端会以 <代理URL>?target=<MCP服务器URL> 的形式转发请求。
 *
 * 必填加固（防别人白嫖你的 Worker 流量，否则请求会被 401 拒绝）：
 *   在 Worker 的环境变量里设置 PROXY_KEY=<随机字符串>，
 *   然后在 SullyOS 设置的「代理密钥」里填同一个值。
 */

const FORWARD_REQUEST_HEADERS = [
    'content-type',
    'accept',
    'authorization',
    'mcp-session-id',
    'mcp-protocol-version',
    'last-event-id',
];

// CORS 契约基础并集（见 docs/superpowers/specs/2026-09-11-cors-unification-design.md）：
// 预检净化回显浏览器声明的请求头/方法，新头零配置放行。注意：预检回显 ≠ 转发放宽——
// 实际转发的请求头仍由 FORWARD_REQUEST_HEADERS 与 X-MCP-Forward-Headers 白名单决定。
const CORS_BASE_HEADERS = 'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, X-Proxy-Key, X-MCP-Forward-Headers';
const CORS_BASE_METHODS = 'POST, GET, DELETE, OPTIONS';

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': CORS_BASE_METHODS,
    'Access-Control-Allow-Headers': CORS_BASE_HEADERS,
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
    'Access-Control-Max-Age': '86400',
};

function sanitizeRequestedHeaders(raw) {
    return String(raw || '').split(',').map(s => s.trim()).filter(Boolean)
        .slice(0, 16)
        .filter(s => s.length <= 64 && /^[A-Za-z0-9-]+$/.test(s));
}

function corsPreflight(request) {
    const picked = sanitizeRequestedHeaders(request.headers.get('access-control-request-headers'));
    const method = String(request.headers.get('access-control-request-method') || '').trim();
    const allowMethods = Array.from(new Set([...CORS_BASE_METHODS.split(',').map(s => s.trim()), ...(method.length <= 16 && /^[A-Z]+$/.test(method) ? [method] : [])]));
    const allowHeaders = Array.from(new Set([...CORS_BASE_HEADERS.split(',').map(s => s.trim()), ...picked]));
    return new Response(null, {
        status: 204,
        headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': allowMethods.join(', '),
            'Access-Control-Allow-Headers': allowHeaders.join(', '),
            'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
            'Access-Control-Max-Age': '86400',
        },
    });
}

function corsJson(status, obj) {
    return new Response(JSON.stringify(obj), {
        status,
        headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
    });
}

function parseIpv4Host(host) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!m) return null;
    const parts = m.slice(1).map(Number);
    if (parts.some(n => n < 0 || n > 255)) return null;
    return parts;
}

function isBlockedIpv4Parts(parts) {
    const a = parts[0], b = parts[1];
    return a === 0 || a === 10 || a === 127
        || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168)
        || (a === 100 && b >= 64 && b <= 127);
}

function parseIpv6Groups(rawHost) {
    let h = String(rawHost || '').toLowerCase();
    const zone = h.indexOf('%');
    if (zone >= 0) h = h.slice(0, zone);
    if (!h.includes(':')) return null;
    let tailGroups = [];
    const v4Tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
    if (v4Tail) {
        const octets = parseIpv4Host(v4Tail[1]);
        if (!octets) return null;
        tailGroups = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
        h = h.slice(0, -v4Tail[1].length);
        if (h.endsWith(':')) h = h.slice(0, -1);
        if (h === '') h = '::';
    }
    const halves = h.split('::');
    if (halves.length > 2) return null;
    const parseSide = (side) => {
        if (!side) return [];
        const out = [];
        for (const g of side.split(':')) {
            if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
            out.push(parseInt(g, 16));
        }
        return out;
    };
    const head = parseSide(halves[0]);
    if (!head) return null;
    const tail = halves.length === 2 ? parseSide(halves[1]) : [];
    if (!tail) return null;
    let groups;
    if (halves.length === 2) {
        const zeros = 8 - head.length - tail.length - tailGroups.length;
        if (zeros < 0) return null;
        groups = [...head, ...new Array(zeros).fill(0), ...tail, ...tailGroups];
    } else {
        groups = [...head, ...tailGroups];
    }
    return groups.length === 8 ? groups : null;
}

function isUnsafePublicHost(rawHost) {
    let host = String(rawHost || '').toLowerCase().replace(/^\[|\]$/g, '');
    host = host.replace(/\.+$/, '');
    if (!host) return true;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
    const v4 = parseIpv4Host(host);
    if (v4) return isBlockedIpv4Parts(v4);
    if (host.includes(':')) {
        const g = parseIpv6Groups(host);
        if (!g) return true;
        if (g.every(x => x === 0)) return true;
        if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) return true;
        if ((g[0] & 0xfe00) === 0xfc00) return true;
        if ((g[0] & 0xffc0) === 0xfe80) return true;
        const embeddedV4 = [(g[6] >> 8) & 255, g[6] & 255, (g[7] >> 8) & 255, g[7] & 255];
        if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) {
            return isBlockedIpv4Parts(embeddedV4);
        }
        if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
            return isBlockedIpv4Parts(embeddedV4);
        }
        return false;
    }
    return false;
}

// 只允许公网 http/https 目标，禁止把 Worker 当内网探针用（含 IPv4 映射 IPv6 / 未压缩 IPv6 回环）。
function blockedTargetReason(rawUrl) {
    let url;
    try { url = new URL(rawUrl); } catch { return 'target 不是合法 URL'; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '只允许 http/https';
    return isUnsafePublicHost(url.hostname) ? '不允许代理内网/本机地址' : null;
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

// 手动逐跳校验 Location（默认 fetch 会自动跟随，可被公网 302 跳回内网）。
async function fetchWithTargetGuard(urlStr, init, maxRedirects = 2) {
    let currentUrl = urlStr;
    let currentInit = { ...init };
    for (let hop = 0; hop <= maxRedirects; hop++) {
        const res = await fetch(currentUrl, { ...currentInit, redirect: 'manual' });
        const loc = res.headers.get('location');
        if (!REDIRECT_STATUS.has(res.status) || !loc) return { res };
        if (hop === maxRedirects) {
            try { await res.body?.cancel?.(); } catch { /* ignore */ }
            return { error: '重定向次数过多' };
        }
        let nextUrl;
        try { nextUrl = new URL(loc, currentUrl).toString(); } catch { return { error: '重定向地址不合法' }; }
        const reason = blockedTargetReason(nextUrl);
        if (reason) {
            try { await res.body?.cancel?.(); } catch { /* ignore */ }
            return { error: reason };
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentInit.method && currentInit.method !== 'GET' && currentInit.method !== 'HEAD')) {
            currentInit = { ...currentInit, method: 'GET', body: undefined };
        }
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        currentUrl = nextUrl;
    }
    return { error: '重定向次数过多' };
}

export default {
    async fetch(request, env) {
        if (request.method === 'OPTIONS') {
            return corsPreflight(request);
        }

        // PROXY_KEY 必填（fail-closed）：无鉴权的 ?target= 开放转发等于把 Worker 配额送人。
        // 部署：在 Worker 环境变量设 PROXY_KEY，并在 SullyOS 设置的「代理密钥」填同一个值。
        if (!env.PROXY_KEY) {
            return corsJson(401, { error: '未配置 PROXY_KEY：请在 Worker 环境变量设置后重试（防流量被白嫖）' });
        }
        {
            const key = request.headers.get('x-proxy-key') || '';
            if (key !== env.PROXY_KEY) return corsJson(403, { error: '代理密钥错误（X-Proxy-Key）' });
        }

        const target = new URL(request.url).searchParams.get('target');
        if (!target) return corsJson(400, { error: '缺少 ?target=<MCP服务器URL> 参数' });
        const blocked = blockedTargetReason(target);
        if (blocked) return corsJson(400, { error: blocked });

        const fwdHeaders = new Headers();
        for (const name of FORWARD_REQUEST_HEADERS) {
            const v = request.headers.get(name);
            if (v) fwdHeaders.set(name, v);
        }
        const blockedForwardHeaders = new Set([
            'host', 'connection', 'content-length', 'transfer-encoding', 'upgrade',
            'x-proxy-key', 'x-mcp-forward-headers',
        ]);
        const customHeaderNames = (request.headers.get('x-mcp-forward-headers') || '')
            .split(',').map(name => name.trim()).filter(Boolean);
        // 自定义透传头封顶：防 header 炸弹。合法 MCP 服务器要的也就是鉴权类头，
        // authorization 等常用头已在 FORWARD_REQUEST_HEADERS 里直通。
        for (const name of customHeaderNames.slice(0, 8)) {
            if (name.length > 64) continue;
            if (blockedForwardHeaders.has(name.toLowerCase())) continue;
            const value = request.headers.get(name);
            if (value && value.length <= 4096) fwdHeaders.set(name, value);
        }

        let upstream;
        try {
            const guarded = await fetchWithTargetGuard(target, {
                method: request.method,
                headers: fwdHeaders,
                body: (request.method === 'GET' || request.method === 'HEAD') ? undefined : request.body,
            });
            if (guarded.error) return corsJson(400, { error: guarded.error });
            upstream = guarded.res;
        } catch (e) {
            return corsJson(502, { error: `转发失败: ${e.message}` });
        }

        // 透传响应（含 SSE 流），补 CORS 头
        const respHeaders = new Headers(CORS_HEADERS);
        for (const name of ['content-type', 'mcp-session-id', 'www-authenticate', 'cache-control']) {
            const v = upstream.headers.get(name);
            if (v) respHeaders.set(name, v);
        }
        return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
    },
};

// 供单测直调（Worker 运行时忽略多余具名导出）。
export const __mcpProxyTest = { blockedTargetReason, isUnsafePublicHost };
