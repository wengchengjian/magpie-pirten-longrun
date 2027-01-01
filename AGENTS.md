# AGENTS.md —— 给 AI 执行者的入口

> [!CAUTION]
> **置顶硬约束 · 禁止使用子代理**：在本项目中严禁创建、调用或委托任何子代理（包括 `subagent`、`invoke_subagent`、`swarm` 及各类多代理/后台代理拆分）。所有调研、读代码、修改、测试与验证必须由当前主代理直接完成。

> 人类请读 [README](./README.md)。本文件保留每次任务高频需要的阅读顺序、硬约束和交付门。
> 完整的坑表、命令全集、模块表和脱敏步骤按需查 [AGENTS-REFERENCE.md](./AGENTS-REFERENCE.md)。
> 从本模板派生出去的插件仓库，请把这两份文件一起带走。

## 一、先定位你在哪一步

| 你在做什么 | 先读 | 完成判据 |
|---|---|---|
| 第一次开发插件 | [GUIDE.md](./GUIDE.md) → [README](./README.md) 的「必读五份」「最小交付面」「三条铁律」 | 能说清「哪些事 magpie 已经做了、插件不该重做」 |
| 决定拆国内版 / 国际版 | [MULTI-PROVIDER.md](./MULTI-PROVIDER.md)（单站点跳过） | 两张卡、两组登录态，互不覆盖 |
| 改钩子 / 填 TODO | [HOOKS.md](./HOOKS.md) 对应章节 | 返回值形状符合第 21 章 |
| 写代码 / 修 bug | 本文件的硬约束 + 对应源码和测试；按需查 [详细坑表](./AGENTS-REFERENCE.md#二会静默出错的坑) | `node scripts/check.mjs`、`node --test` 通过 |
| 准备交付 | [CHECKLIST.md](./CHECKLIST.md) 的 A 表 | A 表全勾 + `node scripts/check.mjs` 退出 0 |
| 发版 / 用户说没更新 | [UPDATING.md](./UPDATING.md) + CHECKLIST B 表 | 走功能分支 → CHANGELOG + bump → PR 全绿合并 → `release.yml` 自动 npm / tag / Release；完成五条验证 |

## 二、必须记住的硬约束

- **额度与模型**：`usage.used` 必填且是有限数字；`free` 只认厂商自己的声明。数字/路由窗口必须有 `used`，不要用 `aside` 或 `text`；时间先给显式时区偏移再转 ISO；模型能力写显式布尔值。目录失败回退快照，未知模型不猜。
- **账号与登录**：`authorize()` 立即返回且零出站；网络请求放 `loader`。`refresh` 返回合并结果并串行。按账号落盘，禁止模块级 per-account 状态。`accountId` 只放显示名，内部 ID 放 `uid`。凭据种类按 cached → metadata → shape 判断。
- **请求与错误**：模型级错误返回 403 / 404，不要用 401；每个错误出口带 `status`、`code` 和有信息量的 `message`；上游请求显式带官方客户端 UA；不要读干响应流，原样交回 `Response`。
- **选项与邀请**：选项 `placement: "top"`，使用点实时读 `magpie.option()`。邀请登录的 `prompts` 非空；按稳定 `uid` 存码，保留 `latest` / 指定 uid / `manual` 原值；`authorize()` 零出站。
- **流与压缩**：流超时、重放、取消参考 `src/stream.mjs`；非流折叠丢弃无名 tool_call，整轮只有它才报 `502`。
- **构建与发布**：改代码必须 bump `version`（同版本重打包命中 bun 缓存）。分支是测试版通道，`main` 是稳定版通道，不直推 `main`；按 [UPDATING.md](./UPDATING.md) 发布。
- **隐私与交付**：不要写 magpie 缓存；提交 / 推送前运行 `node scripts/privacy-scan.mjs`（0 处才通过）。已 push 过的凭证 / PII 必须轮换并重写历史。
- 每条规则的症状、判据和例外见 [AGENTS-REFERENCE.md 第二节](./AGENTS-REFERENCE.md#二会静默出错的坑)；改代码前按需查对应条目。

## 三、常用命令

```bash
node scripts/check.mjs          # 合规检查（退出 0 才通过）
node scripts/check-ua.mjs .     # 出站 UA
node --test                     # 语义测试
node scripts/privacy-scan.mjs   # 隐私扫描
npm pack --dry-run              # 打包面预演
node scripts/check-docs.mjs     # 文档时新性门禁
node scripts/check-maintenance.mjs # 发版前维护检查
node scripts/quality-orchestrator.mjs status --campaign <dir> --json # 多轮无人值守状态
node scripts/quality-orchestrator.mjs resume --campaign <dir>       # 处理人工门禁后恢复暂停轮
```

完整命令见 [AGENTS-REFERENCE.md 第三节](./AGENTS-REFERENCE.md#三命令)。

## 四、两个交付门

- **门 1 · 代码交付**：`node scripts/check.mjs` 退出 0；[CHECKLIST.md](./CHECKLIST.md) A 表全勾；五个 TODO 的语义按 [HOOKS.md](./HOOKS.md) 对过。
- **门 2 · 发布**：CHECKLIST B 表全勾；五条验证全部跑过（含 `check-maintenance.mjs`、npm 版本、tarball 内容、本机 magpie 认得、Release 在）。没过门 2 不许说「已发布」。

## 五、文档地图

- 入门：[GUIDE.md](./GUIDE.md) · [README.md](./README.md) · [README-TEMPLATE.md](./README-TEMPLATE.md)
- 开发：[HOOKS.md](./HOOKS.md) · [ERROR-CODES.md](./ERROR-CODES.md) · [MULTI-PROVIDER.md](./MULTI-PROVIDER.md) · [RECYCLING.md](./RECYCLING.md)
- 校验：[CHECKLIST.md](./CHECKLIST.md) · [SCORING.md](./SCORING.md) · [OFFICIAL-SOURCES.md](./OFFICIAL-SOURCES.md)
- 发布：[UPDATING.md](./UPDATING.md) · [CHANGELOG.md](./CHANGELOG.md)
- 详细参考：[AGENTS-REFERENCE.md](./AGENTS-REFERENCE.md)

维护规矩：新增或改写「会静默出错」的结论，同步到 [AGENTS-REFERENCE.md 第二节](./AGENTS-REFERENCE.md#二会静默出错的坑)，判据要能当场验证；不要在各文档复制长论证。
