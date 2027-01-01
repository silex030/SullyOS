// @vitest-environment jsdom
/**
 * DateSettings 阅读样式分享草稿稳定性回归：
 * 父级重渲染（如 DateSession 打字机 20ms 刷新）时传入 SharePanel 的 current 必须引用稳定，
 * 不能把用户已导入的预览草稿重置回主题派生值。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import DateSettings from './DateSettings';
import type { CharacterProfile } from '../../types';

vi.mock('../../context/OSContext', () => ({
    useOS: () => ({
        updateCharacter: vi.fn(),
        addToast: vi.fn(),
        userProfile: { name: '测试用户', avatar: '' },
    }),
}));
vi.mock('../../utils/blobRef', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../utils/blobRef')>();
    return {
        ...actual,
        putImageBlob: vi.fn(async () => 'blobref:x'),
        useBlobRefUrl: () => '',
    };
});
vi.mock('../../utils/file', () => ({
    processImageToBlob: vi.fn(),
}));
vi.mock('../os/TokenImg', () => ({ default: () => null }));
vi.mock('./ObserveSettings', () => ({ default: () => null }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHAR = {
    id: 'char-date-1',
    name: '苏利',
    avatar: '',
    dateBackground: '',
    dateLightReading: false,
} as unknown as CharacterProfile;

let root: Root;
let container: HTMLDivElement;

async function flushUntil(predicate: () => boolean, tries = 80): Promise<void> {
    for (let i = 0; i < tries && !predicate(); i++) {
        await act(async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 5));
        });
    }
    expect(predicate()).toBe(true);
}

function previewTarget(): HTMLElement {
    const el = container.querySelector('[data-testid="ap-share-preview-target"]') as HTMLElement | null;
    expect(el).not.toBeNull();
    return el!;
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('DateSettings 阅读样式分享草稿', () => {
    it('父级重渲染不重置已导入的预览草稿', async () => {
        const render = () => {
            act(() => {
                root.render(React.createElement(DateSettings, { char: CHAR, onBack: vi.fn() }));
            });
        };
        render();
        const input = container.querySelector(
            'input[aria-label="导入分享包"]',
        ) as HTMLInputElement | null;
        expect(input).not.toBeNull();

        const { buildSharePackage, serializeSharePackage } = await import(
            '../../features/appearance-sharing/package'
        );
        const imported = {
            background: '#123456',
            foreground: '#fedcba',
            accent: '#abcdef',
            fontFamily: 'sans' as const,
            fontSizePx: 20,
            lineHeight: 1.8,
            borderRadiusPx: 18,
        };
        const text = serializeSharePackage(buildSharePackage(imported, 'date-reading'));
        const fakeFile = {
            name: 'date-style.json',
            size: text.length,
            text: async () => text,
        } as unknown as File;
        Object.defineProperty(input!, 'files', { configurable: true, value: [fakeFile] });
        act(() => {
            input!.dispatchEvent(new window.Event('change', { bubbles: true }));
        });
        await flushUntil(
            () => previewTarget().style.getPropertyValue('--ap-share-bg') === '#123456',
        );
        expect(previewTarget().style.getPropertyValue('--ap-share-radius')).toBe('18px');

        // 模拟父级高频重渲染：char 引用与字段完全不变，只重新 render DateSettings。
        render();
        await act(async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
        });
        expect(previewTarget().style.getPropertyValue('--ap-share-bg')).toBe('#123456');
        expect(previewTarget().style.getPropertyValue('--ap-share-radius')).toBe('18px');
        expect(container.textContent).toContain('已选文件：date-style.json');
    });
});
