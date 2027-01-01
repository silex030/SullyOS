import { describe, it, expect, vi, beforeEach } from 'vitest';
import { uploadBackup, downloadBackup, parseContentRange } from './webdavClient';
import type { CloudBackupConfig, CloudBackupFile } from '../types';

// downloadBackup 走 webdavRequest → externalFetch；这里统一拦在 externalFetch 上，
// 不碰真实网络。uploadBackup 走 XMLHttpRequest，不受这个 mock 影响。
const { externalFetchMock } = vi.hoisted(() => ({ externalFetchMock: vi.fn() }));
vi.mock('./externalRequest', () => ({ externalFetch: externalFetchMock }));

// 这条锁住 #5 的大小预检：经 Worker 代理上传（web 路径）时，备份 blob 超体积上限必须在发起上传
// 前就给可执行报错（提示改用本地导出 / GitHub），而不是傻等几十秒上行后才失败。
// node 测试环境非 native，走 web 分支；超限会在创建 XMLHttpRequest 之前 resolve，所以这里无需 XHR。

const config: CloudBackupConfig = {
    webdavUrl: 'https://example.invalid/dav',
    remotePath: '/backups',
    username: 'u',
    password: 'p',
} as CloudBackupConfig;

describe('uploadBackup 大小预检（#5）', () => {
    it('超过 Worker 上传上限：直接报错且提示改用本地导出 / GitHub，不发起上传', async () => {
        // 只读 blob.size，造一个声明超大的假 blob，避免真分配几百 MB
        const oversized = { size: 200 * 1024 * 1024 } as Blob;
        const res = await uploadBackup(config, oversized, 'backup.zip');
        expect(res.ok).toBe(false);
        expect(res.message).toMatch(/超过云端代理上传上限/);
        expect(res.message).toMatch(/本地导出|GitHub/);
    });
});

const CHUNK = 8 * 1024 * 1024;

const fileOf = (size: number, name = 'backup.zip'): CloudBackupFile => ({
    name,
    size,
    lastModified: 0,
    href: `/backups/${name}`,
});

const bytesOf = (size: number, seed = 0): Uint8Array => {
    const buf = new Uint8Array(size);
    for (let i = 0; i < size; i++) buf[i] = (i + seed) & 0xff;
    return buf;
};

const response = (status: number, headers: Record<string, string>, body: Uint8Array) => {
    const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    return {
        status,
        headers: { get: (name: string) => map.get(name.toLowerCase()) ?? null },
        text: async () => '',
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    };
};

beforeEach(() => {
    externalFetchMock.mockReset();
});

describe('parseContentRange', () => {
    it('解析标准值与未知总数', () => {
        expect(parseContentRange('bytes 0-9/100')).toEqual({ start: 0, end: 9, total: 100 });
        expect(parseContentRange('bytes 10-19/*')).toEqual({ start: 10, end: 19, total: null });
    });

    it('缺失 / 非法格式 / end 越界一律判 null', () => {
        expect(parseContentRange(null)).toBeNull();
        expect(parseContentRange('')).toBeNull();
        expect(parseContentRange('bytes */100')).toBeNull();
        expect(parseContentRange('bytes 10-5/100')).toBeNull();
        expect(parseContentRange('bytes 0-100/100')).toBeNull();
        expect(parseContentRange('bytes 0-9/abc')).toBeNull();
    });
});

describe('downloadBackup 分块下载校验', () => {
    const silenceWarn = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

    it('206 分块的 Content-Range / Content-Length / 字节数都对 → 拼出完整文件', async () => {
        const size = CHUNK + 5;
        const first = bytesOf(CHUNK, 1);
        const second = bytesOf(5, 2);
        externalFetchMock
            .mockResolvedValueOnce(response(206, {
                'Content-Range': `bytes 0-${CHUNK - 1}/${size}`,
                'Content-Length': String(CHUNK),
            }, first))
            .mockResolvedValueOnce(response(206, {
                'Content-Range': `bytes ${CHUNK}-${size - 1}/${size}`,
                'Content-Length': '5',
            }, second));

        const blob = await downloadBackup(config, fileOf(size));

        expect(externalFetchMock).toHaveBeenCalledTimes(2);
        expect(blob).not.toBeNull();
        expect(blob!.size).toBe(size);
        const out = new Uint8Array(await blob!.arrayBuffer());
        expect(out[0]).toBe(first[0]);
        expect(out[CHUNK - 1]).toBe(first[CHUNK - 1]);
        expect(out[CHUNK]).toBe(second[0]);
        expect(out[size - 1]).toBe(second[4]);
    });

    it('206 Content-Range 不匹配 → 不重试，回退单次 GET 并校验整包', async () => {
        const warn = silenceWarn();
        const size = CHUNK + 5;
        const full = bytesOf(CHUNK + 5, 3);
        externalFetchMock
            .mockResolvedValueOnce(response(206, {
                'Content-Range': `bytes 1-${CHUNK}/${size}`,
                'Content-Length': String(CHUNK),
            }, bytesOf(CHUNK)))
            .mockResolvedValueOnce(response(200, { 'Content-Length': String(size) }, full));

        const blob = await downloadBackup(config, fileOf(size));

        expect(externalFetchMock).toHaveBeenCalledTimes(2);
        expect(blob!.size).toBe(size);
        warn.mockRestore();
    });

    it('200 忽略 Range 且 offset=0、整包长度吻合 → 直接接受为整包（不再拉后续块）', async () => {
        const size = CHUNK + 3;
        const full = bytesOf(size, 4);
        externalFetchMock.mockResolvedValueOnce(
            response(200, { 'Content-Length': String(size) }, full),
        );

        const blob = await downloadBackup(config, fileOf(size));

        expect(externalFetchMock).toHaveBeenCalledTimes(1);
        expect(blob!.size).toBe(size);
    });

    it('200 忽略 Range 但 offset>0 → 该响应不可作为分块，回退单次 GET', async () => {
        const warn = silenceWarn();
        const size = CHUNK + 1;
        const full = bytesOf(size, 5);
        externalFetchMock
            .mockResolvedValueOnce(response(206, {
                'Content-Range': `bytes 0-${CHUNK - 1}/${size}`,
                'Content-Length': String(CHUNK),
            }, bytesOf(CHUNK, 5)))
            .mockResolvedValueOnce(response(200, { 'Content-Length': String(size) }, full))
            .mockResolvedValueOnce(response(200, { 'Content-Length': String(size) }, full));

        const blob = await downloadBackup(config, fileOf(size));

        expect(externalFetchMock).toHaveBeenCalledTimes(3);
        expect(blob!.size).toBe(size);
        warn.mockRestore();
    });

    it('200 offset=0 但 Content-Length 与 file.size 不符 → 不接受，回退单次 GET', async () => {
        const warn = silenceWarn();
        const size = CHUNK + 2;
        const full = bytesOf(size, 6);
        externalFetchMock
            .mockResolvedValueOnce(response(200, { 'Content-Length': '123' }, bytesOf(10)))
            .mockResolvedValueOnce(response(200, { 'Content-Length': String(size) }, full));

        const blob = await downloadBackup(config, fileOf(size));

        expect(externalFetchMock).toHaveBeenCalledTimes(2);
        expect(blob!.size).toBe(size);
        warn.mockRestore();
    });

    it('回退单次 GET 拿到的字节数仍与 file.size 不符 → 抛错而不是返回残缺包', async () => {
        const warn = silenceWarn();
        const size = CHUNK + 2;
        externalFetchMock
            .mockResolvedValueOnce(response(206, {
                'Content-Range': `bytes 0-100/${size}`,
                'Content-Length': '101',
            }, bytesOf(101)))
            .mockResolvedValueOnce(response(200, {}, bytesOf(5)));

        await expect(downloadBackup(config, fileOf(size))).rejects.toThrow(/字节数不符/);
        warn.mockRestore();
    });
});
