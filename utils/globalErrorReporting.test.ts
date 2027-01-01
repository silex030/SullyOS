// @vitest-environment jsdom

import { describe, it, expect, vi, afterEach } from 'vitest';
import { installGlobalErrorReporting } from './globalErrorReporting';

function dispatchRejection(reason: unknown): void {
    const event = new Event('unhandledrejection');
    Object.defineProperty(event, 'reason', { value: reason });
    window.dispatchEvent(event);
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('installGlobalErrorReporting', () => {
    it('把 unhandledrejection 的 Error 原因经 console.error 报出', () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        installGlobalErrorReporting();
        const err = new TypeError('boom');
        dispatchRejection(err);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith('[UnhandledRejection]', err);
    });

    it('非 Error 原因转成字符串；无法序列化的对象不会让监听器抛错', () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        installGlobalErrorReporting();
        dispatchRejection('plain failure');
        expect(spy).toHaveBeenLastCalledWith('[UnhandledRejection] plain failure');

        const unprintable = Object.create(null);
        dispatchRejection(unprintable);
        expect(spy).toHaveBeenLastCalledWith('[UnhandledRejection] 无法序列化的 Promise 拒绝原因');
    });

    it('重复安装只注册一次监听', () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        installGlobalErrorReporting();
        installGlobalErrorReporting();
        dispatchRejection(new Error('once'));
        expect(spy).toHaveBeenCalledTimes(1);
    });
});
