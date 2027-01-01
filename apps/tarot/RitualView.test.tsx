// @vitest-environment jsdom
/**
 * RitualView 阶段定时器回归：
 * 跳过洗牌后旧的 1900ms 洗牌定时器不得把界面拉回“发牌”，也不得把“解读”页重新拉入
 * revealing 导致重复写解读记录。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { RitualView } from './RitualView';

const dbState = vi.hoisted(() => ({ saved: [] as unknown[] }));

vi.mock('../../utils/db', () => ({
    DB: {
        saveTarotReading: async (rec: unknown) => {
            dbState.saved.push(rec);
        },
    },
}));
vi.mock('./ReadingView', () => ({ ReadingView: () => null }));
vi.mock('./TarotCards', () => ({ CardBack: () => null, FlipCard: () => null }));
vi.mock('./ZodiacRing', () => ({ ZodiacRing: () => null }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

const flatText = (): string => (container.textContent ?? '').replace(/\s+/g, '');

function buttonByText(label: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').replace(/\s+/g, '').includes(label),
    ) as HTMLButtonElement | undefined;
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    dbState.saved = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
});

describe('RitualView 跳过洗牌后的定时器清理', () => {
    it('跳过洗牌→发牌→翻开→解读：旧洗牌定时器不拉回发牌，不重复写解读', async () => {
        const onSaved = vi.fn();
        act(() => {
            root.render(
                <RitualView
                    characters={[]}
                    activeCharacterId={null}
                    userProfile={{ name: '测试' } as never}
                    apiConfig={{ baseUrl: '', apiKey: '', model: '' } as never}
                    addToast={vi.fn()}
                    dateKey="2026-10-31"
                    onSaved={onSaved}
                />,
            );
        });
        const start = buttonByText('开始洗牌');
        expect(start).toBeTruthy();
        act(() => {
            start!.click();
        });
        expect(flatText()).toContain('洗牌中');

        // 点“轻点可跳过”进入发牌。
        const skipHint = Array.from(container.querySelectorAll('p')).find((p) =>
            (p.textContent ?? '').includes('洗牌中'),
        );
        expect(skipHint).toBeTruthy();
        act(() => {
            skipHint!.click();
        });
        expect(flatText()).toContain('发牌中');

        // 发牌 3 张：1120ms 后进入翻牌（revealing）。
        act(() => {
            vi.advanceTimersByTime(1200);
        });
        expect(flatText()).toContain('已翻开');

        // 越过原洗牌定时器 1900ms：若旧定时器未清理会把界面拉回“发牌中”。
        act(() => {
            vi.advanceTimersByTime(800);
        });
        expect(flatText()).toContain('已翻开');
        expect(flatText()).not.toContain('发牌中');

        act(() => {
            buttonByText('全部翻开')!.click();
        });
        await act(async () => {
            buttonByText('查看解读')!.click();
            for (let i = 0; i < 5; i++) await Promise.resolve();
        });
        expect(onSaved).toHaveBeenCalledTimes(1);
        expect(dbState.saved).toHaveLength(1);
        expect(flatText()).toContain('再占一次');

        // 解读页停留：旧定时器不得再触发阶段回退或二次写解读。
        act(() => {
            vi.advanceTimersByTime(5000);
        });
        expect(flatText()).toContain('再占一次');
        expect(flatText()).not.toContain('发牌中');
        expect(flatText()).not.toContain('已翻开');
        expect(onSaved).toHaveBeenCalledTimes(1);
        expect(dbState.saved).toHaveLength(1);
    });
});
