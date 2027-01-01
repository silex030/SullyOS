import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// OSContext 的备份模式门禁、流式脱敏、启动容错与 setState updater 副作用修复的源码锚。
// 这些逻辑挂在 React Context 内部，没有独立单测入口；用与仓库其它 *.wiring.test.ts
// 一致的源码切片断言把关键结构钉住（纯逻辑部分在 backupCoverage / backupSecrets 单测里验证）。
const source = readFileSync(path.resolve(__dirname, '../context/OSContext.tsx'), 'utf8');

const sliceBetween = (start: string, end: string): string => {
    const from = source.indexOf(start);
    expect(from, `找不到起始锚点：${start}`).toBeGreaterThan(-1);
    const to = source.indexOf(end, from + start.length);
    expect(to, `找不到结束锚点：${end}`).toBeGreaterThan(from);
    return source.slice(from, to);
};

describe('备份模式门禁与流式脱敏接线', () => {
    it('覆盖兜底按 mode 调用，media_only 使用共享白名单，不再用裸数组', () => {
        expect(source).toContain('ensureBackupStoresCovered(storesToProcess, mode)');
        expect(source).toContain('storesToProcess = [...MEDIA_ONLY_BACKUP_STORES];');
        expect(source).not.toContain("storesToProcess = ['gallery'");
    });

    it('text_only 流式回调逐条脱敏，命中结果参与 secretsRedacted 标记', () => {
        const block = sliceBetween('const textOnlyField = mode', 'prewrittenStores[textOnlyField]');
        expect(block).toContain('stripBackupStoreItemSecrets(storeName, processedItem');
        expect(block).toContain('streamedSecretsRedacted = true');
        const tail = sliceBetween('if (stripBackupSecrets(backupData', '// 进度条停在 70%');
        expect(tail).toContain('|| streamedSecretsRedacted');
    });
});

describe('启动配置 JSON 损坏不拖垮后续加载', () => {
    it('savedApi 的 JSON.parse 包在 try/catch 里（失败 warn 并保留默认）', () => {
        const block = sliceBetween('if (savedApi) {', 'if (savedModels) {');
        const tryAt = block.indexOf('try {');
        const parseAt = block.indexOf('JSON.parse(savedApi)');
        expect(tryAt).toBeGreaterThan(-1);
        expect(parseAt).toBeGreaterThan(tryAt);
        expect(block).toContain('API config load error');
        expect(block).toContain('console.warn');
    });

    it('savedPresets 的 JSON.parse 包在 try/catch 里（失败 warn 并保留默认）', () => {
        const block = sliceBetween('if (savedPresets) {', '// 加载实时配置');
        const tryAt = block.indexOf('try {');
        const parseAt = block.indexOf('JSON.parse(savedPresets)');
        expect(tryAt).toBeGreaterThan(-1);
        expect(parseAt).toBeGreaterThan(tryAt);
        expect(block).toContain('API presets load error');
        expect(block).toContain('console.warn');
    });
});

describe('setState updater 不再夹带副作用', () => {
    it('updateCharacter 在 updater 外按 charactersRef 计算并落库', () => {
        const block = sliceBetween('const updateCharacter = async', '// ── 自主生活执行器');
        expect(block).not.toContain('setCharacters(prev =>');
        expect(block).toContain('charactersRef.current');
        expect(block).toContain('DB.saveCharacter(target).then');
    });

    it('syncBuffIntoMemory 把 markAmsgStateDirty 移到 setCharacters 之后', () => {
        const block = sliceBetween('const syncBuffIntoMemory = (', 'if (Array.isArray(detail.buffs))');
        expect(block).not.toContain('setCharacters(prev =>');
        expect(block).toContain('const prev = charactersRef.current');
        const setAt = block.indexOf('setCharacters(updated)');
        const dirtyAt = block.indexOf('markAmsgStateDirty(');
        expect(setAt).toBeGreaterThan(-1);
        expect(dirtyAt).toBeGreaterThan(setAt);
    });

    it('renameCharacterGroup 不依赖 updater 内赋值；deleteCharacterGroup 不在 updater 内保存角色', () => {
        const block = sliceBetween('const renameCharacterGroup = async', '// Group Methods');
        expect(block).not.toContain('let target');
        expect(block).toContain('characterGroupsRef.current');
        expect(block).toContain('for (const next of cleared.values()) await DB.saveCharacter(next);');
        expect(block).not.toContain('setCharacters(prev => prev.map(c => {');
    });

    it('updateTheme 异步解析后按 themeRef 最新值合并，且被更晚更新覆盖时不再回写', () => {
        const block = sliceBetween('const updateTheme = async', 'const updateApiConfig');
        expect(block).not.toContain('const newTheme = { ...theme,');
        expect(block).toContain('const baseTheme = themeRef.current;');
        expect(block).toContain('if (themeRef.current !== newTheme) return;');
    });
});
