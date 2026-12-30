import { CHECKPOINT_FOOTER, CHECKPOINT_HEADER, historyRanges, recentExchanges, redactRefs, safeFoldCut } from "./continuation.mjs"

const MAX_ARCHIVE_DEPTH = 6
const TOOL_HEAD = 250
const TOOL_TAIL = 250
const MEDIA_TYPES = new Set(["input_image", "input_file", "input_audio", "input_video"])
const MODEL_TYPES = new Set([
  "reasoning", "function_call", "custom_tool_call", "local_shell_call",
  "web_search_call", "file_search_call", "mcp_call", "image_generation_call",
  "code_interpreter_call", "tool_search_call",
])

const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))

export function estimateTokens(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "")
  let cjk = 0
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) >= 0x2e80) cjk++
  }
  return Math.ceil(cjk * 1.5 + (text.length - cjk) * 0.33)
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

export function isToolOutput(item) {
  return isObject(item) && (item.role === "tool" || item.type === "tool_search_output"
    || (typeof item.type === "string" && item.type.endsWith("_call_output")))
}

function compactTool(tool) {
  if (!isObject(tool)) return tool
  const out = { type: tool.type, name: tool.name }
  if (Array.isArray(tool.tools)) out.tools = tool.tools.map(compactTool)
  return out
}

function excerpt(text, head = TOOL_HEAD, tail = TOOL_TAIL) {
  if (typeof text !== "string" || text.length <= head + tail + 120) return text
  return `${sliceHead(text, head)}\n...[older tool output excerpted for context budget]...\n${sliceTail(text, tail)}`
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

function sliceHead(text, length) {
  if (length <= 0) return ""
  if (length >= text.length) return text
  return text.slice(0, length - (isHighSurrogate(text.charCodeAt(length - 1)) && isLowSurrogate(text.charCodeAt(length)) ? 1 : 0))
}

function sliceTail(text, length) {
  if (length <= 0) return ""
  if (length >= text.length) return text
  const start = text.length - length
  return text.slice(start + (isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1)) ? 1 : 0))
}

function truncate(text, head = 300, tail = 200, marker = "older content truncated for context budget") {
  if (typeof text !== "string" || text.length <= head + tail + 40) return text
  return `${sliceHead(text, head)}\n...[${marker}]...\n${sliceTail(text, tail)}`
}

function truncateBlocks(blocks, head, tail, marker) {
  if (!Array.isArray(blocks)) return blocks
  if (blocks.length > 1 && blocks.every((block) => block?.type === "input_text" && typeof block.text === "string")) {
    const text = blocks.map((block) => block.text).join("\n")
    if (text.length > head + tail + 40) return [{ type: "input_text", text: truncate(text, head, tail, marker) }]
  }
  return blocks.map((block) => isObject(block) && typeof block.text === "string"
    ? { ...block, text: truncate(block.text, head, tail, marker) } : block)
}

function firstText(value) {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  for (const block of value) {
    if (isObject(block) && typeof block.text === "string" && block.text) return block.text
  }
  return ""
}

function truncateContent(content, head, tail, marker) {
  if (typeof content === "string") return truncate(content, head, tail, marker)
  if (Array.isArray(content)) return truncateBlocks(content, head, tail, marker)
  return content
}

function successfulToolText(item) {
  if (item.isError || item.error || (item.status && item.status !== "completed")) return null
  let text = item.output
  if (Array.isArray(text)) {
    if (!text.every(block => block?.type === "input_text" && typeof block.text === "string"
      && Object.keys(block).length === 2)) return null
    text = text.map(block => block.text).join("\n")
  }
  if (typeof text !== "string") return null
  const head = text.slice(0, 4096)
  if (!/(?:^|\n)(?:Script completed\b|Process exited with code 0\b|Exit code: 0\b)/i.test(head)) return null
  if (/(?:^|\n)[ \t]*(?:Script failed|Script completed with errors|(?:Process exited with code|exit code:?)\s*-?[1-9]|\w*Error:|fatal:|panic:|Traceback \()/im.test(text)) return null
  if (text.includes("omitted: Pirten accepts text only]") || text.includes("pirten_ref:")) return null
  return text
}

function previewToolOutput(item) {
  if (!isObject(item)) return null
  const text = successfulToolText(item)
  if (!text) return null
  const excerpt = truncate(text, 1500, 1000, "older tool output excerpted for context budget")
  return {
    text,
    excerpt,
    output: Array.isArray(item.output) ? [{ type: "input_text", text: excerpt }] : excerpt,
  }
}

// Deterministic per record so appending history preserves the compression prompt prefix.
export function compactModelToolOutputs(input) {
  if (!Array.isArray(input)) return input
  let changed = false
  const output = input.map((item) => {
    const preview = previewToolOutput(item)
    if (!preview || preview.excerpt === preview.text) return item
    changed = true
    return { ...item, output: preview.output }
  })
  return changed ? output : input
}

function crossInstructionRanges(input) {
  const ranges = []
  let groupStart = -1
  let pending = new Set()
  let sawInstruction = false
  for (let index = 0; index < input.length; index++) {
    const item = input[index]
    if (!isObject(item)) continue
    const id = item?.call_id || item?.id
    const isCall = ["function_call", "custom_tool_call", "local_shell_call", "tool_search_call"].includes(item.type)
    const isOutput = isToolOutput(item)
    if (isCall && !pending.size) {
      groupStart = index
      sawInstruction = false
    }
    if (isCall && id) pending.add(id)
    if (isOutput && id) pending.delete(id)
    if (item.role === "developer" && pending.size) sawInstruction = true
    if (!pending.size) {
      if (groupStart >= 0 && sawInstruction) ranges.push({ start: groupStart, end: index + 1 })
      groupStart = -1
      sawInstruction = false
    }
  }
  if (pending.size && groupStart >= 0 && sawInstruction) ranges.push({ start: groupStart, end: input.length })
  return ranges
}

// Only the suffix after a rebuilt checkpoint already has to be sent again.
export function planToolPreviews(input, original, protectedRanges = []) {
  const checkpoint = input.findIndex((item, index) => item !== original[index] && isCheckpoint(item))
  if (checkpoint < 0) return []
  const end = safeFoldCut(input, 3)
  const protectedIndexes = new Set()
  for (const { start, end: stop } of protectedRanges) {
    for (let index = start; index < stop; index++) protectedIndexes.add(index)
  }
  const previews = []
  let savings = 0
  for (let index = checkpoint + 1; index < end; index++) {
    if (protectedIndexes.has(index)) continue
    const item = input[index]
    if (item.type !== "function_call_output" && item.type !== "custom_tool_call_output"
      && item.type !== "local_shell_call_output") continue
    const preview = previewToolOutput(item)
    if (!preview || estimateTokens(preview.text) < 4000) continue
    const output = preview.output
    const saved = estimateTokens([item.output]) - estimateTokens([output])
    if (saved <= 0) continue
    previews.push({ index, output })
    savings += saved
  }
  return savings >= 8000 ? previews : []
}

function archiveItem(copy) {
  const type = copy.type || (copy.role === "user" || copy.role === "assistant" ? "message" : "")
  if (type === "reasoning") {
    const summary = firstText(copy.summary) || firstText(copy.content)
    return { type: "reasoning", summary: [{ type: "summary_text", text: truncate(summary, 160, 60) }] }
  }
  if (type === "message") {
    const content = copy.role === "user"
      ? truncateContent(copy.content, 20000, 5000)
      : truncateContent(copy.content, 300, 120)
    return { type: "message", role: copy.role, content }
  }
  if (type === "agent_message") {
    return {
      type: "agent_message", author: copy.author, recipient: copy.recipient,
      content: truncateContent(copy.content, 300, 120),
    }
  }
  if (type === "function_call" || type === "custom_tool_call" || type === "local_shell_call") {
    const out = { type: copy.type, call_id: copy.call_id, name: copy.name }
    if (typeof copy.arguments === "string") out.arguments = truncate(copy.arguments, 140, 60)
    if (typeof copy.input === "string") out.input = truncate(copy.input, 140, 60)
    if (copy.action !== undefined) out.action = truncate(JSON.stringify(copy.action), 160, 60)
    return out
  }
  if (type === "function_call_output" || type === "custom_tool_call_output" || type === "local_shell_call_output") {
    const output = typeof copy.output === "string"
      ? excerpt(copy.output, 140, 60)
      : truncateContent(copy.output, 140, 60, "older tool output excerpted for context budget")
    return { type: copy.type, call_id: copy.call_id, output }
  }
  if (type === "tool_search_call") {
    return {
      type: "tool_search_call", call_id: copy.call_id,
      arguments: truncate(JSON.stringify(copy.arguments ?? ""), 140, 60),
    }
  }
  if (type === "tool_search_output") {
    return {
      type: "tool_search_output", call_id: copy.call_id,
      tools: Array.isArray(copy.tools) ? copy.tools.map(compactTool) : undefined,
    }
  }
  if (type === "web_search_call") {
    return {
      type: "web_search_call",
      action: copy.action !== undefined ? truncate(JSON.stringify(copy.action), 160, 60) : undefined,
    }
  }
  return { type: copy.type || "item", name: copy.name, data: truncate(JSON.stringify(copy), 180, 60) }
}

function compactDataUrls(value, depth = 0) {
  if (typeof value === "string") {
    if (value.startsWith("data:") && value.length > 512) return "[media omitted in archive]"
    return redactRefs(value)
  }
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
    if (depth >= MAX_ARCHIVE_DEPTH) return "[deep archive value omitted]"
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (key === "encrypted_content" || key === "encrypted_function_args"
        || key === "installation_id" || key === "x-codex-installation-id"
        || key === "internal_chat_message_metadata_passthrough") continue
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

function archiveLines(item, meta = null) {
  if (!isObject(item)) return [JSON.stringify({ item })]
  if (isCheckpoint(item)) {
    const inner = item.content[0].text.slice(CHECKPOINT_HEADER.length, -CHECKPOINT_FOOTER.length)
    const lines = []
    for (const raw of inner.split("\n")) {
      try {
        const parsed = JSON.parse(raw)
        if (isObject(parsed) && Object.hasOwn(parsed, "omitted_records")) {
          lines.push(JSON.stringify(parsed))
          continue
        }
        const nestedMeta = isObject(parsed) && (Object.hasOwn(parsed, "index") || Object.hasOwn(parsed, "source"))
          ? { index: parsed.index, source: parsed.source }
          : null
        lines.push(...archiveLines(parsed?.item ?? parsed, nestedMeta))
      } catch {}
    }
    return lines
  }
  const copy = compactDataUrls(item)
  const record = {}
  if (meta && Number.isSafeInteger(meta.index)) record.index = meta.index
  if (meta && typeof meta.source === "string" && meta.source) record.source = meta.source
  record.item = archiveItem(copy)
  return [redactRefs(JSON.stringify(record))]
}

function flatten(items) {
  const flat = []
  const meta = []
  let omitted = 0
  let checkpointNumber = 0
  for (const item of items) {
    if (!isCheckpoint(item)) {
      flat.push(item)
      meta.push(null)
      continue
    }
    checkpointNumber++
    const inner = item.content[0].text.slice(CHECKPOINT_HEADER.length, -CHECKPOINT_FOOTER.length)
    const attachments = item.content.slice(1)
    let recordIndex = 0
    for (const raw of inner.split("\n")) {
      try {
        const parsed = JSON.parse(raw)
        const record = isObject(parsed) && Object.hasOwn(parsed, "item") ? parsed : { item: parsed }
        const count = record.item?.omitted_records
        if (Number.isSafeInteger(count) && count > 0) {
          omitted += count
          continue
        }
        flat.push(restoreAttachments(record.item, attachments))
        meta.push({
          index: Number.isSafeInteger(record.index) ? record.index : recordIndex,
          source: typeof record.source === "string" && record.source ? record.source : `c${checkpointNumber}:${recordIndex}`,
        })
        recordIndex++
      } catch {}
    }
  }
  return { flat, meta, omitted }
}

export function enforceTokenBudget(input, {
  overheadTokens = 0,
  maxTokens = 200_000,
  targetTokens,
  maxTailTurns = 40,
  minTailTurns = 15,
} = {}) {
  if (!Array.isArray(input)) return { input, changed: false, tokens: overheadTokens + estimateTokens(input), protectedRanges: [] }
  const max = Math.max(4000, Math.floor(Number(maxTokens) || 200_000))
  const total = overheadTokens + estimateTokens(input)
  const protectedRanges = crossInstructionRanges(input)
  if (total <= max) return { input, changed: false, tokens: total, protectedRanges }

  const exchanges = recentExchanges(input)
  // Oversized requests still need the ordinary head/tail truncation path.
  for (const index of exchanges) {
    if (estimateTokens(input[index]) > (max - overheadTokens) / 4) exchanges.delete(index)
  }
  const ranges = historyRanges(input, false, exchanges)

  // Give each range a share even when a later tool run alone exceeds the entire budget.
  const costs = ranges.map(({ start, end }) => estimateTokens(input.slice(start, end)))
  const flexible = costs.reduce((sum, cost) => sum + cost, 0)
  const available = Math.max(0, max - (total - flexible))
  const next = []
  let cursor = 0
  let tokens = total
  for (const [index, { start, end }] of ranges.entries()) {
    const cost = costs[index]
    const room = Math.max(flexible > 0 ? Math.floor(available * cost / flexible) : 0, max - (tokens - cost))
    if (cost <= room) continue
    const segment = input.slice(start, end)
    const trimmed = trimSegment(segment, room, targetTokens, maxTailTurns, minTailTurns)
    const savings = cost - estimateTokens(trimmed)
    if (savings <= 0) continue
    for (let index = cursor; index < start; index++) next.push(input[index])
    for (const item of trimmed) next.push(item)
    cursor = end
    tokens -= savings
    if (tokens <= max) break
  }
  if (!cursor) return { input, changed: false, tokens: total, protectedRanges }
  const result = next.concat(input.slice(cursor))
  return { input: result, changed: true, tokens: overheadTokens + estimateTokens(result), protectedRanges: crossInstructionRanges(result) }
}

function compactTailItem(item) {
  if (item.type === "tool_search_output") return { ...item, tools: archiveItem(item).tools }
  if (isToolOutput(item)) {
    return { ...item, output: truncateContent(item.output, TOOL_HEAD, TOOL_TAIL, "tool output excerpted for context budget") }
  }
  if (item.role === "assistant") return { ...item, content: truncateContent(item.content, 300, 120) }
  return item
}

function trimSegment(input, max, targetTokens, maxTailTurns, minTailTurns) {
  const flattened = flatten(input)
  const flat = flattened.flat
  const meta = flattened.meta
  const n = flat.length
  const lines = new Array(n)
  const itemTokens = new Array(n)
  const compactItemTokens = new Float64Array(n)
  const archiveEnd = meta.findLastIndex(Boolean) + 1
  const pending = new Set()
  const runStarts = []
  const prefixLines = new Float64Array(n + 1)
  const suffixItems = new Float64Array(n + 1)
  const compactSuffixItems = new Float64Array(n + 1)
  for (let index = 0; index < n; index++) {
    const item = flat[index]
    lines[index] = archiveLines(item, meta[index])
    prefixLines[index + 1] = prefixLines[index]
    for (const line of lines[index]) prefixLines[index + 1] += estimateTokens(JSON.stringify(line))
    if (index < archiveEnd) continue
    itemTokens[index] = estimateTokens([item])
    const compact = compactTailItem(item)
    compactItemTokens[index] = compact === item ? itemTokens[index] : Math.min(itemTokens[index], estimateTokens([compact]))
    if (!pending.size && isModel(item) && (index === archiveEnd || !isModel(flat[index - 1]))) {
      runStarts.push(index)
    }
    const id = item?.call_id || item?.id
    if (!id) continue
    if (isToolOutput(item)) pending.delete(id)
    else if (["function_call", "custom_tool_call", "local_shell_call", "tool_search_call"].includes(item.type)) pending.add(id)
  }
  for (let index = n - 1; index >= archiveEnd; index--) {
    suffixItems[index] = suffixItems[index + 1] + itemTokens[index]
    compactSuffixItems[index] = compactSuffixItems[index + 1] + compactItemTokens[index]
  }

  const targetInput = Math.min(Math.floor(max * 0.72), targetTokens ?? Infinity)
  const makeCheckpoint = (text) => ({
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: CHECKPOINT_HEADER + text + CHECKPOINT_FOOTER }],
  })
  const wrapperTokens = estimateTokens([makeCheckpoint("")])
  const firstUser = flat.findIndex((item) => item?.role === "user")
  const lastUser = flat.findLastIndex((item) => item?.role === "user")
  const lineCost = (index) => prefixLines[index + 1] - prefixLines[index]
  const pinnedCostAt = (cut) => {
    let cost = 0
    if (firstUser >= 0 && firstUser < cut) cost += lineCost(firstUser)
    if (lastUser > firstUser && lastUser < cut) cost += lineCost(lastUser)
    return cost
  }
  const costAt = (cut) => prefixLines[cut] + wrapperTokens + suffixItems[cut]
  const candidates = runStarts.slice(-maxTailTurns)
  if (!candidates.length) candidates.push(archiveEnd)
  const floorTurns = Math.max(1, Math.min(Math.floor(Number(minTailTurns) || 1), candidates.length))
  const qualityCandidates = candidates.slice(0, candidates.length - floorTurns + 1)

  let best = null
  for (const cut of qualityCandidates) {
    if (costAt(cut) <= targetInput) {
      best = cut
      break
    }
  }
  if (best === null) {
    for (const cut of qualityCandidates) {
      if (costAt(cut) <= max) {
        best = cut
        break
      }
    }
  }
  if (best === null && qualityCandidates.length) {
    const floorCut = qualityCandidates[qualityCandidates.length - 1]
    const compactFloor = (floorCut ? wrapperTokens + 200 : 0) + pinnedCostAt(floorCut) + compactSuffixItems[floorCut]
    if (compactFloor <= max) best = floorCut
  }
  if (best === null) {
    best = candidates[candidates.length - 1]
    for (const cut of candidates) {
      if (costAt(cut) <= targetInput) {
        best = cut
        break
      }
    }
    if (costAt(best) > targetInput) {
      for (const cut of candidates) if (costAt(cut) < costAt(best)) best = cut
    }
  }
  const omitted = {
    omitted_records: flattened.omitted + best,
    first_source: null,
    last_source: null,
    note: "Older archived records were omitted to stay within the context budget; inspect the workspace for their details.",
  }
  let fixed = suffixItems[best] + (best ? wrapperTokens : 0)
  let pinned = 0
  if (firstUser >= 0 && firstUser < best) pinned += lineCost(firstUser)
  if (lastUser > firstUser && lastUser < best) pinned += lineCost(lastUser)
  if (flattened.omitted || (prefixLines[best] > pinned && fixed + prefixLines[best] > max)) {
    let sourceCost = 0
    for (let index = 0; index < best; index++) {
      if (meta[index]) sourceCost = Math.max(sourceCost, estimateTokens(JSON.stringify(JSON.stringify(meta[index].source))))
    }
    fixed += estimateTokens(JSON.stringify(JSON.stringify(omitted))) + 2 * sourceCost
  }
  fixed += pinned
  for (const toolsFirst of [true, false]) {
    for (let index = best; index < n && fixed > max; index++) {
      const savings = itemTokens[index] - compactItemTokens[index]
      if (savings <= 0 || isToolOutput(flat[index]) !== toolsFirst) continue
      flat[index] = compactTailItem(flat[index])
      fixed -= savings
    }
  }
  for (let index = 0; index < n && fixed > max; index++) {
    const item = flat[index]
    if (item?.role !== "user" || (index < best && index !== firstUser && index !== lastUser)) continue
    const room = index < best ? 0 : max - (fixed - itemTokens[index])
    const tail = Math.max(300, Math.floor((room - 128) / 6))
    const compact = { ...item, content: truncateContent(item.content, 2 * tail, tail) }
    if (index < best) {
      lines[index] = archiveLines(compact, meta[index])
      fixed += estimateTokens(JSON.stringify(lines[index][0])) - lineCost(index)
    } else {
      flat[index] = compact
      fixed += estimateTokens([compact]) - itemTokens[index]
    }
  }
  const archive = []
  if (best) {
    omitted.omitted_records = flattened.omitted
    let remaining = max - fixed
    const keep = new Set([firstUser, lastUser])
    for (const user of [true, false]) {
      for (let index = best - 1; index >= 0; index--) {
        if (keep.has(index) || (flat[index]?.role === "user") !== user) continue
        const cost = lineCost(index)
        if (cost <= remaining) {
          remaining -= cost
          keep.add(index)
        }
      }
    }
    for (let index = 0; index < best; index++) {
      if (keep.has(index)) archive.push(...lines[index])
      else {
        const source = meta[index]?.source ?? null
        if (omitted.omitted_records === flattened.omitted) omitted.first_source = source
        omitted.last_source = source
        omitted.omitted_records++
      }
    }
    if (omitted.omitted_records) archive.unshift(JSON.stringify(omitted))
  }
  return best ? [makeCheckpoint(archive.join("\n")), ...flat.slice(best)] : flat
}
