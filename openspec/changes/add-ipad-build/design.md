# 设计：iPad 版本

## 背景

动机见 proposal.md 的「为什么」。下面只列直接决定方案走向的现状与外部事实。

**项目现状（已读代码确认）**

- **页面与后端之间只有 HTTP 一种耦合**。前端所有服务请求都是相对路径 `/api/...` 上的 `fetch`，入口共 6 处：`persistence/api.ts`、`ai/api.ts`、`harness/api.ts`、`bank/api.ts`、`knowledge/api.ts`、`ai/ModelStatus.tsx`。持久化层已区分「离线」（`OfflineError`，改动进待同步队列）和「服务器报错」；浏览器里的 IndexedDB 只是离线镜像加待同步队列，正本在服务端 SQLite。
- **桌面版已有「应用内启动后端」的先例**。`desktop-bun` 在应用进程内调用 `startServer()` 启动同一个 Fastify 服务，监听 `127.0.0.1`；preload 脚本包装 `window.fetch`，给同源 `/api/*` 请求加 `X-Desktop-Token`，令牌只保存在闭包里。
- **服务端的依赖都是纯 JS**（`fastify`、`@fastify/static`、`zod`），但代码依赖 Node ≥ 22.13 的 `node:sqlite` 和 `process.loadEnvFile`；服务端没有任何跨域配置。
- **白板输入层已经支持触控笔**：`board/interaction.ts` 按 `pointerType === 'pen'` 取压感、使用带 `typeof` 保护的 `getCoalescedEvents()` 和 `setPointerCapture`，检测到笔后自动开启「仅笔书写」；画布 `touch-action: none`，已阻止 iOS 的 `gesturestart`。
- **导出走浏览器下载**：`export/download.ts` 的 `downloadBlob()`，加上 `ui/Menu.tsx`、`ui/BackupDialog.tsx`、`bank/bankOps.ts` 三处自建的 `<a download>`。
- **布局大量使用 `position: fixed; inset: 0`**（`.app`、`.canvas-wrap`、工具栏、弹层、提示条），没有任何安全区处理。

**外部事实（调研与读包确认）**

- 官方 `nodejs-mobile` 停在 Node 18.20.4，跑不了本项目后端。`@capawesome/capacitor-nodejs@0.4.0` 内嵌 Capawesome 维护的 Node 24.5.0（`v24.5.0-capawesome.1`，预发布标签），其构建脚本把 `libsqlite` 打进了运行时；插件要求 Capacitor ≥ 9、只支持 Swift Package Manager、iOS 16 及以上。运行时 zip（76.6 MB）在 `npm install` 时从 GitHub 下载并校验 SHA-256，缓存于 `~/.cache/capawesome-capacitor-nodejs`。iOS 上 V8 以 `--jitless` 运行。
- Capacitor 9.2.0：命令行要求 Node ≥ 24；应用根目录就是执行 `cap` 命令时的工作目录；`ios.path` 可以把原生工程放到别的位置；默认模板是 SPM（不需要 CocoaPods）；`cap sync` 把 `webDir` 复制进工程。模板默认同时面向 iPhone 和 iPad（`TARGETED_DEVICE_FAMILY = "1,2"`）。
- **Capacitor 的路由对任何无扩展名路径都返回 `index.html`，状态码 200**。也就是说在壳内，`/api/...` 的相对路径请求会拿到一段 HTML。
- WKWebView 会丢弃 `<a download>` 加 blob URL 的下载；Service Worker 在自定义 scheme 下不可用（`main.tsx` 的注册已带 `.catch`）。Safari / WKWebView 从 18.2 起才有 `getCoalescedEvents`，不支持 `pointerrawupdate`。
- Capacitor 在页面开头注入的桥接脚本会暴露全局对象 `window.Capacitor`，其中有 `nativePromise(插件名, 方法, 参数)` 和 `addListener(插件名, 事件名, 回调)`。

## 目标 / 非目标

**目标：**

- iPad 相关的工程、配置、脚本、原生代码全部放在 `ios/`；根目录、`web/`、`server/` 只做与平台无关的小改动。
- `web/`、`server/` 不新增依赖，根锁文件不变。
- 共享代码的改动在桌面版和浏览器版上是空操作。
- 几个最大的未知项（内嵌 Node 能否启动并被页面访问、跨域与 ATS、Pencil 事件）排在最前面用最小代价验证；验证失败时能退回纯离线方案，且不推翻已完成的部分。

**非目标：**

- 不追求在 iPad 上复现 macOS 桌面专属能力（PDFKit、Vision 本地识别、`sips`、`textutil`）。
- 不做内容延伸到安全区下方的沉浸式布局。
- 不把 Capacitor 的 JS 依赖引入 `web/`（见决策 3）。
- 不抽象通用外壳层：`web/` 只暴露本次用到的两个钩子（等待就绪、保存文件）。

## 决策

### 决策 1：用 Capacitor 9 打包，应用根目录放在 `ios/`

**做法**：`ios/` 是一个独立的 npm 项目（自己的 `package.json`、锁文件、`node_modules`），同时是 Capacitor 的应用根目录。`capacitor.config.ts` 中 `webDir: 'www'`（即 `ios/www`，构建时生成）、`ios.path: '.'`（Xcode 工程和 Swift Package 直接生成在 `ios/` 下）。`ios/` 不加入根目录的 npm workspaces。

**理由**

- 这是唯一一条「把现成网页装进原生壳」的成熟路径，Xcode 工程由 `cap add ios` 生成，不必手写应用层 Swift 代码。
- SPM 模板不需要 CocoaPods（本机没有 `pod`）。
- `webDir` 指向 `ios/www` 而不是 `../web/dist`：桌面版打包会把 `web/dist` 整个复制进安装包，如果把内嵌后端放进 `web/dist/nodejs/`，它会被一起带进桌面版。
- 不进根 workspaces：`@capawesome/capacitor-nodejs` 的 `postinstall` 会下载 76.6 MB 的运行时，放进根 workspaces 会让每次 `npm install`（包括 CI）都去下载。

**备选**

- *手工搭 Xcode 工程、自己嵌 WKWebView*：可控，但资源加载、插件桥、生命周期都要自己写，成本高得多。
- *Capacitor 应用根目录放在仓库根目录*：会在根目录生成平台目录和配置文件并改动根锁文件，与「都放到 `ios/`」的要求冲突。
- *Electron / Tauri*：都没有 iOS 目标。

**`ios/` 的目录规划**

```
ios/
├── README.md              # 前置条件、构建与安装步骤、真机验收清单
├── package.json           # Capacitor 应用根：@capacitor/cli、@capacitor/core、@capacitor/ios、@capawesome/capacitor-nodejs
├── capacitor.config.ts    # appId 'com.weduboard.ipad'，webDir: 'www'，ios.path: '.'，ios.contentInset: 'automatic'
├── .gitignore             # www/、node_modules/、Xcode 用户数据等
├── scripts/
│   └── prepare.mjs        # 暂存网页 → 注入 shell.js → 组装内嵌后端 → cap sync
├── shell/
│   └── shell.js           # 注入到页面的适配层（无依赖的普通脚本，不需要构建）
├── plugins/
│   └── WeduBoardPad/      # 本地 Capacitor 插件（Swift Package）：系统分享面板、回到前台通知
├── node/
│   ├── package.json       # 内嵌后端工程清单（type: module、main、version）
│   └── entry.cjs          # Node 入口：require('bridge') → 启动后端 → 上报地址与令牌
├── App/                   # `cap add ios` 生成的 Xcode 工程与 Swift Package（目录名以命令生成结果为准）
└── www/                   # 构建中间产物，不入库
```

### 决策 2：内嵌后端 = Capawesome 的 Node 24 运行时 + 现有服务端代码

**做法**：`ios/node/entry.cjs` 是 Node 入口。它先 `require('bridge')` 取得应用数据目录 `app.datadir()`（可写），设置环境变量 `WEDUBOARD_EMBEDDED=ios` 并把工作目录切到数据目录，再动态导入服务端新增的 `startEmbedded()`，成功后 `channel.post('serverReady', { port, token })`，失败则 `channel.post('serverError', { message })`。入口还注册 `uncaughtException` / `unhandledRejection` 的记录兜底，避免一次意外让后端静默退出。

服务端只增加三样东西：

1. `startEmbedded()`：对 `startServer()` 的一层薄封装——`port: 0`（随机端口）、`host: '127.0.0.1'`、数据库放在应用数据目录、`serveWeb: false`、随机访问令牌、关闭请求日志，返回 `{ port, token }`。
2. 仅内嵌模式启用的跨域钩子（决策 4）。
3. 「macOS 桌面」判定（决策 5）。

内嵌后端工程由 `scripts/prepare.mjs` 组装到 `ios/www/nodejs/`：复制 `server/dist/` 和生产依赖（`fastify`、`@fastify/static`、`zod` 及其传递依赖）。工程的 `package.json` 写 `"type": "module"`（服务端产物是 ESM）和入口 `main`，并带上与根 `package.json` 相同的 `version`——服务端的版本号就是从 `package.json` 读的。

**理由**：桌面版已经是「应用内启动同一个服务端」的结构，iPad 只是把宿主从 Bun 换成 Node 24；服务接口、数据格式、检查脚本全部复用。

**备选**

- *官方 `nodejs-mobile`（Node 18.20.4）*：`node:sqlite`、`process.loadEnvFile` 都不可用，要换掉 SQLite 绑定并降级多处代码，不划算。
- *把后端改成能在 Bun 上跑再嵌 Bun*：Bun 没有 iOS 编译目标。
- *纯离线，不内嵌后端*：改动最少，但 AI 出题、题库导入、知识图谱、历史版本在 iPad 上全部不可用。保留为验证失败时的回退方案。
- *连接外部服务器*：要求电脑常开，与「iPad 独立使用」的目标相悖。

**入口脚本的几条约定（依据插件源码）**

- 插件在 `auto` 模式下于应用启动时拉起 Node；入口 `require('bridge')` 之后插件就触发 JS 侧的 `ready` 事件。这只表示 Node 进程起来了，**不表示服务已在监听**，所以必须再发一条自己的 `serverReady`。
- 原生侧以 `retainUntilConsumed: true` 保留最后一条消息，直到页面注册监听器。因此入口只在结束时发一条 `serverReady` 或 `serverError`，中间状态不占用这条通道。
- Node 在一次应用生命周期内只能启动一次、不能重启，所以后端启动失败时只能提示用户重新打开应用——规格里的提示文案即由此而来。
- 应用进入后台时，原生层用 `beginBackgroundTask` 等待入口释放 pause 锁。入口在 `pause` 事件里直接释放（SQLite 写入是同步的，不存在半截写入）。

### 决策 3：iPad 专属的页面逻辑放在 `ios/shell/shell.js`，`web/` 只暴露两个钩子

**做法**：构建时把一段无依赖的普通脚本 `ios/shell/shell.js` 以同步 `<script>` 注入到 `index.html` 的最前面，先于应用模块执行。它负责四件事：

1. **就绪门**：监听 Node 插件的 `serverReady` / `serverError` 消息，拿到 `port` 和 `token`（保存在闭包里，不挂到 `window`）；在页面里放一个「正在启动…」的启动画面；对外提供 `window.weduboardShell.whenReady()`，超过 15 秒未就绪则放行并进入降级。
2. **fetch 包装**（仿 `desktop-bun/src/bun/preload.ts`）：只拦截相对路径的 `/api/*` 请求。未就绪时直接拒绝（应用的 `request()` 会把它转成 `OfflineError`，不发网络请求）；就绪后改写成 `http://127.0.0.1:<port>/api/...` 并加上 `X-Desktop-Token`。
3. **保存文件**：`window.weduboardShell.shareFile(blob, name)`，把 Blob 转成 base64 调用本地插件的 `share` 方法。
4. **回到前台的通知**：订阅本地插件的 `resume` 事件，在页面上派发一次 `online` 事件，复用存储层现有的重试入口（`storage.ts` 已监听 `online` 并补发队列）。

与原生插件的通信直接用页面里已有的 `window.Capacitor.nativePromise` / `addListener`，不依赖 `@capacitor/core`。

`web/` 的改动：

- 新增 `harness/shellBridge.ts`（与现有 `harness/desktopBridge.ts` 并列）：`getShellBridge()` 读取 `window.weduboardShell`，没有则返回 `null`。
- `main.tsx`：在 `createRoot` 之前 `await getShellBridge()?.whenReady()`；非 iPad 环境下是空操作。
- `export/download.ts` 的 `downloadBlob()`：有外壳时 `await shareFile(blob, name)`，否则走现有的 `<a download>`。`ui/Menu.tsx`、`ui/BackupDialog.tsx`、`bank/bankOps.ts` 三处自建下载改为调用 `downloadBlob()`；`BackupDialog` 在 iPad 上的提示文案改为「请在分享面板中选择存储位置，或 AirDrop 到电脑」。

**理由**

- 与桌面版的做法同构（preload 包装 fetch + 全局桥对象），读代码的人不需要学第二套模式。
- iPad 专属代码不进入 `web/` 的源码树和依赖图，`web/` 不引入 Capacitor 依赖，根锁文件不变。
- 就绪门放在应用启动之前，避免每次启动都先经历一遍「离线 → 恢复」。现有的离线启动路径（读镜像、排队列、迁移本地数据）是为真正断连准备的，正常启动没有必要走。

**备选**

- *在 `web/` 里引入 `@capacitor/core` 并直接 `registerPlugin`*：Capacitor 的标准用法，但 `web/` 要多一个依赖、根锁文件要变，iPad 逻辑还会散落在 `web/src` 各处。
- *不设就绪门，完全依赖现有的离线路径*：启动瞬间的请求会打到 `capacitor://localhost/api/...`，Capacitor 路由返回 `index.html`（200），应用把 HTML 当 JSON 解析失败后会显示「服务器返回错误」，甚至进入临时画布。这正是必须避免的失败模式。

**请求路径示意**

```
页面（capacitor://localhost）
  │ fetch('/api/data/…')   ← shell.js：未就绪则按离线处理；就绪则改写基址并加 X-Desktop-Token
  ▼
内嵌后端（http://127.0.0.1:<随机端口>）  ← 只放行 Origin: capacitor://localhost，且必须带令牌
  │
  ▼
SQLite（<应用数据目录>/weduboard.sqlite）

页面 ◄── channel 消息 serverReady { port, token } ── Node 入口（ios/node/entry.cjs）
页面 ── nativePromise('WeduBoardPad', 'share') ──► 系统分享面板
```

### 决策 4：页面与内嵌后端之间用「回环地址 + 随机端口 + 令牌 + 单一来源跨域」

**做法**

- 后端只监听 `127.0.0.1` 的随机端口；每次启动生成随机令牌，复用现有的 `X-Desktop-Token` 校验（`/api/*` 不带令牌或令牌不符一律 403）。
- `buildApp()` 新增可选参数 `corsOrigin`，只在传入时注册一个 `onRequest` 钩子：
  - `Origin` 等于该来源 → 加 `Access-Control-Allow-Origin: <origin>`、`Vary: Origin`、`Access-Control-Expose-Headers: X-Asset-Width, X-Asset-Height, X-Asset-Created`（页面从这三个响应头读取图片尺寸，`storage.ts:447`）。
  - `OPTIONS` 预检 → 返回 204，带 `Access-Control-Allow-Headers: Content-Type, X-Access-Code, X-Confirm, X-Desktop-Token` 和 `Access-Control-Allow-Methods: GET, PUT, POST, PATCH, DELETE, OPTIONS`。
  - 其他 `Origin` → 不加任何跨域头。
  - 这个钩子注册在令牌校验钩子之前，预检请求不会因为不带令牌被拒。
- iPad 工程的 `Info.plist` 增加 `NSAppTransportSecurity → NSAllowsLocalNetworking = true`。

**理由**：页面来源是 `capacitor://localhost`，后端在 `http://127.0.0.1:<port>`，不同源，跨域不可避免。把它做成「默认关闭、只认一个来源」的开关，桌面版和浏览器版的行为完全不变。不引入 `@fastify/cors`，是因为只需要一个来源，二十来行钩子就够，还能避免改动 `server/` 的依赖和锁文件。

**备选**

- *`@fastify/cors`*：标准做法，但要新增依赖并改锁文件。
- *让 WebView 直接加载 `http://127.0.0.1:<port>/`（同源，没有跨域）*：需要先有一个「启动中」页面，等 Node 起来再跳转，页面要加载两次。保留为备选：如果真机验证发现 WKWebView 拦截自定义 scheme 页面发起的回环请求，就改走这条路，届时去掉跨域钩子。
- *用原生 HTTP 插件转发请求*：SSE 流式输出依赖 `fetch` 加 `ReadableStream`，无法透明转发，不采用。

### 决策 5：「macOS 桌面」判定集中到一个辅助函数

**做法**：`server/src/` 新增 `isMacDesktop()`（`process.platform === 'darwin'` 且未设置 `WEDUBOARD_EMBEDDED`），替换 5 个文件里的 12 处 `process.platform === 'darwin'`：`bankImport/parsers/pdf.ts`、`bankImport/parsers/docx.ts`、`bankImport/imageUtils.ts`、`bankImport/localOcr.ts`、`harness/modelRouter.ts`。入口脚本在导入服务端模块之前设置好 `WEDUBOARD_EMBEDDED`。

**理由**：这些分支都会启动子进程（`/usr/bin/osascript`、`/usr/bin/sips`、`/usr/bin/textutil`）或调用 PDFKit、Vision，iOS 沙盒里这些程序不存在也不允许执行。iPad 上 `process.platform` 的取值没有核实，这里按「可能报 `darwin`」设计，用显式环境变量而不是猜平台。非 macOS 分支（纯 JS 解析、外部转换程序、多模态模型）本来就是给 Windows / Linux 用的，iPad 直接复用。

**备选**：*在每处判断里追加 `&& !process.versions.mobile`*：改动分散，而且依赖一个未核实的运行时字段。

### 决策 6：系统分享面板放在一个本地 Swift 插件里

**做法**：`ios/plugins/WeduBoardPad` 是只属于本应用的 Capacitor 插件（Swift Package，以本地包的形式声明在 `ios/package.json`，由 `cap sync` 加入工程的 Swift Package 依赖）。两个能力：

- `share({ name, mimeType, base64 })`：把数据写到临时目录，以页面视图为锚点弹出 `UIActivityViewController`（iPad 上必须设置 `popoverPresentationController` 的锚点），关闭后回调 `{ completed }` 并清理临时文件。
- `resume` 事件：在 `notifyApplicationWillEnterForeground` 里通知页面。

`Info.plist` 另外增加 `NSPhotoLibraryAddUsageDescription`：分享面板会对 PNG 提供「存储图像」选项，缺这项声明时选它会直接崩溃。

**理由**：用户已选定「接入系统分享面板」。一个几十行的插件就能覆盖全部导出，不必引入文件系统、分享两个官方插件和它们的权限文案。导出统一从 `downloadBlob()` 走，四个 PDF / PNG 导出调用点不用改。

**备选**

- *官方 `@capacitor/share` + `@capacitor/filesystem`*：要两个插件，而且文件必须先落到插件管理的目录里，对「只在本应用里用」来说更重。
- *在新标签页里打开 blob 让用户长按保存*：WKWebView 对 blob URL 的处理不可靠，体验也差。

### 决策 7：安全区用原生内缩，不做边缘到边缘

**做法**：`capacitor.config.ts` 设 `ios.contentInset: 'automatic'`，让 WebView 的滚动视图按系统安全区自动内缩（Capacitor 把它映射到 `UIScrollView.contentInsetAdjustmentBehavior`，默认是 `never`）。整个页面连同 `position: fixed` 的工具栏、弹层都落在安全区内。`web/` 不改 `index.html`，不写 `env(safe-area-inset-*)`。

**理由**：应用的布局大量使用 `position: fixed; inset: 0`。给 `.app` 加内边距不会影响绝对定位的子元素，逐个元素补 `env()` 很容易漏。交给系统处理只要一行配置，旋转、分屏、台前调度都由系统重新计算。代价是画布不延伸到 Home 指示条和状态栏下面——对白板来说反而更安全：在画布边缘落笔不会撞上系统手势区。

**备选**：*`viewport-fit=cover` + `env(safe-area-inset-*)`*：真正的全面屏，但要逐个核对所有固定定位元素。只有在验证发现原生内缩有明显瑕疵时才改用。

### 决策 8：只面向 iPad，最低版本 iPadOS 18.2

**做法**：把 `cap add ios` 生成的 `project.pbxproj` 里两处 `TARGETED_DEVICE_FAMILY` 从 `"1,2"` 改为 `2`，部署目标（`IPHONEOS_DEPLOYMENT_TARGET`）设为 iPadOS 18.2。不设置 `UIRequiresFullScreen`，让应用可以在分屏和台前调度里运行；iPad 的四个方向都保留。

**理由**：用户只要求 iPad；界面是按大屏白板设计的，iPhone 上不可用。最低版本定在 18.2：这正好是 WebKit 开始提供 `getCoalescedEvents` 的版本（见背景），保证所有目标设备上快速书写的采样行为一致，不需要维护低版本回退。

### 决策 9：先验证关键未知项，再铺开实现

tasks.md 的第一组任务是最小验证，按依赖顺序：

1. 在 iPad 模拟器或真机上跑起 Capacitor 壳并加载 `web/dist`（验证工程布局、安全区内缩、仅 iPad）。
2. 嵌入 Node 24 运行时：入口里 `require('node:sqlite')` 并调用 `startEmbedded()` 成功；页面通过包装后的 `fetch` 访问到内嵌后端（验证运行时、跨域、ATS、令牌、就绪门）。
3. 跑一次流式输出（验证跨域下的流读取）和一次 PDF 导出的分享面板。
4. 真机上用 Apple Pencil 书写，记录压感、合并采样、悬停事件的实际表现。

任何一步失败都先停下来评估，不带着问题往下做；第 2 步无法解决时走「迁移与回退」里的回退路径。

## 风险与取舍

- [验证发现 WKWebView 不允许 `capacitor://localhost` 页面请求 `http://127.0.0.1`（ATS 或混合内容拦截）] → 先加 `NSAllowsLocalNetworking`；仍不行则改走「WebView 直接加载后端地址」的同源方案（决策 4 的备选）。
- [Node 24 运行时是预发布版，插件 0.4.0 很新] → `ios/package.json` 锁定精确版本；验证阶段就把启动、数据库、监听、页面访问整条链路跑通；解决不了就退回纯离线方案。
- [无 JIT 导致重负载变慢] → 验证阶段在真机上测一次 PDF 导入和一次 AI 出题的耗时；慢得不能接受时在 README 里如实说明，不隐藏。
- [安装包体积增加数十 MB，实际增量要以构建产物为准] → 接受，并在 README 中说明；Xcode 为真机构建时只取 `ios-arm64` 切片，模拟器切片不进入真机安装包。
- [首次 `npm install` 需要访问 GitHub 下载运行时] → README 写明；下载有校验和本地缓存，失败时 `npm install` 会报错而不是静默跳过。
- [应用切到后台时内嵌后端随之挂起] → 回到前台后由现有的待同步队列补发（`shell.js` 派发 `online` 事件触发）；进行中的流式输出失败时沿用现有的错误提示并允许重试。
- [降级启动的那次会话写下的内容如何合并] → 存在浏览器镜像和待同步队列里，下次启动后端恢复后按现有冲突规则合并（两份都保留），不会覆盖或丢弃。若首次启动就降级，下次启动时镜像里是一块新建的空板书，它会作为一块额外的板书出现在列表里；可以接受，在 README 里说明。
- [大文件以 base64 形式经过消息通道传给原生分享] → 典型导出只有几 MB，可以接受；验证时用一份大试卷 PDF 测一次。
- [`window.Capacitor` 上的 `nativePromise` / `addListener` 不是 `@capacitor/core` 的公开接口] → 只用这两个入口，且集中在 `shell.js` 一处；`@capacitor/ios` 锁定精确版本；验证阶段第一时间跑通。
- [iPad 上仍可达的外部程序调用（LibreOffice、`pdftotext`）会失败] → 非 macOS 分支本来就要处理「程序不存在」，实现时逐个确认失败都被捕获并转成明确错误；入口的兜底记录防止后端静默退出。
- [`process.platform` 在 iOS 上的取值未核实] → 不依赖它，用显式环境变量（决策 5）。
- [WKWebView 可能不遵守 `user-scalable=no`，导致在工具栏上双指捏合时整页缩放] → 验证时确认；若出现，在本地插件里禁用滚动视图的捏合手势。
- [Service Worker 不可用] → 页面来自打包资源，不依赖 Service Worker；现有注册已带 `.catch`，无需处理。

## 迁移与回退

**上线方式**：iPad 版是全新的安装渠道，不涉及既有用户迁移。桌面版和浏览器版无需任何操作；服务端新增的跨域参数、平台判定和 `startEmbedded()` 默认不改变现有行为。

**回退（验证失败 → 纯离线方案）**

1. 用 `openspec update change` 修订本变更：移除 `embedded-backend` 能力，并同步调整 `ipad-app-shell` 中与内嵌后端有关的描述。
2. 保留并复用与后端无关的成果：壳工程、`shell.js` 的保存文件与回到前台通知、分享插件、安全区配置、仅 iPad 设置。
3. `shell.js` 的就绪门改为「立即放行，并把所有 `/api` 请求按离线处理」，保证 iPad 上不会把 HTML 当作接口响应；AI、题库导入、知识图谱、历史版本按现有的离线表现处理。
4. 服务端只保留「macOS 桌面」判定这一项修正（它本身是正确的清理），撤掉跨域参数和 `startEmbedded()`。

**回滚已合入的共享代码改动**：全部是加法（新文件、带默认值的可选参数、`downloadBlob` 里的一个分支），还原对应提交即可，不涉及数据格式变更。
