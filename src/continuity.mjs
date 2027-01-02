import { createHash, randomUUID } from "node:crypto"
import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"

export const CALL_LIMIT_RE = /(?:本|当前|单个)?会话(?:的)?累计调用(?:次数)?已(?:达到?|超过)\s*\d+\s*次(?:上限|限制)|本会话累计调用已达\s*\d+\s*次上限/i
export const TURN_LIMIT_RE = /(?:当前|本)?会话已达\s*\d+\s*轮\s*(?:上限|限制)|当前会话已达\s*\d+\s*轮上限/i
export const CONTEXT_LIMIT_RE = /(?:当前会话)?上下文(?:已)?(?:接近|达到|超过|逼近)\s*\d+\s*[kK]\s*(?:tokens?\s*)?上限|context.{0,24}(?:approaching|reached|exceeded).{0,24}(?:limit|cap)/i
export const VAULT_INVALID_RE = /invalid_vault_reference|历史上下文引用无效/i
export const COMPACTION_UNSUPPORTED_RE = /本站不支持上下文压缩|不支持上下文压缩|context\s+compaction.{0,32}(?:not\s+supported|unsupported)|compaction.{0,16}(?:not\s+supported|unsupported)/i
export const REASONING_INCOMPLETE_RE = /incomplete reasoning settings|encrypted reasoning data needed|reasoning settings are unsupported/i
export const SENSITIVE_BLOCKED_RE = /检测到(?:请求)?(?:包含)?疑似(?:含(?:有)?)?(?:真实)?(?:密钥|私钥|凭据|登录凭据)|(?:本|当前|该)会话(?:已)?(?:检测到|因).{0,24}疑似(?:含(?:有)?)?(?:真实)?(?:密钥|私钥|凭据|登录凭据)|疑似(?:含(?:有)?)?(?:真实)?(?:密钥|私钥|凭据|登录凭据).{0,28}(?:已拦截|未转发|后续请求已(?:自动)?(?:中止|停止|拦截|拒绝)|(?:本|当前|该)会话已(?:停止|中止|冻结|终止))|疑似(?:含(?:有)?)?真实(?:密钥|凭据|私钥)|当前请求包含接口认证头代码|接口认证头代码|认证头代码|检测到.{0,60}脱敏代理.{0,60}占位符|敏感(?:内容|数据|凭据).{0,16}(?:拦截|阻止)|authentication header.{0,16}(?:blocked|rejected)|sensitive.{0,24}(?:blocked|intercepted|detected|found)/i
export const SENSITIVE_SESSION_BLOCKED_RE = /(?:(?:本|当前|该)会话(?:已)?(?:检测到|因).{0,24}疑似(?:含(?:有)?)?(?:真实)?(?:密钥|私钥|凭据|登录凭据)|(?:本|当前|该)会话已(?:停止|中止|冻结|终止)|后续请求已(?:自动)?(?:中止|停止|拦截|拒绝)|session.{0,24}(?:frozen|stopped|terminated|aborted|suspended))/i
export const RESTRICTED_CONTENT_BLOCKED_RE = /(?:(?:本|当前|该)?会话.{0,32}(?:企业内部项目|版权限制(?:内容)?|版权受限(?:内容)?|知识产权限制).{0,32}(?:中止|停止|冻结|拦截|拒绝)|(?:企业内部项目或版权限制内容)|(?:enterprise\s+internal|copyright[- ]restricted|proprietary)\s+content.{0,32}(?:blocked|aborted|terminated|suspended|rejected))/i
export const SAFETY_POLICY_BLOCK_RE = /(?:该会话|当前会话).{0,12}(?:安全策略|安全政策).{0,12}(?:屏蔽|拦截|拒绝)|(?:OpenAI\s*)?判这条请求有安全风险|安全风险.{0,16}(?:已)?退回|session_blocked_by_cyber_policy/i
export const MAX_SESSIONS = 1024
const STATE_TTL_MS = 24 * 60 * 60 * 1000
const LOCK_STALE_MS = 30 * 1000
const LIMIT_ERROR_STATUSES = new Set([400, 403, 409, 429])
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const DAILY_QUOTA_USED_RE = /(?:今日|今天|每日|每天).{0,16}额度.{0,12}(?:用完|用尽|耗尽)|额度.{0,12}(?:今日|今天|每日|每天).{0,12}(?:用完|用尽|耗尽)/
const BEIJING_MIDNIGHT_RESET_RE = /北京时间.{0,8}(?:零点|0\s*点|00:00).{0,8}(?:恢复|重置)/

const PRIMARY_SESSION_HEADERS = [
  "session_id", "session-id", "x-session-id", "x-session-affinity",
  "thread_id", "thread-id", "x-thread-id", "x-opencode-session",
  "conversation_id", "conversation-id", "x-conversation-id",
  "x-claude-code-session-id", "x-deepseek-harness-session-id",
]
const PARENT_SESSION_HEADERS = ["x-codex-parent-thread-id"]
const WINDOW_HEADERS = ["x-codex-window-id"]
const TURN_STATE_HEADERS = ["x-codex-turn-state"]
const PRIMARY_ID_KEYS = ["session_id", "session-id", "x-session-id", "thread_id", "thread-id", "conversation_id", "conversation-id"]
const WINDOW_ID_KEYS = ["window_id", "x-codex-window-id"]
const DERIVED_ID_KEYS = [
  "parent_thread_id", "x-codex-parent-thread-id", "parent_session_id",
  "parent_turn_id", "root_turn_id", "turn_id", "forked_from_thread_id", "context_window_id",
]
const PARENT_LINK_KEYS = [
  "parent_thread_id", "x-codex-parent-thread-id", "parent_session_id", "forked_from_thread_id",
]
const TURN_STATE_KEYS = ["x-codex-turn-state"]
const TURN_METADATA_KEYS = ["x-codex-turn-metadata"]

const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))
const nonempty = (value) => typeof value === "string" && value.trim().length > 0
const validAlias = (value) => typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value)

function validHandoff(handoff) {
  if (handoff === undefined) return true
  if (!isObject(handoff) || !Number.isSafeInteger(handoff.index) || handoff.index < 0
    || !/^[a-f0-9]{64}$/.test(handoff.hash)) return false
  if (handoff.replay !== undefined && (
    !isObject(handoff.replay)
    || !Number.isSafeInteger(handoff.replay.index) || handoff.replay.index < 0 || handoff.replay.index > handoff.index
    || !/^[a-f0-9]{64}$/.test(handoff.replay.taskHash)
    || !/^[a-f0-9]{64}$/.test(handoff.replay.hash)
  )) return false
  if (handoff.summaryHash !== undefined && !/^[a-f0-9]{64}$/.test(handoff.summaryHash)) return false
  if (handoff.archivedSummaryHash !== undefined && !/^[a-f0-9]{64}$/.test(handoff.archivedSummaryHash)) return false
  return true
}

function copyHandoff(handoff) {
  if (!isObject(handoff)) return undefined
  return {
    ...handoff,
    ...(isObject(handoff.replay) ? { replay: { ...handoff.replay } } : {}),
  }
}

function copyNode(node) {
  return {
    ...node,
    ...(node.handoff ? { handoff: copyHandoff(node.handoff) } : {}),
  }
}

function validNodes(nodes, row) {
  if (nodes === undefined) return true
  if (!Array.isArray(nodes) || !nodes.length) return false
  const seen = new Set()
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index]
    if (!isObject(node) || !validAlias(node.alias) || node.index !== index
      || !Number.isFinite(node.createdAt) || node.createdAt < 0
      || !Number.isFinite(node.lastSeen) || node.lastSeen < 0
      || !Number.isSafeInteger(node.count) || node.count < 0
      || (node.parentAlias !== undefined && node.parentAlias !== null && !validAlias(node.parentAlias))
      || (node.endedAt !== undefined && node.endedAt !== null
        && (!Number.isFinite(node.endedAt) || node.endedAt < node.createdAt))
      || !validHandoff(node.handoff)
      || (node.reason !== undefined && (typeof node.reason !== "string" || node.reason.length > 64))
      || (node.lastRequestHash !== undefined && !/^[a-f0-9]{64}$/.test(node.lastRequestHash))) {
      return false
    }
    if (seen.has(node.alias)) return false
    seen.add(node.alias)
    if (index === 0) {
      if (node.parentAlias !== undefined && node.parentAlias !== null) return false
    } else if (node.parentAlias !== nodes[index - 1].alias) {
      return false
    }
    if (index < nodes.length - 1 && (node.endedAt === undefined || node.endedAt === null)) return false
  }
  return nodes.at(-1).alias === row.alias
}

export function sessionNodes(row) {
  if (!isObject(row) || !validAlias(row.alias)) return []
  if (Array.isArray(row.nodes) && row.nodes.length) return row.nodes.map(copyNode)
  return [{
    alias: row.alias,
    index: 0,
    parentAlias: null,
    createdAt: 0,
    lastSeen: Number.isFinite(row.lastSeen) && row.lastSeen >= 0 ? row.lastSeen : 0,
    count: Number.isSafeInteger(row.count) && row.count >= 0 ? row.count : 0,
    ...(row.handoff ? { handoff: copyHandoff(row.handoff) } : {}),
    ...(row.lastRequestHash ? { lastRequestHash: row.lastRequestHash } : {}),
    reason: "legacy",
  }]
}

export function selectSessionNode(row, at) {
  const nodes = sessionNodes(row)
  if (!nodes.length) return null
  const ms = typeof at === "number" ? at : Date.parse(at || "")
  if (Number.isFinite(ms)) {
    const active = nodes.find((node, index) => {
      const endedAt = node.endedAt ?? (index === nodes.length - 1 ? Infinity : Number.NaN)
      return node.createdAt <= ms && ms < endedAt
    })
    if (active) return active
    const started = [...nodes].reverse().find(node => node.createdAt <= ms)
    if (started) return started
  }
  return nodes.at(-1)
}

export function stringifyHeaderJson(value) {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (character) => {
    const code = character.charCodeAt(0).toString(16).padStart(4, "0")
    return `\\u${code}`
  })
}

function parseJsonObject(value) {
  if (isObject(value)) return { value, asString: false }
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!text.startsWith("{")) return null
  try {
    const parsed = JSON.parse(text)
    return isObject(parsed) ? { value: parsed, asString: true } : null
  } catch {
    return null
  }
}

function windowBase(value) {
  if (!nonempty(value)) return ""
  const colon = value.indexOf(":")
  return colon < 0 ? value : value.slice(0, colon)
}

function rewriteWindow(value, alias) {
  if (!nonempty(value)) return value
  const colon = value.indexOf(":")
  return colon < 0 ? alias : `${alias}${value.slice(colon)}`
}

function derivedUuid(alias, field, original) {
  const bytes = createHash("sha256").update(`${alias}\0${field}\0${original}`).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function canonicalIdField(field) {
  return field === "x-codex-parent-thread-id" ? "parent_thread_id" : field
}

function addIds(meta, target) {
  if (!isObject(meta)) return
  for (const key of PRIMARY_ID_KEYS) {
    if (nonempty(meta[key])) target.add(meta[key])
  }
  for (const key of WINDOW_ID_KEYS) {
    const base = windowBase(meta[key])
    if (base) target.add(base)
  }
  for (const key of TURN_METADATA_KEYS) {
    const nested = parseJsonObject(meta[key])
    if (nested) addIds(nested.value, target)
  }
}

export function collectOriginalIds(headers, body) {
  const ids = new Set()
  for (const name of PRIMARY_SESSION_HEADERS) {
    const value = headers.get(name)
    if (nonempty(value)) ids.add(value)
  }
  if (nonempty(body.prompt_cache_key)) ids.add(body.prompt_cache_key)
  for (const name of WINDOW_HEADERS) {
    const base = windowBase(headers.get(name))
    if (base) ids.add(base)
  }
  for (const name of TURN_METADATA_KEYS) {
    const headerMeta = parseJsonObject(headers.get(name))
    if (headerMeta) addIds(headerMeta.value, ids)
  }
  const clientMeta = parseJsonObject(body.client_metadata)
  if (clientMeta) addIds(clientMeta.value, ids)
  if (isObject(body.metadata)) addIds(body.metadata, ids)
  return ids
}

function rewriteMeta(meta, alias, originalIds, clearTurnState = true) {
  if (!isObject(meta)) return meta
  let changed = false
  const copy = { ...meta }
  for (const key of PRIMARY_ID_KEYS) {
    if (!nonempty(copy[key])) continue
    if (copy[key] !== alias) {
      copy[key] = alias
      changed = true
    }
  }
  for (const key of WINDOW_ID_KEYS) {
    if (!nonempty(copy[key])) continue
    const next = rewriteWindow(copy[key], alias)
    if (next !== copy[key]) {
      copy[key] = next
      changed = true
    }
  }
  for (const key of DERIVED_ID_KEYS) {
    if (!nonempty(copy[key])) continue
    const next = derivedUuid(alias, canonicalIdField(key), copy[key])
    if (next !== copy[key]) {
      copy[key] = next
      changed = true
    }
  }
  if (clearTurnState) {
    for (const key of TURN_STATE_KEYS) {
      if (!Object.hasOwn(copy, key)) continue
      delete copy[key]
      changed = true
    }
  }
  for (const key of TURN_METADATA_KEYS) {
    const next = rewriteMetaJson(copy[key], alias, originalIds, clearTurnState)
    if (next !== copy[key]) {
      copy[key] = next
      changed = true
    }
  }
  return changed ? copy : meta
}

function rewriteMetaJson(value, alias, originalIds, clearTurnState = true) {
  const parsed = parseJsonObject(value)
  if (!parsed) return value
  const rewritten = rewriteMeta(parsed.value, alias, originalIds, clearTurnState)
  if (rewritten === parsed.value) return value
  return parsed.asString ? JSON.stringify(rewritten) : rewritten
}

function rewriteHeaderMetaJson(value, alias, originalIds, clearTurnState = true) {
  const parsed = parseJsonObject(value)
  if (!parsed) return value
  return stringifyHeaderJson(rewriteMeta(parsed.value, alias, originalIds, clearTurnState))
}

function rewriteBodyMetadata(body, alias, originalIds, clearTurnState) {
  const top = rewriteMeta(body, alias, originalIds, clearTurnState)
  let next = top
  let changed = top !== body
  const ensure = () => {
    if (!changed) {
      next = { ...body }
      changed = true
    }
    return next
  }
  if (nonempty(body.prompt_cache_key) && body.prompt_cache_key !== alias) {
    ensure().prompt_cache_key = alias
  }
  if (Object.hasOwn(body, "client_metadata")) {
    const rewritten = rewriteMetaJson(body.client_metadata, alias, originalIds, clearTurnState)
    if (rewritten !== body.client_metadata) ensure().client_metadata = rewritten
  }
  if (isObject(body.metadata) || typeof body.metadata === "string") {
    const rewritten = rewriteMetaJson(body.metadata, alias, originalIds, clearTurnState)
    if (rewritten !== body.metadata) ensure().metadata = rewritten
  }
  return { body: next, changed }
}

function firstUserText(body) {
  if (typeof body?.input === "string") return body.input.slice(0, 4000)
  if (!Array.isArray(body?.input)) return ""
  for (const item of body.input) {
    if (item?.role !== "user") continue
    const content = item.content
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => typeof part === "string" ? part : part?.text ?? "").join("\n")
        : ""
    if (text.trim()) return text.slice(0, 4000)
  }
  return ""
}

function rootIdentity(headers, body) {
  for (const name of ["x-magpie-session", ...PRIMARY_SESSION_HEADERS]) {
    const value = headers.get(name)
    if (nonempty(value)) return value.trim()
  }
  if (nonempty(body.prompt_cache_key)) return body.prompt_cache_key.trim()
  const metadata = [parseJsonObject(body.client_metadata)?.value, parseJsonObject(body.metadata)?.value]
  const turnKey = "x-codex-turn-metadata"
  const turns = [headers.get(turnKey), ...metadata.map(meta => meta?.[turnKey])]
  for (const meta of [...metadata, ...turns.map(value => parseJsonObject(value)?.value)]) {
    for (const field of PRIMARY_ID_KEYS) {
      if (nonempty(meta?.[field])) return meta[field].trim()
    }
  }
  return inputIdentity(body)
}

function inputIdentity(body) {
  const first = firstUserText(body)
  const material = `${body?.model ?? ""}\n${first || JSON.stringify(body?.input ?? "")}`
  return `fallback:${createHash("sha256").update(material).digest("hex")}`
}

export function identityKey(headers, body, { subagent, threadId } = {}) {
  const root = rootIdentity(headers, body)
  if (!subagent) return root
  return `${root}\0subagent\0${threadId || inputIdentity(body)}`
}

function collectParentLinkIds(meta, target) {
  if (!isObject(meta)) return
  for (const key of PARENT_LINK_KEYS) {
    if (nonempty(meta[key])) target.add(meta[key].trim())
  }
  for (const key of TURN_METADATA_KEYS) {
    const nested = parseJsonObject(meta[key])
    if (nested) collectParentLinkIds(nested.value, target)
  }
}

export function bindingIdentities(headers, body, source = {}) {
  const ids = new Set()
  const add = (value) => {
    if (nonempty(value)) ids.add(value.trim())
  }
  const primary = identityKey(headers, body, source)
  add(primary)
  const root = rootIdentity(headers, body)
  add(root)
  add(headers.get("x-magpie-session"))
  for (const id of collectOriginalIds(headers, body)) add(id)
  for (const name of PARENT_SESSION_HEADERS) add(headers.get(name))
  for (const name of TURN_METADATA_KEYS) {
    const headerMeta = parseJsonObject(headers.get(name))
    if (headerMeta) collectParentLinkIds(headerMeta.value, ids)
  }
  const clientMeta = parseJsonObject(body?.client_metadata)
  if (clientMeta) collectParentLinkIds(clientMeta.value, ids)
  if (isObject(body?.metadata)) collectParentLinkIds(body.metadata, ids)
  if (isObject(body)) collectParentLinkIds(body, ids)
  return [...ids]
}

export function sessionHash(identity) {
  return createHash("sha256").update(identity).digest("hex")
}

export function rewriteRequestForAlias({ headers, body, alias, clearTurnState = true }) {
  const originalIds = collectOriginalIds(headers, body)
  const originalClientRequest = headers.get("x-client-request-id")
  const rewriteClientRequest = nonempty(originalClientRequest) && originalIds.has(originalClientRequest)
  const outgoing = new Headers(headers)
  outgoing.set("session_id", alias)
  outgoing.set("x-session-id", alias)
  for (const name of PRIMARY_SESSION_HEADERS) {
    if (outgoing.has(name)) outgoing.set(name, alias)
  }
  for (const name of PARENT_SESSION_HEADERS) {
    if (outgoing.has(name)) {
      const original = headers.get(name)
      outgoing.set(name, nonempty(original) ? derivedUuid(alias, "parent_thread_id", original) : alias)
    }
  }
  if (rewriteClientRequest) outgoing.set("x-client-request-id", alias)
  for (const name of WINDOW_HEADERS) {
    if (outgoing.has(name)) outgoing.set(name, rewriteWindow(outgoing.get(name), alias))
  }
  if (clearTurnState) {
    for (const name of TURN_STATE_HEADERS) outgoing.delete(name)
  }
  for (const name of TURN_METADATA_KEYS) {
    if (outgoing.has(name)) outgoing.set(name, rewriteHeaderMetaJson(outgoing.get(name), alias, originalIds, clearTurnState))
  }
  const rewritten = rewriteBodyMetadata(body, alias, originalIds, clearTurnState)
  if (!nonempty(rewritten.body?.prompt_cache_key)) {
    rewritten.body = { ...rewritten.body, prompt_cache_key: alias }
    rewritten.changed = true
  }
  return { headers: outgoing, body: rewritten.body }
}

export function defaultStateDir(env = process.env) {
  if (nonempty(env.MAGPIE_PIRTEN_LONGRUN_DIR)) return resolve(env.MAGPIE_PIRTEN_LONGRUN_DIR)
  if (process.platform === "win32") {
    return join(env.LOCALAPPDATA || join(env.USERPROFILE || homedir(), "AppData", "Local"), "magpie-pirten-longrun")
  }
  const base = isAbsolute(env.XDG_STATE_HOME || "") ? env.XDG_STATE_HOME : join(env.HOME || homedir(), ".local", "state")
  return join(base, "magpie-pirten-longrun")
}

function validateState(value) {
  if (!isObject(value) || value.version !== 1 || !isObject(value.sessions)) {
    throw new Error("Pirten long-run state is invalid; inspect it before removing it")
  }
  for (const [key, row] of Object.entries(value.sessions)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !isObject(row) || !validAlias(row.alias)
      || !Number.isSafeInteger(row.count) || row.count < 0
      || (row.stageChecked !== undefined && typeof row.stageChecked !== "boolean")
      || (row.lastRequestHash !== undefined && !/^[a-f0-9]{64}$/.test(row.lastRequestHash))
      || !validHandoff(row.handoff)
      || !validNodes(row.nodes, row)
      || (row.pendingHandoff !== undefined && !/^[a-f0-9]{64}$/.test(row.pendingHandoff))
      || (row.compactTurns !== undefined && (!row.pendingHandoff
        || !Number.isSafeInteger(row.compactTurns?.userTurns) || row.compactTurns.userTurns < 0
        || !Number.isSafeInteger(row.compactTurns.assistantTurns) || row.compactTurns.assistantTurns < 0
        || !Array.isArray(row.compactTurns.tailHashes)
        || !row.compactTurns.tailHashes.every(hash => /^[a-f0-9]{64}$/.test(hash))))) {
      throw new Error("Pirten long-run session state is invalid")
    }
  }
  if (value.owners !== undefined) {
    if (!isObject(value.owners)) throw new Error("Pirten long-run owner state is invalid")
    for (const [key, row] of Object.entries(value.owners)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !isObject(row) || !/^[a-f0-9]{64}$/.test(row.accountKey)
        || (row.keyHint !== undefined && (typeof row.keyHint !== "string" || row.keyHint.length > 16))) {
        throw new Error("Pirten long-run owner binding state is invalid")
      }
    }
  }
  if (value.accounts !== undefined) {
    if (!isObject(value.accounts)) throw new Error("Pirten long-run accounts state is invalid")
    for (const [key, row] of Object.entries(value.accounts)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !isObject(row)
        || (row.keyHint !== undefined && (typeof row.keyHint !== "string" || row.keyHint.length > 16))) {
        throw new Error("Pirten long-run account state is invalid")
      }
    }
  }
  return value
}

function readState(file) {
  let info
  try {
    info = lstatSync(file)
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, sessions: {} }
    throw error
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error("Pirten long-run state file must be a regular file, not a symlink")
  }
  if (typeof process.getuid === "function" && info.uid === process.getuid() && (info.mode & 0o077) !== 0) {
    chmodSync(file, 0o600)
  }
  return validateState(JSON.parse(readFileSync(file, "utf8")))
}

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Pirten long-run state directory must be a real directory")
  if (typeof process.getuid === "function" && info.uid === process.getuid() && (info.mode & 0o077) !== 0) chmodSync(dir, 0o700)
}

function atomicSave(file, state) {
  ensurePrivateDir(dirname(file))
  let info
  try {
    info = lstatSync(file)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    info = null
  }
  if (info && (info.isSymbolicLink() || !info.isFile())) {
    throw new Error("Pirten long-run state file must be a regular file, not a symlink")
  }
  if (info && typeof process.getuid === "function" && info.uid === process.getuid() && (info.mode & 0o077) !== 0) {
    chmodSync(file, 0o600)
  }
  const lock = `${file}.lock`
  let lockFd
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      try {
        const lockInfo = lstatSync(lock)
        if (lockInfo.isSymbolicLink() || !lockInfo.isFile()) throw new Error("Pirten long-run state lock must be a regular file")
      } catch (error) {
        if (error.code !== "ENOENT") throw error
      }
      lockFd = openSync(lock, "wx", 0o600)
      writeFileSync(lockFd, `${process.pid}\n${Date.now()}\n`, "utf8")
      break
    } catch (error) {
      if (error.code !== "EEXIST") throw error
      let lockInfo
      try {
        lockInfo = lstatSync(lock)
      } catch (error) {
        if (error.code !== "ENOENT") throw error
        continue
      }
      if (lockInfo.isSymbolicLink() || !lockInfo.isFile()) {
        try { unlinkSync(lock) } catch {}
        continue
      }
      if (lockInfo.mtimeMs < Date.now() - LOCK_STALE_MS) {
        try { unlinkSync(lock) } catch {}
        continue
      }
      return false
    }
  }
  if (lockFd === undefined) return false
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  let fd
  try {
    fd = openSync(temp, "wx", 0o600)
    writeFileSync(fd, JSON.stringify(state), "utf8")
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, file)
    return true
  } finally {
    if (fd !== undefined) closeSync(fd)
    try { if (existsSync(temp)) unlinkSync(temp) } catch {}
    try { if (lockFd !== undefined) closeSync(lockFd) } catch {}
    try { unlinkSync(lock) } catch {}
  }
}

export function createAliasStore({
  stateDir = defaultStateDir(),
  maxSessions = MAX_SESSIONS,
  now = Date.now,
  persist = true,
} = {}) {
  const dir = resolve(stateDir)
  const file = join(dir, "sessions.json")
  let writable = persist
  let state = { version: 1, sessions: {} }
  if (persist) {
    try {
      state = readState(file)
    } catch {
      writable = false
    }
  }
  let rotations = 0
  let writes = 0

  const prune = () => {
    const cutoff = now() - STATE_TTL_MS
    for (const [key, row] of Object.entries(state.sessions)) {
      if (row.lastSeen && row.lastSeen < cutoff) delete state.sessions[key]
    }
    const keys = Object.keys(state.sessions)
    if (keys.length > maxSessions) {
      keys.sort((a, b) => (state.sessions[a].lastSeen || 0) - (state.sessions[b].lastSeen || 0))
      for (const key of keys.slice(0, keys.length - maxSessions)) delete state.sessions[key]
    }
    if (isObject(state.owners)) {
      for (const [key, row] of Object.entries(state.owners)) {
        if (row.lastSeen && row.lastSeen < cutoff) delete state.owners[key]
      }
      const ownerKeys = Object.keys(state.owners)
      if (ownerKeys.length > maxSessions) {
        ownerKeys.sort((a, b) => (state.owners[a].lastSeen || 0) - (state.owners[b].lastSeen || 0))
        for (const key of ownerKeys.slice(0, ownerKeys.length - maxSessions)) delete state.owners[key]
      }
    }
    if (isObject(state.accounts)) {
      for (const [key, row] of Object.entries(state.accounts)) {
        if (row.lastSeen && row.lastSeen < cutoff) delete state.accounts[key]
      }
      const accountKeys = Object.keys(state.accounts)
      if (accountKeys.length > 64) {
        accountKeys.sort((a, b) => (state.accounts[a].lastSeen || 0) - (state.accounts[b].lastSeen || 0))
        for (const key of accountKeys.slice(0, accountKeys.length - 64)) delete state.accounts[key]
      }
    }
  }

  const save = () => {
    if (!writable) return
    try {
      if (atomicSave(file, state)) writes++
    } catch {
      // A failed cache write must not break the request path.
    }
  }

  return {
    file,
    dir,
    current(identity) {
      return state.sessions[sessionHash(identity)]
    },
    node(identity, alias) {
      const row = state.sessions[sessionHash(identity)]
      if (!row || !validAlias(alias)) return null
      const node = sessionNodes(row).find(item => item.alias === alias)
      if (!node) return null
      const current = node.alias === row.alias
      return {
        alias: node.alias,
        count: node.count,
        handoff: current ? row.handoff : node.handoff,
        lastRequestHash: node.lastRequestHash ?? (current ? row.lastRequestHash : undefined),
        pendingHandoff: current ? row.pendingHandoff : undefined,
        compactTurns: current ? row.compactTurns : undefined,
        stageChecked: row.stageChecked,
        current,
        index: node.index,
        parentAlias: node.parentAlias ?? null,
      }
    },
    ownerOf(identity) {
      if (!nonempty(identity) || !isObject(state.owners)) return null
      const key = sessionHash(identity)
      const row = state.owners[key]
      if (!row) return null
      if (row.lastSeen && row.lastSeen < now() - STATE_TTL_MS) {
        delete state.owners[key]
        return null
      }
      return { ...row }
    },
    registerAccount(accountKey, keyHint = "") {
      if (!/^[a-f0-9]{64}$/.test(String(accountKey || ""))) return
      const safeHint = typeof keyHint === "string" ? keyHint.slice(0, 16) : ""
      const prev = isObject(state.accounts) ? state.accounts[accountKey] : null
      const accounts = { ...(isObject(state.accounts) ? state.accounts : {}) }
      accounts[accountKey] = { keyHint: safeHint || prev?.keyHint || "", lastSeen: now() }
      state = { ...state, version: 1, accounts }
      prune()
    },
    knownAccounts() {
      if (!isObject(state.accounts)) return []
      const cutoff = now() - STATE_TTL_MS
      return Object.entries(state.accounts)
        .filter(([, row]) => !row.lastSeen || row.lastSeen >= cutoff)
        .map(([accountKey, row]) => ({ accountKey, keyHint: row.keyHint || "", lastSeen: row.lastSeen || 0 }))
    },
    markPendingHandoff(identity, alias, summaryHash, turns) {
      const row = state.sessions[sessionHash(identity)]
      if (row?.alias !== alias || !/^[a-f0-9]{64}$/.test(String(summaryHash || ""))) return
      if (row.handoff) row.handoff = { ...row.handoff, summaryHash }
      row.pendingHandoff = summaryHash
      row.compactTurns = turns
      save()
    },
    reserve(identity, {
      force = false,
      previousAlias = null,
      pinnedAlias = null,
      handoff,
      requestHash,
      stageCheck = false,
      sessionIdentity = "",
      ownerIdentities = null,
      accountKey = "",
      keyHint = "",
      reason = "",
    } = {}) {
      if (!nonempty(identity)) throw new Error("cannot reserve an empty Pirten session identity")
      const key = sessionHash(identity)
      const old = state.sessions[key]
      const timestamp = now()
      let generated = false
      let row
      let targetNode
      if (pinnedAlias) {
        if (!old || !validAlias(pinnedAlias)) throw new Error("cannot pin an unknown Pirten session node")
        const nodes = sessionNodes(old)
        const index = nodes.findIndex(item => item.alias === pinnedAlias)
        if (index < 0) throw new Error("cannot pin an unknown Pirten session node")
        targetNode = {
          ...nodes[index],
          count: nodes[index].count + 1,
          lastSeen: timestamp,
          ...(requestHash ? { lastRequestHash: requestHash } : {}),
        }
        nodes[index] = targetNode
        row = { ...old, lastSeen: timestamp, nodes }
        if (index === nodes.length - 1) {
          row.count = old.count + 1
          if (requestHash) row.lastRequestHash = requestHash
          if (stageCheck && !force) row.stageChecked = true
        }
      } else {
        // Concurrent failures for one alias share the first replacement.
        generated = !old || (force && (!previousAlias || old.alias === previousAlias))
        const nodes = old ? sessionNodes(old) : []
        if (generated) {
          if (old) {
            const index = nodes.length - 1
            nodes[index] = { ...nodes[index], endedAt: timestamp }
          }
          const alias = randomUUID()
          targetNode = {
            alias,
            index: nodes.length,
            parentAlias: old?.alias ?? null,
            createdAt: timestamp,
            lastSeen: timestamp,
            count: 1,
            ...(handoff ? { handoff: copyHandoff(handoff) } : {}),
            ...(requestHash ? { lastRequestHash: requestHash } : {}),
            reason: reason || (old ? "handoff" : "initial"),
          }
          nodes.push(targetNode)
          row = {
            alias,
            count: 1,
            lastSeen: timestamp,
            ...(handoff ? { handoff: copyHandoff(handoff) } : {}),
            ...(requestHash ? { lastRequestHash: requestHash } : {}),
            nodes,
          }
        } else {
          const index = nodes.length - 1
          targetNode = {
            ...nodes[index],
            count: nodes[index].count + 1,
            lastSeen: timestamp,
            ...(requestHash ? { lastRequestHash: requestHash } : {}),
          }
          nodes[index] = targetNode
          row = { ...old, count: old.count + 1, lastSeen: timestamp, nodes }
          if (requestHash) row.lastRequestHash = requestHash
          if (stageCheck && !force) row.stageChecked = true
        }
      }
      const sessions = { ...state.sessions }
      delete sessions[key]
      sessions[key] = row
      const nextState = { ...state, version: 1, sessions }
      const bindIds = []
      if (nonempty(sessionIdentity)) bindIds.push(sessionIdentity)
      if (Array.isArray(ownerIdentities)) {
        for (const item of ownerIdentities) {
          if (nonempty(item)) bindIds.push(item)
        }
      }
      if (bindIds.length && /^[a-f0-9]{64}$/.test(String(accountKey || ""))) {
        const owners = { ...(isObject(state.owners) ? state.owners : {}) }
        const safeHint = typeof keyHint === "string" ? keyHint.slice(0, 16) : ""
        for (const bindId of new Set(bindIds)) {
          const ownerHash = sessionHash(bindId)
          const existingOwner = owners[ownerHash]
          if (!existingOwner || existingOwner.accountKey === accountKey) {
            owners[ownerHash] = {
              accountKey,
              keyHint: safeHint,
              lastSeen: timestamp,
            }
          }
        }
        nextState.owners = owners
      }
      state = nextState
      prune()
      save()
      if (generated) rotations++
      if (pinnedAlias) {
        return {
          alias: targetNode.alias,
          rotated: false,
          handoff: targetNode.alias === row.alias ? row.handoff : targetNode.handoff,
          pendingHandoff: targetNode.alias === row.alias ? row.pendingHandoff : undefined,
          pinned: true,
          node: copyNode(targetNode),
        }
      }
      return {
        alias: row.alias,
        rotated: generated || force,
        handoff: row.handoff,
        pendingHandoff: row.pendingHandoff,
        node: copyNode(targetNode),
      }
    },
    get rotations() { return rotations },
    get writes() { return writes },
  }
}

export function classifyLimit(message, code) {
  const text = typeof message === "string" ? message : ""
  const codeText = typeof code === "string" ? code : ""
  if (VAULT_INVALID_RE.test(text) || VAULT_INVALID_RE.test(codeText)) return "vault_invalid"
  if (COMPACTION_UNSUPPORTED_RE.test(text) || /compaction/i.test(codeText) && /(unsupported|not_supported|blocked)/i.test(codeText)) {
    return "compaction_unsupported"
  }
  if (REASONING_INCOMPLETE_RE.test(text) || /(incomplete|invalid|unsupported).{0,16}reasoning/i.test(codeText)) {
    return "reasoning_incomplete"
  }
  if (/^restricted_content(?:_blocked)?$/i.test(codeText) || RESTRICTED_CONTENT_BLOCKED_RE.test(text)) {
    return "restricted_content"
  }
  if (codeText === "sensitive_blocked" || codeText === "sensitive_session_blocked" || SENSITIVE_BLOCKED_RE.test(text)) {
    return "sensitive_blocked"
  }
  if (CALL_LIMIT_RE.test(text)) return "upstream_call_limit"
  if (TURN_LIMIT_RE.test(text)) return "upstream_turn_limit"
  if (CONTEXT_LIMIT_RE.test(text)) return "context_limit"
  return null
}

export function isSensitiveSessionBlock(message, code) {
  if (classifyLimit(message, code) !== "sensitive_blocked") return false
  const text = typeof message === "string" ? message : ""
  const codeText = typeof code === "string" ? code : ""
  return codeText === "sensitive_session_blocked" || SENSITIVE_SESSION_BLOCKED_RE.test(text)
}

export function isSafetyPolicyBlock(message) {
  return SAFETY_POLICY_BLOCK_RE.test(typeof message === "string" ? message : "")
}

function decode(buffer) {
  if (typeof buffer === "string") return buffer
  if (buffer instanceof Uint8Array) return new TextDecoder().decode(buffer)
  return String(buffer ?? "")
}

function extractErrorCandidates(buffer, { status } = {}) {
  const text = decode(buffer)
  if (status !== undefined && !LIMIT_ERROR_STATUSES.has(Number(status))) return []
  try {
    const parsed = JSON.parse(text)
    if (!isObject(parsed)) return []
    // An error can accompany output already produced by the model. Never replay it.
    if (Array.isArray(parsed.output) && parsed.output.length) return []
    if (Array.isArray(parsed.response?.output) && parsed.response.output.length) return []
    const candidates = []
    const collect = (value, depth) => {
      if (!isObject(value) || depth > 2) return
      const hasCode = typeof value.code === "string"
      const hasMessage = typeof value.message === "string"
      if (hasCode || hasMessage) {
        candidates.push({
          code: hasCode ? value.code : undefined,
          message: hasMessage ? value.message : undefined,
        })
      }
      if (typeof value.error === "string") candidates.push({ message: value.error })
      else if (isObject(value.error)) collect(value.error, depth + 1)
    }
    collect(parsed, 0)
    if (parsed.response?.error) collect({ error: parsed.response.error }, 0)
    return candidates
  } catch {
    return []
  }
}

export function classifyErrorBody(buffer, { status } = {}) {
  for (const candidate of extractErrorCandidates(buffer, { status })) {
    const kind = classifyLimit(candidate.message, candidate.code)
    if (kind) return kind
  }
  return null
}

export function isSensitiveSessionErrorBody(buffer, { status } = {}) {
  for (const candidate of extractErrorCandidates(buffer, { status })) {
    if (isSensitiveSessionBlock(candidate.message, candidate.code)) return true
  }
  return false
}

// Magpie reads quota reset times from resets_at / Retry-After; Pirten only states Beijing midnight in prose.
export function dailyQuotaResetAt(message, nowMs = Date.now()) {
  if (typeof message !== "string" || !DAILY_QUOTA_USED_RE.test(message) || !BEIJING_MIDNIGHT_RESET_RE.test(message)) {
    return null
  }
  const now = Number(nowMs)
  if (!Number.isFinite(now)) return null
  const nextMidnight = (Math.floor((now + BEIJING_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - BEIJING_OFFSET_MS
  return Math.floor(nextMidnight / 1000)
}

function extractDailyQuotaMessage(payload) {
  if (!isObject(payload)) return ""
  const candidates = [
    payload.error?.message,
    typeof payload.error === "string" ? payload.error : "",
    payload.response?.error?.message,
    payload.message,
    payload.detail,
    payload.msg,
  ]
  for (const item of candidates) {
    if (typeof item === "string" && item.trim()) return item
  }
  return ""
}

function hasFutureResetField(obj, nowSeconds) {
  if (!isObject(obj)) return false
  if (Number.isFinite(obj.resets_at) && obj.resets_at > nowSeconds) return true
  if (Number.isFinite(obj.resets_in_seconds) && obj.resets_in_seconds > 0) return true
  return false
}

export function annotateDailyQuotaReset(buffer, { status, nowMs = Date.now() } = {}) {
  if (status !== undefined && Number(status) !== 429) return null
  let payload
  try {
    payload = JSON.parse(decode(buffer))
  } catch {
    return null
  }
  if (!isObject(payload)) return null
  const message = extractDailyQuotaMessage(payload)
  const resetAt = dailyQuotaResetAt(message, nowMs)
  if (!resetAt) return null
  const nowSeconds = Number(nowMs) / 1000
  if (hasFutureResetField(payload.error, nowSeconds) || hasFutureResetField(payload, nowSeconds)
    || hasFutureResetField(payload.response?.error, nowSeconds)) {
    return null
  }
  // Magpie's Go gateway unmarshals {"error": {"resets_at": int64}}. If payload.error is a string,
  // convert it into an object so json.Unmarshal never fails on Error struct decoding.
  if (isObject(payload.error)) {
    payload.error.resets_at = resetAt
  } else if (typeof payload.error === "string") {
    payload.error = { message: payload.error, resets_at: resetAt }
  } else if (isObject(payload.response?.error)) {
    payload.response.error.resets_at = resetAt
  } else {
    payload.resets_at = resetAt
  }
  return new TextEncoder().encode(JSON.stringify(payload))
}

export function dailyQuotaResetSeconds(message, nowMs = Date.now()) {
  const resetAt = dailyQuotaResetAt(message, nowMs)
  if (!resetAt) return null
  const seconds = Math.ceil(resetAt - Number(nowMs) / 1000)
  return seconds > 0 ? { resetAt, seconds } : null
}
