import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { MagpiePirtenLongRunPlugin } from "../index.mjs"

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
      const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir, ...pluginOptions })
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

  await withOfflineSimulation({ accountProfiles, verifyBrowserProfileAuth }, async ({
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

  await withOfflineSimulation({ accountProfiles, verifyBrowserProfileAuth }, async ({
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
