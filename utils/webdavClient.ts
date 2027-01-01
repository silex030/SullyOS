/**
 * WebDAV Client for Cloud Backup
 *
 * Supports: 坚果云 (Nutstore), Nextcloud, Synology NAS, TeraCloud, Box, etc.
 *
 * Transport: routes POST + X-WebDAV-Method through the sully-n CF Worker so the
 * browser CORS preflight passes (TeraCloud / infini-cloud / NAS don't return
 * CORS headers).
 */
import { CloudBackupConfig, CloudBackupFile } from '../types';
import { getProxyWorkerUrl } from './proxyWorker';
import { externalFetch } from './externalRequest';

// 经 CF Worker 代理上传的请求体上限。Cloudflare Worker 免费版单次请求体约 100MB，
// 超了会被 Worker/平台直接拒（返回 413 之类），且大请求体上行还可能撞 ~42s 上行超时。所以在发起
// 上传前先按 blob 大小预检：超限直接给可执行的报错（改用本地导出 / GitHub），别让用户傻等几十秒
// 才失败。备份 blob 已是压缩 zip，gzip 上行无意义，这里只做大小闸。
const WORKER_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

const formatMiB = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)}MB`;

const buildFullUrl = (webdavUrl: string, path: string): string =>
    webdavUrl.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');

const buildProxyUrl = (fullUrl: string): string =>
    `${getProxyWorkerUrl()}/webdav?url=${encodeURIComponent(fullUrl)}`;

const buildAuthHeader = (config: CloudBackupConfig): string =>
    `Basic ${btoa(`${config.username}:${config.password}`)}`;

type WebdavMethod = 'GET' | 'PUT' | 'PROPFIND' | 'MKCOL' | 'DELETE';
type WebdavOptions = {
    range?: string;
    depth?: '0' | '1';
    contentType?: string;
    body?: string | ArrayBuffer | Blob;
};
type WebdavResponse = {
    status: number;
    headers: { get(name: string): string | null };
    text: () => Promise<string>;
    arrayBuffer: () => Promise<ArrayBuffer>;
};

const webdavRequest = async (
    config: CloudBackupConfig,
    path: string,
    method: WebdavMethod,
    opts: WebdavOptions = {},
): Promise<WebdavResponse> => {
    const fullUrl = buildFullUrl(config.webdavUrl, path);
    const auth = buildAuthHeader(config);

    // Web path → POST through Worker, real method goes in X-WebDAV-Method
    const headers: Record<string, string> = {
        Authorization: auth,
        'X-WebDAV-Method': method,
    };
    if (opts.range) headers['X-WebDAV-Range'] = opts.range;
    if (opts.depth) headers['X-WebDAV-Depth'] = opts.depth;
    if (opts.contentType) headers['Content-Type'] = opts.contentType;

    const res = await externalFetch(`/webdav?url=${encodeURIComponent(fullUrl)}`, {
        route: 'worker',
        method: 'POST',
        headers,
        body: (opts.body as BodyInit | undefined) ?? null,
        purpose: `WebDAV ${method}`,
    });
    return {
        status: res.status,
        headers: res.headers,
        text: () => res.text(),
        arrayBuffer: () => res.arrayBuffer(),
    };
};

/**
 * Test WebDAV connection by doing a PROPFIND on the remote path
 */
export const testConnection = async (config: CloudBackupConfig): Promise<{ ok: boolean; message: string }> => {
    try {
        const res = await webdavRequest(config, config.remotePath, 'PROPFIND', {
            depth: '0',
            contentType: 'application/xml; charset=utf-8',
            body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
        });

        if (res.status === 207 || res.status === 200) return { ok: true, message: '连接成功' };
        if (res.status === 401) return { ok: false, message: '认证失败：请检查用户名和密码' };
        if (res.status === 404) {
            const mkcolOk = await createDirectory(config);
            if (mkcolOk) return { ok: true, message: '连接成功（已自动创建备份目录）' };
            return { ok: false, message: '备份目录不存在且无法创建' };
        }
        return { ok: false, message: `服务器返回 ${res.status}` };
    } catch (e: any) {
        return { ok: false, message: `连接失败: ${e.message}` };
    }
};

/**
 * Create remote directory (MKCOL)
 */
export const createDirectory = async (config: CloudBackupConfig): Promise<boolean> => {
    try {
        const res = await webdavRequest(config, config.remotePath, 'MKCOL');
        return res.status === 201 || res.status === 405; // 405 = already exists
    } catch {
        return false;
    }
};

/**
 * Upload a backup file to WebDAV.
 *
 * Uses XMLHttpRequest so upload.onprogress can report real bytes-uploaded.
 */
export const uploadBackup = async (
    config: CloudBackupConfig,
    blob: Blob,
    filename: string,
    onProgress?: (percent: number) => void,
): Promise<{ ok: boolean; message: string }> => {
    const remotePath = config.remotePath.replace(/\/+$/, '') + '/' + filename;

    const mapStatus = (s: number) => {
        if (s === 200 || s === 201 || s === 204) return { ok: true, message: '上传成功' };
        if (s === 401) return { ok: false, message: '认证失败' };
        if (s === 413) return { ok: false, message: `备份文件 ${formatMiB(blob.size)} 超出云端上传上限，请改用「本地导出」或「GitHub 备份」` };
        if (s === 507) return { ok: false, message: '云端空间不足' };
        return { ok: false, message: `上传失败 (${s})` };
    };

    return new Promise((resolve) => {
        // 大小预检：经 Worker 代理的上传超体积上限时，直接给可执行报错，不发起注定失败的上传。
        if (blob.size > WORKER_MAX_UPLOAD_BYTES) {
            resolve({
                ok: false,
                message: `备份文件 ${formatMiB(blob.size)} 超过云端代理上传上限（约 ${formatMiB(WORKER_MAX_UPLOAD_BYTES)}），请改用「本地导出」或「GitHub 备份」`,
            });
            return;
        }

        const url = buildProxyUrl(buildFullUrl(config.webdavUrl, remotePath));
        const auth = buildAuthHeader(config);

        const xhr = new XMLHttpRequest();
        xhr.open('POST', url);
        xhr.setRequestHeader('Authorization', auth);
        xhr.setRequestHeader('Content-Type', 'application/zip');
        xhr.setRequestHeader('X-WebDAV-Method', 'PUT');

        xhr.upload.onprogress = (e) => {
            if (!e.lengthComputable) return;
            const pct = Math.min(99, Math.floor((e.loaded / e.total) * 100));
            onProgress?.(pct);
        };
        xhr.onload = () => {
            onProgress?.(100);
            resolve(mapStatus(xhr.status));
        };
        xhr.onerror = () => resolve({ ok: false, message: '上传失败: 网络错误' });
        xhr.onabort = () => resolve({ ok: false, message: '上传已取消' });
        xhr.ontimeout = () => resolve({ ok: false, message: '上传超时' });

        xhr.send(blob);
    });
};

/**
 * List backup files on WebDAV
 */
export const listBackups = async (config: CloudBackupConfig): Promise<CloudBackupFile[]> => {
    try {
        const res = await webdavRequest(config, config.remotePath, 'PROPFIND', {
            depth: '1',
            contentType: 'application/xml; charset=utf-8',
            body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:getlastmodified/><d:displayname/><d:resourcetype/></d:prop></d:propfind>',
        });
        if (res.status !== 207 && res.status !== 200) return [];
        const xml = await res.text();
        return parseWebDAVListing(xml, config);
    } catch {
        return [];
    }
};

/**
 * Download a backup file from WebDAV in fixed-size chunks via HTTP Range.
 *
 * Single-shot GET reliably failed for large backups: through the Worker, the
 * upstream→worker→client pipe outlived the worker's wall-clock budget on slow
 * links and the browser logged `net::ERR_FAILED 200 (OK)`. Chunking solves
 * that: each request is bounded, retries are local, and progress reflects
 * actual bytes.
 */
const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_CHUNK_RETRIES = 3;

export interface ContentRangeInfo {
    start: number;
    end: number;
    total: number | null;
}

/** 解析 HTTP Content-Range：`bytes start-end/total` 或 `bytes start-end/*`。 */
export const parseContentRange = (header: string | null): ContentRangeInfo | null => {
    if (!header) return null;
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
    if (!m) return null;
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
    const total = m[3] === '*' ? null : Number(m[3]);
    if (total !== null && (!Number.isSafeInteger(total) || end >= total)) return null;
    return { start, end, total };
};

/** 协议/长度校验失败：不是瞬时网络错误，不重试（直接交给上层决定是否回退单次 GET）。 */
class ChunkProtocolError extends Error {}
/** 最终字节数与 file.size 不符：必须抛给调用方，不能静默返回截断/拼接坏包。 */
class BackupDownloadSizeError extends Error {}

type ChunkFetchResult =
    | { kind: 'chunk'; buffer: ArrayBuffer }
    | { kind: 'whole'; buffer: ArrayBuffer };

const fetchChunk = async (
    config: CloudBackupConfig,
    path: string,
    start: number,
    end: number,
    fileSize: number,
): Promise<ChunkFetchResult> => {
    const rangeHeader = `bytes=${start}-${end}`;
    const expectedLen = end - start + 1;
    let lastErr: any = null;
    for (let attempt = 0; attempt < MAX_CHUNK_RETRIES; attempt++) {
        try {
            const res = await webdavRequest(config, path, 'GET', { range: rangeHeader });
            if (res.status === 206) {
                const info = parseContentRange(res.headers.get('content-range'));
                if (!info || info.start !== start || info.end !== end
                    || (info.total !== null && info.total !== fileSize)) {
                    throw new ChunkProtocolError(
                        `分块 Content-Range 不符：期望 bytes ${start}-${end}/${fileSize}，` +
                        `收到 ${res.headers.get('content-range') ?? '(缺失)'}`,
                    );
                }
                const lenHeader = res.headers.get('content-length');
                if (lenHeader !== null && Number(lenHeader) !== expectedLen) {
                    throw new ChunkProtocolError(`分块 Content-Length 不符：期望 ${expectedLen}，收到 ${lenHeader}`);
                }
                const buf = await res.arrayBuffer();
                if (buf.byteLength !== expectedLen) {
                    throw new ChunkProtocolError(`分块字节数不符：期望 ${expectedLen}，实际 ${buf.byteLength}`);
                }
                return { kind: 'chunk', buffer: buf };
            }
            if (res.status === 200) {
                // 服务端忽略 Range：只有「取的是第一块且整包长度与 file.size 一致」才可当作整包接受。
                if (start !== 0) {
                    throw new ChunkProtocolError(`服务端忽略 Range 返回 200（offset=${start}），不能作为分块`);
                }
                const lenHeader = res.headers.get('content-length');
                if (lenHeader !== null && Number(lenHeader) !== fileSize) {
                    throw new ChunkProtocolError(`整包 Content-Length 不符：期望 ${fileSize}，收到 ${lenHeader}`);
                }
                const buf = await res.arrayBuffer();
                if (buf.byteLength !== fileSize) {
                    throw new ChunkProtocolError(`整包字节数不符：期望 ${fileSize}，实际 ${buf.byteLength}`);
                }
                return { kind: 'whole', buffer: buf };
            }
            lastErr = new Error(`chunk HTTP ${res.status}`);
        } catch (e) {
            if (e instanceof ChunkProtocolError || e instanceof BackupDownloadSizeError) throw e;
            lastErr = e;
        }
        await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    }
    throw lastErr || new Error('chunk failed');
};

export const downloadBackup = async (
    config: CloudBackupConfig,
    file: CloudBackupFile,
    onProgress?: (percent: number) => void,
): Promise<Blob | null> => {
    try {
        onProgress?.(2);

        if (file.size > CHUNK_SIZE) {
            try {
                const total = file.size;
                const parts: ArrayBuffer[] = [];
                let received = 0;
                for (let start = 0; start < total; start += CHUNK_SIZE) {
                    const end = Math.min(start + CHUNK_SIZE - 1, total - 1);
                    const chunk = await fetchChunk(config, file.href, start, end, total);
                    if (chunk.kind === 'whole') {
                        onProgress?.(100);
                        return new Blob([chunk.buffer], { type: 'application/zip' });
                    }
                    parts.push(chunk.buffer);
                    received += chunk.buffer.byteLength;
                    onProgress?.(Math.min(99, Math.floor((received / total) * 100)));
                }
                if (received !== total) {
                    throw new BackupDownloadSizeError(`分块下载总字节数不符：期望 ${total}，实际 ${received}`);
                }
                const blob = new Blob(parts, { type: 'application/zip' });
                onProgress?.(100);
                return blob;
            } catch (e) {
                if (e instanceof BackupDownloadSizeError) throw e;
                // Most likely: the deployed Worker hasn't been redeployed with the
                // X-WebDAV-Range header allowed by CORS preflight. Fall through to
                // a single GET so small/medium backups still restore. (Won't help
                // for huge files — those need the new worker.)
                console.warn('[webdav] chunked download failed, falling back to single GET', e);
                onProgress?.(2);
            }
        }

        // Small / unknown size, or chunked fallback — single GET
        const res = await webdavRequest(config, file.href, 'GET');
        if (res.status !== 200 && res.status !== 206) return null;
        onProgress?.(50);
        const buf = await res.arrayBuffer();
        if (Number.isFinite(file.size) && file.size > 0 && buf.byteLength !== file.size) {
            throw new BackupDownloadSizeError(`下载字节数不符：期望 ${file.size}，实际 ${buf.byteLength}`);
        }
        onProgress?.(100);
        return new Blob([buf], { type: 'application/zip' });
    } catch (e) {
        if (e instanceof BackupDownloadSizeError) throw e;
        return null;
    }
};

/**
 * Delete a backup file from WebDAV
 */
export const deleteBackup = async (
    config: CloudBackupConfig,
    file: CloudBackupFile,
): Promise<boolean> => {
    try {
        const res = await webdavRequest(config, file.href, 'DELETE');
        return res.status === 204 || res.status === 200;
    } catch {
        return false;
    }
};

/**
 * Parse WebDAV PROPFIND XML response into file list
 */
const parseWebDAVListing = (xml: string, config: CloudBackupConfig): CloudBackupFile[] => {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, 'application/xml');
    const responses = doc.querySelectorAll('response');
    const files: CloudBackupFile[] = [];

    responses.forEach((response) => {
        const href = response.querySelector('href')?.textContent || '';
        const isCollection = response.querySelector('resourcetype collection') !== null;
        if (isCollection) return;

        const displayName = response.querySelector('displayname')?.textContent || '';
        const contentLength = response.querySelector('getcontentlength')?.textContent || '0';
        const lastModified = response.querySelector('getlastmodified')?.textContent || '';

        const name = displayName || href.split('/').filter(Boolean).pop() || '';
        if (!name.endsWith('.zip')) return;

        files.push({
            name,
            size: parseInt(contentLength, 10),
            lastModified,
            href: config.remotePath.replace(/\/+$/, '') + '/' + name,
        });
    });

    files.sort((a, b) => b.name.localeCompare(a.name));
    return files;
};

/**
 * Clean up old backups, keeping only the latest N
 */
export const cleanupOldBackups = async (config: CloudBackupConfig, keepCount: number = 5): Promise<number> => {
    const files = await listBackups(config);
    if (files.length <= keepCount) return 0;

    let deleted = 0;
    const toDelete = files.slice(keepCount);
    for (const file of toDelete) {
        if (await deleteBackup(config, file)) deleted++;
    }
    return deleted;
};

/**
 * Format file size for display
 */
export const formatFileSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};
