# Spec Delta

## Purpose

保证老师在 iPad 上用 Apple Pencil 板书时像在纸面上一样自然：笔迹跟随压感、快速书写不断线，手掌和手指不留下笔迹，悬停不留痕，并且不与系统手势互相干扰。

## ADDED Requirements

### Requirement: 压感笔迹
用 Apple Pencil 书写时，笔迹的压感表现 SHALL 与在桌面浏览器使用触控笔时一致：笔迹随按压力度变化；力度恒定时按现有规则改用书写速度模拟。

#### Scenario: 由轻到重书写
- **WHEN** 用 Apple Pencil 在白板上由轻到重写一条线
- **THEN** 当前画笔样式下笔迹随力度逐渐变化，变化连续、没有跳变

#### Scenario: 力度恒定的书写
- **WHEN** 用基本不变的力度在白板上书写一段文字
- **THEN** 笔迹粗细按现有的速度规则变化，与桌面浏览器里用触控笔书写的观感一致

### Requirement: 快速书写连续不断线
系统 SHALL 使用设备提供的合并采样点绘制笔迹。

#### Scenario: 快速挥笔
- **WHEN** 用 Apple Pencil 快速挥出一条长线
- **THEN** 线条平滑连续，没有明显折角或断点

### Requirement: 手掌与手指不留笔迹
用 Apple Pencil 书写时，手掌或手指接触屏幕 MUST NOT 产生笔迹；检测到 Apple Pencil 后，应用 SHALL 自动开启「仅笔书写」，手指只用于平移和缩放，并提示这一变化。

#### Scenario: 手掌搭在画布上书写
- **WHEN** 一只手的手掌搭在画布上，同时用 Apple Pencil 书写
- **THEN** 画布上只有 Pencil 的笔迹，手掌接触的位置没有笔迹

#### Scenario: 首次使用 Pencil
- **WHEN** 在 iPad 上第一次用 Apple Pencil 落笔
- **THEN** 应用自动开启「仅笔书写」，并提示手指将只用于平移和缩放

#### Scenario: 用手指拖动
- **WHEN** 「仅笔书写」开启时用手指在画布上拖动或双指捏合
- **THEN** 视图平移或缩放，不出现笔迹

#### Scenario: 关闭「仅笔书写」
- **WHEN** 在设置中关闭「仅笔书写」后用手指书写
- **THEN** 手指可以画出笔迹，与现有触屏行为一致

### Requirement: 悬停不留笔迹
Apple Pencil 悬停在画布上方、笔尖未接触屏幕时，系统 MUST NOT 产生笔迹，也 MUST NOT 改动已有笔迹；落笔后新笔迹从落点开始。

#### Scenario: 悬停后落笔
- **WHEN** 拿着 Apple Pencil 在画布上方移动一小段距离后落下书写
- **THEN** 悬停经过的位置没有笔迹，笔迹从落笔点开始

### Requirement: 与系统手势互不干扰
在白板上书写和绘制 SHALL NOT 误触发系统手势（通知中心、程序坞、快速备忘录、截屏）；在画布可书写区域内落笔时，笔迹 SHALL 从落笔点开始。

#### Scenario: 在画布边缘附近书写
- **WHEN** 在白板可书写区域的边缘附近落笔书写
- **THEN** 笔迹从落笔点开始，系统手势没有被触发

### Requirement: 长时间书写保持流畅
板书上累积大量笔迹后继续用 Apple Pencil 书写时，笔迹 SHALL 及时跟手，平移和缩放 SHALL 保持流畅，没有明显卡顿。

#### Scenario: 多屏笔迹后继续书写
- **WHEN** 板书上已有数屏笔迹后继续书写并缩放
- **THEN** 笔迹仍然紧跟笔尖出现，平移缩放没有明显卡顿
