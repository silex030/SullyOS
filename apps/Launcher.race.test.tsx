// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

const h = vi.hoisted(() => ({
    os: {
        openApp: vi.fn(),
        characters: [
            { id: 'c1', name: 'Alpha', description: 'desc-a', avatar: '' },
            { id: 'c2', name: 'Beta', description: 'desc-b', avatar: '' },
        ],
        activeCharacterId: 'c1',
        theme: { contentColor: '#fff', skin: 'default', wallpaper: '' },
        updateTheme: vi.fn(),
        lastMsgTimestamp: 1,
        isDataLoaded: true,
        unreadMessages: {},
        virtualTime: { hours: 9, minutes: 0 },
    },
    getMessagesByCharId: vi.fn(),
    getAllAnniversaries: vi.fn(),
    getDailyScheduleForChar: vi.fn(),
    scheduleProps: [] as any[],
}));

vi.mock('../context/OSContext', () => ({
    useOS: () => h.os,
    isPaperWallpaper: () => false,
}));

vi.mock('../context/LauncherLayoutContext', () => ({
    useLauncherLayout: () => ({
        gridApps: [],
        dockApps: [],
        editing: false,
        beginEdit: vi.fn(),
        finishEdit: vi.fn(),
        drop: vi.fn(),
    }),
}));

vi.mock('../hooks/useLauncherDrag', () => ({
    useLauncherDrag: () => ({
        handlers: {},
        clearDropTarget: () => {},
        cancelDrag: () => {},
        suppressClickUntil: { current: 0 },
    }),
}));

vi.mock('../hooks/useLocalDateKey', () => ({
    useLocalDateKey: () => '2027-01-01',
}));

vi.mock('../utils/db', () => ({
    DB: {
        getMessagesByCharId: h.getMessagesByCharId,
        getAllAnniversaries: h.getAllAnniversaries,
    },
}));

vi.mock('../utils/dailySchedule', () => ({
    getDailyScheduleForChar: h.getDailyScheduleForChar,
}));

vi.mock('../components/os/AppIcon', () => ({ default: () => null }));
vi.mock('../components/desktop/DesktopAppGrid', () => ({ DesktopAppGrid: () => null }));
vi.mock('../components/os/TokenImg', () => ({ default: () => null }));
vi.mock('../components/os/NowPlayingSquareWidget', () => ({ default: () => null }));
vi.mock('../components/os/MobileGameHome', () => ({ default: () => null }));
vi.mock('../components/os/TamagotchiHome', () => ({ default: () => null }));
vi.mock('../components/os/CompanionHome', () => ({ default: () => null }));
vi.mock('../components/schedule/ScheduleHomeWidget', () => ({
    ScheduleHomeWidget: (props: any) => {
        h.scheduleProps.push(props);
        return createElement('div', { 'data-testid': 'schedule-widget' }, props.schedule?.id ?? 'none');
    },
    ScheduleFullscreenViewer: () => null,
}));

import Launcher from './Launcher';

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
    h.os.activeCharacterId = 'c1';
    h.os.characters = [
        { id: 'c1', name: 'Alpha', description: 'desc-a', avatar: '' },
        { id: 'c2', name: 'Beta', description: 'desc-b', avatar: '' },
    ];
    h.getMessagesByCharId.mockReset();
    h.getAllAnniversaries.mockReset();
    h.getDailyScheduleForChar.mockReset();
    h.getAllAnniversaries.mockResolvedValue([]);
    h.scheduleProps.length = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('Launcher 异步加载竞态', () => {
    it('快速切换角色后，旧角色的消息/日程晚返回不会覆盖新角色数据', async () => {
        const msgsC1 = deferred<any[]>();
        const msgsC2 = deferred<any[]>();
        const schedC1 = deferred<any>();
        const schedC2 = deferred<any>();
        h.getMessagesByCharId.mockImplementation((id: string) => (id === 'c1' ? msgsC1.promise : msgsC2.promise));
        h.getDailyScheduleForChar.mockImplementation((char: any) => (char.id === 'c1' ? schedC1.promise : schedC2.promise));

        act(() => root.render(createElement(Launcher, { desktop: true })));
        h.os.activeCharacterId = 'c2';
        act(() => root.render(createElement(Launcher, { desktop: true })));

        await act(async () => {
            msgsC2.resolve([{ id: 1, charId: 'c2', role: 'assistant', type: 'text', content: 'beta-last' }]);
            schedC2.resolve({ id: 'sched-c2' });
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(container.textContent).toContain('beta-last');
        expect(h.scheduleProps[h.scheduleProps.length - 1].schedule?.id).toBe('sched-c2');

        await act(async () => {
            msgsC1.resolve([{ id: 2, charId: 'c1', role: 'assistant', type: 'text', content: 'alpha-stale' }]);
            schedC1.resolve({ id: 'sched-c1' });
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(container.textContent).toContain('beta-last');
        expect(container.textContent).not.toContain('alpha-stale');
        expect(h.scheduleProps[h.scheduleProps.length - 1].schedule?.id).toBe('sched-c2');
    });
});
