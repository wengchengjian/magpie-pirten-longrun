# MAINTENANCE.md —— 维护台账（给接手的 agent 看）

> 接手前先读这一页，再按 AGENTS.md「一、先定位你在哪一步」读对应文档。
> 每次干完活必须更新「当前状态」与「下一步」。

## 一、身份

| 项 | 值 |
|---|---|
| 仓库 | `wengchengjian/magpie-pirten-longrun` |
| npm 包名 | `magpie-pirten-longrun` |
| 当前版本 | `0.1.4` |
| 定位 | magpie 供应商插件：Pirten Responses 会话跨 100 次调用 / 100 轮 / 250K 上下文上限续跑 |
| 本批来源 | 参数化压缩/质量补全配置，并固定质量补轮次与批量高质量切片脚本 |

## 二、当前状态（2026-12-29）

```text
分支        main（本地工作区含 v0.1.4 静默补轮次与 200K/14 轮裁剪底线改动）
版本        0.1.4
本批新增    src/silent-followup.mjs · tests/silent-followup.test.mjs
```

| 资产 | 数量 |
|---|---:|
| `src/` 模块 | 10 个 |
| `tests/` | 11 个 / 207 条（`node --test` 全过） |
| `HOOKS.md` | 21 章字段级钩子契约 |
| AGENTS.md 坑表 | 41 条 |

本批（`0.1.4`）新增方案 A 插件层空闲静默补轮次能力 `src/silent-followup.mjs`（默认 `silentFollowupMode: "off"`，支持 `"subagent"` 覆盖 Codex 编码子代理与 T3 Code 子线程及 `"all"` 覆盖全部单轮长会话；零阻塞被动 SSE/JSON 捕获完整纯文本收尾，空闲 `silentFollowupIdleMs` 且无同会话新请求/前台在飞请求时按 FIFO 串行复用同一 `alias` 与 `tool_choice: "none"` 静默补发 1 条脱敏随机只读复核提示并读干流），并将默认出站输入预算 `maxInputTokens` 从 `170000` 提升至 `200000`、在 `src/budget.mjs` 新增 `minTailTurns = 14` 保底与尾部大工具输出优先摘录策略，防止长会话裁剪后跌破 15 轮合格线。

已验证（0.1.4 工作区）：

- `node --test tests/*.test.mjs`：207 通过 / 0 失败；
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
