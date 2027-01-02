# AGENTS-REFERENCE.md —— 详细参考

> 日常任务先读 [AGENTS.md](./AGENTS.md)。本文件保留完整的坑表、命令全集、模块说明与脱敏步骤，按需查阅。

> 人类请读 [README](./README.md)。这份只回答两件事：
> **你现在该读哪一份**，以及**忘了哪一条会静默出错**。
>
> 从本模板派生出去的插件仓库，请把这份一起带走 —— 下面每一条对派生仓库同样成立。

---

## 一、先定位你在哪一步

别从头读到尾。先看自己在哪一格，只读那一格指的文件。

| 你在做什么 | 必读（按顺序） | 做完的判据 |
|---|---|---|
| **还没开工**，手上只有一台 magpie | [GUIDE.md](./GUIDE.md)（30 分钟主线，每步带官方锚点）→ 本文件 → [README](./README.md) 的「必读五份」「最小交付面」「三条铁律」 | 能说清「哪些事 magpie 已经做了、插件不该重做」 |
| **决定要不要拆成两个供应商**（国内版 / 国际版） | [MULTI-PROVIDER.md](./MULTI-PROVIDER.md)（只有一个站点：跳过） | 两张卡、两组登录态，互不覆盖 |
| **填那五个 TODO / 改钩子** | [HOOKS.md](./HOOKS.md) —— **按钩子查章节，不要通读** | 每个钩子的返回值形状与第 21 章一致 |
| **代码写完，准备交付** | [CHECKLIST.md](./CHECKLIST.md) 的 **A 表** | A 表全勾 + `node scripts/check.mjs` 退出 0 |
| **要发一个版本** | **[UPDATING.md](./UPDATING.md) 全文** | [CHECKLIST.md](./CHECKLIST.md) 的 **B 表**全勾 + 五条验证 |
| **用户说「有新版本但我这边没动静」** | UPDATING 的「一、magpie 怎么发现新版本」 | 分清是 npm 源（比 `version`）还是 git 源（比 HEAD commit） |

**最容易漏的是第 5 行。** 而且要记住分支和 `main` 是**两条分发通道**，不是「先放着」和「正式」：
- **分支 = 测试版通道**：用户写 `magpie plugin add owner/repo#feat-x` 才拿得到，不影响用 `main` 的人
- **`main` = 稳定版通道**：git 源跟随默认分支 HEAD，进了就是所有人

所以「怕把别人在用的插件炸了」的解法是**推分支**，不是「晚点推」。
PR 是 GitHub 对受保护分支的技术要求（直推报 `GH006`），批准数 0、自己就能合。

---

## 二、会静默出错的坑

「症状」列照着你看到的现象查；「判据」是正确做法；「出处」是完整论证。

| # | 症状（出问题时你看到什么） | 判据 | 出处 |
|---|---|---|---|
| 1 | 额度条永远是 100%；空账号反而排到队首 | `usage.used` **必填**且是有限数字 —— 它也是路由排序输入，漏了按 0% 算 | HOOKS 九 |
| 2 | 免费模型被反复派发；或收费模型被标成免费 | `free` 只认厂商自己的声明：列表价 $0，或厂商自己的计费端点明确说 0。**`rate: 0` 的意思是「没给倍率」，不是免费** —— magpie 不会从 `rate` 推 `free`（#468 更正，2026-10-29）。反过来，把「套餐内不按次计费但吃额度」的模型标成 `free: true`，Free first 会一直派发它们 | HOOKS 十一之二 |
| 3 | 点登录后界面转圈很久，或模型列表整个卡住 | `authorize()` 必须**立刻**返回；网络请求一律挪到 `loader` | README 铁律 2 |
| 4 | 刷新一次 token 后某个字段变空，或用户被要求重登 | `refresh` 返回的是**合并**结果，只给新字段会覆盖掉旧的 | README 铁律 3 |
| 5 | 插件装上了，但模型列表空、界面没反应 | `config.models` 必须有内容（可以是静态占位） | README 铁律 1 |
| 6 | 某一个模型报错，**整个账号（甚至所有账号）**被停用 | 模型级错误返回 **403 / 404**，不是 401。401 可重试 ⇒ 会 failover 到**每一个账号**，每个都标登录失效。magpie ≥ 0.1.1934（`3ec25523c`）起，插件 401 的 body 只说模型不可用、不提 token/key/sign-in/session 时不标账号；但插件仍应回 403/404（#468） | README 常见坑 2 |
| 7 | 登录偶尔「莫名失效」，多账号同时刷新时更常见 | 一次性 `refresh_token` 必须**串行**（同账号同时只允许一次刷新） | README 常见坑 4 |
| 8 | 流式输出卡住 / 只有第一段就结束 | 不要在 `fetch` 里读流，把 `Response` 原样交回去 | README 常见坑 5 |
| 9 | GitHub 把 license 标成 `NOASSERTION`，卡片上没有许可那一格 | `LICENSE` 最好写**逐字 MIT 正文**，归属说明另放 `NOTICE.md`。magpie ≥ 0.1.1934（`5957d45ac`）起，`NOASSERTION` 的 listing 回退到 `package.json` 的 `license` —— 夹归属说明不再必然没许可，但 GitHub 仍不认那份 LICENSE（#468） | README 顶部四件 |
| 10 | 改了代码重装，行为一点没变 | 同版本号重打包会命中 bun 缓存（`no changes`）—— 必须 bump `version` | UPDATING 第 1 步 |
| 11 | `magpie plugin add xxx.tgz` 跑完像成功，实际没装上 | 这个命令有 bug，改 `plugins.json` + `plugins/package.json` 两处 | README 常见坑 1 |
| 12 | 想让卡片标题/文案对，去改了 magpie 的缓存文件 | 插件对 magpie 的目录**只有读的份**；唯一载体是 `registry-entry.json` | README「不要写 magpie 的缓存」 |
| 13 | 用户那边没更新 / Release 页面是空的 / 「暂无发布版本」 | 起功能分支 → CHANGELOG + bump → 推分支 → 提 PR 等 `rules` 绿 → 合并 `main` → `release.yml` 自动 tag / Release / npm → 五条验证。**直接推 main 会被分支保护拒绝** | UPDATING 二 · CHECKLIST B |
| 14 | 整轮失败，但宿主既不换号也不退避，用户干等一个永远不会好的错误 | 每个错误出口都要 `status` + `code` + 有信息量的 `message`。三个高频错法：① 端点不存在用 **404**（宿主以为是模型坏了，把这个模型搁置）；② 超时/流截断落 **502**（不可重试，宿主不换号，用户只能一直撞墙）；③ `message` 只写「服务异常」，排查时无从下手。词表与模板见 `ERROR-CODES.md`，形态由 `npm run check` 卡门 | ERROR-CODES §2/§4 |

补充两条只在发布侧出现的：

| # | 症状 | 判据 | 出处 |
|---|---|---|---|
| 14 | 推了分支，magpie 还说没更新 | git 源比的是**默认分支** HEAD 的 commit；推别的分支不算。而 `plugin add` 不会更新已有的锁 | UPDATING 一 / 六 |
| 15 | magpie 的 Discover 里搜不到自己的包 | `keywords` 要含 `opencode` + `plugin`/`auth`/`provider` + `magpie`；仓库要打 `magpie-plugin` topic | README 顶部四件 |

再三条与代码结构有关的 —— 它们不报错，但会让插件在多账号 / 部分成功 / 长大后出问题：

| # | 症状 | 判据 | 出处 |
|---|---|---|---|
| 16 | 加了第二个账号，第一个账号的数据变了 / 串号 | 一切按账号落盘的东西，文件名必须带账号（`<plugin>-<siteId>__<account>.json`）；**不要用模块级变量存 per-account 状态** —— 宿主是同一个进程跑所有账号 | [`src/hooks/models.mjs`](HOOKS.md) 的 `inScope` |
| 17 | 接口抖一下，列表整个空掉；或某个模型缺价格，用户选了报错 | **部分成功有三态**，方向要各自选对：① 整个接口失败 → 退回上次快照（不要返回空表）② 接口成功但单条缺字段 → **不列**（不猜）③ 登录失效 → 抛 `signIn: "expired"` | [`src/models.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/models.mjs) 的 `buildModels` |
| 18 | 越改越乱，`index.mjs` 涨到几百行，改一个钩子要读全篇 | 成熟形态是**`index.mjs` 只做九项钩子的装配，实现全在 `src/`**。实测四个真实插件的 `index.mjs` 是 80~715 行，而 `src/` 是 1.4k~3.7k 行 —— 本模板现在是 index 569 行 / `src/` 28 文件 5,331 行（已不是「单文件 78 行」） | 本文件「五、长大之后」 |

还有两条是 **magpie 0.1.1763 重新提取契约后才发现**的（2026-10-28）：

| # | 症状 | 判据 | 出处 |
|---|---|---|---|
| 19 | 某个能力「明明实现了却没生效」：模型不会联网、不能收图、没有思考档、折扣前的倍率不显示 | 模型 / provider 条目上有一批**不写就等于关掉**的字段：`searches`（模型级=这条自己会搜，provider 级=上游整体会搜）、`decides`（decision 模型，从 agent 列表隐藏）、`rateWas`（折扣前倍率）、`fast`、`serviceTiers`、`modalities`（图片 / 音频能力全靠它；其中 `image` 省略 **≠** 关掉，见坑 25） | HOOKS 十一之三 |
| 20 | 厂商有画图模型，插件里当垃圾过滤掉了；或者反过来，列进去之后用户在 chat 里选中报 400 | magpie **0.1.1707 起**支持插件供图（`DrawsID` + `ImagesAPI` + npm 是 `@ai-sdk/openai-compatible`）。但它**同时**留在 chat 模型列表里 —— 列不列是取舍，判据见 [`src/models.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/models.mjs) 的 `LIST_IMAGE_MODELS` | HOOKS 十一之三的「插件供图」 |
| 21 | 花一晚上追 magpie 的「每个版本」，改了一堆文档，用户那边一点变化都没有 | **判断要不要同步，看稳定渠道**（magpie 设置里那个「更新渠道：每个版本 / 稳定版」）。`curl -s "https://usemagpie.ai/api/latest?channel=stable"` 拿稳定版版本号；2026-10-28 实测：每版本 0.1.1763 / **稳定版 0.1.1327**，逐字段比对后插件相关字段**完全一致** —— 追每版本几乎全是白跑。一条命令判断：`node scripts/check-magpie-stable.mjs` | HOOKS 顶部 · UPDATING 一 |
| 22 | 卡片上每个账号都显示「剩余额度未知」，而 `usage()` 明明返回了 plan / balance / windows、也没有 error | **窗口变成 text-only 了**：**判断只看 `used`，与 `aside` 无关**（#468 更正，2026-10-29）。两种写法会丢占比：① 有 `amount`/`limit` 却没有 `used`（magpie < 0.1.1934 直接丢；≥ `1390aa458` 才用 amount/limit 推算）② `resetsAt`/`runsOutAt` 塞厂商原样时间 `"2026-10-28 23:59:59"`（解析失败 ⇒ 整条丢）。判据：`curl -s http://127.0.0.1:3425/v1/magpie/quotas`，看 `windows[0]` 有没有 `text: true` 和 ISO 形式的 `runsOutAt` | HOOKS 三 · 三条「写错不报错」的窗口规矩 |
| 23 | 有一批额度快到期了，卡片上却完全看不出来 | 用官方字段 `runsOutAt` + `runsOut`（剩余额度何时作废、损失多少），**不要拼进 `display`** —— 拼进去只是普通文字，magpie 不会当失效提醒。厂商给的时间要先转 ISO | HOOKS 三 · 规矩 ③ |
| 24 | **卡片上额度正常，路由页里这个号却是「剩余额度未知」，还总排在别人后面** | 窗口没有被路由计入：**`used` 缺省的窗口判成 `Text`，`aside: true` 的窗口路由直接跳过** —— `w.Aside || w.Text` 两个条件都会跳过，与 amount/limit 无关（#468 更正）。一条不剩 ⇒ `allowanceOf()` 返回空 ⇒ `routedAllowance` 不 ok ⇒ `weighed()` 不设 `Known`。**「不参与排序」的实际后果是「这个号在路由里不存在」**。判据：`curl -s http://127.0.0.1:3425/v1/magpie/trace` 看这个 provider 的 `known` 是 `true` 还是**字段缺失**；`~/.config/magpie/quotas.json` 的 `spans` 是 `[{}]` 还是 `[{"aside":true}]` | HOOKS 三 · 规矩 ① |
| 25 | **模型明明收不了图，却被当成能收图**：截图直发上游报 `The request model is not multimodal` / 400，或者模型回「图片无法查看」 | 模型条目的 `capabilities.input.image` **必须写成布尔值**：省略不等于 text，等于「厂商未表态」，magpie 会拿 models.dev 的裸模型 id 投票补 —— 同名模型在别家标过 `image`，这个模型就会被带成能收图。text-only 模板见 HOOKS 十一之三；反向的手动覆盖（厂商说 `false` 却勾了 `Accepts images`）在 magpie 侧暂无警告 | HOOKS 十一之三 · CHECKLIST A-14 |
| 26 | 邀请码填了、主登录也过了，但上级没拿到奖励；或「邀请码」那条登录方式点开只有一个框、后面什么都没接 | 两个原因：① 与码成对的额外参数没带（Accio 的 `sId`）—— 换码时必须一起换，见 `src/invite.mjs` 的 `write()`；② 用 `prompts` 数组串「邀请码 → 主登录」是串不起来的，必须用 `ask()`（HOOKS 四·陷阱 5） | HOOKS 四·陷阱 5 · 四之二 · `src/invite.mjs` |
| 27 | **卡片上的账号名是一串看不懂的 ID**（`iam::01a1642a…:user:hw0615…`、`urn:…`、uuid），用户以为是「显示乱码」 | `accountId` 是**名字**，不是身份：手机号（`maskPhone` 对去掉国家码后 ≥11 位的号码打码 `138****8000`；短号返回空串不显示）→ 昵称/邮箱 → **空串**（宿主回退供应商名）。内部 ID 只进 `uid`。**URN 写进 `accountId` 极难改回** —— 续期返回值是合并、插件落盘又多保留旧值，所以续期路径也要重算一遍 | HOOKS 八的「`accountId` 是名字，`uid` 是身份」· `src/account-name.mjs` 的 `resolveAccount` |
| 28 | 卡片标题写 `华为云 HUAWEI` 之后，`magpie plugin update` 报 `unrecognised dependency format: 华为云 HUAWEI` | `package.json.name` 同时是 bun 依赖键，**必须是 slug、不能有空格**；显示名写 `package.json.magpie.name`（可带空格），provider/registry 同步。旧安装按 UPDATING 的「旧版带空格依赖键」改键 + 目录 + lock，不用 rm+add | README「包名是 slug；显示名写 magpie.name」· UPDATING 迁移 |
| 29 | 仓库里写了真手机号 / 邮箱 / 本机路径，把那次提交删掉就以为没事了 | **历史里那份还在**：`git log -p`、下载任意旧 commit 都能看到。提交前跑 `node scripts/privacy-scan.mjs`（0 = 干净）；已经 push 过的要 `git filter-repo --replace-text` 重写全部历史再强推，作者邮箱顺手换 `…@users.noreply.github.com`（`git log` 会聚合作者，真邮箱=公开 QQ 号/手机号）。**改前改后 `git rev-parse HEAD^{tree}` 必须一致** —— 一致才说明「用户装到的东西没变」，只是 SHA 变了 | 本文件「八、脱敏」 |
| 30 | 登录后额度正常、模型通道却空；或两种登录方式互相串凭据 | 凭据种类只按 **运行时缓存 → `metadata.kind` → 形状探测** 判断，不按 `auth.type` 猜；uid 取不到厂商 id 时用凭据指纹，不把 token 当账号名 | `src/credential.mjs` · `tests/credential.test.mjs` |
| 31 | 非流折叠后出现 `function.name: ""`，客户端保存了不可调用的工具 | 参数/id 可先到，但流末仍无名的 tool_call 必须丢弃；若整轮只有它就抛 `status=502 / nameless=true`，有文本或命名调用则保留原答案 | `src/openai-sse.mjs` · `tests/openai-sse.test.mjs` |
| 32 | 空闲超时后下一段首块消失；或额度接口一抖卡片就没数 | reader 超时只摘等待者，在飞块入队；usage 用 SWR 返回旧成功值并后台单飞，无旧值才做有界等待 | `src/stream-reader.mjs` · `src/usage-cache.mjs` |
| 33 | 同一条厂商时间在 CI 与本地差 8 小时 | 无 zone 时间先给显式 `offset` 再转 ISO；不能让 `Date.parse` 先按宿主本地时区吃掉；自带 Z/offset 不覆盖 | `src/quota.mjs` 的 `toIso` · `tests/semantics.test.mjs` |
| 34 | 登录补任务和每日签到撞在一起，重复领奖或重复上报；两个同名账号还串成一把锁 | 同账号 single-flight 共享同一 Promise，`replayMs:0` 不回放成功；key 用 uid/凭据指纹，**不用可重名的 accountId**；签到上报用前后账单差集，缺 before 时保守 `done` | `index.mjs` · `src/checkin.mjs` |
| 35 | live 新模型继承了第一个模型的 1M 窗口/看图能力，或静态表把无权限模型补回来 | 只按相同 id 合并静态元数据；未知模型不猜，目录失败才回快照，live 缺项不补回 | `src/models.mjs` · `tests/models-adapters.test.mjs` |
| 36 | **卡片上的图标是个圆的**，四角露出深色底，和旁边别的插件不齐 | magpie 把图标画在**圆角方框**里；官网 favicon 常是「品牌徽标」，WorkBuddy 那份 `logo.svg` 里 `rect rx="20"`（40 宽画布）就是正圆。真正的**应用图标**在客户端安装包里 —— Windows exe 的 PE 资源 `RT_ICON` 存着 16~256 多档 PNG，256 那档拖出来就是官方原图：`node scripts/app-icon.mjs <installer.exe> --data-uri`。判据：**别只看 favicon**；两处都要写（`auth.icon` 与 `package.json` 的 `magpie.icon`，见 HOOKS 九之三） | `scripts/app-icon.mjs` · HOOKS 九之三 |
| 37 | **插件里的模型比厂商网页上少几个，或者倍率 / 上下文不对** | 厂商常有**两份目录**：客户端读的那份（如 `/v3/config`）更新慢，控制台 / 网页那份带完整的分角色元数据。用 [`src/catalog-union.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/catalog-union.mjs) 合并：控制台那份作**主目录**（同 id 用它），配置那份补它没有的 id 和促销表；`auto` / 补全 / 过小输出 / 生成图这些非聊天行过滤掉。**两份都读不到要抛**（调用方回退上次快照），返回 `[]` 会被宿主当成「这家没有模型」 | `src/catalog-union.mjs` · 本文件坑 17 |
| 38 | **上游偶发或固定回 403 `TM.00000001`（文案是「网络繁忙，请稍后重试」），重试和换账号都没用**；或者某个 provider 换到新网络 / 新账号后就不通 | 每个打上游的 `fetch` 都**显式**带 `User-Agent`，值是**该服务官方客户端**的 UA —— 绝不写 `<包名>/<版本号>`，也绝不让宿主的 `magpie/<version>` 透传（插件不设 UA 时它就这么上去）。官方是网页就用完整 Chrome UA；有 App / CLI 客户端就用那个客户端的 UA。判据：`node scripts/check-ua.mjs` 退出 0（`npm run check` 也卡这一条） | README「3. User-Agent 常常是硬校验」· `scripts/check-ua.mjs` |
| 39 | **插件选项拨了没反应**：开关还在模型下方，或者位置对了但拨完行为一点没变 | 三件事一起查：① `placement` 必须是**字符串** `"top"` —— `top: true` / `placement: true` / `"bottom"` 全部等于不指定；② 顶部位置要 magpie **≥ 0.1.2985**（旧版忽略这个字段，回退到模型下方，**不报错**）；③ 开关必须**在使用点实时读**（`input.magpie.option(PROVIDER, KEY) === true`）—— 切换只重拉模型列表、**不重跑工厂**，构造时缓存的值永远是旧的。**不要**加版本判断、**不要**为它新增 `auth.methods[]`。判据：`grep -n 'placement' index.mjs` 只出现 `placement: "top"`；`grep -n 'magpie?.option' index.mjs` 落在 `ask` / `authorize` / `usage` 里，不在工厂顶部 | HOOKS 四之一 · 一～三 |
| 40 | **邀请挂错人**：码填了、注册也过了，上级没拿到奖励；或者「邀请码」那栏点开什么都没接 | 四条一起查：① 缓存与解析的键必须是**稳定 uid**（如 `metadata.userId`），不是显示名（`accountId` 是打码手机号 / 昵称，改名、重登都会变）；② 首选账号没码时**回退用户预留**，不许静默换到另一个有码的账号；③ 登录方式的 `prompts` **必须非空** —— 空的时候宿主调 `authorize(undefined)`，`ask()` 里问到的东西传不进去，手填入口在真实宿主上不可达（离线测试全绿也拦不住，必须有入口级用例：`ask({})` 给问题 → `ask({invite})` → `authorize(undefined)` 仍带码）；④ `authorize()` 零出站，分享页换状态只在 `ask()`，采集只在 `usage()` / `checkin()` 且每账号每天有界。判据：`cat ~/.cache/magpie/<prefix>-invite*.json` 的键是 uid 形状（不是 `138****8000` / 邮箱 / 昵称）；`grep -rn 'get prompts' index.mjs src/` 能看见**非空数组**（`return [invitePrompt()]`，不是 `return []`） | HOOKS 四之一 · 四～七 |
| 41 | **邀请来源选了 `latest` 后不再滚动，或选了 `manual` 下次又丢回旧账号** | 选择记录只能是 `latest` / 指定 uid / `manual` 三种原值：latest 不能保存成当前 uid，manual 也必须落盘；关闭首选开关后强制 latest。`ask()` 取码，`authorize()` 用同一快照。判据：`node --test tests/invite-policy.test.mjs` 的 12 项全过 | `src/invite-policy.mjs` · `tests/invite-policy.test.mjs` · HOOKS 四之一 5b |
| 42 | **启用原项目自动提交后，同仓被重复刷质量记录，或当前质量模式未通过、远程质量仍待核、未校验、验证后被改动却提前落入错误提交** | `--commit-changes` 只在干净原项目、固定基线 `HEAD`、存在 `verifyCmd` 且当前 `qualityMode` 质量门明确通过后，以临时 Git 索引从验证快照重建树并比对摘要/树，再用 `commit-tree` + `update-ref` CAS 本地提交；只允许源码文件与测试目录夹具/快照，验证配置、锁文件、根目录非代码产物阻止提交，提交后后续失败保留实际 `commitAfter`。`audit` 禁止自动提交，`tests`/`hygiene` 无 `verifyCmd` 时不生成自动提交任务；`strict` 下远程 `pending`/`ambiguous`/超时保持待核与 `commitStatus=deferred`，待核或远端失败后重试必须保留原 `--verify-session` 与原模型，否则跳过且不提交；`lenient` 按本地 1.5 倍门槛通过后提交。仓库身份校核 `repoUrl` 与实际 git `origin`（含相对本地 remote），本地目标尚未创建时先解析最近的现存父目录，避免 Windows 短路径或目录链接把同一仓库拆成两个标识。非 git 目录按真实路径；每个仓库/状态/台账用唯一候选票据锁（同机死 PID 与异机租约可回收），默认产物按清单或发现预设/模型隔离，台账按工作区共享去重，同仓跨轮/新任务直接跳过。判据：`node --test tests/task-runner.test.mjs` 中“仓库身份”“跨轮台账”“原项目验证”“远端质量待核”“双质量门”“直接调用 runTasks”“跨进程锁”“失效锁接管”用例全过，`report.md` 的 `Auto commit` 与 `state.json` 的 `commitStatus` 一致 | `scripts/task-runner.mjs` · `tests/task-runner.test.mjs` · README「GitHub 自动会话与本地批量任务执行器」 |
| 43 | **会话收尾后插件和脚本重复发送修复请求** | 质量修复统一由 `scripts/quality-repair.mjs` 执行。运行 `node --test tests/runtime-review.test.mjs tests/quality-repair.test.mjs`，核实主会话和子代理收尾后进入空闲时上游请求数保持不变，修复脚本独立筛选会话。 | `src/loader.mjs` · `scripts/quality-repair.mjs` |
| 44 | **Pirten 返回 400「检测到 Magpie 等客户端脱敏代理用占位符替换真实内容」** | 出站前把非 Magpie 原生的 `{{...}}` 模板变量改写为 `<...>`，保留 Magpie 原生占位符；该 400 文案识别为 `sensitive_blocked` 并进入原有恢复流程。判据：`tests/continuation.test.mjs` 的模板变量中和用例与 `tests/continuity.test.mjs` 的敏感拦截识别用例通过 | `src/continuation.mjs` · `src/continuity.mjs` · `tests/continuation.test.mjs` |
| 45 | **收到停止请求时直接杀进程，或停止后还在派发待执行任务、自动换库和下一轮，未启动任务被误记失败** | 编排器监听 `stop.request` 与 `SIGINT`/`SIGTERM`，写入子进程 `--stop-file` 并等待在途任务结束，在编排状态记录 `stopped_gracefully`、`stopReason`、`stopDecision`、`startedTaskCount` 与 `notStartedTaskIds`；`task-runner` 只在取下一个任务前检查停止请求，读取停止文件里的 `reason`/`requestedAt`，已启动任务走完首轮、复核、验收、质量续审、远程结算与适用自动提交，返回值和报告记录 `stopped_gracefully`、`stopReason`、`startedTaskCount` 与 `notStartedTaskIds`，未启动任务在报告中保持 `pending`，不写入失败记录。判据：`tests/task-runner.test.mjs` 的停止文件用例通过，`oss-autopilot` 技能「优雅停止」口径一致 | `scripts/task-runner.mjs` · `tests/task-runner.test.mjs` · `oss-autopilot` SKILL「优雅停止」 |
| 46 | **Pirten 返回“今日免费额度已用完，北京时间零点恢复”后，Magpie 仍按 15 分钟冷却，账号卡片持续挂着 429** | Magpie 从 `resets_at` 读取具体重置时间，读不到中文相对描述时会按默认 15 分钟冷却且提示长期不消失。插件对匹配的 429 JSON 错误补下一次北京时间 00:00 的 Unix 秒 `resets_at`，不覆盖已有未来 `resets_at` / `resets_in_seconds`，普通 429 原样透传。判据：`tests/continuity.test.mjs` 的零点边界用例与 `tests/plugin.test.mjs` 的每日额度 429 用例通过 | `src/continuity.mjs` · `src/stream.mjs` · `tests/continuity.test.mjs` · `tests/plugin.test.mjs` |
| 47 | **Pirten 返回 400「本会话已检测到疑似密钥或登录凭据，后续请求已自动中止」绕过 `sensitive_blocked` 恢复分支，或对已冻结会话盲目原会话重试/无限轮换** | 仅匹配“疑似真实密钥”会漏掉新会话级文案“本会话因疑似含密钥或登录凭据已中止”，用 `scripts/diagnose-sensitive.mjs` 快速定位触发节点、alias 节点与 `--rewind-at` 边界；同时必须区分请求级与会话级敏感拦截：`classifyLimit` / `classifyErrorBody` 归入 `sensitive_blocked`，`isSensitiveSessionBlock` / `isSensitiveSessionErrorBody` 仅在结构化错误字段判定会话级冻结，流/非流探针透传 `sessionBlocked`；遇到会话级冻结时先执行强脱敏并省略历史工具输出，仅当正文有变化、原会话为复用会话或已做过脱敏时轮换新上游 `alias` 重试最多 1 次，避免新建空会话盲换与无限轮换，仍失败时输出会话级诊断与可执行建议。判据：`tests/continuity.test.mjs` 的会话级正反例、`tests/diagnose-sensitive.test.mjs` 与 `tests/plugin.test.mjs` 的会话级敏感恢复/上限用例通过 | `src/continuity.mjs` · `src/stream.mjs` · `src/loader.mjs` · `scripts/diagnose-sensitive.mjs` · `tests/continuity.test.mjs` · `tests/diagnose-sensitive.test.mjs` · `tests/plugin.test.mjs` |
| 48 | **`x-codex-turn-metadata` 含转义中文或 emoji 时，会话别名改写后宿主报 `Header ... has invalid value` 和 `502 Bad Gateway`** | `JSON.parse()` 后再用普通 `JSON.stringify()` 会把 `\uXXXX` 还原成非 ASCII 字符，Node `Headers` 只接受 ByteString。请求头统一使用 `stringifyHeaderJson()`，把非可打印 ASCII 的 UTF-16 码元重新编码为 `\uXXXX`，emoji 代理对不能合并成单码点。正文 metadata 继续使用普通 JSON。判据：`tests/continuity.test.mjs` 的别名改写用例与 `tests/plugin.test.mjs` 的压缩标记清理用例通过 | `src/continuity.mjs` · `src/loader.mjs` · `tests/continuity.test.mjs` · `tests/plugin.test.mjs` |
| 49 | **无人值守重启后重复开轮/重复派发、跨账号串用凭据或环境、paused 无法续跑、锁竞争或空闲克隆无限膨胀** | 多轮编排器把 campaign/轮次/槽位/`inFlight` PID/门禁/重试/替换状态原子落盘，重启从活动轮次恢复；`stop.request` 等待在途任务完成后才收尾；`paused` 保留当前活动轮、不计入完成轮数，`resume` 清门禁并继续同一轮，`strict` 下账号错配槽位以 `--retry-unresolved` 在原会话复检（失败记录也可复检）。`strict` 账号映射强制 1 对 1；每账号独立 `CODEX_HOME`/状态/清单/日志/并发额度，多账号必须各自提供 `gatewayKeyFile`（并在 Magpie 侧限定到对应 provider 账号），缺失/重复或 `isolation: "off"` 启动前拒绝；`strict` 只传单 Profile，会话 owner 解析失败或远端 `accountSource` 不一致都 fail-closed；`lenient` 不要求 Profile、不做远程账号探针或来源错配暂停，但仍要求每账号独立 `gatewayKeyFile`。实例锁丢失会中止运行且不删新锁，回收目录用唯一所有权标记隔离；supervisor 将异主机新鲜锁也判为 held 并停止重启。仓库回收只删除台账登记、位于托管 `repos/` 的直接子目录；活动、排队、`paused_*`/`stopped_gracefully` 轮、`retry_wait`/未结算槽位、替换链、失败/持锁与最小保护期内仓库保留，并清理过期 `.tmp` 与空锁目录。每轮收尾和手动 `cleanup` 均按 `minAgeMs` 回收宿主机共享编译缓存，重叠轮次以最早在途任务的启动时间计算保护期，容器模式或启动时间缺失时跳过。判据：`node --test tests/quality-orchestrator.test.mjs` 全过；`cleanup --json` 的 `removedRepos` / `skippedProtected` / `removedBuildCacheBytes` 与 `lastCleanup` 一致 | `scripts/quality-orchestrator.mjs` · `scripts/task-runner.mjs` · `tests/quality-orchestrator.test.mjs` · README「多轮无人值守编排器」 |
| 50 | **无远程接口的新 key 在默认模式下无法结算，或为了绕过远程检查误把宽松门槛当默认** | 质量门默认 `strict`：只有远程质量接口 `applicable=true`、`ok=true`、`status/verdict=pass` 且记录未撤回、内外判定一致才通过。冲突的 `pass` 和 `fail` 均归为 `unknown`，不计入远程结算分母；`skipped` / `missing` 不算通过，普通 `pending` / `ambiguous` / 临时 `error` 保留待核告警流程，`short_trajectory` / `few_user_turns` 的 `pending` 可续审。`lenient` 不调用远程质量接口与远程账号探针、不要求浏览器 Profile，不因账号错配或远端待核暂停；本地门槛按 `ceil(基础门槛 × 1.5)`：带复核用户/有效用户 `2 → 3`、无复核 `1 → 2`、助手下限 `15 → 23`、工具调用 `1 → 2`，助手 `100` 上限不变，自定义助手下限同样乘 1.5。`task-runner` / `quality-orchestrator` 支持 `--quality-mode strict|lenient`，清单 `defaults.qualityMode` / `tasks[].qualityMode` 与编排器配置 `qualityMode` 可设；状态、报告与 `recheck` 记录 `qualityMode` 并按当前模式统计 `qualityPassed` / 五分钟目标。`qualityMode` 在轮次启动时固定，配置切换只影响后续轮次。判据：`node --test tests/task-runner.test.mjs tests/quality-orchestrator.test.mjs skills/oss-autopilot/scripts/recheck.test.mjs` 的双质量门用例全过 | `scripts/task-runner.mjs` · `scripts/quality-orchestrator.mjs` · `skills/oss-autopilot/scripts/recheck.mjs` · README「GitHub 自动会话与本地批量任务执行器」 |
| 51 | **工具循环等不到用户续问而触及请求上限，或长会话在原 alias 内反复折叠把高质量上下文压坏** | 主会话和已启用的编码子代理第 50～60 次请求的阶段检查仅随完整工具结果附一次 developer 提示，按别名去重，保留工具策略。达到请求交接阈值时单用户预警只记日志。压缩或达到交接阈值（GPT 默认 85 次请求或 85 轮模型输出）后，提前交接要求旧段满足 2+15。达到会话上限（GPT 默认 100 次请求或 100 轮）后真实续问直接交接。连续工具回传在任一阈值触发后于下一组完整工具结果处交接（`turn_limit` / `tool_limit`），旧 alias 冻结，新 alias 首包携带摘要、最后一组工具和接续提示。未触发轮数或请求次数交接时，旧段达到 2+15 且复用归档前缀后的出站估算超预算，真实续问或完整工具回传在旧段计次前交接（`input_budget`）。未达标、固定节点、首包等无法交接时按预算裁剪；交接延后时当次用户续问跳过轮数折叠，仍按预算裁剪。已输出的流禁止重放。压缩和重启按指纹恢复，交接事件写入 `session_handoff`。判据为 `node --test --test-name-pattern "输入超预算|重建检查点后按出站预览|Goal 阶段检查|编码子代理在窗口|压缩重启后按旧段|连续工具请求达到 85 轮|达到 85 轮时真实用户提问|累计 85 次请求|连续工具回传在 85 次请求|工具回传达到 85 轮|阶段检查恰逢 85 轮|连续执行 205|并行工具触限|Shell 和补丁|工具搜索交接|已输出失败不重放|非 SSE 已输出|交接后按新别名" tests/plugin.test.mjs tests/stream.test.mjs` 通过 | `src/loader.mjs` · `src/continuity.mjs` · README「轮次交接与累计调用」 |
| 52 | **编排器显示已派发，子进程只预览，或同账号槽位互相覆盖状态** | 每个槽位独立启动 `task-runner --apply --concurrency 1`，清单、状态、日志与隔离目录按槽位分开。生成、槽位、账号与恢复清单共用校验和写出逻辑，覆盖前校验清单默认值，保留布尔覆盖、零次自修复和质量门槛。重复加载配置时保留 `--pr-ready` 和 `--no-verify-session`。检查 `node --test tests/quality-orchestrator.test.mjs`，核对“外部生成器”“已规范化配置”“分发和归档”“动态生成的非法任务”“中断与低质量”用例，确认解析后的 `apply` 为真、每个进程只接一个任务，慢任务结束前已有下一轮任务启动。 | `scripts/quality-orchestrator.mjs` · `tests/quality-orchestrator.test.mjs` |
| 53 | | **并发收尾时误用其他槽位或账号的结算，导致误提交、续审、换库或虚增通过率** | 工程验收前把收尾时间按账号登记到共享台账，同账号记录在 ±2 秒窗口内重叠时保留待核。账号错配统一暂停，恢复时用原会话复检。批量复核逐条使用 `quality.codexHome`。运行 `node --test tests/quality-orchestrator.test.mjs tests/task-runner.test.mjs`，检查慢验收、混合暂停、错配复检和同名会话用例。 | `scripts/task-runner.mjs` · `skills/oss-autopilot/scripts/recheck.mjs` |
| 54 | **重放历史时本地交接失配被误报成上游 100 轮限制** | 工具指纹按稳定内容校验。常规历史失配时，只有历史完整且越过原交接点的真实续问可以用摘要另起一段。压缩后的处理见第 65 项。用 `node --test --test-name-pattern "工具交接" tests/plugin.test.mjs` 检查等价重放、失配拒绝及重启续问。 | `src/loader.mjs` · `tests/plugin.test.mjs` |
| 55 | **批量隔离任务的提示词在槽位路径处提前分叉** | Codex 会在任务正文前注入含路径的技能目录和工作区信息。隔离配置关闭技能目录自动注入和子代理，首轮只前置与内置预设完全匹配的固定规则。运行 `node --test tests/container-sandbox.test.mjs` 检查跨仓库固定前缀、外部数据边界和续审参数。 | `scripts/task-runner.mjs` · `src/container-sandbox.mjs` |
| 56 | **批量质量修复重复扫描、远程轮次口径失配、误碰活跃会话或并发补同一会话** | 远程记录先一次构建完成、usage 事件与历史快照索引再逐条匹配；唯一 `task_complete` / `token_usage_record` 时间点可跨压缩后的轮次口径失配直接命中，多会话碰撞仍判 `ambiguous`，并支持 ±5 秒近完成候选；`--include-pending` 只纳入 `few_user_turns` / `short_trajectory` 的 pending 记录，`incomplete` 等不自动补轮。本地扫描仅覆盖 Codex / Claude 并使用工作线程池和增量缓存。分页续写页按 meta 会话 ID 聚合 `user` 主会话 lineage，子代理页不混入；默认 `fork` 复制当前/历史节点快照并用 `x-pirten-longrun-node` 固定原 alias，只有当前节点在记录后有后续完成助手或显式 `--rewind-at` 才 `rewind` 截到 `task_complete`，两种模式都不改原 rollout 或移动当前头。历史 handoff 节点没有 `task_complete` 时按节点链在节点结束边界截断快照并固定原 alias；节点修复的未配对工具调用、孤儿输出与活跃任务只按目标节点段检查，同一会话不同节点的记录按「会话 + 节点 alias」去重。CLI 与编排器默认共享状态，按客户端和会话跨批去重，派发前比较完整事件摘要。同账号串行，429 或暂停后停止该账号派发。`applied` 要求追问一致、有效回复、正常收尾及 2+ 用户、15 至 100 助手轮次，`partial` 禁止自动重试，唯一未撤回的远端 `pass` 仅确认一次。自定义 `--codex-home` 透传为 `CODEX_HOME`；`--all-accounts` / `--key` 按 `sessions.json` owner 校验账号并切换到所属账号 repair-home。30 分钟内仍有写入的未收尾会话按活跃跳过，超时且无残留工具调用的孤立中断会话按空闲处理。运行 `node --test tests/quality-repair.test.mjs tests/quality-orchestrator.test.mjs` 核对匹配、策略、重试、限流和远端验收。 | `scripts/quality-repair.mjs` · `tests/quality-repair.test.mjs` |
| 57 | **旧版工具交接缺少 replay 指纹，或重建历史导致 replay 指纹失配，重放被本地拒绝** | 精确 hash 受脱敏和元数据序列化影响，只有新版状态带归一化 `replay`；客户端从 rollout 重建历史时还会丢掉空工具输出块，使 `replay` 也复现不了。需显式开启 `allowLegacyHandoffRecovery`，且必须保留交接索引、完整工具配对与真实用户历史校验，不能无条件放过 `handoff_mismatch`。运行 `node --test --test-name-pattern "旧工具交接|重建历史" tests/plugin.test.mjs`。 | `src/loader.mjs` · `src/options.mjs` |
| 58 | **Pirten 返回 400「本会话已检测到企业内部项目或版权限制内容，会话已中止」仍被当作普通错误，或企业/版权内容误触上游导致连续 fail** | 将新文案单独归类为 `restricted_content`，直接返回会话冻结提示且不轮换 alias 重试；`contentGuardMode` 默认 `redact`，在发往 Pirten 前检测常见版权/保密声明、私有仓库标记、禁止提交内容、企业内网/内部项目及 `contentGuardTerms`/`contentGuardPatterns`。`block` 本地返回 400 并报告命中的字段、规则与字符数；`redact` 用空格替换命中片段且不新增 `{{...}}` 占位符。判据：`node --test tests/continuity.test.mjs tests/continuation.test.mjs tests/plugin.test.mjs` 相关用例通过 | `src/continuity.mjs` · `src/continuation.mjs` · `src/loader.mjs` · `src/options.mjs` · README「插件参数」 |
| 59 | **Neon 选对模型却走了 GPT 路径** | Magpie 优先采用 loader 基址。用 Gemini 分组密钥单独登录，按账号同时选择模型目录和 `/v1beta` 基址。Gemini 生成请求按独立的轮数、请求次数与预算交接，工具结果全部到齐后保留原生签名组，`countTokens` 不占用会话。运行 `node --test tests/mount.test.mjs tests/plugin.test.mjs` 核对目录、原生路径、跨分组请求和重启续接。 | `src/context.mjs` · `src/loader.mjs` |
| 60 | **前导环境块吞掉真实请求，工具交接失效或离线轮数偏差** | 按原文拼接用户文本块，再用 `userRequestText` 识别合并消息。LF 和 CRLF 检查点均按历史处理。工具结果后的推理项不截断响应，重复用量 ID 只对相同响应去重。运行 `node --test tests/continuation.test.mjs tests/plugin.test.mjs tests/quality-slices.test.mjs tests/agent-sessions.test.mjs` 检查主动交接、`call_100` 兜底和轮数。 | `src/continuation.mjs` · `scripts/quality-slices.mjs` |
| 61 | **账号暂停 403 后并发补位造成连锁失败** | 按北京时间记录账号最晚恢复时间，每次派发和续跑前检查。会话屏蔽只禁止复用对应 ID。运行 `node --test --test-name-pattern="账号暂停|安全策略屏蔽" tests/task-runner.test.mjs tests/quality-orchestrator.test.mjs tests/quality-repair.test.mjs` 核对跨槽位暂停、重启和限并发恢复。 | `scripts/task-runner.mjs` · `scripts/quality-orchestrator.mjs` · `scripts/quality-repair.mjs` |
| 62 | **自定义状态目录后找不到修复记录或账号归属** | 统一通过 `defaultStateDir(env)` 解析，显式目录优先于 Windows 本地应用目录和 Linux/macOS 的 XDG 目录。运行 `node --test --test-name-pattern="状态根目录|历史补轮复用" tests/continuity.test.mjs tests/quality-orchestrator.test.mjs` 检查。 | `src/continuity.mjs` · `scripts/quality-repair.mjs` · `scripts/pirten-quality.mjs` |
| 63 | **长会话追加后反复重建归档** | 先还原上次出站的工具摘录再核算预算。阶段检查只占当次预算，旧归档和原生消息共用裁剪目标。上下文超限重试成功后只复用归档前缀，后续追加恢复正常预算。仅在当前会话最新请求成功完成时保存前缀。运行 `node --test tests/budget.test.mjs tests/plugin.test.mjs` 验证。 | `src/loader.mjs` · `src/budget.mjs` |
| 64 | **一个 Worker 被「收尾审阅 / 全面排查 / 修复发现的问题」拖到 100+ 助手轮，最后卡在 assistantTurns 上限** | 任务必须是有限交付物：1 个明确缺陷/交付物 + 具体文件/符号 + 可执行验收 + 完成即停止；首轮后最多 1 轮聚焦复核，只跟进具体 diff 或报错。`evaluateTaskDispatchComplexity` 对 `open_ended_task` 在 `track send`、`mission enqueue` 与 `mission assign` 硬拒绝，且 `--allow-low-complexity` 不可绕过；自动挖题生成的标题也必须为有限任务。判据：`node --test tests/issue-leader.test.mjs tests/leader-mission.test.mjs tests/mission-discover.test.mjs` 的开放式任务拒绝与有限任务放行用例全过，`discoverRepoHotspots` 生成的每个任务都能通过门禁。 | `src/issue-leader.mjs` · `src/leader-mission.mjs` · `src/mission-discover.mjs` · `skills/oss-autopilot/SKILL.md` |
| 65 | **上下文压缩后原会话持续报 `handoff_mismatch`，无法继续** | 插件接管压缩时，`rememberHistory` 在旧交接点失配后仍登记摘要指纹和轮次基线，不缓存未核验尾部。Magpie 单独指定 Codex 压缩模型会绕过插件。摘要提取和外部格式校验都要先解析前置环境说明，摘要指纹统一换行。失配仅允许用单份、未归档的标准 Codex 摘要自动续跑或在真实续问处开新段，禁止覆盖待核对摘要、复用旧别名或重放已归档摘要。运行 `node --test --test-name-pattern "压缩请求历史形态变化|交接后的压缩只接受|Magpie 单独指定 Codex" tests/plugin.test.mjs`。 | `src/continuation.mjs` · `src/loader.mjs` · `tests/plugin.test.mjs` |
| 66 | **独立运行时本地已收到请求，但上游立即返回 Cloudflare 403 `restricted region`** | Node `fetch` 默认不读取 Windows 系统代理。独立运行时启动时通过 `applyNodeProxyFromEnv` 解析环境变量或系统代理，临时注入 `http.setGlobalProxyFromEnv()` 并恢复调用环境，保留回环直连。判据：`node --test tests/standalone-runtime.test.mjs` 与真实单 Worker 全流程通过。 | `src/proxy.mjs` · `src/runtime.mjs` · `tests/standalone-runtime.test.mjs` |
| 67 | **清单为 `null` 或中文文件中的断链被门禁放过** | 合规检查拒绝非对象清单；文档检查用 `git ls-files -z` 读取原始文件名并报告损坏清单；评分卡区分清单缺失、解析失败和缺少注册表条目。判据：`node --test tests/script-gates.test.mjs`。 | `scripts/check.mjs` · `scripts/check-docs.mjs` · `scripts/score.mjs` · `tests/script-gates.test.mjs` |
| 68 | **子代理经分组或强制改派回到 Pirten，或 T3 委派子代理继承并显示 Pirten** | 直连 API 会跳过 `onAccount`，`onProvider` 的拒绝也无法终止请求。T3 Code 在 `delegate_task` 调用返回时记录子线程模型，早于子线程首个请求；LongRun 开启子代理支持后在流式 `response.output_item.done` 与非流式 `onResponse` 中为省略、空值、`t3-thread` 或指向 Pirten 的 `target.model` 写入 `subagentModel` 与配置的推理强度，显式外部模型和其他供应商保持原样。用 `node --test --test-name-pattern="子代理" tests/plugin.test.mjs` 验证混合组、强制改派、回落拦截及 T3 委派改写。 | `src/subagent-hooks.mjs` · `src/subagent-routing.mjs` · `src/loader.mjs` |
| 69 | **同一自定义工具分段返回导致配对失败** | 校验和交接前仅在连续工具结果中按调用 ID 合并 `custom_tool_call_output`，跨消息的孤立结果仍拒绝。运行 `node --test --test-name-pattern="自定义工具的分段结果" tests/plugin.test.mjs`。 | `src/continuation.mjs` · `src/loader.mjs` |



---

## 三、命令

```bash
# 合规检查 —— 退出码非 0 就是不合规，别靠眼睛看
node scripts/check.mjs              # 检查当前目录（严格：占位符会失败）
node scripts/check.mjs ../my-plugin # 检查别的仓库
npm run check:template              # 仅脚手架自身：允许「未命名」占位符

# 出站 User-Agent —— 0 = 合规，2 = 有违规（打印 文件:行 + 值 + 修法）
#   上游按 `<product>/<version>` 认「第三方客户端」回 403 TM.00000001（文案是「网络繁忙」）；
#   而插件不显式设 UA 时，宿主会把 `magpie/<version>` 原样透传上去。坑表第 38 条。
node scripts/check-ua.mjs .
node scripts/check-ua.mjs ../my-plugin

# 打包面预演：README / CHANGELOG / docs 在不在包里
npm pack --dry-run

# 包名撞车检查（撞了 = magpie 的「更新」会装成别人的包）
npm view <包名> version

# 语义测试 —— check 查「形状」，它查「语义」（free 三分支 / 三态降级 / 404 vs 401 / 流式 usage）
node --test

# 多轮无人值守：单次推进 / 守护 / 查看 / 恢复 paused / 优雅停止 / 回收空闲克隆、临时副本与编译缓存
node scripts/quality-orchestrator.mjs run --campaign <dir> --config campaign.json
node scripts/quality-orchestrator.mjs run --campaign <dir> --config campaign.json --quality-mode lenient
node scripts/quality-orchestrator.mjs supervise --campaign <dir> --config campaign.json --max-restarts 0
node scripts/quality-orchestrator.mjs status --campaign <dir> --json
node scripts/quality-orchestrator.mjs resume --campaign <dir>
node scripts/quality-orchestrator.mjs stop --campaign <dir> --reason "maintenance"
node scripts/quality-orchestrator.mjs cleanup --campaign <dir> --json
node scripts/task-runner.mjs --tasks tasks.json --quality-mode lenient --apply --verify-session

# 维护检查 —— 改了代码有没有 bump、bump 了有没有打 tag、CHANGELOG 有没有这一节
#   六条全不报错，但后果同一个：用户永远拿不到新版。发布前必跑。
node scripts/check-maintenance.mjs

# action 版本 —— 本仓库不装依赖机器人，这件事写在协议里
#   平台上的依赖机器人只扫 .github/workflows/**，**扫不到 .github/actions/*/action.yml**
#   里的 uses —— 而这条恰好是复合 action 自己的运行时依赖。
#   0 = 都在最新 major；2 = 有落后（打印 文件:行号）；1 = 查不到（网络 / 限流：等于没判断，不是「没问题」）
GITHUB_TOKEN=$(gh auth token) node scripts/check-actions.mjs

# 显示名（magpie.name，中文 + English）与 npm 包名不同时发布
#   模板自带 scripts/publish-npm.mjs（PUBLISH_AS = magpie-plugin-scaffold）；
#   派生仓库由 create.mjs 生成自己的 PUBLISH_AS。
#   CI 的 release.yml 会自动检测并调用它；必须配 NPM_TOKEN，没配会显式失败（不是 exit 0 假绿）。
npm run publish:npm

# 受控发布：PR 合并进 main 后 release.yml 自动校验 → 打 v<version> tag → 建 Release → 发 npm
#   不需要本地打包或推 tag；手动补发已有版本用 workflow_dispatch（tag + publish_npm）
gh workflow run release.yml -f tag=v0.1.8 -f publish_npm=true

# 手工应急（默认流程不用）：脚本不推 main，只在已合并提交上推 tag
node scripts/release.mjs             # 预演：已合并 HEAD + 检查 / 测试 / pack，什么都不改
node scripts/release.mjs --yes       # 真做：tag + Release（要 GITHUB_TOKEN 才建 Release）
node scripts/release.mjs --yes --npm # 再加 npm publish

# 重新提取 magpie 二进制里的钩子契约（核对 HOOKS.md 用）
python extract-contract.py [magpie 可执行文件]

# magpie 升级后必做：重新提取 + 自动找出 HOOKS.md 漏写的字段
python extract-contract.py && node scripts/contract-diff.mjs
#   退出码 2 = 有差集（列出前 40 个）。挑「不写会关掉某个能力」的补进 HOOKS 十一之三。

# 该不该跟着 magpie 升级动这份文档？**看稳定渠道，不看每版本渠道**
node scripts/check-magpie-stable.mjs
#   0 = 基线就是当前稳定版，不用动；2 = 稳定版变了，按它打印的三步走
#   裸查：curl -s "https://usemagpie.ai/api/latest?channel=stable"

# 模型「说自己能收图」是不是真的？发一张写着字的内嵌图问它，按回答分四类
#   假声明 = magpie 当它能收图、直发上游，而上游答「看不见」或直接拒绝（坑 25）
node scripts/probe-vision.mjs                 # 测网关 /v1/models 里的每个模型
node scripts/probe-vision.mjs --vision-only   # 只测设置里那个识图模型
node scripts/probe-vision.mjs <provider/model> …
#   退出码 2 = 有假声明；只读本机网关与 settings.json，不改任何配置

# 卡片图标：厂商官网的 favicon 多半是圆形品牌徽标，magpie 画在圆角方框里会四角留空（坑 36）
#   真正的应用图标在客户端安装包里（Windows exe 的 PE 资源 RT_ICON）
node scripts/app-icon.mjs <installer.exe>                # 列出包里的图标尺寸
node scripts/app-icon.mjs <installer.exe> --data-uri     # 直接出 magpie 的 icon 字段值
node scripts/app-icon.mjs <installer.exe> --size 256 --out icon.png
#   只认 PNG 编码的图标（老式 BMP 图标不处理，退出码 2）；
#   走的是资源树不是 PNG 签名，所以不会把安装包的界面插图当成图标
```

---

## 四、两个交付门

**门 1 · 代码交付**（给用户能装之前）

```
□ node scripts/check.mjs 退出码 = 0
□ CHECKLIST.md 的 A 表全勾（check 脚本查不到的那部分）
□ 五个 TODO 的语义按 HOOKS.md 对过一遍，不是「能跑就算」
```

**门 2 · 发布**（说「已发布」之前）

```
□ CHECKLIST.md 的 B 表全勾
□ 五条验证都跑过（含 check-maintenance.mjs）：npm 版本 / tarball 内容 / 本机 magpie 认得 / Release 在
```

⚠ **没过门 2 不许说「已发布」。** 只 push 过就说已发布，是在用印象代替验证。

---

## 五、长大之后：从单文件到 `src/`

本模板刻意是**单文件入门**（九个钩子一屏读完，五个 TODO 在底部）。但插件一旦有登录、
缓存、多账号、签到…就会长。四个真实插件的实测形态是这样：

| 仓库 | `index.mjs` | `src/` | `tests/` |
|---|---|---|---|
| 本模板 | 569 行 | 28 文件 / 5,331 行 | 28 |
| `magpie-magicrew-auth` | **86** | 27 文件 / 7,773 行 | 17 |
| `magpie-officeace` | 383 | 8 文件 / 1,566 行 | 2 |
| `magpie-loomy-auth` | 611 | 9 文件 / 1,905 行 | 4 |
| `magpie-today` | 715 | 18 文件 / 2,812 行 | 7 |

结论：**`index.mjs` 只做装配，实现全在 `src/`** —— 最成熟的那个（magicrew）index 只有 86 行。

已经备好 28 个 `src/` 模块（前四块四个插件里 4/4 都有；其余来自社区与当前真实启用插件的择优回收，
2026-11-03 的 17 项启用清单、哈希对照与排除边界见 [RECYCLING.md](./RECYCLING.md)）：

| 文件 | 里面写什么 | 为什么单独拎出来 |
|---|---|---|
| [`src/http.mjs`](./src/http.mjs) | `CODES` / `errorResponse` / `errorText` / `retryAfter` / `isLoginBroken` | 统一错误出口与保守登录失效判定；401 模型错误、403 权限/WAF 不杀账号 |
| [`src/status.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/status.mjs) | `classifyRefusal` / `rewriteRefusal` / `upstreamText` | 只读 400/422 clone；超时→504、暂不可用→503，余额/渠道/模型/限流各自分流；SSE 与 schema 原样放行 |
| [`src/credential.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/credential.mjs) | `rawCredentialOf` / `fingerprint` / `credentialKindOf` / `uidOf` | 凭据种类只看 cached → metadata → shape；厂商 shape/API 注入，不进通用层 |
| [`src/oauth-device.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/oauth-device.mjs) | `requestDeviceCode` / `pollDeviceToken` / `refreshAccessToken` | RFC 8628 标准设备码状态机；slow_down +5 秒、总 deadline、abort、刷新不误判失效 |
| [`src/checkin.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/checkin.mjs) | `billKey` / `isPositiveGrant` / `reconcileCheckin` | 前后账单差集区分 claimed/done；缺 before 保守，不重复计算一次性奖励 |
| [`src/stream-reader.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/stream-reader.mjs) | `createStreamReader` / `read` / `cancel` | 空闲超时不取消在飞 read、不丢迟到块；done/error 重放且只在有等待者时拉取 |
| [`src/refresh-lock.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/refresh-lock.mjs) | `createRefreshLock` / `run` / `clear` / `sweep` | 一次性 refresh_token 的并发闸：同 key 合并、成功回放 60 秒、失败可重试；键必须是凭据身份 |
| [`src/oauth-pkce.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/oauth-pkce.mjs) | `generatePkce` / `randomState` / `startLoopback` | OAuth PKCE S256 + 127.0.0.1 loopback：state/Host 校验、错误 path 404 不结束、错误 state 400 可重试、超时/abort/close |
| [`src/model-context.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/model-context.mjs) | `createModelContext` / `contextOf` / `clear` / `size` | 查 `~/.cache/magpie/models.json` 的真实上下文；查不到返回 fallback / undefined，不猜 |
| [`src/openai-sse.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/openai-sse.mjs) | `parseSse` / `readSseEvents` / `openAIEvents` / `foldOpenAI` | SSE 帧解析 + 非流折叠；CRLF / 多行 data / BOM / UTF-8 跨块 / 32 MiB / tool_calls 分片 / usage 帧 |
| [`src/usage-cache.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/usage-cache.mjs) | `createUsageCache` / `read` / `readSWR` / `publicUsage` / `exhausted` | 成功 60 秒 / 失败 5 秒；stale 立即返回 + 后台单飞，无旧值有界等待；无读数时 `exhausted` 放行 |
| [`src/request-rewrite.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/request-rewrite.mjs) | `rewriteJsonBody` / `ensureStreamUsage` / `clampMaxTokens` / `stripModelPrefix` / `stripHopHeaders` | identity 快路径；改 body 后必须去掉 `content-length` / `content-encoding`；工具 schema 不动 |
| [`src/tool-schema.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/tool-schema.mjs) | `truncateToolName` / `truncateToolNames` / `loosenToolSchema` / `adaptToolList` / `rewriteToolSchema` / `createToolSchemaAdapter` | 工具名超长截断（保持唯一）+ 工具 schema 兼容改写（`additionalProperties` 非布尔→`true`、删 `items:{}`、`items` 子树摊平且不留空 `{}`）；**默认关闭、只作显式 adapter** —— 会放宽用户 schema，与 `request-rewrite.mjs` 的「工具 schema 绝不改」是两套取舍，别同时挂 |
| [`src/api.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/api.mjs) | `headersFor` / `read` / `get` / `asModelError` / `asSignInExpired` | 错误语义只在一处定义 —— 401 与 404 混用会打死整个账号 |
| [`src/models.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/models.mjs) | `buildModels` / `assignSlugs` / `upstreamModelId` / `mergeModelMetadata` | 三态降级 + slug/code 映射；只按同 id 继承元数据，未知模型不猜、不补回权限表 |
| [`src/chat.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/chat.mjs) | `passThrough` / `withUsage` / `singleShotToSSE` / `normalizeUsage` | 流式三坑：读干流、漏 `include_usage`、`stream:false` 不被接受 |
| [`src/store.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/store.mjs) | `fileOf` / `readJson` / `writeJson` / `calendar` + 快照 / 登录态 / 标记 | 只写 `~/.cache/magpie`；独立临时名 + 0600/0700 + 原子替换；日键按厂商时区 |
| [`src/quota.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/quota.mjs) | `usageWindow` / `usage` / `toIso` / `QuotaShapeError` | **把「写错不报错、但 GUI 和智能路由会坏」的五类窗口写法变成运行时错误** —— 见下方的表 |
| [`src/invite.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/invite.mjs) | `createInviteStore` / `inviteHint` / `resolveInvite` / `makeInviteMethod` | 邀请码只能在登录 URL 上带、事后补不了；而 `prompts` 是静态数组，串不起「填码 → 主登录」—— 只有 `ask()` 能 |
| [`src/invite-policy.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/invite-policy.mjs) | `createInvitePolicy` / `INVITE_PREFERRED_OPTION` | `inviteSource` 下拉 latest / 指定 uid / manual，分别记忆；`ask()` 按所选账号取码，`prepare()` 给 `authorize()` 同一快照，零出站 |
| [`src/desktop-import.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/desktop-import.mjs) | `hasDesktopLogin` / `decryptChromiumV10` / `importDesktopLogin` | 厂商有桌面客户端时，这是**唯一不弹浏览器**的登录路；DPAPI + AES-GCM 的边界（v11/v20 解不开）必须写在代码里 |
| [`src/account-name.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/account-name.mjs) | `maskPhone` / `looksLikeIdentifier` / `accountLabelOf` / `resolveAccountLabel` / `resolveAccount` | 换码响应没有账号名 ⇒ 卡片只能显示「Signed in」；补一次 userinfo 就行，但**失败不能阻塞登录、不能编造**。手机号（去掉国家码后 ≥11 位）一律打码，短号返回空串；内部 ID（`iam::…` / URN / uuid / `hw…`）**不许当名字** —— 它们进 `uid`，名字取不到就是空串 |
| [`src/rotation-captcha.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/rotation-captcha.mjs) | `encodeAngle` / `createRotationCaptcha` / `solveRotationCaptcha` / `createCookieJar` | 「旋转图片对正」的验证码：角度编码是从前端反出来的（实测 4 组提交正向穷举唯一命中）；`acw_tc` WAF cookie 不带回去会回「客户端信息不匹配」；判角不可信要换图而不是硬撞 |
| [`src/vision-clock.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/vision-clock.mjs) | `readVisionModel` / `decideDegFromImage` / `clockToDeg` / `clockSpread` | 用用户自己在 magpie 里选的识图模型判「主体朝几点」；两个判官并行 + 分歧阈值；`max_tokens` 是给推理留的（400 会饿死答案） |
| [`src/local-browser.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/local-browser.mjs) | `readLocalCreds` / `credsNear` / `leveldbText` | 用户在自己浏览器里登录过时，直接读 localStorage 的 leveldb —— 不开窗、不弹浏览器；跨 origin 必须截断，否则 A 站 jwt 会配到 B 站 org |
| [`src/browser-login.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/browser-login.mjs) | `browserCandidates` / `findBrowser` / `chromiumLogin` / `selectCookies` | 需要用户在网页里登录时，开一个一次性 Chromium profile 从 CDP 取 Cookie；国产浏览器也要覆盖，Windows 注册表 App Paths 优先 |
| [`src/tempmail-client.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/tempmail-client.mjs) | `createTempMailbox` / `waitTempCode` | 邮箱验证码自动登录的一次性地址；域名有黑名单（`maxxspace.com` 被 magicrew 拒），换厂商先用真实请求确认 |
| [`src/catalog-union.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/src/catalog-union.mjs) | `catalogRows` / `isChatLike` / `mergeCatalogs` | 厂商有两份模型目录（客户端配置 + 控制台）时：控制台那份作主目录（元数据新），配置文件补 id 和促销表；非聊天行过滤掉；两份都读不到要抛 —— 返回 `[]` 会被当成「这家没有模型」（坑 37） |
| [`tests/semantics.test.mjs`](https://github.com/MYCF711/magpie-plugin-scaffold/blob/v0.3.15/tests/semantics.test.mjs) | 语义锁（含额度窗口 / accountId 规则） | `check.mjs` 查不到的那部分，只有它能拦 |
| [`tests/mount.test.mjs`](./tests/mount.test.mjs) | 入口唯一函数导出 / 九钩子 / config 模型 / loader / usage 形状 | 模块测试全绿也拦不住「index 改坏了」 |

**为什么 `src/quota.mjs` 值得单独一个文件**：额度窗口是 magpie **画卡片**和**智能路由排序**的同一个输入。
写错不会崩，只会让卡片显示「剩余额度未知」、让这个号在路由里被当成不存在 —— 用户以为插件坏了，
插件作者在日志里什么都看不到。这个构造器把五类写法直接变成 throw：

| 写法 | 不拦的后果 | 构造器的行为 |
|---|---|---|
| 缺 `used`（且没有 amount/limit） | 窗口判成 `Text`，**路由不计入** ⇒ 一条不剩时该号在路由里不存在（坑 24） | 抛，要 text-only 必须显式 `textOnly: true` |
| `aside: true` 又给 `amount`/`limit` | 分母就是余额本身，算出来永远「剩余 100%」—— 看着漂亮、含义是错的 | 抛 |
| 钱包型（`balance`）又给 `used` | 被当占比读，余额显示错 | 抛 |
| `resetsAt` 塞厂商原样时间 | 解析失败，整条窗口被丢掉（坑 22） | 抛 |
| 所有窗口都是 `aside` / `textOnly` | 路由一条都不读 ⇒ 这个号在路由页「剩余额度未知」且排在已知账号之后 | `usage()` 抛 |
| `span` 不是正整数 | 窗口长度算错，重置时间显示乱 | 抛 |

**拆分示例**：[`examples/split/`](./examples/split/) 把「index 只装配」这件事摆了一遍
（三个钩子各占一个文件 + 一个 40 行的 index）。钩子只有三种形态，其余五个照同一规则搬。

**什么时候该搬**（出现任一情形就搬，别等）：

- 某个钩子函数超过 60 行，或同一个 `fetch` 在三个钩子里重复出现 → 抽 `src/api.mjs`
- 需要在两次调用之间记住东西（token、快照、当天做过的标记）→ 加 `src/store.mjs`，
  **文件名里必须带账号**（坑 16）
- 开始有第二个账号进来 → 先查有没有模块级变量在存 per-account 状态

---

## 六、文档地图

| 文件 | 管什么 | 什么时候读 |
|---|---|---|
| [GUIDE](./GUIDE.md) | **说明书主线**：30 分钟，拿模板 → 改身份 → config → auth → models → usage/checkin → 自检 → 打分 → 发布 | **第一次做插件时，从头读** |
| [RECYCLING](./RECYCLING.md) | 真实启用插件清单、通用代码来源、已有模块哈希对照与回收/排除边界 | 要从另一个插件搬代码进模板时先读 |
| [OFFICIAL-SOURCES](./OFFICIAL-SOURCES.md) | **官方 22 个锚点 → 本仓库的映射**；每条结论的官方出处 + 版本基线 + 我们补的 8 条 | 想知道「这条规矩官方有没有写」时 |
| [SCORING](./SCORING.md) | 100 分怎么算、80 分卡在哪、`node scripts/score.mjs` | 交付前自评时 |
| [README](./README.md) | 这个模板的设计原则：最小交付面、九项清单、三条铁律、常见坑 | 开工前 |
| [HOOKS.md](./HOOKS.md) | 21 章钩子契约（**字段级**：少写/写错会怎样。官方文档讲行为，两者并用；`auth.checkin` 已于 v0.1.1582 补进官方文档） | 写代码时按钩子查 |
| [MULTI-PROVIDER.md](./MULTI-PROVIDER.md) | 一个包两个供应商（国内/国际）：判据、骨架、五条铁律 | 只有多站点时 |
| [UPDATING.md](./UPDATING.md) | 功能分支 + PR + `rules` 门禁、进 main 后的受控发布、用户怎么拿到 | **每次发布前** |
| [README-TEMPLATE.md](./README-TEMPLATE.md) | 插件介绍页模板（用户只看它决定装不装） | 写 README 时 |
| [CHECKLIST.md](./CHECKLIST.md) | 两张勾选表：交付前 / 发版前 | 两个交付门 |
| [CHANGELOG.md](./CHANGELOG.md) | 本模板自己的更新记录（格式即范例） | 找「为什么这样改」 |

---

## 七、这份文件的维护规矩

1. **任何一份专档新增/改写一条「会静默出错」的结论，就在第二节加一行**（症状 → 判据 → 出处）。
   不加的后果：这份表会慢慢过期，而 AI 会照样信它。
2. 第二节只放一句话判据，**论证留在出处那一份**。别在这里复制长段落 —— 两份会打架。
3. 新增一份文档，就要在第五节加一行，并说明「什么时候读」。
4. 判据要能**当场验证**（能跑的命令、能看的字段）。写不成判据的，是感想，不是规矩。

---

## 八、脱敏：公开仓库前必须做

> **公开仓库 = 永久。** 把带真手机号的那次提交 `git rm` 掉、或者「下次提交里删掉」都不算数 ——
> 历史里那份还在，任何人 `git log -p`、下载任意旧 commit、`git show <sha>:file` 都能看到。
> 这一节是 2026-11-02 全量清理 31 个仓库后立的规矩：那次 16 个仓库、214 个文件命中。

### 8.1 必须脱的（按后果排序）

| 类 | 例子 | 为什么必须 |
|---|---|---|
| **真凭证** | `ghp_…` / `sk-…` / `eyJ…` JWT / 私钥 / 带值的 `Cookie` | 等于账号被人用；**公开即视为已泄露，只能轮换**，删掉不算 |
| **个人身份** | 手机号（含 `+86 189 7009 8051` 这种空格写法）、邮箱、QQ / 微信号 | 会被爬；**协作者提交里也有别人的 PII**，一并处理 |
| **内网 / 本机** | `192.168.x.x`、`10.x.x.x`、`C:\Users\<登录名>`（含 `ADMINI~1` 短名、`/c/Users/…`）、自己起的密钥目录（`D:\<密钥目录>`） | 机器指纹 + 内网拓扑 |
| **业务敏感** | 上游账号 `user_id`、未公开的接口地址 / 封顶 / 倍率 | 商业信息 |

**不用脱的**：相对路径、产品约定的端口（19499 / 8188）、示例域名（`example.com`、`a@b.co`）、
已经打码的串（`138****8000`）。这些在文末的 `ALLOW` / `MAIL_OK` 里放行。

### 8.2 怎么脱（占位符约定）

| 原值 | 文档（`.md`） | 代码 / 测试 |
|---|---|---|
| 手机号 | `<PHONE>` | `13800138000`；掩码样例统一 `138****8000` |
| 邮箱 / QQ | `<EMAIL>` / `<QQ>` | `user@example.com` / `100000000` |
| 本机登录名 | `<HOME>` | `C:\Users\<user>` |
| 仓库 / 工作区绝对路径 | `<WORKSPACE>` / `<REPO>` | **保留盘符形状**：`D:\workspace\…` |
| 密钥目录 | `<KEYS>` | `D:\keys` |
| 内网主机 | `<LAN_HOST>` | `<LAN_HOST>` |
| 凭证 | `<JWT>` / 从环境变量读 | 同左 |

两条踩过的坑：

1. **代码里别一律换成 `<WORKSPACE>`** —— 「路径必须是绝对路径、必须带盘符」这类断言会当场变红（`dsh-GOkifu-compact` 的 A7/A8 就是这么红的）。只换尾部，保留 `D:` 和分隔符。
2. **换假值后要同步改断言，且不同真号不能都换成同一个**：同一个文件里出现两个真号时，都变成 `13800138000` 会让两条掩码断言自相矛盾（`138****8000` ≠ `181****0632`）。

### 8.3 判据（能跑的命令）

```bash
node scripts/privacy-scan.mjs            # 扫已跟踪 + 未跟踪（不含 .gitignore）；0 = 干净
node scripts/privacy-scan.mjs --staged   # 提交前只扫暂存区
```

挂成 pre-commit（推荐，一行）：

```bash
printf '#!/bin/sh\nexec node scripts/privacy-scan.mjs --staged\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit
```

### 8.3b 本地钩子：把 CI 的前置条件挪到推送之前

只挂脱敏还不够 —— CI 的五步（check / test / docs / privacy / pack）本地漏跑任何一步，推送后就是红一次、一封邮件、一轮返工。一条命令装两个钩子：

```bash
node scripts/install-hooks.mjs
```

| 钩子 | 什么时候跑 | 跑什么 | 实测 |
|---|---|---|---|
| `pre-commit` | 每次 `git commit` | `privacy-scan --staged`（只扫暂存） | 毫秒级 |
| `pre-push` 快档 | 每次 `git push` | `check` + `privacy-scan` | 0~1 秒 |
| `pre-push` 全档 | **合入点**：推 `main` / `git push -u` 首次推新分支 / `PLUGIN_FULL=1` | 快档 + `npm test` + `check-docs` + `pack --dry-run` | 约 3~5 秒 |

钩子模板在 `scripts/hooks/`（改模板后重跑 `install-hooks.mjs`，别手改 `.git/hooks/` 里的副本）。逃生门只跳过这一次：`PLUGIN_SKIP_HOOK=1 git push`。

**为什么分级**：分支是测试版通道，WIP 迭代会推很多次；把「只有合入点才等 3~5 秒」和「每次推送都等」分开，钩子才不会被绕过。派生项目长大后 `npm test` 会变慢，这条分级的价值才显出来。

**CI 的触发面**（`.github/workflows/ci.yml`）默认是 `push: branches: ["**"]` —— 模板自己要跑自测，所以对全部分支生效。派生仓库嫌分支推送太吵，可以把它收窄成 `[main]`：PR 仍然会跑 `rules`，只是不再为每次 WIP 推送消耗 runner 和通知。

### 8.4 已经 push 上去了怎么办

按这个顺序，别跳步：

1. **先轮换凭证**（token / 密码 / 会话）。重写历史不等于别人没抓过。
2. `git filter-repo --mailmap <map> --replace-text <rules>`
   —— `--mailmap` 顺手把作者邮箱换成 `…@users.noreply.github.com`；`--replace-text` 的规则是 `旧值==>新值`，正则写 `regex:…==>…`。
3. **对比 HEAD 的 tree 哈希**：改前改后 `git rev-parse HEAD^{tree}` 必须一致。一致才说明「用户装到的东西没变，只是 SHA 变了」；不一致就是误伤了当前版本，先回滚。
4. **force push 全部 refs + tags**。受保护分支要先临时关保护（`gh api -X DELETE repos/<o>/<r>/branches/<b>/protection`），推完按原样 `PUT` 回去 —— `enforce_admins` / `required_status_checks.contexts` 这些要逐个还原，别只把开关打开。
5. **归档仓库**推送会被拒（`remote: This repository was archived so it is read-only` → 403）：先 `PATCH {"archived":false}`，推完再 `true`。
6. **告知还在用的人重新 clone**：SHA 全变了，旧 clone 里的 commit 对不上，`git pull` 会打架。

### 8.5 为什么这条要进 AGENTS

因为它是**唯一一类「做得对不对，当时看不出来」的错**：代码能跑、测试能过、用户装得上，
只有等某天有人翻你的历史，才发现三个月前那次提交里有手机号和能用三天的 token。
判据只有一条 —— **提交前 `node scripts/privacy-scan.mjs` 退出 0**。
