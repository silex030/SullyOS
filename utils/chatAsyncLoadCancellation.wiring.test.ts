import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Chat 组件体量大、依赖多，不整页渲染；这里钉住三处异步加载 effect 的取消守卫，
// 防止后续重构把「切角色/重开弹窗后旧结果覆盖新状态」的竞态带回来。
const chatSource = readFileSync(path.resolve(__dirname, '../apps/Chat.tsx'), 'utf8');

function block(startMarker: string, endMarker: string): string {
    const start = chatSource.indexOf(startMarker);
    const end = chatSource.indexOf(endMarker, start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return chatSource.slice(start, end);
}

describe('Chat 异步加载竞态取消守卫', () => {
    it('自动日程读取：切换后忽略旧角色的 getDailyScheduleForChar 结果', () => {
        const blockSource = block('// Auto-generate daily schedule', '// 每次真正打开聊天设置');
        expect(blockSource).toContain('let cancelled = false;');
        expect(blockSource).toContain('if (cancelled) return;');
        expect(blockSource).toContain('return () => { cancelled = true; };');
    });

    it('历史管理器全量消息：关闭/切角色后忽略旧的查询结果', () => {
        const blockSource = block('// Load all messages when history-manager modal opens', "const savedPrompts = localStorage.getItem");
        expect(blockSource).toContain('let cancelled = false;');
        expect(blockSource).toContain('if (!cancelled) setAllHistoryMessages(allMsgs);');
        expect(blockSource).toContain('return () => { cancelled = true; };');
    });

    it('打开日程弹窗加载：切角色/重开时旧结果不落状态', () => {
        const blockSource = block('// Load schedule when modal opens', '// 日程表随 fire_pack 一起上云');
        expect(blockSource).toContain('let cancelled = false;');
        expect(blockSource).toContain('if (!cancelled) setScheduleData(s);');
        expect(blockSource).toContain('return () => { cancelled = true; };');
        expect(blockSource).toContain('activeCharacterId');
    });

    it('后台生成的日程晚返回时不覆盖当前角色显示', () => {
        const blockSource = block('const generateDailySchedule = async', 'const handleScheduleStyleChange');
        expect(blockSource).toContain('if (targetChar.id === activeCharIdRef.current) setScheduleData(result);');
    });

    it('归档提示词选中 id 基于合并后的模板列表校验', () => {
        expect(chatSource).toContain('resolveArchivePromptSelection(');
        expect(chatSource).not.toContain('archivePrompts.some(p => p.id === savedId)');
    });
});
