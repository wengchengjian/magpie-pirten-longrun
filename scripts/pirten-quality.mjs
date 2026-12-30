#!/usr/bin/env node
/**
 * Read Pirten's personal quality API and optionally verify a local session.
 *
 *   node scripts/pirten-quality.mjs
 *   node scripts/pirten-quality.mjs --json
 *   node scripts/pirten-quality.mjs --session <uuid>
 *
 * Auth priority: explicit PIRTEN_AUTH_TOKEN > PIRTEN_AUTH_TOKEN_FILE /
 * --auth-token-file > the browser's free.pirten.com localStorage auth_token.
 */

import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { contentText, isPirtenModelRef, isRealUser } from "../src/agent-sessions.mjs"
import { detectBrowserUserAgent, readBrowserAuthToken } from "../src/browser-local-storage.mjs"
import { resolveProxyEnv } from "../src/proxy.mjs"
import { codexRolloutFiles, inspectSessionRows, parseJsonLines, scanSlices, sessionIdFor } from "./quality-slices.mjs"

export const DEFAULT_QUALITY_API = "https://free.pirten.com/contribute/quality"
export const PIRTEN_QUALITY_ORIGIN = "https://free.pirten.com"
export const DEFAULT_BROWSER_AUTH_ORIGIN = "https://free.pirten.com"
export const DEFAULT_BROWSER_AUTH_KEY = "auth_token"
export const DEFAULT_REMOTE_MATCH_TOLERANCE_MS = 2_000
export const DEFAULT_REMOTE_WAIT_MS = 60_000
export const DEFAULT_REMOTE_POLL_MS = 3_000
export const FALLBACK_BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"

const HTTP_STATUS_MARKER = "\n__PIRTEN_QUALITY_HTTP__"
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

function object(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function parseJwtClaims(token) {
  const parts = String(token || "").split(".")
  if (parts.length < 2) return { iat: 0, exp: 0 }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    return {
      iat: Number(payload?.iat) || 0,
      exp: Number(payload?.exp) || 0,
    }
  } catch {
    return { iat: 0, exp: 0 }
  }
}

function sanitizeRecord(record) {
  if (!object(record)) return record
  const { retract_token: _retractToken, advisory_token: _advisoryToken, ...rest } = record
  return rest
}

function qualityRecordKey(record) {
  return [
    record?.recorded_at || "",
    record?.deadline || "",
    record?.judged_at || "",
    record?.verdict || "",
    record?.user_turns ?? "",
    record?.assistant_turns ?? "",
    record?.reason_code || "",
  ].join("|")
}

function dedupeRecords(rows) {
  const map = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!object(row)) continue
    const key = qualityRecordKey(row)
    if (map.get(key)?.retracted && !row.retracted) continue
    map.set(key, sanitizeRecord(row))
  }
  return [...map.values()]
}

function normalizeQualityPayload(payload) {
  if (Array.isArray(payload)) {
    const records = dedupeRecords(payload)
    return { summary: null, reasonCounts: [], recent: records, retractable: [], records }
  }
  if (!object(payload)) throw new Error("quality API returned invalid payload")
  const recent = dedupeRecords([
    ...(Array.isArray(payload.records) ? payload.records : []),
    ...(Array.isArray(payload.recent) ? payload.recent : []),
    ...(Array.isArray(payload.items) ? payload.items : []),
    ...(Array.isArray(payload.data) ? payload.data : []),
  ])
  const retractable = dedupeRecords(Array.isArray(payload.retractable) ? payload.retractable : [])
  return {
    summary: object(payload.summary) ? payload.summary : null,
    reasonCounts: Array.isArray(payload.reason_counts) ? payload.reason_counts : [],
    recent,
    retractable,
    records: dedupeRecords([...recent, ...retractable]),
  }
}

export function resolvePirtenAuthToken({
  authToken = "",
  authTokenFile = "",
  env = process.env,
  browserCreds = true,
  browserRoots = null,
  platform = process.platform,
  userAgent = "",
  now = Date.now(),
} = {}) {
  const explicit = String(authToken || env.PIRTEN_AUTH_TOKEN || "").trim()
  const tokenFilePath = String(authTokenFile || env.PIRTEN_AUTH_TOKEN_FILE || "").trim()
  let token = ""
  let source = ""
  let browser = ""
  let profile = ""
  let browserUserAgent = ""
  let exp = 0
  let iat = 0

  if (explicit) {
    token = explicit
    source = "env"
  } else if (tokenFilePath) {
    try {
      token = readFileSync(tokenFilePath, "utf8").trim()
    } catch (error) {
      throw new Error(`cannot read Pirten auth_token file ${tokenFilePath}: ${error?.message || error}`)
    }
    source = `file:${tokenFilePath}`
  } else if (browserCreds !== false && env.PIRTEN_NO_BROWSER_CREDS !== "1") {
    const candidate = readBrowserAuthToken({
      origin: DEFAULT_BROWSER_AUTH_ORIGIN,
      key: DEFAULT_BROWSER_AUTH_KEY,
      roots: browserRoots,
      platform,
      env,
      now,
    })
    if (candidate) {
      token = candidate.token
      source = candidate.source
      browser = candidate.browser
      profile = candidate.profile
      browserUserAgent = candidate.userAgent
      exp = candidate.exp
      iat = candidate.iat
    }
  }
  if (!token) {
    throw new Error(
      "no Pirten auth_token found; sign in at https://free.pirten.com/quality, or set PIRTEN_AUTH_TOKEN / PIRTEN_AUTH_TOKEN_FILE",
    )
  }
  if (/[\r\n\0]/.test(token)) throw new Error("Pirten auth_token contains control characters")

  const claims = parseJwtClaims(token)
  exp = claims.exp || exp
  iat = claims.iat || iat
  const expiresAt = exp ? new Date(exp * 1000).toISOString() : null
  if (exp && exp * 1000 <= now) {
    throw new Error(`Pirten auth_token expired at ${expiresAt}; sign in again at https://free.pirten.com/quality`)
  }

  const resolvedUserAgent = String(
    userAgent
      || env.PIRTEN_USER_AGENT
      || browserUserAgent
      || detectBrowserUserAgent({ roots: browserRoots, platform, env })?.userAgent
      || FALLBACK_BROWSER_USER_AGENT,
  ).trim()
  return {
    token,
    source,
    browser: browser || null,
    profile: profile || null,
    userAgent: resolvedUserAgent,
    expiresAt,
    exp,
    iat,
  }
}

export function runCurl(url, {
  token = "",
  proxy = "",
  userAgent = FALLBACK_BROWSER_USER_AGENT,
  timeoutMs = 30_000,
} = {}) {
  const effectiveTimeoutMs = Math.max(1, Number(timeoutMs) || 30_000)
  const args = [
    "-q",
    "-sS",
    "--max-time", String(Math.max(1, Math.ceil(effectiveTimeoutMs / 1000))),
    "-A", String(userAgent || FALLBACK_BROWSER_USER_AGENT),
    "-w", `${HTTP_STATUS_MARKER}%{http_code}`,
    "-H", "Accept: application/json",
    "-H", "X-Lang: zh",
    "-H", `Origin: ${PIRTEN_QUALITY_ORIGIN}`,
    "-H", `Referer: ${PIRTEN_QUALITY_ORIGIN}/quality`,
    "-H", "Sec-Fetch-Site: same-origin",
    "-H", "Sec-Fetch-Mode: cors",
    "-H", "Sec-Fetch-Dest: empty",
    "--config", "-",
  ]
  if (proxy) args.push("--proxy", proxy)
  args.push(url)
  const safeToken = String(token || "").replace(/[\r\n"\\]/g, "")
  const input = safeToken ? `header = "Authorization: Bearer ${safeToken}"\n` : ""
  return new Promise((resolvePromise) => {
    let settled = false
    let stdout = ""
    let stderr = ""
    let timer = null
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }
    const child = spawn("curl", args, {
      stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    timer = setTimeout(() => {
      try { child.kill("SIGTERM") } catch {}
      const killTimer = setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 1_000)
      killTimer.unref?.()
      finish({
        status: null,
        httpStatus: 0,
        stdout,
        stderr: `${stderr}\ncurl timeout after ${effectiveTimeoutMs}ms`.trim(),
        error: null,
        timedOut: true,
      })
    }, effectiveTimeoutMs)
    timer.unref?.()
    child.stdout?.on("data", (chunk) => { stdout += chunk.toString("utf8") })
    child.stderr?.on("data", (chunk) => { stderr += chunk.toString("utf8") })
    child.on("error", (error) => {
      finish({
        status: null,
        httpStatus: 0,
        stdout,
        stderr: `${stderr}\n${error.message}`.trim(),
        error,
        timedOut: false,
      })
    })
    child.on("close", (status) => {
      const raw = stdout
      const markerAt = raw.lastIndexOf(HTTP_STATUS_MARKER)
      const body = markerAt >= 0 ? raw.slice(0, markerAt) : raw
      const httpStatus = markerAt >= 0 ? Number(raw.slice(markerAt + HTTP_STATUS_MARKER.length).trim()) || 0 : 0
      finish({
        status,
        httpStatus,
        stdout: body,
        stderr,
        error: null,
        timedOut: false,
      })
    })
    if (input) {
      child.stdin?.on("error", () => {})
      child.stdin?.end(input)
    }
  })
}

export async function fetchPirtenQuality(opts = {}, request = runCurl) {
  if (opts.qualityFile) {
    let payload
    try {
      payload = JSON.parse(readFileSync(opts.qualityFile, "utf8"))
    } catch (error) {
      throw new Error(`cannot read quality JSON: ${opts.qualityFile}: ${error?.message || error}`)
    }
    const normalized = normalizeQualityPayload(payload)
    return {
      ...normalized,
      pages: 1,
      fetchedAt: new Date().toISOString(),
      auth: { source: `file:${opts.qualityFile}`, browser: null, profile: null, expiresAt: null },
    }
  }

  const resolvedAuth = opts.resolvedAuth || resolvePirtenAuthToken(opts)
  const errorDetail = (value) => {
    const text = String(value).trim()
    return (resolvedAuth.token ? text.replaceAll(resolvedAuth.token, "[redacted]") : text).slice(0, 300)
  }
  const env = opts.env || process.env
  let proxy = String(opts.proxy ?? "").trim()
  if (!proxy && !opts.proxyResolved) {
    const proxyEnv = resolveProxyEnv({ env, platform: opts.platform || process.platform })
    proxy = proxyEnv.httpsProxy || proxyEnv.httpProxy || ""
  }
  const baseUrl = String(opts.qualityApi || DEFAULT_QUALITY_API)
  const requestTimeoutMs = Math.max(1, Number(opts.requestTimeoutMs) || 30_000)
  const recentRows = []
  const retractableRows = []
  let summary = null
  let reasonCounts = []
  let pages = 0
  let cursor = ""
  const seenCursors = new Set()
  let complete = false

  for (let page = 0; page < 50; page++) {
    const url = new URL(baseUrl)
    if (cursor) url.searchParams.set("cursor", cursor)
    const result = await request(url.toString(), {
      token: resolvedAuth.token,
      proxy,
      userAgent: resolvedAuth.userAgent,
      timeoutMs: requestTimeoutMs,
    })
    pages++
    let data = null
    if (result?.stdout) {
      try {
        data = JSON.parse(result.stdout)
      } catch {
        if (result.status === 0 && result.httpStatus >= 200 && result.httpStatus < 300) {
          throw new Error("quality API returned invalid JSON")
        }
      }
    }
    const httpStatus = Number(result?.httpStatus) || 0
    const failedNetwork = result?.status !== 0
    const failedHttp = httpStatus > 0 && (httpStatus < 200 || httpStatus >= 300)
    if (failedNetwork || failedHttp) {
      const detail = errorDetail(
        data?.error?.message
          || result?.stderr
          || result?.error?.message
          || `HTTP ${httpStatus || result?.status || "unknown"}`,
      )
      if (httpStatus === 401 || httpStatus === 403 || data?.error?.code === "authentication_error") {
        throw new Error(
          `Pirten quality API authentication failed (HTTP ${httpStatus || "unknown"}): ${detail}; sign in again at https://free.pirten.com/quality`,
        )
      }
      throw new Error(`quality API request failed: ${detail}`)
    }
    if (!data) throw new Error("quality API returned invalid JSON")
    if (object(data.error)) {
      const { code, message } = data.error
      if (code === "authentication_error") {
        throw new Error(`Pirten quality API authentication failed: ${errorDetail(message || "sign in again")}`)
      }
      const detail = [code, message]
        .filter((value) => typeof value === "number" || (typeof value === "string" && value.trim()))
        .join(": ")
      throw new Error(`quality API request failed: ${errorDetail(detail) || "unknown error"}`)
    }
    if (Array.isArray(data)) {
      recentRows.push(...data)
      complete = true
      break
    }
    if (!summary && object(data.summary)) summary = data.summary
    if (!reasonCounts.length && Array.isArray(data.reason_counts)) reasonCounts = data.reason_counts
    if (Array.isArray(data.recent)) recentRows.push(...data.recent)
    if (Array.isArray(data.retractable)) retractableRows.push(...data.retractable)
    if (Array.isArray(data.items)) recentRows.push(...data.items)
    if (Array.isArray(data.data)) recentRows.push(...data.data)
    const nextCursor = typeof data.next_cursor === "string" ? data.next_cursor.trim() : ""
    if (!nextCursor) {
      complete = true
      break
    }
    if (nextCursor === cursor || seenCursors.has(nextCursor)) {
      throw new Error(`quality API returned repeated pagination cursor: ${nextCursor}`)
    }
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }
  if (!complete) throw new Error("quality API pagination exceeded 50 pages")

  const recent = dedupeRecords(recentRows)
  const retractable = dedupeRecords(retractableRows)
  return {
    summary,
    reasonCounts,
    recent,
    retractable,
    records: dedupeRecords([...recent, ...retractable]),
    pages,
    fetchedAt: new Date().toISOString(),
    auth: {
      source: resolvedAuth.source || "",
      browser: resolvedAuth.browser || null,
      profile: resolvedAuth.profile || null,
      expiresAt: resolvedAuth.expiresAt || null,
    },
  }
}

export async function fetchQuality(opts = {}, request = runCurl) {
  return (await fetchPirtenQuality(opts, request)).records
}

export function parseFinishedAtMs(finishedAt) {
  return typeof finishedAt === "number" ? finishedAt : Date.parse(finishedAt || "")
}

export function matchRemoteQualityRecord(records, {
  finishedAt,
  toleranceMs = DEFAULT_REMOTE_MATCH_TOLERANCE_MS,
} = {}) {
  const finishedMs = parseFinishedAtMs(finishedAt)
  if (!Number.isFinite(finishedMs)) {
    return { status: "invalid", record: null, deltaMs: null, candidates: [] }
  }
  const tolerance = Math.max(0, Number(toleranceMs) || 0)
  const matches = []
  for (const record of dedupeRecords(records)) {
    const recordedMs = Date.parse(record?.recorded_at || "")
    if (!Number.isFinite(recordedMs)) continue
    const deltaMs = recordedMs - finishedMs
    if (Math.abs(deltaMs) <= tolerance) matches.push({ record, deltaMs })
  }
  matches.sort((left, right) => Math.abs(left.deltaMs) - Math.abs(right.deltaMs))
  if (!matches.length) return { status: "missing", record: null, deltaMs: null, candidates: [] }
  if (matches.length > 1) return { status: "ambiguous", record: null, deltaMs: null, candidates: matches }
  return { status: "matched", record: matches[0].record, deltaMs: matches[0].deltaMs, candidates: matches }
}

function summarizeRecord(record) {
  if (!object(record)) return null
  const reason = record.all_reasons?.[0]
  const numberOrNull = (value) => {
    if (value == null || value === "") return null
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  return {
    recordedAt: record.recorded_at || null,
    judgedAt: record.judged_at || null,
    verdict: record.verdict || null,
    userTurns: numberOrNull(record.user_turns),
    assistantTurns: numberOrNull(record.assistant_turns),
    reasonCode: record.reason_code || reason?.code || "",
    reasonLabel: record.reason_label || reason?.label || "",
    reasonHint: record.reason_hint || reason?.hint || "",
    adoption: record.adoption || "",
    deadline: record.deadline || "",
    retracted: Boolean(record.retracted),
  }
}

function reportRecords(report) {
  if (Array.isArray(report)) return dedupeRecords(report)
  if (Array.isArray(report?.records)) return report.records.map(sanitizeRecord)
  return dedupeRecords([
    ...(Array.isArray(report?.recent) ? report.recent : []),
    ...(Array.isArray(report?.retractable) ? report.retractable : []),
  ])
}

function failureReason(summary) {
  if (!summary) return "remote quality record unavailable"
  const code = summary.reasonLabel || summary.reasonCode
  if (code) return `remote verdict=${summary.verdict || "unknown"} (${code})`
  return `remote verdict=${summary.verdict || "unknown"}`
}

export async function checkRemoteQuality({
  sessionId = "",
  finishedAt = "",
  model = "",
  timeoutMs = DEFAULT_REMOTE_WAIT_MS,
  pollIntervalMs = DEFAULT_REMOTE_POLL_MS,
  toleranceMs = DEFAULT_REMOTE_MATCH_TOLERANCE_MS,
  deadlineMs = null,
  fetchReport = null,
  request = runCurl,
  sleepImpl = sleep,
  now = () => Date.now(),
  ...fetchOptions
} = {}) {
  const startedAtMs = now()
  if (model && !isPirtenModelRef(model)) {
    return {
      ok: true,
      applicable: false,
      status: "skipped",
      sessionId: sessionId || null,
      finishedAt: finishedAt || null,
      verdict: null,
      record: null,
      matchDeltaMs: null,
      attempts: 0,
      durationMs: 0,
      checkedAt: new Date(startedAtMs).toISOString(),
      reasons: [],
      note: "non-Pirten model has no Pirten remote quality record",
    }
  }
  const finishedMs = parseFinishedAtMs(finishedAt)
  if (!Number.isFinite(finishedMs)) {
    return {
      ok: false,
      applicable: true,
      status: "invalid",
      sessionId: sessionId || null,
      finishedAt: finishedAt || null,
      verdict: null,
      record: null,
      matchDeltaMs: null,
      attempts: 0,
      durationMs: 0,
      checkedAt: new Date(startedAtMs).toISOString(),
      reasons: finishedAt
        ? [`invalid session completion time: ${finishedAt}`]
        : ["session completion time unavailable for remote quality match"],
    }
  }

  const waitMs = Math.max(0, Number(timeoutMs) || 0)
  const taskDeadline = deadlineMs != null && Number.isFinite(Number(deadlineMs)) ? Number(deadlineMs) : Infinity
  // A zero wait disables polling, while a single report may still require several pages.
  const hardDeadline = Math.min(startedAtMs + (waitMs || 30_000), taskDeadline)
  let attempts = 0
  let lastError = ""
  let lastMatch = null
  let resolvedAuth = fetchOptions.resolvedAuth || null
  let cachedProxy = null
  const loadReport = async () => {
    if (fetchReport) return await fetchReport()
    if (fetchOptions.qualityFile) return await fetchPirtenQuality(fetchOptions, request)
    if (!resolvedAuth) resolvedAuth = resolvePirtenAuthToken(fetchOptions)
    if (cachedProxy === null) {
      cachedProxy = String(fetchOptions.proxy ?? "").trim()
      if (!cachedProxy) {
        const proxyEnv = resolveProxyEnv({
          env: fetchOptions.env || process.env,
          platform: fetchOptions.platform || process.platform,
        })
        cachedProxy = proxyEnv.httpsProxy || proxyEnv.httpProxy || ""
      }
    }
    return await fetchPirtenQuality(
      {
        ...fetchOptions,
        resolvedAuth,
        proxy: cachedProxy,
        proxyResolved: true,
      },
      (url, options) => {
        const remaining = hardDeadline - now()
        if (remaining <= 0) throw new Error("quality API request timed out")
        return request(url, { ...options, timeoutMs: Math.min(options.timeoutMs, remaining) })
      },
    )
  }
  const timeoutResult = () => {
    const lastSummary = summarizeRecord(lastMatch?.record)
    let status = "missing"
    let reasons
    if (lastError) {
      status = "error"
      reasons = [lastError]
    } else if (lastMatch?.status === "ambiguous") {
      status = "ambiguous"
      reasons = [`multiple remote quality records near session completion ${finishedAt}; cannot uniquely match`]
    } else if (lastMatch?.status === "matched") {
      status = lastSummary?.verdict || "pending"
      reasons = [`remote quality record is still ${status} for session completion ${finishedAt}`]
    } else {
      reasons = [
        `no remote quality record near session completion ${finishedAt} within ${Math.max(0, Number(toleranceMs) || 0)}ms`,
      ]
    }
    return {
      ok: false,
      applicable: true,
      status,
      sessionId: sessionId || null,
      finishedAt,
      verdict: lastSummary?.verdict || null,
      record: lastSummary,
      matchDeltaMs: lastMatch?.deltaMs ?? null,
      attempts,
      durationMs: now() - startedAtMs,
      checkedAt: new Date(now()).toISOString(),
      reasons,
    }
  }

  for (;;) {
    if (now() >= hardDeadline) {
      lastError = "quality API request timed out"
      return timeoutResult()
    }
    attempts++
    try {
      const report = await loadReport()
      if (now() > hardDeadline) throw new Error("quality API request timed out")
      const match = matchRemoteQualityRecord(reportRecords(report), { finishedAt: finishedMs, toleranceMs })
      lastMatch = match
      if (match.status === "matched") {
        const summary = summarizeRecord(match.record)
        if (summary.retracted) {
          return {
            ok: false,
            applicable: true,
            status: "retracted",
            sessionId: sessionId || null,
            finishedAt,
            verdict: summary.verdict,
            record: summary,
            matchDeltaMs: match.deltaMs,
            attempts,
            durationMs: now() - startedAtMs,
            checkedAt: new Date(now()).toISOString(),
            reasons: ["remote quality record was retracted"],
          }
        }
        if (summary.verdict === "pass" && !summary.retracted) {
          return {
            ok: true,
            applicable: true,
            status: "pass",
            sessionId: sessionId || null,
            finishedAt,
            verdict: summary.verdict,
            record: summary,
            matchDeltaMs: match.deltaMs,
            attempts,
            durationMs: now() - startedAtMs,
            checkedAt: new Date(now()).toISOString(),
            reasons: [],
          }
        }
        if (summary.verdict === "fail" || (summary.verdict && summary.verdict !== "pending")) {
          const reasons = [failureReason(summary)]
          if (summary.reasonHint) reasons.push(summary.reasonHint)
          return {
            ok: false,
            applicable: true,
            status: summary.verdict || "fail",
            sessionId: sessionId || null,
            finishedAt,
            verdict: summary.verdict,
            record: summary,
            matchDeltaMs: match.deltaMs,
            attempts,
            durationMs: now() - startedAtMs,
            checkedAt: new Date(now()).toISOString(),
            reasons,
          }
        }
      }
      lastError = ""
    } catch (error) {
      lastError = String(error?.message || error)
      if (/authentication|unauthorized|expired|\b401\b|\b403\b|no Pirten auth_token|Pirten auth_token|quality JSON/i.test(lastError)) {
        return {
          ok: false,
          applicable: true,
          status: "error",
          sessionId: sessionId || null,
          finishedAt,
          verdict: null,
          record: null,
          matchDeltaMs: null,
          attempts,
          durationMs: now() - startedAtMs,
          checkedAt: new Date(now()).toISOString(),
          reasons: [lastError],
        }
      }
    }

    const currentMs = now()
    if (!waitMs || currentMs >= hardDeadline) return timeoutResult()
    const configuredPollMs = Number(pollIntervalMs)
    const basePollMs = Number.isFinite(configuredPollMs) && configuredPollMs > 0
      ? Math.max(25, configuredPollMs)
      : DEFAULT_REMOTE_POLL_MS
    const delayMs = Math.min(15_000, basePollMs * (2 ** Math.min(4, attempts - 1)))
    await sleepImpl(Math.max(1, Math.min(delayMs, hardDeadline - currentMs)))
    if (now() >= hardDeadline) return timeoutResult()
  }
}

// The quality page displays local minutes. An ISO timestamp can narrow the same filter to a second or millisecond.
function timeFilter(value, flag) {
  const iso = value.trim().replace(" ", "T")
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::([0-5]\d)(\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.exec(iso)
  const start = Date.parse(iso)
  if (!match || !Number.isFinite(start) || new Date(match[1]).toISOString().slice(0, 10) !== match[1]) {
    throw new Error(`Invalid ${flag}: expected local YYYY-MM-DD HH:mm or ISO timestamp`)
  }
  const width = match[3] ? 1 : match[2] ? 1000 : 60_000
  return { start, end: start + width }
}

function turnCount(value, flag) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(flag + " must be a non-negative integer")
  }
  return Number(value)
}

function sessionCandidates(codexHome, record, opts) {
  const recordedMs = Date.parse(record?.recordedAt)
  if (record && !Number.isFinite(recordedMs)) return []
  // A missing card has no verified recording time. The minimum cooling period only gives a search window.
  const offset = opts.time.field === "deadline" ? 86_400_000 : 0
  const start = record ? recordedMs - DEFAULT_REMOTE_MATCH_TOLERANCE_MS : opts.time.start - offset
  const end = record ? recordedMs + DEFAULT_REMOTE_MATCH_TOLERANCE_MS + 1 : opts.time.end - offset
  const bySession = new Map()
  for (const file of codexRolloutFiles(codexHome)) {
    const rows = parseJsonLines(file)
    const sessionId = sessionIdFor(rows, file)
    if (!sessionId) continue
    let model = ""
    let userTurns = 0
    let calls = 0
    for (const { type, payload, timestamp } of rows) {
      if (!record && type === "response_item" && payload?.role === "user" && isRealUser(contentText(payload.content))) userTurns++
      if (type === "session_meta" || type === "turn_context" || type === "token_usage_record") {
        model = payload?.model || model
      }
      // A pending tool step has usage, but no task_complete yet. Check historical events as the thread may have continued.
      const event = type === "event_msg" ? payload?.type : type
      if (event !== "task_complete" && event !== "turn_aborted" && event !== "token_usage_record") continue
      if (model && !isPirtenModelRef(model)) continue
      if (event === "token_usage_record") calls++
      const time = Date.parse(timestamp)
      if (!Number.isFinite(time) || time < start || time >= end) continue
      const previous = bySession.get(sessionId)
      const hit = { sessionId, file, event, timestamp }
      if (!record) {
        if (!isPirtenModelRef(model)) continue
        const countsMatch = (opts.userTurns == null || userTurns === opts.userTurns)
          && (opts.assistantTurns == null || calls === opts.assistantTurns)
        if (!previous?.countsMatch || countsMatch) bySession.set(sessionId, { ...hit, userTurns, calls, countsMatch })
        continue
      }
      const deltaMs = Math.abs(time - recordedMs)
      if (!previous || deltaMs < previous.deltaMs) {
        bySession.set(sessionId, { ...hit, deltaMs, offsetMs: time - recordedMs })
      }
    }
  }
  return [...bySession.values()].sort((a, b) => record ? a.deltaMs - b.deltaMs : Number(b.countsMatch) - Number(a.countsMatch))
}

function locateSession(report, opts, codexHome) {
  const { field, start, end } = opts.time
  const records = report.records.map(summarizeRecord).filter(record => {
    const time = Date.parse(record[field])
    return time >= start && time < end
      && (!opts.status || record.verdict === opts.status)
      && (opts.userTurns === undefined || record.userTurns === opts.userTurns)
      && (opts.assistantTurns === undefined || record.assistantTurns === opts.assistantTurns)
  })
  const candidates = records.length > 1 ? [] : sessionCandidates(codexHome, records[0], opts)
  const result = { status: "missing", sessionId: null, records, candidates }
  if (!records.length) return result
  if (records.length > 1 || records[0].verdict === "pending" || candidates.length > 1) result.status = "ambiguous"
  else if (candidates.length === 1) {
    result.status = "matched"
    result.sessionId = candidates[0].sessionId
  }
  return result
}

export function parseCliArgs(argv) {
  const opts = {
    json: false,
    api: DEFAULT_QUALITY_API,
    authTokenFile: "",
    browserCreds: true,
    userAgent: "",
    proxy: "",
    session: "",
    codexHome: "",
    waitMs: 5_000,
    help: false,
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[++index]
    }
    if (arg === "-h" || arg === "--help") opts.help = true
    else if (arg === "--json") opts.json = true
    else if (arg === "--locate") opts.locate = true
    else if (arg === "--quality-file") opts.qualityFile = resolve(next())
    else if (arg === "--status") {
      const status = next().trim().toLowerCase()
      opts.status = ({ 判定中: "pending", 合格: "pass", 未通过: "fail", 不计入: "covered" })[status] || status
    }
    else if (["--deadline", "--recorded-at", "--judged-at"].includes(arg)) {
      if (opts.time) throw new Error("Choose exactly one of --deadline, --recorded-at or --judged-at")
      const field = { "--deadline": "deadline", "--recorded-at": "recordedAt", "--judged-at": "judgedAt" }[arg]
      opts.time = { field, ...timeFilter(next(), arg) }
    }
    else if (arg === "--user-turns") opts.userTurns = turnCount(next(), arg)
    else if (arg === "--assistant-turns") opts.assistantTurns = turnCount(next(), arg)
    else if (arg === "--api") opts.api = next()
    else if (arg === "--auth-token-file" || arg === "--token-file") opts.authTokenFile = resolve(next())
    else if (arg === "--no-browser-creds") opts.browserCreds = false
    else if (arg === "--user-agent") opts.userAgent = next()
    else if (arg === "--proxy") opts.proxy = next()
    else if (arg === "--session") opts.session = next()
    else if (arg === "--codex-home") opts.codexHome = resolve(next())
    else if (arg === "--wait-ms") opts.waitMs = turnCount(next(), arg)
    else throw new Error(`Unknown option: ${arg}`)
  }
  if (opts.locate) {
    if (opts.session) throw new Error("--locate and --session cannot be combined")
    if (!opts.time) throw new Error("--locate requires --deadline, --recorded-at or --judged-at")
  } else if (opts.time || opts.status || opts.userTurns != null || opts.assistantTurns != null) {
    throw new Error("Quality card filters require --locate")
  }
  return opts
}

function printHelp() {
  console.log(`Usage:
  node scripts/pirten-quality.mjs [--json] [--api <url>] [--auth-token-file <path>]
  node scripts/pirten-quality.mjs --session <uuid> [--codex-home <dir>] [--wait-ms <ms>]
  node scripts/pirten-quality.mjs --locate --status pending --deadline "2026-12-31 00:30" --user-turns 6 --assistant-turns 15

Options:
  --api <url>              Quality API URL (default: ${DEFAULT_QUALITY_API})
  --auth-token-file <path> Read Pirten auth_token from a file
  --no-browser-creds       Do not read free.pirten.com auth_token from local browsers
  --user-agent <ua>        Override User-Agent (default: derived from the matching browser version)
  --proxy <url>            Override proxy (default: env vars or Windows system proxy)
  --session <uuid>         Match a local Codex session to its remote quality record
  --locate                 Find a Codex session by quality card. Use one time filter and optional status and counts
  --status <verdict>       pending / pass / fail / covered (判定中 / 合格 / 未通过 / 不计入)
  --deadline <time>        Cooling deadline as local YYYY-MM-DD HH:mm or ISO time
  --recorded-at <time>     Recording time (录制)
  --judged-at <time>       Settlement time (结算)
  --user-turns <n>         Exact user count on the card
  --assistant-turns <n>    Exact assistant count on the card
  --quality-file <file>    Read a saved JSON quality report offline
  --codex-home <dir>       Codex data directory (default: $CODEX_HOME or ~/.codex)
  --wait-ms <ms>           With --session, wait for the remote record (default: 5000)
  --json                   Print JSON
  -h, --help               Show help

Auth priority: PIRTEN_AUTH_TOKEN > --auth-token-file / PIRTEN_AUTH_TOKEN_FILE >
browser localStorage auth_token for https://free.pirten.com only.`)
}

function formatReport(report) {
  const lines = [
    `[pirten-quality] source=${report.auth?.source || "unknown"} expires=${report.auth?.expiresAt || "unknown"} records=${report.records?.length || 0}`,
  ]
  const summary = report.summary
  if (summary) {
    lines.push(
      `通过率 ${summary.pass_rate_pct ?? "?"}% · 通过 ${summary.passed ?? 0}/${summary.judged ?? 0} · 失败 ${summary.failed ?? 0}` +
      ` · 进行中 ${summary.in_progress ?? 0} · 并发 ${summary.concurrency ?? "?"}/${summary.concurrency_max ?? "?"} · 状态 ${summary.status || "?"}`,
    )
    if (summary.min_user_turns || summary.min_assistant_turns) {
      lines.push(
        `门槛: 用户≥${summary.min_user_turns ?? "?"}，助手 ${summary.min_assistant_turns ?? "?"}..${summary.max_assistant_turns ?? "?"}` +
        (summary.max_session_calls ? `，调用≤${summary.max_session_calls}` : ""),
      )
    }
  }
  for (const record of report.records || []) {
    const reason = record.reason_label || record.reason_code || "-"
    lines.push(
      `- ${String(record.verdict || "unknown").toUpperCase()} 用户${record.user_turns ?? "?"}轮/助手${record.assistant_turns ?? "?"}轮` +
      ` 记录=${record.recorded_at || "?"} 判定=${record.judged_at || "?"} 原因=${reason}` +
      (record.adoption ? ` 状态=${record.adoption}` : ""),
    )
  }
  return lines.join("\n") + "\n"
}

export async function runCli(argv = process.argv.slice(2), { stdout = (text) => process.stdout.write(text) } = {}) {
  const opts = parseCliArgs(argv)
  if (opts.help) {
    printHelp()
    return { exitCode: 0 }
  }
  const requestOptions = {
    qualityApi: opts.api,
    qualityFile: opts.qualityFile,
    authTokenFile: opts.authTokenFile,
    browserCreds: opts.browserCreds,
    userAgent: opts.userAgent,
    proxy: opts.proxy,
    env: process.env,
  }
  const codexHome = resolve(opts.codexHome || process.env.CODEX_HOME || `${homedir()}/.codex`)
  if (opts.locate) {
    const report = await fetchPirtenQuality(requestOptions)
    const result = locateSession(report, opts, codexHome)
    if (opts.json) stdout(JSON.stringify(result, null, 2) + "\n")
    else {
      stdout(`[pirten-quality] ${result.status} 质量记录=${result.records.length} 会话=${result.candidates.length}\n`)
      for (const row of result.records) {
        const times = [`录制=${row.recordedAt}`]
        if (row.judgedAt) times.push(`结算=${row.judgedAt}`)
        if (row.deadline) times.push(`截止=${row.deadline}`)
        stdout(`- ${row.verdict} 用户${row.userTurns}轮/助手${row.assistantTurns}轮 ${times.join(" ")} ${row.reasonLabel || row.reasonCode}\n`)
      }
      for (const hit of result.candidates) {
        let detail
        if (!result.records.length) {
          detail = `仅本地候选 用户${hit.userTurns}轮 调用${hit.calls}次`
        } else {
          const direction = hit.offsetMs < 0 ? "早于" : "晚于"
          detail = hit.offsetMs === 0 ? "与录制同时" : `${direction}录制${hit.deltaMs}ms`
        }
        stdout(`- ${hit.sessionId} ${hit.event}=${hit.timestamp} ${detail} ${hit.file}\n`)
      }
    }
    return { exitCode: result.status === "matched" ? 0 : 1, result }
  }
  if (opts.session) {
    const hits = scanSlices(codexHome, { clients: ["codex"], session: opts.session })
    if (hits.length !== 1) {
      throw new Error(hits.length ? `multiple rollouts found for session ${opts.session}` : `rollout not found for session ${opts.session}`)
    }
    const metrics = inspectSessionRows(parseJsonLines(hits[0].file))
    const finishedAt = metrics.segments.at(-1)?.finishedAt
    if (!Number.isFinite(Date.parse(finishedAt))) {
      throw new Error(`session ${opts.session} has no valid final task_complete timestamp`)
    }
    const result = await checkRemoteQuality({
      ...requestOptions,
      sessionId: opts.session,
      finishedAt,
      model: "pirten",
      timeoutMs: opts.waitMs,
      pollIntervalMs: Math.min(1_000, Math.max(100, opts.waitMs)),
    })
    if (opts.json) {
      const { status, userTurns, recoveredSegments, assistantTurns, toolCalls } = metrics
      stdout(JSON.stringify({ ...result, local: { status, userTurns, recoveredSegments, assistantTurns, toolCalls } }, null, 2) + "\n")
    } else {
      const record = result.record
      stdout([
        `[pirten-quality] session=${opts.session} finishedAt=${finishedAt}`,
        `local: status=${metrics.status} users=${metrics.userTurns} assistants=${metrics.assistantTurns} tools=${metrics.toolCalls}`,
        `remote: ${result.ok ? "PASS" : "FAIL"} status=${result.status} verdict=${result.verdict || "-"} attempts=${result.attempts}` +
        (record ? ` users=${record.userTurns ?? "?"} assistants=${record.assistantTurns ?? "?"} recordedAt=${record.recordedAt || "?"} deltaMs=${result.matchDeltaMs ?? "?"}` : "") +
        (result.reasons?.length ? ` reasons=${result.reasons.join("; ")}` : ""),
      ].join("\n") + "\n")
    }
    return { exitCode: result.ok ? 0 : 1, result }
  }

  const report = await fetchPirtenQuality(requestOptions)
  if (opts.json) stdout(JSON.stringify(report, null, 2) + "\n")
  else stdout(formatReport(report))
  return { exitCode: 0, report }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  runCli()
    .then(({ exitCode }) => { process.exitCode = exitCode })
    .catch((error) => {
      console.error(`[pirten-quality] ${error?.message || error}`)
      process.exitCode = 1
    })
}
