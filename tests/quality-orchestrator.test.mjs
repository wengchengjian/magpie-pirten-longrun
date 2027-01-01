import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"

import {
  acquireInstanceLock,
  assertContainerWorkerIsolation,
  buildQuickStartConfig,
  cleanupIdleRepos,
  compactProgressSnapshot,
  defaultGenerateTasks,
  defaultProbeAccount,
  formatHumanProgressLine,
  normalizeCampaignConfig,
  parseOrchestratorCli,
  planCampaign,
  resolveDefaultCampaignDir,
  resolveDefaultRepoCatalogPath,
  resumeCampaign,
  resolveOrchestratorAccounts,
  runCampaign,
  runContainerCodexWorker,
  runContainerShellCommand,
  runDenylistCommand,
  runTrackCommand,
  superviseCampaign,
  validateAccountIsolation,
  watchCampaign,
} from "../scripts/quality-orchestrator.mjs"
import { loadRepoDenylist, recordDeniedRepo } from "../src/repo-policy.mjs"
import { CONTAINER_INTERNAL_NETWORK } from "../src/container-sandbox.mjs"
import { isAccountSuspensionMessage, parseSuspensionRetryAt } from "../scripts/pirten-quality.mjs"
import {
  createRemoteQualityInspector,
  normalizeRepoIdentity,
  parseCliArgs as parseTaskRunnerCli,
  parseManifest,
  runTasks,
} from "../scripts/task-runner.mjs"

const NOW = Date.parse("2026-12-30T12:00:00.000Z")
const FINISHED_AT = new Date(NOW).toISOString()
const testGatewayDataDir = join(tmpdir(), `quality-orchestrator-gateway-${process.pid}`)
const testGatewayEnv = { MAGPIE_DATA_DIR: testGatewayDataDir }
const testGatewayKeys = new Map()

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", "utf8")
}

async function registerTestGatewayKeys(entries) {
  await mkdir(testGatewayDataDir, { recursive: true })
  for (const entry of entries) testGatewayKeys.set(entry.secret, entry)
  await writeJson(join(testGatewayDataDir, "caller-keys.json"), [...testGatewayKeys.values()].map(({ id, secret }) => ({
    id: `test-${id}`,
    secret,
    accounts: [`pirten-longrun/${id}`],
  })))
}

async function makeFixture(context, {
  taskIds = ["task-a", "task-b"],
  accounts = { a001: "Chrome/Profile 1", b002: "Chrome/Profile 2" },
  config = {},
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "quality-orchestrator-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const campaignDir = join(root, "campaign")
  await mkdir(campaignDir, { recursive: true })
  const repos = []
  const tasks = []
  for (const id of taskIds) {
    const cwd = join(root, "repos", id)
    await mkdir(cwd, { recursive: true })
    repos.push(cwd)
    tasks.push({
      id,
      cwd,
      prompt: `处理 ${id}`,
      model: "pirten-longrun/gpt-6.3-astra",
      effort: "low",
      timeoutMs: 60_000,
    })
  }
  const manifestPath = join(campaignDir, "tasks.json")
  await writeJson(manifestPath, { tasks })
  let effectiveAccounts = accounts
  const generatedGatewayKeys = []
  if (accounts && !Array.isArray(accounts) && Object.keys(accounts).length > 0
      && Object.values(accounts).every((value) => typeof value === "string")) {
    const keysDir = join(root, "gateway-keys")
    await mkdir(keysDir, { recursive: true })
    effectiveAccounts = {}
    for (const [id, profile] of Object.entries(accounts)) {
      const keyFile = join(keysDir, `${id}.key`)
      const secret = `gateway-key-${id}`
      await writeFile(keyFile, `${secret}\n`, "utf8")
      generatedGatewayKeys.push({ id, secret })
      effectiveAccounts[id] = { profile, gatewayKeyFile: keyFile }
    }
  }
  await registerTestGatewayKeys(generatedGatewayKeys)
  const effective = normalizeCampaignConfig({
    source: { type: "manifest", manifest: manifestPath },
    accounts: effectiveAccounts,
    maxRounds: 1,
    tasksPerRound: taskIds.length,
    concurrency: 1,
    isolation: "host",
    browserCreds: false,
    verifySession: true,
    commitChanges: false,
    maxReplacementsPerSlot: 3,
    pauseAfterFailures: 4,
    retryBaseMs: 1_000,
    retryMaxMs: 10_000,
    maxUnresolvedRetries: 2,
    maxWorkerCrashes: 3,
    probeTtlMs: 0,
    ...config,
  }, { campaignDir, baseDir: campaignDir })
  return { root, campaignDir, repos, tasks, manifestPath, config: effective, env: testGatewayEnv }
}

function taskFromManifest(manifest, id) {
  return manifest.tasks.find((task) => task.id === id)
}

function doneRecord(task, invocation, overrides = {}) {
  return {
    id: task.id,
    cwd: task.cwd,
    model: task.model,
    status: "done",
    attempts: 1,
    sessionId: "01a2c0d0-1111-7b50-bc49-7a5d9227f823",
    stage: "followup_done",
    quality: { ok: true, status: "complete", finishedAt: FINISHED_AT, reasons: [] },
    remoteQuality: {
      ok: true,
      applicable: true,
      status: "pass",
      verdict: "pass",
      finishedAt: FINISHED_AT,
      record: {
        recordedAt: FINISHED_AT,
        judgedAt: FINISHED_AT,
        verdict: "pass",
        accountSource: invocation.expectedAccountSource,
      },
      reasons: [],
    },
    commitStatus: "no_changes",
    error: null,
    finishedAt: FINISHED_AT,
    durationMs: 1_000,
    ...overrides,
  }
}

async function writeRunnerState(invocation, records) {
  const manifest = JSON.parse(await readFile(invocation.manifestPath, "utf8"))
  const existing = existsSync(invocation.statePath)
    ? JSON.parse(await readFile(invocation.statePath, "utf8"))
    : { version: 1, tasks: {} }
  for (const taskId of invocation.taskIds) {
    if (!records[taskId]) continue
    const task = taskFromManifest(manifest, taskId)
    if (!task) continue
    existing.tasks[taskId] = records[taskId](task, invocation)
  }
  await writeJson(invocation.statePath, existing)
  return { exitCode: 0, signal: null, stdout: "", stderr: "" }
}

function readyProbe({ account }) {
  return {
    ready: true,
    concurrency: 1,
    accountSource: `browser:${account.profile}`,
    authSource: `browser:${account.profile}`,
    expiresAt: "2099-01-01T00:00:00.000Z",
  }
}

test("多轮共用并发槽位，慢任务未结束时连续补位，按轮独立汇总", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["slow", "fast", "third", "fourth", "fifth", "sixth", "unused"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 2, maxRounds: 3, concurrency: 3, maxConcurrency: 3 },
  })
  const slow = Promise.withResolvers()
  const timeout = setTimeout(slow.resolve, 2_000)
  context.after(() => clearTimeout(timeout))
  const events = []
  const paths = new Set()
  const logs = new Set()
  const homes = new Map()
  const goCache = join(fixture.root, "go-build")
  const cached = join(goCache, "ab", "ab".repeat(32) + "-d")
  const inUse = join(goCache, "ab", "ab".repeat(32) + "-a")
  await mkdir(dirname(cached), { recursive: true })
  await writeFile(cached, "build")
  await writeFile(inUse, "live")
  const old = new Date(NOW - 2 * fixture.config.cleanup.minAgeMs)
  await utimes(cached, old, old)
  await utimes(inUse, new Date(NOW), new Date(NOW))
  let clock = NOW
  let duringOverlap
  let peak = 0
  const result = await runCampaign({
    campaignDir: fixture.campaignDir, config: fixture.config, env: { ...testGatewayEnv, GOCACHE: goCache },
    deps: {
      now: () => clock,
      probeAccount: (args) => ({ ...readyProbe(args), concurrency: 2 }),
      spawnTaskRunner: async (invocation) => {
        const [id] = invocation.taskIds
        events.push("start:" + id)
        homes.set(id, invocation.isolatedCodexHome)
        logs.add(invocation.logPath)
        paths.add(invocation.statePath)
        peak = Math.max(peak, paths.size)
        if (id === "slow") await slow.promise
        if (id === "third") clock += 2 * fixture.config.cleanup.minAgeMs
        if (id === "sixth") {
          duringOverlap = { old: existsSync(cached), inUse: existsSync(inUse) }
          slow.resolve()
        }
        const output = await writeRunnerState(invocation, { [id]: doneRecord })
        paths.delete(invocation.statePath)
        events.push("end:" + id)
        return output
      },
    },
  })
  assert.equal(peak, 2)
  assert.equal(logs.size, 6)
  for (const [id, home] of homes) {
    if (id !== "slow") assert.notEqual(home, homes.get("slow"))
  }
  assert.ok(events.indexOf("start:sixth") < events.indexOf("end:slow"), events.join(" "))
  assert.deepEqual(events.filter((event) => event.startsWith("start:")), [
    "start:slow", "start:fast", "start:third", "start:fourth", "start:fifth", "start:sixth",
  ])
  assert.equal(result.state.summary.tasksDone, 6)
  assert.deepEqual(duringOverlap, { old: false, inUse: true })
  assert.equal(existsSync(inUse), false)
  assert.equal(result.state.summary.cleanedBuildCacheBytes, 9)
  assert.ok(result.state.events.some((event) => event.removedBuildCacheBytes?.go === 5))
  assert.deepEqual(result.state.queue.map((task) => task.id), ["unused"])
  assert.deepEqual(result.state.rounds.map((round) => round.summary.activeDone), [2, 2, 2])
  for (const round of result.state.rounds) {
    const saved = JSON.parse(await readFile(join(fixture.campaignDir, round.roundId, "state.json"), "utf8"))
    assert.deepEqual(Object.keys(saved.tasks).sort(), round.tasks.map((task) => task.id).sort())
  }
})

test("空闲账号接手未启动的普通任务，指定账号的任务留在原账号", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["slow", "fast", "movable", "pinned"],
    config: { tasksPerRound: 4, maxConcurrency: 2 },
  })
  fixture.tasks[3].accountId = "a001"
  await writeJson(fixture.manifestPath, { tasks: fixture.tasks })
  const slow = Promise.withResolvers()
  const timeout = setTimeout(slow.resolve, 2_000)
  context.after(() => clearTimeout(timeout))
  const order = []
  const result = await runCampaign({
    campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv,
    deps: {
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        const [id] = invocation.taskIds
        order.push(id + "/" + invocation.accountId)
        if (id === "slow") await slow.promise
        if (id === "movable") slow.resolve()
        return writeRunnerState(invocation, { [id]: doneRecord })
      },
    },
  })
  assert.deepEqual(order, ["slow/a001", "fast/b002", "movable/b002", "pinned/a001"])
  const round = result.state.rounds[0]
  const saved = JSON.parse(await readFile(join(fixture.campaignDir, round.roundId, "state.json"), "utf8"))
  assert.equal(saved.tasks.movable.accountId, "b002")
  assert.equal(saved.tasks.pinned.accountId, "a001")
  assert.equal(saved.orchestrator.summary.activeDone, 4)
})

test("全局并发低于账号数时，空闲额度可交给有指定任务的账号", async (context) => {
  const fixture = await makeFixture(context, { config: { maxConcurrency: 1 } })
  fixture.tasks[0].accountId = "a001"
  fixture.tasks[1].accountId = "b002"
  await writeJson(fixture.manifestPath, { tasks: fixture.tasks })
  const order = []
  const result = await runCampaign({
    campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv,
    deps: {
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        order.push("start:" + invocation.accountId)
        const result = await writeRunnerState(invocation, { [invocation.taskIds[0]]: doneRecord })
        order.push("end:" + invocation.accountId)
        return result
      },
    },
  })
  assert.deepEqual(order, ["start:a001", "end:a001", "start:b002", "end:b002"])
  assert.equal(result.state.summary.tasksDone, 2)
  assert.equal(result.state.rounds[0].concurrency, 1)
})

test("跨轮停止等待所有在途任务，恢复时复检待核槽位并跳过已通过任务", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["pending", "passed", "queued"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 3, concurrency: 2, retryBaseMs: 0 },
  })
  const order = []
  const deps = {
    probeAccount: (args) => ({ ...readyProbe(args), concurrency: 2 }),
    spawnTaskRunner: async (invocation) => {
      const [id] = invocation.taskIds
      order.push(invocation.retryUnresolved ? "retry:" + id : id)
      if (id === "passed") await writeJson(join(fixture.campaignDir, "stop.request"), { reason: "pause" })
      if (order.length <= 2) {
        for (let i = 0; i < 200 && !existsSync(invocation.stopFile); i++) {
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        if (!existsSync(invocation.stopFile)) order.push("missing-stop")
      }
      return writeRunnerState(invocation, {
        [id]: id === "pending" && !invocation.retryUnresolved
          ? (task, inv) => doneRecord(task, inv, { remoteQuality: { ok: false, applicable: true, status: "pending" } })
          : doneRecord,
      })
    },
  }
  const stopped = await runCampaign({ campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv, deps })
  assert.equal(stopped.outcome, "stopped")
  assert.deepEqual(stopped.state.summary.startedTaskIds, ["pending", "passed"])
  assert.deepEqual(order, ["pending", "passed"])
  const resumed = await runCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(resumed.outcome, "completed")
  assert.equal(resumed.state.summary.tasksDone, 3)
  assert.deepEqual(order, ["pending", "passed", "retry:pending", "queued"])
})

test("账号探针和 task-runner 实际参数可执行，调度器向每个子进程只派一个任务", async (context) => {
  const fixture = await makeFixture(context, { accounts: { a001: "Chrome/Profile 1" } })
  const invocations = []
  const result = await runCampaign({
    campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: (args) => defaultProbeAccount({
        ...args,
        resolveAuth: () => ({ source: "browser:Chrome/Profile 1" }),
        fetchQuality: async () => ({ summary: { concurrency: 1 } }),
      }),
      spawnTaskRunner: async (invocation) => {
        invocations.push(parseTaskRunnerCli(invocation.args.slice(1)))
        return writeRunnerState(invocation, { "task-a": doneRecord, "task-b": doneRecord })
      },
    },
  })
  assert.equal(result.outcome, "completed", result.state.statusReason)
  assert.equal(invocations.length, 2)
  assert.ok(invocations.every((options) => options.apply && options.concurrency === 1))
})

test("多账号按独立 CODEX_HOME、状态目录和单账号 Profile 运行，且清除全局 token 覆盖", async (context) => {
  const fixture = await makeFixture(context)
  const invocations = []
  const env = {
    PATH: "C:\\bin",
    PIRTEN_AUTH_TOKEN: "global-token-must-not-leak",
    PIRTEN_AUTH_TOKEN_FILE: "global-token-file-must-not-leak",
    PIRTEN_BROWSER_PROFILE: "Chrome/Profile 9",
  }
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        invocations.push(invocation)
        return writeRunnerState(invocation, Object.fromEntries(
          invocation.taskIds.map((id) => [id, doneRecord]),
        ))
      },
    },
  })

  assert.equal(result.state.status, "completed")
  assert.equal(invocations.length, 2)
  const profiles = invocations.map((item) => {
    const index = item.args.indexOf("--browser-profile")
    return index >= 0 ? item.args[index + 1] : ""
  }).sort()
  assert.deepEqual(profiles, ["Chrome/Profile 1", "Chrome/Profile 2"])
  const gatewayKeyFiles = invocations.map((item) => {
    const index = item.args.indexOf("--gateway-api-key-file")
    return index >= 0 ? item.args[index + 1] : ""
  })
  assert.equal(new Set(gatewayKeyFiles).size, 2)
  for (const gatewayKeyFile of gatewayKeyFiles) {
    assert.match(gatewayKeyFile, /gateway-keys[\\/][ab]00[12]\.key$/)
  }
  for (const invocation of invocations) {
    assert.ok(!invocation.args.includes("--all-accounts"))
    assert.equal(invocation.env.PIRTEN_AUTH_TOKEN, undefined)
    assert.equal(invocation.env.PIRTEN_AUTH_TOKEN_FILE, undefined)
    assert.equal(invocation.env.PIRTEN_BROWSER_PROFILE, undefined)
    assert.ok(invocation.isolatedCodexHome.includes("accounts"))
    assert.ok(invocation.statePath.includes("accounts"))
    assert.match(invocation.expectedAccountSource, /^browser:Chrome\/Profile [12]$/)
    assert.notEqual(invocation.stopFile, "")
  }
  assert.notEqual(invocations[0].isolatedCodexHome, invocations[1].isolatedCodexHome)
  assert.notEqual(invocations[0].statePath, invocations[1].statePath)
  assert.equal(result.state.accounts.a001.gate, null)
  assert.equal(result.state.accounts.b002.gate, null)
  assert.equal(result.state.rounds.length, 1)
  assert.equal(result.state.rounds[0].summary.activeDone, 2)
  const saved = JSON.parse(await readFile(join(fixture.campaignDir, "orchestrator-state.json"), "utf8"))
  assert.equal(saved.status, "completed")
  assert.ok(saved.lastCleanup)
  const roundState = JSON.parse(await readFile(join(fixture.campaignDir, result.state.rounds[0].roundId, "state.json"), "utf8"))
  assert.deepEqual(roundState.orchestrator.libraryIds, ["task-a", "task-b"])
  assert.deepEqual(roundState.orchestrator.activeLibraryIds, ["task-a", "task-b"])
  assert.equal(roundState.orchestrator.libraries.length, 2)
  assert.equal(roundState.orchestrator.manifestTaskCount, 2)
  assert.match(roundState.orchestrator.concurrencySource, /a001|b002/)
  assert.equal(roundState.tasks["task-a"].accountId, "a001")
  assert.equal(roundState.tasks["task-b"].accountId, "b002")
  assert.equal(roundState.orchestrator.summary.remoteCounts.pass, 2)
})

test("账号映射必须 1 对 1，重复 Profile 在启动前拒绝", async (context) => {
  const fixture = await makeFixture(context)
  const config = normalizeCampaignConfig({
    ...fixture.config,
    accounts: {
      a001: "Chrome/Profile 1",
      b002: "chrome/profile 1",
    },
  }, { campaignDir: fixture.campaignDir, baseDir: fixture.campaignDir })
  assert.throws(
    () => resolveOrchestratorAccounts(config, { loadProfiles: () => ({}) }),
    /1-to-1|distinct|same browser profile/i,
  )
})

test("多账号隔离要求每账号独立 gatewayKeyFile，缺失、重复或关闭隔离均在启动前拒绝", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1 },
  })
  const probeAccount = () => { throw new Error("validation must fail before account probe") }

  const missing = normalizeCampaignConfig({
    ...fixture.config,
    accounts: { a001: "Chrome/Profile 1", b002: "Chrome/Profile 2" },
    isolation: "host",
  }, { campaignDir: join(fixture.root, "missing-keys"), baseDir: fixture.root })
  await assert.rejects(
    () => runCampaign({
      campaignDir: join(fixture.root, "missing-keys"),
      config: missing,
      env: testGatewayEnv,
      deps: { now: () => NOW, probeAccount },
    }),
    /gatewayKeyFile|gateway key/i,
  )

  const keysDir = join(fixture.root, "duplicate-keys")
  await mkdir(keysDir, { recursive: true })
  const keyA = join(keysDir, "a.key")
  const keyB = join(keysDir, "b.key")
  await writeFile(keyA, "same-gateway-key\n", "utf8")
  await writeFile(keyB, "same-gateway-key\n", "utf8")
  const duplicate = normalizeCampaignConfig({
    ...fixture.config,
    accounts: {
      a001: { profile: "Chrome/Profile 1", gatewayKeyFile: keyA },
      b002: { profile: "Chrome/Profile 2", gatewayKeyFile: keyB },
    },
    isolation: "host",
  }, { campaignDir: join(fixture.root, "duplicate-campaign"), baseDir: fixture.root })
  await assert.rejects(
    () => runCampaign({
      campaignDir: join(fixture.root, "duplicate-campaign"),
      config: duplicate,
      env: testGatewayEnv,
      deps: { now: () => NOW, probeAccount },
    }),
    /same Magpie gateway key|own gateway key/i,
  )

  const offKeyA = join(keysDir, "off-a.key")
  const offKeyB = join(keysDir, "off-b.key")
  await writeFile(offKeyA, "off-gateway-key-a\n", "utf8")
  await writeFile(offKeyB, "off-gateway-key-b\n", "utf8")
  const offIsolation = normalizeCampaignConfig({
    ...fixture.config,
    accounts: {
      a001: { profile: "Chrome/Profile 1", gatewayKeyFile: offKeyA },
      b002: { profile: "Chrome/Profile 2", gatewayKeyFile: offKeyB },
    },
    isolation: "off",
  }, { campaignDir: join(fixture.root, "off-campaign"), baseDir: fixture.root })
  await assert.rejects(
    () => runCampaign({
      campaignDir: join(fixture.root, "off-campaign"),
      config: offIsolation,
      env: testGatewayEnv,
      deps: { now: () => NOW, probeAccount },
    }),
    /isolated CODEX_HOME|isolation=off/i,
  )
})

test("campaign 账号支持每账号独立 apiKeyFile，并校验 key 后缀与重复 key", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-standalone-keys-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const keyA = join(root, "d699.key")
  const keyB = join(root, "a001.key")
  await writeFile(keyA, "sk-campaign-d699\n", "utf8")
  await writeFile(keyB, "sk-campaign-a001\n", "utf8")
  const campaignDir = join(root, "campaign")
  await mkdir(campaignDir, { recursive: true })
  const accounts = resolveOrchestratorAccounts({
    campaignDir,
    qualityMode: "strict",
    accounts: { d699: { apiKeyFile: keyA, authTokenFile: keyA } },
  }, { env: {}, loadProfiles: () => ({}) })
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].profile, "")
  assert.equal(accounts[0].apiKeyFile, keyA)
  assert.equal(accounts[0].gatewayKeyFile, null)
  validateAccountIsolation({ config: { qualityMode: "strict", isolation: "host" }, accounts, env: {} })

  const duplicate = resolveOrchestratorAccounts({
    campaignDir,
    qualityMode: "strict",
    accounts: {
      d699: { apiKeyFile: keyA },
      xd699: { apiKeyFile: keyA },
    },
  }, { env: {}, loadProfiles: () => ({}) })
  assert.throws(
    () => validateAccountIsolation({ config: { qualityMode: "strict", isolation: "host" }, accounts: duplicate, env: {} }),
    /same standalone Pirten API key/,
  )

  const mismatch = resolveOrchestratorAccounts({
    campaignDir,
    qualityMode: "strict",
    accounts: { d699: { apiKeyFile: keyB } },
  }, { env: {}, loadProfiles: () => ({}) })
  assert.throws(
    () => validateAccountIsolation({ config: { qualityMode: "strict", isolation: "host" }, accounts: mismatch, env: {} }),
    /worker_account_binding_mismatch/,
  )
  assert.throws(
    () => validateAccountIsolation({ config: { qualityMode: "lenient", isolation: "off" }, accounts: mismatch, env: {} }),
    /worker_account_binding_mismatch/,
  )
})

test("runCampaign 独立运行时账号向 task-runner 透传 api-key-file、runtime-state-dir 与账号后缀", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-standalone-run-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const keyFile = join(root, "d699.key")
  await writeFile(keyFile, "sk-campaign-run-d699\n", "utf8")
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { d699: { apiKeyFile: keyFile } },
    config: { qualityMode: "lenient", verifySession: true },
  })
  const invocations = []
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      spawnTaskRunner: async (invocation) => {
        invocations.push(invocation)
        return writeRunnerState(invocation, { "task-a": doneRecord })
      },
    },
  })
  assert.equal(result.outcome, "completed", result.state.statusReason)
  assert.equal(invocations.length, 1)
  const invocation = invocations[0]
  assert.equal(invocation.args[invocation.args.indexOf("--api-key-file") + 1], keyFile)
  assert.equal(invocation.args[invocation.args.indexOf("--key") + 1], "d699")
  assert.equal(
    invocation.args[invocation.args.indexOf("--runtime-state-dir") + 1],
    join(dirname(dirname(dirname(invocation.isolatedCodexHome))), "runtime-state"),
  )
  assert.equal(invocation.args.includes("--gateway-api-key-file"), false)
  assert.equal(invocation.args.includes("--browser-profile"), false)
  assert.equal(invocation.args.includes("--expected-account-source"), false)
  assert.equal(invocation.account.apiKeyFile, keyFile)
})

test("run 快速启动的 --account/--api-key-file 无需 accountProfiles 映射", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-standalone-quickstart-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const keyFile = join(root, "d699.key")
  await writeFile(keyFile, "sk-quickstart-d699\n", "utf8")
  const cli = parseOrchestratorCli([
    "run",
    "--campaign", join(root, "campaign"),
    "--account", "d699",
    "--api-key-file", keyFile,
    "--quality-mode", "lenient",
    "--tier", "s-tier",
    "--repos", "colinhacks/zod",
  ])
  const config = buildQuickStartConfig(cli, { env: {}, loadProfiles: () => ({}) })
  const accounts = resolveOrchestratorAccounts(config, { env: {}, loadProfiles: () => ({}) })
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].id, "d699")
  assert.equal(accounts[0].profile, "")
  assert.equal(accounts[0].apiKeyFile, keyFile)
  assert.equal(accounts[0].gatewayKeyFile, null)
})

test("run 快速启动只传 --api-key-file 时按 key 后缀推导单账号", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-standalone-single-key-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const keyFile = join(root, "d699.key")
  await writeFile(keyFile, "local-quickstart-d699\n", "utf8")
  const cli = parseOrchestratorCli([
    "run",
    "--campaign", join(root, "campaign"),
    "--api-key-file", keyFile,
    "--quality-mode", "lenient",
    "--tier", "s-tier",
    "--repos", "colinhacks/zod",
    "--isolation", "host",
  ])
  const config = buildQuickStartConfig(cli, { env: {}, loadProfiles: () => ({}) })
  const accounts = resolveOrchestratorAccounts(config, { env: {}, loadProfiles: () => ({}) })
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].id, "d699")
  assert.equal(accounts[0].apiKeyFile, keyFile)
  validateAccountIsolation({ config: { qualityMode: "lenient", isolation: "off" }, accounts, env: {} })
  const plan = planCampaign({ config, env: {}, deps: { loadProfiles: () => ({}) } })
  assert.equal(plan.ok, true, plan.errors.join("; "))
  assert.equal(plan.accountCount, 1)
})

test("runPriorClientSessionRepair 独立账号向 quality-repair 透传 key 与 runtime-state", async (context) => {
  const keyFile = join(tmpdir(), `orchestrator-repair-key-${process.pid}-${Date.now()}-d699.key`)
  context.after(() => rm(keyFile, { force: true }))
  await writeFile(keyFile, "sk-repair-prior-d699\n", "utf8")
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { d699: { apiKeyFile: keyFile } },
    config: {
      qualityMode: "strict",
      repairPriorSessions: true,
      maxRounds: 1,
      tasksPerRound: 1,
      concurrency: 1,
    },
  })
  const repairs = []
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: ({ account }) => ({
        ready: true,
        concurrency: 1,
        accountSource: `file:${join(fixture.root, "token.txt")}`,
        authSource: `file:${join(fixture.root, "token.txt")}`,
      }),
      runQualityRepair: ({ argv }) => {
        repairs.push(argv)
        return { exitCode: 0, report: { results: [] } }
      },
      spawnTaskRunner: (invocation) => writeRunnerState(invocation, { "task-a": doneRecord }),
    },
  })
  assert.equal(result.outcome, "completed", result.state.statusReason)
  assert.equal(repairs.length, 1)
  assert.equal(repairs[0][repairs[0].indexOf("--api-key-file") + 1], keyFile)
  assert.equal(repairs[0][repairs[0].indexOf("--key") + 1], "d699")
  assert.equal(
    repairs[0][repairs[0].indexOf("--runtime-state-dir") + 1],
    join(dirname(result.state.accounts.d699.isolatedCodexHome), "runtime-state"),
  )
})

test("失败任务自动替换并在同轮补位，随后继续下一轮", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a", "task-b", "task-c"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 2, maxReplacementsPerSlot: 3 },
  })
  const invocations = []
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        invocations.push(invocation)
        return writeRunnerState(invocation, {
          "task-a": (task, inv) => ({
            ...doneRecord(task, inv),
            status: "failed",
            error: "verifyCmd baseline failed (exit=1): inherited FORCE_COLOR",
            baselineExitCode: 1,
          }),
          "task-b": doneRecord,
          "task-c": doneRecord,
        })
      },
    },
  })

  assert.equal(result.state.status, "completed")
  assert.equal(result.state.rounds.length, 2)
  assert.equal(result.state.rounds[0].status, "completed_with_replacements")
  assert.equal(result.state.rounds[0].replacements.length, 1)
  assert.equal(result.state.rounds[0].replacements[0].failedTaskId, "task-a")
  assert.equal(result.state.rounds[0].replacements[0].replacementTaskId, "task-b")
  assert.deepEqual(invocations.map((item) => item.taskIds), [["task-a"], ["task-b"], ["task-c"]])
  assert.equal(result.state.rounds[1].summary.activeDone, 1)
})

test("换库和待核暂停跨轮生效，恢复时复用替换任务的槽位和会话目录", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["slow", "failed", "replacement", "next"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 3, concurrency: 2, maxUnresolvedRetries: 0 },
  })
  const slow = Promise.withResolvers()
  const timeout = setTimeout(slow.resolve, 2_000)
  context.after(() => clearTimeout(timeout))
  const calls = []
  let slowFinished = false
  const deps = {
    probeAccount: (args) => ({ ...readyProbe(args), concurrency: 2 }),
    spawnTaskRunner: async (invocation) => {
      const [id] = invocation.taskIds
      calls.push({ id, slowFinished, ...invocation })
      if (id === "slow") {
        await slow.promise
        slowFinished = true
      }
      const result = await writeRunnerState(invocation, {
        slow: doneRecord,
        failed: (task, inv) => doneRecord(task, inv, { status: "failed", error: "baseline failed" }),
        replacement: (task, inv) => doneRecord(task, inv, inv.retryUnresolved ? {} : {
          remoteQuality: { ok: false, applicable: true, status: "pending" },
        }),
        next: doneRecord,
      })
      if (id === "replacement") slow.resolve()
      return result
    },
  }
  const paused = await runCampaign({ campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv, deps })
  assert.equal(paused.outcome, "paused")
  assert.deepEqual(calls.map((call) => call.id), ["slow", "failed", "replacement"])
  assert.equal(calls[2].slowFinished, false)
  assert.equal(calls[1].roundId, calls[2].roundId)
  const resumed = await resumeCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(resumed.outcome, "completed")
  assert.deepEqual(calls.slice(3).map((call) => call.id), ["replacement", "next"])
  assert.equal(calls[3].retryUnresolved, true)
  assert.equal(calls[3].isolatedCodexHome, calls[2].isolatedCodexHome)
  assert.equal(calls[3].statePath, calls[2].statePath)
  assert.equal(resumed.state.summary.tasksDone, 3)
  assert.equal(resumed.state.summary.replacements, 1)
})

test("全部账号门禁阻塞时持久化等待，凭据恢复后自动继续", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    tasksPerRound: 1,
    config: { tasksPerRound: 1, maxRounds: 1, retryBaseMs: 1_000 },
  })
  let clock = NOW
  let ready = false
  const invocations = []
  const probe = ({ account }) => ready
    ? readyProbe({ account })
    : {
        ready: false,
        gate: {
          kind: "account_auth",
          message: "Pirten auth_token expired; sign in again",
          retryAt: new Date(NOW + 1_000).toISOString(),
        },
      }
  const deps = {
    now: () => clock,
    probeAccount: probe,
    spawnTaskRunner: async (invocation) => {
      invocations.push(invocation)
      return writeRunnerState(invocation, { "task-a": doneRecord })
    },
  }

  const first = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps,
  })
  assert.equal(first.state.status, "waiting_gate")
  assert.equal(invocations.length, 0)
  assert.equal(first.state.accounts.a001.gate.kind, "account_auth")
  assert.equal(first.state.accounts.b002.gate.kind, "account_auth")

  clock = NOW + 5_000
  ready = true
  const second = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps,
  })
  assert.equal(second.state.status, "completed")
  assert.equal(invocations.length, 1)
  assert.equal(invocations[0].taskIds[0], "task-a")
  assert.equal(second.state.accounts.a001.gate, null)
  assert.equal(second.state.accounts.b002.gate, null)
})

test("历史补轮复用 CLI 状态，远端通过只计一次，触限账号停止接新任务", async context => {
  const fixture = await makeFixture(context, { taskIds: ["ready"], config: { repairPriorSessions: true } })
  const tokenFile = join(fixture.root, "a001.token")
  fixture.config.accounts.a001.authTokenFile = tokenFile
  const statePath = join(fixture.root, "magpie-pirten-longrun", "quality-repair-state.json")
  const pass = { recorded_at: new Date(NOW).toISOString(), verdict: "pass", user_turns: 2, assistant_turns: 15 }
  await writeJson(statePath, { version: 1, records: {
    rec: { session_id: "old", outcome: "applied", client: "codex", account_key: "a001", account_source: "Chrome/Profile 1",
      finished_at: pass.recorded_at, final_user_turns: 2, final_assistant_turns: 15 },
  } })
  const calls = []
  const repairs = []
  const { state } = await runCampaign({
    campaignDir: fixture.campaignDir, config: fixture.config,
    env: { ...testGatewayEnv, MAGPIE_PIRTEN_LONGRUN_DIR: join(fixture.root, "magpie-pirten-longrun") },
    deps: {
      now: () => NOW,
      probeAccount: args => {
        const probe = readyProbe(args)
        const accountSource = args.account.id === "a001" ? "file:" + tokenFile : probe.accountSource
        return { ...probe, accountSource, records: [{ ...pass, account_source: accountSource }] }
      },
      runQualityRepair: ({ account, argv }) => {
        repairs.push([account.id, argv.includes("--state"), argv[argv.indexOf("--key") + 1]])
        return account.id === "a001"
          ? { exitCode: 1, report: { results: [{ status: "failed", reason: "HTTP 429", accountGate: "account_rate_limit" }] } }
          : { exitCode: 0, report: { results: [] } }
      },
      spawnTaskRunner: invocation => {
        calls.push(invocation.accountId)
        return writeRunnerState(invocation, { ready: doneRecord })
      },
    },
  })
  assert.equal(state.summary.sessionsRecovered, 1)
  const { records } = JSON.parse(await readFile(statePath, "utf8"))
  assert.equal(records.rec.outcome, "confirmed")
  assert.ok(records.rec.remote_key.endsWith("account=chrome/profile 1"))
  assert.deepEqual(repairs, [["a001", false, "a001"], ["b002", false, "b002"]])
  assert.deepEqual(calls, ["b002"])
  assert.equal(state.accounts.a001.gate.kind, "account_rate_limit")
})

test("历史补轮期间收到停止请求，当前账号结束后停止派发", async context => {
  const fixture = await makeFixture(context, { config: { repairPriorSessions: true } })
  const calls = []
  const { state } = await runCampaign({
    campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      runQualityRepair: async ({ account }) => {
        calls.push(account.id)
        await writeJson(join(fixture.campaignDir, "stop.request"), { reason: "stop repair" })
        return { exitCode: 0, report: { results: [] } }
      },
      spawnTaskRunner: () => assert.fail("unexpected dispatch after stop"),
    },
  })
  assert.equal(state.status, "stopped_gracefully")
  assert.deepEqual(calls, ["a001"])
})

test("普通 403 只让当前任务失败，同账号仍可派发后续任务", async context => {
  const { campaignDir, config } = await makeFixture(context, {
    taskIds: ["denied", "next"], accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1, maxReplacementsPerSlot: 1 },
  })
  const calls = []
  const result = await runCampaign({ campaignDir, config, env: testGatewayEnv, deps: {
    now: () => NOW, probeAccount: readyProbe,
    spawnTaskRunner: invocation => {
      calls.push(...invocation.taskIds)
      return writeRunnerState(invocation, {
        denied: (task, inv) => doneRecord(task, inv, { status: "failed", error: "HTTP 403 Forbidden, permission_error: model unavailable" }),
        next: doneRecord,
      })
    },
  } })
  assert.deepEqual(calls, ["denied", "next"])
  assert.equal(result.outcome, "completed")
})

test("模型安全审核 403 暂停按给定北京时间挂临时 gate，到点自动继续", async (context) => {
  assert.equal(
    isAccountSuspensionMessage("ERROR: 本次请求未通过模型安全审核，已退回。请改一下提示词再发，或新开会话。 (HTTP 403, permission_error)"),
    false,
  )
  assert.equal(
    isAccountSuspensionMessage("ERROR: 近期请求未通过模型安全审核，API 调用暂停到 07:32（北京时间），到点自动恢复。"),
    true,
  )
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1, retryBaseMs: 1_000 },
  })
  let clock = NOW
  let calls = 0
  const suspensionError = "followUp failed (exit=1): 403 Forbidden: Magpie Pirten 长程 LongRun: 近期请求未通过模型安全审核，API 调用暂停到 06:51（北京时间），到点自动恢复。"
  const deps = {
    now: () => clock,
    probeAccount: readyProbe,
    spawnTaskRunner: async (invocation) => {
      calls++
      return writeRunnerState(invocation, {
        "task-a": (task, inv) => doneRecord(task, inv, calls === 1
          ? { status: "failed", error: suspensionError, remoteQuality: null, commitStatus: null }
          : {}),
      })
    },
  }

  const first = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps,
  })
  assert.equal(first.state.status, "waiting_gate")
  assert.equal(calls, 1)
  assert.equal(first.state.accounts.a001.gate.kind, "account_suspension")
  assert.equal(first.state.accounts.a001.gate.requiresHuman, false)
  assert.equal(first.state.accounts.a001.gate.retryAt, "2026-12-30T22:51:00.000Z")
  assert.equal(first.state.summary.replacements, 0)

  clock = Date.parse("2026-12-30T22:51:00.000Z")
  const second = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps,
  })
  assert.equal(second.state.status, "completed")
  assert.equal(calls, 2)
  assert.equal(second.state.accounts.a001.gate, null)
})

test("账号暂停跨轮阻断新任务和中断会话恢复，到期后单槽成功再放开并发", async context => {
  const { campaignDir, config } = await makeFixture(context, {
    taskIds: ["pause", "interrupted", "next", "last"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 4, concurrency: 2, maxConcurrency: 2 },
  })
  let clock = NOW
  const calls = []
  const paused = Promise.withResolvers()
  const deps = {
    now: () => clock,
    probeAccount: args => {
      if (calls.length === 2) paused.resolve()
      return { ...readyProbe(args), concurrency: 2 }
    },
    spawnTaskRunner: async invocation => {
      const [id] = invocation.taskIds
      calls.push([id, invocation.account.maxConcurrency])
      if (id === "interrupted" && !invocation.retryFailed) await paused.promise
      const error = id === "pause" ? "API 调用暂停到 20:01（北京时间） (HTTP 403, permission_error)" : "turn1 timed out"
      return writeRunnerState(invocation, {
        [id]: (task, inv) => doneRecord(task, inv, clock === NOW
          ? { status: "failed", error, remoteQuality: null, quality: { ok: false, assistantTurns: 2 } }
          : {}),
      })
    },
  }
  const run = () => runCampaign({ campaignDir, config, env: testGatewayEnv, deps })
  const first = await run()
  assert.equal(first.state.accounts.a001.gate.kind, "account_suspension")
  assert.equal(first.state.events.some(e => e.type === "session_recovery_scheduled"), false)
  assert.deepEqual(calls, [["pause", 2], ["interrupted", 2]])
  clock += 60_000
  assert.equal((await run()).outcome, "completed")
  assert.deepEqual(calls.slice(2), [["pause", 1], ["interrupted", 2], ["next", 2], ["last", 2]])
})

test("先修复旧会话返回账号暂停时，同账号新任务等到截止时间再派发", async context => {
  const { campaignDir, config } = await makeFixture(context, {
    accounts: { a001: "Chrome/Profile 1" }, taskIds: ["next"], config: { repairPriorSessions: true },
  })
  let clock = NOW
  const calls = []
  const run = () => runCampaign({ campaignDir, config, env: testGatewayEnv, deps: {
    now: () => clock, probeAccount: readyProbe,
    runQualityRepair: () => ({ report: { results: [{ status: "failed", reason: "API 调用暂停到 20:01 (HTTP 403, permission_error)" }] } }),
    spawnTaskRunner: invocation => {
      calls.push(...invocation.taskIds)
      return writeRunnerState(invocation, { next: doneRecord })
    },
  } })
  assert.equal((await run()).outcome, "waiting")
  assert.deepEqual(calls, [])
  clock += 60_000
  assert.equal((await run()).outcome, "completed")
  assert.deepEqual(calls, ["next"])
})

test("宽松模式重启仍等待账号暂停到期，其他账号独立派发", async context => {
  const { campaignDir, config, tasks, manifestPath } = await makeFixture(context, {
    taskIds: ["pause", "waiting", "other"],
    config: { qualityMode: "lenient", concurrency: 1, maxConcurrency: 2 },
  })
  for (const task of tasks) task.accountId = task.id === "other" ? "b002" : "a001"
  await writeJson(manifestPath, { tasks })
  const calls = []
  const deps = {
    now: () => NOW,
    spawnTaskRunner: async invocation => {
      const [id] = invocation.taskIds
      calls.push(id)
      return writeRunnerState(invocation, {
        [id]: (task, inv) => doneRecord(task, inv, id === "pause" && !inv.retryFailed
          ? { status: "failed", error: "API 调用暂停到 20:01 (HTTP 403, permission_error)" }
          : {}),
      })
    },
  }
  const run = () => runCampaign({ campaignDir, config, env: testGatewayEnv, deps })
  assert.equal((await run()).outcome, "waiting")
  const again = await run()
  assert.equal(again.state.accounts.a001.gate.retryAt, "2026-12-30T12:01:00.000Z")
  assert.deepEqual(calls.sort(), ["other", "pause"])
})

test("容器门禁仅在显式预授权时自动安装，否则保持等待", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1, isolation: "container" },
  })
  let installed = false
  let installs = 0
  const mkDeps = () => ({
    now: () => NOW,
    probeAccount: readyProbe,
    checkSandbox: () => ({ fullyReady: installed, ready: true, imageExists: installed }),
    installSandbox: async () => {
      installs++
      installed = true
      return { ok: true }
    },
    spawnTaskRunner: async (invocation) => writeRunnerState(invocation, { "task-a": doneRecord }),
  })

  const waiting = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: mkDeps(),
  })
  assert.equal(waiting.state.status, "waiting_gate")
  assert.equal(waiting.state.gates.sandbox.kind, "sandbox_install_required")
  assert.equal(installs, 0)

  const authorizedConfig = normalizeCampaignConfig({
    ...fixture.config,
    autoInstallSandbox: true,
  }, { campaignDir: fixture.campaignDir, baseDir: fixture.campaignDir })
  const blocked = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: authorizedConfig,
    env: testGatewayEnv,
    deps: { ...mkDeps(), checkSandbox: () => ({ fullyReady: false, blocked: "请先安装 podman" }) },
  })
  assert.equal(blocked.state.gates.sandbox.message, "请先安装 podman")
  assert.equal(blocked.state.gates.sandbox.requiresHuman, true)
  assert.equal(installs, 0)

  const installedResult = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: authorizedConfig,
    env: testGatewayEnv,
    deps: mkDeps(),
  })
  assert.equal(installedResult.state.status, "completed")
  assert.equal(installs, 1)
  assert.equal(installedResult.state.gates.sandbox, null)
})

test("远端待核任务自动用 retry-unresolved 复检，不重复执行任务", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1, retryBaseMs: 0, maxUnresolvedRetries: 3 },
  })
  const invocations = []
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        invocations.push(invocation)
        if (invocations.length === 1) {
          return writeRunnerState(invocation, {
            "task-a": (task, inv) => doneRecord(task, inv, {
              remoteQuality: {
                ok: false,
                applicable: true,
                status: "ambiguous",
                verdict: null,
                record: null,
                reasons: ["multiple remote quality records near session completion"],
              },
              commitStatus: "deferred",
            }),
          })
        }
        return writeRunnerState(invocation, { "task-a": doneRecord })
      },
    },
  })

  assert.equal(result.state.status, "completed")
  assert.equal(invocations.length, 2)
  assert.ok(invocations[1].args.includes("--retry-unresolved"))
  assert.deepEqual(invocations[1].taskIds, ["task-a"])
  assert.equal(result.state.rounds[0].summary.unresolvedRetries, 1)
})

test("子进程崩溃后保留活动轮次，重启时从持久状态续跑而不新开轮", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1, retryBaseMs: 1_000 },
  })
  let clock = NOW
  let calls = 0
  const deps = {
    now: () => clock,
    probeAccount: readyProbe,
    spawnTaskRunner: async (invocation) => {
      calls++
      if (calls === 1) return { exitCode: 1, signal: null, stdout: "", stderr: "process crashed" }
      return writeRunnerState(invocation, { "task-a": doneRecord })
    },
  }

  const first = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps,
  })
  assert.equal(first.state.status, "waiting_gate")
  assert.ok(first.state.activeRound)
  assert.equal(first.state.activeRound.status, "running")
  const roundId = first.state.activeRound.roundId

  clock = NOW + 5_000
  const second = await runCampaign({
    campaignDir: fixture.campaignDir,
    env: testGatewayEnv,
    deps,
  })
  assert.equal(second.state.status, "completed")
  assert.equal(second.state.rounds.length, 1)
  assert.equal(second.state.rounds[0].roundId, roundId)
  assert.equal(calls, 2)
})

test("单槽位崩溃到达上限后，resume 在原账号重试并保留其他轮的结果", async (context) => {
  const fixture = await makeFixture(context, {
    config: { tasksPerRound: 1, maxRounds: 2, maxWorkerCrashes: 1 },
  })
  const calls = []
  const deps = {
    probeAccount: readyProbe,
    spawnTaskRunner: async (invocation) => {
      const [id] = invocation.taskIds
      calls.push(id + "/" + invocation.accountId)
      if (calls.length === 1) return { exitCode: 1, error: "crashed" }
      return writeRunnerState(invocation, { [id]: doneRecord })
    },
  }
  const paused = await runCampaign({ campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv, deps })
  assert.equal(paused.outcome, "paused")
  assert.equal(paused.state.gates.failure.kind, "worker_crash_limit")
  const resumed = await resumeCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(resumed.outcome, "completed")
  assert.deepEqual(calls, ["task-a/a001", "task-b/b002", "task-a/a001"])
  assert.equal(resumed.state.summary.tasksDone, 2)
  assert.equal(resumed.state.summary.tasksFailed, 0)
})

test("达到失败阈值时，即使没有换库额度也会暂停后续轮次", async (context) => {
  const fixture = await makeFixture(context, {
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 2, pauseAfterFailures: 1, maxReplacementsPerSlot: 0 },
  })
  const calls = []
  const deps = {
    probeAccount: readyProbe,
    spawnTaskRunner: async (invocation) => {
      calls.push(...invocation.taskIds)
      return writeRunnerState(invocation, {
        "task-a": (task, inv) => doneRecord(task, inv, { status: "failed", error: "baseline failed" }),
        "task-b": doneRecord,
      })
    },
  }
  const paused = await runCampaign({ campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv, deps })
  assert.equal(paused.outcome, "paused")
  assert.deepEqual(calls, ["task-a"])
  const resumed = await resumeCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(resumed.outcome, "completed")
  assert.equal(resumed.state.summary.tasksFailed, 1)
  assert.deepEqual(calls, ["task-a", "task-b"])
})

test("生成清单期间停止，保留候选队列且不开新轮或换库", async (context) => {
  for (const replacing of [false, true]) {
    const fixture = await makeFixture(context, {
      accounts: { a001: "Chrome/Profile 1" },
      config: { source: { type: "github-search" }, tasksPerRound: 1 },
    })
    const result = await runCampaign({
      campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv,
      deps: {
        probeAccount: readyProbe,
        generateTasks: async ({ state }) => {
          if (replacing && !state.roundSequence) return [fixture.tasks[0]]
          await writeJson(join(fixture.campaignDir, "stop.request"), { reason: "stop during generation" })
          return [fixture.tasks[1]]
        },
        spawnTaskRunner: (invocation) => writeRunnerState(invocation, {
          "task-a": (task, inv) => doneRecord(task, inv, { status: "failed", error: "baseline failed" }),
        }),
      },
    })
    assert.equal(result.outcome, "stopped")
    assert.equal(result.state.roundSequence, replacing ? 1 : 0)
    assert.equal(result.state.summary.replacements, 0)
    assert.deepEqual(result.state.queue.map((task) => task.id), ["task-b"])
  }
})

test("停止请求传播到 task-runner，保留已开始/未开始统计并归档 stop.request", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a", "task-b"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 2, maxRounds: 1, retryBaseMs: 1_000 },
  })
  const stopPath = join(fixture.campaignDir, "stop.request")
  let stopPropagated = false
  let liveStatus
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        await writeJson(stopPath, { reason: "operator stop", requestedAt: new Date(NOW).toISOString() })
        for (let i = 0; i < 200 && !existsSync(invocation.stopFile); i++) {
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        stopPropagated = existsSync(invocation.stopFile)
        liveStatus = JSON.parse(await readFile(join(fixture.campaignDir, "progress.json"), "utf8")).status
        return writeRunnerState(invocation, { "task-a": doneRecord })
      },
    },
  })

  assert.equal(stopPropagated, true)
  assert.equal(liveStatus, "stopping")
  assert.equal(result.state.status, "stopped_gracefully")
  assert.equal(result.state.stopReason, "operator stop")
  assert.equal(result.state.stopDecision, "stopped_gracefully")
  assert.equal(result.state.summary.startedTaskCount, 1)
  assert.deepEqual(result.state.summary.notStartedTaskIds, ["task-b"])
  assert.equal(existsSync(stopPath), false)
  const files = await readdir(fixture.campaignDir)
  assert.ok(files.some((name) => name.startsWith("stop.request.consumed-")))
})

test("远端结算账号来源与分配账号不一致时 fail-closed 暂停，不把错配任务当成功", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1, retryBaseMs: 1_000 },
  })
  let calls = 0
  const invocations = []
  const deps = {
    now: () => NOW,
    probeAccount: readyProbe,
    spawnTaskRunner: async (invocation) => {
      calls++
      invocations.push(invocation)
      return writeRunnerState(invocation, {
        "task-a": (task, inv) => doneRecord(task, inv, calls <= 2
          ? {
              remoteQuality: {
                ok: true,
                applicable: true,
                status: "pass",
                verdict: "pass",
                record: {
                  recordedAt: FINISHED_AT,
                  judgedAt: FINISHED_AT,
                  verdict: "pass",
                  accountSource: "browser:Chrome/Profile 2",
                },
                reasons: [],
              },
            }
          : calls === 3 ? {
              status: "failed", error: "remote quality check failed: account mismatch", remoteQuality: null,
            } : {}),
      })
    },
  }
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps,
  })

  assert.equal(result.state.status, "paused")
  assert.equal(result.state.accounts.a001.gate.kind, "account_mismatch")
  assert.match(result.state.accounts.a001.gate.message, /Chrome\/Profile 2.*Chrome\/Profile 1/)
  assert.equal(result.state.gates.failure.kind, "account_mismatch")
  assert.equal(result.state.rounds.length, 0)
  assert.equal(result.state.summary.roundsCompleted, 0)
  assert.equal(result.state.summary.tasksDone, 0)
  assert.ok(result.state.activeRound)
  assert.equal(result.state.activeRound.status, "paused_account_mismatch")
  assert.deepEqual(result.state.activeRound.summary.remoteCounts, { account_mismatch: 1 })
  assert.equal(result.state.activeRound.summary.pirtenPassed, 0)
  assert.equal(result.state.activeRound.summary.within5mPassed, 0)
  assert.equal(result.state.activeRound.slots[0].status, "retry_wait")
  const repeated = await runCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(repeated.state.status, "paused")
  assert.equal(calls, 1)
  const stillMismatch = await resumeCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(stillMismatch.state.status, "paused")
  assert.equal(stillMismatch.state.gates.failure.kind, "account_mismatch")
  assert.equal(calls, 2)
  assert.equal(invocations[1].retryUnresolved, true)
  assert.ok(invocations[1].args.includes("--retry-unresolved"))
  const errorOnly = await resumeCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(errorOnly.state.gates.failure.kind, "account_mismatch")
  const fixed = await resumeCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(fixed.state.status, "completed")
  assert.equal(fixed.state.rounds.length, 1)
  assert.equal(fixed.state.summary.roundsCompleted, 1)
  assert.equal(fixed.state.summary.tasksDone, 1)
  assert.equal(fixed.state.activeRound, null)
  assert.equal(calls, 4)
  assert.equal(invocations[3].retryUnresolved, true)
  assert.equal(invocations[3].statePath, invocations[0].statePath)
})

test("同轮账号错配和结算待核同时暂停，resume 一次复检两个原槽位", async (context) => {
  const fixture = await makeFixture(context, { config: { maxUnresolvedRetries: 0 } })
  const calls = []
  const deps = {
    probeAccount: readyProbe,
    spawnTaskRunner: async (invocation) => {
      const [id] = invocation.taskIds
      calls.push([id, invocation.retryUnresolved])
      if (invocation.retryUnresolved) return writeRunnerState(invocation, { [id]: doneRecord })
      return writeRunnerState(invocation, {
        "task-a": (task, inv) => doneRecord(task, inv, { status: "failed", error: "account mismatch", remoteQuality: null }),
        "task-b": (task, inv) => doneRecord(task, inv, { remoteQuality: { ok: false, applicable: true, status: "pending" } }),
      })
    },
  }
  const options = { campaignDir: fixture.campaignDir, env: testGatewayEnv, deps }
  const stopped = await runCampaign({
    ...options, config: fixture.config, deps: { ...deps, shouldStop: () => calls.length === 2 },
  })
  assert.equal(stopped.outcome, "stopped")
  assert.equal((await runCampaign(options)).outcome, "paused")
  const resumed = await resumeCampaign(options)
  assert.equal(resumed.outcome, "completed")
  assert.deepEqual(calls.slice(2), [["task-a", true], ["task-b", true]])
})

test("supervisor 在 worker 异常退出后重启，并在终态停止", async () => {
  let spawns = 0
  let clock = NOW
  const result = await superviseCampaign({
    campaignDir: join(tmpdir(), "quality-orchestrator-supervisor-test"),
    childArgs: ["daemon", "--campaign", "unused"],
    env: testGatewayEnv,
    deps: {
      now: () => clock,
      sleep: async (ms) => { clock += ms },
      spawnWorker: async () => {
        spawns++
        return { exitCode: spawns === 3 ? 0 : 1, signal: null }
      },
      readState: async () => ({ status: spawns >= 3 ? "completed" : "waiting_gate" }),
      isStopRequested: () => false,
      logger: () => {},
    },
  })
  assert.equal(spawns, 3)
  assert.equal(result.status, "completed")
  assert.equal(result.restarts, 2)
})

test("supervisor 遇到异主机新鲜锁判定 lock_lost 不重启，心跳过期后才允许重启", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "quality-orchestrator-supervisor-lock-"))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const lockPath = join(dir, "orchestrator.lock")
  await writeJson(lockPath, {
    pid: 424242,
    host: "OTHER-HOST",
    token: "remote-owner",
    startedAt: new Date(NOW).toISOString(),
    heartbeatAt: new Date(NOW).toISOString(),
  })
  let spawns = 0
  const fresh = await superviseCampaign({
    campaignDir: dir,
    childArgs: ["daemon", "--campaign", dir],
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      spawnWorker: async () => {
        spawns++
        return { exitCode: 1, signal: null }
      },
      readState: async () => ({ status: "waiting_gate" }),
      isStopRequested: () => false,
      maxRestarts: 2,
    },
  })
  assert.equal(fresh.status, "lock_lost")
  assert.equal(spawns, 1)

  await writeJson(lockPath, {
    pid: 424242,
    host: "OTHER-HOST",
    token: "remote-stale",
    startedAt: new Date(NOW - 120_000).toISOString(),
    heartbeatAt: new Date(NOW - 120_000).toISOString(),
  })
  spawns = 0
  const recovered = await superviseCampaign({
    campaignDir: dir,
    childArgs: ["daemon", "--campaign", dir],
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      spawnWorker: async () => {
        spawns++
        return { exitCode: 0, signal: null }
      },
      readState: async () => ({ status: "completed" }),
      isStopRequested: () => false,
      maxRestarts: 2,
    },
  })
  assert.equal(recovered.status, "completed")
  assert.equal(spawns, 1)
})

test("task-runner 支持 retry-unresolved 与 expected-account-source 参数和账号错配拒绝", async () => {
  const cli = parseTaskRunnerCli([
    "--retry-unresolved",
    "--expected-account-source", "browser:Chrome/Profile 2",
  ])
  assert.equal(cli.retryUnresolved, true)
  assert.equal(cli.expectedAccountSource, "browser:Chrome/Profile 2")

  const inspector = createRemoteQualityInspector({
    env: testGatewayEnv,
    browserProfile: "Chrome/Profile 2",
    expectedAccountSource: "browser:Chrome/Profile 2",
    resolveSessionProfile: () => ({ profile: "Chrome/Profile 2" }),
    resolveAuth: () => ({
      token: "synthetic-test-token",
      source: "browser:Chrome/Profile 2",
      exp: Math.floor(NOW / 1000) + 3600,
    }),
    check: async () => ({
      ok: true,
      applicable: true,
      status: "pass",
      verdict: "pass",
      sessionId: "s-1",
      finishedAt: FINISHED_AT,
      record: {
        recordedAt: FINISHED_AT,
        verdict: "pass",
        accountSource: "browser:Chrome/Profile 1",
      },
      reasons: [],
    }),
    now: () => NOW,
  })
  const mismatch = await inspector({
    sessionId: "s-1",
    task: { model: "pirten-longrun/gpt-6.3-astra" },
    quality: { finishedAt: FINISHED_AT },
  })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.status, "account_mismatch")
  assert.match(mismatch.reasons[0], /account/i)

  const ownerMismatchInspector = createRemoteQualityInspector({
    env: testGatewayEnv,
    browserProfile: "Chrome/Profile 2",
    expectedAccountSource: "browser:Chrome/Profile 2",
    resolveAuth: () => ({
      token: "synthetic-test-token",
      source: "browser:Chrome/Profile 2",
      exp: Math.floor(NOW / 1000) + 3600,
    }),
    resolveSessionProfile: () => ({ profile: "Chrome/Profile 1" }),
    check: async () => {
      throw new Error("remote check must not run after session owner mismatch")
    },
    now: () => NOW,
  })
  const ownerMismatch = await ownerMismatchInspector({
    sessionId: "s-owner-mismatch",
    task: { model: "pirten-longrun/gpt-6.3-astra" },
    quality: { finishedAt: FINISHED_AT },
  })
  assert.equal(ownerMismatch.ok, false)
  assert.equal(ownerMismatch.status, "account_mismatch")
  assert.match(ownerMismatch.reasons[0], /session owner profile/i)

  const missingOwnerInspector = createRemoteQualityInspector({
    env: testGatewayEnv,
    browserProfile: "Chrome/Profile 2",
    expectedAccountSource: "browser:Chrome/Profile 2",
    resolveAuth: () => ({
      token: "synthetic-test-token",
      source: "browser:Chrome/Profile 2",
      exp: Math.floor(NOW / 1000) + 3600,
    }),
    resolveSessionProfile: () => ({ profile: "" }),
    check: async () => {
      throw new Error("remote check must not run without a resolved session owner")
    },
    now: () => NOW,
  })
  const missingOwner = await missingOwnerInspector({
    sessionId: "s-owner-missing",
    task: { model: "pirten-longrun/gpt-6.3-astra" },
    quality: { finishedAt: FINISHED_AT },
  })
  assert.equal(missingOwner.ok, false)
  assert.equal(missingOwner.status, "account_mismatch")
  assert.match(missingOwner.reasons[0], /session owner profile/i)

  const throwingOwnerInspector = createRemoteQualityInspector({
    env: testGatewayEnv,
    browserProfile: "Chrome/Profile 2",
    expectedAccountSource: "browser:Chrome/Profile 2",
    resolveAuth: () => ({
      token: "synthetic-test-token",
      source: "browser:Chrome/Profile 2",
      exp: Math.floor(NOW / 1000) + 3600,
    }),
    resolveSessionProfile: () => { throw new Error("account binding cache unreadable") },
    check: async () => {
      throw new Error("remote check must not run when owner resolution fails")
    },
    now: () => NOW,
  })
  const throwingOwner = await throwingOwnerInspector({
    sessionId: "s-owner-throw",
    task: { model: "pirten-longrun/gpt-6.3-astra" },
    quality: { finishedAt: FINISHED_AT },
  })
  assert.equal(throwingOwner.ok, false)
  assert.equal(throwingOwner.status, "account_mismatch")
  assert.match(throwingOwner.reasons[0], /could not be verified/i)
})

test("其他账号的 short_trajectory 不触发续审，纠正账号后只复检原会话", async (context) => {
  const fixture = await makeFixture(context, { taskIds: ["single"] })
  const stateFile = join(fixture.campaignDir, "state.json")
  const expectedAccountSource = "browser:Chrome/Profile 1"
  let executions = 0
  let corrected = false
  const remoteQualityInspector = createRemoteQualityInspector({
    env: testGatewayEnv, expectedAccountSource,
    resolveSessionProfile: () => ({ profile: "Chrome/Profile 1" }),
    resolveAuth: () => ({ token: "test", source: expectedAccountSource }),
    check: async () => corrected
      ? { ok: true, applicable: true, status: "pass", verdict: "pass", record: { verdict: "pass", accountSource: expectedAccountSource } }
      : { ok: false, applicable: true, status: "fail",
          record: { accountSource: "browser:Chrome/Profile 2", reasonCode: "short_trajectory" } },
  })
  const run = (options = {}) => runTasks({
    tasks: fixture.tasks, stateFile, apply: true, retryUnresolved: corrected,
    expectedAccountSource, remoteQualityInspector, repoLedgerFile: fixture.config.repoLedgerFile,
    maxQualityContinuations: 1, diffReader: () => "",
    sessionInspector: async () => ({ ok: true, finishedAt: FINISHED_AT }),
    execRunner: async () => {
      executions++
      return { status: 0, stdout: "session id: 01a2c0d0-3333-7b50-bc49-7a5d9227f820", stderr: "" }
    },
    ...options,
  })
  assert.equal((await run()).failed, 1)
  assert.equal(executions, 1)
  const { tasks } = JSON.parse(await readFile(stateFile, "utf8"))
  assert.equal(tasks.single.remoteQuality.status, "account_mismatch")
  corrected = true
  assert.equal((await run()).done, 1)
  assert.equal(executions, 1)

  // A stored pass can also be rejected by the orchestrator after the runner exited.
  const saved = JSON.parse(await readFile(stateFile, "utf8"))
  saved.tasks.single.remoteQuality.record.accountSource = "browser:Chrome/Profile 2"
  await writeJson(stateFile, saved)
  for (const options of [{ remoteQualityInspector: null }, { sessionInspector: null }]) {
    const skipped = await run(options)
    assert.match(skipped.skipped[0].reason, /--verify-session/)
    assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")), saved)
  }
  const rechecked = await run()
  assert.equal(rechecked.done, 1, JSON.stringify(rechecked.skipped))
  const verified = JSON.parse(await readFile(stateFile, "utf8"))
  assert.equal(verified.tasks.single.remoteQuality.record.accountSource, expectedAccountSource)
  assert.equal(executions, 1)
  assert.equal((await run()).done, 0)
})

test("同账号慢验收期间的重叠结算先判待核，避免提前通过、换库或续审", async (context) => {
  const fixture = await makeFixture(context, { taskIds: ["slow", "pass", "fail", "short"] })
  const verifying = Promise.withResolvers()
  const release = Promise.withResolvers()
  let executions = 0
  const run = async (task) => {
    const stateFile = join(fixture.campaignDir, task.id, "state.json")
    await runTasks({
      tasks: [task], stateFile, apply: true, maxQualityContinuations: 1,
      expectedAccountSource: "browser:Chrome/Profile 1", repoLedgerFile: fixture.config.repoLedgerFile,
      execRunner: async () => ({ status: 0, stdout: "session id: 01a2c0d0-3333-7b50-bc49-7a5d9227f82" + executions++, stderr: "" }),
      shellRunner: async () => {
        verifying.resolve()
        await release.promise
        return { status: 0 }
      },
      diffReader: () => "",
      sessionInspector: async () => ({ ok: true, finishedAt: FINISHED_AT }),
      remoteQualityInspector: async () => {
        const ok = task.id === "slow" || task.id === "pass"
        return {
          ok, applicable: true, status: ok ? "pass" : "fail",
          record: { recordedAt: FINISHED_AT, reasonCode: task.id === "short" ? "short_trajectory" : "" },
        }
      },
    })
    return JSON.parse(await readFile(stateFile, "utf8")).tasks[task.id]
  }
  const [slow, ...fast] = fixture.tasks
  const pending = run({ ...slow, verifyCmd: "slow verification" })
  await verifying.promise
  const records = []
  try {
    for (const task of fast) records.push(await run(task))
  } finally {
    release.resolve()
    records.push(await pending)
  }
  assert.deepEqual(records.map((record) => record.remoteQuality.status), Array(4).fill("ambiguous"))
  assert.ok(records.every((record) => record.status === "done"))
  assert.equal(executions, 4)
  const ledger = JSON.parse(await readFile(fixture.config.repoLedgerFile, "utf8"))
  assert.ok(Object.values(ledger.repos).every((entry) => entry.status === "unresolved"))
})

test("独立槽位通过共享台账识别同账号结算歧义，待核任务可在原槽位复检", async (context) => {
  const fixture = await makeFixture(context, { taskIds: ["first", "second", "other"] })
  const checked = Promise.withResolvers()
  const checking = new Set()
  let executions = 0
  const run = async (task, retryUnresolved = false) => {
    const stateFile = join(fixture.campaignDir, task.id, "state.json")
    const result = await runTasks({
      tasks: [task], stateFile, apply: true, retryUnresolved,
      expectedAccountSource: task.id === "other" ? "browser:Chrome/Profile 2" : "browser:Chrome/Profile 1",
      repoLedgerFile: fixture.config.repoLedgerFile,
      execRunner: async () => ({ status: 0, stdout: "session id: 01a2c0d0-3333-7b50-bc49-7a5d9227f82" + executions++, stderr: "" }),
      diffReader: () => "",
      sessionInspector: async () => ({ ok: true, finishedAt: FINISHED_AT }),
      remoteQualityInspector: async () => {
        checking.add(task.id)
        if (checking.size === 3) checked.resolve()
        await checked.promise
        return { ok: true, applicable: true, status: "pass", verdict: "pass", record: { recordedAt: FINISHED_AT, verdict: "pass", accountSource: task.id === "other" ? "browser:Chrome/Profile 2" : "browser:Chrome/Profile 1" } }
      },
    })
    assert.equal(result.done, 1, JSON.stringify(result.skipped))
    return JSON.parse(await readFile(stateFile, "utf8")).tasks[task.id]
  }
  const [first, second, other] = await Promise.all(fixture.tasks.map((task) => run(task)))
  assert.equal(first.remoteQuality.status, "ambiguous")
  assert.equal(second.remoteQuality.status, "ambiguous")
  assert.equal(other.remoteQuality.status, "pass")
  const retried = await run(fixture.tasks[0], true)
  assert.equal(retried.attempts, 2)
  assert.equal(retried.remoteQuality.status, "ambiguous")
  assert.equal(executions, 3)
})

test("task-runner retry-unresolved 只复检原会话，不重新执行任务", async () => {
  const dir = await mkdtemp(join(tmpdir(), "task-runner-retry-unresolved-"))
  try {
    const repo = join(dir, "repo")
    await mkdir(repo, { recursive: true })
    const stateFile = join(dir, "state.json")
    await writeJson(stateFile, {
      version: 1,
      tasks: {
        "task-a": {
          id: "task-a",
          cwd: repo,
          model: "pirten-longrun/gpt-6.3-astra",
          status: "done",
          attempts: 1,
          sessionId: "01a2c0d0-1111-7b50-bc49-7a5d9227f823",
          stage: "followup_done",
          quality: { ok: true, status: "complete", finishedAt: FINISHED_AT, reasons: [] },
          remoteQuality: {
            ok: false,
            applicable: true,
            status: "ambiguous",
            verdict: null,
            record: null,
            reasons: ["multiple records"],
          },
          commitStatus: "deferred",
        },
      },
    })
    let remoteChecks = 0
    let executions = 0
    const tasks = [{
      id: "task-a",
      cwd: repo,
      prompt: "work",
      model: "pirten-longrun/gpt-6.3-astra",
      effort: "low",
      sandbox: null,
      timeoutMs: 60_000,
      verifyCmd: null,
      followUpPrompt: "review",
      repoUrl: null,
      commit: null,
      requireDiff: false,
      commitChanges: false,
    }]
    const result = await runTasks({
      tasks,
      stateFile,
      apply: true,
      retryUnresolved: true,
      sessionInspector: async () => ({
        ok: true,
        status: "complete",
        sessionId: "01a2c0d0-1111-7b50-bc49-7a5d9227f823",
        userTurns: 2,
        meaningfulUserTurns: 2,
        assistantTurns: 15,
        toolCalls: 1,
        finishedAt: FINISHED_AT,
        reasons: [],
      }),
      remoteQualityInspector: async () => {
        remoteChecks++
        return {
          ok: true,
          applicable: true,
          status: "pass",
          verdict: "pass",
          record: { verdict: "pass", accountSource: "browser:Chrome/Profile 2" },
          reasons: [],
        }
      },
      execRunner: async () => {
        executions++
        throw new Error("task must not execute again")
      },
      shellRunner: async () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(executions, 0)
    assert.equal(remoteChecks, 1)
    assert.equal(result.done, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("task-runner retry-unresolved 可复检因 account_mismatch 失败的已完成会话", async () => {
  const dir = await mkdtemp(join(tmpdir(), "task-runner-retry-account-mismatch-"))
  try {
    const repo = join(dir, "repo")
    await mkdir(repo, { recursive: true })
    const stateFile = join(dir, "state.json")
    await writeJson(stateFile, {
      version: 1,
      tasks: {
        "task-a": {
          id: "task-a",
          cwd: repo,
          model: "pirten-longrun/gpt-6.3-astra",
          status: "failed",
          attempts: 1,
          sessionId: "01a2c0d0-1111-7b50-bc49-7a5d9227f823",
          stage: "followup_done",
          quality: { ok: true, status: "complete", finishedAt: FINISHED_AT, reasons: [] },
          remoteQuality: {
            ok: false,
            applicable: true,
            status: "account_mismatch",
            verdict: null,
            record: null,
            reasons: ["remote quality record account browser:Chrome/Profile 2 does not match expected browser:Chrome/Profile 1"],
          },
          error: "remote quality check failed: account mismatch",
        },
      },
    })
    let remoteChecks = 0
    let executions = 0
    const tasks = [{
      id: "task-a",
      cwd: repo,
      prompt: "work",
      model: "pirten-longrun/gpt-6.3-astra",
      effort: "low",
      sandbox: null,
      timeoutMs: 60_000,
      verifyCmd: null,
      followUpPrompt: "review",
      repoUrl: null,
      commit: null,
      requireDiff: false,
      commitChanges: false,
    }]
    const result = await runTasks({
      tasks,
      stateFile,
      apply: true,
      retryUnresolved: true,
      sessionInspector: async () => ({
        ok: true,
        status: "complete",
        sessionId: "01a2c0d0-1111-7b50-bc49-7a5d9227f823",
        userTurns: 2,
        meaningfulUserTurns: 2,
        assistantTurns: 15,
        toolCalls: 1,
        finishedAt: FINISHED_AT,
        reasons: [],
      }),
      remoteQualityInspector: async () => {
        remoteChecks++
        return {
          ok: true,
          applicable: true,
          status: "pass",
          verdict: "pass",
          record: { verdict: "pass", accountSource: "browser:Chrome/Profile 1" },
          reasons: [],
        }
      },
      execRunner: async () => {
        executions++
        throw new Error("task must not execute again")
      },
      shellRunner: async () => ({ status: 0, stdout: "", stderr: "" }),
    })
    assert.equal(executions, 0)
    assert.equal(remoteChecks, 1)
    assert.equal(result.done, 1)
    assert.equal(result.failed, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("orchestrator CLI 校验与状态报告参数", () => {
  const run = parseOrchestratorCli([
    "daemon",
    "--campaign", "campaign",
    "--config", "campaign.json",
    "--quality-mode", "lenient",
    "--poll-ms", "5000",
  ])
  assert.equal(run.command, "daemon")
  assert.equal(run.campaign, "campaign")
  assert.equal(run.config, "campaign.json")
  assert.equal(run.qualityMode, "lenient")
  assert.equal(run.pollMs, 5000)
  const stop = parseOrchestratorCli(["stop", "--campaign", "campaign", "--reason", "maintenance"])
  assert.equal(stop.command, "stop")
  assert.equal(stop.reason, "maintenance")
  const cleanup = parseOrchestratorCli(["cleanup", "--campaign", "campaign"])
  assert.equal(cleanup.command, "cleanup")
  assert.throws(() => parseOrchestratorCli(["run", "--poll-ms", "0"]), /poll-ms/i)
  assert.throws(
    () => parseOrchestratorCli(["run", "--campaign", "campaign", "--tasks", "tasks.json", "--quality-mode", "loose"]),
    /qualityMode|strict|lenient/i,
  )
  const campaignDir = join(tmpdir(), "orchestrator-quality-mode-config")
  const source = { type: "manifest", manifest: join(campaignDir, "tasks.json") }
  assert.equal(normalizeCampaignConfig({ source }, { campaignDir }).qualityMode, "strict")
  assert.equal(normalizeCampaignConfig({ source, qualityMode: "lenient" }, { campaignDir }).qualityMode, "lenient")
  assert.throws(
    () => normalizeCampaignConfig({ source, qualityMode: "loose" }, { campaignDir }),
    /qualityMode|strict|lenient/i,
  )
})

test("编排器与清单拒绝隐式转换的提交开关、超时和自修复次数", () => {
  const campaignDir = join(tmpdir(), "orchestrator-option-validation")
  const source = { type: "manifest", manifest: join(campaignDir, "tasks.json") }
  const config = (fields) => normalizeCampaignConfig({ source, ...fields }, { campaignDir })
  for (const [field, value] of [["commitChanges", "false"], ["maxSelfCorrections", true], ["timeoutMs", [1000]]]) {
    const fields = { [field]: value }
    assert.throws(() => config(fields), new RegExp(field))
    assert.throws(() => parseManifest({
      defaults: fields,
      tasks: [{ id: "invalid", cwd: ".", prompt: "x" }],
    }), new RegExp(field))
  }
  assert.throws(() => config({ submitPr: "false" }), /submitPr/)
  assert.equal(config({ submitPr: true }).commitChanges, true)
  const valid = config({ submitPr: true, commitChanges: false, timeoutMs: "1000", maxSelfCorrections: "0" })
  assert.equal(valid.commitChanges, false)
  assert.equal(valid.timeoutMs, 1000)
  assert.equal(valid.maxSelfCorrections, 0)
})

test("快速启动和动态来源在分发前拒绝字符串布尔值", () => {
  const campaignDir = join(tmpdir(), "orchestrator-quick-options")
  const options = parseOrchestratorCli(["run", "--campaign", campaignDir, "--tasks", "tasks.json"])
  for (const field of ["commitChanges", "submitPr", "issueSearch", "refreshCatalog", "autoInstallSandbox"]) {
    assert.throws(() => buildQuickStartConfig({ ...options, [field]: "false" }), new RegExp(field))
  }
  const pool = parseOrchestratorCli(["run", "--campaign", campaignDir, "--repos", "demo/open-lib"])
  for (const field of ["githubSearch", "curatedRepos", "allAccounts", "qualityModeExplicit", "tierExplicit"]) {
    assert.throws(() => buildQuickStartConfig({ ...pool, [field]: "false" }, {
      loadProfiles: () => ({}),
      loadPausedKeys: () => [],
    }), new RegExp(field))
  }
  for (const type of ["github-search", "curated-pool"]) {
    const source = { type, allowVerifyCmd: "false" }
    assert.throws(() => normalizeCampaignConfig({ source }, { campaignDir }), /allowVerifyCmd/)
  }
  const noVerify = parseOrchestratorCli(["run", "--campaign", campaignDir, "--tasks", "tasks.json", "--no-verify-session"])
  assert.equal(buildQuickStartConfig(noVerify).verifySession, false)
})

test("track 分发路径同样拒绝非法提交开关和数值参数", async (context) => {
  const { campaignDir } = await makeFixture(context)
  const options = parseOrchestratorCli(["track", "demo/open-lib", "--campaign", campaignDir, "--once", "--interval-ms", "1000", "--json"])
  for (const [field, value] of [
    ["submitPr", "false"], ["trackAllowCopyleft", "false"], ["timeoutMs", [1000]], ["maxSelfCorrections", true],
    ["concurrency", [2]], ["trackMaxActivePrs", true], ["trackMaxPages", [2]], ["trackPlan", "false"],
    ["trackOnce", "false"], ["trackIncludeEnhancements", "false"], ["trackAllowHardwareIssues", "false"],
    ["intervalMs", [1000]], ["intervalExplicit", "false"], ["qualityModeExplicit", "false"], ["allAccounts", "false"],
  ]) {
    await assert.rejects(runTrackCommand({ ...options, [field]: value }, {
      deps: { shouldStop: () => true, loadProfiles: () => ({}), loadPausedKeys: () => [] },
      stdout: () => {},
    }), new RegExp(field))
  }
})

test("外部生成器写出的非法清单默认值不能被编排器配置掩盖", async (context) => {
  const fixture = await makeFixture(context, { config: { source: { type: "github-search" } } })
  const generate = (defaults) => defaultGenerateTasks({
    config: fixture.config,
    state: {},
    env: testGatewayEnv,
    limit: 1,
    deps: {
      spawnGenerator: async (bin, args) => {
        await writeJson(args[args.indexOf("--out") + 1], {
          defaults,
          tasks: [{ id: "external", cwd: fixture.repos[0], prompt: "review" }],
        })
        return { exitCode: 0 }
      },
    },
  })
  for (const [field, value] of [["commitChanges", "false"], ["timeoutMs", [1000]], ["maxSelfCorrections", true]]) {
    await assert.rejects(generate({ [field]: value }), new RegExp(field))
  }
  const { tasks } = await generate({ worktreeIsolated: true, maxSelfCorrections: "0" })
  assert.equal(tasks[0].worktreeIsolated, true)
  assert.equal(tasks[0].maxSelfCorrections, 0)
})

test("已规范化配置再次进入编排器时保留 Worker 的 --pr-ready 和 --no-verify-session", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["ready"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { submitPr: true, prReady: true, verifySession: false },
  })
  const workers = []
  await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      probeAccount: readyProbe,
      spawnTaskRunner: (invocation) => {
        const { prReady, verifySession } = parseTaskRunnerCli(invocation.args.slice(1))
        workers.push({ prReady, verifySession })
        return writeRunnerState(invocation, { ready: doneRecord })
      },
    },
  })
  assert.deepEqual(workers, [{ prReady: true, verifySession: false }])
})

test("动态生成的非法任务在写入 Worker 清单前被拒绝", async (context) => {
  for (const [field, value] of [["commitChanges", "false"], ["worktreeIsolated", "false"], ["stars", [1]]]) {
    const fixture = await makeFixture(context, {
      taskIds: ["invalid"],
      accounts: { a001: "Chrome/Profile 1" },
      config: { source: { type: "github-search" } },
    })
    let dispatched = false
    await assert.rejects(runCampaign({
      campaignDir: fixture.campaignDir,
      config: fixture.config,
      env: testGatewayEnv,
      deps: {
        probeAccount: readyProbe,
        generateTasks: () => [{ ...fixture.tasks[0], [field]: value }],
        spawnTaskRunner: (invocation) => {
          dispatched = true
          return writeRunnerState(invocation, { invalid: doneRecord })
        },
      },
    }), new RegExp(field))
    assert.equal(dispatched, false)
  }
})

test("宽松模式不调用远程账号探针，允许无浏览器 Profile，并透传 mode 到 task-runner", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: { gatewayKeyFile: "gateway-keys/a001.key" } },
    config: {
      qualityMode: "lenient",
      tasksPerRound: 1,
      maxRounds: 1,
    },
  })
  await mkdir(join(fixture.campaignDir, "gateway-keys"), { recursive: true })
  await writeFile(join(fixture.campaignDir, "gateway-keys", "a001.key"), "gateway-key-a001\n", "utf8")
  let probes = 0
  const invocations = []
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: () => {
        probes++
        throw new Error("lenient mode must not probe remote quality")
      },
      spawnTaskRunner: async (invocation) => {
        invocations.push(invocation)
        return writeRunnerState(invocation, {
          "task-a": (task, inv) => doneRecord(task, inv, {
            qualityMode: "lenient",
            quality: {
              ok: true,
              status: "complete",
              finishedAt: FINISHED_AT,
              userTurns: 3,
              meaningfulUserTurns: 3,
              assistantTurns: 23,
              toolCalls: 2,
              reasons: [],
            },
            remoteQuality: {
              ok: true,
              applicable: false,
              status: "skipped",
              verdict: null,
              record: null,
              reasons: [],
            },
          }),
        })
      },
    },
  })
  assert.equal(probes, 0)
  assert.equal(invocations.length, 1)
  const args = invocations[0].args
  assert.equal(args[args.indexOf("--quality-mode") + 1], "lenient")
  assert.ok(!args.includes("--browser-profile"))
  assert.ok(!args.includes("--expected-account-source"))
  assert.ok(!args.includes("--auth-token-file"))
  assert.equal(invocations[0].expectedAccountSource, "")
  assert.equal(result.state.status, "completed")
  assert.equal(result.state.config.qualityMode, "lenient")
  assert.equal(result.state.rounds[0].qualityMode, "lenient")
  assert.equal(result.state.rounds[0].summary.qualityMode, "lenient")
  assert.equal(result.state.rounds[0].summary.qualityPassed, 1)
  assert.equal(result.state.rounds[0].summary.within5m.passed, 1)
  const round = JSON.parse(await readFile(join(fixture.campaignDir, result.state.rounds[0].roundId, "round.json"), "utf8"))
  assert.equal(round.qualityMode, "lenient")
})

test("严格模式不会把远程 skipped 当通过，而是进入待核暂停", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: {
      qualityMode: "strict",
      tasksPerRound: 1,
      maxRounds: 1,
      maxUnresolvedRetries: 0,
    },
  })
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => writeRunnerState(invocation, {
        "task-a": (task, inv) => doneRecord(task, inv, {
          qualityMode: "strict",
          remoteQuality: {
            ok: true,
            applicable: false,
            status: "skipped",
            verdict: null,
            record: null,
            reasons: [],
          },
        }),
      }),
    },
  })
  assert.equal(result.state.status, "paused")
  assert.equal(result.state.gates.failure.kind, "remote_quality_unresolved")
  assert.equal(result.state.summary.tasksDone, 0)
})

for (const [status, innerVerdict] of [["pass", "fail"], ["fail", "pass"]]) {
  test(`严格模式下冲突的远端判定（${status}）在轮次统计和两份报告中均为未知`, async (context) => {
    const fixture = await makeFixture(context, {
      taskIds: ["conflict"],
      accounts: { a001: "Chrome/Profile 1" },
      config: { maxUnresolvedRetries: 0 },
    })
    const { state } = await runCampaign({
      campaignDir: fixture.campaignDir,
      config: fixture.config,
      env: testGatewayEnv,
      deps: {
        now: () => NOW,
        probeAccount: readyProbe,
        spawnTaskRunner: (invocation) => writeRunnerState(invocation, {
          conflict: (task, inv) => {
            const record = doneRecord(task, inv)
            record.remoteQuality.status = status
            record.remoteQuality.ok = status === "pass"
            record.remoteQuality.verdict = status
            record.remoteQuality.record.verdict = innerVerdict
            return record
          },
        }),
      },
    })
    assert.equal(state.gates.failure?.kind, "remote_quality_unresolved")
    const round = JSON.parse(await readFile(join(state.activeRound.dir, "round.json"), "utf8"))
    assert.equal(round.summary.qualityPassed, 0)
    assert.equal(round.summary.within5m.passed, 0)
    assert.deepEqual(round.summary.remoteCounts, { unknown: 1 })
    assert.equal(round.summary.pirtenPassed, 0)
    assert.equal(round.summary.pirtenTotal, 0)
    assert.match(await readFile(round.reportPath, "utf8"), /\| PASS \| unknown \|/)
    const accountReport = await readFile(round.accountsMeta.a001.reportPath, "utf8")
    assert.ok(accountReport.includes(`Remote quality: UNKNOWN (status=${status}, verdict=${innerVerdict}`))
  })
}

test("编排器分发和归档的清单保留布尔默认值、显式覆盖和质量门槛", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["inherit", "override"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { maxSelfCorrections: 4 },
  })
  const flags = { worktreeIsolated: true, allowCopyleft: true, unboundedBudget: true }
  const overrides = { worktreeIsolated: false, allowCopyleft: false, unboundedBudget: false }
  await writeJson(fixture.manifestPath, {
    defaults: { ...flags, minToolCalls: 3 },
    tasks: [fixture.tasks[0], { ...fixture.tasks[1], ...overrides, stars: 0, maxSelfCorrections: 0 }],
  })
  const workerPaths = []
  const workerLimits = {}
  const { state } = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: (invocation) => {
        workerPaths.push(invocation.manifestPath)
        workerLimits[invocation.taskIds[0]] = parseTaskRunnerCli(invocation.args.slice(1)).maxSelfCorrections
        return writeRunnerState(invocation, { inherit: doneRecord, override: doneRecord })
      },
    },
  })
  assert.equal(state.status, "completed")
  assert.equal(workerPaths.length, 2)
  assert.deepEqual(workerLimits, { inherit: 4, override: 0 })
  const round = JSON.parse(await readFile(join(fixture.campaignDir, state.rounds[0].roundId, "round.json"), "utf8"))
  for (const path of [...workerPaths, round.manifestPath, round.accountsMeta.a001.manifestPath]) {
    const { tasks } = parseManifest(JSON.parse(await readFile(path, "utf8")))
    for (const task of tasks) {
      const { worktreeIsolated, allowCopyleft, unboundedBudget, stars } = task
      assert.deepEqual(
        { worktreeIsolated, allowCopyleft, unboundedBudget, stars },
        task.id === "inherit" ? { ...flags, stars: null } : { ...overrides, stars: 0 },
        path,
      )
      assert.equal(task.qualityThresholds.baseMinToolCalls, 3, path)
      assert.equal(task.maxSelfCorrections, task.id === "inherit" ? 4 : 0, path)
    }
  }
})

test("编排器重写清单时保留任务自定义质量门槛", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { qualityMode: "lenient", tasksPerRound: 1, maxRounds: 1 },
  })
  const raw = JSON.parse(await readFile(fixture.manifestPath, "utf8"))
  raw.tasks[0] = { ...raw.tasks[0], minAssistants: 20, maxAssistants: 60, minToolCalls: 3 }
  await writeJson(fixture.manifestPath, raw)
  let writtenManifest = null
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      spawnTaskRunner: async (invocation) => {
        writtenManifest = JSON.parse(await readFile(invocation.manifestPath, "utf8"))
        return writeRunnerState(invocation, {
          "task-a": (task, inv) => doneRecord(task, inv, {
            qualityMode: "lenient",
            remoteQuality: { ok: false, applicable: false, status: "skipped", verdict: null, record: null, reasons: [] },
          }),
        })
      },
    },
  })
  assert.equal(result.state.status, "completed")
  assert.deepEqual({
    minAssistants: writtenManifest.tasks[0].minAssistants,
    maxAssistants: writtenManifest.tasks[0].maxAssistants,
    minToolCalls: writtenManifest.tasks[0].minToolCalls,
  }, { minAssistants: 20, maxAssistants: 60, minToolCalls: 3 })
})

test("编排器未显式配置任务工具门槛时保留 CLI 配置优先级", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { qualityMode: "lenient", tasksPerRound: 1, maxRounds: 1, minSessionToolCalls: 4 },
  })
  let writtenManifest = null
  let invocationArgs = null
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      spawnTaskRunner: async (invocation) => {
        invocationArgs = invocation.args
        writtenManifest = JSON.parse(await readFile(invocation.manifestPath, "utf8"))
        return writeRunnerState(invocation, {
          "task-a": (task, inv) => doneRecord(task, inv, {
            qualityMode: "lenient",
            remoteQuality: { ok: false, applicable: false, status: "skipped", verdict: null, record: null, reasons: [] },
          }),
        })
      },
    },
  })
  assert.equal(result.state.status, "completed")
  assert.equal(Object.hasOwn(writtenManifest.tasks[0], "minToolCalls"), false)
  assert.equal(invocationArgs[invocationArgs.indexOf("--min-session-tool-calls") + 1], "4")
})

test("活动轮次的质量模式在启动时固定，重载配置只影响后续轮次", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: {
      qualityMode: "strict",
      tasksPerRound: 1,
      maxRounds: 1,
      maxUnresolvedRetries: 0,
    },
  })
  let spawns = 0
  const invocations = []
  const spawnUnresolved = async (invocation) => {
    spawns++
    invocations.push(invocation)
    return writeRunnerState(invocation, {
      "task-a": (task, inv) => doneRecord(task, inv, {
        qualityMode: "strict",
        remoteQuality: {
          ok: false,
          applicable: true,
          status: "ambiguous",
          verdict: null,
          record: null,
          reasons: ["multiple sessions"],
        },
        commitStatus: "deferred",
        qualityGatePassed: false,
      }),
    })
  }
  const first = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: spawnUnresolved,
    },
  })
  assert.equal(first.state.status, "paused")
  assert.equal(first.state.activeRound.qualityMode, "strict")
  const resumed = await resumeCampaign({
    campaignDir: fixture.campaignDir,
    config: { ...fixture.config, qualityMode: "lenient" },
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: spawnUnresolved,
    },
  })
  assert.equal(resumed.state.status, "paused")
  assert.equal(resumed.state.config.qualityMode, "lenient")
  assert.equal(resumed.state.activeRound.qualityMode, "strict")
  assert.equal(resumed.state.activeRound.summary.qualityMode, "strict")
  assert.equal(spawns, 2)
  for (const invocation of invocations) {
    assert.equal(invocation.args[invocation.args.indexOf("--quality-mode") + 1], "strict")
  }
})

function initSyncedRepo(cwd) {
  const git = (...args) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd })
  git("init", "-q")
  git("add", ".")
  git("commit", "--allow-empty", "-qm", "base")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  return git
}

test("清理保护未跟踪、暂存、本地分支与无法确认 Git 状态的目录", async (context) => {
  const { campaignDir, config } = await makeFixture(context, { config: {
    cleanup: { idleMs: 60_000, minAgeMs: 1000, maxRepos: 1, tempFiles: false },
  } })
  const managedRepos = {}
  for (const name of ["untracked", "staged", "local", "branch", "unknown", "clean"]) {
    const cwd = join(config.reposDir, name)
    const repoKey = "remote:github.com/org/" + name
    managedRepos[repoKey] = { repoKey, repoUrl: "https://github.com/org/" + name, cwd }
    await mkdir(cwd, { recursive: true })
    if (name === "unknown") continue
    const git = initSyncedRepo(cwd)
    if (name === "clean") continue
    await writeFile(join(cwd, "work.txt"), "local")
    if (name === "untracked") git("config", "status.showUntrackedFiles", "no")
    else git("add", "work.txt")
    if (name === "local" || name === "branch") git("commit", "-qm", "local")
    if (name === "branch") git("checkout", "-q", "--detach", "origin/main")
  }
  const state = { campaignDir, config, managedRepos }
  const result = cleanupIdleRepos({ state, now: () => Date.now() + 5000, env: testGatewayEnv })
  assert.deepEqual(result.removedRepos.map(item => item.repoKey), ["remote:github.com/org/clean"])
  const idle = cleanupIdleRepos({ state, now: () => Date.now() + 120_000, env: testGatewayEnv })
  assert.deepEqual(idle.removedRepos, [])
  assert.equal(Object.keys(state.managedRepos).length, 5)
})

test("空闲仓库与过期临时副本按托管台账清理，活动、排队、失败现场与持锁仓库保留", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["seed"],
    accounts: { a001: "Chrome/Profile 1" },
    config: {
      cleanup: {
        enabled: true,
        idleMs: 1_000,
        minAgeMs: 1_000,
        maxRepos: 20,
        keepFailed: true,
        tempFiles: true,
      },
    },
  })
  const reposRoot = join(fixture.campaignDir, "repos")
  const oldDate = new Date(NOW - 10_000)
  const dirs = {}
  for (const name of ["idle", "failed", "queued", "active", "fresh", "locked"]) {
    dirs[name] = join(reposRoot, `owner--${name}`)
    await mkdir(dirs[name], { recursive: true })
    await writeFile(join(dirs[name], "README.md"), name, "utf8")
    if (name === "idle") initSyncedRepo(dirs[name])
    if (name !== "fresh") await utimes(dirs[name], oldDate, oldDate)
  }
  const lockedKey = "remote:github.com/owner/locked"
  const lockDir = join(
    tmpdir(),
    "magpie-task-runner-locks",
    `${createHash("sha256").update(`repo:${lockedKey}`).digest("hex")}.lock`,
  )
  await writeJson(join(lockDir, "owner-test.json"), {
    pid: process.pid,
    host: hostname(),
    token: "test",
    ticket: 1,
    taskId: "live-lock-task",
  })
  context.after(() => rm(lockDir, { recursive: true, force: true }))
  const ledgerPath = join(fixture.campaignDir, "repo-ledger.json")
  await writeJson(ledgerPath, {
    version: 1,
    repos: {
      "remote:github.com/owner/idle": {
        repoKey: "remote:github.com/owner/idle",
        repoUrl: "https://github.com/owner/idle.git",
        cwd: dirs.idle,
        status: "done",
        updatedAt: oldDate.toISOString(),
      },
      "remote:github.com/owner/failed": {
        repoKey: "remote:github.com/owner/failed",
        repoUrl: "https://github.com/owner/failed.git",
        cwd: dirs.failed,
        status: "failed",
        updatedAt: oldDate.toISOString(),
      },
    },
  })
  const config = normalizeCampaignConfig({
    ...fixture.config,
    repoLedgerFile: ledgerPath,
    reposDir: reposRoot,
  }, { campaignDir: fixture.campaignDir, baseDir: fixture.campaignDir })
  const state = {
    campaignDir: fixture.campaignDir,
    config,
    summary: {},
    queue: [{ id: "queued-task", cwd: dirs.queued, repoUrl: "https://github.com/owner/queued.git" }],
    activeRound: { tasks: [{ id: "active-task", cwd: dirs.active, repoUrl: "https://github.com/owner/active.git" }] },
    managedRepos: Object.fromEntries(["idle", "failed", "queued", "active", "fresh", "locked"].map((name) => [
      `remote:github.com/owner/${name}`,
      {
        repoKey: `remote:github.com/owner/${name}`,
        repoUrl: `https://github.com/owner/${name}.git`,
        cwd: dirs[name],
        registeredAt: oldDate.toISOString(),
        lastUsedAt: name === "fresh" ? new Date(NOW).toISOString() : oldDate.toISOString(),
      },
    ])),
  }
  const staleTemp = join(fixture.campaignDir, "orchestrator-state.json.123.tmp")
  await writeFile(staleTemp, "stale", "utf8")
  await utimes(staleTemp, oldDate, oldDate)

  const result = cleanupIdleRepos({ state, config, now: () => NOW, env: testGatewayEnv })
  assert.deepEqual(result.removedRepos.map((item) => item.repoKey), ["remote:github.com/owner/idle"])
  assert.ok(result.removedTempFiles.includes(staleTemp))
  assert.equal(existsSync(dirs.idle), false)
  assert.equal(existsSync(staleTemp), false)
  for (const name of ["failed", "queued", "active", "fresh", "locked"]) {
    assert.equal(existsSync(dirs[name]), true, `${name} should be retained`)
  }
  assert.equal(state.summary.cleanedRepos, 1)
  assert.ok(state.lastCleanup)
})

test("手动 cleanup 按工具回收编译缓存，保留新文件、依赖和链接目标，重复执行不重复计数", async (context) => {
  const { root, campaignDir, config } = await makeFixture(context, {
    accounts: { a001: "Chrome/Profile 1" },
    config: { cleanup: { tempFiles: false } },
  })
  const env = {
    ...process.env,
    GOCACHE: join(root, "go-build"),
    GOMODCACHE: join(root, "mod"),
    SCCACHE_DIR: join(root, "sccache"),
    ZIG_GLOBAL_CACHE_DIR: join(root, "zig"),
    NODE_COMPILE_CACHE: join(root, "node-compile-cache"),
    NODE_DISABLE_COMPILE_CACHE: "1",
  }
  const state = { version: 1, campaignDir, config, accounts: {}, rounds: [], queue: [], source: {}, gates: {} }
  const hash = "a".repeat(64)
  const expired = [
    join(env.GOCACHE, "aa", hash + "-a"),
    join(env.GOCACHE, "aa", hash + "-d", "main.exe"),
    join(env.SCCACHE_DIR, "a", "a", hash),
    join(env.SCCACHE_DIR, "preprocessor", "a", "a", "a", hash),
    join(env.ZIG_GLOBAL_CACHE_DIR, "o", hash.slice(0, 32), "main.o"),
    join(env.NODE_COMPILE_CACHE, "v24.16.0-x64-a703cd0d", "abcdef01"),
    join(campaignDir, "accounts", "a001", "isolated-codex-home", "tmp", "node-compile-cache", "v24.16.0-x64-a703cd0d", "abcdef02"),
  ]
  const retained = [
    join(env.GOCACHE, "aa", "notes.txt"),
    join(env.GOMODCACHE, "bb", "b".repeat(64) + "-d"),
    join(env.ZIG_GLOBAL_CACHE_DIR, "p", hash.slice(0, 32), "source.zig"),
  ]
  const old = new Date(Date.now() - 2 * config.cleanup.minAgeMs)
  for (const file of [...expired, ...retained]) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, "data")
    await utimes(file, old, old)
    await utimes(dirname(file), old, old)
  }
  await symlink(join(env.GOMODCACHE, "bb"), join(env.GOCACHE, "bb"), "junction")
  const fresh = join(env.GOCACHE, "aa", "a".repeat(63) + "b-d")
  await writeFile(fresh, "fresh")
  const container = cleanupIdleRepos({ state, config: { ...config, isolation: "container" }, env })
  assert.equal(container.buildCachesSkipped, "container")
  const busy = { ...state, activeRound: { inFlight: { a001: { pid: process.pid } } } }
  assert.equal(cleanupIdleRepos({ state: busy, env }).buildCachesSkipped, "unknown_worker_start")
  for (const file of expired) assert.ok(existsSync(file), file)

  await writeJson(join(campaignDir, "orchestrator-state.json"), state)
  const cleanup = () => JSON.parse(execFileSync(process.execPath, [
    "scripts/quality-orchestrator.mjs", "cleanup", "--campaign", campaignDir, "--json",
  ], { env, encoding: "utf8" }))
  const result = cleanup()
  for (const file of expired) assert.equal(existsSync(file), false, file)
  for (const file of [...retained, fresh]) assert.ok(existsSync(file), file)
  assert.deepEqual(result.removedBuildCacheBytes, { go: 8, sccache: 8, zig: 4, node: 8 })
  const progress = JSON.parse(await readFile(join(campaignDir, "progress.json"), "utf8"))
  assert.deepEqual(progress.lastCleanup, result)
  assert.deepEqual(cleanup().removedBuildCacheBytes, {})
  cleanupIdleRepos({ state, config: { ...config, cleanup: { tempFiles: false } }, env })
  assert.ok(existsSync(fresh), "缺少 minAgeMs 时仍应保留近期缓存")
})

test("cleanup 超过 maxRepos 时只淘汰最旧且已过最小保护期的托管成功仓库", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["seed"],
    accounts: { a001: "Chrome/Profile 1" },
    config: {
      cleanup: {
        enabled: true,
        idleMs: 60_000,
        minAgeMs: 1_000,
        maxRepos: 2,
        keepFailed: true,
        tempFiles: false,
      },
    },
  })
  const reposRoot = join(fixture.campaignDir, "repos")
  const dirs = []
  for (let index = 0; index < 3; index++) {
    const dir = join(reposRoot, `owner--repo-${index}`)
    dirs.push(dir)
    await mkdir(dir, { recursive: true })
    initSyncedRepo(dir)
    const ageMs = 5_000 - index * 1_000
    await utimes(dir, new Date(NOW - ageMs), new Date(NOW - ageMs))
  }
  const config = normalizeCampaignConfig({
    ...fixture.config,
    reposDir: reposRoot,
  }, { campaignDir: fixture.campaignDir, baseDir: fixture.campaignDir })
  const state = {
    campaignDir: fixture.campaignDir,
    config,
    summary: {},
    managedRepos: Object.fromEntries(dirs.map((cwd, index) => {
      const key = `remote:github.com/owner/repo-${index}`
      return [key, {
        repoKey: key,
        repoUrl: `https://github.com/owner/repo-${index}.git`,
        cwd,
        registeredAt: new Date(NOW - 5_000).toISOString(),
        lastUsedAt: new Date(NOW - 5_000 + index * 1_000).toISOString(),
      }]
    })),
  }
  const result = cleanupIdleRepos({ state, config, now: () => NOW, env: testGatewayEnv })
  assert.deepEqual(result.removedRepos.map((item) => item.repoKey), ["remote:github.com/owner/repo-0"])
  assert.equal(result.removedRepos[0].reason, "max_repos")
  assert.equal(existsSync(dirs[0]), false)
  assert.equal(existsSync(dirs[1]), true)
  assert.equal(existsSync(dirs[2]), true)
})

test("cleanup 保留 paused 轮次与 retry_wait 槽位仓库，即使台账 done 且 keepFailed=false", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["seed"],
    accounts: { a001: "Chrome/Profile 1" },
    config: {
      cleanup: {
        enabled: true,
        idleMs: 1_000,
        minAgeMs: 0,
        maxRepos: 0,
        keepFailed: false,
        tempFiles: false,
      },
    },
  })
  const reposRoot = join(fixture.campaignDir, "repos")
  const oldDate = new Date(NOW - 10_000)
  const pausedDir = join(reposRoot, "owner--paused")
  const historicDir = join(reposRoot, "owner--historic-paused")
  await mkdir(pausedDir, { recursive: true })
  await mkdir(historicDir, { recursive: true })
  await utimes(pausedDir, oldDate, oldDate)
  await utimes(historicDir, oldDate, oldDate)
  const ledgerPath = join(fixture.campaignDir, "repo-ledger.json")
  await writeJson(ledgerPath, {
    version: 1,
    repos: {
      "remote:github.com/owner/paused": {
        repoKey: "remote:github.com/owner/paused",
        repoUrl: "https://github.com/owner/paused.git",
        cwd: pausedDir,
        status: "done",
        updatedAt: oldDate.toISOString(),
      },
      "remote:github.com/owner/historic-paused": {
        repoKey: "remote:github.com/owner/historic-paused",
        repoUrl: "https://github.com/owner/historic-paused.git",
        cwd: historicDir,
        status: "done",
        updatedAt: oldDate.toISOString(),
      },
    },
  })
  const config = normalizeCampaignConfig({
    ...fixture.config,
    repoLedgerFile: ledgerPath,
    reposDir: reposRoot,
  }, { campaignDir: fixture.campaignDir, baseDir: fixture.campaignDir })
  const state = {
    campaignDir: fixture.campaignDir,
    config,
    summary: {},
    queue: [],
    managedRepos: {
      "remote:github.com/owner/paused": {
        repoKey: "remote:github.com/owner/paused",
        repoUrl: "https://github.com/owner/paused.git",
        cwd: pausedDir,
        registeredAt: oldDate.toISOString(),
        lastUsedAt: oldDate.toISOString(),
      },
      "remote:github.com/owner/historic-paused": {
        repoKey: "remote:github.com/owner/historic-paused",
        repoUrl: "https://github.com/owner/historic-paused.git",
        cwd: historicDir,
        registeredAt: oldDate.toISOString(),
        lastUsedAt: oldDate.toISOString(),
      },
    },
    activeRound: {
      status: "paused_remote_quality_unresolved",
      tasks: [{ id: "paused-task", cwd: pausedDir, repoUrl: "https://github.com/owner/paused.git" }],
      slots: [{ slotId: 1, currentTaskId: "paused-task", status: "retry_wait", history: [] }],
      replacements: [],
    },
    rounds: [{
      status: "paused_failure_threshold",
      tasks: [{ id: "historic-task", cwd: historicDir, repoUrl: "https://github.com/owner/historic-paused.git" }],
      slots: [{ slotId: 1, currentTaskId: "historic-task", status: "retry_wait", history: [] }],
      replacements: [],
    }],
  }
  const result = cleanupIdleRepos({ state, config, now: () => NOW, env: testGatewayEnv })
  assert.deepEqual(result.removedRepos, [])
  assert.equal(existsSync(pausedDir), true)
  assert.equal(existsSync(historicDir), true)
})

test("远端待核重试遵守退避窗口，不会在等待期内重复拉起 task-runner", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1, retryBaseMs: 1_000, maxUnresolvedRetries: 2 },
  })
  let clock = NOW
  let calls = 0
  const deps = {
    now: () => clock,
    probeAccount: readyProbe,
    spawnTaskRunner: async (invocation) => {
      calls++
      if (calls === 1) {
        return writeRunnerState(invocation, {
          "task-a": (task, inv) => doneRecord(task, inv, {
            remoteQuality: {
              ok: false,
              applicable: true,
              status: "pending",
              verdict: "pending",
              record: { verdict: "pending" },
              reasons: ["remote quality record is still pending"],
            },
            commitStatus: "deferred",
          }),
        })
      }
      return writeRunnerState(invocation, { "task-a": doneRecord })
    },
  }

  const first = await runCampaign({ campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv, deps })
  assert.equal(first.state.status, "waiting_gate")
  assert.equal(calls, 1)
  assert.equal(first.state.activeRound.slots[0].retry.kind, "unresolved")
  assert.equal(first.state.activeRound.slots[0].retry.nextAt, new Date(NOW + 1_000).toISOString())

  clock = NOW + 500
  const early = await runCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(early.state.status, "waiting_gate")
  assert.equal(calls, 1)

  clock = NOW + 1_500
  const resumed = await runCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(resumed.state.status, "completed")
  assert.equal(calls, 2)
})

test("task-runner 启动前先持久化 inFlight，并在 spawn 后回写 PID", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1 },
  })
  let observed = null
  let observedPid = null
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        observed = JSON.parse(await readFile(join(fixture.campaignDir, "orchestrator-state.json"), "utf8"))
        invocation.onSpawn?.(process.pid)
        const afterSpawn = JSON.parse(await readFile(join(fixture.campaignDir, "orchestrator-state.json"), "utf8"))
        observedPid = afterSpawn.activeRound.inFlight.a001.pid
        return writeRunnerState(invocation, { "task-a": doneRecord })
      },
    },
  })
  assert.equal(result.state.status, "completed")
  assert.deepEqual(observed.activeRound.inFlight.a001.taskIds, ["task-a"])
  assert.equal(observed.activeRound.inFlight.a001.pid, null)
  assert.equal(observedPid, process.pid)
})

test("PID 回写异常时等待已启动的子进程退出，保留其完成结果", async (context) => {
  const fixture = await makeFixture(context, { taskIds: ["first"] })
  const progress = join(fixture.campaignDir, "progress.json")
  let finished = false
  const result = await runCampaign({
    campaignDir: fixture.campaignDir, config: fixture.config, env: testGatewayEnv,
    deps: {
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        await rm(progress)
        await mkdir(progress)
        try {
          invocation.onSpawn(process.pid)
        } finally {
          await rm(progress, { recursive: true })
        }
        const output = await writeRunnerState(invocation, { first: doneRecord })
        finished = true
        return output
      },
    },
  })
  assert.equal(finished, true)
  assert.equal(result.state.summary.workerCrashes, 0)
  assert.equal(result.state.summary.tasksDone, 1)
  assert.ok(result.state.events.some((event) => event.type === "worker_pid_save_failed"))
})

test("停止请求保留前几轮的累计统计，只追加本轮 started/notStarted 信息", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a", "task-b"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 2, retryBaseMs: 0 },
  })
  const stopPath = join(fixture.campaignDir, "stop.request")
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        if (invocation.taskIds[0] === "task-b") {
          await writeJson(stopPath, { reason: "operator stop during round 2", requestedAt: FINISHED_AT })
          for (let i = 0; i < 200 && !existsSync(invocation.stopFile); i++) {
            await new Promise((resolve) => setTimeout(resolve, 5))
          }
          return { exitCode: 0, signal: null, stdout: "", stderr: "" }
        }
        return writeRunnerState(invocation, { "task-a": doneRecord })
      },
    },
  })
  assert.equal(result.state.status, "stopped_gracefully")
  assert.equal(result.state.rounds.length, 1)
  assert.equal(result.state.summary.roundsCompleted, 1)
  assert.equal(result.state.summary.tasksDone, 1)
  assert.equal(result.state.summary.startedTaskCount, 0)
  assert.deepEqual(result.state.summary.notStartedTaskIds, ["task-b"])
  assert.equal(result.state.lastRoundSummary.notStartedTaskIds[0], "task-b")
})

test("Pirten 任务缺少远端结算或远端 error 时不会计为完成，而是进入待核暂停", async (context) => {
  const cases = [
    ["missing", null],
    ["error", { ok: false, applicable: true, status: "error", verdict: null, record: null, reasons: ["auth failed"] }],
  ]
  for (const [name, remoteQuality] of cases) {
    const fixture = await makeFixture(context, {
      taskIds: ["task-a"],
      accounts: { a001: "Chrome/Profile 1" },
      config: { tasksPerRound: 1, maxRounds: 1, maxUnresolvedRetries: 0 },
    })
    const result = await runCampaign({
      campaignDir: fixture.campaignDir,
      config: fixture.config,
      env: testGatewayEnv,
      deps: {
        now: () => NOW,
        probeAccount: readyProbe,
        spawnTaskRunner: async (invocation) => writeRunnerState(invocation, {
          "task-a": (task, inv) => doneRecord(task, inv, { remoteQuality }),
        }),
      },
    })
    assert.equal(result.state.status, "paused", name)
    assert.equal(result.state.gates.failure.kind, "remote_quality_unresolved", name)
    assert.equal(result.state.summary.tasksDone, 0, name)
  }
})

test("远端待核达到上限后转为明确 paused，不再永久等待", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: {
      tasksPerRound: 1,
      maxRounds: 1,
      retryBaseMs: 0,
      maxUnresolvedRetries: 1,
    },
  })
  let calls = 0
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        calls++
        return writeRunnerState(invocation, {
          "task-a": (task, inv) => doneRecord(task, inv, {
            remoteQuality: {
              ok: false,
              applicable: true,
              status: "ambiguous",
              verdict: null,
              record: null,
              reasons: ["multiple remote quality records"],
            },
            commitStatus: "deferred",
          }),
        })
      },
    },
  })
  assert.equal(calls, 2)
  assert.equal(result.state.status, "paused")
  assert.equal(result.state.gates.failure.kind, "remote_quality_unresolved")
  assert.equal(result.state.summary.workerCrashes, 0)
})

test("paused 轮保留为活动轮，resume 清除门禁后继续同一轮并正确计入完成统计", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1, retryBaseMs: 0, maxUnresolvedRetries: 0 },
  })
  let calls = 0
  const deps = {
    now: () => NOW,
    probeAccount: readyProbe,
    spawnTaskRunner: async (invocation) => {
      calls++
      if (calls === 1) {
        return writeRunnerState(invocation, {
          "task-a": (task, inv) => doneRecord(task, inv, {
            remoteQuality: {
              ok: false,
              applicable: true,
              status: "ambiguous",
              verdict: null,
              record: null,
              reasons: ["remote record not settled"],
            },
          }),
        })
      }
      return writeRunnerState(invocation, { "task-a": doneRecord })
    },
  }
  const first = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps,
  })
  assert.equal(first.state.status, "paused")
  assert.equal(first.state.rounds.length, 0)
  assert.equal(first.state.summary.roundsCompleted, 0)
  assert.equal(first.state.summary.tasksDone, 0)
  assert.equal(first.state.activeRound.status, "paused_remote_quality_unresolved")
  assert.equal(first.state.activeRound.slots[0].status, "retry_wait")
  assert.equal(calls, 1)

  const resumed = await resumeCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(resumed.state.status, "completed")
  assert.equal(resumed.state.rounds.length, 1)
  assert.equal(resumed.state.summary.roundsCompleted, 1)
  assert.equal(resumed.state.summary.tasksDone, 1)
  assert.equal(resumed.state.summary.tasksFailed, 0)
  assert.equal(resumed.state.activeRound, null)
  assert.equal(calls, 2)
  const noop = await resumeCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps })
  assert.equal(noop.outcome, "not_paused")
  assert.equal(calls, 2)
})

test("显式 browserCreds 默认关闭，Windows 默认隔离为 container 避免静默 danger-full-access", () => {
  const fixtureConfig = normalizeCampaignConfig({
    campaignDir: join(tmpdir(), "orchestrator-defaults-test"),
    source: { type: "manifest", manifest: join(tmpdir(), "never-read.json") },
  }, { campaignDir: join(tmpdir(), "orchestrator-defaults-test") })
  assert.equal(fixtureConfig.browserCreds, false)
  if (process.platform === "win32") assert.equal(fixtureConfig.isolation, "container")
})

test("runCampaign 导出接口同样受实例锁保护，过期锁可被安全回收", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1 },
  })
  let release = null
  let entered = null
  const enteredPromise = new Promise((resolve) => { entered = resolve })
  const releasePromise = new Promise((resolve) => { release = resolve })
  const first = runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        entered()
        await releasePromise
        return writeRunnerState(invocation, { "task-a": doneRecord })
      },
    },
  })
  await enteredPromise
  await assert.rejects(
    () => runCampaign({ campaignDir: fixture.campaignDir, env: testGatewayEnv, deps: { now: () => NOW, probeAccount: readyProbe } }),
    /lock is held/i,
  )
  release()
  assert.equal((await first).state.status, "completed")

  const staleCampaign = join(fixture.root, "stale-lock-campaign")
  await mkdir(staleCampaign, { recursive: true })
  await writeJson(join(staleCampaign, "orchestrator.lock"), {
    pid: 999999,
    host: hostname(),
    token: "dead",
    startedAt: new Date(NOW - 10_000).toISOString(),
    heartbeatAt: new Date(NOW - 10_000).toISOString(),
  })
  const recovered = acquireInstanceLock(staleCampaign, { now: () => NOW, isAlive: () => false })
  assert.notEqual(recovered.token, "dead")
  recovered.release()
  assert.equal(existsSync(join(staleCampaign, "orchestrator.lock")), false)
})

test("实例锁被替换时发出中止信号、runCampaign 失败退出且不删除新持有者的锁", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1 },
  })
  const lockPath = join(fixture.campaignDir, "orchestrator.lock")
  await assert.rejects(
    () => runCampaign({
      campaignDir: fixture.campaignDir,
      config: fixture.config,
      env: testGatewayEnv,
      deps: {
        now: () => NOW,
        probeAccount: readyProbe,
        spawnTaskRunner: async (invocation) => {
          await writeJson(lockPath, {
            pid: process.pid,
            host: hostname(),
            token: "other-owner",
            startedAt: new Date(NOW).toISOString(),
            heartbeatAt: new Date(NOW).toISOString(),
          })
          return writeRunnerState(invocation, { "task-a": doneRecord })
        },
      },
    }),
    (error) => {
      assert.equal(error.code, "CAMPAIGN_LOCK_LOST")
      return true
    },
  )
  const remaining = JSON.parse(await readFile(lockPath, "utf8"))
  assert.equal(remaining.token, "other-owner")
})

test("实例锁校验会标记丢失并让旧持有者不能释放或覆盖新锁；回收目录按所有权串行接管", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "quality-orchestrator-lock-race-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, "campaign")
  await mkdir(dir, { recursive: true })
  const lock = acquireInstanceLock(dir, { now: () => NOW })
  let aborted = false
  lock.signal.addEventListener("abort", () => { aborted = true })
  await writeJson(join(dir, "orchestrator.lock"), {
    pid: process.pid,
    host: hostname(),
    token: "replacement",
    startedAt: new Date(NOW).toISOString(),
    heartbeatAt: new Date(NOW).toISOString(),
  })
  assert.equal(lock.verify(), false)
  assert.equal(lock.lost, true)
  assert.equal(aborted, true)
  lock.release()
  assert.equal(JSON.parse(await readFile(join(dir, "orchestrator.lock"), "utf8")).token, "replacement")

  const staleDir = join(root, "stale-reclaim")
  await mkdir(staleDir, { recursive: true })
  await writeJson(join(staleDir, "orchestrator.lock"), {
    pid: 999999,
    host: hostname(),
    token: "dead",
    startedAt: new Date(NOW - 10_000).toISOString(),
    heartbeatAt: new Date(NOW - 10_000).toISOString(),
  })
  const reclaimPath = join(staleDir, "orchestrator.lock.reclaim")
  await mkdir(reclaimPath, { recursive: true })
  await writeJson(join(reclaimPath, "owner-live.json"), {
    pid: process.pid,
    host: hostname(),
    token: "live-reclaimer",
    startedAt: new Date(NOW).toISOString(),
  })
  const isAlive = (pid) => pid === process.pid
  assert.throws(
    () => acquireInstanceLock(staleDir, { now: () => NOW, isAlive }),
    /reclaiming/i,
  )
  assert.equal(existsSync(reclaimPath), true)

  await rm(join(reclaimPath, "owner-live.json"), { force: true })
  await writeJson(join(reclaimPath, "owner-dead.json"), {
    pid: 999999,
    host: hostname(),
    token: "dead-reclaimer",
    startedAt: new Date(NOW - 120_000).toISOString(),
  })
  const recovered = acquireInstanceLock(staleDir, { now: () => NOW, isAlive })
  assert.notEqual(recovered.token, "dead")
  assert.equal(existsSync(reclaimPath), false)
  recovered.release()
})

test("PIRTEN_QUALITY_STOP_FILE 停止文件被识别、归档且不派发任务", async (context) => {
  const fixture = await makeFixture(context, {
    taskIds: ["task-a"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 1 },
  })
  const external = join(fixture.root, "external-stop.json")
  await writeJson(external, { reason: "external maintenance", requestedAt: FINISHED_AT })
  let calls = 0
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: { ...testGatewayEnv, PIRTEN_QUALITY_STOP_FILE: external },
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async () => {
        calls++
        throw new Error("must not spawn")
      },
    },
  })
  assert.equal(result.state.status, "stopped_gracefully")
  assert.equal(result.state.stopReason, "external maintenance")
  assert.equal(calls, 0)
  assert.equal(existsSync(external), false)
  const files = await readdir(fixture.root)
  assert.ok(files.some((name) => name.startsWith("external-stop.json.consumed-")))
})

test("默认 GitHub 生成器向选型器传入 campaign 已占用仓库，避免补位反复拿到已用仓库", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-used-repos-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const campaignDir = join(root, "campaign")
  const repo = join(root, "new-repo")
  await mkdir(repo, { recursive: true })
  const config = normalizeCampaignConfig({
    campaignDir,
    baseDir: root,
    tier: "s-tier",
    concurrency: 1,
    maxConcurrency: 1,
    maxRounds: 1,
    tasksPerRound: 1,
    isolation: "host",
    accounts: [{ id: "a001", profile: "Chrome/Profile 1" }],
    source: {
      type: "github-search",
      keywordPreset: "general",
      keywords: ["cli"],
      language: "Go",
      minStars: 500,
      updatedDays: 365,
      perKeyword: 100,
      minSizeKb: 50,
      maxSizeKb: 20_000,
      exclude: [],
      allowVerifyCmd: true,
    },
    repoLedgerFile: join(root, "repo-ledger.json"),
    repoCatalogFile: join(root, "repo-catalog.json"),
    reposDir: join(root, "repos"),
  }, { campaignDir })
  const usedKey = normalizeRepoIdentity("https://github.com/org/already-used.git")
  let captured = null
  const result = await defaultGenerateTasks({
    limit: 1,
    config,
    state: { usedRepoKeys: [usedKey] },
    env: testGatewayEnv,
    deps: {
      discoverOrReuseGithubRepos: async (options) => {
        captured = options
        return {
          repos: [{
            fullName: "org/new-repo",
            name: "new-repo",
            repoUrl: "https://github.com/org/new-repo.git",
            cwd: repo,
            stack: "go",
            verifyCmd: "go test ./...",
            commit: "deadbeef",
            stars: 900,
          }],
          skipped: [],
        }
      },
    },
  })
  assert.equal(captured?.usedRepos?.[usedKey]?.status, "campaign-used")
  assert.equal(result.tasks.length, 1)
  assert.equal(result.tasks[0].repoUrl, "https://github.com/org/new-repo.git")
})

test("默认生成器保留 audit 的禁提交设置和缺失星数", async (context) => {
  const fixture = await makeFixture(context, {
    config: { source: { type: "github-search" }, preset: "audit", commitChanges: true },
  })
  const { tasks } = await defaultGenerateTasks({
    limit: 1,
    config: fixture.config,
    state: {},
    env: testGatewayEnv,
    deps: {
      discoverOrReuseGithubRepos: () => ({
        repos: [{ name: "sample", cwd: fixture.repos[0], stack: "js", stars: null }],
        skipped: [],
      }),
    },
  })
  assert.equal(tasks[0].commitChanges, false)
  assert.equal(tasks[0].stars, null)
})

test("S 档配置支持 48 并发上限、并行账号探测、近 50 次通过率追踪与后台仓库预取流水线", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-stier-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const campaignDir = join(root, "campaign")
  const sConfig = normalizeCampaignConfig({
    campaignDir,
    tier: "s-tier",
    concurrency: 48,
    maxConcurrency: 48,
    maxRounds: 2,
    tasksPerRound: 2,
    isolation: "host",
    accounts: { a001: "Chrome/Profile 1", b002: "Chrome/Profile 2" },
    source: { type: "github-search", limit: 4 },
  }, { campaignDir })
  assert.equal(sConfig.tier, "s-tier")
  assert.equal(sConfig.preset, "engineering")
  assert.equal(sConfig.effort, "medium")
  assert.equal(sConfig.concurrency, 48)
  assert.equal(sConfig.maxConcurrency, 48)
  assert.equal(sConfig.maxContinuations, 2)
  assert.equal(sConfig.maxSelfCorrections, 2)
  assert.equal(sConfig.source.keywordPreset, "s-tier")
  assert.equal(sConfig.source.minSizeKb, 50)

  // Verify parallel account probing + background prefetch + rolling pass rate tracking
  const keyA = join(root, "key-a.txt")
  const keyB = join(root, "key-b.txt")
  await writeFile(keyA, "gw-key-a\n")
  await writeFile(keyB, "gw-key-b\n")
  await registerTestGatewayKeys([
    { id: "a001", secret: "gw-key-a" },
    { id: "b002", secret: "gw-key-b" },
  ])
  const reposRoot = join(campaignDir, "repos")
  await mkdir(reposRoot, { recursive: true })
  const makeRepoTask = async (idx) => {
    const cwd = join(reposRoot, `org--repo-${idx}`)
    await mkdir(cwd, { recursive: true })
    return {
      id: `repo-${idx}-engineering`,
      cwd,
      repoUrl: `https://github.com/org/repo-${idx}.git`,
      prompt: `fix repo ${idx}`,
      followUpPrompt: `verify repo ${idx}`,
      verifyCmd: "npm test",
      requireDiff: true,
      model: "pirten-longrun/gpt-6.3-astra",
      effort: "medium",
      timeoutMs: 300_000,
      tier: "s-tier",
    }
  }
  const pool = [await makeRepoTask(1), await makeRepoTask(2), await makeRepoTask(3), await makeRepoTask(4)]
  let cursor = 0
  let activeProbes = 0
  let maxActiveProbes = 0
  let prefetchRanDuringWorker = false
  let workerRunning = false

  const res = await runCampaign({
    campaignDir,
    config: {
      campaignDir,
      tier: "s-tier",
      concurrency: 48,
      maxConcurrency: 48,
      maxRounds: 2,
      tasksPerRound: 2,
      isolation: "host",
      prefetchNextRound: true,
      accounts: [
        { id: "a001", profile: "Chrome/Profile 1", gatewayKeyFile: keyA },
        { id: "b002", profile: "Chrome/Profile 2", gatewayKeyFile: keyB },
      ],
      source: { type: "github-search", limit: 4 },
    },
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: async ({ account }) => {
        activeProbes++
        maxActiveProbes = Math.max(maxActiveProbes, activeProbes)
        await new Promise((r) => setTimeout(r, 20))
        activeProbes--
        return { ready: true, concurrency: 48, accountSource: `browser:${account.profile}` }
      },
      generateTasks: async ({ limit }) => {
        if (workerRunning) prefetchRanDuringWorker = true
        await new Promise((r) => setTimeout(r, 15))
        const slice = pool.slice(cursor, cursor + limit)
        cursor += slice.length
        return { tasks: slice, exhausted: cursor >= pool.length }
      },
      spawnTaskRunner: async (invocation) => {
        workerRunning = true
        await new Promise((r) => setTimeout(r, 35))
        workerRunning = false
        return writeRunnerState(invocation, Object.fromEntries(
          invocation.taskIds.map((id) => [id, (task, inv) => doneRecord(task, inv, {
            selfCorrections: [{ attempt: 1, durationMs: 1000, status: 0 }],
            quality: { ok: true, userTurns: 3, meaningfulUserTurns: 3, assistantTurns: 18, toolCalls: 10, engineeringDepth: "s_tier", hasClosedLoop: true, status: "complete", finishedAt: FINISHED_AT, reasons: [] },
          })]),
        ))
      },
    },
  })
  assert.equal(res.state.status, "completed")
  assert.equal(res.state.rounds.length, 2)
  assert.equal(maxActiveProbes, 2, "expected accounts to be probed in parallel")
  assert.equal(prefetchRanDuringWorker, true, "expected round 2 tasks to prefetch concurrently while round 1 ran")
  assert.equal(res.state.summary.rollingSampleCount, 4)
  assert.equal(res.state.summary.rollingPassRatePct, 100)
  assert.equal(res.state.summary.sTierTargetMet, true)
  assert.equal(res.state.summary.sTierClosedLoops, 4)
  assert.equal(res.state.summary.selfCorrections, 4)
})

test("零配置直启支持单账号 --account、全账号 --all-accounts 与 plan 零联网预检", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-quickstart-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const campaignDir = join(root, "campaign-single")
  const keysDir = join(root, "gateway-keys")
  await mkdir(keysDir, { recursive: true })
  await writeFile(join(keysDir, "182b.key"), "gw-key-182b\n")
  await writeFile(join(keysDir, "99aa.key"), "gw-key-99aa\n")
  const quickEnv = { ...testGatewayEnv, MAGPIE_DATA_DIR: join(root, "magpie-data") }
  await mkdir(quickEnv.MAGPIE_DATA_DIR, { recursive: true })
  await writeJson(join(quickEnv.MAGPIE_DATA_DIR, "caller-keys.json"), [
    { id: "quick-182b", secret: "gw-key-182b", accounts: ["pirten-longrun/182b"] },
    { id: "quick-99aa", secret: "gw-key-99aa", accounts: ["pirten-longrun/99aa"] },
  ])

  const fakeProfiles = () => ({ "182b": "Chrome/Profile 1", "99aa": "Chrome/Profile 2" })

  // 1. Single account quick-start defaults to S-tier + curated-pool (fixed high-confidence OSS pool)
  const singleCli = parseOrchestratorCli([
    "plan",
    "--campaign", campaignDir,
    "--account", "182b",
    "--gateway-key-file", join(keysDir, "182b.key"),
    "--isolation", "host",
    "--concurrency", "32",
    "--commit-changes",
    "--allow-github-verify-cmd",
    "--json",
  ])
  assert.equal(singleCli.command, "plan")
  assert.deepEqual(singleCli.accounts, ["182b"])
  const singleConfig = buildQuickStartConfig(singleCli, { env: quickEnv, loadProfiles: fakeProfiles })
  assert.equal(singleConfig.tier, "s-tier")
  assert.equal(singleConfig.preset, "engineering")
  assert.equal(singleConfig.effort, "medium")
  assert.equal(singleConfig.concurrency, 32)
  assert.equal(singleConfig.commitChanges, true)
  assert.equal(singleConfig.source.type, "curated-pool")
  assert.equal(singleConfig.source.includeCurated, true)
  assert.equal(singleConfig.source.allowVerifyCmd, true)
  const singlePlan = planCampaign({ config: singleConfig, env: quickEnv, deps: { loadProfiles: fakeProfiles } })
  assert.equal(singlePlan.ok, true)
  assert.equal(singlePlan.accountCount, 1)
  assert.equal(singlePlan.accounts[0].id, "182b")
  assert.equal(singlePlan.accounts[0].profile, "Chrome/Profile 1")
  assert.ok(singlePlan.curatedPoolSize >= 50)
  assert.ok(singlePlan.repoDenylistFile)

  const explicitSearchCli = parseOrchestratorCli([
    "plan",
    "--campaign", campaignDir,
    "--account", "182b",
    "--gateway-key-file", join(keysDir, "182b.key"),
    "--github-search",
  ])
  const explicitSearchConfig = buildQuickStartConfig(explicitSearchCli, { env: quickEnv, loadProfiles: fakeProfiles })
  assert.equal(explicitSearchConfig.source.type, "github-search")

  // 2. All accounts quick-start auto-wires gateway keys from --gateway-keys-dir
  const allCli = parseOrchestratorCli([
    "supervise",
    "--campaign", join(root, "campaign-all"),
    "--all-accounts",
    "--gateway-keys-dir", keysDir,
    "--isolation", "host",
    "--concurrency", "48",
    "--rounds", "0",
  ])
  const allConfig = buildQuickStartConfig(allCli, { env: quickEnv, loadProfiles: fakeProfiles })
  assert.equal(allConfig.tier, "s-tier")
  assert.equal(allConfig.maxRounds, 0)
  assert.equal(allConfig.concurrency, 48)
  const allPlan = planCampaign({ config: allConfig, env: quickEnv, loadProfiles: fakeProfiles })
  assert.equal(allPlan.ok, true, allPlan.errors.join("; "))
  assert.equal(allPlan.accountCount, 2)
  assert.ok(allPlan.accounts.every((a) => a.hasGatewayKeyFile))

  // 3. Multi-account without gateway keys fails cleanly in plan preflight (zero network)
  const missingKeysCli = parseOrchestratorCli([
    "plan",
    "--campaign", join(root, "campaign-nokeys"),
    "--all-accounts",
    "--isolation", "host",
  ])
  const missingKeysConfig = buildQuickStartConfig(missingKeysCli, { env: quickEnv, loadProfiles: fakeProfiles })
  const missingPlan = planCampaign({ config: missingKeysConfig, env: quickEnv, deps: { loadProfiles: fakeProfiles } })
  assert.equal(missingPlan.ok, false)
  assert.match(missingPlan.errors[0], /gatewayKeyFile/i)

  // 4. Rejects conflicting --account and --all-accounts
  assert.throws(
    () => parseOrchestratorCli(["run", "--campaign", campaignDir, "--account", "182b", "--all-accounts"]),
    /cannot be combined/,
  )

  // 5. Persistent repo catalog path & stats in planCampaign
  const catalogPath = join(root, "shared-repo-catalog.json")
  await writeJson(catalogPath, {
    version: 1,
    queries: {},
    repos: {
      "remote:github.com/org/r1": { repoKey: "remote:github.com/org/r1", fullName: "org/r1", repoUrl: "https://github.com/org/r1.git", status: "ready" },
      "remote:github.com/org/r2": { repoKey: "remote:github.com/org/r2", fullName: "org/r2", repoUrl: "https://github.com/org/r2.git", status: "candidate" },
      "remote:github.com/org/r3": { repoKey: "remote:github.com/org/r3", fullName: "org/r3", repoUrl: "https://github.com/org/r3.git", status: "rejected" },
    },
  })
  const catCli = parseOrchestratorCli([
    "plan",
    "--campaign", campaignDir,
    "--account", "182b",
    "--gateway-key-file", join(keysDir, "182b.key"),
    "--repo-catalog", catalogPath,
    "--isolation", "host",
  ])
  const catConfig = buildQuickStartConfig(catCli, { env: quickEnv, loadProfiles: fakeProfiles })
  assert.equal(catConfig.repoCatalogFile, catalogPath)
  const catPlan = planCampaign({ config: catConfig, env: quickEnv, deps: { loadProfiles: fakeProfiles } })
  assert.equal(catPlan.ok, true)
  assert.equal(catPlan.catalog.total, 3)
  assert.equal(catPlan.catalog.ready, 1)
  assert.equal(catPlan.catalog.candidate, 1)
  assert.equal(catPlan.catalog.rejected, 1)
})

test("冷启动提速：单页账号探测、容器与账号并行预检、首波 1x 并发快速拉起", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-ttfa-"))
  context.after(() => rm(root, { recursive: true, force: true }))

  // 1. defaultProbeAccount passes maxPages: 1 to fetchQuality (avoids fetching 10+ history pages)
  let capturedMaxPages = null
  const probeRes = await defaultProbeAccount({
    account: { id: "a001", profile: "Chrome/Profile 1" },
    config: normalizeCampaignConfig({
      campaignDir: join(root, "probe-camp"),
      accounts: [{ id: "a001", profile: "Chrome/Profile 1" }],
      concurrency: 32,
      isolation: "host",
      source: { type: "github-search" },
    }),
    resolveAuth: () => ({ token: "tok", source: "browser:Chrome/Profile 1", expiresAt: null }),
    fetchQuality: async (opts) => {
      capturedMaxPages = opts.maxPages
      return { summary: { concurrency: 32 } }
    },
  })
  assert.equal(probeRes.ready, true)
  assert.equal(probeRes.concurrency, 32)
  assert.equal(capturedMaxPages, 1)

  // Suspended accounts must gate at the advertised Beijing recovery time instead of reporting ready.
  const suspendedAt = Date.parse("2026-12-30T22:42:00.000Z")
  const suspendedProbe = await defaultProbeAccount({
    account: { id: "a001", profile: "Chrome/Profile 1" },
    config: normalizeCampaignConfig({
      campaignDir: join(root, "probe-camp"),
      accounts: [{ id: "a001", profile: "Chrome/Profile 1" }],
      concurrency: 32,
      isolation: "host",
      source: { type: "github-search" },
    }),
    now: () => suspendedAt,
    resolveAuth: () => ({ token: "tok", source: "browser:Chrome/Profile 1", expiresAt: null }),
    fetchQuality: async () => ({
      summary: {
        concurrency: 32,
        status: "suspended",
        suspend_warning: "近期请求未通过模型安全审核，API 调用暂停到 06:51（北京时间），到点自动恢复。",
      },
    }),
  })
  assert.equal(suspendedProbe.ready, false)
  assert.equal(suspendedProbe.gate.kind, "account_suspension")
  assert.equal(suspendedProbe.gate.requiresHuman, false)
  assert.equal(suspendedProbe.gate.retryAt, "2026-12-30T22:51:00.000Z")
  assert.equal(isAccountSuspensionMessage(suspendedProbe.gate.message), true)
  assert.equal(parseSuspensionRetryAt("API 调用暂停到 06:51（北京时间）", suspendedAt), "2026-12-30T22:51:00.000Z")

  const cloudflareProbe = await defaultProbeAccount({
    account: { id: "a001", profile: "Chrome/Profile 1" },
    config: normalizeCampaignConfig({
      campaignDir: join(root, "probe-camp"),
      accounts: [{ id: "a001", profile: "Chrome/Profile 1" }],
      concurrency: 16,
      isolation: "host",
      source: { type: "github-search" },
    }),
    resolveAuth: () => ({ token: "tok", source: "browser:Chrome/Profile 1", expiresAt: null }),
    fetchQuality: async () => {
      throw new Error("Pirten quality API temporarily blocked by Cloudflare (HTTP 403); back off and retry later")
    },
  })
  assert.equal(cloudflareProbe.ready, false)
  assert.equal(cloudflareProbe.gate.kind, "account_rate_limit")
  assert.equal(cloudflareProbe.gate.requiresHuman, false)

  // 2. Parallel ensureSandboxReady + refreshAccountGates AND 1x first-wave cold-start sizing
  const campaignDir = join(root, "fast-start-camp")
  const fastStartKey = join(root, "fast-start.key")
  await writeFile(fastStartKey, "gw-key-a001\n", "utf8")
  await registerTestGatewayKeys([{ id: "a001", secret: "gw-key-a001" }])
  let sandboxActive = false
  let overlappedProbeAndSandbox = false
  const requestedLimits = []
  let seq = 0
  const makeTask = async () => {
    const id = `fast-task-${++seq}`
    const cwd = join(root, "repos", id)
    await mkdir(cwd, { recursive: true })
    return {
      id,
      cwd,
      repoUrl: `https://github.com/org/${id}.git`,
      prompt: `fix ${id}`,
      model: "pirten-longrun/gpt-6.3-astra",
      effort: "medium",
      timeoutMs: 60_000,
    }
  }
  const runRes = await runCampaign({
    campaignDir,
    config: {
      campaignDir,
      tier: "s-tier",
      concurrency: 4,
      maxConcurrency: 48,
      maxRounds: 1,
      tasksPerRound: 0,
      isolation: "container",
      prefetchNextRound: true,
      accounts: [{ id: "a001", profile: "Chrome/Profile 1", gatewayKeyFile: fastStartKey }],
      source: { type: "github-search", limit: 8 },
    },
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      checkSandbox: async () => {
        sandboxActive = true
        await new Promise((r) => setTimeout(r, 30))
        sandboxActive = false
        return { fullyReady: true, ready: true, imageExists: true, engine: "docker" }
      },
      probeAccount: async () => {
        if (sandboxActive) overlappedProbeAndSandbox = true
        await new Promise((r) => setTimeout(r, 30))
        return { ready: true, concurrency: 4, accountSource: "browser:Chrome/Profile 1" }
      },
      generateTasks: async ({ limit }) => {
        requestedLimits.push(limit)
        const tasks = []
        for (let i = 0; i < limit; i++) tasks.push(await makeTask())
        return { tasks, exhausted: false }
      },
      spawnTaskRunner: async (invocation) => writeRunnerState(invocation, Object.fromEntries(
        invocation.taskIds.map((id) => [id, doneRecord]),
      )),
    },
  })
  assert.equal(runRes.state.status, "completed")
  assert.equal(overlappedProbeAndSandbox, true, "expected sandbox check and account probe to run in parallel")
  assert.equal(requestedLimits[0], 4, "expected cold-start round 1 to fetch 1x concurrency (4) instead of 2x (8)")
})

test("账号探针遵守任务子进程写入的共享 Cloudflare 退避", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-quality-cooldown-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const cacheDir = join(root, "quality-cache")
  await mkdir(cacheDir, { recursive: true })
  const authSource = "browser:Chrome/Profile 1"
  const cacheKey = `single|${authSource}`
  const cacheFile = join(cacheDir, `${createHash("sha256").update(cacheKey).digest("hex").slice(0, 24)}.json`)
  await writeFile(cacheFile, JSON.stringify({
    at: NOW,
    stopBeforeMs: NOW,
    error: "Pirten quality API temporarily blocked by Cloudflare (HTTP 403); back off and retry later",
    errorAttempts: 1,
    retryAt: NOW + 120_000,
  }))
  let fetchCalls = 0
  const result = await defaultProbeAccount({
    account: { id: "a001", profile: "Chrome/Profile 1" },
    config: normalizeCampaignConfig({
      campaignDir: join(root, "probe-camp"),
      accounts: [{ id: "a001", profile: "Chrome/Profile 1" }],
      concurrency: 16,
      isolation: "host",
      source: { type: "github-search" },
    }),
    env: { PIRTEN_QUALITY_CACHE_DIR: cacheDir },
    now: () => NOW,
    resolveAuth: () => ({ token: "tok", source: authSource, expiresAt: null }),
    fetchQuality: async () => {
      fetchCalls++
      return { summary: { concurrency: 16 } }
    },
  })
  assert.equal(fetchCalls, 0)
  assert.equal(result.ready, false)
  assert.equal(result.gate.kind, "account_rate_limit")
  assert.equal(result.gate.requiresHuman, false)
  assert.equal(result.gate.retryAt, new Date(NOW + 120_000).toISOString())
})

test("跨轮暂停时排队的恢复不扣次数，实际派发后只计一次", async (context) => {
  const { campaignDir, config } = await makeFixture(context, {
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 2, concurrency: 2, maxSessionRecoveries: 1, maxUnresolvedRetries: 0 },
  })
  const calls = []
  const deps = {
    probeAccount: args => ({ ...readyProbe(args), concurrency: 2 }),
    spawnTaskRunner: async invocation => {
      const [id] = invocation.taskIds
      calls.push(id)
      if (calls.length === 2) await writeJson(join(campaignDir, "stop.request"), { reason: "hold" })
      if (calls.length <= 2) {
        return writeRunnerState(invocation, {
          "task-a": (task, inv) => doneRecord(task, inv, {
            status: "failed", error: "followUp timed out", remoteQuality: null,
          }),
          "task-b": (task, inv) => doneRecord(task, inv, {
            remoteQuality: { ok: false, applicable: true, status: "pending" },
          }),
        })
      }
      return writeRunnerState(invocation, { [id]: doneRecord })
    },
  }
  const options = { campaignDir, env: testGatewayEnv, deps }
  assert.equal((await runCampaign({ ...options, config })).outcome, "stopped")
  const paused = await runCampaign(options)
  assert.equal(paused.outcome, "paused")
  const queued = paused.state.activeRound.slots[0]
  assert.equal(queued.currentTaskId, "task-a")
  assert.equal(queued.retries.recovery || 0, 0)
  const progress = JSON.parse(await readFile(join(campaignDir, "progress.json"), "utf8"))
  assert.equal(progress.activeRound, paused.state.overlappingRounds[0].roundId)
  assert.equal(progress.liveRound.roundId, progress.activeRound)
  assert.equal(paused.state.events.some(e => e.type === "session_recovery_scheduled"), false)
  const resumed = await resumeCampaign(options)
  assert.equal(resumed.outcome, "completed")
  assert.equal(resumed.state.rounds[0].slots[0].retries.recovery, 1)
  assert.deepEqual(resumed.state.events.filter(e => e.type === "session_recovery_scheduled").map(e => e.attempt), [1])
  assert.deepEqual(calls, ["task-a", "task-b", "task-a", "task-b"])
})

test("中断与低质量会话优先续跑：轮内原位恢复、历史轮优先恢复轮与多客户端（Codex+Claude）先修后开下一轮", async (context) => {
  // 1. In-round low-quality session (short_trajectory) resumes in-place instead of being replaced
  const fixture = await makeFixture(context, {
    taskIds: ["task-lowq", "task-next"],
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 1, maxRounds: 2, maxReplacementsPerSlot: 3, maxSessionRecoveries: 2 },
  })
  let lowqAttempts = 0
  const seenCalls = []
  const resInRound = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        seenCalls.push({ taskIds: invocation.taskIds, retryFailed: invocation.retryFailed })
        if (invocation.taskIds.includes("task-lowq")) {
          lowqAttempts++
          if (lowqAttempts === 1) {
            return writeRunnerState(invocation, {
              "task-lowq": (task, inv) => ({
                ...doneRecord(task, inv),
                status: "failed",
                stage: "followup_done",
                sessionClient: "codex",
                error: "remote quality check failed: remote verdict=fail (short_trajectory)",
                quality: { ok: false, status: "complete", assistantTurns: 9, toolCalls: 2, finishedAt: FINISHED_AT, reasons: ["assistant turns=9 < 15"] },
                remoteQuality: { ok: false, applicable: true, status: "fail", record: { verdict: "fail", reasonCode: "short_trajectory", assistantTurns: 9 } },
              }),
            })
          }
          return writeRunnerState(invocation, { "task-lowq": doneRecord })
        }
        return writeRunnerState(invocation, { "task-next": doneRecord })
      },
    },
  })
  assert.equal(resInRound.state.status, "completed")
  assert.equal(resInRound.state.rounds.length, 2)
  assert.equal(resInRound.state.rounds[0].replacements.length, 0, "recoverable low-quality session should NOT be replaced")
  assert.deepEqual(seenCalls[0], { taskIds: ["task-lowq"], retryFailed: false })
  assert.deepEqual(seenCalls[1], { taskIds: ["task-lowq"], retryFailed: true })
  assert.deepEqual(seenCalls[2], { taskIds: ["task-next"], retryFailed: false })

  // 2. Prior round left a low-quality session + multi-client host repair (Codex & Claude) runs BEFORE next new round
  const fixture2 = await makeFixture(context, {
    taskIds: ["task-prior-lowq", "task-brand-new"],
    accounts: { a001: "Chrome/Profile 1" },
    config: {
      tasksPerRound: 1,
      maxRounds: 2,
      maxSessionRecoveries: 2,
      repairPriorSessions: true,
      repairClients: "codex,claude",
    },
  })
  // Simulate a prior round in orchestrator-state.json whose task-prior-lowq failed with few_user_turns
  const priorRoundDir = join(fixture2.campaignDir, "round-prior-r1")
  const priorAccDir = join(priorRoundDir, "accounts", "a001")
  const priorStatePath = join(priorAccDir, "state.json")
  const priorCodexHome = join(fixture2.campaignDir, "accounts", "a001", "isolated-codex-home")
  await mkdir(priorCodexHome, { recursive: true })
  await writeJson(priorStatePath, {
    version: 1,
    tasks: {
      "task-prior-lowq": {
        id: "task-prior-lowq",
        cwd: fixture2.tasks[0].cwd,
        model: fixture2.tasks[0].model,
        status: "failed",
        stage: "followup_done",
        sessionId: "01a2c0d0-dddd-7b50-bc49-7a5d9227f825",
        sessionClient: "claude",
        error: "remote quality check failed: few_user_turns",
        remoteQuality: { ok: false, applicable: true, status: "fail", record: { verdict: "fail", reasonCode: "few_user_turns" } },
      },
    },
  })
  await writeJson(join(fixture2.campaignDir, "orchestrator-state.json"), {
    version: 1,
    campaignDir: fixture2.campaignDir,
    qualityMode: "strict",
    createdAt: FINISHED_AT,
    updatedAt: FINISHED_AT,
    status: "stopped_gracefully",
    statusReason: "interrupted",
    config: fixture2.config,
    accounts: {
      a001: {
        id: "a001",
        shardId: "a001",
        profile: "Chrome/Profile 1",
        isolatedCodexHome: priorCodexHome,
        gate: null,
        probe: null,
        demandConcurrency: 1,
        maxConcurrency: 1,
      },
    },
    queue: [fixture2.tasks[1]],
    queueInitialized: true,
    usedRepoKeys: [],
    usedTaskIds: ["task-prior-lowq"],
    source: { type: "manifest", exhausted: false, generatedCount: 0 },
    gates: { sandbox: null, source: null, failure: null },
    activeRound: null,
    rounds: [{
      roundId: "round-prior-r1",
      qualityMode: "strict",
      startedAt: FINISHED_AT,
      finishedAt: FINISHED_AT,
      status: "completed",
      tasks: [{ ...fixture2.tasks[0], worktreeIsolated: true, maxSelfCorrections: 0, issue: { number: 12 } }],
      accounts: {
        a001: {
          accountId: "a001",
          profile: "Chrome/Profile 1",
          expectedAccountSource: "browser:Chrome/Profile 1",
          statePath: priorStatePath,
          isolatedCodexHome: priorCodexHome,
        },
      },
      slots: [{ slotId: 1, initialTaskId: "task-prior-lowq", currentTaskId: "task-prior-lowq", accountId: "a001", status: "failed", history: [] }],
      replacements: [],
      replacementErrors: [],
      summary: { activeDone: 0, activeFailed: 1 },
    }],
    recoveryRounds: [],
    recoveredSessions: {},
    roundSequence: 1,
    summary: { roundsCompleted: 1, tasksDone: 0, tasksFailed: 1, replacements: 0, workerCrashes: 0, sessionsRecovered: 0 },
    events: [],
  })

  const executionOrder = []
  let recoveredTask
  let recoveryCli
  const resCross = await runCampaign({
    campaignDir: fixture2.campaignDir,
    config: fixture2.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      runQualityRepair: async ({ argv }) => {
        executionOrder.push({ phase: "prior_client_repair", clients: argv[argv.indexOf("--client") + 1] })
        return {
          exitCode: 0,
          report: {
            results: [
              { status: "confirmed", client: "claude", sessionId: "claude-old-1" },
              { status: "applied", client: "codex", sessionId: "codex-old-1" },
              { status: "partial", client: "codex", sessionId: "codex-old-2" },
            ],
          },
        }
      },
      spawnTaskRunner: async (invocation) => {
        executionOrder.push({ phase: "task_runner", roundId: invocation.roundId, taskIds: invocation.taskIds, retryFailed: invocation.retryFailed })
        if (invocation.retryFailed) {
          recoveryCli = parseTaskRunnerCli(invocation.args.slice(1))
          const raw = JSON.parse(await readFile(invocation.manifestPath, "utf8"))
          recoveredTask = parseManifest(raw, { cliDefaults: recoveryCli }).tasks[0]
        }
        return writeRunnerState(invocation, Object.fromEntries(invocation.taskIds.map((id) => [id, doneRecord])))
      },
    },
  })
  assert.equal(resCross.state.status, "completed")
  assert.equal(resCross.state.recoveryRounds.length, 1)
  assert.equal(resCross.state.rounds.length, 2)
  // Order MUST be: 1) prior round recovery -> 2) multi-client (codex+claude) repair -> 3) new round!
  assert.equal(executionOrder[0].phase, "task_runner")
  assert.deepEqual(executionOrder[0].taskIds, ["task-prior-lowq"])
  assert.equal(executionOrder[0].retryFailed, true)
  assert.equal(recoveryCli.maxSelfCorrections, 0)
  assert.equal(recoveredTask.maxSelfCorrections, 0)
  assert.equal(recoveredTask.worktreeIsolated, true)
  assert.equal(recoveredTask.issue.number, 12)
  assert.equal(recoveredTask.unboundedBudget, true)
  assert.equal(executionOrder[1].phase, "prior_client_repair")
  assert.equal(executionOrder[1].clients, "codex,claude")
  assert.equal(executionOrder[2].phase, "task_runner")
  assert.deepEqual(executionOrder[2].taskIds, ["task-brand-new"])
  assert.equal(resCross.state.summary.sessionsRecovered, 2, "1 campaign recovery + 1 remotely confirmed repair")
})

test("高并发自适应熔断：前置 baseline 失败不误触发质量熔断，且 progress.json 含实时 liveRound 进度", async (context) => {
  // 5 tasks in round 1: 4 fail on pre-Codex baseline (sessionId=null, baselineExitCode=1), then all replaced cleanly without pausing!
  const taskIds = Array.from({ length: 9 }, (_, i) => `t-${i + 1}`)
  const fixture = await makeFixture(context, {
    taskIds,
    accounts: { a001: "Chrome/Profile 1" },
    config: { tasksPerRound: 5, maxRounds: 1, maxReplacementsPerSlot: 2, pauseAfterFailures: undefined },
  })
  // Remove explicit pauseAfterFailures so adaptive 25% + baseline separation applies
  delete fixture.config.pauseAfterFailures
  fixture.config.pauseAfterFailuresExplicit = false
  fixture.config.pauseAfterFailures = 4

  let observedLiveRound = null
  const result = await runCampaign({
    campaignDir: fixture.campaignDir,
    config: fixture.config,
    env: testGatewayEnv,
    deps: {
      now: () => NOW,
      probeAccount: readyProbe,
      spawnTaskRunner: async (invocation) => {
        const res = await writeRunnerState(invocation, Object.fromEntries(invocation.taskIds.map((id) => {
          if (["t-1", "t-2", "t-3", "t-4"].includes(id)) {
            return [id, (task) => ({
              id: task.id,
              cwd: task.cwd,
              model: task.model,
              status: "failed",
              sessionId: null,
              baselineExitCode: 1,
              error: "verifyCmd baseline failed (exit=1): missing node_modules",
              finishedAt: FINISHED_AT,
            })]
          }
          return [id, doneRecord]
        })))
        if (!observedLiveRound) {
          const prog = JSON.parse(await readFile(join(fixture.campaignDir, "progress.json"), "utf8"))
          observedLiveRound = prog.liveRound
        }
        return res
      },
    },
  })
  assert.equal(result.state.status, "completed")
  assert.equal(result.state.rounds[0].status, "completed_with_replacements")
  assert.equal(result.state.rounds[0].replacements.length, 4)
  assert.ok(observedLiveRound && observedLiveRound.total === 5, "expected progress.json to include liveRound counts")
})

test("1 条命令极速直启、--compact 精简状态、静默卡死检测与 watch --until-done 零 Token 增量监控", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-ux-watch-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const fakeProfiles = () => ({ "182b": "Chrome/Profile 1" })

  // 1. 1-command zero-config quick-start: omits --campaign, --repo-catalog, --isolation, --concurrency, --commit-changes, --allow-github-verify-cmd
  const oneCmd = parseOrchestratorCli(["supervise", "--account", "182b", "--browser-creds"])
  assert.ok(oneCmd.campaign.endsWith(join("pirten-quality-campaigns", "acct-182b")))
  assert.equal(resolveDefaultCampaignDir({ allAccounts: true }, root), join(root, "pirten-quality-campaigns", "all-accounts"))
  assert.equal(resolveDefaultRepoCatalogPath(root), join(root, "pirten-quality-campaigns", "repo-catalog.json"))
  const cfg = buildQuickStartConfig(oneCmd, { env: testGatewayEnv, loadProfiles: fakeProfiles })
  assert.equal(cfg.tier, "s-tier")
  assert.equal(cfg.isolation, "container")
  assert.equal(cfg.concurrency, 32)
  assert.equal(cfg.commitChanges, true)
  assert.equal(cfg.source.allowVerifyCmd, true)
  assert.equal(cfg.maxRounds, 0)
  assert.ok(cfg.repoCatalogFile.endsWith("repo-catalog.json"))

  // 2. Stall detector + compactProgressSnapshot + formatHumanProgressLine
  const campaignDir = join(root, "watch-camp")
  const accStatePath = join(campaignDir, "round-1", "accounts", "a001", "state.json")
  await writeJson(accStatePath, {
    version: 1,
    tasks: {
      "task-stalled": {
        id: "task-stalled",
        status: "running",
        startedAt: new Date(NOW - 240_000).toISOString(),
        sessionId: "01a2c0d0-eeee-7b50-bc49-7a5d9227f825",
      },
      "task-done": {
        id: "task-done",
        status: "done",
      },
    },
  })
  const sampleState = {
    version: 1,
    campaignDir,
    config: { tier: "s-tier", qualityMode: "strict" },
    status: "running",
    statusReason: "",
    updatedAt: FINISHED_AT,
    accounts: { a001: { id: "a001", profile: "Chrome/Profile 1", gate: null } },
    queue: [],
    source: { exhausted: false },
    gates: { sandbox: null, source: null, failure: null },
    rounds: [],
    recoveryRounds: [],
    summary: { rollingPassRatePct: 96, rollingSampleCount: 50, sTierTargetMet: true, sessionsRecovered: 2 },
    activeRound: {
      roundId: "round-1",
      status: "running",
      startedAt: new Date(NOW - 240_000).toISOString(),
      accounts: { a001: { statePath: accStatePath, isolatedCodexHome: join(campaignDir, "empty-codex") } },
      slots: [
        { slotId: 1, currentTaskId: "task-stalled", accountId: "a001", status: "running" },
        { slotId: 2, currentTaskId: "task-done", accountId: "a001", status: "done" },
      ],
    },
  }
  const compact = compactProgressSnapshot(sampleState, { nowMs: NOW, stallWarnMs: 180_000 })
  assert.equal(compact.live.done, 1)
  assert.equal(compact.live.run, 1)
  assert.equal(compact.live.stalled, 1)
  assert.equal(compact.stalled[0].taskId, "task-stalled")
  assert.equal(compact.nextAction, "check_stalled")
  const humanLine = formatHumanProgressLine({
    ...sampleState,
    roundsCompleted: 0,
    queueRemaining: 0,
    liveRound: { done: 1, total: 2, running: 1, failed: 0, stalledTasks: compact.stalled },
  })
  assert.match(humanLine, /1 STALLED/)
  assert.match(humanLine, /pass=96% \(50\/50\) S-OK/)

  const inFlightState = {
    ...sampleState,
    activeRound: {
      ...sampleState.activeRound,
      startedAt: new Date(NOW - 7 * 60 * 60_000).toISOString(),
      slots: [{ slotId: 1, currentTaskId: "task-inflight", accountId: "a001", status: "pending" }],
      inFlight: {
        worker1: {
          accountId: "a001",
          taskIds: ["task-inflight"],
          startedAt: new Date(NOW - 3_000).toISOString(),
        },
      },
    },
  }
  const inFlightCompact = compactProgressSnapshot(inFlightState, { nowMs: NOW, stallWarnMs: 180_000 })
  assert.equal(inFlightCompact.live.run, 1)
  assert.equal(inFlightCompact.live.pend, 0)
  assert.equal(inFlightCompact.live.stalled, 0)

  const stopping = {
    ...sampleState,
    status: "stopping",
    overlappingRounds: [{
      ...inFlightState.activeRound,
      roundId: "round-retry",
      slots: [{ slotId: 1, currentTaskId: "task-done", accountId: "a001", status: "done" }],
      inFlight: { worker: { taskIds: ["task-done"], startedAt: new Date(NOW - 3_000).toISOString() } },
    }],
  }
  assert.deepEqual(compactProgressSnapshot(stopping, { nowMs: NOW }).live, {
    round: "round-retry", done: 0, run: 1, fail: 0, pend: 0, total: 1, stalled: 0,
  })

  const pausedRound = {
    ...sampleState.activeRound,
    roundId: "round-2",
    status: "paused_account_mismatch",
    failurePause: true,
    slots: [{ slotId: 1, currentTaskId: "task-paused", accountId: "a001", status: "retry_wait" }],
    inFlight: {},
  }
  const pausedState = {
    ...sampleState,
    status: "paused",
    activeRound: sampleState.activeRound,
    overlappingRounds: [pausedRound],
  }
  assert.equal(compactProgressSnapshot(pausedState, { nowMs: NOW }).live.round, "round-2")

  // 3. watchCampaign emits delta-only lines and exits cleanly on --until-done
  await writeJson(join(campaignDir, "orchestrator-state.json"), sampleState)
  const emitted = []
  let tick = 0
  const watched = await watchCampaign({
    campaignDir,
    intervalMs: 50,
    stallWarnMs: 180_000,
    untilDone: true,
    compact: true,
    json: true,
    now: () => NOW,
    stdout: (line) => emitted.push(line.trim()),
    sleepImpl: async () => {
      tick++
      if (tick === 2) {
        // Tick 1 had identical state (must NOT duplicate output); Tick 2 transitions to completed!
        await writeJson(join(campaignDir, "orchestrator-state.json"), {
          ...sampleState,
          status: "completed",
          activeRound: null,
          rounds: [{ roundId: "round-1" }],
        })
      }
    },
  })
  assert.equal(watched.status, "completed")
  assert.equal(watched.exitCode, 0)
  assert.equal(emitted.length, 2, "delta-only watch should emit exactly 2 lines (running + completed), skipping unchanged tick")
  assert.equal(JSON.parse(emitted[0]).status, "running")
  assert.equal(JSON.parse(emitted[1]).status, "completed")
})

test("pausedKeys 过滤 quality-orchestrator 账号：--all-accounts 自动跳过，--account 显式指定已暂停 key 报错", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pirten-orch-paused-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const pluginsFile = join(root, "plugins.json")
  await writeJson(pluginsFile, {
    plugins: [
      {
        spec: "magpie-pirten-longrun",
        options: {
          accountProfiles: { "182b": "Chrome/Profile 1", "3552": "Chrome/Profile 2" },
          pausedKeys: ["182b"],
        },
      },
    ],
  })
  const fakeProfiles = () => ({ "182b": "Chrome/Profile 1", "3552": "Chrome/Profile 2" })

  // --all-accounts skips paused 182b and keeps 3552
  const allCli = parseOrchestratorCli([
    "plan", "--all-accounts", "--campaign", join(root, "all-camp"),
    "--plugin-options-file", pluginsFile,
  ])
  const allCfg = buildQuickStartConfig(allCli, { env: {}, loadProfiles: fakeProfiles })
  const resolvedAll = resolveOrchestratorAccounts(allCfg, { env: {}, loadProfiles: fakeProfiles })
  assert.deepEqual(resolvedAll.map((a) => a.id), ["3552"])

  // --account 182b fails immediately with clear pausedKeys message
  const singleCli = parseOrchestratorCli([
    "plan", "--account", "182b", "--campaign", join(root, "single-camp"),
    "--plugin-options-file", pluginsFile,
  ])
  assert.throws(
    () => buildQuickStartConfig(singleCli, { env: {}, loadProfiles: fakeProfiles }),
    /paused in pausedKeys \(182b\)/,
  )

  // All accounts paused -> throws clear error
  assert.throws(
    () => resolveOrchestratorAccounts({
      campaignDir: join(root, "all-paused"),
      accountProfiles: { "182b": "Chrome/Profile 1" },
      pausedKeys: ["182b"],
      qualityMode: "strict",
    }, { env: {} }),
    /all configured accounts are paused in pausedKeys \(182b\)/,
  )
})

test("编排器支持固定/指定仓库池、denylist 子命令与运行期授权/安全失败自动拉黑并清洗队列", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-curated-deny-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const denylistFile = join(root, "global-denylist.json")
  const fakeProfiles = () => ({ "182b": "Chrome/Profile 1" })

  const pinnedCli = parseOrchestratorCli([
    "plan",
    "--campaign", join(root, "camp-pinned"),
    "--account", "182b",
    "--repos", "colinhacks/zod,pallets/click",
    "--reuse-repos",
    "--repo-denylist", denylistFile,
  ])
  const pinnedCfg = buildQuickStartConfig(pinnedCli, { env: {}, loadProfiles: fakeProfiles })
  assert.equal(pinnedCfg.source.type, "curated-pool")
  assert.deepEqual(pinnedCfg.source.repos, ["colinhacks/zod", "pallets/click"])
  assert.equal(pinnedCfg.source.includeCurated, false)
  assert.equal(pinnedCfg.source.reuseRepos, true)
  assert.equal(pinnedCfg.repoDenylistFile, denylistFile)

  const addCli = parseOrchestratorCli([
    "denylist", "add", "acme/risky-repo",
    "--repo-denylist", denylistFile,
    "--category", "authorization",
    "--reason", "unapproved in Pirten",
    "--json",
  ])
  const addRes = runDenylistCommand(addCli, { stdout: () => {} })
  assert.equal(addRes.exitCode, 0)
  assert.equal(loadRepoDenylist(denylistFile).repos["github:acme/risky-repo"]?.category, "authorization")

  const listRes = runDenylistCommand(parseOrchestratorCli(["denylist", "list", "--repo-denylist", denylistFile, "--json"]), {
    stdout: () => {},
  })
  assert.equal(listRes.summary.total, 1)

  const rmRes = runDenylistCommand(parseOrchestratorCli(["denylist", "remove", "acme/risky-repo", "--repo-denylist", denylistFile]), {
    stdout: () => {},
  })
  assert.equal(rmRes.removed, true)
  assert.equal(Object.keys(loadRepoDenylist(denylistFile).repos).length, 0)

  const campDir = join(root, "camp-runtime")
  const badRepoDir = join(campDir, "repos", "bad-repo")
  const goodRepoDir = join(campDir, "repos", "good-repo")
  await mkdir(badRepoDir, { recursive: true })
  await mkdir(goodRepoDir, { recursive: true })
  const manifestPath = join(root, "tasks.json")
  await writeJson(manifestPath, {
    defaults: { model: "pirten-longrun/gpt-6.3-astra", effort: "low", timeoutMs: 30_000, qualityMode: "lenient" },
    tasks: [
      { id: "bad-1", cwd: badRepoDir, repoUrl: "https://github.com/org/bad-repo.git", repoClaimKey: "github:org/bad-repo#angle=a", prompt: "audit" },
      { id: "bad-2", cwd: badRepoDir, repoUrl: "https://github.com/org/bad-repo.git", repoClaimKey: "github:org/bad-repo#angle=b", prompt: "audit" },
      { id: "good-1", cwd: goodRepoDir, repoUrl: "https://github.com/org/good-repo.git", prompt: "audit" },
    ],
  })

  const executedTaskIds = []
  const runResult = await runCampaign({
    campaignDir: campDir,
    config: {
      source: { type: "manifest", manifest: manifestPath },
      accounts: [{ id: "182b", profile: "Chrome/Profile 1" }],
      qualityMode: "lenient",
      isolation: "host",
      repoDenylistFile: denylistFile,
      maxRounds: 1,
      tasksPerRound: 1,
      concurrency: 1,
      maxConcurrency: 1,
      maxReplacementsPerSlot: 2,
      pauseAfterFailures: 4,
      probeSummary: false,
      verifySession: false,
      cleanup: { enabled: false },
    },
    deps: {
      now: () => NOW,
      sleep: async () => {},
      spawnTaskRunner: async (invocation) => {
        const tid = invocation.taskIds[0]
        executedTaskIds.push(tid)
        const stateObj = tid === "bad-1"
          ? {
              version: 1,
              tasks: {
                [tid]: {
                  id: tid,
                  status: "failed",
                  error: "该开源仓库未通过授权审核 (not authorized for this repository)",
                  finishedAt: FINISHED_AT,
                },
              },
            }
          : {
              version: 1,
              tasks: {
                [tid]: {
                  id: tid,
                  status: "done",
                  qualityMode: "lenient",
                  qualityGatePassed: true,
                  quality: { ok: true, status: "complete", assistantTurns: 25, toolCalls: 4 },
                  finishedAt: FINISHED_AT,
                },
              },
            }
        await writeJson(invocation.statePath, stateObj)
        return { exitCode: tid === "bad-1" ? 1 : 0, signal: null, stdout: "", stderr: "" }
      },
    },
  })

  assert.equal(runResult.outcome, "completed")
  assert.deepEqual(executedTaskIds, ["bad-1", "good-1"])
  assert.equal(runResult.state.accounts["182b"].gate, null, "repo authorization failure must NOT lock the account")
  const persistedDeny = loadRepoDenylist(denylistFile)
  assert.equal(persistedDeny.repos["github:org/bad-repo"]?.category, "authorization")
})

test("Worker 默认执行器只允许容器沙箱，并仅把工作目录与隔离 CODEX_HOME 挂进 /workspace", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-worker-container-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "worktree")
  const codexHome = join(root, "codex-home")
  await mkdir(cwd, { recursive: true })
  await mkdir(codexHome, { recursive: true })

  assert.equal(assertContainerWorkerIsolation("container"), "container")
  assert.throws(() => assertContainerWorkerIsolation("host", "container"), /refusing to run on the host/)
  assert.throws(() => assertContainerWorkerIsolation("off", "container"), /refusing to run on the host/)
  assert.throws(() => assertContainerWorkerIsolation("", "host"), /refusing to run on the host/)

  const calls = []
  const prompt = "修复 src/parser.mjs 的端口校验并运行 npm test 验证。"
  const res = await runContainerCodexWorker({
    mode: "exec",
    prompt,
    cwd,
    codexHome,
    model: "gpt-6.3-astra",
    effort: "high",
    timeoutMs: 5_000,
    env: {},
    standaloneRuntime: { port: 18888, clientToken: "local-runtime-token" },
    detectRuntime: () => ({ ready: true, fullyReady: true, engine: "podman" }),
    baseRunner: async (bin, args, opts) => {
      calls.push({ bin, args, opts })
      return { status: 0, stdout: "all done", stderr: "" }
    },
  })

  assert.equal(res.status, 0)
  const workerCall = calls.find(({ args }) => args[0] === "run" && args.includes("--network"))
  const proxyCall = calls.find(({ args }) => args.includes("/opt/model-proxy.mjs"))
  assert.ok(workerCall)
  assert.ok(proxyCall)
  const { bin, args } = workerCall
  assert.equal(bin, "podman")
  assert.equal(args[0], "run")
  assert.ok(args.includes("--rm"))
  assert.ok(args.includes("--cap-drop=ALL"))
  assert.equal(args[args.indexOf("--network") + 1], CONTAINER_INTERNAL_NETWORK)
  assert.equal(args.some((arg) => /^https?_proxy=/i.test(arg)), false)
  assert.equal(args[args.indexOf("-w") + 1], "/workspace")
  const mounts = args.filter((arg) => typeof arg === "string" && /:\/(?:workspace|home\/sandbox\/\.codex-host):rw$/.test(arg))
  assert.equal(mounts.length, 2, "container must only mount the worker workspace and its own CODEX_HOME")
  assert.ok(args.some((arg) => arg.endsWith(":/workspace:rw")))
  assert.ok(args.some((arg) => arg.endsWith(":/home/sandbox/.codex-host:rw")))
  assert.equal(args[args.indexOf("--sandbox") + 1], "danger-full-access")
  assert.ok(args.includes(prompt), "worker prompt must reach codex unchanged")
  assert.doesNotMatch(args.join(" "), /Worker execution contract|run-verify\.cjs|\[quality-repair\]/)

  const proxyName = proxyCall.args[proxyCall.args.indexOf("--name") + 1]
  assert.match(proxyName, /^pirten-model-proxy-/)
  assert.ok(proxyCall.args.includes("MODEL_PROXY_TARGET_HOST=host.containers.internal"))
  assert.ok(proxyCall.args.includes("MODEL_PROXY_TARGET_PORT=18888"))
  assert.ok(calls.some(({ args: callArgs }) => callArgs[0] === "network" && callArgs[1] === "create" && callArgs.includes("--internal")))
  assert.ok(calls.some(({ args: callArgs }) => callArgs[0] === "network" && callArgs[1] === "connect" && callArgs.includes(CONTAINER_INTERNAL_NETWORK)))
  assert.ok(calls.some(({ args: callArgs }) => callArgs[0] === "rm" && callArgs.includes(proxyName)), "model proxy must be removed after the turn")

  const config = await readFile(join(codexHome, "config.toml"), "utf8")
  assert.match(config, /base_url = "http:\/\/pirten-model-proxy-[^"]+:18765\/v1"/)
  assert.doesNotMatch(config, /host\.containers\.internal|18888/)
  assert.doesNotMatch(config, /pirten-quality-campaigns|worktree|campaign/i)
  const auth = JSON.parse(await readFile(join(codexHome, "auth.json"), "utf8"))
  assert.equal(auth.OPENAI_API_KEY, "local-runtime-token")
})

test("容器依赖卷可挂载给 Worker，验证命令在断网容器内执行", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "orchestrator-deps-volume-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, "worktree")
  const codexHome = join(root, "codex-home")
  await mkdir(cwd, { recursive: true })
  await mkdir(codexHome, { recursive: true })
  const workspaceMounts = [{ name: "deps-vol", target: "/workspace/node_modules" }]

  const workerCalls = []
  await runContainerCodexWorker({
    mode: "exec",
    prompt: "修复解析器边界并运行 npm test 验证。",
    cwd,
    codexHome,
    model: "gpt-6.3-astra",
    effort: "high",
    timeoutMs: 5_000,
    env: {},
    containerMemory: "2g",
    containerCpus: "2",
    workspaceMounts,
    standaloneRuntime: { port: 18888, clientToken: "local-runtime-token" },
    detectRuntime: () => ({ ready: true, fullyReady: true, engine: "podman" }),
    baseRunner: async (bin, args, opts) => {
      workerCalls.push({ bin, args, opts })
      return { status: 0, stdout: "done", stderr: "" }
    },
  })
  const workerCall = workerCalls.find(({ args }) => args[0] === "run" && args.includes("--network"))
  assert.ok(workerCall.args.includes("deps-vol:/workspace/node_modules:rw"))
  assert.ok(workerCall.args.includes("--memory=2g"))
  assert.ok(workerCall.args.includes("--cpus=2"))

  const shellCalls = []
  const verify = runContainerShellCommand({
    command: "npm test",
    cwd,
    env: {},
    timeoutMs: 60_000,
    containerMemory: "2g",
    containerCpus: "2",
    workspaceMounts,
    detect: () => ({ ready: true, fullyReady: true, engine: "podman" }),
    spawnSyncImpl: (bin, args, opts) => {
      shellCalls.push({ bin, args, opts })
      return { status: 0, stdout: "tests pass\n", stderr: "", error: null }
    },
  })
  assert.deepEqual(verify, { status: 0, stdout: "tests pass\n", stderr: "", timedOut: false })
  assert.equal(shellCalls.length, 1)
  assert.equal(shellCalls[0].bin, "podman")
  assert.ok(shellCalls[0].args.includes("--cap-drop=ALL"))
  assert.equal(shellCalls[0].args[shellCalls[0].args.indexOf("--network") + 1], "none")
  assert.ok(shellCalls[0].args.includes("deps-vol:/workspace/node_modules:rw"))
  assert.deepEqual(shellCalls[0].args.slice(-3), ["pirten-longrun-sandbox:latest", "-c", "npm test"])
  assert.equal(shellCalls[0].opts.timeout, 60_000)

  assert.throws(() => runContainerShellCommand({
    command: "npm test",
    cwd,
    detect: () => ({ ready: false, fullyReady: false, engine: "podman" }),
    spawnSyncImpl: () => assert.fail("must not spawn when runtime is not ready"),
  }), /container runtime is not ready/)

  const cli = parseOrchestratorCli([
    "track", "send", "markedjs/marked", "4155",
    "--node-modules-volume", "deps-vol",
    "--container-memory", "2g",
    "--container-cpus", "2",
  ])
  assert.equal(cli.nodeModulesVolume, "deps-vol")
  assert.equal(cli.containerMemory, "2g")
  assert.equal(cli.containerCpus, "2")
})
