import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { getShellBridge } from './harness/shellBridge';
import { installInputModality } from './ui/inputModality';
import 'katex/dist/katex.min.css';
import './styles.css';
import './ux.css';
import './controls.css';
import './workspace.css';
import './bank.css';
import './harness/harness.css';

installInputModality();

// iPad 壳内先等外壳就绪（内嵌后端 serverReady，或 15 秒超时降级）再挂载应用，
// 避免启动瞬间的 /api 请求把壳页面误当接口响应；其他环境 getShellBridge() 为 null，立即挂载。
void (async () => {
  try {
    await getShellBridge()?.whenReady();
  } catch {
    /* 就绪等待失败也要进入应用（外壳侧已有降级路径） */
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
})();

// 仅非桌面端的生产构建注册离线缓存（Service Worker 需要 https 或 localhost）
const isDesktop =
  typeof window !== 'undefined' &&
  Boolean((window as { weduboardDesktop?: { isDesktop?: boolean } }).weduboardDesktop?.isDesktop);
if (!isDesktop && import.meta.env.PROD && 'serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}
