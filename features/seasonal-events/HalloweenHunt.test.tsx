// @vitest-environment jsdom
/**
 * HalloweenHunt 收集/恢复竞态回归：
 * - 同一颗糖连点两次：第一次成功被租约丢弃后，第二次 not-collectible 必须回写盘上最新态并提示“已收集过”，
 *   不能卡在 0/6 并误报“活动未开始或已结束”。
 * - 收集时发现存档损坏：corrupt-blocked 必须回写损坏原始字节，恢复按钮一次即可清除（否则第一次必报恢复失败）。
 */
import { describe, expect, it } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { HalloweenHunt } from './HalloweenHunt';
import { SharedMemoryMutex } from '../room3d/mutex';
import { collectSpot, createHalloweenState, halloweenStorageKey, serializeHalloween } from './halloween';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MemStore {
    private m = new Map<string, string>();
    getItem(k: string): string | null {
        return this.m.has(k) ? this.m.get(k)! : null;
    }
    setItem(k: string, v: string): void {
        this.m.set(k, String(v));
    }
    removeItem(k: string): void {
        this.m.delete(k);
    }
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(ui: React.ReactElement): void {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
        root!.render(ui);
    });
}

function unmount(): void {
    act(() => {
        root?.unmount();
    });
    container?.remove();
    root = null;
    container = null;
}

const text = (): string => container?.textContent ?? '';

async function flushUntil(predicate: () => boolean, tries = 120): Promise<void> {
    for (let i = 0; i < tries && !predicate(); i++) {
        await act(async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 5));
        });
    }
    expect(predicate()).toBe(true);
}

describe('HalloweenHunt 竞态修复', () => {
    it('同一颗糖连点两次：回写最新态到 1/6 并提示已收集过', async () => {
        const storage = new MemStore();
        const mutex = new SharedMemoryMutex();
        mount(
            <HalloweenHunt
                charId="charRace"
                storage={storage}
                mutex={mutex}
                todayKey="2026-10-30"
            />,
        );
        const btn = container!.querySelector(
            '[aria-label="收集南瓜"]',
        ) as HTMLButtonElement | null;
        expect(btn).toBeTruthy();
        await act(async () => {
            btn!.click();
            btn!.click();
        });
        await flushUntil(() => text().includes('1/6'));
        expect(text()).toContain('1/6');
        expect(text()).toContain('这个已经收集过啦');
        expect(text()).not.toContain('活动未开始或已结束');
        unmount();
    });

    it('收集遇损坏存档：回写损坏原始字节，恢复一次即成功', async () => {
        const storage = new MemStore();
        const mutex = new SharedMemoryMutex();
        const charId = 'charCorrupt';
        const seeded = collectSpot(
            createHalloweenState(charId, 1),
            'pumpkin',
            '2026-10-30',
            2,
        ).state;
        storage.setItem(halloweenStorageKey(charId), serializeHalloween(seeded));
        mount(
            <HalloweenHunt
                charId={charId}
                storage={storage}
                mutex={mutex}
                todayKey="2026-10-30"
            />,
        );
        expect(text()).toContain('1/6');

        // 另一页/外部写入坏字节，随后本页尝试收集。
        storage.setItem(halloweenStorageKey(charId), '{broken');
        const ghost = container!.querySelector(
            '[aria-label="收集幽灵"]',
        ) as HTMLButtonElement | null;
        act(() => {
            ghost!.click();
        });
        await flushUntil(() => text().includes('已损坏'));
        const recover = Array.from(container!.querySelectorAll('button')).find(
            (b) => (b.textContent ?? '').includes('清除损坏数据'),
        ) as HTMLButtonElement | undefined;
        expect(recover).toBeTruthy();
        act(() => {
            recover!.click();
        });
        await flushUntil(() => text().includes('已清除损坏数据'));
        expect(text()).toContain('已清除损坏数据，从空白进度重新开始');
        expect(text()).not.toContain('恢复失败');
        expect(storage.getItem(halloweenStorageKey(charId))).toBeNull();
        unmount();
    });
});
