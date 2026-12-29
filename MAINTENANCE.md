# MAINTENANCE.md —— 维护台账（给接手的 agent 看）

> 接手前先读这一页，再按 AGENTS.md「一、先定位你在哪一步」读对应文档。
> 每次干完活必须更新「当前状态」与「下一步」。

## 一、身份

| 项 | 值 |
|---|---|
| 仓库 | `wengchengjian/magpie-pirten-longrun` |
| npm 包名 | `magpie-pirten-longrun` |
| 当前版本 | `0.1.3` |
| 定位 | magpie 供应商插件：Pirten Responses 会话跨 100 次调用 / 100 轮 / 250K 上下文上限续跑 |
| 本批来源 | 参数化压缩/质量补全配置，并固定质量补轮次与批量高质量切片脚本 |

## 二、当前状态（2026-12-29）

```text
分支        main（工作区改动未提交）
版本        0.1.3
本批新增    src/options.mjs · src/agent-sessions.mjs · scripts/quality-repair.mjs · scripts/quality-slices.mjs · tests/options.test.mjs · tests/agent-sessions.test.mjs · tests/quality-repair.test.mjs · tests/quality-slices.test.mjs
```

| 资产 | 数量 |
|---|---:|
| `src/` 模块 | 9 个 |
| `tests/` | 10 个 / 197 条（`node --test` 全过） |
| `HOOKS.md` | 21 章字段级钩子契约 |
| AGENTS.md 坑表 | 41 条 |

本批合并编码子代理独立会话隔离（`a284958`：放行编码子代理并按子线程独立轮换，继续在本地拦截标题/采样/记忆/审查等后台任务，并修复对象形式嵌套 `x-codex-turn-metadata` 的线程 ID 改写），把 Magpie 插件 Options、环境变量和 CLI 接到同一组参数，并在 `src/continuation.mjs`（同步惠及 `src/budget.mjs`）的长会话折叠与预算裁剪中新增 Codex `AGENTS.md` 指令消息保护（`isAgentsInstruction` / `agentsInstructionKey`：首次出现的各份 `# AGENTS.md instructions ... <INSTRUCTIONS>` 保留在检查点之外、多轮再次折叠不被揉丢，重复副本正常归档且不影响 `hasInstructions` 系统指令校验），并新增共享多 Agent 适配层 `src/agent-sessions.mjs`（兼容 `codex`、`claude`、`opencode` v1+v2 SQLite、`pi`、`dsh` 多帧 `.jsonl.zstd`、`zcode` SQLite、`qoder-cn`、`qoder`、`qoderwork`、`qwenwork`、`workbuddy`、`antigravity`、`gemini` 共 13 类客户端）：压缩默认 `local`，显式设为 `model` 时经本机 Magpie 网关调用非 Pirten 摘要模型；质量补全严格限制为 Pirten 自有模型（默认 `pirten-longrun/gpt-6.3-astra`，6 条内置只读提示随机抽取 + `[quality-repair]` 前缀），`quality-repair.mjs` 支持 `--scan-local`（含中途切模逐段计轮、`--any-model` 跨模型候选筛选、`--max-assistants` 限幅）、`--direct` 与 4 类原生 CLI 续跑（`codex`/`claude`/`opencode`/`pi`）及只读客户端安全跳过。`quality-slices.mjs` 支持 Codex 原生切分与 `--client all` 多 Agent 规范化切分及 `--verify` 落盘校验。

已验证（0.1.3 工作区）：

- `node --test tests/*.test.mjs`：197 通过 / 0 失败；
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
