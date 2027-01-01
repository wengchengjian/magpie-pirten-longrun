import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

import {
  detectRepoPolicySignals,
  filterAndScoreIssue,
  issueKey,
  loadIssueLedger,
  readRepoContributionGuide,
  submitIssuePr,
  updateIssueLedger,
} from "../src/issue-farming.mjs"
import {
  buildDeepIssueTask,
  buildRepoProfile,
  buildTrackerStatusSnapshot,
  cleanupIssueWorktree,
  compactTrackerSnapshot,
  ensureIssueWorktree,
  ensureRepoMirror,
  formatTrackerStatusLine,
  parseIssueTriageMarker,
  renderTrackerSummaryMarkdown,
  retryTrackedIssues,
  routeIssueToWorkspace,
  runIssueTrackerCycle,
  saveTrackerState,
  skipTrackedIssues,
  syncRepoIssueQueue,
  watchIssueTracker,
  writeTrackerSummary,
} from "../src/issue-tracker.mjs"
import { detectRepoLicenseRisk, runTasks } from "../scripts/task-runner.mjs"
import { parseOrchestratorCli, resolveDefaultCampaignDir, runTrackCommand } from "../scripts/quality-orchestrator.mjs"

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim()
}

async function createUpstreamBareRepo(root, { licenseText = "MIT License\nPermission is hereby granted, free of charge\n", contributingText = "", files = {} } = {}) {
  const bareDir = join(root, "upstream.git")
  const seedDir = join(root, "seed")
  await mkdir(bareDir, { recursive: true })
  await mkdir(seedDir, { recursive: true })
  git(bareDir, ["init", "--bare"])
  git(seedDir, ["init", "-b", "main"])
  git(seedDir, ["config", "user.name", "Test Author"])
  git(seedDir, ["config", "user.email", "test@example.com"])
  await writeFile(join(seedDir, "LICENSE"), licenseText, "utf8")
  if (contributingText) {
    await writeFile(join(seedDir, "CONTRIBUTING.md"), contributingText, "utf8")
  }
  await writeFile(join(seedDir, "package.json"), JSON.stringify({
    name: "demo-lib",
    version: "1.0.0",
    license: "MIT",
    scripts: { test: "node --test" },
  }, null, 2), "utf8")
  await writeFile(join(seedDir, "index.js"), "export function add(a, b) { return a + b }\n", "utf8")
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(seedDir, rel)
    await mkdir(join(abs, ".."), { recursive: true })
    await writeFile(abs, content, "utf8")
  }
  git(seedDir, ["add", "."])
  git(seedDir, ["commit", "-m", "initial commit"])
  git(seedDir, ["remote", "add", "origin", bareDir])
  git(seedDir, ["push", "-u", "origin", "main"])
  git(bareDir, ["symbolic-ref", "HEAD", "refs/heads/main"])
  return { bareDir, seedDir }
}

test("Monorepo 建档识别子包拓扑、工具链就绪度、AGENTS.md 与拒收外部 PR 政策，并精准路由 Issue", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-tracker-monorepo-"))
  context.after(() => rm(root, { recursive: true, force: true }))

  await mkdir(join(root, "app"), { recursive: true })
  await mkdir(join(root, "sdk", "plugin-kit"), { recursive: true })
  await mkdir(join(root, "services", "relay"), { recursive: true })
  await mkdir(join(root, ".github", "workflows"), { recursive: true })

  await writeFile(join(root, "CONTRIBUTING.md"), "# 参与贡献\n\n## 暂不接受外部 Pull Request\n本仓库目前不接受任何外部 Pull Request。\n", "utf8")
  await writeFile(join(root, "AGENTS.md"), "# Agent Rules\nAlways run subsystem unit tests before finalizing.\n", "utf8")
  await writeFile(join(root, ".github", "workflows", "ci.yml"), "jobs:\n  test:\n    steps:\n      - run: npm --prefix sdk/plugin-kit test\n      - run: go -C services/relay test ./...\n", "utf8")
  await writeFile(join(root, "app", "pubspec.yaml"), "name: mobile_app\ndependencies:\n  flutter:\n    sdk: flutter\n", "utf8")
  await writeFile(join(root, "sdk", "plugin-kit", "package.json"), JSON.stringify({
    name: "@demo/plugin-kit",
    scripts: { test: "node --test", typecheck: "tsc --noEmit" },
  }), "utf8")
  await writeFile(join(root, "services", "relay", "go.mod"), "module example.com/relay\ngo 1.22\n", "utf8")

  // Host has node/npm/go installed, but NOT flutter
  const checkBinary = (bin) => ["node", "npm", "go"].includes(bin)
  const profile = buildRepoProfile(root, { fullName: "demo/dsh-like", checkBinary })

  assert.equal(profile.isMonorepo, true)
  assert.equal(profile.deliveryMode, "local_patch")
  assert.match(profile.deliveryDowngradeReason, /policy_no_external_prs/)
  assert.equal(profile.contributionGuide.noExternalPrs, true)
  assert.match(profile.contributionGuide.agentGuideExcerpt, /Always run subsystem unit tests/)
  assert.ok(profile.contributionGuide.ciChecks.some((c) => c.includes("sdk/plugin-kit")))
  assert.equal(profile.runnableWorkspaceCount, 2)

  const sdkRoute = routeIssueToWorkspace({
    title: "[Bug] sdk/plugin-kit 插件加载超时未释放句柄",
    bodyExcerpt: "Calling loadPlugin in sdk/plugin-kit/index.ts throws unhandled rejection",
  }, profile)
  assert.equal(sdkRoute.matched, true)
  assert.equal(sdkRoute.workspace.relPath, "sdk/plugin-kit")
  assert.equal(sdkRoute.workspace.verifyCmd, "npm --prefix sdk/plugin-kit test")

  const goRoute = routeIssueToWorkspace({
    title: "[Bug] services/relay panic on nil session in handler.go",
    bodyExcerpt: "goroutine panic: runtime error in services/relay/handler.go",
  }, profile)
  assert.equal(goRoute.matched, true)
  assert.equal(goRoute.workspace.relPath, "services/relay")
  assert.equal(goRoute.workspace.verifyCmd, "go -C services/relay test ./...")

  // Flutter issue must be rejected as toolchain_unavailable:flutter instead of misrouted to Node!
  const flutterRoute = routeIssueToWorkspace({
    title: "[Bug] Flutter Widget 滚动容器高度计算错位",
    bodyExcerpt: "In app/lib/chat_list.dart Flutter widget height overflows",
  }, profile)
  assert.equal(flutterRoute.matched, false)
  assert.match(flutterRoute.reason, /toolchain_unavailable:flutter/)

  // Policy detector recognizes both Chinese & English no-external-PR notices
  assert.equal(detectRepoPolicySignals(["This repository is not accepting external pull requests."]).noExternalPrs, true)
  assert.equal(readRepoContributionGuide(root).noExternalPrs, true)
})

test("无标签中文 Issue 分诊过滤真机/硬件与 Feature 提案，保留可自动化 Bug 并支持翻页与显式锁定编号", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-tracker-triage-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const queueFile = join(root, "issue-queue.json")

  const nowIso = "2026-12-30T12:00:00.000Z"
  const mkIssue = (number, title, body, labels = []) => ({
    number,
    state: "open",
    title,
    body,
    labels: labels.map((name) => ({ name })),
    comments: 0,
    assignees: [],
    updated_at: nowIso,
    html_url: `https://github.com/demo/app/issues/${number}`,
  })

  // Hardware / mobile OS & Feature proposals filtered out by default
  assert.equal(
    filterAndScoreIssue(mkIssue(1, "[Bug] 小米澎湃 OS 4 桌宠无障碍服务反复关闭", "在小米澎湃 OS 4 真机上打开无障碍服务后切后台被杀，无法保持常驻")).reason,
    "hardware_or_device_dependent",
  )
  assert.equal(
    filterAndScoreIssue(mkIssue(2, "[Feature] 希望支持自定义主题颜色", "希望在设置页新增一个自定义主题颜色选择器，提升美观度")).reason,
    "non_bug_feature_or_proposal",
  )
  assert.equal(
    filterAndScoreIssue(mkIssue(3, "二次开发申请：偏 iPhone 的非官方分支", "想咨询一下仓库的开源名称和素材二次开发授权范围")).reason,
    "non_bug_feature_or_proposal",
  )

  // Pure logic/protocol bug with no labels scores well
  const logicEval = filterAndScoreIssue(mkIssue(
    4671,
    "[Bug] DSH Remote 连接被替换（CONNECTION_REPLACED）后停在对话同步中断",
    "复现步骤：\n1. 多端登录触发 CONNECTION_REPLACED\n2. 点击重新同步\n预期：恢复连接\n实际：状态机卡在 sync_interrupted\n```ts\nstate === 'CONNECTION_REPLACED'\n```",
  ))
  assert.equal(logicEval.eligible, true)
  assert.ok(logicEval.score >= 90)

  // Multi-page sync + explicit issue fetch
  const pagesCalled = []
  const mockClient = {
    hasAuth: () => true,
    getAuthenticatedUser: async () => ({ login: "bot-user" }),
    listOpenPulls: async () => [],
    listOpenIssues: async (_o, _r, { page }) => {
      pagesCalled.push(page)
      if (page === 1) {
        return [
          mkIssue(4678, "[Bug] 鸿蒙本机 PTC 缺少 WebAssembly", "在鸿蒙本机设备上执行 run_code 报错缺少 WebAssembly 运行时"),
          mkIssue(4671, "[Bug] Remote CONNECTION_REPLACED 状态机卡死", "复现步骤：在 runtime/sync.ts 中收到 CONNECTION_REPLACED 后点击重新同步无响应，预期重连"),
        ]
      }
      return []
    },
    getIssue: async (_o, _r, num) => mkIssue(num, "历史 Issue 显式锁定", "short"),
    listIssueTimeline: async () => [],
    listIssueComments: async () => [],
  }

  const synced = await syncRepoIssueQueue({
    repo: "demo/app",
    profile: null,
    queueFile,
    client: mockClient,
    perPage: 2,
    maxPages: 3,
  })
  assert.deepEqual(pagesCalled, [1, 2])
  assert.deepEqual(synced.candidates.map((c) => c.number), [4671])
  assert.equal(existsSync(queueFile), true)

  // Explicit --issues bypasses body_too_short and fetches directly via getIssue
  const explicitSync = await syncRepoIssueQueue({
    repo: "demo/app",
    profile: null,
    client: mockClient,
    explicitIssues: [999],
    perPage: 2,
    maxPages: 1,
  })
  assert.deepEqual(explicitSync.candidates.map((c) => c.number), [999])
})

test("真实 git worktree 支持单仓多 Issue 真并发（不互卡锁），并在合并后安全清理", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-tracker-worktree-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)

  const mirror = ensureRepoMirror({
    repoUrl: bareDir,
    mirrorDir: join(root, "mirror"),
  })
  assert.equal(mirror.defaultBranch, "main")
  assert.ok(mirror.headSha.length >= 7)

  git(mirror.mirrorDir, ["config", "user.name", "Test Author"])
  git(mirror.mirrorDir, ["config", "user.email", "test@example.com"])
  git(mirror.mirrorDir, ["checkout", "-q", "-b", "fix/issue-999-other-worker"])
  await writeFile(join(mirror.mirrorDir, "other-worker.txt"), "other issue secret\n", "utf8")
  git(mirror.mirrorDir, ["add", "other-worker.txt"])
  git(mirror.mirrorDir, ["commit", "-m", "other worker commit"])
  const otherIssueSha = git(mirror.mirrorDir, ["rev-parse", "HEAD"])
  git(mirror.mirrorDir, ["checkout", "-q", "main"])

  const wt1 = ensureIssueWorktree({
    mirrorDir: mirror.mirrorDir,
    worktreesDir: join(root, "worktrees"),
    issue: { number: 101, title: "Fix parser crash" },
    baseRef: mirror.baseRef,
  })
  const wt2 = ensureIssueWorktree({
    mirrorDir: mirror.mirrorDir,
    worktreesDir: join(root, "worktrees"),
    issue: { number: 102, title: "Fix timeout leak" },
    baseRef: mirror.baseRef,
  })
  assert.notEqual(wt1.worktreePath, wt2.worktreePath)
  assert.equal(wt1.branch, "fix/issue-101-fix-parser-crash")
  assert.equal(wt2.branch, "fix/issue-102-fix-timeout-leak")

  // Re-running ensureIssueWorktree reuses existing worktree cleanly
  const wt1Reuse = ensureIssueWorktree({
    mirrorDir: mirror.mirrorDir,
    worktreesDir: join(root, "worktrees"),
    issue: { number: 101, title: "Fix parser crash" },
    baseRef: mirror.baseRef,
  })
  assert.equal(wt1Reuse.reused, true)
  assert.equal(statSync(join(wt1.worktreePath, ".git")).isDirectory(), true, "worker worktree must be a standalone clone")
  assert.equal(existsSync(join(mirror.mirrorDir, ".git", "worktrees")), false, "mirror must not keep linked worktree metadata")
  assert.equal(existsSync(join(wt1.worktreePath, ".git", "logs")), false, "clone reflog must not expose the mirror path")
  assert.doesNotMatch(git(wt1.worktreePath, ["branch", "-a"]), /issue-999-other-worker/i)
  assert.throws(() => git(wt1.worktreePath, ["cat-file", "-e", otherIssueSha]), "other issue commits must not be copied into worker clones")
  const wt1Config = await readFile(join(wt1.worktreePath, ".git", "config"), "utf8")
  assert.ok(!wt1Config.includes(mirror.mirrorDir), "worker clone config must not expose the campaign mirror path")
  assert.match(wt1Config, /autocrlf\s*=\s*false/)
  assert.match(wt1Config, /eol\s*=\s*lf/)
  assert.equal((await readFile(join(wt1.worktreePath, "index.js"), "utf8")).includes("\r\n"), false)

  // Verify runTasks executes two worktreeIsolated tasks from the SAME repo concurrently (overlap > 1)
  let inFlight = 0
  let peakInFlight = 0
  const tasks = [
    {
      id: "demo-issue-101",
      cwd: wt1.worktreePath,
      repoClaimKey: "remote:github.com/demo/app#issue=101",
      worktreeIsolated: true,
      prompt: "audit 101",
      model: "openkodo/deepseek-v4.1-flash-1214",
      effort: "low",
      timeoutMs: 30_000,
    },
    {
      id: "demo-issue-102",
      cwd: wt2.worktreePath,
      repoClaimKey: "remote:github.com/demo/app#issue=102",
      worktreeIsolated: true,
      prompt: "audit 102",
      model: "openkodo/deepseek-v4.1-flash-1214",
      effort: "low",
      timeoutMs: 30_000,
    },
  ]
  const runRes = await runTasks({
    manifestPath: "worktree-concurrency",
    tasks,
    stateFile: join(root, "state.json"),
    repoLedgerFile: join(root, "repo-ledger.json"),
    apply: true,
    concurrency: 2,
    execRunner: async () => {
      inFlight++
      peakInFlight = Math.max(peakInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 120))
      inFlight--
      return { status: 0, stdout: "done\n", stderr: "" }
    },
    diffReader: () => "",
  })
  assert.equal(runRes.done, 2)
  assert.equal(peakInFlight, 2, "isolated worktrees from the same repo must run concurrently")

  const cleaned = cleanupIssueWorktree({ mirrorDir: mirror.mirrorDir, worktreePath: wt1.worktreePath })
  assert.equal(cleaned.removed, true)
  assert.equal(existsSync(wt1.worktreePath), false)
})

test("旧 linked worktree 迁移为独立克隆：干净目录自动迁移、脏目录拒绝并保留现场", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-tracker-worktree-migrate-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const mirror = ensureRepoMirror({
    repoUrl: bareDir,
    mirrorDir: join(root, "mirror"),
  })
  const worktreesDir = join(root, "worktrees")
  await mkdir(worktreesDir, { recursive: true })

  const legacyPath = join(worktreesDir, "issue-301")
  git(mirror.mirrorDir, ["worktree", "add", "-B", "fix/issue-301-legacy", legacyPath, mirror.baseRef])
  assert.equal(statSync(join(legacyPath, ".git")).isFile(), true)
  assert.match(git(mirror.mirrorDir, ["worktree", "list", "--porcelain"]), /issue-301/i)

  const migrated = ensureIssueWorktree({
    mirrorDir: mirror.mirrorDir,
    worktreesDir,
    issue: { number: 301, title: "Legacy migration" },
    baseRef: mirror.baseRef,
  })
  assert.equal(migrated.reused, true)
  assert.equal(migrated.branch, "fix/issue-301-legacy-migration")
  assert.equal(statSync(join(migrated.worktreePath, ".git")).isDirectory(), true)
  assert.equal(git(migrated.worktreePath, ["branch", "--show-current"]), migrated.branch)
  assert.doesNotMatch(git(mirror.mirrorDir, ["worktree", "list", "--porcelain"]), /issue-301/i)
  const migratedConfig = await readFile(join(migrated.worktreePath, ".git", "config"), "utf8")
  assert.ok(!migratedConfig.includes(mirror.mirrorDir))

  const dirtyPath = join(worktreesDir, "issue-302")
  git(mirror.mirrorDir, ["worktree", "add", "-B", "fix/issue-302-dirty", dirtyPath, mirror.baseRef])
  await writeFile(join(dirtyPath, "dirty.txt"), "uncommitted work\n", "utf8")
  assert.throws(
    () => ensureIssueWorktree({
      mirrorDir: mirror.mirrorDir,
      worktreesDir,
      issue: { number: 302, title: "Dirty legacy worktree" },
      baseRef: mirror.baseRef,
    }),
    /uncommitted changes/,
  )
  assert.equal(statSync(join(dirtyPath, ".git")).isFile(), true, "dirty linked worktree must be left untouched")
  assert.equal(await readFile(join(dirtyPath, "dirty.txt"), "utf8"), "uncommitted work\n")

  const cleaned = cleanupIssueWorktree({ mirrorDir: mirror.mirrorDir, worktreePath: migrated.worktreePath })
  assert.equal(cleaned.removed, true)
  assert.equal(existsSync(migrated.worktreePath), false)
})

test("浅镜像 fetch 新提交后，独立克隆仍能检出最新基线", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-tracker-shallow-sync-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir, seedDir } = await createUpstreamBareRepo(root)
  const repoUrl = pathToFileURL(bareDir).href
  const mirror = ensureRepoMirror({ repoUrl, mirrorDir: join(root, "mirror") })
  assert.equal(mirror.defaultBranch, "main")

  await writeFile(join(seedDir, "index.js"), "export function add(a, b) { return a + b + 1 }\n", "utf8")
  git(seedDir, ["add", "."])
  git(seedDir, ["commit", "-m", "upstream update"])
  git(seedDir, ["push", "origin", "main"])
  const latestSha = git(seedDir, ["rev-parse", "HEAD"])

  const refreshed = ensureRepoMirror({ repoUrl, mirrorDir: join(root, "mirror") })
  assert.equal(refreshed.headSha, latestSha)
  const wt = ensureIssueWorktree({
    mirrorDir: refreshed.mirrorDir,
    worktreesDir: join(root, "worktrees"),
    issue: { number: 401, title: "Updated base" },
    baseRef: refreshed.baseRef,
  })
  assert.equal(wt.commit, latestSha)
  assert.match(await readFile(join(wt.worktreePath, "index.js"), "utf8"), /a \+ b \+ 1/)
})

test("AGPL-3.0 仓库默认被安全闸门拦截，传 --allow-copyleft 放行且拒收外部 PR 仓库自动降级为本地 Patch 包", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-tracker-agpl-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root, {
    licenseText: "GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3, 19 November 2007\n",
    contributingText: "# 参与贡献\n本仓库目前不接受任何外部 Pull Request。\n",
  })

  const mockClient = {
    hasAuth: () => true,
    getAuthenticatedUser: async () => ({ login: "ext-contributor" }),
    getRepo: async () => ({ default_branch: "main", license: { spdx_id: "AGPL-3.0" } }),
    listOpenPulls: async () => [],
    listOpenIssues: async () => [],
  }

  // 1. Without --allow-copyleft -> license_blocked with clear hint
  const blocked = await runIssueTrackerCycle({
    repo: "demo/agpl-repo",
    campaignDir: join(root, "camp-blocked"),
    planOnly: true,
    allowCopyleft: false,
    client: mockClient,
    licenseChecker: detectRepoLicenseRisk,
    gitExec: (cwd, args, opts) => {
      const rewritten = args.map((a) => (a === "https://github.com/demo/agpl-repo.git" ? bareDir : a))
      return execFileSync("git", rewritten, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts })
    },
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.status, "license_blocked")
  assert.match(blocked.reason, /--allow-copyleft/)

  // 2. With --allow-copyleft -> passes license gate, detects noExternalPrs -> downgrades to local_patch
  const allowed = await runIssueTrackerCycle({
    repo: "demo/agpl-repo",
    campaignDir: join(root, "camp-allowed"),
    planOnly: true,
    allowCopyleft: true,
    submitPr: true,
    client: mockClient,
    licenseChecker: detectRepoLicenseRisk,
    checkBinary: () => true,
    gitExec: (cwd, args, opts) => {
      const rewritten = args.map((a) => (a === "https://github.com/demo/agpl-repo.git" ? bareDir : a))
      return execFileSync("git", rewritten, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts })
    },
  })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.status, "planned")
  assert.equal(allowed.deliveryMode, "local_patch")
  assert.equal(allowed.profile.noExternalPrs, true)

  // 3. submitIssuePr produces local_patch_bundle (.md + .patch) when noExternalPrs is present, zero GitHub PR calls
  const workDir = join(root, "camp-allowed", "mirror")
  const beforeSha = git(workDir, ["rev-parse", "HEAD"])
  await writeFile(join(workDir, "index.js"), "export function add(a, b) { return Number(a) + Number(b) }\n", "utf8")
  await writeFile(join(workDir, "index.test.js"), "import assert from 'node:assert/strict'\nassert.equal(1 + 1, 2)\n", "utf8")
  git(workDir, ["config", "user.name", "Test"])
  git(workDir, ["config", "user.email", "test@example.com"])
  git(workDir, ["add", "."])
  git(workDir, ["commit", "-m", "fix: coerce operands"])
  const afterSha = git(workDir, ["rev-parse", "HEAD"])

  let prCreateCalled = false
  const prRes = await submitIssuePr({
    task: {
      cwd: workDir,
      verifyCmd: "node --test",
      allowCopyleft: true,
      issue: { owner: "demo", repo: "agpl-repo", fullName: "demo/agpl-repo", number: 77, title: "Fix add coercion" },
    },
    record: { commitBefore: beforeSha, commitAfter: afterSha, commitStatus: "committed", verifyExitCode: 0, qualityGatePassed: true },
    submit: true,
    draftDir: join(root, "drafts"),
    issueLedgerFile: join(root, "issue-ledger.json"),
    licenseChecker: detectRepoLicenseRisk,
    allowCopyleft: true,
    client: {
      hasAuth: () => true,
      createPullRequest: async () => { prCreateCalled = true; return {} },
    },
  })
  assert.equal(prCreateCalled, false, "must NOT open external PR on repo that forbids external PRs")
  assert.equal(prRes.status, "local_patch_bundle")
  assert.ok(prRes.draftFile && existsSync(prRes.draftFile))
  assert.ok(prRes.patchFile && existsSync(prRes.patchFile))
  const patchContent = await readFile(prRes.patchFile, "utf8")
  assert.match(patchContent, /coerce operands/)
})

test("track 完整外部 PR 生命周期：自动巡检反馈修复、自动转 Ready、回收已合并 worktree 并按 PR 上限并发派发新 Issue", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-tracker-lifecycle-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "camp")
  const ledgerFile = join(campaignDir, "issue-ledger.json")
  const denylistFile = join(root, "denylist.json")

  // Verify CLI parsing & default campaign dir resolution for `track`
  const cli = parseOrchestratorCli([
    "track", "https://github.com/demo/open-lib",
    "--once",
    "--concurrency", "2",
    "--max-active-prs", "3",
    "--subsystem", "packages",
    "--issues", "10,11",
    "--auto-promote",
    "--allow-copyleft",
    "--repo-denylist", denylistFile,
    "--json",
  ])
  assert.equal(cli.command, "track")
  assert.equal(cli.trackRepo, "https://github.com/demo/open-lib")
  assert.equal(cli.trackOnce, true)
  assert.equal(cli.trackAutoPromote, true)
  assert.equal(cli.trackAllowCopyleft, true)
  assert.deepEqual(cli.trackIssues, [10, 11])
  assert.deepEqual(cli.trackSubsystems, ["packages"])
  assert.ok(resolveDefaultCampaignDir(cli).endsWith("track-demo-open-lib"))

  // Pre-seed mirror + 3 tracked PRs in ledger:
  //   #1 merged (worktree should be cleaned up)
  //   #2 draft + CI success (should be auto-promoted to Ready)
  //   #3 draft + CI failure (should dispatch PR feedback repair task)
  const mirror = ensureRepoMirror({ repoUrl: bareDir, mirrorDir: join(campaignDir, "mirror") })
  const mergedWt = ensureIssueWorktree({
    mirrorDir: mirror.mirrorDir,
    worktreesDir: join(campaignDir, "worktrees"),
    issue: { number: 1, title: "Already merged" },
    baseRef: mirror.baseRef,
  })
  const feedbackWt = ensureIssueWorktree({
    mirrorDir: mirror.mirrorDir,
    worktreesDir: join(campaignDir, "worktrees"),
    issue: { number: 3, title: "Needs CI fix" },
    baseRef: mirror.baseRef,
  })
  updateIssueLedger(ledgerFile, issueKey("demo/open-lib", 1), {
    status: "pr_created", fullName: "demo/open-lib", issueNumber: 1, prNumber: 501, branch: mergedWt.branch, cwd: mergedWt.worktreePath, verifyCmd: "npm test",
  })
  updateIssueLedger(ledgerFile, issueKey("demo/open-lib", 2), {
    status: "pr_created", fullName: "demo/open-lib", issueNumber: 2, prNumber: 502, branch: "fix/issue-2-ready", cwd: join(campaignDir, "worktrees", "issue-2"), verifyCmd: "npm test",
  })
  updateIssueLedger(ledgerFile, issueKey("demo/open-lib", 3), {
    status: "pr_created", fullName: "demo/open-lib", issueNumber: 3, prNumber: 503, branch: feedbackWt.branch, cwd: feedbackWt.worktreePath, verifyCmd: "npm test",
  })

  const promotedPrs = []
  const dispatchedBatches = []
  const fakeClient = {
    hasAuth: () => true,
    getAuthenticatedUser: async () => ({ login: "me" }),
    getRepo: async () => ({ default_branch: "main", license: { spdx_id: "MIT" } }),
    getPullRequest: async (_o, _r, num) => {
      if (num === 501) return { number: 501, state: "closed", merged: true, draft: false, head: { sha: "aaa", ref: mergedWt.branch } }
      if (num === 502) return { number: 502, state: "open", merged: false, draft: true, mergeable: true, head: { sha: "bbb", ref: "fix/issue-2-ready" } }
      return { number: 503, state: "open", merged: false, draft: true, mergeable: true, head: { sha: "ccc", ref: feedbackWt.branch } }
    },
    getCommitCheckRuns: async (_o, _r, sha) => {
      if (sha === "bbb") return [{ name: "ci", status: "completed", conclusion: "success" }]
      return [{ name: "ci", status: "completed", conclusion: "failure" }]
    },
    listPrReviews: async () => [],
    listPrReviewComments: async () => [],
    markPrReady: async (_o, _r, num) => {
      promotedPrs.push(num)
      return { ok: true, backend: "mock" }
    },
    listOpenPulls: async () => [
      { number: 502, user: { login: "me" }, title: "fix: #2", body: "Fixes #2" },
      { number: 503, user: { login: "me" }, title: "fix: #3", body: "Fixes #3" },
    ],
    listOpenIssues: async (_o, _r, { page }) => (page === 1
      ? [
          {
            number: 10, state: "open", title: "[Bug] add() returns NaN on undefined",
            body: "Steps to reproduce: calling add(1, undefined) returns NaN in index.js, expected TypeError",
            labels: [{ name: "bug" }], comments: 0, assignees: [], updated_at: "2026-12-30T10:00:00Z",
          },
          {
            number: 11, state: "open", title: "[Bug] add() overflows safe integer",
            body: "Steps to reproduce: calling add(Number.MAX_SAFE_INTEGER, 5) in index.js silently loses precision",
            labels: [{ name: "bug" }], comments: 0, assignees: [], updated_at: "2026-12-30T11:00:00Z",
          },
        ]
      : []),
    listIssueTimeline: async () => [],
    listIssueComments: async () => [],
  }

  let output = ""
  const trackCli = parseOrchestratorCli([
    "track", "demo/open-lib",
    "--campaign", campaignDir,
    "--once",
    "--concurrency", "2",
    "--max-active-prs", "3",
    "--auto-promote",
    "--repo-denylist", denylistFile,
    "--json",
  ])
  const res = await runTrackCommand(trackCli, {
    stdout: (s) => { output += s },
    deps: {
      client: fakeClient,
      checkBinary: () => true,
      gitExec: (cwd, args, opts) => {
        const rewritten = args.map((a) => (a === "https://github.com/demo/open-lib.git" ? bareDir : a))
        return execFileSync("git", rewritten, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts })
      },
      executeTasks: async (batch) => {
        dispatchedBatches.push(batch)
        return { ok: true, count: batch.tasks.length }
      },
    },
  })

  assert.equal(res.exitCode, 0)
  const report = JSON.parse(output)
  assert.equal(report.deliveryMode, "pr")
  assert.equal(report.cleanedWorktrees, 1, "merged PR #501 worktree must be cleaned up")
  assert.equal(existsSync(mergedWt.worktreePath), false)
  assert.deepEqual(promotedPrs, [502], "CI-green Draft PR #502 must be auto-promoted")
  assert.equal(report.promoted, 1)
  // 2 open PRs (#502, #503) out of maxActivePrsPerRepo=3 -> only 1 new issue slot dispatched!
  assert.equal(report.dispatchedIssues.length, 1)
  // Dispatched 2 batches: first pr-feedback for #503, then issue-fix for 1 new issue
  assert.deepEqual(dispatchedBatches.map((b) => b.mode), ["pr-feedback", "issue-fix"])
  assert.equal(dispatchedBatches[0].tasks[0].prFeedback.prNumber, 503)
  assert.equal(dispatchedBatches[1].tasks[0].worktreeIsolated, true)
  assert.equal(loadIssueLedger(ledgerFile).issues[issueKey("demo/open-lib", 1)].status, "merged")

  // Triage marker helper sanity check
  const parsedMarker = parseIssueTriageMarker("源码核对完成\n[ISSUE_TRIAGE: already_fixed] fixed in commit abc123")
  assert.deepEqual(parsedMarker, { status: "already_fixed", detail: "fixed in commit abc123" })

  // Deep issue task prompt includes triage marker instruction & workspace hint
  const deepTask = buildDeepIssueTask({
    parsedRepo: { owner: "demo", repo: "open-lib", fullName: "demo/open-lib" },
    issue: { number: 10, title: "Bug", bodyExcerpt: "desc", workspace: { relPath: "sdk/core", stack: "node", verifyCmd: "npm --prefix sdk/core test" } },
    worktreePath: feedbackWt.worktreePath,
    commit: "abc123",
  })
  assert.match(deepTask.prompt, /\[ISSUE_TRIAGE:/)
  assert.match(deepTask.prompt, /sdk\/core/)
  assert.equal(deepTask.worktreeIsolated, true)
})

test("超时不标记为 fix_failed：落账 timeout_resumable，下轮优先入队并带 --retry-failed 复用原目录续跑", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-tracker-timeout-resume-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campDir = join(root, "camp")
  const ledgerFile = join(campDir, "issue-ledger.json")
  const denylistFile = join(root, "denylist.json")

  // 1. Timeout error in runTasks records timeout_resumable (NOT fix_failed), keeping issue eligible for next cycle
  const mirror = ensureRepoMirror({ repoUrl: bareDir, mirrorDir: join(campDir, "mirror") })
  const wt = ensureIssueWorktree({
    mirrorDir: mirror.mirrorDir,
    worktreesDir: join(campDir, "worktrees"),
    issue: { number: 42, title: "Slow complex bug" },
    baseRef: mirror.baseRef,
  })
  const runDir = join(campDir, "runs", "issue-42")
  await mkdir(runDir, { recursive: true })
  const timedOutRes = await runTasks({
    manifestPath: "timeout-test",
    tasks: [{
      id: "open-lib-issue-42",
      cwd: wt.worktreePath,
      repoClaimKey: "remote:github.com/demo/open-lib#issue=42",
      worktreeIsolated: true,
      issue: { owner: "demo", repo: "open-lib", fullName: "demo/open-lib", number: 42, title: "Slow complex bug" },
      prompt: "fix #42",
      model: "openkodo/deepseek-v4.1-flash-1214",
      effort: "low",
      timeoutMs: 30_000,
    }],
    stateFile: join(runDir, "state.json"),
    repoLedgerFile: join(campDir, "repo-ledger.json"),
    issueLedgerFile: ledgerFile,
    apply: true,
    execRunner: async () => ({ status: null, stdout: "", stderr: "turn1 timed out after 600s", timedOut: true }),
    diffReader: () => "",
  })
  assert.equal(timedOutRes.failed, 1)
  const entry = loadIssueLedger(ledgerFile).issues[issueKey("demo/open-lib", 42)]
  assert.equal(entry.status, "timeout_resumable")
  assert.equal(entry.resumeAttempts, 1)

  // 2. Next track cycle prioritizes #42 (resuming=true) and passes --retry-failed with the SAME runs/issue-42 state.json!
  const spawnedCalls = []
  const fakeClient = {
    hasAuth: () => true,
    getAuthenticatedUser: async () => ({ login: "me" }),
    getRepo: async () => ({ default_branch: "main", license: { spdx_id: "MIT" } }),
    listOpenPulls: async () => [],
    listOpenIssues: async (_o, _r, { page }) => (page === 1
      ? [
          { number: 42, state: "open", title: "[Bug] Slow complex bug", body: "Steps to reproduce slow complex bug in index.js with stack trace Error: fail", labels: [{ name: "bug" }], comments: 0, assignees: [], updated_at: "2026-12-30T10:00:00Z" },
          { number: 43, state: "open", title: "[Bug] Brand new bug", body: "Steps to reproduce brand new bug in index.js with stack trace Error: boom", labels: [{ name: "bug" }], comments: 0, assignees: [], updated_at: "2026-12-30T11:00:00Z" },
        ]
      : []),
    listIssueTimeline: async () => [],
    listIssueComments: async () => [],
  }
  const trackCli = parseOrchestratorCli([
    "track", "demo/open-lib",
    "--campaign", campDir,
    "--once",
    "--concurrency", "1",
    "--repo-denylist", denylistFile,
    "--json",
  ])
  let out = ""
  const runTrack = () => runTrackCommand(trackCli, {
    stdout: (s) => { out += s },
    deps: {
      client: fakeClient,
      checkBinary: () => true,
      gitExec: (cwd, args, opts) => {
        const rewritten = args.map((a) => (a === "https://github.com/demo/open-lib.git" ? bareDir : a))
        return execFileSync("git", rewritten, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts })
      },
      spawnAndWait: async (_bin, args, { env }) => {
        spawnedCalls.push(args)
        if (spawnedCalls.length === 1) {
          const retryAt = "2026-12-31T08:15:00.000Z"
          const file = env.PIRTEN_ACCOUNT_SUSPENSION_FILE
          await mkdir(join(file, ".."), { recursive: true })
          await writeFile(file, JSON.stringify({ retryAt }))
          return { exitCode: 1 }
        }
        return { exitCode: 0, stdout: "", stderr: "" }
      },
      now: () => clock,
    },
  })
  let clock = Date.parse("2026-12-31T08:05:00Z")
  const paused = await runTrack()
  assert.equal(paused.result.last.status, "waiting_gate")
  assert.equal(paused.result.last.retryAt, "2026-12-31T08:15:00.000Z")
  await runTrack()
  assert.equal(spawnedCalls.length, 1)
  clock = Date.parse(paused.result.last.retryAt)
  out = ""
  await runTrack()
  assert.equal(spawnedCalls.length, 2)
  assert.ok(spawnedCalls[0].includes("--retry-failed"), "resumed issue must pass --retry-failed")
  assert.ok(spawnedCalls[0].includes(join(runDir, "state.json")), "resumed issue must reuse fixed runs/issue-42/state.json")
  const report = JSON.parse(out)
  assert.equal(report.dispatchedIssues[0].number, 42, "timeout_resumable issue #42 must be prioritized ahead of new #43")
})

test("track 独立运行时无需 --account 即可将 --api-key-file 透传给 task-runner", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-tracker-standalone-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "camp")
  const denylistFile = join(root, "denylist.json")
  const keyFile = join(root, "d699.key")
  await writeFile(keyFile, "sk-track-standalone-d699\n", "utf8")
  const fakeClient = {
    hasAuth: () => true,
    getAuthenticatedUser: async () => ({ login: "me" }),
    getRepo: async () => ({ default_branch: "main", license: { spdx_id: "MIT" } }),
    listOpenPulls: async () => [],
    listOpenIssues: async (_o, _r, { page }) => (page === 1
      ? [{
          number: 10, state: "open", title: "[Bug] add() returns NaN on undefined",
          body: "Steps to reproduce: calling add(1, undefined) returns NaN in index.js, expected TypeError",
          labels: [{ name: "bug" }], comments: 0, assignees: [], updated_at: "2026-12-30T10:00:00Z",
        }]
      : []),
    listIssueTimeline: async () => [],
    listIssueComments: async () => [],
  }
  const spawned = []
  const cli = parseOrchestratorCli([
    "track", "demo/open-lib",
    "--campaign", campaignDir,
    "--once",
    "--concurrency", "1",
    "--repo-denylist", denylistFile,
    "--api-key-file", keyFile,
    "--json",
  ])
  const res = await runTrackCommand(cli, {
    stdout: () => {},
    deps: {
      client: fakeClient,
      checkBinary: () => true,
      gitExec: (cwd, args, opts) => {
        const rewritten = args.map((a) => (a === "https://github.com/demo/open-lib.git" ? bareDir : a))
        return execFileSync("git", rewritten, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts })
      },
      spawnAndWait: async (_bin, args) => {
        spawned.push(args)
        return { exitCode: 0, stdout: "", stderr: "" }
      },
      now: () => Date.parse("2026-12-31T08:05:00Z"),
    },
  })
  assert.equal(res.exitCode, 0)
  assert.equal(spawned.length, 1)
  const args = spawned[0]
  assert.equal(args[args.indexOf("--api-key-file") + 1], keyFile)
  assert.equal(
    args[args.indexOf("--runtime-state-dir") + 1],
    join(campaignDir, "runs", "issue-10", "runtime-state"),
  )
  assert.equal(args.includes("--gateway-api-key-file"), false)
  assert.equal(args.includes("--browser-profile"), false)
  assert.equal(args.includes("--key"), false)
})

test("track UX: live phase heartbeats, buildTrackerStatusSnapshot, and auto-generated SUMMARY.md", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tracker-ux-live-"))
  t.after(async () => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "campaign")
  const ledgerFile = join(campaignDir, "issue-ledger.json")
  const denylistFile = join(root, "denylist.json")

  // Seed diverse ledger entries so SUMMARY.md covers PRs, local patches, timeouts, and triage
  updateIssueLedger(ledgerFile, issueKey("demo/open-lib", 1), {
    issueNumber: 1,
    issueTitle: "Open draft PR issue",
    status: "pr_created",
    prNumber: 101,
    prUrl: "https://github.com/demo/open-lib/pull/101",
    draft: true,
    ciState: "success",
    branch: "fix/issue-1-open",
  })
  updateIssueLedger(ledgerFile, issueKey("demo/open-lib", 2), {
    issueNumber: 2,
    issueTitle: "Local patch downgrade issue",
    status: "local_patch_bundle",
    patchFile: join(campaignDir, "pr-drafts", "issue-2.patch"),
    draftFile: join(campaignDir, "pr-drafts", "issue-2.md"),
    reason: "policy_no_external_prs",
  })
  updateIssueLedger(ledgerFile, issueKey("demo/open-lib", 3), {
    issueNumber: 3,
    issueTitle: "Timed out midway",
    status: "timeout_resumable",
    resumeAttempts: 1,
    stage: "turn1_done",
  })
  updateIssueLedger(ledgerFile, issueKey("demo/open-lib", 4), {
    issueNumber: 4,
    issueTitle: "Already fixed upstream",
    status: "already_fixed",
    triageDetail: "Fixed in commit abc123 at index.js:12",
  })

  const fakeClient = {
    hasAuth: () => true,
    getAuthenticatedUser: async () => ({ login: "me" }),
    getRepo: async () => ({ default_branch: "main", license: { spdx_id: "MIT" } }),
    listOpenPulls: async () => [],
    listOpenIssues: async (_o, _r, { page }) => (page === 1
      ? [
          {
            number: 10, state: "open", title: "[Bug] add() rejects string input",
            body: "Steps to reproduce: calling add('1', 2) in index.js returns '12' instead of throwing",
            labels: [{ name: "bug" }], comments: 0, assignees: [], updated_at: "2026-12-30T10:00:00Z",
          },
        ]
      : []),
    listIssueTimeline: async () => [],
    listIssueComments: async () => [],
  }

  let observedLiveSnapshot = null
  const heartbeats = []
  const cycleRes = await runIssueTrackerCycle({
    repo: "demo/open-lib",
    campaignDir,
    repoDenylistFile: denylistFile,
    issueLedgerFile: ledgerFile,
    concurrency: 1,
    heartbeatPollMs: 0,
    client: fakeClient,
    licenseChecker: detectRepoLicenseRisk,
    checkBinary: () => true,
    gitExec: (cwd, args, opts) => {
      const rewritten = args.map((a) => (a === "https://github.com/demo/open-lib.git" ? bareDir : a))
      return execFileSync("git", rewritten, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts })
    },
    onLog: (line) => { if (line.includes("phase=")) heartbeats.push(line) },
    executeTasks: async ({ tasks, onTaskPhase }) => {
      const task = tasks[0]
      const runStatePath = join(campaignDir, "runs", `issue-${task.issue.number}`, "state.json")
      await mkdir(join(campaignDir, "runs", `issue-${task.issue.number}`), { recursive: true })
      await writeFile(runStatePath, JSON.stringify({
        version: 1,
        tasks: {
          [task.id]: {
            id: task.id,
            status: "running",
            livePhase: "turn2_fix",
            livePhaseUpdatedAt: new Date().toISOString(),
            sessionId: "sess-live-10",
          },
        },
      }), "utf8")
      onTaskPhase({ taskId: task.id, phase: "turn2_fix", sessionId: "sess-live-10", statePath: runStatePath })
      observedLiveSnapshot = buildTrackerStatusSnapshot(campaignDir)
      return { exitCode: 0, done: 1, failed: 0, resumableTimeouts: [] }
    },
  })

  assert.equal(cycleRes.ok, true)
  assert.ok(observedLiveSnapshot, "should capture live snapshot mid-execution")
  assert.equal(observedLiveSnapshot.status, "running")
  assert.equal(observedLiveSnapshot.activeIssues.length, 1)
  assert.equal(observedLiveSnapshot.activeIssues[0].phase, "turn2_fix")
  assert.equal(observedLiveSnapshot.activeIssues[0].sessionId, "sess-live-10")
  assert.ok(heartbeats.some((l) => l.includes("#10 phase=turn2_fix")), "should emit phase transition heartbeat")

  const summaryPath = join(campaignDir, "SUMMARY.md")
  assert.ok(existsSync(summaryPath), "SUMMARY.md must be auto-generated after cycle")
  const summaryMd = await readFile(summaryPath, "utf8")
  assert.match(summaryMd, /# Issue Tracker 战报 · demo\/open-lib/)
  assert.match(summaryMd, /https:\/\/github\.com\/demo\/open-lib\/pull\/101/)
  assert.match(summaryMd, /git apply /)
  assert.match(summaryMd, /超时待续跑/)
  assert.match(summaryMd, /#3/)
  assert.match(summaryMd, /诚实分诊结论/)
  assert.match(summaryMd, /already_fixed/)

  const finalSnap = buildTrackerStatusSnapshot(campaignDir)
  const compact = compactTrackerSnapshot(finalSnap)
  assert.equal(compact.repo, "demo/open-lib")
  assert.equal(compact.patches, 1)
  assert.equal(compact.triaged, 1)
  assert.deepEqual(compact.resumable, ["#3(1/3)"])
  assert.match(formatTrackerStatusLine(finalSnap), /resumable=\[#3\(1\/3\)\]/)
})

test("track CLI UX: --plan --compact, status, queue, skip, retry, summary, stop", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tracker-cli-ux-"))
  t.after(async () => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "campaign")
  const denylistFile = join(root, "denylist.json")

  const fakeClient = {
    hasAuth: () => true,
    getAuthenticatedUser: async () => ({ login: "me" }),
    getRepo: async () => ({ default_branch: "main", license: { spdx_id: "MIT" } }),
    listOpenPulls: async () => [],
    listOpenIssues: async (_o, _r, { page }) => (page === 1
      ? [
          { number: 20, state: "open", title: "[Bug] Crash on null input", body: "Steps to reproduce: calling add(null, 1) crashes in index.js with TypeError", labels: [{ name: "bug" }], comments: 0, assignees: [], updated_at: "2026-12-30T10:00:00Z" },
          { number: 21, state: "open", title: "[Bug] Wrong sign for negative zero", body: "Steps to reproduce: add(-0, -0) returns +0 instead of expected value in index.js", labels: [{ name: "bug" }], comments: 0, assignees: [], updated_at: "2026-12-30T11:00:00Z" },
        ]
      : []),
    listIssueTimeline: async () => [],
    listIssueComments: async () => [],
  }

  // 1. track --plan --json --compact
  let planOut = ""
  const planCli = parseOrchestratorCli([
    "track", "demo/open-lib", "--campaign", campaignDir, "--repo-denylist", denylistFile,
    "--plan", "--json", "--compact",
  ])
  const planRes = await runTrackCommand(planCli, {
    stdout: (s) => { planOut += s },
    deps: {
      client: fakeClient,
      checkBinary: () => true,
      gitExec: (cwd, args, opts) => {
        const rewritten = args.map((a) => (a === "https://github.com/demo/open-lib.git" ? bareDir : a))
        return execFileSync("git", rewritten, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts })
      },
    },
  })
  assert.equal(planRes.exitCode, 0)
  const planCard = JSON.parse(planOut)
  assert.equal(planCard.repo, "demo/open-lib")
  assert.equal(planCard.license, "MIT")
  assert.equal(planCard.delivery, "pr")
  assert.equal(planCard.eligible, 2)
  assert.equal(planCard.topCandidates.length, 2)

  // 2. track queue
  let queueOut = ""
  const queueCli = parseOrchestratorCli(["track", "queue", "demo/open-lib", "--campaign", campaignDir, "--json", "--compact"])
  assert.equal(queueCli.trackAction, "queue")
  const queueRes = await runTrackCommand(queueCli, { stdout: (s) => { queueOut += s } })
  assert.equal(queueRes.exitCode, 0)
  assert.equal(JSON.parse(queueOut).items.length, 2)

  // 3. track skip 20 -> removes #20 from queue and records skipped_manual in ledger
  let skipOut = ""
  const skipCli = parseOrchestratorCli([
    "track", "skip", "demo/open-lib", "20", "--campaign", campaignDir, "--reason", "not needed", "--json",
  ])
  assert.equal(skipCli.trackAction, "skip")
  assert.deepEqual(skipCli.trackIssues, [20])
  const skipRes = await runTrackCommand(skipCli, { stdout: (s) => { skipOut += s } })
  assert.equal(skipRes.exitCode, 0)
  const ledgerAfterSkip = loadIssueLedger(join(campaignDir, "issue-ledger.json"))
  assert.equal(ledgerAfterSkip.issues[issueKey("demo/open-lib", 20)].status, "skipped_manual")
  const filteredSkipped = filterAndScoreIssue(
    { number: 20, state: "open", title: "[Bug] Crash on null input", body: "Steps to reproduce crash in index.js" },
    { fullName: "demo/open-lib", ledger: ledgerAfterSkip },
  )
  assert.equal(filteredSkipped.eligible, false)
  assert.equal(filteredSkipped.reason, "already_in_ledger")

  // 4. track retry 20 -> resets to timeout_resumable (resumeAttempts=0) for immediate priority resume
  let retryOut = ""
  const retryCli = parseOrchestratorCli(["track", "retry", "demo/open-lib", "20", "--campaign", campaignDir, "--json"])
  const retryRes = await runTrackCommand(retryCli, { stdout: (s) => { retryOut += s } })
  assert.equal(retryRes.exitCode, 0)
  const retryJson = JSON.parse(retryOut)
  assert.equal(retryJson.retried[0].previousStatus, "skipped_manual")
  const ledgerAfterRetry = loadIssueLedger(join(campaignDir, "issue-ledger.json"))
  assert.equal(ledgerAfterRetry.issues[issueKey("demo/open-lib", 20)].status, "timeout_resumable")
  assert.equal(ledgerAfterRetry.issues[issueKey("demo/open-lib", 20)].resumeAttempts, 0)

  // 5. track status --json --compact
  let statusOut = ""
  const statusCli = parseOrchestratorCli(["track", "status", "demo/open-lib", "--campaign", campaignDir, "--json", "--compact"])
  const statusRes = await runTrackCommand(statusCli, { stdout: (s) => { statusOut += s } })
  assert.equal(statusRes.exitCode, 0)
  const statusJson = JSON.parse(statusOut)
  assert.deepEqual(statusJson.resumable, ["#20(0/3)"])

  // 6. track summary
  let summaryOut = ""
  const summaryCli = parseOrchestratorCli(["track", "summary", "demo/open-lib", "--campaign", campaignDir])
  const summaryRes = await runTrackCommand(summaryCli, { stdout: (s) => { summaryOut += s } })
  assert.equal(summaryRes.exitCode, 0)
  assert.match(summaryOut, /# Issue Tracker 战报 · demo\/open-lib/)

  // 7. track stop
  let stopOut = ""
  const stopCli = parseOrchestratorCli(["track", "stop", "demo/open-lib", "--campaign", campaignDir, "--reason", "operator pause", "--json"])
  const stopRes = await runTrackCommand(stopCli, { stdout: (s) => { stopOut += s } })
  assert.equal(stopRes.exitCode, 0)
  assert.equal(JSON.parse(stopOut).reason, "operator pause")
  assert.ok(existsSync(join(campaignDir, "stop.request")))
})

test("track watch --until-done --compact emits only on state/phase changes and exits on settled state", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tracker-watch-"))
  t.after(async () => rm(root, { recursive: true, force: true }))
  const campaignDir = join(root, "campaign")
  await mkdir(campaignDir, { recursive: true })

  saveTrackerState(campaignDir, {
    version: 1,
    fullName: "demo/watch-lib",
    campaignDir,
    status: "running",
    phase: "fixing",
    deliveryMode: "pr",
    openPrCount: 0,
    maxActivePrsPerRepo: 3,
    activeIssues: [
      { number: 7, title: "Fix race", taskId: "watch-lib-issue-7", workspace: ".", phase: "turn1_repro", startedAt: "2026-12-30T10:00:00.000Z" },
    ],
  })

  const lines = []
  let tick = 0
  const res = await watchIssueTracker({
    campaignDir,
    intervalMs: 50,
    untilDone: true,
    compact: true,
    json: true,
    stdout: (s) => lines.push(s.trim()),
    sleepImpl: async () => {
      tick++
      if (tick === 1) {
        // No change on tick 2 -> must NOT emit duplicate line
        return
      }
      if (tick === 2) {
        // Phase advances -> must emit 2nd line
        saveTrackerState(campaignDir, {
          version: 1,
          fullName: "demo/watch-lib",
          campaignDir,
          status: "running",
          phase: "fixing",
          deliveryMode: "pr",
          openPrCount: 0,
          maxActivePrsPerRepo: 3,
          activeIssues: [
            { number: 7, title: "Fix race", taskId: "watch-lib-issue-7", workspace: ".", phase: "turn2_fix", startedAt: "2026-12-30T10:00:00.000Z" },
          ],
        })
        return
      }
      // Settled state -> emit 3rd line and exit 0
      saveTrackerState(campaignDir, {
        version: 1,
        fullName: "demo/watch-lib",
        campaignDir,
        status: "dispatched",
        phase: "dispatched",
        deliveryMode: "pr",
        openPrCount: 1,
        maxActivePrsPerRepo: 3,
        activeIssues: [],
      })
    },
    maxTicks: 10,
  })

  assert.equal(res.exitCode, 0)
  assert.equal(res.status, "dispatched")
  assert.equal(lines.length, 3, `expected exactly 3 deduplicated watch lines, got ${lines.length}`)
  assert.equal(JSON.parse(lines[0]).active[0].phase, "turn1_repro")
  assert.equal(JSON.parse(lines[1]).active[0].phase, "turn2_fix")
  assert.equal(JSON.parse(lines[2]).status, "dispatched")
})

test("renamed universal skill skills/oss-autopilot exists with valid frontmatter and package.json entry", async () => {
  const skillMd = await readFile(join(process.cwd(), "skills", "oss-autopilot", "SKILL.md"), "utf8")
  const openaiYaml = await readFile(join(process.cwd(), "skills", "oss-autopilot", "agents", "openai.yaml"), "utf8")
  const pkg = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8"))
  assert.match(skillMd, /^---\r?\nname:\s*oss-autopilot\b/)
  assert.match(skillMd, /track\s+"<owner\/repo\|url>"\s+--plan\s+--json\s+--compact/)
  assert.match(openaiYaml, /\$oss-autopilot/)
  assert.ok(pkg.files.includes("skills/oss-autopilot"))
  assert.ok(!pkg.files.includes("skills/pirten-quality"))
})
