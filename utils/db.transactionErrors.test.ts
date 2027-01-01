import { describe, it, expect, afterEach, vi } from 'vitest';
import { DB } from './db';

// 事务必须把 onerror/onabort 接成 reject：fire-and-forget 的 VR / 删除写入
// 在配额不足或事务 abort 时会假装成功；读写表只挂 request.onerror 会在事务层
// 出错时永久 pending。这里用「调用时立刻 abort 所属事务」复现失败面。

const abortOnCall = (method: 'put' | 'delete' | 'get' | 'getAll', storeName: string) => {
    const proto = IDBObjectStore.prototype as any;
    const original = proto[method];
    return vi.spyOn(proto, method).mockImplementation(function (this: IDBObjectStore, ...args: any[]) {
        if (this.name === storeName) {
            this.transaction.abort();
            return { onsuccess: null, onerror: null } as unknown as IDBRequest;
        }
        return original.apply(this, args);
    });
};

afterEach(() => {
    vi.restoreAllMocks();
});

describe('VR 写入等事务失败时 reject', () => {
    const cases: { name: string; store: string; method: 'put' | 'delete'; run: () => Promise<void> }[] = [
        { name: 'saveVRMusicRoom', store: 'vr_music', method: 'put', run: () => DB.saveVRMusicRoom({} as any) },
        { name: 'saveVRGuestbook', store: 'vr_guestbook', method: 'put', run: () => DB.saveVRGuestbook({ messages: [] } as any) },
        { name: 'clearVRGuestbook', store: 'vr_guestbook', method: 'put', run: () => DB.clearVRGuestbook() },
        { name: 'saveVRScript', store: 'vr_scripts', method: 'put', run: () => DB.saveVRScript({ id: 's1' } as any) },
        { name: 'deleteVRScript', store: 'vr_scripts', method: 'delete', run: () => DB.deleteVRScript('s1') },
        { name: 'saveVRStagedPlay', store: 'vr_plays', method: 'put', run: () => DB.saveVRStagedPlay({ id: 'p1' } as any) },
        { name: 'deleteVRStagedPlay', store: 'vr_plays', method: 'delete', run: () => DB.deleteVRStagedPlay('p1') },
        { name: 'saveVRPreset', store: 'vr_presets', method: 'put', run: () => DB.saveVRPreset({ key: 'k1', name: 'n', prompt: 'p' }) },
        { name: 'deleteVRPreset', store: 'vr_presets', method: 'delete', run: () => DB.deleteVRPreset('k1') },
        { name: 'saveVRLetter', store: 'vr_letters', method: 'put', run: () => DB.saveVRLetter({ id: 'l1' } as any) },
        { name: 'saveVRLetters', store: 'vr_letters', method: 'put', run: () => DB.saveVRLetters([{ id: 'l1' } as any]) },
        { name: 'deleteVRLetter', store: 'vr_letters', method: 'delete', run: () => DB.deleteVRLetter('l1') },
        { name: 'saveVRSettingRecord', store: 'vr_settings', method: 'put', run: () => DB.saveVRSettingRecord({ id: 'api', config: {} }) },
        { name: 'saveVRApiConfig', store: 'vr_settings', method: 'put', run: () => DB.saveVRApiConfig({ baseUrl: 'u' } as any) },
        { name: 'setVRApiLog', store: 'vr_settings', method: 'put', run: () => DB.setVRApiLog([]) },
        { name: 'clearVRApiLog', store: 'vr_settings', method: 'put', run: () => DB.clearVRApiLog() },
        { name: 'deleteMessages', store: 'messages', method: 'delete', run: () => DB.deleteMessages([999999]) },
    ];

    for (const c of cases) {
        it(`${c.name}：事务 abort → reject`, async () => {
            abortOnCall(c.method, c.store);
            await expect(c.run()).rejects.toBeTruthy();
        });
    }
});

describe('读事务补上 transaction.onerror/onabort', () => {
    it('getRawStoreData：事务 abort → reject（不再永久 pending）', async () => {
        abortOnCall('getAll', 'gallery');
        await expect(DB.getRawStoreData('gallery')).rejects.toBeTruthy();
    });

    it('exportFullData：某个 store 读事务 abort → 整次导出 reject，不伪装成空表', async () => {
        abortOnCall('getAll', 'gallery');
        await expect(DB.exportFullData()).rejects.toBeTruthy();
    });
});
