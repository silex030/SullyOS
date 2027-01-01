// @vitest-environment jsdom
/**
 * FriendFeedView 评论框回归：
 * - 中文输入法组合态回车不得误提交；
 * - 单次提交 await 期间连按回车/连点发送不得重复提交。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FriendFeedView, type FriendFeedViewProps } from './FriendFeedView';
import type { FriendFeedPost } from './types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const POST: FriendFeedPost = {
    id: 'p1',
    authorId: 'me',
    authorName: '我',
    authorAvatar: '',
    text: '一条动态',
    imageRefs: [],
    createdAt: 1,
    updatedAt: 1,
    likedByMe: false,
    likeCount: 0,
    comments: [],
};

let root: Root;
let container: HTMLDivElement;

function renderView(overrides: Partial<FriendFeedViewProps> = {}): FriendFeedViewProps {
    const props: FriendFeedViewProps = {
        posts: [POST],
        identities: [{ id: 'me', name: '我', avatar: '' }],
        currentIdentityId: 'me',
        unreadCount: 0,
        unreadPostIds: [],
        error: null,
        isSaving: false,
        onSelectIdentity: vi.fn(),
        onCreatePost: vi.fn(async () => {}),
        onToggleLike: vi.fn(),
        onAddComment: vi.fn(async () => {}),
        onDeletePost: vi.fn(),
        onMarkPostRead: vi.fn(),
        onExport: vi.fn(),
        onImport: vi.fn(),
        ...overrides,
    };
    act(() => {
        root.render(React.createElement(FriendFeedView, props));
    });
    return props;
}

function commentInput(): HTMLInputElement {
    const el = container.querySelector('input[aria-label="写评论"]') as HTMLInputElement | null;
    expect(el).not.toBeNull();
    return el!;
}

function setInputValue(el: HTMLInputElement, value: string): void {
    const setter =
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set ??
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
    act(() => {
        setter?.call(el, value);
        el.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
}

function pressEnter(el: HTMLInputElement, composing = false): void {
    const event = new window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
    });
    if (composing) {
        Object.defineProperty(event, 'isComposing', { value: true });
    }
    act(() => {
        el.dispatchEvent(event);
    });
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

describe('FriendFeedView 评论提交', () => {
    it('IME 组合态按回车不提交，确认后正常回车才提交', async () => {
        const onAddComment = vi.fn(async () => {});
        renderView({ onAddComment });
        const input = commentInput();
        setInputValue(input, '中文选词中');
        pressEnter(input, true);
        await act(async () => {
            await Promise.resolve();
        });
        expect(onAddComment).not.toHaveBeenCalled();

        pressEnter(input, false);
        await act(async () => {
            await Promise.resolve();
        });
        expect(onAddComment).toHaveBeenCalledTimes(1);
        expect(onAddComment).toHaveBeenCalledWith('p1', '中文选词中');
    });

    it('提交 await 期间连按回车只提交一次，完成后可继续提交', async () => {
        let releaseFirst: (() => void) | null = null;
        const onAddComment = vi.fn(() => {
            if (onAddComment.mock.calls.length === 1) {
                return new Promise<void>((resolve) => {
                    releaseFirst = resolve;
                });
            }
            return Promise.resolve();
        });
        renderView({ onAddComment });
        const input = commentInput();
        setInputValue(input, '连发测试');
        pressEnter(input, false);
        pressEnter(input, false);
        await act(async () => {
            await Promise.resolve();
        });
        expect(onAddComment).toHaveBeenCalledTimes(1);

        await act(async () => {
            releaseFirst!();
            await Promise.resolve();
            await Promise.resolve();
        });
        setInputValue(input, '第二条');
        pressEnter(input, false);
        await act(async () => {
            await Promise.resolve();
        });
        expect(onAddComment).toHaveBeenCalledTimes(2);
        expect(onAddComment).toHaveBeenLastCalledWith('p1', '第二条');
    });
});
