import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const CACHE_STATS_VERSION = 1
export const DEFAULT_MAX_CACHE_RECORDS = 200
const MAX_ALIAS_FINGERPRINTS = 128

function isObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function shortHash(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "")
  return createHash("sha256").update(text).digest("hex").slice(0, 16)
}

function roundPct(numerator, denominator) {
  const num = Number(numerator)
  const den = Number(denominator)
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null
  return Math.round((num / den) * 1000) / 10
}

function safeNonNegInt(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
}

function atomicWriteText(targetPath, content) {
  const abs = resolve(targetPath)
  const dir = dirname(abs)
  mkdirSync(dir, { recursive: true })
  const temp = join(dir, `.cache-stats-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`)
  writeFileSync(temp, content, "utf8")
  try {
    renameSync(temp, abs)
  } catch (error) {
    if (error?.code !== "EEXIST" && error?.code !== "EPERM" && error?.code !== "EACCES") {
      try { rmSync(temp, { force: true }) } catch {}
      throw error
    }
    try { rmSync(abs, { force: true }) } catch {}
    renameSync(temp, abs)
  } finally {
    try { if (existsSync(temp)) rmSync(temp, { force: true }) } catch {}
  }
  return abs
}

/**
 * Extract normalized prompt cache token metrics from an OpenAI Responses API payload,
 * SSE response.completed object, Anthropic message usage, or Gemini usageMetadata.
 */
export function extractUsageCacheMetrics(payload) {
  if (!isObject(payload)) return null
  const root = isObject(payload.response) ? payload.response : payload

  // 1. OpenAI Responses / Chat Completions / Anthropic-style usage
  const usage = isObject(root.usage) ? root.usage : null
  if (usage) {
    const details = isObject(usage.input_tokens_details)
      ? usage.input_tokens_details
      : isObject(usage.prompt_tokens_details)
        ? usage.prompt_tokens_details
        : null
    const rawCached = details?.cached_tokens
      ?? usage.cached_input_tokens
      ?? usage.cached_tokens
      ?? usage.cache_read_input_tokens
      ?? 0
    const cachedTokens = safeNonNegInt(rawCached)
    const rawInput = usage.input_tokens ?? usage.prompt_tokens ?? 0
    const cacheCreation = safeNonNegInt(usage.cache_creation_input_tokens ?? 0)
    // In Anthropic schema, input_tokens excludes cache_read_input_tokens + cache_creation_input_tokens.
    // In OpenAI Responses schema, input_tokens INCLUDES input_tokens_details.cached_tokens.
    const isAnthropicStyle = usage.cache_read_input_tokens !== undefined && details === null && usage.cached_input_tokens === undefined
    const inputTokens = isAnthropicStyle
      ? safeNonNegInt(rawInput) + cachedTokens + cacheCreation
      : Math.max(safeNonNegInt(rawInput), cachedTokens)
    if (inputTokens > 0) {
      const clampedCached = Math.min(cachedTokens, inputTokens)
      const outputTokens = safeNonNegInt(usage.output_tokens ?? usage.completion_tokens ?? 0)
      return {
        inputTokens,
        cachedTokens: clampedCached,
        uncachedTokens: Math.max(0, inputTokens - clampedCached),
        outputTokens,
        hitRatePct: roundPct(clampedCached, inputTokens),
      }
    }
  }

  // 2. Gemini generateContent usageMetadata
  const meta = isObject(root.usageMetadata) ? root.usageMetadata : null
  if (meta) {
    const inputTokens = safeNonNegInt(meta.promptTokenCount)
    if (inputTokens > 0) {
      const cachedTokens = Math.min(safeNonNegInt(meta.cachedContentTokenCount), inputTokens)
      return {
        inputTokens,
        cachedTokens,
        uncachedTokens: Math.max(0, inputTokens - cachedTokens),
        outputTokens: safeNonNegInt(meta.candidatesTokenCount),
        hitRatePct: roundPct(cachedTokens, inputTokens),
      }
    }
  }

  return null
}

/**
 * Compute lightweight, privacy-safe SHA-256 fingerprints of an outbound request body
 * so consecutive turns on the same alias can be checked for Prompt Cache prefix stability.
 */
export function fingerprintOutboundPrefix(body) {
  if (!isObject(body)) {
    return { instructionsHash: shortHash(""), toolsHash: shortHash([]), itemHashes: [] }
  }
  const instructionsHash = shortHash(typeof body.instructions === "string" ? body.instructions : "")
  const toolsHash = shortHash(Array.isArray(body.tools) ? body.tools : [])
  const rawItems = Array.isArray(body.input)
    ? body.input
    : typeof body.input === "string"
      ? [{ role: "user", content: body.input }]
      : Array.isArray(body.contents)
        ? body.contents
        : []
  const itemHashes = rawItems.map((item) => shortHash(item))
  return { instructionsHash, toolsHash, itemHashes }
}

/**
 * Compare two consecutive outbound fingerprints for the same upstream alias.
 */
export function compareOutboundPrefix(prev, next, { rewriteReason = "" } = {}) {
  if (!prev) {
    return {
      isContinuation: false,
      prefixStable: true,
      instructionsStable: true,
      toolsStable: true,
      prefixAppendOnly: true,
      driftCause: rewriteReason || null,
    }
  }
  const instructionsStable = prev.instructionsHash === next.instructionsHash
  const toolsStable = prev.toolsHash === next.toolsHash
  let prefixAppendOnly = next.itemHashes.length >= prev.itemHashes.length
  if (prefixAppendOnly) {
    for (let i = 0; i < prev.itemHashes.length; i++) {
      if (prev.itemHashes[i] !== next.itemHashes[i]) {
        prefixAppendOnly = false
        break
      }
    }
  }
  const prefixStable = instructionsStable && toolsStable && prefixAppendOnly
  let driftCause = null
  if (!prefixStable) {
    if (rewriteReason) driftCause = rewriteReason
    else if (!instructionsStable) driftCause = "instructions_changed"
    else if (!toolsStable) driftCause = "tools_changed"
    else driftCause = "prefix_mutated"
  }
  return {
    isContinuation: true,
    prefixStable,
    instructionsStable,
    toolsStable,
    prefixAppendOnly,
    driftCause,
  }
}

function aggregateUsage(records) {
  let count = 0
  let inputTokens = 0
  let cachedTokens = 0
  let outputTokens = 0
  for (const r of records) {
    if (!Number.isFinite(r?.inputTokens) || r.inputTokens <= 0) continue
    count++
    inputTokens += r.inputTokens
    cachedTokens += Math.min(safeNonNegInt(r.cachedTokens), r.inputTokens)
    outputTokens += safeNonNegInt(r.outputTokens)
  }
  return {
    count,
    inputTokens,
    cachedTokens,
    uncachedTokens: Math.max(0, inputTokens - cachedTokens),
    outputTokens,
    hitRatePct: roundPct(cachedTokens, inputTokens),
  }
}

export function summarizeCacheRecords(records = []) {
  const list = Array.isArray(records) ? records.filter(isObject) : []
  const continuations = list.filter((r) => r.isContinuation)
  const recent50 = continuations.slice(-50)
  const recent50Usage = aggregateUsage(recent50)
  const recent50Stable = recent50.filter((r) => r.prefixStable).length

  let evaluated = 0
  let stable = 0
  let instructionsStable = 0
  let toolsStable = 0
  let appendOnly = 0
  const driftCauses = {}
  for (const r of continuations) {
    evaluated++
    if (r.prefixStable) stable++
    if (r.instructionsStable !== false) instructionsStable++
    if (r.toolsStable !== false) toolsStable++
    if (r.prefixAppendOnly !== false) appendOnly++
    if (!r.prefixStable && r.driftCause) {
      driftCauses[r.driftCause] = (driftCauses[r.driftCause] || 0) + 1
    }
  }

  // Detect sharp cache drops on continuation turns (prev >= 50% -> current < 20%)
  const lastHitByAlias = new Map()
  let cacheDropTotal = 0
  let cacheDropPluginDrift = 0
  let cacheDropUpstreamOrTtl = 0
  for (const r of list) {
    const alias = r.aliasHash || ""
    const hit = Number.isFinite(r.hitRatePct) ? r.hitRatePct : null
    if (alias && hit !== null) {
      const prevHit = lastHitByAlias.get(alias)
      if (r.isContinuation && prevHit !== undefined && prevHit >= 50 && hit < 20) {
        cacheDropTotal++
        if (r.prefixStable) cacheDropUpstreamOrTtl++
        else cacheDropPluginDrift++
      }
      lastHitByAlias.set(alias, hit)
    }
  }

  return {
    version: CACHE_STATS_VERSION,
    totalRequests: list.length,
    continuationRequests: continuations.length,
    overall: aggregateUsage(list),
    continuation: aggregateUsage(continuations),
    recent50Continuation: {
      ...recent50Usage,
      evaluated: recent50.length,
      prefixStableCount: recent50Stable,
      prefixStablePct: roundPct(recent50Stable, recent50.length),
    },
    prefixStability: {
      evaluated,
      stable,
      stablePct: roundPct(stable, evaluated),
      instructionsStablePct: roundPct(instructionsStable, evaluated),
      toolsStablePct: roundPct(toolsStable, evaluated),
      appendOnlyPct: roundPct(appendOnly, evaluated),
      driftCauses,
    },
    cacheDrops: {
      total: cacheDropTotal,
      pluginDrift: cacheDropPluginDrift,
      upstreamOrTtl: cacheDropUpstreamOrTtl,
    },
  }
}

export function cacheStatsScript(summary, updatedAt = new Date()) {
  const when = updatedAt instanceof Date ? updatedAt : new Date(updatedAt)
  const payload = JSON.stringify({
    version: CACHE_STATS_VERSION,
    updatedAt: Number.isNaN(when.getTime()) ? new Date().toISOString() : when.toISOString(),
    summary,
  })
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
  return "// Generated by magpie-pirten-longrun; the provider panel reads it.\n"
    + `globalThis.__LONGRUN_CACHE_STATS__ = ${payload}\n`
}

export function writeCacheStatsPanelScript(panelDir, summary, updatedAt = new Date()) {
  if (!panelDir) return null
  const dir = panelDir instanceof URL ? fileURLToPath(panelDir) : String(panelDir)
  const target = join(dir, "cache-stats.js")
  return atomicWriteText(target, cacheStatsScript(summary, updatedAt))
}

export function loadCacheStatsFile(stateDir) {
  if (!stateDir) return null
  const file = join(resolve(String(stateDir)), "cache-stats.json")
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function createCacheMetricsTracker({
  stateDir = "",
  panelDir = "",
  maxEntries = DEFAULT_MAX_CACHE_RECORDS,
  now = Date.now,
} = {}) {
  const resolvedStateDir = stateDir ? resolve(String(stateDir)) : ""
  const statsFile = resolvedStateDir ? join(resolvedStateDir, "cache-stats.json") : ""
  const resolvedPanelDir = panelDir
    ? (panelDir instanceof URL ? fileURLToPath(panelDir) : resolve(String(panelDir)))
    : ""
  const cap = Math.max(10, Math.min(2000, Math.floor(Number(maxEntries) || DEFAULT_MAX_CACHE_RECORDS)))

  let records = []
  if (statsFile && existsSync(statsFile)) {
    try {
      const existing = JSON.parse(readFileSync(statsFile, "utf8"))
      if (Array.isArray(existing?.records)) records = existing.records.slice(-cap)
    } catch {}
  }

  const lastFingerprints = new Map()

  const persist = () => {
    const summary = summarizeCacheRecords(records)
    const updatedAt = new Date(now()).toISOString()
    if (statsFile) {
      try {
        atomicWriteText(statsFile, JSON.stringify({
          version: CACHE_STATS_VERSION,
          updatedAt,
          summary,
          records,
        }, null, 2) + "\n")
      } catch {
        // Non-fatal: metrics persistence must never affect request handling.
      }
    }
    if (resolvedPanelDir) {
      try {
        writeCacheStatsPanelScript(resolvedPanelDir, summary, updatedAt)
      } catch {
        // Non-fatal when plugin directory is read-only.
      }
    }
    return summary
  }

  return {
    statsFile,
    beginTurn({ alias = "", model = "", body = null, rewriteReason = "" } = {}) {
      const key = String(alias || "").trim()
      const fp = fingerprintOutboundPrefix(body)
      const prev = key ? lastFingerprints.get(key) : null
      const comparison = compareOutboundPrefix(prev, fp, { rewriteReason })
      if (key) {
        lastFingerprints.delete(key)
        lastFingerprints.set(key, fp)
        while (lastFingerprints.size > MAX_ALIAS_FINGERPRINTS) {
          lastFingerprints.delete(lastFingerprints.keys().next().value)
        }
      }
      return {
        at: new Date(now()).toISOString(),
        aliasHash: key ? shortHash(key) : "",
        model: String(model || "").slice(0, 80),
        ...comparison,
        recorded: false,
      }
    },
    recordTurn(turnContext, payload = null) {
      if (!turnContext || turnContext.recorded) return null
      turnContext.recorded = true
      const usage = extractUsageCacheMetrics(payload)
      const entry = {
        at: turnContext.at || new Date(now()).toISOString(),
        aliasHash: turnContext.aliasHash || "",
        model: turnContext.model || "",
        isContinuation: Boolean(turnContext.isContinuation),
        prefixStable: Boolean(turnContext.prefixStable),
        instructionsStable: turnContext.instructionsStable !== false,
        toolsStable: turnContext.toolsStable !== false,
        prefixAppendOnly: turnContext.prefixAppendOnly !== false,
        driftCause: turnContext.driftCause || null,
        inputTokens: usage?.inputTokens ?? 0,
        cachedTokens: usage?.cachedTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        hitRatePct: usage?.hitRatePct ?? null,
      }
      records.push(entry)
      if (records.length > cap) records = records.slice(-cap)
      return persist()
    },
    summary() {
      return summarizeCacheRecords(records)
    },
    records() {
      return records.slice()
    },
    syncPanel() {
      if (!resolvedPanelDir) return null
      const summary = summarizeCacheRecords(records)
      try {
        writeCacheStatsPanelScript(resolvedPanelDir, summary, new Date(now()))
        return summary
      } catch {
        return null
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Offline Local Session Log Analyzer (Codex + Claude Code, read-only)
// ---------------------------------------------------------------------------

function walkJsonlFiles(dir, cutoffMs, maxFiles = 2000) {
  const results = []
  if (!dir || !existsSync(dir)) return results
  const stack = [dir]
  while (stack.length && results.length < maxFiles) {
    const current = stack.pop()
    let entries = []
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const full = join(current, ent.name)
      if (ent.isDirectory()) {
        stack.push(full)
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = statSync(full)
          if (cutoffMs > 0 && st.mtimeMs < cutoffMs) continue
          results.push({ path: full, mtimeMs: st.mtimeMs })
        } catch {}
      }
    }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return results.slice(0, maxFiles)
}

export function parseCodexSessionCacheStats(filePath) {
  let raw = ""
  try {
    raw = readFileSync(filePath, "utf8")
  } catch {
    return null
  }
  let sessionId = ""
  let isSubagent = filePath.split(/[\\/]/).includes("subagents")
  let model = ""
  let lastTotalInput = -1
  let lastTotalOutput = -1
  const turns = []

  for (const line of raw.split(/\r?\n/)) {
    if (!line || line[0] !== "{") continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row.type === "session_meta" && isObject(row.payload)) {
      if (row.payload.id) sessionId = String(row.payload.id)
      const src = row.payload.source
      const threadSrc = String(row.payload.thread_source || "").toLowerCase()
      if (threadSrc === "subagent" || threadSrc.includes("subagent") || (isObject(src) && src.subagent)) {
        isSubagent = true
      }
      continue
    }
    if (row.type === "turn_context" && isObject(row.payload) && row.payload.model) {
      model = String(row.payload.model)
      continue
    }
    if (row.type === "event_msg" && row.payload?.type === "token_count" && isObject(row.payload.info)) {
      const info = row.payload.info
      const total = isObject(info.total_token_usage) ? info.total_token_usage : null
      const last = isObject(info.last_token_usage) ? info.last_token_usage : null
      if (!last) continue
      const totalIn = safeNonNegInt(total?.input_tokens)
      const totalOut = safeNonNegInt(total?.output_tokens)
      // Codex may emit duplicate token_count heartbeats with identical cumulative totals
      if (total && totalIn === lastTotalInput && totalOut === lastTotalOutput) continue
      if (total) {
        lastTotalInput = totalIn
        lastTotalOutput = totalOut
      }
      const inputTokens = safeNonNegInt(last.input_tokens)
      if (inputTokens <= 0) continue
      const cachedTokens = Math.min(safeNonNegInt(last.cached_input_tokens), inputTokens)
      turns.push({
        inputTokens,
        cachedTokens,
        uncachedTokens: Math.max(0, inputTokens - cachedTokens),
        outputTokens: safeNonNegInt(last.output_tokens),
        hitRatePct: roundPct(cachedTokens, inputTokens),
      })
    }
  }

  if (!turns.length) return null
  return {
    client: "codex",
    sessionId: sessionId ? sessionId.slice(0, 12) : shortHash(filePath).slice(0, 12),
    model: model || "unknown",
    isSubagent,
    turns,
  }
}

export function parseClaudeSessionCacheStats(filePath) {
  let raw = ""
  try {
    raw = readFileSync(filePath, "utf8")
  } catch {
    return null
  }
  let sessionId = ""
  let isSubagent = filePath.split(/[\\/]/).includes("subagents")
  let model = ""
  const seenMsgIds = new Set()
  const turns = []

  for (const line of raw.split(/\r?\n/)) {
    if (!line || line[0] !== "{") continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row.sessionId && !sessionId) sessionId = String(row.sessionId)
    if (row.isSidechain === true) isSubagent = true
    if (row.type !== "assistant" || !isObject(row.message) || !isObject(row.message.usage)) continue
    const msgId = row.message.id ? String(row.message.id) : ""
    if (msgId) {
      if (seenMsgIds.has(msgId)) continue
      seenMsgIds.add(msgId)
    }
    if (row.message.model && row.message.model !== "<synthetic>") model = String(row.message.model)
    const metrics = extractUsageCacheMetrics({ usage: row.message.usage })
    if (!metrics) continue
    turns.push(metrics)
  }

  if (!turns.length) return null
  return {
    client: "claude",
    sessionId: sessionId ? sessionId.slice(0, 12) : shortHash(filePath).slice(0, 12),
    model: model || "unknown",
    isSubagent,
    turns,
  }
}

function summarizeSessionBucket(sessions) {
  let turnCount = 0
  let inputTokens = 0
  let cachedTokens = 0
  let contTurns = 0
  let contInput = 0
  let contCached = 0
  let cacheDrops = 0

  for (const sess of sessions) {
    let prevHit = null
    for (let i = 0; i < sess.turns.length; i++) {
      const t = sess.turns[i]
      turnCount++
      inputTokens += t.inputTokens
      cachedTokens += t.cachedTokens
      if (i >= 1) {
        contTurns++
        contInput += t.inputTokens
        contCached += t.cachedTokens
        if (prevHit !== null && prevHit >= 50 && t.hitRatePct !== null && t.hitRatePct < 20) {
          cacheDrops++
        }
      }
      prevHit = t.hitRatePct
    }
  }
  return {
    sessions: sessions.length,
    turns: turnCount,
    overall: {
      inputTokens,
      cachedTokens,
      uncachedTokens: Math.max(0, inputTokens - cachedTokens),
      hitRatePct: roundPct(cachedTokens, inputTokens),
    },
    continuation: {
      turns: contTurns,
      inputTokens: contInput,
      cachedTokens: contCached,
      uncachedTokens: Math.max(0, contInput - contCached),
      hitRatePct: roundPct(contCached, contInput),
    },
    cacheDrops,
  }
}

export function analyzeLocalCacheMetrics({
  sinceHours = 168,
  codexHome = process.env.CODEX_HOME || join(homedir(), ".codex"),
  claudeHome = join(homedir(), ".claude"),
  maxFiles = 1000,
  nowMs = Date.now(),
} = {}) {
  const hours = Number.isFinite(Number(sinceHours)) && Number(sinceHours) >= 0 ? Number(sinceHours) : 168
  const cutoffMs = hours > 0 ? nowMs - hours * 3_600_000 : 0

  const sessions = []
  const codexFiles = walkJsonlFiles(join(resolve(String(codexHome)), "sessions"), cutoffMs, maxFiles)
  for (const f of codexFiles) {
    const parsed = parseCodexSessionCacheStats(f.path)
    if (parsed) sessions.push(parsed)
  }

  const claudeFiles = walkJsonlFiles(join(resolve(String(claudeHome)), "projects"), cutoffMs, maxFiles)
  for (const f of claudeFiles) {
    const parsed = parseClaudeSessionCacheStats(f.path)
    if (parsed) sessions.push(parsed)
  }

  const mainSessions = sessions.filter((s) => !s.isSubagent)
  const subagentSessions = sessions.filter((s) => s.isSubagent)
  const allBucket = summarizeSessionBucket(sessions)
  const mainBucket = summarizeSessionBucket(mainSessions)
  const subagentBucket = summarizeSessionBucket(subagentSessions)

  const lowestContinuationSessions = sessions
    .map((s) => {
      const cont = s.turns.slice(1)
      if (cont.length < 2) return null
      const inSum = cont.reduce((acc, t) => acc + t.inputTokens, 0)
      const cacheSum = cont.reduce((acc, t) => acc + t.cachedTokens, 0)
      return {
        client: s.client,
        sessionId: s.sessionId,
        model: s.model,
        isSubagent: s.isSubagent,
        turns: s.turns.length,
        continuationInputTokens: inSum,
        continuationHitRatePct: roundPct(cacheSum, inSum),
      }
    })
    .filter(Boolean)
    .sort((a, b) => (a.continuationHitRatePct ?? 100) - (b.continuationHitRatePct ?? 100) || b.continuationInputTokens - a.continuationInputTokens)
    .slice(0, 8)

  return {
    sinceHours: hours,
    analyzedAt: new Date(nowMs).toISOString(),
    scannedFiles: codexFiles.length + claudeFiles.length,
    total: allBucket,
    main: mainBucket,
    subagent: subagentBucket,
    subagentSharePct: {
      sessions: roundPct(subagentSessions.length, sessions.length),
      uncachedInputTokens: roundPct(subagentBucket.overall.uncachedTokens, allBucket.overall.uncachedTokens),
    },
    lowestContinuationSessions,
  }
}

export function formatTokensCompact(tokens) {
  const n = safeNonNegInt(tokens)
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}
