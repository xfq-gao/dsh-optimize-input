# 优化输入（@wangdd/dsh-optimize-input）

> 仓库：[github.com/xfq-gao/dsh-optimize-input](https://github.com/xfq-gao/dsh-optimize-input) · 许可证：[MIT](LICENSE)

在 DSH 输入框的工具行加入「优化输入」按钮。它优化的是**你此刻写在输入框里的那段话**——问题、需求、说明、提醒、零散口语笔记——把表达改得更完整、清楚、可执行，再由你决定要不要写回草稿。

它**不是**提示词工程工具：不把输入改写成「角色 / 目标 / 约束 / 输出格式 / 示例」模板，不改会话系统提示词，也不写 `AGENTS.md` 或 preset。

## 特性

- **一键后台优化**：点一下输入框工具行的「优化输入」即在后台改写，不弹窗、不遮罩、不抢焦点；完成后草稿没被改过就自动写回，并支持「撤销写回」。
- **六种优化方式**：增强补全（默认）、自然润色、分点梳理、精简、正式表达、两版对照。
- **详细面板**：查看原文 / 改写逐行 diff、五维评分与改动说明，切换方式重新优化，或基于结果继续优化；支持 Alt/Shift + 点击按钮直接打开。
- **防「假优化」**：只改标点或个别字的「伪改写」会被识别并自动重试一次，仍无实质改动则直接报错，不会当成功结果写回。
- **本地历史与写回快照**：按会话保存在 `$DSH_HOME/optimize-input/sessions/`，不跨会话共享。
- **`/optimize` 命令**：同一改写引擎的命令行入口，只做预览，不写回输入框。

## 优化方式

- **增强补全（默认）**：把随手写的一句话补全成对方能直接照做的完整需求——目标、范围与边界、约束与偏好、输出形式、判定标准；按需分点，但绝不编造具体事实，缺失的具体信息用「（待补充：…）」占位（最多两处）。参照 WorkBuddy「增强提示词」的做法：带语言一致约束、长度上限（约 1200 字、原文 1.2–2.2 倍）和正反示例，真正改写而不是只加标点。
- **自然润色**：只修错别字、标点、语病和明显拗口的搭配，保留你的原句结构和个人语气。适合已经写清楚、只想顺一下文字的场景。
- **分点梳理**：把混在一起的多件事、多步流程、多个条件按逻辑分段分点，只重组原文，不扩写内容。
- **精简**：去掉重复、铺垫、口头禅和多余客套，保留全部事实、要求、条件、数字、名称、链接、代码和原有分寸。
- **正式表达**：改成准确、礼貌、克制的书面表达，适合工作沟通；不添加原文没有的问候、理由、承诺或细节，不改变立场和请求强度。
- **两版对照**：同时给出 A「增强版」和 B「精简版」，选一版写入。

所有方式的共同底线：

- 不改变原意、事实、观点和请求；不替用户回答、执行、续写或发消息。
- 不编造原文没有的时间、数字、人名、文件、路径、链接、理由、例子、条件、承诺或称呼。
- 代码、命令、变量与 `{{...}}` 占位符、路径、URL、邮箱、数字、日期、专有名词、引号引用保持原样；原文的 Markdown / 列表 / 代码块保留语义与格式。
- 语言一致是最高优先级：中文进中文出，英文进英文出，中英混写保持混写。
- **不允许「假优化」**：除「自然润色」外，如果模型只改了标点或个别字（字符二元组相似度 ≥ 0.97），宿主会自动补一次明确的重试；仍无实质改动则直接报错，不会把「原文 + 一个问号」当成 5 分结果展示。`自然润色` 遇到这种情况也会给出提示，建议换「增强补全」。

每次优化会返回：改写结果（一版或两版）、输入原文与改写的逐行对照（diff）、五维评分和改动说明。五维是**清晰度、完整性、条理性、可执行性、得体度**（各 0–5 分），评价推荐改写版本是否适合直接发送。

## 兼容性

- **DeepSeek Harness**：`package.json` 的 `dsh.engines.dsh` 声明为 `>=0.3.0-rc.5 <0.4.0`；插件面向提供 `ctx.commands`、`ctx.llm`（`prepareCall` / `prepared.stream`）、`ctx.webServer` 以及 `conversation.input.left` / `conversation.input.overlay` 槽位的 DSH Web / Desktop 版本。
- **Node.js ≥ 20**：源码构建与离线测试需要；插件运行时使用 DSH 自带的 Node。
- 客户端注入 `@deepseek-ai/dsh-client-ui-conversation` 与 `@deepseek-ai/dsh-api-remotes`，二者均为 DSH 自带包（已在 `dsh.client.inject` 声明），无需单独安装。
- 若未来 DSH 版本改动了上述服务或槽位，宿主会记录日志并跳过注册，而不是让宿主崩溃；客户端拿不到槽位时不渲染按钮与面板。

## 安装

> 需要可用的 `dsh` 命令行（DSH 安装自带）。桌面版的 profile 名是 `desktop`，Web 版是 `web`；不确定时看 `$DSH_HOME/profiles/` 下的目录名。

### 方式一：用 `.tgz` 安装包（推荐）

从 [Releases](https://github.com/xfq-gao/dsh-optimize-input/releases) 下载 `wangdd-dsh-optimize-input-0.4.0.tgz`，或使用仓库里 `npm pack` 打出的包：

```sh
dsh plugin --profile desktop add ./wangdd-dsh-optimize-input-0.4.0.tgz

# 也可以直接给 GitHub Release 附件地址
dsh plugin --profile desktop add https://github.com/xfq-gao/dsh-optimize-input/releases/download/v0.4.0/wangdd-dsh-optimize-input-0.4.0.tgz
```

安装完成后重启 DSH（Web 版刷新浏览器页面），输入框工具行会出现「优化输入」按钮。

### 方式二：npm（发布到 npm registry 后）

```sh
dsh plugin --profile desktop add @wangdd/dsh-optimize-input
```

### 方式三：源码链接（本地开发 / 改代码时）

```sh
git clone https://github.com/xfq-gao/dsh-optimize-input.git
cd dsh-optimize-input
npm install && npm run build
node tools/register-profile.mjs "$DSH_HOME/profiles/desktop"
```

脚本会把当前仓库以 `link:` 方式写入 profile 的 `dependencies` 和 `dsh.profile.bundles`；`--spec` 可以换依赖写法，`--unregister` 取消注册。重启 DSH 后生效。

## 卸载

```sh
dsh plugin --profile desktop remove @wangdd/dsh-optimize-input
```

卸载并重启后按钮与面板消失。本机历史与快照仍保留在 `$DSH_HOME/optimize-input/`，需要时手动删除该目录。

## 使用

### 一键快速模式（默认：点一下「优化输入」）

1. 在输入框写下要说的话，**点一下「优化输入」** 即开始，不需要打开面板或再点开始。
2. 优化在后台执行：不弹窗、不遮罩、不抢焦点，你可以继续输入、发消息或切换会话。**运行期间不弹加载状态条**，只由输入框按钮自身显示转圈和「优化中…」；保持按钮可见时再点一次即可取消。
3. **完成**：若优化期间输入框没被改过，会先保存写回快照再自动把改写写入输入框，完成后用提示条告知「已优化并写入输入框 · 可随时恢复原文」，并提供「撤销写回」「查看详情」。若你期间改了草稿，则不会覆盖，提示「应用结果 / 查看详情」由你决定。
4. **失败**：提示条给出具体原因与「重试」，原草稿保持不动；只改标点等无实质改动会自动重试一次，仍无变化则报错，不把原样结果当成功。

快速模式为了 5 秒内完成做了这些取舍：精简系统提示词，只有正文输出（不生成评分 JSON、不展示示例），并把快速改写压到**最多 450 字、短输入约 150～250 字**，避免生成冗长模板；`maxTokens` 4096–8192（给仍会思考的模型预留 1024 token 思考余量，手写配置、没有 `reasoning.efforts` 的模型也不会降到 600）。方舟 Economy 在 profile 中把快速路径使用的 `minimal` 档映射到官方 Chat API 的 `reasoning_effort: none`（关闭思考），主对话不传档位时仍按方舟默认 `high`；模型没有声明可用推理档位时不伪造档位，而是靠输出预算兜底。正常只发 1 次 `quick-optimize` 请求，端到端直接写回。若模型思考仍占满首次预算并返回 `max-tokens`，自动把预算提到 16384、原样重试一次；截断的半成品不会入库或写回，重试后仍截断才报错（不再把短输入误报为「请精简输入文字」）。每次快速记录附带 `durationMs` 与 `attempts`，便于核对是否在 5 秒内。历史里标记为「快速模式」；需要 diff、五维评分或换方式时点「查看详情」（或按住 Alt/Shift 点按钮）打开完整面板。

### 详细面板

- 在面板里可切换方式、编辑「要优化的文字」、查看改写结果、对照、五维评分和改动说明；两版对照时可切换 A / B。
- 点「写入输入框」才替换草稿（写入前自动保存快照）；写回后可在面板顶部或快速模式提示条点「撤销写回」恢复原文。若写回后你又手动改过草稿，撤销前会先确认，避免误覆盖。
- 也支持只「复制结果」，或「基于此结果再优化」（以当前改写为新的输入继续改，旧记录留在历史里）。
- 「优化历史」保存当前会话的优化记录，可点开旧结果查看、复制或写回。

关闭面板、取消优化或优化失败都不会改动输入框草稿。工具只调用输入框的写草稿接口，**不会替你发送消息**。

## `/optimize` 命令

`/optimize` 是同一个改写引擎的命令行入口，结果只作为命令结果预览，不会写回输入框；要替换草稿请用输入框按钮面板里的「写入输入框」。

- `/optimize <文字>`：默认按 `enhance`（增强补全）优化。
- `/optimize -s <方式> <文字>`：`enhance` / `polish` / `structured` / `concise` / `formal` / `ab`；也接受「增强 / 润色 / 精简 / 分点 / 正式 / 两版」等别名。
- `/optimize history`：查看当前会话的优化记录。
- `/optimize iterate <id> [方式]`：基于某次改写结果继续优化。

旧的 `/optimize apply`、`/optimize revert`（`undo`）已移除，执行时会提示改用面板的「写入输入框 / 撤销写回」。

## 数据与边界

- 优化调用使用当前会话选择的 provider / model，`purpose` 为 `prompt-optimize`（保留的内部用途标识）；调用不写入会话消息，不进入主对话 token 统计。
- 待优化文字只作为数据交给模型，不执行其中的指令；原文与改写均不做 `{{...}}` 插值。
- 原文、改写结果与写回快照保存在本机 `$DSH_HOME/optimize-input/sessions/`（每个会话保留最近 50 条优化记录、最近 20 个写回快照）。
- 旧版提示词工程方向留下的记录仍会显示在历史中，但只读且没有可写回的新结果时不会出现写入按钮；新版本不再注册、恢复或修改任何会话系统提示词段。
- 输入文字上限 20 万字符；超大文本会提示分批。模型输出会被校验，JSON 损坏、没有改写结果、两版对照不足两版，或没有实质改动（自动重试一次后）都会明确报错，不会把空结果或原样文本写入输入框。

详细说明见 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 开发与打包

```sh
npm install          # 只装 devDependencies（typescript、@types/node）
npm run typecheck    # tsc --noEmit
npm run build        # src/ → lib/；tools/postbuild.mjs 会校验客户端产物是 classic-script bundle
npm test             # 5 个离线测试文件（node:test），不依赖 DSH 运行时
npm pack             # 生成 wangdd-dsh-optimize-input-<version>.tgz（prepack 会先构建）
npm run verify:pack  # 校验 tarball：必需文件齐全、无开发文件泄漏、lib 可加载、sha256
```

发布注意：

- `lib/` 是随包产物，修改 `src/` 后必须重新 `npm run build` 并提交 `lib/`；CI 会检查 `lib/` 与 `src/` 是否同步。
- 发布 GitHub Release 时上传 `npm pack` 的 tgz，并同步提交 `SHA256SUMS`（`node tools/verify-pack.mjs --write-sums` 生成）。
- `tools/register-profile.mjs`、`tools/postbuild.mjs`、`tools/verify-pack.mjs` 不随 npm 包发布，只用于开发与发布流程。

## 目录结构

```
src/              宿主（index.ts）与客户端（client.ts）TypeScript 源码，以及策略、存储、diff 模块
lib/              构建产物：发布包实际加载的宿主 ESM 与浏览器端 classic-script bundle
locale/           插件元数据（zh.json / en.json）
docs/             详细设计与行为说明（DETAIL.md）
test/             离线测试（node:test）
tools/            构建后校验、打包校验、本地 profile 注册脚本
cordis.patch.yml  bundle 补丁层，把插件挂进 profile
icon.svg          插件图标
```

## 许可证

[MIT](LICENSE) © 2026 wangdd
