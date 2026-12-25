// WeduBoard iPad 内嵌后端入口（Capawesome Node 24 运行时）。
// 由 @capawesome/capacitor-nodejs（startMode: auto）在应用启动时以
// `node <bundle>/public/nodejs/entry.cjs` 启动；NODE_PATH 指向插件内置的 bridge 模块。
// 约定（见 openspec/changes/add-ipad-build/design.md 决策 2）：
// - require('bridge') 即视为 Node 就绪；这只代表进程起来了，不代表服务已在监听；
// - 监听完成后发送一次 serverReady { port, token }，失败发送 serverError { message }；
//   原生层以 retainUntilConsumed 保留最后一条消息，页面随时注册监听器都能收到；
// - Node 在一次应用生命周期内只能启动一次，启动失败只能提示重新打开应用；
// - 应用退到后台：原生层用 beginBackgroundTask 等待本入口释放 pause 锁
//   （SQLite 写入是同步的，没有半截写入），回到前台后由页面补发待同步改动。
'use strict';

process.env.WEDUBOARD_EMBEDDED = 'ios'; // iPad 内嵌模式：isMacDesktop() 关闭 macOS 桌面专属分支

const path = require('node:path');
const { app, channel } = require('bridge');

// nodejs-mobile 的 V8 以 jitless 构建（无 WebAssembly 全局），undici fetch 依赖 llhttp.wasm
// 无法加载，出站请求全部报「WebAssembly is not defined」。特性检测后用 node:http(s) 垫片接管。
if (typeof WebAssembly === 'undefined') {
  require('./fetch-shim.cjs').installFetchShim();
  console.log('[weduboard] 运行时无 WebAssembly（jitless 构建）：已启用 node:http fetch 垫片');
} else {
  console.log('[weduboard] 运行时 WebAssembly 可用：使用 Node 内置 fetch');
}

// 后台挂起：立即释放锁（没有进行中的异步写入需要等待）
app.on('pause', (lock) => {
  try {
    lock.release();
  } catch {
    /* 锁已释放 */
  }
});

let reported = false;
function report(eventName, payload) {
  if (reported) return;
  reported = true;
  try {
    channel.post(eventName, payload);
  } catch {
    /* 通道不可用时仅记录，页面会走 15 秒超时降级 */
  }
}

function fail(err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error('[weduboard] 内嵌后端启动失败：' + message);
  report('serverError', { message });
}

process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

(async () => {
  try {
    const dataDir = app.datadir();
    try {
      process.chdir(dataDir);
    } catch {
      /* 数据库路径是绝对路径，切换失败不影响启动 */
    }
    const { startEmbedded } = await import(path.join(__dirname, 'dist', 'embedded.js'));
    const embedded = await startEmbedded({ dataDir, appVersion: require('./package.json').version });
    report('serverReady', { port: embedded.port, token: embedded.token });
    console.log('[weduboard] 内嵌后端已就绪：127.0.0.1:' + embedded.port);
  } catch (err) {
    fail(err);
  }
})();
