import assert from "node:assert/strict"
import test from "node:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  buildCodexExecArgs,
  buildCodexResumeArgs,
  buildPresetTasks,
  classifyFailure,
  createSampleManifest,
  detectProjectStack,
  discoverLocalRepos,
  loadState,
  parseCliArgs,
  parseManifest,
  parseSessionId,
  runTasks,
} from "../scripts/task-runner.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test("parseManifest 校验清单结构、默认值合并与重复 ID 拦截", () => {
  const { tasks } = parseManifest({
    defaults: { model: "pirten-longrun/gpt-6.3-astra", effort: "low", verifyCmd: "npm test" },
    tasks: [
      { id: "t1", cwd: "repo-a", prompt: "补齐单测" },
      { id: "t2", cwd: "repo-b", prompt: "修复告警", effort: "high", followUpPrompt: "复核 diff" },
    ],
  }, { manifestDir: "/root/work" })
  assert.equal(tasks.length, 2)
  assert.equal(tasks[0].verifyCmd, "npm test")
  assert.equal(tasks[0].effort, "low")
  assert.equal(tasks[0].followUpPrompt, null)
  assert.equal(tasks[1].effort, "high")
  assert.equal(tasks[1].followUpPrompt, "复核 diff")

  assert.throws(() => parseManifest({ tasks: [] }), /non-empty 'tasks'/)
  assert.throws(() => parseManifest({
    tasks: [
      { id: "dup", cwd: "/tmp", prompt: "a" },
      { id: "dup", cwd: "/tmp", prompt: "b" },
    ],
  }), /Duplicate task id/)
  assert.throws(() => parseManifest({ tasks: [{ id: "no-cwd", prompt: "a" }] }), /must specify a 'cwd'/)
  assert.ok(createSampleManifest().tasks.length >= 2)
})

test("CLI 参数构建、session id 解析与失败分类", () => {
  const execArgs = buildCodexExecArgs({
    prompt: "fix bug",
    model: "pirten-longrun/gpt-6.3-astra",
    effort: "high",
    sandbox: "workspace-write",
  })
  assert.deepEqual(execArgs, [
    "exec", "--skip-git-repo-check",
    "-m", "pirten-longrun/gpt-6.3-astra",
    "--effort", "high",
    "--sandbox", "workspace-write",
    "fix bug",
  ])
  const resumeArgs = buildCodexResumeArgs({
    sessionId: "01a2c0d0-47bf-7b50-bc49-7a5d9227f823",
    prompt: "review diff",
    model: "pirten-longrun/gpt-6.3-astra",
    effort: "low",
  })
  assert.deepEqual(resumeArgs, [
    "exec", "resume", "01a2c0d0-47bf-7b50-bc49-7a5d9227f823",
    "--skip-git-repo-check",
    "-m", "pirten-longrun/gpt-6.3-astra",
    "--effort", "low",
    "review diff",
  ])
  assert.equal(
    parseSessionId("provider: magpie\nsession id: 01a2c0d0-47bf-7b50-bc49-7a5d9227f823\n--------"),
    "01a2c0d0-47bf-7b50-bc49-7a5d9227f823",
  )
  assert.equal(classifyFailure({ timedOut: true }), "timeout")
  assert.equal(classifyFailure({ stderr: "last status: 429 Too Many Requests" }), "rate_limit")
  assert.equal(classifyFailure({ stderr: "401 Unauthorized" }), "auth_error")
  assert.equal(classifyFailure({ stderr: "syntax error" }), "error")

  const cli = parseCliArgs(["--tasks", "a.json", "--apply", "--concurrency", "2", "--only", "t1,t2", "--json"])
  assert.equal(cli.tasks, "a.json")
  assert.equal(cli.apply, true)
  assert.equal(cli.concurrency, 2)
  assert.deepEqual([...cli.only], ["t1", "t2"])
  assert.equal(cli.json, true)
})

test("端到端执行：干跑校验、双阶段续跑、验收命令、断点续跑与报告落盘", async () => {
  const dir = await mkdtemp(join(tmpdir(), "task-runner-e2e-"))
  const repoA = join(dir, "repo-a")
  const missingRepo = join(dir, "repo-missing")
  const stateFile = join(dir, ".state.json")
  const reportFile = join(dir, "report.md")
  try {
    await mkdir(repoA, { recursive: true })
    const { tasks } = parseManifest({
      tasks: [
        {
          id: "task-a",
          cwd: repoA,
          prompt: "补齐单元测试",
          followUpPrompt: "复核改动与边界条件",
          verifyCmd: "npm test",
        },
        {
          id: "task-missing",
          cwd: missingRepo,
          prompt: "不应执行",
        },
      ],
    })

    // Dry-run
    const dry = await runTasks({ tasks, stateFile, apply: false })
    assert.equal(dry.mode, "dry-run")
    assert.equal(dry.wouldRun.length, 1)
    assert.equal(dry.wouldRun[0].id, "task-a")
    assert.equal(dry.skipped.length, 1)
    assert.match(dry.skipped[0].reason, /does not exist/)

    // Apply
    const calls = []
    const shellCalls = []
    const sid = "01a2c0d0-1111-7b50-bc49-7a5d9227f823"
    const applied = await runTasks({
      manifestPath: join(dir, "tasks.json"),
      tasks,
      stateFile,
      reportFile,
      apply: true,
      execRunner: async (_bin, args, opts) => {
        calls.push({ args, cwd: opts.cwd })
        return { status: 0, stdout: `session id: ${sid}\nok\n`, stderr: "" }
      },
      shellRunner: async (cmd, opts) => {
        shellCalls.push({ cmd, cwd: opts.cwd })
        return { status: 0, stdout: "all tests passed", stderr: "" }
      },
      diffReader: () => " src/app.mjs | 12 ++++++++++++\n 1 file changed, 12 insertions(+)",
    })

    assert.equal(applied.done, 1)
    assert.equal(applied.failed, 0)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].args[0], "exec")
    assert.equal(calls[1].args[1], "resume")
    assert.equal(calls[1].args[2], sid)
    assert.deepEqual(shellCalls, [{ cmd: "npm test", cwd: repoA }])

    const saved = loadState(stateFile)
    assert.equal(saved.tasks["task-a"].status, "done")
    assert.equal(saved.tasks["task-a"].sessionId, sid)
    assert.equal(saved.tasks["task-a"].verifyExitCode, 0)

    const report = await readFile(reportFile, "utf8")
    assert.match(report, /codex resume 01a2c0d0-1111-7b50-bc49-7a5d9227f823/)
    assert.match(report, /1 file changed/)

    // Second run skips already done task
    const rerun = await runTasks({
      tasks,
      stateFile,
      apply: true,
      execRunner: async () => { throw new Error("should not run done task") },
    })
    assert.equal(rerun.done, 0)
    assert.ok(rerun.skipped.some((s) => s.id === "task-a" && s.reason === "already done"))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("同仓库互斥串行、不同仓库真正并行", async () => {
  const dir = await mkdtemp(join(tmpdir(), "task-runner-lock-"))
  const repoA = join(dir, "repo-a")
  const repoB = join(dir, "repo-b")
  try {
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })
    const { tasks } = parseManifest({
      tasks: [
        { id: "a1", cwd: repoA, prompt: "a1" },
        { id: "a2", cwd: repoA, prompt: "a2" },
        { id: "b1", cwd: repoB, prompt: "b1" },
      ],
    })
    let totalInFlight = 0
    let maxTotal = 0
    const perRepo = new Map()
    let maxSameRepo = 0
    const res = await runTasks({
      tasks,
      apply: true,
      concurrency: 3,
      execRunner: async (_bin, _args, { cwd }) => {
        totalInFlight++
        maxTotal = Math.max(maxTotal, totalInFlight)
        const count = (perRepo.get(cwd) || 0) + 1
        perRepo.set(cwd, count)
        maxSameRepo = Math.max(maxSameRepo, count)
        await sleep(45)
        perRepo.set(cwd, (perRepo.get(cwd) || 1) - 1)
        totalInFlight--
        return { status: 0, stdout: "session id: 01a2c0d0-2222-7b50-bc49-7a5d9227f823\n", stderr: "" }
      },
      diffReader: () => "",
    })
    assert.equal(res.done, 3)
    assert.equal(maxSameRepo, 1)
    assert.equal(maxTotal, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("429 限流退避重试成功，401/403 鉴权错误立即熔断后续任务", async () => {
  const dir = await mkdtemp(join(tmpdir(), "task-runner-err-"))
  const repoA = join(dir, "repo-a")
  const repoB = join(dir, "repo-b")
  try {
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })

    // 429 retry
    let attempts = 0
    const { tasks: retryTasks } = parseManifest({
      tasks: [{ id: "rl-task", cwd: repoA, prompt: "work" }],
    })
    const rlRes = await runTasks({
      tasks: retryTasks,
      apply: true,
      cooldownMs: 25,
      maxRetries: 2,
      execRunner: async () => {
        attempts++
        if (attempts === 1) return { status: 1, stdout: "", stderr: "429 Too Many Requests" }
        return { status: 0, stdout: "session id: 01a2c0d0-3333-7b50-bc49-7a5d9227f823\n", stderr: "" }
      },
      diffReader: () => "",
    })
    assert.equal(rlRes.done, 1)
    assert.equal(attempts, 2)

    // 401 fast abort
    const { tasks: authTasks } = parseManifest({
      tasks: [
        { id: "auth-1", cwd: repoA, prompt: "first" },
        { id: "auth-2", cwd: repoB, prompt: "second" },
      ],
    })
    let authCalls = 0
    const authRes = await runTasks({
      tasks: authTasks,
      apply: true,
      concurrency: 1,
      execRunner: async () => {
        authCalls++
        return { status: 1, stdout: "", stderr: "401 Unauthorized" }
      },
      diffReader: () => "",
    })
    assert.equal(authRes.abortedAuth, true)
    assert.equal(authCalls, 1)
    assert.equal(authRes.failed, 1)
    assert.ok(authRes.skipped.some((s) => s.id === "auth-2" && /auth error/i.test(s.reason)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("discoverLocalRepos、detectProjectStack 与 buildPresetTasks 自动发现本地仓库并按预设生成双阶段任务", async () => {
  const root = await mkdtemp(join(tmpdir(), "task-runner-scan-"))
  const nodeRepo = join(root, "web-app")
  const rustRepo = join(root, "nested", "rust-svc")
  const skipRepo = join(root, "game-crawler")
  const dirtyRepo = join(root, "dirty-go")
  try {
    await mkdir(join(nodeRepo, ".git"), { recursive: true })
    await writeFile(join(nodeRepo, "package.json"), JSON.stringify({ name: "web-app", scripts: { test: "node --test" } }))
    await writeFile(join(nodeRepo, "pnpm-lock.yaml"), "lockfileVersion: 9\n")

    await mkdir(join(rustRepo, ".git"), { recursive: true })
    await writeFile(join(rustRepo, "Cargo.toml"), "[package]\nname = \"rust-svc\"\n")

    await mkdir(join(skipRepo, ".git"), { recursive: true })
    await writeFile(join(skipRepo, "pyproject.toml"), "[project]\nname = \"crawler\"\n")

    await mkdir(join(dirtyRepo, ".git"), { recursive: true })
    await writeFile(join(dirtyRepo, "go.mod"), "module example.com/dirty\n")

    assert.deepEqual(detectProjectStack(nodeRepo), { stack: "node", verifyCmd: "pnpm test" })
    assert.deepEqual(detectProjectStack(rustRepo), { stack: "rust", verifyCmd: "cargo test" })
    assert.deepEqual(detectProjectStack(skipRepo), { stack: "python", verifyCmd: "pytest" })
    assert.deepEqual(detectProjectStack(dirtyRepo), { stack: "go", verifyCmd: "go test ./..." })

    const repos = discoverLocalRepos(root, {
      maxDepth: 2,
      exclude: ["crawler"],
      cleanOnly: true,
      cleanChecker: (dir) => dir !== dirtyRepo,
    })
    assert.deepEqual(repos.map((r) => r.name), ["rust-svc", "web-app"])

    const auditTasks = buildPresetTasks(repos, { preset: "audit" })
    assert.equal(auditTasks.length, 2)
    assert.equal(auditTasks[0].sandbox, "read-only")
    assert.equal(auditTasks[0].verifyCmd, null)
    assert.ok(auditTasks[0].followUpPrompt)

    const testTasks = buildPresetTasks(repos, { preset: "tests" })
    assert.equal(testTasks[0].id, "rust-svc-tests")
    assert.equal(testTasks[0].verifyCmd, "cargo test")
    assert.equal(testTasks[1].id, "web-app-tests")
    assert.equal(testTasks[1].verifyCmd, "pnpm test")

    const hygieneTasks = buildPresetTasks(repos, { preset: "hygiene" })
    assert.equal(hygieneTasks[0].id, "rust-svc-hygiene")
    assert.ok(hygieneTasks[0].prompt.includes("rust-svc"))

    assert.throws(() => buildPresetTasks(repos, { preset: "unknown" }), /Unknown preset/)

    const cli = parseCliArgs([
      "--scan-repos", root,
      "--preset", "tests",
      "--exclude", "crawler,tmp",
      "--clean-only",
      "--limit", "5",
      "--out", "out.json",
    ])
    assert.equal(cli.scanRepos, root)
    assert.equal(cli.preset, "tests")
    assert.deepEqual(cli.exclude, ["crawler", "tmp"])
    assert.equal(cli.cleanOnly, true)
    assert.equal(cli.limit, 5)
    assert.equal(cli.out, "out.json")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
