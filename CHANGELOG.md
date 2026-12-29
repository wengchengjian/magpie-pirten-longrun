# 更新记录

## 0.1.8 — 2026-12-29

- 修复 Codex Guardian 自动审批携带额外来源标记时在本地被误拦截的问题，保留普通后台任务的拦截规则（#10）。
- 改进认证头脱敏。遇到敏感内容拦截时，按需在同一会话加强脱敏并省略较早的工具输出，保留工具配对。仍失败时提示本地命中的字段、规则和长度（#9）。

## 0.1.7 — 2026-12-29

- 修复 #2 中触限换会话后重发旧历史的问题。100 次调用或 100 轮触限时，只在真实用户请求处通过任务摘要交接，工具执行中提示新开会话。250K 重试沿用原会话。
- 预算裁剪与轮数折叠优先保留最近两次真实问答及最近 15 轮，客户端回传本地或模型生成的摘要后按账号、会话和摘要指纹恢复配对的对话与工具记录。
- 支持 Codex Guardian 自动审批请求，使用独立会话并保留结构化输出约束（#7）。

## 0.1.6 — 2026-12-29

- 新增面向用户自有本地仓库的批量 Codex 任务执行器 `scripts/task-runner.mjs`（`npm run task-runner`）：支持手写 `tasks.json` 清单或 `--scan-repos <dir>` 自动发现本地 git 仓库并探测技术栈与测试命令（Node / Rust / Go / Python），内置 `audit`（只读审查）、`tests`（单测补齐）、`hygiene`（警告与异常修复）三套双阶段维护预设，支持 `--exclude`、`--clean-only`、`--out` 导出清单、同仓互斥与跨仓并发 `--concurrency`、可选 `followUpPrompt` / `verifyCmd`、原子断点续跑状态文件、`429` 全局退避、`401/403` 快速熔断以及含 `codex resume <id>` 与 `git diff --stat` 的 Markdown 汇总报告

## 0.1.5 — 2026-12-29

- 为空闲静默补轮次（`src/silent-followup.mjs`）新增按账号（`keyHash`）隔离的上游错误码冷却与熔断机制：前台及静默请求任一端收到 `429` 时尊重 `Retry-After` 并至少冷却 60 秒（指数退避至 5 分钟，连续 2 次清空该账号待发队列，队列内首个撞 429 立即刹停后续排队子代理）；收到 `401`/`403` 或连续 2 次 `5xx`/网络异常时立即熔断并清空待发静默队列，仅在后续出现 `200 OK` 时自动恢复，多账号互不影响

## 0.1.4 — 2026-12-29

- 新增插件层「空闲静默补第 2 轮」能力 `src/silent-followup.mjs` 与选项 `silentFollowupMode`（`"off"` / `"subagent"` / `"all"`，默认 `"off"`）、`silentFollowupIdleMs`（默认 `45000`）、`silentFollowupMinAssistants`（默认 `14`）：对编码子代理与 T3 Code 子线程在产出完整纯文本收尾且空闲无新请求后，按 FIFO 串行复用原 `alias` 与 `tool_choice: "none"` 静默补发 1 条脱敏后的随机只读复核提示并完整读干响应流，零阻塞、零修改客户端会话
- 默认出站输入预算 `maxInputTokens` 由 `170000` 提升至 `200000`，减少中长会话过早触发有损裁剪并提升缓存命中率
- 修复 `src/budget.mjs` 预算裁剪在超预算时把长会话裁到 14 轮以下导致 `Too few assistant turns` 的问题：当历史达到 14 轮及以上时，优先在 `>= 14` 轮候选切点内通过摘录尾部大工具输出保住至少 14 轮可见尾部（加上当前回复 ≥ 15 轮）

## 0.1.3 — 2026-12-29

- 修复 Codex 编码子代理被误拦截为 400 的问题：主会话和各子线程独立续跑并共享输入、指令和工具校验，标题生成、采样、记忆和自动审查仍在本地拦截；同时修复对象形式的嵌套 `x-codex-turn-metadata` 遗留原始线程 ID 的问题
- 长会话折叠与 170K 上下文预算裁剪原样保留首次出现的 Codex `# AGENTS.md instructions ... <INSTRUCTIONS>` 指令消息，跨多轮再次折叠不揉进检查点，重复副本正常归档且不影响系统指令前置校验
- 新增 Magpie 插件选项 `compactionMode`、`compactionModel`、`compactionEffort`、`compactionPrompt`、`maxInputTokens`，以及独立的 `qualityRepairModel`、`qualityRepairEffort`、`qualityRepairPrompt`、`qualityRepairPrompts`、`qualityRepairPromptPrefix`、`qualityRepairTimeoutMs`；`package.json.magpie.options` 提供编辑示例，运行时代码自行合并默认值
- Pirten 不支持原生上下文压缩：默认 `compactionMode: "local"` 保持纯本地摘要；改为 `"model"` 后会清理压缩元数据、媒体、旧压缩项和工具声明，把历史编码为文本检查点，通过本机 Magpie 网关调用配置的非 Pirten Magpie 模型，再包装为 Codex 可消费的摘要响应；Magpie 的 Codex 摘要链路会被接管，直接到达 loader 的 `/responses/compact` 也不转发，后台任务压缩直接拒绝，网关回落只生成本地摘要，失败、空回复、不完整响应或异常回退本地摘要
- 质量补全模型强制使用 Pirten 自有 provider（`pirten-longrun` / `pirten` / `pirten-2`）和插件已知模型（`gpt-6.3-astra` / `gpt-6.2-sol`），拒绝 OpenKodo、Capy 及未知模型；压缩模型则拒绝 Pirten 自有 provider，可使用其他 Magpie 模型
- 新增共享多 Agent 适配层 `src/agent-sessions.mjs` 与质量补轮次脚本 `scripts/quality-repair.mjs`：兼容 13 类本地客户端（`codex`、`claude`、`opencode` v1+v2 SQLite、`pi`、`dsh` 多帧 `.jsonl.zstd`、`zcode` SQLite、`qoder-cn`、`qoder`、`qoderwork`、`qwenwork`、`workbuddy`、`antigravity`、`gemini`），支持 `--client all|resumable|<逗号列表>` 与各客户端路径覆盖；支持 `--scan-local`（按生效模型逐段统计轮次以识别中途切模后的 Pirten 单轮风险，零模糊匹配）、`--any-model`（跨模型筛选 1..8 用户 / 15..99 助手候选池）、`--direct --session <id>` 单会话直连补轮次与质量接口保守匹配（默认 3 分钟兜底窗并支持 `--exact-only`），支持 `codex` / `claude` / `opencode`（含 `--opencode-model-prefix`） / `pi` 原生 CLI 续跑及只读客户端安全跳过；默认 `pirten-longrun/gpt-6.3-astra`，内置 6 条只读短任务提示随机抽取发送并附带 `[quality-repair]` grep 前缀，自动读取 Magpie `plugins.json` 中本插件选项
- 新增 `scripts/quality-slices.mjs`：按真实用户边界通过动态规划批量切分本地会话，默认切分 Codex rollout，并支持通过 `--client all` 或指定客户端列表将 `claude`、`opencode`、`pi`、`dsh`、`zcode`、`qoder-cn`、`qoder`、`qoderwork`、`qwenwork`、`workbuddy`、`antigravity`、`gemini` 规范化后走同一套 DP 切分与落盘校验；默认要求每片至少 2 条有意义且有回复的真实用户消息、15~100 条助手消息，支持任务内插话引导、拦截助手回复截断与 `/handoff` 误吞，保留工具配对与含 `source.client` / `byClient` 的可审计 manifest，支持 `--verify` 与 `--apply` 落盘自检、幂等及共享输出保护

## 0.1.2 — 2026-12-28

- 修复归档检查点泄露 `pirten_ref:v1:`、`encrypted_content`、`encrypted_function_args` 等不透明引用；旧检查点会就地清理，近期原生 reasoning 字段保留
- 新增 `invalid_vault_reference`、`本站不支持上下文压缩`、推理完整性校验失败的识别与原 alias 一次恢复；恢复耗尽返回 400 `invalid_request`，不再返回 503 导致宿主反复重试
- 压缩请求本地生成摘要响应，历史 `compaction` 项展开为文本，出站清理压缩元数据。修复普通指令和带工具请求误触发摘要。两个模型均按 256K 声明客户端窗口，出站按 170K 估算预算裁剪
- 修复预算裁剪后保护范围仍引用旧下标的问题，避免误摘录跨固定指令的工具输出；深层归档超过递归上限时改为有界占位，不再保留深层不透明引用
- 本地摘要、检查点预览与预算归档旧工具输出摘录均避开 UTF-16 代理对；字符串标准压缩提示也能被识别；`magpie1:` 摘要改用无 Node `Buffer` 的纯 JS Base64URL 解码，保持嵌入运行时约束
- 修复真实长会话折叠：识别重复 developer 提示、`<tools>` / `<model_catalog_change>` 动态提示，支持 `tool_search_call` / `tool_search_output` 配对
- 预算归档压缩旧检查点、reasoning 摘要、工具参数/输出与 `tool_search_output` 工具定义，固定指令两侧的历史共用 170K 估算预算
- 修复追加固定指令和新任务后旧历史被跳过导致的 100 轮报错。按整份请求判断阈值，分段折叠与裁剪，保护跨指令工具配对。默认保留目标调整为最近 15 轮
- 同段检查点合并并保留来源与助手、工具证据。多次裁剪累计省略记录数，优先保留首末任务。追加历史时校验并复用脱敏归档前缀
- 子代理、标题、采样、记忆等后台辅助请求在本地拒绝，不占主会话或写入会话状态；主会话复用同一别名，不再每 90 次请求主动轮换，真实触界时才轮换
- 发往上游前校验输入、编码指令、工具声明及工具调用/结果配对，避免不完整上下文形成低质量会话；`tool_choice: "none"` 在工具声明完整时正常放行
- 修复持续模式 `reasoning.effort: "disabled"` 被误拦截导致的 400，改为原样透传并补齐 `reasoning.encrypted_content`；修复后台请求识别正则引发的 `i is not defined` 502
- SSE 在 `response.created` / `response.in_progress` 后最多再等 100ms。首次输出后停止逐帧解析。成功流在首字前异常结束时返回 503，空的 429 和 5xx 流保留原状态码，已输出后的断流不重放
- 每次尝试只读取一次 `getAuth()`，重试前再读取最新 key
- 发往 Pirten 的非文本媒体块替换为文本占位，修复「本站只收文本」400
- 模型声明 `multiAgentVersion: "v1"`，领队使用本插件模型时子代理任务以纯文本下发，避免 ChatGPT 密封任务；LongRun 只接收主会话请求，请在 Magpie Agents 页面将子代理和后台任务模型设为其他模型
- 出站脱敏递归覆盖工具定义、元数据与调用参数，补齐连接串、凭据赋值、认证头、PGP 私钥与常见云 token，并保护 Magpie 占位符和协议字段；保持上兆请求十几毫秒耗时
- 识别上游「疑似真实密钥/私钥/凭据」拦截，在原会话启用更强脱敏重试一次；耗尽返回 400 `invalid_request`
- 补充长会话恢复、前缀复用、旧工具输出预览缓存、后台请求拦截、工具配对、推理档位和压缩识别回归测试

## 0.1.1 — 2026-12-28

- 修复真实 Codex 长会话请求一直 503：预算归档不再复制历史内联图片/媒体字节，改为一行文本占位，3.75 MB 会话压缩到约 400 KB
- 支持 `additional_tools`（固定在请求开头原样保留，不归档）与 `agent_message`（作为子代理消息归档），此前它们会让折叠直接放弃
- 强制折叠后无条件再跑预算裁剪，保证 100 轮 / 250K 重试请求体积单调下降
- 补充真实形态回归：单块 >64 KiB SSE 无损透传、旧图省略、additional_tools / agent_message / 时间变化后的动态 developer

## 0.1.0 — 2026-12-27

- 从 `MYCF711/magpie-plugin-scaffold` 生成独立的 Magpie Pirten 供应商插件，包名为 `magpie-pirten-longrun`，provider id 为 `pirten-longrun`
- 使用 `@ai-sdk/openai` 直走 Responses API，启用 `passthrough` 保留 Codex 原始请求载体
- 支持 API key 登录、静态模型 `gpt-6.3-astra` / `gpt-6.2-sol` 和本地模型列表
- 新增 100 次累计调用、100 轮对话、250K 上下文三类错误的零输出有界重试
- 新增 Codex session/thread/window/turn metadata 完整轮换与并发去重
- 新增无损检查点、工具配对保护、媒体附件保留、170K token 预算和出站脱敏
- 新增独立状态目录、文件权限/符号链接防护、短期锁与原子写入、损坏状态保护
- 新增 SSE 空前置帧零输出判定、普通错误回显防误判、重试前密钥刷新、敏感请求头剥离与尾部稳定 developer 保护
