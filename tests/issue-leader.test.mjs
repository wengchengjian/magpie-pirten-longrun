import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { ISSUE_INSTRUCTIONS, issueKey, loadIssueLedger } from "../src/issue-farming.mjs"
import {
  buildExpertLeaderPrompt,
  classifyChangedFiles,
  estimateIssueComplexity,
  evaluateTaskDispatchComplexity,
  evaluateWorkerCheckpoint,
  finalizeLeaderWorkers,
  inspectLeaderWorkers,
  prepareIssueBriefs,
  promptSimilarity,
  runLeaderTurnBatch,
  triageLeaderIssues,
  validateLeaderPrompt,
  validateReplyEvidence,
} from "../src/issue-leader.mjs"
import { parseOrchestratorCli, runTrackCommand } from "../scripts/quality-orchestrator.mjs"

function git(cwd, args, env = process.env) {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim()
}

async function createUpstreamBareRepo(root, { files = {} } = {}) {
  const bareDir = join(root, "upstream.git")
  const seedDir = join(root, "seed")
  await mkdir(bareDir, { recursive: true })
  await mkdir(seedDir, { recursive: true })
  git(bareDir, ["init", "--bare"])
  git(seedDir, ["init", "-b", "main"])
  await writeFile(join(seedDir, "LICENSE"), "MIT License\nPermission is hereby granted, free of charge\n", "utf8")
  await writeFile(join(seedDir, "package.json"), JSON.stringify({
    name: "demo-router",
    version: "1.0.0",
    type: "module",
    license: "MIT",
    scripts: { test: "node --test" },
  }, null, 2), "utf8")
  await writeFile(
    join(seedDir, "src", "parser.mjs").replace(/\\src\\parser\.mjs$/, ""),
    "",
  ).catch(() => {})
  await mkdir(join(seedDir, "src"), { recursive: true })
  await mkdir(join(seedDir, "tests"), { recursive: true })
  await writeFile(join(seedDir, "src", "parser.mjs"), "export function parsePort(v) { return Number(v) }\n", "utf8")
  await writeFile(join(seedDir, "src", "retry.mjs"), "export function nextDelay(n) { return n * 100 }\n", "utf8")
  await writeFile(
    join(seedDir, "tests", "basic.test.mjs"),
    'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { parsePort } from "../src/parser.mjs"\ntest("parsePort", () => assert.equal(parsePort("80"), 80))\n',
    "utf8",
  )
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

function makeMockGithubClient(issues) {
  return {
    hasAuth: () => false,
    async getRepo(owner, repo) {
      return { full_name: `${owner}/${repo}`, default_branch: "main", license: { spdx_id: "MIT" } }
    },
    async listOpenPulls() {
      return []
    },
    async listOpenIssues(_owner, _repo, { page = 1 } = {}) {
      return page === 1 ? issues : []
    },
    async getIssue(_owner, _repo, num) {
      return issues.find((i) => i.number === num) || null
    },
    async listIssueTimeline() {
      return []
    },
    async listIssueComments() {
      return []
    },
  }
}

test("validateLeaderPrompt 拦截空/短句/机械凑轮/静态模板以及跨 Issue 同质化首问", () => {
  assert.equal(validateLeaderPrompt("").violation, "empty_prompt")
  assert.equal(validateLeaderPrompt("继续").violation, "trivial_or_filler_prompt")
  assert.equal(validateLeaderPrompt("请再检查一下边界。").violation, "trivial_or_filler_prompt")
  assert.equal(validateLeaderPrompt("帮我把测试修一下吧").violation, "prompt_too_short")
  assert.equal(validateLeaderPrompt(`${ISSUE_INSTRUCTIONS}\n修复 #42`).violation, "boilerplate_template")
  assert.equal(
    validateLeaderPrompt("首轮只读审查。在 2 分钟内选一个公开行为，沿同一条调用链做 5 项检查。").violation,
    "boilerplate_template",
  )

  const promptIssue42 = "请排查 src/parser.mjs 中 parsePort 对空字符串和负数端口返回异常值的问题，检查调用方错误处理并在 tests/ 下补齐边界回归测试，修完运行 npm test。"
  const valid1 = validateLeaderPrompt(promptIssue42, { turnIndex: 1, issueNumber: 42 })
  assert.equal(valid1.ok, true)

  // Swapping only the file name & issue number while reusing the exact same sentence structure is rejected
  const clonedForIssue58 = "请排查 src/retry.mjs 中 nextDelay 对空字符串和负数端口返回异常值的问题，检查调用方错误处理并在 tests/ 下补齐边界回归测试，修完运行 npm test。"
  const rejected = validateLeaderPrompt(clonedForIssue58, {
    turnIndex: 1,
    issueNumber: 58,
    priorPrompts: [{ issueNumber: 42, text: promptIssue42 }],
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.violation, "homogenized_prompt")
  assert.equal(rejected.similarIssue, 42)
  assert.ok(promptSimilarity(promptIssue42, clonedForIssue58) >= 0.72)

  // Distinct, issue-specific natural phrasing passes cleanly
  const distinctIssue58 = "Issue #58 反馈重试退避在高并发抖动场景下没有上限且可能溢出为 NaN。请先通读 src/retry.mjs 的退避计算与取消逻辑，设计并实现带抖动上限的修正方案，补充并发和非法参数用例后跑通全量测试。"
  const valid2 = validateLeaderPrompt(distinctIssue58, {
    turnIndex: 1,
    issueNumber: 58,
    priorPrompts: [{ issueNumber: 42, text: promptIssue42 }],
  })
  assert.equal(valid2.ok, true)

  // Same-session duplicate turn is rejected
  const sameSessionDup = validateLeaderPrompt(promptIssue42, {
    turnIndex: 2,
    issueNumber: 42,
    sameSessionPrompts: [promptIssue42],
  })
  assert.equal(sameSessionDup.ok, false)
  assert.equal(sameSessionDup.violation, "duplicate_in_session")

  // Worker contract is enforced before dispatch: installation/config tampering/test weakening are rejected,
  // while explicit negative reminders such as "不要修改锁文件" remain allowed.
  assert.equal(
    validateLeaderPrompt("请先运行 npm install 安装依赖，再修复 src/parser.mjs 的空字符串端口校验并补齐回归测试。").violation,
    "forbidden_worker_instruction",
  )
  assert.equal(
    validateLeaderPrompt("请修改 jest.config.js 与 package.json 后修复 src/parser.mjs 的端口校验并运行测试。").violation,
    "forbidden_worker_instruction",
  )
  assert.equal(
    validateLeaderPrompt("请先安装缺少的依赖，再修复 src/parser.mjs 的空字符串端口校验并补齐回归测试。").violation,
    "forbidden_worker_instruction",
  )
  assert.equal(
    validateLeaderPrompt("请修复 src/parser.mjs 的空字符串端口校验并补齐回归测试；不要修改锁文件、不要跳过失败测试，完成后跑通验证。").ok,
    true,
  )
})

test("Worker 提示词不追加执行契约，并拒绝泄露自动化内部路径与标记", () => {
  assert.equal(validateLeaderPrompt("修复 src/parser.mjs 的端口校验缺陷并运行仓库现有测试验证。").ok, true)
  for (const leaked of [
    "修复 src/parser.mjs 的端口校验缺陷后运行 node ../../run-verify.cjs 确认测试通过。",
    "按 Worker execution contract v1 的要求修复 src/parser.mjs 的端口校验缺陷并验证。",
    "排查 pirten-quality-campaigns 目录下的记录并修复 src/parser.mjs 的端口校验缺陷。",
    "按 brief.verifyCmd 的要求修复 src/parser.mjs 的端口校验缺陷并完成验证。",
    "修复 src/parser.mjs 的端口校验缺陷并按 [quality-repair] 的复核要求补充验证。",
  ]) {
    assert.equal(validateLeaderPrompt(leaked).violation, "automation_trace_leak", leaked)
  }
})

test("validateReplyEvidence 要求引用当前 diff 文件/符号或 verify 具体报错", () => {
  const diffExcerpt = [
    "--- a/src/parser.mjs",
    "+++ b/src/parser.mjs",
    "+export function parsePort(v) {",
    "+  return Number(v) + 1",
    "+}",
  ].join("\n")
  const verifyResult = {
    passed: false,
    outputExcerpt: "FAIL test/parser.test.mjs\nAssertionError: expected 81 to equal 80",
  }

  const generic = validateReplyEvidence("当前实现整体接近完成，请继续打磨细节并确保收尾检查全部通过。", {
    changedFiles: ["src/parser.mjs"],
    diffExcerpt,
    verifyResult,
  })
  assert.equal(generic.ok, false)
  assert.equal(generic.violation, "reply_evidence_required")

  const pathMatched = validateReplyEvidence("请修正 src/parser.mjs 中 parsePort 把 80 加一变成 81 的回归。", {
    changedFiles: ["src/parser.mjs"],
    diffExcerpt,
    verifyResult,
  })
  assert.equal(pathMatched.ok, true)
  assert.deepEqual(pathMatched.matched.files, ["src/parser.mjs"])

  const symbolMatched = validateReplyEvidence("parsePort 的边界校验仍把合法端口多加了 1，请修正后重跑验证。", {
    changedFiles: [],
    diffExcerpt,
    verifyResult: null,
  })
  assert.equal(symbolMatched.ok, true)
  assert.ok(symbolMatched.matched.diffSymbols.includes("parsePort"))

  const verifyMatched = validateReplyEvidence("verify.out 显示 expected 81 to equal 80，请按该具体失败点修正。", {
    changedFiles: [],
    diffExcerpt: "",
    verifyResult,
  })
  assert.equal(verifyMatched.ok, true)
  assert.ok(verifyMatched.matched.verifyTokens.includes("expected 81 to equal 80"))
})

test("Leader host 隔离按账号 Key 初始化独立 CODEX_HOME", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-leader-host-isolation-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "campaign")
  const keyFile = join(root, "account.key")
  await writeFile(keyFile, "leader-account-key\n", "utf8")
  const localGitExec = (cwd, args, opts = {}) => {
    const rewritten = args.map((arg) => (arg === "https://github.com/acme/demo-router.git" ? bareDir : arg))
    return git(cwd, rewritten, opts.env)
  }
  const gh = makeMockGithubClient([
    {
      number: 42,
      title: "parsePort accepts empty string and negative values instead of throwing",
      body: "Calling parsePort('') returns 0 in src/parser.mjs; callers expect strict validation.",
      labels: [{ name: "bug" }],
      comments: 0,
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
      html_url: "https://github.com/acme/demo-router/issues/42",
    },
  ])
  const briefed = await prepareIssueBriefs({
    repo: "acme/demo-router",
    campaignDir,
    explicitIssues: [42],
    client: gh,
    gitExec: localGitExec,
  })
  assert.equal(briefed.ok, true)

  let observedCodexHome = ""
  const sent = await runLeaderTurnBatch({
    repo: "acme/demo-router",
    campaignDir,
    mode: "send",
    isolation: "host",
    gatewayKeyFile: keyFile,
    env: { ...process.env, MAGPIE_ADDR: "127.0.0.1:4568" },
    items: [{
      issue: 42,
      prompt: "请定位 src/parser.mjs 的端口解析契约缺口，核对调用链与回归测试，最终运行 npm test 验证空串和负数端口行为。",
    }],
    execWorker: async ({ codexHome }) => {
      observedCodexHome = codexHome
      assert.match(await readFile(join(codexHome, "config.toml"), "utf8"), /127\.0\.0\.1:4568/)
      assert.equal(JSON.parse(await readFile(join(codexHome, "auth.json"), "utf8")).OPENAI_API_KEY, "leader-account-key")
      return { status: 0, stdout: "worker ok", sessionId: "11111111-2222-4333-8444-666666666666" }
    },
    gitExec: localGitExec,
  })
  assert.equal(sent.ok, true)
  assert.ok(observedCodexHome)
  assert.equal(existsSync(join(observedCodexHome, "config.toml")), true)
})

test("classifyChangedFiles 与 estimateIssueComplexity 准确识别多文件工程复杂度", () => {
  const cls = classifyChangedFiles(["src/parser.mjs", "src/retry.mjs", "tests/parser.test.mjs", "README.md"])
  assert.deepEqual(cls.sourceFiles, ["src/parser.mjs", "src/retry.mjs"])
  assert.deepEqual(cls.testFiles, ["tests/parser.test.mjs"])
  assert.deepEqual(cls.otherFiles, ["README.md"])

  const high = estimateIssueComplexity(
    {
      title: "Race condition causes timeout and memory leak in stream parser",
      bodyExcerpt: "Stack trace at src/parser.mjs:42 and src/retry.mjs:18 under concurrent retry.",
    },
    { workspaceFiles: Array.from({ length: 12 }, (_, i) => `src/f${i}.mjs`) },
  )
  assert.equal(high.level, "high")

  const low = estimateIssueComplexity({ title: "Fix typo in README", bodyExcerpt: "Spelling mistake in badge." }, { workspaceFiles: [] })
  assert.equal(low.level, "low")
})

test("Leader 交互式多 Worker 完整闭环：brief → 并发 send → inspect → reply 纠偏 → S 档门禁拦截/放行 finalize → triage", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-leader-e2e-"))
  context.after(() => rm(root, { recursive: true, force: true }))

  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "campaign")
  const issues = [
    {
      number: 42,
      title: "parsePort accepts empty string and negative values instead of throwing",
      body: "Calling parsePort('') returns 0 and parsePort(-1) returns -1 in src/parser.mjs; callers expect strict validation.",
      labels: [{ name: "bug" }],
      comments: 0,
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
      html_url: "https://github.com/acme/demo-router/issues/42",
    },
    {
      number: 58,
      title: "nextDelay overflows without cap on high retry counts",
      body: "When retry attempt is huge or NaN in src/retry.mjs, backoff returns NaN or unbounded timeout.",
      labels: [{ name: "bug" }],
      comments: 0,
      created_at: "2026-12-21T00:00:00Z",
      updated_at: "2026-12-26T00:00:00Z",
      html_url: "https://github.com/acme/demo-router/issues/58",
    },
    {
      number: 71,
      title: "Old crash already fixed on main",
      body: "Cannot reproduce on current HEAD.",
      labels: [{ name: "bug" }],
      comments: 0,
      created_at: "2026-12-22T00:00:00Z",
      updated_at: "2026-12-26T00:00:00Z",
      html_url: "https://github.com/acme/demo-router/issues/71",
    },
  ]

  // Redirect github remote URL to local bare repo in gitExec
  const localGitExec = (cwd, args, opts = {}) => {
    const rewritten = args.map((a) => (a === "https://github.com/acme/demo-router.git" ? bareDir : a))
    return git(cwd, rewritten, opts.env)
  }
  const gh = makeMockGithubClient(issues)

  // 1. Brief 3 issues
  const briefed = await prepareIssueBriefs({
    repo: "acme/demo-router",
    campaignDir,
    explicitIssues: [42, 58, 71],
    client: gh,
    gitExec: localGitExec,
  })
  assert.equal(briefed.ok, true)
  assert.equal(briefed.briefs.length, 3)
  assert.equal(briefed.briefs[0].sessionMode, "new_session")
  assert.ok(briefed.briefs[0].worktreeSnapshot.workspaceFiles.includes("src/parser.mjs"))
  assert.equal(briefed.briefs[0].verifyCmd, "npm test")
  assert.equal(briefed.briefs[0].verifyScript, undefined)
  assert.doesNotMatch(briefed.sTierGuidance, /run-verify\.cjs/)
  assert.match(briefed.sTierGuidance, /verifyCmd/)
  assert.match(briefed.sTierGuidance, /container/)
  assert.equal(existsSync(join(campaignDir, "run-verify.cjs")), false)

  // 2. Reject homogenized batch BEFORE spawning any Worker
  let workerCalls = 0
  await assert.rejects(
    () => runLeaderTurnBatch({
      repo: "acme/demo-router",
      campaignDir,
      mode: "send",
      items: [
        { issue: 42, prompt: "请深入排查 src/parser.mjs 的参数校验缺陷，梳理调用方影响并补充完整回归测试后运行验证。" },
        { issue: 58, prompt: "请深入排查 src/retry.mjs 的参数校验缺陷，梳理调用方影响并补充完整回归测试后运行验证。" },
      ],
      isolation: "off",
      execWorker: async () => { workerCalls++; return { status: 0, stdout: "", sessionId: "should-not-run" } },
      gitExec: localGitExec,
    }),
    /homogenized_prompt/,
  )
  assert.equal(workerCalls, 0)

  // 3. Send distinct natural Turn 1 prompts to 2 concurrent Workers (#42 and #58)
  const workerInvocations = []
  const sessionCounters = new Map()
  const mockExecWorker = async ({ mode, sessionId, prompt, cwd, issueNumber, turnIndex }) => {
    workerInvocations.push({ mode, sessionId, issueNumber, turnIndex, prompt })
    const sid = sessionId || `11111111-2222-4333-8444-0000000000${issueNumber}`
    const state = sessionCounters.get(sid) || { userTurns: 0, assistantTurns: 0, toolCalls: 0 }
    state.userTurns += 1
    state.assistantTurns += turnIndex === 1 ? 8 : 10
    state.toolCalls += 4
    sessionCounters.set(sid, state)

    if (issueNumber === 42 && turnIndex === 1) {
      // Turn 1: edits only 1 file with a bug so verifyCmd fails
      await writeFile(join(cwd, "src", "parser.mjs"), "export function parsePort(v) { if (v === '') throw new RangeError('empty'); return Number(v) + 1 }\n", "utf8")
      return { status: 0, stdout: "Initial fix in src/parser.mjs", sessionId: sid }
    }
    if (issueNumber === 42 && turnIndex === 2) {
      // Turn 2: fixes bug cleanly + adds regression test file (multi-file!)
      await writeFile(
        join(cwd, "src", "parser.mjs"),
        "export function parsePort(v) {\n  if (v === '' || v === null || v === undefined) throw new RangeError('invalid port')\n  const n = Number(v)\n  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new RangeError('port out of range')\n  return n\n}\n",
        "utf8",
      )
      await writeFile(
        join(cwd, "tests", "parser-edge.test.mjs"),
        'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { parsePort } from "../src/parser.mjs"\ntest("rejects empty and negative ports", () => {\n  assert.throws(() => parsePort(""))\n  assert.throws(() => parsePort(-1))\n  assert.equal(parsePort("443"), 443)\n})\n',
        "utf8",
      )
      return { status: 0, stdout: "Root Cause: parsePort lacked integer range validation.\nFix: validated input in src/parser.mjs and added tests/parser-edge.test.mjs.", sessionId: sid }
    }
    if (issueNumber === 58 && turnIndex === 1) {
      // Turn 1: fixes source + test directly, but still only 1 user turn & 8 assistant turns (not yet S-tier ready!)
      await writeFile(
        join(cwd, "src", "retry.mjs"),
        "export function nextDelay(n, maxMs = 30_000) {\n  const attempt = Number.isFinite(Number(n)) && Number(n) > 0 ? Math.floor(Number(n)) : 1\n  return Math.min(maxMs, attempt * 100)\n}\n",
        "utf8",
      )
      await writeFile(
        join(cwd, "tests", "retry-cap.test.mjs"),
        'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { nextDelay } from "../src/retry.mjs"\ntest("caps delay and handles NaN", () => {\n  assert.equal(nextDelay(NaN), 100)\n  assert.equal(nextDelay(9999), 30_000)\n})\n',
        "utf8",
      )
      return { status: 0, stdout: "Capped nextDelay in src/retry.mjs and added tests/retry-cap.test.mjs", sessionId: sid }
    }
    return { status: 0, stdout: "Completed refinement", sessionId: sid }
  }
  const mockInspectSession = async ({ sessionId }) => {
    const s = sessionCounters.get(sessionId)
    return s
      ? {
          realUserTurns: s.userTurns,
          meaningfulUserTurns: s.userTurns,
          assistantTurns: s.assistantTurns,
          toolCalls: s.toolCalls,
          unmatchedToolCalls: 0,
          codeEditCalls: s.userTurns >= 2 ? 3 : 1,
          testRunCalls: s.userTurns >= 2 ? 2 : 1,
          testRunFailed: s.userTurns >= 2 ? 1 : 1,
          testRunPassed: s.userTurns >= 2 ? 1 : 0,
          selfCorrectionCycles: s.userTurns >= 2 ? 1 : 0,
          hasClosedLoop: s.userTurns >= 2,
          hasSelfCorrection: s.userTurns >= 2,
          engineeringDepth: s.userTurns >= 2 ? "s_tier" : "b_tier",
          finishedAt: "2027-01-01T00:00:00.000Z",
        }
      : null
  }

  await assert.rejects(
    () => runLeaderTurnBatch({
      repo: "acme/demo-router",
      campaignDir,
      mode: "send",
      isolation: "off",
      allowLowComplexity: true,
      items: [{ issue: 42, prompt: "请全面审查 src/parser.mjs 所有调用方并修复发现的问题，然后运行 npm test。" }],
      execWorker: mockExecWorker,
      inspectSession: mockInspectSession,
      gitExec: localGitExec,
    }),
    /open_ended_task/,
  )

  const sendRes = await runLeaderTurnBatch({
    repo: "acme/demo-router",
    campaignDir,
    mode: "send",
    concurrency: 2,
    isolation: "off",
    items: [
      {
        issue: 42,
        prompt: "端口解析模块 src/parser.mjs 对空字符串和负数输入会悄悄返回 0 或负数，请先梳理它的调用契约、定位根因并设计严格校验方案，顺手验证现有测试。",
      },
      {
        issue: 58,
        prompt: "当重试次数过大或传入 NaN 时，src/retry.mjs 的退避延迟会失控或变成 NaN。请评估合理的上限策略与非法入参回退，在源码与测试里落地验证。",
      },
    ],
    execWorker: mockExecWorker,
    inspectSession: mockInspectSession,
    gitExec: localGitExec,
  })
  assert.equal(sendRes.ok, true)
  assert.equal(sendRes.results.length, 2)
  const r42Turn1 = sendRes.results.find((r) => r.issueNumber === 42)
  const r58Turn1 = sendRes.results.find((r) => r.issueNumber === 58)
  const inv42Turn1 = workerInvocations.find((entry) => entry.issueNumber === 42 && entry.turnIndex === 1)
  assert.equal(
    inv42Turn1.prompt,
    "端口解析模块 src/parser.mjs 对空字符串和负数输入会悄悄返回 0 或负数，请先梳理它的调用契约、定位根因并设计严格校验方案，顺手验证现有测试。",
  )
  assert.doesNotMatch(inv42Turn1.prompt, /Worker execution contract|run-verify\.cjs|\[quality-repair\]/)
  assert.equal(r42Turn1.workerContractVersion, undefined)
  assert.equal(r42Turn1.environment?.ok, true)
  assert.equal(existsSync(join(campaignDir, "ENVIRONMENT.md")), true)
  assert.match(await readFile(join(campaignDir, "ENVIRONMENT.md"), "utf8"), /#42/)
  assert.equal(r42Turn1.recommendedNextAction, "reply_fix_verify")
  assert.equal(r42Turn1.verify.passed, false)
  assert.equal(r42Turn1.sTier.readyToFinalize, false)
  assert.equal(r58Turn1.verify.passed, true)
  assert.equal(r58Turn1.recommendedNextAction, "reply_worker_self_verify")
  assert.equal(r58Turn1.sTier.readyToFinalize, false)
  assert.equal(r58Turn1.sessionHealth.atRiskShortSession, true)
  assert.ok(r58Turn1.sTier.gaps.includes("user turns 1/2 — below S-tier threshold"))
  assert.ok(r58Turn1.sTier.gaps.includes("assistant turns 8/15 — below S-tier depth threshold"))

  // Drain-First Guard: while #42 and #58 are below S-tier floor (u=1, a=8), opening a fresh Pirten session on #71 is blocked!
  await assert.rejects(
    () => runLeaderTurnBatch({
      repo: "acme/demo-router",
      campaignDir,
      mode: "send",
      isolation: "off",
      items: [{ issue: 71, prompt: "核实 Issue #71 反馈的崩溃在当前主干代码里是否依然存在并追踪具体调用栈。" }],
      execWorker: mockExecWorker,
      gitExec: localGitExec,
    }),
    /Short-session guard blocked/,
  )

  // Triage Short-Session Shield: refusing to silently drop #58's active u=1/a=8 Pirten session without explicit override
  assert.throws(
    () => triageLeaderIssues({
      repo: "acme/demo-router",
      campaignDir,
      issues: [58],
      status: "not_reproducible",
      reason: "test shield",
      gitExec: localGitExec,
    }),
    /Short-session guard blocked closing Pirten session/,
  )

  // 4. Re-briefing #42 detects resume_existing so Leader never opens a duplicate session
  const reBrief = await prepareIssueBriefs({
    repo: "acme/demo-router",
    campaignDir,
    explicitIssues: [42],
    client: gh,
    gitExec: localGitExec,
  })
  assert.equal(reBrief.briefs[0].sessionMode, "resume_existing")
  assert.equal(reBrief.briefs[0].existingSession.sessionId, r42Turn1.sessionId)

  // 5. Finalize is BLOCKED for #58 before Turn 2 review (S-tier gate!)
  const blockedFinalize = await finalizeLeaderWorkers({
    repo: "acme/demo-router",
    campaignDir,
    issues: [58],
    submitPr: false,
    verifySession: false,
    inspectSession: mockInspectSession,
    gitExec: localGitExec,
  })
  assert.equal(blockedFinalize.ok, false)
  assert.equal(blockedFinalize.results[0].status, "s_tier_not_ready")

  // 5.5 Ready sessions reject further replies; evidence gate must not be bypassed by a new turn
  const readyMetrics = async ({ sessionId }) => {
    const base = await mockInspectSession({ sessionId })
    return {
      ...base,
      realUserTurns: 2,
      meaningfulUserTurns: 2,
      assistantTurns: 20,
      codeEditCalls: 3,
      testRunCalls: 2,
      testRunFailed: 1,
      testRunPassed: 1,
      selfCorrectionCycles: 1,
      hasClosedLoop: true,
      hasSelfCorrection: true,
      engineeringDepth: "s_tier",
    }
  }
  const callsBeforeReadyGate = workerInvocations.length
  await assert.rejects(
    () => runLeaderTurnBatch({
      repo: "acme/demo-router",
      campaignDir,
      mode: "reply",
      isolation: "off",
      items: [{
        issue: 58,
        prompt: "结合 src/retry.mjs 与 tests/retry-cap.test.mjs 的当前 diff，确认 nextDelay 对 NaN 和超大重试次数的上限处理并给出验收结论。",
      }],
      execWorker: mockExecWorker,
      inspectSession: readyMetrics,
      gitExec: localGitExec,
    }),
    /reply_not_needed_ready_to_finalize/,
  )
  assert.equal(workerInvocations.length, callsBeforeReadyGate)

  // 6. Leader inspects active workers and sends concrete diff-grounded reply to #42 (resumes same sessionId!)
  const inspected = await inspectLeaderWorkers({
    repo: "acme/demo-router",
    campaignDir,
    issues: [42, 58],
    inspectSession: mockInspectSession,
    gitExec: localGitExec,
  })
  assert.equal(inspected.count, 2)
  assert.match(inspected.workers[0].diffExcerpt, /parsePort/)

  const callsBeforeGenericReply = workerInvocations.length
  await assert.rejects(
    () => runLeaderTurnBatch({
      repo: "acme/demo-router",
      campaignDir,
      mode: "reply",
      isolation: "off",
      items: [{
        issue: 42,
        prompt: "当前改动整体已经接近完成，请继续打磨实现细节并确认收尾检查全部通过。",
      }],
      execWorker: mockExecWorker,
      inspectSession: mockInspectSession,
      gitExec: localGitExec,
    }),
    /reply_evidence_required/,
  )
  assert.equal(workerInvocations.length, callsBeforeGenericReply)

  const replyRes = await runLeaderTurnBatch({
    repo: "acme/demo-router",
    campaignDir,
    mode: "reply",
    isolation: "off",
    items: [
      {
        issue: 42,
        prompt: "刚看 diff 和 npm test 报错，src/parser.mjs 里的 `Number(v) + 1` 把合法端口 80 改成了 81 导致回归失败。请修正整数范围 1..65535 校验，同时在 tests/ 下补一份针对空字符串、负数和边界端口的独立回归测试再重跑验证。",
      },
    ],
    execWorker: mockExecWorker,
    inspectSession: mockInspectSession,
    gitExec: localGitExec,
  })
  assert.equal(replyRes.ok, true)
  const r42Turn2 = replyRes.results[0]
  assert.equal(
    workerInvocations.at(-1).prompt,
    "刚看 diff 和 npm test 报错，src/parser.mjs 里的 `Number(v) + 1` 把合法端口 80 改成了 81 导致回归失败。请修正整数范围 1..65535 校验，同时在 tests/ 下补一份针对空字符串、负数和边界端口的独立回归测试再重跑验证。",
  )
  assert.equal(r42Turn2.sessionId, r42Turn1.sessionId)
  assert.equal(workerInvocations.at(-1).mode, "resume")
  assert.equal(r42Turn2.verify.passed, true)
  assert.equal(r42Turn2.sTier.multiFile, true)
  assert.equal(r42Turn2.sTier.multiTurn, true)
  assert.equal(r42Turn2.sTier.depthMet, true)
  assert.equal(r42Turn2.sTier.readyToFinalize, true)
  assert.equal(r42Turn2.recommendedNextAction, "ready_to_finalize")

  const callsBeforeTurn3 = workerInvocations.length
  await assert.rejects(
    () => runLeaderTurnBatch({
      repo: "acme/demo-router",
      campaignDir,
      mode: "reply",
      isolation: "off",
      items: [{
        issue: 42,
        prompt: "复核 src/parser.mjs 的 parsePort 实现和 tests/parser-edge.test.mjs 断言，确认空字符串与负数端口都已覆盖。",
      }],
      execWorker: mockExecWorker,
      inspectSession: mockInspectSession,
      gitExec: localGitExec,
    }),
    /reply_turn_limit_reached/,
  )
  assert.equal(workerInvocations.length, callsBeforeTurn3)

  // 7. Finalize #42 in local_patch mode with remote quality gate passing
  let remoteCheckCalled = false
  const finalized = await finalizeLeaderWorkers({
    repo: "acme/demo-router",
    campaignDir,
    issues: [42],
    submitPr: false,
    verifySession: true,
    qualityMode: "strict",
    inspectSession: mockInspectSession,
    checkRemoteQuality: async ({ sessionId }) => {
      remoteCheckCalled = true
      assert.equal(sessionId, r42Turn1.sessionId)
      return { ok: true, applicable: true, status: "pass", verdict: "pass" }
    },
    gitExec: localGitExec,
  })
  assert.equal(remoteCheckCalled, true)
  assert.equal(finalized.ok, true)
  assert.equal(finalized.results[0].status, "local_draft")
  assert.ok(existsSync(finalized.results[0].pr.patchFile))
  assert.ok(existsSync(finalized.results[0].pr.draftFile))

  // 8. Honest triage for #71 records status and cleans up worktree
  const wt71 = briefed.briefs.find((b) => b.issue.number === 71).worktreePath
  assert.equal(existsSync(wt71), true)
  const triaged = triageLeaderIssues({
    repo: "acme/demo-router",
    campaignDir,
    issues: [71],
    status: "already_fixed",
    reason: "Confirmed fixed in main HEAD commit",
    gitExec: localGitExec,
  })
  assert.equal(triaged.ok, true)
  assert.equal(triaged.triaged[0].status, "already_fixed")
  const ledger = loadIssueLedger(join(campaignDir, "issue-ledger.json"))
  assert.equal(ledger.issues[issueKey("acme/demo-router", 71)].status, "already_fixed")
})

test("track send 在新会话派发前强制执行环境预检，失败时零 Worker 启动", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-leader-preflight-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "camp")
  const localGitExec = (cwd, args, opts = {}) => {
    const rewritten = args.map((arg) => (arg === "https://github.com/acme/demo-router.git" ? bareDir : arg))
    return git(cwd, rewritten, opts.env)
  }
  const gh = makeMockGithubClient([
    {
      number: 42,
      title: "parsePort accepts empty string and negative values instead of throwing",
      body: "Calling parsePort('') returns 0 and parsePort(-1) returns -1 in src/parser.mjs.",
      labels: [{ name: "bug" }],
      comments: 0,
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
      html_url: "https://github.com/acme/demo-router/issues/42",
    },
  ])
  const briefed = await prepareIssueBriefs({
    repo: "acme/demo-router",
    campaignDir,
    explicitIssues: [42],
    client: gh,
    gitExec: localGitExec,
  })
  assert.equal(briefed.ok, true)

  let workerCalls = 0
  let seenCommand = ""
  await assert.rejects(
    () => runLeaderTurnBatch({
      repo: "acme/demo-router",
      campaignDir,
      mode: "send",
      isolation: "off",
      items: [{
        issue: 42,
        prompt: "请定位 src/parser.mjs 的端口解析契约缺口，核对调用链与回归测试，最终运行 npm test 验证空串和负数端口行为。",
      }],
      runShell: (command) => {
        seenCommand = command
        return { status: 1, stdout: "", stderr: "Cannot find module 'missing-dep'", timedOut: false }
      },
      execWorker: async () => {
        workerCalls++
        return { status: 0, stdout: "should not run", sessionId: "unexpected" }
      },
      gitExec: localGitExec,
    }),
    /worker_environment_not_ready/,
  )
  assert.equal(seenCommand, "npm test")
  assert.equal(workerCalls, 0)
  const environmentFile = join(campaignDir, "runs", "issue-42", "environment.json")
  const failedEnvironment = JSON.parse(await readFile(environmentFile, "utf8"))
  assert.equal(failedEnvironment.ok, false)
  assert.equal(failedEnvironment.verifyCmd, "npm test")
  assert.equal(failedEnvironment.exitCode, 1)
  assert.match(failedEnvironment.setupSuggestion, /npm install/)
  assert.equal(failedEnvironment.runtime.abi, process.versions.modules)
  const environmentDoc = await readFile(join(campaignDir, "ENVIRONMENT.md"), "utf8")
  assert.match(environmentDoc, /#42/)
  assert.match(environmentDoc, /❌/)

  let capturedPrompt = ""
  const sent = await runLeaderTurnBatch({
    repo: "acme/demo-router",
    campaignDir,
    mode: "send",
    isolation: "off",
    items: [{
      issue: 42,
      prompt: "请定位 src/parser.mjs 的端口解析契约缺口，核对调用链与回归测试，最终运行 npm test 验证空串和负数端口行为。",
    }],
    runShell: () => ({ status: 0, stdout: "baseline ok", stderr: "", timedOut: false }),
    execWorker: async ({ prompt }) => {
      capturedPrompt = prompt
      return { status: 0, stdout: "done", sessionId: "33333333-4444-4555-8666-777777777777" }
    },
    gitExec: localGitExec,
  })
  assert.equal(sent.ok, true)
  assert.equal(
    capturedPrompt,
    "请定位 src/parser.mjs 的端口解析契约缺口，核对调用链与回归测试，最终运行 npm test 验证空串和负数端口行为。",
  )
  assert.doesNotMatch(capturedPrompt, /Worker execution contract|run-verify\.cjs|\[quality-repair\]/)
  const passedEnvironment = JSON.parse(await readFile(environmentFile, "utf8"))
  assert.equal(passedEnvironment.ok, true)
  assert.match(await readFile(join(campaignDir, "ENVIRONMENT.md"), "utf8"), /✅/)
})

test("track 每轮前置重读 Worker 独立 key 绑定，send/reply 都走独立运行时", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-leader-runtime-binding-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "camp")
  const localGitExec = (cwd, args, opts = {}) => {
    const rewritten = args.map((arg) => (arg === "https://github.com/acme/demo-router.git" ? bareDir : arg))
    return git(cwd, rewritten, opts.env)
  }
  const gh = makeMockGithubClient([
    {
      number: 42,
      title: "parsePort accepts empty string and negative values instead of throwing",
      body: "Calling parsePort('') returns 0 and parsePort(-1) returns -1 in src/parser.mjs.",
      labels: [{ name: "bug" }],
      comments: 0,
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
      html_url: "https://github.com/acme/demo-router/issues/42",
    },
  ])
  const briefed = await prepareIssueBriefs({
    repo: "acme/demo-router",
    campaignDir,
    explicitIssues: [42],
    client: gh,
    gitExec: localGitExec,
  })
  assert.equal(briefed.ok, true)

  const keyFile = join(root, "worker-42.key")
  await writeFile(keyFile, "sk-round-one-d699\n", "utf8")
  const runtimeStarts = []
  const runtimeClosed = []
  const invocations = []
  const startRuntime = async ({ apiKey }) => {
    const index = runtimeStarts.length + 1
    runtimeStarts.push(apiKey.slice(-4))
    return {
      version: 1,
      url: `http://127.0.0.1:${46000 + index}`,
      port: 46000 + index,
      clientToken: `local-token-${index}`,
      close: async () => { runtimeClosed.push(index) },
    }
  }
  const execWorker = async ({ mode, cwd, codexHome, codexModel }) => {
    const toml = await readFile(join(codexHome, "config.toml"), "utf8")
    const auth = JSON.parse(await readFile(join(codexHome, "auth.json"), "utf8"))
    invocations.push({ mode, codexModel, toml, token: auth.OPENAI_API_KEY })
    if (invocations.length === 1) {
      await writeFile(join(cwd, "src", "parser.mjs"), "export function parsePort(v) { const n = Number(v); return Number.isInteger(n) && n > 0 && n <= 65535 ? n : NaN }\n", "utf8")
      await writeFile(join(cwd, "tests", "runtime-binding.test.mjs"), 'import test from "node:test"\ntest("binding", () => {})\n', "utf8")
    }
    return { status: 0, stdout: "worker done", sessionId: "33333333-4444-4555-8666-777777777777" }
  }

  const sent = await runLeaderTurnBatch({
    repo: "acme/demo-router",
    campaignDir,
    mode: "send",
    isolation: "off",
    apiKeyFile: keyFile,
    accountId: "d699",
    runVerify: false,
    items: [{
      issue: 42,
      prompt: "请定位 src/parser.mjs 的端口解析契约缺口，核对调用链与回归测试，最终运行 npm test 验证空串和负数端口行为。",
    }],
    runShell: () => ({ status: 0, stdout: "baseline ok", stderr: "", timedOut: false }),
    execWorker,
    startRuntime,
    gitExec: localGitExec,
  })
  assert.equal(sent.ok, true)
  assert.deepEqual(runtimeStarts, ["d699"])
  assert.deepEqual(runtimeClosed, [1])
  assert.equal(invocations[0].codexModel, "gpt-6.3-astra")
  assert.match(invocations[0].toml, /model_provider = "pirten-longrun"/)
  assert.match(invocations[0].toml, /base_url = "http:\/\/127\.0\.0\.1:46001\/v1"/)
  assert.doesNotMatch(invocations[0].toml, /model_catalog_json/)
  assert.equal(invocations[0].token, "local-token-1")

  const sessionFile = join(campaignDir, "runs", "issue-42", "leader-session.json")
  const firstSession = JSON.parse(await readFile(sessionFile, "utf8"))
  assert.equal(firstSession.runtimeBinding.keyHint, "d699")
  assert.equal(firstSession.runtimeBinding.accountId, "d699")
  assert.equal(firstSession.runtimeBinding.apiKeyFile, keyFile)
  const firstFingerprint = firstSession.runtimeBinding.keyFingerprint

  await writeFile(keyFile, "sk-round-two-182b\n", "utf8")
  const callsBeforeMismatch = invocations.length
  await assert.rejects(
    () => runLeaderTurnBatch({
      repo: "acme/demo-router",
      campaignDir,
      mode: "reply",
      isolation: "off",
      apiKeyFile: keyFile,
      accountId: "d699",
      runVerify: false,
      items: [{
        issue: 42,
        prompt: "刚看 diff 和 npm test 报错，src/parser.mjs 里的当前改动需要补齐 1..65535 的边界校验，并在 tests 下补一份空串、负数和普通端口 80 的独立回归测试后重跑验证。",
      }],
      execWorker,
      startRuntime,
      gitExec: localGitExec,
    }),
    /worker_account_binding_mismatch/,
  )
  assert.equal(invocations.length, callsBeforeMismatch)
  assert.equal(runtimeStarts.length, 1)
  assert.equal(runtimeClosed.length, 1)

  const replied = await runLeaderTurnBatch({
    repo: "acme/demo-router",
    campaignDir,
    mode: "reply",
    isolation: "off",
    apiKeyFile: keyFile,
    accountId: "182b",
    runVerify: false,
    items: [{
      issue: 42,
      prompt: "刚看 diff 和 npm test 报错，src/parser.mjs 里的当前改动需要补齐 1..65535 的边界校验，并在 tests 下补一份空串、负数和普通端口 80 的独立回归测试后重跑验证。",
    }],
    execWorker,
    startRuntime,
    gitExec: localGitExec,
  })
  assert.equal(replied.ok, true)
  assert.deepEqual(runtimeStarts, ["d699", "182b"])
  assert.deepEqual(runtimeClosed, [1, 2])
  assert.equal(invocations.length, 2)
  assert.equal(invocations[1].mode, "resume")
  assert.match(invocations[1].toml, /base_url = "http:\/\/127\.0\.0\.1:46002\/v1"/)
  assert.equal(invocations[1].token, "local-token-2")
  const secondSession = JSON.parse(await readFile(sessionFile, "utf8"))
  assert.equal(secondSession.runtimeBinding.keyHint, "182b")
  assert.equal(secondSession.runtimeBinding.accountId, "182b")
  assert.notEqual(secondSession.runtimeBinding.keyFingerprint, firstFingerprint)
})

test("track 独立运行时批次缺少任一 Worker key 时零启动阻断", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-leader-runtime-batch-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "camp")
  const keyFile = join(root, "worker-42.key")
  await writeFile(keyFile, "sk-batch-worker-d699\n", "utf8")
  const localGitExec = (cwd, args, opts = {}) => {
    const rewritten = args.map((arg) => (arg === "https://github.com/acme/demo-router.git" ? bareDir : arg))
    return git(cwd, rewritten, opts.env)
  }
  const gh = makeMockGithubClient([
    {
      number: 42,
      title: "parsePort accepts empty string and negative values instead of throwing",
      body: "Calling parsePort('') returns 0 and parsePort(-1) returns -1 in src/parser.mjs; callers expect strict validation.",
      labels: [{ name: "bug" }],
      comments: 0,
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
      html_url: "https://github.com/acme/demo-router/issues/42",
    },
    {
      number: 58,
      title: "nextDelay overflows without cap on high retry counts",
      body: "When retry attempt is huge or NaN in src/retry.mjs, backoff returns NaN or unbounded timeout.",
      labels: [{ name: "bug" }],
      comments: 0,
      created_at: "2026-12-21T00:00:00Z",
      updated_at: "2026-12-26T00:00:00Z",
      html_url: "https://github.com/acme/demo-router/issues/58",
    },
  ])
  const briefed = await prepareIssueBriefs({
    repo: "acme/demo-router",
    campaignDir,
    explicitIssues: [42, 58],
    client: gh,
    gitExec: localGitExec,
  })
  assert.equal(briefed.ok, true)

  let runtimeStarts = 0
  let workerCalls = 0
  let baselineCalls = 0
  await assert.rejects(
    () => runLeaderTurnBatch({
      repo: "acme/demo-router",
      campaignDir,
      mode: "send",
      isolation: "off",
      items: [
        {
          issue: 42,
          apiKeyFile: keyFile,
          prompt: "端口解析模块 src/parser.mjs 对空字符串和负数输入会悄悄返回 0 或负数，请先梳理它的调用契约、定位根因并设计严格校验方案，顺手验证现有测试。",
        },
        {
          issue: 58,
          prompt: "当重试次数过大或传入 NaN 时，src/retry.mjs 的退避延迟会失控或变成 NaN。请评估合理的上限策略与非法入参回退，在源码与测试里落地验证。",
        },
      ],
      runShell: () => {
        baselineCalls++
        return { status: 0, stdout: "baseline ok", stderr: "", timedOut: false }
      },
      execWorker: async () => {
        workerCalls++
        return { status: 0, stdout: "should not run", sessionId: "unexpected" }
      },
      startRuntime: async () => {
        runtimeStarts++
        return { version: 1, url: "http://127.0.0.1:47000", port: 47000, clientToken: "local", close: async () => {} }
      },
      gitExec: localGitExec,
    }),
    /worker_account_binding_not_ready/,
  )
  assert.equal(runtimeStarts, 0)
  assert.equal(workerCalls, 0)
  assert.equal(baselineCalls, 0)
})

test("quality-orchestrator CLI 解析并执行 track brief / inspect / triage 子命令", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-leader-cli-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "camp")

  const parsedSend = parseOrchestratorCli([
    "track", "send", "acme/demo-router", "42",
    "--campaign", campaignDir,
    "--prompt", "排查 src/parser.mjs 的端口校验问题并补齐回归测试验证。",
    "--verify", "--json", "--compact",
  ])
  assert.equal(parsedSend.command, "track")
  assert.equal(parsedSend.trackAction, "send")
  assert.equal(parsedSend.trackRepo, "acme/demo-router")
  assert.deepEqual(parsedSend.trackIssues, [42])
  assert.equal(parsedSend.leaderVerify, true)

  const parsedReplyBatch = parseOrchestratorCli([
    "track", "reply", "acme/demo-router",
    "--campaign", campaignDir,
    "--batch", join(root, "replies.json"),
    "--concurrency", "3",
    "--json", "--compact",
  ])
  assert.equal(parsedReplyBatch.trackAction, "reply")
  assert.equal(parsedReplyBatch.concurrency, 3)

  const localGitExec = (cwd, args, opts = {}) => {
    const rewritten = args.map((a) => (a === "https://github.com/acme/demo-router.git" ? bareDir : a))
    return git(cwd, rewritten, opts.env)
  }
  const gh = makeMockGithubClient([
    {
      number: 99,
      title: "parsePort fails on whitespace string",
      body: "parsePort('   ') returns 0 instead of rejecting in src/parser.mjs.",
      labels: [{ name: "bug" }],
      comments: 0,
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
      html_url: "https://github.com/acme/demo-router/issues/99",
    },
  ])

  let out = ""
  const briefCli = parseOrchestratorCli(["track", "brief", "acme/demo-router", "99", "--campaign", campaignDir, "--json", "--compact"])
  const briefRun = await runTrackCommand(briefCli, {
    stdout: (s) => { out += s },
    deps: {
      client: gh,
      gitExec: localGitExec,
      runShell: () => ({ status: 0, stdout: "baseline ok", stderr: "", timedOut: false }),
    },
  })
  assert.equal(briefRun.exitCode, 0)
  const briefJson = JSON.parse(out)
  assert.equal(briefJson.ok, true)
  assert.equal(briefJson.briefs[0].issue, 99)

  out = ""
  const inspectCli = parseOrchestratorCli(["track", "inspect", "acme/demo-router", "--campaign", campaignDir, "--no-diff", "--json", "--compact"])
  const inspectRun = await runTrackCommand(inspectCli, {
    stdout: (s) => { out += s },
    deps: { gitExec: localGitExec },
  })
  assert.equal(inspectRun.exitCode, 0)
  const inspectJson = JSON.parse(out)
  assert.equal(inspectJson.count, 1)
  assert.equal(inspectJson.workers[0].issue, 99)

  // Verify live running telemetry & stall detection
  const t0 = Date.parse("2027-01-01T00:00:00.000Z")
  const liveActive = evaluateWorkerCheckpoint({
    brief: { issue: { number: 99, title: "parsePort whitespace" }, workspace: { relPath: "." }, verifyCmd: "npm test" },
    sessionRecord: {
      issueNumber: 99,
      status: "running",
      livePhase: "worker_running_turn_1",
      turnCount: 0,
      startedAt: "2027-01-01T00:00:00.000Z",
      turnStartedAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    },
    worktreePath: briefJson.briefs[0].worktreePath || join(campaignDir, "worktrees", "issue-99"),
    stallWarnMs: 60_000,
    nowMs: t0 + 20_000,
    gitExec: localGitExec,
  })
  assert.equal(liveActive.running, true)
  assert.equal(liveActive.stalled, false)
  assert.equal(liveActive.elapsedSec, 20)
  assert.equal(liveActive.recommendedNextAction, "monitor_running")

  const liveStalled = evaluateWorkerCheckpoint({
    brief: { issue: { number: 99, title: "parsePort whitespace" }, workspace: { relPath: "." }, verifyCmd: "npm test" },
    sessionRecord: {
      issueNumber: 99,
      status: "running",
      livePhase: "worker_running_turn_1",
      turnCount: 0,
      startedAt: "2027-01-01T00:00:00.000Z",
      turnStartedAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    },
    worktreePath: briefJson.briefs[0].worktreePath || join(campaignDir, "worktrees", "issue-99"),
    stallWarnMs: 60_000,
    nowMs: t0 + 120_000,
    gitExec: localGitExec,
  })
  assert.equal(liveStalled.stalled, true)
  assert.equal(liveStalled.idleSec, 120)
  assert.equal(liveStalled.recommendedNextAction, "intervene_stalled_worker")

  // Verify track leader-prompt CLI & LEADER-PROMPT.md
  let promptOut = ""
  const promptCli = parseOrchestratorCli(["track", "leader-prompt", "acme/demo-router", "--account", "d699", "--concurrency", "3"])
  const promptRun = await runTrackCommand(promptCli, { stdout: (s) => { promptOut += s } })
  assert.equal(promptRun.exitCode, 0)
  assert.match(promptOut, /首席工程负责人/)
  assert.match(promptOut, /acme\/demo-router/)
  assert.match(promptOut, /--account d699/)
  assert.match(promptOut, /S 档/)
  assert.doesNotMatch(promptOut, /run-verify\.cjs/)
  assert.match(promptOut, /verifyCmd/)
  assert.match(promptOut, /隔离容器/)
  assert.ok(buildExpertLeaderPrompt().includes("brief.verifyCmd"))
  assert.match(promptOut, /最多 1 次自动 reply/)
  assert.match(promptOut, /verify\.out 的具体报错/)
  assert.ok(buildExpertLeaderPrompt().includes("track inspect"))
  assert.equal(existsSync(join(process.cwd(), "skills", "oss-autopilot", "LEADER-PROMPT.md")), true)

  // Verify strict Worker rollout S-tier trajectory gate: outer verify passing is NOT enough if Worker
  // never ran tests or never completed an in-session red->fix->green self-correction cycle!
  const wt99 = briefJson.briefs[0].worktreePath || join(campaignDir, "worktrees", "issue-99")
  await writeFile(join(wt99, "src", "parser.mjs"), "export function parsePort(v) { return Number(String(v).trim()) }\n", "utf8")
  await writeFile(join(wt99, "tests", "ws.test.mjs"), "import test from 'node:test'\ntest('ok', () => {})\n", "utf8")

  const noSelfTest = evaluateWorkerCheckpoint({
    brief: { issue: { number: 99, title: "ws" }, workspace: { relPath: "." }, verifyCmd: "npm test" },
    sessionRecord: { issueNumber: 99, status: "active", turnCount: 2, sessionId: "s-99", model: "pirten-longrun/gpt-6.3-astra" },
    worktreePath: wt99,
    verifyResult: { command: "npm test", exitCode: 0, passed: true },
    sessionMetrics: { realUserTurns: 2, meaningfulUserTurns: 2, assistantTurns: 20, toolCalls: 8, unmatchedToolCalls: 0, codeEditCalls: 2, testRunCalls: 0, testRunPassed: 0, testRunFailed: 0, selfCorrectionCycles: 0 },
    gitExec: localGitExec,
  })
  assert.equal(noSelfTest.sTier.workerSelfVerified, false)
  assert.equal(noSelfTest.sTier.readyToFinalize, false)
  assert.equal(noSelfTest.recommendedNextAction, "reply_worker_self_verify")
  assert.ok(noSelfTest.sTier.gaps.some((gap) => /0 passing test runs/.test(gap)))
  assert.ok(noSelfTest.sTier.gaps.every((gap) => !/send one focused|add one concrete|drive one focused|instruct Worker/i.test(gap)))

  const noSelfCorrect = evaluateWorkerCheckpoint({
    brief: { issue: { number: 99, title: "ws" }, workspace: { relPath: "." }, verifyCmd: "npm test" },
    sessionRecord: { issueNumber: 99, status: "active", turnCount: 2, sessionId: "s-99", model: "pirten-longrun/gpt-6.3-astra" },
    worktreePath: wt99,
    verifyResult: { command: "npm test", exitCode: 0, passed: true },
    sessionMetrics: { realUserTurns: 2, meaningfulUserTurns: 2, assistantTurns: 20, toolCalls: 8, unmatchedToolCalls: 0, codeEditCalls: 2, testRunCalls: 1, testRunPassed: 1, testRunFailed: 0, selfCorrectionCycles: 0 },
    gitExec: localGitExec,
  })
  assert.equal(noSelfCorrect.sTier.workerSelfVerified, true)
  assert.equal(noSelfCorrect.sTier.workerSelfCorrected, false)
  assert.equal(noSelfCorrect.sTier.engineeringDepth, "a_tier")
  assert.equal(noSelfCorrect.sTier.readyToFinalize, false)
  assert.equal(noSelfCorrect.recommendedNextAction, "reply_tdd_edge_and_correct")
  assert.ok(noSelfCorrect.sTier.gaps.some((gap) => /below s_tier/.test(gap)))
  assert.ok(noSelfCorrect.sTier.gaps.every((gap) => !/send one focused|add one concrete|drive one focused|instruct Worker/i.test(gap)))

  const sTierSessionMetrics = {
    realUserTurns: 2,
    meaningfulUserTurns: 2,
    assistantTurns: 20,
    toolCalls: 8,
    unmatchedToolCalls: 0,
    codeEditCalls: 3,
    testRunCalls: 2,
    testRunPassed: 1,
    testRunFailed: 1,
    selfCorrectionCycles: 1,
  }
  const fullSTier = evaluateWorkerCheckpoint({
    brief: { issue: { number: 99, title: "ws" }, workspace: { relPath: "." }, verifyCmd: "npm test" },
    sessionRecord: { issueNumber: 99, status: "active", turnCount: 2, sessionId: "s-99", model: "pirten-longrun/gpt-6.3-astra" },
    worktreePath: wt99,
    verifyResult: { command: "npm test", exitCode: 0, passed: true },
    sessionMetrics: sTierSessionMetrics,
    gitExec: localGitExec,
  })
  assert.equal(fullSTier.sTier.rolloutSTier, true)
  assert.equal(fullSTier.sTier.engineeringDepth, "s_tier")
  assert.equal(fullSTier.sTier.readyToFinalize, true)
  assert.equal(fullSTier.recommendedNextAction, "ready_to_finalize")

  const handoffSTier = evaluateWorkerCheckpoint({
    brief: { issue: { number: 99, title: "ws" }, workspace: { relPath: "." }, verifyCmd: "npm test" },
    sessionRecord: { issueNumber: 99, status: "active", turnCount: 2, sessionId: "s-99", model: "pirten-longrun/gpt-6.3-astra" },
    worktreePath: wt99,
    verifyResult: { command: "npm test", exitCode: 0, passed: true },
    sessionMetrics: {
      ...sTierSessionMetrics,
      assistantTurns: 132,
      maxAssistantTurnsPerNode: 89,
      assistantTurnsByNode: [
        { index: 0, assistantTurns: 89 },
        { index: 1, assistantTurns: 43, syntheticContinuation: true },
      ],
    },
    gitExec: localGitExec,
  })
  assert.equal(handoffSTier.sTier.depthMet, true)
  assert.equal(handoffSTier.sTier.readyToFinalize, true)
  assert.equal(handoffSTier.sessionMetrics.maxAssistantTurnsPerNode, 89)
  assert.ok(handoffSTier.sTier.gaps.every((gap) => !/exceeds 100/.test(gap)))

  const singleNodeOverLimit = evaluateWorkerCheckpoint({
    brief: { issue: { number: 99, title: "ws" }, workspace: { relPath: "." }, verifyCmd: "npm test" },
    sessionRecord: { issueNumber: 99, status: "active", turnCount: 2, sessionId: "s-99", model: "pirten-longrun/gpt-6.3-astra" },
    worktreePath: wt99,
    verifyResult: { command: "npm test", exitCode: 0, passed: true },
    sessionMetrics: {
      ...sTierSessionMetrics,
      assistantTurns: 132,
      maxAssistantTurnsPerNode: 101,
    },
    gitExec: localGitExec,
  })
  assert.equal(singleNodeOverLimit.sTier.depthMet, false)
  assert.equal(singleNodeOverLimit.sTier.readyToFinalize, false)
  assert.ok(singleNodeOverLimit.sTier.gaps.some((gap) => /per node 101 exceeds 100/.test(gap)))
})

test("evaluateTaskDispatchComplexity 派前复杂度门禁拦截只读、浅任务、剧透补丁、无验证闭环、空泛首问与单小文件", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-complexity-gate-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "src"), { recursive: true })
  await writeFile(join(root, "src", "tiny.mjs"), "export const x = 1\nexport const y = 2\n", "utf8")

  // 1. Read-only audit blocked
  const readonly = evaluateTaskDispatchComplexity({
    title: "只读审查认证调用链",
    prompt: "只分析 src/auth.mjs 的调用链并输出审查报告，不要修改代码。",
    verifyCmd: "npm test",
  })
  assert.equal(readonly.ok, false)
  assert.ok(readonly.violations.includes("readonly_review_task"))

  // 2. Trivial B-tier chore blocked
  const trivial = evaluateTaskDispatchComplexity({
    title: "Fix typo in README",
    prompt: "Fix spelling typos in docs/README.md and run check.",
    verifyCmd: "npm test",
  })
  assert.equal(trivial.ok, false)
  assert.ok(trivial.violations.includes("trivial_b_tier_task"))

  // 3. Explicit low complexity blocked
  const lowRated = evaluateTaskDispatchComplexity({
    title: "Adjust log level",
    prompt: "Update src/logger.mjs and tests/logger.test.mjs to verify log level formatting.",
    complexity: "low",
    verifyCmd: "npm test",
  })
  assert.equal(lowRated.ok, false)
  assert.ok(lowRated.violations.includes("low_complexity_task"))

  // 4. Spoon-fed unified diff in Turn 1 blocked
  const spoonFed = evaluateTaskDispatchComplexity({
    title: "修复状态机重入问题",
    prompt: [
      "请直接应用以下补丁修复 src/state.mjs 并跑测试：",
      "```diff",
      "diff --git a/src/state.mjs b/src/state.mjs",
      "--- a/src/state.mjs",
      "+++ b/src/state.mjs",
      "@@ -1,3 +1,4 @@",
      "+if (locked) return",
      "```",
    ].join("\n"),
    verifyCmd: "npm test",
  })
  assert.equal(spoonFed.ok, false)
  assert.ok(spoonFed.violations.includes("spoon_fed_solution"))

  // 5. Missing verification oracle blocked when verifyCmd is null and prompt has no test requirement
  const noVerify = evaluateTaskDispatchComplexity({
    title: "调整状态转换逻辑",
    prompt: "请修改 src/state.mjs 和 src/queue.mjs 之间的状态转换流转逻辑。",
    verifyCmd: null,
  })
  assert.equal(noVerify.ok, false)
  assert.ok(noVerify.violations.includes("missing_verification_oracle"))

  // 6. Vague ungrounded prompt blocked
  const ungrounded = evaluateTaskDispatchComplexity({
    title: "优化代码质量",
    prompt: "请帮我整体优化一下这个项目的代码可读性，改完记得跑一下测试。",
    verifyCmd: "npm test",
  })
  assert.equal(ungrounded.ok, false)
  assert.ok(ungrounded.violations.includes("ungrounded_task_prompt"))

  // 7. Single tiny existing file with no cross-module intent blocked
  const tinySingle = evaluateTaskDispatchComplexity({
    title: "微调 tiny 常量",
    prompt: "请修改 src/tiny.mjs 中的默认值导出并运行测试。",
    scope: ["src/tiny.mjs"],
    worktreePath: root,
    verifyCmd: "npm test",
  })
  assert.equal(tinySingle.ok, false)
  assert.ok(tinySingle.violations.includes("single_tiny_file_scope"))

  // 8. Genuine complex multi-file S-tier Turn 1 passes with high score
  const complexOk = evaluateTaskDispatchComplexity({
    title: "修复重试队列并发取消竞态与错误传播",
    prompt: "追踪 src/queue.mjs 与 src/worker.mjs 在取消信号与重试退避并发触发时的竞态根因，先写红灯回归测试复现，再跨模块修复并运行全量验证。",
    scope: ["src/queue.mjs", "src/worker.mjs"],
    verifyCmd: "npm test",
  })
  assert.equal(complexOk.ok, true)
  assert.equal(complexOk.level, "high")
  assert.ok(complexOk.score >= 80)

  // 9. Continuation / reply turn quoting a small diff excerpt is NOT blocked by spoon-fed check
  const replyOk = evaluateTaskDispatchComplexity({
    title: "修复状态机重入问题",
    prompt: "审阅了你的 diff（@@ -1,3 +1,4 @@），发现取消分支漏了清理 timer，请补充取消竞态测试并修复。",
    isContinuation: true,
    verifyCmd: "npm test",
  })
  assert.equal(replyOk.ok, true)
})

test("evaluateTaskDispatchComplexity 硬拒绝开放式任务，不误伤有限交付物与聚焦复核", () => {
  const runawayPrompt = "上一轮末尾是网关账号映射错误，现已修复；你的代码改动已保留在工作区。请在当前会话做收尾审阅：核对 scripts/quality-orchestrator.mjs 对 parseOptionNumber 与布尔默认值的校验是否覆盖所有清单分发路径，确认 scripts/task-runner.mjs 的 qualityGatePassed 已撤回/冲突 verdict 语义和 runProcessAsync 取消清理没有回归；同时检查新增测试是否真的复现过缺陷而不是只验证表面。修复发现的问题后实际运行 npm test、npm run check、git -c core.whitespace=cr-at-eol diff --check，给出改动文件、红灯到绿灯证据和剩余风险，不要改锁文件。"
  const runaway = evaluateTaskDispatchComplexity({
    title: "refactor-task-runner-phase-1",
    prompt: runawayPrompt,
    scope: ["scripts/quality-orchestrator.mjs", "scripts/task-runner.mjs", "tests/task-runner.test.mjs"],
    verifyCmd: "npm test",
    isContinuation: true,
  })
  assert.equal(runaway.ok, false)
  assert.ok(runaway.violations.includes("open_ended_task"))
  assert.equal(runaway.signals.openEndedDetected, true)

  for (const title of [
    "全面审计所有调用方并定位边界隐患",
    "排查并加固 src/net 下 2 个无测试覆盖模块（transport.mjs、codec.mjs）的异常与边界路径",
    "审计高频共享模块 src/core/shared.mjs（被 3 个模块依赖）的跨调用方契约一致性与错误传播",
    "跨文件拆分收敛 src/core/engine.mjs 核心职责并同步对齐 3 个关联调用模块",
    "系统清理 shared.mjs、transport.mjs 中的 3 处 TODO/FIXME 技术债并补回归测试",
    "Comprehensive audit of all callers in the entire repository",
  ]) {
    const result = evaluateTaskDispatchComplexity({
      title,
      prompt: "先复现问题并补回归测试，再运行验证。",
      verifyCmd: "npm test",
    })
    assert.equal(result.ok, false, title)
    assert.ok(result.violations.includes("open_ended_task"), title)
  }

  const broadReply = evaluateTaskDispatchComplexity({
    title: "修复状态机重入问题",
    prompt: "请继续审查并修复发现的问题。",
    verifyCmd: "npm test",
    isContinuation: true,
  })
  assert.equal(broadReply.ok, false)
  assert.ok(broadReply.violations.includes("open_ended_task"))

  const finite = evaluateTaskDispatchComplexity({
    title: "修复取消信号竞态",
    prompt: "修复 src/task-runner.mjs 中 runProcessAsync 已取消 signal 仍启动子进程的 1 个缺陷，补 1 条 tests/task-runner.test.mjs 回归并跑通 npm test；完成即停止。",
    scope: ["src/task-runner.mjs", "tests/task-runner.test.mjs"],
    verifyCmd: "npm test",
  })
  assert.equal(finite.ok, true)
  assert.equal(finite.violations.includes("open_ended_task"), false)

  const focusedReply = evaluateTaskDispatchComplexity({
    title: "修复取消信号竞态",
    prompt: "审阅 diff 中 src/task-runner.mjs 的 runProcessAsync 取消分支，补 1 条取消回归断言并修掉已报告的子进程泄漏；完成即停止。",
    scope: ["src/task-runner.mjs", "tests/task-runner.test.mjs"],
    verifyCmd: "npm test",
    isContinuation: true,
  })
  assert.equal(focusedReply.ok, true)
})

test("track brief 自动执行离线基线预检并过滤失败候选", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "issue-leader-brief-preflight-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const { bareDir } = await createUpstreamBareRepo(root)
  const campaignDir = join(root, "camp")
  const localGitExec = (cwd, args, opts = {}) => {
    const rewritten = args.map((arg) => (arg === "https://github.com/acme/demo-router.git" ? bareDir : arg))
    return git(cwd, rewritten, opts.env)
  }
  const gh = makeMockGithubClient([
    {
      number: 42,
      title: "parsePort accepts empty string and negative values instead of throwing",
      body: "Calling parsePort('') returns 0 and parsePort(-1) returns -1 in src/parser.mjs.",
      labels: [{ name: "bug" }],
      comments: 0,
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
      html_url: "https://github.com/acme/demo-router/issues/42",
    },
  ])
  const briefCli = () => parseOrchestratorCli([
    "track", "brief", "acme/demo-router", "42", "--campaign", campaignDir, "--json", "--compact",
  ])

  let out = ""
  const blocked = await runTrackCommand(briefCli(), {
    stdout: (s) => { out += s },
    deps: {
      client: gh,
      gitExec: localGitExec,
      runShell: () => ({ status: 1, stdout: "", stderr: "getaddrinfo EAI_AGAIN registry.invalid", timedOut: false }),
    },
  })
  assert.equal(blocked.exitCode, 1)
  const blockedJson = JSON.parse(out)
  assert.equal(blockedJson.ok, false)
  assert.equal(blockedJson.status, "baseline_blocked")
  assert.deepEqual(blockedJson.briefs, [])
  assert.equal(blockedJson.blockedBriefs[0].issue, 42)
  assert.match(blockedJson.blockedBriefs[0].reason, /getaddrinfo EAI_AGAIN|worker_environment_not_ready/)
  const failedEnvironment = JSON.parse(await readFile(join(campaignDir, "runs", "issue-42", "environment.json"), "utf8"))
  assert.equal(failedEnvironment.ok, false)

  out = ""
  const ready = await runTrackCommand(briefCli(), {
    stdout: (s) => { out += s },
    deps: {
      client: gh,
      gitExec: localGitExec,
      runShell: () => ({ status: 0, stdout: "baseline ok", stderr: "", timedOut: false }),
    },
  })
  assert.equal(ready.exitCode, 0)
  const readyJson = JSON.parse(out)
  assert.equal(readyJson.ok, true)
  assert.equal(readyJson.briefs[0].issue, 42)
  const passedEnvironment = JSON.parse(await readFile(join(campaignDir, "runs", "issue-42", "environment.json"), "utf8"))
  assert.equal(passedEnvironment.ok, true)
})
