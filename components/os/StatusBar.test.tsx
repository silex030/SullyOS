// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import StatusBar from './StatusBar';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../context/OSContext', () => ({
    useOS: () => ({
        virtualTime: { hours: 12, minutes: 34 },
        theme: { contentColor: '#ffffff', skin: 'default', statusBarMode: 'standard' },
        systemLogs: [],
        clearLogs: vi.fn(),
    }),
}));

type Listener = (event: Event) => void;

function makeBattery(initial: { level: number; charging: boolean }) {
    const listeners = new Map<string, Set<Listener>>();
    const battery = {
        level: initial.level,
        charging: initial.charging,
        addEventListener: vi.fn((type: string, listener: Listener) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(listener);
        }),
        removeEventListener: vi.fn((type: string, listener: Listener) => {
            listeners.get(type)?.delete(listener);
        }),
        emit(type: string) {
            for (const listener of listeners.get(type) ?? []) listener(new Event(type));
        },
        listenerCount(type: string) {
            return listeners.get(type)?.size ?? 0;
        },
    };
    return battery;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete (navigator as any).getBattery;
});

function installBatteryStub(getBattery: () => Promise<any>) {
    Object.defineProperty(navigator, 'getBattery', {
        value: getBattery,
        configurable: true,
    });
}

describe('StatusBar 电池监听', () => {
    it('getBattery 解析前卸载：不再注册监听', async () => {
        const battery = makeBattery({ level: 0.42, charging: true });
        let resolveBattery!: (b: typeof battery) => void;
        installBatteryStub(() => new Promise(resolve => { resolveBattery = resolve; }));

        act(() => root.render(createElement(StatusBar)));
        act(() => root.unmount());
        await act(async () => {
            resolveBattery(battery);
            await Promise.resolve();
        });

        expect(battery.addEventListener).not.toHaveBeenCalled();
    });

    it('解析后更新电量，卸载时移除全部监听且不再响应事件', async () => {
        const battery = makeBattery({ level: 0.42, charging: true });
        installBatteryStub(() => Promise.resolve(battery));

        await act(async () => {
            root.render(createElement(StatusBar));
            await Promise.resolve();
        });

        expect(container.textContent).toContain('42%');
        expect(battery.listenerCount('levelchange')).toBe(1);
        expect(battery.listenerCount('chargingchange')).toBe(1);

        await act(async () => {
            battery.level = 0.9;
            battery.emit('levelchange');
        });
        expect(container.textContent).toContain('90%');

        act(() => root.unmount());
        expect(battery.removeEventListener).toHaveBeenCalledWith('levelchange', expect.any(Function));
        expect(battery.removeEventListener).toHaveBeenCalledWith('chargingchange', expect.any(Function));
        expect(battery.listenerCount('levelchange')).toBe(0);
        expect(battery.listenerCount('chargingchange')).toBe(0);
    });
});
