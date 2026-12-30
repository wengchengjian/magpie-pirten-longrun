---
name: pirten-quality
description: 针对单个 Pirten 账号或全账号执行 S 档质量提升编排（自动分发复杂多文件 GitHub 真实工程任务、自主纠偏闭环、最高 48 并发），并完成零 Token 监控、优雅停止与只读验收复审。用户要求「提升某账号质量」「全账号刷/提质量」「跑 S 档质量编排」「查 Pirten 质量/复审批次」时立即使用；不用于协调者亲自改目标仓库代码或跑目标仓库测试。
---

# Pirten 质量提升编排（1 条命令极速开工手册）

> 在 `magpie-pirten-longrun` 根目录执行。`$skillDir` 为本文件目录。传 `--account <key>` 或 `--all-accounts` 时自动推导持久目录 `~/pirten-quality-campaigns/acct-<key>`（或 `all-accounts`）、共享持久化选型池 `~/pirten-quality-campaigns/repo-catalog.json`、S 档工程任务（6 类非模板原型 × 8 切入维度）、`--isolation host`、`concurrency=32`（自动按远端上限钳制）、本地校验提交（绝不 `git push`）与四层宽松许可拦截（禁 GPL/AGPL/LGPL）。

## 1. 5 秒选轨即干

| 目标 | 立即执行（精简输出省 Token） | 完成判据 |
| :--- | :--- | :--- |
| **A. 单账号提质** | `plan --account <key> --json --compact` → `supervise --account <key> --browser-creds` | `plan ok=true` → `watch --until-done` 终态 → 验收汇报 |
| **B. 全账号提质** | `--map-accounts` 核对独立网关 key → `plan --all-accounts --gateway-keys-dir <dir> --json --compact` → `supervise` | 1:1 隔离校验通过 → 终态 → 验收汇报 |
| **C. 只查质量 / 复审** | 1 次 `pirten-quality.mjs --json` + `recheck.mjs` | 汇总通过率、失败归因与待核项，零写入 |
| **D. Issue Farming（解 Issue + Draft PR）** | `plan --account <key> --preset issue --submit-pr --json --compact` → `supervise --account <key> --preset issue --submit-pr --browser-creds` | 复现失败 → 修复全绿 → 许可/秘钥/diff 闸门过 → 自动建 Draft PR（默认上限 3） |

---

## 2. 分支 A：单账号 S 档提质（零配置 2 步直启）

```powershell
$key = "182b"  # 替换为用户指定的账号 key 末位；不确定时先跑 node scripts/pirten-quality.mjs --map-accounts --json

# Step 1 · 零联网极简预检（自动推导 campaign 与共享 repo-catalog，省 75% 输出 token）
node scripts/quality-orchestrator.mjs plan --account "$key" --json --compact

# Step 2 · ok=true 后立即启动守护编排（未获浏览器凭据授权时去 --browser-creds 改 --auth-token-file <path>）
node scripts/quality-orchestrator.mjs supervise --account "$key" --browser-creds
```

- 按需覆写：高并发加 `--concurrency 48`；无远端接口加 `--quality-mode lenient`；需容器硬隔离（1–4 并发）加 `--isolation container`（先 `--check`，获授权再 `setup-sandbox.mjs --authorized`）。
- **Issue Farming（解开源 Issue + Draft PR）**：加 `--preset issue`（**不受常规 8 分钟总预算和 medium 思考限制**：默认**不限总时长** `qualityTimeBudgetMs=0`、单阶段 30m 超时、`effort=high`（可自由 `--effort xhigh/max/persistent`）、`maxSelfCorrections=5`、卡死预警 10m；优先复用 `repo-catalog.json` 已验证仓库的开放 Issue，自动拉取 Issue 评论与 Timeline 跨引用过滤已有 WIP/PR，自动跳过明确禁止 AI PR 的仓库，读取 `CONTRIBUTING.md`/PR 模板，支持 `--issue-repos` / `--issue-labels` / `--issue-search` 与 `--run-pre-pr-checks`）；默认仅本地分支提交并生成 `pr-drafts/*.md`，加 `--submit-pr` 后通过双阶段 TDD + 许可/秘钥/防弱化测试/调试残留/lockfile 闸门自动 fork 推分支建 **Draft PR**（`--max-prs 3`，每仓限 1 活跃 PR，`issue-ledger.json` 去重与失败切下一候选）。
- **PR 生命周期追踪**：`pr-status --account "$key" --json --compact` 查 CI/Review/合并状态；`pr-promote --account "$key" --apply` 仅将 CI 全绿无冲突的 Draft PR 升为 Ready；`pr-feedback --account "$key" --out feedback-tasks.json` 生成跟进修复清单并交 `task-runner --tasks ... --submit-pr --apply` 自动重推原分支并回帖；`pr-report --account "$key"` 输出合并率与 CI 通过率 ROI 报告。

---

## 3. 分支 B：全账号 S 档提质（严格 1:1 隔离）

```powershell
$keysDir = Join-Path $HOME "pirten-quality-campaigns\gateway-keys"  # 每账号独立 <key>.key

# Step 1 · 核对映射（缺 key 用 magpie gateway-key issue --accounts pirten-longrun/<account> 生成）
node scripts/pirten-quality.mjs --map-accounts --json

# Step 2 · 零联网极简预检 → 启动全账号守护编排
node scripts/quality-orchestrator.mjs plan --all-accounts --gateway-keys-dir "$keysDir" --json --compact
node scripts/quality-orchestrator.mjs supervise --all-accounts --gateway-keys-dir "$keysDir" --browser-creds
```

- 指定部分账号用 `--account k1,k2`；自定义清单用 `--accounts-file accounts.json`。

---

## 4. 分支 C：只读查质量 / 复审批次

```powershell
node scripts/pirten-quality.mjs --json --all-accounts  # 单账号改 --key 182b；禁逐条循环 --session
$env:CODEX_HOME = Join-Path $campaign "accounts\<shard>\isolated-codex-home"
node "$skillDir/scripts/recheck.mjs" --state "$round/state.json"
```

---

## 5. 零 Token 监控、自愈与优雅停止

- **零 Token 阻塞监控（推荐协调 AI 后台挂载）**：`node scripts/quality-orchestrator.mjs watch --account "$key" --until-done --compact`（仅在计数/状态/卡死变化时打印 1 行，终态或暂停自动退出，不刷屏、零轮询 token）。
- **单次精简快照**：`node scripts/quality-orchestrator.mjs status --account "$key" --json --compact`（含实时 `live`、近 50 次 `passRatePct`、`stalled` 卡死预警与 `nextAction`）。
- **中断自愈**：`turn1` 实时写盘 `sessionId` + `sessionClient`（支持 Codex / Claude / OpenCode / Pi），重启自动按 `cwd` 找回磁盘会话、优先续跑本轮/历史轮及多客户端低质量会话，收口后再开新一轮；`paused` 时修复外部条件后跑 `resume --account "$key"`。
- **优雅停止**：`node scripts/quality-orchestrator.mjs stop --account "$key" --reason "..."`（绝不用 `taskkill`/`Stop-Process` 强杀）。

---

## 6. 硬红线与验收判据

1. **绝不发验证性真实请求**到 `free.pirten.com`；验证编排只用单测、`plan` 和 mock。
2. **强制隔离与凭据授权**：始终 `host` 或 `container` 隔离；首次读浏览器登录态须获授权（完全访问模式免问）。
3. **协调者边界**：不亲自改目标仓库源码、写测试、装依赖或跑目标仓库测试。
4. **最终验收**：所有槽位到达终态 → 每轮跑 `recheck.mjs` → `strict` 调 1 次 `pirten-quality.mjs --json` 核对 `verdict=pass` → 汇报 `activeDone/Failed`、近 50 次 `rollingPassRatePct`（对标 S 档 ≥95%）、`sTierClosedLoops`、`selfCorrections`、`sessionsRecovered` 与未决项。

> 固定库池、`pending` 细分、25% 自适应熔断、`quality-repair` 独立用法与产物结构见 [`REFERENCE.md`](./REFERENCE.md)。
