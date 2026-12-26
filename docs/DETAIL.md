# 优化输入插件详情

## 定位

- 包名为 `@wangdd/dsh-optimize-input`，界面名称是「优化输入」；`/optimize` 命令保留作兼容入口，不随包名更改。
- 优化对象是输入框里的文字草稿（问题、请求、说明、提醒、口语笔记），不是系统提示词，也不是把话改写成 prompt 模板。
- 不注册 `prompt:optimized` 提示词段，不注入或覆盖会话系统提示词，不改 `AGENTS.md` / preset，不发送消息。
- 设计参照 WorkBuddy「增强提示词」：单轮无工具调用、跟随当前会话模型、语言一致最高优先级、只输出正文、后处理清洗包裹引号/代码围栏；不同之处在于本插件保留原文预览、diff、评分与可撤销写回，并增加无实质改动的自动重试。

## 方式

| id | 名称 | 做什么 | 不做什么 |
|---|---|---|---|
| `enhance`（默认） | 增强补全 | 把一句话补成完整需求：目标、范围/边界、约束/偏好、输出形式、判定标准；重组句子并按需分点 | 不编造具体事实、不写成论文、不替用户回答；长度约原文 1.2–2.2 倍、最多 1200 字 |
| `polish` | 自然润色 | 修错别字、标点、语病和拗口表达，去影响阅读的口头禅 | 不扩写、不补结构、不改个人语气 |
| `structured` | 分点梳理 | 多个事项/步骤/条件按逻辑分段或分点，加简短引导语 | 只重组，不新增要求、不扩写 |
| `concise` | 精简 | 压缩重复、铺垫、口头禅和多余客套 | 不丢事实、要求、条件、数字、代码、占位符和原有分寸 |
| `formal` | 正式表达 | 改写得体、准确、克制的书面语 | 不加问候、理由、承诺或细节，不改变立场与强度 |
| `ab` | 两版对照 | A 增强版（更完整），B 精简版（更短） | 两版都必须忠实原意；不足两版按失败处理 |

共同约束：保持原意、主要语言、说话人视角；不替用户回答或执行；不编造原文没有的信息；代码、命令、`{{...}}`、路径、URL、数字、专有名词原样保留；缺失的具体信息用「（待补充：…）」占位且最多两处，并在改动说明里提醒；语言一致是最高优先级。

## 结果

- `candidates`：`enhance` / `polish` / `structured` / `concise` / `formal` 只生成一个 `A`；`ab` 恰好两个 `A` / `B`。没有任何可用改写时按失败处理。
- `diff`：输入原文 → 当前选中改写的统一 diff（按行，三行上下文）。
- `scores`：清晰度 `clarity`、完整性 `completeness`、条理性 `organization`、可执行性 `actionability`、得体度 `tone`，各 0–5 分并附针对该段文字的理由；评价推荐改写版本。
- `summary`：主要改动说明，以及原文缺失且未代填的信息提醒。
- `warning`（可选）：只改了标点时的提示，建议换「增强补全」。

## 防止「假优化」

- 相似度判定：去掉空白与标点后计算字符二元组 Dice 系数；`≥ 0.97` 视为「只动了标点/个别字」。
- `enhance` / `structured` / `concise` / `formal` / `ab` 命中该阈值时，宿主自动追加一次明确纠正消息重试（`buildRetryMessages`）；第二次仍无实质改动则返回 `NO_SUBSTANTIVE_CHANGE`（502），不入库、不展示为成功结果。
- `polish` 允许轻度修改，但会把 `warning` 带回面板与命令结果，明确提示可换「增强补全」。

## 写回与撤销

- 优化过程只读：打开面板、切换方式、重新优化、失败或关闭面板都不会调用写草稿接口。
- 只有点击「写入输入框」才会把当前选中的改写版本交给 `inputActions.setDraft`。写入前 Client 先调用宿主 `record-draft`，保存 `{ before, after, at, entryId }` 快照；成功后才写草稿。
- 面板顶部的「撤销写回（N）」先 `peek-draft` 取最新的快照，核对当前草稿：如果写回后又手动改过，先用 `confirm` 提示覆盖风险，用户取消则不撤销；再带 `expectedAt` 调 `undo-draft` 弹出该快照，并把 `before` 写回草稿。
- 快照按后进先出保留最多 20 个；连续写回可逐次撤销。撤销只操作输入框草稿，不改历史记录。
- 草稿已是当前改写版本时禁用写入；没有候选、加载中或接口报错时不会写输入框。
- 面板还提供复制当前结果、基于当前结果继续优化（新记录保留 `parentId`）。

## 一键快速后台链路（按钮点击）

- 触发：点击输入框工具行的「优化输入」按钮（OptimizeButton）调用 `triggerQuickOptimize`，**不打开模态面板**；按钮显示「优化中…」，再点一次取消。
- 状态：**运行期间不弹加载/进度条**，只由输入框按钮自身显示转圈和「优化中…」，再点按钮即可取消；不抢焦点、不遮罩。完成、失败、取消等结果通知仍在需要时由 `renderToastDom` 挂到 `document.body`（`#dpo-toast-root`，不随会话切换或面板关闭而消失）。
- 请求：`POST /optimize-input/api`，`{ action: 'quick-optimize', sessionId, input }`。宿主 `runQuickOptimization` 使用 `buildQuickMessages`（约 300 字系统提示词，只输出正文，不含 JSON 契约与 few-shot 示例）、`cleanQuickReply`（去代码围栏 /「优化后：」前缀 / 包裹引号）、`callModel(..., fast=true)`（在模型支持的 `reasoning.efforts` 中按 none/off/disabled/minimal/low/lite/fast 优先级选最低档；`quickOutputBudget` 给改写长度外加 1024 token 思考余量，并将 `maxTokens` 限制在 4096–8192），不再请求 diff / history，不计算五维评分；结果以 `mode: 'quick'` 的 `StoredEntry` 入库（scores 为空），并记录 `durationMs`（本次快速请求实际耗时）与 `attempts`（模型调用次数，便于验证 5 秒目标与是否触发预算升级）。
- 提速设计：快速提示要求精炼优先，一般不超过原文 2 倍、最多 450 字；原文不足 30 字时控制在 150～250 字，不逐项凑章节，减少 decode 时间。profile 为方舟 Economy 声明 `minimal: none / low: low / high: high / max: max`，快速链路按优先级会先选到 `minimal`，pi-ai 将其发送为 Chat API 的 `reasoning_effort: none`（官方语义为关闭思考）；主对话不指定档位时省略该字段，仍使用方舟默认 `high`，不受影响。
- 输出预算与推理兜底：手写配置、没有 `reasoning.efforts` 的模型可能默认仍会思考，思考与正文共用输出上限。因此预算下限固定 4096，不能按「只输出正文」压到 600；拿不到可靠档位时不发送伪造的 `reasoningEffort`。若首次仍以 `max-tokens` 结束，`runQuickOptimization` 自动把预算升到 16384 并用相同消息重试一次，之后该次运行沿用较大预算；只入库/写回完整结果。两次都截断才返回 `OUTPUT_TRUNCATED`，快速模式提示「模型的思考过程可能占满了本次输出额度」并建议重试、换非思考模型或减少输入。
- 防假优化：与快速面板相同，`isSubstantiveChange` 低于相似度阈值（≥0.97 视为只改标点）时自动追加一次纠正消息重试；仍无实质改动返回 502 `NO_SUBSTANTIVE_CHANGE`，不入库。
- 完成：
  - 输入框草稿与点击时一致 → 自动调 `record-draft` 保存写回前快照，再 `inputActions.setDraft` 写入改写；toast 显示「撤销写回」「查看详情」。
  - 期间用户改过草稿 → 不覆盖；toast 显示「应用结果」（显式写回并留快照）与「查看详情」。
  - 用户已切到别的会话 → 不写草稿；「查看详情」在非原会话时改为复制改写结果到剪贴板。
- 失败：toast 显示错误原因与「重试」，原草稿保持不变。
- 详细面板保留：点 toast 的「查看详情」或以 Alt/Shift + 点击按钮，打开原面板看 diff / 历史 / 切换方式重新优化。

## 宿主接口

- `ctx.commands.register`：`/optimize`，支持 `-s <方式>`、`history`、`iterate <id> [方式]`；仅返回文本预览。`apply` / `revert` / `undo` 会返回错误提示已移除。
- `ctx.webServer.register`：`/optimize-input/api`（exact、`auth: 'required'`、POST JSON）：
  - `optimize` → 调模型并校验结果，返回 `{ entry }`。
  - `quick-optimize` → 一键快速链路，返回 `{ entry, draftUndoCount }`。
  - `history` / `state` → `{ sessionId, entries, draftUndoCount }`。
  - `diff` → 输入原文与改写的统一 diff 和统计。
  - `record-draft` / `peek-draft` / `undo-draft` → 草稿写回快照与撤销（`undo-draft` 支持 `expectedAt` 乐观并发校验，记录变化时返回 409 `UNDO_STALE`）。
  - 旧 `apply` / `revert` / `undo` 返回 410 `ACTION_REMOVED`。
- 数据目录：`$DSH_HOME/optimize-input/sessions/<encoded sessionId>.json`，原子写；读取旧记录时忽略遗留的 `applications` 字段。
- 模型调用：`ctx.llm.prepareCall` → `prepared.stream`，`purpose: 'prompt-optimize'`；聚合文本块，忽略 reasoning / 工具增量；不向会话追加消息。

## 已知边界

- 模型改写质量取决于当前会话所选模型；解析或校验失败时会报错，不写回。
- `ab` 两版各自独立，切换候选时会重新加载对应 diff。
- 历史记录按会话保存，不跨会话共享草稿或撤销栈。
- 旧版本遗留的 prompt 改写记录可查看历史，但不会提供写入候选，旧版系统提示词段也不会由本版本恢复。
