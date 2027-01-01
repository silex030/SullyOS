import { DEFAULT_ARCHIVE_PROMPTS } from '../components/chat/ChatConstants';

export interface ArchivePrompt {
    id: string;
    name: string;
    content: string;
}

/**
 * 合并默认归档提示词与 localStorage 里的用户自定义项，并解析上次选中的模板 id。
 *
 * 选中 id 的校验必须基于合并后的完整列表：自定义提示词只存在于 localStorage，
 * 用默认列表去查会把它判成失效并回退默认模板。
 */
export function resolveArchivePromptSelection(
    savedPromptsRaw: string | null,
    savedId: string | null,
): { prompts: ArchivePrompt[]; selectedId: string | null } {
    let prompts: ArchivePrompt[] = DEFAULT_ARCHIVE_PROMPTS;
    if (savedPromptsRaw) {
        try {
            const parsed = JSON.parse(savedPromptsRaw);
            prompts = [...DEFAULT_ARCHIVE_PROMPTS, ...parsed.filter((p: any) => !p.id.startsWith('preset_'))];
        } catch {
            // 自定义解析失败时退回默认模板
        }
    }
    const selectedId = savedId && prompts.some(p => p.id === savedId) ? savedId : null;
    return { prompts, selectedId };
}
