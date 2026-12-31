---
name: oss-autopilot
description: 通用的开源仓库 Issue 自动攻关、PR 生命周期闭环与多仓工程质量编排技能。适用于：（1）针对任意 GitHub 开源仓库持续监控、分诊、在独立 worktree 中并发复现修复 Issue、自动提 Draft PR / 跟进 CI 与 Review 反馈，或对拒收外部 PR 的仓库自动降级产出本地 patch 与诊断报告；（2）查看/盯盘/控制 track 进度（status、零 Token watch、queue、skip、retry、stop、SUMMARY.md 战报）；（3）对单个或全部账号执行高置信度精选开源池 S 档质量提升编排、仓库拒绝列表管理与只读验收复审。用户说「持续监控并修复这个仓库的 issue」「自动修 GitHub issue 提 PR」「盯一下这个仓的 issue」「查/续跑/跳过 track 队列」「提升某账号质量」「全账号提质」「管理仓库拒绝列表」时立即使用；不用于协调者亲自手工改目标仓库代码或跑目标仓库测试。
---

# OSS Autopilot —— 开源仓 Issue 自动攻关与质量编排手册

> 在仓库根目录执行。`$skillDir` 为本文件所在目录（`skills/oss-autopilot`）。所有运行态均落盘至持久目录（`~/pirten-quality-campaigns/track-<owner>-<repo>` 或 `acct-<key>`），默认启用宿主轻量隔离（`--isolation host`）、四层许可拦截与全局仓库拒绝列表（`~/pirten-quality-campaigns/repo-denylist.json`）。

## 1. 5 秒选轨即干

| 场景 | 首选入口（精简输出省 Token） | 完成判据 |
| :--- | :--- | :--- |
| **A. 单仓深度 Issue 攻关（通用首选）** | `track <repo> --plan --json --compact` → 体检卡片 → `track <repo> [--once]` → `track watch <repo> --until-done --compact` | 体检通过 → 独立 worktree TDD 修复 → Draft PR 或本地 `.patch` → 读 `SUMMARY.md` 汇报 |
| **B. 队列控制与战报查看** | `track status/queue/skip/retry/stop/summary <repo>` | 实时阶段心跳、手工跳过/重排、零 Token 盯盘、优雅停机 |
| **C. 单账号 S 档多仓提质** | `plan --account <key> --json --compact` → `supervise --account <key> --browser-creds` | `plan ok=true` → `watch --until-done --compact` → 验收汇报 |
| **D. 全账号 S 档提质（1:1 隔离）** | `--map-accounts` 核对独立网关 key → `plan --all-accounts --gateway-keys-dir <dir> --json --compact` → `supervise` | 1:1 隔离校验通过 → 终态 → 验收汇报 |
| **E. 只查质量 / 复审 / 拒绝列表** | `pirten-quality.mjs --json` + `recheck.mjs` / `denylist list` | 汇总通过率、失败归因或拒绝列表，零写入 |

---

## 2. 轨道 A：单仓深度 Issue Tracker（「一句话开工」标准体验）

当用户给出一个 GitHub 仓库（URL 或 `owner/repo`），例如「帮我持续监控并修复 `https://github.com/owner/repo` 的 issue」，**严格按以下 4 步交互，绝不把原始长参数抛给用户**：

### Step 1 · 30 秒仓库体检（必跑，零改码、零外推）

```powershell
node scripts/quality-orchestrator.mjs track "<owner/repo|url>" --plan --json --compact
```

向用户输出一张 **5 行精简体检卡片**：
1. **协议与许可**：SPDX 协议（若返回 `status=license_blocked` 且为 copyleft 如 AGPL/GPL，先明确询问用户是否授权 `--allow-copyleft`，未获确认绝不强行放行；缺失/不明协议拒绝运行）。
2. **交付模式**：`pr`（自动 fork + 推分支 + 建 Draft PR，活跃上限默认 3）或 `local_patch`（仓库声明拒收外部 PR / 禁 AI PR 时已自动降级为本地 `.patch` + PR 草稿）。
3. **子包与工具链**：列出本机就绪（`ready=true`）与缺失工具链的子包及验证命令；若为多语言 Monorepo，默认仅调度工具链就绪子包，或提示可用 `--subsystem <dir>` 聚焦。
4. **Top 候选 Issue（最多 5 条）**：编号、评分、目标子包与标题（若有 ⏳ `resuming=true` 项高亮提示优先续跑）+ 一句话跳过原因分布（如硬件类/非 Bug/已有 PR）。
5. **策略确认门**：仅在命中 **copyleft 需放行**、**降级 `local_patch`**、或 **用户未指定模型/账号且存在多账号歧义** 时简短确认一句；其余清晰场景直接进入 Step 2。

### Step 2 · 启动深度修复（单轮验证或持续守护）

```powershell
# 单轮试跑（处理当前配额内最高分 Issue 后退出；适合首次验证或精确指定 --issues 42,58）
node scripts/quality-orchestrator.mjs track "<owner/repo>" --once [--account "<key>"] [--model "<ref>"] [--issues 42,58] [--subsystem sdk] [--allow-copyleft] [--auto-promote]

# 持续守护（每 5 分钟同步一次新 Issue、巡检已有 PR 的 CI/Review 反馈并自动跟进修复）
node scripts/quality-orchestrator.mjs track "<owner/repo>" [--account "<key>"] [--concurrency 2] [--max-active-prs 3] [--auto-promote]
```

- **模型无关与会话门自动适配**：传 Pirten 模型时自动启用 `--verify-session` 质量门；传 DeepSeek / Claude / 其他非 Pirten 模型时自动切 `--no-verify-session`，不会误拦正常 PR 提交。
- **超时自动续跑（绝不误判 `fix_failed`）**：单阶段默认 30 分钟超时，超时记录为 `timeout_resumable` 并保留原 `worktree` 与 `runs/issue-<N>/` 会话状态，下一轮自动以 +200 最高分携带 `--retry-failed` 原地续跑（默认最多 3 次）。
- **诚实分诊**：源码证实已修复 / 无法复现 / 信息不足时，输出 `[ISSUE_TRIAGE: already_fixed | not_reproducible | needs_info]` 记账并记录源码依据，绝不硬凑假补丁。

### Step 3 · 零 Token 盯盘与实时干预

```powershell
# 零 Token 阻塞盯盘（仅在阶段变化、PR 产出、超时或终态时输出 1 行，适合后台挂载）
node scripts/quality-orchestrator.mjs track watch "<owner/repo>" --until-done --compact

# 随时查看实时阶段心跳（baseline → turn1_repro → regression_check → turn2_fix → self_correction → submit_pr）
node scripts/quality-orchestrator.mjs track status "<owner/repo>" --json --compact

# 查看候选队列 / 人工跳过某 Issue / 把失败或跳过项重新排回队首续跑 / 优雅停机
node scripts/quality-orchestrator.mjs track queue "<owner/repo>"
node scripts/quality-orchestrator.mjs track skip "<owner/repo>" 42,58 --reason "out of scope"
node scripts/quality-orchestrator.mjs track retry "<owner/repo>" 35
node scripts/quality-orchestrator.mjs track stop "<owner/repo>" --reason "user requested stop"
```

### Step 4 · 战报交付

每轮自动生成/刷新 `<campaign>/SUMMARY.md`（也可用 `track summary "<owner/repo>"` 立即查看）。向用户汇报时直接提炼战报中的：
- **已提交 PR 链接**（Draft/Ready 与 CI 状态）；
- **本地 Patch 产物**（降级模式附上 `git apply` 命令与草稿路径）；
- **⏳ 超时待续跑项**（已试次数与一键续跑命令）；
- **🔍 分诊结论**（`already_fixed` / `not_reproducible` / `needs_info` 的源码依据，可直接回复原 Issue）。

---

## 3. 轨道 C & D：单账号 / 全账号多仓 S 档质量编排

```powershell
$key = "182b"  # 不确定时先跑 node scripts/pirten-quality.mjs --map-accounts --json

# 单账号（默认高置信度固定精选开源池 curated-pool，自动拦截/拉黑未授权或安全策略仓库）
node scripts/quality-orchestrator.mjs plan --account "$key" --json --compact
node scripts/quality-orchestrator.mjs supervise --account "$key" --browser-creds

# 全账号严格 1:1 隔离（每账号独立 gateway key）
$keysDir = Join-Path $HOME "pirten-quality-campaigns\gateway-keys"
node scripts/pirten-quality.mjs --map-accounts --json
node scripts/quality-orchestrator.mjs plan --all-accounts --gateway-keys-dir "$keysDir" --json --compact
node scripts/quality-orchestrator.mjs supervise --all-accounts --gateway-keys-dir "$keysDir" --browser-creds
```

- **仓库来源控制**：默认 `curated-pool`（60 个精选宽松许可非 Rust 仓）；指定白名单用 `--repos a/b,c/d` 或 `--repos-file repos.txt`；同仓多视角复用加 `--reuse-repos`；动态 GitHub 搜索需显式 `--github-search`。
- **全局仓库拒绝列表**：`denylist list` / `denylist add owner/repo --category authorization --reason "..."` / `denylist remove owner/repo` / `denylist clear`。运行期命中许可、授权或安全策略拦截会自动记入拒绝列表并归类为 `repo_denied`（不误停账号）。
- **多仓 Issue Farming**：加 `--preset issue --submit-pr`（不限总时长、单阶段 30m、`effort=high`）；配套 `pr-status` / `pr-promote --apply` / `pr-feedback` / `pr-report`。
- **零 Token 监控与优雅停止**：`watch --account "$key" --until-done --compact`、`status --account "$key" --json --compact`、`stop --account "$key" --reason "..."`（绝不用 `taskkill`/`Stop-Process` 强杀）、暂停恢复 `resume --account "$key"`。

---

## 4. 轨道 E：只读查质量与复审批次

```powershell
node scripts/pirten-quality.mjs --json --all-accounts  # 单账号改 --key 182b；禁逐条循环 --session
$env:CODEX_HOME = Join-Path $campaign "accounts\<shard>\isolated-codex-home"
node "$skillDir/scripts/recheck.mjs" --state "$round/state.json"
```

---

## 5. 硬红线

1. **绝不发验证性真实请求**到 `free.pirten.com`；验证编排只用单测、`plan` 和 mock。
2. **协调者边界**：不亲自手工改目标仓库源码、写测试、装依赖或跑目标仓库测试，全部通过编排器在隔离环境中执行。
3. **强制隔离与许可敬畏**：始终使用 `host` 或 `container` 隔离；copyleft 仓库必须获用户明确授权才传 `--allow-copyleft`；首次读浏览器登录态须获授权（完全访问模式免问）。
4. **优雅停止**：一律使用 `track stop` 或 `stop` 写停机标记，绝不强杀正在写代码/提 PR 的子进程。

> 两档隔离细节、双质量门与 `pending` 细分、多仓自动换库、`track` 状态产物规范与 `quality-repair` 独立用法见 [`REFERENCE.md`](./REFERENCE.md)。
