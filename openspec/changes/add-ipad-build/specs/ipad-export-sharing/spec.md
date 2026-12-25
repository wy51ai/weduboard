# Spec Delta

## Purpose

让 iPad 用户能把导出的文件交到系统手里：应用内嵌的浏览器不支持浏览器式下载，导出试卷、答题卡、图片和备份时改为打开系统分享面板，可存入「文件」、AirDrop 给电脑或打印。

## ADDED Requirements

### Requirement: 导出时打开系统分享面板
在 iPad 应用内导出文件（板书或选区 PNG、试卷 PDF 教师版与学生版、答题卡 PDF、板书备份 JSON、题库备份 JSON、完整备份）时，系统 SHALL 生成文件并打开 iOS 系统分享面板；文件名与内容格式 SHALL 与桌面版导出的一致。

#### Scenario: 导出试卷 PDF
- **WHEN** 在 iPad 上导出试卷 PDF（教师版或学生版）
- **THEN** 出现系统分享面板，其中的文件是 PDF，文件名与桌面版导出的命名规则一致

#### Scenario: 导出答题卡
- **WHEN** 在 iPad 上导出答题卡
- **THEN** 分享面板中出现对应的答题卡 PDF 文件

#### Scenario: 导出图片
- **WHEN** 在 iPad 上导出整板或选区为 PNG
- **THEN** 分享面板中出现对应的 PNG 文件

#### Scenario: 备份板书与题库
- **WHEN** 在 iPad 上点击备份板书、导出题库或导出完整备份
- **THEN** 分享面板中出现对应的 JSON 文件，内容与桌面版导出的格式一致

#### Scenario: 保存到「文件」
- **WHEN** 在分享面板中选择「存储到「文件」」并确认
- **THEN** 在「文件」应用中能找到该文件，并且可以在 WeduBoard 中重新导入

### Requirement: 取消分享不报错
用户在分享面板中取消时，应用 SHALL 回到导出前的界面，MUST NOT 显示错误或再次弹出面板。

#### Scenario: 直接关闭分享面板
- **WHEN** 分享面板出现后不选择任何目标就关闭它
- **THEN** 应用回到原界面，没有错误提示，也没有重复弹出

### Requirement: 非 iPad 环境沿用浏览器下载
不在 iPad 应用内运行时（桌面浏览器、桌面版），导出 SHALL 沿用现有的下载方式，MUST NOT 出现分享面板。

#### Scenario: 桌面浏览器导出
- **WHEN** 在桌面浏览器或桌面版中导出 PDF 或备份
- **THEN** 文件像现在一样直接下载，不出现分享面板
