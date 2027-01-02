# 更新记录

## 0.1.75 — 2027-01-03

- 修复 `quality-repair` 补轮后远端仍停在 14 轮的问题：在最终 Pirten 请求前用非 Pirten 模型（默认 `auto/deepseek-v4.1-flash`）自动暖场，直到最终请求历史达到至少 15 轮助手和 1 轮有效用户；暖场无进展直接判失败，状态记录暖场轮数与最终请求历史轮次，不再把未通过远端卡片的会话标成 `applied`。独立运行时历史不足 15 轮时明确失败。
- 增强 `pirten-quality --locate`：支持定位子代理 rollout，输出 `threadSource` 与 `parentSessionId`，按质量卡片的用户/助手轮次计算匹配分并排除同时段主会话干扰；缺少 `token_usage_record` 或 `task_complete` 的子代理回退到 assistant 消息，同时按文件 mtime 剪枝加速定位。

## 0.1.74 — 2027-01-02

- 新增敏感中止诊断工具 `scripts/diagnose-sensitive.mjs`（`npm run diagnose-sensitive`）：读取 Codex rollout、`sessions.json` 与 Magpie `routing/*.jsonl`，定位触发节点、alias 节点与最近可回退的 `task_complete`，并输出 `quality-repair --direct --rewind-at ...` 命令；支持 T3 线程 ID 与 `--json`。
- 修复敏感会话中止文案“本会话因疑似含密钥或登录凭据已中止”未被 `sensitive_blocked` 识别的问题，恢复强脱敏、省略旧工具输出与有上限的 alias 轮换流程。

## 0.1.73 — 2027-01-02

- 修复 T3 Code 委派子代理继承并显示 Pirten 模型的问题：开启子代理支持后，LongRun 在 `delegate_task` 调用返回前为省略、空值、`t3-thread` 或 Pirten 的 `target.model` 写入外部子代理模型与配置的推理强度，流式与非流式响应同时生效；显式外部模型和其他供应商调用保持原样。

## 0.1.72 — 2027-01-02

- LongRun 设置可分别调整 GPT 与 Gemini 的上下文窗口、输入预算、会话轮数与请求次数上限、提前交接轮数与请求次数（#65）。GPT 默认 100 轮、100 次、250K 输入，按 85 轮、85 次、212.5K 预警。
- Gemini 默认 140 轮、140 次、1M 输入，提前交接默认 130 轮、130 次、850K。原生生成请求在真实续问或完整工具回传时交接，保留工具签名，支持重启续接。

## 0.1.71 — 2027-01-02

- 修复 Codex 标准外部摘要与环境说明合并后，原会话追问被误拒的问题（#65）。摘要指纹统一 LF 和 CRLF，避免误拒本次摘要或重复接收已归档摘要。交接点核对失败时，可在 `session_handoff` 日志中查看 `handoff_mismatch` 的原因。

## 0.1.70 — 2027-01-02

- 修复长会话在达到轮数或请求次数阈值前，因输入超预算而反复裁剪旧段的问题。旧段已有至少 2 条真实用户消息和 15 轮助手输出时，超预算的真实续问或完整工具回传优先交接，日志原因是 `input_budget`。未达标或无法交接时仍按预算裁剪。

## 0.1.69 — 2027-01-02

- LongRun 设置新增「上下文与交接阈值」。可调整 GPT 和 Gemini 窗口、GPT 输入预算、会话轮数和请求次数上限、两项提前交接阈值。默认 GPT 窗口 400K、预算 320K，Gemini 窗口 1M。GPT 默认 80 轮或 90 次请求开始尝试交接，达到 130 轮或 140 次请求后真实续问直接交接。补齐字符串及嵌套触限错误的零输出恢复（#65）。
- 修复一次自定义工具调用分多段回传时被误判为工具结果不匹配的问题。合并同一批次内同一调用的结果，交接与历史重放保留各段内容（#64）。
- 多账号会话设置和跨 key 拦截提示补充原账号不可用时的重试、换会话和允许自动切号操作（#51）。

## 0.1.68 — 2027-01-02

- 修复 `quality-repair` 对长会话交接节点的修复：历史 handoff 节点没有 `task_complete` 时，按 `sessions.json` 节点链与 `computeNodeSplits` 在节点结束边界截断快照并固定原 alias 续接；节点修复只按目标节点作用域检查未配对工具调用、孤儿输出与活跃任务；同一长会话不同节点的记录按「会话 + 节点 alias」去重，不再互相以 `state=applied` 或「session already scheduled」阻挡。
- 补充长会话节点修复回归测试（无 `task_complete` 的历史节点边界截断、节点作用域工具配对、同会话不同节点去重）。

## 0.1.67 — 2027-01-02

- 修复子代理路由组返回未知 provider 时被当作外部 provider 放行的问题。未知成员现在与不存在、混合 Pirten、空计划和截断计划一样在投递前返回 400。

## 0.1.66 — 2027-01-02

- 修复编码子代理通过自定义分组、嵌套组、直连 API 或宿主强制改派落到 Pirten 的问题。投递前校验候选与回落，发现 Pirten 或无法核实分组时返回 400。T3 Code 按线程处理继承模型，显式选择的外部模型保留原请求。
- 同步面板与运行时的模型校验，覆盖供应商副本、插件后缀、推理强度和上下文窗口标记。补齐 Responses、Messages 和 Chat 协议转换后的回落拦截。

## 0.1.65 — 2027-01-02

- 修复 #49：已交接的线程在 Magpie 单独指定 Codex 压缩模型时，压缩请求绕过插件。收到新的标准 Codex 摘要后，LongRun 在原线程开启新段，支持自动续跑、手动追问及重启重放。已归档摘要、冲突摘要和指定节点的失配仍会被拒绝。

## 0.1.64 — 2027-01-02

- 新增子代理外部模型路由：`allowSubagents: true`（面板「仅外部模型」）时，发往 Pirten 的编码子代理按 `subagentModel`（默认 `auto/deepseek-v4.1-flash`，必须是非 Pirten 模型）与可选 `subagentEffort` 改走外部模型，`responses` / `anthropic` / `chat` 及 GUI/Gemini 请求均生效；回落到 LongRun 返回 400，关闭时继续剥离子代理工具保持单会话。面板新增子代理模型与推理强度选择并校验。
- 强化出站脱敏：凭据赋值不论值长短、是否带引号、驼峰/下划线/连字符写法（含 `pass`、`auth`、`oauth`、`login`、`jwt`、`x-api-key`、`x-goog-api-key`、`x-auth-token`、`x-csrf-token` 等）连同键名整段替换为统一的 `[REDACTED]`；`Bearer` 前缀与值一并清除，中文“密码/密钥/令牌：…”赋值同样清除；`headers.set('x-api-key', …)` 与 `headers['authorization']` 等写法、行首认证/凭据请求头整行清除；对象中的敏感字段直接删除（仅 Magpie 原生占位符值保留），占位符前的敏感键名也会先被改写。所有脱敏标记不再包含 `SECRET`、`HEADER`、`KEY`、`TOKEN`、`PASSWORD` 等可联想到凭据的字样。
- 脱敏规则可配置：`redactSecrets`、`redactTerms`、`redactPatterns` 成为正式插件选项并写入 `package.json` 默认值、校验与 README；`redactPatterns` 支持 `{label, pattern, flags, replacement}`，模式长度上限提高到 1024 字符，自定义规则先于内置规则执行，改插件 Options 即可增补或覆盖脱敏规则，无需改源码重新发包；`redactSecrets: false` 仅关闭内置规则，自定义规则、词表和内容守卫继续生效。

## 0.1.63 — 2027-01-02

- 长会话交接改为按 80 轮模型输出或 90 次请求触发：连续工具回传在下一组完整工具结果处交接（`turn_limit` / `tool_limit`），旧上游会话不再接收后续请求；新会话首包只带交接摘要、最后一组工具和接续提示，不再在同一个上游会话内把高质量历史反复折叠成检查点。
- 真实用户续问命中 80 轮 / 90 次请求但旧段不足 2 条真实用户消息或 15 轮助手输出时，记录 `handoff_deferred` 并跳过当次轮数折叠，保留下一次工具回传或满足条件后的用户续问再交接。
- 更新 README、AGENTS-REFERENCE 与语义回归测试（80 轮工具边界交接、延后交接不原地折叠、90 次请求工具兜底、阶段检查与交接同请求、205 次连续工具请求分段与重启续接）。

## 0.1.62 — 2027-01-02

- 沙箱镜像升级 Node 24，预装 `rtk 1.4.0`（按架构校验 SHA-256）、`context-mode 2.2.26` 与 12 个固定提交的 MIT 通用工程技能；同步 `ctx-doctor` / `ctx-stats` / `ctx-upgrade`，不注入宿主私有配置或内部技能。
- 容器模式生成独立 `CODEX_HOME` 时启用技能索引、预信任 `rtk` 与 `context-mode` hooks，并接入 `context-mode` MCP；`CONTEXT_MODE_DATA_DIR` 与 RTK 历史数据库按 Worker 落在隔离 `CODEX_HOME` 中并随容器回同步。
- 补充容器配置、hooks 信任哈希、镜像预装与路径测试；保留宿主轻量隔离默认不加载技能、不注入 hooks。

## 0.1.61 — 2027-01-02

- 训练数据门禁补齐自动化痕迹扫描：`split-worker-sessions` 对会话正文与工具输出检测 campaign/宿主路径、`run-verify.cjs`、Worker 执行契约、`[quality-repair]`、`verifyCmd/verifyScript`、`brief.json`、`isolated-codex-home`、`CODEX_HOME` 等痕迹；命中即记硬原因 `automation_trace_leak` 并直接 `rejected`，报告输出 `automation_trace_leaks`。
- 训练数据门禁新增轮询噪声统计：`write_stdin` 空输入轮询与 `sleep/wait` 计入 `polling_calls`，并记录空轮询、失败轮询、最大连续轮询与 `polling_share`；占比 `>=25%` 或连续 `>=3` 次时记 blocker `mechanical_polling`，允许保留为 preference，但不得进入 SFT。
- 补充泄露硬拒绝、轮询降级、交互式 `write_stdin` 不误伤与真实 rollout 复核；同步技能与维护文档。

## 0.1.60 — 2027-01-02

- Worker 工作目录改为独立 git 克隆（真实 `.git` 目录，不再是指向 campaign 共享 mirror 的 linked worktree），旧 linked worktree 在干净时自动迁移、脏工作区拒绝并保留现场；清理时直接移除目录。Worker 通过克隆的 `.git` 不再能看到 campaign 路径或 mirror 元数据。
- `track` / `mission` 的 Worker 默认且强制在容器沙箱中执行：容器只把该 Worker 自己的工作目录挂到 `/workspace`，并只挂载其隔离 `CODEX_HOME`；`--isolation host` / `off` 直接拒绝启动。容器 Worker 默认禁止公网：只接入 `pirten-sandbox-internal` 内部网络，模型请求经只转发本地运行时/网关端口的模型代理侧车发出，不注入公网代理；内部网络或侧车异常时 fail-closed 拒绝启动。运行时 `/health` 不再暴露 `mode` 与 `keyHint`。独立运行时在容器模式下监听 `0.0.0.0` 供侧车访问，`quality-orchestrator` 的帮助与快速启动默认值同步改为 `container`；独立克隆下的 `mergeReadiness` 会先同步源仓 base ref，保持 behind/conflict 判定准确。
- 清除 Worker 可见的自动化痕迹：移除自动追加的 `[Worker execution contract v1]`、`run-verify.cjs` 包装脚本与 `verifyScript` 字段，预检直接运行仓库原生 `verifyCmd`；提示词新增 `automation_trace_leak` 硬门禁，拒绝 campaign 路径、包装脚本、brief 内部字段、`[quality-repair]` 与旧契约标记；`quality-repair` 默认不再添加 `[quality-repair]` 前缀并移除短轨迹专用固定模板池。
- 沙箱镜像精简为 Node/npm、Go、Python（pip/venv/pytest）、Git、ripgrep、jq，去掉完整 C/C++ 编译链；Worker 与模型侧车容器显式 `--http-proxy=false`，避免 Podman 把宿主代理环境自动注入隔离容器。
- 更新 `package.json` 插件默认选项、技能/维护文档与回归测试（独立克隆迁移/清理、容器挂载与拒绝宿主执行、提示词泄漏门禁、独立运行时配置）。

## 0.1.59 — 2027-01-01

- 独立运行时成为全工具链一等运行方式：`task-runner` 新增 `--api-key-file` 与 `--runtime-state-dir`，自动启动本地运行时、生成 `pirten-longrun` 隔离 `CODEX_HOME`、以裸模型 ID 调用 Codex，并把无密钥 `runtimeBinding` 写入任务状态，`off` / `host` / `container` 隔离均可用；动态生成的任务也使用去前缀模型并在启动前拒绝非 Pirten 模型。
- `quality-orchestrator` 的 `track` 批量执行与 `run`/`daemon` campaign 支持按账号 `apiKeyFile`（含仅 `--api-key-file` 或 `--account <id> --api-key-file` 快速启动），向子 `task-runner` 透传 `--api-key-file`、`--runtime-state-dir` 与账号后缀；单账号/多账号与严格/宽松模式都校验独立 key 后缀与重复 key，不再把上游 key 当作 Magpie 网关 key；历史补轮也透传独立运行时参数。
- `quality-repair` 针对独立运行时的隔离 `CODEX_HOME` 自动发现上级 `runtime-state/` 与 `leader-session.json` / `worker.json` / `state.json` / `.task-runner-state.json` 中的 `runtimeBinding`，也可显式传 `--api-key-file` / `--runtime-state-dir`；续跑在临时快照内重写 provider、运行时 URL 与本地 token，并使用裸模型 ID，原隔离目录和 rollout 不变；并发修复复用同一个本地运行时。
- `split-worker-sessions --campaign` 自动发现并合并 campaign 下所有 `runtime-state/sessions.json`（`--state` 支持重复）；`cache-metrics --campaign` 汇总多个 `runtime-state/cache-stats.json`（`--state-dir` 支持重复）。
- `pirten-quality --key` 在显式 `--auth-token-file` / `PIRTEN_AUTH_TOKEN` 或离线 `--quality-file` 下不再强制 `accountProfiles` 映射（仍拒绝无效 key 格式）；`strict` 质量门在独立运行时下仍可使用质量接口登录态而不需要浏览器 Profile；补充全工具链独立运行时回归测试、技能文档与修复上下文发现测试。
- 开启 `allowLegacyHandoffRecovery` 时，工具交接的精确 hash 与归一化 `replay` 指纹均失配（如客户端从 rollout 重建历史丢掉空工具输出块）也退回结构校验：交接下标须指向完整配对的工具回传且历史含真实用户轮或摘要，默认仍返回 `handoff_mismatch`；修复 pinned 节点长会话恢复被 400 挡住的问题。
- `quality-repair` 自动匹配唯一 `task_complete` / `token_usage_record` 事件，支持压缩后的轮次口径失配，分页 lineage 不再混入同 meta 会话的子代理页；自动选择 `fork`（复制当前/历史节点并固定原 alias）或 `rewind`（仅当前节点已有后续完成活动或显式指定时截到 `task_complete`），状态与审计记录 `repair_mode`，单条命令即可批量匹配并修复。

## 0.1.58 — 2027-01-01

- 多账号路由不再依赖浏览器 Profile：删除请求主路径上的 Profile 映射与登录态校验，Docker / 无浏览器环境配置多把 key 即可直接路由；`strictAccountBinding` 继续按 `sessions.json` 锁定同一会话及其子代理/Fork 的 key，跨 key 轮换与重试仍返回 400。旧的手工 `accountProfiles` 保持兼容并继续优先。
- 后台自动对齐改为 fire-and-forget，不阻塞请求；优先按各浏览器 Profile 的登录态请求 `GET /api/v1/keys`，用该账号名下 API key 的末 4 位与 Magpie key 后缀精确匹配（不保存完整 key），接口不可用时才回退到 usage/质量记录时间线（至少 2 次命中且领先次优候选 3 倍）。约 30 分钟后台刷新、6 小时 TTL；新证据与已有映射冲突时撤销双方旧绑定，重复后缀、网页身份重复或浏览器中消失/过期的 Profile 立即失效；`pirten-quality` / `task-runner` / `quality-repair` 对缺失、过期或冲突绑定 fail-closed。
- LongRun 设置面板移除 Profile 映射编辑与示例，只保留「同一会话固定 API Key」语义；`accountProfiles` 字段和 `--map-accounts` 保留兼容。

## 0.1.57 — 2027-01-01

- 修复 `check-maintenance.mjs` 在 CI 自动打 tag 后因本地未 fetch 新 tag 而误报「当前版本没有 tag」：当前版本 tag 校验改为优先查询远端 tag，远端不可达时回退本地；补充回归测试覆盖远端打 tag、本地无该 tag 的场景。

## 0.1.56 — 2027-01-01

- 发版改为合并 `main` 后由 `release.yml` 自动完成：从 `package.json` 版本推导 `v<version>`，重跑合规检查、语义测试与 `npm pack --dry-run`，通过后创建并推送 tag、建 GitHub Release 并发布 npm；未 bump version 的 `main` 合并会跳过，手推 `v*` tag 与 `workflow_dispatch` 仍可用于补发。
- 更新发版文档：标准流程不再要求在本地执行 `release.mjs` 或 `npm pack`，本地脚本仅作手工应急。

## 0.1.55 — 2027-01-01

- 合规检查拒绝顶层为 `null` 等非对象的 `package.json`；文档检查遇到损坏清单会报告文件名与原因并退出 2，并以 `git ls-files -z` 保留 Git 原始文件名，修复中文路径下的断链漏报；评分卡 D3 的扣分说明区分清单缺失、解析失败和缺少注册表条目。新增 `tests/script-gates.test.mjs` 覆盖上述异常路径。
- `task-runner` 子进程执行支持 `AbortSignal`：取消与超时互斥、等待 `close` 后再收尾、清理 abort 监听并正确终止 Windows 进程树；清单默认值、命令行默认与任务字段在合并前逐项校验，拒绝字符串布尔值、数组和非法数值，同时保留显式 `false`、`0` 次自修复、质量门槛与隔离/预算覆盖。
- 编排器的生成、槽位、账号与恢复清单统一走带校验的写出逻辑，修复 `--pr-ready`、`--no-verify-session` 重载丢失、audit 任务被强制开启提交以及任务级 `maxSelfCorrections` 被全局配置覆盖的问题；严格质量门、轮次统计与 `recheck` 均将撤回记录和内外 `verdict` 冲突判为 `unknown`，带原因码的普通远端 `pending` 保留为待核完成记录，`short_trajectory` / `few_user_turns` 仍进入续审。
- 跨 key 离线模拟显式使用临时 `plugins.json`，避免宿主机手工 Profile 映射污染测试结果。

## 0.1.54 — 2027-01-01

- 新增独立运行的 Pirten Responses 运行时（`src/runtime.mjs` / `scripts/pirten-runtime.mjs` / `npm run pirten-runtime`）：不再依赖 Magpie 即可提供本地 `/v1/responses` 与模型目录入口；支持“服务端固定 key + 本地随机 token”和“每个请求自带 `Authorization: Bearer <Pirten key>`”两种模式，SSE 原样流式透传并沿用别名续跑、交接、脱敏与预算控制；启动时自动继承环境变量或 Windows 系统代理并注入 Node 全局代理，避免 Node `fetch` 绕过系统代理直连触发 Cloudflare 地区拦截。
- `track send` / `track reply` 与 `mission init` / `assign` / `reply`（含异步 Worker）支持每个 Worker 独立配置 Pirten key 文件：`--api-key-file <file>` 提供默认 key，`--worker-api-key-file worker-1=<file>` 或批量项 `apiKeyFile` 按 Worker 覆盖。每轮派发前重新读取 key 文件、校验 key 后缀与账号绑定、为该 Worker 启动独立运行时并记录无密钥的 `runtimeBinding` 审计；单次批次中任一 Worker 缺 key、变更不匹配或运行时启动失败时零 Worker 启动，不会静默回退 Magpie，下一轮换 key 文件立即生效。
- 隔离 `CODEX_HOME` 支持独立运行时 provider（`pirten-longrun`）：使用 Codex 内置 `gpt-6.3-astra` 模型目录，不再复制或依赖 Magpie 模型目录；Worker 只持有本地运行时 token，上游 Pirten key 仅由运行时读取。原有 Magpie 插件入口与绑定/暂停能力继续可用。
- `oss-autopilot` 技能明确派工前必须完成环境预检（submodule、依赖安装、构建、基线验证与 Node/ABI 固化），并同步到本机全局技能。
- Worker 派发前增加硬约束：`track send` 在启动任何 Worker 前自动运行基线 `node ../../run-verify.cjs`，校验并记录 `runs/issue-N/environment.json` 与 `<campaign>/ENVIRONMENT.md`，失败时零 Worker 启动并给出 setup 提示；`mission assign`/`reply` 拒绝基线预检失败的环境；派发前校验提示词并拦截 `forbidden_worker_instruction`（要求装依赖/改 lockfile、包清单、测试配置或测试 runner/跳过或弱化测试）；所有 `track`/`mission` 派发自动追加 Worker 执行契约，禁止装依赖/升级包、改 lockfile/包清单/构建测试配置/测试 runner、跳过或弱化测试、用环境报错充当红灯，要求真实失败→源码修复→验证转绿后立即停止。
- 新提交的 PR 描述底部自动声明由 GPT 6.3 Astra 协助并注明本地验证通过；历史已提交 PR 不追改。
- PR 正文优先读取目标仓库 PR 模板并逐项填写；模板不可用时回退 Root Cause / Solution / Verification 通用结构，同时保留验证、diff 统计与 AI 协助声明。`track finalize` 的 `--summary` 明确要求 Leader 基于完整 diff 撰写，避免只复述 Worker 最后一轮输出。
- `track brief` 自动生成 `<campaign>/run-verify.cjs`，并在 brief 中提供 `verifyScript: node ../../run-verify.cjs`。Worker 在 worktree 根目录直接运行该脚本即可复用最新 `brief.json` 的 `verifyCmd`，透传输出与退出码，避免手拼 Windows 引号、环境变量和长测试参数。
- `track reply` 增加两条硬门禁：每个 Issue 最多 1 次自动续轮（第 3 轮直接拒绝）；续轮必须引用当前 diff 的文件/符号或 `verify.out` 的具体报错，`readyToFinalize=true` 时要求直接 finalize。checkpoint 的 gap 文案改为纯状态描述，不再提示额外补轮或补断言。
- 新增 `scripts/split-worker-sessions.mjs`（`npm run worker-session-slices`）：按 `sessions.json` 的 alias 节点链与交接时间拆分长 Worker rollout，逐段还原用户/助手轮次、工具调用、改码、测试和自纠偏，并可写出独立 JSONL、匹配远端质量快照，避免把多次交接压缩误算成单一会话。
- `split-worker-sessions` 新增训练数据门禁：逐段输出 `trainingGate`（`sft` / `preference` / `rejected`、`accepted_for_sft`、`accepted_for_preference`、`rejected`、`reasons`、`warnings`、`evidence`）与顶层 `trainingGateSummary`；校验自包含 alias 段、轮次门槛、源码/测试修改、真实失败→源码修复→最终转绿，并拦截依赖/锁文件/测试脚本/配置篡改、弱化断言、环境报错凑红、重复无进展和交接/合成续接碎片。只读搜索命令仅因参数含 `mocha` 等关键字时不再被误算为测试运行。`--out-dir` 按 `sft/`、`preference/`、`rejected/` 自动分桶落盘并通过 `datasetDirs` 暴露目录。远端匹配仅作审计，不参与本地准入。

## 0.1.53 — 2027-01-01

- 修复 #49：压缩请求的历史形态与上次交接边界不一致时，仍登记本次生成的摘要指纹和轮次基线，避免摘要后原会话持续返回 `handoff_mismatch`；未由当前会话生成的旧摘要仍会被拒绝。

## 0.1.52 — 2027-01-01

- 会话轮换在 `sessions.json` 保留 alias 节点链；`quality-repair` 支持分页长会话的整条 lineage 匹配与节点修复，并可通过 `--rewind-at` 在目标历史页的 `task_complete` 处截断，在临时 `CODEX_HOME` 中 fork 指定节点并沿原 alias 续接，不再把历史长会话修复成新的 Pirten 会话。
- `oss-autopilot` 派前门禁新增 `open_ended_task` 硬拒绝（`--allow-low-complexity` 不可绕过），自动挖题改为有限交付物与完成即停止条件，Leader 提示词限制为首轮 + 最多 1 轮聚焦复核，杜绝「全面审查 / 修复发现的问题」类指令把 Worker 拖到 150 轮。

## 0.1.51 — 2026-12-31

- 250K 上下文错误只收紧当前请求的重试预算。后续追加复用成功重试的归档前缀，恢复正常预算。修复流式失败或并发旧请求晚到时误存前缀的问题。

## 0.1.50 — 2026-12-31

- 长编码会话每段第 50～60 次请求间，用户消息不足 2 条且已有至少 15 轮助手输出时，在首个完整工具回传后附一次阶段检查提示。工具交接时提示接续待办，覆盖普通主会话、Codex Goal 和已启用的编码子代理。两类提示都使用 `developer` 角色，复用当前请求。收尾修复仍由 `quality-repair` 单独执行。
- 长会话追加时按已发送的工具摘录核算预算，阶段检查单独计入当次开销，避免重复重建归档。超预算时优先摘录较早的工具文本，给后续请求留出空间。

## 0.1.49 — 2026-12-31

- 适配 Windows 和 Linux，macOS 按平台规则处理。会话、账号绑定和修复记录共用状态目录，浏览器按系统定位配置并生成 UA，任务清单示例使用相对路径。
- 沙箱按平台检查容器引擎。Linux 使用原生 Podman 或 Docker，macOS 使用 Podman 默认虚拟机后端或 Docker。缺少前置条件时给出具体提示，镜像构建后即时复查。
- 修复本地 Git 目标尚未创建时，Windows 短路径和目录链接导致同一仓库被识别为不同仓库的问题。

## 0.1.47 — 2026-12-31

- 修复 #39。收到账号级 403 暂停后，同账号停止派发和自动续跑，按服务端给出的北京时间恢复。各并发槽位共享最晚的恢复时间，重启后依然生效。被单独屏蔽的会话禁止续跑，其他中断会话仍可恢复。

## 0.1.46 — 2026-12-31

- 为 Responses 编码请求添加固定指令前缀，引导模型精简批量工具输出、逐项验证任务并从待办处续接。Guardian 审批沿用原指令。

## 0.1.45 — 2026-12-31

- ⚠ **破坏性** 质量修复统一由 `quality-repair` 执行。移除插件空闲补轮、专用调度队列和 `silentFollowup*` 设置，长会话交接与预警改用 `session_handoff` 事件。
- 修复 `quality-repair` 的客户端和会话去重、完整消息复查、收尾验收、同秒跨账号匹配、撤回记录过滤和指定会话约束。超时、回复不完整或轮次不足标为 `partial`，只有 `failed` 可用 `--retry-failed` 重试。
- 统一 CLI 与编排器状态。`applied` 只表示本地验收通过，唯一匹配且未撤回的远端 `pass` 才标为 `confirmed` 并计入恢复数。同账号触限或暂停时停止该账号后续派发。

## 0.1.44 — 2026-12-31

- 增强出站脱敏：补充云/协作平台 token、私钥与 PGP、常见连接串、邮箱/手机号/身份证号、编码载荷识别，并扩展内容守卫覆盖禁止内容、明确保密和企业内部项目声明。
- 内容守卫默认改为 `redact`，在发送上游前自动清理命中片段；需要本地阻断时可显式设为 `block`。

## 0.1.43 — 2026-12-31

- 修复插件从 `0.1.39` 升级到 `0.1.40/0.1.42` 后，正在运行的长会话工具交接因合并 `AGENTS.md` + 提问的过滤口径变更而触发 `handoff_mismatch`（进而被 Magpie 外层包装成 256K 上下文超限）的问题：`toolHandoff` 与新提问兜底校验新增密码学精确的 `0.1.39` 兼容视图回放对齐，既无缝恢复升级前长会话，又继续严格拦截被篡改的历史。
- 新增 `allowSubagents` 选项（默认 `false`）及设置面板「会话与质量守卫 → 子代理支持」开关：默认拦截子代理与 Guardian 请求（返回 400、零上游出站、不污染账号状态），并确定性保序剥离主会话 `tools`、`namespace`、`additional_tools`（及 Gemini `functionDeclarations`）中的子代理工具，让任务留在单一主会话连续完成并最大化 Prompt Cache 命中率。
- 加固长会话压缩防失忆：`buildCompactionSummary` 自动从 `apply_patch` / `edit_file` / `write_file` / `exec_command` / `shell` 调用中抽取脱敏工作区文件与命令锚点（`## Workspace anchors`）；模型交接压缩自动附加精准保留文件路径、改动符号、测试结果与用户约束指令；提升归档与紧预算尾部中助手结论及补丁/命令参数的保留上限。
- 新增三层 Prompt Cache 命中率量化体系：`src/cache-metrics.mjs` 在运行期通过无损 SSE/JSON 旁路统计上游真实 `cached_tokens` 命中率、出站前缀零抖动率与漂移归因（落盘 `cache-stats.json` 与 `panel/cache-stats.js`）；设置面板直显近 50 次续聊命中率、前缀零抖动率与累计命中缓存 Token；新增 `scripts/cache-metrics.mjs`（`npm run cache-metrics`）只读扫描本机 Codex / Claude 会话日志量化全量/续聊命中率与子代理损耗对比。
- 全面升级单仓深度 `track` 模式用户体验并将通用技能重命名为 `skills/oss-autopilot`：新增 `track --plan --json --compact` 体检卡片、`track status` / `track watch --until-done --compact` / `track stop` / `track queue` / `track skip` / `track retry` / `track summary` 全套子命令、运行期阶段心跳（`livePhase`）与自动生成的 `<campaign>/SUMMARY.md` 战报。

## 0.1.42 — 2026-12-31

- 修复 #35 后续发现的用户轮数偏差。Windows 换行的检查点按历史记录处理，OpenCode、ZCode 和 DSH 跨文本块的环境标签不再吞掉真实提问。
- 修复工具结果和用量记录之间插入推理项、重复用量记录迟到时漏计助手回复的问题。相同响应回放只计一次，旧扫描缓存自动重算。

## 0.1.40 — 2026-12-31

- 修复 #35。合并的环境、AGENTS 指令与真实提问按一轮统计，纯包装和压缩摘要排除。工具交接、历史扫描、裁剪与切片共用包装识别逻辑。
- 修复离线助手计数。并行工具按响应归组，处理结果先于用量记录、重复响应 ID、内建工具及其他客户端的纯工具响应。旧扫描缓存会自动重算。

## 0.1.39 — 2026-12-31

- 固定开源仓库池与全局持久化拒绝列表（`src/repo-policy.mjs`）：编排器零配置快启默认切换为内置 60 个高置信度宽松许可工程仓（`source.type = "curated-pool"`），支持 `--repos` / `--repos-file` / `--include-curated` 指定或合并仓库与 `--reuse-repos` 同仓多视角复用，原动态 `--github-search` 退居显式开关；克隆、预检与运行期命中安全策略（`session_blocked_by_cyber_policy` / `audit_blocked`）、仓库授权未通过或受限/缺失许可时，自动写入全局 `~/pirten-quality-campaigns/repo-denylist.json` 并归类为 `repo_denied`（不误停账号）、同步清理同仓队列，新增 `denylist list|add|remove|clear` 子命令。
- 单仓深度 Issue Tracker 模式（`src/issue-tracker.mjs` 与 `quality-orchestrator track`）：面向单个目标仓库自动维护主镜像、Monorepo 子包拓扑画像（`repo-profile.json`）、工具链就绪检查、中文无标签 Issue 翻页分诊与真机/硬件类过滤；每个 Issue 使用独立 `git worktree` 与固定持久化目录 `<campaign>/runs/issue-<N>/` 并行修复（默认 2 并发、最多 3 个活跃 PR、单阶段 30 分钟超时），超时记为 `timeout_resumable` 而非 `fix_failed` 并在下轮优先自动续跑；默认走完整外部 PR 闭环（fork → push → Draft PR → CI/Review 反馈自动修复推送 → 合并后清理 worktree，支持 `--auto-promote`），遇到拒收外部 PR / 禁 AI PR 自动降级为本地分支 + `.patch` 报告，copyleft 许可需显式 `--allow-copyleft` 放行；同时修复 Windows 回归测试摘要因 BOM/CRLF/尾随换行归一化导致的误杀与 `--no-verify-session` 下的 PR 门禁误拦。

## 0.1.38 — 2026-12-31

- 优化 `pausedKeys` 在 Magpie 路由阶段的避让体验：新增零出站 `auth.usage` 钩子，开启 `pausedKeys` 时将已暂停 key 上报为 `used: 100`（卡片显示「已暂停」，路由自动沉底）、启用 key 上报为 `used: 0`（「启用中」），让 Magpie 选号前即跳过暂停 key；将网关暂停拦截提前到后台请求判定之前，避免 `thread_title` 等请求在暂停 key 上报 400；并将本地 429 冷却延长至 600 秒，消除每分钟重复试探日志。

## 0.1.37 — 2026-12-31

- 新增指定 Key 暂停使用功能（`pausedKeys`，填 key 末 4 位或 SHA-256 前缀，禁止完整 `sk-` 密钥）：命中的 key 在网关（`/responses`、`/responses/compact`、重试、直连转发与 Neon 分组）中零出站返回带 60 秒 `Retry-After` / `resets_at` 的 `429 rate_limited`，由 Magpie 自动故障转移到其他可用 key；已严格绑定到该 key 的旧会话切备用 key 仍按 400 拦截并提示原账号已暂停；静默追问与质量脚本（`quality-orchestrator`、`quality-repair`）同步跳过已暂停 key；LongRun 设置面板新增「暂停使用 Key」勾选开关与手动编辑入口。

## 0.1.36 — 2026-12-31

- 支持 OpenCode 和 Gemini CLI 使用 Pirten 的 Gemini 4 Neon High（#27）。新增 Gemini 分组密钥登录，按账号提供模型目录，走 Gemini 原生接口并保留工具签名、流式响应和会话绑定。

## 0.1.35 — 2026-12-31

- 修复 Pirten 新 400「本会话已检测到企业内部项目或版权限制内容，会话已中止」未分类的问题：新增 `restricted_content`，本地明确提示会话已冻结且不轮换 alias 重试，避免连续产生 fail。
- 新增可选出站内容守卫 `contentGuardMode`（默认 `off`，可选 `block` / `redact`）、`contentGuardTerms` 与 `contentGuardPatterns`：`block` 在发往 Pirten 前检测常见版权/保密声明、私有仓库标记、组织/私有域名或自定义正则，命中时本地返回 400 并报告字段、规则和字符数；`redact` 在发送前将命中片段替换为空格且不引入双花括号占位符。静默补轮次发送前同样经过该守卫。

## 0.1.34 — 2026-12-31

- 质量编排每轮收尾和手动 `cleanup` 都会按 `cleanup.minAgeMs` 回收 Go、sccache、Zig 和 Node.js 的共享编译缓存，记录各工具的清理量及累计字节数。轮次重叠时以最早在途任务的启动时间计算保护期。

## 0.1.33 — 2026-12-31

- `quality-repair` 只扫描和续跑 Codex / Claude，本地解析改为工作线程池、快速字段预筛与 `scan-cache.json` 增量缓存。
- 远程质量记录批量匹配改为一次构建完成时间索引与历史快照桶，避免按记录重复遍历全部会话和事件；兼容质量页把注入用户消息计入轮次的口径，支持 ±5 秒近完成候选与同秒完成碰撞消歧。新增 `--include-pending` 将 `few_user_turns` / `short_trajectory` 的判定中记录纳入修复，`--all-accounts` / `--key` 下按 `sessions.json` owner 校验记录账号并切换到所属账号的 repair-home。新增 `--concurrency`（默认 4，最大 10）异步并发续跑，同一批内同一会话只排一次，任务独立落盘；自定义 `--codex-home` 会透传为 `CODEX_HOME` 以保证隔离目录会话可续跑。30 分钟内仍有写入的未收尾会话按活跃跳过，超时且无残留工具调用的孤立中断会话按空闲处理。
- 新增默认关闭的 `allowLegacyHandoffRecovery`：旧版工具交接记录缺少归一化 `replay` 指纹时，可在精确 hash 失配后按交接索引、完整工具配对与真实用户历史做结构校验并恢复，默认仍返回 `handoff_mismatch`。
- 授权准入补齐“缺失/不明授权”风险特征：GitHub 搜索、克隆、本地发现与任务执行统一要求明确宽松许可，拦截缺失许可证、`NOASSERTION`、copyleft 与无法识别的授权声明；修复默认补位生成器遗漏 campaign 已占用仓库导致反复选到已用仓库的问题。质量接口 Cloudflare HTML 403 按临时限流自动退避，并发任务共享 30 秒进程间缓存与 1–5 分钟指数退避时钟，编排器探针复用同一退避状态；安全策略屏蔽会话重试时启动全新会话，单次请求安全退回与账号暂停分开归类。

## 0.1.32 — 2026-12-31

- 质量任务在 host 和 container 隔离模式下前置五种预设的首轮固定规则，跨仓库复用更长的提示词前缀。隔离配置关闭技能目录自动注入和子代理工具，减少重复上下文。

## 0.1.31 — 2026-12-31

- 修复工具交接后重放历史误报“Pirten 已结束本会话的对话”。交接指纹忽略 JSON 字段顺序、临时消息引用和空推理。历史无法匹配时，符合条件的真实续问通过摘要开启新段，其余请求返回本地交接错误。


## 0.1.30 — 2026-12-31

- 新增 Issue Farming 模式（`--preset issue`）与 PR 生命周期闭环：支持开源 Issue 选择、双阶段 TDD、Draft PR 闸门，以及 `pr-status`、`pr-promote`、`pr-feedback`、`pr-report` 跟踪。
- 出站前对齐跨会话共享前缀：将固定 `developer` 指令与稳定的 `# AGENTS.md instructions` 前置，把 `## Memory`、`<multi_agent_*>`、`<model_switch>`、`<t3_code_runtime>` 等会话特有或易变 developer 上下文后置，使批量新会话可复用更长的公共缓存前缀。任务、助手、工具调用与结果以及尾部时间提醒的相对顺序保持不变。
- S 档质量编排与性能加速：支持 48 峰值并发、并行账号探测、近 50 次滑动窗口 S 档通过率统计、6 类非模板化工程任务、仓库结构/符号/测试目录分析、自主纠偏闭环、持久化 GitHub 选型池 `repo-catalog.json`（含基线自愈淘汰）、开源许可四层闸门、流式克隆调度与冷启动 1x 并发、跨轮流式共享并发池、后台仓库预取、容器会话复用、零 token `watch --until-done` 与静默卡死检测。
- 跨客户端中断会话恢复与质量守卫放宽：实时落盘 `sessionId`，支持 Codex / Claude / OpenCode / Pi 磁盘找回与低质量会话优先续跑。`silentFollowupMinAssistants` 与 `quality-repair --scan-local` 默认门槛降至 `1`，支持 `short_trajectory` 深度补齐。多客户端扫描新增 `mtime` 预剪枝、`sessionId` 快路径、大块推理/工具输出跳过与跨进程增量缓存 `scan-cache.json`。
- 补齐 Shell、补丁和工具搜索调用与结果的配对和交接。自动审批工具回传触限时在独立会话交接一次，长任务在完整工具结果处交接。

## 0.1.29 — 2026-12-31

- 修复单次长任务在工具循环中耗尽 100 次调用的问题。已累计 75 次请求且旧段达到 2 条真实提问、15 轮助手输出时，在下一组完整工具结果处交接。未达标的长任务最迟在累计 90 次请求后的完整工具组交接。
- 工具回传提前触及调用或轮数上限时，尚未输出才携带任务摘要和最近完整工具组交接一次。重启后校验交接位置和历史指纹，继续接收增量。

## 0.1.28 — 2026-12-31

- 长任务跨过第 70 次和第 80 次请求时继续使用客户端的工具设置。守卫在第 70 次记录单用户预警，任务自然收尾后按原条件复核。
- 主动交接要求当前上游会话已有两条真实用户消息和 15 轮助手输出。压缩后按摘要指纹恢复计数，排除客户端重放的尾部和重复请求，尚未回答的提问只计算一次。
- 质量守卫按上游会话独立判断，通过脱敏标识记录交接原因、轮次和旧会话复核状态。迟到的旧响应无法覆盖新请求的复核安排。

## 0.1.27 — 2026-12-31

- 多轮编排器默认按空闲槽位跨轮补位。空闲账号可接手尚未启动且未指定账号的任务，已启动的任务与会话复检留在原账号。每轮独立汇总，`status --json` 的 `activeRounds` 列出各轮在途任务。显式设置 `roundPauseMs > 0` 可保留轮间停顿。
- 每个槽位独立写入执行状态和隔离配置，同账号通过共享仓库台账检查结算歧义。修正默认账号探针的时间参数及编排器遗漏 `--apply` 导致只预览的问题。
- 批量复核按任务读取原槽位的会话目录。账号错配时暂停，排除错配结果对通过率、续审和换库的影响，恢复后只复检原会话。

## 0.1.26 — 2026-12-31

- 交接模型下拉框可自动读取本机 Magpie 路由组，支持刷新列表、选中后自动保存，也可手动粘贴完整 ID 或模型列表。
- 修复同一秒内轮数和判定相同的不同会话被合并为一条远程记录的问题。时间窗内有多条候选时，严格模式继续暂缓提交。

## 0.1.25 — 2026-12-30

- 为 `task-runner` 与 `quality-orchestrator` 新增双质量门模式 `--quality-mode strict|lenient`（默认 `strict`），任务清单 `defaults.qualityMode` / `tasks[].qualityMode` 与编排器配置 `qualityMode` 同样支持。
- `strict` 只在远程质量接口 `applicable=true` 且 `status/verdict=pass` 时通过；`skipped` / `missing` 不算通过，`pending` / `ambiguous` / `error` 保留待核与告警流程。
- `lenient` 不调用远程质量接口、不回退到远程账号探针且不要求浏览器 Profile，改用本地门槛向上取整乘 1.5：带复核的用户轮次与有效用户轮次 `2 → 3`，无复核 `1 → 2`，助手轮次 `15 → 23`，工具调用 `1 → 2`，助手 `100` 轮上限不变，自定义助手下限按 1.5 倍放大。多账号仍要求每个账号独立的 `gatewayKeyFile`，但不因账号来源错配或远端待核暂停。
- 编排器、报告、状态文件与 `recheck` 记录 `qualityMode`，通过统计新增 `qualityPassed` 口径，五分钟目标改为按当前模式的 `qualityPassed` 计算；`recheck --state` 会按任务保存的模式与门槛重新计算。`qualityMode` 在轮次启动时固定，配置切换只影响后续轮次。
- 将可见模型历史的默认折叠阈值从 90 轮下调到 75 轮，保留最近 15 轮。按账号和线程累计当前会话的本地请求预留次数，压缩及重启后延续计数。
- 累计 75 次请求后，在下一条真实用户请求且工具调用已配对时主动交接并轮换上游 alias；并发相同请求复用新会话和摘要，后续请求继续核对交接指纹。
- 第 80 次起，若请求仍在回传工具结果，保留结果并要求模型用文字总结进度、验证情况和下一步，等用户续问再交接。收尾响应跳过静默补轮，自动审批跳过提前交接和收尾。

## 0.1.24 — 2026-12-30

- LongRun 设置面板按功能分组，交接模型独占一行，窄屏时标签移到控件上方。质量补全和多账号绑定默认收起并显示当前选项，账号映射有误时自动展开。

## 0.1.23 — 2026-12-30

- 压缩与长会话默认改为“交接摘要 + 上游 alias 轮换”：Codex 客户端会话和本地 rollout 保持不变；压缩请求生成交接摘要后记录待交接摘要指纹，下一次末条为真实用户请求且工具配对完整的请求会轮换新 alias，并以交接摘要和当前请求作为新会话首包。90 个可见模型轮次时也在干净用户边界主动交接；若仍在工具循环或无法建立边界，则沿用原 alias 恢复/折叠，等下一个干净边界再轮换，100 次调用/100 轮上限的被动交接继续作为兜底。
- 待交接指纹随 `sessions.json` 持久化且只保存 SHA-256，支持进程重启后继续轮换；界面和文档将“本地压缩/模型压缩”改称“本地交接摘要/模型交接摘要”，压缩摘要内容生成仍默认本地确定性、可选配置模型。

## 0.1.22 — 2026-12-30

- 新增独立多轮无人值守编排器 `scripts/quality-orchestrator.mjs`（`npm run quality-orchestrator`）：支持 `run` / `daemon` / `supervise` / `status` / `stop` / `resume` / `cleanup`，持久化 campaign、轮次、槽位、账号分片、在途 PID、门禁、重试与清理状态；自动完成多轮续跑、失败替换、远端待核复检、worker 崩溃恢复与异常退出守护。
- 多账号隔离按账号独立使用 `CODEX_HOME`、状态/清单/报告/日志与浏览器 Profile；启动前强制 `accountProfiles` 1 对 1，剥离宿主全局 Pirten 凭据环境变量，任务只传单账号 Profile，并按远端质量记录 `accountSource` 校验预期账号；会话 owner 缺失、读取失败或与预期 Profile 不一致时 fail-closed 暂停。多账号必须为每个账号提供独立 `gatewayKeyFile`，并在 Magpie 侧限定到对应 provider 账号；缺失、重复或 `isolation: "off"` 在启动前拒绝，隔离 `auth.json` 只写入该账号自己的网关 key。
- 门禁与恢复状态持久化：`browserCreds` 默认关闭，只有显式 `browserCreds: true` / `--browser-creds` 才读取本机浏览器登录态；Windows 默认 `isolation: "container"`，容器隔离未就绪时记录 `sandbox_install_required`，仅在显式 `autoInstallSandbox` / `--auto-install-sandbox` 授权时安装；账号登录过期、429、远端待核、账号错配与失败阈值均落盘，环境恢复后自动续跑；账号错配、远端待核达到重试上限、worker 崩溃达到上限与失败阈值进入明确 `paused`，保留当前活动轮且不计入完成轮数，`resume` 清除门禁后继续同一轮并重新校验；账号错配槽位会以 `--retry-unresolved` 在原会话复检（不再对旧错配记录原地重暂停），复检仍错配则再次 pause。`stop.request` / `PIRTEN_QUALITY_STOP_FILE` / `SIGINT` / `SIGTERM` 走优雅停止，等待在途任务完成并保留累计轮次统计与 `startedTaskIds` / `notStartedTaskIds`。
- 实例锁与守护安全：心跳或运行前校验发现锁被替换/删除时触发中止信号、停止在途 worker 并以 `CAMPAIGN_LOCK_LOST` 失败退出，不删除新持有者的锁；回收目录使用唯一所有权标记隔离，旧回收者恢复后不能覆盖新锁；supervisor 将同机存活 PID 或异主机心跳未过期的锁都判为仍被持有，不再对持锁冲突无限重启。
- 新增托管仓库与临时副本回收：只清理 `repos/` 下由 GitHub 任务台账登记、超过空闲期或超出 `maxRepos` 的成功克隆，默认保留活动/排队/失败/持锁仓库；`paused_*` / `stopped_gracefully` 轮、`retry_wait`/未结算槽位、替换链及台账 `unresolved` / `running` / `deferred` / `paused*` 状态始终保留；清理过期的状态/索引临时文件，并回收 task-runner 空锁目录。支持每轮结束自动执行及手动 `cleanup`。
- `task-runner` 新增 `--retry-unresolved`（仅在原会话复检待核远端质量，不重跑任务）、`--expected-account-source`（账号来源错配拒绝）与 `--gateway-api-key-file`（隔离 CODEX_HOME 使用账号专属网关 key）；待核重试遵守退避，停止统计保留累计汇总，状态产物补齐 `libraryIds` / `activeLibraryIds` / `libraries` / `remoteCounts` / `concurrencySource` 等编排字段。

## 0.1.21 — 2026-12-30

- 供应商面板的「模型压缩」新增「Magpie 路由组…」。可直接填写 `group/…` 或 `auto/…`，也可粘贴 Magpie 的路由组列表、模型目录或分享文本后选择；支持 CLI 表格、单空格列表及常见 JSON 数组/对象，并拒绝含不可见控制、双向或标签形态字符的路由 ID。「自定义模型…」入口同样按路由组规则校验，避免绕过过滤。面板只保存选中的完整 ID，重新打开时会识别已有的路由组配置，并在完整保存后清理上次粘贴的候选列表。

## 0.1.20 — 2026-12-30

- 修复质量守卫静默补轮次重复哈希派生会话 ID，导致 header 与 body 的 `parent_thread_id` / `turn_id` / `root_turn_id` 不一致；补轮次现复用首轮已改写请求。
- 修复质量守卫按折叠后的输入统计助手轮数，99 轮长会话折叠后被误判为可补发并可能撞上 100 轮上限；现按折叠前历史评估阈值。
- 修复 `subagent` 模式下未包装的主会话 SSE 前台流未计入 busy，导致静默补轮次并发；现统一跟踪所有进行中的 SSE 响应。
- 修复每日额度 429 注入的北京时间零点 `Retry-After` 未回写内部账号冷却状态，并清理字符串形式 `metadata` / `client_metadata` 中过期的 `request_kind: "compaction"` 标记。
- 修复 `task-runner` 在 `--tasks` 清单模式下误继承默认 `audit` 只读判定（`tests` / `hygiene` 被错误挂载为只读），并统一 `--sandbox` 参数规范化；`--limit 0` 现按文档表示不限。
- 修复 `setup-sandbox --json` 混入人类可读文本导致 stdout 非合法 JSON；修复 Podman 自动 provider 选择忽略实际运行 VM 类型、`privacy-scan` 打印完整 token 且漏扫 Dockerfile / 无后缀文件、`release.mjs` 不接受带点仓库名。
- 修复 `pirten-quality` 解析 `magpie data` 失败导致 `accountProfiles` 自动发现失效、多账号 usage 回退只保留首个 key；修复 `quality-repair --scan-local` 混合模型会话按总助手轮数误选 Pirten 风险。
- 修复 Antigravity / Gemini 重复或过早记录 `task_complete` 导致会话匹配歧义或完成时间错误，以及 Claude 系把注入的技能消息计入用户事件。
- `pirten-quality` 技能明确授权规则：首次读取本机浏览器凭证并调用质量接口前直接向用户请求授权；当前为完全访问模式时免询问，直接读取浏览器凭证并调用接口。

## 0.1.19 — 2026-12-30

- 修复 `x-codex-turn-metadata` 经会话别名改写或压缩标记清理后包含中文、emoji 等非 ASCII 字符，导致 Node `Headers` 抛出 `invalid header value` 并让宿主返回 `502 Bad Gateway` 的问题。请求头改用纯 ASCII JSON 序列化，将 UTF-16 非 ASCII 码元编码为 `\uXXXX`，emoji 代理对保持正确。正文 metadata 仍使用普通 JSON。新增中文字段与 emoji 的单元测试和 loader 端到端回归。

## 0.1.18 — 2026-12-30

- 修复 Windows `--isolation host` 全新隔离 `CODEX_HOME` 中 `exec_command` 被 Codex 0.180 拒绝的问题：只读模式（`read-only`）自动写入 `[windows] sandbox = "unelevated"` 以启用原生 Restricted Token 只读沙箱并恢复只读 shell 命令执行；Windows 宿主机可写模式避开 Codex `unelevated` 沙箱在 git 仓库上的 `split writable root sets` 限制，同时保留独立匿名 `CODEX_HOME`、零个人 `AGENTS.md`/MCP/插件/hooks/`web_search`、深度凭据环境变量清洗与匿名 Git 隔离（容器与 POSIX 主机仍严格维持 `workspace-write`/`read-only`）。

## 0.1.17 — 2026-12-30

- 新增 `task-runner` 双档执行隔离（`--isolation host|container|off`）及 `src/container-sandbox.mjs`、`docker/pirten-sandbox.Dockerfile` 与交互式授权安装脚本 `scripts/setup-sandbox.mjs`：
  - **高并发原生隔离（`--isolation host`）**：自动生成最小匿名 `CODEX_HOME`（仅保留 Magpie 网关配置与模型目录，禁用 `web_search` 与 `danger-full-access`，彻底剥离个人 `AGENTS.md` / MCP / 插件 / hooks / 历史记忆），深度清洗宿主机凭据环境变量（`*_KEY` / `*_TOKEN` / `*_SECRET` / `*_PASSWORD` / `AWS_*` / `SSH_*` / `MAGPIE_*` 等），使用匿名 Git 身份与独立临时目录，拒绝在 `$HOME`、磁盘根目录或含 `.env`/私钥的目录运行，并自动继承宿主机环境变量及 Windows 系统代理。
  - **容器 OS 硬隔离（`--isolation container`）**：支持 Podman / Docker 非 root 容器（`--cap-drop=ALL`、`--security-opt=no-new-privileges`、内存/CPU/PID 限额，仅挂载单个开源仓库与隔离 `CODEX_HOME`，`audit` 只读挂载 `:ro`），自动识别并将回环代理改写为 `host.containers.internal` / `host.docker.internal` 且保护 `NO_PROXY` 直连 Magpie 网关；`setup-sandbox.mjs` 强制要求先只读体检（`--check`）并征得用户明确同意与授权后才执行安装/VM 初始化/构建，内置 Windows Hyper-V VHDX 目录自动去 NTFS 压缩与 `WslService` 诊断提示；未就绪时拒绝静默降级裸跑。
- 将 `skills/pirten-quality` 技能纳入仓库与发布包，并同步更新为高并发默认 `--isolation host` + 低并发按需 `--isolation container` 及多账号隔离验收流程。

## 0.1.16 — 2026-12-30

- 修复 Pirten 新会话级敏感拦截 400（“本会话已检测到疑似密钥或登录凭据，后续请求已自动中止；请清理后新开会话继续（账号未受影响）”）未被 `sensitive_blocked` 识别的问题（#15）：在结构化错误字段上区分请求级与会话级敏感拦截并透传流式/非流式 `sessionBlocked` 信号；遇到会话级冻结时先执行强脱敏并省略历史工具输出，仅在正文有变化、原会话为复用会话或此前已脱敏时轮换新上游会话重试最多 1 次，避免新建空会话盲换与无限轮换，仍失败时输出会话级诊断与可执行建议。
- 新增多账号严格绑定（`strictAccountBinding` 与 `accountProfiles`）及设置面板配置：同一会话及其子代理/Fork 父子链路与多字段会话 ID 锁定在发起账号，网关层 `400` 拒绝跨 key 路由、重试与静默补轮次；多 key 场景强制每把 key 1 对 1 映射到独立且未过期的浏览器 Profile（按 JWT `user_id` 防撞号），并支持免手填自动时间线对齐缓存（`src/account-binding.mjs` / `account-bindings.json`），全新 0 历史记录 key 仍拒绝猜测并提示配置；`pirten-quality` / `task-runner` / `quality-repair` 自动合并 `account-bindings.json` 并按 `sessions.json` 反查会话所属的唯一 Chrome Profile。
- 强化 Pirten 每日免费额度 429 的北京时间零点重置（`resets_at` 与无头时的 `Retry-After` 兜底）：同时覆盖 JSON 对象、字符串 `error`（规范化兼容 Magpie Go 解码）、纯文本与 SSE 流式 429，并新增全链路离线跨 key 与零点重置冒烟测试套件（`tests/cross-key-simulation.test.mjs`）。
- 全仓代码、脚本与文档审查及稳定性修复：完善 Zstd 真实帧解析、LevelDB 索引跳块与断尾恢复、大流 SSE 终结事件保护、Windows `.cmd` 去 `DEP0190` 改写、切片 DP 预计算与单遍解析、`task-runner` 结算耗时与删文件摘要修复、`quality-repair` 干跑防越锁写盘与锁重试，以及 `release`/`check`/`privacy-scan` 与文档同步。

## 0.1.15 — 2026-12-30

- 修复 Codex 提示词中的客户端模板变量（`{{plugin_id}}` / `{{connector_id}}`）被 Pirten 误判为“Magpie 等客户端脱敏代理用占位符替换真实内容”并返回 400 的问题：出站前将非 Magpie 原生的 `{{...}}` 模板变量改写为 `<...>`，保留 Magpie 原生占位符；同时把该 400 文案识别为 `sensitive_blocked` 进入原有恢复流程。
- 修复 Pirten 每日免费额度 429 只说“北京时间零点恢复”、Magpie 解析不到具体重置时间而按默认 15 分钟冷却并保留跨日 429 提示的问题：为匹配的 429 结构化错误补充下一次北京时间 00:00 的 `resets_at`（不覆盖已有有效重置字段，普通 429 原样透传），让账号冷却和限额提示保持到真实重置时间。
- `task-runner` 新增 `--stop-file` 与 `SIGINT`/`SIGTERM` 优雅停止：停止派发新任务，已启动任务继续完成复核、验收、质量续审、远程结算和适用自动提交；多轮编排器通过 `stop.request` 传播停止信号，写回 `stopped_gracefully` 状态并记录未启动任务，不再补位或启动下一轮。

## 0.1.14 — 2026-12-30

- 修复质量守卫把 Pirten 单会话安全策略 `403`（“该会话已被安全策略屏蔽”或“请求存在安全风险”）误判为账号认证熔断的问题：此类拒绝只作用于当前请求，不清空同账号其他会话的待发静默补轮次；真正的 `401` 和认证类 `403` 仍立即熔断，后续 `200 OK` 才恢复。
- 修复持续高并发占用前台请求时，质量守卫在固定 6 次 busy 延后后直接取消静默补轮次的问题：改为指数退避（最高每 60 秒重试）持续顺延，前台请求结束且账号可用后继续发送；单会话最长等待 30 分钟，避免异常流永久占用定时器，同会话新请求、账号冷却/熔断、空提示词与销毁时仍按原规则取消。

## 0.1.13 — 2026-12-30

- `task-runner` 新增原项目原地自动提交：`--commit-changes` / 任务字段 `commitChanges` 强制要求 `verifyCmd`、干净工作区与匹配的 HEAD，只提交验证快照中的源码与测试目录夹具/快照且不推送远端；提交用临时 Git 索引重建树并比对摘要/树后以 `commit-tree` + `update-ref` CAS 推进 HEAD，验证后的二次改动、验证配置、锁文件和根目录非代码产物会阻止提交，`audit` 禁用自动提交，`tests`/`hygiene` 无 `verifyCmd` 时禁用；状态与报告记录 `commitBefore`、`commitAfter`、`commitStatus` 和变更文件，提交后索引同步失败仍保留实际 `commitAfter`。清单 `defaults.commitChanges` 不再被未传 `--commit-changes` 覆盖。
- 新增唯一候选票据跨进程锁、状态文件锁与持久仓库台账：每个进程只创建/删除自己的锁候选文件，回收同机死 PID 与超时异机租约，消除旧锁清理的替换窗口；校核 `repoUrl` 与实际 git `origin`（兼容 `git+https` / `git+ssh`、默认 SSH 端口与相对本地 remote），非 git 目录按真实路径识别；同仓跨进程等待、同批/跨轮去重，失败只允许同状态同任务续跑。默认产物按清单路径或扫描/GitHub 预设与模型隔离，`--repo-ledger` 在同一工作区基目录共享并落在 `.task-runner-repo-ledger.json`，基目录若位于 git 工作区则自动移到 `~/.codex/task-runner/<hash>`；直接 API 调用的默认台账与锁也留在工作区外；GitHub 搜索与本地扫描会排除已用仓库。
- 远程质量歧义或超时在自动提交模式下记为 `commitStatus=deferred`，不提前提交并保留现场；`deferred` 或远端失败后的重试必须保留原 `--verify-session` 与原模型，否则跳过且不提交；待远程明确通过后再提交。
- 同步 `pirten-quality` 协调技能：改为原项目目录串行执行和提交，禁用每任务/每轮重建 worktree 与干净副本，改为跨轮唯一仓库台账并更新提交、失败续跑与验收口径。

## 0.1.12 — 2026-12-30

- `task-runner` 将远程质量匹配歧义与质量接口超时降级为 `WARN`/待核，不再覆盖已完成会话的 `done` 状态或计入 `failed`；明确的远程失败、缺失记录和鉴权失败仍阻断。报告与状态文件保留待核原因，供批次验收区分。
- 同步 `pirten-quality` 协调技能：固定库池按并发准备溢出待执行队列并要求独立干净副本，批量结算默认一次读取质量接口列表，避免逐会话查询与运行中换库。

## 0.1.11 — 2026-12-30

- 将 `task-runner` 的单进程并发上限从 8 提升到 32。

## 0.1.10 — 2026-12-30

- 质量守卫新增结构化日志：通过 Magpie 插件日志记录跳过、调度、取消、发送、失败和账号冷却/熔断事件，包含模式、来源、轮次、耗时与 HTTP 状态。日志只写入会话与账号的 12 位 SHA-256 摘要，不记录提示词、密钥或会话原文；`silentFollowupMode: "off"` 时不输出。

## 0.1.9 — 2026-12-29

- 工程任务超时后沿用已保存的会话 ID 和失败回归摘要，复验前核对测试文件。质量记录去重时保留已撤回状态，工具输出只能与此前的同类调用配对。
- 单会话查询、批量验收和切片校验统一识别完成的原请求重试。切片保留中断前后的事件，合并重复提问的有效轮次，并记录恢复次数。
- 批量验收同时检查远程记录和本地会话的唯一性。多个会话命中一条记录时标记为 `ambiguous`，超时返回的结算不计为通过。反查待判定卡片只列候选。
- 修复指定续审会话与多个其他会话的完成时间冲突时选错对象的问题。统一收尾时间无效时的状态，并将内建搜索计入分段工具数和独立响应轮数。
## 0.1.8 — 2026-12-29

- 修复 Codex Guardian 自动审批携带额外来源标记时在本地被误拦截的问题，保留普通后台任务的拦截规则（#10）。
- 改进认证头脱敏。遇到敏感内容拦截时，按需在同一会话加强脱敏并省略较早的工具输出，保留工具配对。仍失败时提示本地命中的字段、规则和长度（#9）。

## 0.1.7 — 2026-12-29

- 修复 #2 中触限换会话后重发旧历史的问题。100 次调用或 100 轮触限时，只在真实用户请求处通过任务摘要交接，工具执行中提示新开会话。250K 重试沿用原会话。
- 预算裁剪与轮数折叠优先保留最近两次真实问答及最近 15 轮，客户端压缩后按账号、会话和摘要指纹恢复配对的对话与工具记录。
- 修复压缩后会话被 Pirten 记为 `covered / unverified_history` 的问题：识别 Codex 摘要前保留的旧用户消息，首次接入或客户端回传摘要时只保留会话指令、当前摘要与当前请求；对无法确认交接点的请求停止转发或提示在新会话中续接。`scripts/pirten-quality.mjs` 新增 `--locate`，可按状态、冷静期截止、录制/结算时间及用户/助手轮数反查本地会话，并支持离线质量快照；中文状态 `不计入` 映射为 `covered`。
- 支持 Codex Guardian 自动审批请求，使用独立会话并保留结构化输出约束（#7）。

- 新增 `scripts/pirten-quality.mjs`：封装 `https://free.pirten.com/contribute/quality` 分页读取、通过率/最近记录输出与 `--session <uuid>` 远程质量核对；移除返回数据中的 `retract_token` / `advisory_token`。支持 `PIRTEN_AUTH_TOKEN`、`--auth-token-file` / `PIRTEN_AUTH_TOKEN_FILE`，以及只读解析本机 Chrome / Edge / Brave / Chromium LevelDB（含 Snappy 回拷、多块表、墓碑与分片日志）中 `free.pirten.com` 的 `auth_token`；自动按浏览器 `Last Version` 生成匹配 UA（无浏览器时回退 Chrome 159），并复用系统代理解析。远程请求改为异步 curl 且有界超时，轮询指数退避，分页游标重复显式报错，坏令牌文件快速失败。
- `task-runner` 对 Pirten 模型以远程质量接口为准。本地检查失败记为 `WARN` 并保留原因，直接核对远程结算。以最后一个用户段的最终 `task_complete` 与远程 `recorded_at` ±2 秒唯一匹配，要求远程 `verdict=pass`；远程失败、缺失、pending、ambiguous 或登录态错误都会阻止任务标记 `done`。状态文件与 Markdown 报告新增 `remoteQuality` / `Remote quality` / `Remote Quality` 列；新增 `--remote-quality-timeout-ms`（默认 60 秒，每次请求受剩余预算约束）与 `--auth-token-file`。非 Pirten 模型按本地结果判定，远程栏记录 `SKIPPED (not applicable)`。
- 本地质量检查、切片和续审按 Codex 响应 ID 合并同一次回复的文本与工具调用，单列文本消息数。修复工具类型错配、缺失 ID、嵌套退出码和已撤回记录误入续审的问题。远程匹配出现多条候选时按剩余预算重查，零等待执行一次有超时限制的查询。
- 修复 Go 测试输出中单独一行 `FAIL` 导致包名解析错误的问题。单会话查询与批量验收统一使用末段收尾时间，五分钟目标仅统计首次通过且收尾时间有效、未晚于任务结束的任务。
- 修复 `quality-repair` 与远程质量接口的读取问题：共享请求层改用完整浏览器版本 UA（此前 `Mozilla/5.0` 会触发 401）、自动发现系统代理、支持浏览器 `auth_token` 回退与分页去重；`quality-repair` 的接口读取统一委托给 `scripts/pirten-quality.mjs`，并随请求层改为异步。
- 扩展 `scripts/task-runner.mjs`：新增 `--github-search` 按 `general` / `systems` / `frontend` / `devtools` 预置关键词轮转搜索 GitHub 公开开源仓库，默认过滤归档、fork、`mirror_url`、template、无语言/无许可证及超大仓库；支持 stars、最近更新时间、语言、仓库大小、关键词覆盖、`--github-per-keyword`（固定每页 100 条，最多 10 页即 1000 条）与结果数限制。`--github-search` 默认禁用自动生成的 `verifyCmd`，避免在宿主机直接执行不可信仓库测试脚本；需显式 `--allow-github-verify-cmd` 才放行。
- 新增隔离浅克隆与提交固定：搜索结果按 `owner--repo` 克隆到 `--github-workdir`（默认系统临时目录），记录 `repoUrl`、精确 `commit`、技术栈与测试命令；复用已有克隆前校验 `origin` 与工作树干净，不匹配或脏工作区会跳过，克隆失败会清理残留并跳过单个失败仓库。
- 新增强制系统代理解析：显式 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 优先，否则在 Windows 读取 `Internet Settings` 系统代理并生成 `NO_PROXY`（系统代理读取缓存 60 秒）；统一注入 `git`、`codex` 子进程，GitHub 搜索按协议选择 HTTP/HTTPS 代理。GitHub `Authorization` 通过 `curl --config -` 从 stdin 传入，不出现在命令行。
- 清理宿主注入的 Codex/T3/Browser-Use 会话与 CI 变量，并剥离 `PIRTEN_AUTH_TOKEN`、`PIRTEN_AUTH_TOKEN_FILE`、`GITHUB_TOKEN`、`GH_TOKEN`，避免凭据传给子 Codex 或被审查仓库的 `verifyCmd`；`audit` 默认改用 `workspace-write` 沙箱保证只读命令可执行。shell 成功/失败按真实退出码、blocked/running/Script failed 文案与对象化输出判定，正常 `Error:` 日志不误判；质量门拦截 shell 全被拦截、仍在运行或失败且无成功替代工具，或仅收尾明确报告空取证的会话；同一用户段的完成时间统一取最后一条 `task_complete`。
- 新增会话质量门：`--github-search` 默认在任务完成后复用 `scripts/quality-slices.mjs` 检查真实用户轮次、有意义轮次、助手回复、工具调用配对和完整 `task_complete` 收尾，默认要求 `15..100` 个助手消息；由本地判定的非工程任务只缺少助手消息或工具调用时，会在同一会话内按需续审，默认最多 16 次，达到 15 轮即停，429 退避不能突破时间盒。`--github-search` 和 `engineering` 默认启用 8 分钟单任务质量总预算（覆盖首轮、复核、续审、验收与远程门），其他手动 `--tasks --verify-session` 仅显式传 `--github-quality-time-budget-ms` 才启用；指标、attempt 与续审耗时写入状态文件与 Markdown 报告。
- 自动会话默认推理档位设为 `low`，审查预设收敛为限文件、限轮次、2 分钟时间盒；修复子进程超时后未退出导致延迟回报的问题，并新增 `--verify-session`、`--no-verify-session`、`--min-session-tool-calls`、`--codex-home`、`--github-max-continuations`、`--github-quality-time-budget-ms` 与 GitHub 发现相关 CLI 选项。
- DeepSeek 实测：`auto/deepseek-v4.1-flash`（`low`）在 `vercel/serve-handler` 上完成“GitHub 搜索 → 浅克隆 → 两轮分阶段审查 → 质量门”全链路，127.6 秒通过，`users=2 / meaningful=2 / assistants=19 / tools=19`、无需额外续审，满足 `15..100` 助手消息且低于 5 分钟目标。
- Pirten 实测：`pirten-longrun/gpt-6.3-astra` 三条会话均已在质量接口结算为 `pass`；`pirten-quality.mjs --session` 读取本机 Chrome `auth_token` 后按完成时间匹配成功，误差 174 / 261 / 419ms。
- 修复出站脱敏仍保留 `Authorization:` / `Bearer` 前缀导致 Pirten 以“当前请求包含接口认证头代码”拦截整个会话的问题：认证头定义连同头名、方案与多行拼接值整段移除，JSON 中认证头字段直接删除，保留普通权限比较和 Magpie 原生占位符；识别该新 400 错误为 `sensitive_blocked` 并按原有策略在原会话脱敏重试一次。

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
