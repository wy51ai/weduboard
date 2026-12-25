# WeduBoard iPad 版

把 WeduBoard 白板打包为 iPad 应用。本目录是 Capacitor 的应用根目录，iPad 相关的工程、脚本与原生代码全部集中在这里；`web/`、`server/` 只有与平台无关的少量共享改动。设计与规格见仓库 `openspec/changes/add-ipad-build/`。

## 前置条件

- macOS + Xcode（含 iPad 模拟器运行时；真机安装需要 Apple ID / 开发者 Team）
- **Node ≥ 24**（Capacitor CLI 的要求；`scripts/prepare.mjs` 会在版本不足时直接退出）
- 无需 CocoaPods（使用 Swift Package Manager 模板）
- 首次在 `ios/` 执行 `npm install` 时会从 GitHub 下载 Node 24 运行时（约 77 MB，SHA-256 校验，缓存在 `~/.cache/capawesome-capacitor-nodejs`）

## 构建与安装

```bash
# 1. 构建后端与网页资源（仓库根目录）
npm run build            # = npm run build -w server && npm run build -w web

# 2. 组装 iOS 包（暂存网页 → 注入 shell.js → 组装内嵌后端 → cap sync）
cd ios && node scripts/prepare.mjs

# 3a. 模拟器：Xcode 打开工程直接运行
open App/App.xcodeproj

# 3b. 或命令行构建模拟器包
xcodebuild -project App/App.xcodeproj -scheme App \
  -destination 'platform=iOS Simulator,name=iPad Pro 11-inch (M5)' \
  -configuration Debug -derivedDataPath build/DerivedData CODE_SIGNING_ALLOWED=NO build
# 产物：build/DerivedData/Build/Products/Debug-iphonesimulator/App.app
# 安装：xcrun simctl boot <iPad模拟器UDID> && xcrun simctl install <UDID> <App.app 路径>

# 3c. 真机：Xcode 打开工程，在 Signing & Capabilities 选择 Team，
#     选择目标 iPad 设备后 Run。
```

## 应用标识与系统要求

- Bundle ID：`com.weduboard.ipad`
- 仅支持 iPad（`TARGETED_DEVICE_FAMILY = 2`），不支持 iPhone
- 最低 iPadOS **18.2**（`IPHONEOS_DEPLOYMENT_TARGET = 18.2`）

## 验收清单

构建方式与结果记录（真机数据统一记入本清单）：

### 壳工程（任务 1.4）

| 场景 | 结果 | 记录 |
| --- | --- | --- |
| 查看可安装的设备 | ✅ 通过（模拟器） | `TARGETED_DEVICE_FAMILY = 2`；安装到 iPhone 17 Pro 模拟器被系统拒绝：「此App并非为此设备设计」 |
| 带 Home 指示条的 iPad | ✅ 通过（模拟器） | 截图确认：顶栏完整位于状态栏下方，底部工具条与缩放控件在 Home 指示条上方，无遮挡（`ios.contentInset: 'automatic'` 生效） |
| 旋转 iPad | ⏳ 待人工 | 本构建环境没有 Simulator GUI（Xcode 27 未附带 Simulator.app），需要手动旋转确认笔迹位置与缩放不变 |
| 台前调度或分屏窗口 | ⏳ 待人工 | 需要手动拖动窗口确认布局 |
| 长按 / 双指捏合不触发系统手势 | ⏳ 待人工 | 需要手动触摸确认 |

### 内嵌后端（任务 2.6–2.9）

| 项目 | 结果 | 记录 |
| --- | --- | --- |
| Node 24 运行时启动（模拟器） | ✅ 通过 | 应用日志：`(node) ExperimentalWarning: SQLite is an experimental feature` + `[weduboard] 内嵌后端已就绪：127.0.0.1:65055`；`serverReady` 经 Capacitor 桥送达 WebView |
| 页面就绪门与跨域令牌（模拟器） | ✅ 通过 | 启动后白板正常挂载、状态条绿点「自动保存到服务器数据库」（online）、无离线提示、无「服务器返回错误」横幅（对比接入前的临时画布报错） |
| 启动到 serverReady 耗时 | ⏳ 待测（模拟器已验证 <10s） | 精确数值需真机记录 |
| PDF 试卷导入耗时（无 JIT） | ⏳ 待人工 | 模拟器上手动导入一份 PDF 试卷记录耗时，同时验证 `.doc` 旧版文档给出明确提示 |
| 真机体积增量 | ⏳ 待人工 | 对比含/不含 `nodejs/` 的真机安装包体积 |
| Web Inspector 流式读取 | ⏳ 待人工 | Safari Web Inspector 中读取 `/api/usage/live` 的流确认能拿到数据块 |
| 数据持久化（模拟器） | ✅ 通过 | 重启应用后恢复上次板书（状态条「已恢复上次板书（22:01 保存）」），SQLite 落在沙盒数据目录 |

### 导出与分享（任务 3.1–3.3）

| 项目 | 结果 | 记录 |
| --- | --- | --- |
| 本地插件构建 | ✅ 通过 | `weduboard-pad` 被 `cap sync` 加入 `App/CapApp-SPM/Package.swift`，Xcode 构建通过；`Info.plist` 已加 `NSPhotoLibraryAddUsageDescription` |
| 分享面板弹出（PDF / PNG / 备份） | ⏳ 待人工 | 模拟器上逐类导出，确认弹出分享面板、文件名与桌面版一致、取消不报错 |
| 回到前台补发 | ⏳ 待人工 | 有待同步改动时切后台再回来，确认补发、状态恢复「已同步」 |

### Apple Pencil（任务 4.1）

（待记录：真机验收各项场景）

## 待人工验证清单

以下场景需要 GUI 交互或真机，无法在无头构建环境完成：

- 旋转 iPad、台前调度 / 分屏窗口、长按与双指捏合不触发系统手势（任务 1.4）
- 模拟器上手动导入 PDF 试卷与 `.doc` 旧版文档（任务 2.8 / 2.9）
- Safari Web Inspector：`fetch('/api/health')` 与流式读取（任务 2.6 / 2.7）
- 导出各类文件确认分享面板弹出与取消行为；回到前台补发（任务 3.1–3.3）
- 真机 Apple Pencil 全部场景（任务 4.1 / 4.2）
- 后台切换补发、降级启动提示、Safari 跨域拒绝抽查（任务 5.1–5.3）

## 真机排查：保存正常但调不通大模型

症状与对应原因（按出现顺序记录）：

1. **保存绿点但 AI 报「fetch failed ← WebAssembly is not defined」**——nodejs-mobile 的 V8 是 jitless 构建、没有 WebAssembly，Node 内置 fetch（undici）依赖 WebAssembly 版 llhttp 解析器，出站请求必然失败。**已内置修复**：`ios/node/fetch-shim.cjs` 用 `node:http(s)` 实现最小 fetch，`entry.cjs` 检测到运行时无 WebAssembly 时自动启用（覆盖 JSON/FormData/SSE 流式/重定向/超时中止，断言见 `npm run check:embedded` 第 10–17 项）。
2. **连通性测试正常，但出题报「无法连接AI服务（后端未启动或网络中断）」**——`/api/generate` 用 `reply.hijack()` 直写 SSE，绕过了 Fastify 的头序列化，导致流式响应缺少 `Access-Control-Allow-Origin`，真机 WKWebView 拒绝读取跨域流（curl 不受 CORS 约束，所以模拟器 curl 正常）。**已修复**：跨域头改写到原始响应级别（`reply.raw.setHeader`），hijack 的 SSE 也会带上。
3. **权限放开后仍失败**：确认模型端点在 iPad 上可达。Node 后端走系统底层 socket 直连，**不走 App 级代理**；需要代理才能访问的 API 会直连失败（系统级 VPN/TUN 模式不受影响）。
4. **看具体错误**：修复 1 之后，测试连通性的报错会带上真实原因链与系统错误码（`EAI_AGAIN` = DNS、`ECONNRESET` = 被重置、`ETIMEDOUT` = 超时、`ENETUNREACH` = 无路由），也可用 Xcode → Window → Devices and Simulators → Open Console 过滤 `weduboard`。
5. **中国大陆版系统的联网权限**：国行带蜂窝的机型对每个 App 有独立联网许可；保存绿点说明回环不受影响、外网被拦时去 **设置 → 无线局域网 → 底部「使用 WLAN 与蜂窝网络的 App」** 打开 WeduBoard。Wi-Fi 版 iPad 通常没有这套机制（弹窗不出现属正常）。

## 已知问题（仓库既有，与 iPad 变更无关）

- `npm run check:filenames` 当前失败：`web/src/figures/ai/AiFigurePanel.tsx:307` 存在原生 `<select>`（本次变更未触碰该文件，0.2.8 即存在）。

## 已知限制

- `node:sqlite` 在 Node 24 上有 experimental 警告（无害，仅日志）。
- iOS 上 Node 无 JIT（`--jitless`），题库导入等重负载耗时待真机测量。
- 真机安装包体积预计增加数十 MB（Node 运行时），精确增量待测；Xcode 为真机构建时只含 `ios-arm64` 切片。
- `cap sync` 会把 Swift Package 平台写成 `.iOS(.v18)` 但模板仍是 swift-tools 5.9（Xcode 27 实测编译失败）；`prepare.mjs` 每次同步后把平台声明压回 `.v16`，不要手工修改生成的 `App/CapApp-SPM/Package.swift`。
- npm 的 `node_modules/.bin` 是符号链接，iOS 安装器拒绝；`prepare.mjs` 复制依赖时已解引用并排除 `.bin`。
