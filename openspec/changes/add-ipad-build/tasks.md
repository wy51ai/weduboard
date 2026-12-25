# 任务清单

任务按依赖顺序排列。第 1、2 组是可行性验证：先跑通壳和内嵌后端，再做其余功能。第 2 组的结论关卡（2.9）不通过时，停止后面的任务，按 design.md 的「迁移与回退」修订本变更。真机上逐项验收的结果统一记录在 `ios/README.md` 的验收清单里，每组任务负责补上自己那一部分。

## 1. 壳工程骨架（验证一：工程布局、仅 iPad、安全区）

- [x] 1.1 新建 `ios/package.json`（私有项目，锁定 `@capacitor/cli`、`@capacitor/core`、`@capacitor/ios` 的精确版本）和 `ios/.gitignore`（忽略 `node_modules/`、`www/`、Xcode 用户数据）；在 `ios/` 中执行 `npm install`。验证：生成 `ios/package-lock.json`，`git status` 显示根目录的 `package.json`、`package-lock.json` 没有变化。
- [x] 1.2 新建 `ios/capacitor.config.ts`（`appId: 'com.weduboard.ipad'`、`appName: 'WeduBoard'`、`webDir: 'www'`、`ios: { path: '.', contentInset: 'automatic' }`）、`ios/shell/shell.js` 的空占位和 `ios/scripts/prepare.mjs`（检查 Node ≥ 24，否则在改动任何文件前退出并提示；把 `web/dist` 暂存到 `ios/www`；把 `shell.js` 以同步脚本注入 `index.html` 的最前面；执行 `cap sync`）。验证：在根目录 `npm run build -w web` 后，于 `ios/` 执行 `node scripts/prepare.mjs`，`ios/www/index.html` 中应用模块之前出现 `shell.js`；`git status` 显示 `ios/` 之外没有新增文件；用 `npx -p node@22 node scripts/prepare.mjs` 运行时脚本提示需要 Node 24 并以非 0 退出，`ios/www` 没有被改动。
- [x] 1.3 在 `ios/` 中执行 `npx cap add ios`，确认 Xcode 工程与 Swift Package 生成在 `ios/` 下，仓库根目录没有新增任何 Capacitor 文件；把 `project.pbxproj` 中两处 `TARGETED_DEVICE_FAMILY` 改为 `2`，并把部署目标 `IPHONEOS_DEPLOYMENT_TARGET` 设为 18.2。验证：`grep 'TARGETED_DEVICE_FAMILY' ios/App/App.xcodeproj/project.pbxproj`（路径以实际生成结果为准）只出现 `= 2`，不再有 `"1,2"`；部署目标为 18.2；`Info.plist` 中 iPad 的支持方向包含四个，且没有 `UIRequiresFullScreen`。
- [ ] 1.4 在 Xcode 中用 iPad 模拟器运行壳应用，按 `specs/ipad-app-shell/spec.md` 的场景「查看可安装的设备」「带 Home 指示条的 iPad」「台前调度或分屏窗口」「旋转 iPad」「页面不触发系统缩放与长按选择」逐项确认，并在新建的 `ios/README.md` 中写下前置条件、构建与安装步骤和验收清单的第一部分。验证：五个场景都有通过或不通过的记录；若原生内缩出现遮挡或错位，改用 `viewport-fit=cover` 加 `env(safe-area-inset-*)` 的方案并重测；按 README 的步骤可以重新构建出同样的应用。

## 2. 内嵌后端（验证二：运行时、跨域、就绪门）

- [x] 2.1 服务端新增 `isMacDesktop()`，替换 `bankImport/parsers/pdf.ts`、`bankImport/parsers/docx.ts`、`bankImport/imageUtils.ts`、`bankImport/localOcr.ts`、`harness/modelRouter.ts` 中的 12 处 `process.platform === 'darwin'`；新增 `scripts/check-embedded.mts` 并在根 `package.json` 注册 `check:embedded`，断言：设置 `WEDUBOARD_EMBEDDED` 时函数返回 `false`，未设置时与平台判断一致，`server/src` 中不再有直接的 `process.platform === 'darwin'`。验证：`npm run typecheck -w server`、`npm run check:embedded`、`npm run check:bank`、`npm run check:bank-folder`、`npm run check:harness` 全部通过。
- [x] 2.2 给 `buildApp()` 增加可选参数 `corsOrigin` 和对应的 `onRequest` 钩子（design.md 决策 4），并在 `scripts/check-embedded.mts` 中用 Fastify `inject` 追加断言：匹配的 `Origin` 得到跨域头和 `Access-Control-Expose-Headers`；预检返回 204 并带允许的请求头与方法；其他 `Origin` 没有跨域头；不传 `corsOrigin` 时没有任何跨域头；开启令牌时预检不需要令牌、普通请求仍然需要。验证：`npm run check:embedded` 通过，`npm run check:sqlite` 不回归。
- [x] 2.3 服务端新增 `startEmbedded()`（design.md 决策 2），并在检查脚本中追加断言：在临时目录上调用后，`/api/health` 返回 200，不带令牌的 `/api` 请求返回 403，数据库文件出现在指定目录。验证：`npm run check:embedded` 通过。
- [x] 2.4 新建 `ios/node/package.json`（只声明服务端的生产依赖，版本范围与 `server/package.json` 一致；含 `"type": "module"`、`main`、与根 `package.json` 相同的 `version`）和 `ios/node/entry.cjs` 的骨架；在 `ios/package.json` 加入 `@capawesome/capacitor-nodejs@0.4.0`；在 `prepare.mjs` 中增加后端组装步骤（确认 `server/dist` 已构建，`npm ci --omit=dev` 安装生产依赖，把 `server/dist` 与依赖复制到 `ios/www/nodejs/`）；在 `ios/README.md` 补上这一步的说明。验证：在 `ios/` 执行 `npm install` 成功，`ios/node_modules/@capawesome/capacitor-nodejs/ios/libnode/NodeMobile.xcframework` 存在；执行 `node scripts/prepare.mjs` 后，`ios/www/nodejs/package.json` 的 `main` 指向入口文件，`ios/www/nodejs/dist/` 与 `server/dist/` 内容一致；根锁文件没有变化。
- [x] 2.5 在 `web/` 新增 `harness/shellBridge.ts`（`getShellBridge()` 读取 `window.weduboardShell`，没有则返回 `null`），并把 `main.tsx` 的挂载包进异步启动函数，在 `createRoot` 之前等待外壳就绪。验证：`npm run typecheck`、`npm run build -w web` 通过；桌面浏览器打开开发页面，启动流程、保存状态与改动前一致，没有出现启动画面。
- [x] 2.6 实现 `ios/node/entry.cjs`（取应用数据目录并切换工作目录、设置 `WEDUBOARD_EMBEDDED=ios`、调用 `startEmbedded()`、发送 `serverReady` 或 `serverError`、pause 锁释放、未捕获异常的兜底记录）和 `shell.js` 的就绪门（启动画面、15 秒超时、令牌只存闭包）；在 `Info.plist` 中加入 `NSAppTransportSecurity` → `NSAllowsLocalNetworking = true`。验证：在 iPad 模拟器上启动应用，15 秒内启动画面消失并显示上次的板书，书写后保存状态显示「已同步」，全程没有离线提示和「服务器返回错误」；在 Safari Web Inspector 中执行 `fetch('/api/health')` 得到 JSON。
- [ ] 2.7 实现 `shell.js` 的 fetch 包装，并把核心逻辑写成可被 Node 加载的形式；新增 `scripts/check-shell.mts` 并注册 `check:shell`，用假的 `fetch` 和假的 `window.Capacitor` 断言：未就绪时 `/api` 请求立即被拒绝且不调用真实 `fetch`；就绪后请求被改写到 `http://127.0.0.1:<port>` 并带上令牌；非 `/api` 的相对路径请求原样放行。验证：`npm run check:shell` 通过；在模拟器的 Web Inspector 中读取 `/api/usage/live` 的流能拿到数据块，说明跨域的流式读取可用。
- [ ] 2.8 通读 `isMacDesktop()` 之外仍可能在 iPad 上执行的外部程序调用（LibreOffice、`pdftotext` 等），确认每处失败都被捕获并转成明确的错误信息；发现未捕获的就地补上。验证：`npm run check:embedded`、`npm run check:bank` 通过；在模拟器上导入一份 PDF 试卷和一份 `.doc` 旧版文档，前者走不依赖 macOS 程序的路径，后者给出明确提示，两种情况下后端进程都保持运行。
- [ ] 2.9 可行性结论关卡：在模拟器和真机上各记录一次从启动到 `serverReady` 的耗时、一次 PDF 试卷导入的耗时，以及真机安装包相对不内嵌后端的体积增量，写入 `ios/README.md` 的「已知限制」。验证：README 中有这三项数据。若 Node 无法启动，或页面访问不到内嵌后端且「WebView 直接加载后端地址」的同源方案也走不通，则不进入后面的任务，按 design.md「迁移与回退」修订本变更。

## 3. 导出与系统分享面板

- [ ] 3.1 新建本地插件 `ios/plugins/WeduBoardPad`（`package.json` 声明 `capacitor.ios.src`、`Package.swift`、`WeduBoardPadPlugin.swift` 的 `share` 方法，以页面视图为锚点弹出 `UIActivityViewController`），在 `ios/package.json` 中以 `file:` 方式依赖；在 `Info.plist` 中加入 `NSPhotoLibraryAddUsageDescription`。验证：Xcode 构建通过，`cap sync` 后工程的 `Package.swift` 中出现该插件；在 Web Inspector 中调用 `window.Capacitor.nativePromise('WeduBoardPad', 'share', …)` 弹出分享面板，关闭后 Promise 以 `{ completed }` 结束。
- [ ] 3.2 插件在 `notifyApplicationWillEnterForeground` 中发出 `resume` 事件；`shell.js` 实现 `shareFile`（把 Blob 转成 base64）和 `resume` 转发（在页面上派发 `online` 事件）。验证：在 Web Inspector 中注册的监听器在切到后台再回来后恰好被调用一次，页面上注册的 `online` 监听器被触发。
- [ ] 3.3 在 `web/` 中给 `downloadBlob()` 增加外壳分支（有外壳时等待 `shareFile`，否则沿用 `<a download>`，不向调用方抛出未处理的异常）；`ui/Menu.tsx`、`ui/BackupDialog.tsx`、`bank/bankOps.ts` 三处自建下载改为调用 `downloadBlob()`；iPad 上 `BackupDialog` 的完成提示改为「请在分享面板中选择存储位置，或 AirDrop 到电脑」。验证：`npm run typecheck`、`npm run check:ux`、`npm run check:filenames` 通过；按 `specs/ipad-export-sharing/spec.md` 的场景在模拟器上逐项确认并记入验收清单——试卷 PDF、答题卡、PNG、板书备份、题库备份、完整备份都弹出分享面板且文件名与桌面版一致，关闭面板后界面没有报错也不重复弹出；在桌面浏览器和桌面版导出 PDF 仍是直接下载。

## 4. Apple Pencil 真机验收

- [ ] 4.1 通过 Xcode 把应用安装到 iPad 真机（在 Signing & Capabilities 中选择自己的 Team，并在 README 的安装步骤中写明），按 `specs/apple-pencil-writing/spec.md` 的全部场景逐项验收并记入验收清单；同时在 Web Inspector 中抓一段书写时的 `pointermove`，确认 `pointerType` 为 `pen`、`pressure` 取值连续、`getCoalescedEvents()` 返回多个采样点。验证：每个场景在真机上都有通过或不通过的记录。
- [ ] 4.2 只针对 4.1 中不通过的场景做最小修复（例如悬停事件被当成落笔、快速书写丢点）；每项修复都配一个能在 Node 中运行的交互层检查（沿用 `scripts/check-*.mts` 的写法，注册为根 `package.json` 的脚本），并在真机上复测。验证：对应场景转为通过，新增的检查脚本通过，`npm run check:startup`、`npm run check:ux` 不回归。

## 5. 生命周期、降级与安全抽查

- [ ] 5.1 在真机上验证后台与前台：有待同步的改动时切到后台再回来，改动被补发、保存状态恢复「已同步」；书写后在后台被系统终止再重开，恢复到最近一次自动保存的板书；模型流式输出过程中切到后台再回来，输出要么完成、要么以可重试的失败结束，应用不崩溃。验证：三个场景各通过一次并记入验收清单。
- [ ] 5.2 验证降级启动：临时让入口启动即失败，启动应用，15 秒后进入白板并显示「本地服务未能启动，改动暂存本机，请重新打开应用」，仍可书写和导出 PNG；写下内容后恢复正常构建并重启，内容出现在板书列表中。验证：行为符合预期，验证后已还原临时的失败改动。
- [ ] 5.3 安全抽查：在 Safari 中打开任意网页，向 `http://127.0.0.1:<port>/api/health` 发起带自定义请求头的跨域请求，预检被拒绝；不带令牌直接请求返回 403。验证：两种请求都被拒绝，内嵌后端进程保持运行。

## 6. 集成回归

- [ ] 6.1 全量检查：在根目录执行 `npm run typecheck`、`npm run build` 和全部 `check:*` 脚本。验证：每条命令都以 0 退出。
- [ ] 6.2 桌面版回归：执行 `npm run dist:bun`，桌面应用启动、保存、导出下载正常；检查安装包中不含 `nodejs/` 目录，体积与改动前相当。验证：三项都符合。
- [ ] 6.3 浏览器版回归：`npm run dev` 下板书加载、保存状态、断网时的离线提示与恢复、导出下载均与改动前一致。验证：逐项确认并记录。
- [ ] 6.4 文档走查与规格核对：从一个干净克隆按 `ios/README.md` 的步骤构建并安装到 iPad；逐条对照四份规格的 Scenario，确认验收清单里全部标记为通过。验证：干净克隆能构建并安装成功；所有 Scenario 均为通过，未通过的项回到对应分组修复后重测。

## Workflow follow-up

- 真机验收全部通过后，归档本变更（`openspec archive add-ipad-build`），由归档生成四份主规格。
