# MAINTENANCE.md —— 维护台账（给接手的 agent 看）

> 接手前先读这一页，再按 AGENTS.md「一、先定位你在哪一步」读对应文档。
> 每次干完活必须更新「当前状态」与「下一步」。

## 一、身份

| 项 | 值 |
|---|---|
| 仓库 | `wengchengjian/magpie-pirten-longrun` |
| npm 包名 | `magpie-pirten-longrun` |
| 当前版本 | `0.1.8` |
| 定位 | magpie 供应商插件：Pirten Responses 会话跨 100 次调用 / 100 轮 / 250K 上下文上限续跑 |
| 本批来源 | #9 敏感内容恢复与 #10 Guardian 审批来源判定 |

## 二、当前状态（2026-12-29）

```text
版本        0.1.8
本批变更    src/continuation.mjs · src/continuity.mjs · src/loader.mjs
```

| 资产 | 数量 |
|---|---:|
| `src/` 模块 | 10 个 |
| `tests/` | 12 个 / 238 条（`node --test` 全过） |
| `HOOKS.md` | 21 章字段级钩子契约 |
| AGENTS.md 坑表 | 41 条 |

本地和模型压缩共用摘要校验。工具配对、预算、交接边界及重启后的行为由插件入口测试覆盖。

## 三、下一步

- 在真实 Magpie 会话中核对 Guardian 来源枚举，以及敏感拦截后用户能否继续原任务。
- 在真实 Magpie + Codex 会话里验证模型自动压缩后的问答衔接和远程质量判定。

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
