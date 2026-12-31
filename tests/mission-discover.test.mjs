import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { evaluateTaskDispatchComplexity } from "../src/issue-leader.mjs"
import { initMission, loadMissionState } from "../src/leader-mission.mjs"
import {
  clusterIssuesIntoWorkstreams,
  discoverGithubComplexIssues,
  discoverRepoHotspots,
  importSweDatasetTasks,
  scoreComplexEngineeringIssue,
} from "../src/mission-discover.mjs"
import { parseOrchestratorCli, runMissionCommand } from "../scripts/quality-orchestrator.mjs"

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

async function createHotspotRepo(root) {
  const repoDir = join(root, "hotspot-repo")
  await mkdir(join(repoDir, "src", "core"), { recursive: true })
  await mkdir(join(repoDir, "src", "net"), { recursive: true })
  await mkdir(join(repoDir, "tests"), { recursive: true })
  git(repoDir, ["init", "-b", "main"])
  await writeFile(join(repoDir, "LICENSE"), "MIT License\nPermission is hereby granted, free of charge\n", "utf8")
  await writeFile(join(repoDir, "package.json"), JSON.stringify({
    name: "hotspot-demo",
    version: "1.0.0",
    type: "module",
    license: "MIT",
    scripts: { test: "node --test" },
  }, null, 2), "utf8")

  // Shared high fan-in core module (imported by 3 callers)
  await writeFile(
    join(repoDir, "src", "core", "shared.mjs"),
    'export function normalizeId(x) { return String(x || "").trim() }\n// TODO: validate encoding\n',
    "utf8",
  )

  // Large high-coupling engine module (>= 200 lines)
  const bigBody = [
    'import { normalizeId } from "./shared.mjs"',
    'import { sendFrame } from "../net/transport.mjs"',
    'import { decodeFrame } from "../net/codec.mjs"',
    "// FIXME: handle partial stream flush on cancel",
    "export function runEngine(input) {",
    "  const id = normalizeId(input)",
    "  return decodeFrame(sendFrame(id))",
    "}",
    ...Array.from({ length: 205 }, (_, i) => `export function helper${i}(v) { return v + ${i} }`),
  ].join("\n") + "\n"
  await writeFile(join(repoDir, "src", "core", "engine.mjs"), bigBody, "utf8")

  // Two untested network modules (>= 65 lines each) importing shared.mjs
  const netA = [
    'import { normalizeId } from "../core/shared.mjs"',
    'import { runEngine } from "../core/engine.mjs"',
    "// TODO: enforce frame size cap",
    "export function sendFrame(x) { return normalizeId(x) }",
    "export function dispatch(x) { return runEngine(x) }",
    ...Array.from({ length: 70 }, (_, i) => `export const netFlagA${i} = ${i}`),
  ].join("\n") + "\n"
  const netB = [
    'import { normalizeId } from "../core/shared.mjs"',
    "export function decodeFrame(x) { return normalizeId(x) }",
    ...Array.from({ length: 70 }, (_, i) => `export const netFlagB${i} = ${i}`),
  ].join("\n") + "\n"
  await writeFile(join(repoDir, "src", "net", "transport.mjs"), netA, "utf8")
  await writeFile(join(repoDir, "src", "net", "codec.mjs"), netB, "utf8")

  // Only basic smoke test for engine.mjs (leaving transport.mjs & codec.mjs completely untested!)
  await writeFile(
    join(repoDir, "tests", "engine.test.mjs"),
    'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { runEngine } from "../src/core/engine.mjs"\ntest("engine", () => assert.equal(runEngine("ok"), "ok"))\n',
    "utf8",
  )

  git(repoDir, ["add", "."])
  git(repoDir, ["commit", "-m", "initial hotspot repo"])
  return repoDir
}

test("Direction A: scoreComplexEngineeringIssue 与 clusterIssuesIntoWorkstreams 精准筛出复杂多文件 Issue 并按模块聚类", async () => {
  const complex1 = {
    number: 101,
    title: "Support streaming parser backpressure and cancellation across router middleware",
    body: [
      "When concurrent clients cancel mid-stream, `src/parser/stream.ts` and `src/router/middleware.ts` leak listeners and throw `RangeError`.",
      "Steps to reproduce:",
      "```ts",
      "const s = createStreamParser(); s.cancel()",
      "```",
      "Expected: clean resource cleanup across parser and router. Actual: hanging promise and memory leak.",
    ].join("\n"),
    labels: [{ name: "enhancement" }, { name: "area:parser" }],
    comments: 2,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-28T00:00:00Z",
    html_url: "https://github.com/acme/stream-kit/issues/101",
  }
  const complex2 = {
    number: 102,
    title: "Parser state machine corrupts escaped tokens on chunk boundaries",
    body: "Splitting UTF-8 escapes across chunks in `src/parser/tokenizer.ts` and `src/parser/stream.ts` causes SyntaxError.\n```ts\nparseChunk('\\\\') \n```\nExpected valid roundtrip.",
    labels: [{ name: "bug" }, { name: "area:parser" }],
    comments: 1,
    created_at: "2026-12-21T00:00:00Z",
    updated_at: "2026-12-29T00:00:00Z",
    html_url: "https://github.com/acme/stream-kit/issues/102",
  }
  const trivialTypo = {
    number: 103,
    title: "Fix typo in README badge link",
    body: "There is a small spelling mistake in README.md line 12, please fix the broken link.",
    labels: [{ name: "bug" }],
    comments: 0,
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-29T00:00:00Z",
    html_url: "https://github.com/acme/stream-kit/issues/103",
  }

  const c1Score = scoreComplexEngineeringIssue({ number: 101, title: complex1.title, labels: ["enhancement", "area:parser"], comments: 2, score: 65 }, complex1)
  const typoScore = scoreComplexEngineeringIssue({ number: 103, title: trivialTypo.title, labels: ["bug"], comments: 0, score: 60 }, trivialTypo)
  assert.equal(c1Score.level, "high")
  assert.equal(c1Score.cluster, "parser")
  assert.equal(typoScore.level, "low")

  const mockClient = {
    async listOpenPulls() { return [] },
    async listOpenIssues(_o, _r, { page = 1 } = {}) { return page === 1 ? [complex1, complex2, trivialTypo] : [] },
    async listIssueTimeline() { return [] },
    async listIssueComments() { return [] },
  }

  const discovered = await discoverGithubComplexIssues({
    repos: ["acme/stream-kit"],
    minComplexity: "medium",
    includeEnhancements: true,
    client: mockClient,
  })
  assert.equal(discovered.ok, true)
  assert.equal(discovered.totalTasks, 2)
  // Both parser issues clustered into ONE coherent multi-phase workstream (phase 1 + phase 2 reuseSession=true!)
  assert.equal(discovered.tasks[0].workstream, discovered.tasks[1].workstream)
  assert.equal(discovered.tasks[0].phase, 1)
  assert.equal(discovered.tasks[1].phase, 2)
  assert.equal(discovered.tasks[1].reuseSession, true)
  assert.ok(!discovered.tasks.some((t) => t.issueNumber === 103))

  // Also test direct cluster helper
  const clustered = clusterIssuesIntoWorkstreams("acme/stream-kit", [
    { number: 101, title: complex1.title, url: complex1.html_url, complexity: c1Score },
  ])
  assert.equal(clustered.workstreams.length, 1)
})

test("Direction B: discoverRepoHotspots 诊断本地仓高耦合大文件、无测试核心模块与 TODO 债，并经 CLI 直接输出与入队", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "mission-discover-hotspots-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createHotspotRepo(root)

  const report = discoverRepoHotspots({
    repoPath: repoDir,
    minHotspotLines: 180,
    maxTasks: 6,
    gitExec: git,
  })
  assert.equal(report.ok, true)
  assert.equal(report.inventory.sourceFiles, 4)
  assert.equal(report.inventory.testFiles, 1)
  assert.ok(report.hotspots.coupledLarge.some((m) => m.file === "src/core/engine.mjs"))
  assert.ok(report.hotspots.untestedCore.some((m) => m.file === "src/net/transport.mjs"))
  assert.ok(report.hotspots.untestedCore.some((m) => m.file === "src/net/codec.mjs"))
  assert.ok(report.hotspots.highFanIn.some((m) => m.file === "src/core/shared.mjs" && m.fanIn >= 3))

  const categories = new Set(report.tasks.map((t) => t.category))
  assert.ok(categories.has("hotspot-refactor"))
  assert.ok(categories.has("test-hardening"))
  assert.ok(report.tasks.length >= 3)
  for (const task of report.tasks) {
    const gate = evaluateTaskDispatchComplexity({
      title: task.title,
      scope: task.scope,
      worktreePath: repoDir,
      verifyCmd: task.verifyCmd,
      complexity: task.complexity,
      isEnqueue: true,
    })
    assert.equal(gate.ok, true, `${task.id}: ${gate.violations.join(",")}`)
  }
  const phase1 = report.tasks.find((t) => t.category === "hotspot-refactor" && t.phase === 1)
  const phase2 = report.tasks.find((t) => t.category === "hotspot-refactor" && t.phase === 2 && t.reuseSession === true)
  assert.ok(phase1 && phase2)
  assert.deepEqual(phase2.dependsOn, [phase1.id])
  assert.ok(Array.isArray(phase1.scope) && phase1.scope.length >= 2)

  // Verify CLI `mission discover <localPath> --out tasks.json --campaign <dir> --enqueue`
  const campaignDir = join(root, "camp")
  await initMission({
    repo: repoDir,
    goal: "基于热点诊断完成多模块解耦与测试盲区加固",
    campaignDir,
    workerCount: 2,
    isolation: "off",
    gitExec: git,
  })

  const outFile = join(root, "discovered-tasks.json")
  let stdoutText = ""
  const cliOpts = parseOrchestratorCli([
    "mission", "discover", repoDir,
    "--campaign", campaignDir,
    "--out", outFile,
    "--enqueue",
    "--json", "--compact",
  ])
  const runRes = await runMissionCommand(cliOpts, {
    stdout: (s) => { stdoutText += s },
    deps: { gitExec: git },
  })
  assert.equal(runRes.exitCode, 0)
  const parsed = JSON.parse(stdoutText)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.source, "hotspots")
  assert.ok(parsed.totalTasks >= 3)
  assert.equal(existsSync(outFile), true)
  assert.ok(parsed.enqueued.added >= 3)

  const savedFile = JSON.parse(await readFile(outFile, "utf8"))
  assert.equal(savedFile.tasks.length, parsed.totalTasks)
  const missionState = loadMissionState(campaignDir)
  assert.ok(missionState.tasks.length >= 3)
})

test("方向 C：importSweDatasetTasks 兼容 SWE-bench-Pro / Multi-SWE-bench / SWE-bench-Live 且不泄露补丁答案", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "mission-swe-ds-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const dsFile = join(root, "swe-mixed.jsonl")
  const secretPatchLine = "SECRET_GOLD_FIX_TOKEN_9981"
  const lines = [
    JSON.stringify({
      instance_id: "acme__core-101",
      repo: "acme/core",
      repo_language: "go",
      base_commit: "1111111111111111111111111111111111111111",
      difficulty: "hard",
      requirements: "Support graceful drain with context cancellation across worker pool and scheduler.",
      problem_statement: "Worker pool deadlocks when shutdown races with enqueue in pkg/pool/worker.go and pkg/sched/queue.go.",
      FAIL_TO_PASS: JSON.stringify(["TestPoolShutdownRace", "TestQueueDrainAfterCancel"]),
      PASS_TO_PASS: JSON.stringify(["TestPoolBasic"]),
      patch: `diff --git a/pkg/pool/worker.go b/pkg/pool/worker.go\n+++ b/pkg/pool/worker.go\n+${secretPatchLine}\ndiff --git a/pkg/sched/queue.go b/pkg/sched/queue.go\n+++ b/pkg/sched/queue.go\n+// second file\n`,
      test_cmd: "go test ./pkg/...",
    }),
    JSON.stringify({
      org: "acme",
      repo: "web",
      number: 42,
      lang: "ts",
      base: { sha: "2222222222222222222222222222222222222222" },
      resolved_issues: [{ number: 42, title: "Fix cache invalidation across router and store", body: "Changing src/router/index.ts does not evict src/store/cache.ts entries." }],
      fix_patch: "diff --git a/src/router/index.ts b/src/router/index.ts\n+++ b/src/router/index.ts\n+fix1\ndiff --git a/src/store/cache.ts b/src/store/cache.ts\n+++ b/src/store/cache.ts\n+fix2\n",
      fail_to_pass: ["tests/router-cache.test.ts"],
    }),
    JSON.stringify({
      instance_id: "acme__core-single-file",
      repo: "acme/core",
      language: "go",
      base_commit: "3333333333333333333333333333333333333333",
      difficulty: "easy",
      problem_statement: "Minor formatting nit in cmd/main.go",
      patch: "diff --git a/cmd/main.go b/cmd/main.go\n+++ b/cmd/main.go\n+// nit\n",
    }),
  ]
  await writeFile(dsFile, lines.join("\n") + "\n", "utf8")

  const report = importSweDatasetTasks({
    filePath: dsFile,
    minFiles: 2,
    completedIds: ["acme__web-42"],
    limit: 5,
  })
  assert.equal(report.ok, true)
  assert.equal(report.source, "swe-dataset")
  assert.equal(report.totalRecords, 3)
  assert.equal(report.totalTasks, 1)
  const task = report.tasks[0]
  assert.equal(task.instanceId, "acme__core-101")
  assert.equal(task.datasetSource, "swe-bench-pro")
  assert.equal(task.baseCommit, "1111111111111111111111111111111111111111")
  assert.equal(task.verifyCmd, "go test ./pkg/...")
  assert.deepEqual(task.failToPass, ["TestPoolShutdownRace", "TestQueueDrainAfterCancel"])
  assert.equal(task.estimatedFileCount, 2)
  assert.ok(task.scope.includes("pkg/pool/worker.go"))
  // Anti-cheat: patch diff contents must never leak into notes or title
  assert.equal(task.notes.includes(secretPatchLine), false)
  assert.equal(task.title.includes(secretPatchLine), false)

  // Verify CLI `mission discover --source swe-dataset --file <jsonl>`
  let stdoutText = ""
  const cliOpts = parseOrchestratorCli([
    "mission", "discover",
    "--source", "swe-dataset",
    "--file", dsFile,
    "--language", "typescript",
    "--json", "--compact",
  ])
  const runRes = await runMissionCommand(cliOpts, { stdout: (s) => { stdoutText += s } })
  assert.equal(runRes.exitCode, 0)
  const parsed = JSON.parse(stdoutText)
  assert.equal(parsed.source, "swe-dataset")
  assert.equal(parsed.totalTasks, 1)
  assert.equal(parsed.tasks[0].baseCommit, "2222222222222222222222222222222222222222")
})
