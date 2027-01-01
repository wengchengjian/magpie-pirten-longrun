import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { runInNewContext } from "node:vm"

import {
  analyzeLocalCacheMetrics,
  cacheStatsScript,
  compareOutboundPrefix,
  createCacheMetricsTracker,
  extractUsageCacheMetrics,
  fingerprintOutboundPrefix,
  summarizeCacheRecords,
} from "../src/cache-metrics.mjs"
import { createAliasStore } from "../src/continuity.mjs"
import { createLoader } from "../src/loader.mjs"
import { DEFAULT_OPTIONS } from "../src/options.mjs"
import { runCacheMetricsCli } from "../scripts/cache-metrics.mjs"

const ENDPOINT = "https://free.pirten.com/v1/responses"
const TOOLS = [{ type: "function", name: "exec_command", parameters: { type: "object" } }]

test("extractUsageCacheMetrics parses OpenAI Responses, Anthropic, and Gemini cache schemas", () => {
  const oai = extractUsageCacheMetrics({
    response: {
      usage: {
        input_tokens: 10_000,
        input_tokens_details: { cached_tokens: 8_500 },
        output_tokens: 200,
      },
    },
  })
  assert.deepEqual(oai, {
    inputTokens: 10_000,
    cachedTokens: 8_500,
    uncachedTokens: 1_500,
    outputTokens: 200,
    hitRatePct: 85,
  })

  const anthropic = extractUsageCacheMetrics({
    usage: {
      input_tokens: 500,
      cache_read_input_tokens: 9_000,
      cache_creation_input_tokens: 500,
      output_tokens: 120,
    },
  })
  assert.deepEqual(anthropic, {
    inputTokens: 10_000,
    cachedTokens: 9_000,
    uncachedTokens: 1_000,
    outputTokens: 120,
    hitRatePct: 90,
  })

  const gemini = extractUsageCacheMetrics({
    usageMetadata: {
      promptTokenCount: 4_000,
      cachedContentTokenCount: 3_000,
      candidatesTokenCount: 80,
    },
  })
  assert.deepEqual(gemini, {
    inputTokens: 4_000,
    cachedTokens: 3_000,
    uncachedTokens: 1_000,
    outputTokens: 80,
    hitRatePct: 75,
  })
})

test("fingerprintOutboundPrefix and compareOutboundPrefix detect append-only stability and drift causes", () => {
  const fp1 = fingerprintOutboundPrefix({
    instructions: "Be concise.",
    tools: TOOLS,
    input: [{ role: "user", content: "step 1" }],
  })
  const fp2 = fingerprintOutboundPrefix({
    instructions: "Be concise.",
    tools: TOOLS,
    input: [{ role: "user", content: "step 1" }, { role: "assistant", content: "ok" }, { role: "user", content: "step 2" }],
  })
  const fp3 = fingerprintOutboundPrefix({
    instructions: "Be concise.",
    tools: [...TOOLS, { type: "function", name: "extra" }],
    input: [{ role: "user", content: "step 1" }, { role: "assistant", content: "ok" }, { role: "user", content: "step 2" }],
  })

  const c1 = compareOutboundPrefix(null, fp1)
  assert.equal(c1.isContinuation, false)
  assert.equal(c1.prefixStable, true)

  const c2 = compareOutboundPrefix(fp1, fp2)
  assert.equal(c2.isContinuation, true)
  assert.equal(c2.prefixStable, true)
  assert.equal(c2.driftCause, null)

  const c3 = compareOutboundPrefix(fp2, fp3)
  assert.equal(c3.prefixStable, false)
  assert.equal(c3.toolsStable, false)
  assert.equal(c3.driftCause, "tools_changed")

  const c4 = compareOutboundPrefix(fp2, fp1, { rewriteReason: "folded" })
  assert.equal(c4.prefixStable, false)
  assert.equal(c4.prefixAppendOnly, false)
  assert.equal(c4.driftCause, "folded")
})

test("loader records live SSE and JSON cache metrics without draining streams and writes panel cache-stats.js", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pirten-cache-live-"))
  const panelDir = join(root, "panel")
  const originalFetch = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = originalFetch
    await rm(root, { recursive: true, force: true })
  })

  const store = createAliasStore({ stateDir: root })
  const loaderFactory = createLoader({
    store,
    panelDir,
    options: { strictAccountBinding: false },
  })
  const loaded = await loaderFactory(async () => ({ type: "api", key: "sk-pirten-cache-9999" }))

  let turn = 0
  globalThis.fetch = async () => {
    turn++
    if (turn === 1) {
      // Non-stream JSON cold start
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "turn1 ok" }] }],
        usage: { input_tokens: 10_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100 },
      })
    }
    // Stream SSE continuation turn with 90% cache hit
    const sse = [
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "turn2 ok" })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "turn2 ok" }] }],
          usage: { input_tokens: 12_000, input_tokens_details: { cached_tokens: 10_800 }, output_tokens: 150 },
        },
      })}\n\n`,
    ].join("")
    return new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    })
  }

  const req1 = await loaded.fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "session-id": "cache-live-s1" },
    body: JSON.stringify({
      model: "gpt-6.3-astra",
      instructions: "coding assistant",
      tools: TOOLS,
      input: [{ role: "user", content: "first turn" }],
      stream: false,
    }),
  })
  assert.equal(req1.status, 200)
  const json1 = await req1.json()
  assert.equal(json1.output[0].content[0].text, "turn1 ok")

  const req2 = await loaded.fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "session-id": "cache-live-s1" },
    body: JSON.stringify({
      model: "gpt-6.3-astra",
      instructions: "coding assistant",
      tools: TOOLS,
      input: [
        { role: "user", content: "first turn" },
        { role: "assistant", content: "turn1 ok" },
        { role: "user", content: "second turn" },
      ],
      stream: true,
    }),
  })
  assert.equal(req2.status, 200)
  // Original SSE response body must remain completely intact for the caller
  const text2 = await req2.text()
  assert.match(text2, /turn2 ok/)
  assert.match(text2, /response\.completed/)

  // Allow microtask for non-stream clone().json()
  await new Promise((r) => setTimeout(r, 20))

  const statsPath = join(root, "cache-stats.json")
  const panelScriptPath = join(panelDir, "cache-stats.js")
  assert.ok(existsSync(statsPath), "cache-stats.json should be persisted in stateDir")
  assert.ok(existsSync(panelScriptPath), "panel/cache-stats.js should be written")

  const persisted = JSON.parse(await readFile(statsPath, "utf8"))
  assert.equal(persisted.summary.totalRequests, 2)
  assert.equal(persisted.summary.continuationRequests, 1)
  assert.equal(persisted.summary.recent50Continuation.hitRatePct, 90)
  assert.equal(persisted.summary.prefixStability.stablePct, 100)
  assert.equal(persisted.summary.overall.cachedTokens, 10_800)

  const scriptText = await readFile(panelScriptPath, "utf8")
  assert.match(scriptText, /globalThis\.__LONGRUN_CACHE_STATS__ = /)
  assert.ok(!scriptText.includes("</script>"))
})

test("analyzeLocalCacheMetrics & CLI report Codex/Claude main vs subagent cache rates and deduplicate Codex heartbeats", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pirten-cache-offline-"))
  t.after(async () => rm(root, { recursive: true, force: true }))

  const codexSessions = join(root, "codex", "sessions", "2026", "12", "31")
  const claudeProjects = join(root, "claude", "projects", "demo")
  await mkdir(codexSessions, { recursive: true })
  await mkdir(claudeProjects, { recursive: true })

  // Codex main session: 3 turns (cold 10k -> 9k/12k -> 11k/13k) + 1 duplicate heartbeat that must be ignored
  const codexMainRows = [
    { type: "session_meta", payload: { id: "codex-main-0001", thread_source: "user" } },
    { type: "turn_context", payload: { model: "gpt-6.3-astra" } },
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 10_000, output_tokens: 100 }, last_token_usage: { input_tokens: 10_000, cached_input_tokens: 0, output_tokens: 100 } } } },
    // Duplicate heartbeat with identical total_token_usage
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 10_000, output_tokens: 100 }, last_token_usage: { input_tokens: 10_000, cached_input_tokens: 0, output_tokens: 100 } } } },
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 22_000, output_tokens: 200 }, last_token_usage: { input_tokens: 12_000, cached_input_tokens: 9_000, output_tokens: 100 } } } },
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 35_000, output_tokens: 300 }, last_token_usage: { input_tokens: 13_000, cached_input_tokens: 11_000, output_tokens: 100 } } } },
  ]
  await writeFile(join(codexSessions, "main.jsonl"), codexMainRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8")

  // Codex subagent session: 1 cold turn (8k uncached)
  const codexSubRows = [
    { type: "session_meta", payload: { id: "codex-sub-0002", source: { subagent: "review" } } },
    { type: "turn_context", payload: { model: "gpt-6.3-astra" } },
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 8_000, output_tokens: 50 }, last_token_usage: { input_tokens: 8_000, cached_input_tokens: 0, output_tokens: 50 } } } },
  ]
  await writeFile(join(codexSessions, "sub.jsonl"), codexSubRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8")

  // Claude sidechain subagent session: 2 turns with a sharp drop (80% -> 10%)
  const claudeRows = [
    { sessionId: "claude-sub-1", isSidechain: true, type: "assistant", message: { id: "m1", model: "claude-4", usage: { input_tokens: 2_000, cache_read_input_tokens: 8_000, output_tokens: 50 } } },
    { sessionId: "claude-sub-1", isSidechain: true, type: "assistant", message: { id: "m2", model: "claude-4", usage: { input_tokens: 9_000, cache_read_input_tokens: 1_000, output_tokens: 50 } } },
  ]
  await writeFile(join(claudeProjects, "sub.jsonl"), claudeRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8")

  const report = analyzeLocalCacheMetrics({
    sinceHours: 24,
    codexHome: join(root, "codex"),
    claudeHome: join(root, "claude"),
  })
  assert.equal(report.total.sessions, 3)
  assert.equal(report.main.sessions, 1)
  assert.equal(report.main.turns, 3, "duplicate Codex token_count heartbeat must be deduplicated")
  assert.equal(report.main.continuation.hitRatePct, 80) // (9k+11k)/(12k+13k) = 20k/25k = 80%
  assert.equal(report.subagent.sessions, 2)
  assert.equal(report.subagent.cacheDrops, 1)

  let cliOut = ""
  const cliRes = runCacheMetricsCli([
    "--since-hours", "24",
    "--codex-home", join(root, "codex"),
    "--claude-home", join(root, "claude"),
    "--state-dir", join(root, "empty-state"),
    "--json", "--compact",
  ], { stdout: (s) => { cliOut += s } })
  assert.equal(cliRes.exitCode, 0)
  const parsed = JSON.parse(cliOut)
  assert.equal(parsed.local.mainContinuationHitPct, 80)
  assert.equal(parsed.local.cacheDrops, 1)

  // Verify human-readable text output
  let textOut = ""
  runCacheMetricsCli([
    "--since-hours", "24",
    "--codex-home", join(root, "codex"),
    "--claude-home", join(root, "claude"),
    "--state-dir", join(root, "empty-state"),
  ], { stdout: (s) => { textOut += s } })
  assert.match(textOut, /本机历史会话基线/)
  assert.match(textOut, /80\.0%/)
})

test("settings panel renders live cache metrics from __LONGRUN_CACHE_STATS__ and refreshes script", async () => {
  const source = await readFile(new URL("../panel/settings.js", import.meta.url), "utf8")
  const fields = []
  for (const name of ["compactionMode", "compactionModel", "customModel", "routingModel", "routingChoice",
    "allowSubagents", "subagentModel", "subagentEffort", "silentFollowupMode", "silentFollowupIdleMs", "silentFollowupMinAssistants", "qualityRepairModel",
    "qualityRepairEffort", "strictAccountBinding", "pausedKeys"]) {
    const value = name === "silentFollowupIdleMs" ? 45 : name === "strictAccountBinding" ? "true" : name === "allowSubagents" ? "false" : (DEFAULT_OPTIONS[name] ?? "")
    fields[name] = Object.assign(new EventTarget(), {
      name, value: String(value), valueAsNumber: Number(value), reportValidity: () => true, focus() {},
    })
    fields.push(fields[name])
  }
  fields.qualityRepairModel.selectedOptions = [{ text: "LongRun / GPT-6.3 Astra" }]
  fields.qualityRepairEffort.querySelector = () => ({})
  fields.routingChoice.replaceChildren = () => {}
  fields.routingChoice.add = () => {}
  const panel = Object.assign(new EventTarget(), { elements: fields })
  const button = new EventTarget()
  const cacheRefresh = new EventTarget()
  const cacheHitRate = { textContent: "" }
  const cachePrefixStable = { textContent: "" }
  const cacheSavedTokens = { textContent: "" }
  const cacheMetricsDetail = { textContent: "" }
  const elements = {
    fieldset: panel, button, "footer button": button, output: {},
    "#compressionStatus": {}, "#repairSummary": {}, "#bindingSummary": {}, "#bindingSettings": { open: false },
    "#pauseSummary": {}, "#pauseSettings": { open: false }, "#pausedKeyChoices": { hidden: true, replaceChildren() {} },
    "#routingSettings": { hidden: true }, "#routingChoices": { hidden: true },
    "#routingCatalogStatus": {}, "#routingRefresh": new EventTarget(),
    "#cacheHitRate": cacheHitRate, "#cachePrefixStable": cachePrefixStable,
    "#cacheSavedTokens": cacheSavedTokens, "#cacheMetricsDetail": cacheMetricsDetail,
    "#cacheRefresh": cacheRefresh,
  }
  const scripts = []
  const document = {
    querySelector: (s) => elements[s],
    createElement: (tag) => ({ tag, src: "", remove() {} }),
    head: { append: (s) => scripts.push(s) },
  }
  const summary = summarizeCacheRecords([
    { aliasHash: "a1", isContinuation: false, prefixStable: true, inputTokens: 10_000, cachedTokens: 0, hitRatePct: 0 },
    { aliasHash: "a1", isContinuation: true, prefixStable: true, inputTokens: 12_000, cachedTokens: 11_160, hitRatePct: 93 },
  ])
  await runInNewContext(source, {
    document,
    Option: class { constructor(t, v) { this.text = t; this.value = v } },
    magpie: { ready: Promise.resolve(), options: { get: async () => ({}) } },
    setTimeout: () => 0,
    clearTimeout: () => {},
    Date: { now: () => 12345 },
    __LONGRUN_CACHE_STATS__: { version: 1, updatedAt: "2026-12-31T12:00:00.000Z", summary },
  })
  assert.equal(cacheHitRate.textContent, "93.0%")
  assert.equal(cachePrefixStable.textContent, "100.0%")
  assert.equal(cacheSavedTokens.textContent, "11.2K")
  assert.match(cacheMetricsDetail.textContent, /总请求 2（续聊 1）/)

  cacheRefresh.dispatchEvent(new Event("click"))
  assert.ok(scripts.some((s) => String(s.src).startsWith("cache-stats.js?t=")))

  // Ensure cacheStatsScript escapes script breakout sequences safely
  const rawScript = cacheStatsScript({ drift: "</script><img onerror=1>" })
  assert.ok(!rawScript.includes("</script>"))
})

test("cache-metrics 汇总 campaign 下多个独立运行时 runtime-state 的 cache-stats.json", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cache-metrics-standalone-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const campaignDir = join(root, "campaign")
  const writeStats = async (dir, records) => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "cache-stats.json"), JSON.stringify({
      version: 1,
      updatedAt: "2027-01-01T00:00:00.000Z",
      summary: summarizeCacheRecords(records),
      records,
    }), "utf8")
  }
  const baseRecord = {
    aliasHash: "a1",
    isContinuation: true,
    prefixStable: true,
    instructionsStable: true,
    toolsStable: true,
    prefixAppendOnly: true,
    driftCause: null,
    outputTokens: 10,
  }
  await writeStats(join(campaignDir, "runs", "issue-1", "runtime-state"), [
    { ...baseRecord, at: "2027-01-01T00:00:01.000Z", isContinuation: false, inputTokens: 10_000, cachedTokens: 0, hitRatePct: 0 },
    { ...baseRecord, at: "2027-01-01T00:00:02.000Z", inputTokens: 12_000, cachedTokens: 11_160, hitRatePct: 93 },
  ])
  await writeStats(join(campaignDir, "workers", "worker-1", "runtime-state"), [
    { ...baseRecord, at: "2027-01-01T00:00:03.000Z", isContinuation: false, inputTokens: 8_000, cachedTokens: 0, hitRatePct: 0 },
    { ...baseRecord, at: "2027-01-01T00:00:04.000Z", inputTokens: 10_000, cachedTokens: 9_500, hitRatePct: 95 },
  ])
  let out = ""
  const res = runCacheMetricsCli(["--live", "--campaign", campaignDir, "--json"], {
    stdout: (value) => { out += value },
  })
  assert.equal(res.exitCode, 0)
  const payload = JSON.parse(out)
  assert.equal(payload.live.sources, 2)
  assert.equal(payload.live.stateDirs.length, 2)
  assert.equal(payload.live.records.length, 4)
  assert.equal(payload.live.summary.totalRequests, 4)
  assert.equal(payload.live.summary.continuationRequests, 2)
  assert.equal(payload.live.summary.overall.cachedTokens, 20_660)
})
