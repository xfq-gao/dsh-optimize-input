# Changelog

本文件记录公开版本的主要变化。版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [0.4.0] - 2026-12-26

首个公开版本，包名与仓库名统一为 `@wangdd/dsh-optimize-input`。定位从旧版「提示词工程」调整为**输入框草稿优化**：只改写用户此刻写在输入框里的话，不再注册、恢复或修改任何会话系统提示词段。

### 新增

- 输入框工具行「优化输入」按钮：一键后台快速优化，不弹窗、不遮罩、不抢焦点；完成时草稿未改动则自动写回（先存快照，可撤销），草稿已改动则由用户决定是否应用。
- 六种优化方式：`enhance` 增强补全（默认）、`polish` 自然润色、`structured` 分点梳理、`concise` 精简、`formal` 正式表达、`ab` 两版对照。
- 详细面板：逐行 diff、五维评分（清晰度 / 完整性 / 条理性 / 可执行性 / 得体度）与改动说明，支持切换方式、复制、基于结果继续优化、查看会话内历史。
- 写回与撤销：`record-draft` / `peek-draft` / `undo-draft` 快照链路，按会话保留最近 20 个写回快照，后进先出撤销。
- 防「假优化」：相似度 ≥ 0.97 时自动追加一次纠正重试；仍无实质改动则返回 `NO_SUBSTANTIVE_CHANGE`，不入库也不写回；`polish` 只给出提示。
- 快速链路输出预算兜底：`maxTokens` 4096–8192，遇 `max-tokens` 截断自动提到 16384 重试一次，截断结果不入库不写回；记录 `durationMs` 与 `attempts`。
- `/optimize` 命令：默认增强、`-s <方式>`、`history`、`iterate <id> [方式]`，仅返回文本预览；`apply` / `revert` / `undo` 已移除并给出提示。
- 中英文插件元数据（`locale/zh.json`、`locale/en.json`）与图标。

### 变更

- 每个会话保留最近 50 条优化记录；输入上限 20 万字符；原文与改写不做 `{{...}}` 插值。
- 旧版提示词工程记录仍可查看历史，但只读，不提供写回。

[0.4.0]: https://github.com/xfq-gao/dsh-optimize-input/releases/tag/v0.4.0
