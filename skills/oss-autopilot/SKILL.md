---
name: oss-autopilot
description: 通用的开源仓库 Issue 自动攻关、PR 生命周期闭环、固定长寿命多 Worker 无人值守复杂工程与 S 档质量编排技能。适用于：（1）一句话启动快速体验、沙箱模拟演示，或用固定长寿命 Worker 池对本地仓/GitHub 仓/SWE 数据集持续无人值守完成复杂多文件研发目标（discover/quickstart/init/enqueue/assign/wait/inspect/reply/complete/memory）；（2）针对任意 GitHub 开源仓库持续监控、分诊、在独立 worktree 中并发复现修复 Issue、自动提 Draft PR / 跟进 CI 与 Review 反馈，或对拒收外部 PR 的仓库自动降级产出本地 patch 与诊断报告；（3）查看/盯盘/控制 track 与 mission 进度；（4）对单个或全部账号执行精选开源池 S 档质量提升编排、仓库拒绝列表管理、只读验收复审与 pending 空闲会话修复。用户说「快速体验一下」「模拟跑一遍」「帮我冲 S 档」「用固定 worker 跑这个仓库」「无人值守刷复杂任务」「帮我找复杂开源任务跑起来」「自动修 GitHub issue 提 PR」「盯一下这个仓的 issue」「找判定中会话」「修复这条低质量对话」「提升某账号质量」「全账号提质」时立即使用；不用于协调者代写目标仓库源码或测试，但派工前的依赖安装、构建、基线验证与运行环境固化必须先完成。
---

# OSS Autopilot —— 开源仓 Issue 自动攻关与质量编排手册

> 在仓库根目录执行。`$skillDir` 为本文件所在目录（`skills/oss-autopilot`）。所有运行态均落盘至持久目录（`~/pirten-quality-campaigns/mission-<slug>`、`track-<owner>-<repo>` 或 `acct-<key>`），Worker 默认在容器沙箱（`--isolation container`）中执行，只能访问自己的工作目录与隔离 `CODEX_HOME`，并禁止公网（仅经模型代理侧车访问本地运行时/网关；`track`/`mission` 拒绝回退宿主）；另有四层许可拦截、派前复杂度准入门禁与全局仓库拒绝列表（`~/pirten-quality-campaigns/repo-denylist.json`）。

## 0. 一句话直达（用户只需说一句人话，主会话自动接管）

用户不需要粘贴长提示词——收到下方任意一句话时，主会话直接进入 **Principal Lead 主动模式** 立即执行，不要反问配置细节（仅遇 copyleft 授权 / 多账号歧义 / 降级确认时询问）：

| 用户说的一句话 | 主会话立刻自动执行的动作 |
| :--- | :--- |
| 「**快速体验一下** / **模拟跑一遍看看**」 | 直接跑 `mission quickstart --simulate`（3 秒零消耗演示完整 S 档闭环并汇报结果） |
| 「**帮我用固定 worker 跑一下这个仓库（冲 S 档）**」 | 跑 `mission quickstart . --workers 2` 自动挖热点 + 立项 + 入队 → 直接起草自然 Turn 1 走 `assign --async` → `wait` → `inspect`/`reply` → `complete` 闭环 |
| 「**帮我跑 `owner/repo` 的复杂 issue，冲 S 档**」 | 跑 `mission quickstart "<owner/repo>" --workers 2`（或 `track brief`）→ 自动筛选高复杂度多文件 Issue → 固定 Worker 并发攻关与真审纠偏 |
| 「**去网上找几个 Go/TS 复杂开源任务，无人值守跑起来**」 | 先跑 `mission discover --source github --language <lang>` 挑出 Top 仓库与高复杂度聚类工作流 → `mission quickstart <topRepo>` 启动固定 Worker 池 |
| 「**把这个 SWE 数据集里的复杂题跑起来**」 | 跑 `mission quickstart "<dataset.jsonl>" --workers 2` 自动过滤多文件高难任务（绝不泄露标准答案补丁）→ 精准锚定 `baseCommit` 开跑 |

## 1. 5 秒选轨即干

| 场景 | 首选入口（精简输出省 Token） | 完成判据 |
| :--- | :--- | :--- |
| **M. 无人值守复杂目标多轮攻关（固定长寿命 Worker 池）** | `mission init <repo> --goal "..." --workers 2` → `mission enqueue` → `mission assign --async` → `mission wait` → `inspect`/`reply` → `mission complete` | 固定 2～N 个长寿命 Worker 跨任务持续复用同一会话与热 worktree（每任务独立干净分支，≥65 轮自动退役轮换），根治短会话 → `MISSION-SUMMARY.md` |
| **A. 单仓 S 档 Leader 驱动多 Worker 攻关（Issue 首选）** | `track <repo> --plan` → `track brief` → `track send` → `track inspect`/`reply`（多轮真审）→ `track finalize` / `triage` | 复杂多文件改动 + 独立定位/实施/验证/纠偏 + 零模板重复 + Draft PR/patch → `SUMMARY.md` |
| **A2. 单仓无人值守守护（后台回退）** | `track <repo> [--once]` → `track watch <repo> --until-done --compact` | 无人值守自动轮询、续跑与 PR 跟进 → 读 `SUMMARY.md` 汇报 |
| **B. 队列控制与战报查看** | `track status/queue/skip/retry/stop/summary <repo>` | 实时阶段心跳、手工跳过/重排、零 Token 盯盘、优雅停机 |
| **C. 单账号 S 档多仓提质** | `plan --account <key> --json --compact` → `supervise --account <key> --browser-creds` | `plan ok=true` → `watch --until-done --compact` → 验收汇报 |
| **D. 全账号 S 档提质（1:1 隔离）** | `--map-accounts` 核对独立网关 key → `plan --all-accounts --gateway-keys-dir <dir> --json --compact` → `supervise` | 1:1 隔离校验通过 → 终态 → 验收汇报 |
| **E. 只查质量 / 复审 / 拒绝列表** | `pirten-quality.mjs --json` + `recheck.mjs` / `denylist list` | 汇总通过率、失败归因或拒绝列表，零写入 |
| **F. 找 pending / 截图反查 / 修复单条对话** | 先按账号取快照 → 核对卡片和空闲原会话 → 按需续接一次真实任务 → 同账号复查，见 [参考第 4 节](./REFERENCE.md#pending) | 给出账号、卡片状态、会话匹配证据和续接前后变化，歧义时保留候选 |

---

## 2. 轨道 A：单仓 S 档 Leader ↔ 多 Worker 交互式攻关（默认首选）

> **核心理念（对标 S 档：≥95% 通过率 · 复杂多文件工程，独立定位、实施、验证和纠偏）**：
> 由**当前主会话（用户任选的模型，如 DeepSeek / Claude / Gemini）担任主动性极强的首席工程负责人（Principal Lead）**，并发驱动并实时监控 1~N 个隔离的 **`pirten-longrun/gpt-6.3-astra` Worker**（各自独占 `git worktree` 与干净单模型会话）。**彻底废弃固定模板首问与机械第二轮**，全程主动推进、实时盯盘、真审 `git diff` 并及时纠偏，不要中途停下问「要不要继续」。
> 完整可复制的独立主会话专家提示词见 [`LEADER-PROMPT.md`](./LEADER-PROMPT.md)（或运行 `node scripts/quality-orchestrator.mjs track leader-prompt [owner/repo]` 直接生成）。

当用户给出一个 GitHub 仓库（URL 或 `owner/repo`），按以下 **5 步主动闭环**连续推进：

### Step 1 · 30 秒体检 + 拉取 Issue 工程档案（零改码、零外推）

```powershell
node scripts/quality-orchestrator.mjs track "<owner/repo|url>" --plan --json --compact
node scripts/quality-orchestrator.mjs track brief "<owner/repo>" [--issues 42,58 | --limit 2] [--subsystem sdk] [--allow-copyleft] --json --compact
```

向用户输出 **5 行精简体检卡片**（协议与许可 / 交付模式 `pr` 或 `local_patch` / 工具链就绪子包 / Top 候选 Issue 与复杂度评级 / 仅命中 copyleft・降级・多账号歧义时确认一句）。

选单原则（守住 S 档、避开 B/C 档）：
- 优先选 `complexity.level=high/medium`、涉及跨文件状态/契约/并发/边界的真实工程问题，**主动跳过纯 typo / 文档 / 单行小修**（易落入 B 档）；
- 若返回 `sessionMode=resume_existing`，**必须沿原 `sessionId` 续接**，绝不针对同一 Issue 重开新会话。

**派前环境与账号前置硬门禁（零消耗前置）**：每个 Issue 的工作目录是独立克隆（`.git` 目录，不共享 campaign mirror 的 linked worktree；容器内只挂载为 `/workspace`，同时只挂载该 Worker 的隔离 `CODEX_HOME`）。`brief` 只给出仓库原生 `verifyCmd`，不再生成包装脚本或 `verifyScript`。按仓库 CI 先完成 submodule、依赖安装、构建并统一 Node/npm/ABI/`PATH`/兼容 preload；随后 `track send` 会在启动任何 Worker 前**自动**直接运行基线 `verifyCmd`，将 `baseCommit`、`verifyCmd` 与结果写入 `runs/issue-N/environment.json` 和 `<campaign>/ENVIRONMENT.md`。基线失败会以 `worker_environment_not_ready` 拒绝启动任何 Worker 并给出 setup 提示，修好环境后再 `send`。配置 `--api-key-file`、`--worker-api-key-file`、批量项 `apiKeyFile` 或 Worker 已保存 `runtimeBinding` 时，每个 `send` / `reply` 轮次前置都会重新读取该 Worker 的 key 文件、校验 key 末 4 位与账号绑定、启动独立运行时并记录无密钥 `runtimeBinding`；key 缺失、`worker_account_binding_mismatch` 或运行时启动失败时零 Worker 启动，下一轮改 key 文件立即生效，不再依赖 Magpie。提示词原样发送，不再追加任何执行契约；派发门禁会拦截 `forbidden_worker_instruction`、`open_ended_task` 与 `automation_trace_leak`（campaign 路径、`run-verify.cjs`、`brief.verifyCmd`/`brief.verifyScript`、`[quality-repair]`、旧契约标记等自动化内部痕迹不得出现在给 Worker 的提示词中）；约束靠自然任务描述、仓库规范与真实验证闭环实现。

独立运行时全工具链：`task-runner --api-key-file`（及 `quality-orchestrator run --api-key-file` / `--account <id> --api-key-file`、campaign `accounts.<id>.apiKeyFile`）直接走本地运行时；`quality-repair --codex-home <隔离 CODEX_HOME>` 自动发现上级 `runtime-state/` 与 `runtimeBinding`（含 `.task-runner-state.json`）中的 key 文件，在临时快照续跑；`split-worker-sessions --campaign` 与 `cache-metrics --campaign` 自动合并各 Worker 的 `runtime-state/`；`pirten-quality --key` 配合显式令牌或 `--quality-file` 不再要求 `accountProfiles` 映射。`strict` 质量门仍需质量接口登录态，不需要浏览器 Profile；只用本地验收时选 `lenient`。

### Step 2 · 首轮派发：为每个 Worker 现写独一无二的 Turn 1（支持 `--batch` 多 Worker 并发）

```powershell
# 单 Worker
node scripts/quality-orchestrator.mjs track send "<owner/repo>" 42 --prompt "<自然工程需求>" [--account "<key>"] [--model "<ref>"] --json --compact

# 多 Worker 并发（推荐：写临时 batch JSON，每个 Issue 独立 prompt，彼此隔离 worktree 并发跑）
# batch.json 格式：[{"issue": 42, "prompt": "..."}, {"issue": 58, "prompt": "..."}]
node scripts/quality-orchestrator.mjs track send "<owner/repo>" --batch "<batch.json>" --concurrency 2 [--account "<key>"] --json --compact
```

**Leader 起草 Turn 1 铁律**（工具内置反同质化门禁，违规会直接拒发）：
1. **零模板**：禁止套用固定开头/固定清单，结合 `brief` 给出的真实目录、文件、最近提交与 Issue 症状，用自然资深工程师口吻描述问题、复现线索与验证方式（直接要求运行 brief 的仓库原生 `verifyCmd`；提示词中不得出现 campaign 路径、包装脚本、`brief.verifyCmd` 等内部字段或 `[quality-repair]` / 契约标记，`automation_trace_leak` 会直接拒绝）；
2. **单一有限交付物（禁止开放式任务）**：每个 Turn 1 只允许 1 个明确缺陷或交付物、指定文件/符号范围、可执行验收与「完成即停止」条件；严禁「全面审查/审计/重构」「核对所有调用方/所有路径」「定位边界隐患」「修复发现的问题」「尽可能/继续审查」等无限扩题要求，`open_ended_task` 门禁会硬拒绝且不可用 `--allow-low-complexity` 绕过；
3. **让 Worker 独立定位**：给出清晰症状、限定文件/符号范围与验收标准，**不要**把行级补丁写死喂给 Worker，让 `gpt-6.3-astra` 在给定范围内追踪必要调用链、定位根因、实现修改并补齐回归测试；
4. **跨题去同质**：同一批次与历史任务之间禁止复用相似句式（内置 n-gram 相似度 ≥ 72% 拦截），按问题性质自然切换切入角度（TDD 先复现 / 根因排查+契约加固 / 跨模块一致性修复）。

### Step 3 · 实时盯盘 + 聚焦复核 + 及时纠偏（`inspect` → `reply`，首轮 + 最多 1 轮聚焦复核）

> 硬门禁：自动流程每个 Issue 最多 1 次 `reply`（第 3 轮直接拒绝）；`reply` 必须引用当前 diff 的文件/符号或 `verify.out` 的具体报错，`sTier.readyToFinalize=true` 时直接 `finalize`，不再续轮。

每轮 `send` / `reply` 返回各 Worker 的完整检查点；Worker 运行中或静默期也应主动零开销巡检实时状态：

```powershell
node scripts/quality-orchestrator.mjs track inspect "<owner/repo>" [42,58] --json --compact
```

长会话发生交接压缩/分页时，状态读取统一复用 `quality-repair` 的 `scanRollouts` lineage 聚合：累计全部 rollout 页的用户/助手轮次，不把续页误判为重复 rollout，子代理页不计入主会话；同时按 `runtime-state/sessions.json` 的 alias 节点拆分，输出 `maxAssistantTurnsPerNode` 与 `assistantTurnsByNode`。累计轮次用于展示和下限，单节点 100 上限只看 `maxAssistantTurnsPerNode`。

主动把控每个 Worker 的实时指标：`status` / `livePhase` / `elapsedSec` / `idleSec` / `stalled`、`diffExcerpt`、`verify`（真实测试输出）、`metrics`（`meaningfulUserTurns` / `assistantTurns` / `maxAssistantTurnsPerNode` / `toolCalls` / `hasClosedLoop`）、`sTier.gaps` 与 `next`，并按信号立即纠偏：
- **测试失败（`next=reply_fix_verify`）**：剖析真实报错栈与 diff 假定偏差，指出具体疑点让 Worker 自主修正重跑；
- **跑偏/越界/弱化测试**：一旦发现无关重构、动了 lockfile/测试配置或删弱断言，立刻在 `reply` 点名文件要求清理回滚并聚焦根因；
- **尚未改源码或只有单文件小改（`next=reply_implement_fix` / `reply_add_tests_or_multi_file`）**：只指定 1 个与当前 diff 直接相关的调用点或 1 条回归断言，写明文件/符号、验收与完成即停止，禁止要求排查所有调用方；
- **已改通但需评审加固（`next=reply_review_and_deepen`）**：首轮后最多追加 1 轮聚焦复核，只针对当前 diff/报错中的 1 个具体风险，**点名具体修改文件、函数或断言**并限定 1 个修复目标与验收；验收通过立即 `finalize`，禁止「全面审查」「核对所有调用方」「修复发现的问题」等开放式扩题；`reply` 不引用当前 diff/报错证据会被硬拒绝，禁止用泛化复核凑轮；
- **卡滞或超时（`stalled=true` / `next=intervene_stalled_worker`）**：绝不强杀、绝不重开新会话；先核对现场进展，再通过 `reply` 拆小步原位续接；
- **轮次偏高（`maxAssistantTurnsPerNode >= 75`）**：及时引导收敛验证，防止无休止扩张；
- **源码证实无需修改（`next=triage`）**：立刻止损记账并释放槽位，不硬凑假补丁：
  ```powershell
  node scripts/quality-orchestrator.mjs track triage "<owner/repo>" 42 --status already_fixed --reason "<具体源码依据>" --json --compact
  ```

用 `track reply` 把具体审阅反馈发回**同一个 Worker 会话**（支持单发或 `--batch` 并发推多路 Worker）：

```powershell
node scripts/quality-orchestrator.mjs track reply "<owner/repo>" 42 --prompt "<基于真实 diff 与报错的具体审阅反馈>" --json --compact
node scripts/quality-orchestrator.mjs track reply "<owner/repo>" --batch "<replies.json>" --concurrency 2 --json --compact
```

### Step 4 · S 档终验与提交交付（`track finalize`）

当 Worker 返回 `sTier.readyToFinalize=true`（多文件改动 `≥2` 含源码+测试、验证全绿、有效多轮 `≥2`、助手深度 `≥15`、零悬空工具）后，执行终验交付：

```powershell
node scripts/quality-orchestrator.mjs track finalize "<owner/repo>" 42,58 [--account "<key>"] [--auto-promote] [--pr-ready] --summary "<基于完整 diff 的根因/解法/验证摘要>" --json --compact
```

`finalize` 会依次执行：最终 `verifyCmd` → PR Diff 卫生/脱敏/防弱化测试门禁 → S 档本地门槛校验 → Pirten 模型远端 `--verify-session` 验收 → worktree 分支提交 → Draft PR（或降级模式本地 `.patch` + PR 草稿）。

`finalize` 必须传 `--summary`：由 Leader 根据完整 `git diff` 写清根因、解决办法与验证结果，不能只复述 Worker 最后一轮输出。PR 正文先读取目标仓库的 PR 模板并逐项填写；仓库没有可用模板时再用 `Root Cause` / `Solution` / `Verification` 通用结构，同时保留验证结果、diff 统计与底部的“AI assistance from GPT 6.3 Astra”披露。除用户明确要求外，不追改已提交的历史 PR。

- **多轮轨迹与训练数据分桶（与代码交付分离）**：完整 SFT 流程为 `track send`（Turn 1）→ 基于真实 diff `track reply`（Turn 2）→ 待会话完成后运行 `node scripts/split-worker-sessions.mjs --campaign <campaignDir> --out-dir <dir> --json`。按 alias 节点逐段读取 `trainingGate`，`--out-dir` 自动将可回放 JSONL 写入 `<dir>/sft/`、`<dir>/preference/`、`<dir>/rejected/`，并在 `report.json` 输出 `datasetDirs` 与 `trainingGateSummary`；只有 `accepted_for_sft=true` 的段进入正向 SFT，`accepted_for_preference=true` 进入失败恢复/偏好对，`rejected=true` 不入库。会话正文命中自动化痕迹（`automation_trace_leak`）直接拒绝；`write_stdin`/`sleep` 轮询占比过高或连续轮询（`mechanical_polling`）不得进 SFT。不得把整条交接 rollout 当单条样本，也不得用最终 PR 通过替代轨迹门禁；远端匹配仅作审计。

### Step 5 · 战报交付与无人值守回退

- **战报查看**：随时执行 `track summary "<owner/repo>"` 读取 `<campaign>/SUMMARY.md`，向用户提炼已提交 PR、本地 `.patch`、活跃 Worker 进度与分诊依据。
- **队列控制**：`track status` / `track queue` / `track skip <repo> <issues>` / `track retry <repo> <issues>` / `track stop <repo>`。
- **无人值守后台模式（仅在用户明确要求后台挂机、无主会话实时交互时使用）**：
  ```powershell
  node scripts/quality-orchestrator.mjs track "<owner/repo>" [--once] [--account "<key>"] [--concurrency 2] [--max-active-prs 3]
  node scripts/quality-orchestrator.mjs track watch "<owner/repo>" --until-done --compact
  ```

## 2.5 轨道 M：无人值守多轮复杂目标攻关（固定长寿命 Worker 池，默认首选防短会话）

当用户给出 **一个仓库（GitHub `owner/repo` / URL 或本地 Git 路径）+ 一个复杂目标**（例如多 Issue 持续修复、模块重构、多模块功能开发或测试加固），用 `mission` 轨道固定维护 **N 个长寿命 Worker（默认 2 个：`worker-1`、`worker-2`）**，跨任务持续复用同一个活 `sessionId` 与热 `worktree`：

> **有限任务硬约束**：总目标只用于拆解，不得直接当任务派发。每个入队/派发任务必须是 **1 个明确缺陷或交付物 + 指定文件/符号范围 + 可执行验收 + 完成即停止**；首轮后最多追加 **1 轮聚焦复核**（只跟进具体 diff/报错），验收通过立即 `mission complete`。禁止「全面审查/审计/重构」「核对所有调用方/所有路径」「定位边界隐患」「修复发现的问题」「尽可能/继续审查/直到全部」等开放式任务。

```powershell
# 🚀 快速体验模式（推荐首次上手，一条命令全自动完成 discover → init → enqueue → 生成开箱即用 Leader 提示词）
# 模式 A：零账号/零消耗 3 秒全流程沙箱体验（真实跑通派前门禁 → 红灯复现 → 失败诊断 → 跨文件自纠偏转绿 → S 档终验 + MEMORY.md）
node scripts/quality-orchestrator.mjs mission quickstart --simulate
# 模式 B：真仓一键立项（零模型消耗准备，支持本地仓 / GitHub 仓 / SWE .jsonl 数据集）
node scripts/quality-orchestrator.mjs mission quickstart . [--workers 2] [--setup-deps]
node scripts/quality-orchestrator.mjs mission quickstart "<owner/repo>" [--account "<key>"]

# 0) 不知道做什么复杂任务？先自动挖题（A: GitHub 复杂多文件 Issue / B: 本地仓热点与测试盲区 / C: SWE-bench-Pro·Multi-SWE-bench·SWE-bench-Live 数据集导入）
node scripts/quality-orchestrator.mjs mission discover --source github [--language go] [--repos a/b,c/d] [--out tasks.json] --json --compact
node scripts/quality-orchestrator.mjs mission discover "<localPath>" --source hotspots [--subsystem src] [--out tasks.json] --json --compact
node scripts/quality-orchestrator.mjs mission discover --source swe-dataset --file "<dataset.jsonl>" [--repo-filter org/repo] [--difficulty high] [--min-files 2] [--out tasks.json] --json --compact
# 若已初始化 mission，可直接加 --campaign "<dir>" --enqueue 一键入队！

# 1) 初始化固定 Worker 池（支持 --setup-deps 自动预装依赖；自动探测工具链并写入项目记忆 MEMORY.md）
node scripts/quality-orchestrator.mjs mission init "<repo|localPath>" --goal "<复杂目标>" --workers 2 [--setup-deps] [--account "<key>"] --json --compact

# 2) 将目标拆解为带 dependsOn / scope（互不重叠文件范围）的 S 档多文件工作流并入队
node scripts/quality-orchestrator.mjs mission enqueue --campaign "<dir>" --tasks-file "<tasks.json>" --json --compact

# 3) 异步并发派发（自动校验 DAG 依赖与跨 Worker 文件范围防撞，支持 SWE 任务 baseCommit 精准检出）
node scripts/quality-orchestrator.mjs mission assign --campaign "<dir>" --batch "<assign.json>" --async --json --compact

# 4) 零 Token 事件驱动等待 + 巡检（含结构化失败诊断 diagnostics、合入冲突预检 mergeReadiness、调度阻塞视图 scheduling 与项目记忆 memory）
node scripts/quality-orchestrator.mjs mission wait --campaign "<dir>" --json --compact
node scripts/quality-orchestrator.mjs mission inspect --campaign "<dir>" --json --compact

# 5) 针对完轮 Worker 读 diff + 结构化失败诊断后纠偏（异步发回同一会话）
node scripts/quality-orchestrator.mjs mission reply --campaign "<dir>" --worker worker-1 --prompt "<基于 diff/报错的具体审阅反馈>" --async --json --compact

# 6) 完成当前任务并自动延续固定 Worker 会话（可选 --lesson 沉淀跨 Worker 避坑记忆）：
#    - 默认自动保留活 sessionId（assistantTurns < 65 且 userTurns < 8），继续推进同主线下一阶段；
#    - 当自然达到 >=65 轮（或显式传 --retire-session）时自动终验并健康退役旧会话，保留热 worktree 开启下一周期！
node scripts/quality-orchestrator.mjs mission complete --campaign "<dir>" --worker worker-1 [--retire-session] [--lesson "坑点/约定"] [--submit-pr] --json --compact

# 持久化项目记忆 / 优雅停机（自动排空短会话） / 断点恢复 / 战报 / 独立无人值守专家提示词
node scripts/quality-orchestrator.mjs mission memory list --campaign "<dir>" --json --compact
node scripts/quality-orchestrator.mjs mission memory add --campaign "<dir>" --kind pitfall --text "..." --scope src/auth
node scripts/quality-orchestrator.mjs mission stop --campaign "<dir>" --reason "..."
node scripts/quality-orchestrator.mjs mission resume --campaign "<dir>" --json --compact
node scripts/quality-orchestrator.mjs mission summary --campaign "<dir>"
node scripts/quality-orchestrator.mjs mission prompt "<repo>" --goal "<goal>" --workers 2
```

**固定长寿命 Worker · 真正 Worker 会话内 S 档四重硬加固**：
- **派前复杂度准入硬门禁（零消耗拦截 B/C 档浅任务）**：`track send`、`mission enqueue` 与 `mission assign` 在启动 Worker 前自动运行复杂度门禁，硬拦截纯只读审查（`readonly_review_task`）、typo/文档/格式/注释等 B 档杂活（`trivial_b_tier_task` / `low_complexity_task`）、Turn 1 贴 diff/完整代码的剧透指令（`spoon_fed_solution`）、无测试验证闭环（`missing_verification_oracle`）、空泛无锚点首问（`ungrounded_task_prompt`）与无跨模块意图的单小文件微改（`single_tiny_file_scope`），打回要求升维或合并为多阶段工作流后再派发。
- **开放式任务不可放行（`open_ended_task`）**：门禁同时硬拒绝没有有限交付物、指定文件/符号与完成条件的宽泛任务；该违规不可用 `--allow-low-complexity` 绕过，必须改写成可验收的单一任务。
- **Worker 会话自身轨迹硬校验（不靠外层脚本替代）**：`finalize` / `complete --retire-session` 硬性检查 Worker **自己 Codex rollout 内部**的真实证据：`codeEditCalls >= 1`（自改码）、`testRunPassed >= 1`（自跑测试通过）与 `hasSelfCorrection=true`（真实经历「红灯复现或失败/Review 指出缺陷 → 自主修改纠偏 → 重跑转绿」，即 `engineeringDepth=s_tier`）。缺少任一项都会被拦下并给出精确 `next`（`reply_worker_self_verify` / `reply_tdd_edge_and_correct`）。
- **真·复杂多文件累计门槛**：固定 Worker 退役前校验自 `sessionBaseCommit` 起累计改动 **`≥2` 个源码文件 + `≥1` 个测试文件（共 `≥3` 个文件）**，杜绝 1 文件小修冒充 S 档。
- **一会话一连贯复杂主线（禁止中途切无关分支）**：固定 Worker 在一条主线分支上分 2～4 个递进阶段递增提交并沿用同一 `sessionId`，确保上下文与文件 100% 连贯；只有主线收口退役后再开启下一条独立分支。
- **Worktree 依赖准备与基线实测**：`mission init` 自动处理被 `.gitignore` 的 `node_modules` / `.venv`，容器模式下复制进各 Worker 自己的工作目录（不创建指向宿主的外部链接），并实测基线 `verifyCmd`，确保 Worker 进沙箱就能独立跑测试；同时保留 Drain-First、Stop-Drain 与后台 PID 自愈。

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
2. **协调者边界**：不代写目标仓库源码或测试；但派工前必须由协调者（或编排器 preflight）完成依赖安装、构建、基线测试与运行环境固化，确保 Worker 进入即能验证。Leader 只读 `brief` / `inspect` 产物并输出高质量工程指令。
3. **S 档防降档红线**：禁用纯只读批量审查；禁止开放式任务与无限扩题（如全面审查、核对所有调用方、修复发现的问题）；禁止套固定模板首问/凑轮废话；禁止同一 Issue 反复开新会话刷失败（始终沿原 `sessionId` 续接）。
4. **强制隔离与许可敬畏**：始终使用 `host` 或 `container` 隔离；copyleft 仓库必须获用户明确授权才传 `--allow-copyleft`；首次读浏览器登录态须获授权（完全访问模式免问）。
5. **优雅停止**：一律使用 `track stop` 或 `stop` 写停机标记，绝不强杀正在写代码/提 PR 的子进程。

> 两档隔离细节、双质量门与 `pending` 细分、多仓自动换库、`track` 状态产物规范与 `quality-repair` 独立用法见 [`REFERENCE.md`](./REFERENCE.md)。
