import { BASE, NEON_BASE, NEON_ID, isNeonAuth } from "./context.mjs"
import { randomUUID } from "node:crypto"
import { isIP } from "node:net"
import { debuglog, isDeepStrictEqual } from "node:util"
import { errorResponse } from "./http.mjs"
import {
  alignSharedPrefix, buildCompactionSummary, checkpoint as buildCheckpoint, completeToolPairs, countModelTurns, countRealUserTurns, foldResponsesInput, hasInstructions,
  compactedSummary, expandCompactionItems, inspectResponsesBody, isAgentsInstruction, isCompactionPrompt, isCompactionRequest, isPairedToolOutput, isRealUserMessage, metadataObject,
  recentExchanges, redactRefs, safeFoldCut, stripCompactionContext,
  normalizeConfig, redactResponsesBody, sanitizeCheckpoints, stripMediaBlocks, stripVaultReferences,
} from "./continuation.mjs"
import { compactModelToolOutputs, enforceTokenBudget, estimateTokens, planToolPreviews } from "./budget.mjs"
import {
  bindingIdentities, identityKey, rewriteRequestForAlias, sessionHash, stringifyHeaderJson,
} from "./continuity.mjs"
import {
  createBindingCache, discoverAccountBindings, mergeEffectiveProfiles,
} from "./account-binding.mjs"
import {
  isAccountKeyPaused, keyDisplayHint, matchAccountProfile, matchPausedKey, normalizeOptions, parseCompactionModel,
} from "./options.mjs"
import { readBrowserAuthToken } from "./browser-local-storage.mjs"
import { createCacheMetricsTracker } from "./cache-metrics.mjs"
import { createSilentFollowupScheduler, observeSseCompletion } from "./silent-followup.mjs"
import { inspectStream, probeNonStream } from "./stream.mjs"

export const CODEX_UA = "codex_cli_rs/0.178.0"
const MIN_CODEX_VERSION = [0, 178, 0]
const WARN_AFTER_REQUESTS = 70
const HANDOFF_AFTER_REQUESTS = 75
const TOOL_HANDOFF_DEADLINE = 90
const MIN_HANDOFF_ASSISTANTS = 15
const MAX_CONTEXT_RETRIES = 2
const MAX_VAULT_RETRIES = 1
const MAX_COMPACTION_RETRIES = 1
const MAX_REASONING_RETRIES = 1
const MAX_SENSITIVE_SESSION_RETRIES = 1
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
const LOCAL_ANCHORS_MAX = 12_000
const PAUSED_KEY_COOLDOWN_SEC = 600
const RESPONSES_PATH = `${new URL(BASE).pathname.replace(/\/+$/, "")}/responses`
const BASE_URL = new URL(BASE)
const NEON_PATH = new URL(NEON_BASE).pathname + "/models/" + NEON_ID + ":"
const HOP_HEADERS = new Set([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length", "content-encoding",
  "expect", "authorization", "x-api-key", "x-goog-api-key",
  "cookie", "set-cookie", "origin", "referer", "forwarded", "dnt", "proxy-connection", "x-real-ip",
])
const BOUNDARY_MESSAGES = {
  call_100: "Pirten 已结束本会话的调用。请保留工作进度，在新会话中用任务摘要和下一步请求继续。",
  turn_100: "Pirten 已结束本会话的对话。请保留工作进度，在新会话中用任务摘要和下一步请求继续。",
  handoff_mismatch: "LongRun 无法核对本次历史与已保存的交接点。请在原会话中发送下一步请求，或用任务摘要开启新会话。",
  context_250k: "压缩后 Pirten 仍无法容纳本次输入。请缩短工具输出或在新会话中用任务摘要继续。",
  vault_invalid: "Pirten rejected the historical context references after local cleanup; start a new session to continue.",
  compaction_unsupported: "Pirten rejected the compaction handoff after local conversion; start a new session to continue.",
  reasoning_incomplete: "Pirten rejected the reasoning settings after local cleanup; retry with reasoning enabled or start a new session.",
  sensitive_blocked: "Pirten rejected the request as sensitive or containing auth-header code after local redaction; remove those snippets and retry or start a new session.",
  restricted_content: "Pirten 已中止当前上游会话（restricted_content，检测到企业内部项目或版权限制内容，账号未受影响）。该会话已冻结；LongRun 不会轮换 alias 重试，以免连续产生 fail。请清理版权/保密声明、私有域名或组织信息后，在独立个人项目中新开会话继续。可在发请求前把 contentGuardMode 设为 \"block\" 或 \"redact\" 减少再次触线。",
}

const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))
const nonempty = (value) => typeof value === "string" && value.trim().length > 0
const debug = debuglog("pirten-longrun")

const SUBAGENT_KINDS = new Set(["subagent", "collab_spawn", "thread_spawn", "agent_job"])
const SUBAGENT_DISABLED_MESSAGE = "LongRun 已关闭子代理支持（allowSubagents=false），请直接在当前主会话中完成全部任务以保持上下文连贯与高缓存命中率。如需临时启用，可在 LongRun 设置中开启「子代理支持」。"
export const SUBAGENT_TOOL_NAMES = Object.freeze(new Set([
  "spawn_agent",
  "send_input",
  "wait",
  "wait_agent",
  "close_agent",
  "resume_agent",
  "list_agents",
  "collab_spawn",
  "spawn_agents_on_csv",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "swarm",
  "subagent",
  "agent",
  "task",
  "dispatch_agent",
  "delegate_task",
]))

export function isSubagentToolName(name) {
  const normalized = String(name ?? "").trim().toLowerCase()
  return Boolean(normalized && SUBAGENT_TOOL_NAMES.has(normalized))
}

// Deterministic, order-preserving tool filter so Prompt Cache prefix stays byte-stable across turns.
export function stripSubagentTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return tools
  let changed = false
  const out = []
  for (const tool of tools) {
    if (!isObject(tool)) {
      out.push(tool)
      continue
    }
    if (tool.type === "namespace" && Array.isArray(tool.tools)) {
      const filtered = stripSubagentTools(tool.tools)
      if (filtered !== tool.tools) {
        changed = true
        if (filtered.length > 0) out.push({ ...tool, tools: filtered })
      } else {
        out.push(tool)
      }
      continue
    }
    if (isSubagentToolName(tool.name)) {
      changed = true
      continue
    }
    out.push(tool)
  }
  return changed ? out : tools
}

export function stripSubagentToolsFromBody(body) {
  if (!isObject(body)) return body
  let next = body
  let changed = false
  if (Array.isArray(body.tools)) {
    const filtered = stripSubagentTools(body.tools)
    if (filtered !== body.tools) {
      next = { ...next, tools: filtered }
      changed = true
    }
  }
  if (Array.isArray(body.input)) {
    let inputChanged = false
    const nextInput = []
    for (const item of body.input) {
      if (isObject(item) && item.type === "additional_tools" && Array.isArray(item.tools)) {
        const filtered = stripSubagentTools(item.tools)
        if (filtered !== item.tools) {
          inputChanged = true
          if (filtered.length > 0) nextInput.push({ ...item, tools: filtered })
          continue
        }
      }
      nextInput.push(item)
    }
    if (inputChanged) {
      next = changed ? { ...next, input: nextInput } : { ...body, input: nextInput }
      changed = true
    }
  }
  return next
}

export function stripGeminiSubagentTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return tools
  let changed = false
  const out = []
  for (const tool of tools) {
    if (!isObject(tool) || !Array.isArray(tool.functionDeclarations)) {
      out.push(tool)
      continue
    }
    const kept = tool.functionDeclarations.filter(decl => !isSubagentToolName(decl?.name))
    if (kept.length !== tool.functionDeclarations.length) {
      changed = true
      if (kept.length > 0) {
        out.push({ ...tool, functionDeclarations: kept })
      } else {
        const rest = { ...tool }
        delete rest.functionDeclarations
        if (Object.keys(rest).length > 0) out.push(rest)
      }
      continue
    }
    out.push(tool)
  }
  return changed ? out : tools
}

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
    return { background: "user-agent=magpie" }
  }
  // Magpie supplies the child ID. Codex's turn metadata takes precedence over a shared thread-id header.
  const sources = [metadataObject(body.client_metadata), metadataObject(body.metadata), Object.fromEntries(headers)]
    .flatMap(meta => [metadataObject(meta?.["x-codex-turn-metadata"]), meta])
    .filter(Boolean)
  const values = field => {
    const kinds = sources.map(meta => meta[field]).filter(nonempty).map(value => value.trim())
    if (debug.enabled) {
      for (const kind of kinds) {
        const known = BACKGROUND_KINDS.has(kind) || SUBAGENT_KINDS.has(kind) || kind === "reviewer"
        debug("%s=%s", field, known ? kind : "other")
      }
    }
    return kinds
  }
  const threadSources = values("thread_source")
  const requestKinds = values("request_kind")
  const triggers = values("turn_trigger")
  const guardianKinds = values("x-codex-guardian")
  const guardian = threadSources.includes("guardian_review") || triggers.includes("guardian_review")
    || guardianKinds.includes("reviewer")
  // Secondary markers can corroborate a reviewer, but cannot turn an ordinary review into one.
  const blocked = (field, kind) => ({ background: field + "=" + (BACKGROUND_KINDS.has(kind) ? kind : "other") })
  for (const name of BACKGROUND_HEADERS) {
    if (sources.some(meta => nonempty(meta[name]))) return { background: name }
  }
  let subagent = false
  for (const field of ["x-openai-subagent", "subagent_kind"]) {
    for (const kind of values(field)) {
      if (guardian && (kind === "guardian" || kind === "guardian_review")) continue
      if (!SUBAGENT_KINDS.has(kind)) return blocked(field, kind)
      subagent = true
    }
  }
  for (const kind of requestKinds) {
    if (guardian && (kind === "guardian_review" || kind === "auto_review")) continue
    if (BACKGROUND_KINDS.has(kind)) return blocked("request_kind", kind)
  }
  for (const kind of threadSources) {
    if (kind !== "guardian_review" && BACKGROUND_KINDS.has(kind)) return blocked("thread_source", kind)
  }
  if (guardianKinds.some(kind => kind !== "reviewer")) return { background: "x-codex-guardian=other" }
  for (const kind of triggers) {
    if (kind !== "guardian_review" && (kind.startsWith("guardian_") || BACKGROUND_KINDS.has(kind))) {
      return blocked("turn_trigger", kind)
    }
  }
  const childId = headers.get("x-magpie-subagent") || sources.map(meta => meta["x-magpie-subagent"]).find(nonempty)
  if (!guardian && !childId && !subagent && ![...threadSources, ...requestKinds].some(kind => SUBAGENT_KINDS.has(kind))) return {}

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

function requestIssue(body) {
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

function neonUserAgent(headers) {
  const caller = headers.get("x-magpie-caller-agent")?.toLowerCase()
  const ua = headers.get("user-agent") || ""
  const openCode = /^opencode[/]/i.test(ua)
  if (caller === "opencode" || (!caller && openCode)) {
    return openCode ? ua : "opencode/stable/2.6.7/opencode"
  }
  const gemini = /^GeminiCLI[/]/i.test(ua)
  if (caller === "gemini" || (!caller && gemini)) {
    return gemini ? ua : `GeminiCLI/0.74.1/${NEON_ID}`
  }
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

function sensitiveResponse(original, options, { sessionBlocked = false, rotated = false } = {}) {
  const hits = []
  redactResponsesBody(original, options, hits)
  debug("sensitive_blocked(%s): %s", sessionBlocked ? "session" : "request", hits.join(", ") || "no local match")
  const detail = hits.length
    ? "本地脱敏命中（字段、规则、字符数）：" + hits.join("，") + "。请核查对应片段，命中规则无法确认是否为真实凭据。"
    : "本地规则未命中，可能是上游误判。请检查最近的工具输出和认证代码。"
  if (sessionBlocked) {
    const retryNote = rotated ? "已执行强脱敏并轮换上游会话重试 1 次，仍被拦截。" : ""
    return errorResponse(
      "Pirten 已中止当前上游会话（sensitive_blocked，会话级敏感拦截，账号未受影响）。"
        + retryNote + detail
        + "请清理相关内容后新开会话，或在 Magpie 切换模型继续。redactSecrets=false 仅关闭本地内置文本规则，上游仍会检查。",
      400,
      "invalid_request",
    )
  }
  return errorResponse("Pirten 拦截了请求（sensitive_blocked）。" + detail
    + "可在 Magpie 切换模型继续。redactSecrets=false 仅关闭本地内置文本规则，上游仍会检查。", 400, "invalid_request")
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

const LEGACY_AGENTS_INSTRUCTION_RE = /^#\s+AGENTS\.md\s+instructions(?:\s+for\s+[^\r\n]+)?(?:\r?\n|$)/

function isLegacyAgentsInstruction(item) {
  if (!isObject(item) || item.role !== "user") return false
  const text = messageText(item).trim()
  return LEGACY_AGENTS_INSTRUCTION_RE.test(text) && text.includes("<INSTRUCTIONS>")
}

function isSessionInstruction(item) {
  return item?.role === "system" || item?.role === "developer" || item?.type === "additional_tools" || isAgentsInstruction(item)
}

function isLegacySessionInstruction(item) {
  return isSessionInstruction(item) || isLegacyAgentsInstruction(item)
}

// Codex may retain earlier user prompts before its summary. Never skip an assistant or tool item.
function compactionPrefix(input) {
  let retainedPrompts = false
  for (const [index, item] of input.entries()) {
    if (isSessionInstruction(item)) continue
    if (item?.role !== "user") break
    const summary = compactedSummary(item)
    if (summary) return { index, summary, retainedPrompts }
    retainedPrompts = true
  }
  return null
}

function handoffSummaryHash(summary) {
  return sessionHash(redactRefs(String(summary ?? "").trim()))
}

function matchingCompaction(input, summaryHash) {
  if (!summaryHash) return null
  const prefix = compactionPrefix(input)
  if (!prefix || handoffSummaryHash(prefix.summary) !== summaryHash) return null
  if (!prefix.retainedPrompts) return input
  return [...input.slice(0, prefix.index).filter(isSessionInstruction), ...input.slice(prefix.index)]
}

// Empty reasoning references may disappear when the client restores its history.
function replayItem(item) {
  return item?.type !== "reasoning"
    || item.summary?.some(part => typeof part?.text === "string" && part.text.length > 0)
}

function taskHash(items) {
  return sessionHash(messageText(items.find(isRealUserMessage)))
}

function toolReplayHash(prefix) {
  const items = stripVaultReferences(prefix).map(item => {
    if (!item?.id || (!item.role && !item.call_id)) return item // id may be the only tool pairing key
    const { id, ...stable } = item
    return stable
  })
  return sessionHash(JSON.stringify(items, (_, value) => {
    if (!isObject(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
  }))
}

// Start with the task summary and the last complete parallel tool group. The client
// may append more groups later, so reconstruct only through the recorded output.
function toolHandoff(input, items, index, options, previous, allowLegacyRecovery = false) {
  let prefix = items.slice(0, index + 1)
  const hash = sessionHash(JSON.stringify(prefix))
  let boundary = previous
  if (!previous) {
    const stable = prefix.filter(replayItem)
    const replay = { index: stable.length - 1, hash: toolReplayHash(stable), taskHash: taskHash(stable) }
    boundary = { index, hash, replay }
  } else if (hash !== previous.hash) {
    if (previous.replay) {
      prefix = items.filter(replayItem).slice(0, previous.replay.index + 1)
      if (toolReplayHash(prefix) !== previous.replay.hash) {
        // Cross-version compatibility: v0.1.39 treated merged AGENTS.md + user prompt messages as
        // session instructions; re-verify exact SHA-256 replay hash under that legacy filter view.
        const legacyPrefix = input
          .filter(item => !isLegacySessionInstruction(item) && replayItem(item))
          .slice(0, previous.replay.index + 1)
        if (legacyPrefix.length === previous.replay.index + 1 && toolReplayHash(legacyPrefix) === previous.replay.hash) {
          prefix = legacyPrefix
        } else {
          return null
        }
      }
    } else if (!allowLegacyRecovery || !Number.isSafeInteger(index) || index < 0 || index >= items.length) {
      return null
    }
  }
  if (!isPairedToolOutput(prefix.at(-1))) return null
  const safe = []
  if (!completeToolPairs(prefix, safe)) return null
  const start = safe.lastIndexOf(true, prefix.length - 1)
  if (start <= 0 || start === prefix.length - 1) return null
  const history = prefix.slice(0, start)
  if (!history.some(item => isRealUserMessage(item) || compactedSummary(item))) return null
  const summary = buildCompactionSummary(history, options)
  const from = input.indexOf(prefix[start])
  const end = input.indexOf(prefix.at(-1)) + 1
  return {
    boundary,
    input: [
      ...input.slice(0, from).filter(isSessionInstruction),
      ...expandCompactionItems([{ type: "compaction_summary", summary }]),
      ...stripVaultReferences(input.slice(from, end)),
      ...input.slice(end),
    ],
  }
}

// Bind the new session to both the summary and the actual request, even for repeated "continue" prompts.
function prepareHandoff(input, options, previous, allowLegacyRecovery = false) {
  const items = input.filter(item => !isSessionInstruction(item))
  const index = previous?.index ?? items.length - 1
  const request = items[index]
  if (previous?.replay || isPairedToolOutput(request)) {
    return toolHandoff(input, items, index, options, previous, allowLegacyRecovery)
  }
  if (!isRealUserMessage(request)) return null
  const history = items.slice(0, index)
  if (!completeToolPairs(history)) return null
  const summary = history.length ? buildCompactionSummary(history, options) : ""
  const boundary = { index, hash: sessionHash(JSON.stringify([summary, messageText(request)])) }
  if (!summary) return { input, boundary }
  const context = summary + "\n\n## Current request\n\n"
  const content = typeof request.content === "string"
    ? context + request.content
    : [{ type: "input_text", text: context }, ...request.content]
  const position = input.indexOf(request)
  const instructions = input.slice(0, position).filter(isSessionInstruction)
  return { input: [...instructions, { ...request, content }, ...input.slice(position + 1)], boundary }
}

function handoffInput(input, boundary, options, allowLegacyRecovery = false) {
  if (!boundary || !Array.isArray(input)) return input
  const handoff = prepareHandoff(input, options, boundary, allowLegacyRecovery)
  if (handoff?.boundary.hash === boundary.hash) return handoff.input
  return matchingCompaction(input, boundary.summaryHash)
}

function summaryHandoff(input, summaryHash, options) {
  if (!Array.isArray(input) || !summaryHash) return null
  const items = input.filter(item => !isSessionInstruction(item))
  const request = items.at(-1)
  if (!isRealUserMessage(request) || !completeToolPairs(items.slice(0, -1))) return null
  const prefix = compactionPrefix(input)
  if (!prefix || handoffSummaryHash(prefix.summary) !== summaryHash) return null
  const prepared = matchingCompaction(input, summaryHash)
  if (!prepared) return null
  // A deferred handoff can have new work after the summary. Archive it with the old segment.
  if (prepared.filter(item => !isSessionInstruction(item)).length > 2) return prepareHandoff(input, options)
  return {
    input: prepared,
    boundary: {
      index: 0,
      hash: sessionHash(JSON.stringify([prefix.summary, messageText(request)])),
      summaryHash,
    },
  }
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
  if (!isCompactionPrompt(prompt)) return prompt
  return prompt.replace(
    "You are performing a CONTEXT CHECKPOINT COMPACTION.",
    "Create a context handoff checkpoint.",
  ) + "\n\nPreserve exact file paths, key symbols edited or inspected, commands/tests already run with their pass/fail status, explicit user constraints or prohibitions, and exact remaining steps so the next turn does not lose context."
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
  input = compactModelToolOutputs(input)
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

function hybridCompactionSummary(generated, input, options) {
  const anchors = buildCompactionSummary(input, options, LOCAL_ANCHORS_MAX)
  return `${anchors}\n\n## Model handoff summary\n\n${generated}`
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

function webAccountIdentity(candidate) {
  if (!candidate) return ""
  const direct = candidate.userId ?? candidate.user_id ?? candidate.uid
  if (direct !== undefined && direct !== null && String(direct).trim()) {
    return `uid:${String(direct).trim()}`
  }
  const token = String(candidate.token || "").trim()
  const parts = token.split(".")
  if (parts.length >= 2) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
      const claim = payload?.user_id ?? payload?.userId ?? payload?.uid ?? payload?.sub
      if (claim !== undefined && claim !== null && String(claim).trim()) {
        return `uid:${String(claim).trim()}`
      }
    } catch {}
  }
  return token ? `token:${token}` : ""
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
    const value = body[key]
    const asString = typeof value === "string"
    const meta = asString ? metadataObject(value) : isObject(value) ? value : null
    if (!meta) continue
    const raw = meta["x-codex-turn-metadata"]
    let next = null
    if (typeof raw === "string") {
      try {
        const turn = JSON.parse(raw)
        const cleaned = cleanCompactionTurn(turn)
        if (cleaned !== turn) next = { ...meta, "x-codex-turn-metadata": JSON.stringify(cleaned) }
      } catch {}
    } else if (isObject(raw)) {
      const cleaned = cleanCompactionTurn(raw)
      if (cleaned !== raw) next = { ...meta, "x-codex-turn-metadata": cleaned }
    }
    if (next) body[key] = asString ? JSON.stringify(next) : next
  }
}

function stripCompactionMetadataHeaders(headers) {
  const raw = headers.get("x-codex-turn-metadata")
  if (!raw) return
  try {
    const turn = JSON.parse(raw)
    const cleaned = cleanCompactionTurn(turn)
    if (cleaned !== turn) headers.set("x-codex-turn-metadata", stringifyHeaderJson(cleaned))
  } catch {}
}

export function createLoader({ store, options = {}, panelDir = "" } = {}) {
  if (!store || typeof store.reserve !== "function") throw new Error("Pirten loader requires an alias store")
  const pluginOptions = normalizeOptions(options)
  const cacheMetrics = createCacheMetricsTracker({
    stateDir: store.dir || "",
    panelDir: panelDir || options.panelDir || "",
  })
  const redactOptions = normalizeConfig(pluginOptions)
  const strongOptions = { ...redactOptions, redactPatterns: [SENSITIVE_RETRY_PATTERN, ...redactOptions.redactPatterns] }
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
  const compacted = new Map()
  const recovered = new Map()
  const loadedAccounts = new Map()
  const profileAuthCache = new Map()
  const webAccountOwners = new Map()
  const PROFILE_CHECK_TTL_MS = 60_000
  const AUTO_DISCOVER_COOLDOWN_MS = Number(options.autoDiscoverCooldownMs) > 0
    ? Number(options.autoDiscoverCooldownMs)
    : 60_000
  const bindingCache = createBindingCache({ stateDir: store.dir, persist: Boolean(store.file) })
  const autoDiscoverAccountProfiles = options.autoDiscoverAccountProfiles === false
    || options.autoDiscoverAccountProfiles === null
    ? null
    : typeof options.autoDiscoverAccountProfiles === "function"
      ? options.autoDiscoverAccountProfiles
      : (params) => discoverAccountBindings(params)
  let inFlightDiscovery = null
  const failedDiscoveryByKey = new Map()
  const verifyBrowserProfileAuth = typeof options.verifyBrowserProfileAuth === "function"
    ? options.verifyBrowserProfileAuth
    : (profile) => readBrowserAuthToken({ browserProfile: profile })

  const effectiveAccountProfiles = () => mergeEffectiveProfiles(
    bindingCache.getProfiles(),
    pluginOptions.accountProfiles,
  )

  const registerObservedAccount = (apiKey) => {
    const accountKey = sessionHash(String(apiKey))
    const hint = keyDisplayHint(apiKey)
    loadedAccounts.set(accountKey, hint)
    store.registerAccount?.(accountKey, hint)
    return { accountKey, hint }
  }

  const knownAccountCount = () => {
    const ids = new Set(loadedAccounts.keys())
    for (const row of store.knownAccounts?.() || []) ids.add(row.accountKey)
    return ids.size
  }

  const requireProfileMapping = () => {
    if (!pluginOptions.strictAccountBinding) return false
    return knownAccountCount() >= 2
      || Object.keys(pluginOptions.accountProfiles || {}).length > 0
      || Object.keys(bindingCache.getProfiles()).length > 0
  }

  const tryAutoDiscoverProfile = async (apiKey, accountKey, hint, suffix) => {
    if (!autoDiscoverAccountProfiles) return
    const nowMs = Date.now()
    const failedAt = failedDiscoveryByKey.get(accountKey) || 0
    if (nowMs - failedAt < AUTO_DISCOVER_COOLDOWN_MS) return
    if (!inFlightDiscovery) {
      inFlightDiscovery = Promise.resolve()
        .then(() => autoDiscoverAccountProfiles({
          apiKey,
          accountKey,
          keyHint: hint,
          targetKeySuffix: suffix,
        }))
        .then((result) => {
          if (result && isObject(result.profiles) && Object.keys(result.profiles).length > 0) {
            bindingCache.merge(result.profiles, result.metaByKey || {})
          }
          return result
        })
        .catch(() => null)
        .finally(() => { inFlightDiscovery = null })
    }
    await inFlightDiscovery
    const afterMatch = matchAccountProfile(apiKey, accountKey, effectiveAccountProfiles())
    if (!afterMatch) {
      failedDiscoveryByKey.set(accountKey, Date.now())
    } else {
      failedDiscoveryByKey.delete(accountKey)
    }
  }

  const pausedKeyResponse = (apiKey, accountKey, hint) => {
    const matched = matchPausedKey(apiKey, accountKey, pluginOptions.pausedKeys)
    if (!matched) return null
    const retryAfterSec = PAUSED_KEY_COOLDOWN_SEC
    const resetsAt = Math.floor(Date.now() / 1000) + retryAfterSec
    return errorResponse(
      `LongRun 已暂停使用账号 ${hint}（命中 pausedKeys: ${matched}，未向 Pirten 发送请求）。` +
      `Magpie 将自动切换到其他可用 key；如需恢复，请在 LongRun 设置面板或 plugins.json 的 pausedKeys 中取消暂停。`,
      429,
      "rate_limited",
      {
        "retry-after": String(retryAfterSec),
        errorFields: {
          resets_at: resetsAt,
          resets_in_seconds: retryAfterSec,
        },
      },
    )
  }

  const checkProfileMapping = async (apiKey, accountKey, hint) => {
    if (!requireProfileMapping()) return null
    const suffix = String(apiKey ?? "").trim().slice(-4).toLowerCase() || "xxxx"
    let matched = matchAccountProfile(apiKey, accountKey, effectiveAccountProfiles())
    if (!matched) {
      await tryAutoDiscoverProfile(apiKey, accountKey, hint, suffix)
      matched = matchAccountProfile(apiKey, accountKey, effectiveAccountProfiles())
    }
    if (!matched) {
      return errorResponse(
        `LongRun 多账号严格绑定已拦截：检测到多个 Pirten API key，但账号 ${hint} 尚未映射浏览器 Profile（自动对齐未能唯一确认该账号），已拒绝路由。` +
        `请在 Magpie 插件设置面板或 plugins.json 的 accountProfiles 中配置 1 对 1 映射（例如 {"${suffix}": "Chrome/Profile 2"}），` +
        `并在对应浏览器 Profile 登录 https://free.pirten.com/quality。可运行 npm run pirten-quality -- --map-accounts 查看建议映射。`,
        400,
        "invalid_request",
      )
    }
    if (matched.conflict) {
      return errorResponse(
        `LongRun 多账号严格绑定已拦截：账号 ${hint} 命中了多个冲突的 accountProfiles 映射，已拒绝路由。请修正 accountProfiles，确保每把 key 唯一对应一个浏览器 Profile。`,
        400,
        "invalid_request",
      )
    }
    const profileKey = matched.profile.toLowerCase()
    const nowMs = Date.now()
    let cached = profileAuthCache.get(profileKey)
    if (!cached || nowMs - cached.checkedAt >= PROFILE_CHECK_TTL_MS) {
      let candidate = null
      try {
        candidate = verifyBrowserProfileAuth(matched.profile)
      } catch {
        candidate = null
      }
      cached = { checkedAt: nowMs, candidate }
      profileAuthCache.set(profileKey, cached)
    }
    const candidate = cached.candidate
    if (!candidate || !nonempty(candidate.token)) {
      return errorResponse(
        `LongRun 多账号严格绑定已拦截：账号 ${hint} 映射的浏览器 Profile「${matched.profile}」中未找到 https://free.pirten.com 登录态，已拒绝路由。` +
        `请在对应 Chrome/Edge Profile 打开 https://free.pirten.com/quality 登录，或更正 accountProfiles 配置。`,
        400,
        "invalid_request",
      )
    }
    const expired = Boolean(candidate.expired || (candidate.exp && candidate.exp * 1000 <= nowMs))
    if (expired) {
      return errorResponse(
        `LongRun 多账号严格绑定已拦截：账号 ${hint} 映射的浏览器 Profile「${matched.profile}」登录态已过期（${candidate.expiresAt || "expired"}），已拒绝路由。` +
        `请在对应浏览器 Profile 重新登录 https://free.pirten.com/quality。`,
        400,
        "invalid_request",
      )
    }
    const webIdentity = webAccountIdentity(candidate)
    const webTokenHash = sessionHash(webIdentity || String(candidate.token))
    const existingWebOwner = webAccountOwners.get(webTokenHash)
    if (existingWebOwner && existingWebOwner.accountKey !== accountKey) {
      return errorResponse(
        `LongRun 多账号严格绑定已拦截：账号 ${hint} 与账号 ${existingWebOwner.hint} 映射到了同一个 Pirten 网页登录态（Profile「${matched.profile}」），已拒绝路由。` +
        `请为每把 key 在独立浏览器 Profile 中分别登录对应的 Pirten 账号。`,
        400,
        "invalid_request",
      )
    }
    webAccountOwners.set(webTokenHash, { accountKey, hint, profile: matched.profile })
    return null
  }
  const writeQualityGuardLog = typeof options.qualityGuardLog === "function"
    ? options.qualityGuardLog
    : (event) => {
        try {
          console.error(JSON.stringify({
            level: event.action === "failed" || event.action === "account_blocked" ? "warn" : "info",
            at: new Date().toISOString(),
            plugin: "pirten-longrun",
            event: "quality_guard",
            ...event,
          }))
        } catch {}
      }
  const emitQualityGuardEvent = (event) => {
    if (!isObject(event)) return
    const { scope, accountKey, alias, previousAlias, ...fields } = event
    const record = { ...fields }
    if (scope) record.session = sessionHash(String(scope)).slice(0, 12)
    if (accountKey) record.account = String(accountKey).slice(0, 12)
    if (alias) record.alias = sessionHash(alias).slice(0, 12)
    if (previousAlias) record.previousAlias = sessionHash(previousAlias).slice(0, 12)
    try {
      writeQualityGuardLog(record)
    } catch {}
  }

  const contentGuardHits = (body) => pluginOptions.contentGuardMode === "block"
    ? inspectResponsesBody(body, pluginOptions).hits
    : []
  const contentGuardResponse = (body) => {
    const hits = contentGuardHits(body)
    if (!hits.length) return null
    debug("content_guard_blocked: %s", hits.join(", "))
    return errorResponse(
      "LongRun 出站内容守卫已在本地拦截（content_guard_blocked，未发送到 Pirten，账号未受影响）。"
        + "命中（字段、规则、字符数）：" + hits.join("，") + "。"
        + "请清理版权/保密声明、私有域名、组织关键词或私有仓库标记，或调整 contentGuardTerms / contentGuardPatterns；"
        + "也可将 contentGuardMode 设为 \"redact\" 或 \"off\"。",
      400,
      "invalid_request",
    )
  }

  const silentFollowup = createSilentFollowupScheduler({
    mode: pluginOptions.silentFollowupMode,
    idleMs: pluginOptions.silentFollowupIdleMs,
    minAssistants: pluginOptions.silentFollowupMinAssistants,
    prompts: pluginOptions.qualityRepairPrompts,
    timeoutMs: pluginOptions.qualityRepairTimeoutMs,
    onEvent: emitQualityGuardEvent,
    cooldownMs: Number(options.silentFollowupCooldownMs) > 0
      ? Number(options.silentFollowupCooldownMs)
      : undefined,
    maxCooldownMs: Number(options.silentFollowupMaxCooldownMs) > 0
      ? Number(options.silentFollowupMaxCooldownMs)
      : undefined,
    pickPrompt: typeof options.pickSilentFollowupPrompt === "function"
      ? options.pickSilentFollowupPrompt
      : undefined,
    async dispatch({ scope, accountKey, alias, url, headers, body, getAuth, timeoutMs }) {
      const silentRequest = silentFollowup.beginRequest(scope)
      try {
      const latestAuth = await getAuth()
      if (!latestAuth || latestAuth.type !== "api" || !nonempty(latestAuth.key) || isNeonAuth(latestAuth)) {
        return { ok: false, error: "no_credentials" }
      }
      const latestAccountKey = sessionHash(String(latestAuth.key))
      if (accountKey && latestAccountKey !== accountKey) {
        return { ok: false, error: "account_changed" }
      }
      if (matchPausedKey(latestAuth.key, latestAccountKey, pluginOptions.pausedKeys)) {
        return { ok: false, error: "account_paused" }
      }
      const redacted = redactResponsesBody(body, redactOptions).body
      if (contentGuardHits(redacted).length) return { ok: false, error: "content_guard_blocked" }
      const outHeaders = cleanHeaders(headers, latestAuth.key, { json: true })
      const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined
      let res
      try {
        res = await globalThis.fetch(url, {
          method: "POST",
          headers: outHeaders,
          body: JSON.stringify(redacted),
          redirect: "manual",
          signal,
        })
      } catch {
        silentFollowup.recordUpstreamOutcome(latestAccountKey || accountKey, { networkError: true })
        return { ok: false, error: "network_error" }
      }
      let retryAfter = res.headers?.get?.("retry-after")
      if (!res.ok) {
        let errorText = ""
        try {
          const inspected = await probeNonStream(res)
          errorText = inspected.errorText ?? ""
          retryAfter = inspected.response?.headers?.get?.("retry-after") ?? retryAfter
          if (inspected.response?.body) await inspected.response.body.cancel().catch(() => {})
        } catch {
          if (res?.body) await res.body.cancel().catch(() => {})
        }
        silentFollowup.recordUpstreamOutcome(latestAccountKey || accountKey, {
          status: res.status,
          retryAfter,
          errorText,
        })
        return { ok: false, status: res.status, error: "http_error" }
      }
      const drain = async (body) => {
        if (!body) return
        const reader = body.getReader()
        try {
          while (!(await reader.read()).done) {}
        } finally {
          try { reader.releaseLock() } catch {}
        }
      }
      const contentType = String(res.headers?.get?.("content-type") ?? "").toLowerCase()
      if (contentType.includes("text/event-stream")) {
        let completed = false
        const observed = observeSseCompletion(res, {
          onFinish: (payload) => { completed = Boolean(payload) },
        })
        await drain(observed.body)
        if (!completed) return { ok: false, status: res.status, error: "stream_error" }
      } else {
        await drain(res.body)
      }
      silentFollowup.recordUpstreamOutcome(latestAccountKey || accountKey, {
        status: res.status,
        retryAfter,
      })
      return { ok: true, status: res.status }
      } finally {
        silentRequest.release()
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

  function prepareInput(input, overheadTokens, recovery) {
    const { scope, maxTokens, forceTurns, vaultRecovery, sensitiveRecovery } = recovery
    const reuse = !forceTurns && !vaultRecovery && !sensitiveRecovery
    const saved = prefixes.get(scope)
    // Whether a developer instruction is repeated depends on the original tail too.
    if (reuse && saved && input.length >= saved.length
      && sessionHash(JSON.stringify(input.slice(0, saved.length))) === saved.hash) {
      const combined = saved.prefix.concat(input.slice(saved.end))
      if (countModelTurns(combined) < triggerTurns && overheadTokens + estimateTokens(combined) <= maxTokens) {
        recovery.rewriteReason = ""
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
    recovery.rewriteReason = folded ? "folded" : (budgeted.changed ? "budget_trimmed" : "")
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
    const redactForAttempt = sensitiveRecovery ? strongOptions : redactOptions
    const filteredOriginal = pluginOptions.allowSubagents ? original : stripSubagentToolsFromBody(original)
    const next = { ...redactResponsesBody(filteredOriginal, redactForAttempt).body }
    const stringInput = typeof next.input === "string"
    if (stringInput || Array.isArray(next.input)) {
      let input = stringInput ? [{ role: "user", content: next.input }] : next.input
      if (recovery.omitBefore) input = sanitizeCheckpoints(input, recovery.omitBefore)
      if (vaultRecovery) input = stripVaultReferences(input)
      input = alignSharedPrefix(input)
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

  // Replay only the successful edits to an unchanged prefix, never to newly appended evidence.
  function recoverPrefix(input, alias) {
    const saved = recovered.get(alias)
    if (!saved || saved.until < Date.now() || !Array.isArray(input) || input.length < saved.length) return { input }
    const prefix = input.slice(0, saved.length)
    if (sessionHash(JSON.stringify(prefix)) !== saved.hash) return { input }
    const clean = redactResponsesBody({ input: prefix }, strongOptions).body.input
    return {
      input: sanitizeCheckpoints(clean, saved.omitBefore).concat(input.slice(saved.length)),
      omitBefore: saved.omitBefore,
    }
  }

  function sensitiveOmitCut(input) {
    if (!Array.isArray(input)) return 0
    // Keep the latest tool group in a long single-user task, or all results after a new request.
    const latest = input.findLastIndex(isRealUserMessage)
    const cut = latest > 0 && input.slice(0, latest).some(item => !isSessionInstruction(item))
      ? latest : safeFoldCut(input, 1)
    return cut || 0
  }

  function retrySensitive(original, recovery, previous) {
    if (!recovery.sensitiveRecovery) {
      recovery.sensitiveRecovery = true
      const stronger = prepareBody(original, recovery)
      if (!isDeepStrictEqual(stronger, previous)) return stronger
    }
    const input = original.input
    if (!Array.isArray(input) || recovery.omitBefore) return null
    const cut = sensitiveOmitCut(input)
    if (!cut) return null
    recovery.omitBefore = cut
    const reduced = prepareBody(original, recovery)
    return isDeepStrictEqual(reduced, previous) ? null : reduced
  }

  function retrySensitiveSession(original, recovery) {
    recovery.sensitiveRecovery = true
    if (Array.isArray(original.input) && !recovery.omitBefore) {
      const cut = sensitiveOmitCut(original.input)
      if (cut) recovery.omitBefore = cut
    }
    return prepareBody(original, recovery)
  }

  async function directFetch(shape, headers) {
    try {
      return await globalThis.fetch(shape.url, {
        method: shape.method,
        headers,
        body: shape.body,
        redirect: "manual",
        signal: shape.signal,
      })
    } catch (error) {
      return transportFailure(error, shape.signal)
    }
  }

  function checkSessionOwner(ownerIds, accountKey, keyHint) {
    if (!pluginOptions.strictAccountBinding) return null
    for (const id of ownerIds) {
      const owner = store.ownerOf?.(id)
      if (owner && owner.accountKey !== accountKey) {
        const ownerLabel = owner.keyHint || owner.accountKey.slice(0, 6)
        const ownerPaused = isAccountKeyPaused(owner.keyHint || "", pluginOptions.pausedKeys, owner.accountKey)
        const pausedNote = ownerPaused
          ? `原账号 ${ownerLabel} 当前已暂停使用（pausedKeys: ${ownerPaused}），请在 LongRun 设置取消暂停后再继续，或新开会话使用其他可用 key。`
          : `请保持原账号继续，或新开会话后再使用其他 key。`
        return errorResponse(
          `LongRun 会话严格绑定已拦截：该会话已绑定到账号 ${ownerLabel}，拒绝跨 key 路由到 ${keyHint}（防止切碎会话造成低质量记录）。${pausedNote}`,
          400,
          "invalid_request",
        )
      }
    }
    return null
  }

  async function fetchNeon(shape, key) {
    const { url, headers } = shape
    if (shape.method !== "POST" || !["streamGenerateContent", "generateContent", "countTokens"]
      .some(action => url.pathname === NEON_PATH + action)) {
      return errorResponse("请用 Gemini 原生接口请求 " + NEON_ID + "。", 404, "model_not_found")
    }
    const geminiUA = neonUserAgent(headers)
    if (!geminiUA) return errorResponse("Pirten Neon 分组仅支持 OpenCode 和 Gemini CLI。", 403, "invalid_request")
    const body = metadataObject(bodyText(shape.body))
    if (!body) return errorResponse("Gemini 请求需要有效的 JSON 对象。", 400, "invalid_request")
    const source = requestSource(headers, body)
    if (source.background) return errorResponse(MAIN_SESSION_ONLY, 400, "invalid_request")
    if (source.subagent && !pluginOptions.allowSubagents) {
      debug("subagent blocked (neon): allowSubagents=false")
      return errorResponse(SUBAGENT_DISABLED_MESSAGE, 400, "invalid_request")
    }
    const counting = url.pathname.endsWith(":countTokens")
    const request = counting && body.generateContentRequest ? body.generateContentRequest : body
    if (!pluginOptions.allowSubagents && Array.isArray(request.tools)) {
      const filteredTools = stripGeminiSubagentTools(request.tools)
      if (filteredTools !== request.tools) {
        if (filteredTools.length > 0) request.tools = filteredTools
        else delete request.tools
      }
    }
    if (request.model && request.model !== NEON_ID && request.model !== "models/" + NEON_ID) {
      return errorResponse("当前分组仅提供 " + NEON_ID + "。", 404, "model_not_found")
    }
    if (!Array.isArray(request.contents) || !request.contents.length) {
      return errorResponse("请提供 Gemini 会话内容 contents。", 400, "invalid_request")
    }
    for (const content of request.contents) {
      if (!Array.isArray(content?.parts)) return errorResponse("Gemini 消息缺少 parts 数组。", 400, "invalid_request")
      content.parts = content.parts.map(part => part?.inlineData || part?.fileData
        ? { text: "[media omitted: Pirten accepts text only]" } : part)
    }
    const outgoing = new Headers({
      "x-goog-api-key": key,
      "user-agent": geminiUA,
      "content-type": "application/json",
      "accept-encoding": "identity",
    })
    const session = headers.get("x-magpie-session") || headers.get("x-opencode-session-id")
      || headers.get("x-opencode-session") || headers.get("x-session-id")
    let neonAlias = ""
    if (session && !counting) {
      const sessionIdentity = `gemini\0${session}`
      const accountKey = sessionHash(key)
      const keyHint = keyDisplayHint(key)
      const conflict = checkSessionOwner([sessionIdentity], accountKey, keyHint)
      if (conflict) return conflict
      const scope = `${accountKey}\0${sessionIdentity}\0${source.threadId || ""}`
      const { alias } = store.reserve(scope, { sessionIdentity, accountKey, keyHint })
      neonAlias = alias
      outgoing.set("x-session-id", alias)
      if (geminiUA.toLowerCase().startsWith("opencode/")) outgoing.set("x-opencode-session", alias)
    }
    url.searchParams.delete("key")
    const redactedNeonBody = redactResponsesBody(body, redactOptions).body
    shape.body = JSON.stringify(redactedNeonBody)
    const neonTurn = !counting
      ? cacheMetrics.beginTurn({ alias: neonAlias, model: NEON_ID, body: redactedNeonBody })
      : null
    const neonRes = await directFetch(shape, outgoing)
    if (neonTurn && neonRes?.ok) {
      const ct = (neonRes.headers.get("content-type") ?? "").toLowerCase()
      if (!ct.includes("text/event-stream") && typeof neonRes.clone === "function") {
        void neonRes.clone().json()
          .then((payload) => cacheMetrics.recordTurn(neonTurn, payload))
          .catch(() => cacheMetrics.recordTurn(neonTurn, null))
      }
    }
    return neonRes
  }

  function countTurns(input, base) {
    return {
      userTurns: (base?.userTurns ?? 0) + countRealUserTurns(input),
      assistantTurns: (base?.assistantTurns ?? 0) + countModelTurns(input),
    }
  }

  function tailHash(alias, item) {
    return sessionHash(JSON.stringify([alias, item]))
  }

  function retainedItem(item) {
    if (item.role === "user") return isRealUserMessage(item)
    return !isSessionInstruction(item) && item.type !== "reasoning"
  }

  // Count the archived prefix once, even if the client retained part of the restored tail.
  function restoreHistory(input, session) {
    const matched = Array.isArray(input) && matchingCompaction(input, session?.pendingHandoff)
    if (!matched) return { input, turns: countTurns(input) }
    const index = matched.findIndex(item => !isSessionInstruction(item))
    const suffix = matched.slice(index + 1)
    const hashes = session.compactTurns?.tailHashes ?? []
    const replay = suffix.filter(retainedItem).slice(0, hashes.length)
    const clean = redactResponsesBody({ input: replay }, redactOptions).body
    const incoming = stripVaultReferences(clean.input).map(item => tailHash(session.alias, item))
    const overlap = hashes.findIndex((hash, start) =>
      hash === incoming[0] && hashes.slice(start).every((value, i) => value === incoming[i]))
    const repeated = overlap < 0 ? 0 : hashes.length - overlap
    const end = repeated ? suffix.indexOf(replay[repeated - 1]) + 1 : 0
    const turns = countTurns(suffix.slice(end), session.compactTurns)
    const saved = compacted.get(session.alias)
    if (!saved || saved.until < Date.now() || saved.summaryHash !== session.pendingHandoff) {
      return { input: matched, turns }
    }
    const missing = saved.items.slice(0, saved.items.length - repeated)
    const restored = [...matched.slice(0, index + 1), ...missing, ...suffix]
    return { input: completeToolPairs(restored) ? restored : matched, turns }
  }

  function rememberHistory(original, scope, session, summary, summaryHash = handoffSummaryHash(summary)) {
    if (!session || !Array.isArray(original.input)) return
    const history = compactionHistoryInput(stripMediaBlocks(stripCompactionContext(original).input), compaction.prompt)
    const current = handoffInput(history, session.handoff, redactOptions, pluginOptions.allowLegacyHandoffRecovery)
    if (!current) return
    const clean = redactResponsesBody({ input: current }, redactOptions).body
    const { input, turns } = restoreHistory(clean.input, session)
    const items = retainedHistory(input)
    const tailHashes = items.map(item => tailHash(session.alias, item))
    store.markPendingHandoff(scope, session.alias, summaryHash, { ...turns, tailHashes })
    compacted.delete(session.alias)
    if (!items.length) return
    compacted.set(session.alias, { summaryHash, items, until: Date.now() + BUDGET_TTL_MS })
    if (compacted.size > MAX_ARCHIVED_PREFIXES) compacted.delete(compacted.keys().next().value)
  }

  function retainedHistory(input) {
    const start = safeFoldCut(input, retainedTurns)
    if (start === null) return []
    const exchanges = recentExchanges(input)
    const items = input.filter((item, index) => index < start ? exchanges.has(index) : retainedItem(item))
    const cleaned = stripVaultReferences(items)
    const maxTokens = Math.min(48_000, maxInputTokens)
    const tail = enforceTokenBudget(cleaned, { maxTokens })
    return tail.tokens <= maxTokens && completeToolPairs(tail.input) ? tail.input : []
  }

  async function modelSummary(original, shape) {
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
      return ""
    }
    const url = magpieGatewayUrl()
    if (!url) return ""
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
      return ""
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return ""
    }
    let payload
    try {
      payload = await response.json()
    } catch (error) {
      if (shape.signal?.aborted) throw shape.signal.reason ?? error
      return ""
    }
    return responseSummary(payload)
  }

  async function fetchResponses(shape, current, getAuth) {
    const text = bodyText(shape.body)
    let original = metadataObject(text)
    if (!original) return errorResponse("Responses 请求需要有效的 JSON 对象。", 400, "invalid_request")
    if (original.model === NEON_ID) return errorResponse("请使用 Neon 分组密钥和 Gemini 原生接口。", 404, "model_not_found")

    if (isInternalSummaryRequest(shape.headers, original, internalSummaryToken)) {
      return compactionSummaryResponse(original, buildCompactionSummary(original.input, redactOptions))
    }
    const { accountKey, hint: keyHint } = registerObservedAccount(current.key)
    const pausedError = pausedKeyResponse(current.key, accountKey, keyHint)
    if (pausedError) return pausedError
    const source = requestSource(shape.headers, original)
    if (source.background) {
      debug("background: %s", source.background)
      return errorResponse(MAIN_SESSION_ONLY + " 来源判定：" + source.background, 400, "invalid_request")
    }
    if (source.subagent && !pluginOptions.allowSubagents) {
      debug("subagent blocked: allowSubagents=false")
      return errorResponse(SUBAGENT_DISABLED_MESSAGE, 400, "invalid_request")
    }
    debug("source=%s", source.guardian ? "guardian_review" : source.subagent ? "subagent" : "main")
    const identity = identityKey(shape.headers, original, source)
    const ownerIds = bindingIdentities(shape.headers, original, source)
    const profileError = await checkProfileMapping(current.key, accountKey, keyHint)
    if (profileError) return profileError
    const conflict = checkSessionOwner(ownerIds, accountKey, keyHint)
    if (conflict) return conflict
    const scope = `${accountKey}\0${identity}`
    if (isCompactionRequest(original, shape.headers, shape.url.pathname)) {
      const session = store.current(scope)
      original.input = recoverPrefix(original.input, session?.alias).input
      const generated = compaction.mode === "model" && await modelSummary(original, shape)
      const summary = generated
        ? hybridCompactionSummary(generated, original.input, redactOptions)
        : buildCompactionSummary(original.input, redactOptions)
      const summaryHash = handoffSummaryHash(summary)
      rememberHistory(original, scope, session, summary, summaryHash)
      return compactionSummaryResponse(original, summary, { source: generated ? "model" : "local" })
    }

    if (!pluginOptions.allowSubagents) {
      original = stripSubagentToolsFromBody(original)
    }
    const issue = requestIssue(original)
    if (issue) return errorResponse(issue, 400, "invalid_request")
    original = stripCompactionContext(original)
    if (Array.isArray(original.input)) original.input = stripMediaBlocks(original.input)
    const guarded = contentGuardResponse(original)
    if (guarded) return guarded
    const transcript = original.input
    const foreground = silentFollowup.beginRequest(scope)
    try {
      const session = store.current(scope)
      const items = Array.isArray(transcript) ? transcript : [{ role: "user", content: transcript }]
      const currentInput = handoffInput(transcript, session?.handoff, redactOptions, pluginOptions.allowLegacyHandoffRecovery)
      const { input, turns } = restoreHistory(currentInput ?? transcript, session)
      const request = items.findLast(item => !isSessionInstruction(item))
      const newRequest = isRealUserMessage(request)
      const requestHash = newRequest ? sessionHash(JSON.stringify([scope, turns, messageText(request)])) : undefined
      // The incoming request only counts in the session that receives it.
      const previousTurns = { ...turns, userTurns: turns.userTurns - Number(newRequest) }
      const boundary = { scope, accountKey, source, input, ...(currentInput && previousTurns) }
      const reserve = (previousAlias, handoff, reason) => {
        const previous = store.current(scope)
        const next = store.reserve(scope, {
          force: Boolean(reason), previousAlias, handoff, requestHash,
          sessionIdentity: identity, ownerIdentities: ownerIds, accountKey, keyHint,
        })
        if (reason && previous?.alias === previousAlias && next.alias !== previousAlias) {
          silentFollowup.boundary({
            ...boundary, action: "handoff", reason, previousAlias, alias: next.alias, requestCount: previous.count,
          })
          compacted.delete(previousAlias)
          prefixes.delete(scope)
        }
        return next
      }

      let initial
      let reason
      const ready = previousTurns.userTurns >= 2 && previousTurns.assistantTurns >= MIN_HANDOFF_ASSISTANTS
      if (!currentInput) {
        // An unverified replay can only start a separate segment at a fresh user request.
        const { replay, index } = session.handoff
        const history = items.filter(item => !isSessionInstruction(item) && replayItem(item))
        const legacyHistory = items.filter(item => !isLegacySessionInstruction(item) && replayItem(item))
        const taskMatches = !replay || replay.taskHash === taskHash(history) || replay.taskHash === taskHash(legacyHistory)
        if (!newRequest || source.guardian || previousTurns.userTurns < 1 || !history.some(isPairedToolOutput)
          || history.length - 1 <= (replay?.index ?? index) || !taskMatches
          || history.some(item => compactedSummary(item) !== null)) {
          return boundaryResponse("handoff_mismatch")
        }
        initial = prepareHandoff(items, redactOptions)
        if (!initial) return boundaryResponse("handoff_mismatch")
        reason = "history_changed"
      } else if (!session && compactionPrefix(items)) {
        initial = newRequest && prepareHandoff(items, redactOptions)
        if (!initial) return errorResponse("首次接入 Pirten 时缺少压缩后的新请求。请在新会话中用任务摘要和下一步请求继续。", 400, "invalid_request")
      } else if (!source.guardian && newRequest && requestHash !== session?.lastRequestHash) {
        const pending = summaryHandoff(transcript, session?.pendingHandoff, redactOptions)
        if (pending) reason = "compaction"
        else if (session?.count >= HANDOFF_AFTER_REQUESTS) reason = "request_limit"
        else if (turns.assistantTurns >= triggerTurns) reason = "turn_limit"
        if (reason && session && !ready) {
          silentFollowup.boundary({
            ...boundary, action: "handoff_deferred", reason, alias: session.alias, requestCount: session.count,
          })
        } else if (reason) {
          initial = pending ?? prepareHandoff(items, redactOptions)
        }
      } else if (!source.guardian && session && isPairedToolOutput(request)) {
        // Leave room for a second question, but never depend on it to finish a tool loop.
        const limit = ready ? HANDOFF_AFTER_REQUESTS : TOOL_HANDOFF_DEADLINE
        if (session.count >= limit) {
          reason = "tool_limit"
          initial = prepareHandoff(items, redactOptions)
        }
      }
      let handedOff = Boolean(session && initial)
      const reservation = reserve(session?.alias, initial?.boundary, handedOff ? reason : undefined)
      if (initial && reservation.handoff?.hash !== initial.boundary.hash) return boundaryResponse("handoff_mismatch")
      let activeHandoff = reservation.handoff
      let alias = reservation.alias
      let clearTurnState = reservation.rotated
      let reusedSession = !clearTurnState
      original.input = initial?.input ?? input
      let guardTurns = initial ? countTurns(original.input) : turns
      if (!initial && session?.count === WARN_AFTER_REQUESTS - 1 && turns.userTurns === 1) {
        silentFollowup.boundary({
          ...boundary, ...turns, action: "handoff_warning", reason: "single_user", alias, requestCount: WARN_AFTER_REQUESTS,
        })
      }
      const rawInput = original.input
      const restored = recoverPrefix(rawInput, alias)
      original.input = restored.input
      const recovery = { scope, maxTokens: learnedBudget(scope) ?? maxInputTokens }
      let prepared = prepareBody(original, recovery)
      let contextRetries = 0
      let vaultRetries = 0
      let compactionRetries = 0
      let reasoningRetries = 0
      let sensitiveSessionRetries = 0
      let sawSensitiveSessionBlock = false

      for (;;) {
        const guardedPrepared = contentGuardResponse(prepared)
        if (guardedPrepared) return guardedPrepared
        const activeAccountKey = sessionHash(String(current.key))
        const rewritten = rewriteRequestForAlias({
          headers: shape.headers,
          body: prepared,
          alias,
          clearTurnState,
        })
        stripCompactionMetadataHeaders(rewritten.headers)
        const headers = cleanHeaders(rewritten.headers, current.key, { json: true })
        const rewriteReason = handedOff
          ? "handoff"
          : (recovery.sensitiveRecovery ? "sensitive_redacted" : (recovery.rewriteReason || ""))
        const cacheTurn = cacheMetrics.beginTurn({
          alias,
          model: rewritten.body?.model || "",
          body: rewritten.body,
          rewriteReason,
        })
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
          if (response.ok && recovery.sensitiveRecovery && !handedOff && Array.isArray(rawInput)) {
            recovered.set(alias, {
              length: rawInput.length,
              hash: sessionHash(JSON.stringify(rawInput)),
              omitBefore: recovery.omitBefore ?? restored.omitBefore,
              until: Date.now() + BUDGET_TTL_MS,
            })
            if (recovered.size > MAX_ARCHIVED_PREFIXES) recovered.delete(recovered.keys().next().value)
          }
          const deferredSseRecovery = response.ok
            && contentType.includes("text/event-stream")
            && Boolean(silentFollowup.accountState(activeAccountKey))
          if (!deferredSseRecovery) {
            silentFollowup.recordUpstreamOutcome(activeAccountKey, {
              status: response.status,
              retryAfter: inspected.response?.headers?.get("retry-after") ?? response.headers.get("retry-after"),
              errorText: inspected.errorText ?? "",
            })
          }
          if (response.ok) {
            const guardArgs = {
              scope,
              alias,
              turns: guardTurns,
              accountKey: activeAccountKey,
              source,
              input: rewritten.body.input,
              rawInput: original.input,
            }
            const onComplete = (payload) => {
              if (deferredSseRecovery && payload) {
                silentFollowup.recordUpstreamOutcome(activeAccountKey, { status: response.status })
              }
              cacheMetrics.recordTurn(cacheTurn, payload)
            }
            if (foreground.isCurrent() && store.current(scope)?.alias === alias && silentFollowup.shouldObserve(guardArgs)) {
              return silentFollowup.wrapResponse({
                response: inspected.response,
                contentType,
                scope,
                accountKey: activeAccountKey,
                alias,
                url: shape.url,
                headers: rewritten.headers,
                body: rewritten.body,
                getAuth,
                args: guardArgs,
                onComplete,
              })
            }
            if (contentType.includes("text/event-stream")) {
              return silentFollowup.trackStream(observeSseCompletion(inspected.response, { onFinish: onComplete }))
            }
            if (typeof inspected.response?.clone === "function") {
              void inspected.response.clone().json()
                .then((payload) => cacheMetrics.recordTurn(cacheTurn, payload))
                .catch(() => cacheMetrics.recordTurn(cacheTurn, null))
            } else {
              cacheMetrics.recordTurn(cacheTurn, null)
            }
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
          clearTurnState = true
        } else if (kind === "sensitive_blocked") {
          const sessionBlocked = Boolean(inspected.sessionBlocked)
          if (sessionBlocked) {
            sawSensitiveSessionBlock = true
            const alreadyRedacted = Boolean(recovery.sensitiveRecovery)
            const nextPrepared = retrySensitiveSession(original, recovery)
            const changed = !isDeepStrictEqual(nextPrepared, prepared)
            const canRotate = sensitiveSessionRetries < MAX_SENSITIVE_SESSION_RETRIES
              && (changed || reusedSession || alreadyRedacted)
            if (!canRotate) {
              return sensitiveResponse(original, strongOptions, {
                sessionBlocked: true,
                rotated: sensitiveSessionRetries > 0,
              })
            }
            const next = reserve(alias, activeHandoff, kind)
            if (next.alias === alias) {
              return sensitiveResponse(original, strongOptions, {
                sessionBlocked: true,
                rotated: sensitiveSessionRetries > 0,
              })
            }
            alias = next.alias
            guardTurns = countTurns(original.input)
            clearTurnState = true
            reusedSession = false
            sensitiveSessionRetries++
            prepared = nextPrepared
          } else {
            prepared = retrySensitive(original, recovery, prepared)
            if (!prepared) {
              return sensitiveResponse(original, strongOptions, {
                sessionBlocked: sawSensitiveSessionBlock,
                rotated: sensitiveSessionRetries > 0,
              })
            }
          }
        } else if (kind === "call_100" || kind === "turn_100") {
          if (handedOff) return boundaryResponse(kind)
          const handoff = prepareHandoff(items, redactOptions)
          if (!handoff) return boundaryResponse(kind)
          const next = reserve(alias, handoff.boundary, kind)
          if (next.handoff?.hash !== handoff.boundary.hash) return boundaryResponse("handoff_mismatch")
          original.input = Array.isArray(transcript) ? handoff.input : transcript
          recovery.omitBefore = 0
          activeHandoff = next.handoff
          guardTurns = countTurns(original.input)
          alias = next.alias
          clearTurnState = true
          reusedSession = false
          handedOff = true
        } else if (kind === "context_250k") {
          if (contextRetries >= MAX_CONTEXT_RETRIES) return boundaryResponse(kind)
          contextRetries++
          const learned = tightenBudget(scope, estimateTokens(prepared))
          recovery.maxTokens = Math.max(4000, Math.min(Math.floor(recovery.maxTokens * 0.62), learned))
          recovery.forceTurns = retainedTurns
        } else {
          return boundaryResponse(kind)
        }
        if (kind !== "compaction_unsupported" && kind !== "sensitive_blocked") prepared = prepareBody(original, recovery)
        current = await getAuth()
        const authError = checkAuth(current, false)
        if (authError) return authError
        const retryPaused = pausedKeyResponse(current.key, sessionHash(String(current.key)), keyDisplayHint(current.key))
        if (retryPaused) return retryPaused
        if (pluginOptions.strictAccountBinding && sessionHash(String(current.key)) !== accountKey) {
          return errorResponse(
            `LongRun 会话严格绑定已拦截：重试前检测到账号从 ${keyHint} 切换到了 ${keyDisplayHint(current.key)}，已中止跨 key 重试。请保持原账号或新开会话。`,
            400,
            "invalid_request",
          )
        }
      }
    } finally {
      foreground.release()
    }
  }

  function checkAuth(auth, neon) {
    if (!auth || auth.type !== "api" || !nonempty(auth.key)) {
      return errorResponse("缺少 Pirten API 密钥，请重新登录并粘贴有效的 API key。", 401, "sign_in_required", { signIn: "expired" })
    }
    if (isNeonAuth(auth) !== neon) {
      return errorResponse("Pirten 密钥分组已变更，请刷新模型列表后重试。", 403, "invalid_request")
    }
    return null
  }

  const loaderFn = async function loader(getAuth) {
    const auth = await getAuth()
    if (!auth || auth.type !== "api" || !nonempty(auth.key)) return {}
    const neon = isNeonAuth(auth)
    if (!neon) registerObservedAccount(auth.key)
    return {
      baseURL: neon ? NEON_BASE : BASE,
      apiKey: auth.key,
      headers: {},
      async fetch(input, init = {}) {
        const shape = await requestShape(input, init)
        if (shape.url.origin !== BASE_URL.origin || shape.url.protocol !== BASE_URL.protocol) {
          return errorResponse("Pirten request target is outside the configured API origin.", 400, "invalid_request")
        }
        const fresh = await getAuth()
        const authError = checkAuth(fresh, neon)
        if (authError) return authError
        if (neon) {
          const neonPaused = pausedKeyResponse(fresh.key, sessionHash(String(fresh.key)), keyDisplayHint(fresh.key))
          if (neonPaused) return neonPaused
          return fetchNeon(shape, fresh.key)
        }
        const path = shape.url.pathname
        if (path.startsWith("/v1beta/") || path.startsWith(BASE_URL.pathname + "/models/" + NEON_ID + ":")) {
          return errorResponse("请使用 Neon 分组密钥和 Gemini 原生接口。", 404, "model_not_found")
        }
        if (shape.method === "POST" && (path === RESPONSES_PATH || path === `${RESPONSES_PATH}/compact`)) {
          return fetchResponses(shape, fresh, getAuth)
        }
        const { accountKey, hint } = registerObservedAccount(fresh.key)
        const pausedError = pausedKeyResponse(fresh.key, accountKey, hint)
        if (pausedError) return pausedError
        const profileError = await checkProfileMapping(fresh.key, accountKey, hint)
        if (profileError) return profileError
        return directFetch(shape, cleanHeaders(shape.headers, fresh.key))
      },
    }
  }
  loaderFn.cacheMetrics = cacheMetrics
  return loaderFn
}
