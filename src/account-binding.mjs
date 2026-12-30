import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"

import { detectBrowserUserAgent, readAllBrowserAuthTokens } from "./browser-local-storage.mjs"
import { normalizeAccountKeyId, normalizeAccountProfiles, normalizeBrowserProfileName } from "./options.mjs"
import { resolveProxyEnv } from "./proxy.mjs"

export const QUALITY_API_URL = "https://free.pirten.com/contribute/quality"
export const OFFICIAL_BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

const BINDINGS_FILE = "account-bindings.json"
const HTTP_STATUS_MARKER = "\n__PIRTEN_BIND_HTTP__"

const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))
const nonempty = (value) => typeof value === "string" && value.trim().length > 0

function canonicalProfile(profile) {
  return String(profile || "").trim().replace(/^browser:/i, "").trim().toLowerCase()
}

function validateBindingsFile(raw) {
  if (!isObject(raw) || raw.version !== 1 || !isObject(raw.bindings)) return { version: 1, bindings: {} }
  const clean = {}
  const usedProfiles = new Set()
  const usedUsers = new Set()
  for (const [rawKey, row] of Object.entries(raw.bindings)) {
    if (!isObject(row)) continue
    let keyId
    let profile
    try {
      keyId = normalizeAccountKeyId(rawKey, "accountBindings")
      profile = normalizeBrowserProfileName(row.profile, "accountBindings")
    } catch {
      continue
    }
    const pKey = canonicalProfile(profile)
    const userId = nonempty(row.userId) ? row.userId.trim() : ""
    if (usedProfiles.has(pKey)) continue
    if (userId && usedUsers.has(userId)) continue
    usedProfiles.add(pKey)
    if (userId) usedUsers.add(userId)
    clean[keyId] = {
      profile,
      ...(userId ? { userId } : {}),
      method: nonempty(row.method) ? row.method.trim().slice(0, 32) : "auto",
      hits: Number.isSafeInteger(row.hits) && row.hits >= 0 ? row.hits : 0,
      updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
    }
  }
  return { version: 1, bindings: clean }
}

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("Pirten binding state directory must be a real directory")
  }
  if (typeof process.getuid === "function" && info.uid === process.getuid() && (info.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700)
  }
}

function atomicWriteJson(file, payload) {
  ensurePrivateDir(dirname(file))
  try {
    const info = lstatSync(file)
    if (info.isSymbolicLink() || !info.isFile()) return false
  } catch (error) {
    if (error.code !== "ENOENT") return false
  }
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  let fd
  try {
    fd = openSync(temp, "wx", 0o600)
    writeFileSync(fd, JSON.stringify(payload, null, 2), "utf8")
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, file)
    return true
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
    try { if (existsSync(temp)) unlinkSync(temp) } catch {}
  }
}

export function createBindingCache({ stateDir, persist = true } = {}) {
  const dir = nonempty(stateDir) ? resolve(stateDir) : ""
  const file = dir ? join(dir, BINDINGS_FILE) : ""
  const canPersist = Boolean(persist && file)
  let state = { version: 1, bindings: {} }

  if (file && existsSync(file)) {
    try {
      const info = lstatSync(file)
      if (!info.isSymbolicLink() && info.isFile()) {
        state = validateBindingsFile(JSON.parse(readFileSync(file, "utf8")))
      }
    } catch {
      state = { version: 1, bindings: {} }
    }
  }

  return {
    file,
    getProfiles() {
      const out = {}
      for (const [keyId, row] of Object.entries(state.bindings)) {
        out[keyId] = row.profile
      }
      return out
    },
    getEntries() {
      return { ...state.bindings }
    },
    merge(profiles = {}, metaByKey = {}) {
      if (!isObject(profiles)) return false
      let normalized
      try {
        normalized = normalizeAccountProfiles(profiles, "autoAccountProfiles")
      } catch {
        return false
      }
      const next = { ...state.bindings }
      const usedProfiles = new Map()
      const usedUsers = new Map()
      for (const [k, row] of Object.entries(next)) {
        usedProfiles.set(canonicalProfile(row.profile), k)
        if (row.userId) usedUsers.set(row.userId, k)
      }
      let changed = false
      const now = Date.now()
      for (const [keyId, profile] of Object.entries(normalized)) {
        const pKey = canonicalProfile(profile)
        const meta = isObject(metaByKey[keyId]) ? metaByKey[keyId] : {}
        const userId = nonempty(meta.userId) ? meta.userId.trim() : ""
        const ownerOfProfile = usedProfiles.get(pKey)
        if (ownerOfProfile && ownerOfProfile !== keyId) continue
        if (userId) {
          const ownerOfUser = usedUsers.get(userId)
          if (ownerOfUser && ownerOfUser !== keyId) continue
        }
        const prev = next[keyId]
        if (prev && canonicalProfile(prev.profile) === pKey && (!userId || prev.userId === userId)) continue
        next[keyId] = {
          profile,
          ...(userId ? { userId } : {}),
          method: nonempty(meta.method) ? meta.method.trim().slice(0, 32) : "usage_correlation",
          hits: Number.isSafeInteger(meta.hits) && meta.hits >= 0 ? meta.hits : 0,
          updatedAt: now,
        }
        usedProfiles.set(pKey, keyId)
        if (userId) usedUsers.set(userId, keyId)
        changed = true
      }
      if (!changed) return false
      state = { version: 1, bindings: next }
      if (canPersist) atomicWriteJson(file, state)
      return true
    },
  }
}

export function mergeEffectiveProfiles(autoProfiles = {}, manualProfiles = {}) {
  const out = {}
  const manualUsed = new Set()
  for (const [keyId, profile] of Object.entries(manualProfiles || {})) {
    out[keyId] = profile
    manualUsed.add(canonicalProfile(profile))
  }
  for (const [keyId, profile] of Object.entries(autoProfiles || {})) {
    if (Object.hasOwn(out, keyId)) continue
    if (manualUsed.has(canonicalProfile(profile))) continue
    out[keyId] = profile
  }
  return out
}

export function parseUsageRequestsByKey(usageCsv) {
  const lines = String(usageCsv || "").split(/\r?\n/)
  const header = lines[0] ? lines[0].split(",") : []
  const iTime = header.indexOf("time")
  const iDur = header.indexOf("duration_ms")
  const iStatus = header.indexOf("status")
  const iProv = header.indexOf("provider")
  const iAcc = header.indexOf("provider_account")
  const reqsByKey = new Map()
  if (iTime < 0 || iAcc < 0) return reqsByKey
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
  return reqsByKey
}

export function correlateUsageWithProfileRecords({
  reqsByKey,
  profileRecords = [],
  toleranceMs = 5_000,
} = {}) {
  const profiles = {}
  const metaByKey = {}
  const claimedProfiles = new Map()
  const claimedUsers = new Map()

  for (const [keyId, reqs] of reqsByKey.entries()) {
    if (!reqs.length) continue
    const scored = []
    for (const entry of profileRecords) {
      let hits = 0
      for (const ms of entry.timestamps) {
        let best = Infinity
        for (const req of reqs) {
          const d = Math.min(Math.abs(req.endMs - ms), Math.abs(req.startMs - ms))
          if (d < best) best = d
        }
        if (best <= toleranceMs) hits++
      }
      if (hits > 0) scored.push({ ...entry, hits })
    }
    scored.sort((a, b) => b.hits - a.hits)
    const top = scored[0] || null
    const second = scored[1] || null
    const unambiguous = Boolean(top && (!second || top.hits >= second.hits * 3))
    if (!unambiguous) continue
    const pKey = canonicalProfile(top.profile)
    const prevProfileOwner = claimedProfiles.get(pKey)
    if (prevProfileOwner && prevProfileOwner !== keyId) {
      delete profiles[prevProfileOwner]
      delete metaByKey[prevProfileOwner]
      claimedProfiles.set(pKey, "__conflict__")
      continue
    }
    if (prevProfileOwner === "__conflict__") continue
    if (top.userId) {
      const prevUserOwner = claimedUsers.get(top.userId)
      if (prevUserOwner && prevUserOwner !== keyId) {
        delete profiles[prevUserOwner]
        delete metaByKey[prevUserOwner]
        claimedUsers.set(top.userId, "__conflict__")
        continue
      }
      if (prevUserOwner === "__conflict__") continue
      claimedUsers.set(top.userId, keyId)
    }
    claimedProfiles.set(pKey, keyId)
    profiles[keyId] = top.profile
    metaByKey[keyId] = {
      userId: top.userId || "",
      hits: top.hits,
      method: "usage_correlation",
    }
  }
  return { profiles, metaByKey }
}

function runProcessAsync(cmd, args, { env = process.env, timeoutMs = 15_000, input = "" } = {}) {
  return new Promise((resolvePromise) => {
    let settled = false
    const chunks = []
    let timer = null
    const finish = (status, stdout) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolvePromise({ status, stdout })
    }
    let child
    try {
      child = spawn(cmd, args, {
        env,
        stdio: [input ? "pipe" : "ignore", "pipe", "ignore"],
        windowsHide: true,
      })
    } catch {
      finish(1, "")
      return
    }
    timer = setTimeout(() => {
      try { child.kill("SIGTERM") } catch {}
      finish(124, "")
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on("data", (chunk) => chunks.push(chunk))
    child.on("error", () => finish(1, ""))
    child.on("close", (code) => {
      const stdout = chunks.length ? Buffer.concat(chunks).toString("utf8") : ""
      finish(code ?? 1, stdout)
    })
    if (input && child.stdin) {
      child.stdin.on("error", () => {})
      child.stdin.end(input)
    }
  })
}

async function runMagpieUsageCsv({ env = process.env, timeoutMs = 10_000, days = 14 } = {}) {
  const bin = env.MAGPIE_BIN || "magpie"
  const args = ["usage", "--provider", "pirten-longrun", "--csv", "--days", String(days)]
  const res = process.platform === "win32" && !/[\\/]|(\.exe)$/i.test(bin)
    ? await runProcessAsync(env.ComSpec || "cmd.exe", ["/d", "/s", "/c", bin, ...args], { env, timeoutMs })
    : await runProcessAsync(bin, args, { env, timeoutMs })
  return res.status === 0 ? String(res.stdout || "") : ""
}

async function fetchQualityTimestampsWithCurl(auth, {
  env = process.env,
  platform = process.platform,
  proxy = "",
  timeoutSec = 10,
  maxPages = 2,
} = {}) {
  const ua = nonempty(auth.userAgent)
    ? auth.userAgent
    : detectBrowserUserAgent({ env, platform })?.userAgent || OFFICIAL_BROWSER_UA
  const safeToken = String(auth.token || "").replace(/[\r\n"\\]/g, "")
  if (!safeToken) return []
  const timestamps = []
  const seen = new Set()
  for (let page = 1; page <= maxPages; page++) {
    const url = `${QUALITY_API_URL}?page=${page}&limit=100`
    const args = [
      "-q",
      "-sS",
      "--globoff",
      "--max-time", String(timeoutSec),
      "-A", ua,
      "-w", `${HTTP_STATUS_MARKER}%{http_code}`,
      "-H", "Accept: application/json",
      "-H", "X-Lang: zh",
      "-H", "Origin: https://free.pirten.com",
      "-H", "Referer: https://free.pirten.com/quality",
      "-H", "Sec-Fetch-Site: same-origin",
      "-H", "Sec-Fetch-Mode: cors",
      "-H", "Sec-Fetch-Dest: empty",
      "--config", "-",
    ]
    if (proxy) args.push("--proxy", proxy)
    args.push("--", url)
    const res = await runProcessAsync("curl", args, {
      env,
      timeoutMs: (timeoutSec + 3) * 1000,
      input: `header = "Authorization: Bearer ${safeToken}"\n`,
    })
    if (res.status !== 0 || !res.stdout) break
    const idx = res.stdout.lastIndexOf(HTTP_STATUS_MARKER)
    const body = idx >= 0 ? res.stdout.slice(0, idx) : res.stdout
    const status = idx >= 0 ? Number(res.stdout.slice(idx + HTTP_STATUS_MARKER.length).trim()) : 0
    if (status !== 200) break
    let parsed
    try { parsed = JSON.parse(body) } catch { break }
    const rows = [
      ...(Array.isArray(parsed?.records) ? parsed.records : []),
      ...(Array.isArray(parsed?.recent) ? parsed.recent : []),
      ...(Array.isArray(parsed?.retractable) ? parsed.retractable : []),
      ...(Array.isArray(parsed?.items) ? parsed.items : []),
      ...(Array.isArray(parsed?.data) ? parsed.data : []),
    ]
    if (!rows.length) break
    let added = 0
    for (const row of rows) {
      const ms = Date.parse(row?.recorded_at || "")
      if (!Number.isFinite(ms)) continue
      const key = `${row?.id || ""}|${ms}`
      if (seen.has(key)) continue
      seen.add(key)
      timestamps.push(ms)
      added++
    }
    if (rows.length < 100 || added === 0) break
  }
  return timestamps
}

export async function discoverAccountBindings({
  targetKeySuffix = "",
  env = process.env,
  browserRoots = null,
  platform = process.platform,
  now = Date.now(),
  timeoutSec = 10,
  maxPages = 2,
} = {}) {
  const usageCsv = await runMagpieUsageCsv({ env })
  const reqsByKey = parseUsageRequestsByKey(usageCsv)
  const targetSuffix = String(targetKeySuffix || "").trim().toLowerCase()
  // Fast exit with zero outbound calls when local usage has no history for the requesting key
  // (e.g. brand-new keys or isolated unit test fixtures).
  if (!reqsByKey.size || (targetSuffix && !reqsByKey.has(targetSuffix))) {
    return { profiles: {}, metaByKey: {}, reason: "no_usage_history" }
  }
  const candidates = readAllBrowserAuthTokens({ roots: browserRoots, platform, env, now })
    .filter((item) => !item.expired && nonempty(item.token))
  if (!candidates.length) {
    return { profiles: {}, metaByKey: {}, reason: "no_browser_profiles" }
  }
  // Deduplicate by browser/profile and reject duplicate web user_id across profiles.
  const userCounts = new Map()
  for (const c of candidates) {
    const uid = nonempty(c.userId) ? c.userId.trim() : ""
    if (uid) userCounts.set(uid, (userCounts.get(uid) || 0) + 1)
  }
  const proxyCfg = resolveProxyEnv({ env, platform })
  const proxy = proxyCfg.httpsProxy || proxyCfg.httpProxy || proxyCfg.allProxy || ""
  const uniqueCandidates = candidates.filter((auth) => {
    const uid = nonempty(auth.userId) ? auth.userId.trim() : ""
    return !(uid && userCounts.get(uid) > 1)
  })
  const fetched = await Promise.all(uniqueCandidates.map(async (auth) => {
    const uid = nonempty(auth.userId) ? auth.userId.trim() : ""
    const profileName = `${auth.browser}/${auth.profile}`
    const timestamps = await fetchQualityTimestampsWithCurl(auth, { env, platform, proxy, timeoutSec, maxPages })
    return timestamps.length ? { profile: profileName, userId: uid, timestamps } : null
  }))
  const profileRecords = fetched.filter(Boolean)
  if (!profileRecords.length) {
    return { profiles: {}, metaByKey: {}, reason: "no_quality_records" }
  }
  const { profiles, metaByKey } = correlateUsageWithProfileRecords({ reqsByKey, profileRecords })
  return {
    profiles,
    metaByKey,
    reason: Object.keys(profiles).length ? "ok" : "unmatched",
  }
}
