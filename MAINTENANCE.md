# MAINTENANCE.md —— 维护台账（给接手的 agent 看）

> 接手前先读这一页，再按 AGENTS.md「一、先定位你在哪一步」读对应文档。
> 每次干完活必须更新「当前状态」与「下一步」。

## 一、身份

| 项 | 值 |
|---|---|
| 仓库 | `wengchengjian/magpie-pirten-longrun` |
| npm 包名 | `magpie-pirten-longrun` |
| 当前版本 | `0.1.6` |
| 定位 | magpie 供应商插件：Pirten Responses 会话跨 100 次调用 / 100 轮 / 250K 上下文上限续跑 |
| 本批来源 | 参数化压缩/质量补全配置，并固定质量补轮次与批量高质量切片脚本 |

## 二、当前状态（2026-12-29）

```text
分支        main（本地工作区含 v0.1.6 scripts/task-runner.mjs 与 --scan-repos 改动）
版本        0.1.6
本批新增    scripts/task-runner.mjs · tests/task-runner.test.mjs
```

| 资产 | 数量 |
|---|---:|
| `src/` 模块 | 10 个 |
| `tests/` | 12 个 / 217 条（`node --test` 全过） |
| `HOOKS.md` | 21 章字段级钩子契约 |
| AGENTS.md 坑表 | 41 条 |

本批（`0.1.6`）新增面向用户自有本地仓库的批量 Codex 任务执行器 `scripts/task-runner.mjs`（支持 `--init-sample` 生成清单、`--scan-repos` 自动发现本地 git 仓库与技术栈测试命令、`--preset audit|tests|hygiene`、`--exclude`、`--clean-only`、`--out` 导出、默认干跑 + `--apply` 执行、同仓互斥/跨仓并行 `--concurrency`、可选 `followUpPrompt` 双阶段 `codex exec resume` 与 `verifyCmd` 验收、原子断点续跑状态文件、`429` 全局退避、`401/403` 快速熔断及含 `git diff --stat` 的 Markdown 汇总报告）。

已验证（0.1.6 工作区）：

- `node --test tests/*.test.mjs`：217 通过 / 0 失败；
- `node scripts/quality-slices.mjs --verify`：20 个切片全部通过落盘一致性与质量校验；
- `node scripts/check.mjs .`：45 通过 / 0 失败；
- `check-error-codes`、`check-ua`、`privacy-scan`：通过；
- `git -c core.whitespace=cr-at-eol diff --check`：退出 0；
- `npm pack --dry-run`：18 个文件，质量补全/切片脚本与新增模块均在包内。

## 三、下一步

- 用户复核工作区改动后再决定是否提交、推送和发布；当前没有创建提交或发行版本。
- 在真实 Magpie + Codex 会话里验证一次 `compactionMode: "model"` 的自动压缩；质量切片产物仍为本地快照，需实际重放调用后才会新增 Pirten 质量记录。

## 四、硬约束

- 禁止直推 `main`：功能分支 → PR → 必需检查 `rules` 全绿 → 合并 → 受控发布。
- 交付前必跑：`node --test tests/*.test.mjs`、`node scripts/check.mjs .`、`node scripts/check-error-codes.mjs .`、`node scripts/check-ua.mjs .`、`node scripts/privacy-scan.mjs`、`npm pack --dry-run`。
- 改 `HOOKS.md` 的结论前先跑 `python extract-contract.py && node scripts/contract-diff.mjs`。
- 判断要不要跟 magpie 升级只看稳定渠道：`node scripts/check-magpie-stable.mjs`。
- 回收插件代码先读 `RECYCLING.md`：不重复已有模块，不把厂商业务常量包装成“通用”。

## 五、给接手者的最短路径

1. 读本文件与 `RECYCLING.md`；
2. `git status` + `git log --oneline -5` 核实现状；
3. 按 AGENTS.md 定位表读对应专档；
4. 修改后跑完整测试与交付门，再更新本文件。
