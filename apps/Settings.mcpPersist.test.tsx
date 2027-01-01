// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement, act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { McpServersCard } from './Settings';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../context/OSContext', () => ({
    useOS: () => ({ characters: [], groups: [] }),
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
});

function setInputValue(el: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    act(() => {
        setter?.call(el, value);
        el.dispatchEvent(new window.Event('input', { bubbles: true }));
        el.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
}

describe('McpServersCard 设置持久化', () => {
    it('StrictMode 下修改设置只落盘一次，且状态与存储一致', () => {
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
        act(() => {
            root.render(createElement(StrictMode, null, createElement(McpServersCard, { addToast: vi.fn() })));
        });

        const numberInputs = Array.from(container.querySelectorAll('input[type="number"]')) as HTMLInputElement[];
        expect(numberInputs.length).toBeGreaterThanOrEqual(1);
        setInputValue(numberInputs[0], '9');

        const saves = setItemSpy.mock.calls.filter(([key]) => key === 'aetheros.mcp.settings');
        expect(saves).toHaveLength(1);
        expect(JSON.parse(localStorage.getItem('aetheros.mcp.settings')!).maxToolLoops).toBe(9);
        expect(numberInputs[0].value).toBe('9');
    });
});
