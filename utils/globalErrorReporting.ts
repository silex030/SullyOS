/**
 * 全局未处理 Promise 拒绝兜底。
 *
 * AppErrorBoundary 只接渲染期异常，OSContext 只接管 console.error；散落各处的
 * fire-and-forget Promise 失败（没写 .catch）此前只留在浏览器控制台，系统日志里看不到。
 * 这里把 unhandledrejection 的原因交给 console.error —— OSContext 已把 console.error
 * 同时写入系统日志（type: 'error'），因此不引入第二条上报通道，也不额外展示错误面板。
 *
 * 监听器内任何异常都必须吞掉：监听器抛错会生成新的 unhandledrejection，形成循环。
 */

let installed = false;

const describeReason = (reason: unknown): string | Error => {
    if (reason instanceof Error) return reason;
    if (typeof reason === 'string') return reason;
    try {
        return String(reason);
    } catch {
        return '无法序列化的 Promise 拒绝原因';
    }
};

export const installGlobalErrorReporting = (): void => {
    if (installed) return;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    installed = true;

    window.addEventListener('unhandledrejection', (event) => {
        try {
            const described = describeReason((event as PromiseRejectionEvent).reason);
            if (described instanceof Error) {
                console.error('[UnhandledRejection]', described);
            } else {
                console.error(`[UnhandledRejection] ${described}`);
            }
        } catch {
            // console.error 被替换/失效时也不能让监听器抛错。
        }
    });
};
