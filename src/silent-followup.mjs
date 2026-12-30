import { countModelTurns, isRealUserMessage } from "./continuation.mjs"
import { isSafetyPolicyBlock } from "./continuity.mjs"

const MAX_TRACKED_SCOPES = 1024
const MAX_TRACKED_ACCOUNTS = 256
const MAX_OBSERVED_SSE_BYTES = 256 * 1024
const MAX_TERMINAL_SSE_BUFFER_CHARS = 2 * 1024 * 1024
const TERMINAL_SSE_HEAD_RE = /response\.(?:completed|failed|incomplete)|(?:^|\n)event:\s*(?:response\.(?:completed|failed|incomplete)|error)\b/
const MAX_ASSISTANTS_BEFORE_FOLLOWUP = 98
const MAX_BUSY_DELAY_MS = 60_000
const MAX_BUSY_WAIT_MS = 30 * 60_000
const MAX_COOLDOWN_DEFERRALS = 1
const DEFAULT_COOLDOWN_MS = 60_000
const DEFAULT_MAX_COOLDOWN_MS = 300_000
const MAX_RETRY_AFTER_MS = 600_000
const T3_AGENT_PREFIX = "[T3 Code: the agent in T3 thread "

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

export function countRealUserTurns(input) {
  if (typeof input === "string") return Number(isRealUserMessage({ role: "user", content: input }))
  if (!Array.isArray(input)) return 0
  let count = 0
  for (const item of input) {
    if (isRealUserMessage(item)) count++
  }
  return count
}

export function isSubagentLike(source, input) {
  if (source?.guardian) return false
  if (source?.subagent) return true
  if (typeof input === "string") return input.trimStart().startsWith(T3_AGENT_PREFIX)
  if (!Array.isArray(input)) return false
  for (const item of input) {
    if (!isRealUserMessage(item)) continue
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
          // Keep terminal events (such as large response.completed payloads) intact across chunks,
          // while discarding oversized non-terminal event buffers.
          if (buffer.length > 32 * 1024) {
            if (!TERMINAL_SSE_HEAD_RE.test(buffer.slice(0, 512))) {
              buffer = buffer.slice(-16 * 1024)
            } else if (buffer.length > MAX_TERMINAL_SSE_BUFFER_CHARS) {
              failed = true
              completedPayload = null
              buffer = ""
              return
            }
          }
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

export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value === null || value === undefined) return 0
  const raw = String(value).trim()
  if (!raw) return 0
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw)
    if (!Number.isFinite(seconds) || seconds <= 0) return 0
    return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000))
  }
  const dateMs = Date.parse(raw)
  if (!Number.isFinite(dateMs)) return 0
  const delta = dateMs - nowMs
  if (delta <= 0) return 0
  return Math.min(MAX_RETRY_AFTER_MS, delta)
}

export function createSilentFollowupScheduler({
  mode = "off",
  idleMs = 45_000,
  minAssistants = 14,
  prompts = [],
  timeoutMs = 120_000,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxCooldownMs = DEFAULT_MAX_COOLDOWN_MS,
  now = Date.now,
  dispatch,
  pickPrompt = defaultPickPrompt,
  onEvent = null,
} = {}) {
  // The client thread survives a handoff. Completion and outcome belong to one upstream alias.
  const aliasStates = new Map()
  const scopeEpoch = new Map()
  const inFlightByScope = new Map()
  const timers = new Map()
  const accountHealth = new Map()
  let activeRequests = 0
  let activeStreams = 0
  let dispatchQueue = Promise.resolve()
  let disposed = false

  const pruneMap = (map, limit = MAX_TRACKED_SCOPES) => {
    while (map.size > limit) {
      const oldest = map.keys().next().value
      map.delete(oldest)
    }
  }

  const stateFor = (alias) => {
    if (!aliasStates.has(alias)) {
      aliasStates.set(alias, { completed: false, guardAction: "unobserved" })
      pruneMap(aliasStates)
    }
    return aliasStates.get(alias)
  }

  const emit = (action, fields = {}) => {
    if (mode === "off") return
    if (fields.alias && action !== "handoff" && action !== "handoff_warning") {
      const state = stateFor(fields.alias)
      state.guardAction = action
      state.guardReason = fields.reason
    }
    try {
      onEvent?.({ action, ...fields })
    } catch {}
  }

  const decisionFields = (decision, extra = {}) => {
    const fields = {
      scope: decision.scope,
      alias: decision.alias,
      accountKey: decision.accountKey,
      mode: decision.mode,
      source: decision.source,
      userTurns: decision.userTurns,
      assistantTurns: decision.assistantTurns,
      minAssistants: decision.minAssistants,
    }
    if (decision.reason && decision.reason !== "eligible") fields.reason = decision.reason
    return { ...fields, ...extra }
  }

  const takeTimer = (scope) => {
    const entry = timers.get(scope)
    if (entry === undefined) return null
    clearTimeout(entry.timer)
    timers.delete(scope)
    return entry
  }

  const clearTimer = (scope) => {
    takeTimer(scope)
  }

  const cancelTimer = (scope, reason) => {
    const entry = takeTimer(scope)
    if (!entry?.decision) return
    emit("cancelled", decisionFields(entry.decision, { reason }))
  }

  const clearAccountTimers = (accountKey, reason) => {
    if (!accountKey) return
    for (const [scope, entry] of timers) {
      if (entry.accountKey === accountKey) {
        clearTimeout(entry.timer)
        timers.delete(scope)
        if (reason && entry.decision) emit("cancelled", decisionFields(entry.decision, { reason }))
      }
    }
  }

  const getHealth = (accountKey) => {
    if (!accountKey) return null
    let row = accountHealth.get(accountKey)
    if (!row) {
      row = { cooldownUntil: 0, tripped: false, rateLimitStreak: 0, serverErrorStreak: 0 }
      accountHealth.set(accountKey, row)
      pruneMap(accountHealth, MAX_TRACKED_ACCOUNTS)
    }
    return row
  }

  const recordUpstreamOutcome = (accountKey, { status, retryAfter, networkError, errorText } = {}) => {
    if (!accountKey) return
    const currentNow = now()
    const code = Number(status)
    if (!networkError && Number.isFinite(code) && code >= 200 && code < 300) {
      if (String(errorText ?? "").trim()) return
      if (accountHealth.delete(accountKey)) emit("account_recovered", { accountKey, status: code })
      return
    }
    if (code === 403 && isSafetyPolicyBlock(errorText)) return
    const health = getHealth(accountKey)
    const wasTripped = health.tripped
    if (code === 401 || code === 403) {
      health.tripped = true
      health.cooldownUntil = Math.max(health.cooldownUntil, currentNow + maxCooldownMs)
      if (!wasTripped) emit("account_blocked", { accountKey, reason: "auth", status: code })
      clearAccountTimers(accountKey, "account_blocked")
      return
    }
    if (code === 429) {
      health.rateLimitStreak = Math.min(4, health.rateLimitStreak + 1)
      health.serverErrorStreak = 0
      const base = Math.min(maxCooldownMs, cooldownMs * (2 ** (health.rateLimitStreak - 1)))
      const retryMs = parseRetryAfterMs(retryAfter, currentNow)
      const waitMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(base, retryMs))
      health.cooldownUntil = Math.max(health.cooldownUntil, currentNow + waitMs)
      emit("account_cooldown", { accountKey, reason: "rate_limit", status: code, waitMs })
      if (health.rateLimitStreak >= 2) clearAccountTimers(accountKey, "account_cooldown")
      return
    }
    if (networkError || (Number.isFinite(code) && code >= 500)) {
      health.serverErrorStreak = Math.min(4, health.serverErrorStreak + 1)
      health.cooldownUntil = Math.max(health.cooldownUntil, currentNow + cooldownMs)
      if (health.serverErrorStreak >= 2) health.tripped = true
      if (health.tripped && !wasTripped) {
        emit("account_blocked", { accountKey, reason: "server_error", ...(Number.isFinite(code) ? { status: code } : {}) })
      }
      if (health.tripped) clearAccountTimers(accountKey, "account_blocked")
    }
  }

  const accountBlockedReason = (accountKey) => {
    if (!accountKey) return null
    const health = accountHealth.get(accountKey)
    if (!health) return null
    if (health.tripped) return { tripped: true, waitMs: 0 }
    const waitMs = health.cooldownUntil - now()
    if (waitMs > 0) return { tripped: false, waitMs }
    return null
  }

  const markDone = (scope, alias) => {
    clearTimer(scope)
    stateFor(alias).completed = true
  }

  const beginRequest = (scope) => {
    cancelTimer(scope, "new_request")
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

  const boundary = ({ scope, accountKey, source, alias, input, requestCount, previousAlias, reason }) => {
    if (mode === "off" || source?.guardian) return false
    const sourceKind = isSubagentLike(source, input) ? "subagent" : "main"
    if (mode === "subagent" && sourceKind !== "subagent") return false
    const userTurns = countRealUserTurns(input)
    const fields = { scope, accountKey, alias, mode, source: sourceKind, requestCount, userTurns, assistantTurns: countModelTurns(input), reason }
    const state = stateFor(previousAlias ?? alias)
    if (previousAlias) {
      emit("handoff", { ...fields, previousAlias, guardAction: state.guardAction, guardReason: state.guardReason })
    } else if (reason === "closing") {
      emit("skipped", fields)
    } else if (userTurns === 1 && !state.completed && !state.warned) {
      state.warned = true
      emit("handoff_warning", fields)
      return true
    }
    return false
  }

  const evaluate = ({ scope, alias = scope, accountKey, source, input, rawInput }) => {
    const raw = rawInput ?? input
    const userTurns = countRealUserTurns(raw)
    const assistantTurns = Math.max(countModelTurns(raw), countModelTurns(input)) + 1
    const sourceKind = source?.guardian ? "guardian" : isSubagentLike(source, raw) ? "subagent" : "main"
    const decision = { scope, alias, accountKey, mode, source: sourceKind, userTurns, assistantTurns, minAssistants }
    if (disposed || mode === "off" || typeof dispatch !== "function") return { eligible: false, reason: "inactive", ...decision }
    if (source?.guardian) return { eligible: false, reason: "guardian", ...decision }
    if (aliasStates.get(alias)?.completed) return { eligible: false, reason: "completed", ...decision }
    const blocked = accountBlockedReason(accountKey)
    if (blocked?.tripped) return { eligible: false, reason: "account_blocked", ...decision }
    if (mode === "subagent" && sourceKind !== "subagent") return { eligible: false, reason: "mode_excluded", ...decision }
    if (userTurns >= 2) {
      markDone(scope, alias)
      return { eligible: false, reason: "multi_user", ...decision }
    }
    if (userTurns !== 1) return { eligible: false, reason: "no_user", ...decision }
    if (assistantTurns < minAssistants) return { eligible: false, reason: "below_min", ...decision }
    if (assistantTurns > MAX_ASSISTANTS_BEFORE_FOLLOWUP) return { eligible: false, reason: "above_max", ...decision }
    return { eligible: true, reason: "eligible", ...decision }
  }

  const isEligible = (args) => evaluate(args).eligible

  const shouldObserve = (args) => {
    const decision = evaluate(args)
    if (decision.reason === "multi_user") {
      emit("skipped", decisionFields(decision))
      return false
    }
    return decision.eligible || decision.reason === "below_min" || decision.reason === "above_max"
  }

  const scheduleSend = (ctx, completedOutput, busyDeferrals = 0, cooldownDeferrals = 0, customDelayMs = null) => {
    if (disposed || aliasStates.get(ctx.alias)?.completed) return
    if (scopeEpoch.get(ctx.scope) !== ctx.epoch) return
    const preBlocked = accountBlockedReason(ctx.accountKey)
    if (preBlocked?.tripped) return
    clearTimer(ctx.scope)
    const delay = customDelayMs !== null
      ? Math.max(10, customDelayMs)
      : busyDeferrals === 0
        ? idleMs
        : Math.min(idleMs, 5_000)
    if (busyDeferrals === 0 && cooldownDeferrals === 0 && customDelayMs === null) {
      emit("scheduled", decisionFields(ctx.decision, { idleMs }))
    } else if (busyDeferrals > 0) {
      emit("deferred", decisionFields(ctx.decision, { reason: "busy", attempt: busyDeferrals + 1, delayMs: delay }))
    } else if (cooldownDeferrals > 0) {
      emit("deferred", decisionFields(ctx.decision, { reason: "cooldown", attempt: cooldownDeferrals + 1, delayMs: delay }))
    }
    const timer = setTimeout(() => {
      timers.delete(ctx.scope)
      if (disposed || aliasStates.get(ctx.alias)?.completed) return
      if (scopeEpoch.get(ctx.scope) !== ctx.epoch) return
      if ((inFlightByScope.get(ctx.scope) ?? 0) > 0) return
      const blocked = accountBlockedReason(ctx.accountKey)
      if (blocked?.tripped) return
      if (blocked && blocked.waitMs > 0) {
        if (cooldownDeferrals < MAX_COOLDOWN_DEFERRALS) {
          scheduleSend(ctx, completedOutput, busyDeferrals, cooldownDeferrals + 1, blocked.waitMs)
        } else {
          emit("cancelled", decisionFields(ctx.decision, { reason: "cooldown" }))
        }
        return
      }
      if (activeRequests > 0 || activeStreams > 0) {
        if (ctx.busyDeadlineMs === null) ctx.busyDeadlineMs = now() + MAX_BUSY_WAIT_MS
        const remainingMs = ctx.busyDeadlineMs - now()
        if (remainingMs <= 0) {
          emit("cancelled", decisionFields(ctx.decision, { reason: "busy" }))
          return
        }
        const baseDelay = Math.max(10, Math.min(idleMs, 5_000))
        const delayMs = Math.min(MAX_BUSY_DELAY_MS, remainingMs, baseDelay * (2 ** Math.min(busyDeferrals, 16)))
        scheduleSend(ctx, completedOutput, busyDeferrals + 1, cooldownDeferrals, delayMs)
        return
      }
      dispatchQueue = dispatchQueue
        .catch(() => {})
        .then(async () => {
          let stopReason = null
          if (disposed) stopReason = "disposed"
          else if (aliasStates.get(ctx.alias)?.completed) stopReason = "completed"
          else if (scopeEpoch.get(ctx.scope) !== ctx.epoch) stopReason = "new_request"
          else if ((inFlightByScope.get(ctx.scope) ?? 0) > 0) stopReason = "in_flight"
          if (stopReason) {
            emit("cancelled", decisionFields(ctx.decision, { reason: stopReason }))
            return
          }
          // Re-check health right before sending so a 429/401/5xx from an earlier queued item halts the rest.
          const queuedBlocked = accountBlockedReason(ctx.accountKey)
          if (queuedBlocked) {
            emit("cancelled", decisionFields(ctx.decision, {
              reason: queuedBlocked.tripped ? "account_blocked" : "account_cooldown",
            }))
            return
          }
          const promptText = String(pickPrompt(prompts) ?? "").trim()
          if (!promptText) {
            emit("skipped", decisionFields(ctx.decision, { reason: "empty_prompt" }))
            return
          }
          markDone(ctx.scope, ctx.alias)
          const followupBody = buildFollowupBody(ctx.body, completedOutput, promptText)
          const startedAt = now()
          let outcome
          try {
            outcome = await dispatch({
              scope: ctx.scope,
              accountKey: ctx.accountKey,
              alias: ctx.alias,
              url: ctx.url,
              headers: ctx.headers,
              body: followupBody,
              getAuth: ctx.getAuth,
              timeoutMs,
            })
          } catch {
            emit("failed", decisionFields(ctx.decision, {
              ok: false,
              error: "dispatch_error",
              elapsedMs: Math.max(0, now() - startedAt),
            }))
            return
          }
          const status = Number(outcome?.status)
          const ok = outcome?.ok !== false
          emit(ok ? "sent" : "failed", decisionFields(ctx.decision, {
            ok,
            elapsedMs: Math.max(0, now() - startedAt),
            ...(Number.isFinite(status) ? { status } : {}),
            ...(!ok && outcome?.error ? { error: String(outcome.error) } : {}),
          }))
        })
        .catch(() => {})
    }, delay)
    timer.unref?.()
    timers.set(ctx.scope, { timer, accountKey: ctx.accountKey, decision: ctx.decision })
  }

  const wrapResponse = ({
    response, contentType, scope, accountKey, alias, url, headers, body, getAuth, args, onComplete,
  }) => {
    const epoch = scopeEpoch.get(scope) ?? 0
    const ctx = {
      scope, accountKey, epoch, alias, url, headers: new Headers(headers), body, getAuth, decision: null,
      busyDeadlineMs: null,
    }
    const onFinish = (payload) => {
      try { onComplete?.(payload) } catch {}
      if (disposed || scopeEpoch.get(scope) !== epoch) return
      const output = extractCompletedFinalOutput(payload)
      if (!output) return
      const decision = evaluate({ ...args, alias })
      if (!decision.eligible) {
        if (decision.reason === "below_min" || decision.reason === "above_max" || decision.reason === "account_blocked" || decision.reason === "multi_user") {
          emit("skipped", decisionFields(decision))
        }
        return
      }
      ctx.decision = decision
      scheduleSend(ctx, output, 0, 0)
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
    for (const entry of timers.values()) clearTimeout(entry.timer)
    timers.clear()
  }

  const trackStream = (response) => {
    if (!response?.body || mode === "off" || disposed) return response
    activeStreams++
    let released = false
    const release = () => {
      if (released) return
      released = true
      activeStreams = Math.max(0, activeStreams - 1)
    }
    const reader = response.body.getReader()
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          const next = await reader.read()
          if (next.done) {
            release()
            try { reader.releaseLock() } catch {}
            controller.close()
          } else {
            controller.enqueue(next.value)
          }
        } catch (error) {
          controller.error(error)
          await reader.cancel(error).catch(() => {})
          try { reader.releaseLock() } catch {}
          release()
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {})
        try { reader.releaseLock() } catch {}
        release()
      },
    })
    return rebuildStreamResponse(response, stream)
  }

  return {
    beginRequest,
    boundary,
    recordUpstreamOutcome,
    isEligible,
    shouldObserve,
    wrapResponse,
    trackStream,
    accountState: (accountKey) => {
      const health = accountHealth.get(accountKey)
      return health ? { ...health } : null
    },
    pendingCount: () => timers.size,
    flushQueue: () => dispatchQueue,
    dispose,
  }
}
