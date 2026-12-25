# 提案：新增 iPad 版本（`ios/`）

## 为什么

老师希望在 iPad 上直接使用 WeduBoard，并用 Apple Pencil 在白板上板书。目前 WeduBoard 只有浏览器版和桌面版（Electrobun），在 iPad 上使用必须另有一台电脑常开服务器，导出文件、全屏、安全区等体验也不符合平板的使用习惯。本次以尽量小的改动把现有 Web 应用打包成 iPad 应用，并把后端一并装进应用，使 iPad 可以脱离电脑独立使用。

## 变更内容

- 新增 `ios/` 目录，集中存放 iPad 相关的全部内容：Capacitor 配置、Xcode 工程、内嵌后端产物、构建脚本和说明；其他目录不新增 iPad 平台文件。
- 用 Capacitor 9（默认的 Swift Package Manager 模板，不依赖 CocoaPods）把 `web/` 的构建产物打包为**仅支持 iPad** 的应用，通过本地 Xcode 构建并安装到 iPad。
- 在应用内嵌入 Node.js 运行时（`@capawesome/capacitor-nodejs`，Node 24）运行现有后端。AI 识图出题、题库导入、知识图谱、历史版本、模型配置在 iPad 上可用；数据存放在应用沙盒内的 SQLite 数据库。
- 页面与内嵌后端的通信：后端监听本机回环地址上的随机端口，启动后把地址和访问令牌交给页面；页面在拿到地址之前，把所有 `/api` 请求按「服务器暂时连不上」处理，不发出网络请求；后端只对应用自身的来源开放跨域。
- 后端里依赖 macOS 桌面程序的分支（PDFKit 取文本、Vision 本地 OCR、`sips` 转图、`textutil` 转档）在 iPad 上关闭，改走后端已有的纯 JS / 多模态模型路径。
- 导出 PDF、PNG、板书备份、题库备份时改为调用 iOS 系统分享面板（可存入「文件」、AirDrop、打印），替代浏览器下载。
- 适配 iPad 的全屏、安全区（Home 指示条、台前调度 / 分屏窗口）和横竖屏切换。
- Apple Pencil 书写：验证并适配压感笔迹、防误触（手掌和手指只用于平移缩放）、笔尖悬停不留痕、与系统 Pencil 手势不冲突。
- **先验证再铺开**：第一批任务是在真机或模拟器上跑通内嵌后端、跨域请求、流式输出和 Pencil 书写。验证不通过时回退为纯离线方案（不内嵌后端，iPad 上依赖服务器的功能不可用），并同步修订本变更的能力规格与任务。

不在本次范围内：iPhone；App Store / TestFlight 发布、签名与 CI；Apple Pencil 的双击、捏合等原生手势；iCloud 同步；Android；桌面版和浏览器版的行为变更。

## 能力

### 新增能力

- `ipad-app-shell`：iPad 应用的工程位置、构建与安装方式、设备范围、全屏与安全区、前后台生命周期。
- `embedded-backend`：在 iPad 应用内运行后端，把页面请求路由到内嵌后端，数据存放位置，后端未就绪或启动失败时的降级，macOS 专属功能在 iPad 上的关闭。
- `ipad-export-sharing`：iPad 上导出 PDF / PNG / 备份文件时调用系统分享面板。
- `apple-pencil-writing`：iPad 上用 Apple Pencil 板书时的压感、防误触、悬停和系统手势行为。

### 修改的能力

无。项目目前没有既有规格，以上四项均为新增。

## 影响

- 新增目录 `ios/`（独立的 Capacitor 应用根目录，有自己的 `package.json` 与锁文件，不改动根目录的依赖）：`capacitor.config.ts`、Xcode 工程与 Swift Package、注入页面的适配脚本、原生插件（分享面板、回到前台通知）、内嵌后端入口、打包脚本、`README`。构建的中间产物（网页资源、内嵌后端、依赖）放在 `ios/` 内，由 `ios/.gitignore` 忽略，根 `.gitignore` 不变。
- 新增依赖：`@capacitor/core`、`@capacitor/ios`、`@capacitor/cli`（9.x），`@capawesome/capacitor-nodejs`（0.4.x，内含 Node 24 运行时）。Capacitor 命令行要求 Node ≥ 24。应用标识为 `com.weduboard.ipad`，最低支持 iPadOS 18.2。
- `server/`：新增内嵌模式的启动入口；新增默认关闭的跨域配置（仅内嵌模式启用，并暴露 `X-Asset-*` 响应头）；把 12 处「macOS」平台判断改为「macOS 桌面」判断（5 个文件：`bankImport/parsers/pdf.ts`、`bankImport/parsers/docx.ts`、`bankImport/imageUtils.ts`、`bankImport/localOcr.ts`、`harness/modelRouter.ts`）。服务接口不变。
- `web/`：只做与平台无关的小改动。新增一个很薄的外壳桥（`harness/shellBridge.ts`，与现有 `desktopBridge.ts` 并列）；启动时等待外壳就绪；`downloadBlob` 及三处自建下载链接的代码（`ui/Menu.tsx`、`ui/BackupDialog.tsx`、`bank/bankOps.ts`）在有外壳时改走外壳的保存文件。iPad 专属的请求包装（重写 `/api` 基址、附加访问令牌、后端未就绪时按离线处理）放在注入页面的 `ios/shell/shell.js` 里，做法与桌面版 preload 的包装一致。`web/` 不新增依赖。
- 安全区由原生壳处理（WebView 按系统安全区内缩），`web/` 的布局和 `index.html` 不改。
- 桌面版与浏览器版：行为不变。共享代码的改动限于 `downloadBlob` 多一个分支、启动时多一次立即放行的等待、服务端新增一个默认关闭的跨域开关和平台判断改名。
- 已知代价：安装包体积预计增加数十 MB（具体以构建产物为准）；iOS 上 Node 以无 JIT 模式运行，题库导入等重负载的耗时需要在真机上测量；iPad 切到后台时内嵌后端随应用挂起，进行中的模型流式输出可能中断。
