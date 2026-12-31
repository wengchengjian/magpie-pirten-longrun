import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import * as zlib from "node:zlib"

const require = createRequire(import.meta.url)

export const SUPPORTED_CLIENTS = [
  "codex",
  "claude",
  "opencode",
  "pi",
  "dsh",
  "zcode",
  "qoder-cn",
  "qoder",
  "qoderwork",
  "qwenwork",
  "workbuddy",
  "antigravity",
  "gemini",
]

export const RESUMABLE_CLIENTS = new Set(["codex", "claude", "opencode", "pi"])
export const CLAUDE_FAMILY_CLIENTS = new Set(["claude", "qoder-cn", "qoder", "qoderwork", "qwenwork"])

const PIRTEN_MODEL_RE = /(?:pirten|gpt-6(?:[.-]3[.-]astra|[.-]2[.-]sol))/i

export const INJECTED_USER_PREFIXES = [
  "# AGENTS.md",
  "<environment_context>",
  "<app-context>",
  "<turn_aborted>",
  "<subagent_notification>",
  "<skills_instructions>",
  "<skill>",
  "<system-reminder",
  "<task-notification>",
  "<command-name>",
  "<local-command-",
  "[T3 Code:",
  "[Historical user;",
  "Delegated task finished",
  "Context handoff (full_thread_summary)",
  "Another language model started to solve this problem",
  "The following is the Codex agent history whose request action you are assessing",
  "**Incomplete reasoning settings or response**",
  "**Incomplete reasoning settings",
  "Provider error",
  "unexpected status 403",
  "Message Type: NEW_TASK",
  "Message Type: MESSAGE",
  "Message Type: FINAL_ANSWER",
  "Magpie Pirten 长程 LongRun:",
]

const ATTACHMENT_PREFIXES = ["# Files mentioned by the user:", "# Files pasted by the user:"]
const HANDOFF_PATH_RE = /^`[A-Za-z]:[\\/][^`]+\.(?:md|txt|json|jsonl|yaml|yml)`$/
const TRIVIAL_USER_RE = /^(?:继续|continue|go\s+on|proceed|next|ok|okay|k|好的?|行|可以|嗯+|哦+|是的?|对的?|收到|了解|知道了|明白|没问题|谢谢|感谢|你好|您好|嗨|哈喽|开始吧?|做吧|改吧|跑吧|执行|下一步|同意|确认|通过|批准|不用|算了|跳过|yes|yeah|yep|yup|no|nope|sure|fine|good|great|nice|cool|thanks|thank\s+you|thx|ty|hi|hello|hey|go|run|start|do\s+it|lgtm|approved?|confirm(?:ed)?|skip|pass|done|1)[.。!！?？…~\s]*$/i
const PUNCT_OR_DIGIT_ONLY_RE = /^[\s\p{P}\p{S}\d]+$/u
const SKIP_USER_PREFIXES = [
  "# AGENTS.md",
  "<environment_context>",
  "<app-context>",
  "<turn_aborted>",
  "<system-reminder",
  "<task-notification>",
  "Delegated task finished",
]

function object(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

export function isPirtenModelRef(model) {
  return PIRTEN_MODEL_RE.test(String(model || "").trim())
}

export function stripSystemBlocks(text) {
  let out = String(text || "")
  out = out.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, "")
  out = out.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
  const userReq = out.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  if (userReq) out = userReq[1]
  return out.trim()
}

export function contentText(content) {
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content)) return ""
  const text = content
    .map((part) => {
      if (typeof part === "string") return part
      if (object(part) && typeof part.text === "string") return part.text
      return ""
    })
    .filter(Boolean)
    .join("\n")
    .trim()
  const attachmentRequest = text.match(/## My request:\s*([\s\S]*)$/)
  if (attachmentRequest && ATTACHMENT_PREFIXES.some((prefix) => text.startsWith(prefix))) {
    const requestParts = attachmentRequest[1]
      .replace(/<image\b[^>]*>/gi, "")
      .replace(/<\/image>/gi, "")
      .trim()
    const hasImage = content.some((part) => object(part) && part.type === "input_image")
    return hasImage && !requestParts ? "[image attachment]" : requestParts
  }
  if (ATTACHMENT_PREFIXES.some((prefix) => text.startsWith(prefix))) return ""
  if (/^\[\$[^\]]+\]\([^)]+\)/.test(text)) {
    return text.replace(/^\[\$[^\]]+\]\([^)]+\)\s*/, "").trim()
  }
  return text
}

function isInjectedText(text) {
  const trimmed = String(text || "").trim()
  if (!trimmed) return true
  if (HANDOFF_PATH_RE.test(trimmed)) return true
  if (INJECTED_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return true
  if (/^\[\$[^\]]*handoff[^\]]*\]\([^)]+\)$/i.test(trimmed)) return true
  return false
}

export function isRealUser(text) {
  return !isInjectedText(text)
}

export function isMeaningfulUser(text) {
  const trimmed = String(text || "").trim()
  if (!isRealUser(trimmed)) return false
  if (PUNCT_OR_DIGIT_ONLY_RE.test(trimmed)) return false
  return !TRIVIAL_USER_RE.test(trimmed)
}

export function isCountableUser(text) {
  const trimmed = String(text || "").trim()
  if (!trimmed) return false
  return !SKIP_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

export function parseClientList(raw, { defaultClients = SUPPORTED_CLIENTS } = {}) {
  const text = String(raw || "").trim().toLowerCase()
  if (!text || text === "all") return [...defaultClients]
  if (text === "resumable") return SUPPORTED_CLIENTS.filter((client) => RESUMABLE_CLIENTS.has(client))
  const seen = new Set()
  const out = []
  for (const token of text.split(",").map((part) => part.trim()).filter(Boolean)) {
    if (token === "all") {
      for (const client of defaultClients) {
        if (!seen.has(client)) { seen.add(client); out.push(client) }
      }
      continue
    }
    if (token === "resumable") {
      for (const client of SUPPORTED_CLIENTS) {
        if (RESUMABLE_CLIENTS.has(client) && !seen.has(client)) { seen.add(client); out.push(client) }
      }
      continue
    }
    if (!SUPPORTED_CLIENTS.includes(token)) {
      throw new Error(`--client contains unsupported client "${token}"; supported: all, resumable, ${SUPPORTED_CLIENTS.join(", ")}`)
    }
    if (!seen.has(token)) {
      seen.add(token)
      out.push(token)
    }
  }
  if (!out.length) {
    throw new Error(`--client must specify at least one client (${SUPPORTED_CLIENTS.join(", ")})`)
  }
  return out
}

export function defaultAgentLocations(env = process.env, home = homedir()) {
  const xdgData = env.XDG_DATA_HOME ? resolve(env.XDG_DATA_HOME) : join(home, ".local", "share")
  return {
    codex: env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(home, ".codex"),
    claude: env.CLAUDE_HOME ? resolve(env.CLAUDE_HOME) : join(home, ".claude"),
    opencode: env.OPENCODE_DB ? resolve(env.OPENCODE_DB) : join(xdgData, "opencode", "opencode.db"),
    pi: env.PI_HOME ? resolve(env.PI_HOME) : join(home, ".pi", "agent"),
    dsh: env.DSH_HOME ? resolve(env.DSH_HOME) : join(home, ".dsh"),
    zcode: env.ZCODE_DB ? resolve(env.ZCODE_DB) : join(home, ".zcode", "cli", "db", "db.sqlite"),
    "qoder-cn": env.QODER_CN_HOME ? resolve(env.QODER_CN_HOME) : join(home, ".qoder-cn"),
    qoder: env.QODER_HOME ? resolve(env.QODER_HOME) : join(home, ".qoder"),
    qoderwork: env.QODERWORK_HOME ? resolve(env.QODERWORK_HOME) : join(home, ".qoderworkcn"),
    qwenwork: env.QWENWORK_HOME ? resolve(env.QWENWORK_HOME) : join(home, ".qwenworkcn"),
    workbuddy: env.WORKBUDDY_HOME ? resolve(env.WORKBUDDY_HOME) : join(home, ".workbuddy"),
    antigravity: env.ANTIGRAVITY_HOME ? resolve(env.ANTIGRAVITY_HOME) : join(home, ".gemini", "antigravity"),
    gemini: env.GEMINI_HOME ? resolve(env.GEMINI_HOME) : join(home, ".gemini"),
  }
}

export function walkFiles(dir, predicate) {
  if (!dir || !existsSync(dir)) return []
  const out = []
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && predicate(full, entry.name)) out.push(full)
    }
  }
  out.sort()
  return out
}

function readJsonLinesWithHash(file) {
  let text
  try { text = readFileSync(file, "utf8") } catch { return { rows: [], sourceHash: "" } }
  const out = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const value = JSON.parse(line)
      if (object(value)) out.push(value)
    } catch {
      // Tolerate truncated trailing line on active sessions.
    }
  }
  return { rows: out, sourceHash: hashText(text) }
}

const CLAUDE_SKIP_LINE_RE = /"type"\s*:\s*"(?:progress|file-history-snapshot)"/
const RAW_TIMESTAMP_RE = /"timestamp"\s*:\s*"([^"]+)"/
const AGENT_SUMMARY_CACHE_MAX = 4096
const AGENT_SUMMARY_CACHE = new Map()

function agentCacheSet(key, entry) {
  if (AGENT_SUMMARY_CACHE.has(key)) AGENT_SUMMARY_CACHE.delete(key)
  AGENT_SUMMARY_CACHE.set(key, entry)
  if (AGENT_SUMMARY_CACHE.size > AGENT_SUMMARY_CACHE_MAX) {
    AGENT_SUMMARY_CACHE.delete(AGENT_SUMMARY_CACHE.keys().next().value)
  }
}

export function clearAgentSessionCache() {
  AGENT_SUMMARY_CACHE.clear()
}

function statFileSafe(file) {
  try {
    const st = statSync(file)
    return { mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return null
  }
}

function sqliteEffectiveMtimeMs(dbPath) {
  let maxMtime = 0
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-journal`]) {
    const st = statFileSafe(candidate)
    if (st && st.mtimeMs > maxMtime) maxMtime = st.mtimeMs
  }
  return maxMtime
}

function parseJsonLines(file, { skipLineRe = null } = {}) {
  let text
  try { text = readFileSync(file, "utf8") } catch { return [] }
  const out = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    if (skipLineRe && skipLineRe.test(line)) continue
    try {
      const value = JSON.parse(line)
      if (object(value)) out.push(value)
    } catch {
      // Tolerate truncated trailing line on active sessions.
    }
  }
  return out
}

function toIso(ts) {
  if (!ts) return ""
  if (typeof ts === "string") {
    const ms = Date.parse(ts)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : ts
  }
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
    return new Date(ts).toISOString()
  }
  return ""
}

function toMs(ts) {
  if (typeof ts === "number" && Number.isFinite(ts)) return ts
  if (typeof ts === "string" && ts) {
    const ms = Date.parse(ts)
    return Number.isFinite(ms) ? ms : 0
  }
  return 0
}

function stringifyToolArg(value) {
  if (typeof value === "string") return value
  try { return JSON.stringify(value ?? {}) } catch { return "{}" }
}

function stringifyToolOutput(value) {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part
        if (object(part) && typeof part.text === "string") return part.text
        try { return JSON.stringify(part) } catch { return "" }
      })
      .filter(Boolean)
      .join("\n")
  }
  if (object(value) && typeof value.text === "string") return value.text
  try { return JSON.stringify(value ?? "") } catch { return "" }
}

function loadSqlite() {
  try {
    return require("node:sqlite")
  } catch {
    return null
  }
}

function hashText(text) {
  return createHash("sha256").update(text).digest("hex")
}

// ---------------------------------------------------------------------------
// 1. Claude-family JSONL (claude, qoder-cn, qoder, qoderwork, qwenwork)
// ---------------------------------------------------------------------------

function claudeUserText(content) {
  if (typeof content === "string") return stripSystemBlocks(content)
  if (!Array.isArray(content)) return ""
  const nonTool = content.filter((part) => !(object(part) && part.type === "tool_result"))
  if (!nonTool.length) return ""
  const text = stripSystemBlocks(
    nonTool
      .map((part) => {
        if (typeof part === "string") return part
        if (object(part) && typeof part.text === "string") return part.text
        return ""
      })
      .filter(Boolean)
      .join("\n"),
  )
  if (!text && nonTool.some((part) => object(part) && part.type === "image")) {
    return "[image attachment]"
  }
  return text
}

function claudeAssistantText(content) {
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (object(part) && part.type === "text" && typeof part.text === "string") return part.text
      return ""
    })
    .filter(Boolean)
    .join("\n")
    .trim()
}

export function summarizeClaudeLikeRollout(file, client = "claude", { pirtenOnly = false } = {}) {
  let rawText = ""
  try {
    const buffer = readFileSync(file)
    if (pirtenOnly && buffer.length > 0) {
      const latin = buffer.toString("latin1")
      if (!PIRTEN_MODEL_RE.test(latin)) return null
    }
    rawText = buffer.toString("utf8")
  } catch {
    rawText = ""
  }
  const rows = []
  let skippedStartedAt = ""
  let skippedLastActivityAt = ""
  if (rawText) {
    for (const line of rawText.split(/\r?\n/)) {
      if (!line.trim()) continue
      if (CLAUDE_SKIP_LINE_RE.test(line)) {
        const tsMatch = line.match(RAW_TIMESTAMP_RE)
        if (tsMatch) {
          const ts = toIso(tsMatch[1])
          if (ts) {
            if (!skippedStartedAt || ts < skippedStartedAt) skippedStartedAt = ts
            if (!skippedLastActivityAt || ts > skippedLastActivityAt) skippedLastActivityAt = ts
          }
        }
        continue
      }
      try {
        const value = JSON.parse(line)
        if (object(value)) rows.push(value)
      } catch {
        // Tolerate truncated trailing line on active sessions.
      }
    }
  }
  const fileSessionId = basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1]
    || basename(file, ".jsonl")
  const isSubagentPath = file.split(/[\\/]/).includes("subagents")
  let sessionId = ""
  let isSidechain = isSubagentPath
  let startedAt = skippedStartedAt
  let cwd = ""
  let lastAssistantAt = ""
  let lastActivityAt = skippedLastActivityAt
  let lastInputTokens = 0
  let taskOpen = false
  let blocked = false
  let realUserTurns = 0
  let meaningfulUserTurns = 0
  let assistantTurns = 0
  let pirtenRealUserTurns = 0
  let pirtenMeaningfulUserTurns = 0
  let pirtenAssistantTurns = 0
  let lastModel = ""
  let pendingUser = null
  const modelSet = new Set()
  const assistantEntries = new Map()
  const completedAssistantIds = new Set()
  const pendingToolIds = new Set()
  const taskCompletes = []
  const events = []
  const rawUserEvents = []

  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx]
    const ts = toIso(row.timestamp)
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts
    if (ts && (!lastActivityAt || ts > lastActivityAt)) lastActivityAt = ts
    if (row.sessionId && !sessionId) sessionId = String(row.sessionId)
    if (row.cwd && !cwd) cwd = String(row.cwd)
    if (row.type === "workspace-directories" && Array.isArray(row.directories) && row.directories[0] && !cwd) {
      cwd = String(row.directories[0])
    }
    if (row.type === "runtime-config" && row.model) {
      const m = String(row.model).trim()
      if (m) { modelSet.add(m); lastModel = m }
    }
    if (row.isSidechain === true) isSidechain = true

    if (row.type === "user" && !row.isMeta && !row.isSidechain) {
      const msg = object(row.message) ? row.message : null
      if (!msg || msg.role !== "user") continue
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (object(part) && part.type === "tool_result" && part.tool_use_id) {
            pendingToolIds.delete(String(part.tool_use_id))
          }
        }
      }
      const text = claudeUserText(msg.content)
      if (!text) continue
      rawUserEvents.push(toMs(ts))
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      const real = isRealUser(text)
      const meaningful = isMeaningfulUser(text)
      if (real) realUserTurns++
      if (meaningful) meaningfulUserTurns++
      if (real || meaningful) {
        pendingUser = { real, meaningful, countedForPirten: false }
      }
      if (!real) continue
      taskOpen = true
      events.push({ role: "user", text, time: toMs(ts) })
      continue
    }

    if (row.type === "assistant" && !row.isSidechain) {
      const msg = object(row.message) ? row.message : null
      if (!msg) continue
      const rawModel = String(msg.model || "").trim()
      const model = rawModel && rawModel !== "<synthetic>" ? rawModel : ""
      if (model) {
        modelSet.add(model)
        lastModel = model
      }
      const usage = object(msg.usage) ? msg.usage : null
      if (usage) {
        const input = Number(usage.input_tokens || 0)
          + Number(usage.cache_read_input_tokens || 0)
          + Number(usage.cache_creation_input_tokens || 0)
        if (Number.isFinite(input) && input > 0) lastInputTokens = Math.max(lastInputTokens, input)
      }
      const text = claudeAssistantText(msg.content)
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      const msgKey = String(msg.id || `row_${idx}`)
      const isPirten = isPirtenModelRef(model)
      let assistantEntry = assistantEntries.get(msgKey)
      if (!assistantEntry) {
        assistantTurns++
        if (isPirten) pirtenAssistantTurns++
        const event = { role: "assistant", text: text || "[tool_use]", time: toMs(ts) }
        events.push(event)
        assistantEntry = { event, texts: text ? [text] : [], countedPirten: isPirten }
        assistantEntries.set(msgKey, assistantEntry)
        lastAssistantAt = ts || lastAssistantAt
      } else {
        if (text && !assistantEntry.texts.includes(text)) {
          assistantEntry.texts.push(text)
          assistantEntry.event.text = assistantEntry.texts.join("\n")
        }
        const rowMs = toMs(ts)
        if (rowMs > assistantEntry.event.time) assistantEntry.event.time = rowMs
        if (ts && (!lastAssistantAt || ts > lastAssistantAt)) lastAssistantAt = ts
        if (isPirten && !assistantEntry.countedPirten) {
          assistantEntry.countedPirten = true
          pirtenAssistantTurns++
        }
      }
      if (pendingUser && !pendingUser.countedForPirten && isPirten) {
        pendingUser.countedForPirten = true
        if (pendingUser.real) pirtenRealUserTurns++
        if (pendingUser.meaningful) pirtenMeaningfulUserTurns++
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (object(part) && part.type === "tool_use" && part.id) {
            pendingToolIds.add(String(part.id))
          }
        }
      }
      if (msg.stop_reason === "tool_use") {
        taskOpen = true
      } else if (msg.stop_reason === "max_tokens") {
        taskOpen = false
      } else if (msg.stop_reason === "end_turn" || msg.stop_reason === "stop_sequence" || msg.stop_reason === "stop") {
        taskOpen = false
        if (!completedAssistantIds.has(msgKey) && ts) {
          completedAssistantIds.add(msgKey)
          const ms = toMs(ts)
          const fullText = assistantEntry.texts.join("\n")
          if (ms > 0) taskCompletes.push({ time: ms, lastAgentLength: fullText.length })
        }
      }
    }
  }

  sessionId = fileSessionId || sessionId
  const firstUserEvent = events.find((event) => event.role === "user")
  const firstUser = firstUserEvent ? firstUserEvent.text.replace(/\s+/g, " ").trim().slice(0, 80) : ""
  const models = [...modelSet].filter(Boolean)
  const pirtenModels = models.filter(isPirtenModelRef)
  return {
    client,
    resumable: RESUMABLE_CLIENTS.has(client),
    file,
    sessionId,
    metaSessionId: sessionId,
    threadSource: isSidechain ? "subagent" : "user",
    historyBase: "",
    forkedFrom: "",
    models,
    pirtenModels,
    lastModel,
    switchedModels: models.length > 1,
    firstUser,
    realUserTurns,
    meaningfulUserTurns,
    assistantTurns,
    pirtenRealUserTurns,
    pirtenMeaningfulUserTurns,
    pirtenAssistantTurns,
    startedAt,
    cwd,
    originator: client === "claude" ? "claude_code" : client,
    events,
    rawUserEvents,
    taskCompletes,
    lastAssistantAt,
    lastActivityAt,
    lastInputTokens,
    unmatchedToolCalls: pendingToolIds.size,
    taskOpen,
    blocked,
  }
}

export function normalizeClaudeLikeToCodexRows(file, client = "claude") {
  const { rows, sourceHash } = readJsonLinesWithHash(file)
  const fileSessionId = basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1]
    || basename(file, ".jsonl")
  const isSubagentPath = file.split(/[\\/]/).includes("subagents")
  let sessionId = ""
  let cwd = ""
  let startedAt = ""
  let isSidechain = isSubagentPath
  let lastModel = ""

  // Merge streaming assistant chunks by message.id in first-appearance order
  const ordered = []
  const assistantById = new Map()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const ts = toIso(row.timestamp)
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts
    if (row.sessionId && !sessionId) sessionId = String(row.sessionId)
    if (row.cwd && !cwd) cwd = String(row.cwd)
    if (row.type === "workspace-directories" && Array.isArray(row.directories) && row.directories[0] && !cwd) {
      cwd = String(row.directories[0])
    }
    if (row.type === "runtime-config" && row.model) lastModel = String(row.model).trim()
    if (row.isSidechain === true) isSidechain = true

    if (row.type === "user" && !row.isMeta && !row.isSidechain && object(row.message) && row.message.role === "user") {
      ordered.push({ kind: "user", ts, content: row.message.content })
    } else if (row.type === "assistant" && !row.isSidechain && object(row.message)) {
      const msg = row.message
      const model = String(msg.model || "").trim()
      if (model && model !== "<synthetic>") lastModel = model
      const key = String(msg.id || `row_${i}`)
      let entry = assistantById.get(key)
      if (!entry) {
        entry = { kind: "assistant", ts, texts: [], toolCalls: [], seenCalls: new Set(), stopReason: "", model: lastModel }
        assistantById.set(key, entry)
        ordered.push(entry)
      }
      if (ts) entry.ts = ts
      if (msg.stop_reason) entry.stopReason = String(msg.stop_reason)
      const parts = Array.isArray(msg.content) ? msg.content : typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : []
      for (const part of parts) {
        if (object(part) && part.type === "text" && typeof part.text === "string" && part.text.trim()) {
          entry.texts.push(part.text)
        } else if (object(part) && part.type === "tool_use" && part.id && !entry.seenCalls.has(part.id)) {
          entry.seenCalls.add(part.id)
          entry.toolCalls.push({
            id: String(part.id),
            name: String(part.name || "tool"),
            arguments: stringifyToolArg(part.input),
          })
        }
      }
    }
  }

  sessionId = fileSessionId || sessionId
  const out = [{
    timestamp: startedAt,
    ordinal: 0,
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      timestamp: startedAt,
      cwd,
      model: lastModel || undefined,
      thread_source: isSidechain ? "subagent" : "user",
      originator: client,
    },
  }]

  let turnOpen = false
  let pendingToolIds = new Set()
  let lastAssistantText = ""
  const closeTurn = (ts) => {
    if (!turnOpen) return
    out.push({
      timestamp: ts,
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: lastAssistantText },
    })
    turnOpen = false
    pendingToolIds.clear()
    lastAssistantText = ""
  }

  for (const item of ordered) {
    if (item.kind === "user") {
      const parts = Array.isArray(item.content) ? item.content : []
      const toolResults = parts.filter((p) => object(p) && p.type === "tool_result" && p.tool_use_id)
      for (const tr of toolResults) {
        const id = String(tr.tool_use_id)
        pendingToolIds.delete(id)
        out.push({
          timestamp: item.ts,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: id,
            output: stringifyToolOutput(tr.content),
          },
        })
      }
      const userText = claudeUserText(item.content)
      if (userText) {
        if (turnOpen && pendingToolIds.size === 0 && lastAssistantText) {
          closeTurn(item.ts)
        }
        out.push({
          timestamp: item.ts,
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: userText }] },
        })
        if (isRealUser(userText)) {
          out.push({ timestamp: item.ts, type: "event_msg", payload: { type: "task_started" } })
          turnOpen = true
          lastAssistantText = ""
        }
      }
    } else if (item.kind === "assistant") {
      const text = item.texts.join("\n").trim()
      if (text) {
        lastAssistantText = text
        out.push({
          timestamp: item.ts,
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
        })
      }
      for (const call of item.toolCalls) {
        pendingToolIds.add(call.id)
        lastAssistantText = ""
        out.push({
          timestamp: item.ts,
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: call.id,
            name: call.name,
            arguments: call.arguments,
          },
        })
      }
      if (item.stopReason === "max_tokens" || item.stopReason === "length") {
        if (turnOpen) {
          out.push({ timestamp: item.ts, type: "event_msg", payload: { type: "turn_aborted" } })
          turnOpen = false
          pendingToolIds.clear()
          lastAssistantText = ""
        }
      } else if (item.stopReason === "end_turn" || item.stopReason === "stop_sequence" || item.stopReason === "stop") {
        if (pendingToolIds.size === 0) closeTurn(item.ts)
      }
    }
  }
  if (turnOpen && pendingToolIds.size === 0 && lastAssistantText) {
    closeTurn(out.at(-1)?.timestamp || startedAt)
  }
  out.forEach((row, idx) => { row.ordinal = idx })
  return {
    client,
    file,
    sourceHash,
    sessionId,
    threadSource: isSidechain ? "subagent" : "user",
    forkedFrom: "",
    historyBase: null,
    rows: out,
  }
}

// ---------------------------------------------------------------------------
// 2. OpenCode SQLite (v1 session/message/part + v2 session_v2/session_message/session_part)
// ---------------------------------------------------------------------------

function parseJsonSafe(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null
  try {
    const val = JSON.parse(raw)
    return object(val) ? val : null
  } catch {
    return null
  }
}

function opencodeModelRef(data) {
  if (!object(data)) return ""
  if (data.providerID && data.modelID) return `${data.providerID}/${data.modelID}`
  if (object(data.model)) {
    const p = data.model.providerID || data.model.provider || ""
    const id = data.model.modelID || data.model.id || ""
    if (p && id) return `${p}/${id}`
    if (id) return String(id)
  }
  return ""
}

function opencodeInputTokens(tokens) {
  if (!object(tokens)) return 0
  const base = Number(tokens.input || 0)
  const cacheRead = Number(tokens.cache?.read || 0)
  const cacheWrite = Number(tokens.cache?.write || 0)
  const total = Number(tokens.total || 0)
  return Math.max(base + cacheRead + cacheWrite, total > 0 ? total : 0)
}

function buildOpenCodeSessionRecord(dbPath, meta, orderedMessages, schemaVersion, {
  client = "opencode",
  resumable = true,
} = {}) {
  const sessionId = String(meta.id || "")
  const isSubagent = Boolean(meta.parent_id)
  const forkedFrom = String(meta.fork_session_id || "")
  const cwd = String(meta.directory || "")
  const startedAt = toIso(meta.time_created)
  let lastAssistantAt = ""
  let lastActivityAt = toIso(meta.time_updated) || startedAt
  let lastInputTokens = 0
  let taskOpen = Boolean(meta.time_busy)
  let blocked = false
  let unmatchedToolCalls = 0
  let realUserTurns = 0
  let meaningfulUserTurns = 0
  let assistantTurns = 0
  let pirtenRealUserTurns = 0
  let pirtenMeaningfulUserTurns = 0
  let pirtenAssistantTurns = 0
  let lastModel = ""
  let pendingUser = null
  const modelSet = new Set()
  const taskCompletes = []
  const events = []

  const codexRows = [{
    timestamp: startedAt,
    ordinal: 0,
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      timestamp: startedAt,
      cwd,
      thread_source: isSubagent ? "subagent" : "user",
      forked_from_id: forkedFrom || undefined,
      originator: `${client}-${schemaVersion}`,
    },
  }]

  let turnOpen = false
  let lastAsstText = ""
  const closeTurn = (ts) => {
    if (!turnOpen) return
    codexRows.push({
      timestamp: ts,
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: lastAsstText },
    })
    turnOpen = false
    lastAsstText = ""
  }

  for (const item of orderedMessages) {
    const ts = toIso(item.timeCreated)
    if (ts && (!lastActivityAt || ts > lastActivityAt)) lastActivityAt = ts
    if (item.kind === "compaction") {
      codexRows.push({ timestamp: ts, type: "compacted", payload: { message: "opencode compaction" } })
      continue
    }
    if (item.kind === "idle") {
      if (item.interrupted) {
        taskOpen = false
        if (turnOpen) {
          codexRows.push({ timestamp: ts, type: "event_msg", payload: { type: "turn_aborted" } })
          turnOpen = false
          lastAsstText = ""
        }
      } else {
        taskOpen = false
        if (turnOpen && lastAsstText) closeTurn(ts)
      }
      continue
    }
    if (item.kind === "user") {
      const text = stripSystemBlocks(item.text)
      if (!text) continue
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      if (item.model) { modelSet.add(item.model); lastModel = item.model }
      const real = isRealUser(text)
      const meaningful = isMeaningfulUser(text)
      if (real) realUserTurns++
      if (meaningful) meaningfulUserTurns++
      if (real || meaningful) pendingUser = { real, meaningful, countedForPirten: false }
      if (isCountableUser(text)) events.push({ role: "user", text, time: toMs(item.timeCreated) })
      if (turnOpen && lastAsstText) closeTurn(ts)
      codexRows.push({
        timestamp: ts,
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      })
      if (real) {
        codexRows.push({ timestamp: ts, type: "event_msg", payload: { type: "task_started" } })
        turnOpen = true
        lastAsstText = ""
      }
      continue
    }
    if (item.kind === "assistant") {
      if (item.model) { modelSet.add(item.model); lastModel = item.model }
      if (item.inputTokens > 0) lastInputTokens = Math.max(lastInputTokens, item.inputTokens)
      const text = String(item.text || "").trim()
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      const hasAny = Boolean(text) || item.tools.length > 0
      if (hasAny) {
        assistantTurns++
        const isPirten = isPirtenModelRef(item.model)
        if (isPirten) pirtenAssistantTurns++
        if (pendingUser && !pendingUser.countedForPirten && isPirten) {
          pendingUser.countedForPirten = true
          if (pendingUser.real) pirtenRealUserTurns++
          if (pendingUser.meaningful) pirtenMeaningfulUserTurns++
        }
        events.push({ role: "assistant", text: text || "[tool_use]", time: toMs(item.timeCompleted || item.timeCreated) })
        lastAssistantAt = toIso(item.timeCompleted || item.timeCreated) || lastAssistantAt
      }
      if (text) {
        lastAsstText = text
        codexRows.push({
          timestamp: ts,
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
        })
      }
      for (const tool of item.tools) {
        lastAsstText = ""
        codexRows.push({
          timestamp: ts,
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: tool.callId,
            name: tool.name,
            arguments: stringifyToolArg(tool.input),
          },
        })
        if (tool.completed) {
          codexRows.push({
            timestamp: toIso(tool.timeCompleted || item.timeCompleted || item.timeCreated),
            type: "response_item",
            payload: {
              type: "function_call_output",
              call_id: tool.callId,
              output: tool.output,
            },
          })
        } else {
          unmatchedToolCalls++
        }
      }
      if (item.finish === "stop" || item.finish === "end_turn") {
        taskOpen = false
        const doneMs = toMs(item.timeCompleted || item.timeCreated)
        if (doneMs > 0) taskCompletes.push({ time: doneMs, lastAgentLength: text.length })
        closeTurn(toIso(doneMs))
      } else if (item.finish === "tool-calls" || item.finish === "tool_use") {
        taskOpen = true
      } else if (item.finish === "error" || item.finish === "aborted" || item.finish === "length" || item.finish === "max_tokens" || item.finish === "incomplete") {
        taskOpen = false
        if (turnOpen) {
          codexRows.push({ timestamp: ts, type: "event_msg", payload: { type: "turn_aborted" } })
          turnOpen = false
          lastAsstText = ""
        }
      }
    }
  }

  if (lastModel && !codexRows[0].payload.model) codexRows[0].payload.model = lastModel
  codexRows.forEach((row, idx) => { row.ordinal = idx })

  const firstUserEvent = events.find((event) => event.role === "user")
  const firstUser = firstUserEvent ? firstUserEvent.text.replace(/\s+/g, " ").trim().slice(0, 80) : ""
  const models = [...modelSet].filter(Boolean)
  const pirtenModels = models.filter(isPirtenModelRef)
  if (lastInputTokens <= 0) {
    const metaTokens = Number(meta.tokens_input || 0) + Number(meta.tokens_cache_read || 0)
    const textChars = events.reduce((sum, event) => sum + String(event.text || "").length, 0)
    lastInputTokens = metaTokens > 0 ? metaTokens : Math.ceil(textChars / 3)
  }

  return {
    summary: {
      client,
      resumable,
      file: dbPath,
      sessionId,
      metaSessionId: sessionId,
      threadSource: isSubagent ? "subagent" : "user",
      historyBase: "",
      forkedFrom,
      models,
      pirtenModels,
      lastModel,
      switchedModels: models.length > 1,
      firstUser,
      realUserTurns,
      meaningfulUserTurns,
      assistantTurns,
      pirtenRealUserTurns,
      pirtenMeaningfulUserTurns,
      pirtenAssistantTurns,
      startedAt,
      cwd,
      originator: `${client}-${schemaVersion}`,
      events,
      taskCompletes,
      lastAssistantAt,
      lastActivityAt,
      lastInputTokens,
      unmatchedToolCalls,
      taskOpen,
      blocked,
    },
    normalized: {
      client,
      file: `${dbPath}#${sessionId}`,
      sourceHash: hashText(`${client}:${schemaVersion}:${sessionId}:${orderedMessages.length}:${lastActivityAt}`),
      sessionId,
      threadSource: isSubagent ? "subagent" : "user",
      forkedFrom,
      historyBase: null,
      rows: codexRows,
    },
  }
}

export function readOpenCodeDb(dbPath, {
  sessionId = "",
  client = "opencode",
  resumable = true,
  minMtimeMs = 0,
  pirtenOnly = false,
} = {}) {
  if (!dbPath || !existsSync(dbPath)) return []
  if (minMtimeMs > 0 && !sessionId) {
    const dbMtime = sqliteEffectiveMtimeMs(dbPath)
    if (dbMtime > 0 && dbMtime < minMtimeMs) return []
  }
  const sqlite = loadSqlite()
  if (!sqlite?.DatabaseSync) return []
  let db
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return []
  }
  try {
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name)),
    )
    const records = []
    const seenSessionIds = new Set()

    // Prefer v2 schema first (newer OpenCode versions)
    if (tables.has("session_v2") && tables.has("session_message")) {
      const sessions = sessionId
        ? db.prepare("SELECT * FROM session_v2 WHERE id = ?").all(sessionId)
        : minMtimeMs > 0
          ? db.prepare("SELECT * FROM session_v2 WHERE time_updated >= ? OR (time_updated > 0 AND time_updated < 10000000000 AND time_updated * 1000 >= ?) ORDER BY time_updated DESC").all(minMtimeMs, minMtimeMs)
          : db.prepare("SELECT * FROM session_v2 ORDER BY time_updated DESC").all()
      if (sessions.length) {
        const msgStmt = db.prepare("SELECT id, type, seq, time_created, time_updated, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC")
        const partStmt = tables.has("session_part")
          ? db.prepare("SELECT message_id, ordinal, type, call_id, time_created, time_updated, data FROM session_part WHERE session_id = ? ORDER BY ordinal ASC")
          : null
        for (const sess of sessions) {
          seenSessionIds.add(String(sess.id))
          const msgRows = msgStmt.all(sess.id)
          if (pirtenOnly && !sessionId) {
            const hasPirten = msgRows.some((m) => typeof m.data === "string" && PIRTEN_MODEL_RE.test(m.data))
            if (!hasPirten) continue
          }
          const partsByMsg = new Map()
          if (partStmt) {
            for (const p of partStmt.all(sess.id)) {
              const list = partsByMsg.get(p.message_id) || []
              list.push(p)
              partsByMsg.set(p.message_id, list)
            }
          }
          const ordered = []
          for (const m of msgRows) {
            const data = parseJsonSafe(m.data) || {}
            if (m.type === "user") {
              const textParts = (partsByMsg.get(m.id) || [])
                .map((p) => parseJsonSafe(p.data))
                .filter((d) => d && d.type === "text" && typeof d.text === "string")
                .map((d) => d.text)
              const text = String(data.text || textParts.join("\n") || "").trim()
              ordered.push({ kind: "user", timeCreated: m.time_created, text, model: opencodeModelRef(data) })
            } else if (m.type === "assistant") {
              const mParts = partsByMsg.get(m.id) || []
              const texts = []
              const tools = []
              if (Array.isArray(data.content)) {
                for (const c of data.content) {
                  if (object(c) && c.type === "text" && typeof c.text === "string") texts.push(c.text)
                }
              }
              for (const p of mParts) {
                const pd = parseJsonSafe(p.data)
                if (!pd) continue
                if (p.type === "text" && typeof pd.text === "string") texts.push(pd.text)
                else if (p.type === "tool") {
                  const state = object(pd.state) ? pd.state : {}
                  const status = String(state.status || "")
                  const completed = status === "completed" || status === "error"
                  const output = status === "error"
                    ? String(state.error || state.output || "tool error")
                    : stringifyToolOutput(state.output ?? "")
                  tools.push({
                    callId: String(p.call_id || pd.id || pd.callID || `${m.id}_${p.ordinal}`),
                    name: String(pd.name || pd.tool || "tool"),
                    input: state.input ?? {},
                    completed,
                    output,
                    timeCompleted: p.time_updated || m.time_updated,
                  })
                }
              }
              ordered.push({
                kind: "assistant",
                timeCreated: m.time_created,
                timeCompleted: data.time?.completed || m.time_updated,
                model: opencodeModelRef(data),
                inputTokens: opencodeInputTokens(data.tokens),
                text: texts.join("\n").trim(),
                tools,
                finish: String(data.finish || ""),
              })
            } else if (m.type === "idle") {
              ordered.push({ kind: "idle", timeCreated: m.time_created, interrupted: data.outcome === "interrupted" })
            } else if (m.type === "compaction") {
              ordered.push({ kind: "compaction", timeCreated: m.time_created })
            }
          }
          records.push(buildOpenCodeSessionRecord(dbPath, sess, ordered, "v2", { client, resumable }))
        }
      }
    }

    // Legacy v1 schema (session / message / part)
    if (tables.has("session") && tables.has("message")) {
      const sessions = sessionId
        ? db.prepare("SELECT * FROM session WHERE id = ?").all(sessionId)
        : minMtimeMs > 0
          ? db.prepare("SELECT * FROM session WHERE time_updated >= ? OR (time_updated > 0 AND time_updated < 10000000000 AND time_updated * 1000 >= ?) ORDER BY time_updated DESC").all(minMtimeMs, minMtimeMs)
          : db.prepare("SELECT * FROM session ORDER BY time_updated DESC").all()
      if (sessions.length) {
        const msgStmt = db.prepare("SELECT id, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created ASC")
        const partStmt = tables.has("part")
          ? db.prepare("SELECT id, message_id, time_created, time_updated, data FROM part WHERE session_id = ? ORDER BY time_created ASC")
          : null
        for (const sess of sessions) {
          if (seenSessionIds.has(String(sess.id))) continue
          seenSessionIds.add(String(sess.id))
          const msgRows = msgStmt.all(sess.id)
          if (pirtenOnly && !sessionId) {
            const hasPirten = msgRows.some((m) => typeof m.data === "string" && PIRTEN_MODEL_RE.test(m.data))
            if (!hasPirten) continue
          }
          const partsByMsg = new Map()
          if (partStmt) {
            for (const p of partStmt.all(sess.id)) {
              const list = partsByMsg.get(p.message_id) || []
              list.push(p)
              partsByMsg.set(p.message_id, list)
            }
          }
          const ordered = []
          for (const m of msgRows) {
            const data = parseJsonSafe(m.data) || {}
            const mParts = partsByMsg.get(m.id) || []
            if (data.role === "user") {
              const texts = mParts
                .map((p) => parseJsonSafe(p.data))
                .filter((pd) => pd && pd.type === "text" && typeof pd.text === "string")
                .map((pd) => pd.text)
              ordered.push({
                kind: "user",
                timeCreated: m.time_created,
                text: texts.join("\n").trim(),
                model: opencodeModelRef(data),
              })
            } else if (data.role === "assistant") {
              const texts = []
              const tools = []
              for (const p of mParts) {
                const pd = parseJsonSafe(p.data)
                if (!pd) continue
                if (pd.type === "text" && typeof pd.text === "string") texts.push(pd.text)
                else if (pd.type === "tool") {
                  const state = object(pd.state) ? pd.state : {}
                  const status = String(state.status || "")
                  const completed = status === "completed" || status === "error"
                  const output = status === "error"
                    ? String(state.error || state.output || "tool error")
                    : stringifyToolOutput(state.output ?? "")
                  tools.push({
                    callId: String(pd.callID || pd.id || p.id),
                    name: String(pd.tool || pd.name || "tool"),
                    input: state.input ?? {},
                    completed,
                    output,
                    timeCompleted: p.time_updated || m.time_updated,
                  })
                }
              }
              const finish = String(data.finish || (data.time?.completed && tools.length === 0 ? "stop" : ""))
              ordered.push({
                kind: "assistant",
                timeCreated: m.time_created,
                timeCompleted: data.time?.completed || m.time_updated,
                model: opencodeModelRef(data),
                inputTokens: opencodeInputTokens(data.tokens),
                text: texts.join("\n").trim(),
                tools,
                finish,
              })
            }
          }
          records.push(buildOpenCodeSessionRecord(dbPath, sess, ordered, "v1", { client, resumable }))
        }
      }
    }
    return records
  } finally {
    try { db.close() } catch {}
  }
}

export function readZCodeDb(dbPath, { sessionId = "", minMtimeMs = 0, pirtenOnly = false } = {}) {
  return readOpenCodeDb(dbPath, { sessionId, client: "zcode", resumable: false, minMtimeMs, pirtenOnly })
}

// ---------------------------------------------------------------------------
// 2b. DSH (DeepSeek Harness) multi-frame zstd JSONL (~/.dsh/sessions/**)
// ---------------------------------------------------------------------------

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const ZSTD_MAGIC_U32 = 0xfd2fb528
const ZSTD_SKIPPABLE_MASK = 0xfffffff0
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50
const ZSTD_DICT_ID_SIZES = [0, 1, 2, 4]

function parseZstdFrameEnd(buf, start) {
  if (start + 4 > buf.length) return null
  const magic = buf.readUInt32LE(start)
  if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
    if (start + 8 > buf.length) return null
    const size = buf.readUInt32LE(start + 4)
    const end = start + 8 + size
    return end <= buf.length ? { end, skippable: true } : null
  }
  if (magic !== ZSTD_MAGIC_U32 || start + 5 > buf.length) return null
  const fhd = buf[start + 4]
  if ((fhd & 0x08) !== 0) return null
  const fcsFlag = (fhd >>> 6) & 0x03
  const singleSegment = ((fhd >>> 5) & 0x01) === 1
  const contentChecksum = ((fhd >>> 2) & 0x01) === 1
  const dictIdFlag = fhd & 0x03
  let pos = start + 5
  if (!singleSegment) pos += 1
  pos += ZSTD_DICT_ID_SIZES[dictIdFlag]
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : (1 << fcsFlag)
  if (pos > buf.length) return null
  while (pos + 3 <= buf.length) {
    const header = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16)
    pos += 3
    const lastBlock = (header & 1) === 1
    const blockType = (header >>> 1) & 3
    const blockSize = header >>> 3
    if (blockType === 3) return null
    const payloadSize = blockType === 1 ? 1 : blockSize
    pos += payloadSize
    if (pos > buf.length) return null
    if (lastBlock) {
      if (contentChecksum) pos += 4
      return pos <= buf.length ? { end: pos, skippable: false } : null
    }
  }
  return null
}

export function decompressZstdFrames(buf, { maxFrames = 0 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return ""
  if (typeof zlib.zstdDecompressSync !== "function") return ""
  const chunks = []
  let decoded = 0
  let pos = 0
  while (pos < buf.length) {
    if (maxFrames > 0 && decoded >= maxFrames) break
    const frame = parseZstdFrameEnd(buf, pos)
    if (frame) {
      if (!frame.skippable) {
        try {
          chunks.push(zlib.zstdDecompressSync(buf.subarray(pos, frame.end)))
          decoded++
        } catch {
          const next = buf.indexOf(ZSTD_MAGIC, pos + 4)
          if (next < 0) break
          pos = next
          continue
        }
      }
      pos = frame.end
      continue
    }
    const next = buf.indexOf(ZSTD_MAGIC, pos + 1)
    if (next < 0) break
    pos = next
  }
  return chunks.length ? Buffer.concat(chunks).toString("utf8") : ""
}

function dshFileVersionRank(name) {
  const match = String(name || "").match(/^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/i)
  if (!match) return -1
  return match[1] ? Number(match[1]) : 0
}

function dshSessionFiles(dshHome) {
  const root = join(dshHome, "sessions")
  if (!existsSync(root)) return []
  const byDir = new Map()
  const files = walkFiles(root, (_, name) => /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/i.test(name))
  for (const file of files) {
    const dir = dirname(file)
    const rank = dshFileVersionRank(basename(file))
    const prev = byDir.get(dir)
    if (!prev || rank > prev.rank) byDir.set(dir, { file, rank })
  }
  return [...byDir.values()].map((item) => item.file).sort()
}

function dshContentText(content) {
  if (typeof content === "string") return stripSystemBlocks(content)
  if (!Array.isArray(content)) return ""
  const texts = []
  for (const part of content) {
    if (typeof part === "string") texts.push(part)
    else if (object(part) && part.type === "text" && typeof part.text === "string") texts.push(part.text)
  }
  return stripSystemBlocks(texts.join("\n"))
}

function dshToolResultText(message) {
  if (!object(message)) return ""
  const content = message.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return stringifyToolOutput(content)
  const parts = []
  for (const item of content) {
    if (typeof item === "string") parts.push(item)
    else if (object(item) && typeof item.text === "string") parts.push(item.text)
    else if (object(item) && item.type === "tool-result") {
      parts.push(stringifyToolOutput(item.output ?? item.content ?? item.result ?? ""))
    } else if (object(item)) {
      parts.push(stringifyToolOutput(item))
    }
  }
  return parts.filter(Boolean).join("\n")
}

export function readDshRollout(file, { sessionId: filterSessionId = "" } = {}) {
  const isZstd = file.toLowerCase().endsWith(".zstd")
  let rawText = ""
  let rawBytes = null
  try {
    rawBytes = readFileSync(file)
  } catch {
    return null
  }
  if (isZstd) {
    // Fast header peek to skip subagent archives and non-matching sessions without decompressing tens of MB
    const headText = decompressZstdFrames(rawBytes, { maxFrames: 1 })
    const firstLine = headText.split(/\r?\n/).find((l) => l.trim())
    if (firstLine) {
      try {
        const hdr = JSON.parse(firstLine)
        const sid = String(hdr.id || basename(dirname(file)))
        if (filterSessionId && hdr.type === "session" && sid !== filterSessionId) return null
        if (hdr.type === "session" && (hdr.origin === "subagent" || hdr.parentSession || Number(hdr.delegationDepth || 0) > 0)) {
          const startedAt = toIso(hdr.createdAt)
          return {
            summary: {
              client: "dsh",
              resumable: false,
              file,
              sessionId: sid,
              metaSessionId: sid,
              threadSource: "subagent",
              historyBase: "",
              forkedFrom: "",
              models: [],
              pirtenModels: [],
              lastModel: "",
              switchedModels: false,
              firstUser: "",
              realUserTurns: 0,
              meaningfulUserTurns: 0,
              assistantTurns: 0,
              pirtenRealUserTurns: 0,
              pirtenMeaningfulUserTurns: 0,
              pirtenAssistantTurns: 0,
              startedAt,
              cwd: String(hdr.cwd || ""),
              originator: "dsh",
              events: [],
              taskCompletes: [],
              lastAssistantAt: "",
              lastActivityAt: startedAt,
              lastInputTokens: 0,
              unmatchedToolCalls: 0,
              taskOpen: false,
              blocked: false,
            },
            normalized: {
              client: "dsh",
              file,
              sourceHash: hashText(rawBytes),
              sessionId: sid,
              threadSource: "subagent",
              forkedFrom: "",
              historyBase: null,
              rows: [{
                timestamp: startedAt,
                ordinal: 0,
                type: "session_meta",
                payload: { id: sid, session_id: sid, timestamp: startedAt, cwd: String(hdr.cwd || ""), thread_source: "subagent", originator: "dsh" },
              }],
            },
          }
        }
      } catch {}
    }
    rawText = decompressZstdFrames(rawBytes)
  } else {
    rawText = rawBytes.toString("utf8")
  }
  if (!rawText) return null

  const rows = []
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const value = JSON.parse(line)
      if (object(value)) rows.push(value)
    } catch {}
  }

  let sessionId = basename(dirname(file))
  let cwd = ""
  let startedAt = ""
  let isSubagent = false
  let lastAssistantAt = ""
  let lastActivityAt = ""
  let lastInputTokens = 0
  let taskOpen = false
  let blocked = false
  let realUserTurns = 0
  let meaningfulUserTurns = 0
  let assistantTurns = 0
  let pirtenRealUserTurns = 0
  let pirtenMeaningfulUserTurns = 0
  let pirtenAssistantTurns = 0
  let currentModel = ""
  let pendingUser = null
  const modelSet = new Set()
  const taskCompletes = []
  const events = []

  const codexRows = []
  let turnOpen = false
  let lastAsstText = ""
  const pendingCalls = new Set()
  let abortedUnmatched = 0
  const closeTurn = (ts) => {
    if (!turnOpen) return
    codexRows.push({
      timestamp: ts,
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: lastAsstText },
    })
    turnOpen = false
    lastAsstText = ""
  }

  for (const row of rows) {
    const ts = toIso(row.time || row.createdAt || row.timestamp)
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts
    if (ts && (!lastActivityAt || ts > lastActivityAt)) lastActivityAt = ts
    const data = object(row.data) ? row.data : {}

    if (row.type === "session") {
      if (row.id) sessionId = String(row.id)
      if (row.cwd) cwd = String(row.cwd)
      if (row.origin === "subagent" || row.parentSession || Number(row.delegationDepth || 0) > 0) {
        isSubagent = true
      }
      continue
    }

    if (row.type === "model/selection" || row.type === "request/context") {
      const m = data.provider && data.model ? `${data.provider}/${data.model}` : String(data.model || "")
      if (m) { currentModel = m; modelSet.add(m) }
      continue
    }
    if (row.type === "request/header") {
      const cfg = object(data.header?.config) ? data.header.config : null
      if (cfg) {
        const m = cfg.provider && cfg.model ? `${cfg.provider}/${cfg.model}` : String(cfg.model || "")
        if (m) { currentModel = m; modelSet.add(m) }
      }
      continue
    }
    if (row.type === "assistant/chunk" && data.chunk?.type === "usage") {
      const input = Number(data.chunk.usage?.inputTokens || 0)
      if (Number.isFinite(input) && input > 0) lastInputTokens = Math.max(lastInputTokens, input)
      continue
    }

    if (row.type === "turn/start") {
      taskOpen = true
      continue
    }

    if (row.type === "user/message") {
      const srcKind = String(data.source?.kind || "")
      if (srcKind && srcKind !== "user") continue
      const text = dshContentText(data.content)
      if (!text || text.startsWith("Current runtime context.")) continue
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      const real = isRealUser(text)
      const meaningful = isMeaningfulUser(text)
      if (real) realUserTurns++
      if (meaningful) meaningfulUserTurns++
      if (real || meaningful) pendingUser = { real, meaningful, countedForPirten: false }
      if (isCountableUser(text)) events.push({ role: "user", text, time: toMs(row.time || row.timestamp) })
      if (turnOpen && pendingCalls.size === 0 && lastAsstText) closeTurn(ts)
      codexRows.push({
        timestamp: ts,
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      })
      if (real) {
        codexRows.push({ timestamp: ts, type: "event_msg", payload: { type: "task_started" } })
        turnOpen = true
        lastAsstText = ""
      }
      continue
    }

    if (row.type === "assistant/message" && object(data.message)) {
      const parts = Array.isArray(data.message.content) ? data.message.content : []
      const text = parts
        .filter((p) => object(p) && p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("\n")
        .trim()
      const hasTool = parts.some((p) => object(p) && (p.type === "tool-call" || p.type === "tool_use"))
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      if (text || hasTool) {
        assistantTurns++
        const isPirten = isPirtenModelRef(currentModel)
        if (isPirten) pirtenAssistantTurns++
        if (pendingUser && !pendingUser.countedForPirten && isPirten) {
          pendingUser.countedForPirten = true
          if (pendingUser.real) pirtenRealUserTurns++
          if (pendingUser.meaningful) pirtenMeaningfulUserTurns++
        }
        events.push({ role: "assistant", text: text || "[tool_use]", time: toMs(row.time || row.timestamp) })
        lastAssistantAt = ts || lastAssistantAt
      }
      if (text) {
        lastAsstText = text
        codexRows.push({
          timestamp: ts,
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
        })
      }
      continue
    }

    if (row.type === "tool/call" && data.callId) {
      const id = String(data.callId)
      pendingCalls.add(id)
      lastAsstText = ""
      codexRows.push({
        timestamp: ts,
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: id,
          name: String(data.name || "tool"),
          arguments: stringifyToolArg(data.arguments),
        },
      })
      continue
    }

    if (row.type === "tool/result") {
      const msg = object(data.message) ? data.message : {}
      const id = String(msg.toolCallId || msg.source?.callId || data.callId || "")
      if (id) {
        pendingCalls.delete(id)
        codexRows.push({
          timestamp: ts,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: id,
            output: dshToolResultText(msg),
          },
        })
      }
      continue
    }

    if (row.type === "compaction" || row.type === "context/compacted") {
      codexRows.push({ timestamp: ts, type: "compacted", payload: { message: "dsh compaction" } })
      continue
    }

    if (row.type === "turn/end") {
      taskOpen = false
      const kind = String(data.reason?.kind || "")
      if (kind === "completed") {
        const ms = toMs(row.time || row.timestamp)
        if (ms > 0) taskCompletes.push({ time: ms, lastAgentLength: lastAsstText.length })
        if (pendingCalls.size === 0) closeTurn(ts)
      } else if (turnOpen) {
        codexRows.push({ timestamp: ts, type: "event_msg", payload: { type: "turn_aborted" } })
        abortedUnmatched += pendingCalls.size
        pendingCalls.clear()
        turnOpen = false
        lastAsstText = ""
      }
    }
  }

  const fullRows = [{
    timestamp: startedAt,
    ordinal: 0,
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      timestamp: startedAt,
      cwd,
      model: currentModel || undefined,
      thread_source: isSubagent ? "subagent" : "user",
      originator: "dsh",
    },
  }, ...codexRows]
  fullRows.forEach((row, idx) => { row.ordinal = idx })

  const firstUserEvent = events.find((event) => event.role === "user")
  const firstUser = firstUserEvent ? firstUserEvent.text.replace(/\s+/g, " ").trim().slice(0, 80) : ""
  const models = [...modelSet].filter(Boolean)
  if (lastInputTokens <= 0) {
    const textChars = events.reduce((sum, event) => sum + String(event.text || "").length, 0)
    lastInputTokens = Math.ceil(textChars / 3)
  }

  return {
    summary: {
      client: "dsh",
      resumable: false,
      file,
      sessionId,
      metaSessionId: sessionId,
      threadSource: isSubagent ? "subagent" : "user",
      historyBase: "",
      forkedFrom: "",
      models,
      pirtenModels: models.filter(isPirtenModelRef),
      lastModel: currentModel,
      switchedModels: models.length > 1,
      firstUser,
      realUserTurns,
      meaningfulUserTurns,
      assistantTurns,
      pirtenRealUserTurns,
      pirtenMeaningfulUserTurns,
      pirtenAssistantTurns,
      startedAt,
      cwd,
      originator: "dsh",
      events,
      taskCompletes,
      lastAssistantAt,
      lastActivityAt,
      lastInputTokens,
      unmatchedToolCalls: abortedUnmatched + pendingCalls.size,
      taskOpen,
      blocked,
    },
    normalized: {
      client: "dsh",
      file,
      sourceHash: hashText(rawBytes),
      sessionId,
      threadSource: isSubagent ? "subagent" : "user",
      forkedFrom: "",
      historyBase: null,
      rows: fullRows,
    },
  }
}

// ---------------------------------------------------------------------------
// 3. WorkBuddy / CodeBuddy JSONL (~/.workbuddy/projects/**/*.jsonl)
// ---------------------------------------------------------------------------

function workBuddyText(content) {
  if (typeof content === "string") return stripSystemBlocks(content)
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const part of content) {
    if (typeof part === "string") parts.push(part)
    else if (object(part) && typeof part.text === "string") parts.push(part.text)
  }
  return stripSystemBlocks(parts.join("\n"))
}

export function readWorkBuddyRollout(file) {
  const { rows, sourceHash } = readJsonLinesWithHash(file)
  const fileSessionId = basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1]
    || basename(file, ".jsonl")
  let sessionId = ""
  let cwd = ""
  let startedAt = ""
  let lastAssistantAt = ""
  let lastActivityAt = ""
  let lastInputTokens = 0
  let taskOpen = false
  let blocked = false
  let realUserTurns = 0
  let meaningfulUserTurns = 0
  let assistantTurns = 0
  let pirtenRealUserTurns = 0
  let pirtenMeaningfulUserTurns = 0
  let pirtenAssistantTurns = 0
  let lastModel = ""
  let pendingUser = null
  const modelSet = new Set()
  const taskCompletes = []
  const events = []

  const codexRows = []
  let turnOpen = false
  let lastAsstText = ""
  const pendingCalls = new Set()
  let abortedUnmatched = 0
  const closeTurn = (ts) => {
    if (!turnOpen) return
    codexRows.push({
      timestamp: ts,
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: lastAsstText },
    })
    turnOpen = false
    lastAsstText = ""
  }

  for (const row of rows) {
    const ts = toIso(row.timestamp)
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts
    if (ts && (!lastActivityAt || ts > lastActivityAt)) lastActivityAt = ts
    if (row.sessionId && !sessionId) sessionId = String(row.sessionId)
    if (row.cwd && !cwd) cwd = String(row.cwd)
    if (row.type === "context-usage" && Number.isFinite(Number(row.contextTokens))) {
      lastInputTokens = Math.max(lastInputTokens, Number(row.contextTokens))
    }
    const pdModel = String(row.providerData?.model || row.model || "").trim()
    if (pdModel) { modelSet.add(pdModel); lastModel = pdModel }

    if (row.type === "message" && row.role === "user") {
      const text = workBuddyText(row.content)
      if (!text) continue
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      const real = isRealUser(text)
      const meaningful = isMeaningfulUser(text)
      if (real) realUserTurns++
      if (meaningful) meaningfulUserTurns++
      if (real || meaningful) pendingUser = { real, meaningful, countedForPirten: false }
      if (isCountableUser(text)) events.push({ role: "user", text, time: toMs(row.timestamp) })
      if (turnOpen && pendingCalls.size === 0 && lastAsstText) closeTurn(ts)
      codexRows.push({
        timestamp: ts,
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      })
      if (real) {
        codexRows.push({ timestamp: ts, type: "event_msg", payload: { type: "task_started" } })
        turnOpen = true
        lastAsstText = ""
      }
      continue
    }

    if (row.type === "message" && row.role === "assistant") {
      if (row.status === "incomplete" && row.providerData?.skipRun) continue
      const text = workBuddyText(row.content)
      if (!text) continue
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      assistantTurns++
      const isPirten = isPirtenModelRef(lastModel)
      if (isPirten) pirtenAssistantTurns++
      if (pendingUser && !pendingUser.countedForPirten && isPirten) {
        pendingUser.countedForPirten = true
        if (pendingUser.real) pirtenRealUserTurns++
        if (pendingUser.meaningful) pirtenMeaningfulUserTurns++
      }
      events.push({ role: "assistant", text, time: toMs(row.timestamp) })
      lastAssistantAt = ts || lastAssistantAt
      lastAsstText = text
      codexRows.push({
        timestamp: ts,
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
      })
      continue
    }

    if (row.type === "function_call" && row.callId) {
      const id = String(row.callId)
      pendingCalls.add(id)
      lastAsstText = ""
      taskOpen = true
      codexRows.push({
        timestamp: ts,
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: id,
          name: String(row.name || "tool"),
          arguments: stringifyToolArg(row.arguments),
        },
      })
      continue
    }

    if (row.type === "function_call_result" && row.callId) {
      const id = String(row.callId)
      pendingCalls.delete(id)
      codexRows.push({
        timestamp: ts,
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: id,
          output: stringifyToolOutput(row.output),
        },
      })
      continue
    }

    if (row.type === "acp-terminal-state") {
      taskOpen = false
      const stopReason = String(row.stopReason || "")
      if (stopReason === "cancelled" || stopReason === "aborted" || stopReason === "max_tokens" || stopReason === "length" || stopReason === "incomplete") {
        if (turnOpen) {
          codexRows.push({ timestamp: ts, type: "event_msg", payload: { type: "turn_aborted" } })
          abortedUnmatched += pendingCalls.size
          pendingCalls.clear()
          turnOpen = false
          lastAsstText = ""
        }
      } else if (pendingCalls.size === 0) {
        const ms = toMs(row.timestamp)
        if (ms > 0) taskCompletes.push({ time: ms, lastAgentLength: lastAsstText.length })
        closeTurn(ts)
      }
    }
  }

  if (turnOpen && pendingCalls.size === 0 && lastAsstText) {
    const ms = toMs(lastAssistantAt || lastActivityAt)
    if (ms > 0 && taskCompletes.length === 0) taskCompletes.push({ time: ms, lastAgentLength: lastAsstText.length })
    closeTurn(lastAssistantAt || lastActivityAt)
  }

  sessionId = fileSessionId || sessionId
  const metaRow = {
    timestamp: startedAt,
    ordinal: 0,
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      timestamp: startedAt,
      cwd,
      model: lastModel || undefined,
      thread_source: "user",
      originator: "workbuddy",
    },
  }
  const fullRows = [metaRow, ...codexRows]
  fullRows.forEach((row, idx) => { row.ordinal = idx })

  const firstUserEvent = events.find((event) => event.role === "user")
  const firstUser = firstUserEvent ? firstUserEvent.text.replace(/\s+/g, " ").trim().slice(0, 80) : ""
  const models = [...modelSet].filter(Boolean)
  return {
    summary: {
      client: "workbuddy",
      resumable: false,
      file,
      sessionId,
      metaSessionId: sessionId,
      threadSource: "user",
      historyBase: "",
      forkedFrom: "",
      models,
      pirtenModels: models.filter(isPirtenModelRef),
      lastModel,
      switchedModels: models.length > 1,
      firstUser,
      realUserTurns,
      meaningfulUserTurns,
      assistantTurns,
      pirtenRealUserTurns,
      pirtenMeaningfulUserTurns,
      pirtenAssistantTurns,
      startedAt,
      cwd,
      originator: "workbuddy",
      events,
      taskCompletes,
      lastAssistantAt,
      lastActivityAt,
      lastInputTokens,
      unmatchedToolCalls: abortedUnmatched + pendingCalls.size,
      taskOpen,
      blocked,
    },
    normalized: {
      client: "workbuddy",
      file,
      sourceHash,
      sessionId,
      threadSource: "user",
      forkedFrom: "",
      historyBase: null,
      rows: fullRows,
    },
  }
}

// ---------------------------------------------------------------------------
// 4. Pi Coding Agent JSONL (~/.pi/agent/sessions/**/*.jsonl)
// ---------------------------------------------------------------------------

export function readPiRollout(file) {
  const { rows, sourceHash } = readJsonLinesWithHash(file)
  const fileSessionId = basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1]
    || basename(file, ".jsonl")
  let sessionId = ""
  let cwd = ""
  let startedAt = ""
  let lastAssistantAt = ""
  let lastActivityAt = ""
  let lastInputTokens = 0
  let taskOpen = false
  let blocked = false
  let realUserTurns = 0
  let meaningfulUserTurns = 0
  let assistantTurns = 0
  let pirtenRealUserTurns = 0
  let pirtenMeaningfulUserTurns = 0
  let pirtenAssistantTurns = 0
  let currentModel = ""
  let pendingUser = null
  const modelSet = new Set()
  const taskCompletes = []
  const events = []

  const codexRows = []
  let turnOpen = false
  let lastAsstText = ""
  const pendingCalls = new Set()
  let abortedUnmatched = 0
  const closeTurn = (ts) => {
    if (!turnOpen) return
    codexRows.push({
      timestamp: ts,
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: lastAsstText },
    })
    turnOpen = false
    lastAsstText = ""
  }

  for (const row of rows) {
    const ts = toIso(row.timestamp)
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts
    if (ts && (!lastActivityAt || ts > lastActivityAt)) lastActivityAt = ts
    if (row.type === "session") {
      if (row.id) sessionId = String(row.id)
      if (row.cwd) cwd = String(row.cwd)
      continue
    }
    if (row.type === "model_change") {
      const m = row.provider && row.modelId ? `${row.provider}/${row.modelId}` : String(row.modelId || "")
      if (m) { currentModel = m; modelSet.add(m) }
      continue
    }
    if (row.type !== "message" || !object(row.message)) continue
    const msg = row.message
    const role = String(msg.role || "")
    const mTs = toIso(msg.timestamp || row.timestamp)

    if (role === "user") {
      const text = stripSystemBlocks(contentText(msg.content))
      if (!text) continue
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      const real = isRealUser(text)
      const meaningful = isMeaningfulUser(text)
      if (real) realUserTurns++
      if (meaningful) meaningfulUserTurns++
      if (real || meaningful) pendingUser = { real, meaningful, countedForPirten: false }
      if (isCountableUser(text)) events.push({ role: "user", text, time: toMs(mTs) })
      if (turnOpen && pendingCalls.size === 0 && lastAsstText) closeTurn(mTs)
      codexRows.push({
        timestamp: mTs,
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      })
      if (real) {
        codexRows.push({ timestamp: mTs, type: "event_msg", payload: { type: "task_started" } })
        turnOpen = true
        lastAsstText = ""
      }
      continue
    }

    if (role === "assistant") {
      const model = msg.provider && msg.model ? `${msg.provider}/${msg.model}` : String(msg.model || currentModel || "")
      if (model) { currentModel = model; modelSet.add(model) }
      if (object(msg.usage)) {
        const input = Number(msg.usage.input || 0) + Number(msg.usage.cacheRead || 0) + Number(msg.usage.cacheWrite || 0)
        if (Number.isFinite(input) && input > 0) lastInputTokens = Math.max(lastInputTokens, input)
      }
      const parts = Array.isArray(msg.content) ? msg.content : []
      const text = parts
        .filter((p) => object(p) && p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("\n")
        .trim()
      const calls = parts.filter((p) => object(p) && (p.type === "toolCall" || p.type === "tool_use"))
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      if (text || calls.length > 0) {
        assistantTurns++
        const isPirten = isPirtenModelRef(model)
        if (isPirten) pirtenAssistantTurns++
        if (pendingUser && !pendingUser.countedForPirten && isPirten) {
          pendingUser.countedForPirten = true
          if (pendingUser.real) pirtenRealUserTurns++
          if (pendingUser.meaningful) pirtenMeaningfulUserTurns++
        }
        events.push({ role: "assistant", text: text || "[tool_use]", time: toMs(mTs) })
        lastAssistantAt = mTs || lastAssistantAt
      }
      if (text) {
        lastAsstText = text
        codexRows.push({
          timestamp: mTs,
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
        })
      }
      for (const c of calls) {
        const id = String(c.id || c.callId || `pi_${codexRows.length}`)
        pendingCalls.add(id)
        lastAsstText = ""
        codexRows.push({
          timestamp: mTs,
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: id,
            name: String(c.name || "tool"),
            arguments: stringifyToolArg(c.arguments ?? c.input),
          },
        })
      }
      const stop = String(msg.stopReason || msg.stop_reason || "")
      if (stop === "stop" || stop === "end_turn") {
        taskOpen = false
        const ms = toMs(mTs)
        if (ms > 0) taskCompletes.push({ time: ms, lastAgentLength: text.length })
        if (pendingCalls.size === 0) closeTurn(mTs)
      } else if (stop === "toolUse" || stop === "tool_use") {
        taskOpen = true
      } else if (stop === "aborted" || stop === "error" || stop === "length" || stop === "max_tokens") {
        taskOpen = false
        if (turnOpen) {
          codexRows.push({ timestamp: mTs, type: "event_msg", payload: { type: "turn_aborted" } })
          abortedUnmatched += pendingCalls.size
          pendingCalls.clear()
          turnOpen = false
          lastAsstText = ""
        }
      }
      continue
    }

    if (role === "toolResult" || role === "tool") {
      const id = String(msg.toolCallId || msg.callId || "")
      if (id) {
        pendingCalls.delete(id)
        codexRows.push({
          timestamp: mTs,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: id,
            output: stringifyToolOutput(msg.content),
          },
        })
      }
    }
  }

  sessionId = sessionId || fileSessionId
  const fullRows = [{
    timestamp: startedAt,
    ordinal: 0,
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      timestamp: startedAt,
      cwd,
      model: currentModel || undefined,
      thread_source: "user",
      originator: "pi",
    },
  }, ...codexRows]
  fullRows.forEach((row, idx) => { row.ordinal = idx })

  const firstUserEvent = events.find((event) => event.role === "user")
  const firstUser = firstUserEvent ? firstUserEvent.text.replace(/\s+/g, " ").trim().slice(0, 80) : ""
  const models = [...modelSet].filter(Boolean)
  return {
    summary: {
      client: "pi",
      resumable: true,
      file,
      sessionId,
      metaSessionId: sessionId,
      threadSource: "user",
      historyBase: "",
      forkedFrom: "",
      models,
      pirtenModels: models.filter(isPirtenModelRef),
      lastModel: currentModel,
      switchedModels: models.length > 1,
      firstUser,
      realUserTurns,
      meaningfulUserTurns,
      assistantTurns,
      pirtenRealUserTurns,
      pirtenMeaningfulUserTurns,
      pirtenAssistantTurns,
      startedAt,
      cwd,
      originator: "pi",
      events,
      taskCompletes,
      lastAssistantAt,
      lastActivityAt,
      lastInputTokens,
      unmatchedToolCalls: abortedUnmatched + pendingCalls.size,
      taskOpen,
      blocked,
    },
    normalized: {
      client: "pi",
      file,
      sourceHash,
      sessionId,
      threadSource: "user",
      forkedFrom: "",
      historyBase: null,
      rows: fullRows,
    },
  }
}

// ---------------------------------------------------------------------------
// 5. Antigravity transcript JSONL (~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript_full.jsonl)
// ---------------------------------------------------------------------------

export function readAntigravityRollout(file) {
  const { rows, sourceHash } = readJsonLinesWithHash(file)
  const parts = file.split(/[\\/]/)
  const brainIdx = parts.lastIndexOf("brain")
  const sessionId = (brainIdx >= 0 && parts[brainIdx + 1]) ? parts[brainIdx + 1] : basename(dirname(file))
  let startedAt = ""
  let lastAssistantAt = ""
  let lastActivityAt = ""
  let lastInputTokens = 0
  let blocked = false
  let realUserTurns = 0
  let meaningfulUserTurns = 0
  let assistantTurns = 0
  let pirtenRealUserTurns = 0
  let pirtenMeaningfulUserTurns = 0
  let pirtenAssistantTurns = 0
  let lastModel = ""
  let pendingUser = null
  const modelSet = new Set()
  const taskCompletes = []
  const events = []

  const codexRows = []
  let turnOpen = false
  let lastAsstText = ""
  const pendingCalls = []
  const closeTurn = (ts) => {
    if (!turnOpen) return
    codexRows.push({
      timestamp: ts,
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: lastAsstText },
    })
    turnOpen = false
    lastAsstText = ""
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const ts = toIso(row.created_at || row.timestamp)
    if (ts && (!startedAt || ts < startedAt)) startedAt = ts
    if (ts && (!lastActivityAt || ts > lastActivityAt)) lastActivityAt = ts

    if (row.type === "USER_INPUT") {
      const text = stripSystemBlocks(row.content)
      if (!text) continue
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      const real = isRealUser(text)
      const meaningful = isMeaningfulUser(text)
      if (real) realUserTurns++
      if (meaningful) meaningfulUserTurns++
      if (real || meaningful) pendingUser = { real, meaningful, countedForPirten: false }
      if (isCountableUser(text)) events.push({ role: "user", text, time: toMs(ts) })
      if (turnOpen && pendingCalls.length === 0 && lastAsstText) closeTurn(lastAssistantAt || ts)
      codexRows.push({
        timestamp: ts,
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      })
      if (real) {
        codexRows.push({ timestamp: ts, type: "event_msg", payload: { type: "task_started" } })
        turnOpen = true
        lastAsstText = ""
      }
      continue
    }

    if (row.type === "PLANNER_RESPONSE") {
      const model = String(row.model || "").trim()
      if (model) { modelSet.add(model); lastModel = model }
      const input = Number(row.input_tokens || 0) + Number(row.cache_read_tokens || 0)
      if (Number.isFinite(input) && input > 0) lastInputTokens = Math.max(lastInputTokens, input)
      const text = String(row.content || row.response || "").trim()
      const calls = Array.isArray(row.tool_calls) ? row.tool_calls : []
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      if (text || calls.length > 0) {
        assistantTurns++
        const isPirten = isPirtenModelRef(model)
        if (isPirten) pirtenAssistantTurns++
        if (pendingUser && !pendingUser.countedForPirten && isPirten) {
          pendingUser.countedForPirten = true
          if (pendingUser.real) pirtenRealUserTurns++
          if (pendingUser.meaningful) pirtenMeaningfulUserTurns++
        }
        events.push({ role: "assistant", text: text || "[tool_use]", time: toMs(ts) })
        lastAssistantAt = ts || lastAssistantAt
      }
      if (text) {
        lastAsstText = text
        codexRows.push({
          timestamp: ts,
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
        })
      }
      for (let cIdx = 0; cIdx < calls.length; cIdx++) {
        const call = calls[cIdx]
        const callId = String(call.id || `ag_${row.step_index ?? i}_${cIdx}`)
        pendingCalls.push(callId)
        lastAsstText = ""
        codexRows.push({
          timestamp: ts,
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: callId,
            name: String(call.name || "tool"),
            arguments: stringifyToolArg(call.args ?? call.arguments),
          },
        })
      }
      if (calls.length === 0 && text && pendingCalls.length === 0) {
        const ms = toMs(ts)
        if (ms > 0) taskCompletes.push({ time: ms, lastAgentLength: text.length })
      }
      continue
    }

    if (row.type === "GENERIC" && pendingCalls.length > 0) {
      const callId = pendingCalls.shift()
      codexRows.push({
        timestamp: ts,
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: callId,
          output: stringifyToolOutput(row.content ?? row.status ?? "ok"),
        },
      })
    }
  }

  if (turnOpen && pendingCalls.length === 0 && lastAsstText) {
    const ms = toMs(lastAssistantAt || lastActivityAt)
    if (ms > 0 && !taskCompletes.some((item) => item.time === ms && item.lastAgentLength === lastAsstText.length)) {
      taskCompletes.push({ time: ms, lastAgentLength: lastAsstText.length })
    }
    closeTurn(lastAssistantAt || lastActivityAt)
  }

  const fullRows = [{
    timestamp: startedAt,
    ordinal: 0,
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      timestamp: startedAt,
      cwd: "",
      model: lastModel || undefined,
      thread_source: "user",
      originator: "antigravity",
    },
  }, ...codexRows]
  fullRows.forEach((row, idx) => { row.ordinal = idx })

  const firstUserEvent = events.find((event) => event.role === "user")
  const firstUser = firstUserEvent ? firstUserEvent.text.replace(/\s+/g, " ").trim().slice(0, 80) : ""
  const models = [...modelSet].filter(Boolean)
  return {
    summary: {
      client: "antigravity",
      resumable: false,
      file,
      sessionId,
      metaSessionId: sessionId,
      threadSource: "user",
      historyBase: "",
      forkedFrom: "",
      models,
      pirtenModels: models.filter(isPirtenModelRef),
      lastModel,
      switchedModels: models.length > 1,
      firstUser,
      realUserTurns,
      meaningfulUserTurns,
      assistantTurns,
      pirtenRealUserTurns,
      pirtenMeaningfulUserTurns,
      pirtenAssistantTurns,
      startedAt,
      cwd: "",
      originator: "antigravity",
      events,
      taskCompletes,
      lastAssistantAt,
      lastActivityAt,
      lastInputTokens,
      unmatchedToolCalls: pendingCalls.length,
      taskOpen: pendingCalls.length > 0,
      blocked,
    },
    normalized: {
      client: "antigravity",
      file,
      sourceHash,
      sessionId,
      threadSource: "user",
      forkedFrom: "",
      historyBase: null,
      rows: fullRows,
    },
  }
}

// ---------------------------------------------------------------------------
// 6. Gemini CLI JSON (~/.gemini/tmp/*/chats/session-*.json)
// ---------------------------------------------------------------------------

export function readGeminiSession(file) {
  let rawText
  let doc
  try {
    rawText = readFileSync(file, "utf8")
    doc = JSON.parse(rawText)
  } catch { return null }
  if (!object(doc) || !Array.isArray(doc.messages)) return null
  const sourceHash = hashText(rawText)
  const sessionId = String(doc.sessionId || basename(file, ".json"))
  const startedAt = toIso(doc.startTime)
  let lastAssistantAt = ""
  let lastActivityAt = toIso(doc.lastUpdated) || startedAt
  let lastInputTokens = 0
  let unmatchedToolCalls = 0
  let blocked = false
  let realUserTurns = 0
  let meaningfulUserTurns = 0
  let assistantTurns = 0
  let pirtenRealUserTurns = 0
  let pirtenMeaningfulUserTurns = 0
  let pirtenAssistantTurns = 0
  let lastModel = ""
  let pendingUser = null
  const modelSet = new Set()
  const taskCompletes = []
  const events = []

  const codexRows = []
  let turnOpen = false
  let lastAsstText = ""
  const closeTurn = (ts) => {
    if (!turnOpen) return
    codexRows.push({
      timestamp: ts,
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: lastAsstText },
    })
    turnOpen = false
    lastAsstText = ""
  }

  for (const msg of doc.messages) {
    if (!object(msg)) continue
    const ts = toIso(msg.timestamp)
    if (ts && (!lastActivityAt || ts > lastActivityAt)) lastActivityAt = ts
    if (msg.type === "user") {
      const text = stripSystemBlocks(contentText(msg.content))
      if (!text) continue
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      const real = isRealUser(text)
      const meaningful = isMeaningfulUser(text)
      if (real) realUserTurns++
      if (meaningful) meaningfulUserTurns++
      if (real || meaningful) pendingUser = { real, meaningful, countedForPirten: false }
      if (isCountableUser(text)) events.push({ role: "user", text, time: toMs(ts) })
      if (turnOpen && lastAsstText) closeTurn(lastAssistantAt || ts)
      codexRows.push({
        timestamp: ts,
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      })
      if (real) {
        codexRows.push({ timestamp: ts, type: "event_msg", payload: { type: "task_started" } })
        turnOpen = true
        lastAsstText = ""
      }
    } else if (msg.type === "gemini" || msg.type === "model" || msg.type === "assistant") {
      const model = String(msg.model || "").trim()
      if (model) { modelSet.add(model); lastModel = model }
      if (object(msg.tokens)) {
        const input = Number(msg.tokens.input || 0) + Number(msg.tokens.cached || 0)
        if (Number.isFinite(input) && input > 0) lastInputTokens = Math.max(lastInputTokens, input)
      }
      const text = contentText(msg.content)
      const calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : []
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      if (text || calls.length > 0) {
        assistantTurns++
        const isPirten = isPirtenModelRef(model)
        if (isPirten) pirtenAssistantTurns++
        if (pendingUser && !pendingUser.countedForPirten && isPirten) {
          pendingUser.countedForPirten = true
          if (pendingUser.real) pirtenRealUserTurns++
          if (pendingUser.meaningful) pirtenMeaningfulUserTurns++
        }
        events.push({ role: "assistant", text: text || "[tool_use]", time: toMs(ts) })
        lastAssistantAt = ts || lastAssistantAt
      }
      for (let i = 0; i < calls.length; i++) {
        const tc = calls[i]
        const callId = String(tc.id || `gem_${codexRows.length}_${i}`)
        codexRows.push({
          timestamp: ts,
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: callId,
            name: String(tc.name || "tool"),
            arguments: stringifyToolArg(tc.args),
          },
        })
        if (tc.result !== undefined || tc.status === "success" || tc.status === "error") {
          codexRows.push({
            timestamp: ts,
            type: "response_item",
            payload: {
              type: "function_call_output",
              call_id: callId,
              output: stringifyToolOutput(tc.result ?? tc.status ?? "ok"),
            },
          })
        } else {
          unmatchedToolCalls++
        }
      }
      if (calls.length > 0 && !text) lastAsstText = ""
      if (text) {
        lastAsstText = text
        codexRows.push({
          timestamp: ts,
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
        })
        if (calls.length === 0) {
          const ms = toMs(ts)
          if (ms > 0) taskCompletes.push({ time: ms, lastAgentLength: text.length })
        }
      }
    }
  }

  if (turnOpen && lastAsstText) {
    closeTurn(lastAssistantAt || lastActivityAt || startedAt)
  }

  const fullRows = [{
    timestamp: startedAt,
    ordinal: 0,
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      timestamp: startedAt,
      cwd: "",
      model: lastModel || undefined,
      thread_source: "user",
      originator: "gemini",
    },
  }, ...codexRows]
  fullRows.forEach((row, idx) => { row.ordinal = idx })

  const firstUserEvent = events.find((event) => event.role === "user")
  const firstUser = firstUserEvent ? firstUserEvent.text.replace(/\s+/g, " ").trim().slice(0, 80) : ""
  const models = [...modelSet].filter(Boolean)
  return {
    summary: {
      client: "gemini",
      resumable: false,
      file,
      sessionId,
      metaSessionId: sessionId,
      threadSource: "user",
      historyBase: "",
      forkedFrom: "",
      models,
      pirtenModels: models.filter(isPirtenModelRef),
      lastModel,
      switchedModels: models.length > 1,
      firstUser,
      realUserTurns,
      meaningfulUserTurns,
      assistantTurns,
      pirtenRealUserTurns,
      pirtenMeaningfulUserTurns,
      pirtenAssistantTurns,
      startedAt,
      cwd: "",
      originator: "gemini",
      events,
      taskCompletes,
      lastAssistantAt,
      lastActivityAt,
      lastInputTokens,
      unmatchedToolCalls,
      taskOpen: false,
      blocked,
    },
    normalized: {
      client: "gemini",
      file,
      sourceHash,
      sessionId,
      threadSource: "user",
      forkedFrom: "",
      historyBase: null,
      rows: fullRows,
    },
  }
}

// ---------------------------------------------------------------------------
// Unified multi-agent discovery helpers
// ---------------------------------------------------------------------------

function antigravityTranscriptFiles(antigravityHome) {
  const brainDir = join(antigravityHome, "brain")
  if (!existsSync(brainDir)) return []
  const out = []
  let entries
  try { entries = readdirSync(brainDir, { withFileTypes: true }) } catch { return [] }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const logsDir = join(brainDir, entry.name, ".system_generated", "logs")
    const full = join(logsDir, "transcript_full.jsonl")
    const compact = join(logsDir, "transcript.jsonl")
    if (existsSync(full)) out.push(full)
    else if (existsSync(compact)) out.push(compact)
  }
  out.sort()
  return out
}

function geminiChatFiles(geminiHome) {
  const tmpDir = join(geminiHome, "tmp")
  if (!existsSync(tmpDir)) return []
  return walkFiles(tmpDir, (full, name) => (
    name.startsWith("session-") && name.endsWith(".json") && full.split(/[\\/]/).includes("chats")
  ))
}

export function claudeProjectsFiles(homeDir) {
  if (!homeDir) return []
  const projects = join(homeDir, "projects")
  if (!existsSync(projects)) return []
  return walkFiles(projects, (_, name) => name.endsWith(".jsonl"))
}

function narrowFilesForSession(files, sessionId, matcher) {
  if (!sessionId || !files.length) return files
  const matched = files.filter((file) => matcher(file, sessionId))
  return matched.length ? matched : files
}

export function scanOtherAgentSummaries(locations, clients, {
  sessionId = "",
  minMtimeMs = 0,
  pirtenOnly = false,
  stats = null,
  cache = null,
} = {}) {
  const results = []
  const bump = (key) => { if (stats) stats[key] = (stats[key] || 0) + 1 }
  const readCachedSummary = (client, file, parser, { allowPirtenPrune = false } = {}) => {
    bump("filesChecked")
    const st = statFileSafe(file)
    if (!st) return null
    if (minMtimeMs > 0 && !sessionId && st.mtimeMs < minMtimeMs) {
      bump("mtimePruned")
      return null
    }
    const tryCacheEntry = (entry) => {
      if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) return undefined
      if (entry.summary) {
        bump("cacheHits")
        if (allowPirtenPrune && pirtenOnly && entry.hasPirten === false) {
          bump("modelPruned")
          return null
        }
        return entry.summary
      }
      if (allowPirtenPrune && pirtenOnly && entry.hasPirten === false) {
        bump("cacheHits")
        bump("modelPruned")
        return null
      }
      return undefined
    }
    const cacheKey = `${client}\0${file}`
    const extHit = tryCacheEntry(cache?.get?.(cacheKey))
    if (extHit !== undefined) return extHit
    const memHit = tryCacheEntry(AGENT_SUMMARY_CACHE.get(cacheKey))
    if (memHit !== undefined) return memHit
    bump("filesParsed")
    const summary = parser(file)
    const hasPirten = summary
      ? Boolean((summary.pirtenModels?.length > 0) || (summary.pirtenAssistantTurns > 0) || !(summary.models?.length > 0))
      : false
    if (!summary && allowPirtenPrune && pirtenOnly) {
      bump("modelPruned")
    }
    const entry = { mtimeMs: st.mtimeMs, size: st.size, hasPirten, summary: summary || null }
    // Only cache non-pruned full summaries or definitive non-Pirten markers (safe for both modes if !pirtenOnly)
    if (!pirtenOnly || summary) {
      agentCacheSet(cacheKey, entry)
      cache?.set?.(cacheKey, entry)
    } else if (allowPirtenPrune) {
      // Remember definitively that this file has no Pirten models at this (mtime, size)
      agentCacheSet(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, hasPirten: false, summary: null })
      cache?.set?.(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, hasPirten: false, summary: null })
    }
    return summary || null
  }

  for (const client of clients) {
    if (client === "codex") continue
    const loc = locations[client]
    if (!loc) continue
    if (CLAUDE_FAMILY_CLIENTS.has(client)) {
      let files = narrowFilesForSession(
        claudeProjectsFiles(loc),
        sessionId,
        (file, sid) => basename(file).includes(sid),
      )
      if (pirtenOnly && !sessionId) {
        files = files.filter((file) => !file.split(/[\\/]/).includes("subagents"))
      }
      for (const file of files) {
        const summary = readCachedSummary(
          client,
          file,
          (f) => summarizeClaudeLikeRollout(f, client, { pirtenOnly: pirtenOnly && !sessionId }),
          { allowPirtenPrune: !sessionId },
        )
        if (summary?.sessionId && (!sessionId || summary.sessionId === sessionId)) {
          results.push(summary)
        }
      }
      continue
    }
    if (client === "opencode") {
      for (const rec of readOpenCodeDb(loc, { sessionId, minMtimeMs, pirtenOnly })) {
        if (rec.summary.sessionId) results.push(rec.summary)
      }
      continue
    }
    if (client === "zcode") {
      for (const rec of readZCodeDb(loc, { sessionId, minMtimeMs, pirtenOnly })) {
        if (rec.summary.sessionId) results.push(rec.summary)
      }
      continue
    }
    if (client === "dsh") {
      const files = narrowFilesForSession(
        dshSessionFiles(loc),
        sessionId,
        (file, sid) => basename(dirname(file)) === sid,
      )
      for (const file of files) {
        const summary = readCachedSummary(client, file, (f) => readDshRollout(f, { sessionId })?.summary || null)
        if (summary?.sessionId && (!sessionId || summary.sessionId === sessionId)) {
          results.push(summary)
        }
      }
      continue
    }
    if (client === "pi") {
      const files = narrowFilesForSession(
        walkFiles(join(loc, "sessions"), (_, name) => name.endsWith(".jsonl")),
        sessionId,
        (file, sid) => basename(file).includes(sid),
      )
      for (const file of files) {
        const summary = readCachedSummary(client, file, (f) => readPiRollout(f)?.summary || null)
        if (summary?.sessionId && (!sessionId || summary.sessionId === sessionId)) {
          results.push(summary)
        }
      }
      continue
    }
    if (client === "workbuddy") {
      const files = narrowFilesForSession(
        claudeProjectsFiles(loc),
        sessionId,
        (file, sid) => basename(file).includes(sid),
      )
      for (const file of files) {
        const summary = readCachedSummary(client, file, (f) => readWorkBuddyRollout(f)?.summary || null)
        if (summary?.sessionId && (!sessionId || summary.sessionId === sessionId)) {
          results.push(summary)
        }
      }
      continue
    }
    if (client === "antigravity") {
      let files
      if (sessionId) {
        const logsDir = join(loc, "brain", sessionId, ".system_generated", "logs")
        const directFull = join(logsDir, "transcript_full.jsonl")
        const directCompact = join(logsDir, "transcript.jsonl")
        if (existsSync(directFull)) files = [directFull]
        else if (existsSync(directCompact)) files = [directCompact]
        else files = antigravityTranscriptFiles(loc)
      } else {
        files = antigravityTranscriptFiles(loc)
      }
      for (const file of files) {
        const summary = readCachedSummary(client, file, (f) => readAntigravityRollout(f)?.summary || null)
        if (summary?.sessionId && (!sessionId || summary.sessionId === sessionId)) {
          results.push(summary)
        }
      }
      continue
    }
    if (client === "gemini") {
      const files = narrowFilesForSession(
        geminiChatFiles(loc),
        sessionId,
        (file, sid) => basename(file).includes(sid.slice(0, 8)),
      )
      for (const file of files) {
        const summary = readCachedSummary(client, file, (f) => readGeminiSession(f)?.summary || null)
        if (summary?.sessionId && (!sessionId || summary.sessionId === sessionId)) {
          results.push(summary)
        }
      }
    }
  }
  return results
}

export function scanOtherAgentNormalized(locations, clients, { session = "" } = {}) {
  const results = []
  const toRelative = (root, file, isSqlite = false) => {
    if (isSqlite) {
      const hashIdx = file.lastIndexOf("#")
      if (hashIdx >= 0) {
        const base = basename(file.slice(0, hashIdx))
        return `${base}${file.slice(hashIdx)}`.split("\\").join("/")
      }
    }
    const rel = relative(root, file)
    return (rel && !rel.startsWith("..") ? rel : basename(file)).split("\\").join("/")
  }

  for (const client of clients) {
    if (client === "codex") continue
    const loc = locations[client]
    if (!loc) continue
    if (CLAUDE_FAMILY_CLIENTS.has(client)) {
      for (const file of claudeProjectsFiles(loc)) {
        const rec = normalizeClaudeLikeToCodexRows(file, client)
        if (session && rec.sessionId !== session) continue
        results.push({
          ...rec,
          relativeFile: `${client}/${toRelative(loc, file)}`,
          sourceHash: rec.sourceHash || hashText(readFileSync(file, "utf8")),
        })
      }
      continue
    }
    if (client === "opencode") {
      for (const rec of readOpenCodeDb(loc, { sessionId: session })) {
        if (session && rec.normalized.sessionId !== session) continue
        results.push({
          ...rec.normalized,
          relativeFile: `opencode/${toRelative(dirname(loc), rec.normalized.file, true)}`,
        })
      }
      continue
    }
    if (client === "zcode") {
      for (const rec of readZCodeDb(loc, { sessionId: session })) {
        if (session && rec.normalized.sessionId !== session) continue
        results.push({
          ...rec.normalized,
          relativeFile: `zcode/${toRelative(dirname(loc), rec.normalized.file, true)}`,
        })
      }
      continue
    }
    if (client === "dsh") {
      for (const file of dshSessionFiles(loc)) {
        const rec = readDshRollout(file, { sessionId: session })
        if (!rec?.normalized) continue
        if (session && rec.normalized.sessionId !== session) continue
        results.push({
          ...rec.normalized,
          relativeFile: `dsh/${toRelative(loc, file)}`,
        })
      }
      continue
    }
    if (client === "pi") {
      for (const file of walkFiles(join(loc, "sessions"), (_, name) => name.endsWith(".jsonl"))) {
        const rec = readPiRollout(file).normalized
        if (session && rec.sessionId !== session) continue
        results.push({
          ...rec,
          relativeFile: `pi/${toRelative(loc, file)}`,
          sourceHash: rec.sourceHash || hashText(readFileSync(file, "utf8")),
        })
      }
      continue
    }
    if (client === "workbuddy") {
      for (const file of claudeProjectsFiles(loc)) {
        const rec = readWorkBuddyRollout(file).normalized
        if (session && rec.sessionId !== session) continue
        results.push({
          ...rec,
          relativeFile: `workbuddy/${toRelative(loc, file)}`,
          sourceHash: rec.sourceHash || hashText(readFileSync(file, "utf8")),
        })
      }
      continue
    }
    if (client === "antigravity") {
      for (const file of antigravityTranscriptFiles(loc)) {
        const rec = readAntigravityRollout(file).normalized
        if (session && rec.sessionId !== session) continue
        results.push({
          ...rec,
          relativeFile: `antigravity/${toRelative(loc, file)}`,
          sourceHash: rec.sourceHash || hashText(readFileSync(file, "utf8")),
        })
      }
      continue
    }
    if (client === "gemini") {
      for (const file of geminiChatFiles(loc)) {
        const parsed = readGeminiSession(file)
        if (!parsed) continue
        const rec = parsed.normalized
        if (session && rec.sessionId !== session) continue
        results.push({
          ...rec,
          relativeFile: `gemini/${toRelative(loc, file)}`,
          sourceHash: rec.sourceHash || hashText(readFileSync(file, "utf8")),
        })
      }
    }
  }
  return results
}

export function estimateSummaryFileSize(file) {
  try {
    return statSync(file).size
  } catch {
    return Infinity
  }
}
