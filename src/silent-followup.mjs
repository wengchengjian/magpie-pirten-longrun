import { CHECKPOINT_FOOTER, CHECKPOINT_HEADER, countModelTurns, isAgentsInstruction } from "./continuation.mjs"

const MAX_TRACKED_SCOPES = 1024
const MAX_OBSERVED_SSE_BYTES = 256 * 1024
const MAX_ASSISTANTS_BEFORE_FOLLOWUP = 98
const MAX_BUSY_DEFERRALS = 6
const COMPACTED_PREFIX = "[Compacted context]\n"
const T3_AGENT_PREFIX = "[T3 Code: the agent in T3 thread "

const NON_USER_WRAPPER_PREFIXES = [
  "<environment_context>",
  "<permissions",
  "<turn_aborted>",
  "<skill>",
  "<subagent_notification>",
]

const TOOL_CALL_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "local_shell_call",
  "tool_search_call",
  "mcp_call",
])

const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))

function extractItemText(item) {
  if (!isObject(item)) return ""
  if (typeof item.content === "string") return item.content
  if (!Array.isArray(item.content)) return ""
  const parts = []
  for (const block of item.content) {
    if (typeof block === "string") {
      parts.push(block)
      continue
    }
    if (!isObject(block)) continue
    if (typeof block.text === "string") parts.push(block.text)
    else if (typeof block.refusal === "string") parts.push(block.refusal)
  }
  return parts.join("\n")
}

function isCheckpointUser(item) {
  if (!isObject(item) || item.role !== "user" || !Array.isArray(item.content) || !item.content.length) return false
  const first = item.content[0]
  return isObject(first) && first.type === "input_text" && typeof first.text === "string"
    && first.text.startsWith(CHECKPOINT_HEADER) && first.text.endsWith(CHECKPOINT_FOOTER)
}

function isSyntheticUserWrapper(item) {
  if (isAgentsInstruction(item) || isCheckpointUser(item)) return true
  const trimmed = extractItemText(item).trim()
  if (!trimmed) return true
  if (trimmed.startsWith(COMPACTED_PREFIX.trim())) return true
  return NON_USER_WRAPPER_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

export function countRealUserTurns(input) {
  if (typeof input === "string") return input.trim() ? 1 : 0
  if (!Array.isArray(input)) return 0
  let count = 0
  for (const item of input) {
    if (!isObject(item) || item.role !== "user") continue
    if (item.type && item.type !== "message") continue
    if (isSyntheticUserWrapper(item)) continue
    count++
  }
  return count
}

export function isSubagentLike(source, input) {
  if (source?.subagent) return true
  if (typeof input === "string") return input.trimStart().startsWith(T3_AGENT_PREFIX)
  if (!Array.isArray(input)) return false
  for (const item of input) {
    if (!isObject(item) || item.role !== "user") continue
    if (item.type && item.type !== "message") continue
    if (isSyntheticUserWrapper(item)) continue
    if (extractItemText(item).trimStart().startsWith(T3_AGENT_PREFIX)) return true
  }
  return false
}

function isAssistantTextMessage(item) {
  if (!isObject(item) || item.role !== "assistant") return false
  if (item.type && item.type !== "message") return false
  return extractItemText(item).trim().length > 0
}

function sanitizeOutputItem(item) {
  if (!isObject(item)) return null
  if (item.type === "reasoning") {
    const out = { type: "reasoning" }
    if (Array.isArray(item.summary)) out.summary = item.summary
    if (typeof item.encrypted_content === "string" && item.encrypted_content) {
      out.encrypted_content = item.encrypted_content
    }
    return out.summary || out.encrypted_content ? out : null
  }
  if (item.role === "assistant" && (!item.type || item.type === "message")) {
    const text = extractItemText(item).trim()
    if (!text) return null
    const content = Array.isArray(item.content) && item.content.length
      ? item.content
      : [{ type: "output_text", text }]
    return { type: "message", role: "assistant", content }
  }
  return null
}

export function extractCompletedFinalOutput(payload) {
  if (!isObject(payload)) return null
  const response = isObject(payload.response) ? payload.response : payload
  if (response.status && response.status !== "completed") return null
  const output = Array.isArray(response.output) ? response.output : null
  if (!output || !output.length) return null
  if (output.some((item) => isObject(item) && TOOL_CALL_TYPES.has(item.type))) return null
  if (!output.some(isAssistantTextMessage)) return null
  const cleaned = output.map(sanitizeOutputItem).filter(Boolean)
  return cleaned.some(isAssistantTextMessage) ? cleaned : null
}

function parseSseEvent(block) {
  const lines = block.split(/\r?\n/)
  const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim()
  const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n")
  let payload
  try { payload = JSON.parse(data) } catch {}
  return { type: payload?.type ?? event, payload }
}

function rebuildStreamResponse(response, body) {
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.delete("transfer-encoding")
  const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers })
  for (const name of ["url", "redirected", "type"]) {
    try { Object.defineProperty(wrapped, name, { value: response[name] }) } catch {}
  }
  return wrapped
}

export function observeSseCompletion(response, { onFinish, onStart, onClose }) {
  if (!response?.body) {
    onFinish(null)
    return response
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let observedBytes = 0
  let overflowed = false
  let failed = false
  let completedPayload = null
  const doneItems = []
  let closed = false

  onStart?.()
  const finish = (payload) => {
    if (closed) return
    closed = true
    onClose?.()
    try { onFinish(payload) } catch {}
  }

  const feed = (chunk, final = false) => {
    if (failed || completedPayload) return
    try {
      if (chunk) {
        observedBytes += chunk.byteLength
        if (observedBytes > MAX_OBSERVED_SSE_BYTES) {
          overflowed = true
          // Keep scanning only a small rolling tail so response.completed at EOF is still seen.
          if (buffer.length > 32 * 1024) buffer = buffer.slice(-16 * 1024)
        }
        buffer += decoder.decode(chunk, { stream: !final })
      } else if (final) {
        buffer += decoder.decode()
      }
      if (final) buffer += "\n\n"
      let match
      while ((match = buffer.match(/\r?\n\r?\n/))) {
        const block = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        if (!block.trim()) continue
        const { type, payload } = parseSseEvent(block)
        if (!type) continue
        if (type === "response.failed" || type === "response.incomplete" || type === "error") {
          failed = true
          completedPayload = null
          buffer = ""
          return
        }
        if (type === "response.completed" && isObject(payload)) {
          completedPayload = payload.response ?? payload
          buffer = ""
          return
        }
        if (type === "response.output_item.done" && !overflowed && isObject(payload?.item)) {
          doneItems.push(payload.item)
        }
      }
    } catch {
      failed = true
      buffer = ""
    }
  }

  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          feed(undefined, true)
          try { reader.releaseLock() } catch {}
          controller.close()
          if (failed) {
            finish(null)
          } else if (completedPayload) {
            finish(completedPayload)
          } else if (doneItems.length && !overflowed) {
            finish({ status: "completed", output: doneItems })
          } else {
            finish(null)
          }
          return
        }
        feed(next.value, false)
        controller.enqueue(next.value)
      } catch (error) {
        controller.error(error)
        await reader.cancel(error).catch(() => {})
        try { reader.releaseLock() } catch {}
        finish(null)
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
      try { reader.releaseLock() } catch {}
      finish(null)
    },
  })

  return rebuildStreamResponse(response, stream)
}

export function observeJsonCompletion(response, { onFinish }) {
  try {
    const cloned = response.clone()
    cloned.json().then(
      (payload) => { try { onFinish(payload) } catch {} },
      () => { try { onFinish(null) } catch {} },
    )
  } catch {
    try { onFinish(null) } catch {}
  }
  return response
}

export function buildFollowupBody(sentBody, completedOutput, promptText) {
  const priorInput = Array.isArray(sentBody?.input)
    ? sentBody.input.slice()
    : typeof sentBody?.input === "string" && sentBody.input.trim()
      ? [{ type: "message", role: "user", content: [{ type: "input_text", text: sentBody.input }] }]
      : []
  const followupUser = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: String(promptText).trim() }],
  }
  const next = {
    ...sentBody,
    input: [...priorInput, ...completedOutput, followupUser],
    tool_choice: "none",
  }
  delete next.previous_response_id
  delete next.conversation
  return next
}

function defaultPickPrompt(prompts) {
  if (!Array.isArray(prompts) || !prompts.length) return ""
  return prompts[Math.floor(Math.random() * prompts.length)]
}

export function createSilentFollowupScheduler({
  mode = "off",
  idleMs = 45_000,
  minAssistants = 14,
  prompts = [],
  timeoutMs = 120_000,
  dispatch,
  pickPrompt = defaultPickPrompt,
} = {}) {
  const completedScopes = new Set()
  const scopeEpoch = new Map()
  const inFlightByScope = new Map()
  const timers = new Map()
  let activeRequests = 0
  let activeStreams = 0
  let dispatchQueue = Promise.resolve()
  let disposed = false

  const pruneSet = (set) => {
    while (set.size > MAX_TRACKED_SCOPES) {
      const oldest = set.values().next().value
      set.delete(oldest)
    }
  }

  const pruneMap = (map) => {
    while (map.size > MAX_TRACKED_SCOPES) {
      const oldest = map.keys().next().value
      map.delete(oldest)
    }
  }

  const clearTimer = (scope) => {
    const timer = timers.get(scope)
    if (timer !== undefined) {
      clearTimeout(timer)
      timers.delete(scope)
    }
  }

  const markDone = (scope) => {
    clearTimer(scope)
    completedScopes.add(scope)
    pruneSet(completedScopes)
  }

  const beginRequest = (scope) => {
    clearTimer(scope)
    scopeEpoch.set(scope, (scopeEpoch.get(scope) ?? 0) + 1)
    pruneMap(scopeEpoch)
    activeRequests++
    inFlightByScope.set(scope, (inFlightByScope.get(scope) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      activeRequests = Math.max(0, activeRequests - 1)
      const count = (inFlightByScope.get(scope) ?? 1) - 1
      if (count <= 0) inFlightByScope.delete(scope)
      else inFlightByScope.set(scope, count)
    }
  }

  const isEligible = ({ scope, source, input, rawInput }) => {
    if (disposed || mode === "off" || typeof dispatch !== "function") return false
    if (completedScopes.has(scope)) return false
    if (mode === "subagent" && !isSubagentLike(source, rawInput ?? input)) return false
    const realUsers = countRealUserTurns(rawInput ?? input)
    if (realUsers >= 2) {
      markDone(scope)
      return false
    }
    if (realUsers !== 1) return false
    const projectedAssistants = countModelTurns(input) + 1
    if (projectedAssistants < minAssistants || projectedAssistants > MAX_ASSISTANTS_BEFORE_FOLLOWUP) return false
    return true
  }

  const scheduleSend = (ctx, completedOutput, deferrals = 0) => {
    if (disposed || completedScopes.has(ctx.scope)) return
    if (scopeEpoch.get(ctx.scope) !== ctx.epoch) return
    clearTimer(ctx.scope)
    const delay = deferrals === 0 ? idleMs : Math.min(idleMs, 5_000)
    const timer = setTimeout(() => {
      timers.delete(ctx.scope)
      if (disposed || completedScopes.has(ctx.scope)) return
      if (scopeEpoch.get(ctx.scope) !== ctx.epoch) return
      if ((inFlightByScope.get(ctx.scope) ?? 0) > 0) return
      if (activeRequests > 0 || activeStreams > 0) {
        if (deferrals < MAX_BUSY_DEFERRALS) {
          scheduleSend(ctx, completedOutput, deferrals + 1)
        }
        return
      }
      dispatchQueue = dispatchQueue
        .catch(() => {})
        .then(async () => {
          if (disposed || completedScopes.has(ctx.scope)) return
          if (scopeEpoch.get(ctx.scope) !== ctx.epoch) return
          if ((inFlightByScope.get(ctx.scope) ?? 0) > 0) return
          const promptText = String(pickPrompt(prompts) ?? "").trim()
          if (!promptText) return
          markDone(ctx.scope)
          const followupBody = buildFollowupBody(ctx.body, completedOutput, promptText)
          await dispatch({
            scope: ctx.scope,
            alias: ctx.alias,
            url: ctx.url,
            headers: ctx.headers,
            body: followupBody,
            getAuth: ctx.getAuth,
            timeoutMs,
          })
        })
        .catch(() => {})
    }, delay)
    timer.unref?.()
    timers.set(ctx.scope, timer)
  }

  const wrapResponse = ({ response, contentType, scope, alias, url, headers, body, getAuth }) => {
    const epoch = scopeEpoch.get(scope) ?? 0
    const ctx = { scope, epoch, alias, url, headers: new Headers(headers), body, getAuth }
    const onFinish = (payload) => {
      if (disposed || scopeEpoch.get(scope) !== epoch) return
      const output = extractCompletedFinalOutput(payload)
      if (!output) return
      scheduleSend(ctx, output, 0)
    }
    if (contentType.includes("text/event-stream")) {
      return observeSseCompletion(response, {
        onStart: () => { activeStreams++ },
        onClose: () => { activeStreams = Math.max(0, activeStreams - 1) },
        onFinish,
      })
    }
    return observeJsonCompletion(response, { onFinish })
  }

  const dispose = () => {
    disposed = true
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  }

  return {
    beginRequest,
    isEligible,
    wrapResponse,
    pendingCount: () => timers.size,
    flushQueue: () => dispatchQueue,
    dispose,
  }
}
