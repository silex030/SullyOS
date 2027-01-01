import { describe, it, expect } from 'vitest';
import { DEFAULT_ARCHIVE_PROMPTS } from '../components/chat/ChatConstants';
import { resolveArchivePromptSelection } from './archivePromptSelection';

describe('resolveArchivePromptSelection', () => {
    it('没有自定义项时用默认模板，预设 id 仍可选中', () => {
        const { prompts, selectedId } = resolveArchivePromptSelection(null, 'preset_diary');
        expect(prompts).toEqual(DEFAULT_ARCHIVE_PROMPTS);
        expect(selectedId).toBe('preset_diary');
    });

    it('自定义提示词合并进列表，并能被保存的选中 id 命中', () => {
        const custom = [{ id: 'custom_1', name: '我的模板', content: 'hello' }];
        const { prompts, selectedId } = resolveArchivePromptSelection(JSON.stringify(custom), 'custom_1');
        expect(prompts).toEqual([...DEFAULT_ARCHIVE_PROMPTS, ...custom]);
        expect(selectedId).toBe('custom_1');
    });

    it('同 id 的 preset 条目被忽略，失效 id 返回 null', () => {
        const raw = JSON.stringify([
            { id: 'preset_diary', name: 'fake', content: 'fake' },
            { id: 'custom_2', name: '自定义', content: 'x' },
        ]);
        expect(resolveArchivePromptSelection(raw, 'preset_diary').selectedId).toBe('preset_diary');
        expect(resolveArchivePromptSelection(raw, 'custom_2').selectedId).toBe('custom_2');
        expect(resolveArchivePromptSelection(raw, 'missing').selectedId).toBeNull();
    });

    it('自定义 JSON 损坏时退回默认列表并保留预设选中', () => {
        const { prompts, selectedId } = resolveArchivePromptSelection('{not json', 'preset_rational');
        expect(prompts).toEqual(DEFAULT_ARCHIVE_PROMPTS);
        expect(selectedId).toBe('preset_rational');
    });
});
