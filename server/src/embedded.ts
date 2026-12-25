// iPad 内嵌模式的后端启动入口（由 ios/node/entry.cjs 动态导入并调用）。
// 与桌面版直接 startServer 的差异：
// - 数据库放在应用沙盒数据目录（Node 插件 app.datadir()），不依赖仓库布局；
// - 监听 127.0.0.1 随机端口；每次启动生成随机令牌，/api 一律要求 X-Desktop-Token；
// - 只允许应用自身页面（capacitor://localhost）跨域访问；不托管前端（页面来自应用打包资源）；
// - 关闭请求日志（进程内高频自动保存没有输出终端）。
// 入口脚本必须先设置 WEDUBOARD_EMBEDDED=ios，使 macOS 桌面专属分支（isMacDesktop）全部关闭。
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { startServer, type StartServerOptions } from './start.js';

export interface StartEmbeddedOptions {
  /** 应用沙盒内的可写数据目录（Node 插件 app.datadir()）。 */
  dataDir: string;
  /** 应用自身页面的来源；默认 Capacitor 9 WebView 的 capacitor://localhost。 */
  corsOrigin?: string;
  appVersion?: string;
}

export async function startEmbedded(opts: StartEmbeddedOptions) {
  const token = randomBytes(24).toString('base64url');
  const serverOpts: StartServerOptions = {
    port: 0,
    host: '127.0.0.1',
    dbPath: join(opts.dataDir, 'weduboard.sqlite'),
    serveWeb: false,
    desktopToken: token,
    corsOrigin: opts.corsOrigin ?? 'capacitor://localhost',
    appVersion: opts.appVersion,
    logger: false,
  };
  const started = await startServer(serverOpts);
  return { app: started.app, repo: started.repo, port: started.port, token, close: started.close };
}
