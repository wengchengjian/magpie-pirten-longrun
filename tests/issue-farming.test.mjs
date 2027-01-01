import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import {
  buildIssueBranchName,
  buildIssueTaskPrompts,
  buildPrBody,
  buildPrFeedbackTasks,
  buildPrTitle,
  collectOpenPrSignals,
  createGithubClient,
  detectRepoPolicySignals,
  extractReferencedIssueNumbers,
  filterAndScoreIssue,
  hasOpenCrossReferencedPr,
  inspectTrackedPrs,
  issueKey,
  loadIssueLedger,
  parseRepoFullName,
  promoteReadyPrs,
  pushPrFeedbackUpdate,
  readRepoContributionGuide,
  renderPrReportMarkdown,
  runPrePrChecks,
  searchGithubIssueRepos,
  selectCandidateIssuesForRepos,
  submitIssuePr,
  summarizeIssueComments,
  summarizeIssueLedgerReport,
  updateIssueLedger,
  validatePrDiff,
} from "../src/issue-farming.mjs"
import { buildPresetTasks, parseCliArgs as parseRunnerArgs, runTasks } from "../scripts/task-runner.mjs"
import {
  buildQuickStartConfig,
  parseOrchestratorCli as parseOrchArgs,
  planCampaign,
  runPrLifecycleCommand,
} from "../scripts/quality-orchestrator.mjs"

function initGitRepo(dir, files = {}) {
  mkdirSync(dir, { recursive: true })
  execFileSync("git", ["init", "-q"], { cwd: dir })
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: dir })
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir })
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, content, "utf8")
  }
  execFileSync("git", ["add", "-A"], { cwd: dir })
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir })
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim()
}

test("parseRepoFullName、buildIssueBranchName 与 open PR 引用解析", () => {
  assert.deepEqual(parseRepoFullName("https://github.com/acme/demo-lib.git"), {
    owner: "acme",
    repo: "demo-lib",
    fullName: "acme/demo-lib",
  })
  assert.deepEqual(parseRepoFullName("acme/demo-lib"), {
    owner: "acme",
    repo: "demo-lib",
    fullName: "acme/demo-lib",
  })
  assert.equal(parseRepoFullName("not-a-repo"), null)
  assert.equal(buildIssueBranchName(42, "Fix TypeError on empty input!"), "fix/issue-42-fix-typeerror-on-empty-input")
  assert.deepEqual(
    [...extractReferencedIssueNumbers("Fixes #12 and relates to #34 (closes #12)")].sort((a, b) => a - b),
    [12, 34],
  )
  const signals = collectOpenPrSignals([
    { user: { login: "alice" }, title: "Fix #10", body: "Closes #11" },
    { user: { login: "bob" }, title: "Docs tweak", body: "" },
  ], "Alice")
  assert.equal(signals.userOpenPrCount, 1)
  assert.deepEqual([...signals.linkedIssueNumbers].sort((a, b) => a - b), [10, 11])
})

test("filterAndScoreIssue 过滤 PR/锁定/已指派/禁用标签/已有 PR/台账记录，并对可复现 bug 打高分", () => {
  const nowMs = Date.parse("2026-12-30T12:00:00Z")
  const baseIssue = {
    number: 101,
    state: "open",
    title: "parseConfig throws TypeError on empty object",
    body: "Steps to reproduce:\n```js\nparseConfig({})\n```\nExpected: default config. Actual: TypeError in src/config.js.",
    labels: [{ name: "bug" }, { name: "good first issue" }],
    comments: 1,
    updated_at: "2026-12-28T00:00:00Z",
    html_url: "https://github.com/acme/demo/issues/101",
  }

  const good = filterAndScoreIssue(baseIssue, { fullName: "acme/demo", nowMs })
  assert.equal(good.eligible, true)
  assert.ok(good.score >= 120)

  const vague = filterAndScoreIssue({
    ...baseIssue,
    number: 102,
    labels: [{ name: "enhancement" }],
    body: "It would be nice to maybe add some extra theme options someday if possible.",
    comments: 18,
    updated_at: "2024-01-01T00:00:00Z",
  }, { fullName: "acme/demo", nowMs })
  assert.equal(vague.eligible, true)
  assert.ok(good.score > vague.score)

  assert.equal(filterAndScoreIssue({ ...baseIssue, pull_request: {} }, { nowMs }).reason, "is_pull_request")
  assert.equal(filterAndScoreIssue({ ...baseIssue, locked: true }, { nowMs }).reason, "locked")
  assert.equal(filterAndScoreIssue({ ...baseIssue, assignee: { login: "dev" } }, { nowMs }).reason, "already_assigned")
  assert.equal(filterAndScoreIssue({ ...baseIssue, labels: [{ name: "security" }] }, { nowMs }).reason, "blocked_label:security")
  assert.equal(filterAndScoreIssue({ ...baseIssue, labels: [{ name: "question" }] }, { nowMs }).reason, "blocked_label:question")
  assert.equal(filterAndScoreIssue({ ...baseIssue, body: "short" }, { nowMs }).reason, "body_too_short")
  assert.equal(
    filterAndScoreIssue(baseIssue, { fullName: "acme/demo", linkedIssueNumbers: new Set([101]), nowMs }).reason,
    "has_open_pr",
  )
  assert.equal(
    filterAndScoreIssue(baseIssue, {
      fullName: "acme/demo",
      ledger: { issues: { [issueKey("acme/demo", 101)]: { status: "pr_created" } } },
      nowMs,
    }).reason,
    "already_in_ledger",
  )
  assert.equal(
    filterAndScoreIssue(baseIssue, { fullName: "acme/demo", requiredLabels: ["crash"], nowMs }).reason,
    "missing_required_label",
  )
})

test("selectCandidateIssuesForRepos 每仓择优 1 个可解 issue，跳过本用户已有活跃 PR 的仓库与已被 PR 关联的 issue", async () => {
  const mockClient = {
    hasAuth: () => true,
    async getAuthenticatedUser() { return { login: "contributor-me" } },
    async listOpenIssues(owner, repo) {
      if (repo === "busy-repo") {
        return [{ number: 1, state: "open", title: "Bug 1", body: "Reproduction steps with TypeError in app.js ```js\nfail()\n```", labels: [{ name: "bug" }] }]
      }
      return [
        { number: 5, state: "open", title: "Already has PR", body: "TypeError in src/index.js ```js\nx()\n```", labels: [{ name: "bug" }] },
        { number: 6, state: "open", title: "Real edge bug", body: "Expected valid output, actual TypeError in src/core.js ```js\nrepro()\n```", labels: [{ name: "bug" }, { name: "good first issue" }] },
        { number: 7, state: "open", title: "Minor idea", body: "Please consider adding a small helper utility for logs.", labels: [{ name: "enhancement" }] },
      ]
    },
    async listOpenPulls(_owner, repo) {
      if (repo === "busy-repo") {
        return [{ user: { login: "contributor-me" }, title: "My open PR", body: "" }]
      }
      return [{ user: { login: "someone-else" }, title: "Fix #5", body: "Fixes #5" }]
    },
  }

  const res = await selectCandidateIssuesForRepos([
    { name: "busy-repo", cwd: "/tmp/busy", repoUrl: "https://github.com/acme/busy-repo" },
    { name: "target-repo", cwd: "/tmp/target", repoUrl: "https://github.com/acme/target-repo" },
  ], { client: mockClient })

  assert.equal(res.repos.length, 1)
  assert.equal(res.repos[0].issue.number, 6)
  assert.equal(res.repos[0].issue.fullName, "acme/target-repo")
  assert.equal(res.skipped.length, 1)
  assert.match(res.skipped[0].reason, /active_pr_limit_reached/)
})

test("createGithubClient 优先走 gh CLI，不可用时自动回退 GITHUB_TOKEN REST API 并带合法 UA", async () => {
  const ghCalls = []
  const ghClient = createGithubClient({
    env: {},
    runGh: (args) => {
      ghCalls.push(args)
      if (args[0] === "auth") return { ok: true, status: 0, stdout: "Logged in", stderr: "" }
      if (args[0] === "api" && args.includes("/user")) return { ok: true, status: 0, stdout: JSON.stringify({ login: "gh-user" }), stderr: "" }
      if (args[0] === "pr" && args[1] === "create") return { ok: true, status: 0, stdout: "https://github.com/acme/demo/pull/88\n", stderr: "" }
      return { ok: true, status: 0, stdout: "[]", stderr: "" }
    },
  })
  assert.equal(ghClient.backend(), "gh")
  assert.equal((await ghClient.getAuthenticatedUser()).login, "gh-user")
  const pr = await ghClient.createPullRequest({
    owner: "acme",
    repo: "demo",
    title: "fix: demo",
    body: "Fixes #1",
    head: "gh-user:fix/issue-1",
    base: "main",
    draft: true,
  })
  assert.equal(pr.backend, "gh")
  assert.equal(pr.number, 88)
  assert.equal(pr.draft, true)
  assert.ok(ghCalls.some((c) => c[0] === "pr" && c.includes("--draft")))

  const fetchCalls = []
  const restClient = createGithubClient({
    env: { GITHUB_TOKEN: "tok_test_fallback" },
    runGh: () => ({ ok: false, status: 1, stdout: "", stderr: "gh not found" }),
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init })
      return new Response(JSON.stringify({ login: "rest-user" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  assert.equal(restClient.backend(), "token")
  assert.equal((await restClient.getAuthenticatedUser()).login, "rest-user")
  assert.equal(fetchCalls.length, 1)
  assert.match(fetchCalls[0].init.headers["user-agent"], /^GitHubCLI\//)
  assert.equal(fetchCalls[0].init.headers.authorization, "Bearer tok_test_fallback")
})

test("validatePrDiff 与 submitIssuePr 拦截秘钥/过大改动/受限许可，并支持本地草案与 Draft PR 提交流程", async () => {
  assert.equal(validatePrDiff({ diffText: "", changedFiles: [] }).ok, false)
  assert.match(
    validatePrDiff({
      diffText: `+const key = '${"sk-" + "a1b2c3d4".repeat(3)}'\n`,
      changedFiles: ["src/a.js"],
    }).reason,
    /secret_detected_in_diff/,
  )
  assert.match(
    validatePrDiff({ diffText: "+a=1\n", changedFiles: [".env.local"] }).reason,
    /forbidden_file_in_pr/,
  )
  assert.match(
    validatePrDiff({ diffText: "+a\n", changedFiles: Array.from({ length: 25 }, (_, i) => `f${i}.js`) }).reason,
    /diff_too_wide/,
  )
  assert.equal(validatePrDiff({ diffText: "+fix()\n-bug()\n", changedFiles: ["src/a.js", "tests/a.test.js"] }).ok, true)

  const dir = await mkdtemp(join(tmpdir(), "issue-pr-gate-"))
  const repoDir = join(dir, "repo")
  const draftDir = join(dir, "drafts")
  const ledgerFile = join(dir, "issue-ledger.json")
  try {
    const baseCommit = initGitRepo(repoDir, {
      "LICENSE": "MIT License",
      ".github/PULL_REQUEST_TEMPLATE.md": "**What issue does this pull request resolve?**\n\n**What changes did you make?**\n",
      "src/app.js": "export function parse(v) { return v.trim() }\n",
      "tests/app.test.js": "import assert from 'node:assert/strict'\nimport { parse } from '../src/app.js'\nassert.equal(parse(' a '), 'a')\n",
    })
    writeFileSync(join(repoDir, "src/app.js"), "export function parse(v) { return String(v ?? '').trim() }\n", "utf8")
    writeFileSync(
      join(repoDir, "tests/app.test.js"),
      "import assert from 'node:assert/strict'\nimport { parse } from '../src/app.js'\nassert.equal(parse(' a '), 'a')\nassert.equal(parse(null), '')\n",
      "utf8",
    )
    execFileSync("git", ["add", "-A"], { cwd: repoDir })
    execFileSync("git", ["commit", "-q", "-m", "fix issue #19"], { cwd: repoDir })
    const commitAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim()

    const issue = {
      owner: "acme",
      repo: "parser",
      fullName: "acme/parser",
      number: 19,
      title: "parse(null) crashes with TypeError",
      url: "https://github.com/acme/parser/issues/19",
      labels: ["bug"],
      bodyExcerpt: "Calling parse(null) throws TypeError.",
    }
    const task = { id: "parser-issue-19", cwd: repoDir, verifyCmd: "node tests/app.test.js", issue }
    const record = {
      commitBefore: baseCommit,
      commitAfter,
      commitStatus: "committed",
      verifyExitCode: 0,
      qualityGatePassed: true,
      prSummary: "Root Cause: missing null guard.\nFix: coerce nullish input.\nVerification: tests pass.",
    }

    // 1) Restricted license is blocked immediately
    const blockedLic = await submitIssuePr({
      task,
      record,
      submit: true,
      licenseChecker: () => ({ restricted: true, reason: "GPL-3.0" }),
    })
    assert.equal(blockedLic.status, "blocked")
    assert.match(blockedLic.reason, /restricted_license/)

    // 2) Local-only draft mode writes markdown draft & creates feature branch without pushing
    const localDraft = await submitIssuePr({
      task,
      record,
      submit: false,
      draft: true,
      draftDir,
      issueLedgerFile: ledgerFile,
    })
    assert.equal(localDraft.status, "local_draft")
    assert.ok(localDraft.draftFile && existsSync(localDraft.draftFile))
    const draftMd = readFileSync(localDraft.draftFile, "utf8")
    assert.match(draftMd, /Fixes #19/)
    assert.match(draftMd, /\*\*What issue does this pull request resolve\?\*\*/)
    assert.match(draftMd, /\*\*What changes did you make\?\*\*/)
    assert.match(draftMd, /Root Cause/)
    assert.match(draftMd, /Draft PR prepared with AI assistance from GPT 6\.3 Astra/)
    assert.match(
      buildPrBody({ issue: { number: 19, title: "demo" }, draft: false }),
      /PR prepared with AI assistance from GPT 6\.3 Astra/,
    )

    // 3) Full Draft PR submission (mocked git push + mocked GitHub client)
    const gitCalls = []
    const prPayloads = []
    const submitted = await submitIssuePr({
      task,
      record,
      submit: true,
      draft: true,
      draftDir,
      issueLedgerFile: ledgerFile,
      gitExec: (cwd, args) => {
        gitCalls.push(args)
        if (args[0] === "push" || args[0] === "remote") return ""
        return execFileSync("git", args, { cwd, encoding: "utf8" })
      },
      client: {
        hasAuth: () => true,
        async getAuthenticatedUser() { return { login: "me-dev" } },
        async listOpenPulls() { return [] },
        async getRepo() { return { default_branch: "main" } },
        async ensureFork() { return { owner: "me-dev", repo: "parser", fullName: "me-dev/parser", cloneUrl: "https://github.com/me-dev/parser.git", isOwnRepo: false } },
        async createPullRequest(payload) {
          prPayloads.push(payload)
          return { url: "https://github.com/acme/parser/pull/77", number: 77, draft: true, backend: "gh" }
        },
      },
    })
    assert.equal(submitted.status, "pr_created")
    assert.equal(submitted.number, 77)
    assert.equal(submitted.draft, true)
    assert.equal(prPayloads[0].head, `me-dev:${submitted.branch}`)
    assert.equal(prPayloads[0].base, "main")
    assert.equal(prPayloads[0].draft, true)
    assert.match(prPayloads[0].body, /\*\*What changes did you make\?\*\*/)
    assert.match(prPayloads[0].body, /Root Cause/)
    assert.ok(gitCalls.some((a) => a[0] === "push" && a[2] === "fork"))

    // 4) Second attempt on the same issue is deduped by issue-ledger.json
    const dup = await submitIssuePr({
      task,
      record,
      submit: true,
      draft: true,
      issueLedgerFile: ledgerFile,
    })
    assert.equal(dup.status, "skipped")
    assert.equal(dup.reason, "already_submitted_in_ledger")
    assert.equal(loadIssueLedger(ledgerFile).issues[issueKey("acme/parser", 19)].prNumber, 77)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("端到端集成：task-runner --preset issue 完成双阶段 TDD 复现→修复→提交，并严格遵守 maxPrs 上限与 orchestrator 透传", async () => {
  const dir = await mkdtemp(join(tmpdir(), "issue-e2e-"))
  const repoA = join(dir, "repo-a")
  const repoB = join(dir, "repo-b")
  try {
    const setupRepo = (repoDir, remoteUrl) => {
      initGitRepo(repoDir, {
        "LICENSE": "MIT License",
        "package.json": JSON.stringify({ name: "demo", type: "module", scripts: { test: "node tests/app.test.js" } }),
        "src/app.js": "export function sum(a, b) { return a + b }\n",
        "tests/app.test.js": "import assert from 'node:assert/strict'\nimport { sum } from '../src/app.js'\nassert.equal(sum(1, 2), 3)\n",
      })
      execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: repoDir })
    }
    setupRepo(repoA, "https://github.com/acme/repo-a")
    setupRepo(repoB, "https://github.com/acme/repo-b")

    const issueTasks = buildPresetTasks([
      {
        name: "repo-a",
        cwd: repoA,
        repoUrl: "https://github.com/acme/repo-a",
        stack: "node",
        verifyCmd: "node tests/app.test.js",
        issue: {
          owner: "acme",
          repo: "repo-a",
          fullName: "acme/repo-a",
          number: 11,
          title: "sum should coerce numeric strings",
          url: "https://github.com/acme/repo-a/issues/11",
          labels: ["bug"],
          bodyExcerpt: "Calling sum('2', 3) returns '23' instead of 5.",
        },
      },
      {
        name: "repo-b",
        cwd: repoB,
        repoUrl: "https://github.com/acme/repo-b",
        stack: "node",
        verifyCmd: "node tests/app.test.js",
        issue: {
          owner: "acme",
          repo: "repo-b",
          fullName: "acme/repo-b",
          number: 22,
          title: "sum should treat undefined as 0",
          url: "https://github.com/acme/repo-b/issues/22",
          labels: ["bug"],
          bodyExcerpt: "Calling sum(2, undefined) returns NaN instead of 2.",
        },
      },
    ], {
      preset: "issue",
      allowRepoVerify: true,
      cliDefaults: { model: "openkodo/deepseek-v4.1-flash-1214", submitPr: true },
    })

    assert.equal(issueTasks.length, 2)
    assert.equal(issueTasks[0].id, "repo-a-issue-11")
    assert.equal(issueTasks[0].requireDiff, true)
    assert.equal(issueTasks[0].commitChanges, true)
    assert.match(issueTasks[0].prompt, /UNTRUSTED_EXTERNAL_ISSUE_DATA/)
    assert.match(issueTasks[0].prompt, /#11/)

    const prCalls = []
    const logs = []
    const res = await runTasks({
      manifestPath: "issue-test",
      tasks: issueTasks,
      stateFile: join(dir, "state.json"),
      reportFile: join(dir, "report.md"),
      repoLedgerFile: join(dir, "repo-ledger.json"),
      issueLedgerFile: join(dir, "issue-ledger.json"),
      apply: true,
      commitChanges: true,
      submitPr: true,
      prDraft: true,
      maxPrs: 1,
      concurrency: 1,
      qualityMode: "lenient",
      onLog: (line) => logs.push(line),
      execRunner: async (_bin, args, { cwd }) => {
        const isResume = args.includes("resume")
        if (!isResume) {
          // Stage 1: test-only failing regression test
          writeFileSync(
            join(cwd, "tests/app.test.js"),
            "import assert from 'node:assert/strict'\nimport { sum } from '../src/app.js'\nassert.equal(sum(1, 2), 3)\nassert.equal(sum('2', 3), 5)\n",
            "utf8",
          )
          return { status: 0, stdout: "session id: 01a20000-0000-7000-8000-000000000001\nrepro test added", stderr: "" }
        }
        // Stage 2: fix business source
        writeFileSync(join(cwd, "src/app.js"), "export function sum(a, b) { return Number(a ?? 0) + Number(b ?? 0) }\n", "utf8")
        return { status: 0, stdout: "Root Cause: string concat.\nFix: coerce inputs.\nVerification: passed.", stderr: "" }
      },
      prSubmitter: async ({ task, submit, draft }) => {
        prCalls.push({ id: task.id, submit, draft })
        if (submit) {
          return { status: "pr_created", draft, url: `https://github.com/${task.issue.fullName}/pull/99`, number: 99, branch: buildIssueBranchName(task.issue.number, task.issue.title) }
        }
        return { status: "local_draft", draftFile: join(dir, "draft.md"), branch: buildIssueBranchName(task.issue.number, task.issue.title) }
      },
    })

    assert.equal(res.done, 2, logs.join("\n"))
    assert.equal(res.failed, 0)
    assert.equal(res.prsSubmitted, 1)
    assert.equal(res.prDraftsCreated, 1)
    assert.deepEqual(prCalls, [
      { id: "repo-a-issue-11", submit: true, draft: true },
      { id: "repo-b-issue-22", submit: false, draft: true },
    ])

    // Verify CLI arg parsing for both task-runner and quality-orchestrator
    const runnerOpts = parseRunnerArgs([
      "--preset", "issue",
      "--issue-repos", "acme/repo-a,acme/repo-b",
      "--issue-labels", "bug,good first issue",
      "--submit-pr",
      "--max-prs", "2",
    ])
    assert.equal(runnerOpts.preset, "issue")
    assert.equal(runnerOpts.githubSearch, true)
    assert.equal(runnerOpts.commitChanges, true)
    assert.equal(runnerOpts.submitPr, true)
    assert.equal(runnerOpts.prReady, false)
    assert.equal(runnerOpts.maxPrs, 2)
    assert.deepEqual(runnerOpts.issueRepos, ["acme/repo-a", "acme/repo-b"])
    assert.deepEqual(runnerOpts.issueLabels, ["bug", "good first issue"])

    const orchOpts = parseOrchArgs([
      "plan",
      "--account", "182b",
      "--preset", "issue",
      "--submit-pr",
      "--max-prs", "2",
      "--issue-labels", "bug",
    ])
    const orchConfig = buildQuickStartConfig(orchOpts, {
      env: {},
      loadProfiles: () => ({ "182b": "Chrome/Profile 3" }),
    })
    const plan = planCampaign({
      config: orchConfig,
      env: {},
      deps: {
        loadProfiles: () => ({ "182b": "Chrome/Profile 3" }),
        checkSandbox: () => ({ fullyReady: true, ready: true, engine: "podman", blocked: null }),
      },
    })
    assert.equal(plan.ok, true)
    assert.equal(plan.preset, "issue")
    assert.equal(plan.issueFarming.enabled, true)
    assert.equal(plan.issueFarming.submitPr, true)
    assert.equal(plan.issueFarming.prDraft, true)
    assert.equal(plan.issueFarming.maxPrs, 2)
    assert.deepEqual(plan.issueFarming.issueLabels, ["bug"])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("深化上下文富化：评论 WIP 过滤、Timeline 跨引用 PR 跳过与 CONTRIBUTING/PR 模板注入", async () => {
  const wipSummary = summarizeIssueComments([
    { user: { login: "maint" }, author_association: "MEMBER", body: "Thanks, I'm working on a PR for this right now." },
  ])
  assert.equal(wipSummary.blocked, true)
  assert.match(wipSummary.blockedReason, /comment_signal/)

  const helpfulSummary = summarizeIssueComments([
    { user: { login: "maint" }, author_association: "OWNER", body: "Root cause is likely in src/parser.js line 42." },
  ])
  assert.equal(helpfulSummary.blocked, false)
  assert.match(helpfulSummary.excerpt, /@maint \(owner\)/)

  assert.equal(
    hasOpenCrossReferencedPr([
      { event: "cross-referenced", source: { issue: { number: 300, state: "open", pull_request: {}, html_url: "https://github.com/acme/demo/pull/300" } } },
    ]).hasOpenPr,
    true,
  )

  // selectCandidateIssuesForRepos 自动跳过 #1（Timeline 有开放 PR）和 #2（评论里有人正在做），精准选中 #3 并带评论摘录
  const mockClient = {
    hasAuth: () => true,
    async getAuthenticatedUser() { return { login: "me" } },
    async listOpenIssues() {
      return [
        { number: 1, state: "open", title: "Top bug with timeline PR", body: "Repro TypeError in src/a.js ```js\na()\n```", labels: [{ name: "bug" }, { name: "good first issue" }], comments: 0 },
        { number: 2, state: "open", title: "Second bug with WIP comment", body: "Repro TypeError in src/b.js ```js\nb()\n```", labels: [{ name: "bug" }], comments: 1 },
        { number: 3, state: "open", title: "Third clean bug", body: "Repro TypeError in src/c.js ```js\nc()\n```", labels: [{ name: "bug" }], comments: 1 },
      ]
    },
    async listOpenPulls() { return [] },
    async listIssueTimeline(_o, _r, num) {
      if (num === 1) return [{ event: "cross-referenced", source: { issue: { number: 90, state: "open", pull_request: {} } } }]
      return []
    },
    async listIssueComments(_o, _r, num) {
      if (num === 2) return [{ user: { login: "dev" }, body: "I'm working on this, PR incoming!" }]
      if (num === 3) return [{ user: { login: "maint" }, author_association: "MEMBER", body: "Check parseEdge() in src/c.js." }]
      return []
    },
  }
  const picked = await selectCandidateIssuesForRepos(
    [{ name: "demo", cwd: "/tmp/demo", repoUrl: "https://github.com/acme/demo" }],
    { client: mockClient },
  )
  assert.equal(picked.repos.length, 1)
  assert.equal(picked.repos[0].issue.number, 3)
  assert.match(picked.repos[0].issue.commentsExcerpt, /parseEdge\(\)/)

  // readRepoContributionGuide 读取 CONTRIBUTING.md、PR 模板与 lint/typecheck 脚本并注入任务提示词
  const dir = await mkdtemp(join(tmpdir(), "issue-contrib-"))
  try {
    mkdirSync(join(dir, ".github"), { recursive: true })
    writeFileSync(join(dir, "CONTRIBUTING.md"), "Always add unit tests and keep diffs minimal.\n", "utf8")
    writeFileSync(
      join(dir, ".github", "pull_request_template.md"),
      "<!-- Please answer all questions -->\n**What issue does this pull request resolve?**\n\n**What changes did you make?**\n\n- [ ] Tests added\n- [ ] Lint passes\n",
      "utf8",
    )
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node --test", lint: "eslint .", typecheck: "tsc --noEmit" } }), "utf8")
    const guide = readRepoContributionGuide(dir)
    assert.ok(guide)
    assert.match(guide.contributingExcerpt, /keep diffs minimal/)
    assert.match(guide.prTemplate, /What issue does this pull request resolve\?/)
    assert.match(guide.prTemplate, /What changes did you make\?/)
    assert.doesNotMatch(guide.prTemplate, /Please answer all questions/)
    assert.equal(guide.prTemplateChecklist.length, 2)
    assert.deepEqual(guide.extraChecks.map((c) => c.name), ["typecheck", "lint"])

    const prompts = buildIssueTaskPrompts({
      repo: { name: "demo" },
      issue: picked.repos[0].issue,
      verifyCmd: "npm test",
      contributionGuide: guide,
    })
    assert.match(prompts.prompt, /keep diffs minimal/)
    assert.match(prompts.prompt, /parseEdge\(\)/)
    assert.match(prompts.followUpPrompt, /What changes did you make\?/)
    assert.match(prompts.followUpPrompt, /npm run typecheck/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("PR 正文优先按仓库模板字段填充，无模板时回退根因/解决/验证通用结构", () => {
  const template = [
    "<!-- Thanks for contributing -->",
    "**What issue does this pull request resolve?**",
    "",
    "**What changes did you make?**",
    "",
    "**Is there anything that requires more attention while reviewing?**",
  ].join("\n")
  const templateBody = buildPrBody({
    issue: { number: 2757, title: "resolve should preserve leading-slash globs" },
    summaryText:
      "Root Cause: resolve() dropped leading-slash glob segments.\nSolution: preserve prefixed glob fragments in src/resolve.ts.\nVerification: npm test passed.",
    verifyCmd: "npm test",
    prTemplate: template,
    draft: true,
  })
  assert.match(templateBody, /\*\*What issue does this pull request resolve\?\*\*/)
  assert.match(templateBody, /\*\*What changes did you make\?\*\*/)
  assert.match(templateBody, /\*\*Is there anything that requires more attention while reviewing\?\*\*/)
  assert.match(templateBody, /Fixes #2757 — resolve should preserve leading-slash globs/)
  assert.match(templateBody, /\*\*Root Cause:\*\* resolve\(\) dropped leading-slash glob segments\./)
  assert.match(templateBody, /\*\*Solution:\*\* preserve prefixed glob fragments in src\/resolve\.ts\./)
  assert.match(templateBody, /## Verification/)
  assert.doesNotMatch(templateBody, /## Summary/)
  assert.doesNotMatch(templateBody, /Thanks for contributing/)
  assert.match(templateBody, /AI assistance from GPT 6\.3 Astra/)

  const answeredBody = buildPrBody({
    issue: { number: 2757, title: "resolve should preserve leading-slash globs" },
    verifyCmd: "npm test",
    prTemplate: template,
    draft: true,
    summaryText: [
      "**What issue does this pull request resolve?**",
      "Fixes #2757. resolve() throws for URN-like glob prefixes.",
      "",
      "**What changes did you make?**",
      "Root Cause: the resolver dropped the leading segment.",
      "Solution: preserve the prefixed segment before normalization.",
      "",
      "**Is there anything that requires more attention while reviewing?**",
      "Please confirm the fallback scope.",
    ].join("\n"),
  })
  assert.equal((answeredBody.match(/Fixes #2757/g) || []).length, 1)
  assert.equal((answeredBody.match(/Please confirm the fallback scope/g) || []).length, 1)
  assert.match(answeredBody, /\*\*Root Cause:\*\* the resolver dropped the leading segment\./)
  assert.match(answeredBody, /\*\*Solution:\*\* preserve the prefixed segment before normalization\./)
  const changesSection = answeredBody
    .split("**What changes did you make?**")[1]
    .split("**Is there anything that requires more attention while reviewing?**")[0]
  assert.doesNotMatch(changesSection, /resolve\(\) throws/)
  assert.doesNotMatch(changesSection, /Please confirm/)

  const checklistBody = buildPrBody({
    issue: { number: 7, title: "demo" },
    summaryText: "Root Cause: missing guard.\nSolution: add guard.",
    prTemplate: "## Pull Request Checklist\n- [ ] Tests added\n- [ ] Lint passes\n\n## Description of Changes\n",
    draft: false,
  })
  assert.match(checklistBody, /## Pull Request Checklist\n\n- \[ \] Tests added\n- \[ \] Lint passes/)
  assert.match(checklistBody, /## Description of Changes/)
  assert.doesNotMatch(checklistBody, /\n## Checklist\n/)

  const genericBody = buildPrBody({
    issue: { number: 42, title: "stale cache entry" },
    summaryText:
      "Root Cause: cache was not evicted.\nSolution: evict entry on update.\nVerification: node --test passed.",
    verifyCmd: "node --test",
    draft: false,
  })
  assert.match(genericBody, /## Root Cause\ncache was not evicted\./)
  assert.match(genericBody, /## Solution\nevict entry on update\./)
  assert.match(genericBody, /## Verification/)
  assert.doesNotMatch(genericBody, /\*\*What issue does this pull request resolve\?\*\*/)
})

test("深化卫生闸门与全站搜索：拦截 debugger/.only()/DEBUG 日志/无故改 lockfile，并支持 searchGithubIssueRepos 去重", async () => {
  assert.match(
    validatePrDiff({ diffText: "+  debugger;\n", changedFiles: ["src/a.js"] }).reason,
    /debug_artifact_in_diff.*debugger/,
  )
  assert.match(
    validatePrDiff({ diffText: "+test.only('repro', () => {})\n", changedFiles: ["tests/a.test.js"] }).reason,
    /debug_artifact_in_diff.*\.only/,
  )
  assert.match(
    validatePrDiff({ diffText: "+console.log('DEBUG val', x)\n", changedFiles: ["src/a.js"] }).reason,
    /debug_artifact_in_diff.*DEBUG/,
  )
  assert.match(
    validatePrDiff({ diffText: "+lock\n", changedFiles: ["src/a.js", "package-lock.json"] }).reason,
    /unrequested_lockfile_churn/,
  )
  // 若同时修改了 package.json 则允许 lockfile 更新
  assert.equal(
    validatePrDiff({ diffText: "+dep\n", changedFiles: ["package.json", "package-lock.json"] }).ok,
    true,
  )

  const found = await searchGithubIssueRepos({
    labels: ["bug", "good first issue"],
    language: "TypeScript",
    exclude: ["ignored"],
    limit: 5,
    client: {
      async searchOpenIssues() {
        return [
          { repository_url: "https://api.github.com/repos/acme/alpha" },
          { repository_url: "https://api.github.com/repos/acme/alpha" },
          { repository_url: "https://api.github.com/repos/acme/ignored-repo" },
          { repository_url: "https://api.github.com/repos/acme/beta", pull_request: {} },
          { repository_url: "https://api.github.com/repos/acme/gamma" },
        ]
      },
    },
  })
  assert.deepEqual(found.map((r) => r.fullName), ["acme/alpha", "acme/gamma"])
})

test("PR 生命周期闭环：pr-status 查 CI/Review、pr-promote 安全升级 Ready、pr-feedback 生成跟进修复清单", async () => {
  const dir = await mkdtemp(join(tmpdir(), "issue-lifecycle-"))
  const ledgerFile = join(dir, "issue-ledger.json")
  const repoFailDir = join(dir, "repo-fail")
  mkdirSync(repoFailDir, { recursive: true })
  try {
    updateIssueLedger(ledgerFile, issueKey("acme/green-repo", 10), {
      status: "pr_created",
      fullName: "acme/green-repo",
      issueNumber: 10,
      prNumber: 101,
      prUrl: "https://github.com/acme/green-repo/pull/101",
      branch: "fix/issue-10-green",
      draft: true,
    })
    updateIssueLedger(ledgerFile, issueKey("acme/fail-repo", 20), {
      status: "pr_created",
      fullName: "acme/fail-repo",
      issueNumber: 20,
      prNumber: 202,
      prUrl: "https://github.com/acme/fail-repo/pull/202",
      branch: "fix/issue-20-fail",
      cwd: repoFailDir,
      verifyCmd: "npm test",
      draft: true,
    })
    updateIssueLedger(ledgerFile, issueKey("acme/merged-repo", 30), {
      status: "pr_created",
      fullName: "acme/merged-repo",
      issueNumber: 30,
      prNumber: 303,
      prUrl: "https://github.com/acme/merged-repo/pull/303",
      branch: "fix/issue-30-done",
      draft: false,
    })

    const promotedCalls = []
    const mockClient = {
      async getPullRequest(_owner, repo, prNumber) {
        if (repo === "green-repo") {
          return { number: prNumber, state: "open", draft: true, merged: false, mergeable: true, mergeable_state: "clean", html_url: `https://github.com/acme/green-repo/pull/${prNumber}`, head: { sha: "sha_green", ref: "fix/issue-10-green" } }
        }
        if (repo === "fail-repo") {
          return { number: prNumber, state: "open", draft: true, merged: false, mergeable: true, mergeable_state: "clean", html_url: `https://github.com/acme/fail-repo/pull/${prNumber}`, head: { sha: "sha_fail", ref: "fix/issue-20-fail" } }
        }
        return { number: prNumber, state: "closed", draft: false, merged: true, html_url: `https://github.com/acme/merged-repo/pull/${prNumber}`, head: { sha: "sha_merged" } }
      },
      async getCommitCheckRuns(_o, repo) {
        if (repo === "green-repo") return [{ name: "CI / test", status: "completed", conclusion: "success" }]
        return [{ name: "CI / lint", status: "completed", conclusion: "failure" }]
      },
      async listPrReviews(_o, repo) {
        if (repo === "fail-repo") return [{ user: { login: "maint" }, state: "CHANGES_REQUESTED", body: "Please handle empty array." }]
        return []
      },
      async listPrReviewComments(_o, repo) {
        if (repo === "fail-repo") return [{ user: { login: "maint" }, path: "src/index.js", line: 12, body: "Add guard here." }]
        return []
      },
      async markPrReady(owner, repo, num) {
        promotedCalls.push(`${owner}/${repo}#${num}`)
        return { ok: true, backend: "gh" }
      },
    }

    // 1) pr-status
    let statusOut = ""
    const statusRes = await runPrLifecycleCommand(
      parseOrchArgs(["pr-status", "--issue-ledger", ledgerFile, "--json", "--compact"]),
      { client: mockClient, stdout: (s) => { statusOut += s } },
    )
    assert.equal(statusRes.exitCode, 0)
    const compact = JSON.parse(statusOut)
    assert.equal(compact.total, 3)
    assert.equal(compact.open, 2)
    assert.equal(compact.merged, 1)
    assert.equal(compact.readyToPromote, 1)
    assert.equal(compact.needsFeedback, 1)
    assert.equal(loadIssueLedger(ledgerFile).issues[issueKey("acme/merged-repo", 30)].status, "merged")

    // 2) pr-promote dry-run -> apply
    const dryPromote = await promoteReadyPrs({ issueLedgerFile: ledgerFile, client: mockClient, apply: false })
    assert.equal(dryPromote.wouldPromote, 1)
    assert.equal(promotedCalls.length, 0)

    const applyPromote = await runPrLifecycleCommand(
      parseOrchArgs(["pr-promote", "--issue-ledger", ledgerFile, "--apply", "--json"]),
      { client: mockClient, stdout: () => {} },
    )
    assert.equal(applyPromote.exitCode, 0)
    assert.equal(applyPromote.result.promoted, 1)
    assert.deepEqual(promotedCalls, ["acme/green-repo#101"])
    assert.equal(loadIssueLedger(ledgerFile).issues[issueKey("acme/green-repo", 10)].draft, false)

    // 3) pr-feedback writes follow-up manifest for failing/reviewed PR
    const feedbackOut = join(dir, "feedback-tasks.json")
    const feedbackRes = await runPrLifecycleCommand(
      parseOrchArgs(["pr-feedback", "--issue-ledger", ledgerFile, "--out", feedbackOut, "--json"]),
      { client: mockClient, stdout: () => {} },
    )
    assert.equal(feedbackRes.exitCode, 0)
    assert.equal(feedbackRes.tasks.length, 1)
    assert.equal(feedbackRes.tasks[0].id, "fail-repo-pr-202-feedback")
    assert.match(feedbackRes.tasks[0].prompt, /CI \/ lint/)
    assert.match(feedbackRes.tasks[0].prompt, /Add guard here/)
    assert.ok(existsSync(feedbackOut))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("维护者政策感知与反弱化测试：自动拦截 No-AI PR 政策仓、识别 DCO、拦截 .skip/删断言与 Pre-PR 实测门禁", async () => {
  const dir = await mkdtemp(join(tmpdir(), "issue-policy-"))
  const noAiRepo = join(dir, "no-ai")
  const dcoRepo = join(dir, "dco-repo")
  try {
    initGitRepo(noAiRepo, {
      "CONTRIBUTING.md": "Policy: Do not submit AI-generated pull requests to this repository.\n",
      "src/a.js": "export const x = 1\n",
    })
    const baseCommit = initGitRepo(dcoRepo, {
      "LICENSE": "MIT License",
      "CONTRIBUTING.md": "All commits must include a Signed-off-by: line (Developer Certificate of Origin).\n",
      ".github/pull_request_template.md": "- [ ] Added tests\n- [ ] Verified lint\n",
      "package.json": JSON.stringify({ name: "dco", type: "module", scripts: { test: "node tests/a.test.js", lint: "echo ok" } }),
      "src/a.js": "export function f(v) { return v }\n",
      "tests/a.test.js": "import assert from 'node:assert/strict'\nassert.equal(1, 1)\n",
    })

    const noAiGuide = readRepoContributionGuide(noAiRepo)
    assert.equal(noAiGuide.noAiPrs, true)
    const dcoGuide = readRepoContributionGuide(dcoRepo)
    assert.equal(dcoGuide.noAiPrs, false)
    assert.equal(dcoGuide.requiresDcoSignoff, true)

    // selectCandidateIssuesForRepos 直接跳过 No-AI 政策仓，不发额外 issue 请求
    let apiCalls = 0
    const sel = await selectCandidateIssuesForRepos(
      [{ name: "no-ai", cwd: noAiRepo, repoUrl: "https://github.com/acme/no-ai" }],
      {
        client: {
          hasAuth: () => false,
          async listOpenIssues() { apiCalls++; return [] },
          async listOpenPulls() { return [] },
        },
      },
    )
    assert.equal(apiCalls, 0)
    assert.equal(sel.repos.length, 0)
    assert.match(sel.skipped[0].reason, /policy_no_ai_prs/)

    // 反弱化测试：拦截 test.skip、pytest.mark.skip、净删断言与无源码改动
    assert.match(
      validatePrDiff({
        diffText: "diff --git a/tests/a.test.js b/tests/a.test.js\n+test.skip('broken', () => {})\n",
        changedFiles: ["tests/a.test.js"],
      }).reason,
      /test_weakening_detected.*skip/,
    )
    assert.match(
      validatePrDiff({
        diffText: "diff --git a/tests/a.test.js b/tests/a.test.js\n-assert.equal(a, 1)\n-assert.equal(b, 2)\n+const x = 1\n",
        changedFiles: ["tests/a.test.js", "src/a.js"],
      }).reason,
      /test_weakening_detected.*deleted 2/,
    )
    assert.match(
      validatePrDiff({
        diffText: "diff --git a/tests/a.test.js b/tests/a.test.js\n+assert.equal(1, 1)\n",
        changedFiles: ["tests/a.test.js"],
        requireSourceChange: true,
      }).reason,
      /missing_source_change/,
    )

    // Pre-PR extra checks: 失败直接拦截，通过则把检查命令与模板 Checklist 写入 PR 正文
    writeFileSync(join(dcoRepo, "src/a.js"), "export function f(v) { return v ?? '' }\n", "utf8")
    execFileSync("git", ["add", "-A"], { cwd: dcoRepo })
    execFileSync("git", ["commit", "-q", "-m", "fix"], { cwd: dcoRepo })
    const commitAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dcoRepo, encoding: "utf8" }).trim()
    const task = {
      id: "dco-issue-5",
      cwd: dcoRepo,
      verifyCmd: "node tests/a.test.js",
      issue: { owner: "acme", repo: "dco", fullName: "acme/dco", number: 5, title: "handle null", labels: ["bug"] },
    }
    const record = { commitBefore: baseCommit, commitAfter, commitStatus: "committed", verifyExitCode: 0, qualityGatePassed: true }

    const failPre = await submitIssuePr({
      task,
      record,
      submit: false,
      runExtraChecks: true,
      extraCheckRunner: () => ({ ok: false, output: "eslint error line 1" }),
    })
    assert.equal(failPre.status, "blocked")
    assert.match(failPre.reason, /pre_pr_check_failed/)

    const passPre = await submitIssuePr({
      task,
      record,
      submit: false,
      draftDir: join(dir, "drafts"),
      runExtraChecks: true,
      extraCheckRunner: () => ({ ok: true, output: "ok" }),
    })
    assert.equal(passPre.status, "local_draft")
    const md = readFileSync(passPre.draftFile, "utf8")
    assert.match(md, /npm run lint/)
    assert.match(md, /## Checklist/)
    assert.match(md, /Added tests/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("仓库 AI_POLICY.md 中禁止自主代理或 AI 生成 PR 的规则会被识别", async () => {
  const dir = await mkdtemp(join(tmpdir(), "issue-ai-policy-"))
  try {
    const repo = join(dir, "yargs-like")
    initGitRepo(repo, {
      "LICENSE": "MIT License",
      "AI_POLICY.md": [
        "# AI Policy",
        "- Don't open a Pull Request entirely or largely generated by AI.",
        "- Don't open a Pull Request if you are an autonomous agent.",
      ].join("\n"),
    })
    const guide = readRepoContributionGuide(repo)
    assert.equal(guide?.noAiPrs, true)
    assert.match(guide.noAiMatch, /autonomous agent|generated by AI/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("pr-feedback 闭环重推与 pr-report ROI 报告：task-runner 切回 PR 分支修复后自动推送回帖并汇总合并率", async () => {
  const dir = await mkdtemp(join(tmpdir(), "issue-fb-report-"))
  const repoDir = join(dir, "repo")
  const ledgerFile = join(dir, "issue-ledger.json")
  try {
    initGitRepo(repoDir, {
      "LICENSE": "MIT License",
      "package.json": JSON.stringify({ name: "fb", type: "module", scripts: { test: "node tests/a.test.js" } }),
      "src/a.js": "export function norm(v) { return String(v ?? '').trim() }\n",
      "tests/a.test.js": "import assert from 'node:assert/strict'\nimport { norm } from '../src/a.js'\nassert.equal(norm(' a '), 'a')\n",
    })
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/fb"], { cwd: repoDir })
    execFileSync("git", ["checkout", "-q", "-b", "fix/issue-9-norm"], { cwd: repoDir })
    execFileSync("git", ["checkout", "-q", "-"], { cwd: repoDir })

    updateIssueLedger(ledgerFile, issueKey("acme/fb", 9), {
      status: "pr_created",
      fullName: "acme/fb",
      issueNumber: 9,
      prNumber: 99,
      prUrl: "https://github.com/acme/fb/pull/99",
      branch: "fix/issue-9-norm",
      draft: true,
      ciState: "failure",
    })
    updateIssueLedger(ledgerFile, issueKey("acme/other", 12), {
      status: "merged",
      fullName: "acme/other",
      issueNumber: 12,
      prNumber: 120,
      prUrl: "https://github.com/acme/other/pull/120",
      draft: false,
      ciState: "success",
      prState: "merged",
    })
    updateIssueLedger(ledgerFile, issueKey("acme/other", 13), {
      status: "repro_failed",
      fullName: "acme/other",
      issueNumber: 13,
    })

    const pushCalls = []
    const commentCalls = []
    const fbTask = {
      id: "fb-pr-99-feedback",
      cwd: repoDir,
      repoUrl: "https://github.com/acme/fb",
      verifyCmd: "node tests/a.test.js",
      model: "openkodo/deepseek-v4.1-flash-1214",
      effort: "low",
      commitChanges: true,
      prFeedback: { fullName: "acme/fb", prNumber: 99, prUrl: "https://github.com/acme/fb/pull/99", branch: "fix/issue-9-norm" },
      prompt: "Address review comment on norm()",
      followUpPrompt: "Summarize fix",
    }

    const runRes = await runTasks({
      manifestPath: "fb-test",
      tasks: [fbTask],
      stateFile: join(dir, "state.json"),
      repoLedgerFile: join(dir, "repo-ledger.json"),
      issueLedgerFile: ledgerFile,
      apply: true,
      commitChanges: true,
      submitPr: true,
      qualityMode: "lenient",
      execRunner: async (_bin, args, { cwd }) => {
        if (!args.includes("resume")) {
          writeFileSync(join(cwd, "src/a.js"), "export function norm(v) { return v == null ? '' : String(v).trim() }\n", "utf8")
          return { status: 0, stdout: "session id: 01a20000-0000-7000-8000-000000000099", stderr: "" }
        }
        return { status: 0, stdout: "Updated nullish handling per review.", stderr: "" }
      },
      feedbackPusher: (opts) => pushPrFeedbackUpdate({
        ...opts,
        gitExec: (cwd, args) => {
          if (args[0] === "push" || args[0] === "remote") {
            pushCalls.push(args)
            return ""
          }
          return execFileSync("git", args, { cwd, encoding: "utf8" })
        },
        client: {
          hasAuth: () => true,
          async ensureFork() { return { owner: "me", repo: "fb", fullName: "me/fb", cloneUrl: "https://github.com/me/fb.git", isOwnRepo: false } },
          async createIssueComment(owner, repo, num, body) {
            commentCalls.push({ owner, repo, num, body })
            return { id: 1, url: `https://github.com/${owner}/${repo}/pull/${num}#issuecomment-1` }
          },
        },
      }),
    })

    assert.equal(runRes.done, 1)
    assert.equal(runRes.failed, 0)
    assert.ok(pushCalls.some((a) => a[0] === "push" && a[2] === "HEAD:refs/heads/fix/issue-9-norm"))
    assert.equal(commentCalls.length, 1)
    assert.match(commentCalls[0].body, /Updated nullish handling/)
    const updatedEntry = loadIssueLedger(ledgerFile).issues[issueKey("acme/fb", 9)]
    assert.ok(updatedEntry.lastFeedbackPushAt)

    // pr-report CLI outputs JSON + writes Markdown ROI report
    const reportMdPath = join(dir, "pr-report.md")
    let reportJson = ""
    const reportRes = await runPrLifecycleCommand(
      parseOrchArgs(["pr-report", "--issue-ledger", ledgerFile, "--out", reportMdPath, "--json"]),
      { stdout: (s) => { reportJson += s } },
    )
    assert.equal(reportRes.exitCode, 0)
    const parsedReport = JSON.parse(reportJson)
    assert.equal(parsedReport.counts.prCreated, 2)
    assert.equal(parsedReport.counts.merged, 1)
    assert.equal(parsedReport.counts.reproFailed, 1)
    assert.equal(parsedReport.mergeRatePct, 100)
    assert.equal(parsedReport.ciPassRatePct, 50)
    assert.ok(existsSync(reportMdPath))
    assert.match(readFileSync(reportMdPath, "utf8"), /# Issue Farming PR Report/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("Issue 模式时间与思考强度解耦：默认不限总预算、单阶段 30m、effort=high（支持 xhigh/max）、纠偏 5 次，不受常规 8m 预算钳制", async () => {
  // 1) task-runner CLI defaults for --preset issue (even with --tier s-tier)
  const issueCli = parseRunnerArgs(["--preset", "issue", "--tier", "s-tier"])
  assert.equal(issueCli.effort, "high")
  assert.equal(issueCli.githubQualityTimeBudgetMs, 0)
  assert.equal(issueCli.timeoutMs, 30 * 60 * 1000)
  assert.equal(issueCli.maxSelfCorrections, 5)
  assert.equal(issueCli.githubMaxContinuations, 6)

  const xhighCli = parseRunnerArgs(["--preset", "issue", "--effort", "xhigh", "--github-quality-time-budget-ms", "0"])
  assert.equal(xhighCli.effort, "xhigh")
  assert.equal(xhighCli.githubQualityTimeBudgetMs, 0)
  assert.throws(() => parseRunnerArgs(["--github-quality-time-budget-ms", "500"]), /0 \(unlimited\) or at least 1000/)

  // 2) quality-orchestrator plan defaults: issue vs engineering completely decoupled
  const issuePlan = planCampaign({
    config: buildQuickStartConfig(parseOrchArgs(["plan", "--account", "182b", "--preset", "issue"]), {
      env: {},
      loadProfiles: () => ({ "182b": "Chrome/Profile 3" }),
    }),
    env: {},
    deps: { loadProfiles: () => ({ "182b": "Chrome/Profile 3" }) },
  })
  assert.equal(issuePlan.effort, "high")
  assert.equal(issuePlan.timeoutMs, 30 * 60 * 1000)
  assert.equal(issuePlan.qualityTimeBudgetMs, 0)
  assert.equal(issuePlan.unboundedTimeBudget, true)
  assert.equal(issuePlan.maxSelfCorrections, 5)
  assert.equal(issuePlan.maxContinuations, 6)
  assert.equal(issuePlan.stallWarnMs, 10 * 60 * 1000)

  const engPlan = planCampaign({
    config: buildQuickStartConfig(parseOrchArgs(["plan", "--account", "182b", "--preset", "engineering"]), {
      env: {},
      loadProfiles: () => ({ "182b": "Chrome/Profile 3" }),
    }),
    env: {},
    deps: { loadProfiles: () => ({ "182b": "Chrome/Profile 3" }) },
  })
  assert.equal(engPlan.effort, "medium")
  assert.equal(engPlan.qualityTimeBudgetMs, 480_000)
  assert.equal(engPlan.unboundedTimeBudget, false)
  assert.equal(engPlan.maxSelfCorrections, 2)

  const customMaxPlan = planCampaign({
    config: buildQuickStartConfig(
      parseOrchArgs(["plan", "--account", "182b", "--preset", "issue", "--effort", "max", "--timeout-ms", "3600000"]),
      { env: {}, loadProfiles: () => ({ "182b": "Chrome/Profile 3" }) },
    ),
    env: {},
    deps: { loadProfiles: () => ({ "182b": "Chrome/Profile 3" }) },
  })
  assert.equal(customMaxPlan.effort, "max")
  assert.equal(customMaxPlan.timeoutMs, 3_600_000)

  // 3) Runtime proof: task.issue receives full 30m timeoutMs without being clamped to 8m DEFAULT_QUALITY_TIME_BUDGET_MS
  const dir = await mkdtemp(join(tmpdir(), "issue-unbounded-"))
  const repoDir = join(dir, "repo")
  try {
    initGitRepo(repoDir, {
      "LICENSE": "MIT License",
      "package.json": JSON.stringify({ name: "u", type: "module", scripts: { test: "node tests/a.test.js" } }),
      "src/a.js": "export const add = (a, b) => a + b\n",
      "tests/a.test.js": "import assert from 'node:assert/strict'\nimport { add } from '../src/a.js'\nassert.equal(add(1, 2), 3)\n",
    })
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/u"], { cwd: repoDir })
    const [task] = buildPresetTasks([{
      name: "u",
      cwd: repoDir,
      repoUrl: "https://github.com/acme/u",
      stack: "node",
      verifyCmd: "node tests/a.test.js",
      issue: { owner: "acme", repo: "u", fullName: "acme/u", number: 7, title: "add coerces", labels: ["bug"], bodyExcerpt: "add('1', 2) should be 3" },
    }], { preset: "issue", allowRepoVerify: true, cliDefaults: { model: "openkodo/deepseek-v4.1-flash-1214" } })
    assert.equal(task.effort, "high")
    assert.equal(task.timeoutMs, 30 * 60 * 1000)
    assert.equal(task.maxSelfCorrections, 5)
    assert.equal(task.unboundedBudget, true)

    const seenTimeouts = []
    const res = await runTasks({
      manifestPath: "unbounded-test",
      tasks: [task],
      stateFile: join(dir, "state.json"),
      repoLedgerFile: join(dir, "repo-ledger.json"),
      apply: true,
      qualityMode: "lenient",
      qualityTimeBudgetMs: 0,
      execRunner: async (_bin, args, opts) => {
        seenTimeouts.push(opts.timeoutMs)
        if (!args.includes("resume")) {
          writeFileSync(
            join(opts.cwd, "tests/a.test.js"),
            "import assert from 'node:assert/strict'\nimport { add } from '../src/a.js'\nassert.equal(add(1, 2), 3)\nassert.equal(add('1', 2), 3)\n",
            "utf8",
          )
          return { status: 0, stdout: "session id: 01a20000-0000-7000-8000-000000000077", stderr: "" }
        }
        writeFileSync(join(opts.cwd, "src/a.js"), "export const add = (a, b) => Number(a) + Number(b)\n", "utf8")
        return { status: 0, stdout: "fixed", stderr: "" }
      },
    })
    assert.equal(res.done, 1)
    assert.ok(seenTimeouts.length >= 2)
    assert.ok(seenTimeouts.every((ms) => ms === 30 * 60 * 1000), `expected full 30m stage timeout, got ${seenTimeouts}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
