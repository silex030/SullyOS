import { describe, it, expect, beforeEach } from 'vitest';
import { DB, openDB } from './db';
import type { PresetPack, PresetRegexKit } from '../types';

// 预设套组三张表（preset_packs / preset_pack_active / preset_regexes）此前不在
// importFullData 的 availableStores 白名单里：导入时 hasStore 返回 false，整段静默跳过，
// 换设备恢复后套组与正则脚本全丢。这里走真实 exportFullData → JSON → importFullData 往返。

async function clearStore(name: string): Promise<void> {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(name, 'readwrite');
        tx.objectStore(name).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

beforeEach(async () => {
    await clearStore('preset_packs');
    await clearStore('preset_pack_active');
    await clearStore('preset_regexes');
});

describe('预设套组 / 当前指针 / 正则脚本 导出导入 round-trip', () => {
    it('exportFullData 导出三字段，importFullData 后套组、指针、正则全部落库', async () => {
        const packs: PresetPack[] = [
            { id: 'default', name: '默认预设', entryIds: [], createdAt: 1, updatedAt: 1 },
            { id: 'pack-custom', name: '我的套组', entryIds: ['e1', 'e2'], generation: { temperature: 0.8 } as any, createdAt: 2, updatedAt: 3 },
        ];
        for (const p of packs) await DB.savePresetPack(p);
        await DB.setActivePackId('pack-custom');
        const kit: PresetRegexKit = {
            id: 'regex-1',
            name: '清理括号',
            rules: [{
                id: 'r1',
                scriptName: 'strip-parens',
                findRegex: '/\\([^)]*\\)/g',
                replaceString: '',
                placement: [2],
                disabled: false,
            }],
            enabled: true,
            createdAt: 10,
            updatedAt: 11,
        };
        await DB.savePresetRegex(kit);

        const exported = await DB.exportFullData();
        const onDisk = JSON.parse(JSON.stringify(exported));
        expect(onDisk.presetPacks).toHaveLength(2);
        expect(onDisk.activePresetPackId).toBe('pack-custom');
        expect(onDisk.presetRegexes).toHaveLength(1);

        // 模拟换设备：清空三张表再导入
        await clearStore('preset_packs');
        await clearStore('preset_pack_active');
        await clearStore('preset_regexes');
        expect(await DB.getPresetPacks()).toHaveLength(0);
        expect(await DB.getActivePackId()).toBe('default');
        expect(await DB.getPresetRegexes()).toHaveLength(0);

        await DB.importFullData(onDisk as any, {});

        const restoredPacks = await DB.getPresetPacks();
        expect(restoredPacks.map(p => p.id)).toEqual(['default', 'pack-custom']);
        expect(restoredPacks.find(p => p.id === 'pack-custom')?.entryIds).toEqual(['e1', 'e2']);
        expect(await DB.getActivePackId()).toBe('pack-custom');
        const restoredKits = await DB.getPresetRegexes();
        expect(restoredKits).toHaveLength(1);
        expect(restoredKits[0]).toMatchObject({ id: 'regex-1', name: '清理括号', enabled: true });
        expect(restoredKits[0].rules[0].findRegex).toBe('/\\([^)]*\\)/g');
    });
});
