# Spec Delta

## Purpose

规定 iPad 版 WeduBoard 应用的构建方式与运行形态：与 iPad 有关的内容全部集中在 `ios/` 目录，应用只面向 iPad 设备，通过本地 Xcode 构建安装，启动后铺满屏幕并避开系统安全区，切换后台再回来不丢内容。

## ADDED Requirements

### Requirement: iPad 工程内容集中在 ios 目录
构建 iPad 应用所需的全部内容（外壳配置、Xcode 工程、原生插件、内嵌后端产物、构建脚本与说明）SHALL 放在 `ios/` 目录内。构建过程 MUST NOT 在 `ios/` 之外产生 iPad 专属文件，MUST NOT 改动根目录、`web/`、`server/` 的依赖声明和锁文件。

#### Scenario: 构建后目录整洁
- **WHEN** 在 `ios/` 中执行完整的打包流程
- **THEN** `ios/` 之外只有 `web/dist` 这类原本就存在的构建产物被更新，没有新增 iPad 专属文件

#### Scenario: 桌面版不受 iPad 产物影响
- **WHEN** 先执行 iPad 打包流程，再执行桌面版打包
- **THEN** 桌面安装包中不包含内嵌后端运行时和 iPad 原生工程

### Requirement: 应用只面向 iPad
iPad 应用 SHALL 只把 iPad 列为支持的设备类型，MUST NOT 声明支持 iPhone。

#### Scenario: 查看可安装的设备
- **WHEN** 用 Xcode 打开 iPad 工程并查看运行目标
- **THEN** 目标设备列表只有各代 iPad 和 iPad 模拟器，没有 iPhone

### Requirement: 系统版本要求
应用 SHALL 要求 iPadOS 18.2 及以上；在低于 18.2 的 iPadOS 上 MUST NOT 能够安装。

#### Scenario: 低于 18.2 的设备
- **WHEN** 在 iPadOS 低于 18.2 的 iPad 上尝试安装应用
- **THEN** 安装被拒绝，并提示需要 iPadOS 18.2 及以上

### Requirement: 本地构建与安装
项目 SHALL 在 `ios/` 内提供一条有文档说明的命令流程，在装有 Xcode 和 Node 24 及以上版本的 macOS 上，从 `web/` 的构建产物生成可安装到 iPad 的应用；流程 MUST NOT 依赖 CocoaPods。

#### Scenario: 按说明完成构建
- **WHEN** 在满足前置条件的 macOS 上按 `ios/` 内的说明执行构建，并连接一台 iPad
- **THEN** 得到可以安装到该 iPad 并启动的应用，全程不需要安装或调用 CocoaPods

#### Scenario: Node 版本过低
- **WHEN** 在 Node 版本低于 24 的环境执行 iPad 构建脚本
- **THEN** 脚本在改动任何文件之前停止，并提示需要 Node 24 及以上版本

### Requirement: 启动时铺满屏幕并避开安全区
应用 SHALL 以全屏方式显示 WeduBoard，可操作的工具栏、菜单和状态信息 MUST 完整落在系统安全区内，不被状态栏、Home 指示条或台前调度窗口装饰遮挡。

#### Scenario: 带 Home 指示条的 iPad
- **WHEN** 在带 Home 指示条的 iPad 上全屏启动应用
- **THEN** 工具栏、菜单和保存状态文字完整可见，没有与指示条或状态栏重叠

#### Scenario: 台前调度或分屏窗口
- **WHEN** 应用在台前调度或分屏中运行，并拖动改变窗口大小
- **THEN** 界面随窗口重新布局，可操作内容仍完整可见

### Requirement: 横竖屏切换保持板书内容
旋转设备或窗口尺寸变化时，白板画布 SHALL 随之调整尺寸，已有笔迹的内容与视图位置保持不变，可以继续书写。

#### Scenario: 旋转 iPad
- **WHEN** 板书上有笔迹时把 iPad 从横屏转为竖屏
- **THEN** 原有笔迹仍显示在原来的视图位置，缩放比例不变，落笔能继续添加笔迹

### Requirement: 页面不触发系统缩放与长按选择
在应用内，双指捏合 MUST NOT 触发浏览器式的整页缩放，长按 MUST NOT 触发系统的文本选择或呼出菜单；白板自身的双指平移缩放不受影响。

#### Scenario: 在工具栏上长按
- **WHEN** 用手指长按工具栏上的按钮
- **THEN** 不出现放大镜、文本选择框或系统菜单

#### Scenario: 在白板上双指捏合
- **WHEN** 在白板画布上双指捏合
- **THEN** 只有白板视图按现有规则缩放，页面本身不被浏览器式放大或缩小

### Requirement: 切换后台再回来不丢内容
应用进入后台后，SHALL 在回到前台时保持离开前的板书与视图；若应用在后台被系统终止，重新打开时 MUST 恢复到最近一次自动保存的内容，MUST NOT 进入空白的新板书。

#### Scenario: 切到其他应用再返回
- **WHEN** 书写几笔后切到其他应用，再回到 WeduBoard
- **THEN** 看到离开前的板书内容和视图位置，可以继续书写并照常自动保存

#### Scenario: 后台期间被系统终止
- **WHEN** 应用在后台被系统终止后重新打开
- **THEN** 打开的是最近一次自动保存的板书，之前写入的内容都在
