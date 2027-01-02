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

import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { createBindingCache, mergeEffectiveProfiles } from "../src/account-binding.mjs"
import { contentText, isPirtenModelRef, isRealUser } from "../src/agent-sessions.mjs"
import { buildBrowserUserAgent, detectBrowserUserAgent, readAllBrowserAuthTokens, readBrowserAuthToken } from "../src/browser-local-storage.mjs"
import { createAliasStore, defaultStateDir } from "../src/continuity.mjs"
import {
  canonicalProfileCompareKey, matchAccountProfile, normalizeAccountKeyId, normalizeAccountProfiles, normalizePausedKeys,
} from "../src/options.mjs"
import { resolveProxyEnv } from "../src/proxy.mjs"
import { assistantTurnRows, codexRolloutFiles, findCodexSessionFiles, inspectSessionRows, parseJsonLines, rolloutEventType, sessionIdFor } from "./quality-slices.mjs"

export const DEFAULT_QUALITY_API = "https://free.pirten.com/contribute/quality"
export const PIRTEN_QUALITY_ORIGIN = "https://free.pirten.com"
export const DEFAULT_BROWSER_AUTH_ORIGIN = "https://free.pirten.com"
export const DEFAULT_BROWSER_AUTH_KEY = "auth_token"
export const DEFAULT_REMOTE_MATCH_TOLERANCE_MS = 2_000
export const DEFAULT_REMOTE_WAIT_MS = 60_000
export const DEFAULT_REMOTE_POLL_MS = 3_000
export const FALLBACK_BROWSER_USER_AGENT = buildBrowserUserAgent()

const HTTP_STATUS_MARKER = "\n__PIRTEN_QUALITY_HTTP__"
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

export function isAccountSuspensionMessage(message) {
  return /近期请求未通过模型安全审核|API\s*调用暂停|暂停到\s*\d{1,2}[:：]\d{2}|account[^\n]{0,30}suspended|status[^\n]{0,10}suspended|account_(?:paused|suspension)/i.test(String(message || ""))
}

// A CLI may keep running after reporting a 403. Act once the deadline is complete.
export function createSuspensionListener(onSuspension, now = Date.now) {
  let tail = ""
  let latest = ""
  return chunk => {
    const lines = (tail + chunk).split(/\r?\n/)
    tail = lines.at(-1).slice(-2048)
    for (const line of lines) {
      if (!/\b403\b|permission_error|^ERROR:|近期请求未通过模型安全审核/i.test(line) || !isAccountSuspensionMessage(line)) continue
      const retryAt = parseSuspensionRetryAt(line, now())
      if (!retryAt || retryAt <= latest) continue
      latest = retryAt
      onSuspension(retryAt)
    }
  }
}

export function parseSuspensionRetryAt(message, nowMs = Date.now()) {
  const times = String(message || "").matchAll(/(?:暂停到|恢复(?:时间)?(?:为|至)?|until)\s*(\d{1,2})[:：](\d{2})(?!\d)/gi)
  const shanghai = new Date(nowMs + 8 * 60 * 60 * 1000)
  const midnight = shanghai.setUTCHours(0, 0, 0, 0) - 8 * 60 * 60 * 1000
  let latest = null
  for (const [, hour, minute] of times) {
    if (Number(hour) > 23 || Number(minute) > 59) continue
    let target = midnight + (Number(hour) * 60 + Number(minute)) * 60_000
    if (nowMs - target > 12 * 60 * 60 * 1000) target += 24 * 60 * 60 * 1000
    if (latest === null || target > latest) latest = target
  }
  return latest === null ? null : new Date(latest).toISOString()
}

function object(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function runMagpieSync(args, { env = process.env, timeout = 30_000 } = {}) {
  const bin = env.MAGPIE_BIN || "magpie"
  if (process.platform === "win32" && !/[\\/]|(\.exe)$/i.test(bin)) {
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", bin, ...args], {
      encoding: "utf8",
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      env,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
  }
  return spawnSync(bin, args, {
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  })
}

function extractPluginOptionsFromJson(raw) {
  if (!object(raw)) return {}
  if (object(raw.options)) return raw.options
  if (object(raw["magpie-pirten-longrun"]?.options)) return raw["magpie-pirten-longrun"].options
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.plugins) ? raw.plugins : []
  for (const entry of list) {
    if (!object(entry)) continue
    const spec = String(entry.spec || entry.name || entry.package || entry.id || "").toLowerCase()
    if (spec.includes("magpie-pirten-longrun") && object(entry.options)) return entry.options
  }
  return {}
}

function readPluginOptionsFromMagpie({ pluginOptionsFile = "", env = process.env } = {}) {
  const explicit = String(pluginOptionsFile || env.MAGPIE_PLUGINS_FILE || "").trim()
  if (explicit) {
    const parsed = JSON.parse(readFileSync(explicit, "utf8"))
    return { explicit: true, options: extractPluginOptionsFromJson(parsed) }
  }
  const data = runMagpieSync(["data"], { env, timeout: 5_000 })
  if (data.status === 0 && data.stdout) {
    const filesDir = String(data.stdout)
      .split(/\r?\n/)
      .map((line) => /^\s*files:\s*(.+)$/.exec(line)?.[1]?.trim())
      .find(Boolean)
    if (filesDir) {
      const candidate = join(filesDir, "plugins.json")
      if (existsSync(candidate)) {
        try {
          const parsed = JSON.parse(readFileSync(candidate, "utf8"))
          return { explicit: false, options: extractPluginOptionsFromJson(parsed) }
        } catch {}
      }
    }
  }
  return { explicit: false, options: {} }
}

export function loadAccountProfilesOption({ pluginOptionsFile = "", stateDir = "", env = process.env } = {}) {
  const autoDir = String(stateDir || "").trim() || defaultStateDir(env)
  const autoProfiles = createBindingCache({ stateDir: autoDir, persist: false }).getProfiles()
  const { explicit, options } = readPluginOptionsFromMagpie({ pluginOptionsFile, env })
  let manualProfiles = {}
  if (explicit) {
    manualProfiles = normalizeAccountProfiles(options.accountProfiles, "accountProfiles")
    return mergeEffectiveProfiles(autoProfiles, manualProfiles)
  }
  try {
    manualProfiles = normalizeAccountProfiles(options.accountProfiles, "accountProfiles")
  } catch {}
  return mergeEffectiveProfiles(autoProfiles, manualProfiles)
}

export function loadPausedKeysOption({ pluginOptionsFile = "", env = process.env } = {}) {
  const { explicit, options } = readPluginOptionsFromMagpie({ pluginOptionsFile, env })
  if (explicit) {
    return normalizePausedKeys(options.pausedKeys, "pausedKeys")
  }
  try {
    return normalizePausedKeys(options.pausedKeys, "pausedKeys")
  } catch {
    return []
  }
}

function magpieFilesDir(env = process.env) {
  const explicit = String(env?.MAGPIE_DATA_DIR || "").trim()
  if (explicit && existsSync(join(explicit, "caller-keys.json"))) return explicit
  const bin = env?.MAGPIE_BIN || "magpie"
  const result = process.platform === "win32" && !/[\\/]|(\.exe)$/i.test(bin)
    ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", bin, "data"], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"], env, windowsHide: true })
    : spawnSync(bin, ["data"], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"], env, windowsHide: true })
  const filesDir = String(result?.stdout || "")
    .split(/\r?\n/)
    .map((line) => /^\s*files:\s*(.+)$/.exec(line)?.[1]?.trim())
    .find(Boolean)
  return filesDir && existsSync(join(filesDir, "caller-keys.json")) ? filesDir : ""
}

function gatewayBindingHints(entry) {
  const values = [entry?.id, entry?.accountId, entry?.keyHint, entry?.name]
  if (Array.isArray(entry?.accounts)) values.push(...entry.accounts)
  else if (entry?.accounts && typeof entry.accounts === "object") values.push(...Object.keys(entry.accounts))
  return values.map((value) => String(value || "").trim().toLowerCase()).filter(Boolean)
}

export function resolveGatewayKeyBinding({ gatewayKeyFile, env = process.env } = {}) {
  const key = String(gatewayKeyFile || "").trim()
  if (!key) return null
  const dataDir = magpieFilesDir(env)
  if (!dataDir) return null
  let suppliedKey
  try {
    suppliedKey = readFileSync(key, "utf8").trim()
  } catch {
    return null
  }
  let entries
  try {
    entries = JSON.parse(readFileSync(join(dataDir, "caller-keys.json"), "utf8"))
  } catch {
    return null
  }
  const record = Array.isArray(entries)
    ? entries.find((entry) => entry && String(entry.secret || "").trim() === suppliedKey)
    : null
  if (!record) return null
  return { hints: gatewayBindingHints(record) }
}

export function resolveProfileForKey(keySuffix, { accountProfiles = null, pluginOptionsFile = "", stateDir = "", env = process.env } = {}) {
  const normalizedKey = normalizeAccountKeyId(keySuffix, "--key")
  const map = accountProfiles
    ? normalizeAccountProfiles(accountProfiles, "accountProfiles")
    : loadAccountProfilesOption({ pluginOptionsFile, stateDir, env })
  if (map[normalizedKey]) return { key: normalizedKey, profile: map[normalizedKey] }
  const matched = Object.entries(map).filter(([id]) => id.endsWith(normalizedKey) || normalizedKey.endsWith(id))
  if (matched.length === 1) return { key: matched[0][0], profile: matched[0][1] }
  if (matched.length > 1) {
    throw new Error(`key "${keySuffix}" matched multiple accountProfiles entries: ${matched.map(([id]) => id).join(", ")}`)
  }
  throw new Error(
    `key "${normalizedKey}" has no mapped browser profile in accountProfiles or auto-binding cache; ` +
    `configure accountProfiles in Magpie plugin options or run "npm run pirten-quality -- --map-accounts"`,
  )
}

export function resolveSessionProfileBinding(sessionId, {
  stateDir = "",
  accountProfiles = null,
  pluginOptionsFile = "",
  env = process.env,
} = {}) {
  const sid = String(sessionId || "").trim()
  if (!sid) return { status: "unowned", sessionId: "" }
  const dir = String(stateDir || "").trim() || defaultStateDir(env)
  let owner = null
  try {
    const store = createAliasStore({ stateDir: dir, persist: true })
    owner = store.ownerOf?.(sid) || null
  } catch {
    owner = null
  }
  if (!owner) return { status: "unowned", sessionId: sid }
  let map = {}
  try {
    map = accountProfiles
      ? normalizeAccountProfiles(accountProfiles, "accountProfiles")
      : loadAccountProfilesOption({ pluginOptionsFile, stateDir: dir, env })
  } catch {
    return { status: "unmapped", sessionId: sid, reason: "profile mapping could not be loaded" }
  }
  if (!Object.keys(map).length) {
    return { status: "unmapped", sessionId: sid, reason: "no fresh browser profile binding" }
  }
  const hintRaw = String(owner.keyHint || "").replace(/^(?:\u2026|\.{2,})/, "").trim()
  const matched = matchAccountProfile(hintRaw, owner.accountKey, map)
  if (!matched) {
    return { status: "unmapped", sessionId: sid, reason: "no browser profile mapped to the session account" }
  }
  if (matched.conflict) {
    return { status: "ambiguous", sessionId: sid, reason: "conflicting browser profile mappings" }
  }
  return {
    status: "mapped",
    sessionId: sid,
    key: matched.id,
    keyHint: owner.keyHint || "",
    profile: matched.profile,
  }
}

export function resolveProfileForSession(sessionId, options = {}) {
  const binding = resolveSessionProfileBinding(sessionId, options)
  return binding.status === "mapped"
    ? { sessionId: binding.sessionId, key: binding.key, keyHint: binding.keyHint, profile: binding.profile }
    : null
}

export function correlateAccountsFromUsage({ accounts = [], usageCsv = "", records = [], toleranceMs = 5_000 } = {}) {
  const parsedRecords = []
  for (const row of Array.isArray(records) ? records : []) {
    const ms = Date.parse(row?.recorded_at || "")
    const source = String(row?.account_source || "").trim()
    if (Number.isFinite(ms) && source) parsedRecords.push({ source, ms })
  }
  const lines = String(usageCsv || "").split(/\r?\n/)
  const header = lines[0] ? lines[0].split(",") : []
  const iTime = header.indexOf("time")
  const iDur = header.indexOf("duration_ms")
  const iStatus = header.indexOf("status")
  const iProv = header.indexOf("provider")
  const iAcc = header.indexOf("provider_account")
  const reqsByKey = new Map()
  if (iTime >= 0 && iAcc >= 0) {
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i]) continue
      const cols = lines[i].split(",")
      const prov = iProv >= 0 ? String(cols[iProv] || "") : "pirten-longrun"
      if (iProv >= 0 && !prov.includes("pirten")) continue
      const status = iStatus >= 0 ? Number(cols[iStatus]) : 200
      if (status !== 200) continue
      const rawAcc = String(cols[iAcc] || "").trim()
      if (!rawAcc) continue
      let keyId
      try { keyId = normalizeAccountKeyId(rawAcc) } catch { continue }
      const startMs = Date.parse(cols[iTime])
      if (!Number.isFinite(startMs)) continue
      const dur = iDur >= 0 ? Number(cols[iDur]) || 0 : 0
      const list = reqsByKey.get(keyId) || []
      list.push({ startMs, endMs: startMs + dur })
      reqsByKey.set(keyId, list)
    }
  }
  const configuredKeys = []
  for (const item of Array.isArray(accounts) ? accounts : []) {
    const label = typeof item === "string" ? item : String(item?.user || "")
    if (!label) continue
    try {
      const keyId = normalizeAccountKeyId(label)
      if (!configuredKeys.some((entry) => entry.keyId === keyId)) {
        configuredKeys.push({ keyId, label, active: Boolean(item?.active), on: item?.on !== false })
      }
    } catch {}
  }
  if (!configuredKeys.length) {
    for (const keyId of reqsByKey.keys()) {
      configuredKeys.push({ keyId, label: `API key …${keyId}`, active: false, on: true })
    }
  }
  const mappings = []
  const suggested = {}
  const claimedProfiles = new Map()
  for (const entry of configuredKeys) {
    const reqs = reqsByKey.get(entry.keyId) || []
    const hits = {}
    for (const r of parsedRecords) {
      let best = Infinity
      for (const req of reqs) {
        const d = Math.min(Math.abs(req.endMs - r.ms), Math.abs(req.startMs - r.ms))
        if (d < best) best = d
      }
      if (best <= toleranceMs) hits[r.source] = (hits[r.source] || 0) + 1
    }
    const ranked = Object.entries(hits).sort((a, b) => b[1] - a[1])
    const top = ranked[0] || null
    const second = ranked[1] || null
    const unambiguous = Boolean(top && (!second || top[1] >= second[1] * 3))
    const profile = unambiguous ? top[0].replace(/^browser:/i, "") : null
    let status = "unmapped"
    if (profile) {
      const prev = claimedProfiles.get(profile.toLowerCase())
      if (prev && prev !== entry.keyId) {
        status = "conflict"
      } else {
        claimedProfiles.set(profile.toLowerCase(), entry.keyId)
        suggested[entry.keyId] = profile
        status = "mapped"
      }
    } else if (ranked.length > 0) {
      status = "ambiguous"
    }
    mappings.push({
      key: entry.keyId,
      label: entry.label,
      active: entry.active,
      on: entry.on,
      requests200: reqs.length,
      hits,
      profile,
      status,
    })
  }
  return {
    mappings,
    suggestedAccountProfiles: suggested,
    complete: mappings.length > 0 && mappings.every((m) => m.status === "mapped"),
    unmappedKeys: mappings.filter((m) => m.status !== "mapped").map((m) => m.key),
  }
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
  const parts = [
    record?.recorded_at || "",
    record?.deadline || "",
    record?.judged_at || "",
    record?.verdict || "",
    record?.user_turns ?? "",
    record?.assistant_turns ?? "",
    record?.reason_code || "",
    record?.session_id || "",
  ]
  if (record?.account_source) parts.push(record.account_source)
  return parts.join("|")
}

function dedupeRecords(rows, source = "") {
  const map = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!object(row)) continue
    const record = sanitizeRecord(row)
    if (source) {
      if (record.account_source && canonicalProfileCompareKey(record.account_source) !== canonicalProfileCompareKey(source)) {
        throw new Error("quality record account source conflicts with report")
      }
      record.account_source = source
    }
    const key = qualityRecordKey(record)
    if (map.get(key)?.retracted && !row.retracted) continue
    map.set(key, record)
  }
  return [...map.values()]
}

function normalizeQualityPayload(payload) {
  if (Array.isArray(payload)) {
    const records = dedupeRecords(payload)
    return { summary: null, reasonCounts: [], recent: records, retractable: [], records }
  }
  if (!object(payload)) throw new Error("quality API returned invalid payload")
  const source = !payload.auth?.multiAccount && typeof payload.auth?.source === "string" ? payload.auth.source.trim() : ""
  const recent = dedupeRecords([
    ...(Array.isArray(payload.records) ? payload.records : []),
    ...(Array.isArray(payload.recent) ? payload.recent : []),
    ...(Array.isArray(payload.items) ? payload.items : []),
    ...(Array.isArray(payload.data) ? payload.data : []),
  ], source)
  const retractable = dedupeRecords(payload.retractable, source)
  return {
    summary: object(payload.summary) ? payload.summary : null,
    reasonCounts: Array.isArray(payload.reason_counts) ? payload.reason_counts : [],
    recent,
    retractable,
    records: dedupeRecords([...recent, ...retractable]),
  }
}

function finalizeResolvedAuth({
  token,
  source,
  browser = "",
  profile = "",
  browserUserAgent = "",
  exp = 0,
  iat = 0,
}, {
  userAgent = "",
  env = process.env,
  browserRoots = null,
  platform = process.platform,
  now = Date.now(),
} = {}) {
  if (!token) {
    throw new Error(
      "no Pirten auth_token found; sign in at https://free.pirten.com/quality, or set PIRTEN_AUTH_TOKEN / PIRTEN_AUTH_TOKEN_FILE",
    )
  }
  if (/[\r\n\0]/.test(token)) throw new Error("Pirten auth_token contains control characters")

  const claims = parseJwtClaims(token)
  const resolvedExp = claims.exp || exp
  const resolvedIat = claims.iat || iat
  const expiresAt = resolvedExp ? new Date(resolvedExp * 1000).toISOString() : null
  if (resolvedExp && resolvedExp * 1000 <= now) {
    throw new Error(`Pirten auth_token expired at ${expiresAt}; sign in again at https://free.pirten.com/quality`)
  }

  const resolvedUserAgent = String(
    userAgent
      || env.PIRTEN_USER_AGENT
      || browserUserAgent
      || detectBrowserUserAgent({ roots: browserRoots, platform, env })?.userAgent
      || buildBrowserUserAgent({ platform }),
  ).trim()
  return {
    token,
    source,
    browser: browser || null,
    profile: profile || null,
    userAgent: resolvedUserAgent,
    expiresAt,
    exp: resolvedExp,
    iat: resolvedIat,
  }
}

export function resolvePirtenAuthToken({
  authToken = "",
  authTokenFile = "",
  browserProfile = "",
  env = process.env,
  browserCreds = true,
  browserRoots = null,
  platform = process.platform,
  userAgent = "",
  now = Date.now(),
} = {}) {
  const explicit = String(authToken || env.PIRTEN_AUTH_TOKEN || "").trim()
  const tokenFilePath = String(authTokenFile || env.PIRTEN_AUTH_TOKEN_FILE || "").trim()
  const profileFilter = String(browserProfile || env.PIRTEN_BROWSER_PROFILE || "").trim()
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
      browserProfile: profileFilter,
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
  return finalizeResolvedAuth(
    { token, source, browser, profile, browserUserAgent, exp, iat },
    { userAgent, env, browserRoots, platform, now },
  )
}

export function resolveAllPirtenAuthTokens({
  authToken = "",
  authTokenFile = "",
  authTokenFiles = [],
  browserProfile = "",
  allAccounts = false,
  env = process.env,
  browserCreds = true,
  browserRoots = null,
  platform = process.platform,
  userAgent = "",
  now = Date.now(),
} = {}) {
  const files = [
    ...(Array.isArray(authTokenFiles) ? authTokenFiles : []),
    ...(authTokenFile ? [authTokenFile] : []),
  ].map((item) => String(item || "").trim()).filter(Boolean)
  const uniqueFiles = [...new Set(files)]
  if (uniqueFiles.length > 1) {
    const seen = new Set()
    const out = []
    for (const file of uniqueFiles) {
      let token = ""
      try {
        token = readFileSync(file, "utf8").trim()
      } catch (error) {
        throw new Error(`cannot read Pirten auth_token file ${file}: ${error?.message || error}`)
      }
      const auth = finalizeResolvedAuth(
        { token, source: `file:${file}` },
        { userAgent, env, browserRoots, platform, now },
      )
      if (seen.has(auth.token)) continue
      seen.add(auth.token)
      out.push(auth)
    }
    return out
  }
  const explicit = String(authToken || env.PIRTEN_AUTH_TOKEN || "").trim()
  const singleFile = uniqueFiles[0] || String(env.PIRTEN_AUTH_TOKEN_FILE || "").trim()
  if (explicit || singleFile || !allAccounts) {
    return [resolvePirtenAuthToken({
      authToken,
      authTokenFile: singleFile,
      browserProfile,
      env,
      browserCreds,
      browserRoots,
      platform,
      userAgent,
      now,
    })]
  }
  if (browserCreds === false || env.PIRTEN_NO_BROWSER_CREDS === "1") {
    throw new Error(
      "no Pirten auth_token found; sign in at https://free.pirten.com/quality, or pass multiple --auth-token-file paths",
    )
  }
  const profileFilter = String(browserProfile || env.PIRTEN_BROWSER_PROFILE || "").trim()
  const candidates = readAllBrowserAuthTokens({
    origin: DEFAULT_BROWSER_AUTH_ORIGIN,
    key: DEFAULT_BROWSER_AUTH_KEY,
    roots: browserRoots,
    platform,
    env,
    now,
    browserProfile: profileFilter,
  })
  if (!candidates.length) {
    throw new Error(
      profileFilter
        ? `no Pirten auth_token found in browser profile "${profileFilter}"; sign in at https://free.pirten.com/quality`
        : "no Pirten auth_token found; sign in at https://free.pirten.com/quality, or set PIRTEN_AUTH_TOKEN / PIRTEN_AUTH_TOKEN_FILE",
    )
  }
  const valid = candidates.filter((candidate) => !candidate.expired)
  const selected = valid.length ? valid : [candidates[0]]
  return selected.map((candidate) => finalizeResolvedAuth(
    {
      token: candidate.token,
      source: candidate.source,
      browser: candidate.browser,
      profile: candidate.profile,
      browserUserAgent: candidate.userAgent,
      exp: candidate.exp,
      iat: candidate.iat,
    },
    { userAgent, env, browserRoots, platform, now },
  ))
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
    "--globoff",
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
  args.push("--", url)
  const safeToken = String(token || "").replace(/[\r\n"\\]/g, "")
  const input = safeToken ? `header = "Authorization: Bearer ${safeToken}"\n` : ""
  return new Promise((resolvePromise) => {
    let settled = false
    const stdoutChunks = []
    const stderrChunks = []
    let timer = null
    const decodeChunks = (chunks) => (chunks.length ? Buffer.concat(chunks).toString("utf8") : "")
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
      const stderr = decodeChunks(stderrChunks)
      finish({
        status: null,
        httpStatus: 0,
        stdout: decodeChunks(stdoutChunks),
        stderr: `${stderr}\ncurl timeout after ${effectiveTimeoutMs}ms`.trim(),
        error: null,
        timedOut: true,
      })
    }, effectiveTimeoutMs)
    timer.unref?.()
    child.stdout?.on("data", (chunk) => { stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
    child.stderr?.on("data", (chunk) => { stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
    child.on("error", (error) => {
      const stderr = decodeChunks(stderrChunks)
      finish({
        status: null,
        httpStatus: 0,
        stdout: decodeChunks(stdoutChunks),
        stderr: `${stderr}\n${error.message}`.trim(),
        error,
        timedOut: false,
      })
    })
    child.on("close", (status) => {
      const raw = decodeChunks(stdoutChunks)
      const stderr = decodeChunks(stderrChunks)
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

function aggregateSummaries(reports) {
  const summaries = reports.map((item) => item.summary).filter(object)
  if (!summaries.length) return null
  if (summaries.length === 1) return summaries[0]
  const sum = (field) => summaries.reduce((acc, item) => acc + (Number(item[field]) || 0), 0)
  const passed = sum("passed")
  const judged = sum("judged")
  const failed = sum("failed")
  const in_progress = sum("in_progress")
  return {
    ...summaries[0],
    passed,
    judged,
    failed,
    in_progress,
    pass_rate_pct: judged > 0 ? Math.round((passed / judged) * 1000) / 10 : summaries[0].pass_rate_pct,
  }
}

async function fetchSingleAccountQuality(resolvedAuth, opts, request, proxy) {
  const errorDetail = (value) => {
    const text = String(value).trim()
    return (resolvedAuth.token ? text.replaceAll(resolvedAuth.token, "[redacted]") : text).slice(0, 300)
  }
  const baseUrl = String(opts.qualityApi || DEFAULT_QUALITY_API)
  const requestTimeoutMs = Math.max(1, Number(opts.requestTimeoutMs) || 30_000)
  const maxPages = Math.max(1, Math.min(50, Math.floor(Number(opts.maxPages) || 50)))
  const stopBeforeMs = Number.isFinite(Number(opts.stopBeforeMs)) ? Number(opts.stopBeforeMs) : null
  const recentRows = []
  const retractableRows = []
  let summary = null
  let reasonCounts = []
  let pages = 0
  let cursor = ""
  const seenCursors = new Set()
  let complete = false

  for (let page = 0; page < maxPages; page++) {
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
      const bodyText = String(result?.stdout || "")
      if (httpStatus === 403 && /cloudflare|attention required|just a moment|<!doctype html|<html/i.test(bodyText)) {
        throw new Error("Pirten quality API temporarily blocked by Cloudflare (HTTP 403); back off and retry later")
      }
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
    const primaryRows = []
    if (Array.isArray(data.recent)) { recentRows.push(...data.recent); primaryRows.push(...data.recent) }
    if (Array.isArray(data.records)) { recentRows.push(...data.records); primaryRows.push(...data.records) }
    if (Array.isArray(data.retractable)) retractableRows.push(...data.retractable)
    if (Array.isArray(data.items)) { recentRows.push(...data.items); primaryRows.push(...data.items) }
    if (Array.isArray(data.data)) { recentRows.push(...data.data); primaryRows.push(...data.data) }
    if (stopBeforeMs !== null && primaryRows.length > 0) {
      let newestMs = -Infinity
      let firstMs = null
      let lastMs = null
      let timestampCount = 0
      for (const row of primaryRows) {
        const ms = Date.parse(row?.recorded_at || "")
        if (Number.isFinite(ms)) {
          timestampCount++
          if (firstMs === null) firstMs = ms
          lastMs = ms
          if (ms > newestMs) newestMs = ms
        }
      }
      const descendingPassed = timestampCount >= 2 && firstMs >= lastMs && lastMs < stopBeforeMs
      if (timestampCount > 0 && (newestMs < stopBeforeMs || descendingPassed)) {
        complete = true
        break
      }
    }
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
  if (!complete && maxPages >= 50) throw new Error("quality API pagination exceeded 50 pages")

  const recent = dedupeRecords(recentRows, resolvedAuth.source)
  const retractable = dedupeRecords(retractableRows, resolvedAuth.source)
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

  const env = opts.env || process.env
  let proxy = String(opts.proxy ?? "").trim()
  if (!proxy && !opts.proxyResolved) {
    const proxyEnv = resolveProxyEnv({ env, platform: opts.platform || process.platform })
    proxy = proxyEnv.httpsProxy || proxyEnv.httpProxy || ""
  }

  const useMulti = !opts.resolvedAuth && (
    Boolean(opts.allAccounts)
    || (Array.isArray(opts.authTokenFiles) && opts.authTokenFiles.length > 1)
    || (Array.isArray(opts.resolvedAuths) && opts.resolvedAuths.length > 0)
  )
  if (!useMulti) {
    const resolvedAuth = opts.resolvedAuth || resolvePirtenAuthToken(opts)
    return fetchSingleAccountQuality(resolvedAuth, opts, request, proxy)
  }

  const authList = Array.isArray(opts.resolvedAuths) && opts.resolvedAuths.length
    ? opts.resolvedAuths
    : resolveAllPirtenAuthTokens(opts)
  const settled = await Promise.all(authList.map(async (accountAuth) => {
    try {
      const report = await fetchSingleAccountQuality(accountAuth, opts, request, proxy)
      return {
        ok: true,
        report,
        account: {
          source: accountAuth.source || "",
          browser: accountAuth.browser || null,
          profile: accountAuth.profile || null,
          expiresAt: accountAuth.expiresAt || null,
          summary: report.summary,
          recordsCount: report.records.length,
          pages: report.pages,
        },
      }
    } catch (error) {
      return {
        ok: false,
        error,
        account: {
          source: accountAuth.source || "",
          browser: accountAuth.browser || null,
          profile: accountAuth.profile || null,
          expiresAt: accountAuth.expiresAt || null,
          summary: null,
          recordsCount: 0,
          pages: 0,
          error: String(error?.message || error),
        },
      }
    }
  }))
  const succeeded = []
  const accounts = []
  const errors = []
  for (const item of settled) {
    accounts.push(item.account)
    if (item.ok) succeeded.push(item.report)
    else errors.push(item.error)
  }
  if (!succeeded.length) throw errors[0] || new Error("quality API request failed for all accounts")

  const recent = dedupeRecords(succeeded.flatMap((item) => item.recent))
  const retractable = dedupeRecords(succeeded.flatMap((item) => item.retractable))
  const records = dedupeRecords(succeeded.flatMap((item) => item.records))
  const reasonMap = new Map()
  for (const item of succeeded) {
    for (const row of Array.isArray(item.reasonCounts) ? item.reasonCounts : []) {
      const key = String(row?.code || row?.reason_code || row?.label || "")
      if (!key) continue
      const prev = reasonMap.get(key)
      if (!prev) reasonMap.set(key, { ...row })
      else prev.count = (Number(prev.count) || 0) + (Number(row?.count) || 0)
    }
  }
  return {
    summary: aggregateSummaries(succeeded),
    reasonCounts: [...reasonMap.values()],
    recent,
    retractable,
    records,
    accounts,
    pages: succeeded.reduce((sum, item) => sum + item.pages, 0),
    fetchedAt: new Date().toISOString(),
    auth: {
      source: accounts.map((a) => a.source).filter(Boolean).join(", "),
      browser: succeeded.length === 1 ? succeeded[0].auth.browser : null,
      profile: succeeded.length === 1 ? succeeded[0].auth.profile : null,
      expiresAt: succeeded.length === 1 ? succeeded[0].auth.expiresAt : null,
      multiAccount: true,
      accountCount: authList.length,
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
  assistantTurns = null,
  userTurns = null,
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
  if (matches.length > 1) {
    // High-concurrency disambiguation: when multiple records land within the same time window,
    // use exact (assistant_turns, user_turns) counts from the local rollout to uniquely identify ours.
    const wantAssistant = Number.isSafeInteger(assistantTurns) ? assistantTurns : null
    const wantUser = Number.isSafeInteger(userTurns) ? userTurns : null
    if (wantAssistant !== null || wantUser !== null) {
      const narrowed = matches.filter(({ record }) => {
        const recAssistant = record?.assistant_turns != null && record.assistant_turns !== "" ? Number(record.assistant_turns) : null
        const recUser = record?.user_turns != null && record.user_turns !== "" ? Number(record.user_turns) : null
        if (wantAssistant !== null && Number.isFinite(recAssistant) && recAssistant !== wantAssistant) return false
        if (wantUser !== null && Number.isFinite(recUser) && recUser !== wantUser) return false
        return (wantAssistant !== null && Number.isFinite(recAssistant)) || (wantUser !== null && Number.isFinite(recUser))
      })
      if (narrowed.length === 1) {
        return {
          status: "matched",
          record: narrowed[0].record,
          deltaMs: narrowed[0].deltaMs,
          disambiguatedByTurns: true,
          candidates: matches,
        }
      }
    }
    return { status: "ambiguous", record: null, deltaMs: null, candidates: matches }
  }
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
    ...(record.account_source ? { accountSource: record.account_source } : {}),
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
  assistantTurns = null,
  userTurns = null,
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
  let resolvedAuths = Array.isArray(fetchOptions.resolvedAuths) && fetchOptions.resolvedAuths.length
    ? fetchOptions.resolvedAuths
    : null
  const useMulti = !resolvedAuth && (
    Boolean(fetchOptions.allAccounts)
    || (Array.isArray(fetchOptions.authTokenFiles) && fetchOptions.authTokenFiles.length > 1)
    || Boolean(resolvedAuths)
  )
  let cachedProxy = null
  const loadReport = async () => {
    if (fetchReport) return await fetchReport()
    if (fetchOptions.qualityFile) return await fetchPirtenQuality(fetchOptions, request)
    if (useMulti) {
      if (!resolvedAuths) resolvedAuths = resolveAllPirtenAuthTokens({ ...fetchOptions, now: now() })
    } else if (!resolvedAuth) {
      resolvedAuth = resolvePirtenAuthToken({ ...fetchOptions, now: now() })
    }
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
    const stopBeforeMs = fetchOptions.stopBeforeMs !== undefined
      ? fetchOptions.stopBeforeMs
      : finishedMs - Math.max(60_000, (Number(toleranceMs) || 0) * 10)
    return await fetchPirtenQuality(
      {
        ...fetchOptions,
        stopBeforeMs,
        ...(useMulti ? { resolvedAuths } : { resolvedAuth }),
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
      const match = matchRemoteQualityRecord(reportRecords(report), {
        finishedAt: finishedMs,
        toleranceMs,
        assistantTurns,
        userTurns,
      })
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

function sessionThreadMeta(rows) {
  let threadSource = ""
  let parentSessionId = ""
  for (const row of rows) {
    if (row.type !== "session_meta" || !object(row.payload)) continue
    const payload = row.payload
    const subagent = object(payload.source) && object(payload.source.subagent) ? payload.source.subagent : null
    const spawn = subagent && object(subagent.thread_spawn) ? subagent.thread_spawn : null
    const parent = String(
      spawn?.parent_thread_id
      || payload.parent_thread_id
      || (payload.session_id && payload.id && payload.session_id !== payload.id ? payload.session_id : "")
      || "",
    ).trim()
    if (!parentSessionId && parent) parentSessionId = parent
    if (!threadSource && payload.thread_source) threadSource = String(payload.thread_source).trim()
    if (subagent || payload.thread_source === "subagent") threadSource = "subagent"
  }
  return { threadSource: threadSource || "user", parentSessionId }
}

function countAtOrBefore(sorted, time) {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (sorted[mid] <= time) low = mid + 1
    else high = mid
  }
  return low
}

function countBefore(sorted, time) {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (sorted[mid] < time) low = mid + 1
    else high = mid
  }
  return low
}

function turnTimeline(rows, turns) {
  const userTimes = []
  const assistantTimes = []
  for (const row of rows) {
    const time = Date.parse(row.timestamp || "")
    if (!Number.isFinite(time)) continue
    const payload = row.payload
    if (row.type === "response_item" && object(payload) && payload.type === "message" && payload.role === "user"
        && isRealUser(contentText(payload.content))) {
      userTimes.push(time)
    }
    if (turns.has(row)) assistantTimes.push(time)
  }
  userTimes.sort((a, b) => a - b)
  assistantTimes.sort((a, b) => a - b)
  return { userTimes, assistantTimes }
}

function historyCountsAt(timeline, time, kind) {
  const userTurns = countAtOrBefore(timeline.userTimes, time)
  const assistantTurns = kind === "assistant_message"
    ? countAtOrBefore(timeline.assistantTimes, time)
    : Math.max(0, countBefore(timeline.assistantTimes, time) - 1)
  return { userTurns, assistantTurns }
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
    try {
      if (statSync(file).mtimeMs < start) continue
    } catch {
      continue
    }
    const rows = parseJsonLines(file)
    const sessionId = sessionIdFor(rows, file)
    if (!sessionId) continue
    const meta = sessionThreadMeta(rows)
    let model = ""
    let userTurns = 0
    let calls = 0
    const responses = new Set()
    const primaryEvents = []
    const assistantEvents = []
    for (const row of rows) {
      const { type, payload, timestamp } = row
      const event = rolloutEventType(row)
      const time = Date.parse(timestamp)
      if (type === "response_item" && object(payload) && payload.type === "message" && payload.role === "user" && isRealUser(contentText(payload.content))) {
        userTurns++
      }
      if (type === "session_meta" || type === "turn_context" || event === "token_usage_record") {
        model = payload?.model || model
      }
      if (!record && event === "token_usage_record") {
        const id = payload?.response_id
        if (!id || !responses.has(id)) calls++
        if (id) responses.add(id)
      }
      if (!Number.isFinite(time) || time < start || time >= end) continue
      const primary = event === "task_complete" || event === "turn_aborted" || event === "token_usage_record"
      const assistantMessage = type === "response_item" && object(payload)
        && payload.type === "message" && payload.role === "assistant" && Boolean(contentText(payload.content))
      if (!primary && !assistantMessage) continue
      if (model && !isPirtenModelRef(model)) continue
      if (primary) primaryEvents.push({ event, timestamp, time, kind: "primary", userTurns, calls })
      else assistantEvents.push({ event: "assistant_message", timestamp, time, kind: "assistant_message", row, userTurns, calls })
    }
    if (!primaryEvents.length && !assistantEvents.length) continue
    if (!record) {
      const turns = assistantTurnRows(rows)
      const first = primaryEvents[0] || assistantEvents.find((item) => turns.has(item.row))
      if (!first) continue
      const countsMatch = (opts.userTurns == null || first.userTurns === opts.userTurns)
        && (opts.assistantTurns == null || turns.size === opts.assistantTurns || first.calls === opts.assistantTurns)
      const previous = bySession.get(sessionId)
      if (!previous?.countsMatch || countsMatch) {
        bySession.set(sessionId, {
          sessionId, file, event: first.event, timestamp: first.timestamp,
          threadSource: meta.threadSource, parentSessionId: meta.parentSessionId,
          userTurns: first.userTurns, assistantTurns: turns.size, calls: first.calls, countsMatch,
        })
      }
      continue
    }
    const turns = assistantTurnRows(rows)
    const timeline = turnTimeline(rows, turns)
    const validAssistantEvents = assistantEvents.filter((item) => turns.has(item.row))
    const pickBest = (items) => items.reduce((best, item) => {
      const deltaMs = Math.abs(item.time - recordedMs)
      if (!best || deltaMs < best.deltaMs) return { ...item, deltaMs, offsetMs: item.time - recordedMs }
      return best
    }, null)
    const best = pickBest(primaryEvents) || pickBest(validAssistantEvents)
    if (!best) continue
    const history = historyCountsAt(timeline, best.time, best.kind)
    const wantUsers = Number.isInteger(record.userTurns) ? record.userTurns : null
    const wantAssistants = Number.isInteger(record.assistantTurns) ? record.assistantTurns : null
    const userMatch = wantUsers === null || history.userTurns === wantUsers
    const assistantMatch = wantAssistants === null || history.assistantTurns === wantAssistants
    const matchScore = (assistantMatch ? 2 : 0) + (userMatch ? 1 : 0)
    const previous = bySession.get(sessionId)
    if (!previous || best.deltaMs < previous.deltaMs) {
      bySession.set(sessionId, {
        sessionId, file, event: best.event, timestamp: best.timestamp,
        deltaMs: best.deltaMs, offsetMs: best.offsetMs,
        threadSource: meta.threadSource, parentSessionId: meta.parentSessionId,
        userTurns: history.userTurns, assistantTurns: history.assistantTurns,
        requestUserTurns: history.userTurns, historyAssistantTurns: history.assistantTurns,
        finalUserTurns: userTurns, finalAssistantTurns: turns.size,
        userMatch, assistantMatch, matchScore,
      })
    }
  }
  return [...bySession.values()].sort((a, b) => {
    if (record) {
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore
      return a.deltaMs - b.deltaMs
    }
    return Number(b.countsMatch) - Number(a.countsMatch)
  })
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
  let candidates = records.length > 1 ? [] : sessionCandidates(codexHome, records[0], opts)
  if (records.length === 1 && candidates.length > 1) {
    const topScore = Math.max(...candidates.map((item) => item.matchScore ?? 0))
    if (topScore > 0) {
      const narrowed = candidates.filter((item) => (item.matchScore ?? 0) === topScore)
      if (narrowed.length < candidates.length) candidates = narrowed
    }
  }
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
    authTokenFiles: [],
    browserProfile: "",
    key: "",
    pluginOptionsFile: "",
    mapAccounts: false,
    days: 14,
    allAccounts: false,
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
    else if (arg === "--auth-token-file" || arg === "--token-file") {
      const file = resolve(next())
      opts.authTokenFiles.push(file)
      opts.authTokenFile = opts.authTokenFiles[0]
    }
    else if (arg === "--browser-profile") opts.browserProfile = next().trim()
    else if (arg === "--key") opts.key = next().trim()
    else if (arg === "--plugin-options-file") opts.pluginOptionsFile = resolve(next())
    else if (arg === "--map-accounts") opts.mapAccounts = true
    else if (arg === "--days") opts.days = turnCount(next(), arg)
    else if (arg === "--all-accounts") opts.allAccounts = true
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
  --auth-token-file <path> Read Pirten auth_token from a file (repeatable for multi-account)
  --browser-profile <name> Select a specific browser profile (e.g. "Profile 1" or "Chrome/Profile 1")
  --key <suffix>           Resolve browser profile from accountProfiles for this key suffix (e.g. 182b);
                           with --auth-token-file / PIRTEN_AUTH_TOKEN or --quality-file, missing mapping is allowed
  --plugin-options-file <p> Read accountProfiles from a plugin options JSON or Magpie plugins.json
  --map-accounts           Correlate Magpie pirten-longrun keys with logged-in browser profiles
  --days <n>               With --map-accounts, usage lookback days (default: 14)
  --all-accounts           Query and aggregate all logged-in browser profiles (or multiple token files)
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
  if (Array.isArray(report.accounts) && report.accounts.length > 1) {
    for (const acc of report.accounts) {
      if (acc.error) {
        lines.push(`  [${acc.source || "unknown"}] ERROR: ${acc.error}`)
      } else {
        const s = acc.summary
        const stats = s
          ? `通过率 ${s.pass_rate_pct ?? "?"}% · 通过 ${s.passed ?? 0}/${s.judged ?? 0} · 失败 ${s.failed ?? 0} · 进行中 ${s.in_progress ?? 0}`
          : `记录 ${acc.recordsCount}`
        lines.push(`  [${acc.source || "unknown"}] ${stats} · expires=${acc.expiresAt || "unknown"}`)
      }
    }
  }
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
    const accountTag = record.account_source ? ` [${record.account_source}]` : ""
    lines.push(
      `- ${String(record.verdict || "unknown").toUpperCase()}${accountTag} 用户${record.user_turns ?? "?"}轮/助手${record.assistant_turns ?? "?"}轮` +
      ` 记录=${record.recorded_at || "?"} 判定=${record.judged_at || "?"} 原因=${reason}` +
      (record.adoption ? ` 状态=${record.adoption}` : ""),
    )
  }
  return lines.join("\n") + "\n"
}

export async function runCli(argv = process.argv.slice(2), {
  stdout = (text) => process.stdout.write(text),
  env = process.env,
} = {}) {
  const opts = parseCliArgs(argv)
  if (opts.help) {
    printHelp()
    return { exitCode: 0 }
  }
  let browserProfile = opts.browserProfile
  const hasExplicitCredential = Boolean(
    opts.qualityFile
    || opts.authTokenFile
    || (opts.authTokenFiles && opts.authTokenFiles.length)
    || env.PIRTEN_AUTH_TOKEN
    || env.PIRTEN_AUTH_TOKEN_FILE,
  )
  if (opts.key) {
    try {
      const resolved = resolveProfileForKey(opts.key, {
        pluginOptionsFile: opts.pluginOptionsFile,
        env,
      })
      browserProfile = resolved.profile
    } catch (error) {
      if (!hasExplicitCredential || !/has no mapped browser profile/.test(String(error?.message || ""))) {
        throw error
      }
    }
  } else if (opts.session && !browserProfile && !opts.allAccounts && !opts.authTokenFile
    && !(opts.authTokenFiles && opts.authTokenFiles.length) && !env.PIRTEN_AUTH_TOKEN
    && !env.PIRTEN_AUTH_TOKEN_FILE) {
    const sessionBound = resolveSessionProfileBinding(opts.session, {
      pluginOptionsFile: opts.pluginOptionsFile,
      env,
    })
    if (sessionBound.status === "mapped") browserProfile = sessionBound.profile
    else if (sessionBound.status === "unmapped" || sessionBound.status === "ambiguous") {
      throw new Error(
        `session ${opts.session} has an account owner but no unique fresh browser profile binding ` +
        `(${sessionBound.status}: ${sessionBound.reason || "unknown"})`,
      )
    }
  }
  const requestOptions = {
    qualityApi: opts.api,
    qualityFile: opts.qualityFile,
    authTokenFile: opts.authTokenFile,
    authTokenFiles: opts.authTokenFiles,
    browserProfile,
    allAccounts: opts.allAccounts,
    browserCreds: opts.browserCreds,
    userAgent: opts.userAgent,
    proxy: opts.proxy,
    env,
  }
  if (opts.mapAccounts) {
    const accRes = runMagpieSync(["accounts", "pirten-longrun", "--json"])
    const accounts = accRes.status === 0 && accRes.stdout ? JSON.parse(accRes.stdout) : []
    const usageRes = runMagpieSync(["usage", "--provider", "pirten-longrun", "--csv", "--days", String(opts.days || 14)])
    const usageCsv = usageRes.status === 0 ? String(usageRes.stdout || "") : ""
    const report = await fetchPirtenQuality({ ...requestOptions, allAccounts: true })
    const correlation = correlateAccountsFromUsage({
      accounts,
      usageCsv,
      records: report.records,
    })
    const configured = loadAccountProfilesOption({ pluginOptionsFile: opts.pluginOptionsFile, env })
    const payload = {
      ...correlation,
      configuredAccountProfiles: configured,
      browserAccounts: report.accounts || [],
    }
    if (opts.json) {
      stdout(JSON.stringify(payload, null, 2) + "\n")
    } else {
      stdout(`[pirten-quality] --map-accounts configuredKeys=${correlation.mappings.length} browserProfiles=${(report.accounts || []).length} complete=${correlation.complete}\n`)
      for (const item of correlation.mappings) {
        const acc = (report.accounts || []).find((a) => a.source === `browser:${item.profile}`)
        const rate = acc?.summary ? ` 通过率=${acc.summary.pass_rate_pct ?? "?"}% (${acc.summary.passed ?? 0}/${acc.summary.judged ?? 0})` : ""
        stdout(`- ${item.label} -> ${item.profile || "(未映射)"} [${item.status}] req200=${item.requests200}${rate}\n`)
      }
      if (Object.keys(correlation.suggestedAccountProfiles).length) {
        stdout(`\n建议配置 accountProfiles:\n${JSON.stringify({ strictAccountBinding: true, accountProfiles: correlation.suggestedAccountProfiles }, null, 2)}\n`)
      }
      if (correlation.unmappedKeys.length) {
        stdout(`\n未映射到 Profile 的 key: ${correlation.unmappedKeys.join(", ")}（请先在独立 Chrome Profile 登录 https://free.pirten.com/quality）\n`)
      }
    }
    return { exitCode: correlation.complete ? 0 : 1, result: payload }
  }
  const codexHome = resolve(opts.codexHome || env.CODEX_HOME || `${homedir()}/.codex`)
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
        const subagent = hit.threadSource === "subagent"
          ? ` 子代理${hit.parentSessionId ? `(主会话=${hit.parentSessionId})` : ""}`
          : ""
        if (!result.records.length) {
          detail = `仅本地候选 用户${hit.userTurns}轮 助手${hit.assistantTurns}轮 调用${hit.calls}次`
        } else {
          const direction = hit.offsetMs < 0 ? "早于" : "晚于"
          detail = hit.offsetMs === 0 ? "与录制同时" : `${direction}录制${hit.deltaMs}ms`
          detail += ` 用户${hit.requestUserTurns ?? hit.userTurns}轮/历史助手${hit.historyAssistantTurns ?? hit.assistantTurns}轮`
        }
        stdout(`- ${hit.sessionId} ${hit.event}=${hit.timestamp} ${detail}${subagent} ${hit.file}\n`)
      }
    }
    return { exitCode: result.status === "matched" ? 0 : 1, result }
  }
  if (opts.session) {
    const files = findCodexSessionFiles(codexHome, opts.session)
    if (files.length !== 1) {
      throw new Error(files.length ? `multiple rollouts found for session ${opts.session}` : `rollout not found for session ${opts.session}`)
    }
    const metrics = inspectSessionRows(parseJsonLines(files[0]))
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
        (record?.accountSource ? ` account=${record.accountSource}` : "") +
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
