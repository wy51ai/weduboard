// 是否为「macOS 桌面」：能调用 osascript / sips / textutil / 本机 LibreOffice 的环境。
// iPad 内嵌模式由入口脚本设置 WEDUBOARD_EMBEDDED，此时必须视为非 macOS 桌面：
// iOS 沙盒里既没有这些程序，也不允许启动子进程，相关分支应改走纯 JS / 多模态模型路径。
// 平台判断只允许出现在本文件（scripts/check-embedded.mts 会校验这一点）。
export function isMacDesktop(): boolean {
  return process.platform === 'darwin' && !process.env.WEDUBOARD_EMBEDDED;
}
