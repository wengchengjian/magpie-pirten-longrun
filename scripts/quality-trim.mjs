#!/usr/bin/env node
/**
 * Trim a Codex rollout before resuming a LongRun handoff session.
 *
 *   node scripts/quality-trim.mjs --session <uuid> --handoff-index 584
 *   node scripts/quality-trim.mjs --session <uuid> --home-out /path/to/repair-home --template-home /path/to/existing-home --apply
 *
 * Removes T3-only delegated-task notices that live requests never carried, drops a
 * trailing user turn with no assistant response, and verifies complete tool pairs.
 */

import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"

import { completeToolPairs, isAgentsInstruction, isPairedToolCall, isPairedToolOutput, stripMediaBlocks } from "../src/continuation.mjs"

const TEMPLATE_FILES = ["config.toml", "auth.json", "magpie-models.json"]
const DELEGATED_NOTICE_RE = /^Delegated task finished\./
const MODEL_ITEM_TYPES = new Set(["reasoning", "web_search_call"])

function isObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function contentText(item) {
  if (typeof item?.content === "string") return item.content
  if (!Array.isArray(item?.content)) return ""
  return item.content.map((part) => typeof part === "string" ? part : String(part?.text ?? "")).join("")
}

function isSessionInstruction(item) {
  return item?.role === "system" || item?.role === "developer"
    || item?.type === "additional_tools" || isAgentsInstruction(item)
}

function isRealUserMessage(item) {
  return item?.type === "message" && item.role === "user" && !isSessionInstruction(item)
}

function isDelegatedTaskNotice(item) {
  return isRealUserMessage(item) && DELEGATED_NOTICE_RE.test(contentText(item).trim())
}

function isModelItem(item) {
  if (!isObject(item)) return false
  if (item.type === "message") return item.role === "assistant"
  return MODEL_ITEM_TYPES.has(item.type)
    || String(item.type || "").endsWith("_call")
    || String(item.type || "").endsWith("_call_output")
}

export function conversationItems(rows) {
  return stripMediaBlocks(rows.filter((row) => row?.type === "response_item").map((row) => row.payload))
    .filter((item) => !isSessionInstruction(item))
}

function parseEntries(text, file = "<memory>") {
  const entries = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]
    if (!raw.trim()) continue
    let row
    try {
      row = JSON.parse(raw)
    } catch (error) {
      throw new Error(`invalid JSON at ${file}:${index + 1}: ${error?.message || error}`)
    }
    entries.push({ line: index + 1, raw, row })
  }
  return entries
}

function readRollout(file) {
  return parseEntries(readFileSync(file, "utf8"), file)
}

function walkJsonl(dir) {
  if (!existsSync(dir)) return []
  const out = []
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()
    let items
    try {
      items = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of items) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full)
    }
  }
  return out
}

export function findSessionRollouts(codexHome, sessionId) {
  if (!sessionId) return []
  const roots = [join(codexHome, "sessions"), join(codexHome, "archived_sessions")]
  const files = [...new Set(roots.flatMap(walkJsonl))]
    .filter((file) => basename(file).includes(sessionId))
  return files
    .map((file) => {
      const info = statSync(file)
      return { file, size: info.size, mtimeMs: info.mtimeMs }
    })
    .sort((a, b) => b.size - a.size || b.mtimeMs - a.mtimeMs)
}

function removeIncompleteTail(entries) {
  let lastUser = -1
  for (let index = entries.length - 1; index >= 0; index--) {
    const row = entries[index].row
    if (row.type === "response_item" && isRealUserMessage(row.payload)) {
      lastUser = index
      break
    }
  }
  if (lastUser < 0) return { entries, truncatedLines: 0, trailingUser: null }
  const hasModelResponse = entries.slice(lastUser + 1).some((entry) =>
    entry.row.type === "response_item" && isModelItem(entry.row.payload))
  if (hasModelResponse) return { entries, truncatedLines: 0, trailingUser: null }
  let cutoff = -1
  for (let index = lastUser - 1; index >= 0; index--) {
    const row = entries[index].row
    if (row.type === "event_msg" && row.payload?.type === "task_complete") {
      cutoff = index
      break
    }
  }
  if (cutoff < 0) {
    for (let index = lastUser - 1; index >= 0; index--) {
      const row = entries[index].row
      if (row.type === "event_msg" && row.payload?.type === "task_started") {
        cutoff = index - 1
        break
      }
    }
  }
  if (cutoff < 0) {
    return { entries, truncatedLines: 0, trailingUser: entries[lastUser] }
  }
  return {
    entries: entries.slice(0, cutoff + 1),
    truncatedLines: entries.length - cutoff - 1,
    trailingUser: entries[lastUser],
  }
}

function toolCallId(item) {
  if (typeof item?.call_id === "string" && item.call_id) return item.call_id
  if (typeof item?.id === "string" && item.id) return item.id
  return ""
}

function removeUnmatchedToolTail(entries) {
  const pending = new Map()
  let lastUser = -1
  for (let index = 0; index < entries.length; index++) {
    const row = entries[index].row
    if (row?.type !== "response_item") continue
    const item = row.payload
    if (isRealUserMessage(item)) lastUser = index
    if (item?.execution === "server" && (item.type === "tool_search_call" || item.type === "tool_search_output")) continue
    if (isPairedToolCall(item)) pending.set(toolCallId(item) || `missing-${index}`, index)
    else if (isPairedToolOutput(item)) pending.delete(toolCallId(item))
  }
  if (!pending.size) return { entries, truncatedLines: 0 }
  const cut = Math.min(...pending.values())
  if (lastUser > cut) return { entries, truncatedLines: 0 }
  return { entries: entries.slice(0, cut), truncatedLines: entries.length - cut }
}

export function trimRolloutEntries(entries, { handoffIndex } = {}) {
  let kept = entries.filter((entry) => {
    const row = entry.row
    return !(row.type === "response_item" && isDelegatedTaskNotice(row.payload))
  })
  const removedDelegated = entries.length - kept.length
  const tail = removeIncompleteTail(kept)
  kept = tail.entries
  const unmatched = removeUnmatchedToolTail(kept)
  kept = unmatched.entries

  const items = conversationItems(kept.map((entry) => entry.row))
  const safe = []
  if (!completeToolPairs(items, safe)) {
    throw new Error("trimmed history still has unmatched tool calls or outputs")
  }
  if (handoffIndex !== undefined) {
    if (!Number.isSafeInteger(handoffIndex) || handoffIndex < 0 || handoffIndex >= items.length) {
      throw new Error(`handoff index ${handoffIndex} is outside trimmed history (${items.length} items)`)
    }
    if (!isPairedToolOutput(items[handoffIndex])) {
      const actual = items[handoffIndex]?.type || items[handoffIndex]?.role || "unknown"
      throw new Error(`handoff index ${handoffIndex} points to ${actual}, not a paired tool output`)
    }
  }
  return {
    entries: kept,
    removedDelegated,
    truncatedLines: tail.truncatedLines + unmatched.truncatedLines,
    trailingUser: tail.trailingUser,
    conversationItems: items.length,
    handoffItem: handoffIndex === undefined ? null : items[handoffIndex],
  }
}

export function parseArgs(argv = [], env = process.env) {
  const opts = {
    session: "",
    rollout: "",
    codexHome: join(env.USERPROFILE || homedir(), ".codex"),
    out: "",
    homeOut: "",
    templateHome: "",
    handoffIndex: undefined,
    apply: false,
    json: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(`missing value for ${arg}`)
      return argv[++index]
    }
    switch (arg) {
      case "--session": opts.session = String(next()).trim(); break
      case "--rollout": opts.rollout = resolve(next()); break
      case "--codex-home": opts.codexHome = resolve(next()); break
      case "--out": opts.out = resolve(next()); break
      case "--home-out": opts.homeOut = resolve(next()); break
      case "--template-home": opts.templateHome = resolve(next()); break
      case "--handoff-index": {
        const raw = String(next()).trim()
        if (!/^[0-9]+$/.test(raw)) throw new Error("--handoff-index must be a non-negative integer")
        opts.handoffIndex = Number(raw)
        break
      }
      case "--apply": opts.apply = true; break
      case "--json": opts.json = true; break
      case "-h":
      case "--help": opts.help = true; break
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (!opts.help) {
    if (!opts.session && !opts.rollout) throw new Error("pass --session <uuid> or --rollout <file>")
    if (opts.out && opts.homeOut) throw new Error("--out and --home-out cannot be combined")
    if (opts.apply && !opts.out && !opts.homeOut) throw new Error("--apply requires --out or --home-out")
    if (opts.apply && opts.homeOut && !opts.templateHome) {
      throw new Error("--home-out with --apply requires --template-home (for config.toml, auth.json, and magpie-models.json)")
    }
  }
  return opts
}

function sessionMetaId(entries) {
  const meta = entries.find((entry) => entry.row.type === "session_meta")?.row?.payload
  return String(meta?.session_id || meta?.id || "")
}

function sessionDate(entries, file) {
  const meta = entries.find((entry) => entry.row.type === "session_meta")?.row?.payload
  const stamp = String(meta?.timestamp || "")
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(stamp)
  if (match) return match.slice(1, 4)
  return [String(new Date(statSync(file).mtimeMs).getUTCFullYear()),
    String(new Date(statSync(file).mtimeMs).getUTCMonth() + 1).padStart(2, "0"),
    String(new Date(statSync(file).mtimeMs).getUTCDate()).padStart(2, "0")]
}

function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  let fd
  try {
    fd = openSync(temp, "wx")
    writeFileSync(fd, text, "utf8")
    fd = closeSync(fd)
    renameSync(temp, file)
  } finally {
    try { if (fd !== undefined) closeSync(fd) } catch {}
    try { if (existsSync(temp)) unlinkSync(temp) } catch {}
  }
}

function prepareHome(opts, sourceFile, entries) {
  if (!existsSync(opts.templateHome)) throw new Error(`template home missing: ${opts.templateHome}`)
  const home = opts.homeOut
  const normalizedSource = resolve(sourceFile)
  const normalizedCodex = resolve(opts.codexHome)
  let target = ""
  const rel = relative(normalizedCodex, normalizedSource)
  if (rel && !rel.startsWith("..") && !rel.includes(`..${sep}`)) {
    target = join(home, rel)
  } else {
    const [year, month, day] = sessionDate(entries, sourceFile)
    target = join(home, "sessions", year, month, day, basename(sourceFile))
  }
  const existing = walkJsonl(join(home, "sessions")).filter((file) => basename(file).includes(sessionMetaId(entries)))
  if (existing.some((file) => resolve(file) !== resolve(target))) {
    throw new Error(`home-out already contains another rollout for this session: ${existing.join(", ")}`)
  }
  mkdirSync(home, { recursive: true })
  for (const name of TEMPLATE_FILES) {
    const source = join(opts.templateHome, name)
    if (existsSync(source)) copyFileSync(source, join(home, name))
  }
  return target
}

function printHelp(stdout) {
  stdout(`[quality-trim] 为 LongRun 交接会话生成可恢复的裁剪历史

用法:
  node scripts/quality-trim.mjs --session <uuid> [--handoff-index <n>]
  node scripts/quality-trim.mjs --session <uuid> --out <file> --apply
  node scripts/quality-trim.mjs --session <uuid> --home-out <dir> --template-home <dir> --handoff-index <n> --apply

选项:
  --session <uuid>        Codex 会话 ID；自动选择同 ID 中最大的主 rollout
  --rollout <file>        直接指定 rollout JSONL
  --codex-home <dir>      源 Codex 目录（默认 ~/.codex）
  --out <file>            写入裁剪后的 JSONL
  --home-out <dir>        写入只含该会话的隔离 CODEX_HOME
  --template-home <dir>   从现有修复 home 复制 config.toml / auth.json / magpie-models.json
  --handoff-index <n>     校验裁剪后下标 n 是配对的工具结果
  --apply                 实际写入；默认只干跑
  --json                  输出 JSON
`)
}

export function run(argv = process.argv.slice(2), io = {}, env = process.env) {
  const stdout = io.stdout || ((text) => process.stdout.write(text))
  const opts = parseArgs(argv, env)
  if (opts.help) {
    printHelp(stdout)
    return { exitCode: 0 }
  }
  let sourceFile = opts.rollout
  let rollouts = []
  if (!sourceFile) {
    rollouts = findSessionRollouts(opts.codexHome, opts.session)
    if (!rollouts.length) throw new Error(`no rollout found for session ${opts.session} under ${opts.codexHome}`)
    sourceFile = rollouts[0].file
  }
  const entries = readRollout(sourceFile)
  const sessionId = opts.session || sessionMetaId(entries)
  if (opts.session && sessionMetaId(entries) && sessionMetaId(entries) !== opts.session) {
    throw new Error(`rollout session ${sessionMetaId(entries)} does not match --session ${opts.session}`)
  }
  const result = trimRolloutEntries(entries, { handoffIndex: opts.handoffIndex })
  const text = result.entries.map((entry) => entry.raw).join("\n") + "\n"
  const output = {
    sessionId,
    sourceFile,
    rollouts: rollouts.map((item) => ({ file: item.file, size: item.size })),
    removedDelegated: result.removedDelegated,
    truncatedLines: result.truncatedLines,
    conversationItems: result.conversationItems,
    handoff: result.handoffItem ? {
      index: opts.handoffIndex,
      type: result.handoffItem.type,
      callId: result.handoffItem.call_id || "",
    } : null,
  }
  if (opts.apply) {
    if (opts.out) {
      if (resolve(opts.out) === resolve(sourceFile)) throw new Error("refusing to overwrite the source rollout; choose a different --out")
      atomicWrite(opts.out, text)
      output.output = opts.out
    } else {
      const target = prepareHome(opts, sourceFile, entries)
      if (resolve(target) === resolve(sourceFile)) throw new Error("refusing to overwrite the source rollout")
      atomicWrite(target, text)
      output.homeOut = opts.homeOut
      output.output = target
    }
  }
  if (opts.json) {
    stdout(JSON.stringify(output, null, 2) + "\n")
  } else {
    const lines = [
      `[quality-trim] session=${sessionId} source=${sourceFile}`,
      `lines=${entries.length} -> ${result.entries.length} removed_delegated=${result.removedDelegated} truncated_tail=${result.truncatedLines} conversation_items=${result.conversationItems}`,
    ]
    if (output.handoff) lines.push(`handoff_index=${output.handoff.index} item=${output.handoff.type} call_id=${output.handoff.callId || "-"}`)
    if (opts.apply) lines.push(`wrote=${output.output}`)
    else lines.push("dry-run (pass --apply to write)")
    stdout(lines.join("\n") + "\n")
  }
  return { exitCode: 0, output }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  try {
    process.exitCode = run().exitCode
  } catch (error) {
    console.error(`[quality-trim] ${error?.message || error}`)
    process.exitCode = 1
  }
}
