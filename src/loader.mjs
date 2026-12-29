import { BASE } from "./context.mjs"
import { randomUUID } from "node:crypto"
import { isIP } from "node:net"
import { errorResponse } from "./http.mjs"
import {
  buildCompactionSummary, checkpoint as buildCheckpoint, completeToolPairs, countModelTurns, foldResponsesInput, hasInstructions,
  isCompactionPrompt, isCompactionRequest, metadataObject, stripCompactionContext,
  normalizeConfig, redactResponsesBody, sanitizeCheckpoints, stripMediaBlocks, stripVaultReferences,
} from "./continuation.mjs"
import { enforceTokenBudget, estimateTokens, planToolPreviews } from "./budget.mjs"
import {
  identityKey, rewriteRequestForAlias, sessionHash,
} from "./continuity.mjs"
import { normalizeOptions, parseCompactionModel } from "./options.mjs"
import { createSilentFollowupScheduler } from "./silent-followup.mjs"
import { inspectStream, probeNonStream } from "./stream.mjs"

export const CODEX_UA = "codex_cli_rs/0.178.0"
const MIN_CODEX_VERSION = [0, 178, 0]
const MAX_CALL_RETRIES = 2
const MAX_CONTEXT_RETRIES = 2
const MAX_VAULT_RETRIES = 1
const MAX_COMPACTION_RETRIES = 1
const MAX_REASONING_RETRIES = 1
const MAX_SENSITIVE_RETRIES = 1
const ZERO_USAGE = Object.freeze({ input_tokens: 0, output_tokens: 0, total_tokens: 0 })
const INTERNAL_SUMMARY_METADATA = "magpie_pirten_summary"
const INTERNAL_SUMMARY_HEADER = "x-pirten-longrun-summary"
const DEFAULT_MAGPIE_ADDR = "127.0.0.1:3425"
const MAIN_SESSION_ONLY = "LongRun 仅接收主会话和子代理的编码请求（包括结构化 Guardian 自动审批）。标题生成、采样、记忆和普通审查等后台任务请选择其他模型；自动审批如需独立模型，请在 Magpie Agents 页面配置，或将 approvals_reviewer 设为 user。"
const SENSITIVE_RETRY_PATTERN = {
  pattern: "(^|[^A-Za-z0-9])([A-Za-z0-9_+/=-]{24,})(?=$|[^A-Za-z0-9])",
  flags: "g",
  replacement: "$1[REDACTED_OPAQUE]",
}
const BUDGET_TTL_MS = 2 * 60 * 60 * 1000
const BUDGET_MAX_ENTRIES = 512
const MAX_ARCHIVED_PREFIXES = 16
const RESPONSES_PATH = `${new URL(BASE).pathname.replace(/\/+$/, "")}/responses`
const BASE_URL = new URL(BASE)
const HOP_HEADERS = new Set([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length", "content-encoding",
  "expect", "authorization", "x-api-key", "x-goog-api-key",
  "cookie", "set-cookie", "origin", "referer", "forwarded", "dnt", "proxy-connection", "x-real-ip",
])
const BOUNDARY_MESSAGES = {
  call_100: "Pirten session alias handoff was not accepted after bounded local recovery; retry with another account or start a new session.",
  turn_100: "Pirten conversation handoff was not accepted after bounded local recovery; retry with another account or start a new session.",
  context_250k: "Pirten input handoff was not accepted after bounded local recovery; retry with another account or start a new session.",
  vault_invalid: "Pirten rejected the historical context references after local cleanup; start a new session to continue.",
  compaction_unsupported: "Pirten rejected the compaction handoff after local conversion; start a new session to continue.",
  reasoning_incomplete: "Pirten rejected the reasoning settings after local cleanup; retry with reasoning enabled or start a new session.",
  sensitive_blocked: "Pirten rejected the request as sensitive after local redaction; remove real keys, private keys, or credentials and retry or start a new session.",
}

const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))
const nonempty = (value) => typeof value === "string" && value.trim().length > 0

const SUBAGENT_KINDS = new Set(["subagent", "collab_spawn", "thread_spawn", "agent_job"])
const BACKGROUND_HEADERS = ["x-openai-memgen-request", "x-openai-codex-luna-reserve"]
const BACKGROUND_KINDS = new Set([
  "thread_sample", "thread_summary",
  "thread_title", "thread_title_reconsideration", "thread_description", "title_generation", "title",
  "memory_consolidation", "memgen", "memory", "guardian", "auto_review", "guardian_review", "review",
  "commit_message", "pull_request_message", "commit_pull_request_message", "composer_predictions",
  "ambient_suggestions", "ambient_suggestion_safety", "luna_reserve", "provider_test", "connection_check",
])

function requestSource(headers, body) {
  if (/^magpie-(router|search|vision|advisor|review|action-check|translate|group-draft|image)[/]/i.test(headers.get("user-agent"))) {
    return { background: true }
  }
  // Magpie supplies the child ID. Codex's turn metadata takes precedence over a shared thread-id header.
  const sources = [metadataObject(body.client_metadata), metadataObject(body.metadata), Object.fromEntries(headers)]
    .flatMap(meta => [metadataObject(meta?.["x-codex-turn-metadata"]), meta])
    .filter(Boolean)
  const subagentHeaders = sources.map(meta => meta["x-openai-subagent"]).filter(nonempty)
  const subagentKinds = sources.map(meta => meta.subagent_kind).filter(nonempty)
  const agentKinds = [...subagentHeaders, ...subagentKinds]
  const threadSources = sources.map(meta => meta.thread_source).filter(nonempty)
  const requestKinds = sources.map(meta => meta.request_kind).filter(nonempty)
  const tasks = [...threadSources, ...requestKinds]
  const triggers = sources.map(meta => meta.turn_trigger).filter(nonempty)
  const guardianKinds = sources.map(meta => meta["x-codex-guardian"]).filter(nonempty)
  const isGuardianSubagent = kind => ["guardian", "guardian_review"].includes(kind.trim())
  const guardian = threadSources.some(kind => kind.trim() === "guardian_review")
    || triggers.some(kind => kind.trim() === "guardian_review")
    || guardianKinds.some(kind => kind.trim() === "reviewer")
  const backgroundAgent = subagentKinds.some(kind => !SUBAGENT_KINDS.has(kind.trim()))
    || subagentHeaders.some(kind => !SUBAGENT_KINDS.has(kind.trim()) && !(guardian && isGuardianSubagent(kind)))
  const backgroundTask = requestKinds.some(kind => BACKGROUND_KINDS.has(kind.trim()))
    || threadSources.some(kind => kind.trim() !== "guardian_review" && BACKGROUND_KINDS.has(kind.trim()))
  const backgroundGuardian = guardianKinds.some(kind => kind.trim() !== "reviewer")
    || triggers.some(kind => kind.trim().startsWith("guardian_") && kind.trim() !== "guardian_review")
  const backgroundTrigger = triggers.some(kind => kind.trim() !== "guardian_review" && BACKGROUND_KINDS.has(kind.trim()))
  if (sources.some(meta => BACKGROUND_HEADERS.some(name => nonempty(meta[name])))
    || backgroundAgent || backgroundTask || backgroundGuardian || backgroundTrigger) {
    return { background: true }
  }
  const childId = headers.get("x-magpie-subagent") || sources.map(meta => meta["x-magpie-subagent"]).find(nonempty)
  if (!guardian && !childId && !agentKinds.length && !tasks.some(kind => SUBAGENT_KINDS.has(kind.trim()))) return {}

  const root = headers.get("x-magpie-session") || headers.get("session-id") || headers.get("session_id")
  const threadId = childId || sources.flatMap(meta => [meta.thread_id, meta["thread-id"]])
    .find(value => nonempty(value) && value.trim() !== root)
  return guardian
    ? { guardian: true, subagent: true, threadId: threadId?.trim() }
    : { subagent: true, threadId: threadId?.trim() }
}

function hasCodingTool(tools) {
  return Array.isArray(tools) && tools.some(tool => {
    if (tool?.type === "namespace") return hasCodingTool(tool.tools)
    if (tool?.type === "function" || tool?.type === "custom") return nonempty(tool.name)
    return ["shell", "local_shell", "apply_patch", "code_interpreter"].includes(tool?.type)
  })
}

function requestIssue(source, body) {
  if (source.background) return MAIN_SESSION_ONLY
  const items = Array.isArray(body.input) ? body.input : []
  if (!nonempty(body.input) && !items.length) return "请提供完整的会话输入。"
  if (!nonempty(body.instructions) && !items.some(hasInstructions)) return "缺少编码助手指令，请恢复客户端的默认系统指令后重试。"
  if (!hasCodingTool(body.tools)
    && !items.some(item => item?.type === "additional_tools" && hasCodingTool(item.tools))) {
    return "缺少可用的编码工具，请在客户端启用文件操作或命令执行工具。"
  }
  if (body.reasoning != null && !isObject(body.reasoning)) {
    return "推理设置格式无效，请恢复 Responses API 默认设置后重试。"
  }
  if (!completeToolPairs(items)) return "工具结果缺失或与调用不匹配。请检查工具连接和权限，待结果返回后在原会话重试。"
  return null
}

function compareVersion(parts) {
  for (let index = 0; index < 3; index++) {
    const difference = Number(parts[index]) - MIN_CODEX_VERSION[index]
    if (difference !== 0) return difference > 0
  }
  return true
}

export function chooseUserAgent(current) {
  const value = String(current ?? "").trim()
  const match = /^codex_cli_rs\/(\d+)\.(\d+)\.(\d+)(?:$|[^\d.])/i.exec(value)
  return match && compareVersion(match.slice(1, 4)) ? value : CODEX_UA
}

function sameConfiguredOrigin(target) {
  return target.origin === BASE_URL.origin && target.protocol === BASE_URL.protocol
}

function cleanHeaders(source, apiKey, { json = false } = {}) {
  const outgoing = new Headers()
  for (const [name, value] of new Headers(source)) {
    const lower = name.toLowerCase()
    if (HOP_HEADERS.has(lower) || lower.startsWith("x-magpie-")
      || lower.startsWith("sec-") || lower.startsWith("x-forwarded-")) continue
    outgoing.set(name, value)
  }
  outgoing.set("authorization", `Bearer ${apiKey}`)
  outgoing.set("user-agent", chooseUserAgent(outgoing.get("user-agent")))
  outgoing.set("accept-encoding", "identity")
  if (json) outgoing.set("content-type", "application/json")
  return outgoing
}

async function requestShape(input, init = {}) {
  const request = input instanceof Request ? input : null
  const url = new URL(request ? request.url : String(input))
  const method = String(init.method ?? request?.method ?? "GET").toUpperCase()
  const headers = new Headers(request?.headers)
  if (init.headers !== undefined) {
    for (const [name, value] of new Headers(init.headers)) headers.set(name, value)
  }
  const signal = init.signal ?? request?.signal
  const body = init.body !== undefined
    ? init.body
    : request && method !== "GET" && method !== "HEAD"
      ? await request.clone().arrayBuffer()
      : undefined
  return { url, method, headers, signal, body }
}

function bodyText(body) {
  if (typeof body === "string") return body
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body)
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body)
  return null
}

function transportFailure(error, signal) {
  if (signal?.aborted) throw error
  return errorResponse("Pirten request failed before a reply arrived.", 503, "upstream_unavailable")
}

function boundaryResponse(kind) {
  return errorResponse(BOUNDARY_MESSAGES[kind], 400, "invalid_request")
}

function compactionSummaryResponse(body, summary, { source = "local", usage = ZERO_USAGE } = {}) {
  const model = typeof body.model === "string" ? body.model : ""
  const id = `resp_pirten_${source}_${Date.now().toString(36)}`
  const item = {
    id: `msg_${id}`,
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: summary, annotations: [] }],
  }
  const response = {
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model,
    output: [item],
    usage: { ...usage },
  }
  if (body.stream !== true) return Response.json(response)
  const events = [
    ["response.created", { response: { ...response, output: [] } }],
    ["response.output_item.added", { item: { ...item, content: [] } }],
    ["response.content_part.added", {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    }],
    ["response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: summary }],
    ["response.output_text.done", { item_id: item.id, output_index: 0, content_index: 0, text: summary }],
    ["response.content_part.done", { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] }],
    ["response.output_item.done", { item }],
    ["response.completed", { response }],
  ]
  const text = events
    .map(([type, payload]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`)
    .join("")
  return new Response(text, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
}

function localCompactionResponse(body, options) {
  return compactionSummaryResponse(body, buildCompactionSummary(body.input, options))
}

function messageText(item) {
  if (!isObject(item)) return ""
  if (typeof item.content === "string") return item.content
  if (!Array.isArray(item.content)) return ""
  const parts = []
  for (const block of item.content) {
    if (!isObject(block)) continue
    if ((block.type === "input_text" || block.type === "output_text" || block.type === "text")
      && typeof block.text === "string") parts.push(block.text)
  }
  return parts.join("")
}

function compactionHistoryInput(input, prompt) {
  if (typeof input === "string") {
    return isCompactionPrompt(input) || input.trim() === prompt.trim()
      ? []
      : [{ role: "user", content: input }]
  }
  if (!Array.isArray(input)) return []
  const history = input.slice()
  while (history.length) {
    const last = history.at(-1)
    if (isObject(last) && last.type === "compaction_trigger") {
      history.pop()
      continue
    }
    const text = isObject(last) && last.role === "user" ? messageText(last) : ""
    if (text && (isCompactionPrompt(text) || text.trim() === prompt.trim())) {
      history.pop()
      continue
    }
    break
  }
  return history
}

function outgoingCompactionPrompt(prompt) {
  return isCompactionPrompt(prompt)
    ? prompt.replace(
      "You are performing a CONTEXT CHECKPOINT COMPACTION.",
      "Create a context handoff checkpoint.",
    )
    : prompt
}

function modelCompactionBody(original, {
  model,
  effort,
  prompt,
  redactOptions,
  maxInputTokens,
  internalSummaryToken,
}) {
  const cleaned = redactResponsesBody(stripCompactionContext(original), redactOptions).body
  let input = compactionHistoryInput(cleaned.input, prompt)
  const modelPrompt = outgoingCompactionPrompt(prompt)
  input = sanitizeCheckpoints(input)
  input = stripVaultReferences(input)
  input = stripMediaBlocks(input)
  if (input.length) input = [buildCheckpoint(input, { sourceId: "compaction" })]
  const instructions = typeof cleaned.instructions === "string" ? cleaned.instructions : ""
  const overheadTokens = estimateTokens([instructions, modelPrompt])
  const budgeted = enforceTokenBudget(input, { overheadTokens, maxTokens: maxInputTokens })
  const finalInput = [
    ...(Array.isArray(budgeted.input) ? budgeted.input : []),
    { role: "user", content: [{ type: "input_text", text: modelPrompt }] },
  ]
  const body = {
    model,
    input: finalInput,
    stream: false,
    store: false,
    metadata: { [INTERNAL_SUMMARY_METADATA]: internalSummaryToken },
  }
  if (effort) body.reasoning = { effort }
  if (instructions.trim()) body.instructions = instructions
  return body
}

function responseSummary(payload) {
  if (!isObject(payload) || payload.error) return ""
  if (payload.status !== undefined && payload.status !== "completed") return ""
  if (payload.incomplete_details) return ""
  if (typeof payload.output_text === "string" && payload.output_text.trim()) return payload.output_text.trim()
  const parts = []
  for (const item of Array.isArray(payload.output) ? payload.output : []) {
    if (!isObject(item) || (item.type && item.type !== "message") || (item.role && item.role !== "assistant")) continue
    const blocks = typeof item.content === "string" ? [{ type: "output_text", text: item.content }] : item.content
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (!isObject(block) || typeof block.text !== "string" || !block.text) continue
      if (!block.type || block.type === "output_text" || block.type === "text") parts.push(block.text)
    }
  }
  return parts.join("\n").trim()
}

function magpieGatewayUrl() {
  const addr = String(process.env.MAGPIE_ADDR || DEFAULT_MAGPIE_ADDR).trim()
  if (!addr) return ""
  let target
  try {
    target = new URL(/^https?:\/\//i.test(addr) ? addr : `http://${addr}`)
  } catch {
    return ""
  }
  const host = target.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  const loopback = host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."))
  if (!loopback || (target.protocol !== "http:" && target.protocol !== "https:")) return ""
  return new URL("/v1/responses", `${target.origin}/`).toString()
}

function isInternalSummaryRequest(headers, body, token) {
  if (!token) return false
  if (headers.get(INTERNAL_SUMMARY_HEADER) === token) return true
  const meta = metadataObject(body.metadata)
  return meta?.[INTERNAL_SUMMARY_METADATA] === token
}

function cleanCompactionTurn(meta) {
  if (!isObject(meta)) return meta
  const copy = { ...meta }
  let changed = false
  if (copy.request_kind === "compaction") {
    delete copy.request_kind
    changed = true
  }
  if (isObject(copy.compaction)) {
    delete copy.compaction
    changed = true
  }
  return changed ? copy : meta
}

function stripCompactionMetadata(body) {
  for (const key of ["client_metadata", "metadata"]) {
    const meta = body[key]
    if (!isObject(meta)) continue
    const raw = meta["x-codex-turn-metadata"]
    if (typeof raw === "string") {
      try {
        const turn = JSON.parse(raw)
        const cleaned = cleanCompactionTurn(turn)
        if (cleaned !== turn) body[key] = { ...meta, "x-codex-turn-metadata": JSON.stringify(cleaned) }
      } catch {}
    } else if (isObject(raw)) {
      const cleaned = cleanCompactionTurn(raw)
      if (cleaned !== raw) body[key] = { ...meta, "x-codex-turn-metadata": cleaned }
    }
  }
}

function stripCompactionMetadataHeaders(headers) {
  const raw = headers.get("x-codex-turn-metadata")
  if (!raw) return
  try {
    const turn = JSON.parse(raw)
    const cleaned = cleanCompactionTurn(turn)
    if (cleaned !== turn) headers.set("x-codex-turn-metadata", JSON.stringify(cleaned))
  } catch {}
}

export function createLoader({ store, options = {} } = {}) {
  if (!store || typeof store.reserve !== "function") throw new Error("Pirten loader requires an alias store")
  const pluginOptions = normalizeOptions(options)
  const redactOptions = normalizeConfig(pluginOptions)
  const { triggerTurns, maxRetainedTurns: retainedTurns } = redactOptions
  const maxInputTokens = pluginOptions.maxInputTokens
  const streamStartupTimeoutMs = Number(pluginOptions.streamStartupTimeoutMs) > 0
    ? Number(pluginOptions.streamStartupTimeoutMs)
    : 1000
  const compactionModel = parseCompactionModel(pluginOptions.compactionModel, { field: "compactionModel" })
  const compaction = {
    mode: pluginOptions.compactionMode,
    ref: compactionModel.ref,
    effort: pluginOptions.compactionEffort,
    prompt: pluginOptions.compactionPrompt,
  }
  const internalSummaryToken = randomUUID()
  const budgets = new Map()
  const prefixes = new Map()

  const silentFollowup = createSilentFollowupScheduler({
    mode: pluginOptions.silentFollowupMode,
    idleMs: pluginOptions.silentFollowupIdleMs,
    minAssistants: pluginOptions.silentFollowupMinAssistants,
    prompts: pluginOptions.qualityRepairPrompts,
    timeoutMs: pluginOptions.qualityRepairTimeoutMs,
    cooldownMs: Number(options.silentFollowupCooldownMs) > 0
      ? Number(options.silentFollowupCooldownMs)
      : undefined,
    maxCooldownMs: Number(options.silentFollowupMaxCooldownMs) > 0
      ? Number(options.silentFollowupMaxCooldownMs)
      : undefined,
    pickPrompt: typeof options.pickSilentFollowupPrompt === "function"
      ? options.pickSilentFollowupPrompt
      : undefined,
    async dispatch({ accountKey, alias, url, headers, body, getAuth, timeoutMs }) {
      const latestAuth = await getAuth()
      if (!latestAuth || latestAuth.type !== "api" || !nonempty(latestAuth.key)) return
      const latestAccountKey = sessionHash(String(latestAuth.key))
      const redacted = redactResponsesBody(body, redactOptions).body
      const rewritten = rewriteRequestForAlias({
        headers,
        body: redacted,
        alias,
        clearTurnState: false,
      })
      stripCompactionMetadataHeaders(rewritten.headers)
      const outHeaders = cleanHeaders(rewritten.headers, latestAuth.key, { json: true })
      const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined
      let res
      try {
        res = await globalThis.fetch(url, {
          method: "POST",
          headers: outHeaders,
          body: JSON.stringify(rewritten.body),
          redirect: "manual",
          signal,
        })
      } catch {
        silentFollowup.recordUpstreamOutcome(accountKey || latestAccountKey, { networkError: true })
        return
      }
      silentFollowup.recordUpstreamOutcome(accountKey || latestAccountKey, {
        status: res.status,
        retryAfter: res.headers?.get?.("retry-after"),
      })
      if (!res.ok) {
        if (res?.body) await res.body.cancel().catch(() => {})
        return
      }
      if (res?.body) {
        const reader = res.body.getReader()
        try {
          while (!(await reader.read()).done) {}
        } finally {
          try { reader.releaseLock() } catch {}
        }
      }
    },
  })

  const pruneBudgets = () => {
    const cutoff = Date.now() - BUDGET_TTL_MS
    for (const [key, row] of budgets) if (row.until < cutoff) budgets.delete(key)
    while (budgets.size > BUDGET_MAX_ENTRIES) budgets.delete(budgets.keys().next().value)
  }

  const learnedBudget = (scope) => {
    const row = budgets.get(scope)
    if (!row) return undefined
    if (row.until < Date.now()) {
      budgets.delete(scope)
      return undefined
    }
    return row.cap
  }

  const tightenBudget = (scope, tokens) => {
    pruneBudgets()
    const floor = Math.min(48_000, maxInputTokens)
    const candidate = Math.max(floor, Math.min(maxInputTokens, Math.floor(tokens * 0.78)))
    const previous = learnedBudget(scope)
    const next = previous === undefined ? candidate : Math.min(previous, candidate)
    budgets.set(scope, { cap: next, until: Date.now() + BUDGET_TTL_MS })
    return next
  }

  // Apply the same edits to fresh arrays only after checking the full, unabridged budget.
  function applyPreviews(input, previews) {
    for (const { index, output } of previews) input[index] = { ...input[index], output }
    return input
  }

  function prepareInput(input, overheadTokens, { scope, maxTokens, forceTurns, vaultRecovery, sensitiveRecovery }) {
    const reuse = !forceTurns && !vaultRecovery && !sensitiveRecovery
    const saved = prefixes.get(scope)
    // Whether a developer instruction is repeated depends on the original tail too.
    if (reuse && saved && input.length >= saved.length
      && sessionHash(JSON.stringify(input.slice(0, saved.length))) === saved.hash) {
      const combined = saved.prefix.concat(input.slice(saved.end))
      if (countModelTurns(combined) < triggerTurns && overheadTokens + estimateTokens(combined) <= maxTokens) {
        return applyPreviews(combined, saved.previews)
      }
    }

    const folded = foldResponsesInput(input, {
      triggerTurns,
      maxRetainedTurns: forceTurns ?? retainedTurns,
      force: Boolean(forceTurns),
    })
    const budgeted = enforceTokenBudget(folded?.input ?? input, {
      overheadTokens,
      maxTokens,
      maxTailTurns: folded ? forceTurns ?? retainedTurns : undefined,
    })
    prefixes.delete(scope)
    if (reuse && budgeted.tokens <= maxTokens && (folded || budgeted.changed)) {
      // Only retain the rewritten prefix. The native tail always comes from the current request.
      const output = budgeted.input
      let tail = 0
      while (tail < output.length && output.at(-1 - tail) === input.at(-1 - tail)) tail++
      const end = input.length - tail
      const hash = sessionHash(JSON.stringify(input.slice(0, input.length)))
      const previews = planToolPreviews(output, input, budgeted.protectedRanges)
      prefixes.set(scope, { length: input.length, end, hash, prefix: output.slice(0, output.length - tail), previews })
      if (prefixes.size > MAX_ARCHIVED_PREFIXES) prefixes.delete(prefixes.keys().next().value)
      return applyPreviews(output, previews)
    }
    return budgeted.input
  }

  function prepareBody(original, recovery) {
    const { vaultRecovery, sensitiveRecovery } = recovery
    const redactForAttempt = sensitiveRecovery
      ? { ...redactOptions, redactPatterns: [SENSITIVE_RETRY_PATTERN, ...redactOptions.redactPatterns] }
      : redactOptions
    const next = { ...redactResponsesBody(original, redactForAttempt).body }
    const stringInput = typeof next.input === "string"
    if (stringInput || Array.isArray(next.input)) {
      let input = stringInput ? [{ role: "user", content: next.input }] : next.input
      if (vaultRecovery) input = stripVaultReferences(input)
      const overheadTokens = estimateTokens([next.instructions ?? "", next.tools ?? []])
      const prepared = prepareInput(input, overheadTokens, recovery)
      next.input = stringInput ? prepared[0].content : sanitizeCheckpoints(prepared)
    }
    const include = Array.isArray(next.include) ? next.include : []
    if (!include.includes("reasoning.encrypted_content")) next.include = [...include, "reasoning.encrypted_content"]
    stripCompactionMetadata(next)
    delete next.previous_response_id
    delete next.conversation
    return next
  }

  async function directFetch(shape, apiKey) {
    try {
      return await globalThis.fetch(shape.url, {
        method: shape.method,
        headers: cleanHeaders(shape.headers, apiKey),
        body: shape.body,
        redirect: "manual",
        signal: shape.signal,
      })
    } catch (error) {
      return transportFailure(error, shape.signal)
    }
  }

  async function modelCompactionResponse(original, shape) {
    const fallback = () => localCompactionResponse(original, redactOptions)
    let body
    try {
      body = modelCompactionBody(original, {
        model: compaction.ref,
        effort: compaction.effort,
        prompt: compaction.prompt,
        redactOptions,
        maxInputTokens,
        internalSummaryToken,
      })
    } catch {
      return fallback()
    }
    const url = magpieGatewayUrl()
    if (!url) return fallback()
    const headers = new Headers({
      authorization: "Bearer magpie",
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": chooseUserAgent(""),
      [INTERNAL_SUMMARY_HEADER]: internalSummaryToken,
    })
    let response
    try {
      response = await globalThis.fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal: shape.signal,
      })
    } catch (error) {
      if (shape.signal?.aborted) throw shape.signal.reason ?? error
      return fallback()
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return fallback()
    }
    let payload
    try {
      payload = await response.json()
    } catch (error) {
      if (shape.signal?.aborted) throw shape.signal.reason ?? error
      return fallback()
    }
    const summary = responseSummary(payload)
    if (!summary) return fallback()
    return compactionSummaryResponse(original, summary, {
      source: "model",
      usage: ZERO_USAGE,
    })
  }

  async function fetchResponses(shape, getAuth) {
    let current = await getAuth()
    if (!current || current.type !== "api" || !nonempty(current.key)) {
      return errorResponse("Pirten API key is missing; sign in again.", 401, "sign_in_required", { signIn: "expired" })
    }
    const text = bodyText(shape.body)
    let original = metadataObject(text)
    if (!original) return errorResponse("Responses 请求需要有效的 JSON 对象。", 400, "invalid_request")

    if (isInternalSummaryRequest(shape.headers, original, internalSummaryToken)) {
      return localCompactionResponse(original, redactOptions)
    }
    const source = requestSource(shape.headers, original)
    if (isCompactionRequest(original, shape.headers, shape.url.pathname)) {
      if (source.background) {
        return errorResponse(MAIN_SESSION_ONLY, 400, "invalid_request")
      }
      return compaction.mode === "model"
        ? modelCompactionResponse(original, shape)
        : localCompactionResponse(original, redactOptions)
    }

    const issue = requestIssue(source, original)
    if (issue) return errorResponse(issue, 400, "invalid_request")
    const identity = identityKey(shape.headers, original, source)
    original = stripCompactionContext(original)
    if (Array.isArray(original.input)) original.input = stripMediaBlocks(original.input)
    const accountKey = sessionHash(String(current.key))
    const scope = `${accountKey}\0${identity}`
    const releaseRequest = silentFollowup.beginRequest(scope)
    try {
      const recovery = { scope, maxTokens: learnedBudget(scope) ?? maxInputTokens }
      let prepared = prepareBody(original, recovery)
      let callRetries = 0
      let turnRetried = false
      let contextRetries = 0
      let vaultRetries = 0
      let compactionRetries = 0
      let reasoningRetries = 0
      let sensitiveRetries = 0
      const reservation = store.reserve(scope)
      let alias = reservation.alias
      let clearTurnState = reservation.rotated

      const rotate = () => {
        const next = store.reserve(scope, { force: true, previousAlias: alias })
        alias = next.alias
        clearTurnState = true
      }

      const refreshAuth = async () => {
        current = await getAuth()
        return Boolean(current && current.type === "api" && nonempty(current.key))
      }

      for (;;) {
        const activeAccountKey = sessionHash(String(current.key))
        const rewritten = rewriteRequestForAlias({
          headers: shape.headers,
          body: prepared,
          alias,
          clearTurnState,
        })
        stripCompactionMetadataHeaders(rewritten.headers)
        const headers = cleanHeaders(rewritten.headers, current.key, { json: true })
        let response
        try {
          response = await globalThis.fetch(shape.url, {
            method: "POST",
            headers,
            body: JSON.stringify(rewritten.body),
            redirect: "manual",
            signal: shape.signal,
          })
        } catch (error) {
          if (!shape.signal?.aborted) {
            silentFollowup.recordUpstreamOutcome(activeAccountKey, { networkError: true })
          }
          return transportFailure(error, shape.signal)
        }

        const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
        let inspected
        try {
          inspected = contentType.includes("text/event-stream")
            ? await inspectStream(response, { peek: true, startupTimeoutMs: streamStartupTimeoutMs })
            : response.ok
              ? { response, limit: null }
              : await probeNonStream(response)
        } catch (error) {
          if (shape.signal?.aborted) throw error
          silentFollowup.recordUpstreamOutcome(activeAccountKey, { status: 503 })
          return errorResponse("Pirten request failed before a reply arrived.", 503, "upstream_unavailable")
        }

        if (response.ok && inspected.truncated) {
          if (inspected.response?.body) await inspected.response.body.cancel().catch(() => {})
          if (shape.signal?.aborted) throw shape.signal.reason ?? new Error("request aborted")
          silentFollowup.recordUpstreamOutcome(activeAccountKey, { status: 503 })
          return errorResponse("Pirten stream ended before any output arrived.", 503, "upstream_unavailable")
        }
        if (!inspected.limit) {
          silentFollowup.recordUpstreamOutcome(activeAccountKey, {
            status: response.status,
            retryAfter: response.headers.get("retry-after"),
          })
          if (response.ok && silentFollowup.isEligible({
            scope,
            accountKey: activeAccountKey,
            source,
            input: rewritten.body.input,
            rawInput: original.input,
          })) {
            return silentFollowup.wrapResponse({
              response: inspected.response,
              contentType,
              scope,
              accountKey: activeAccountKey,
              alias,
              url: shape.url,
              headers: shape.headers,
              body: rewritten.body,
              getAuth,
            })
          }
          return inspected.response
        }
        if (inspected.response?.body) await inspected.response.body.cancel().catch(() => {})
        const kind = inspected.limit

        if (kind === "vault_invalid") {
          if (vaultRetries >= MAX_VAULT_RETRIES) return boundaryResponse(kind)
          vaultRetries++
          recovery.vaultRecovery = true
        } else if (kind === "reasoning_incomplete") {
          if (reasoningRetries >= MAX_REASONING_RETRIES) return boundaryResponse(kind)
          reasoningRetries++
          recovery.vaultRecovery = true
        } else if (kind === "compaction_unsupported") {
          if (compactionRetries >= MAX_COMPACTION_RETRIES) return boundaryResponse(kind)
          compactionRetries++
        } else if (kind === "sensitive_blocked") {
          if (sensitiveRetries >= MAX_SENSITIVE_RETRIES) return boundaryResponse(kind)
          sensitiveRetries++
          recovery.sensitiveRecovery = true
        } else if (kind === "call_100") {
          if (callRetries >= MAX_CALL_RETRIES) return boundaryResponse(kind)
          callRetries++
        } else if (kind === "turn_100") {
          if (turnRetried) return boundaryResponse(kind)
          turnRetried = true
          recovery.forceTurns = 4
        } else if (kind === "context_250k") {
          if (contextRetries >= MAX_CONTEXT_RETRIES) return boundaryResponse(kind)
          contextRetries++
          const learned = tightenBudget(scope, estimateTokens(prepared))
          recovery.maxTokens = Math.max(4000, Math.min(Math.floor(recovery.maxTokens * 0.62), learned))
          recovery.forceTurns = turnRetried || contextRetries > 1 ? 4 : 8
        } else {
          return boundaryResponse(kind)
        }
        if (kind === "call_100" || kind === "turn_100" || kind === "context_250k") rotate()
        if (kind !== "call_100" && kind !== "compaction_unsupported") prepared = prepareBody(original, recovery)
        if (!(await refreshAuth())) {
          return errorResponse("Pirten API key is missing; sign in again.", 401, "sign_in_required", { signIn: "expired" })
        }
      }
    } finally {
      releaseRequest()
    }
  }

  return async function loader(getAuth) {
    const auth = await getAuth()
    if (!auth || auth.type !== "api" || !nonempty(auth.key)) return {}
    return {
      baseURL: BASE,
      apiKey: auth.key,
      headers: {},
      async fetch(input, init = {}) {
        const shape = await requestShape(input, init)
        if (!sameConfiguredOrigin(shape.url)) {
          return errorResponse("Pirten request target is outside the configured API origin.", 400, "invalid_request")
        }
        if (shape.method === "POST" && (shape.url.pathname === RESPONSES_PATH
          || shape.url.pathname === `${RESPONSES_PATH}/compact`)) {
          return fetchResponses(shape, getAuth)
        }
        const fresh = await getAuth()
        if (!fresh || fresh.type !== "api" || !nonempty(fresh.key)) {
          return errorResponse("Pirten API key is missing; sign in again.", 401, "sign_in_required", { signIn: "expired" })
        }
        return directFetch(shape, fresh.key)
      },
    }
  }
}
