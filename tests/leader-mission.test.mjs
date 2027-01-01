import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import {
  addMissionMemory,
  bootstrapWorktreeEnvironment,
  buildUnattendedMissionPrompt,
  checkBranchMergeReadiness,
  completeMissionTask,
  detectRepoToolchain,
  dispatchMissionWorkers,
  enqueueMissionTasks,
  evaluateTaskScheduling,
  evaluateWorkerReuse,
  executeSingleMissionWorkerTurn,
  extractVerifyDiagnostics,
  initMission,
  inspectMission,
  listMissionMemory,
  loadWorkerState,
  resumeMission,
  saveWorkerState,
  scopesOverlap,
  stopMission,
  waitForMissionEvent,
} from "../src/leader-mission.mjs"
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

async function createLocalGitRepo(root) {
  const repoDir = join(root, "local-repo")
  await mkdir(join(repoDir, "src"), { recursive: true })
  await mkdir(join(repoDir, "tests"), { recursive: true })
  git(repoDir, ["init", "-b", "main"])
  await writeFile(join(repoDir, ".gitignore"), "node_modules/\n", "utf8")
  await writeFile(join(repoDir, "LICENSE"), "MIT License\nPermission is hereby granted, free of charge\n", "utf8")
  await writeFile(join(repoDir, "package.json"), JSON.stringify({
    name: "mission-demo",
    version: "1.0.0",
    type: "module",
    license: "MIT",
    scripts: { test: "node --test" },
  }, null, 2), "utf8")
  await writeFile(join(repoDir, "src", "auth.mjs"), "export function verifyToken(t) { return Boolean(t) }\n", "utf8")
  await writeFile(join(repoDir, "src", "session.mjs"), "export function createSession(tok) { return { tok } }\n", "utf8")
  await writeFile(join(repoDir, "src", "cache.mjs"), "export function cacheKey(k) { return String(k) }\n", "utf8")
  await writeFile(join(repoDir, "src", "metrics.mjs"), "export function countMetric(v) { return Number(v) || 0 }\n", "utf8")
  await writeFile(
    join(repoDir, "tests", "smoke.test.mjs"),
    'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { verifyToken } from "../src/auth.mjs"\ntest("smoke", () => assert.equal(verifyToken("x"), true))\n',
    "utf8",
  )
  git(repoDir, ["add", "."])
  git(repoDir, ["commit", "-m", "initial commit"])
  // Create gitignored local node_modules to verify automatic worktree dependency linking
  await mkdir(join(repoDir, "node_modules", "fake-dep"), { recursive: true })
  await writeFile(join(repoDir, "node_modules", "fake-dep", "index.js"), "export const ok = true\n", "utf8")
  return repoDir
}

test("evaluateWorkerReuse 准确区分固定 Worker 跨任务长会话复用与超预算/非固定模式轮换", () => {
  const warmAuthWorker = {
    workerId: "worker-1",
    state: "idle",
    sessionId: "11111111-2222-4333-8444-555555555555",
    workstream: "auth",
    branch: "mission/auth",
    sessionAssistantTurns: 18,
    sessionUserTurns: 2,
    unmatchedToolCalls: 0,
  }

  // Default fixedWorkers=true -> keeps live sessionId even across DIFFERENT workstreams while within 65-turn budget!
  const fixedCrossWs = evaluateWorkerReuse(warmAuthWorker, { workstream: "cache" })
  assert.equal(fixedCrossWs.reuseWorktree, true)
  assert.equal(fixedCrossWs.reuseSession, true)
  assert.equal(fixedCrossWs.remainingAssistants, 47)
  assert.match(fixedCrossWs.reason, /fixed_worker_continuous_session/)

  // Legacy fixedWorkers=false + different workstream -> reuse warm worktree, rotate to fresh session
  const rotateDiff = evaluateWorkerReuse(warmAuthWorker, { workstream: "cache" }, { fixedWorkers: false })
  assert.equal(rotateDiff.reuseWorktree, true)
  assert.equal(rotateDiff.reuseSession, false)

  // Assistant budget reached (>=65) -> cleanly retires & rotates session even in fixedWorkers mode
  const rotateCap = evaluateWorkerReuse({ ...warmAuthWorker, sessionAssistantTurns: 65 }, { workstream: "auth" })
  assert.equal(rotateCap.reuseSession, false)
  assert.match(rotateCap.reason, /session_assistant_budget_reached/)

  // Unhealthy previous session -> never reuse broken session
  const rotateUnhealthy = evaluateWorkerReuse({ ...warmAuthWorker, state: "turn_failed" }, { workstream: "auth" })
  assert.equal(rotateUnhealthy.reuseSession, false)

  // Under-threshold Pirten session (u<2 or a<15) -> ALWAYS rescue via reuseSession even when fixedWorkers=false!
  const shortPirtenWorker = {
    ...warmAuthWorker,
    model: "pirten-longrun/gpt-6.3-astra",
    sessionUserTurns: 1,
    sessionAssistantTurns: 8,
  }
  const rescue = evaluateWorkerReuse(shortPirtenWorker, { workstream: "cache" }, { fixedWorkers: false })
  assert.equal(rescue.reuseSession, true)
  assert.equal(rescue.mustRescueShortSession, true)
  assert.match(rescue.reason, /under_threshold_session_rescue/)
})

test("mission host 隔离创建并重建独立 CODEX_HOME，同时读取账号网关 Key", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "mission-host-isolation-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createLocalGitRepo(root)
  const campaignDir = join(root, "mission-isolation")
  const keyFile = join(root, "account.key")
  await writeFile(keyFile, "account-mission-key\n", "utf8")
  const env = { ...process.env, MAGPIE_ADDR: "127.0.0.1:4567" }

  const initRes = await initMission({
    repo: repoDir,
    goal: "为认证模块补充空值与长度边界校验，并建立跨文件回归测试",
    campaignDir,
    workerCount: 1,
    isolation: "host",
    gatewayKeyFile: keyFile,
    gitExec: git,
    env,
  })
  assert.equal(initRes.ok, true)

  const worker = loadWorkerState(campaignDir, "worker-1")
  const configPath = join(worker.codexHome, "config.toml")
  const authPath = join(worker.codexHome, "auth.json")
  assert.equal(existsSync(configPath), true)
  assert.match(await readFile(configPath, "utf8"), /127\.0\.0\.1:4567/)
  assert.equal(JSON.parse(await readFile(authPath, "utf8")).OPENAI_API_KEY, "account-mission-key")

  await rm(worker.codexHome, { recursive: true, force: true })
  const result = await executeSingleMissionWorkerTurn({
    campaignDir,
    workerId: "worker-1",
    mode: "assign",
    prompt: "请核查 src/auth.mjs 的空值处理，并为 tests/smoke.test.mjs 补充边界回归。",
    task: {
      id: "auth-boundary",
      title: "认证边界加固",
      workstream: "auth",
      branch: "mission/auth-boundary",
      workspace: ".",
      verifyCmd: "npm test",
      scope: ["src/auth.mjs", "tests/smoke.test.mjs"],
    },
    runVerify: false,
    timeoutMs: 5000,
    execWorker: async ({ codexHome }) => {
      assert.equal(existsSync(join(codexHome, "config.toml")), true)
      assert.equal(JSON.parse(await readFile(join(codexHome, "auth.json"), "utf8")).OPENAI_API_KEY, "account-mission-key")
      return { status: 0, stdout: "isolated worker ok", sessionId: "11111111-2222-4333-8444-555555555555" }
    },
    gitExec: git,
    env,
  })
  assert.equal(result.workerId, "worker-1")
  assert.equal(result.turnExitCode, 0)
})

test("mission 每个 Worker 独立 key 文件并接入独立运行时，每轮前置刷新绑定", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "mission-worker-runtime-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createLocalGitRepo(root)
  const campaignDir = join(root, "mission-runtime")
  const keyOne = join(root, "worker-1.key")
  const keyTwo = join(root, "worker-2.key")
  await writeFile(keyOne, "sk-mission-worker-one-d699\n", "utf8")
  await writeFile(keyTwo, "sk-mission-worker-two-a001\n", "utf8")

  const initRes = await initMission({
    repo: repoDir,
    goal: "隔离每个固定 Worker 的密钥并验证独立运行时前置绑定",
    campaignDir,
    workerCount: 2,
    isolation: "host",
    workerApiKeyFiles: {
      "worker-1": keyOne,
      "worker-2": keyTwo,
    },
    gitExec: git,
  })
  assert.equal(initRes.ok, true)
  assert.equal(loadWorkerState(campaignDir, "worker-1").runtimeBinding.keyHint, "d699")
  assert.equal(loadWorkerState(campaignDir, "worker-2").runtimeBinding.keyHint, "a001")
  assert.equal(existsSync(join(loadWorkerState(campaignDir, "worker-1").codexHome, "config.toml")), false)

  enqueueMissionTasks({
    campaignDir,
    tasks: [
      { id: "auth-1", title: "加固鉴权令牌空值与格式校验", workstream: "auth", branch: "mission/auth" },
      { id: "cache-1", title: "规范化缓存键转义并防冲突", workstream: "cache", branch: "mission/cache" },
    ],
  })

  const runtimeStarts = []
  const runtimeClosed = []
  const invocations = []
  const startRuntime = async ({ apiKey, stateDir }) => {
    const hint = apiKey.slice(-4)
    const port = hint === "d699" ? 47001 : hint === "a001" ? 47002 : 47003
    runtimeStarts.push({ hint, stateDir })
    return {
      version: 1,
      url: `http://127.0.0.1:${port}`,
      port,
      clientToken: `local-${hint}`,
      close: async () => { runtimeClosed.push(hint) },
    }
  }
  const execWorker = async ({ workerId, taskId, codexHome, codexModel }) => {
    const toml = await readFile(join(codexHome, "config.toml"), "utf8")
    const auth = JSON.parse(await readFile(join(codexHome, "auth.json"), "utf8"))
    invocations.push({ workerId, taskId, codexModel, toml, token: auth.OPENAI_API_KEY })
    return {
      status: 0,
      stdout: `done ${workerId}`,
      sessionId: workerId === "worker-1"
        ? "44444444-5555-4666-8777-888888888888"
        : "55555555-6666-4777-8888-999999999999",
    }
  }

  const dispatched = await dispatchMissionWorkers({
    campaignDir,
    mode: "assign",
    assignments: [
      {
        workerId: "worker-1",
        taskId: "auth-1",
        prompt: "先分析 src/auth.mjs 的令牌校验漏洞，针对空白字符串和过短凭据设计严格校验并同步更新 tests/smoke.test.mjs 与新增 auth-phase1 回归测试。",
      },
      {
        workerId: "worker-2",
        taskId: "cache-1",
        prompt: "请排查 src/cache.mjs 在特殊分隔符和首尾空白下的缓存键碰撞隐患，实现安全规范化编码并补齐 tests/cache.test.mjs 验证。",
      },
    ],
    runVerify: false,
    timeoutMs: 5000,
    execWorker,
    startRuntime,
    gitExec: git,
  })
  assert.equal(dispatched.ok, true)
  assert.deepEqual(runtimeStarts.map((item) => item.hint).sort(), ["a001", "d699"])
  assert.equal(runtimeClosed.length, 2)
  assert.equal(invocations.length, 2)
  for (const invocation of invocations) {
    const expected = invocation.workerId === "worker-1" ? ["d699", 47001] : ["a001", 47002]
    assert.equal(invocation.codexModel, "gpt-6.3-astra")
    assert.equal(invocation.token, `local-${expected[0]}`)
    assert.match(invocation.toml, new RegExp(`base_url = "http://127\\.0\\.0\\.1:${expected[1]}/v1"`))
    assert.doesNotMatch(invocation.toml, /model_catalog_json/)
    assert.equal(invocation.toml.includes("magpie"), false)
  }
  assert.equal(loadWorkerState(campaignDir, "worker-1").runtimeBinding.keyHint, "d699")
  assert.equal(loadWorkerState(campaignDir, "worker-2").runtimeBinding.keyHint, "a001")

  // 换 key 后下一轮前置换新绑定，不沿用上一轮的 key/运行时。
  await writeFile(keyOne, "sk-mission-worker-one-b002\n", "utf8")
  const replied = await executeSingleMissionWorkerTurn({
    campaignDir,
    workerId: "worker-1",
    mode: "reply",
    prompt: "继续在 src/auth.mjs 补齐过短凭据和空白令牌的断言，并在 tests/auth-phase2.test.mjs 覆写对应边界验证。",
    runVerify: false,
    timeoutMs: 5000,
    execWorker,
    startRuntime,
    gitExec: git,
  })
  assert.equal(replied.turnExitCode, 0)
  assert.equal(runtimeStarts.at(-1).hint, "b002")
  assert.equal(invocations.at(-1).token, "local-b002")
  assert.equal(loadWorkerState(campaignDir, "worker-1").runtimeBinding.keyHint, "b002")
  assert.equal(loadWorkerState(campaignDir, "worker-1").runtimeBinding.apiKeyFile, keyOne)

  // 缺失 key 文件时在启动任何 Worker 前阻断。
  await rm(keyTwo)
  const callsBeforeBlocked = invocations.length
  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "reply",
      assignments: [{
        workerId: "worker-2",
        prompt: "根据 tests/cache.test.mjs 当前失败输出，修正 src/cache.mjs 的编码边界并在原会话复核。",
      }],
      execWorker: async () => {
        invocations.push({ unexpected: true })
        return { status: 0, stdout: "should not run" }
      },
      startRuntime,
      gitExec: git,
    }),
    /worker_account_binding_not_ready/,
  )
  assert.equal(invocations.length, callsBeforeBlocked)

  // Worker 状态丢了 runtimeBinding 时，仍从 mission 的 per-worker 映射恢复绑定。
  await writeFile(keyTwo, "sk-mission-worker-two-c003\n", "utf8")
  const workerTwo = loadWorkerState(campaignDir, "worker-2")
  workerTwo.runtimeBinding = null
  saveWorkerState(campaignDir, "worker-2", workerTwo)
  const recovered = await executeSingleMissionWorkerTurn({
    campaignDir,
    workerId: "worker-2",
    mode: "reply",
    prompt: "根据 tests/cache.test.mjs 当前失败输出，修正 src/cache.mjs 的编码边界并在原会话复核。",
    runVerify: false,
    timeoutMs: 5000,
    execWorker,
    startRuntime,
    gitExec: git,
  })
  assert.equal(recovered.turnExitCode, 0)
  assert.equal(runtimeStarts.at(-1).hint, "c003")
  assert.equal(invocations.at(-1).token, "local-c003")
  assert.equal(loadWorkerState(campaignDir, "worker-2").runtimeBinding.keyHint, "c003")
})

test("同一分支轮换新会话保留未提交改动，跨分支仍拒绝脏 worktree", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "mission-session-handoff-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createLocalGitRepo(root)
  const campaignDir = join(root, "mission-handoff")
  const initRes = await initMission({
    repo: repoDir,
    goal: "沉淀跨模块取消信号契约并保留未提交交接现场",
    campaignDir,
    workerCount: 1,
    isolation: "off",
    gitExec: git,
  })
  assert.equal(initRes.ok, true)

  const worker = loadWorkerState(campaignDir, "worker-1")
  const sourcePath = join(worker.worktreePath, "src", "auth.mjs")
  await writeFile(sourcePath, "export function verifyToken(t) { return Boolean(t) }\n// handoff edit\n", "utf8")
  worker.sessionId = "11111111-2222-4333-8444-777777777777"
  worker.sessionUserTurns = 2
  worker.sessionAssistantTurns = 70
  worker.turnCount = 2
  worker.sessionBaseCommit = worker.baseCommit
  saveWorkerState(campaignDir, worker.workerId, worker)

  let observed = ""
  const result = await executeSingleMissionWorkerTurn({
    campaignDir,
    workerId: "worker-1",
    mode: "assign",
    prompt: "请沿用现有改动完成取消契约，并补充跨模块测试后运行验证。",
    task: {
      id: "handoff",
      title: "取消契约交接",
      workstream: "handoff",
      branch: worker.branch,
      workspace: ".",
      verifyCmd: "npm test",
      scope: ["src/auth.mjs", "tests/smoke.test.mjs"],
    },
    reuseSessionOverride: false,
    runVerify: false,
    timeoutMs: 5000,
    execWorker: async ({ cwd }) => {
      observed = await readFile(join(cwd, "src", "auth.mjs"), "utf8")
      return { status: 0, stdout: "fresh session ok", sessionId: "22222222-3333-4444-8555-666666666666" }
    },
    gitExec: git,
  })
  assert.match(observed, /handoff edit/)
  assert.equal(result.reuseDecision.reuseSession, false)
  const rotated = loadWorkerState(campaignDir, "worker-1")
  assert.equal(rotated.sessionId, "22222222-3333-4444-8555-666666666666")
  assert.equal(rotated.sessionRotations, 1)
  assert.equal(rotated.sessionBaseCommit, worker.sessionBaseCommit)

  await assert.rejects(
    () => executeSingleMissionWorkerTurn({
      campaignDir,
      workerId: "worker-1",
      mode: "assign",
      prompt: "请切换到另一条分支推进不同工作流并补齐完整测试。",
      task: {
        id: "different-branch",
        title: "跨分支任务",
        workstream: "other",
        branch: "mission/other-branch",
        workspace: ".",
        verifyCmd: "npm test",
        scope: ["src/cache.mjs"],
      },
      reuseSessionOverride: false,
      runVerify: false,
      execWorker: async () => ({ status: 0, stdout: "should not run" }),
      gitExec: git,
    }),
    /uncommitted changes/,
  )
})

test("无人值守多轮 Mission 闭环：多工作流并发 + 同工作流热会话复用 + 跨工作流热 worktree 复用", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-mission-e2e-"))
  context.after(() => rm(root, { recursive: true, force: true }))

  const repoDir = await createLocalGitRepo(root)
  const campaignDir = join(root, "mission-camp")

  // 1. Initialize mission with 2 warm reusable workers on local repo
  const initRes = await initMission({
    repo: repoDir,
    goal: "全面加固鉴权校验、缓存键规范化与指标统计模块，并补齐多文件回归测试",
    campaignDir,
    workerCount: 2,
    isolation: "off",
    gitExec: git,
  })
  assert.equal(initRes.ok, true)
  assert.equal(initRes.repoType, "local")
  assert.equal(initRes.workers.length, 2)
  assert.equal(existsSync(initRes.summaryFile), true)
  // Verify automatic gitignored node_modules linking & baseline verifyCmd preflight
  assert.ok(initRes.environment.linkedDeps.includes("node_modules"))
  assert.equal(initRes.environment.baselineVerify.ok, true)
  assert.equal(initRes.environment.workerCanSelfVerify, true)

  // 2. Enqueue multi-round workstreams (with dedup check)
  const enq = enqueueMissionTasks({
    campaignDir,
    tasks: [
      { id: "auth-1", title: "加固鉴权令牌空值与格式校验", workstream: "auth", branch: "mission/auth" },
      { id: "auth-2", title: "补充鉴权过期时间与签名边界处理", workstream: "auth", branch: "mission/auth" },
      { id: "cache-1", title: "规范化缓存键转义并防冲突", workstream: "cache", branch: "mission/cache" },
      { id: "auth-1", title: "duplicate id ignored", workstream: "auth" },
    ],
  })
  assert.equal(enq.addedCount, 3)
  assert.equal(enq.skippedCount, 1)

  const invocations = []
  const sessionStats = new Map()
  let sessionSeq = 0

  const mockExecWorker = async ({ mode, sessionId, cwd, workerId, taskId, turnIndex, prompt }) => {
    invocations.push({ mode, sessionId, workerId, taskId, turnIndex, prompt })
    const sid = sessionId || `aaaaaaaa-bbbb-4ccc-8ddd-00000000000${++sessionSeq}`
    const st = sessionStats.get(sid) || { userTurns: 0, assistantTurns: 0, toolCalls: 0 }
    st.userTurns += 1
    st.assistantTurns += 10
    st.toolCalls += 5
    sessionStats.set(sid, st)

    if (taskId === "auth-1") {
      await writeFile(join(cwd, "src", "auth.mjs"), "export function verifyToken(t) { return typeof t === 'string' && t.trim().length >= 8 }\n", "utf8")
      await writeFile(
        join(cwd, "tests", "auth-phase1.test.mjs"),
        'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { verifyToken } from "../src/auth.mjs"\ntest("auth phase1", () => { assert.equal(verifyToken("   "), false); assert.equal(verifyToken("valid_tok"), true) })\n',
        "utf8",
      )
      await writeFile(
        join(cwd, "tests", "smoke.test.mjs"),
        'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { verifyToken } from "../src/auth.mjs"\ntest("smoke", () => assert.equal(verifyToken("valid_token"), true))\n',
        "utf8",
      )
    } else if (taskId === "auth-2") {
      await writeFile(
        join(cwd, "src", "auth.mjs"),
        "export function verifyToken(t, nowMs = Date.now(), expMs = Infinity) {\n  if (typeof t !== 'string' || t.trim().length < 8) return false\n  return Number.isFinite(expMs) ? nowMs < expMs : true\n}\n",
        "utf8",
      )
      await writeFile(
        join(cwd, "src", "session.mjs"),
        "import { verifyToken } from './auth.mjs'\nexport function createSession(tok, nowMs = Date.now(), expMs = Infinity) {\n  if (!verifyToken(tok, nowMs, expMs)) throw new Error('invalid token')\n  return { tok, expMs }\n}\n",
        "utf8",
      )
      await writeFile(
        join(cwd, "tests", "auth-phase2.test.mjs"),
        'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { verifyToken } from "../src/auth.mjs"\nimport { createSession } from "../src/session.mjs"\ntest("auth expiry & session", () => { assert.equal(verifyToken("valid_tok", 200, 100), false); assert.throws(() => createSession("bad")); assert.equal(createSession("valid_tok", 50, 100).tok, "valid_tok") })\n',
        "utf8",
      )
    } else if (taskId === "cache-1") {
      await writeFile(join(cwd, "src", "cache.mjs"), "export function cacheKey(k) { return encodeURIComponent(String(k ?? '').trim()) }\n", "utf8")
      await writeFile(join(cwd, "src", "metrics.mjs"), "export function countMetric(v) { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0 }\n", "utf8")
      await writeFile(
        join(cwd, "tests", "cache.test.mjs"),
        'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { cacheKey } from "../src/cache.mjs"\nimport { countMetric } from "../src/metrics.mjs"\ntest("cacheKey & metric", () => { assert.equal(cacheKey("a/b "), "a%2Fb"); assert.equal(countMetric(-1), 0) })\n',
        "utf8",
      )
    } else if (taskId === "metrics-1") {
      await writeFile(join(cwd, "src", "metrics.mjs"), "export function countMetric(v) { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0 }\n", "utf8")
      await writeFile(
        join(cwd, "tests", "metrics.test.mjs"),
        'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { countMetric } from "../src/metrics.mjs"\ntest("metrics", () => { assert.equal(countMetric(-5), 0); assert.equal(countMetric(7), 7) })\n',
        "utf8",
      )
    }
    return { status: 0, stdout: `Completed ${taskId} turn ${turnIndex}`, sessionId: sid }
  }

  const mockInspect = async ({ sessionId }) => {
    const s = sessionStats.get(sessionId)
    return s
      ? {
          realUserTurns: s.userTurns,
          meaningfulUserTurns: s.userTurns,
          assistantTurns: s.assistantTurns,
          toolCalls: s.toolCalls,
          unmatchedToolCalls: 0,
          codeEditCalls: s.userTurns >= 2 ? 4 : 2,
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

  // 3. Round 1: Parallel assign auth-1 (worker-1) & cache-1 (worker-2)
  const r1 = await dispatchMissionWorkers({
    campaignDir,
    mode: "assign",
    assignments: [
      {
        workerId: "worker-1",
        taskId: "auth-1",
        prompt: "先分析 src/auth.mjs 的令牌校验漏洞，针对空白字符串和过短凭据设计严格校验并同步更新 tests/smoke.test.mjs 与新增 auth-phase1 回归测试。",
      },
      {
        workerId: "worker-2",
        taskId: "cache-1",
        prompt: "请排查 src/cache.mjs 在特殊分隔符和首尾空白下的缓存键碰撞隐患，实现安全规范化编码并补齐 tests/cache.test.mjs 验证。",
      },
    ],
    execWorker: mockExecWorker,
    inspectSession: mockInspect,
    gitExec: git,
  })
  assert.equal(r1.ok, true)
  const authSessionId = r1.results.find((r) => r.workerId === "worker-1").sessionId
  assert.ok(authSessionId)
  const authInvocation = invocations.find((item) => item.workerId === "worker-1" && item.turnIndex === 1)
  assert.equal(
    authInvocation.prompt,
    "先分析 src/auth.mjs 的令牌校验漏洞，针对空白字符串和过短凭据设计严格校验并同步更新 tests/smoke.test.mjs 与新增 auth-phase1 回归测试。",
  )
  assert.doesNotMatch(authInvocation.prompt, /Worker execution contract|run-verify\.cjs|\[quality-repair\]/)
  const savedWorker = loadWorkerState(campaignDir, "worker-1")
  assert.ok(!savedWorker.turns[0].prompt.includes("Worker execution contract v1"))
  assert.equal(savedWorker.turns[0].workerContractVersion, undefined)

  // 4. Complete auth-1 with DEFAULT fixed-worker policy (keepSessionOpen omitted/null) -> auto keeps live sessionId!
  const comp1 = await completeMissionTask({
    campaignDir,
    workerId: "worker-1",
    verifySession: false,
    inspectSession: mockInspect,
    gitExec: git,
  })
  assert.equal(comp1.ok, true)
  assert.equal(comp1.workerRecycled.warmWorktreeReusable, true)
  assert.equal(comp1.workerRecycled.warmSessionReusable, true)

  // 5. Round 2: Assign auth-2 WITHOUT specifying workerId -> auto-picks worker-1 & REUSES live authSessionId!
  const r2 = await dispatchMissionWorkers({
    campaignDir,
    mode: "assign",
    assignments: [
      {
        taskId: "auth-2",
        prompt: "承接刚才 mission/auth 分支上的令牌校验改动，继续在 src/auth.mjs 增加过期时间戳判定，并在 tests/auth-phase2.test.mjs 覆写已过期与未过期边界用例。",
      },
    ],
    execWorker: mockExecWorker,
    inspectSession: mockInspect,
    gitExec: git,
  })
  assert.equal(r2.ok, true)
  assert.equal(r2.results[0].workerId, "worker-1")
  assert.equal(r2.results[0].reuseDecision.reuseSession, true)
  assert.equal(r2.results[0].sessionId, authSessionId)
  assert.equal(invocations.at(-1).mode, "resume")
  assert.equal(
    invocations.at(-1).prompt,
    "承接刚才 mission/auth 分支上的令牌校验改动，继续在 src/auth.mjs 增加过期时间戳判定，并在 tests/auth-phase2.test.mjs 覆写已过期与未过期边界用例。",
  )
  assert.equal(r2.results[0].sTier.readyToFinalize, true)

  // 6. Trying to teleport an active coherent session on mission/auth to unrelated branch mission/metrics is REJECTED!
  const comp2Keep = await completeMissionTask({
    campaignDir,
    workerId: "worker-1",
    verifySession: false,
    inspectSession: mockInspect,
    gitExec: git,
  })
  assert.equal(comp2Keep.ok, true)
  assert.equal(comp2Keep.workerRecycled.warmSessionReusable, true)

  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "assign",
      assignments: [
        {
          workerId: "worker-1",
          taskId: "metrics-1",
          title: "指标计数器过滤负数与非有限值",
          workstream: "metrics",
          branch: "mission/metrics",
          prompt: "排查 src/metrics.mjs 在传入 NaN、Infinity 或负值时的统计污染问题，修正为安全的非负有限数收敛并补写 tests/metrics.test.mjs 回归测试。",
        },
      ],
      execWorker: mockExecWorker,
      inspectSession: mockInspect,
      gitExec: git,
    }),
    /active coherent session on branch "mission\/auth"/,
  )

  // 7. Continuing cumulatively on the SAME coherent branch mission/auth (auth-3) succeeds and builds true S-tier depth!
  const r3SameBranch = await dispatchMissionWorkers({
    campaignDir,
    mode: "assign",
    assignments: [
      {
        workerId: "worker-1",
        taskId: "metrics-1",
        title: "联动指标计数器过滤负数与非有限值",
        workstream: "auth",
        branch: "mission/auth",
        prompt: "在同一主线分支 mission/auth 上继续加固 src/metrics.mjs 对 NaN 与负数的过滤逻辑，并补充 tests/metrics.test.mjs 回归断言跑通全量测试。",
      },
    ],
    execWorker: mockExecWorker,
    inspectSession: mockInspect,
    gitExec: git,
  })
  assert.equal(r3SameBranch.ok, true)
  assert.equal(r3SameBranch.results[0].sessionId, authSessionId)
  assert.equal(r3SameBranch.results[0].branch, "mission/auth")
  assert.equal(r3SameBranch.results[0].sTier.complexMultiFile, true)
  assert.equal(r3SameBranch.results[0].sTier.rolloutSTier, true)
  assert.equal(r3SameBranch.results[0].sTier.readyToFinalize, true)

  // 8. Explicitly retire worker-1's healthy S-tier session (keepSessionOpen=false -> --retire-session) with remote quality check!
  let remoteChecked = false
  const retired = await completeMissionTask({
    campaignDir,
    workerId: "worker-1",
    keepSessionOpen: false,
    verifySession: true,
    qualityMode: "strict",
    inspectSession: mockInspect,
    checkRemoteQuality: async ({ sessionId }) => {
      remoteChecked = true
      assert.equal(sessionId, authSessionId)
      return { ok: true, applicable: true, status: "pass", verdict: "pass" }
    },
    gitExec: git,
  })
  assert.equal(remoteChecked, true)
  assert.equal(retired.ok, true)
  assert.equal(retired.workerRecycled.warmWorktreeReusable, true)
  assert.equal(retired.workerRecycled.warmSessionReusable, false)

  // 9. Drain-First Guard blocks opening a brand-new fresh session on retired worker-1 while worker-2 (cache-1) is still at u=1/a=10!
  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "assign",
      assignments: [
        {
          workerId: "worker-1",
          taskId: "metrics-2",
          title: "指标统计增加批量汇总校验",
          workstream: "metrics2",
          branch: "mission/metrics2",
          prompt: "检查 src/metrics.mjs 在批量数组聚合场景下的精度与溢出行为，补充批量输入边界测试并验证通过。",
        },
      ],
      execWorker: mockExecWorker,
      inspectSession: mockInspect,
      gitExec: git,
    }),
    /Short-session guard blocked.*worker-2/,
  )

  // Deepen worker-2 (cache-1) via reply to u=2, a=20 and retire it cleanly
  const w2Reply = await dispatchMissionWorkers({
    campaignDir,
    mode: "reply",
    assignments: [
      {
        workerId: "worker-2",
        prompt: "审阅了 src/cache.mjs 的 encodeURIComponent 改动，请补充对 null/undefined 和连续斜杠路径键的回归断言，确认全部测试通过。",
      },
    ],
    execWorker: mockExecWorker,
    inspectSession: mockInspect,
    gitExec: git,
  })
  assert.equal(w2Reply.ok, true)
  const compCache = await completeMissionTask({
    campaignDir,
    workerId: "worker-2",
    keepSessionOpen: false,
    verifySession: false,
    inspectSession: mockInspect,
    gitExec: git,
  })
  assert.equal(compCache.ok, true)

  const summaryText = await readFile(join(campaignDir, "MISSION-SUMMARY.md"), "utf8")
  assert.match(summaryText, /auth-1/)
  assert.match(summaryText, /auth-2/)
  assert.match(summaryText, /metrics-1/)
})

test("异步派发 (--async) + 零 Token 事件等待 (wait) + 死进程自愈 + 优雅停机与断点恢复 (stop/resume)", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-mission-async-"))
  context.after(() => rm(root, { recursive: true, force: true }))

  const repoDir = await createLocalGitRepo(root)
  const campaignDir = join(root, "camp")
  await initMission({
    repo: repoDir,
    goal: "异步多路并发测试与崩溃恢复验证",
    campaignDir,
    workerCount: 2,
    isolation: "off",
    gitExec: git,
  })

  // 1. Launch 2 detached workers asynchronously
  const spawnedPids = new Map()
  const launched = await dispatchMissionWorkers({
    campaignDir,
    mode: "assign",
    asyncMode: true,
    assignments: [
      {
        workerId: "worker-1",
        taskId: "t1",
        title: "异步子任务一",
        workstream: "ws1",
        prompt: "先分析 src/auth.mjs 的令牌长度与字符集校验逻辑，补充缺失边界并跑通测试。",
      },
      {
        workerId: "worker-2",
        taskId: "t2",
        title: "异步子任务二",
        workstream: "ws2",
        prompt: "排查 src/cache.mjs 的缓存键编码在空值与斜杠字符下的冲突问题并添加回归测试。",
      },
    ],
    spawnDetachedWorker: async ({ workerId }) => {
      const pid = workerId === "worker-1" ? 99901 : 99902
      spawnedPids.set(workerId, pid)
      return { pid }
    },
    gitExec: git,
  })
  assert.equal(launched.ok, true)
  assert.equal(launched.async, true)
  assert.equal(launched.launched.length, 2)

  // 2. Simulate worker-1 finishing on the 2nd poll while worker-2 stays running -> wait wakes up immediately!
  let ticks = 0
  const waitRes = await waitForMissionEvent({
    campaignDir,
    waitAll: false,
    pollMs: 10,
    timeoutMs: 5_000,
    pidAlive: (pid) => pid === 99901 || pid === 99902,
    sleepImpl: async () => {
      ticks++
      if (ticks === 1) {
        const w1 = loadWorkerState(campaignDir, "worker-1")
        w1.state = "awaiting_leader"
        w1.livePhase = "awaiting_leader_after_turn_1"
        w1.pid = null
        w1.sessionId = "22222222-3333-4444-8555-666666666666"
        saveWorkerState(campaignDir, "worker-1", w1)
      }
    },
    gitExec: git,
  })
  assert.equal(waitRes.event, "worker_turn_done")
  assert.deepEqual(waitRes.readyWorkers, ["worker-1"])

  // 3. Simulate worker-2 process dying unexpectedly -> inspect auto-recovers it to turn_failed
  const crashedInspect = await inspectMission({
    campaignDir,
    includeDiff: false,
    pidAlive: () => false,
    gitExec: git,
  })
  const w2 = crashedInspect.workers.find((w) => w.workerId === "worker-2")
  assert.equal(w2.state, "turn_failed")
  assert.equal(w2.livePhase, "worker_process_exited")

  // 4. Graceful stop enters draining_short_sessions if a Pirten worker is below u>=2 & a>=15,
  //    allowing ONLY short-session drain replies while blocking new sessions or already-healthy workers!
  const w1Short = loadWorkerState(campaignDir, "worker-1")
  w1Short.sessionUserTurns = 1
  w1Short.sessionAssistantTurns = 8
  saveWorkerState(campaignDir, "worker-1", w1Short)

  // Before stop: Drain-First gate also blocks opening a brand-new session on worker-2 while worker-1 is short!
  const w2Idle = loadWorkerState(campaignDir, "worker-2")
  w2Idle.state = "idle"
  w2Idle.sessionId = null
  w2Idle.pid = null
  saveWorkerState(campaignDir, "worker-2", w2Idle)
  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "assign",
      assignments: [{ workerId: "worker-2", taskId: "new-t", title: "新任务", workstream: "ws-new", prompt: "分析 src/metrics.mjs 的数值溢出与边界处理问题并补充回归测试验证。" }],
      execWorker: async () => ({ status: 0, stdout: "" }),
      gitExec: git,
    }),
    /Short-session guard blocked/,
  )

  const stopped = stopMission({ campaignDir, reason: "maintenance pause" })
  assert.equal(stopped.status, "draining_short_sessions")
  assert.equal(stopped.atRiskShortSessions.length, 1)
  assert.equal(stopped.atRiskShortSessions[0].workerId, "worker-1")

  // Draining reply to short worker-1 IS allowed during stop!
  const drainReply = await dispatchMissionWorkers({
    campaignDir,
    mode: "reply",
    assignments: [{ workerId: "worker-1", prompt: "请基于 src/auth.mjs 的改动继续补充非法令牌边界用例并运行全量测试完成当前会话收尾。" }],
    execWorker: async ({ sessionId }) => ({ status: 0, stdout: "Drained cleanly", sessionId }),
    inspectSession: async () => ({ realUserTurns: 2, meaningfulUserTurns: 2, assistantTurns: 18, toolCalls: 6, unmatchedToolCalls: 0 }),
    gitExec: git,
  })
  assert.equal(drainReply.ok, true)

  // Once worker-1 is healthy (u=2, a=18), further replies while stopped are blocked!
  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "reply",
      assignments: [{ workerId: "worker-1", prompt: "这条回复在短会话已排空后应被 stop.request 拦截，防止继续扩张。" }],
      execWorker: async () => ({ status: 0, stdout: "" }),
      gitExec: git,
    }),
    /stop\.request/,
  )
  const resumed = await resumeMission({ campaignDir, gitExec: git })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.status, "active")
  assert.deepEqual(resumed.nextActions.replyWorkers, ["worker-1"])
})

test("quality-orchestrator CLI 解析并执行 mission init / enqueue / inspect / prompt 子命令", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-mission-cli-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createLocalGitRepo(root)
  const campaignDir = join(root, "cli-camp")

  let out = ""
  const initCli = parseOrchestratorCli([
    "mission", "init", repoDir,
    "--goal", "实现多模块测试覆盖加固与边界异常修复",
    "--workers", "2",
    "--campaign", campaignDir,
    "--isolation", "off",
    "--json", "--compact",
  ])
  const initRun = await runMissionCommand(initCli, { stdout: (s) => { out += s }, deps: { gitExec: git } })
  assert.equal(initRun.exitCode, 0)
  assert.equal(JSON.parse(out).workers.length, 2)

  out = ""
  const enqCli = parseOrchestratorCli([
    "mission", "enqueue",
    "--campaign", campaignDir,
    "--title", "重构指标统计溢出保护",
    "--workstream", "metrics",
    "--json", "--compact",
  ])
  const enqRun = await runMissionCommand(enqCli, { stdout: (s) => { out += s } })
  assert.equal(enqRun.exitCode, 0)
  assert.equal(JSON.parse(out).queuedCount, 1)

  out = ""
  const promptCli = parseOrchestratorCli(["mission", "prompt", "acme/demo", "--goal", "重构流处理", "--workers", "3"])
  const promptRun = await runMissionCommand(promptCli, { stdout: (s) => { out += s } })
  assert.equal(promptRun.exitCode, 0)
  assert.match(out, /固定长寿命 Worker/)
  assert.match(out, /--retire-session/)
  assert.ok(buildUnattendedMissionPrompt().includes("mission wait"))

  const runtimeCli = parseOrchestratorCli([
    "mission", "init", repoDir,
    "--goal", "验证独立运行时参数解析",
    "--workers", "2",
    "--api-key-file", "C:/keys/default.key",
    "--worker-api-key-file", "worker-1=C:/keys/one.key",
    "--worker-api-key-file", "worker-2=C:/keys/two.key",
    "--campaign", join(root, "runtime-cli-camp"),
    "--json", "--compact",
  ])
  assert.equal(runtimeCli.apiKeyFile, "C:/keys/default.key")
  assert.deepEqual(runtimeCli.workerApiKeyFiles, {
    "worker-1": "C:/keys/one.key",
    "worker-2": "C:/keys/two.key",
  })
  const trackRuntimeCli = parseOrchestratorCli([
    "track", "send", "acme/demo-router", "42",
    "--api-key-file", "C:/keys/worker-42.key",
    "--prompt", "定位 src/parser.mjs 的端口解析契约缺口并补充回归测试验证。",
    "--campaign", join(root, "track-runtime-cli"),
  ])
  assert.equal(trackRuntimeCli.apiKeyFile, "C:/keys/worker-42.key")
})

test("DAG dependsOn 门禁、跨 Worker 文件范围防撞与 SWE baseCommit 精准检出", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-mission-dag-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createLocalGitRepo(root)
  const firstCommit = git(repoDir, ["rev-parse", "HEAD"])
  // Add a second commit so we can verify baseCommit pinning lands on firstCommit
  await writeFile(join(repoDir, "src", "later.mjs"), "export const later = 2\n", "utf8")
  git(repoDir, ["add", "-A"])
  git(repoDir, ["commit", "-m", "second commit"])
  const headCommit = git(repoDir, ["rev-parse", "HEAD"])
  assert.notEqual(firstCommit, headCommit)

  const campaignDir = join(root, "dag-camp")
  await initMission({
    repo: repoDir,
    goal: "验证 DAG 依赖、文件范围防撞与历史 baseCommit 检出",
    campaignDir,
    workerCount: 2,
    model: "gpt-5.4",
    isolation: "off",
    gitExec: git,
  })

  enqueueMissionTasks({
    campaignDir,
    tasks: [
      { id: "task-auth-p1", title: "重构认证状态机与令牌过期校验", workstream: "auth", scope: ["src/auth"], priority: 100 },
      { id: "task-auth-p2", title: "补齐认证重试并发保护与集成测试", workstream: "auth", dependsOn: ["task-auth-p1"], scope: ["src/auth"], priority: 95 },
      { id: "task-auth-overlap", title: "另一条工作流修改认证令牌解析器", workstream: "token-alt", scope: ["src/auth/token.mjs"], priority: 90 },
      { id: "task-billing-pin", title: "在历史基线提交修复账单舍入边界", workstream: "billing", scope: ["src/billing"], baseCommit: firstCommit, priority: 80 },
    ],
  })

  assert.equal(scopesOverlap(["src/auth"], ["src/auth/token.mjs"]).overlap, true)
  assert.equal(scopesOverlap(["src/auth"], ["src/billing"]).overlap, false)

  // 1. Blocked by unmet dependsOn
  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "assign",
      assignments: [{
        workerId: "worker-1",
        taskId: "task-auth-p2",
        prompt: "先检查 src/auth 认证重试并发路径并补充并发失败测试验证竞态保护行为。",
      }],
      execWorker: async () => ({ status: 0, sessionId: "sess-x", stdout: "ok" }),
      runVerify: false,
      gitExec: git,
    }),
    /DAG dependency guard/,
  )

  // 2. Assign task-auth-p1 to worker-1 (succeeds)
  await dispatchMissionWorkers({
    campaignDir,
    mode: "assign",
    assignments: [{
      workerId: "worker-1",
      taskId: "task-auth-p1",
      prompt: "梳理 src/auth 状态机与令牌过期逻辑，先写失败测试复现边界问题再跨文件修正。",
    }],
    execWorker: async () => ({ status: 0, sessionId: "sess-auth-1", stdout: "updated auth" }),
    runVerify: false,
    gitExec: git,
  })

  // 3. Explicit overlapping scope on worker-2 (different workstream) must be rejected
  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "assign",
      assignments: [{
        workerId: "worker-2",
        taskId: "task-auth-overlap",
        prompt: "独立排查 src/auth/token.mjs 令牌解析异常，补充回归用例并执行单测验证。",
      }],
      execWorker: async () => ({ status: 0, sessionId: "sess-overlap", stdout: "ok" }),
      runVerify: false,
      gitExec: git,
    }),
    /Scope-disjoint guard/,
  )

  // Inspect shows scheduling breakdown clearly
  const insp = await inspectMission({ campaignDir, includeDiff: false, gitExec: git })
  assert.deepEqual(insp.scheduling.blockedByDeps.map((b) => b.taskId), ["task-auth-p2"])
  assert.deepEqual(insp.scheduling.blockedByScope.map((b) => b.taskId), ["task-auth-overlap"])
  assert.deepEqual(insp.scheduling.runnableIds, ["task-billing-pin"])

  // 4. Auto-pick for worker-2 skips blocked tasks, picks task-billing-pin, and checks out firstCommit!
  const w2Res = await dispatchMissionWorkers({
    campaignDir,
    mode: "assign",
    assignments: [{
      workerId: "worker-2",
      prompt: "围绕历史基线排查 src/billing 舍入精度缺陷，补充边界回归测试并验证通过。",
    }],
    execWorker: async () => ({ status: 0, sessionId: "sess-bill-1", stdout: "checked billing" }),
    runVerify: false,
    gitExec: git,
  })
  assert.equal(w2Res.results[0].taskId, "task-billing-pin")
  const w2State = loadWorkerState(campaignDir, "worker-2")
  assert.equal(w2State.baseCommit, firstCommit)
  assert.equal(git(w2State.worktreePath, ["rev-parse", "HEAD"]), firstCommit)
})

test("容器模式把忽略的依赖目录复制到各自工作目录，不创建指向宿主的外部链接", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-mission-deps-copy-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const sourceRepoDir = join(root, "source")
  const worktreePath = join(root, "worktree")
  await mkdir(join(sourceRepoDir, "node_modules", "demo-dep"), { recursive: true })
  await writeFile(join(sourceRepoDir, "node_modules", "demo-dep", "index.js"), "export const ok = true\n", "utf8")
  await mkdir(worktreePath, { recursive: true })
  git(worktreePath, ["init", "-b", "main"])
  await writeFile(join(worktreePath, ".gitignore"), "node_modules/\n", "utf8")

  const boot = bootstrapWorktreeEnvironment({
    sourceRepoDir,
    worktreePath,
    repoType: "local",
    allowHostLinks: false,
    skipBaselineVerify: true,
    gitExec: git,
  })
  assert.deepEqual(boot.linkedDeps, ["node_modules"])
  assert.equal(lstatSync(join(worktreePath, "node_modules")).isSymbolicLink(), false)
  assert.equal(lstatSync(join(worktreePath, "node_modules")).isDirectory(), true)
  assert.equal(
    await readFile(join(worktreePath, "node_modules", "demo-dep", "index.js"), "utf8"),
    "export const ok = true\n",
  )
})

test("持久化项目记忆、RepoLaunch 工具链探测/预装、失败诊断与零修改合入冲突预检", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-mission-oss-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createLocalGitRepo(root)
  const campaignDir = join(root, "oss-camp")

  // 1. Toolchain detection + optional setupDeps (remove pre-seeded node_modules to verify auto-install path)
  await rm(join(repoDir, "node_modules"), { recursive: true, force: true })
  const tc = detectRepoToolchain(repoDir)
  assert.equal(tc.stack, "node")
  assert.equal(tc.manifest, "package.json")
  assert.equal(tc.suggestedSetupCmd, "npm install")
  assert.equal(tc.depsPresent, false)

  let ranSetupCmd = ""
  const boot = bootstrapWorktreeEnvironment({
    sourceRepoDir: repoDir,
    worktreePath: repoDir,
    repoType: "local",
    setupDeps: true,
    skipBaselineVerify: true,
    runShell: (cmd) => {
      ranSetupCmd = cmd
      return { status: 0, stdout: "installed", stderr: "", timedOut: false }
    },
    gitExec: git,
  })
  assert.equal(ranSetupCmd, "npm install")
  assert.equal(boot.depSetup?.ok, true)

  // 2. Structured verify failure diagnostics + unintended file detection
  const diag = extractVerifyDiagnostics(
    "not ok 1 - handles timeout\n  AssertionError: Expected 200 to equal 504\n--- FAIL: TestRetryBackoff (0.01s)\n",
    ["src/retry.mjs", "package-lock.json", "dist/bundle.js"],
  )
  assert.equal(diag.hasIssues, true)
  assert.ok(diag.failedTests.some((l) => l.includes("TestRetryBackoff")))
  assert.ok(diag.errorHighlights.some((l) => l.includes("AssertionError")))
  assert.deepEqual(diag.unintendedFiles, ["package-lock.json", "dist/bundle.js"])

  // 3. Init mission (auto-seeds env memory) + CLI `mission memory add / list`
  await initMission({
    repo: repoDir,
    goal: "测试项目记忆与分支合入冲突预检",
    campaignDir,
    workerCount: 1,
    model: "gpt-5.4",
    isolation: "off",
    gitExec: git,
  })
  const initialMem = listMissionMemory(campaignDir)
  assert.ok(initialMem.total >= 1)
  assert.equal(existsSync(initialMem.markdownFile), true)

  let out = ""
  const addMemCli = parseOrchestratorCli([
    "mission", "memory", "add",
    "--campaign", campaignDir,
    "--kind", "pitfall",
    "--text", "禁止在测试中修改全局 process.env.TZ，需使用局部显式时区偏移",
    "--scope", "src/time.mjs",
    "--json", "--compact",
  ])
  const addRes = await runMissionCommand(addMemCli, { stdout: (s) => { out += s } })
  assert.equal(addRes.exitCode, 0)
  assert.equal(JSON.parse(out).added, true)

  // Deduplication check
  const dup = addMissionMemory({
    campaignDir,
    kind: "pitfall",
    text: "禁止在测试中修改全局 process.env.TZ，需使用局部显式时区偏移",
  })
  assert.equal(dup.added, false)

  // 4. Merge readiness: clean -> behind -> conflict (zero worktree mutation)
  const w1 = loadWorkerState(campaignDir, "worker-1")
  const cleanMr = checkBranchMergeReadiness(w1.worktreePath, "main", { baseRepoDir: repoDir, gitExec: git })
  assert.equal(cleanMr.status, "clean")

  // Worker modifies src/math.mjs on its branch, while main modifies the same line -> real merge conflict!
  await writeFile(join(w1.worktreePath, "src", "math.mjs"), "export function add(a, b) { return a + b + 10 }\n", "utf8")
  git(w1.worktreePath, ["add", "-A"])
  git(w1.worktreePath, ["commit", "-m", "worker edit math"])

  await writeFile(join(repoDir, "src", "math.mjs"), "export function add(a, b) { return a + b + 99 }\n", "utf8")
  git(repoDir, ["add", "-A"])
  git(repoDir, ["commit", "-m", "main edit math"])

  const conflictMr = checkBranchMergeReadiness(w1.worktreePath, "main", { baseRepoDir: repoDir, gitExec: git })
  assert.equal(conflictMr.ahead, 1)
  assert.equal(conflictMr.behind, 1)
  assert.ok(["conflict", "behind"].includes(conflictMr.status))
  if (conflictMr.status === "conflict") {
    assert.ok(conflictMr.conflictFiles.includes("src/math.mjs"))
  }
  // Verify inspectMission surfaces both memory and mergeReadiness
  const insp = await inspectMission({ campaignDir, includeDiff: false, gitExec: git })
  assert.ok(insp.memory.length >= 2)
  assert.equal(insp.workers[0].mergeReadiness.behind, 1)
})

test("mission enqueue 与 assign 派前复杂度门禁自动拦截浅任务与剧透首问，支持 --allow-low-complexity 覆盖", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-mission-gate-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createLocalGitRepo(root)
  const campaignDir = join(root, "gate-camp")

  await initMission({
    repo: repoDir,
    goal: "测试派前复杂度准入门禁",
    campaignDir,
    workerCount: 1,
    model: "gpt-5.4",
    isolation: "off",
    gitExec: git,
  })

  // Enqueue filters out shallow/readonly/low-complexity tasks while admitting genuine complex tasks
  const enq = enqueueMissionTasks({
    campaignDir,
    tasks: [
      { id: "t-typo", title: "Fix typo in README only", workstream: "docs" },
      { id: "t-readonly", title: "只读审查 src/math.mjs 不要修改代码", workstream: "audit" },
      { id: "t-low", title: "轻微调整日志输出", complexity: "low", workstream: "log" },
      { id: "t-open", title: "全面审计所有调用方并定位边界隐患", workstream: "audit-open" },
      { id: "t-fix-found", title: "收尾审阅并修复发现的问题", workstream: "runaway" },
      { id: "t-real", title: "跨模块加固 src/math.mjs 溢出校验并补齐回归测试网", workstream: "math-core", scope: ["src/math.mjs", "tests/smoke.test.mjs"] },
    ],
  })
  assert.equal(enq.addedCount, 1)
  assert.equal(enq.rejectedCount, 5)
  assert.equal(enq.added[0].id, "t-real")

  // Assign rejects spoon-fed diff in Turn 1 BEFORE calling execWorker (zero wasted sessions!)
  let execCalls = 0
  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "assign",
      assignments: [{
        workerId: "worker-1",
        taskId: "t-real",
        prompt: [
          "按下面 diff 直接修改 src/math.mjs 并跑测试：",
          "diff --git a/src/math.mjs b/src/math.mjs",
          "+++ b/src/math.mjs",
          "@@ -1 +1 @@",
          "+export const add = (a, b) => a + b",
        ].join("\n"),
      }],
      execWorker: async () => { execCalls++; return { status: 0, sessionId: "s-bad", stdout: "ok" } },
      runVerify: false,
      gitExec: git,
    }),
    /Complexity gate rejected.*spoon_fed_solution/,
  )
  assert.equal(execCalls, 0)

  // Assign rejects vague ungrounded Turn 1
  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "assign",
      assignments: [{
        workerId: "worker-1",
        taskId: "t-real",
        prompt: "帮我优化一下整个项目的可读性和代码整洁度，改完之后记得跑一下测试。",
      }],
      execWorker: async () => { execCalls++; return { status: 0, sessionId: "s-bad2", stdout: "ok" } },
      runVerify: false,
      gitExec: git,
    }),
    /Complexity gate rejected.*ungrounded_task_prompt/,
  )
  assert.equal(execCalls, 0)

  // Open-ended Turn 1 and continuation prompts are rejected even with --allow-low-complexity
  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "assign",
      allowLowComplexity: true,
      assignments: [{
        workerId: "worker-1",
        taskId: "t-real",
        prompt: "在 src/math.mjs 与 tests/smoke.test.mjs 收尾审阅：核对所有清单分发路径，修复发现的问题并运行 npm test。",
      }],
      execWorker: async () => { execCalls++; return { status: 0, sessionId: "s-open", stdout: "ok" } },
      runVerify: false,
      gitExec: git,
    }),
    /open_ended_task/,
  )
  assert.equal(execCalls, 0)

  // CLI --allow-low-complexity parses and lets explicit override work when needed
  const cli = parseOrchestratorCli([
    "mission", "enqueue",
    "--campaign", campaignDir,
    "--title", "Fix typo in README",
    "--allow-low-complexity",
    "--json", "--compact",
  ])
  assert.equal(cli.leaderAllowLowComplexity, true)
  let out = ""
  const res = await runMissionCommand(cli, { stdout: (s) => { out += s } })
  assert.equal(res.exitCode, 0)
  assert.equal(JSON.parse(out).addedCount, 1)

  const hardOpen = enqueueMissionTasks({
    campaignDir,
    allowLowComplexity: true,
    tasks: [{ id: "t-open-force", title: "全面审计 src/math.mjs 所有调用方并修复发现的问题", workstream: "audit-open" }],
  })
  assert.equal(hardOpen.addedCount, 0)
  assert.equal(hardOpen.rejectedCount, 1)
  assert.ok(hardOpen.rejected[0].violations.includes("open_ended_task"))
})

test("mission dispatch 拒绝基线预检失败的环境，零 Worker 启动", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-mission-preflight-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createLocalGitRepo(root)
  const campaignDir = join(root, "preflight-camp")
  await writeFile(
    join(repoDir, "tests", "smoke.test.mjs"),
    'import assert from "node:assert/strict"\nimport test from "node:test"\ntest("broken baseline", () => assert.equal(1, 2))\n',
    "utf8",
  )
  git(repoDir, ["add", "."])
  git(repoDir, ["commit", "-m", "break baseline"])

  const initRes = await initMission({
    repo: repoDir,
    goal: "验证基线失败的环境会阻止 Worker 派发",
    campaignDir,
    workerCount: 1,
    model: "gpt-5.4",
    isolation: "off",
    gitExec: git,
  })
  assert.equal(initRes.ok, true)
  assert.equal(initRes.environment.baselineVerify.ok, false)
  assert.equal(initRes.environment.workerCanSelfVerify, false)

  let execCalls = 0
  await assert.rejects(
    () => dispatchMissionWorkers({
      campaignDir,
      mode: "assign",
      assignments: [{
        workerId: "worker-1",
        taskId: "preflight-task",
        title: "修复基线失败环境中的鉴权边界",
        prompt: "修复 src/auth.mjs 的令牌校验边界并补充 tests/smoke.test.mjs 回归验证。",
        verifyCmd: "npm test",
      }],
      execWorker: async () => {
        execCalls++
        return { status: 0, stdout: "should not run", sessionId: "unexpected" }
      },
      runVerify: false,
      gitExec: git,
    }),
    /worker_environment_not_ready/,
  )
  assert.equal(execCalls, 0)
})

test("mission 单步执行入口在启动前拦截禁止指令，零 Worker 启动", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-mission-prompt-gate-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createLocalGitRepo(root)
  const campaignDir = join(root, "prompt-gate-camp")
  const initRes = await initMission({
    repo: repoDir,
    goal: "验证单步执行入口也执行 Worker 派发前置约束",
    campaignDir,
    workerCount: 1,
    model: "gpt-5.4",
    isolation: "off",
    gitExec: git,
  })
  assert.equal(initRes.ok, true)

  let execCalls = 0
  await assert.rejects(
    () => executeSingleMissionWorkerTurn({
      campaignDir,
      workerId: "worker-1",
      mode: "assign",
      prompt: "请先安装缺少的依赖，再修复 src/auth.mjs 的令牌校验边界并补充回归测试。",
      task: {
        id: "prompt-gate-task",
        title: "令牌校验边界修复",
        workstream: "auth",
        branch: "mission/prompt-gate",
        workspace: ".",
        verifyCmd: "npm test",
        scope: ["src/auth.mjs", "tests/smoke.test.mjs"],
      },
      runVerify: false,
      execWorker: async () => {
        execCalls++
        return { status: 0, stdout: "should not run", sessionId: "unexpected" }
      },
      gitExec: git,
    }),
    /forbidden_worker_instruction/,
  )
  assert.equal(execCalls, 0)
})

test("mission quickstart：支持真仓一键立项与 --simulate 零消耗全流程体验演练", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "leader-mission-quickstart-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repoDir = await createLocalGitRepo(root)

  // 1. Real local repo quickstart (discover -> init -> enqueue -> ready-to-paste leaderPrompt)
  let out = ""
  const qCli = parseOrchestratorCli([
    "mission", "quickstart", repoDir,
    "--campaign", join(root, "quick-camp"),
    "--workers", "2",
    "--isolation", "off",
    "--json", "--compact",
  ])
  const qRes = await runMissionCommand(qCli, { stdout: (s) => { out += s }, deps: { gitExec: git } })
  assert.equal(qRes.exitCode, 0)
  const qParsed = JSON.parse(out)
  assert.equal(qParsed.ok, true)
  assert.equal(qParsed.simulate, false)
  assert.equal(qParsed.workers.length, 2)
  assert.equal(qParsed.rejectedCount, 0)
  assert.ok(qParsed.leaderPrompt.includes("已完成 Quickstart 预置"))

  // 2. Zero-cost --simulate end-to-end sandbox demo
  out = ""
  const simCli = parseOrchestratorCli([
    "mission", "quickstart",
    "--simulate",
    "--campaign", join(root, "sim-box"),
    "--json", "--compact",
  ])
  const simRes = await runMissionCommand(simCli, { stdout: (s) => { out += s }, deps: { gitExec: git } })
  assert.equal(simRes.exitCode, 0)
  const simParsed = JSON.parse(out)
  assert.equal(simParsed.ok, true)
  assert.equal(simParsed.simulate, true)
  assert.equal(simParsed.timeline.length, 6)
  assert.ok(simParsed.timeline.every((t) => t.ok === true))
  assert.equal(simParsed.completed.sTier.engineeringDepth, "s_tier")
  assert.equal(existsSync(simParsed.summaryFile), true)
  assert.equal(existsSync(simParsed.memoryFile), true)
})
