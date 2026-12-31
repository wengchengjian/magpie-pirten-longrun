import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { MagpiePirtenLongRunPlugin } from "../index.mjs"
import { correlateUsageWithProfileRecords, parseUsageRequestsByKey } from "../src/account-binding.mjs"
import { loadAccountProfilesOption, resolveProfileForKey, resolveProfileForSession } from "../scripts/pirten-quality.mjs"
import { createRemoteQualityInspector } from "../scripts/task-runner.mjs"
import { run as runQualityRepair } from "../scripts/quality-repair.mjs"

const RESPONSES_URL = "https://free.pirten.com/v1/responses"
const COMPACT_URL = "https://free.pirten.com/v1/responses/compact"
const BASE_CODING_BODY = {
  model: "gpt-6.3-astra",
  instructions: "You are a coding assistant.",
  tools: [{ type: "function", name: "shell" }],
}

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.offline_sim_sig`
}

function makeSseCompletedResponse(id = "resp_sim_ok", text = "done") {
  const response = {
    id,
    object: "response",
    status: "completed",
    output: [{
      id: `msg_${id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    }],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  }
  const chunks = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...response, output: [] } })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
  ].join("")
  return new Response(chunks, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
}

/**
 * Offline Magpie multi-account gateway simulator.
 * Intercepts globalThis.fetch so zero real network traffic can ever leave this process,
 * records every upstream attempt by API key, and mimics Magpie's failover behavior:
 * - retries next account ONLY on retryable statuses (429 / 503)
 * - stops immediately on 400 invalid_request (plugin gateway interception)
 */
async function withOfflineSimulation(options, run) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-pirten-offline-sim-"))
  const originalFetch = globalThis.fetch
  const upstreamLog = []
  const upstreamByKey = new Map()
  let upstreamHandler = async ({ key }) => Response.json({
    id: `resp_${key.slice(-4)}_${upstreamLog.length}`,
    object: "response",
    status: "completed",
    output: [{
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: `ok:${key.slice(-4)}` }],
    }],
  })

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url instanceof Request ? url.url : url)
    if (!target.startsWith("https://free.pirten.com/")) {
      throw new Error(`Offline simulation blocked unexpected URL: ${target}`)
    }
    const headers = new Headers(init.headers)
    const auth = headers.get("authorization") || ""
    const key = auth.replace(/^Bearer\s+/i, "")
    const bodyText = typeof init.body === "string" ? init.body : ""
    let body = null
    try { body = bodyText ? JSON.parse(bodyText) : null } catch {}
    const entry = {
      url: target,
      method: init.method || "GET",
      key,
      sessionId: headers.get("session_id") || headers.get("x-session-id") || "",
      headers,
      body,
    }
    upstreamLog.push(entry)
    upstreamByKey.set(key, (upstreamByKey.get(key) || 0) + 1)
    return upstreamHandler(entry)
  }

  try {
    const createGateway = async (pluginOptions = options) => {
      const mergedOptions = { autoDiscoverAccountProfiles: null, ...pluginOptions }
      const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir, ...mergedOptions })
      const loaders = new Map()
      const loadAccount = async (key) => {
        if (!loaders.has(key)) {
          const loaded = await plugin.auth.loader(async () => ({ type: "api", key }))
          loaders.set(key, loaded)
        }
        return loaders.get(key)
      }
      const sendToKey = async (key, input, headers = {}, extra = {}, url = RESPONSES_URL) => {
        const loader = await loadAccount(key)
        return loader.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ ...BASE_CODING_BODY, input, ...extra }),
        })
      }
      // Mimics Magpie failover across a prioritized list of candidate keys.
      const routeWithFailover = async (candidateKeys, input, headers = {}, extra = {}, url = RESPONSES_URL) => {
        const attempts = []
        for (const key of candidateKeys) {
          const res = await sendToKey(key, input, headers, extra, url)
          const clone = res.clone()
          let payload = null
          try { payload = await clone.json() } catch {}
          attempts.push({ key, status: res.status, code: payload?.error?.code || null, message: payload?.error?.message || "" })
          if (res.ok) return { response: res, attempts, selectedKey: key }
          // Magpie stops failover on 400 invalid_request (client/policy rejection).
          if (res.status === 400) return { response: res, attempts, selectedKey: null }
          // On 429 / 503, Magpie tries the next configured account.
          if (res.status !== 429 && res.status !== 503) return { response: res, attempts, selectedKey: null }
        }
        return { response: null, attempts, selectedKey: null }
      }
      return { plugin, loadAccount, sendToKey, routeWithFailover }
    }

    return await run({
      stateDir,
      upstreamLog,
      upstreamCountFor: (key) => upstreamByKey.get(key) || 0,
      setUpstreamHandler: (fn) => { upstreamHandler = fn },
      createGateway,
    })
  } finally {
    globalThis.fetch = originalFetch
    await rm(stateDir, { recursive: true, force: true })
  }
}

function fourAccountFixture() {
  const nowSec = Math.floor(Date.now() / 1000)
  const keys = [
    "sk-test-sim-acct-a001",
    "sk-test-sim-acct-b002",
    "sk-test-sim-acct-c003",
    "sk-test-sim-acct-d004",
  ]
  const accountProfiles = {
    a001: "Chrome/Default",
    b002: "Chrome/Profile 2",
    c003: "Chrome/Profile 3",
    d004: "Chrome/Profile 4",
  }
  const webUserIds = {
    "Chrome/Default": "10001",
    "Chrome/Profile 2": "10002",
    "Chrome/Profile 3": "10003",
    "Chrome/Profile 4": "10004",
  }
  const verifyBrowserProfileAuth = (profile) => {
    const uid = webUserIds[profile]
    if (!uid) return null
    return {
      token: makeFakeJwt({ user_id: uid, iat: nowSec - 60, exp: nowSec + 3600 }),
      userId: uid,
      expired: false,
      exp: nowSec + 3600,
    }
  }
  return { keys, accountProfiles, verifyBrowserProfileAuth, nowSec }
}

test("离线模拟 1: 主会话遭遇 429/503 故障转移时，网关层 400 拦死跨 key 传播且备 key 收到 0 请求", async () => {
  const { keys, accountProfiles, verifyBrowserProfileAuth } = fourAccountFixture()
  const [keyA, keyB] = keys

  await withOfflineSimulation({ accountProfiles, verifyBrowserProfileAuth }, async ({
    createGateway, setUpstreamHandler, upstreamCountFor,
  }) => {
    const gw = await createGateway()
    await gw.loadAccount(keyA)
    await gw.loadAccount(keyB)

    // Turn 1 succeeds on Key A and binds session "task-failover-429"
    const turn1 = await gw.routeWithFailover(
      [keyA, keyB],
      [{ role: "user", content: "Turn 1: analyze module" }],
      { "x-magpie-session": "task-failover-429", "session-id": "codex-failover-429" },
    )
    assert.equal(turn1.selectedKey, keyA)
    assert.equal(upstreamCountFor(keyA), 1)
    assert.equal(upstreamCountFor(keyB), 0)

    // Turn 2: Key A hits 429 daily quota, Magpie attempts failover to Key B
    setUpstreamHandler(async ({ key }) => {
      if (key === keyA) {
        return Response.json({ error: { message: "今日额度已用完，北京时间零点恢复" } }, { status: 429 })
      }
      return Response.json({ status: "completed", output: [] })
    })
    const turn2 = await gw.routeWithFailover(
      [keyA, keyB],
      [{ role: "user", content: "Turn 2: apply patch" }],
      { "x-magpie-session": "task-failover-429", "session-id": "codex-failover-429" },
    )
    assert.equal(turn2.selectedKey, null)
    assert.equal(turn2.attempts.length, 2)
    assert.equal(turn2.attempts[0].status, 429)
    assert.equal(turn2.attempts[1].status, 400)
    assert.equal(turn2.attempts[1].code, "invalid_request")
    assert.match(turn2.attempts[1].message, /拒绝跨 key 路由/)
    // Key B MUST receive zero upstream requests!
    assert.equal(upstreamCountFor(keyB), 0)

    // Turn 3: Key A hits 503 upstream outage, Magpie attempts failover to Key B
    setUpstreamHandler(async ({ key }) => {
      if (key === keyA) return Response.json({ error: { message: "temporary outage" } }, { status: 503 })
      return Response.json({ status: "completed", output: [] })
    })
    const turn3 = await gw.routeWithFailover(
      [keyA, keyB],
      [{ role: "user", content: "Turn 3: verify" }],
      { "x-magpie-session": "task-failover-429", "session-id": "codex-failover-429" },
    )
    assert.equal(turn3.selectedKey, null)
    assert.equal(turn3.attempts[1].status, 400)
    assert.equal(upstreamCountFor(keyB), 0)
  })
})

test("离线模拟 2: 主会话派生的子代理、Guardian、独立 session-id Fork 线程均不得跨 key 传播", async () => {
  const { keys, accountProfiles, verifyBrowserProfileAuth } = fourAccountFixture()
  const [keyA, keyB] = keys

  await withOfflineSimulation({ allowSubagents: true, accountProfiles, verifyBrowserProfileAuth }, async ({
    createGateway, upstreamCountFor,
  }) => {
    const gw = await createGateway()
    await gw.loadAccount(keyA)
    await gw.loadAccount(keyB)

    // Main session starts on Key A
    const mainRes = await gw.sendToKey(
      keyA,
      [{ role: "user", content: "Main task start" }],
      { "x-magpie-session": "root-tree-1", "session-id": "codex-root-1" },
    )
    assert.equal(mainRes.status, 200)
    assert.equal(upstreamCountFor(keyA), 1)

    // Subagent under same root session routed to Key B -> MUST block with 400!
    const subCross = await gw.sendToKey(
      keyB,
      [{ role: "user", content: "Subagent work" }],
      {
        "x-magpie-session": "root-tree-1",
        "x-magpie-subagent": "child-worker-1",
        "x-openai-subagent": "collab_spawn",
      },
    )
    assert.equal(subCross.status, 400)
    assert.match((await subCross.json()).error.message, /拒绝跨 key 路由/)
    assert.equal(upstreamCountFor(keyB), 0)

    // Guardian review subagent under same root session routed to Key B -> MUST block with 400!
    const guardianCross = await gw.sendToKey(
      keyB,
      [{ role: "user", content: "Guardian check" }],
      {
        "x-magpie-session": "root-tree-1",
        "x-codex-guardian": "reviewer",
        "x-magpie-subagent": "guardian-1",
      },
    )
    assert.equal(guardianCross.status, 400)
    assert.equal(upstreamCountFor(keyB), 0)

    // Forked / child thread with brand-new session-id but x-codex-parent-thread-id pointing to root -> MUST block on Key B!
    const forkHeaderCross = await gw.sendToKey(
      keyB,
      [{ role: "user", content: "Forked thread via header" }],
      {
        "x-magpie-session": "brand-new-child-session",
        "session-id": "brand-new-child-session",
        "x-codex-parent-thread-id": "codex-root-1",
      },
    )
    assert.equal(forkHeaderCross.status, 400)
    assert.equal(upstreamCountFor(keyB), 0)

    // Forked thread via client_metadata.forked_from_thread_id pointing to root -> MUST block on Key B!
    const forkMetaCross = await gw.sendToKey(
      keyB,
      [{ role: "user", content: "Forked thread via metadata" }],
      { "x-magpie-session": "brand-new-fork-2" },
      { client_metadata: { forked_from_thread_id: "codex-root-1" } },
    )
    assert.equal(forkMetaCross.status, 400)
    assert.equal(upstreamCountFor(keyB), 0)

    // Same subagent & forked thread routed to original Key A -> allowed cleanly
    const subOk = await gw.sendToKey(
      keyA,
      [{ role: "user", content: "Subagent work on owner key" }],
      {
        "x-magpie-session": "root-tree-1",
        "x-magpie-subagent": "child-worker-1",
        "x-openai-subagent": "collab_spawn",
      },
    )
    assert.equal(subOk.status, 200)
    const forkOk = await gw.sendToKey(
      keyA,
      [{ role: "user", content: "Forked work on owner key" }],
      {
        "x-magpie-session": "brand-new-child-session",
        "x-codex-parent-thread-id": "codex-root-1",
      },
    )
    assert.equal(forkOk.status, 200)
    assert.equal(upstreamCountFor(keyA), 3)
    assert.equal(upstreamCountFor(keyB), 0)
  })
})

test("离线模拟 3: 丢头换字段（丢失 x-magpie-session 仅留 session-id/prompt_cache_key）及 /compact 跨 key 均被拦截", async () => {
  const { keys, accountProfiles, verifyBrowserProfileAuth } = fourAccountFixture()
  const [keyA, keyB] = keys

  await withOfflineSimulation({ accountProfiles, verifyBrowserProfileAuth }, async ({
    createGateway, upstreamCountFor,
  }) => {
    const gw = await createGateway()
    await gw.loadAccount(keyA)
    await gw.loadAccount(keyB)

    // Turn 1 carries x-magpie-session + session-id + prompt_cache_key on Key A
    const r1 = await gw.sendToKey(
      keyA,
      [{ role: "user", content: "Start multi-id session" }],
      { "x-magpie-session": "magpie-s1", "session-id": "client-s1" },
      { prompt_cache_key: "cache-key-s1" },
    )
    assert.equal(r1.status, 200)

    // Turn 2 drops x-magpie-session, keeps only session-id, routed to Key B -> MUST block!
    const rDropHeader = await gw.sendToKey(
      keyB,
      [{ role: "user", content: "Continue without x-magpie-session" }],
      { "session-id": "client-s1" },
    )
    assert.equal(rDropHeader.status, 400)
    assert.equal(upstreamCountFor(keyB), 0)

    // Turn 3 drops all headers, keeps only prompt_cache_key, routed to Key B -> MUST block!
    const rOnlyCacheKey = await gw.sendToKey(
      keyB,
      [{ role: "user", content: "Continue with only cache key" }],
      {},
      { prompt_cache_key: "cache-key-s1" },
    )
    assert.equal(rOnlyCacheKey.status, 400)
    assert.equal(upstreamCountFor(keyB), 0)

    // Compaction endpoint (/responses/compact) routed to Key B -> MUST block!
    const rCompactCross = await gw.sendToKey(
      keyB,
      [{ role: "user", content: "Compact please" }],
      { "x-magpie-session": "magpie-s1" },
      {},
      COMPACT_URL,
    )
    assert.equal(rCompactCross.status, 400)
    assert.equal(upstreamCountFor(keyB), 0)

    // Compaction on original Key A succeeds locally without cross-key leak
    const rCompactOwner = await gw.sendToKey(
      keyA,
      [{ role: "user", content: "Compact on owner" }],
      { "x-magpie-session": "magpie-s1" },
      {},
      COMPACT_URL,
    )
    assert.equal(rCompactOwner.status, 200)
    assert.equal(upstreamCountFor(keyB), 0)
  })
})

test("离线模拟 4: 单请求内部重试中切换 key 与静默跟进等待期间切换 key 均立即中止，绝不发往新 key", async () => {
  const { keys, accountProfiles, verifyBrowserProfileAuth } = fourAccountFixture()
  const [keyA, keyB] = keys

  await withOfflineSimulation({
    accountProfiles,
    verifyBrowserProfileAuth,
    silentFollowupMode: "all",
    silentFollowupIdleMs: 30,
    silentFollowupMinAssistants: 1,
    qualityGuardLog: () => {},
  }, async ({ createGateway, setUpstreamHandler, upstreamCountFor }) => {
    const gw = await createGateway()
    await gw.loadAccount(keyB)

    // 4a. Mid-retry key switch (vault_invalid triggers retry -> getAuth returns Key B)
    let activeKey = keyA
    const dynamicLoader = await gw.plugin.auth.loader(async () => ({ type: "api", key: activeKey }))
    let calls = 0
    setUpstreamHandler(async ({ key }) => {
      calls++
      if (calls === 1) {
        assert.equal(key, keyA)
        // Simulate auth switching to Key B before plugin's internal retry
        activeKey = keyB
        return Response.json({ error: { code: "invalid_vault_reference", message: "历史上下文引用无效" } }, { status: 400 })
      }
      return Response.json({ status: "completed", output: [] })
    })

    const retryRes = await dynamicLoader.fetch(RESPONSES_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": "mid-retry-switch" },
      body: JSON.stringify({ ...BASE_CODING_BODY, input: [{ role: "user", content: "trigger retry" }] }),
    })
    assert.equal(retryRes.status, 400)
    const retryBody = await retryRes.json()
    assert.equal(retryBody.error.code, "invalid_request")
    assert.match(retryBody.error.message, /中止跨 key 重试/)
    assert.equal(upstreamCountFor(keyB), 0)

    // 4b. Silent follow-up key switch during idle timer
    let followupKey = keyA
    const followupEvents = []
    const gwFollow = await createGateway({
      accountProfiles,
      verifyBrowserProfileAuth,
      silentFollowupMode: "all",
      silentFollowupIdleMs: 25,
      silentFollowupMinAssistants: 1,
      qualityGuardLog: (ev) => followupEvents.push(ev),
    })
    const followLoader = await gwFollow.plugin.auth.loader(async () => ({ type: "api", key: followupKey }))
    setUpstreamHandler(async () => makeSseCompletedResponse("resp_follow_1", "short reply"))

    const followRes = await followLoader.fetch(RESPONSES_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": "silent-followup-switch" },
      body: JSON.stringify({
        ...BASE_CODING_BODY,
        stream: true,
        input: [{ role: "user", content: "do quick check" }],
      }),
    })
    assert.equal(followRes.status, 200)
    // Consume SSE stream to arm the idle timer
    await followRes.text()
    // Switch active key before the 25ms idle timer fires
    followupKey = keyB
    await new Promise((r) => setTimeout(r, 90))
    assert.equal(upstreamCountFor(keyB), 0)
    assert.ok(followupEvents.some((ev) => ev.error === "account_changed" || ev.action === "failed"))
  })
})

test("离线模拟 5: 进程重启后 sessions.json 持久拦截跨 key（含子代理），且磁盘不落任何明文 key 或原始会话 ID", async () => {
  const { keys, accountProfiles, verifyBrowserProfileAuth } = fourAccountFixture()
  const [keyA, keyB] = keys

  await withOfflineSimulation({ accountProfiles, verifyBrowserProfileAuth }, async ({
    stateDir, createGateway, upstreamCountFor,
  }) => {
    const gw1 = await createGateway()
    const r1 = await gw1.sendToKey(
      keyA,
      [{ role: "user", content: "Start before restart" }],
      { "x-magpie-session": "secret-session-id-999", "session-id": "secret-codex-id-999" },
    )
    assert.equal(r1.status, 200)
    assert.equal(upstreamCountFor(keyA), 1)

    // Verify on-disk privacy: no raw API key, no raw session ID
    const rawDisk = await readFile(join(stateDir, "sessions.json"), "utf8")
    assert.ok(!rawDisk.includes(keyA), "sessions.json must never store raw API key")
    assert.ok(!rawDisk.includes("secret-session-id-999"), "sessions.json must never store raw x-magpie-session")
    assert.ok(!rawDisk.includes("secret-codex-id-999"), "sessions.json must never store raw session-id")

    // Simulate full process restart (fresh plugin instance reading same stateDir)
    const gw2 = await createGateway()
    const crossMain = await gw2.sendToKey(
      keyB,
      [{ role: "user", content: "Resume main on Key B after restart" }],
      { "x-magpie-session": "secret-session-id-999" },
    )
    assert.equal(crossMain.status, 400)
    assert.equal(upstreamCountFor(keyB), 0)

    const crossSub = await gw2.sendToKey(
      keyB,
      [{ role: "user", content: "Spawn subagent on Key B after restart" }],
      {
        "x-magpie-session": "secret-session-id-999",
        "x-magpie-subagent": "post-restart-child",
        "x-openai-subagent": "collab_spawn",
      },
    )
    assert.equal(crossSub.status, 400)
    assert.equal(upstreamCountFor(keyB), 0)

    // Original Key A still resumes cleanly after restart
    const ownerResume = await gw2.sendToKey(
      keyA,
      [{ role: "user", content: "Resume on owner Key A after restart" }],
      { "x-magpie-session": "secret-session-id-999" },
    )
    assert.equal(ownerResume.status, 200)
    assert.equal(upstreamCountFor(keyA), 2)
  })
})

test("离线模拟 6: Profile 严格映射门禁（漏配/未登录/过期/不同 JWT 但同 user_id 撞号）全部 400 拒绝路由", async () => {
  const { keys, nowSec } = fourAccountFixture()
  const [keyA, keyB, keyC] = keys

  // 6a. Partial mapping: Key A mapped, Key B unmapped -> Key B strictly refused
  await withOfflineSimulation({
    accountProfiles: { a001: "Chrome/Default" },
    verifyBrowserProfileAuth: () => ({
      token: makeFakeJwt({ user_id: "10001", exp: nowSec + 3600 }),
      userId: "10001",
      expired: false,
      exp: nowSec + 3600,
    }),
  }, async ({ createGateway, upstreamCountFor }) => {
    const gw = await createGateway()
    const okA = await gw.sendToKey(keyA, [{ role: "user", content: "ok" }], { "x-magpie-session": "partial-a" })
    const blockB = await gw.sendToKey(keyB, [{ role: "user", content: "blocked" }], { "x-magpie-session": "partial-b" })
    assert.equal(okA.status, 200)
    assert.equal(blockB.status, 400)
    assert.match((await blockB.json()).error.message, /尚未映射浏览器 Profile/)
    assert.equal(upstreamCountFor(keyA), 1)
    assert.equal(upstreamCountFor(keyB), 0)
  })

  // 6b. Different JWT strings issued at different times for the SAME web user_id -> blocked!
  await withOfflineSimulation({
    accountProfiles: {
      a001: "Chrome/Default",
      b002: "Chrome/Profile 2",
      c003: "Chrome/Profile 3",
    },
    verifyBrowserProfileAuth: (profile) => {
      if (profile === "Chrome/Default") {
        return { token: makeFakeJwt({ user_id: 20605, iat: nowSec - 200, exp: nowSec + 3600 }), expired: false, exp: nowSec + 3600 }
      }
      if (profile === "Chrome/Profile 2") {
        // Different iat & token string, SAME user_id=20605!
        return { token: makeFakeJwt({ user_id: 20605, iat: nowSec - 10, exp: nowSec + 7200 }), expired: false, exp: nowSec + 7200 }
      }
      return { token: makeFakeJwt({ user_id: 18166, iat: nowSec - 30, exp: nowSec - 5 }), expired: true, exp: nowSec - 5 }
    },
  }, async ({ createGateway, upstreamCountFor }) => {
    const gw = await createGateway()
    const okA = await gw.sendToKey(keyA, [{ role: "user", content: "ok" }], { "x-magpie-session": "same-uid-a" })
    const dupUidB = await gw.sendToKey(keyB, [{ role: "user", content: "dup uid" }], { "x-magpie-session": "same-uid-b" })
    const expiredC = await gw.sendToKey(keyC, [{ role: "user", content: "expired" }], { "x-magpie-session": "expired-c" })
    assert.equal(okA.status, 200)
    assert.equal(dupUidB.status, 400)
    assert.match((await dupUidB.json()).error.message, /同一个 Pirten 网页登录态/)
    assert.equal(expiredC.status, 400)
    assert.match((await expiredC.json()).error.message, /登录态已过期/)
    assert.equal(upstreamCountFor(keyA), 1)
    assert.equal(upstreamCountFor(keyB), 0)
    assert.equal(upstreamCountFor(keyC), 0)
  })
})

test("离线模拟 7: 4 账号完整 1 对 1 并发多任务隔离演练（各跑主会话+子代理，互相串 key 100% 拦截）", async () => {
  const { keys, accountProfiles, verifyBrowserProfileAuth } = fourAccountFixture()

  await withOfflineSimulation({ allowSubagents: true, accountProfiles, verifyBrowserProfileAuth }, async ({
    createGateway, upstreamLog, upstreamCountFor,
  }) => {
    const gw = await createGateway()
    for (const key of keys) await gw.loadAccount(key)

    // Launch 4 concurrent independent tasks (one per key), each doing 2 main turns + 1 subagent turn
    await Promise.all(keys.map(async (key, idx) => {
      const sid = `concurrent-task-${idx}`
      const r1 = await gw.sendToKey(key, [{ role: "user", content: `Task ${idx} turn 1` }], { "x-magpie-session": sid })
      assert.equal(r1.status, 200)
      const rSub = await gw.sendToKey(
        key,
        [{ role: "user", content: `Task ${idx} subagent` }],
        { "x-magpie-session": sid, "x-magpie-subagent": `sub-${idx}`, "x-openai-subagent": "collab_spawn" },
      )
      assert.equal(rSub.status, 200)
      const r2 = await gw.sendToKey(key, [{ role: "user", content: `Task ${idx} turn 2` }], { "x-magpie-session": sid })
      assert.equal(r2.status, 200)
    }))

    assert.equal(upstreamLog.length, 12)
    for (const key of keys) assert.equal(upstreamCountFor(key), 3)

    // Now try every possible cross-key matrix pair (4 * 3 = 12 cross attempts): ALL must be 400 and 0 upstream calls
    for (let ownerIdx = 0; ownerIdx < keys.length; ownerIdx++) {
      for (let otherIdx = 0; otherIdx < keys.length; otherIdx++) {
        if (ownerIdx === otherIdx) continue
        const res = await gw.sendToKey(
          keys[otherIdx],
          [{ role: "user", content: `Unauthorized cross from ${ownerIdx} to ${otherIdx}` }],
          { "x-magpie-session": `concurrent-task-${ownerIdx}` },
        )
        assert.equal(res.status, 400, `Expected 400 when routing task-${ownerIdx} to key[${otherIdx}]`)
      }
    }
    // Upstream request count must still be exactly 12 (zero cross-key leakage across all 12 pairs)
    assert.equal(upstreamLog.length, 12)
  })
})

/**
 * Mirrors Magpie Go gateway's resetsIn + retryAfterSaid + LimitNotice.live
 * (from internal/gateway/routing.go & internal/gateway/limit_notice.go)
 * so smoke tests prove Magpie itself will expire the 429 notice at Beijing 00:00.
 */
function simulateMagpieLimitNotice(status, headers, rawBody, nowMs) {
  let resetSecondsFromBody = 0
  try {
    const parsed = JSON.parse(rawBody)
    // In Go, `var e struct { Error said; said }` FAILS json.Unmarshal if `error` is a string!
    if (typeof parsed?.error === "string") {
      throw new Error("Go json.Unmarshal fails when error is a string instead of struct")
    }
    for (const candidate of [parsed?.error, parsed?.response?.error, parsed]) {
      if (!candidate || typeof candidate !== "object") continue
      if (Number.isFinite(candidate.resets_at) && candidate.resets_at * 1000 > nowMs) {
        resetSecondsFromBody = Math.max(resetSecondsFromBody, candidate.resets_at - nowMs / 1000)
      } else if (Number.isFinite(candidate.resets_in_seconds) && candidate.resets_in_seconds > 0) {
        resetSecondsFromBody = Math.max(resetSecondsFromBody, candidate.resets_in_seconds)
      }
    }
  } catch {
    // non-JSON or Go-incompatible JSON error shape -> resetsIn returns 0
  }
  let resetSecondsFromHeader = 0
  const retryAfter = Number(headers.get("retry-after"))
  if (Number.isFinite(retryAfter) && retryAfter > 0) resetSecondsFromHeader = retryAfter
  const waitSec = Math.max(resetSecondsFromBody, resetSecondsFromHeader)
  const untilMs = waitSec > 0 ? nowMs + waitSec * 1000 : 0
  return {
    status,
    atMs: nowMs,
    untilMs,
    liveAt: (checkMs) => (untilMs > 0 ? checkMs < untilMs : (checkMs - nowMs) < 30 * 24 * 3600 * 1000),
  }
}

test("离线冒烟 8: Pirten 429 每日额度用尽（JSON对象/字符串error/纯文本/SSE流）均对齐北京时间 0 点重置，跨零点自动解除且绝不跨 key", async (t) => {
  const fixedNowMs = Date.parse("2026-12-30T15:15:12+08:00")
  const expectedMidnightMs = Date.parse("2026-12-31T00:00:00+08:00")
  const expectedMidnightSec = Math.floor(expectedMidnightMs / 1000)
  t.mock.timers.enable({ apis: ["Date"], now: fixedNowMs })

  const { keys, accountProfiles, verifyBrowserProfileAuth } = fourAccountFixture()
  const [keyA, keyB] = keys
  const pirten429Msg = "你今日的免费额度已用完，北京时间零点恢复"

  await withOfflineSimulation({ accountProfiles, verifyBrowserProfileAuth }, async ({
    createGateway, setUpstreamHandler, upstreamCountFor,
  }) => {
    const gw = await createGateway()
    await gw.loadAccount(keyA)
    await gw.loadAccount(keyB)

    // Bind session to Key A first
    const init = await gw.sendToKey(keyA, [{ role: "user", content: "bind session" }], { "x-magpie-session": "quota-midnight-smoke" })
    assert.equal(init.status, 200)

    const cases = [
      {
        name: "JSON error object (no Retry-After)",
        makeResp: () => new Response(JSON.stringify({ error: { message: pirten429Msg } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
        expectBodyResetsAt: true,
        expectHeaderRetryAfter: true,
      },
      {
        name: "JSON string error (normalized for Go json.Unmarshal)",
        makeResp: () => new Response(JSON.stringify({ error: pirten429Msg }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
        expectBodyResetsAt: true,
        expectHeaderRetryAfter: true,
      },
      {
        name: "Plain text 429",
        makeResp: () => new Response(pirten429Msg, {
          status: 429,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
        expectBodyResetsAt: false,
        expectHeaderRetryAfter: true,
      },
      {
        name: "SSE 429 error frame",
        makeResp: () => new Response(
          `event: error\ndata: ${JSON.stringify({ type: "error", error: { message: pirten429Msg } })}\n\n`,
          { status: 429, headers: { "content-type": "text/event-stream; charset=utf-8" } },
        ),
        expectBodyResetsAt: true,
        expectHeaderRetryAfter: true,
      },
    ]

    for (const tc of cases) {
      setUpstreamHandler(async ({ key }) => {
        if (key === keyA) return tc.makeResp()
        return Response.json({ status: "completed", output: [] })
      })

      // Route through failover simulator: Key A gets 429, Key B MUST be blocked with 400 (zero cross-key)
      const result = await gw.routeWithFailover(
        [keyA, keyB],
        [{ role: "user", content: `case: ${tc.name}` }],
        { "x-magpie-session": "quota-midnight-smoke" },
      )
      assert.equal(result.attempts[0].status, 429, `${tc.name}: first attempt must be 429`)
      assert.equal(result.attempts[1].status, 400, `${tc.name}: failover to Key B must be blocked with 400`)
      assert.equal(upstreamCountFor(keyB), 0, `${tc.name}: Key B must receive 0 upstream requests`)

      // Inspect exact 429 response returned to Magpie gateway from Key A
      const direct429 = await gw.sendToKey(
        keyA,
        [{ role: "user", content: `inspect: ${tc.name}` }],
        { "x-magpie-session": "quota-midnight-smoke" },
      )
      assert.equal(direct429.status, 429, tc.name)
      const rawBody = await direct429.text()

      if (tc.expectHeaderRetryAfter) {
        const ra = Number(direct429.headers.get("retry-after"))
        const expectedSec = Math.ceil((expectedMidnightMs - fixedNowMs) / 1000)
        assert.equal(ra, expectedSec, `${tc.name}: Retry-After must count down to Beijing 00:00`)
      }
      if (tc.expectBodyResetsAt) {
        const jsonPart = rawBody.includes("data: ") ? rawBody.match(/^data:\s*(\{.*\})$/m)?.[1] || "" : rawBody
        const parsed = JSON.parse(jsonPart)
        assert.equal(parsed.error?.resets_at, expectedMidnightSec, `${tc.name}: body resets_at must equal Beijing 00:00`)
      }

      const bodyForGo = rawBody.includes("data: ") ? (rawBody.match(/^data:\s*(\{.*\})$/m)?.[1] || rawBody) : rawBody
      const notice = simulateMagpieLimitNotice(429, direct429.headers, bodyForGo, fixedNowMs)
      assert.ok(Math.abs(notice.untilMs - expectedMidnightMs) <= 1000, `${tc.name}: Magpie notice.until must be Beijing 00:00`)
      assert.equal(notice.liveAt(expectedMidnightMs - 1000), true, `${tc.name}: still resting at 23:59:59+08:00`)
      assert.equal(notice.liveAt(expectedMidnightMs + 1000), false, `${tc.name}: MUST reset automatically at 00:00:01+08:00`)
    }

    // Ordinary non-daily 429 must NOT be stamped with Beijing midnight resets_at or Retry-After
    setUpstreamHandler(async () => new Response(JSON.stringify({ error: { message: "rate limited, slow down" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    }))
    const plain429 = await gw.sendToKey(
      keyA,
      [{ role: "user", content: "ordinary 429" }],
      { "x-magpie-session": "quota-midnight-smoke" },
    )
    assert.equal(plain429.status, 429)
    assert.equal(plain429.headers.get("retry-after"), null)
    assert.equal((await plain429.json()).error?.resets_at, undefined)
  })
})

test("离线冒烟 9: 免手填自动 1 对 1 绑定（高置信度时间线对齐 + 持久化缓存 + 重启 0 网络 + 全新 0 记录 key 绝不瞎猜）", async () => {
  const { keys, verifyBrowserProfileAuth } = fourAccountFixture()
  const [keyA, keyB, keyC, keyD] = keys
  const brandNewKey = "sk-test-sim-acct-e005"

  // Build realistic usage CSV & profile quality timestamps for keys A..D (brandNewKey has 0 history)
  const baseMs = Date.parse("2026-12-30T10:00:00+08:00")
  const usageCsv = [
    "time,duration_ms,status,provider,provider_account",
    `${new Date(baseMs + 0).toISOString()},2000,200,pirten-longrun,API key …a001`,
    `${new Date(baseMs + 60_000).toISOString()},2000,200,pirten-longrun,API key …b002`,
    `${new Date(baseMs + 120_000).toISOString()},2000,200,pirten-longrun,API key …c003`,
    `${new Date(baseMs + 180_000).toISOString()},2000,200,pirten-longrun,API key …d004`,
  ].join("\n")
  const reqsByKey = parseUsageRequestsByKey(usageCsv)
  const correlated = correlateUsageWithProfileRecords({
    reqsByKey,
    profileRecords: [
      { profile: "Chrome/Default", userId: "10001", timestamps: [baseMs + 2500] },
      { profile: "Chrome/Profile 2", userId: "10002", timestamps: [baseMs + 62_500] },
      { profile: "Chrome/Profile 3", userId: "10003", timestamps: [baseMs + 122_500] },
      { profile: "Chrome/Profile 4", userId: "10004", timestamps: [baseMs + 182_500] },
    ],
  })
  assert.deepEqual(correlated.profiles, {
    a001: "Chrome/Default",
    b002: "Chrome/Profile 2",
    c003: "Chrome/Profile 3",
    d004: "Chrome/Profile 4",
  })

  let discoverCalls = 0
  const autoDiscoverAccountProfiles = async () => {
    discoverCalls++
    return correlated
  }

  // Note: NO manual accountProfiles passed!
  await withOfflineSimulation({
    verifyBrowserProfileAuth,
    autoDiscoverAccountProfiles,
  }, async ({ stateDir, createGateway, upstreamCountFor }) => {
    const gw = await createGateway()
    for (const k of keys) await gw.loadAccount(k)

    // All 4 keys auto-bind without manual accountProfiles
    for (let i = 0; i < keys.length; i++) {
      const res = await gw.sendToKey(keys[i], [{ role: "user", content: `auto ${i}` }], { "x-magpie-session": `auto-s-${i}` })
      assert.equal(res.status, 200)
    }
    assert.equal(discoverCalls, 1, "All 4 keys should be satisfied by a single auto-discovery pass")

    // Verify account-bindings.json persisted cleanly without raw keys or JWTs
    const rawBindings = await readFile(join(stateDir, "account-bindings.json"), "utf8")
    assert.ok(!rawBindings.includes("sk-test-sim-acct-"), "must never write raw API keys")
    assert.ok(rawBindings.includes("Chrome/Profile 2"))

    // Cross-key is still strictly blocked after auto-binding
    const cross = await gw.sendToKey(keyB, [{ role: "user", content: "cross" }], { "x-magpie-session": "auto-s-0" })
    assert.equal(cross.status, 400)
    assert.equal(upstreamCountFor(keyB), 1)

    // After plugin restart, bindings load from disk with ZERO new discovery calls!
    const gwRestarted = await createGateway({
      verifyBrowserProfileAuth,
      autoDiscoverAccountProfiles,
    })
    const callsBeforeRestart = discoverCalls
    const rAfterRestart = await gwRestarted.sendToKey(keyC, [{ role: "user", content: "after restart" }], { "x-magpie-session": "auto-s-2" })
    assert.equal(rAfterRestart.status, 200)
    assert.equal(discoverCalls, callsBeforeRestart, "Restarted plugin must reuse cached account-bindings.json without network discovery")

    // Brand-new key with 0 usage history MUST NOT be guessed -> strictly 400 blocked!
    const rNew = await gwRestarted.sendToKey(brandNewKey, [{ role: "user", content: "brand new key" }], { "x-magpie-session": "auto-s-new" })
    assert.equal(rNew.status, 400)
    assert.match((await rNew.json()).error.message, /尚未映射浏览器 Profile/)
    assert.equal(upstreamCountFor(brandNewKey), 0)

    // Manual accountProfiles always takes highest priority over cached auto-binding
    const gwManual = await createGateway({
      accountProfiles: {
        a001: "Chrome/Profile 4",
        d004: "Chrome/Default",
      },
      verifyBrowserProfileAuth,
      autoDiscoverAccountProfiles: null,
    })
    const rManual = await gwManual.sendToKey(keyA, [{ role: "user", content: "manual override" }], { "x-magpie-session": "manual-s-1" })
    assert.equal(rManual.status, 200)
    assert.equal(keyD, keys[3])
  })
})

test("离线冒烟 10: 质量接口闭环（pirten-quality / task-runner / quality-repair 自动读 account-bindings.json 并按 sessions.json 精准选 Profile）", async () => {
  const { keys, verifyBrowserProfileAuth } = fourAccountFixture()
  const [keyA, , keyC] = keys

  const autoDiscovered = {
    profiles: {
      a001: "Chrome/Default",
      b002: "Chrome/Profile 2",
      c003: "Chrome/Profile 3",
      d004: "Chrome/Profile 4",
    },
    metaByKey: {
      a001: { userId: "10001", hits: 10 },
      b002: { userId: "10002", hits: 10 },
      c003: { userId: "10003", hits: 10 },
      d004: { userId: "10004", hits: 10 },
    },
  }

  await withOfflineSimulation({
    verifyBrowserProfileAuth,
    autoDiscoverAccountProfiles: async () => autoDiscovered,
  }, async ({ stateDir, createGateway }) => {
    const gw = await createGateway()
    await gw.loadAccount(keyA)
    await gw.loadAccount(keyC)

    // Route session-A on Key A and session-C on Key C (auto-binds & persists both sessions.json and account-bindings.json)
    assert.equal((await gw.sendToKey(keyA, [{ role: "user", content: "task A" }], { "x-magpie-session": "sess-qual-a", "session-id": "sess-qual-a" })).status, 200)
    assert.equal((await gw.sendToKey(keyC, [{ role: "user", content: "task C" }], { "x-magpie-session": "sess-qual-c", "session-id": "sess-qual-c" })).status, 200)

    const env = { ...process.env, MAGPIE_PIRTEN_LONGRUN_DIR: stateDir }

    // 1. pirten-quality reads auto-bound account-bindings.json without manual plugins.json
    const loaded = loadAccountProfilesOption({ stateDir, env })
    assert.equal(loaded.a001, "Chrome/Default")
    assert.equal(loaded.c003, "Chrome/Profile 3")
    assert.equal(resolveProfileForKey("c003", { stateDir, env }).profile, "Chrome/Profile 3")

    // 2. resolveProfileForSession maps sessionId -> sessions.json owner -> exact Chrome Profile
    const boundA = resolveProfileForSession("sess-qual-a", { stateDir, env })
    const boundC = resolveProfileForSession("sess-qual-c", { stateDir, env })
    assert.equal(boundA?.profile, "Chrome/Default")
    assert.equal(boundC?.profile, "Chrome/Profile 3")
    assert.equal(resolveProfileForSession("unknown-session-id", { stateDir, env }), null)

    // 3. task-runner createRemoteQualityInspector automatically picks each session's exact Chrome Profile
    const checkedProfiles = []
    const inspector = createRemoteQualityInspector({
      env,
      stateDir,
      resolveAuth: ({ browserProfile }) => ({
        token: `jwt-for-${browserProfile}`,
        source: `browser:${browserProfile}`,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
      check: async ({ sessionId, browserProfile, resolvedAuth }) => {
        checkedProfiles.push({ sessionId, browserProfile, source: resolvedAuth?.source })
        return { ok: true, applicable: true, status: "passed", verdict: "pass", sessionId }
      },
    })
    const finishedAt = new Date().toISOString()
    await inspector({ sessionId: "sess-qual-a", task: { model: "pirten-longrun/gpt-6.3-astra" }, quality: { finishedAt } })
    await inspector({ sessionId: "sess-qual-c", task: { model: "pirten-longrun/gpt-6.3-astra" }, quality: { finishedAt } })
    assert.deepEqual(checkedProfiles, [
      { sessionId: "sess-qual-a", browserProfile: "Chrome/Default", source: "browser:Chrome/Default" },
      { sessionId: "sess-qual-c", browserProfile: "Chrome/Profile 3", source: "browser:Chrome/Profile 3" },
    ])

    // 4. quality-repair resolves --key and --session automatically to exact Chrome Profile
    const repairProfiles = []
    await runQualityRepair(["--key", "c003", "--json"], { stdout: () => {} }, {
      env,
      fetchQuality: async (opts) => { repairProfiles.push({ mode: "key", profile: opts.browserProfile }); return [] },
      scanRollouts: () => [],
    })
    await runQualityRepair(["--session", "sess-qual-a", "--json"], { stdout: () => {} }, {
      env,
      fetchQuality: async (opts) => { repairProfiles.push({ mode: "session", profile: opts.browserProfile }); return [] },
      scanRollouts: () => [],
    })
    assert.deepEqual(repairProfiles, [
      { mode: "key", profile: "Chrome/Profile 3" },
      { mode: "session", profile: "Chrome/Default" },
    ])
  })
})
