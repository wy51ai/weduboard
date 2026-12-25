import { getShellBridge } from '../harness/shellBridge';
import { safeFileName } from '../exam/paperOps';

/**
 * 保存导出的文件：iPad 壳内走系统分享面板（WKWebView 会丢弃 <a download> 的 blob 下载）；
 * 其他环境沿用浏览器下载。分享面板取消时静默返回，不报错。
 */
export async function downloadBlob(blob: Blob, name: string) {
  const shell = getShellBridge();
  if (shell) {
    try {
      await shell.shareFile(blob, name);
      return;
    } catch {
      /* 分享面板不可用（未接入/数据无效）：回退到浏览器下载路径 */
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

export function safeName(s: string, fallback = '板书') {
  return safeFileName(s, fallback);
}

export function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}
