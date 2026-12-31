# OSS Autopilot 深入参考（按需查阅）

本文件收录 `SKILL.md` 之外的 `track` 产物规范、长尾规则、手工回退路径与完整状态规范。日常单仓 Issue 攻关或多仓 S 档提质直接按 [`SKILL.md`](./SKILL.md) 执行即可。

---

## 0. 单仓深度 `track` 目录布局与状态字段

- **默认目录**：`~/pirten-quality-campaigns/track-<owner>-<repo>/`
  - `mirror/`：上游主镜像（每轮 `git fetch origin --prune`）
  - `worktrees/issue-<N>/`：每个 Issue 独占的 `git worktree` 与 `fix/issue-<N>-<slug>` 分支（PR 合并/关闭后自动清理）
  - `runs/issue-<N>/`：持久化任务目录（`tasks.json` / `state.json` / `report.md` / `isolated-codex-home/`），超时后原地 `--retry-failed` 续跑
  - `pr-drafts/`：降级本地模式下的 `.patch` 与 PR 说明 `.md`
  - `repo-profile.json`：Monorepo 子包列表、工具链探测与 `CONTRIBUTING.md` / `AGENTS.md` / CI 检查画像
  - `issue-queue.json`：翻页分诊与评分后的候选队列及跳过原因统计
  - `issue-ledger.json`：跨轮 Issue 与 PR 生命周期台账（含 `pr_created`、`local_patch_bundle`、`timeout_resumable`、`already_fixed`、`not_reproducible`、`needs_info`、`skipped_manual`、`fix_failed`、`timeout_exhausted`）
  - `tracker-state.json`：实时状态与 `activeIssues` 阶段心跳（`baseline` → `turn1_repro` → `regression_check` → `turn2_fix` → `self_correction_N` → `submit_pr` / `write_patch_bundle` → `done`）
  - `SUMMARY.md`：每轮及 `skip/retry/stop` 后自动刷新的可读 Markdown 战报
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

1. **原生轻量隔离（`--isolation host`，推荐 8–48 并发日常批次）**：
   - 单任务启动 ~0.1s，零 VM 内存上限与跨系统 I/O 衰减，完整扛住 32–48 并发。
   - 自动生成最小匿名 `CODEX_HOME`（仅含 Magpie 网关地址与模型目录、关闭 `web_search`、零个人 `AGENTS.md`/MCP/插件/hooks），深度清洗宿主凭据环境变量，使用匿名 Git 身份，并拒绝挂载 `$HOME`、根目录、敏感配置目录或含 `.env`/私钥的目录。
2. **容器 OS 隔离（`--isolation container`，按需用于 1–4 并发陌生/高风险第三方仓库）**：
   - 仅挂载单个目标公开开源仓库（`/workspace`）与隔离 `CODEX_HOME`（`/home/sandbox/.codex`），非 root `sandbox` + `--cap-drop=ALL` + `--security-opt=no-new-privileges` + 内存/CPU/PID 限额，自动改写回环代理并保护 `NO_PROXY` 直连 Magpie `3425`。
   - **安装前必走授权门禁**：先跑 `node scripts/setup-sandbox.mjs --check`，若 `fullyReady=false`，先向用户列出缺失项、命令、磁盘占用（~1.2GB）与是否需要管理员权限，获得明确授权后再跑 `node scripts/setup-sandbox.mjs --authorized`（或给编排器传 `--auto-install-sandbox`）。

---

## 2. 质量门模式与 `pending` 细分

- **`strict`（默认）**：
  - 仅远程质量接口 `applicable=true` 且 `status/verdict=pass`（未撤回）算通过；`skipped`/`missing` 不算通过。
  - **待核告警（不触发换库、暂缓提交 `commitStatus=deferred`）**：`ambiguous`（收尾前后 2 秒匹配多条远端记录）、无 `reasonCode` 的 `pending`、接口超时/429 的 `error`。编排器会自动用 `--retry-unresolved` 复检原会话；达到 `maxUnresolvedRetries` 时进入 `paused_remote_quality_unresolved`。
  - **`pending` 细分**：`pending/short_trajectory` 进入同会话续审（受 `maxContinuations` 限制），达上限仍不足按明确未通过处理；带 `few_user_turns` 等不可通过续审修复原因码的 `pending` 直接按明确未通过处理并触发换库。
- **`lenient`**：
  - 不调用远程质量接口或远程账号探针、不要求浏览器 Profile。
  - 本地门槛统一 `ceil(基础门槛 × 1.5)`：带复核用户/有效用户 `2 → 3`、无复核 `1 → 2`、助手下限 `15 → 23`、工具调用 `1 → 2`，助手 `100` 上限不变。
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

## 4. 历史单轮会话排查与补救（`quality-repair.mjs`）

- 排查最近 24 小时本地风险单轮会话（只读干跑）：
  ```powershell
  node scripts/quality-repair.mjs --scan-local --client codex --since-hours 24 --min-assistants 15 --max-assistants 99 --limit 1
  ```
- 若某会话唯一缺口是单轮用户消息且有实质性待核问题、且用户明确要求续审：
  ```powershell
  node scripts/quality-repair.mjs --session $sessionId --prompt "$question" --effort low
  node scripts/quality-repair.mjs --session $sessionId --prompt "$question" --effort low --apply
  ```
  不得用伪造工具调用或假输出刷轮次；`partial` 先复查已写入轮次避免重复发送。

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
node scripts/task-runner.mjs --tasks "$round/tasks.json" --state "$round/state.json" --report "$round/report.md" --repo-ledger "$repoLedger" --isolation host --codex-home "$isolatedCodexHome" --tier s-tier --commit-changes --verify-session --concurrency 16 --apply
```
