import {
  annotateDailyQuotaReset, classifyErrorBody, classifyLimit, dailyQuotaResetSeconds,
  isSensitiveSessionBlock, isSensitiveSessionErrorBody,
} from "./continuity.mjs"

const MAX_PREFIX_BYTES = 64 * 1024
const STARTUP_TIMEOUT_MS = 1000
const PRELUDE_GRACE_MS = 100
const UTF8_DECODER = new TextDecoder()

function eventInfo(block) {
  const lines = block.split(/\r?\n/)
  const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim()
  const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n")
  let payload
  try { payload = JSON.parse(data) } catch {}
  return { event, data, payload, type: payload?.type ?? event }
}

function emptyPrelude(type, payload) {
  if (type === "response.output_item.added" || type === "response.output_item.done") {
    const item = payload?.item
    if (item?.type === "message" && Array.isArray(item.content) && item.content.length === 0) return true
    return item?.type === "reasoning" && Array.isArray(item.summary) && item.summary.length === 0
      && typeof item.encrypted_content !== "string"
  }
  if ([
    "response.content_part.added", "response.content_part.done",
    "response.reasoning_summary_part.added", "response.reasoning_summary_part.done",
    "response.reasoning_part.added", "response.reasoning_part.done",
  ].includes(type)) {
    const part = payload?.part
    return ["output_text", "summary_text", "reasoning_text"].includes(part?.type) && part.text === ""
  }
  return false
}

function hasOutput(payload, type) {
  if (!payload) return false
  if (emptyPrelude(type, payload)) return false
  if (Array.isArray(payload.response?.output) && payload.response.output.length > 0) return true
  if (Array.isArray(payload.output) && payload.output.length > 0) return true
  if (type === "response.output_item.added" && payload.item) {
    const item = payload.item
    if (Array.isArray(item.content) && item.content.length > 0) return true
    if (typeof item.type === "string" && item.type !== "message") return true
    if (typeof item.output_text === "string" && item.output_text) return true
    if (typeof item.arguments === "string" && item.arguments) return true
    if (typeof item.input === "string" && item.input) return true
  }
  return [
    "response.output_item.added", "response.output_item.done", "response.content_part.added",
    "response.content_part.done", "response.output_text.delta", "response.output_text.done",
    "response.reasoning_summary_part.added", "response.reasoning_summary_text.delta",
    "response.reasoning_text.delta", "response.function_call_arguments.delta",
    "response.function_call_arguments.done", "response.custom_tool_call_input.delta",
  ].includes(type)
}

class Scanner {
  decoder = new TextDecoder()
  text = ""
  started = false
  ended = false
  preludeSeen = false
  stopped = false
  limit = null
  sessionBlocked = false
  errorText = ""

  push(chunk, final = false) {
    if (this.stopped) return
    this.text += this.decoder.decode(chunk, { stream: !final })
    if (final) this.text += "\n\n"
    let boundary
    while ((boundary = this.text.match(/\r?\n\r?\n/))) {
      const block = this.text.slice(0, boundary.index)
      this.text = this.text.slice(boundary.index + boundary[0].length)
      const info = eventInfo(block)
      if (info.type === "response.created" || info.type === "response.in_progress") this.preludeSeen = true
      if (hasOutput(info.payload, info.type)) {
        this.started = true
        this.stopped = true
        this.text = ""
        return
      }
      const doneMark = info.data.trim() === "[DONE]"
      if (!this.started && !this.ended && (info.type === "response.failed" || info.type === "error")) {
        const error = info.payload?.response?.error ?? info.payload?.error ?? info.payload
        const message = typeof error?.message === "string" ? error.message
          : typeof error === "string" ? error : info.data
        this.errorText = message.slice(0, 1000)
        const errorCode = error?.code ?? info.payload?.code
        this.limit = classifyLimit(message, errorCode)
        this.sessionBlocked = isSensitiveSessionBlock(message, errorCode)
        this.ended = true
        this.stopped = true
        this.text = ""
        return
      } else if (info.type === "response.completed" || info.type === "response.incomplete" || doneMark) {
        this.ended = true
        this.stopped = true
        this.text = ""
        return
      } else if (info.type && !["response.created", "response.in_progress", "ping"].includes(info.type)
        && !emptyPrelude(info.type, info.payload)
        && !(info.type === "response.output_item.added" && hasOutput(info.payload, info.type))) {
        this.started = true
        this.stopped = true
        this.text = ""
        return
      }
    }
  }
}

function rebuild(response, body, { extraHeaders } = {}) {
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.delete("transfer-encoding")
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (value !== undefined && value !== null && String(value) !== "") headers.set(name, String(value))
    }
  }
  const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers })
  for (const name of ["url", "redirected", "type"]) {
    try { Object.defineProperty(wrapped, name, { value: response[name] }) } catch {}
  }
  return wrapped
}

function dailyResetHeaders(response, message) {
  if (Number(response.status) !== 429) return undefined
  const reset = dailyQuotaResetSeconds(message)
  if (!reset) return undefined
  if (response.headers.has("retry-after")) return undefined
  return { "retry-after": String(reset.seconds) }
}

// Observe the bytes already being replayed to the caller, without a second reader.
function completionObserver(onComplete) {
  const decoder = new TextDecoder()
  let buffer = ""
  let finished = false
  const finish = (payload) => {
    finished = true
    buffer = ""
    try { onComplete(payload) } catch {}
  }
  return (chunk) => {
    if (finished) return
    buffer += chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode() + "\n\n"
    let boundary
    while ((boundary = buffer.match(/\r?\n\r?\n/))) {
      const block = buffer.slice(0, boundary.index)
      buffer = buffer.slice(boundary.index + boundary[0].length)
      if (!block.includes("response.completed") && !block.includes("response.failed")
        && !block.includes("response.incomplete") && !block.includes("error")) continue
      const { type, payload } = eventInfo(block)
      if (type === "response.completed") return finish(payload?.response ?? payload ?? null)
      if (type === "response.failed" || type === "response.incomplete" || type === "error") return finish(null)
    }
    if (!chunk || buffer.length > 2 * 1024 * 1024) finish(null)
  }
}

export async function inspectStream(response, {
  peek = true,
  startupTimeoutMs = STARTUP_TIMEOUT_MS,
  onComplete,
} = {}) {
  const contentType = response.headers.get("content-type") ?? ""
  if (!peek || !response.body || !contentType.toLowerCase().includes("text/event-stream")) {
    return { response, limit: null, sessionBlocked: false, errorText: "", started: false }
  }
  const reader = response.body.getReader()
  const scanner = new Scanner()
  const prefix = []
  let pending
  let finished = false
  let bytes = 0
  const release = () => { try { reader.releaseLock() } catch {} }
  try {
    let deadline = Date.now() + Math.max(1, startupTimeoutMs)
    while (!scanner.stopped && bytes < MAX_PREFIX_BYTES) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      pending = reader.read()
      pending.catch(() => {})
      let timer
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), remaining) })
      let chunk
      try { chunk = await Promise.race([pending, timeout]) } finally { clearTimeout(timer) }
      if (chunk === null) break
      pending = undefined
      if (chunk.done) {
        finished = true
        scanner.push(undefined, true)
        break
      }
      const inspected = chunk.value.subarray(0, MAX_PREFIX_BYTES - bytes)
      const remainder = chunk.value.subarray(inspected.byteLength)
      prefix.push(inspected)
      bytes += inspected.byteLength
      scanner.push(inspected)
      if (scanner.preludeSeen && !scanner.stopped) {
        const graceDeadline = Date.now() + PRELUDE_GRACE_MS
        if (graceDeadline < deadline) deadline = graceDeadline
      }
      if (remainder.byteLength) pending = Promise.resolve({ done: false, value: remainder })
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    release()
    throw error
  }
  const retryable = !scanner.started && scanner.ended
    ? scanner.limit ?? classifyLimit(scanner.errorText)
    : null
  const sessionBlocked = retryable === "sensitive_blocked"
    && (scanner.sessionBlocked || isSensitiveSessionBlock(scanner.errorText))
  const errorText = scanner.ended ? scanner.errorText : ""
  const truncated = finished && !scanner.started && !scanner.ended
  const sseDailyReset = !scanner.started && scanner.ended && errorText
    ? dailyQuotaResetSeconds(errorText)
    : null
  if (sseDailyReset && prefix.length) {
    const rawPrefix = UTF8_DECODER.decode(concatChunks(prefix))
    const patchedPrefix = rawPrefix.replace(/^(data:\s*)(\{[^\r\n]*\})/gm, (line, lead, jsonText) => {
      const annotated = annotateDailyQuotaReset(jsonText, { status: 429 })
      return annotated ? `${lead}${UTF8_DECODER.decode(annotated)}` : line
    })
    if (patchedPrefix !== rawPrefix) {
      prefix.length = 0
      prefix.push(new TextEncoder().encode(patchedPrefix))
    }
  }
  const extraHeaders = sseDailyReset ? dailyResetHeaders(response, errorText) : undefined
  const observe = onComplete && response.ok && !retryable && !truncated ? completionObserver(onComplete) : null
  let index = 0
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (index < prefix.length) {
          observe?.(prefix[index])
          controller.enqueue(prefix[index])
          prefix[index++] = undefined
          return
        }
        if (finished) {
          observe?.()
          release()
          controller.close()
          return
        }
        const next = pending ?? reader.read()
        pending = undefined
        const chunk = await next
        observe?.(chunk.value)
        if (chunk.done) {
          finished = true
          release()
          controller.close()
        } else {
          controller.enqueue(chunk.value)
        }
      } catch (error) {
        controller.error(error)
        await reader.cancel(error).catch(() => {})
        release()
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
      release()
    },
  })
  return { response: rebuild(response, body, { extraHeaders }), limit: retryable, sessionBlocked, errorText, started: scanner.started, truncated }
}

function concatChunks(chunks) {
  const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const out = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export async function probeNonStream(response, { maxBytes = 64 * 1024 } = {}) {
  if (!response.body) return { limit: null, sessionBlocked: false, response, errorText: "" }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  let done = false
  let failure
  try {
    while (size <= maxBytes) {
      const next = await reader.read()
      if (next.done) {
        done = true
        break
      }
      chunks.push(next.value)
      size += next.value.byteLength
    }
  } catch (error) {
    failure = error
  } finally {
    if (failure) {
      await reader.cancel(failure).catch(() => {})
      try { reader.releaseLock() } catch {}
    }
  }
  if (failure) throw failure
  const buffer = concatChunks(chunks)
  const errorText = UTF8_DECODER.decode(buffer).slice(0, 1000)
  const kind = classifyErrorBody(buffer, { status: response.status })
  if (kind) {
    const sessionBlocked = kind === "sensitive_blocked"
      && isSensitiveSessionErrorBody(buffer, { status: response.status })
    if (!done) await reader.cancel().catch(() => {})
    try { reader.releaseLock() } catch {}
    return { limit: kind, sessionBlocked, response: null, errorText }
  }
  if (done) {
    try { reader.releaseLock() } catch {}
    const annotated = annotateDailyQuotaReset(buffer, { status: response.status })
    const extraHeaders = dailyResetHeaders(response, errorText)
    return { limit: null, sessionBlocked: false, response: rebuild(response, annotated ?? buffer, { extraHeaders }), errorText }
  }
  let index = 0
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (index < chunks.length) {
          controller.enqueue(chunks[index])
          chunks[index++] = undefined
          return
        }
        const next = await reader.read()
        if (next.done) {
          try { reader.releaseLock() } catch {}
          controller.close()
        } else {
          controller.enqueue(next.value)
        }
      } catch (error) {
        controller.error(error)
        await reader.cancel(error).catch(() => {})
        try { reader.releaseLock() } catch {}
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
      try { reader.releaseLock() } catch {}
    },
  })
  return { limit: null, sessionBlocked: false, response: rebuild(response, body), errorText }
}
