---
name: pirten-quality
description: 作为协调者使用 magpie-pirten-longrun 分发 GitHub 开源仓库的 Codex 编程会话，并在全部会话收尾后做最终验收复审。用于批量编排、并发会话收尾、Pirten 会话质量复查与失败归因；不用于协调者亲自开发、安装依赖或运行仓库测试。
---

# Pirten 会话质量优化（协调者模式）

从可信的 `magpie-pirten-longrun` 项目根目录运行命令，核对 `package.json` 的包名和 `scripts/task-runner.mjs`。下文 `$skillDir` 是本文件所在目录，`$campaign` 是跨轮持久的 campaign 目录，`$round` 是当前轮次目录，`$repoLedger` 是跨轮共享的仓库台账。已有状态优先复查。只查质量时保持只读。

## 禁止验证性真实请求

- **禁止向 `free.pirten.com` 发送任何验证性或探测性推理请求**，包括确认插件加载、日志落盘、连通性或质量守卫行为的 `OK` 短会话。每次真实请求都会进入 Pirten 质量记录，单轮会话会生成 `PENDING` 或 `FAIL`。
- 验证插件行为只用本地单元测试、mock `fetch`、代码阅读和本地日志断言；真实 Pirten 请求仅用于用户要求的实际编程任务。
- 如果误创建了低质量会话，不得用伪造工具调用或假输出刷轮次。只能在原 alias 上用真实文件读取、真实命令、真实测试和真实工作补足轮次，并只读核对质量接口结算。

## 隔离环境与授权安装（必做前置门禁）

Pirten 会录制完整编程对话（含系统指令、工具定义与命令输出）。为防止宿主机个人 `AGENTS.md`、MCP Servers、`unified-computer-use` 插件、hooks、凭据环境变量、Git 身份或私有文件外泄（同时避免触发 `sensitive_blocked`），**所有新批次任务必须启用隔离模式**，严禁使用宿主机默认 `~/.codex` 或 `danger-full-access` 裸跑。

### 两档隔离分工

1. **高并发默认档 · 原生轻量隔离（`--isolation host`，推荐 8–32 并发日常批次）**：
   - 单任务启动 ~0.1 秒，零 VM 内存上限与跨系统 I/O 衰减，完整扛住 16–32 并发。
   - 每个 campaign 使用独立隔离目录 `$isolatedCodexHome = Join-Path $campaign "isolated-codex-home"`，启动 `task-runner.mjs` 必须带 `--isolation host --codex-home "$isolatedCodexHome"`：
     - **最小匿名 `CODEX_HOME`**：自动生成干净 `config.toml`（仅含 Magpie 网关地址与模型目录、关闭 `web_search`、零个人 `AGENTS.md`、零 MCP、零个人插件/hooks/记忆）。
     - **深度凭据清洗**：自动剥离所有 `*_KEY / *_TOKEN / *_SECRET / *_PASSWORD / AWS_* / SSH_* / MAGPIE_* / GITHUB_TOKEN` 等宿主机凭据环境变量，使用独立临时目录、匿名 Git 身份并禁用宿主 `~/.gitconfig`。
     - **强制最小沙箱与目录闸门**：`audit` 用 `read-only`，`engineering` 用 `workspace-write`（禁止 `danger-full-access`），并拒绝在 `$HOME`、系统根目录、敏感配置目录或含 `.env`/私钥的目录中运行。
     - **自动代理识别**：自动沿用环境变量及 Windows 系统代理（含 `NO_PROXY` 直连本地 Magpie 网关）。

2. **低并发硬隔离档 · 容器 OS 隔离（`--isolation container`，按需用于 1–4 并发陌生/高风险第三方仓库）**：
   - 宿主机 C/D/F 盘完全不可见，仅挂载单个目标公开开源仓库（`/workspace`，`audit` `:ro`，`engineering` `:rw`）和 `$isolatedCodexHome`（`/home/sandbox/.codex`），非 root `sandbox` + `--cap-drop=ALL` + `--security-opt=no-new-privileges` + 内存/CPU/PID 限额；自动改写回环代理（如 `127.0.0.1:7897` → `host.containers.internal:7897`）并保护 `NO_PROXY` 直连 Magpie `3425`。
   - **安装前必须先只读检查并征得用户明确同意与授权，严禁静默安装**：
     1. 先只读检查：`node scripts/setup-sandbox.mjs --check`
     2. 若 `fullyReady=false`，必须先向用户清楚列出缺失项、精确命令、磁盘占用（~1.2GB）及是否需要管理员/系统服务权限，**仅在获得用户明确同意和授权后**再运行 `node scripts/setup-sandbox.mjs --authorized`（或让用户交互运行 `node scripts/setup-sandbox.mjs`）。
     3. 容器环境未就绪时，`--isolation container` 会直接报错中止，不会静默降级裸跑。

## 无人值守多轮编排（首选）

需要多轮续跑、进程守护、门禁恢复与磁盘回收时，使用独立编排器 `node "$project/scripts/quality-orchestrator.mjs"`（`npm run quality-orchestrator`），不要再手工反复创建轮次目录或另起第二个 `task-runner`。

- **命令**：`run --campaign "$campaign" --config <campaign.json>` 单次推进（门禁等待退出码 2）；`supervise --campaign "$campaign" --config <campaign.json> --max-restarts 0` 启动 daemon 并守护异常退出；`status --campaign "$campaign" --json` 只读查看；`stop --campaign "$campaign" --reason ...` 或写入 `PIRTEN_QUALITY_STOP_FILE` / `$campaign/stop.request` 优雅停止；`resume --campaign "$campaign"` 清除 `paused` 门禁并继续同一活动轮；`cleanup --campaign "$campaign" --json` 手动回收。`run` / `supervise` 与配置支持 `--quality-mode strict|lenient`（默认 `strict`），并透传给清单与 `task-runner`。
- **质量门模式**：`strict` 只有远程质量接口 `applicable=true` 且 `status/verdict=pass` 才算通过；`skipped` / `missing` 不算通过，`pending` / `ambiguous` / `error` 保留待核告警流程。`lenient` 完全不调用远程质量接口或远程账号探针、不要求浏览器 Profile，本地门槛统一 `ceil(基础门槛 × 1.5)`：带复核用户/有效用户 `2 → 3`、无复核 `1 → 2`、助手下限 `15 → 23`、工具调用 `1 → 2`，助手 `100` 上限不变，自定义助手下限同样乘 1.5。清单 `defaults.qualityMode` / `tasks[].qualityMode` 可覆盖默认模式；编排器 `qualityMode` 在轮次启动时固定，配置切换只影响后续轮次。
- **持久状态**：campaign 根目录的 `orchestrator-state.json`、`progress.json`、`repo-ledger.json`；每轮目录含 `round.json` / `tasks.json` / `state.json` / `report.md`，账号分片在轮内 `accounts/<slug-hash>/`，包含独立 `isolated-codex-home`（跨轮位于 campaign `accounts/`）。重启从活动轮次、`inFlight` PID 和门禁状态恢复，不重复开轮。
- **自动状态机**：`strict` 启动前质量探针实时读取每个账号 `summary.concurrency` 并记录 `concurrencySource`；`lenient` 完全跳过远程账号探针并使用配置并发。失败槽位自动替换补位、跨轮唯一仓库；`strict` 待核远端结算自动用 `--retry-unresolved` 复检原会话；429/登录过期/容器门禁自动等待重试；`strict` 远端待核达到 `maxUnresolvedRetries`、账号来源错配、worker 崩溃达到上限或失败阈值会进入 `paused` 并写 `requiresHuman` gate，此时**当前轮保留为活动轮**、不计入已完成轮数，不静默绕过。处理完外部条件后运行 `resume`（或清掉 `gates.failure` 后重新 `run`/`daemon`）会清除门禁、重置对应槽位重试并继续同一轮；版本和锁文件若被其他实例替换，本次运行以 `CAMPAIGN_LOCK_LOST` 中止且不会删除新锁。
- **门禁授权**：`browserCreds` 默认关闭；只有用户已明确授权读取本机浏览器登录态时，才设置 `browserCreds: true` / `--browser-creds`，否则使用每账号 `authTokenFile`。`lenient` 不读取浏览器登录态、不发远程账号探针，因而无需 Profile 或远程鉴权授权。容器安装默认 `autoInstallSandbox: false`，保持 `sandbox_install_required`；只有用户明确授权后才可设置 `autoInstallSandbox: true` / `--auto-install-sandbox`。Windows 默认 `isolation: "container"`，显式指定 `host` 才使用宿主机模式。
- **多账号隔离**：`strict` 下 `accounts` / `accountProfiles` 必须 1 对 1 映射不同 Profile，子进程剥离宿主全局 `PIRTEN_*` 凭据并只传单 Profile，任务记录与插件会话 owner、远端 `accountSource` 都会校验；owner 解析缺失或抛错按 `account_mismatch` fail-closed 暂停。`lenient` 不要求 Profile，也不传 `--browser-profile`、`--auth-token-file` 或 `--expected-account-source`，不因账号来源错配或远端待核暂停。每账号仍独立使用 `CODEX_HOME`、状态/清单/报告/日志与并发额度；多账号必须为每个账号提供独立 `gatewayKeyFile`（文件只放一把 Magpie 网关 key），并在 Magpie 侧用 `magpie gateway-key accounts <id> <provider>/<account>` 或 `magpie gateway-key issue --accounts <provider>/<account>` 限定到该账号，每账号隔离 `auth.json` 只写自己的 key，缺失、重复 key 或 `isolation: "off"` 启动前拒绝。
- **空闲仓库/副本回收**：每轮结束自动执行，或手动 `cleanup`。`cleanup.idleMs`（默认 24h）、`cleanup.maxRepos`（默认 32）、`cleanup.minAgeMs`（默认 1h）控制托管 GitHub 克隆回收；活动/排队/失败/待核/持锁仓库默认保留，`keepFailed: false` 才允许清理失败现场；`paused_*` 轮、`stopped_gracefully` 轮、`retry_wait`/未结算槽位、替换链以及台账 `unresolved`/`running`/`deferred`/`paused*` 状态始终保留；同时清理过期 `.tmp` 与空锁目录。回收只删除 `repos/` 下登记的直接子目录，保留台账与状态审计，不创建 worktree/每轮副本。
- **配置模板**：参考 `README.md`「多轮无人值守编排器」，至少配置 `source`、`accounts`、`model`、`effort`、`qualityMode`、`maxRounds`、`tasksPerRound`、`concurrency`、`isolation`、`cleanup`；需要自动提交时配 `commitChanges: true` 与 `verifySession: true`。`qualityMode` 默认 `strict`；`lenient` 可省略 Profile。`source.limit` 可限制 GitHub 搜索累计生成任务数。

## 角色边界

协调者只负责**任务分发**和**最终验收复审**。目标仓库的开发工作必须由独立 Codex 会话执行。

- 协调者负责：固定批次清单、维护候选队列与并发槽位、确认分发参数、启动或续跑 `task-runner.mjs`、监控任务到终态、汇总 `state.json`/`report.md`/远程结算，并执行只读验收复审。
- 交给 Codex 会话：阅读目标源码、定位和判断缺陷、编写回归测试、修改实现、执行仓库定向测试、给出技术证据和结论。
- 协调者不得：编辑目标仓库、编写测试或补丁、安装项目依赖、直接运行仓库测试（如 `pytest`、`unittest`、`go test`）、调试实现或代替 Codex 会话判断代码结论。
- 依赖环境和验收命令由已有环境、仓库自动化或独立前置准备会话提供。环境或基线未就绪时，标记该任务未就绪或交给准备会话，不自行补齐后开发。
- 协调者可以读取状态、报告、会话记录和复审证据，但不得把会话自述或未核验的摘要当作验收结果。

## 复查已有会话

- 批次用 `node "$skillDir/scripts/recheck.mjs" --state "$round/state.json"`，单条用 `node "$skillDir/scripts/recheck.mjs" --session $sessionId`。使用原运行的 Codex 数据目录；隔离批次必须先设置 `$env:CODEX_HOME = Join-Path $campaign "isolated-codex-home"`（非默认目录同理）。只给出「最近一批」时，先查持久 campaign 目录下最新 `round-*/state.json`，必要时再查系统临时目录中 `pirten-quality-*` 和 `magpie-task-runner-*` 的最近状态，注明所用文件。不要混算不同批次。`--state` 按每个任务保存的 `qualityMode`、`qualityThresholds` 重新计算，单条 `--session` 默认 `strict`。
- 复查脚本调用项目的 `inspectTaskSession` 读取原始记录，各段必须完整结束。`strict` 默认要求 2 条有意义的用户消息、`15..100` 轮助手回复、1 次配对工具调用，并以远程结算为准；`lenient` 对本地门槛向上取整乘 1.5，并按对应 `qualityMode` 重算质量通过结果，不要求远程通过。Codex 按 `token_usage_record.response_id` 合并同次响应中的文本与工具调用，无响应标识时按非空助手消息估算。只认可独立主会话。单条不通过返回 1，批次看 JSON 中的 `quality`、`rows` 和 `reasons`。用户消息计数包含编排器自动续审，另列续审次数。Pirten 的[公开规则](https://free.pirten.com/contribute?lang=zh)要求真实编程对话；`strict` 不能凭本地计数推定平台通过，`lenient` 则按本地放大门槛判定。
- 缺少批次、用户想排查历史单轮会话时，用 `node scripts/quality-repair.mjs --scan-local --client codex --since-hours 24 --min-assistants 15 --max-assistants 99 --limit 1` 干跑。候选数不能当作通过率分母。
- 用户要求核对 Pirten 结算或执行 `strict` 模式时，默认调用一次质量接口列表：`node scripts/pirten-quality.mjs --json`（多账号时加 `--all-accounts` 分别汇总每个已登录 Chrome Profile，或按需传 `--key <末4位>`），读取 `summary` 和 `records`。`summary` 提供通过率、门槛和 `concurrency` / `concurrency_max`；`records[].recorded_at` 按最终 `task_complete` 前后 2 秒与本地会话唯一匹配，再核对 `verdict`、轮次和原因。禁止对每条会话循环调用 `--session`；只有列表无法唯一对应且确实需要排查单个会话时，才对该会话临时使用 `node scripts/pirten-quality.mjs --session $sessionId --wait-ms 60000`（`pirten-quality` 与 `task-runner` 会自动通过 `sessions.json → account-bindings.json / accountProfiles` 反查该会话所属的唯一 Chrome Profile）。**授权规则**：首次读取本机浏览器凭证并调用 Pirten 质量接口前，直接向用户请求授权；若当前会话处于完全访问模式（如 `danger-full-access` 或用户已明确授予完全访问），无需询问，直接读取本机浏览器凭证并调用接口。授权顺序为 `PIRTEN_AUTH_TOKEN` > `--auth-token-file` / `PIRTEN_AUTH_TOKEN_FILE` > 本机浏览器 `free.pirten.com` 登录态；未获授权或用户拒绝读取浏览器时加 `--no-browser-creds`（或设置 `PIRTEN_NO_BROWSER_CREDS=1`），仅使用环境变量/令牌文件。缺少凭据、未获授权或接口超时就报告远程待核。以未撤回且唯一匹配的结算为准。`lenient` 模式与 DeepSeek 等无远程接口场景不调用远程质量接口；`strict` 下远程不适用或 `skipped`/`missing` 不算通过，需切换到 `lenient` 才按本地 1.5 倍门槛验收。

## 执行新批次

用户指定的项目、模型、规模和并发优先。只选常规、通用、公开的开源库或工具，优先与日常开发直接相关的库；排除逆向工程、爬虫/批量抓取、商业或闭源软件、网络侦察工具及相关项目。跳过 GitHub 主语言为 Rust 或根目录含 `Cargo.toml` 的项目，旧清单和历史续审也要检查。默认用 Pirten 6.3 Astra 低档、一个并发和本轮 `2` 个跨轮唯一仓库任务（1 个活跃 + 1 个待执行）；用户指定并发 N 时按 N 执行（上限 32），本轮准备 `2N` 个跨轮唯一仓库任务。**每个仓库在一个 campaign 台账中只能出现一次**：跨轮不得复用同一仓库，也不得靠提交后的新 HEAD 再生成新任务。每个任务直接使用持久存在的原项目目录，禁止为任务或轮次新建 git worktree、临时干净副本。任务开始前原项目必须工作区干净且 HEAD 与清单一致；代码修改保持在原项目，只有 `verifyCmd` 与当前 `qualityMode` 的质量门通过后，才由 `task-runner` 仅允许源码与测试目录夹具/快照，用临时 Git 索引从验证快照重建树并比对摘要/树，再以 `commit-tree` + `update-ref` CAS 在原项目本地提交，不自动 push；验证配置、锁文件、根目录非代码文件、预期外产物或验证后改动会阻止提交。**单个任务明确未通过即自动换库**：一轮中任一固定槽位的任务未通过（含基线/回归失败、401/403 或鉴权错误、429 退避后仍失败、安全策略 403、超时、工具错误，以及 `strict` 下远程明确 `fail`/`skipped`/`missing`/`stale`/`retracted` 等），就让该失败库退出固定池，从新的、未使用的常规开源库补位，并把替换任务追加到同轮清单中执行；每个槽位最多连续替换 3 次。`strict` 下远程 `ambiguous`、`pending`、接口超时 `error` 是待核告警，不是明确未通过，不触发换库；`lenient` 不检查远程，只按本地 1.5 倍门槛判定。当前 16 个固定槽位中明确未通过达到 4 个（25%）时暂停下一轮并停止当轮批量换库。新库只浅克隆到 campaign 的持久 `repos/<owner>--<name>` 目录作为其原项目目录，不复制失败仓库，不新建 worktree；旧失败仓库和旧任务保留在台账与状态中供审计。GitHub 搜索即使预览也会联网并浅克隆到持久克隆目录，且会用 `--repo-ledger` 排除已用仓库。用 PowerShell 固定本轮清单，避免重搜换仓。

- **用户明确指定固定库池时**：固定池优先于默认的跨轮唯一仓库限制。把库的 `id`/`repoKey`/`repoUrl`/`cwd`/`commit`、并发、并发上限、模型和预算写入持久 `fixed-library-pool.json`，每轮把同一清单写入该轮 `round.json`、`tasks.json` 与 `state.json` 的 `orchestrator`，每轮使用独立的 `state.json` 与轮次 `repo-ledger.json`，继续使用同一批原仓库目录，不重建副本或 worktree。任一槽位任务明确未通过或用户明确要求换库时，替换关系同步写入固定池、当轮 `round.json`、`state.json.orchestrator.replacements`，用新库替换固定池中的旧库，并把替换任务追加到同轮 `tasks.json` 后执行；被替换的旧库退出固定池且不可重新加入，旧任务和旧仓库仍留在 `state.json`/`repo-ledger.json` 作为历史记录，不原地重试已明确失败的任务。

```powershell
$campaign = Join-Path $HOME "pirten-quality-campaigns\campaign-1"  # 跨轮持久；不要每轮换根目录
$repoLedger = Join-Path $campaign "repo-ledger.json"               # 所有轮次与进程共用同一份
$isolatedCodexHome = Join-Path $campaign "isolated-codex-home"     # 隔离最小 CODEX_HOME（零个人配置/MCP/凭据）
$round = Join-Path $campaign ("round-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
New-Item -ItemType Directory -Force -Path $round | Out-Null
$isolation = "host"  # 高并发默认 host（0.1s 启动、扛 32 并发）；低并发陌生高风险库可改为 container（需先 --check 并获用户授权安装）
$concurrency = 1  # 用户明确要求时可调到 32
$candidatePool = $concurrency * 2  # N 个活跃 + N 个待执行，全部是本轮尚未使用的仓库
# 每轮只从未使用仓库生成新清单；--repo-ledger 自动过滤 campaign 已占用的仓库。
node scripts/task-runner.mjs --github-search --github-keyword-preset general --github-per-keyword 100 --limit $candidatePool --preset engineering --model pirten-longrun/gpt-6.3-astra --effort low --github-workdir "$campaign/repos" --repo-ledger "$repoLedger" --commit-changes --out "$round/tasks.json"
$runArgs = @('--tasks', "$round/tasks.json", '--state', "$round/state.json", '--report', "$round/report.md", '--repo-ledger', "$repoLedger", '--isolation', "$isolation", '--codex-home', "$isolatedCodexHome", '--commit-changes', '--verify-session', '--github-quality-time-budget-ms', '480000', '--concurrency', "$concurrency")
node scripts/task-runner.mjs @runArgs
```

- 默认 `qualityMode = strict`；没有远程质量接口时，可用清单 `defaults.qualityMode` / `task.qualityMode: "lenient"` 或编排器 `--quality-mode lenient`，不要通过删除质量门绕过验收。
- 关键词预设可换 `systems`、`frontend`、`devtools`，或用 `--github-keywords 'parser,testing'` 与 `--github-language Go`。脚本自动沿用环境代理或 Windows 系统代理。`$repoLedger` 保存每个仓库的 `repoKey`、占用任务、`baseCommit`/结果 commit、状态与会话；所有轮次、所有进程必须共用同一文件，不能放在每轮临时目录。候选不足 `2N` 时提高 `--github-per-keyword`、扩大分页或换预设补足新仓库，不带缺口的队列启动，禁止复用已用仓库。已有本地原项目直接走 `--tasks`；续跑同一批保留原清单、状态路径和原 `cwd`，并继续传同一个 `--repo-ledger`。
- **每轮 JSON 状态**：每轮建立独立目录，把并发、模型、`qualityMode`、台账路径、本轮仓库身份（`repoKey`、仓库 URL、`commit`）和原项目 `cwd` 写入 `round.json` 与 `tasks.json`；`state.json` 顶层记录 `orchestrator`（轮次 ID、`concurrency`、台账路径、状态、起止时间、清单与报告路径、当前 16 个槽位 `libraryIds`/`activeLibraryIds`/`libraries`、`manifestTaskCount`、`replacements`、`replacementErrors`），并保留 task-runner 写入的 `tasks` 实时状态。每个任务记录 `qualityMode`、`qualityGatePassed`、`baseCommit`、`commitBefore`、`commitAfter`、`commitStatus`（`committed` / `no_changes` / `deferred` / `failed`）和 `commitDeferredReason`；轮次汇总记录 `qualityMode`、`qualityPassed`。每个明确未通过的任务触发换库时，必须在 `state.json` 的 `orchestrator.replacements` 与 `round.json.replacements` 同步记录 `{failedTaskId, failedRepoKey, failedRepoUrl, failedCommit, failureClass: "task_not_passed", failureKind, reason, replacementTaskId, replacementRepoKey, replacementRepoUrl, replacementCommit, replacementCwd, replacementAttempt, recordedAt}`，并把新仓库的替换任务追加到本轮 `tasks.json`；固定池用新库替换旧库，旧失败仓库仍留在台账里保持占用。替换任务的 `state.tasks` 与旧失败任务并存，当前槽位以 `orchestrator.libraryIds` 的 16 个任务为准，汇总时分开记录“当前槽位未通过数”和“历史失败任务数/已替换任务数”。`strict` 下 `ambiguous`、`pending`、接口超时 `error` 仍是待核告警，不写入 `replacements`；搜索、克隆找不到合规新库时写入 `orchestrator.replacementErrors`，不得静默略过。不要把并发数、台账或替换关系只留在终端变量里。默认唯一库模式下一轮换新目录、新清单和新仓库并沿用同一份台账；用户指定的固定库池模式下，每轮换新目录、新状态和轮次台账，但继承同一 `fixed-library-pool.json` 与原仓库目录，替换关系写回固定池和当轮 `replacements`，失败替换的旧库不可再次加入。
- `--concurrency` 是本地 worker 上限（最大 32），不是账号并发；`strict` 批次编排时每轮启动前实时读取质量接口的 `summary.concurrency`（并按 `concurrency_min`/`concurrency_max` 钳制到 1..32），失败时回退到上一轮并发或 1，并把来源写入 `round.json` / `state.json` 的 `concurrencySource`；`lenient` 不调用远程探针，直接使用配置并发。只启动一个 `task-runner --concurrency N --apply` 进程执行，不启动第二个编排进程；自动换库时在同一状态与清单上用 `--only <replacementIds>` 补跑，补位并发不超过当前轮并发或待跑替换数。每个原仓库都有跨进程锁：同仓第二进程会等待，获得锁后再查台账并跳过重复任务；不同仓库可并行。自动提交只发生在测试和当前 `qualityMode` 质量门都通过后；`strict` 远程质量只按最终 `task_complete` 与 `recorded_at` 前后 2 秒唯一匹配，`lenient` 按本地 1.5 倍门槛判定。本地或 `strict` 远程质量因助手轮数不足（`pending/short_trajectory` 或 `fail/short_trajectory`）未通过时，编排器会在同一原会话自动续审，默认最多 `--github-max-continuations 16` 次；每次续审后刷新本地轮次，重新执行工程验收或 `verifyCmd`，再重新检查当前模式质量门。达到续审上限仍不足时才按明确未通过处理并自动换库。并发任务同时收尾可能得到 `remoteQuality.status=ambiguous`，质量接口超时得到 `status=error`。这两种情况保留 `WARN`/待核且任务仍为 `done`，但 `commitStatus=deferred`，不会产生提交，也不触发换库；后续用原清单、原状态、原 `--repo-ledger`、原 `--verify-session` 与原模型重跑即可只复核原会话，缺质量门时任务会被跳过且不会提交，待远程明确通过后再提交。明确 `fail`（非轮数不足）、`missing`、`skipped`、`stale`、`retracted`、鉴权失败等仍记为明确未通过，不产生提交并进入自动换库流程。当前 16 个槽位明确未通过达到 4 个（25%）时暂停下一轮并停止当轮批量换库。并发执行后必须核对当前 16 个槽位终态、替换记录、提交状态和远程记录，不能只看批次汇总。
- **流式补位与固定池槽位**：并发为 N 时，每个固定槽位独立推进；任一槽位的任务明确未通过（含安全策略 403、鉴权、超时、基线/回归失败、远程明确未通过）立即触发该槽位自动换库，替换任务追加到同一清单并用 `--only` 在同轮补跑，正常完成不换库。远程待核 `ambiguous`、`pending`、接口超时 `error` 保持原任务，不触发换库。当前 16 个槽位明确未通过达到 4 个（25%）时暂停下一轮并停止当轮批量换库。每个任务直接指向原项目持久目录，不能为同仓再建副本；默认唯一库模式下，同一 `repoKey` 一旦被台账占用，后续不同 `taskId` 或跨轮任务都不能再执行，用户明确指定的固定库池则按上一条固定池规则复用；被替换的旧库退出固定池且不可重新加入。失败原任务保留原工作区现场供审计，不再对已明确失败任务使用 `--retry-failed` 原地重试。
- **优雅停止**：多轮编排器监听 `$campaign/stop.request`（或 `PIRTEN_QUALITY_STOP_FILE` 指定的文件）并处理 `SIGINT`/`SIGTERM`；收到停止请求后立即把停止信号写入 `<roundDir>/task-runner.stop`，同时给 `task-runner` 传 `--stop-file <roundDir>/task-runner.stop`。`task-runner` 在每次从待执行队列取任务前检查该文件：停止派发新任务，已经启动的任务继续走完首轮、复核、验收、质量续审、远程结算和适用自动提交的完整流程；不启动新轮次、不发起新的自动换库补位。编排器在启动初始批和替换批次前都先检查停止请求，并在收到请求后约 250ms 内传播停止文件；等待 `task-runner` 中所有活跃任务结束后再收尾，把 `progress`/`round.json`/`state.json`/live 的 `status` 记为 `stopped_gracefully`，live 等待期间先记 `stopping`。`progress`、`round.json`、`state.json.orchestrator` 与 live 记录 `stopReason`、`stopDecision`、`summary.startedTaskCount`、`notStartedTaskCount` 和 `notStartedTaskIds`（无活动轮次时至少更新 `progress` 与 live）；`task-runner` 返回值与报告同样记录 `stopped_gracefully`、`stopReason`、`startedTaskCount`、`notStartedTaskCount`、`notStartedTaskIds`。未启动任务保持 `pending`，不标失败、不计入换库或 25% 阈值。`stop.request` 被消费后归档为 `stop.request.consumed-*.json`。协调者不得用 `Stop-Process`/`taskkill` 直接杀编排器或子会话，也不要向整个控制台进程组广播 Ctrl+C；直接运行 `task-runner` 时也传 `--stop-file` 或只向编排器/`task-runner` 进程定向发送 `SIGINT`/`SIGTERM`，并等待活跃任务完成全流程。停止后若用户要求继续，重新启动下一轮时先移除或归档旧停止文件，避免新进程立即停止。
- **质量模式差异**：固定池远程明确未通过、远端待核与自动换库的远程规则只适用于 `strict`；`lenient` 完全不查询远程质量接口，仅以本地 1.5 倍门槛决定任务质量是否通过，也不产生远端 `pending` / `ambiguous` / `error`。
- 工程任务用 `engineering`。协调者只确认仓库元数据、许可、提交、原项目目录干净、预览中的 `followUp=true` 与 `verify=true`，并把已有验收命令传给编排器；不要亲自安装依赖、运行仓库测试或验证实现。依赖或基线未就绪时，先交给前置准备会话或从本轮移除。GitHub 直接执行仓库命令需显式指定 `--allow-github-verify-cmd`。只读审查改用 `--preset audit`，验收命令默认关闭。
- 基线、回归检查和最终复验由编排器按清单自动执行；源码定位、回归测试编写和实现修复由独立 Codex 会话承担。协调者只从编排器状态中核对 `baseline=0`、`regression>0`、`verified=0`。构建或环境错误不能算缺陷复现；会话没有可复现的真实问题就应正常停止，不要求强行产出补丁。
- 需要实跑时执行 `node scripts/task-runner.mjs @runArgs --apply`。各命令在同一个 PowerShell 会话执行，跨终端要恢复变量。启动后持续监控，直到所有已创建任务都到达终态（完成或失败）；完成或失败都读取 `report.md`、`state.json`、`$repoLedger` 并运行 `recheck.mjs`。任务完成后立即继续使用同一队列补位，不另起进程。上面的 `$runArgs` 已显式传入 `--commit-changes`、`--repo-ledger` 和 `--github-quality-time-budget-ms`，预算从单个任务启动计算，搜索、准备耗时另外报告。轮次不足会先在同会话自动续审（受 `--github-max-continuations` 限制）并重新验收，达到上限仍不足才保留 WARN/失败告警；续审记录在 `state.json` 的 `qualityContinuations`，验收时核对轮次增长和当前模式质量门。`strict` 下 Pirten 远程匹配歧义或接口超时保持 `commitStatus=deferred`，不把已完成会话改写为失败，最终以远程 `verdict=pass` 为准；`lenient` 不调用远程接口，最终以本地 1.5 倍门槛为准。

- **pending 细分（`strict`）**：无 `reasonCode` 的 `pending` 按待核告警处理；`pending/short_trajectory` 进入同会话续审，达到续审上限仍不足时按明确未通过处理；带 `few_user_turns` 等不可通过续审修复原因码的 `pending` 直接按明确未通过处理。

## 监控与分发层处理

- 只处理编排层问题：等待任务收尾、核对进程与状态、对编排器记录的失败按需重试、核对远程结算。不要在等待期间进入目标仓库改代码或补测试。
- 用户要求停止当前轮时，写入 `$campaign/stop.request`（JSON 含 `reason`、`requestedAt`）或只向编排器发送 `SIGINT`/`SIGTERM`；停止请求只阻止后续派发、补位和下一轮，已启动任务必须继续到终态并走完质量门与提交，不能提前杀进程。收到请求后等待全部活跃任务结束，再读取终态和 `recheck.mjs`，核对 `status=stopped_gracefully`、`stopReason`、`stopDecision`、`summary.startedTaskCount` 与 `notStartedTaskIds`，汇报已完成、失败和未启动数量。
- 单个任务的 401/403、安全策略 403、429、超时、工具错误或 `strict` 下远程明确未通过只记在该任务和对应槽位上，不触发跨任务熔断；429 由当前任务独立退避重试，仍失败则自动换库。除达到一轮 25% 暂停阈值外，单个任务失败只让该槽位换库，不影响其他任务继续到终态。`strict` 下远程 `ambiguous`/`pending`/接口超时 `error` 按待核告警记录，不触发跨任务熔断，也不触发换库；`lenient` 不检查远程，不因远端待核暂停。超时、执行中断、工具配对失败或环境错误先看 `state.json` 的 `stage` 和 `error`；按最新规则它们仍计入该任务未通过并自动换库，不得把未通过伪装成通过。
- 已明确失败的任务不原地重试，由编排器自动换库；只有 `commitStatus=deferred` 不是失败，用相同清单、原状态、原台账、原 `--verify-session` 与原模型重跑即可；不要换 `taskId`、不要换库、不要清掉台账后重跑同仓。若用户明确要求对某个失败任务做原地重试，才用原状态加 `--only $taskId --retry-failed --apply` 执行一次，并在状态与报告中注明人工例外。
- `strict` 下 `remoteQuality.status=ambiguous` 是收尾时间窗内匹配到多条远程记录，质量接口超时则是 `status=error`，两者都不是 Pirten 判定未通过。用一次 `pirten-quality.mjs --json` 返回的 `records` 列表按收尾时间核对全部任务，禁止逐条调用 `--session`；确认前保留待核状态并单列，不覆盖会话完成结果，也不计入通过数。`strict` 远程结算未完成时不以本地通过替代；`lenient` 不调用远程接口，以本地 1.5 倍门槛的 `qualityPassed` 为准。
- 会话或其工具报告目标仓库缺陷、修复方向或验证细节时，协调者不得直接改写；需要返工时只能通过编排器重新分发或续跑会话。

## 最终验收复审

所有任务到达终态后，按只读方式完成验收复审；发现不合格项只记录或重新分发，不自行开发修复。

1. 读取 `report.md`、`state.json` 与 `$repoLedger`，运行 `node "$skillDir/scripts/recheck.mjs" --state "$round/state.json"`；确认没有 `running`，列出每个任务的 `qualityMode`、`local`、`pirten`、`remote`、`baseline`、`regression`、`verified`、`commitStatus`、`commitBefore`/`commitAfter`、`timeout`、`retries` 与 `reasons`，并核对汇总 `quality` / `qualityPassed`。按 `state.orchestrator.libraryIds` 核对当前 16 个槽位，按 `replacements` 核对每条失败任务到替换任务的映射；历史失败任务保留供审计，不当作当前槽位通过，也不重复计为当前槽位失败。
2. 仅 `strict` 任务需要调用一次 `node scripts/pirten-quality.mjs --json` 获取当前 `summary` 与 `records` 列表，将每个 Pirten 任务的最终 `task_complete` 时间（`state.json` 的 `quality.finishedAt` 或 `recheck` 的 `sessionFinishedAt`）与 `records[].recorded_at` 按前后 2 秒唯一匹配，再核对记录未撤回且 `verdict=pass`。不要为每个任务循环调用 `--session`；仅当某条列表记录无法唯一对应、需专项排障单个会话时，临时调用 `node scripts/pirten-quality.mjs --session $sessionId --wait-ms 60000`。`ambiguous`、超时 `error`、`pending`、`skipped` 或名单中查不到记录都单列待核，不把本地通过说成远程通过；`lenient` 任务跳过本步，直接核对本地 1.5 倍门槛的通过结果。
3. 做只读内容复核：对照每个任务的 `commitBefore` 与 `commitAfter`，确认 `commitStatus=committed` 的本地提交确实落在原项目、工作区干净且只包含预期修复；`deferred` 或 `failed` 不得声称已提交。抽查完成消息、关键工具结果、引用的源码行和测试断言。解析成功与业务判断分开看；核对边界值、相邻值、反例、旧缺陷失败原因和回归测试是否保留。标明哪些是实际运行结果、哪些只是静态推断。不要编辑仓库、重写测试或亲手跑仓库验收命令。
4. 汇总结论给用户：样本数、已完成/失败/重试/待结算数量、已提交/暂缓/无变更数量、主要失败原因、`local`、`pirten` 与当前模式的 `quality` 通过情况，以及无法核实的缺口。同时分别报告当前 16 个固定槽位（`orchestrator.summary.activeDone` / `activeFailed` / `conclusiveFailureCount`）与历史替换记录（`libraryReplacementCount`、`replacements`、`replacementErrors`、`replacementLimitReached`）；`recheck` 包含全部历史任务行，其分母不能直接当作当前固定池通过率。`local` 是当前本地复查通过数/已结束任务；`pirten` 只计状态中仍匹配的 `pass/(pass+fail)`；`quality` 按当前模式 `qualityPassed` 统计（`strict` 要求远程 `pass`，`lenient` 要求本地 1.5 倍门槛）；`remoteCounts` 单独统计 `pass`/`fail`/`ambiguous`/`pending`/`missing`/`stale`/`retracted`/`skipped`/`error`/`unknown`，其中 `ambiguous` 与超时 `error` 是告警待核，不并入 Pirten 明确失败；`within5m` 是首次尝试五分钟内完成且通过当前模式质量门的任务/已结束任务。分母为空报「暂无数据」。

### 复核项

- 用 `failedByStage` 定位失败最多的阶段，结合 `timeout`、`failedShellCalls`、`reasons` 和 `remote` 判断原因；旧清单默认每阶段 120 秒且频繁提前超时时，可加 `--timeout-ms 300000` 放宽单阶段上限（总预算仍由 `--github-quality-time-budget-ms` 控制）。
- 复核时只读完成消息、相关工具结果、引用源码和测试断言，不修改文件或运行仓库测试。核对路径行号、触发条件、断言是否真的命中原例，以及续审是否带来新证据。
- 若唯一缺口是单轮用户消息且有实质性待核问题，且用户要求续审，用 `node scripts/quality-repair.mjs --session $sessionId --prompt $question --effort low` 先核对候选，再带 `--apply` 执行一次；`partial` 先复查已写入轮次，避免重复发送。这是返工分发，不是协调者亲自补写会话内容。
