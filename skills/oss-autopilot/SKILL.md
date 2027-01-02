---
name: oss-autopilot
description: 开源项目研发攻关、Pirten 账号提质、质量诊断与修复。用于快速体验、固定 Worker 持续开发、无人值守跟进 GitHub Issue 和 PR、管理队列与战报、单账号或全账号冲 S 档、查通过率、截图反查 pending 和修复单条会话。
---

# OSS Autopilot

在插件仓库根目录执行。下文的编排命令省略 `node scripts/quality-orchestrator.mjs` 前缀。按用户目标选择一个入口。

**已有任务优先按原范围操作。** 只看进度或战报时直接查询，避免重新立项。停止时用对应的 `stop` 等待在途任务收尾，禁止强杀。

| 对象 | 查看 | 控制 |
| --- | --- | --- |
| 固定 Worker（加 `--campaign <dir>`） | `mission inspect`、`mission summary` | `mission stop`、`mission resume` |
| 单仓 Issue（后接 `<repo>`） | `track status`、`track queue`、`track summary` | `track stop`，跳过或重试用 `track skip <repo> <编号>`、`track retry <repo> <编号>` |
| 账号任务（加原账号范围或 `--campaign <dir>`） | `status`、`watch --until-done --compact` | `stop`、`resume` |

**执行边界。** 首次读取浏览器登录态须获授权（完全访问模式免问）。copyleft 仓库须经明确授权才传 `--allow-copyleft`。验证只用本地测试和 mock，严禁向 `free.pirten.com` 发验证性真实请求。

## 研发攻关

- **快速体验**只跑 `mission quickstart --simulate`，无需账号。
- **持续开发、固定 Worker 或 SWE 数据集**用 `mission quickstart <本地路径|owner/repo|数据集.jsonl> --workers 2`。缺目标仓库时先用 `mission discover --source github --language <语言>` 选题。自定任务用 `mission init <repo> --goal "<目标>" --workers 2` 和 `mission enqueue --campaign <dir> --tasks-file <tasks.json>`。
- **指定 GitHub Issue 或跟进 PR** 先跑 `track "<owner/repo|url>" --plan --json --compact`，核对许可、工具链和交付方式。只有明确要求无人值守时才用 `track <repo>` 启动后台轮询，以 `track watch <repo> --until-done --compact` 跟进，最后读取 `SUMMARY.md`。

**派工与复核共用一套规则。** 协调者按仓库 CI 准备依赖、构建并确认原生 `verifyCmd` 基线通过。源码和测试由容器内的 Worker 完成，`track` 和 `mission` 只用 `container` 隔离。每次派发一个有文件或符号范围、验收命令和结束条件的真实多文件任务。禁止模板首问、直接给补丁、泄露编排路径、开放式扩题和凑轮。检查完整 diff 与测试输出，首轮后最多针对一个具体缺陷或报错在原会话 `reply` 一次，达标即收尾。

- **固定 Worker** 沿用返回的 `--campaign <dir>`。用 `mission assign --batch <assign.json> --async` 派发，`mission wait` 后检查依赖、文件冲突与验证结果。必要时 `mission reply --worker <id> --prompt "<证据与验收>" --async`。通过后 `mission complete --worker <id>`，同一主线复用会话和分支，退役时核对 Worker 自身改码、测试通过、自纠偏及累计至少 2 个源码文件和 1 个测试文件。
- **交互处理 Issue** 用 `track brief <repo> <编号>` 取档案。已有 `resume_existing` 就续接原会话，新任务用 `track send <repo> <编号> --prompt "<任务>"`。通过 `track inspect <repo> <编号>` 审阅，必要时 `track reply`。`sTier.readyToFinalize=true` 后执行 `track finalize <repo> <编号> --summary "<根因、解法、验证>"`，按仓库策略交付 Draft PR 或本地 patch。已修复、无法复现或缺信息时用 `track triage` 记录依据。

批量派发与复核示例见 [Leader 提示词](./LEADER-PROMPT.md)。独立运行时、轨迹拆分、状态字段与容器准备见 [参考手册第 0–1 节](./REFERENCE.md)。

## 账号提质

先确定账号范围，后续 `plan`、`supervise` 和 `watch` 复用同一组参数。单账号用 `--account <key>`。全账号先跑 `node scripts/pirten-quality.mjs --map-accounts --json`，确认每个账号独占一个网关 key，再用 `--all-accounts --gateway-keys-dir <dir>`。

1. 执行 `plan <范围> --json --compact`，确认 `ok=true` 后才启动 `supervise <范围> --browser-creds`。默认精选仓库池，可用 `--repos` 指定仓库。
2. 用 `watch <范围> --until-done --compact` 跟进，按账号汇报通过率、失败原因和待核项。默认 `strict` 按远端判定验收，仅本地验收用 `--quality-mode lenient`。质量门与换库规则见 [参考手册第 2–3 节](./REFERENCE.md)。

## 质量诊断与修复

**默认只读。** 按需执行对应查询，查完即停。

- 通过率与失败归因用 `node scripts/pirten-quality.mjs --all-accounts --json`，指定账号时将 `--all-accounts` 换成 `--key <key>`。每次只取一份列表，复用快照，禁止逐条循环 `--session`。
- 本地复审用 `node skills/oss-autopilot/scripts/recheck.mjs --state <state.json>`。查看仓库拒绝列表用 `denylist list`，明确要求修改时再用 `denylist add` 或 `denylist remove`。
- 查 pending 或截图时，按[参考手册第 4 节](./REFERENCE.md#pending)核对账号、时间、轮数和空闲原会话。仅查找时止于第 2 步，有歧义就保留候选。

**仅在用户要求修复单条会话时**，对 `few_user_turns` 或 `short_trajectory` 按第 4 节用 `node scripts/quality-repair.mjs` 预演。目标唯一、空闲且返回 `would_apply` 后，原参数加 `--apply` 续接一次真实任务。`partial` 先核对原线程，禁止盲重试。再查同一账号一次，仅唯一匹配且未撤回的 `pass` 记为通过。
