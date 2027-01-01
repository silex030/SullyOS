import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { installTranslateCrashGuard } from './utils/translateCrashGuard';
import { installGlobalErrorReporting } from './utils/globalErrorReporting';
import { ActiveMsgRuntime } from './utils/activeMsgRuntime';
import { KeepAlive } from './utils/keepAlive';
import { ProactiveChat } from './utils/proactiveChat';
import { VRScheduler } from './utils/vrWorld/scheduler';
import { installIOSStandaloneWorkaround } from './utils/iosStandalone';
import { installWakeListener } from './utils/proactivePushConfig';
import { LazyMotion, MotionConfig, motionFeatures } from './utils/motion';

// 未处理的 Promise 拒绝纳入 console.error 通道（OSContext 会同步写进系统日志）。
installGlobalErrorReporting();

// Register the keep-alive Service Worker early so it's ready before any AI calls.
KeepAlive.init().then(() => {
  // Resume any active proactive schedule after SW is ready
  ProactiveChat.resume();
  // Resume 「彼方」 autonomous-login schedules
  VRScheduler.resume();
  void ActiveMsgRuntime.init();
  // Record every wake the SW reports so the diagnostic panel can show "last received".
  installWakeListener();
});

installIOSStandaloneWorkaround();

// 本仓库无使用统计设施，不向任何服务器上报（2026-09-08 移除 umami 统计线）。

// 浏览器自动翻译 (Chrome/Edge 等) 会改动 React 托管的 DOM，导致 reconcile 时
// insertBefore/removeChild 抛 NotFoundError 白屏。挂载前先打护栏。详见该 util 注释。
installTranslateCrashGuard();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    <LazyMotion features={motionFeatures}>
      <MotionConfig reducedMotion="user">
        <App />
      </MotionConfig>
    </LazyMotion>
  </React.StrictMode>
);
