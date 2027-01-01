# OSS Autopilot 深入参考（按需查阅）

本文件收录 `SKILL.md` 之外的 `track` 产物规范、长尾规则、手工回退路径与完整状态规范。日常单仓 Issue 攻关或多仓 S 档提质直接按 [`SKILL.md`](./SKILL.md) 执行即可。

---

## 0. 单仓深度 `track` 目录布局与状态字段

- **默认目录**：`~/pirten-quality-campaigns/track-<owner>-<repo>/`
  - `mirror/`：上游主镜像（每轮 `git fetch origin --prune`）
  - `worktrees/issue-<N>/`：每个 Issue 独占的独立克隆（`.git` 为目录，不共享 mirror 的 linked worktree，PR 合并/关闭后自动清理）与 `fix/issue-<N>-<slug>` 分支；Worker 容器只把该目录挂到 `/workspace`，并只挂载该 Worker 的隔离 `CODEX_HOME`
  - `runs/issue-<N>/`：持久化任务目录（交互式模式：`brief.json` / `leader-session.json` / `isolated-codex-home/`；无人值守模式：`tasks.json` / `state.json` / `report.md` / `isolated-codex-home/`），支持原地续跑
  - `leader-prompts.json`：跨 Issue 提示词指纹与去同质化台账（拦截模板复用与机械凑轮）
  - `pr-drafts/`：降级本地模式下的 `.patch` 与 PR 说明 `.md`
  - `repo-profile.json`：Monorepo 子包列表、工具链探测与 `CONTRIBUTING.md` / `AGENTS.md` / CI 检查画像
  - `issue-queue.json`：翻页分诊与评分后的候选队列及跳过原因统计
  - `issue-ledger.json`：跨轮 Issue 与 PR 生命周期台账（含 `pr_created`、`local_patch_bundle`、`timeout_resumable`、`already_fixed`、`not_reproducible`、`needs_info`、`skipped_manual`、`fix_failed`、`timeout_exhausted`）
  - `tracker-state.json`：实时状态与 `activeIssues` 阶段心跳（`baseline` → `turn1_repro` → `regression_check` → `turn2_fix` → `self_correction_N` → `submit_pr` / `write_patch_bundle` → `done`）
  - `SUMMARY.md`：每轮及 `skip/retry/stop` 后自动刷新的可读 Markdown 战报
- **无人值守复杂目标 + 固定长寿命 Worker 池（`mission`）**：
  - 目录布局（`~/pirten-quality-campaigns/mission-<repo>-<hash>/`）：`mission.json`、`memory.json`、`MEMORY.md`、`workers/worker-1..N/{worktree,isolated-codex-home,worker.json,worker.log}`、`leader-prompts.json`、`MISSION-SUMMARY.md`、`stop.request`
  - 默认启用固定长寿命 Worker 模式（`fixedWorkers: true`）：一会话对应一条连贯复杂多文件主线分支（分阶段递增提交并沿用同一 `sessionId`，禁止中途切无关分支）；每个任务必须是一个有限交付物（1 个明确缺陷/交付物 + 指定文件/符号 + 可执行验收 + 完成即停止），首轮后最多追加 1 轮聚焦复核，禁止开放式扩题；`init` 自动探测工具链并准备本地被忽略依赖（`node_modules`/`.venv`，容器模式下复制进各自工作目录而非创建指向宿主的链接，可选 `--setup-deps` 预装）并基线实测 `verifyCmd`；`assign` 前强制校验 `environment.workerCanSelfVerify=true`（基线失败零 Worker 启动），内置 DAG `dependsOn` 依赖与跨 Worker `scope` 文件范围防撞以及 SWE `baseCommit` 检出；Worker 默认在容器沙箱中执行，只暴露自己的工作目录与隔离 `CODEX_HOME`，`host`/`off` 会被拒绝；提示词原样发送（不追加执行契约），并经过 `forbidden_worker_instruction`、`open_ended_task` 与 `automation_trace_leak` 门禁；`inspect` 返回结构化失败诊断（`diagnostics`）、零修改合入冲突预检（`mergeReadiness`）、调度阻塞状态（`scheduling`）与共享项目记忆（`memory`）；退役硬校验 Worker 自身 rollout 证据（`codeEditCalls>=1`、`testRunPassed>=1`、`hasSelfCorrection=true`、`engineeringDepth=s_tier` 与累计 `≥2` 源码 + `≥1` 测试）
  - 命令集：`mission quickstart [repo|localPath] [--simulate]` / `discover [--source auto|github|hotspots|both|swe-dataset] [--file <dataset.jsonl>] [--language go] [--out tasks.json] [--enqueue]` / `init [--setup-deps]` / `enqueue` / `assign [--async]` / `reply [--async]` / `inspect` / `wait [--wait-all]` / `complete [--retire-session] [--lesson "..."]` / `memory [list|add]` / `stop` / `resume` / `summary` / `prompt`
- **Leader 交互式多 Worker 控制（S 档首选）**：
  - **真实轨迹拆分与训练数据门禁**：`node scripts/split-worker-sessions.mjs --campaign <campaignDir> [--out-dir <dir>] [--quality-file <quality.json>]`。它读取 `sessions.json` 的 alias 节点链，把交接/压缩后的单条 rollout 按远端会话拆成多段，逐段输出用户/助手轮次、工具调用、改码、测试、自纠偏、远端质量匹配与 `trainingGate`，并可写出每段独立 JSONL；`--out-dir` 按 `trainingGate.verdict` 自动写入 `sft/`、`preference/`、`rejected/` 子目录并在报告顶层给出 `datasetDirs`，完整多轮流程为首轮 `track send` + 1 次基于真实 diff 的 `track reply`（至少 2 个有意义 user 轮）后再执行拆分与门禁；`--quality-file` 可用 `pirten-quality.mjs --json --all-accounts` 的输出。`trainingGate` 含 `verdict`（`sft` / `preference` / `rejected`）、`accepted_for_sft`、`accepted_for_preference`、`rejected`、`reasons`、`warnings` 与 `evidence`，三者互斥分桶，报告顶层含 `trainingGateSummary`。准入口径：`sft` 要求完整自包含 alias 段（非 handoff/合成续接碎片）、`2+` 有意义用户轮次、`15..100` 助手轮次、源码与测试均有真实修改、真实测试失败→源码修复→最终测试转绿，且无依赖/锁文件/测试配置/测试脚本/弱化断言改动或环境报错凑红；会话正文命中 campaign/宿主路径、`run-verify.cjs`、Worker 执行契约、`[quality-repair]`、`verifyCmd/verifyScript`、`brief.json`、`isolated-codex-home`、`CODEX_HOME` 等自动化痕迹时记硬原因 `automation_trace_leak` 并直接 `rejected`；`write_stdin` 空轮询与 `sleep/wait` 轮询占比 `>=25%` 或连续 `>=3` 次时记 blocker `mechanical_polling`，不得进 SFT；`preference` 为无污染但未达 SFT 的真实轨迹（如高测试噪声、最终未转绿、缺测试改动、未形成真实自纠偏或轮询噪声偏高）；`rejected` 包含篡改测试/依赖、仅环境或 lint 报错、纯测试/纯 lint、超长或重复无进展、续接/交接碎片等。远端匹配仅作审计，不参与本地训练门禁。
  - `track leader-prompt [repo] [--account <key>] [--concurrency N]`：输出可直接粘贴到主会话的 S 档首席工程负责人专家提示词（完整版亦收录于 [`LEADER-PROMPT.md`](./LEADER-PROMPT.md)）
  - `track brief <repo> [issue#,...] [--limit N] [--json --compact]`：准备独立克隆 worktree、复杂度评级、文件树与最近提交，检测已有会话（`resume_existing`）防止重复开窗；brief 只提供仓库原生 `verifyCmd`（无验证命令时为 `null`），不再生成包装脚本或 `verifyScript`
- 独立运行时与每个 Worker 独立 key：`node scripts/pirten-runtime.mjs --api-key-file <file>`（固定 key + 本地 token）或 `--client-keys`（每个客户端 `Authorization: Bearer <Pirten key>`）可脱离 Magpie 提供 `/v1/responses`；`track send/reply` 使用 `--api-key-file` 或批量项 `apiKeyFile`，`mission init/assign/reply` 使用 `--api-key-file` 作默认值并用可重复的 `--worker-api-key-file worker-1=<file>` 按 Worker 覆盖。每轮派发前重新读取 key 文件、校验账号后缀、启动独立运行时并记录 `runtimeBinding`（路径、末 4 位、指纹、本地地址；不含密钥）；`worker_account_binding_not_ready` / `worker_account_binding_mismatch` 在启动 Worker 前阻断。
- 独立运行时全工具链：`task-runner --api-key-file`（可配 `--runtime-state-dir`）与 `quality-orchestrator` 的 `track` 批量执行、`run`/`daemon` campaign 账号 `apiKeyFile`、仅 `--api-key-file` 或 `--account <id> --api-key-file` 快速启动都会走本地运行时；状态默认写在隔离 `CODEX_HOME` 同级的 `runtime-state/`。`quality-repair --codex-home <隔离目录>` 自动发现上级 `runtime-state` 与 `leader-session.json` / `worker.json` / `state.json` / `.task-runner-state.json` 中的 `runtimeBinding`（找不到时用 `--api-key-file` / `--runtime-state-dir`），在临时快照重写 provider 配置并传裸模型 ID；`split-worker-sessions --campaign` 合并多个 `runtime-state/sessions.json`，`cache-metrics --campaign` 汇总多个 `runtime-state/cache-stats.json`；`pirten-quality --key` 配合显式令牌或 `--quality-file` 不再强制 `accountProfiles`；`quality-slices --codex-home` / `quality-trim --template-home` 直接处理隔离目录。`strict` 质量门仍需质量接口登录态（`--auth-token-file` / `PIRTEN_AUTH_TOKEN`），不需要浏览器 Profile；本地验收用 `--quality-mode lenient`。
  - **派前环境硬门禁**：协调者先按仓库 CI 完成 submodule、依赖安装、构建并统一 Node/npm/ABI、`PATH` 与必要兼容 preload；`track send` 在任何 Worker 启动前**自动**直接运行基线 `verifyCmd`，校验 `baseCommit`/`verifyCmd`，写入 `runs/issue-N/environment.json` 与 `<campaign>/ENVIRONMENT.md`。基线失败以 `worker_environment_not_ready` 拒绝启动全部 Worker 并给出 setup 提示；修复环境后重试 `send`。派发前还校验提示词，命中 `forbidden_worker_instruction`（要求 Worker 装依赖/改 lockfile、包清单、测试配置或测试 runner/跳过或弱化测试）、`open_ended_task` 或 `automation_trace_leak`（campaign 路径、`run-verify.cjs`、`brief.verifyCmd`、`[quality-repair]`、旧契约标记等自动化内部痕迹）直接拒绝。不得把环境搭建转嫁给 Worker。
  - `track send <repo> <issue#> --prompt "..."` 或 `--batch <file> [--concurrency N]`：并发派发 Turn 1，Worker 在容器沙箱中执行，只挂载自己的工作目录（`/workspace`）与隔离 `CODEX_HOME`；`--isolation host`/`off` 会被拒绝。验证要求直接写仓库原生 `brief.verifyCmd`，不要写 campaign 路径、包装脚本或内部字段；`send`/`reply` 原样传递提示词，不追加执行契约，也不在提示词里保留任何自动化标记。执行前即时写入 `running` 实时心跳；内置反同质化、反模板、反短句与**派前复杂度准入门禁**——拦截纯只读、typo/浅任务、`low` 复杂度、剧透 diff/大段代码、无验证闭环、空泛无锚点首问与开放式任务；非开放式浅任务可用 `--allow-low-complexity` 显式放行，`open_ended_task` 不可绕过；若该 Issue 已有活跃会话自动原地续接
  - `track inspect <repo> [issue#,...] [--no-diff] [--stall-warn-ms <ms>] [--json --compact]`：即时查看各 Worker 的实时运行态（`status`、`livePhase`、`elapsedSec`、`idleSec`、`stalled`）、真实 `git diff`、`verifyCmd` 输出、Codex 轮次指标与 S 档缺口（`sTier.gaps` / `next`）；轮次统一复用 `quality-repair` 的 `scanRollouts` 按完整分页 lineage 聚合，长对话交接压缩不会被误判为重复 rollout，子代理页不计入主会话；输出节点级 `maxAssistantTurnsPerNode` / `assistantTurnsByNode`，单节点 100 上限按节点判断
  - `track reply <repo> <issue#> --prompt "..."` 或 `--batch <file> [--concurrency N]`：基于真实 diff/报错向同一 Worker 会话发送最多 1 轮聚焦复核（硬限制：第 3 轮自动拒绝）；提示词必须引用当前 diff 的文件/符号或 `verify.out` 的具体报错，`readyToFinalize=true` 时直接 `finalize`；只跟进 1 个具体缺口并写明验收与完成即停止，禁止全面审查、核对所有调用方或「修复发现的问题」
  - `track finalize <repo> <issue#,...> [--account <key>] [--pr-ready] [--force-finalize] [--summary "<完整 diff 的根因/解法/验证摘要>"]`：终验 `verifyCmd` + Diff 卫生 + S 档门槛 + Pirten 远端验收 + 提交 Draft PR / 本地 `.patch`；`--summary` 由 Leader 基于完整 diff 填写，不能只复述 Worker 最后一轮输出；新 PR 正文优先按仓库模板字段填写，无模板则回退 `Root Cause` / `Solution` / `Verification`，并自动附 `AI assistance from GPT 6.3 Astra` 披露；除用户明确要求外，历史 PR 不追改
  - `track triage <repo> <issue#,...> --status already_fixed|not_reproducible|needs_info --reason "..."`：诚实分诊记账并清理 worktree
- **队列控制与盯盘**：
  - `track status <repo> [--json --compact]`：实时状态快照与 `nextAction`
  - `track watch <repo> [--until-done --compact]`：仅在状态/活跃阶段/计数变化时输出 1 行，终态或静息自动退出
  - `track queue <repo> [--limit 20]`：查看候选队列与跳过分布
  - `track skip <repo> <issue#,...> [--reason "..."]`：记为 `skipped_manual` 并移出当前队列
  - `track retry <repo> <issue#,...>`：重置为 `timeout_resumable`（`resumeAttempts=0`）以便下轮 +200 最高优先级续跑
  - `track stop <repo> [--reason "..."]`：写入 `stop.request` 优雅停止
  - `track summary <repo>`：重新生成并打印 `SUMMARY.md`

---

## 1. 两档隔离细节与容器授权流程

1. **原生轻量隔离（`--isolation host`，仅保留给 `task-runner` 通用批次，`track`/`mission` Worker 拒绝使用）**：
   - 单任务启动 ~0.1s，零 VM 内存上限与跨系统 I/O 衰减，完整扛住 32–48 并发。
   - 自动生成最小匿名 `CODEX_HOME`（仅含 Magpie 网关地址与模型目录、关闭 `web_search`、零个人 `AGENTS.md`/MCP/插件/hooks），深度清洗宿主凭据环境变量，使用匿名 Git 身份，并拒绝挂载 `$HOME`、根目录、敏感配置目录或含 `.env`/私钥的目录。
2. **容器 OS 隔离（`--isolation container`，Worker 默认且 `track`/`mission` 唯一可用）**：
   - 仅挂载单个目标公开开源仓库（`/workspace`）与隔离 `CODEX_HOME`（`/home/sandbox/.codex`），非 root `sandbox` + `--cap-drop=ALL` + `--security-opt=no-new-privileges` + 内存/CPU/PID 限额。Worker 的工作目录是独立克隆（没有指向 campaign mirror 的 `.git` 文件），提示词中也不携带任何 campaign 路径或内部字段。镜像内预装 `rtk`、`context-mode` 与固定版本的通用工程技能，容器模式启用技能索引、预信任 hooks 与 `context-mode` MCP；工具输出索引与 RTK 历史按 Worker 保存在各自隔离 `CODEX_HOME` 并随容器回同步，降低 256K 上下文消耗并支持跨轮续接。
   - **禁止公网**：Worker 只接入 `pirten-sandbox-internal` 内部网络（无公网出口），不注入 `HTTP_PROXY`/`HTTPS_PROXY`。模型调用走同次运行启动的模型代理侧车：它只把请求固定转发到宿主运行时 / Magpie 网关端口，不提供任意域名出口；内部网络、侧车启动或连通性任一失败都直接拒绝启动 Worker，不回退到可访问公网的网络。
   - **安装前必走授权门禁**：先跑 `node scripts/setup-sandbox.mjs --check`，若 `fullyReady=false`，先向用户列出缺失项、命令、磁盘占用（~1.2GB）与是否需要管理员权限，获得明确授权后再跑 `node scripts/setup-sandbox.mjs --authorized`（或给编排器传 `--auto-install-sandbox`）。

---

## 2. 质量门模式与 `pending` 细分

- **`strict`（默认）**：
  - 仅远程质量接口 `applicable=true` 且 `status/verdict=pass`（未撤回）算通过；`skipped`/`missing` 不算通过。
  - **待核告警（不触发换库、暂缓提交 `commitStatus=deferred`）**：`ambiguous`（收尾前后 2 秒匹配多条远端记录）、无 `reasonCode` 的 `pending`、接口超时/429 的 `error`。编排器会自动用 `--retry-unresolved` 复检原会话；达到 `maxUnresolvedRetries` 时进入 `paused_remote_quality_unresolved`。
  - **`pending` 细分**：`pending/short_trajectory` 进入同会话续审（受 `maxContinuations` 限制），达上限仍不足按明确未通过处理；带 `few_user_turns` 等不可通过续审修复原因码的 `pending` 直接按明确未通过处理并触发换库。
- **`lenient`**：
  - 不调用远程质量接口或远程账号探针、不要求浏览器 Profile。
  - 本地门槛统一 `ceil(基础门槛 × 1.5)`：带复核用户/有效用户 `2 → 3`、无复核 `1 → 2`、助手下限 `15 → 23`、工具调用 `1 → 2`，助手单节点 `100` 上限不变（按 `maxAssistantTurnsPerNode` 判定）。
- **S 档标准（`--tier s-tier`）**：
  - 对标近 50 次通过率 `≥ 95%` 且 0 硬违规、复杂多文件真实项目与完整「定位根因 → 改代码 → 跑测试验证 → 自主纠偏」闭环、32 基线 / 48 高峰并发。
  - 启用 `preset=engineering`、`effort=medium`、`maxSelfCorrections=2`、`maxContinuations=2`（非凑轮次提示）、`keywordPreset=s-tier`、`minSizeKb=50`、`minSourceFiles=3` 与玩具/违规仓库排除；实时追踪 `rollingPassRatePct`、`sTierTargetMet`、`sTierClosedLoops`、`selfCorrections`。
  - **四层开源许可闸门**：仅放行 MIT / Apache-2.0 / BSD-2/3 / ISC / 0BSD / Unlicense / CC0-1.0 / Zlib 等宽松许可；在 GitHub 搜索、持久化选型池读取、克隆后源码/LICENSE 扫描以及 `runTasks`/`discoverLocalRepos` 执行前全面拦截 GPL / AGPL / LGPL / SSPL / MPL / BUSL 等受限许可，命中即永久写入 `repo-catalog.json` 的 `rejected` 防止再次拉取或扣减通过率。

---

## 3. 仓库唯一性、自动换库与固定库池规则

- **默认跨轮唯一仓库**：同一 `repoKey` 在一个 campaign 台账（`repo-ledger.json`）中只能出现一次，不复用已用仓库，不为任务新建 git worktree 或每轮副本。所有修改留在原持久克隆目录 `repos/<owner>--<name>`，仅在测试与当前 `qualityMode` 质量门均通过后，用临时 Git 索引从验证快照重建树并以 `commit-tree` + `update-ref` CAS 本地提交（不 push）；验证配置、锁文件、根目录非代码文件或验证后改动会阻止提交。
- **自动换库与 25% 暂停阈值**：任一槽位任务明确未通过（基线/回归失败、鉴权 401/403、安全策略 403、429 退避后失败、超时、工具错误、`strict` 远端明确失败等）自动退出池子并由新未使用开源库同轮补位（每槽位最多连续替换 3 次）；明确未通过达到 `pauseAfterFailures`（默认 4 个，对应 16 槽位 25%）时暂停并写 `requiresHuman` 门禁。失败原任务保留工作区供审计，不原地 `--retry-failed` 重试（除非用户明确要求例外）。
- **用户指定固定库池**：优先级高于默认跨轮唯一库限制。将 `id`/`repoKey`/`repoUrl`/`cwd`/`commit`、并发、模型与预算写入持久 `fixed-library-pool.json`；每轮使用独立 `state.json` 与轮次台账，复用同一批原仓库目录。某槽位失败或用户要求换库时，替换关系同步写回固定池、`round.json.replacements` 与 `state.json.orchestrator.replacements`，被替换旧库退出固定池且不可重新加入。

---

<a id="pending"></a>
## 4. 按账号定位 pending 会话与复核真实续接

**先查账号，再找空闲原会话。** 这是单条质量卡片排查，区别于第 2 节的编排器判定。只要求查找时做到第 2 步。禁止用测试消息、批量补轮或逐个试发来认领卡片。

### 1. 取得基线，核对截图

在插件仓库根目录用 PowerShell 7.5+ 执行。已知账号时把 `$scope` 换成 `@('--key', $key)` 或 `@('--browser-profile', $browserProfile)`。每次只查一份列表，保留 ISO 原串和 `account_source`，检查 `accounts[].error`，查询失败的账号标为未知。

```powershell
$scope = @('--all-accounts')
$before = node scripts/pirten-quality.mjs @scope --json | ConvertFrom-Json -DateKind String
if ($LASTEXITCODE -ne 0 -or $null -eq $before.records) { throw '质量快照读取失败' }
$before.accounts | Select-Object source, recordsCount, error
$before.records | Where-Object { $_.verdict -eq 'pending' -and !$_.retracted } |
  Sort-Object account_source, recorded_at |
  Select-Object account_source, recorded_at, deadline, user_turns, assistant_turns, current_context, reason_code
```

截图可能已结算。回查 `$before.records` **全部状态**，同时核对历史最佳 `user_turns/assistant_turns` 和 `current_context.user/assistant`。用页面时区核对 `deadline` 所在分钟，缺失时按 `recorded_at` 和两组轮数交叉确认。截止减 24 小时只用于缩小范围。截图早于本次对话时排除本次对话及截图后新建的会话。命中 `covered`、`pass` 或已撤回记录就报告原判和原因，停止续接。`covered` 单独列出，按接口 `reason_hint` 解释影响。

### 2. 同账号反查，筛空闲候选

从目标行原样取 `$source`（如 `browser:Chrome/Default`）和 `$at`（`recorded_at`）。同账号同秒多条时先消歧。将该账号的完整记录交给本地工具，保留撤回记录以供排除。`--include-pending` 也选中 fail，逐条核对原判。

```powershell
$prior = @($before.records | Where-Object account_source -eq $source)
$target = @($prior | Where-Object recorded_at -eq $at)
if ($target.Count -ne 1 -or $target[0].retracted) { throw '目标不唯一或已撤回' }
$snapshot = New-TemporaryFile
try {
  ConvertTo-Json -InputObject $prior -Depth 20 | Set-Content -LiteralPath $snapshot.FullName -Encoding utf8NoBOM
  node scripts/pirten-quality.mjs --quality-file $snapshot.FullName --locate --recorded-at $at --json
  node scripts/quality-repair.mjs --quality-file $snapshot.FullName --all-accounts --include-pending --recorded-at $at --json |
    ConvertFrom-Json -DateKind String | Select-Object -ExpandProperty results |
    Select-Object status, sessionId, accountKey, matchType, deltaMs, reason
} finally {
  Remove-Item -LiteralPath $snapshot.FullName
}
```

- `--locate` 在 `recorded_at` 前后 2 秒找历史事件，pending 即使只有一个候选也会返回 `ambiguous` 和退出码 1。看 `candidates`，再核对同账号 Magpie `usage.jsonl` 的 `t + ms`、`native_session` 和原线程。压缩后本地累计轮数可与卡片不同。时间最近、话题相似或文件最新均不足以认定唯一匹配。
- 核实原线程空闲、任务已结束、随后没有新一轮，排除当前运行线程、子代理、暂停账号、归属不明、重复处理及工具未收尾的会话。`would_apply` 仅表示预检通过。多个候选、只有时间窗推测或活动状态冲突时，等已有任务自然结束再复查。同账号其他 pending 单独处理。
- 仅查本地风险时可用 `node scripts/quality-repair.mjs --scan-local --client codex --since-hours 24 --min-assistants 15 --max-assistants 99 --limit 1`。本地扫描无法确定远端卡片归属。

### 3. 直接自动匹配并修复，再按账号核对变化

仅当用户要求修复、目标卡片原因是 `few_user_turns` 或 `short_trajectory` 时，直接用账号和卡片 `recorded_at` 自动匹配并干跑；不再逐条手工 `--locate` 或传 `--session`。`incomplete` 等其他原因只报告。保留工具的全部预检。

```powershell
$repair = @('--key', $key, '--recorded-at', $at, '--include-pending', '--limit', '1', '--effort', 'low')
node scripts/quality-repair.mjs @repair --json
```

自动匹配不要求远端轮次等于聚合后的本地轮次：`task_complete` 或 `token_usage_record` 在容差内只命中一个主会话即可匹配；同秒多个会话仍保持 `ambiguous`。分页 lineage 只聚合 `user` 主会话，子代理页单独保留，不进入主会话匹配或快照。

`quality-repair` 自动从 `sessions.json` 节点链选择 `recorded_at` 所属的 alias，并选择策略：默认 `fork` 复制当前/历史节点的完整 lineage 到临时 `CODEX_HOME`，通过 `x-pirten-longrun-node` 固定原节点 alias 续接，不移动当前头、不改写原 rollout；仅当当前节点在记录点之后已有后续完成的助手轮次，或显式传 `--rewind-at <ISO>` 时选择 `rewind`，截到指定 `task_complete` 后续接。干跑结果含 `repairMode`，状态与审计含 `repair_mode`。

确认唯一目标和 `would_apply` 后，对同一组参数加 `--apply` 一次即可执行。`partial` 先查原线程是否已写入，禁止盲重试。完成后记录原会话新一轮结束时间，再查同一账号一次。

```powershell
$after = node scripts/pirten-quality.mjs --key $key --json | ConvertFrom-Json -DateKind String
$now = @($after.records | Where-Object account_source -eq $source)
if ($LASTEXITCODE -ne 0 -or !$now.Count) { throw '同账号复查缺失' }
Compare-Object $prior $now -Property recorded_at, deadline, judged_at, verdict, reason_code, retracted,
  user_turns, assistant_turns, { $_.current_context.user }, { $_.current_context.assistant }
```

`<=` 为旧快照独有，`=>` 为新快照独有。检查原 pending 的变化及新结束时间 ±2 秒内的唯一记录，结合账号、轮数、同会话证据排除并发干扰。仅旧行消失、列表总数变化、多个候选同时变化或仅有 `applied` 都保留待核。只有唯一、未撤回的 `pass` 才报告通过。

---

## 5. 仓库、编译缓存回收与持久状态结构

- **自动/手动回收**：每轮结束自动按 `cleanup.idleMs`（默认 24h）、`cleanup.maxRepos`（默认 32）、`cleanup.minAgeMs`（默认 1h）清理托管克隆与过期 `.tmp`，手动执行 `node scripts/quality-orchestrator.mjs cleanup --campaign "$campaign" --json`。活动、排队、失败（`keepFailed: true`）、待核、持锁、`paused_*` 与 `stopped_gracefully` 关联仓库始终受保护。
- 每轮收尾（`cleanup.enabled` 默认开启）和手动 `cleanup` 都会回收共享的 Go、sccache、Zig 和 Node.js 编译缓存。`cleanup.minAgeMs` 默认保护最近 1 小时的条目。用 `status --json` 查看 `lastCleanup.removedBuildCacheBytes` 和 `summary.cleanedBuildCacheBytes`。轮次重叠时按最早在途任务的启动时间计算保护期。容器模式或在途任务缺少启动时间时，`lastCleanup.buildCachesSkipped` 记录跳过原因。
- **持久目录布局**：
  - 共享选型池（推荐跨账号共享）：`~/pirten-quality-campaigns/repo-catalog.json`（持久化保存候选仓库元数据、已核验 `ready` 栈/测试命令以及永久 `rejected` 淘汰记录，后续轮次 0 次 GitHub 搜索直接取未用仓；显式 `--refresh-catalog` 才重搜补货）
  - Campaign 根：`orchestrator-state.json`、`progress.json`、`repo-ledger.json`、`repo-catalog.json`（未指定共享路径时默认落在此处）、`accounts/<shard>/isolated-codex-home/`、`repos/<owner>--<name>/`
  - 每轮目录 `round-*`：`round.json`、`tasks.json`、`state.json`、`report.md`、`accounts/<shard>/{tasks.json,state.json,report.md,task-runner.log}`
- **核心汇总字段**：
  - `activeDone` / `activeFailed` / `conclusiveFailureCount`（当前槽位）与 `libraryReplacementCount` / `historicalFailedTaskCount`（历史替换）分开统计；
  - `local`（本地复查）、`pirten`（远端 `pass/(pass+fail)`）、`quality`（当前模式 `qualityPassed`）、`remoteCounts`（`pass`/`fail`/`ambiguous`/`pending`/`missing`/`stale`/`retracted`/`skipped`/`error`/`unknown`）、`within5m`、`rollingPassRatePct`、`sTierClosedLoops`、`selfCorrections`；
  - 优雅停止记录 `status=stopped_gracefully`、`stopReason`、`stopDecision`、`startedTaskCount`、`notStartedTaskCount`、`notStartedTaskIds`，`stop.request` 消费后归档为 `stop.request.consumed-*.json`。

---

## 6. 手动单批 `task-runner.mjs` 回退命令

仅当需要手工审查静态清单再执行单批时使用：

```powershell
$campaign = Join-Path $HOME "pirten-quality-campaigns\manual-1"
$repoLedger = Join-Path $campaign "repo-ledger.json"
$isolatedCodexHome = Join-Path $campaign "isolated-codex-home"
$round = Join-Path $campaign ("round-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
New-Item -ItemType Directory -Force -Path $round | Out-Null

node scripts/task-runner.mjs --github-search --tier s-tier --clone-concurrency 12 --limit 16 --github-workdir "$campaign/repos" --repo-ledger "$repoLedger" --commit-changes --out "$round/tasks.json"
node scripts/task-runner.mjs --tasks "$round/tasks.json" --state "$round/state.json" --report "$round/report.md" --repo-ledger "$repoLedger" --isolation container --codex-home "$isolatedCodexHome" --tier s-tier --commit-changes --verify-session --concurrency 16 --apply
```
