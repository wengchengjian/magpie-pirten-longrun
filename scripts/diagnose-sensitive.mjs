#!/usr/bin/env node
/**
 * 快速诊断 Pirten「密钥或登录凭据」中止：
 * - 从 Codex rollout 与 Magpie routing 日志定位失败请求、上次成功请求
 * - 对比两次请求的增量，找出触发节点（消息 / 工具调用 / 工具输出）
 * - 定位 sessions.json 中的 alias 节点与可回退的 task_complete 边界
 * - 输出可直接交给 quality-repair 的 --rewind-at 命令
 */

import { existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import {
  classifyLimit,
  defaultStateDir,
  isSensitiveSessionBlock,
  selectSessionNode,
  sessionHash,
  sessionNodes,
} from "../src/continuity.mjs"
import { redactResponsesBody } from "../src/continuation.mjs"
import { DEFAULT_OPTIONS } from "../src/options.mjs"
import { scanRollouts } from "./quality-repair.mjs"

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const FALLBACK_SENSITIVE_RE = /疑似[^。\n]{0,24}(?:密钥|私钥|凭据|登录凭据)[^。\n]{0,24}(?:中止|停止|冻结|拦截|未转发)/i
const NON_CREDENTIAL_HIT_LABELS = new Set(["COPYRIGHT", "CONFIDENTIAL", "PRIVATE_REPO", "PROHIBITED_CONTENT", "PII", "GUARD_TERM"])
const CREDENTIAL_TERM_RE = /\b(?:authorization|bearer|api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|client[-_]?secret|passwd|pwd|credential|credentials|cookie|login|signin|token|tokens|session_id)\b|密码|口令|密钥|私钥|凭据|令牌|验证码/gi
const CONTEXT_TERM_RE = /\b(?:headers|x-mock-data-only|settings\.json|providers\.json)\b/gi
const MAX_HISTORY_ITEMS = 200

function toIso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : ""
}

function compactText(text, max = 320) {
  const clean = String(text || "").replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

function uniqueMatches(text, regex) {
  const found = []
  regex.lastIndex = 0
  let match
  while ((match = regex.exec(String(text || "")))) {
    const value = match[0].toLowerCase()
    if (!found.includes(value)) found.push(value)
    if (regex.lastIndex === match.index) regex.lastIndex++
  }
  return found
}

function hitLabel(hit) {
  const match = / ([A-Z_]+)\(/.exec(String(hit || ""))
  return match ? match[1] : ""
}

function isCredentialHit(hit) {
  return !NON_CREDENTIAL_HIT_LABELS.has(hitLabel(hit))
}

function itemText(item) {
  if (!item || typeof item !== "object") return String(item || "")
  const blocksText = (value) => {
    if (typeof value === "string") return value
    if (!Array.isArray(value)) return ""
    return value.map((block) => block && typeof block === "object" ? String(block.text || "") : "").join("\n")
  }
  if (item.type === "message") return blocksText(item.content)
  if (item.type === "reasoning") return blocksText(item.summary)
  if (item.type === "function_call") return String(item.arguments || "")
  if (item.type === "function_call_output") return blocksText(item.output)
  if (item.type === "custom_tool_call") return String(item.input || "")
  if (item.type === "custom_tool_call_output") return blocksText(item.output)
  return JSON.stringify(item)
}

function toInputItem(payload) {
  if (!payload || typeof payload !== "object") return null
  if (payload.type === "message") {
    return {
      type: "message",
      role: payload.role,
      content: (payload.content || []).map((block) => ({
        type: payload.role === "assistant" ? "output_text" : "input_text",
        text: block && typeof block === "object" ? String(block.text || "") : "",
      })),
    }
  }
  if (payload.type === "reasoning") {
    return {
      type: "reasoning",
      summary: (payload.summary || []).map((block) => ({
        type: "summary_text",
        text: block && typeof block === "object" ? String(block.text || "") : "",
      })),
      encrypted_content: String(payload.encrypted_content || ""),
    }
  }
  if (payload.type === "function_call") {
    return { type: "function_call", call_id: payload.call_id, name: payload.name, arguments: String(payload.arguments || "") }
  }
  if (payload.type === "function_call_output") {
    return { type: "function_call_output", call_id: payload.call_id, output: payload.output || "" }
  }
  if (payload.type === "custom_tool_call") {
    return { type: "custom_tool_call", call_id: payload.call_id, name: payload.name, input: String(payload.input || "") }
  }
  if (payload.type === "custom_tool_call_output") {
    return { type: "custom_tool_call_output", call_id: payload.call_id, output: payload.output || [] }
  }
  return payload
}

function extractErrorInfo(error) {
  let raw = ""
  if (typeof error === "string") raw = error
  else if (error && typeof error === "object") raw = typeof error.message === "string" ? error.message : JSON.stringify(error)
  let message = raw
  let code = error && typeof error === "object" && typeof error.code === "string" ? error.code : ""
  try {
    const parsed = JSON.parse(raw)
    const inner = parsed && typeof parsed.error === "object" ? parsed.error : parsed
    if (inner && typeof inner.message === "string") message = inner.message
    if (inner && typeof inner.code === "string") code = inner.code
  } catch {}
  return { message: String(message || "").trim(), code: String(code || "").trim() }
}

function isSensitiveMessage(message, code = "") {
  if (classifyLimit(message, code) === "sensitive_blocked") return true
  return FALLBACK_SENSITIVE_RE.test(String(message || ""))
}

function loadPluginOptions({ magpieData, pluginOptionsFile }) {
  const file = pluginOptionsFile || (magpieData ? join(magpieData, "plugins.json") : "")
  if (!file || !existsSync(file)) return { ...DEFAULT_OPTIONS }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    let options = {}
    if (parsed && Array.isArray(parsed.plugins)) {
      const entry = parsed.plugins.find((plugin) => plugin && (
        (typeof plugin.spec === "string" && /magpie-pirten-longrun|pirten-longrun/i.test(plugin.spec))
        || (typeof plugin.id === "string" && /pirten-longrun/i.test(plugin.id))
        || (typeof plugin.name === "string" && /pirten/i.test(plugin.name))
      ))
      options = entry && entry.options && typeof entry.options === "object" ? entry.options : {}
    } else if (parsed && parsed.options && typeof parsed.options === "object") {
      options = parsed.options
    } else if (parsed && typeof parsed === "object") {
      options = parsed
    }
    return { ...DEFAULT_OPTIONS, ...options }
  } catch {
    return { ...DEFAULT_OPTIONS }
  }
}

function t3SessionCandidates(inputId, t3LogDir) {
  if (!inputId || !t3LogDir) return []
  const file = join(t3LogDir, `events.${inputId}.log`)
  if (!existsSync(file)) return []
  let head = ""
  try { head = readFileSync(file, "utf8").slice(0, 256 * 1024) } catch { return [] }
  const out = []
  const add = (value) => {
    const id = String(value || "").toLowerCase()
    if (id && id !== inputId.toLowerCase() && !out.includes(id)) out.push(id)
  }
  for (const regex of [
    /"thread"\s*:\s*\{\s*"id"\s*:\s*"([0-9a-f-]{36})"/ig,
    /"(?:threadId|session_id|sessionId|thread_id)"\s*:\s*"([0-9a-f-]{36})"/ig,
  ]) {
    let match
    while ((match = regex.exec(head))) add(match[1])
  }
  if (!out.length) {
    UUID_RE.lastIndex = 0
    let match
    while ((match = UUID_RE.exec(head))) add(match[0])
  }
  return out
}

function findRolloutSummary(codexHome, sessionId) {
  const summaries = scanRollouts(codexHome, { client: "codex", sessionId, fresh: true })
  const wanted = sessionId.toLowerCase()
  return summaries.find((summary) =>
    String(summary.sessionId || "").toLowerCase() === wanted
    || (summary.pageIds || []).some((id) => String(id).toLowerCase() === wanted)
  ) || null
}

function readRolloutEntries(files) {
  const entries = []
  for (const file of files) {
    let text = ""
    try { text = readFileSync(file, "utf8") } catch { continue }
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue
      let row
      try { row = JSON.parse(lines[i]) } catch { continue }
      if (!row || typeof row !== "object" || Array.isArray(row)) continue
      entries.push({ file, line: i + 1, index: entries.length, row })
    }
  }
  return entries
}

function routingFilesFor(magpieData, errorAtMs) {
  const dir = join(magpieData, "routing")
  if (!existsSync(dir)) return []
  const all = readdirSync(dir).filter((name) => name.endsWith(".jsonl")).map((name) => join(dir, name)).sort()
  if (!Number.isFinite(errorAtMs)) return all.slice(-3)
  const dates = new Set()
  for (const offset of [8 * 60 * 60 * 1000, 0]) {
    for (const day of [-1, 0, 1]) {
      dates.add(new Date(errorAtMs + offset + day * 86400000).toISOString().slice(0, 10))
    }
  }
  const matched = all.filter((file) => dates.has(basename(file, ".jsonl")))
  return matched.length ? matched : all.slice(-3)
}

function lookupRouting({ magpieData, sessionId, errorAtMs }) {
  if (!magpieData) return null
  const files = routingFilesFor(magpieData, errorAtMs)
  const entries = []
  for (const file of files) {
    let text = ""
    try { text = readFileSync(file, "utf8") } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      if (!entry || typeof entry !== "object") continue
      if (String(entry.session || entry.sessionId || entry.session_id || "") !== sessionId) continue
      const ms = Date.parse(entry.time || "")
      if (!Number.isFinite(ms)) continue
      entries.push({ ...entry, ms })
    }
  }
  if (!entries.length) return null
  entries.sort((left, right) => left.ms - right.ms)
  const sensitiveErrors = entries.filter((entry) =>
    Number(entry.status) >= 400 && isSensitiveMessage(String(entry.err || entry.error || ""))
  )
  let failed = null
  if (sensitiveErrors.length) {
    if (Number.isFinite(errorAtMs)) {
      failed = sensitiveErrors
        .map((entry) => ({ entry, distance: Math.abs(entry.ms - errorAtMs) }))
        .filter((item) => item.distance <= 5 * 60 * 1000)
        .sort((left, right) => left.distance - right.distance)[0]?.entry || null
    }
    if (!failed) failed = sensitiveErrors.at(-1)
  }
  if (!failed) return { failed: null, previousSuccess: null }
  const provider = String(failed.provider || "")
  const model = String(failed.model || "")
  const successes = entries.filter((entry) => entry.ms < failed.ms && Number(entry.status) >= 200 && Number(entry.status) < 300)
  const sameRoute = successes.filter((entry) =>
    (!provider || entry.provider === provider) && (!model || entry.model === model)
  )
  return { failed, previousSuccess: (sameRoute.length ? sameRoute : successes).at(-1) || null }
}

function fallbackDelta(entries, items, failure) {
  const cutoff = failure.index >= 0 ? failure.index : entries.length
  const byIndex = new Map(items.map((item) => [item.entry.index, item]))
  let usageIndex = -1
  for (let i = cutoff - 1; i >= 0; i--) {
    if (entries[i].row.type === "token_usage_record") {
      usageIndex = i
      break
    }
  }
  if (usageIndex >= 0) {
    const before = []
    for (let i = usageIndex - 1; i >= 0; i--) {
      const entry = entries[i]
      if (entry.row.type !== "response_item") break
      const payload = entry.row.payload || {}
      if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output" || payload.type === "local_shell_call_output") break
      if (payload.type === "message" && (payload.role === "user" || payload.role === "developer")) break
      const item = byIndex.get(entry.index)
      if (item) before.push(item)
    }
    before.reverse()
    const after = []
    for (let i = usageIndex + 1; i < cutoff; i++) {
      const item = byIndex.get(entries[i].index)
      if (item) after.push(item)
    }
    const combined = before.concat(after)
    if (combined.length) return combined
  }
  let userIndex = -1
  for (let i = cutoff - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry.row.type !== "response_item") continue
    const payload = entry.row.payload || {}
    if (payload.type !== "message" || payload.role !== "user") continue
    const text = (payload.content || []).map((block) => block && block.text ? block.text : "").join("").trim()
    if (!text || text.startsWith("<") || /^# AGENTS\.md|^<environment_context>/.test(text)) continue
    userIndex = entry.index
    break
  }
  if (userIndex >= 0) {
    const after = items.filter((item) => item.entry.index > userIndex)
    if (after.length) return after.slice(-8)
  }
  return items.slice(-8)
}

function lookupSessionNode({ stateDir, sessionId, failureMs, triggerMs }) {
  const file = join(stateDir, "sessions.json")
  if (!existsSync(file)) return null
  let state
  try { state = JSON.parse(readFileSync(file, "utf8")) } catch { return null }
  const accountKeys = new Set()
  for (const key of Object.keys(state.accounts || {})) accountKeys.add(key)
  for (const owner of Object.values(state.owners || {})) if (owner?.accountKey) accountKeys.add(owner.accountKey)
  const owner = state.owners?.[sessionHash(sessionId)]
  if (owner?.accountKey) accountKeys.add(owner.accountKey)
  const matches = []
  for (const accountKey of accountKeys) {
    if (!/^[a-f0-9]{64}$/i.test(accountKey)) continue
    const row = state.sessions?.[sessionHash(`${accountKey}\0${sessionId}`)]
    if (row) matches.push({ accountKey, row })
  }
  if (!matches.length) return null
  matches.sort((left, right) =>
    Math.abs(Number(right.row.lastSeen || 0) - failureMs) - Math.abs(Number(left.row.lastSeen || 0) - failureMs)
  )
  const { accountKey, row } = matches[0]
  const atFailure = selectSessionNode(row, failureMs)
  const atTrigger = selectSessionNode(row, triggerMs)
  if (!atFailure) return null
  const formatNode = (node) => ({
    alias: node.alias,
    index: node.index,
    parentAlias: node.parentAlias ?? null,
    createdAt: node.createdAt ? toIso(node.createdAt) : "",
    endedAt: node.endedAt ? toIso(node.endedAt) : null,
    current: node.alias === row.alias,
    count: node.count,
    reason: node.reason || "",
  })
  const hint = String(owner?.keyHint || state.accounts?.[accountKey]?.keyHint || "").replace(/^(?:\u2026|\.{2,})/, "").trim()
  return {
    ...formatNode(atFailure),
    keyHint: /^[a-z0-9_-]{4,64}$/i.test(hint) ? hint.toLowerCase() : "",
    nodeAtTrigger: atTrigger && atTrigger.alias !== atFailure.alias ? formatNode(atTrigger) : null,
    nodeChain: sessionNodes(row).map(formatNode),
  }
}

export function diagnoseSensitiveSession(options = {}) {
  const env = options.env || process.env
  const inputId = String(options.session || "").trim()
  if (!inputId) throw new Error("--session <id> is required")
  const codexHome = resolve(options.codexHome || env.CODEX_HOME || join(homedir(), ".codex"))
  const t3LogDir = options.t3LogDir !== undefined
    ? options.t3LogDir
    : (env.T3_PROVIDER_LOG_DIR || join(homedir(), ".t3", "userdata", "logs", "provider"))
  const stateDir = resolve(options.stateDir || defaultStateDir(env))
  const magpieData = options.magpieData ? resolve(options.magpieData) : ""

  const sessionCandidates = [...new Set([...t3SessionCandidates(inputId, t3LogDir), inputId])]
  let sessionId = ""
  let summary = null
  for (const candidate of sessionCandidates) {
    summary = findRolloutSummary(codexHome, candidate)
    if (summary) {
      sessionId = summary.sessionId || candidate
      break
    }
  }
  if (!summary) throw new Error(`未找到 Codex rollout：${inputId}（codexHome=${codexHome}）`)

  const files = Array.isArray(summary.files) && summary.files.length
    ? summary.files
    : [summary.file].filter(Boolean)
  const entries = readRolloutEntries(files)

  const rolloutFailures = []
  for (const entry of entries) {
    const row = entry.row
    if (row.type !== "event_msg" || !row.payload || typeof row.payload !== "object") continue
    if (row.payload.type !== "task_complete" && row.payload.type !== "turn_aborted") continue
    if (!row.payload.error) continue
    const info = extractErrorInfo(row.payload.error)
    if (!isSensitiveMessage(info.message, info.code)) continue
    const ms = Date.parse(row.timestamp || "")
    if (!Number.isFinite(ms)) continue
    rolloutFailures.push({
      kind: "sensitive_blocked",
      sessionLevel: isSensitiveSessionBlock(info.message, info.code) || /本会话|后续请求|已中止/.test(info.message),
      errorAtMs: ms,
      errorAt: toIso(ms),
      message: info.message,
      code: info.code,
      file: entry.file,
      line: entry.line,
      index: entry.index,
      source: "rollout",
    })
  }
  rolloutFailures.sort((left, right) => left.errorAtMs - right.errorAtMs)
  const rolloutFailure = rolloutFailures.at(-1) || null
  const routing = lookupRouting({ magpieData, sessionId, errorAtMs: rolloutFailure?.errorAtMs })
  let failure = rolloutFailure
  if (!failure && routing?.failed) {
    const ms = Date.parse(routing.failed.time) + (Number(routing.failed.ms) || 0)
    failure = {
      kind: "sensitive_blocked",
      sessionLevel: true,
      errorAtMs: ms,
      errorAt: toIso(ms),
      message: String(routing.failed.err || routing.failed.error || ""),
      code: "",
      file: "",
      line: 0,
      index: -1,
      source: "routing",
    }
  }
  const rollout = {
    files,
    pageCount: summary.pageCount || files.length,
    historyMode: summary.historyMode || "",
    threadSource: summary.threadSource || "",
    lastActivityAt: summary.lastActivityAt ? toIso(Date.parse(summary.lastActivityAt)) : "",
  }
  if (!failure) {
    return {
      found: false,
      inputId,
      sessionId,
      rollout,
      failure: null,
      baseline: null,
      node: null,
      trigger: null,
      history: null,
      repair: null,
    }
  }

  const failedRequestMs = routing?.failed ? Date.parse(routing.failed.time) : failure.errorAtMs
  const requestAt = toIso(failedRequestMs)
  const failureSource = rolloutFailure && routing?.failed
    ? "rollout+routing"
    : (rolloutFailure ? "rollout" : "routing")
  const failureResult = {
    kind: failure.kind,
    sessionLevel: Boolean(failure.sessionLevel),
    requestAt,
    errorAt: failure.errorAt,
    provider: routing?.failed ? String(routing.failed.provider || "") : "",
    model: routing?.failed ? String(routing.failed.model || "") : "",
    status: routing?.failed ? Number(routing.failed.status) || 0 : 0,
    message: failure.message,
    source: failureSource,
    file: failure.file,
    line: failure.line,
  }
  const previousSuccessAt = routing?.previousSuccess ? toIso(Date.parse(routing.previousSuccess.time)) : ""
  const baseline = {
    previousSuccessAt,
    source: previousSuccessAt ? "routing" : "rollout",
  }

  const cutoffIndex = failure.index >= 0 ? failure.index : entries.length
  const maxMs = failure.index >= 0 ? Infinity : failedRequestMs + 1000
  const items = []
  for (const entry of entries.slice(0, cutoffIndex)) {
    if (entry.row.type !== "response_item" || !entry.row.payload || typeof entry.row.payload !== "object") continue
    const payload = entry.row.payload
    const item = toInputItem(payload)
    if (!item) continue
    const ms = Date.parse(entry.row.timestamp || "")
    if (Number.isFinite(ms) && ms > maxMs) continue
    items.push({
      entry,
      position: items.length,
      meta: {
        file: entry.file,
        line: entry.line,
        index: entry.index,
        ordinal: entry.row.ordinal,
        timestamp: Number.isFinite(ms) ? toIso(ms) : String(entry.row.timestamp || ""),
        ms: Number.isFinite(ms) ? ms : NaN,
        type: payload.type || "",
        name: payload.name || "",
        callId: payload.call_id || "",
        role: payload.role || "",
      },
      item,
    })
  }

  let delta = []
  const previousSuccessMs = routing?.previousSuccess ? Date.parse(routing.previousSuccess.time) : NaN
  if (Number.isFinite(previousSuccessMs) && Number.isFinite(failedRequestMs)) {
    delta = items.filter((item) => Number.isFinite(item.meta.ms) && item.meta.ms > previousSuccessMs && item.meta.ms <= failedRequestMs)
  }
  if (!delta.length) delta = fallbackDelta(entries, items, failure)

  const redactOptions = loadPluginOptions({ magpieData, pluginOptionsFile: options.pluginOptionsFile })
  const bulkRedacted = items.length
    ? redactResponsesBody({ input: items.map((itemEntry) => itemEntry.item) }, redactOptions).body.input
    : []
  const analysisCache = new Map()
  const analyze = (itemEntry) => {
    if (analysisCache.has(itemEntry.entry.index)) return analysisCache.get(itemEntry.entry.index)
    const hits = []
    const redactedItem = bulkRedacted[itemEntry.position] || itemEntry.item
    const changed = redactedItem !== itemEntry.item
    if (changed) redactResponsesBody({ input: [itemEntry.item] }, redactOptions, hits)
    const redactedText = itemText(redactedItem)
    const credentialTerms = uniqueMatches(redactedText, CREDENTIAL_TERM_RE)
    const contextTerms = uniqueMatches(redactedText, CONTEXT_TERM_RE)
    const credentialHit = hits.some(isCredentialHit)
    const info = {
      ...itemEntry.meta,
      redacted: changed,
      hits: hits.slice(0, 5),
      credentialHit,
      credential: credentialHit,
      credentialTerms,
      contextTerms,
      preview: compactText(redactedText, 320),
    }
    analysisCache.set(itemEntry.entry.index, info)
    return info
  }

  const deltaInfos = delta.map(analyze).sort((left, right) => left.index - right.index)
  let primary = deltaInfos.at(-1) || null
  let bestScore = -1
  for (const info of deltaInfos) {
    const credentialHits = info.hits.filter(isCredentialHit).length
    const score = credentialHits * 100
      + info.credentialTerms.length * 20
      + (info.redacted ? 10 : 0)
      + info.contextTerms.length * 5
      + (/tool_call$/.test(info.type) ? 1 : 0)
    if (score >= bestScore) {
      bestScore = score
      primary = info
    }
  }
  const triggerMs = primary && Number.isFinite(primary.ms) ? primary.ms : failedRequestMs

  const historyInfos = []
  for (const itemEntry of items) {
    const info = analyze(itemEntry)
    if (info.redacted) historyInfos.push(info)
  }
  const historyItems = historyInfos.slice(0, MAX_HISTORY_ITEMS)
  const history = {
    redactedCount: historyInfos.length,
    credentialCount: historyInfos.filter((info) => info.credential).length,
    items: historyItems,
    truncated: historyInfos.length > historyItems.length,
  }

  const node = lookupSessionNode({ stateDir, sessionId, failureMs: failedRequestMs, triggerMs })
  const taskCompletes = []
  for (const entry of entries) {
    if (entry.index >= cutoffIndex) break
    const row = entry.row
    if (row.type !== "event_msg" || row.payload?.type !== "task_complete") continue
    const ms = Date.parse(row.timestamp || "")
    if (!Number.isFinite(ms)) continue
    taskCompletes.push({ file: entry.file, line: entry.line, index: entry.index, ms, at: toIso(ms) })
  }
  taskCompletes.sort((left, right) => left.ms - right.ms)
  const boundaries = taskCompletes.filter((item) => item.ms <= triggerMs)
  const lastBoundary = boundaries.at(-1) || null
  const rewindAt = lastBoundary?.at || ""
  const rewindLine = lastBoundary?.line || null
  const candidates = []
  if (lastBoundary) candidates.push({ at: lastBoundary.at, line: lastBoundary.line, reason: "before trigger" })
  for (const info of historyInfos) {
    if (!info.credential || !Number.isFinite(info.ms) || info.ms > triggerMs) continue
    const before = taskCompletes.filter((item) => item.ms <= info.ms).at(-1)
    if (before && !candidates.some((item) => item.at === before.at)) {
      candidates.push({ at: before.at, line: before.line, reason: `before credential node line ${info.line}` })
    }
  }
  candidates.sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
  const topCandidates = candidates.slice(0, 5)
  const defaultCodex = resolve(env.CODEX_HOME || join(homedir(), ".codex"))
  const codexArg = resolve(codexHome) !== defaultCodex ? ` --codex-home "${codexHome}"` : ""
  const keyArg = node?.keyHint ? ` --key ${node.keyHint}` : ""
  const baseCommand = `node scripts/quality-repair.mjs --direct --session ${sessionId}${keyArg}${codexArg}`
  const dryRunCommand = rewindAt ? `${baseCommand} --rewind-at ${rewindAt}` : baseCommand
  const applyCommand = `${dryRunCommand} --apply`
  let note = ""
  if (!rewindAt) {
    note = "触发节点之前没有 task_complete 边界，--rewind-at 不可用；fork 会保留触发内容，请先清理或手动截断。"
  } else if (topCandidates.length > 1) {
    note = `如果回退后仍被拦截，可改用更早边界：${topCandidates.slice(1).map((item) => item.at).join("、")}。`
  }

  return {
    found: true,
    inputId,
    sessionId,
    rollout,
    failure: failureResult,
    baseline,
    node,
    trigger: {
      at: triggerMs ? toIso(triggerMs) : requestAt,
      deltaCount: deltaInfos.length,
      primary,
      items: deltaInfos,
    },
    history,
    repair: {
      rewindAt,
      rewindLine,
      repairMode: rewindAt ? "rewind" : "fork",
      candidates: topCandidates,
      dryRunCommand,
      applyCommand,
      note,
    },
  }
}

export function formatHuman(result) {
  if (!result.found) return `未发现密钥或登录凭据中止：${result.sessionId || result.inputId}\n`
  const lines = [`敏感中止诊断：${result.sessionId}`]
  if (result.inputId !== result.sessionId) lines.push(`输入 ID：${result.inputId}（T3 线程）`)
  const route = result.failure.provider
    ? ` · ${result.failure.provider}/${result.failure.model}`
    : ""
  lines.push(`中止请求：${result.failure.requestAt}${route} · ${result.failure.status || "-"} · ${result.failure.sessionLevel ? "会话级" : "请求级"}`)
  lines.push(`错误信息：${result.failure.message}`)
  lines.push(`上次成功请求：${result.baseline.previousSuccessAt || "未知（无 Magpie routing 日志）"}`)
  if (result.node) {
    lines.push(`插件节点：#${result.node.index} ${result.node.alias}${result.node.current ? "（当前节点）" : "（历史节点）"}${result.node.keyHint ? ` · 账号 …${result.node.keyHint}` : ""}`)
    lines.push(`  创建：${result.node.createdAt || "-"}${result.node.endedAt ? ` · 结束：${result.node.endedAt}` : ""} · 请求数：${result.node.count}`)
  } else {
    lines.push("插件节点：未在 sessions.json 找到对应节点")
  }
  lines.push(`触发节点（相对上次成功请求新增 ${result.trigger.deltaCount} 项）：`)
  const ordered = [result.trigger.primary, ...result.trigger.items.filter((item) => item !== result.trigger.primary)].filter(Boolean)
  const visible = ordered.filter((item) =>
    item === result.trigger.primary
    || (item.hits && item.hits.length)
    || (item.credentialTerms && item.credentialTerms.length)
    || (item.contextTerms && item.contextTerms.length)
  )
  for (const item of (visible.length ? visible : ordered).slice(0, 8)) {
    const marker = item === result.trigger.primary ? "★ " : "  "
    lines.push(`${marker}第 ${item.line} 行 ${item.type}${item.name ? ` ${item.name}` : ""}${item.callId ? ` (${item.callId})` : ""} · ${item.timestamp}`)
    if (item.hits?.length) lines.push(`    命中：${item.hits.join("；")}`)
    if (item.credentialTerms?.length) lines.push(`    残留凭证词：${item.credentialTerms.join(", ")}`)
    if (item.contextTerms?.length) lines.push(`    上下文线索：${item.contextTerms.join(", ")}`)
    if (item.preview) lines.push(`    预览：${item.preview}`)
  }
  lines.push(`历史脱敏节点：${result.history.redactedCount} 个（凭证类 ${result.history.credentialCount} 个）`)
  if (result.repair?.rewindAt) {
    lines.push(`修复建议：回退到 ${result.repair.rewindAt} 的 task_complete（第 ${result.repair.rewindLine} 行）`)
    lines.push(`  干跑：${result.repair.dryRunCommand}`)
    lines.push(`  执行：${result.repair.applyCommand}`)
  } else {
    lines.push("修复建议：触发节点之前没有可用的 task_complete 边界，--rewind-at 不可用")
  }
  if (result.repair?.note) lines.push(`  说明：${result.repair.note}`)
  return lines.join("\n") + "\n"
}

const HELP = `用法：node scripts/diagnose-sensitive.mjs --session <id> [选项]

快速诊断 Pirten「密钥或登录凭据」中止，定位触发节点、alias 节点与 quality-repair 回退边界。

  --session <id>             Codex 会话 ID 或 T3 线程 ID（必填）
  --codex-home <dir>         Codex 数据目录（默认 CODEX_HOME 或 ~/.codex）
  --magpie-data <dir>        Magpie Data 目录（读取 routing/*.jsonl 与 plugins.json）
  --state-dir <dir>          sessions.json 所在目录（默认插件状态目录）
  --plugin-options-file <p>  插件选项 JSON 或 Magpie plugins.json
  --t3-log-dir <dir>         T3 provider 事件日志目录
  --json                     输出机器可读 JSON
  -h, --help                 显示帮助
`

export function parseArgs(argv, env = process.env) {
  const opts = {
    session: "",
    codexHome: env.CODEX_HOME || join(homedir(), ".codex"),
    magpieData: env.MAGPIE_DATA_DIR || "",
    stateDir: defaultStateDir(env),
    pluginOptionsFile: "",
    t3LogDir: env.T3_PROVIDER_LOG_DIR || join(homedir(), ".t3", "userdata", "logs", "provider"),
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`)
      return argv[++i]
    }
    switch (arg) {
      case "--session": opts.session = next().trim(); break
      case "--codex-home": opts.codexHome = resolve(next()); break
      case "--magpie-data": opts.magpieData = resolve(next()); break
      case "--state-dir": opts.stateDir = resolve(next()); break
      case "--plugin-options-file": opts.pluginOptionsFile = resolve(next()); break
      case "--t3-log-dir": opts.t3LogDir = resolve(next()); break
      case "--json": opts.json = true; break
      case "-h":
      case "--help": opts.help = true; break
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  return opts
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv, env)
  if (opts.help) {
    process.stdout.write(HELP)
    return 0
  }
  if (!opts.session) throw new Error("--session <id> is required")
  const result = diagnoseSensitiveSession(opts)
  if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n")
  else process.stdout.write(formatHuman(result))
  return result.found ? 0 : 1
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  main().then((code) => {
    process.exitCode = code
  }).catch((error) => {
    process.stderr.write(`[diagnose-sensitive] ${error?.message || error}\n`)
    process.exitCode = 1
  })
}
