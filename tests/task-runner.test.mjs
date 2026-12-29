import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  GITHUB_KEYWORD_PRESETS,
  buildCodexExecArgs,
  buildCodexResumeArgs,
  buildGithubCurlRequest,
  buildGithubSearchQuery,
  buildPresetTasks,
  classifyFailure,
  cloneGithubRepos,
  createSampleManifest,
  createRemoteQualityInspector,
  detectProjectStack,
  discoverLocalRepos,
  inspectTaskSession,
  buildQualityContinuationPrompt,
  loadState,
  parseCliArgs,
  parseManifest,
  parseSessionId,
  renderMarkdownReport,
  resolveProxyEnv,
  sanitizedCodexEnv,
  runTasks,
  searchGithubRepos,
  runProcessAsync,
  runShellCommandAsync,
} from "../scripts/task-runner.mjs"
import { createCachedProxyReader } from "../src/proxy.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test("报告仅对首次通过适用质量门的任务标记五分钟目标", () => {
  const finishedAt = "2026-12-29T10:05:00.000Z"
  const record = {
    status: "done", attempts: 1, durationMs: 300_000, finishedAt,
    quality: { ok: true, finishedAt }, remoteQuality: { ok: true, applicable: false },
  }
  const report = (changes) => renderMarkdownReport({ tasks: [{ id: "job" }], state: { tasks: { job: { ...record, ...changes } } } })
  assert.match(report({}), /5m target: met/)
  assert.match(report({ durationMs: 300_001 }), /5m target: exceeded/)
  assert.match(report({
    quality: { ok: true, finishedAt: "2026-12-29T10:04:59.999Z" },
    remoteQuality: { ok: true, applicable: true },
  }), /5m target: met/)
  for (const changes of [
    { status: "failed" }, { quality: null }, { remoteQuality: null }, { attempts: 2 },
    { quality: { ok: false, finishedAt } }, { remoteQuality: { ok: false, applicable: true } },
    { quality: { ok: true, finishedAt: "" } }, { quality: { ok: true } },
    { quality: { ok: true, finishedAt: "invalid" } },
    { quality: { ok: true, finishedAt: "2026-12-29T10:05:00.001Z" } },
    { finishedAt: "" }, { finishedAt: "invalid" },
  ]) {
    assert.doesNotMatch(report(changes), /5m target:/, JSON.stringify(changes))
  }
})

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
  assert.equal(parseManifest({ tasks: [{ id: "default-effort", cwd: "/tmp", prompt: "x" }] }).tasks[0].effort, "low")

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

test("resolveProxyEnv 优先使用显式环境变量，否则读取系统代理并排除本机地址", () => {
  const fromEnv = resolveProxyEnv({
    env: { HTTPS_PROXY: "http://127.0.0.1:9000", NO_PROXY: "localhost", PATH: process.env.PATH },
    platform: "win32",
    systemProxy: () => ({ ProxyEnable: 1, ProxyServer: "127.0.0.1:7897" }),
  })
  assert.equal(fromEnv.httpsProxy, "http://127.0.0.1:9000")
  assert.equal(fromEnv.noProxy, "localhost")

  const fromSystem = resolveProxyEnv({
    env: { PATH: process.env.PATH },
    platform: "win32",
    systemProxy: () => ({ ProxyEnable: 1, ProxyServer: "http://127.0.0.1:7897" }),
  })
  assert.equal(fromSystem.httpProxy, "http://127.0.0.1:7897")
  assert.equal(fromSystem.httpsProxy, "http://127.0.0.1:7897")
  assert.match(fromSystem.noProxy, /127\.0\.0\.1/)
  assert.match(fromSystem.noProxy, /localhost/)

  const perProtocol = resolveProxyEnv({
    env: { PATH: process.env.PATH },
    platform: "win32",
    systemProxy: () => ({ ProxyEnable: 1, ProxyServer: "http=127.0.0.1:8080;https=127.0.0.1:8443" }),
  })
  assert.equal(perProtocol.httpProxy, "http://127.0.0.1:8080")
  assert.equal(perProtocol.httpsProxy, "http://127.0.0.1:8443")

  const disabled = resolveProxyEnv({
    env: { PATH: process.env.PATH },
    platform: "win32",
    systemProxy: () => ({ ProxyEnable: 0, ProxyServer: "127.0.0.1:7897" }),
  })
  assert.equal(disabled.httpsProxy, "")
})

test("系统代理读取会缓存，过期后重新读取", () => {
  let calls = 0
  let clock = 0
  const read = createCachedProxyReader(() => {
    calls++
    return { ProxyEnable: 1, ProxyServer: `http://127.0.0.1:${7890 + calls}` }
  }, { ttlMs: 100, now: () => clock })
  assert.equal(read().ProxyServer, "http://127.0.0.1:7891")
  clock = 50
  assert.equal(read().ProxyServer, "http://127.0.0.1:7891")
  assert.equal(calls, 1)
  clock = 101
  assert.equal(read().ProxyServer, "http://127.0.0.1:7892")
  assert.equal(calls, 2)
})

test("sanitizedCodexEnv 剥离宿主会话与 CI 变量，避免子 Codex 执行器启动失败", () => {
  const env = sanitizedCodexEnv({
    PATH: "C:\\bin",
    CODEX_CI: "1",
    CODEX_SESSION_ID: "host-session",
    CODEX_THREAD_ID: "host-thread",
    CODEX_TOOL_CALL_ID: "host-call",
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "T3 Code",
    T3CODE_THREAD_ID: "host-t3",
    T3CODE_CLI_PATH: "t3.cmd",
    OPENAI_API_KEY: "keep-me",
    PIRTEN_AUTH_TOKEN: "secret-pirten",
    PIRTEN_AUTH_TOKEN_FILE: "token.txt",
    GITHUB_TOKEN: "secret-github",
    GH_TOKEN: "secret-gh",
  })
  assert.deepEqual(env, { PATH: "C:\\bin", OPENAI_API_KEY: "keep-me" })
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

test("验收命令保留引号内的测试过滤表达式", async () => {
  const result = await runShellCommandAsync('node -p "process.argv[1]" "Subset|InDeltaMapValues"')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "Subset|InDeltaMapValues")
})

test("runProcessAsync 超时会及时结束并返回 timedOut", async () => {
  const startedAt = Date.now()
  const result = await runProcessAsync(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
    cwd: process.cwd(),
    timeoutMs: 200,
  })
  assert.equal(result.timedOut, true)
  assert.ok(Date.now() - startedAt < 5_000)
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

test("engineering 只使用可验收的仓库，GitHub 直接执行需显式允许仓库命令", () => {
  const project = { name: "app", stack: "node", cwd: process.cwd(), verifyCmd: "npm test" }
  const options = { preset: "engineering" }
  assert.deepEqual(buildPresetTasks([{ ...project, verifyCmd: null }], options), [])
  assert.throws(() => buildPresetTasks([project], { ...options, allowRepoVerify: false }), /allow-github-verify-cmd/)
  assert.throws(() => parseManifest({ tasks: [{ id: "bad", cwd: ".", prompt: "修复", requireDiff: true }] }), /verifyCmd/)
})

test("engineering 验证干净基线、失败回归与修复，新增测试和暂存源码均计入", async (context) => {
  for (const [scenario, expected] of [
    ["dirty", []],
    ["wrong revision", []],
    ["missing dependency", ["baseline"]],
    ["no matching tests", ["baseline"]],
    ["no diff", ["baseline", "test"]],
    ["test notes", ["baseline", "test"]],
    ["already passing", ["baseline", "test", "red"]],
    ["test modified by regression", ["baseline", "test", "red"]],
    ["command missing", ["baseline", "test", "red"]],
    ["build failure", ["baseline", "test", "red"]],
    ["missed Go package", ["baseline", "test", "red"]],
    ["missed Go fix", ["baseline", "test", "red", "fix", "green"]],
    ["docs only", ["baseline", "test", "red", "fix"]],
    ["config only", ["baseline", "test", "red", "fix"]],
    ["changed test command", ["baseline", "test", "red", "fix"]],
    ["weakened", ["baseline", "test", "red", "fix"]],
    ["mutated by verify", ["baseline", "test", "red", "fix", "green"]],
    ["ok", ["baseline", "test", "red", "fix", "green", "local", "remote"]],
  ]) {
    const cwd = await mkdtemp(join(tmpdir(), "task-runner-engineering-"))
    context.after(() => rm(cwd, { recursive: true, force: true }))
    execFileSync("git", ["init", "-q"], { cwd })
    if (scenario === "dirty") await writeFile(join(cwd, "index.js"), "existing work")
    const stateFile = join(cwd, ".git", "state.json")
    const tasks = buildPresetTasks([{ name: "app", stack: "node", cwd, verifyCmd: "npm test" }], { preset: "engineering" })
    if (scenario === "wrong revision") tasks[0].commit = "0123456789abcdef0123456789abcdef01234567"
    const stages = []
    const result = await runTasks({
      tasks, stateFile, apply: true,
      execRunner: async (_bin, args) => {
        if (args[1] === "resume") {
          stages.push("fix")
          assert.match(args.at(-1), /regression failed/)
          assert.match(args.at(-1), /first assertion/)
          assert.doesNotMatch(args.at(-1), /trace noise/)
          if (scenario === "changed test command") await writeFile(join(cwd, "package.json"), '{"scripts":{"test":"exit 0"}}')
          const file = scenario === "docs only" ? "README.md" : scenario === "config only" ? "vitest.config.js" : "index.d.ts"
          if (scenario === "weakened") await writeFile(join(cwd, "index.test-d.ts"), "")
          await writeFile(join(cwd, file), "export type Value = string")
          execFileSync("git", ["add", file], { cwd })
        } else {
          stages.push("test")
          const file = scenario.startsWith("missed Go") ? "require/require_test.go" : scenario === "test notes" ? "test.md" : "index.test-d.ts"
          if (scenario.startsWith("missed Go")) await mkdir(join(cwd, "require"))
          if (scenario !== "no diff") await writeFile(join(cwd, file), "expectType<string>(value)")
        }
        return { status: 0, stdout: "session id: 01a2c0d0-1111-7b50-bc49-7a5d9227f823" }
      },
      shellRunner: async (_command, { timeoutMs }) => {
        const stage = stages.length === 0 ? "baseline" : stages.at(-1) === "test" ? "red" : "green"
        stages.push(stage)
        assert.ok(timeoutMs > 470_000 && timeoutMs <= 480_000, "engineering should share an 8 minute deadline")
        if (scenario === "missing dependency") return { status: 1, stderr: "xo missing" }
        if (scenario === "no matching tests") return { status: 0, stdout: "ok  pkg/assert 0.02s [no tests to run]\n?  pkg/require [no test files]" }
        if (stage === "baseline") return { status: 0, stdout: "ok  pkg/assert 0.01s\nok  pkg/require 0.02s [no tests to run]" }
        if (scenario === "missed Go package") return { status: 1, stdout: "FAIL  pkg/assert 0.01s\nok  pkg/require 0.02s [no tests to run]" }
        if (stage === "green" && scenario === "missed Go fix") return { status: 0, stdout: "ok  pkg/assert 0.01s\nok  pkg/require 0.02s [no tests to run]" }
        if (stage === "red" && scenario !== "already passing") {
          if (scenario === "build failure") return { status: 1, stdout: "FAIL  pkg/assert [build failed]" }
          if (scenario === "missed Go fix") {
            // go test prints a standalone FAIL before the failing package summary.
            return { status: 1, stdout: "--- FAIL: TestOrder\n    order_test.go:42: first assertion: regression failed\nFAIL\r\nFAIL\tpkg/require\t0.02s\r\nFAIL" }
          }
          if (scenario === "test modified by regression") await writeFile(join(cwd, "index.test-d.ts"), "")
          if (scenario === "command missing") return { status: 127, stderr: "test: not found" }
          return { status: 1, stdout: "first assertion\n" + "x".repeat(5000) + "trace noise" + "x".repeat(5000), stderr: "regression failed" }
        }
        if (stage === "green" && scenario === "mutated by verify") await writeFile(join(cwd, "index.test-d.ts"), "")
        return { status: 0 }
      },
      sessionInspector: async () => { stages.push("local"); return { ok: true } },
      remoteQualityInspector: async () => { stages.push("remote"); return { ok: true } },
    })
    const record = loadState(stateFile).tasks[tasks[0].id]
    assert.deepEqual(stages, expected, scenario + ": " + record.error)
    if (scenario.startsWith("missed Go")) assert.match(record.error, /no Go tests.*require/)
    assert.equal(result.done, scenario === "ok" ? 1 : 0)
    if (scenario === "ok") {
      assert.equal(record.baselineExitCode, 0)
      assert.equal(record.regressionExitCode, 1)
      assert.equal(record.verifyExitCode, 0)
      assert.match(record.gitDiffStat, /index.test-d.ts/)
    }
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

test("首轮重试缺少会话 ID 时不续接失败的旧会话", async () => {
  const dir = await mkdtemp(join(tmpdir(), "task-runner-retry-"))
  try {
    const stateFile = join(dir, "state.json")
    const { tasks } = parseManifest({ tasks: [{ id: "audit", cwd: dir, prompt: "审查", followUpPrompt: "复核" }] })
    const options = { tasks, stateFile, apply: true, diffReader: () => "" }
    await runTasks({
      ...options,
      execRunner: async () => ({ timedOut: true, stdout: "session id: 01a2c0d0-6666-7b50-bc49-7a5d9227f823", stderr: "" }),
    })
    const retried = await runTasks({
      ...options,
      retryFailed: true,
      execRunner: async () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(retried.failed, 1)
    const record = loadState(stateFile).tasks.audit
    assert.equal(record.sessionId, null)
    assert.match(record.error, /no Codex session id/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("会话质量门失败时任务标记失败并保留可审计指标", async () => {
  const dir = await mkdtemp(join(tmpdir(), "task-runner-quality-gate-"))
  const repo = join(dir, "repo")
  const reportFile = join(dir, "report.md")
  try {
    await mkdir(repo, { recursive: true })
    const { tasks } = parseManifest({
      tasks: [{ id: "quality-task", cwd: repo, prompt: "审查仓库", followUpPrompt: "复核结论" }],
    })
    const res = await runTasks({
      tasks,
      reportFile,
      apply: true,
      execRunner: async () => ({
        status: 0,
        stdout: "session id: 01a2c0d0-6666-7b50-bc49-7a5d9227f823\n",
        stderr: "",
      }),
      diffReader: () => "",
      sessionInspector: async () => ({
        ok: false,
        userTurns: 1,
        meaningfulUserTurns: 1,
        assistantTurns: 1,
        toolCalls: 0,
        status: "complete",
        reasons: ["follow-up missing: userTurns=1"],
      }),
      maxQualityContinuations: 0,
    })
    assert.equal(res.done, 0)
    assert.equal(res.failed, 1)
    const report = await readFile(reportFile, "utf8")
    assert.match(report, /Session quality: FAIL/)
    assert.match(report, /follow-up missing/)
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
    await writeFile(join(rustRepo, "package.json"), "{}")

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
    assert.deepEqual(repos.map((repo) => repo.name), ["web-app"])
    const oldManifest = parseManifest({ tasks: [{ id: "existing", cwd: rustRepo, prompt: "审查" }] })
    const preview = await runTasks({ tasks: oldManifest.tasks })
    assert.equal(preview.wouldRun.length, 0)
    assert.match(preview.skipped[0].reason, /Rust/)

    const auditTasks = buildPresetTasks(repos, { preset: "audit" })
    assert.equal(auditTasks.length, 1)
    assert.equal(auditTasks[0].sandbox, "workspace-write")
    assert.equal(auditTasks[0].verifyCmd, null)
    assert.match(auditTasks[0].prompt, /终端初始化失败.*只读文件工具/)
    assert.ok(auditTasks[0].followUpPrompt)

    const testTasks = buildPresetTasks(repos, { preset: "tests" })
    assert.equal(testTasks[0].id, "web-app-tests")
    assert.equal(testTasks[0].verifyCmd, "pnpm test")

    const hygieneTasks = buildPresetTasks(repos, { preset: "hygiene" })
    assert.equal(hygieneTasks[0].id, "web-app-hygiene")
    assert.ok(hygieneTasks[0].prompt.includes("web-app"))

    const engineeringTasks = buildPresetTasks(repos, { preset: "engineering" })
    assert.equal(engineeringTasks[0].id, "web-app-engineering")
    assert.equal(engineeringTasks[0].verifyCmd, "pnpm test")
    assert.equal(engineeringTasks[0].requireDiff, true)
    assert.match(engineeringTasks[0].prompt, /回归测试.*pnpm test/)
    assert.match(engineeringTasks[0].followUpPrompt, /修复/)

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

test("GitHub 关键词查询构造、仓库筛选、去重与关键词轮转排序", async () => {
  assert.ok(GITHUB_KEYWORD_PRESETS.general.includes("cli"))
  const query = buildGithubSearchQuery("cli", {
    minStars: 500,
    updatedWithinDays: 30,
    language: "TypeScript",
    maxSizeKb: 20000,
    now: new Date("2026-12-29T00:00:00.000Z"),
  })
  assert.match(query, /topic:cli/)
  assert.match(query, /is:public/)
  assert.match(query, /archived:false/)
  assert.match(query, /fork:false/)
  assert.match(query, /mirror:false/)
  assert.match(query, /template:false/)
  assert.match(query, /stars:>=500/)
  assert.match(query, /language:TypeScript/)
  assert.match(buildGithubSearchQuery("cli"), /-language:Rust/)
  assert.throws(() => buildGithubSearchQuery("cli", { language: " Rust " }), /Rust projects are excluded/)
  assert.match(query, /size:<20000/)
  assert.match(query, /pushed:>=2026-11-29/)

  const calls = []
  const good = (fullName, overrides = {}) => ({
    full_name: fullName,
    name: fullName.split("/")[1],
    html_url: `https://github.com/${fullName}`,
    clone_url: `https://github.com/${fullName}.git`,
    default_branch: "main",
    description: "fixture",
    stargazers_count: 1200,
    language: "Go",
    size: 1000,
    pushed_at: "2026-12-20T00:00:00Z",
    archived: false,
    fork: false,
    mirror_url: null,
    is_template: false,
    private: false,
    license: { spdx_id: "MIT" },
    ...overrides,
  })
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    const q = new URL(url).searchParams.get("q")
    const items = q.includes("topic:cli")
      ? [
          good("cli/fast-parser", { language: "rUsT" }),
          good("cli/alpha"),
          good("cli/archived", { archived: true }),
          good("cli/fork", { fork: true }),
          good("cli/mirror", { mirror_url: "https://example.test/mirror.git" }),
          good("cli/no-license", { license: null }),
          good("cli/no-language", { language: null }),
        ]
      : [
          good("cli/alpha"),
          good("sdk/beta", { stargazers_count: 900 }),
          good("sdk/excluded", { full_name: "sdk/excluded" }),
        ]
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ items }),
    }
  }
  const repos = await searchGithubRepos({
    keywords: ["cli", "sdk"],
    limit: 2,
    perKeyword: 5,
    minStars: 500,
    updatedWithinDays: 365,
    maxSizeKb: 20000,
    exclude: ["excluded"],
    token: "test-token",
    fetchImpl,
    now: new Date("2026-12-29T00:00:00.000Z"),
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].init.headers.Authorization, "Bearer test-token")
  assert.match(calls[0].init.headers["User-Agent"], /codex-task-runner/)
  assert.deepEqual(repos.map((repo) => repo.fullName), ["cli/alpha", "sdk/beta"])
  assert.equal(repos[0].license, "MIT")
  assert.equal(repos[0].keyword, "cli")
  assert.equal(calls[0].url.includes("page=1"), true)
  assert.equal(calls[0].url.includes("per_page=100"), true)
})

test("GitHub 搜索支持多页拉取并在达到 perKeyword 后停止", async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(new URL(url))
    const parsed = new URL(url)
    const page = Number(parsed.searchParams.get("page") || 1)
    const perPage = Number(parsed.searchParams.get("per_page") || 30)
    const prefix = page === 1 ? "page1" : "page2"
    const items = Array.from({ length: perPage }, (_, index) => ({
      full_name: `org/${prefix}-${index}`,
      name: `${prefix}-${index}`,
      html_url: `https://github.com/org/${prefix}-${index}`,
      default_branch: "main",
      description: "fixture",
      stargazers_count: 1000,
      language: "Go",
      size: 100,
      pushed_at: "2026-12-20T00:00:00Z",
      archived: false,
      fork: false,
      mirror_url: null,
      is_template: false,
      private: false,
      license: { spdx_id: "MIT" },
    }))
    return {
      ok: true,
      status: 200,
      json: async () => ({ items }),
    }
  }
  const repos = await searchGithubRepos({
    keywords: ["cli"],
    limit: 120,
    perKeyword: 120,
    minStars: 1,
    updatedWithinDays: 365,
    maxSizeKb: 10000,
    token: "test-token",
    fetchImpl,
    now: new Date("2026-12-29T00:00:00.000Z"),
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].searchParams.get("page"), "1")
  assert.equal(calls[1].searchParams.get("page"), "2")
  assert.equal(calls[0].searchParams.get("per_page"), "100")
  assert.equal(calls[1].searchParams.get("per_page"), "100")
  assert.equal(repos.length, 120)
  assert.equal(repos[0].fullName, "org/page1-0")
  assert.equal(repos.at(-1).fullName, "org/page2-19")
})

test("GitHub 搜索使用传入 env 中的 token，curl 请求不把 Authorization 放进命令行", async () => {
  const headersSeen = []
  const fixture = {
    full_name: "acme/env-token",
    name: "env-token",
    html_url: "https://github.com/acme/env-token",
    default_branch: "main",
    description: "fixture",
    stargazers_count: 1000,
    language: "Go",
    size: 100,
    pushed_at: "2026-12-20T00:00:00Z",
    archived: false,
    fork: false,
    mirror_url: null,
    is_template: false,
    private: false,
    license: { spdx_id: "MIT" },
  }
  const found = await searchGithubRepos({
    keywords: ["cli"],
    limit: 1,
    perKeyword: 5,
    minStars: 1,
    updatedWithinDays: 365,
    maxSizeKb: 10000,
    fetchImpl: async (_url, init) => {
      headersSeen.push(init.headers)
      return { ok: true, status: 200, json: async () => ({ items: [fixture] }) }
    },
    env: { GITHUB_TOKEN: "env-token", PATH: process.env.PATH },
    now: new Date("2026-12-29T00:00:00.000Z"),
  })
  assert.equal(found.length, 1)
  assert.equal(headersSeen[0].Authorization, "Bearer env-token")

  const request = buildGithubCurlRequest("https://api.github.com/search/repositories?q=cli", {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer super-secret-token",
      "User-Agent": "codex-task-runner",
    },
    proxy: {
      httpProxy: "http://127.0.0.1:8080",
      httpsProxy: "http://127.0.0.1:8443",
      noProxy: "localhost,127.0.0.1",
    },
    timeoutMs: 1_500,
  })
  assert.equal(request.args.includes("http://127.0.0.1:8443"), true)
  assert.equal(request.args.join(" ").includes("super-secret-token"), false)
  assert.equal(request.args.includes("-A"), true)
  assert.equal(request.args.includes("codex-task-runner"), true)
  assert.match(request.stdin, /Authorization: Bearer super-secret-token/)
  assert.match(request.args.join(" "), /Accept: application\/vnd\.github\+json/)
})

test("GitHub 仓库浅克隆、技术栈探测、commit 记录与失败跳过", async () => {
  const root = await mkdtemp(join(tmpdir(), "task-runner-github-"))
  const workDir = join(root, "repos")
  try {
    const calls = []
    const runner = async (_bin, args) => {
      calls.push(args)
      if (args[0] === "clone") {
        const target = args.at(-1)
        await mkdir(target, { recursive: true })
        await mkdir(join(target, ".git"), { recursive: true })
        await writeFile(join(target, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node --test" } }))
        if (target.endsWith("--mixed")) await writeFile(join(target, "Cargo.toml"), "[workspace]")
        return { status: 0, stdout: "", stderr: "" }
      }
      if (args.includes("rev-parse")) return { status: 0, stdout: "abc1234\n", stderr: "" }
      throw new Error(`unexpected git args: ${args.join(" ")}`)
    }
    const repos = [
      { fullName: "acme/demo", repoUrl: "https://github.com/acme/demo.git", keyword: "cli", stars: 1200 },
      { fullName: "acme/broken", repoUrl: "https://github.com/acme/broken.git", keyword: "sdk", stars: 900 },
    ]
    const failingRunner = async (bin, args, opts) => {
      if (args[0] === "clone" && args.at(-1).includes("broken")) {
        return { status: 1, stdout: "", stderr: "fatal: clone failed" }
      }
      return runner(bin, args, opts)
    }
    const result = await cloneGithubRepos(repos, { workDir, runner: failingRunner })
    assert.equal(result.repos.length, 1)
    assert.equal(result.skipped.length, 1)
    assert.match(result.skipped[0].reason, /clone failed/)
    assert.equal(result.repos[0].cwd, join(workDir, "acme--demo"))
    assert.equal(result.repos[0].stack, "node")
    assert.equal(result.repos[0].verifyCmd, "npm test")
    assert.equal(result.repos[0].commit, "abc1234")
    assert.ok(calls.some((args) => args[0] === "clone" && args.includes("--depth") && args.includes("1")))

    const candidates = ["mixed", "next", "extra"].map((name) => ({ fullName: "acme/" + name }))
    const filled = await cloneGithubRepos(candidates, { workDir, runner, limit: 1 })
    assert.deepEqual(filled.repos.map((repo) => repo.fullName), ["acme/next"])
    assert.match(filled.skipped[0].reason, /Rust/)
    assert.ok(!calls.some((args) => args.at(-1).endsWith("--extra")))

    // 已存在的克隆直接复用，不重复 clone。
    const reused = await cloneGithubRepos(result.repos, {
      workDir,
      runner: async (_bin, args) => {
        if (args.includes("remote")) return { status: 0, stdout: "https://github.com/acme/demo.git\n", stderr: "" }
        if (args.includes("status")) return { status: 0, stdout: "", stderr: "" }
        assert.ok(args.includes("rev-parse"))
        return { status: 0, stdout: "abc1234\n", stderr: "" }
      },
    })
    assert.equal(reused.repos.length, 1)
    assert.equal(reused.repos[0].commit, "abc1234")

    const dirty = await cloneGithubRepos(result.repos, {
      workDir,
      runner: async (_bin, args) => {
        if (args.includes("remote")) return { status: 0, stdout: "https://github.com/acme/demo.git\n", stderr: "" }
        if (args.includes("status")) return { status: 0, stdout: " M package.json\n", stderr: "" }
        throw new Error(`unexpected git args: ${args.join(" ")}`)
      },
    })
    assert.equal(dirty.repos.length, 0)
    assert.match(dirty.skipped[0].reason, /uncommitted changes/)

    const wrongOrigin = await cloneGithubRepos(result.repos, {
      workDir,
      runner: async (_bin, args) => {
        if (args.includes("remote")) return { status: 0, stdout: "https://github.com/other/repo.git\n", stderr: "" }
        throw new Error(`unexpected git args: ${args.join(" ")}`)
      },
    })
    assert.equal(wrongOrigin.repos.length, 0)
    assert.match(wrongOrigin.skipped[0].reason, /origin mismatch/)

    const gatedTasks = buildPresetTasks(result.repos, { preset: "tests", allowRepoVerify: false })
    assert.equal(gatedTasks[0].verifyCmd, null)
    const trustedTasks = buildPresetTasks(result.repos, { preset: "tests" })
    assert.equal(trustedTasks[0].verifyCmd, "npm test")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("inspectTaskSession 校验单任务会话轮次、工具配对与完整收尾", async () => {
  const home = await mkdtemp(join(tmpdir(), "task-runner-quality-"))
  const sessionId = "01a2c0d0-4444-7b50-bc49-7a5d9227f823"
  const dir = join(home, "sessions", "2026", "12", "29")
  try {
    await mkdir(dir, { recursive: true })
    const rows = [
      { timestamp: "2026-12-29T10:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: sessionId, thread_source: "user" } },
      { timestamp: "2026-12-29T10:00:01.000Z", ordinal: 1, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "审查当前仓库的错误处理路径" }] } },
      { timestamp: "2026-12-29T10:00:02.000Z", ordinal: 2, type: "event_msg", payload: { type: "task_started" } },
      { timestamp: "2026-12-29T10:00:03.000Z", ordinal: 3, type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" } },
      { timestamp: "2026-12-29T10:00:04.000Z", ordinal: 4, type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "ok" } },
      ...Array.from({ length: 15 }, (_, i) => ({
        timestamp: `2026-12-29T10:00:${String(5 + i).padStart(2, "0")}.000Z`,
        ordinal: 5 + i,
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `第 ${i + 1} 轮源码审查结论。` }] },
      })),
      { timestamp: "2026-12-29T10:00:21.000Z", ordinal: 20, type: "event_msg", payload: { type: "task_complete" } },
      { timestamp: "2026-12-29T10:00:07.000Z", ordinal: 7, type: "event_msg", payload: { type: "task_started" } },
      { timestamp: "2026-12-29T10:00:22.000Z", ordinal: 21, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "复核改动并给出回归风险" }] } },
      { timestamp: "2026-12-29T10:00:23.000Z", ordinal: 22, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "复核完成。" }] } },
      { timestamp: "2026-12-29T10:00:24.000Z", ordinal: 23, type: "event_msg", payload: { type: "task_complete" } },
    ]
    const file = join(dir, `rollout-2026-12-29T10-00-00-${sessionId}.jsonl`)
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    const quality = inspectTaskSession(sessionId, { codexHome: home, expectFollowUp: true, minToolCalls: 1 })
    assert.equal(quality.ok, true, quality.reasons.join("; "))
    assert.equal(quality.userTurns, 2)
    assert.equal(quality.meaningfulUserTurns, 2)
    assert.equal(quality.assistantTurns, 16)
    assert.equal(quality.toolCalls, 1)
    assert.equal(quality.status, "complete")
    assert.equal(quality.finishedAt, "2026-12-29T10:00:24.000Z")

    delete rows.at(-1).timestamp
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    const untimed = inspectTaskSession(sessionId, { codexHome: home, expectFollowUp: true, minToolCalls: 1 })
    assert.equal(untimed.status, "complete")
    assert.equal(untimed.finishedAt, "", "末段缺少 task_complete 时间时不能沿用首段时间")

    const missing = inspectTaskSession("01a2c0d0-5555-7b50-bc49-7a5d9227f823", { codexHome: home })
    assert.equal(missing.ok, false)
    assert.ok(missing.reasons.some((reason) => /not found/.test(reason)))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("质量门默认要求 15 个助手消息，14 个失败且不提供降低门槛的严格模式", async () => {
  const home = await mkdtemp(join(tmpdir(), "task-runner-15-"))
  const sessionId = "01a2c0d0-7777-7b50-bc49-7a5d9227f823"
  const dir = join(home, "sessions", "2026", "12", "29")
  try {
    await mkdir(dir, { recursive: true })
    const rows = [
      { timestamp: "2026-12-29T10:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: sessionId, thread_source: "user" } },
      { timestamp: "2026-12-29T10:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started" } },
      { timestamp: "2026-12-29T10:00:02.000Z", ordinal: 2, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "审查源码" }] } },
      { timestamp: "2026-12-29T10:00:03.000Z", ordinal: 3, type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" } },
      { timestamp: "2026-12-29T10:00:04.000Z", ordinal: 4, type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "ok" } },
      ...Array.from({ length: 14 }, (_, i) => ({
        timestamp: `2026-12-29T10:00:${String(5 + i).padStart(2, "0")}.000Z`,
        ordinal: 5 + i,
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `结论 ${i + 1}` }] },
      })),
      { timestamp: "2026-12-29T10:00:20.000Z", ordinal: 19, type: "event_msg", payload: { type: "task_complete" } },
    ]
    const file = join(dir, `rollout-2026-12-29T10-00-00-${sessionId}.jsonl`)
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    const quality = inspectTaskSession(sessionId, { codexHome: home })
    assert.equal(quality.ok, false)
    assert.match(quality.reasons.join("; "), /assistant turns=14 < 15/)
    assert.equal(inspectTaskSession(sessionId, { codexHome: home, minAssistants: 1 }).ok, false)
    rows.splice(rows.length - 1, 0, {
      timestamp: "2026-12-29T10:00:19.000Z",
      ordinal: 19,
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "结论 15" }] },
    })
    rows[rows.length - 1].ordinal = 20
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    const boundary = inspectTaskSession(sessionId, { codexHome: home })
    assert.equal(boundary.ok, true, boundary.reasons.join("; "))
    assert.equal(boundary.assistantTurns, 15)
    assert.equal(parseCliArgs(["--github-search"]).githubMinAssistants, 15)
    assert.equal(parseCliArgs(["--github-search"]).githubStrictPirten, undefined)
    assert.throws(() => parseCliArgs(["--github-min-assistants", "14"]), /at least 15/)
    assert.throws(
      () => parseCliArgs(["--github-min-assistants", "20", "--github-max-assistants", "19"]),
      /greater than or equal/,
    )
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("质量续审提示包含独立检查目标且质量门可在 15 轮前自动补审", async () => {
  const prompt = buildQualityContinuationPrompt(1)
  assert.match(prompt, /第 2 项|独立|源码|路径/)
  assert.match(prompt, /只读|不要修改/)
  const staged = buildQualityContinuationPrompt(0, 7)
  assert.match(staged, /连续完成 6 个互不重复/)
  assert.match(staged, /共新增 7 条助手消息/)
  assert.match(staged, /同一条调用链/)
  assert.match(staged, /边界值和相邻值/)
  assert.doesNotMatch(staged, /配置与兼容性|依赖与构建约束/)
  const toolPrompt = buildQualityContinuationPrompt(0, 1)
  assert.match(toolPrompt, /调用.*只读工具/)
  assert.doesNotMatch(toolPrompt, /不要调用工具/)
  assert.match(toolPrompt, /尚未核对/)

  const dir = await mkdtemp(join(tmpdir(), "task-runner-continue-"))
  const repo = join(dir, "repo")
  try {
    await mkdir(repo, { recursive: true })
    const sid = "01a2c0d0-8888-7b50-bc49-7a5d9227f823"
    const { tasks } = parseManifest({ tasks: [{ id: "continue-task", cwd: repo, prompt: "审查" }] })
    const inspections = []
    const calls = []
    const res = await runTasks({
      tasks,
      apply: true,
      maxQualityContinuations: 15,
      qualityTimeBudgetMs: 20_000,
      execRunner: async (_bin, args) => {
        calls.push(args)
        return { status: 0, stdout: `session id: ${sid}\n`, stderr: "" }
      },
      diffReader: () => "",
      sessionInspector: async () => {
        const assistantTurns = Math.min(15, inspections.length + 2)
        inspections.push(assistantTurns)
        return {
          ok: assistantTurns >= 15,
          userTurns: 2,
          meaningfulUserTurns: 2,
          assistantTurns,
          toolCalls: 1,
          status: "complete",
          reasons: assistantTurns >= 15 ? [] : [`assistant turns=${assistantTurns} < 15`],
        }
      },
    })
    assert.equal(res.done, 1)
    assert.equal(calls.length, 14)
    assert.ok(calls.slice(1).every((args) => args[0] === "exec" && args[1] === "resume" && args[2] === sid))
    assert.equal(inspections.at(-1), 15)
    assert.ok(calls[1].at(-1).includes("[task-runner 续审 1]"))

    const toolCalls = []
    let toolInspections = 0
    const toolShortfall = await runTasks({
      tasks: parseManifest({ tasks: [{ id: "tool-shortfall", cwd: repo, prompt: "审查" }] }).tasks,
      apply: true,
      maxQualityContinuations: 2,
      qualityTimeBudgetMs: 20_000,
      execRunner: async (_bin, args) => {
        toolCalls.push(args)
        return { status: 0, stdout: `session id: ${sid}\n`, stderr: "" }
      },
      diffReader: () => "",
      sessionInspector: async () => {
        toolInspections++
        const fixed = toolInspections > 1
        return {
          ok: fixed,
          userTurns: 2,
          meaningfulUserTurns: 2,
          assistantTurns: 15,
          toolCalls: fixed ? 1 : 0,
          status: "complete",
          reasons: fixed ? [] : ["tool calls=0 < 1"],
        }
      },
    })
    assert.equal(toolShortfall.done, 1)
    assert.equal(toolCalls.length, 2)
    assert.match(toolCalls[1].at(-1), /调用.*只读工具/)

    const backoffDir = await mkdtemp(join(tmpdir(), "task-runner-backoff-deadline-"))
    const backoffRepo = join(backoffDir, "repo")
    await mkdir(backoffRepo, { recursive: true })
    let backoffAttempts = 0
    const backoffStarted = Date.now()
    const backoffResult = await runTasks({
      tasks: parseManifest({ tasks: [{ id: "backoff-task", cwd: backoffRepo, prompt: "审查" }] }).tasks,
      apply: true,
      cooldownMs: 50,
      maxRetries: 5,
      qualityTimeBudgetMs: 160,
      execRunner: async () => {
        backoffAttempts++
        return { status: 1, stdout: "", stderr: "429 Too Many Requests" }
      },
      diffReader: () => "",
      sessionInspector: async () => ({
        ok: true,
        userTurns: 1,
        meaningfulUserTurns: 1,
        assistantTurns: 15,
        toolCalls: 1,
        status: "complete",
        reasons: [],
      }),
    })
    assert.equal(backoffResult.failed, 1)
    assert.ok(backoffAttempts <= 3)
    assert.ok(Date.now() - backoffStarted < 600)
    await rm(backoffDir, { recursive: true, force: true })

    const retryDir = await mkdtemp(join(tmpdir(), "task-runner-retry-quality-"))
    const retryRepo = join(retryDir, "repo")
    await mkdir(retryRepo, { recursive: true })
    const retryStateFile = join(retryDir, "state.json")
    await writeFile(retryStateFile, JSON.stringify({
      version: 1,
      tasks: {
        "retry-task": {
          status: "failed",
          stage: "followup_done",
          sessionId: sid,
          qualityContinuations: [{ index: 1, prompt: "旧记录", durationMs: 10, status: 0 }],
        },
      },
    }))
    const retried = await runTasks({
      tasks: parseManifest({
        tasks: [{ id: "retry-task", cwd: retryRepo, prompt: "审查", followUpPrompt: "复核" }],
      }).tasks,
      stateFile: retryStateFile,
      apply: true,
      retryFailed: true,
      execRunner: async () => { throw new Error("should not execute") },
      diffReader: () => "",
      sessionInspector: async () => ({
        ok: true,
        userTurns: 2,
        meaningfulUserTurns: 2,
        assistantTurns: 15,
        toolCalls: 1,
        status: "complete",
        reasons: [],
      }),
    })
    assert.equal(retried.done, 1)
    assert.deepEqual(loadState(retryStateFile).tasks["retry-task"].qualityContinuations, [])
    await rm(retryDir, { recursive: true, force: true })

    const verifyDir = await mkdtemp(join(tmpdir(), "task-runner-continue-verify-"))
    const verifyRepo = join(verifyDir, "repo")
    await mkdir(verifyRepo, { recursive: true })
    let verifyCount = 0
    const verified = await runTasks({
      tasks: parseManifest({
        tasks: [{ id: "verify-task", cwd: verifyRepo, prompt: "审查", verifyCmd: "node --test" }],
      }).tasks,
      apply: true,
      maxQualityContinuations: 15,
      qualityTimeBudgetMs: 20_000,
      execRunner: async () => ({ status: 0, stdout: `session id: ${sid}\n`, stderr: "" }),
      shellRunner: async () => {
        verifyCount++
        return { status: 0, stdout: "ok", stderr: "" }
      },
      diffReader: () => "",
      sessionInspector: async () => ({
        ok: true,
        userTurns: 1,
        meaningfulUserTurns: 1,
        assistantTurns: 15,
        toolCalls: 1,
        status: "complete",
        reasons: [],
      }),
    })
    assert.equal(verified.done, 1)
    assert.equal(verifyCount, 1)
    await rm(verifyDir, { recursive: true, force: true })

    const timeoutDir = await mkdtemp(join(tmpdir(), "task-runner-continue-timeout-"))
    const timeoutRepo = join(timeoutDir, "repo")
    await mkdir(timeoutRepo, { recursive: true })
    let timeoutCalls = 0
    const timeoutStateFile = join(timeoutDir, "state.json")
    const timedOut = await runTasks({
      tasks: parseManifest({ tasks: [{ id: "timeout-task", cwd: timeoutRepo, prompt: "审查" }] }).tasks,
      stateFile: timeoutStateFile,
      apply: true,
      maxQualityContinuations: 15,
      qualityTimeBudgetMs: 1_000,
      execRunner: async () => {
        timeoutCalls++
        await sleep(300)
        return { status: 0, stdout: `session id: ${sid}\n`, stderr: "" }
      },
      diffReader: () => "",
      sessionInspector: async () => ({
        ok: false,
        userTurns: 2,
        meaningfulUserTurns: 2,
        assistantTurns: 2,
        toolCalls: 1,
        status: "complete",
        reasons: ["assistant turns=2 < 15"],
      }),
    })
    assert.equal(timedOut.failed, 1)
    assert.ok(timeoutCalls >= 2 && timeoutCalls <= 6)
    assert.ok((loadState(timeoutStateFile).tasks["timeout-task"].qualityContinuations?.length || 0) >= 1)
    await rm(timeoutDir, { recursive: true, force: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("Pirten 以远程结算为准，本地结果只作诊断；远程不适用时按本地判定", async () => {
  const dir = await mkdtemp(join(tmpdir(), "task-runner-dual-quality-"))
  const repo = join(dir, "repo")
  try {
    await mkdir(repo, { recursive: true })
    const { tasks } = parseManifest({
      tasks: [{ id: "dual-pass", cwd: repo, prompt: "审查", followUpPrompt: "复核" }],
    })
    const localQuality = {
      ok: true,
      userTurns: 2,
      meaningfulUserTurns: 2,
      assistantTurns: 19,
      toolCalls: 18,
      status: "complete",
      finishedAt: "2026-12-29T13:20:41.826Z",
      reasons: [],
    }
    const remotePass = {
      ok: true,
      applicable: true,
      status: "pass",
      verdict: "pass",
      record: {
        verdict: "pass",
        userTurns: 4,
        assistantTurns: 19,
        recordedAt: "2026-12-29T13:20:42Z",
      },
      matchDeltaMs: 174,
      attempts: 1,
      reasons: [],
    }
    const stateFile = join(dir, "state.json")
    const reportFile = join(dir, "report.md")
    let remoteCalls = 0
    const passed = await runTasks({
      tasks,
      stateFile,
      reportFile,
      apply: true,
      execRunner: async () => ({
        status: 0,
        stdout: "session id: 01a2c0d0-9999-7b50-bc49-7a5d9227f823\n",
        stderr: "",
      }),
      diffReader: () => "",
      sessionInspector: async () => localQuality,
      remoteQualityInspector: async ({ sessionId, quality, task }) => {
        remoteCalls++
        assert.equal(sessionId, "01a2c0d0-9999-7b50-bc49-7a5d9227f823")
        assert.equal(quality.finishedAt, localQuality.finishedAt)
        assert.equal(task.id, "dual-pass")
        return remotePass
      },
    })
    assert.equal(passed.done, 1)
    assert.equal(passed.failed, 0)
    assert.equal(remoteCalls, 1)
    const saved = loadState(stateFile).tasks["dual-pass"]
    assert.equal(saved.status, "done")
    assert.equal(saved.remoteQuality.ok, true)
    assert.equal(saved.remoteQuality.record.verdict, "pass")
    const report = await readFile(reportFile, "utf8")
    assert.match(report, /Remote quality: PASS \(status=pass, verdict=pass, remoteUsers=4, remoteAssistants=19/)

    const failedState = join(dir, "failed-state.json")
    const failedReport = join(dir, "failed-report.md")
    const failed = await runTasks({
      tasks: parseManifest({
        tasks: [{ id: "dual-fail", cwd: repo, prompt: "审查" }],
      }).tasks,
      stateFile: failedState,
      reportFile: failedReport,
      apply: true,
      execRunner: async () => ({
        status: 0,
        stdout: "session id: 01a2c0d0-aaaa-7b50-bc49-7a5d9227f823\n",
        stderr: "",
      }),
      diffReader: () => "",
      sessionInspector: async () => localQuality,
      remoteQualityInspector: async () => ({
        ok: false,
        applicable: true,
        status: "fail",
        verdict: "fail",
        reasons: ["remote verdict=fail (助手回复不足)"],
      }),
    })
    assert.equal(failed.done, 0)
    assert.equal(failed.failed, 1)
    const failedSaved = loadState(failedState).tasks["dual-fail"]
    assert.equal(failedSaved.status, "failed")
    assert.equal(failedSaved.remoteQuality.ok, false)
    assert.match(failedSaved.error, /remote quality check failed: remote verdict=fail/)
    const failedText = await readFile(failedReport, "utf8")
    assert.match(failedText, /Remote quality: FAIL/)
    assert.match(failedText, /助手回复不足/)

    const shortSession = {
      ...localQuality, ok: false, finishedAt: new Date().toISOString(),
      assistantTurns: 9, reasons: ["assistant turns=9 < 15"],
    }
    const shortState = join(dir, "short.json")
    const shortReport = join(dir, "short.md")
    const shortTask = {
      tasks: parseManifest({
        tasks: [{ id: "short", cwd: repo, prompt: "审查", model: "pirten-longrun/gpt-6.3-astra" }],
      }).tasks,
      apply: true,
      execRunner: async () => ({
        status: 0,
        stdout: "session id: 01a2c0d0-bbbb-7b50-bc49-7a5d9227f823\n",
        stderr: "",
      }),
      diffReader: () => "",
      sessionInspector: async () => shortSession,
    }
    const accepted = await runTasks({
      ...shortTask, stateFile: shortState, reportFile: shortReport,
      remoteQualityInspector: async () => remotePass,
    })
    assert.equal(accepted.done, 1)
    const savedShort = loadState(shortState).tasks.short
    assert.equal(savedShort.quality.ok, false)
    assert.equal(savedShort.remoteQuality.verdict, "pass")
    assert.deepEqual(savedShort.qualityContinuations, [])
    const summary = await readFile(shortReport, "utf8")
    assert.match(summary, /Session quality: WARN/)
    assert.match(summary, /Remote quality: PASS/)
    assert.match(summary, /assistant turns=9 < 15/)
    assert.match(summary, /5m target: met/)

    const missing = await runTasks({
      ...shortTask,
      remoteQualityInspector: async () => ({ ok: false, applicable: true, status: "missing" }),
    })
    assert.equal(missing.failed, 1)
    const localOnly = await runTasks({
      ...shortTask,
      tasks: [{ ...shortTask.tasks[0], model: "openkodo/deepseek-v4.1-flash-1214" }],
      remoteQualityInspector: createRemoteQualityInspector(),
      maxQualityContinuations: 0,
    })
    assert.equal(localOnly.failed, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("远程质量检查器缓存登录态，仅对 Pirten 模型执行并跳过非 Pirten 模型", async () => {
  let resolveCalls = 0
  const checkCalls = []
  const inspector = createRemoteQualityInspector({
    resolveAuth: () => {
      resolveCalls++
      return { token: "token", source: "browser:Chrome/Default", expiresAt: "2026-12-30T09:55:14.000Z" }
    },
    check: async (options) => {
      checkCalls.push(options)
      return { ok: true, applicable: true, status: "pass", verdict: "pass", reasons: [] }
    },
  })
  const skipped = await inspector({
    sessionId: "sid-skip",
    task: { model: "openkodo/deepseek-v4.1-flash-1214" },
    quality: { finishedAt: "2026-12-29T13:36:58.419Z" },
  })
  assert.equal(skipped.ok, true)
  assert.equal(skipped.applicable, false)
  assert.equal(skipped.status, "skipped")
  assert.equal(resolveCalls, 0)

  const first = await inspector({
    sessionId: "sid-one",
    task: { model: "pirten-longrun/gpt-6.3-astra" },
    quality: { finishedAt: "2026-12-29T13:36:58.419Z" },
    deadlineMs: 123_456,
  })
  const second = await inspector({
    sessionId: "sid-two",
    task: { model: "pirten-longrun/gpt-6.3-astra" },
    quality: { finishedAt: "2026-12-29T13:40:00.000Z" },
    deadlineMs: 223_456,
  })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(resolveCalls, 1)
  assert.equal(checkCalls.length, 2)
  assert.equal(checkCalls[0].finishedAt, "2026-12-29T13:36:58.419Z")
  assert.equal(checkCalls[0].resolvedAuth.token, "token")
  assert.equal(checkCalls[0].deadlineMs, 123_456)

  const failedInspector = createRemoteQualityInspector({
    resolveAuth: () => { throw new Error("no Pirten auth_token found") },
    check: async () => { throw new Error("must not call check") },
  })
  const failed = await failedInspector({
    sessionId: "sid-fail",
    task: { model: "pirten-longrun/gpt-6.3-astra" },
    quality: { finishedAt: "2026-12-29T13:36:58.419Z" },
  })
  assert.equal(failed.ok, false)
  assert.match(failed.reasons.join("; "), /no Pirten auth_token found/)
})

test("远程质量检查器在令牌过期或鉴权失败后会重新读取登录态", async () => {
  let nowMs = 1_000_000
  let resolves = 0
  const seen = []
  const inspector = createRemoteQualityInspector({
    now: () => nowMs,
    resolveAuth: () => {
      resolves++
      return { token: `token-${resolves}`, source: "browser", exp: resolves === 1 ? 1_010 : 2_000 }
    },
    check: async ({ resolvedAuth }) => {
      seen.push(resolvedAuth.token)
      return { ok: true, applicable: true, status: "pass", verdict: "pass", reasons: [] }
    },
  })
  const entry = {
    sessionId: "sid-cache",
    task: { model: "pirten-longrun/gpt-6.3-astra" },
    quality: { finishedAt: "2026-12-29T13:36:58.419Z" },
  }
  await inspector(entry)
  await inspector(entry)
  assert.equal(resolves, 1)
  nowMs = 1_006_000
  await inspector(entry)
  assert.equal(resolves, 2)
  assert.deepEqual(seen, ["token-1", "token-1", "token-2"])

  let authResolves = 0
  const authSeen = []
  const authInspector = createRemoteQualityInspector({
    resolveAuth: () => {
      authResolves++
      return { token: `auth-${authResolves}`, source: "browser", exp: 2_000 }
    },
    check: async ({ resolvedAuth }) => {
      authSeen.push(resolvedAuth.token)
      return authResolves === 1
        ? { ok: false, applicable: true, status: "error", reasons: ["Pirten quality API authentication failed (HTTP 401)"] }
        : { ok: true, applicable: true, status: "pass", verdict: "pass", reasons: [] }
    },
  })
  await authInspector(entry)
  await authInspector(entry)
  assert.equal(authResolves, 2)
  assert.deepEqual(authSeen, ["auth-1", "auth-2"])
})

test("普通手动任务只在显式指定预算时收紧总时长", async () => {
  const dir = await mkdtemp(join(tmpdir(), "task-runner-manual-budget-"))
  const repo = join(dir, "repo")
  try {
    await mkdir(repo, { recursive: true })
    const tasks = parseManifest({
      tasks: [{ id: "manual", cwd: repo, prompt: "审查", timeoutMs: 600_000 }],
    }).tasks
    let seenTimeout = 0
    const result = await runTasks({
      tasks,
      apply: true,
      qualityTimeBudgetMs: null,
      execRunner: async (_bin, _args, options) => {
        seenTimeout = options.timeoutMs
        return { status: 0, stdout: "session id: 01a2c0d0-cccc-7b50-bc49-7a5d9227f823\n", stderr: "" }
      },
      sessionInspector: async () => ({
        ok: true,
        userTurns: 1,
        meaningfulUserTurns: 1,
        assistantTurns: 15,
        toolCalls: 1,
        status: "complete",
        finishedAt: "2026-12-29T13:36:58.419Z",
        reasons: [],
      }),
      diffReader: () => "",
    })
    assert.equal(seenTimeout, 600_000)
    assert.equal(result.done, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("Codex 首轮、追问或续审超时后记录未结束的会话，保留原始超时错误", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "task-runner-interrupted-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sessionId = "01a2c0d0-cccc-7b50-bc49-7a5d9227f823"
  for (const stage of ["turn1", "followUp", "quality continuation 1"]) {
    const stateFile = join(dir, stage + ".json")
    const reportFile = join(dir, stage + ".md")
    let calls = 0
    let remoteCalls = 0
    const result = await runTasks({
      tasks: parseManifest({ tasks: [{ id: "timeout", cwd: dir, prompt: "审查", timeoutMs: 300_000,
        model: stage === "quality continuation 1" ? "openkodo/deepseek-v4.1-flash-1214" : "pirten-longrun/gpt-6.3-astra",
        followUpPrompt: stage === "followUp" ? "核实结果" : null }] }).tasks,
      stateFile, reportFile, apply: true, maxQualityContinuations: 1,
      execRunner: async () => {
        const timedOut = ++calls === (stage === "turn1" ? 1 : 2)
        return { status: timedOut ? null : 0, timedOut, stdout: "session id: " + sessionId, stderr: "" }
      },
      sessionInspector: async id => {
        assert.equal(id, sessionId)
        if (stage === "quality continuation 1" && calls === 1) {
          return { ok: false, status: "complete", reasons: ["assistant turns=8 < 15"] }
        }
        return { ok: false, status: "open_tail", reasons: ["session status=open_tail"] }
      },
      remoteQualityInspector: async () => { remoteCalls++ },
      diffReader: () => "",
    })
    const record = loadState(stateFile).tasks.timeout
    assert.equal(result.failed, 1)
    assert.equal(record.error, stage + " timed out after 300s")
    assert.equal(record.quality?.status, "open_tail")
    assert.match(await readFile(reportFile, "utf8"), /session status=open_tail/)
    assert.equal(remoteCalls, 0)
    assert.equal(calls, stage === "turn1" ? 1 : 2)
  }
})

test("验收只用剩余预算，预算耗尽不启动命令或误报完成", async (context) => {
  let now = Date.now()
  context.mock.method(Date, "now", () => now)
  const timeouts = []
  const run = elapsed => runTasks({
    tasks: parseManifest({ tasks: [{ id: "verify", cwd: process.cwd(), prompt: "审查", verifyCmd: "test" }] }).tasks,
    apply: true,
    qualityTimeBudgetMs: 1_000,
    execRunner: async () => {
      now += elapsed
      return { status: 0, stdout: "", stderr: "" }
    },
    shellRunner: async (_, options) => {
      timeouts.push(options.timeoutMs)
      return { status: 0 }
    },
    sessionInspector: async () => {
      now += 50
      return { ok: true }
    },
    diffReader: () => "",
  })
  assert.equal((await run(900)).done, 1)
  assert.equal((await run(980)).failed, 1)
  assert.equal((await run(1_000)).failed, 1)
  assert.deepEqual(timeouts, [100, 20])
})

test("空取证只看收尾消息，正常审查用语与中途说明不会误判", async () => {
  const home = await mkdtemp(join(tmpdir(), "task-runner-evidence-"))
  const dir = join(home, "sessions", "2026", "12", "29")
  try {
    await mkdir(dir, { recursive: true })
    const writeSession = async (sid, finalText) => {
      const rows = [
        { timestamp: "2026-12-29T10:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: sid, thread_source: "user" } },
        { timestamp: "2026-12-29T10:00:01.000Z", ordinal: 1, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "审查当前仓库错误处理" }] } },
        { timestamp: "2026-12-29T10:00:02.000Z", ordinal: 2, type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" } },
        { timestamp: "2026-12-29T10:00:03.000Z", ordinal: 3, type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "exec_command failed: orchestrator_helper_exit_nonzero" } },
        { timestamp: "2026-12-29T10:00:04.000Z", ordinal: 4, type: "response_item", payload: { type: "function_call", call_id: "c2", name: "exec_command", arguments: "{}" } },
        { timestamp: "2026-12-29T10:00:05.000Z", ordinal: 5, type: "response_item", payload: { type: "function_call_output", call_id: "c2", output: "Chunk ID: 1\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nError: test log line\n" } },
        { timestamp: "2026-12-29T10:00:06.000Z", ordinal: 6, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "中间说明：未读取其他文件，无法确认所有假设。" }] } },
        ...Array.from({ length: 13 }, (_, index) => ({
          timestamp: `2026-12-29T10:00:${String(7 + index).padStart(2, "0")}.000Z`,
          ordinal: 7 + index,
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `检查结论 ${index + 1}` }] },
        })),
        { timestamp: "2026-12-29T10:00:20.000Z", ordinal: 20, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: finalText }] } },
        { timestamp: "2026-12-29T10:00:21.000Z", ordinal: 21, type: "event_msg", payload: { type: "task_complete", last_agent_message: finalText } },
      ]
      const file = join(dir, `rollout-2026-12-29T10-00-00-${sid}.jsonl`)
      await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    }
    const goodId = "01a2c0d0-dddd-7b50-bc49-7a5d9227f823"
    await writeSession(goodId, "审查完成：保留一个已证实的边界问题，其余无法确认项不声称缺陷。")
    const good = inspectTaskSession(goodId, { codexHome: home })
    assert.equal(good.ok, true, good.reasons.join("; "))
    assert.equal(good.failedShellCalls, 1)
    assert.equal(good.successfulShellCalls, 1)

    const badId = "01a2c0d0-eeee-7b50-bc49-7a5d9227f823"
    await writeSession(badId, "受工具环境限制，源码未被核验，无法完成源码审查。")
    const bad = inspectTaskSession(badId, { codexHome: home })
    assert.equal(bad.ok, false)
    assert.ok(bad.reasons.includes("assistant reported insufficient evidence"))

    await writeSession(badId, "仅查看配置及短测试，未读取核心实现，无法据此确认具体缺陷或触发条件。")
    assert.ok(inspectTaskSession(badId, { codexHome: home }).reasons.includes("assistant reported insufficient evidence"))
    await writeSession(goodId, "首轮未读取核心实现，本轮已核对 src/main.go:36 和调用方，提前返回时不会重复关闭。")
    assert.equal(inspectTaskSession(goodId, { codexHome: home }).ok, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("shell 全被拦截或仍在运行时质量门判失败", async () => {
  const home = await mkdtemp(join(tmpdir(), "task-runner-shell-gate-"))
  const dir = join(home, "sessions", "2026", "12", "29")
  const sid = "01a2c0d0-ffff-7b50-bc49-7a5d9227f823"
  try {
    await mkdir(dir, { recursive: true })
    const file = join(dir, `rollout-2026-12-29T10-00-00-${sid}.jsonl`)
    const rows = (outputText) => [
      { timestamp: "2026-12-29T10:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: sid, thread_source: "user" } },
      { timestamp: "2026-12-29T10:00:01.000Z", ordinal: 1, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "审查当前仓库" }] } },
      { timestamp: "2026-12-29T10:00:02.000Z", ordinal: 2, type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" } },
      { timestamp: "2026-12-29T10:00:03.000Z", ordinal: 3, type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: outputText } },
      ...Array.from({ length: 15 }, (_, index) => ({
        timestamp: `2026-12-29T10:00:${String(4 + index).padStart(2, "0")}.000Z`,
        ordinal: 4 + index,
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `检查结论 ${index + 1}` }] },
      })),
      { timestamp: "2026-12-29T10:00:20.000Z", ordinal: 19, type: "event_msg", payload: { type: "task_complete" } },
    ]
    await writeFile(file, rows("Command blocked by PreToolUse hook: denied").map((row) => JSON.stringify(row)).join("\n") + "\n")
    const blocked = inspectTaskSession(sid, { codexHome: home })
    assert.equal(blocked.ok, false)
    assert.match(blocked.reasons.join("; "), /shell unavailable: failed=1/)

    await writeFile(file, rows("Process running with session ID 12345").map((row) => JSON.stringify(row)).join("\n") + "\n")
    const running = inspectTaskSession(sid, { codexHome: home })
    assert.equal(running.ok, false)
    assert.equal(running.pendingShellCalls, 1)
    assert.match(running.reasons.join("; "), /shell unavailable: failed=0, pending=1/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("CLI 支持 GitHub 发现与默认开启会话质量校验", () => {
  const cli = parseCliArgs([
    "--github-search",
    "--github-keywords", "cli,sdk",
    "--github-keyword-preset", "systems",
    "--github-min-stars", "100",
    "--github-updated-days", "30",
    "--github-language", "Go",
    "--github-max-size-kb", "5000",
    "--github-workdir", "repos",
    "--github-per-keyword", "3",
    "--no-verify-session",
    "--min-session-tool-calls", "2",
    "--remote-quality-timeout-ms", "1234",
    "--auth-token-file", "token.txt",
  ])
  assert.equal(cli.githubSearch, true)
  assert.deepEqual(cli.githubKeywords, ["cli", "sdk"])
  assert.equal(cli.githubKeywordPreset, "systems")
  assert.equal(cli.githubMinStars, 100)
  assert.equal(cli.githubUpdatedDays, 30)
  assert.equal(cli.githubLanguage, "Go")
  assert.equal(cli.githubMaxSizeKb, 5000)
  assert.equal(cli.githubWorkdir, "repos")
  assert.equal(cli.githubPerKeyword, 3)
  assert.equal(cli.verifySession, false)
  assert.equal(cli.minSessionToolCalls, 2)
  assert.equal(cli.remoteQualityTimeoutMs, 1234)
  assert.equal(cli.authTokenFile, "token.txt")
  assert.equal(parseCliArgs([]).remoteQualityTimeoutMs, 60_000)
  assert.equal(parseCliArgs([]).githubQualityTimeBudgetMs, null)
  assert.equal(parseCliArgs(["--github-search"]).timeoutMs, 480_000)
  assert.equal(parseCliArgs(["--github-search", "--github-quality-time-budget-ms", "600000"]).timeoutMs, 600_000)
  assert.equal(parseCliArgs(["--github-search", "--timeout-ms", "60000"]).timeoutMs, 60_000)
  assert.equal(parseCliArgs(["--github-search"]).allowGithubVerify, false)
  assert.equal(parseCliArgs(["--github-search", "--allow-github-verify-cmd"]).allowGithubVerify, true)
  assert.equal(parseCliArgs(["--github-quality-time-budget-ms", "5000"]).githubQualityTimeBudgetMs, 5000)
  assert.throws(() => parseCliArgs(["--remote-quality-timeout-ms", "-1"]), /non-negative integer/)
  assert.throws(() => parseCliArgs(["--github-quality-time-budget-ms", "999"]), /at least 1000/)
})
