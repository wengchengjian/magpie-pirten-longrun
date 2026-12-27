import { CHECKPOINT_FOOTER, CHECKPOINT_HEADER } from "./continuation.mjs"

const MAX_ARCHIVE_DEPTH = 6
const TOOL_HEAD = 400
const TOOL_TAIL = 400
const MEDIA_TYPES = new Set(["input_image", "input_file", "input_audio", "input_video"])
const MODEL_TYPES = new Set([
  "reasoning", "function_call", "custom_tool_call", "local_shell_call",
  "web_search_call", "file_search_call", "mcp_call", "image_generation_call", "code_interpreter_call",
])

const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))

export function estimateTokens(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "")
  let cjk = 0
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) >= 0x2e80) cjk++
  }
  return Math.ceil(cjk * 1.1 + (text.length - cjk) * 0.29)
}

function isCheckpoint(item) {
  if (!isObject(item) || item.role !== "user" || !Array.isArray(item.content) || item.content.length === 0) return false
  const first = item.content[0]
  return isObject(first) && first.type === "input_text" && typeof first.text === "string"
    && first.text.startsWith(CHECKPOINT_HEADER) && first.text.endsWith(CHECKPOINT_FOOTER)
}

function isModel(item) {
  return isObject(item) && ((item.role === "assistant" && (!item.type || item.type === "message")) || MODEL_TYPES.has(item.type))
}

function isToolOutput(item) {
  return isObject(item) && (item.role === "tool" || (typeof item.type === "string" && item.type.endsWith("_call_output")))
}

function excerpt(text) {
  if (typeof text !== "string" || text.length <= TOOL_HEAD + TOOL_TAIL + 120) return text
  return `${text.slice(0, TOOL_HEAD)}\n...[older tool output excerpted for context budget]...\n${text.slice(-TOOL_TAIL)}`
}

function compactDataUrls(value, depth = 0) {
  if (depth > MAX_ARCHIVE_DEPTH) return value
  if (typeof value === "string") return value.startsWith("data:") && value.length > 512 ? "[media omitted in archive]" : value
  if (Array.isArray(value)) return value.map((entry) => compactDataUrls(entry, depth + 1))
  if (isObject(value)) {
    if (MEDIA_TYPES.has(value.type)) {
      return {
        type: "input_text",
        text: value.type === "input_image"
          ? "[An older image was omitted here to keep this request within the context budget.]"
          : "[Older media was omitted here to keep this request within the context budget.]",
      }
    }
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (key === "encrypted_content" || key === "installation_id" || key === "x-codex-installation-id") continue
      out[key] = compactDataUrls(entry, depth + 1)
    }
    return out
  }
  return value
}

function restoreAttachments(value, attachments) {
  if (Array.isArray(value)) return value.map((entry) => restoreAttachments(entry, attachments))
  if (!isObject(value)) return value
  if (typeof value.type === "string" && Number.isSafeInteger(value.archived_attachment_index)
    && attachments[value.archived_attachment_index]) {
    return structuredClone(attachments[value.archived_attachment_index])
  }
  const out = {}
  for (const [key, entry] of Object.entries(value)) out[key] = restoreAttachments(entry, attachments)
  return out
}

function archiveLines(item) {
  if (!isObject(item)) return [JSON.stringify({ item })]
  if (isCheckpoint(item)) {
    const inner = item.content[0].text.slice(CHECKPOINT_HEADER.length, -CHECKPOINT_FOOTER.length)
    const lines = []
    for (const raw of inner.split("\n")) {
      try {
        const parsed = JSON.parse(raw)
        lines.push(...archiveLines(parsed?.item ?? parsed))
      } catch {}
    }
    return lines
  }
  const copy = compactDataUrls(item)
  if (isToolOutput(copy)) {
    if (typeof copy.output === "string") copy.output = excerpt(copy.output)
    if (typeof copy.content === "string") copy.content = excerpt(copy.content)
    if (Array.isArray(copy.output)) copy.output = copy.output.map((block) => isObject(block) && typeof block.text === "string" ? { ...block, text: excerpt(block.text) } : block)
  }
  return [JSON.stringify({ item: copy })]
}

function hardBarrierEdges(items) {
  let start = 0
  let tail = -1
  let tailStart = 0
  let sawModelAfterTail = false
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (!isObject(item)) continue
    if (isCheckpoint(item)) {
      start = index
      tail = -1
      continue
    }
    if (item.type === "additional_tools") {
      start = index + 1
      continue
    }
    if (item.type === "compaction" || item.role === "system") {
      start = index + 1
      tail = -1
      continue
    }
    if (item.role === "developer" && (!item.type || item.type === "message") && !isVolatileDeveloper(item)) {
      if (tail === -1 || sawModelAfterTail) {
        tailStart = start
        tail = index
      }
      start = index + 1
      sawModelAfterTail = false
      continue
    }
    if (isModel(item) && tail !== -1) sawModelAfterTail = true
  }
  return tail !== -1 && !sawModelAfterTail ? { start: tailStart, tail } : { start, tail: -1 }
}

function isVolatileDeveloper(item) {
  const content = item?.content
  const text = typeof content === "string"
    ? content
    : Array.isArray(content) ? content.map((block) => typeof block?.text === "string" ? block.text : "").join("") : ""
  const trimmed = text.trim()
  if (trimmed === "The previous reasoning budget and deadline no longer apply.") return true
  return ["current_time_reminder", "command_sessions", "model_switch", "persistent_mode", "multi_agent_role", "multi_agent_mode"]
    .some((tag) => trimmed.startsWith(`<${tag}>`) && trimmed.endsWith(`</${tag}>`))
}

function flatten(items) {
  const flat = []
  for (const item of items) {
    if (!isCheckpoint(item)) {
      flat.push(item)
      continue
    }
    const inner = item.content[0].text.slice(CHECKPOINT_HEADER.length, -CHECKPOINT_FOOTER.length)
    const attachments = item.content.slice(1)
    for (const raw of inner.split("\n")) {
      try {
        const parsed = JSON.parse(raw)
        flat.push(restoreAttachments(parsed?.item ?? parsed, attachments))
      } catch {}
    }
  }
  return flat
}

export function enforceTokenBudget(input, {
  overheadTokens = 0,
  maxTokens = 170_000,
  targetTokens,
  maxTailTurns = 40,
} = {}) {
  if (!Array.isArray(input) || input.length < 2) return { input, changed: false, tokens: overheadTokens + estimateTokens(input) }
  const max = Math.max(4000, Math.floor(Number(maxTokens) || 170_000))
  const total = overheadTokens + estimateTokens(input)
  if (total <= max) return { input, changed: false, tokens: total }

  const { start, tail } = hardBarrierEdges(input)
  const prefix = input.slice(0, start)
  const flat = flatten(input.slice(start))
  const n = flat.length
  let tailEdge = n
  if (tail !== -1) {
    for (let index = n - 1; index >= 0; index--) {
      if (flat[index]?.role === "developer" && (!flat[index].type || flat[index].type === "message")
        && !isVolatileDeveloper(flat[index])) {
        tailEdge = index
        break
      }
    }
  }
  const lines = new Array(n)
  const itemTokens = new Array(n)
  const modelFlags = new Array(n)
  const runStarts = []
  for (let index = 0; index < n; index++) {
    lines[index] = archiveLines(flat[index])
    itemTokens[index] = estimateTokens(JSON.stringify(flat[index]))
    modelFlags[index] = isModel(flat[index])
    if (modelFlags[index] && (index === 0 || !modelFlags[index - 1])) runStarts.push(index)
  }
  const prefixLines = new Float64Array(n + 1)
  const suffixItems = new Float64Array(n + 1)
  const suffixTurns = new Int32Array(n + 1)
  for (let index = n - 1; index >= 0; index--) {
    suffixItems[index] = suffixItems[index + 1] + itemTokens[index]
    suffixTurns[index] = suffixTurns[index + 1] + (modelFlags[index] && (index === 0 || !modelFlags[index - 1]) ? 1 : 0)
  }
  for (let index = 0; index < n; index++) prefixLines[index + 1] = prefixLines[index] + lines[index].reduce((sum, line) => sum + estimateTokens(line), 0) + 16

  const target = Math.min(Math.floor(max * 0.72), targetTokens ?? Infinity)
  const targetInput = Math.max(Math.floor(max * 0.2), Math.floor(target - overheadTokens))
  const wrapperTokens = estimateTokens(CHECKPOINT_HEADER + CHECKPOINT_FOOTER) + 32
  const costAt = (cut) => Math.ceil(prefixLines[cut] * 1.06) + wrapperTokens + Math.ceil(suffixItems[cut] * 1.08)
  const candidates = runStarts.filter((cut) => cut > 0 && cut < tailEdge && suffixTurns[cut] <= maxTailTurns)
  if (!candidates.length) return { input, changed: false, tokens: total }
  let best = candidates[candidates.length - 1]
  for (const cut of candidates) {
    if (costAt(cut) <= targetInput) {
      best = cut
      break
    }
  }
  if (costAt(best) > targetInput) {
    for (const cut of candidates) if (costAt(cut) < costAt(best)) best = cut
  }
  if (best <= 0 || best >= tailEdge) return { input, changed: false, tokens: total }

  const archive = []
  for (let index = 0; index < best; index++) archive.push(...lines[index])
  const checkpoint = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: CHECKPOINT_HEADER + archive.join("\n") + CHECKPOINT_FOOTER }],
  }
  const next = [...prefix, checkpoint, ...flat.slice(best)]
  return { input: next, changed: true, tokens: overheadTokens + estimateTokens(next) }
}
