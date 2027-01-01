import { describe, it, expect } from 'vitest';
import {
    findUnregisteredBackupStores,
    knownBackupStoreFieldMap,
    excludedBackupStores,
    exportSwitchDefaultCase,
    ensureBackupStoresCovered,
    MEDIA_ONLY_BACKUP_STORES,
    SINGLETON_BACKUP_STORES,
} from './backupCoverage';

// Step 5 备份覆盖兜底的纯函数钉子：
// findUnregisteredBackupStores 按 db.objectStoreNames 动态枚举补齐登记清单遗漏——
// 历史上剧院/家园/生活记录/角色小红书主页都从这份清单漏过，导出的备份整类数据丢失。

describe('findUnregisteredBackupStores（备份覆盖兜底）', () => {
    it('把登记清单遗漏、导入端已支持的 store 补齐，保持枚举顺序', () => {
        const dbStores = ['characters', 'prompt_presets', 'xhs_owned_posts', 'worlds'];
        const registered = ['characters', 'worlds'];
        expect(findUnregisteredBackupStores(dbStores, registered)).toEqual(['prompt_presets', 'xhs_owned_posts']);
    });

    it('EXCLUDED（blob_assets / api_call_log）永不进包', () => {
        const missing = findUnregisteredBackupStores(['blob_assets', 'api_call_log'], []);
        expect(missing).toEqual([]);
        expect(excludedBackupStores().has('blob_assets')).toBe(true);
        expect(excludedBackupStores().has('api_call_log')).toBe(true);
    });

    it('导入端尚无恢复语义的未知 store 不进包（保证 roundtrip 完整）', () => {
        expect(findUnregisteredBackupStores(['totally_new_store_v99'], [])).toEqual([]);
    });

    it('已登记的 store 不重复出现', () => {
        expect(findUnregisteredBackupStores(['messages'], ['messages', 'prompt_presets'])).toEqual([]);
    });

    it('本轮实查的关键字段都在 KNOWN 映射里', () => {
        const known = knownBackupStoreFieldMap();
        expect(known['prompt_presets']).toBe('promptPresets');
        expect(known['xhs_owned_posts']).toBe('xhsOwnedPosts');
        // P1-4：memory_vectors 登记为 memoryVectors（导出走二进制旁路、导入走
        // importFullData 整包写回；此处映射仅作覆盖兜底 + default 漂移防护）。
        expect(known['memory_vectors']).toBe('memoryVectors');
    });

    it('P1-4：memory_vectors 漏登记时能被兜底补齐，不再静默丢失', () => {
        expect(findUnregisteredBackupStores(['memory_vectors'], [])).toEqual(['memory_vectors']);
        expect(findUnregisteredBackupStores(['memory_vectors'], ['memory_vectors'])).toEqual([]);
    });
});

describe('exportSwitchDefaultCase（主 switch 漂移防护）', () => {
    it('数组 store 整组落包', () => {
        const backupData: Record<string, any> = {};
        const hit = exportSwitchDefaultCase(backupData, 'prompt_presets', [{ id: 'a' }]);
        expect(hit).toBe(true);
        expect(backupData.promptPresets).toEqual([{ id: 'a' }]);
    });

    it('单例 store 取首条（与 vr_music / life_sim 显式 case 同语义）', () => {
        const backupData: Record<string, any> = {};
        expect(SINGLETON_BACKUP_STORES.has('life_sim')).toBe(true);
        exportSwitchDefaultCase(backupData, 'life_sim', [{ id: 'main' }]);
        expect(backupData.lifeSimState).toEqual({ id: 'main' });
    });

    it('单例 store 空表落 undefined 而非 null', () => {
        const backupData: Record<string, any> = {};
        exportSwitchDefaultCase(backupData, 'vr_music', []);
        expect(backupData.vrMusicRoom).toBeUndefined();
    });

    it('未知 store 不落包（返回 false）', () => {
        const backupData: Record<string, any> = {};
        expect(exportSwitchDefaultCase(backupData, 'unknown_store', [1])).toBe(false);
        expect(Object.keys(backupData)).toEqual([]);
    });

    it('P1-4：memory_vectors 回退映射落到 memoryVectors 字段', () => {
        const backupData: Record<string, any> = {};
        const hit = exportSwitchDefaultCase(backupData, 'memory_vectors', [{ memoryId: 'm1' }]);
        expect(hit).toBe(true);
        expect(backupData.memoryVectors).toEqual([{ memoryId: 'm1' }]);
    });
});

describe('ensureBackupStoresCovered 模式门禁（防止跨模式数据泄漏）', () => {
    it('text_only：兜底不执行，assets 永不被补回', async () => {
        const stores = ['characters', 'messages', 'daily_schedule'];
        const missing = await ensureBackupStoresCovered(stores, 'text_only');
        expect(missing).toEqual([]);
        expect(stores).toEqual(['characters', 'messages', 'daily_schedule']);
        expect(stores).not.toContain('assets');
    });

    it('media_only：兜底不执行，集合严格等于媒体白名单（不含日记/任务等非媒体 store）', async () => {
        const stores = [...MEDIA_ONLY_BACKUP_STORES];
        const missing = await ensureBackupStoresCovered(stores, 'media_only');
        expect(missing).toEqual([]);
        expect(stores).toEqual([...MEDIA_ONLY_BACKUP_STORES]);
        expect(stores).toContain('assets');
        expect(stores).toContain('daily_schedule');
        expect(stores).not.toContain('diaries');
        expect(stores).not.toContain('tasks');
        expect(stores).not.toContain('worlds');
        expect(stores).not.toContain('airp_events');
        expect([...stores].sort()).toEqual([
            'assets', 'bank_data', 'cc_custom_parts', 'characters', 'daily_schedule', 'emoji_categories',
            'emojis', 'gallery', 'journal_stickers', 'messages', 'pixel_home_assets', 'pixel_home_layouts',
            'themes', 'user_profile',
        ]);
    });

    it('full：按 db.objectStoreNames 把 KNOWN 里漏登记的 store 补进集合', async () => {
        const stores = ['characters'];
        const missing = await ensureBackupStoresCovered(stores, 'full');
        expect(missing).toContain('diaries');
        expect(missing).toContain('xhs_owned_posts');
        expect(stores).toContain('diaries');
        expect(stores).toContain('xhs_owned_posts');
        expect(stores).not.toContain('blob_assets');
        expect(stores).not.toContain('api_call_log');
    });
});
