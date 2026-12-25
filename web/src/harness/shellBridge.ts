// iPad 外壳桥（与 desktopBridge 并列）。window.weduboardShell 由 ios/shell/shell.js
// 在构建 iOS 包时注入到页面最前面；桌面浏览器与桌面版不存在该对象，
// getShellBridge() 返回 null，所有依赖它的行为都是空操作。
export interface ShellBridgeApi {
  isShell: boolean;
  /** 应用挂载前等待外壳就绪（内嵌后端 serverReady / 超时降级）；非壳内不会调用。 */
  whenReady(): Promise<{ degraded?: boolean }>;
  /** 导出文件：把 Blob 交给系统分享面板（仅壳内可用；失败时回退浏览器下载）。 */
  shareFile(blob: Blob, name: string): Promise<{ completed?: boolean }>;
}

export function getShellBridge(): ShellBridgeApi | null {
  if (typeof window === 'undefined') return null;
  const api = (window as { weduboardShell?: ShellBridgeApi }).weduboardShell;
  return api?.isShell ? api : null;
}
