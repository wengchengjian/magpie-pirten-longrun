# MAINTENANCE.md —— 维护台账（给接手的 agent 看）

> 接手前先读这一页，再按 AGENTS.md「一、先定位你在哪一步」读对应文档。
> 每次干完活必须更新「当前状态」与「下一步」。

## 一、身份

| 项 | 值 |
|---|---|
| 仓库 | `wengchengjian/magpie-pirten-longrun` |
| npm 包名 | `magpie-pirten-longrun` |
| 当前版本 | `0.1.7` |
| 定位 | magpie 供应商插件：Pirten Responses 会话跨 100 次调用 / 100 轮 / 250K 上下文上限续跑 |
| 本批来源 | GitHub 全自动开源仓库发现、隔离克隆、DeepSeek/Pirten 低档会话、本地 + Pirten 远程双质量门 |

## 二、当前状态（2026-12-29）

```text
分支        fix/issue-7-guardian-review（本地工作区含 v0.1.7 GitHub 自动会话与双质量门改动）
版本        0.1.7（未提交/未发布）
本批新增    scripts/task-runner.mjs GitHub 发现/克隆/双质量门 · scripts/pirten-quality.mjs 质量接口 · src/browser-local-storage.mjs 浏览器凭据只读解析 · src/proxy.mjs 共享代理
```

| 资产 | 数量 |
|---|---:|
| `src/` 模块 | 12 个 |
| `tests/` | 13 个 / 256 条（`node --test` 全过） |
| `HOOKS.md` | 21 章字段级钩子契约 |
| AGENTS-REFERENCE.md 坑表 | 41 条 |

本批（`0.1.7`）扩展 `scripts/task-runner.mjs`：新增 `--github-search` 预置关键词/话题搜索、stars/更新时间/语言/大小过滤、`mirror_url` 过滤、固定每页 100 条的分页与按关键词轮转、隔离浅克隆与 commit 记录、`--github-workdir` 复用（校验 `origin` 与干净工作树，否则跳过）、系统代理自动发现（环境变量优先、Windows 系统代理兜底并缓存 60 秒）、本地 + 远程双质量门（本地复用 `scripts/quality-slices.mjs` 的 rollout 解析语义，按真实退出码及 blocked/running/Script failed 文案区分 shell 状态，同一用户段取最后一条 `task_complete`，仅看收尾消息判断空取证；Pirten 模型本地通过后由 `scripts/pirten-quality.mjs` 读取远程质量接口并按 `task_complete` ±2000ms 唯一匹配 `verdict=pass`）、`--verify-session` / `--min-session-tool-calls` / `--codex-home` / `--github-max-continuations` / `--github-quality-time-budget-ms` / `--remote-quality-timeout-ms` / `--auth-token-file`，以及超时进程退出修复；`--github-search` 默认禁用远程 `verifyCmd`，需显式 `--allow-github-verify-cmd` 才自动运行。自动会话默认 `low`，`--github-search` 默认 5 分钟单任务质量总预算，手动 `--tasks --verify-session` 仅显式传参才启用该预算；质量门默认 `15..100` 个助手消息，按阶段输出源码取证结论并在不足时同会话自动续审。`scripts/pirten-quality.mjs` 支持只读浏览器 `auth_token` 发现、完整浏览器 UA、系统代理、异步有界 curl、轮询指数退避、重复游标报错和鉴权失败重新读取；`git`/`codex`/`verifyCmd` 子进程剥离 `PIRTEN_AUTH_TOKEN`、`PIRTEN_AUTH_TOKEN_FILE`、`GITHUB_TOKEN`、`GH_TOKEN`，GitHub `Authorization` 走 curl stdin。`auto/deepseek-v4.1-flash` 在 `vercel/serve-handler` 实测 127.6 秒通过，`users=2 / meaningful=2 / assistants=19 / tools=19`；Pirten Astra 实测 `ohmyzsh` / `ponytail` / `testify` 三条远程记录均 `pass`，完成时间匹配误差 174 / 261 / 419ms。

已验证（0.1.7 工作区）：

- `node --test tests/*.test.mjs`：256 通过 / 0 失败（含 GitHub 分页与 `mirror_url`、克隆复用校验、默认禁用远程 verifyCmd、代理缓存、子进程凭据剥离、curl stdin 鉴权、真实退出码/blocked/running 解析、最后 `task_complete` 口径、收尾空取证、15 轮质量门、自动续审、本地 + 远程双门、远程鉴权刷新、异步轮询退避，以及浏览器 LevelDB `.ldb/.log`、Snappy 回拷、多块表、墓碑与分片日志测试）；
- `node scripts/pirten-quality.mjs`：通过本机 Chrome `auth_token` 实读 3 条记录（3/3 pass）；`--session 01a2c1f3-89db-7543-80ff-c0a0ef393c72` 匹配 `pass`，误差 174ms；
- `node scripts/quality-slices.mjs --verify`：20 个切片全部通过落盘一致性与质量校验；
- `node scripts/check.mjs .`：45 通过 / 0 失败；
- `check-error-codes`、`check-ua`、`privacy-scan`：通过；
- `git -c core.whitespace=cr-at-eol diff --check`：退出 0；
- `npm pack --dry-run`：23 个文件，质量接口/补全/切片脚本与新增 `browser-local-storage` / `proxy` 模块均在包内。

## 三、下一步

- 用户复核工作区改动后再决定是否提交、推送和发布；当前没有创建提交或发行版本。
- `scripts/pirten-quality.mjs` 现在只读使用 `free.pirten.com` 的浏览器 `auth_token`；站点换域或登录态失效时只需重新登录浏览器，脚本不写回也不刷新令牌。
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
