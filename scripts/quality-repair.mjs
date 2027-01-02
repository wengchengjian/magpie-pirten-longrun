#!/usr/bin/env node
/**
 * Repair Pirten `few_user_turns` quality failures with one short Pirten-model turn.
 *
 *   node scripts/quality-repair.mjs                    # dry-run
 *   node scripts/quality-repair.mjs --apply            # append one real user turn
 *   node scripts/quality-repair.mjs --quality-file work/quality.json
 *   node scripts/quality-repair.mjs --session <uuid> --apply
 *
 * When a quality record has no session ID, match the historical rollout snapshot
 * (user/assistant turn counts at `recorded_at`) and only act on a unique match.
 */

import { createHash, randomInt, randomUUID } from "node:crypto"
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { isMainThread, MessageChannel, receiveMessageOnPort, Worker, workerData } from "node:worker_threads"

import { NEON_ID, RESPONSES_MODELS } from "../src/context.mjs"
import { buildMinimalCodexConfigToml } from "../src/container-sandbox.mjs"
import {
  createAliasStore,
  defaultStateDir,
  isSafetyPolicyBlock,
  selectSessionNode,
  sessionHash,
  sessionNodes,
} from "../src/continuity.mjs"
import {
  DEFAULT_OPTIONS,
  DEFAULT_QUALITY_REPAIR_PROMPT,
  canonicalProfileCompareKey as normalizeProfileName,
  formatQualityRepairPrompt,
  isAccountKeyPaused,
  matchAccountProfile,
  normalizeAccountKeyId,
  normalizeOptions,
  normalizePirtenEffort,
  normalizePromptPrefix,
  parsePirtenModel,
} from "../src/options.mjs"
import {
  resolvePirtenApiKeyBinding,
  standaloneCodexModel,
  startPirtenRuntimeServer,
} from "../src/runtime.mjs"
import {
  claudeProjectsFiles,
  defaultAgentLocations,
  isPirtenModelRef,
  realUserText,
  summarizeClaudeLikeRollout,
} from "../src/agent-sessions.mjs"
import {
  createSuspensionListener,
  fetchPirtenQuality,
  fetchQuality,
  isAccountSuspensionMessage,
  loadAccountProfilesOption,
  matchRemoteQualityRecord,
  parseSuspensionRetryAt,
  resolveProfileForKey,
  resolveProfileForSession,
  resolveSessionProfileBinding,
} from "./pirten-quality.mjs"
import {
  assistantTurnRows,
  contentText,
  findLatestCodexSessionForCwd,
  inspectCodexSessionFile,
  inspectSessionRows,
  isMeaningfulUser,
  rolloutEventType,
  toolPairing,
} from "./quality-slices.mjs"
import {
  computeNodeSplits,
  resolveAliasRow,
  segmentMetrics,
} from "./split-worker-sessions.mjs"

export { isPirtenModelRef }
export { fetchQuality }

const PACKAGE_NAME = "magpie-pirten-longrun"
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function hasCargoManifest(cwd) {
  return Boolean(cwd) && existsSync(join(cwd, "Cargo.toml"))
}
const DEFAULT_QUALITY_API = "https://free.pirten.com/contribute/quality?lang=en"
const DEFAULT_PROVIDER = parsePirtenModel(DEFAULT_OPTIONS.qualityRepairModel).providerId
const DEFAULT_MAX_INPUT_TOKENS = 900_000
const DEFAULT_MATCH_TOLERANCE_MS = 3 * 60 * 1000
const DEFAULT_COMPLETION_TOLERANCE_MS = 1_000
const DEFAULT_NEAR_COMPLETION_TOLERANCE_MS = 5_000
const DEFAULT_USAGE_TOLERANCE_MS = 2_000
const AUTO_REWIND_LOOKAHEAD_MS = 15_000
const STALE_ACTIVE_TASK_MS = 30 * 60 * 1000
const DEFAULT_SCAN_MIN_ASSISTANTS = 1
const SHORT_TRAJECTORY_THRESHOLD = 15
const MAX_ASSISTANT_TURNS = 100
const MAX_APPLY_PER_RUN = 10
const DEFAULT_REPAIR_CONCURRENCY = 4
const STATE_VERSION = 1
const SCAN_CACHE_VERSION = 6
const SCAN_CACHE_MAX_ENTRIES = 8192
const PLUGIN_OPTION_KEYS = new Set(Object.keys(DEFAULT_OPTIONS))
const SNAPSHOT_TEMPLATE_FILES = ["config.toml", "auth.json", "magpie-models.json"]
const NODE_HEADER = "x-pirten-longrun-node"
const WARMUP_PROMPTS = [
  "请基于当前上下文，用不超过 50 字中文概括刚才的结论。不要调用工具，不要读写文件，不要提交，也不要访问网络。",
  "请基于当前上下文，用不超过 50 字中文指出一个最值得优先验证的风险。不要调用工具，不要读写文件，不要提交，也不要访问网络。",
  "请基于当前上下文，用不超过 50 字中文列出下一步最省成本的检查。不要调用工具，不要读写文件，不要提交，也不要访问网络。",
]
export const REPAIRABLE_REASON_CODES = Object.freeze(new Set(["few_user_turns", "short_trajectory"]))
const CODEX_HAS_MODEL_RE = /"type"\s*:\s*"turn_context"|"model"\s*:/
const CODEX_PIRTEN_MODEL_RE = /(?:pirten|gpt-6(?:[.-]3[.-]astra|[.-]2[.-]sol))/i
const CODEX_PAGINATED_RE = /"history_mode"\s*:\s*"paginated"/
const CODEX_SCAN_WORKER_THRESHOLD = 16
const CODEX_SCAN_WORKER_MAX = 12
const CODEX_SUMMARY_CACHE = new Map()

export function clearScanCaches() {
  CODEX_SUMMARY_CACHE.clear()
}

function object(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function readJsonStringField(text, key, start = 0, end = text.length) {
  const position = text.indexOf(key, start)
  if (position < 0 || position >= end) return ""
  let index = position + key.length
  while (index < end && (text[index] === " " || text[index] === "\t")) index++
  if (text[index] !== ":") return ""
  index++
  while (index < end && (text[index] === " " || text[index] === "\t")) index++
  if (text[index] !== '"') return ""
  const close = text.indexOf('"', index + 1)
  if (close < 0 || close >= end) return ""
  return text.slice(index + 1, close)
}

function readCallId(head, line, payloadPosition) {
  const fromHead = readJsonStringField(head, '"call_id"', payloadPosition, head.length)
  if (fromHead) return fromHead
  if (line.length <= head.length) return ""
  return readJsonStringField(line, '"call_id"', payloadPosition, line.length)
}

function specIsPackagePath(spec, packageRoot = PACKAGE_ROOT) {
  const raw = String(spec || "").trim()
  if (!raw) return false
  const looksLikePath = /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith(".") || raw.startsWith("/") || raw.includes("\\")
  if (!looksLikePath) return false
  try {
    const left = resolve(raw)
    const right = resolve(packageRoot)
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
  } catch {
    return false
  }
}

function specNamesPackage(spec, packageName = PACKAGE_NAME) {
  let value = String(spec || "").trim()
  if (!value) return false
  value = value
    .replace(/^npm:/i, "")
    .replace(/^github:/i, "")
    .replace(/^git\+/i, "")
    .replace(/^https?:\/\//i, "")
    .replace(/#.*$/, "")
    .replace(/\.git$/i, "")
  if (value.includes("@") && !value.startsWith("@")) value = value.slice(0, value.indexOf("@"))
  return value.split(/[\\/]/).pop() === packageName
}

export function extractPluginOptions(payload, {
  packageName = PACKAGE_NAME,
  packageRoot = PACKAGE_ROOT,
} = {}) {
  if (!object(payload)) return {}
  if (Array.isArray(payload.plugins)) {
    const entries = payload.plugins.filter((entry) => object(entry) && object(entry.options))
    const exact = entries.find((entry) => specIsPackagePath(entry.spec, packageRoot))
    if (exact) return { ...exact.options }
    const named = entries.find((entry) => specNamesPackage(entry.spec, packageName))
    if (named) return { ...named.options }
    const unique = entries.filter((entry) => (
      Object.keys(entry.options).some((key) => PLUGIN_OPTION_KEYS.has(key))
    ))
    return unique.length === 1 ? { ...unique[0].options } : {}
  }
  if (object(payload.magpie?.options)) return { ...payload.magpie.options }
  if (object(payload.options)) return { ...payload.options }
  return { ...payload }
}

export function readPluginOptionsFile(file) {
  const path = resolve(file)
  let payload
  try {
    payload = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new Error(`cannot read plugin options file ${path}: ${error?.message || error}`)
  }
  return extractPluginOptions(payload)
}

function optionValue(argv, name) {
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === name) {
      if (index + 1 >= argv.length) throw new Error(`missing value for ${name}`)
      return argv[index + 1]
    }
  }
  return ""
}

function resolveWindowsCmdShim(cmdPath) {
  let content = ""
  try { content = readFileSync(cmdPath, "utf8") } catch { return null }
  const dir = dirname(cmdPath)
  const scriptMatch = content.match(/"%~dp0\\([^"\r\n]+?\.(?:m?js|cjs))"\s+%\*/i)
  if (!scriptMatch) return null
  const scriptPath = resolve(dir, scriptMatch[1])
  if (!existsSync(scriptPath)) return null
  const nodePathMatch = content.match(/SET\s+"NODE_PATH=([^"\r\n]+)"/i)
  let nodePath = ""
  if (nodePathMatch) {
    nodePath = nodePathMatch[1]
      .replace(/%~dp0\\/gi, `${dir}\\`)
      .replace(/%NODE_PATH%/gi, process.env.NODE_PATH || "")
  }
  return { bin: process.execPath, prefixArgs: [scriptPath], nodePath }
}

const WINDOWS_EXECUTABLE_CACHE = new Map()

function quoteWindowsCmdArg(value) {
  const text = String(value ?? "")
  if (!text) return '""'
  if (!/[\s"&|<>()^%!;,]/.test(text)) return text
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`
}

function resolveExecutable(bin) {
  if (process.platform !== "win32") return { bin, prefixArgs: [], cmdFallback: false, nodePath: "" }
  const raw = String(bin || "").trim()
  if (!raw) return { bin: raw, prefixArgs: [], cmdFallback: false, nodePath: "" }
  const isBareCommand = !/[\\/]/.test(raw) && !/\.(?:exe|cmd|bat|com)$/i.test(raw)
  const cacheKey = isBareCommand ? `${raw}\0${process.env.PATH || ""}` : ""
  if (cacheKey && WINDOWS_EXECUTABLE_CACHE.has(cacheKey)) {
    return WINDOWS_EXECUTABLE_CACHE.get(cacheKey)
  }
  const candidates = []
  if (!isBareCommand) {
    candidates.push(raw)
    if (!/\.[a-z0-9]+$/i.test(raw)) candidates.push(`${raw}.exe`, `${raw}.cmd`, `${raw}.bat`)
  } else {
    const found = spawnSync("where.exe", [raw], { encoding: "utf8", timeout: 5_000, windowsHide: true })
    if (found.status === 0 && found.stdout) {
      candidates.push(...found.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
    }
  }
  let resolved = { bin: raw, prefixArgs: [], cmdFallback: false, nodePath: "" }
  const exe = candidates.find((p) => /\.exe$/i.test(p) && existsSync(p))
  if (exe) {
    resolved = { bin: exe, prefixArgs: [], cmdFallback: false, nodePath: "" }
  } else {
    const cmd = candidates.find((p) => /\.(?:cmd|bat)$/i.test(p) && existsSync(p))
    if (cmd) {
      const shim = resolveWindowsCmdShim(cmd)
      resolved = shim
        ? { bin: shim.bin, prefixArgs: shim.prefixArgs, cmdFallback: false, nodePath: shim.nodePath }
        : { bin: cmd, prefixArgs: [], cmdFallback: true, nodePath: "" }
    }
  }
  if (cacheKey && resolved.bin !== raw) WINDOWS_EXECUTABLE_CACHE.set(cacheKey, resolved)
  return resolved
}

function resolveCliInvocation(bin, args, options = {}) {
  const resolved = resolveExecutable(bin)
  const env = resolved.nodePath
    ? { ...(options.env || process.env), NODE_PATH: resolved.nodePath }
    : options.env
  if (resolved.cmdFallback) {
    const comspec = process.env.ComSpec || "cmd.exe"
    const cmdLine = [resolved.bin, ...resolved.prefixArgs, ...args].map(quoteWindowsCmdArg).join(" ")
    return {
      bin: comspec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      options: { ...options, env, windowsHide: true, windowsVerbatimArguments: true },
    }
  }
  return {
    bin: resolved.bin,
    args: [...resolved.prefixArgs, ...args],
    options: { ...options, env, windowsHide: true },
  }
}

function spawnCli(bin, args, options = {}) {
  const invocation = resolveCliInvocation(bin, args, options)
  return spawnSync(invocation.bin, invocation.args, invocation.options)
}

function spawnCliAsync(bin, args, options = {}) {
  const invocation = resolveCliInvocation(bin, args, options)
  const { encoding, timeout, maxBuffer = 1024 * 1024, onStderr, ...spawnOptions } = invocation.options
  return new Promise((resolve) => {
    const stdoutChunks = []
    const stderrChunks = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let timer = null
    const decode = (chunks) => {
      const buffer = Buffer.concat(chunks)
      return encoding ? buffer.toString(encoding) : buffer
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }
    let child
    try {
      child = spawn(invocation.bin, invocation.args, {
        ...spawnOptions,
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      finish({ error, status: null, signal: null, stdout: decode(stdoutChunks), stderr: decode(stderrChunks) })
      return
    }
    const append = (chunks, chunk, stream) => {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      chunks.push(buffer)
      if (stream === "stdout") stdoutBytes += buffer.length
      else stderrBytes += buffer.length
      if (stdoutBytes > maxBuffer || stderrBytes > maxBuffer) {
        const error = new Error(`${stream} maxBuffer length exceeded`)
        error.code = "ENOBUFS"
        try { child.kill() } catch {}
        finish({ error, status: null, signal: null, stdout: decode(stdoutChunks), stderr: decode(stderrChunks) })
      }
    }
    child.stdout?.on("data", (chunk) => append(stdoutChunks, chunk, "stdout"))
    if (onStderr) child.stderr?.setEncoding("utf8")
    child.stderr?.on("data", (chunk) => {
      append(stderrChunks, chunk, "stderr")
      if (!settled) onStderr?.(chunk)
    })
    child.on("error", (error) => {
      finish({ error, status: null, signal: null, stdout: decode(stdoutChunks), stderr: decode(stderrChunks) })
    })
    child.on("close", (status, signal) => {
      finish({ status, signal, stdout: decode(stdoutChunks), stderr: decode(stderrChunks) })
    })
    if (timeout > 0) {
      timer = setTimeout(() => {
        const error = new Error(`spawn ${invocation.bin} ETIMEDOUT`)
        error.code = "ETIMEDOUT"
        try { child.kill() } catch {}
        finish({ error, status: null, signal: "SIGTERM", stdout: decode(stdoutChunks), stderr: decode(stderrChunks) })
      }, timeout)
    }
  })
}

function discoverMagpieOptions(env = process.env) {
  if (env.MAGPIE_PLUGINS_FILE) return readPluginOptionsFile(env.MAGPIE_PLUGINS_FILE)
  const result = spawnCli(env.MAGPIE_BIN || "magpie", ["data"], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 1024 * 1024,
  })
  if (result.error || result.status !== 0) return {}
  const files = String(result.stdout || "")
    .split(/\r?\n/)
    .map((line) => /^\s*files:\s*(.+)$/.exec(line))
    .find(Boolean)?.[1]
    ?.trim()
  if (!files) return {}
  const pluginsFile = join(files, "plugins.json")
  if (!existsSync(pluginsFile)) return {}
  try {
    return readPluginOptionsFile(pluginsFile)
  } catch {
    return {}
  }
}

function loadPluginOptionsForRun(argv, deps = {}, env = process.env) {
  if (typeof deps.loadPluginOptions === "function") {
    return normalizeOptions(deps.loadPluginOptions() || {})
  }
  const explicit = optionValue(argv, "--plugin-options-file")
  const raw = explicit ? readPluginOptionsFile(explicit) : discoverMagpieOptions(env)
  return normalizeOptions(raw)
}

function resolvePirtenModelParts({
  provider = "",
  model = "",
  fallbackProvider = DEFAULT_PROVIDER,
  field = "model",
} = {}) {
  const rawProvider = String(provider || "").trim()
  const rawModel = String(model || "").trim()
  const parsed = parsePirtenModel(rawModel, {
    field,
    fallbackProvider: rawProvider || fallbackProvider,
  })
  if (rawModel.includes("/") && rawProvider && rawProvider !== parsed.providerId) {
    throw new Error(`provider "${rawProvider}" does not match ${parsed.ref}`)
  }
  return parsed
}

function qualityRepairClients(raw) {
  const values = Array.isArray(raw) ? raw : String(raw || "codex,claude").split(",")
  const clients = []
  for (const value of values) {
    const client = String(value).trim().toLowerCase()
    if (!client) continue
    if (client === "all" || client === "resumable") clients.push("codex", "claude")
    else if (client === "codex" || client === "claude") clients.push(client)
    else throw new Error("--client supports only codex and claude")
  }
  const unique = [...new Set(clients)]
  if (!unique.length) throw new Error("--client supports only codex and claude")
  return unique
}

export function parseArgs(argv, configured = DEFAULT_OPTIONS, env = process.env) {
  const hasExplicitSinglePrompt = object(configured)
    && configured.qualityRepairPrompt !== undefined
    && configured.qualityRepairPrompts === undefined
    && String(configured.qualityRepairPrompt).trim() !== DEFAULT_QUALITY_REPAIR_PROMPT
  const config = normalizeOptions(configured)
  const configuredModel = parsePirtenModel(config.qualityRepairModel, { field: "qualityRepairModel" })
  const envTimeout = env.QUALITY_REPAIR_TIMEOUT_MS
    ? positiveInt(env.QUALITY_REPAIR_TIMEOUT_MS, "QUALITY_REPAIR_TIMEOUT_MS")
    : config.qualityRepairTimeoutMs
  const defaultPrompts = env.QUALITY_REPAIR_PROMPT
    ? [env.QUALITY_REPAIR_PROMPT]
    : hasExplicitSinglePrompt
      ? [config.qualityRepairPrompt]
      : [...config.qualityRepairPrompts]
  const locations = defaultAgentLocations(env)
  const opts = {
    apply: false,
    scanLocal: false,
    direct: false,
    includePending: false,
    anyModel: false,
    limit: 1,
    concurrency: DEFAULT_REPAIR_CONCURRENCY,
    minUsers: 0,
    maxUsers: 0,
    minAssistants: DEFAULT_SCAN_MIN_ASSISTANTS,
    maxAssistants: 0,
    sinceHours: 0,
    qualityFile: "",
    qualityApi: DEFAULT_QUALITY_API,
    state: "",
    codex: env.CODEX_BIN || "codex",
    claude: env.CLAUDE_BIN || "claude",
    client: "codex,claude",
    clients: ["codex", "claude"],
    provider: "",
    model: "",
    effort: env.QUALITY_REPAIR_EFFORT || config.qualityRepairEffort,
    prompt: env.QUALITY_REPAIR_PROMPT || config.qualityRepairPrompt,
    prompts: defaultPrompts,
    promptPrefix: env.QUALITY_REPAIR_PROMPT_PREFIX !== undefined
      ? env.QUALITY_REPAIR_PROMPT_PREFIX
      : config.qualityRepairPromptPrefix,
    subagentModel: config.subagentModel,
    subagentEffort: config.subagentEffort,
    timeoutMs: envTimeout,
    matchToleranceMs: DEFAULT_MATCH_TOLERANCE_MS,
    exactOnly: false,
    maxInputTokens: DEFAULT_MAX_INPUT_TOKENS,
    session: "",
    recordedAt: "",
    rewindAt: "",
    retryFailed: false,
    proxy: env.HTTPS_PROXY || env.HTTP_PROXY || "",
    authToken: env.PIRTEN_AUTH_TOKEN || "",
    authTokenFile: env.PIRTEN_AUTH_TOKEN_FILE || "",
    authTokenFiles: [],
    browserProfile: env.PIRTEN_BROWSER_PROFILE || "",
    browserCreds: true,
    scanCache: true,
    codexHomeExplicit: false,
    apiKeyFile: "",
    runtimeStateDir: "",
    accountKey: "",
    allAccounts: false,
    pausedKeys: [...config.pausedKeys],
    sessionsDir: locations.codex,
    claudeHome: locations.claude,
    agentLocations: { codex: locations.codex, claude: locations.claude },
    json: false,
    help: false,
  }
  let cliProvider = ""
  let cliModel = ""
  let explicitClient = false
  const explicitLocationClients = new Set()
  const cliPrompts = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`)
      return argv[++i]
    }
    switch (arg) {
      case "--apply": opts.apply = true; break
      case "--scan-local": opts.scanLocal = true; break
      case "--direct": opts.direct = true; break
      case "--include-pending": opts.includePending = true; break
      case "--any-model": opts.anyModel = true; break
      case "--exact-only": opts.exactOnly = true; break
      case "--retry-failed": opts.retryFailed = true; break
      case "--browser-creds": opts.browserCreds = true; break
      case "--no-browser-creds": opts.browserCreds = false; break
      case "--no-scan-cache": opts.scanCache = false; break
      case "--json": opts.json = true; break
      case "-h":
      case "--help": opts.help = true; break
      case "--limit": opts.limit = positiveInt(next(), "--limit"); break
      case "--concurrency": opts.concurrency = positiveInt(next(), "--concurrency"); break
      case "--min-users": opts.minUsers = positiveInt(next(), "--min-users"); break
      case "--max-users": opts.maxUsers = positiveInt(next(), "--max-users"); break
      case "--min-assistants": opts.minAssistants = positiveInt(next(), "--min-assistants"); break
      case "--max-assistants": opts.maxAssistants = positiveInt(next(), "--max-assistants"); break
      case "--since-hours": opts.sinceHours = positiveNumber(next(), "--since-hours"); break
      case "--quality-file": opts.qualityFile = resolve(next()); break
      case "--quality-api": opts.qualityApi = next(); break
      case "--state": opts.state = resolve(next()); break
      case "--codex": opts.codex = next(); break
      case "--claude": opts.claude = next(); break
      case "--client":
        opts.client = String(next()).trim().toLowerCase()
        explicitClient = true
        break
      case "--provider": cliProvider = next(); break
      case "--model": cliModel = next(); break
      case "--effort": opts.effort = next(); break
      case "--prompt": cliPrompts.push(next()); break
      case "--prompt-prefix": opts.promptPrefix = next(); break
      case "--timeout-ms": opts.timeoutMs = positiveInt(next(), "--timeout-ms"); break
      case "--match-tolerance-ms": opts.matchToleranceMs = positiveInt(next(), "--match-tolerance-ms"); break
      case "--max-input-tokens": opts.maxInputTokens = positiveInt(next(), "--max-input-tokens"); break
      case "--session": opts.session = next(); break
      case "--recorded-at": opts.recordedAt = next(); break
      case "--rewind-at": opts.rewindAt = parseTimestamp(next(), "--rewind-at"); break
      case "--proxy": opts.proxy = next(); break
      case "--auth-token-file": {
        const file = resolve(next())
        opts.authTokenFiles.push(file)
        opts.authTokenFile = opts.authTokenFiles[0]
        break
      }
      case "--browser-profile": opts.browserProfile = next().trim(); break
      case "--key": opts.accountKey = next().trim(); break
      case "--all-accounts": opts.allAccounts = true; break
      case "--plugin-options-file": opts.pluginOptionsFile = resolve(next()); break
      case "--codex-home":
        opts.sessionsDir = resolve(next())
        opts.agentLocations.codex = opts.sessionsDir
        opts.codexHomeExplicit = true
        explicitLocationClients.add("codex")
        break
      case "--api-key-file": opts.apiKeyFile = resolve(next()); break
      case "--runtime-state-dir": opts.runtimeStateDir = resolve(next()); break
      case "--claude-home":
        opts.claudeHome = resolve(next())
        opts.agentLocations.claude = opts.claudeHome
        explicitLocationClients.add("claude")
        break
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  opts.clients = qualityRepairClients(opts.client)
  if (!explicitClient && explicitLocationClients.size > 0) {
    opts.clients = [...explicitLocationClients]
  }
  if (!opts.clients.includes("codex")) opts.sessionsDir = ""
  if (!opts.clients.includes("claude")) opts.claudeHome = ""
  for (const key of ["codex", "claude"]) {
    if (!opts.clients.includes(key)) opts.agentLocations[key] = ""
  }
  if (opts.minUsers > 0 && opts.maxUsers > 0 && opts.maxUsers < opts.minUsers) {
    throw new Error("--max-users must be greater than or equal to --min-users")
  }
  if (opts.maxAssistants > 0 && opts.maxAssistants < opts.minAssistants) {
    throw new Error("--max-assistants must be greater than or equal to --min-assistants")
  }
  opts.limit = Math.min(opts.limit, MAX_APPLY_PER_RUN)
  opts.concurrency = Math.min(opts.concurrency, MAX_APPLY_PER_RUN)
  if ((opts.accountKey || opts.browserProfile) && opts.authTokenFiles.length > 1) {
    throw new Error("a single account cannot use multiple --auth-token-file arguments")
  }
  if (opts.scanLocal && opts.direct) {
    throw new Error("--scan-local and --direct cannot be combined")
  }
  if (opts.direct && !opts.session) {
    throw new Error("--direct requires --session <uuid>")
  }
  if ((opts.scanLocal || opts.direct) && (opts.qualityFile || opts.recordedAt)) {
    throw new Error("--scan-local/--direct do not use --quality-file or --recorded-at")
  }
  if (opts.rewindAt && opts.scanLocal) {
    throw new Error("--rewind-at cannot be combined with --scan-local")
  }
  if (opts.rewindAt && !opts.session) {
    throw new Error("--rewind-at requires --session <uuid>")
  }
  if (opts.rewindAt && !opts.clients.includes("codex")) {
    throw new Error("--rewind-at supports only Codex sessions")
  }
  if (cliPrompts.length) {
    opts.prompts = cliPrompts
    opts.prompt = cliPrompts[0]
  }
  let selected = configuredModel
  if (env.QUALITY_REPAIR_PROVIDER || env.QUALITY_REPAIR_MODEL) {
    selected = resolvePirtenModelParts({
      provider: env.QUALITY_REPAIR_PROVIDER || "",
      model: env.QUALITY_REPAIR_MODEL || configuredModel.modelId,
      fallbackProvider: configuredModel.providerId,
      field: "QUALITY_REPAIR_MODEL",
    })
  }
  if (cliProvider || cliModel) {
    selected = resolvePirtenModelParts({
      provider: cliProvider,
      model: cliModel || selected.modelId,
      fallbackProvider: selected.providerId,
      field: "--model",
    })
  }
  opts.provider = selected.providerId
  opts.model = selected.ref
  opts.effort = normalizePirtenEffort(opts.effort, selected.ref, "effort")
  opts.prompts = opts.prompts.map((item) => String(item || "").trim()).filter(Boolean)
  if (!opts.prompts.length) throw new Error("prompt must not be empty")
  opts.prompt = String(opts.prompt || opts.prompts[0]).trim()
  if (!opts.prompt) throw new Error("prompt must not be empty")
  opts.promptPrefix = normalizePromptPrefix(opts.promptPrefix, "", "--prompt-prefix")
  return opts
}

function positiveInt(value, name) {
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer`)
  }
  return n
}

function positiveNumber(value, name) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`)
  return n
}

function parseTimestamp(value, name) {
  const ms = Date.parse(String(value || ""))
  if (!Number.isFinite(ms)) throw new Error(`${name} must be a valid timestamp`)
  return new Date(ms).toISOString()
}

function printHelp(configured = DEFAULT_OPTIONS, write = (line) => console.log(line)) {
  const config = normalizeOptions(configured)
  const model = parsePirtenModel(config.qualityRepairModel, { field: "qualityRepairModel" })
  write(`用法：node scripts/quality-repair.mjs [选项]

默认干跑；只有传 --apply 才会给匹配到的会话追加一条短用户轮次。

  --apply                 真正调用对应客户端 CLI 续跑
  --scan-local            事前模式：不访问质量接口，直接扫描本机风险/候选会话
  --direct                单会话直连模式：不访问质量接口，直接对 --session <id> 补 1 轮只读追问
  --include-pending       远程模式同时纳入可修复原因的 pending 记录（few_user_turns / short_trajectory）
  --any-model             配合 --scan-local 使用：不限于 Pirten 历史模型，扫描其他模型/Agent 的高质量候选会话
  --min-users <N>         --scan-local 最小有意义用户轮次（默认 1）
  --max-users <N>         --scan-local 最大有意义用户轮次（默认 Pirten 模式为 1，--any-model 为 8）
  --min-assistants <N>    --scan-local 的最小助手轮次门槛（默认 ${DEFAULT_SCAN_MIN_ASSISTANTS}，检测任意低质量单轮/短轨迹对话）
  --max-assistants <N>    --scan-local 的最大助手轮次门槛（上限 99）
  --since-hours <H>       --scan-local 仅扫描最近 H 小时内活跃的会话（按 mtime 预剪枝加速，默认不限）
  --no-scan-cache         禁用增量扫描索引缓存，强制全量重解析
  --limit <N>             每次最多处理 N 条（默认 1，最大 ${MAX_APPLY_PER_RUN}）
  --concurrency <N>       并发续跑数量（默认 ${DEFAULT_REPAIR_CONCURRENCY}，最大 ${MAX_APPLY_PER_RUN}）
  --quality-file <path>   读取已保存的质量 JSON，不访问网络
  --quality-api <url>     质量接口地址
  --recorded-at <ISO>     只处理指定 recorded_at
  --session <id>          限定候选会话，远程模式仍须匹配历史记录
  --rewind-at <ISO>       仅 Codex 且需配合 --session：显式截到截止点前最近 task_complete 并在原节点 alias 续跑
  --state <path>          幂等状态文件
  --codex <path>          codex 可执行文件
  --claude <path>         claude 可执行文件
  --client <scope>        扫描客户端范围：codex、claude 或 codex,claude（默认 codex,claude）
  --provider <id>         Pirten provider：pirten-longrun / pirten / pirten-2（默认 ${model.providerId}）
  --model <id>            仅支持 Pirten 模型：gpt-6.3-astra / gpt-6.2-sol（默认 ${model.modelId}）
  --effort <level>        推理档位（默认 ${config.qualityRepairEffort}）
  --prompt <text>         追加给会话的短用户提示（可重复传入构成随机池；默认从 ${config.qualityRepairPrompts.length} 条只读短任务随机抽取）
  --prompt-prefix <text>  追问前缀，便于 grep 检索（默认 ${config.qualityRepairPromptPrefix}；传空串可关闭）
  --timeout-ms <ms>       单次续跑超时（默认 ${config.qualityRepairTimeoutMs}）
  --match-tolerance-ms <ms>  历史快照兜底时间窗口（默认 ${DEFAULT_MATCH_TOLERANCE_MS}）
  --exact-only            仅允许 task_complete ±1s 精确匹配，禁用近完成与时间窗兜底
  --max-input-tokens <N>  跳过估算上下文超过 N 的会话（默认 ${DEFAULT_MAX_INPUT_TOKENS}）
  --retry-failed          只重试 failed 的记录，partial 需人工复查
  --all-accounts          按账号匹配记录和会话，本地模式按会话归属派发
  --key <suffix>          限定会话所属账号和对应浏览器配置
  --browser-profile <p>   指定已绑定的浏览器配置
  --proxy <url>           质量接口代理；默认使用 HTTPS_PROXY/HTTP_PROXY
  --auth-token-file <path> 从文件读取 Pirten 登录令牌
  --plugin-options-file <path> 读取插件选项 JSON 或 Magpie plugins.json
  --codex-home <dir>      本地 Codex 数据目录（默认 ~/.codex；续跑时透传为 CODEX_HOME）
  --api-key-file <path>   独立运行时上游 Pirten key 文件；配合隔离 CODEX_HOME 续跑时使用
  --runtime-state-dir <dir> 独立运行时状态目录（默认取隔离 CODEX_HOME 的同级 runtime-state）
  --claude-home <dir>     本地 Claude 数据目录（默认 ~/.claude）
  --json                  输出机器可读结果
  -h, --help              显示帮助

Pirten 登录态：优先 PIRTEN_AUTH_TOKEN 或 --auth-token-file；未提供时读取本机浏览器里 free.pirten.com 的 auth_token。
模型优先级：CLI > QUALITY_REPAIR_* 环境变量 > Magpie 插件 Options > 内置默认值；只接受 Pirten 自有模型。
自动匹配：唯一 task_complete 或 token_usage_record 时间点可直接命中；默认 fork 复制节点快照并固定原 alias，仅当前节点已有后续完成助手或显式 --rewind-at 时选 rewind。
Codex 节点链：按 recorded_at 或 --rewind-at 从 sessions.json 选择 alias 节点，在临时 CODEX_HOME 续跑，不改原 rollout 与当前头。`)
}

function sessionIdentity(client, sessionId) {
  return `${client || "codex"}|${sessionId}`
}

export function qualityRecordKey(record) {
  const base = [
    record.recorded_at || "",
    record.judged_at || "",
    record.reason_code || "",
    record.user_turns ?? "",
    record.assistant_turns ?? "",
  ]
  if (record.session_id && (record.reason_code === "direct" || record.reason_code?.startsWith("local_"))) {
    return sessionIdentity(record.client, record.session_id)
  }
  if (record.session_id) base.push("session=" + record.session_id)
  if (record.account_source) base.push("account=" + normalizeProfileName(record.account_source))
  return base.join("|")
}

export function dedupeQualityRecords(rows) {
  const map = new Map()
  for (const row of rows || []) {
    if (!row || typeof row !== "object") continue
    const key = qualityRecordKey(row)
    if (row.retracted !== true && map.get(key)?.retracted === true) continue
    map.set(key, row)
  }
  return [...map.values()]
}

export function selectRepairRecords(records, {
  recordedAt = "",
  reasonCodes = REPAIRABLE_REASON_CODES,
  includePending = false,
} = {}) {
  const allowed = reasonCodes instanceof Set ? reasonCodes : new Set(reasonCodes || REPAIRABLE_REASON_CODES)
  return dedupeQualityRecords(records).filter((record) => {
    if (record.retracted === true) return false
    if (!allowed.has(record.reason_code)) return false
    if (record.verdict !== "fail" && !(includePending && record.verdict === "pending")) return false
    if (recordedAt && record.recorded_at !== recordedAt) return false
    return true
  })
}

export function accountKeyForRecord(record, accountProfiles = {}) {
  const source = normalizeProfileName(record?.account_source)
  if (!source) return ""
  const matched = Object.entries(accountProfiles || {})
    .filter(([, profile]) => normalizeProfileName(profile) === source)
  return matched.length === 1 ? matched[0][0] : ""
}

export function repairHomeForAccount(scannedHome, accountKey) {
  if (!scannedHome || !accountKey) return scannedHome || ""
  const resolved = resolve(scannedHome)
  const parent = dirname(resolved)
  return basename(parent).toLowerCase() === "repair-homes"
    ? join(parent, accountKey)
    : resolved
}

function readJsonObject(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return object(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function discoverStandaloneRepairContext(opts, env = process.env) {
  const explicitKeyFile = String(opts?.apiKeyFile || "").trim() ? resolve(opts.apiKeyFile) : ""
  const sessionsDir = String(opts?.sessionsDir || "").trim()
  if (!sessionsDir || (!opts?.codexHomeExplicit && !explicitKeyFile)) return null
  const home = resolve(sessionsDir)
  const homeDir = dirname(home)
  const candidateKeyFiles = []
  const addKeyFile = (value) => {
    const file = String(value || "").trim()
    if (!file) return
    const abs = resolve(file)
    if (!candidateKeyFiles.includes(abs)) candidateKeyFiles.push(abs)
  }
  let recordedStateDir = ""
  const readBinding = (binding) => {
    if (!object(binding)) return
    addKeyFile(binding.apiKeyFile)
    if (!recordedStateDir && String(binding.runtimeStateDir || "").trim()) {
      recordedStateDir = resolve(String(binding.runtimeStateDir))
    }
  }
  const bindingDocs = ["leader-session.json", "worker.json", "state.json", ".task-runner-state.json"]
    .map((name) => readJsonObject(join(homeDir, name)))
  for (const doc of bindingDocs) {
    readBinding(doc?.runtimeBinding)
    for (const entry of Object.values(doc?.tasks || {})) readBinding(entry?.runtimeBinding)
  }
  const workerDoc = readJsonObject(join(homeDir, "worker.json"))
  const workersDir = dirname(homeDir)
  if (basename(workersDir).toLowerCase() === "workers") {
    const mission = readJsonObject(join(dirname(workersDir), "mission.json"))
    const workerId = workerDoc?.workerId || basename(homeDir)
    addKeyFile(mission?.workerApiKeyFiles?.[workerId])
    addKeyFile(mission?.apiKeyFile)
  }
  let stateDir = String(opts?.runtimeStateDir || "").trim() ? resolve(opts.runtimeStateDir) : ""
  const hasAliasState = (dir) => Boolean(dir) && existsSync(join(dir, "sessions.json"))
  if (!stateDir && hasAliasState(join(home, "runtime-state"))) {
    stateDir = join(home, "runtime-state")
  }
  if (!stateDir) {
    let ancestor = homeDir
    for (let depth = 0; depth < 4; depth++) {
      const candidate = join(ancestor, "runtime-state")
      if (hasAliasState(candidate)) {
        stateDir = candidate
        break
      }
      const parent = dirname(ancestor)
      if (parent === ancestor) break
      ancestor = parent
    }
  }
  if (!stateDir) stateDir = recordedStateDir
  if (!stateDir && explicitKeyFile) {
    stateDir = opts.codexHomeExplicit ? join(homeDir, "runtime-state") : defaultStateDir(env)
  }
  if (!stateDir) return null
  return {
    codexHome: home,
    stateDir,
    apiKeyFile: explicitKeyFile,
    candidateKeyFiles,
  }
}

function standaloneKeyFileFor(context, opts, env = process.env) {
  if (context?.apiKeyFile) return context.apiKeyFile
  const candidates = context?.candidateKeyFiles || []
  if (opts.accountKey) {
    const matched = candidates.filter((file) => {
      try {
        resolvePirtenApiKeyBinding({ apiKeyFile: file, accountId: opts.accountKey, env })
        return true
      } catch {
        return false
      }
    })
    if (matched.length === 1) return matched[0]
  }
  return candidates.length === 1 ? candidates[0] : ""
}

function findAliasSession(store, sessionId, { accountProfiles = {}, accountKey = "" } = {}) {
  const sid = String(sessionId || "").trim()
  if (!sid || !store) return null
  const accounts = new Map()
  for (const account of store.knownAccounts?.() || []) {
    if (typeof account?.accountKey === "string") {
      accounts.set(account.accountKey, account.keyHint || "")
    }
  }
  const owner = store.ownerOf?.(sid)
  if (owner?.accountKey) {
    accounts.set(owner.accountKey, owner.keyHint || accounts.get(owner.accountKey) || "")
  }
  for (const key of Object.keys(accountProfiles || {})) {
    if (/^[a-f0-9]{64}$/.test(key) && !accounts.has(key)) accounts.set(key, "")
  }
  const candidates = []
  for (const [fullKey, keyHint] of accounts) {
    const row = store.current?.(`${fullKey}\0${sid}`)
    if (!row) continue
    const matched = matchAccountProfile(keyHint, fullKey, accountProfiles)
    const key = matched && !matched.conflict && matched.id
      ? matched.id
      : String(keyHint || "").replace(/^(?:\u2026|\.{2,})/, "").trim().toLowerCase() || fullKey.slice(-4)
    candidates.push({
      accountKey: fullKey,
      keyHint,
      row,
      key,
      profile: matched && !matched.conflict ? matched.profile : "",
    })
  }
  if (!candidates.length) return null
  const wanted = String(accountKey || "").trim().toLowerCase()
  if (wanted) {
    const matched = candidates.filter((item) =>
      item.key === wanted
      || item.accountKey === wanted
      || (wanted.length >= 12 && item.accountKey.startsWith(wanted))
      || item.keyHint.replace(/^(?:\u2026|\.{2,})/, "").toLowerCase() === wanted)
    return matched.length === 1 ? matched[0] : null
  }
  return candidates.length === 1 ? candidates[0] : null
}

function aliasOwner(sessionId, aliasSession) {
  if (!aliasSession) return null
  return {
    sessionId,
    key: aliasSession.key,
    keyHint: aliasSession.keyHint || "",
    profile: aliasSession.profile || "",
  }
}

function attachPlanNode(plan, opts, store, accountProfiles) {
  if ((plan.summary?.client || "codex") !== "codex") return
  const aliasSession = findAliasSession(store, plan.summary.sessionId, {
    accountProfiles,
    accountKey: plan.accountKey || opts.accountKey || "",
  })
  if (!aliasSession) return
  const at = opts.direct
    ? (opts.rewindAt || plan.record?.recorded_at || plan.summary.lastActivityAt || "")
    : (plan.record?.recorded_at || opts.rewindAt || plan.summary.lastActivityAt || "")
  const node = selectSessionNode(aliasSession.row, at)
  if (!node) return
  plan.nodeChain = sessionNodes(aliasSession.row)
    .slice()
    .sort((left, right) => Number(left?.index || 0) - Number(right?.index || 0))
  plan.node = {
    alias: node.alias,
    index: node.index,
    parentAlias: node.parentAlias ?? null,
    createdAt: node.createdAt || undefined,
    endedAt: node.endedAt ?? undefined,
    count: node.count,
    current: node.alias === aliasSession.row.alias,
    hasHandoff: Boolean(node.handoff),
  }
}

function nodeRepairGuard(plan) {
  if (!plan.node) return ""
  if (!plan.node.current && !plan.rewind) return "historical node repair requires --rewind-at <ISO>"
  if (!plan.rewind || !plan.node.createdAt) return ""
  if (plan.rewind.kind === "node_boundary") return ""
  const taskAt = Date.parse(plan.rewind.taskCompleteAt || plan.rewind.at || "")
  if (!Number.isFinite(taskAt)) return ""
  if (taskAt < plan.node.createdAt) return "rewind boundary is before the selected node"
  if (plan.node.endedAt && taskAt >= plan.node.endedAt) return "rewind boundary is after the selected node"
  return ""
}

function autoBoundaryForRecord(summary, recordedMs) {
  const tasks = (summary?.taskCompletes || [])
    .map((item) => Number(item?.time))
    .filter(Number.isFinite)
    .sort((left, right) => left - right)
  const userTimes = (summary?.events || [])
    .filter((event) => event?.role === "user")
    .map((event) => Number(event.time))
    .filter(Number.isFinite)
    .sort((left, right) => left - right)
  for (const time of tasks) {
    if (time < recordedMs - DEFAULT_COMPLETION_TOLERANCE_MS) continue
    if (time > recordedMs + AUTO_REWIND_LOOKAHEAD_MS) break
    const nextUser = userTimes.find((value) => value > recordedMs)
    if (!Number.isFinite(nextUser) || nextUser >= time) return time
  }
  return recordedMs
}

function applyPlanRewind(plan, cutoffMs, mode) {
  const rewound = rewindRolloutLineage(plan.summary, cutoffMs)
  if (!rewound) return "no completed boundary at or before the selected repair point"
  plan.summary = rewound.summary
  plan.rewind = {
    at: new Date(cutoffMs).toISOString(),
    taskCompleteAt: rewound.taskCompleteAt,
    sourceFile: rewound.sourceFile,
    bytes: rewound.bytes,
  }
  plan.repairMode = mode
  return ""
}

function applyPlanNodeCut(plan) {
  const cut = cutRolloutAtNodeBoundary(plan.summary, plan.nodeChain, plan.node.index)
  if (!cut) return false
  plan.summary = cut.summary
  plan.rewind = {
    at: cut.boundaryAt || cut.summary.lastActivityAt || "",
    kind: "node_boundary",
    sourceFile: cut.sourceFile,
    bytes: cut.bytes,
  }
  return true
}

function prepareRepairStrategy(plan, opts) {
  if ((plan.summary?.client || "codex") !== "codex") {
    plan.repairMode = "fork"
    return ""
  }
  if (opts.rewindAt) {
    plan.repairMode = "rewind"
    return ""
  }
  const recordedMs = Date.parse(plan.record?.recorded_at || "")
  if (!plan.node || !Number.isFinite(recordedMs)) {
    plan.repairMode = "fork"
    return ""
  }
  const cutoffMs = autoBoundaryForRecord(plan.summary, recordedMs)
  if (!plan.node.current) {
    const block = applyPlanRewind(plan, cutoffMs, "fork")
    if (!block) {
      const taskAt = Date.parse(plan.rewind?.taskCompleteAt || plan.rewind?.at || "")
      if (Number.isFinite(taskAt) && taskAt >= Number(plan.node.createdAt || 0)
          && (!plan.node.endedAt || taskAt < plan.node.endedAt)) return ""
    }
    if (applyPlanNodeCut(plan)) {
      plan.repairMode = "fork"
      return ""
    }
    return block || "no completed boundary inside the selected node"
  }
  const events = Array.isArray(plan.summary?.events) ? plan.summary.events : []
  const completedLater = (plan.summary?.taskCompletes || []).some((item) => Number(item.time) > recordedMs)
    && events.some((event) =>
      event?.role === "assistant" && Number(event.time) > recordedMs + DEFAULT_COMPLETION_TOLERANCE_MS)
  if (completedLater) return applyPlanRewind(plan, cutoffMs, "rewind")
  plan.repairMode = "fork"
  return ""
}

function parseJsonLines(file) {
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return []
  }
  const out = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const value = JSON.parse(line)
      if (value && typeof value === "object") out.push(value)
    } catch {
      // A partially written trailing line is expected for active sessions.
    }
  }
  return out
}

export function isAutoMatchCandidate(summary, { anyModel = false } = {}) {
  if (!summary) return false
  if (summary.threadSource && summary.threadSource !== "user") return false
  if (summary.forkedFrom) return false
  // 自动补全使用 Responses，不能接管 Gemini 分组的会话。
  const lastModel = summary.lastModel || summary.models?.at(-1)
  if (!anyModel && lastModel?.split("/").at(-1) === NEON_ID) return false
  return anyModel || [lastModel, ...(summary.models || [])].some(model => {
    const id = String(model || "").split("/").at(-1).toLowerCase().replace(/^auto-/, "").replaceAll(".", "-")
    return RESPONSES_MODELS.some(([name]) => name.replaceAll(".", "-") === id)
  })
}

export function summarizeRollout(file, { pirtenOnly = false, rawText: providedText = null } = {}) {
  let rawText = ""
  if (providedText !== null && providedText !== undefined) {
    rawText = providedText
  } else {
    try {
      rawText = readFileSync(file).toString("latin1")
    } catch {
      rawText = ""
    }
  }
  if (pirtenOnly && rawText && CODEX_HAS_MODEL_RE.test(rawText) && !CODEX_PIRTEN_MODEL_RE.test(rawText)
      && !CODEX_PAGINATED_RE.test(rawText)) {
    return null
  }
  const rows = []
  let skippedLastActivityAt = ""
  const noteSkippedActivity = (timestamp) => {
    if (timestamp && (!skippedLastActivityAt || timestamp > skippedLastActivityAt)) {
      skippedLastActivityAt = timestamp
    }
  }
  if (rawText) {
    for (const line of rawText.split("\n")) {
      if (!line || line === "\r") continue
      const head = line.length > 800 ? line.slice(0, 800) : line
      const payloadPosition = head.indexOf('"payload"')
      const headerEnd = payloadPosition >= 0 ? payloadPosition : head.length
      // Only skip decoding when both top-level fields precede the payload.
      const timestamp = readJsonStringField(head, '"timestamp"', 0, headerEnd)
      const topType = timestamp && readJsonStringField(head, '"type"', 0, headerEnd)
      const payloadType = payloadPosition >= 0
        ? readJsonStringField(head, '"type"', payloadPosition, head.length)
        : ""
      if (topType === "event_msg") {
        if (payloadType === "item_completed"
            && !head.includes('"message"') && !head.includes('"last_agent_message"')) {
          noteSkippedActivity(timestamp)
          continue
        }
      } else if (topType === "response_item") {
        if (payloadType === "reasoning") {
          if (!line.includes("session_blocked_by_cyber_policy")) {
            noteSkippedActivity(timestamp)
            continue
          }
        } else if (payloadType === "function_call_output" || payloadType === "custom_tool_call_output"
            || payloadType === "function_call" || payloadType === "custom_tool_call") {
          const callId = readCallId(head, line, payloadPosition)
          // Normalized slices carry the assistant response boundary outside the payload.
          if (callId && !callId.includes("\\") && !line.includes('"assistantTurn"')) {
            rows.push({ timestamp, type: "response_item", payload: { type: payloadType, call_id: callId } })
            continue
          }
        }
      } else if (topType === "token_usage_record") {
        const responseId = readJsonStringField(head, '"response_id"', payloadPosition >= 0 ? payloadPosition : 0, head.length)
        if (responseId && !responseId.includes("\\")) {
          rows.push({ timestamp, type: "token_usage_record", payload: { response_id: responseId } })
          continue
        }
      } else if (topType && topType !== "session_meta" && topType !== "turn_context") {
        noteSkippedActivity(timestamp)
        continue
      }
      try {
        const value = JSON.parse(Buffer.from(line, "latin1").toString("utf8"))
        if (value && typeof value === "object") rows.push(value)
      } catch {
        // A partially written trailing line is expected for active sessions.
      }
    }
  }
  const turns = assistantTurnRows(rows)
  const fileSessionId = basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1] || ""
  let sessionId = ""
  let metaSessionId = ""
  let threadSource = ""
  let ownThreadSource = ""
  let historyBase = ""
  let historyMode = ""
  let forkedFrom = ""
  let startedAt = ""
  let cwd = ""
  let originator = ""
  let lastAssistantAt = ""
  let lastActivityAt = skippedLastActivityAt
  let lastInputTokens = 0
  let taskOpen = false
  let blocked = false
  let taskCompletes = []
  let realUserTurns = 0
  let meaningfulUserTurns = 0
  let assistantTurns = 0
  let pirtenRealUserTurns = 0
  let pirtenMeaningfulUserTurns = 0
  let pirtenAssistantTurns = 0
  let currentModel = ""
  let pendingUser = null
  const modelSet = new Set()
  const events = []
  const rawUserEvents = []

  const flushPendingUser = (model) => {
    if (!pendingUser || pendingUser.countedForPirten || !isPirtenModelRef(model)) return
    pendingUser.countedForPirten = true
    if (pendingUser.real) pirtenRealUserTurns++
    if (pendingUser.meaningful) pirtenMeaningfulUserTurns++
  }

  for (const row of rows) {
    const ts = typeof row.timestamp === "string" ? row.timestamp : ""
    if (ts && (!lastActivityAt || ts > lastActivityAt)) lastActivityAt = ts
    const payload = row.payload && typeof row.payload === "object" ? row.payload : {}
    if (row.type === "session_meta") {
      const rowId = String(payload.id || payload.session_id || "")
      metaSessionId ||= String(payload.session_id || payload.id || "")
      if (payload.thread_source) {
        threadSource ||= String(payload.thread_source)
        if (fileSessionId && rowId === fileSessionId) ownThreadSource = String(payload.thread_source)
      }
      if (payload.history_base?.thread_id) historyBase ||= String(payload.history_base.thread_id)
      if (payload.history_mode) historyMode ||= String(payload.history_mode)
      if (payload.forked_from_id) forkedFrom ||= String(payload.forked_from_id)
      if (payload.model) {
        currentModel = String(payload.model).trim()
        modelSet.add(currentModel)
      }
      startedAt ||= String(payload.timestamp || ts || "")
      cwd ||= String(payload.cwd || "")
      originator ||= String(payload.originator || "")
      continue
    }
    if (row.type === "turn_context") {
      if (payload.model) {
        currentModel = String(payload.model).trim()
        modelSet.add(currentModel)
      }
      continue
    }
    if (row.type === "event_msg") {
      if (payload.type === "task_started") taskOpen = true
      if (payload.type === "task_complete") taskOpen = false
      if (payload.type === "turn_aborted") taskOpen = false
      if (payload.type === "token_count") {
        const info = payload.info || payload.token_usage || {}
        const input = Number(info.last_token_usage?.input_tokens ?? info.last_token_usage?.input_tokens_total ?? info.input_tokens)
        if (Number.isFinite(input) && input > 0) lastInputTokens = Math.max(lastInputTokens, input)
      }
      const text = String(payload.message || payload.last_agent_message || "")
      if (payload.type === "task_complete" && /session_blocked_by_cyber_policy/i.test(text)) blocked = true
      if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
      if (payload.type === "task_complete" && ts) {
        const ms = Date.parse(ts)
        if (Number.isFinite(ms)) {
          taskCompletes.push({
            time: ms,
            lastAgentLength: String(payload.last_agent_message || "").trim().length,
          })
        }
      }
      continue
    }
    if (row.type !== "response_item") continue
    const role = turns.has(row) ? "assistant" : payload.role
    let text = contentText(payload.content)
    const time = ts ? Date.parse(ts) : Number.NaN
    const eventTime = Number.isFinite(time) ? time : 0
    if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
    if (role === "user") {
      if (payload.type !== "message") continue
      if (text) rawUserEvents.push(eventTime)
      text = realUserText(text)
      if (!text) continue
      const meaningful = isMeaningfulUser(text)
      realUserTurns++
      if (meaningful) meaningfulUserTurns++
      pendingUser = { real: true, meaningful, countedForPirten: false }
      flushPendingUser(currentModel)
      taskOpen = true
    } else if (turns.has(row)) {
      assistantTurns++
      if (isPirtenModelRef(currentModel)) {
        pirtenAssistantTurns++
        flushPendingUser(currentModel)
      }
    } else {
      continue
    }
    events.push({ role, text, time: eventTime })
    if (role === "assistant") lastAssistantAt = ts || lastAssistantAt
  }
  const pageId = fileSessionId
  const paginated = historyMode === "paginated" || Boolean(historyBase)
  sessionId = metaSessionId && (fileSessionId === metaSessionId || paginated)
    ? metaSessionId
    : (fileSessionId || metaSessionId)
  const firstUserEvent = events.find((event) => event.role === "user")
  const firstUser = firstUserEvent
    ? firstUserEvent.text.replace(/\s+/g, " ").trim().slice(0, 80)
    : ""
  const models = [...modelSet].filter(Boolean)
  const pirtenModels = models.filter(isPirtenModelRef)
  if (pirtenOnly && models.length > 0 && pirtenModels.length === 0 && !paginated) return null
  const pairing = toolPairing(rows, { ignoreUnpaired: true })
  const usageByResponse = new Map()
  for (const row of rows) {
    if (rolloutEventType(row) !== "token_usage_record") continue
    const id = row.payload?.response_id
    const time = Date.parse(row.timestamp || "")
    if (typeof id === "string" && id.trim() && Number.isFinite(time) && !usageByResponse.has(id)) usageByResponse.set(id, time)
  }
  const usageTimes = [...usageByResponse.values()].sort((left, right) => left - right)
  return {
    client: "codex",
    resumable: true,
    file,
    sessionId,
    metaSessionId,
    pageId,
    historyMode,
    threadSource: ownThreadSource || threadSource,
    historyBase,
    forkedFrom,
    models,
    pirtenModels,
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
    originator,
    events,
    rawUserEvents,
    usageTimes,
    taskCompletes,
    lastAssistantAt,
    lastActivityAt,
    lastInputTokens,
    unmatchedToolCalls: pairing.unmatchedToolCalls,
    orphanToolOutputs: pairing.orphanToolOutputs,
    taskOpen,
    blocked,
  }
}

function rewindRolloutSummary(file, cutoffMs) {
  const cutoff = Number(cutoffMs)
  if (!Number.isFinite(cutoff)) return null
  let buffer
  try {
    buffer = readFileSync(file)
  } catch {
    return null
  }
  let start = 0
  let boundary = 0
  let boundaryMs = 0
  while (start < buffer.length) {
    const newline = buffer.indexOf(0x0a, start)
    const end = newline < 0 ? buffer.length : newline
    const next = newline < 0 ? buffer.length : newline + 1
    if (buffer.subarray(start, end).includes("task_complete")) {
      let row = null
      try {
        row = JSON.parse(buffer.subarray(start, end).toString("utf8"))
      } catch {}
      if (row?.type === "event_msg" && row.payload?.type === "task_complete") {
        const time = Date.parse(row.timestamp || "")
        if (Number.isFinite(time) && time <= cutoff) {
          boundary = next
          boundaryMs = time
        }
      }
    }
    start = next
  }
  if (!boundary) return null
  const raw = buffer.subarray(0, boundary)
  const summary = summarizeRollout(file, { rawText: raw.toString("latin1") })
  if (!summary) return null
  return {
    summary,
    raw,
    bytes: raw.length,
    taskCompleteAt: new Date(boundaryMs).toISOString(),
  }
}

function rewindRolloutLineage(summary, cutoffMs) {
  const cutoff = Number(cutoffMs)
  if (!Number.isFinite(cutoff)) return null
  const pages = Array.isArray(summary?.matchPages) && summary.matchPages.length
    ? summary.matchPages
    : (summary?.file ? [summary] : [])
  if (!pages.length) return null
  const ordered = orderLineagePages(pages)
  let selected = null
  for (const page of ordered) {
    if (!page?.file || !existsSync(page.file)) continue
    const rewound = rewindRolloutSummary(page.file, cutoff)
    if (rewound) selected = { page, ...rewound }
  }
  if (!selected) return null
  const chosenIndex = ordered.indexOf(selected.page)
  const effectivePages = []
  const files = []
  let totalBytes = 0
  for (let index = 0; index < chosenIndex; index++) {
    const page = ordered[index]
    if (!page?.file || !existsSync(page.file)) return null
    const fresh = summarizeRollout(page.file)
    if (!fresh) return null
    effectivePages.push(fresh)
    files.push(page.file)
    try { totalBytes += lstatSync(page.file).size } catch {}
  }
  const truncated = { ...selected.summary, file: selected.page.file }
  effectivePages.push(truncated)
  files.push(selected.page.file)
  totalBytes += selected.raw.length
  const merged = effectivePages.length > 1
    ? mergeRolloutLineage(effectivePages)
    : {
        ...truncated,
        files: [selected.page.file],
        pageIds: [truncated.pageId || truncated.sessionId].filter(Boolean),
        pageCount: 1,
        matchPages: [truncated],
      }
  merged.files = files
  return {
    summary: merged,
    raw: selected.raw,
    bytes: totalBytes,
    sourceFile: selected.page.file,
    taskCompleteAt: selected.taskCompleteAt,
    files,
  }
}

function cutRolloutFileRows(file, rowCount) {
  if (!Number.isSafeInteger(rowCount) || rowCount <= 0) return null
  let buffer
  try {
    buffer = readFileSync(file)
  } catch {
    return null
  }
  let start = 0
  let seen = 0
  let boundary = 0
  while (start < buffer.length) {
    const newline = buffer.indexOf(0x0a, start)
    const end = newline < 0 ? buffer.length : newline
    const next = newline < 0 ? buffer.length : newline + 1
    const text = buffer.subarray(start, end).toString("utf8").trim()
    if (text) {
      let row = null
      try { row = JSON.parse(text) } catch {}
      if (row && typeof row === "object" && !Array.isArray(row)) {
        seen++
        if (seen >= rowCount) {
          boundary = next
          break
        }
      }
    }
    start = next
  }
  if (!boundary) return null
  return buffer.subarray(0, boundary)
}

function nodeBoundaryMs(nodes, nodeIndex) {
  const node = nodes?.[nodeIndex]
  const next = nodes?.[nodeIndex + 1]
  const ms = Number(node?.endedAt || next?.createdAt || 0)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

function cutRolloutAtNodeBoundary(summary, nodes, nodeIndex) {
  if (!Array.isArray(nodes) || !nodes.length || !Number.isSafeInteger(nodeIndex) || nodeIndex < 0) return null
  const pages = Array.isArray(summary?.matchPages) && summary.matchPages.length
    ? summary.matchPages
    : (summary?.file ? [summary] : [])
  if (!pages.length) return null
  const ordered = orderLineagePages(pages)
  const pageRows = []
  for (const page of ordered) {
    if (!page?.file || !existsSync(page.file)) return null
    pageRows.push(inspectCodexSessionFile(page.file).rows)
  }
  const allRows = pageRows.flat()
  if (!allRows.length) return null
  const boundaries = computeNodeSplits(allRows, nodes)
  const end = boundaries[nodeIndex + 1]
  if (!Number.isSafeInteger(end) || end <= 0 || end >= allRows.length) return null
  let offset = 0
  let cutPageIndex = -1
  let localRows = 0
  for (let index = 0; index < pageRows.length; index++) {
    const count = pageRows[index].length
    if (end <= offset + count) {
      cutPageIndex = index
      localRows = end - offset
      break
    }
    offset += count
  }
  if (cutPageIndex < 0 || localRows <= 0) return null
  const cutPage = ordered[cutPageIndex]
  const raw = cutRolloutFileRows(cutPage.file, localRows)
  if (!raw) return null
  const cutSummary = summarizeRollout(cutPage.file, { rawText: raw.toString("latin1") })
  if (!cutSummary) return null
  const effectivePages = []
  const files = []
  let totalBytes = 0
  for (let index = 0; index < cutPageIndex; index++) {
    const page = ordered[index]
    const fresh = summarizeRollout(page.file)
    if (!fresh) return null
    effectivePages.push(fresh)
    files.push(page.file)
    try { totalBytes += lstatSync(page.file).size } catch {}
  }
  const truncated = { ...cutSummary, file: cutPage.file }
  effectivePages.push(truncated)
  files.push(cutPage.file)
  totalBytes += raw.length
  const merged = effectivePages.length > 1
    ? mergeRolloutLineage(effectivePages)
    : {
        ...truncated,
        files: [cutPage.file],
        pageIds: [truncated.pageId || truncated.sessionId].filter(Boolean),
        pageCount: 1,
        matchPages: [truncated],
      }
  merged.files = files
  const boundaryMs = nodeBoundaryMs(nodes, nodeIndex)
  return {
    summary: merged,
    raw,
    bytes: totalBytes,
    sourceFile: cutPage.file,
    files,
    boundaryAt: boundaryMs > 0 ? new Date(boundaryMs).toISOString() : "",
  }
}

function summaryRolloutRows(summary) {
  const files = Array.isArray(summary?.files) && summary.files.length
    ? summary.files
    : (summary?.file ? [summary.file] : [])
  const rows = []
  for (const file of files) {
    if (!file || !existsSync(file)) continue
    rows.push(...inspectCodexSessionFile(file).rows)
  }
  return rows
}

function nodeScopeMetrics(summary, node, nodeChain) {
  if (!node || !Array.isArray(nodeChain) || !nodeChain.length) return null
  const index = Number(node.index)
  if (!Number.isSafeInteger(index) || index < 0 || index >= nodeChain.length) return null
  const rows = summaryRolloutRows(summary)
  if (!rows.length) return null
  const boundaries = computeNodeSplits(rows, nodeChain)
  const start = boundaries[index] ?? 0
  const end = boundaries[index + 1] ?? rows.length
  if (end <= start) return null
  return segmentMetrics(rows.slice(start, end))
}

export function summarizeClaudeRollout(file) {
  return summarizeClaudeLikeRollout(file, "claude")
}

function walkJsonl(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkJsonl(full))
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full)
  }
  return out
}

function eventsDigest(summary) {
  return summary.eventsDigest || createHash("sha256").update(JSON.stringify(summary.events)).digest("hex")
}

function fileNameSessionIds(file) {
  return basename(file).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || []
}

function orderLineagePages(pages) {
  const byPageId = new Map()
  for (const page of pages) {
    const id = String(page.pageId || page.sessionId || "")
    if (id && !byPageId.has(id)) byPageId.set(id, page)
  }
  const nextPage = new Map()
  for (const page of pages) {
    const base = String(page.historyBase || "")
    if (base && byPageId.has(base) && !nextPage.has(base)) nextPage.set(base, page)
  }
  const roots = pages
    .filter((page) => !page.historyBase || !byPageId.has(String(page.historyBase)))
    .sort((left, right) =>
      String(left.startedAt || "").localeCompare(String(right.startedAt || ""))
      || String(left.file || "").localeCompare(String(right.file || "")))
  const ordered = []
  const seen = new Set()
  for (const root of roots) {
    let current = root
    while (current && !seen.has(current)) {
      seen.add(current)
      ordered.push(current)
      current = nextPage.get(String(current.pageId || current.sessionId || ""))
    }
  }
  for (const page of pages) {
    if (!seen.has(page)) ordered.push(page)
  }
  return ordered
}

function mergeRolloutLineage(pages) {
  if (!pages?.length) return null
  if (pages.length === 1) return pages[0]
  const ordered = orderLineagePages(pages)
  if (ordered.length === 1) return ordered[0]
  const first = ordered[0]
  const last = ordered.at(-1)
  const unique = (values) => [...new Set(values.filter(Boolean))]
  const sum = (key) => ordered.reduce((total, page) => total + (Number(page[key]) || 0), 0)
  const maxIso = (key) => ordered
    .map((page) => String(page[key] || ""))
    .filter(Boolean)
    .sort()
    .at(-1) || ""
  const models = unique(ordered.flatMap((page) => page.models || []))
  const pirtenModels = unique(ordered.flatMap((page) => page.pirtenModels || []))
  const pageDigests = ordered.map((page) => eventsDigest(page))
  return {
    client: first.client || "codex",
    resumable: ordered.every((page) => page.resumable !== false),
    file: last.file,
    files: unique(ordered.map((page) => page.file)).filter(Boolean),
    pageIds: unique(ordered.map((page) => page.pageId || page.sessionId)).filter(Boolean),
    sessionId: first.sessionId,
    metaSessionId: first.metaSessionId || first.sessionId,
    pageId: last.pageId || "",
    historyMode: ordered.some((page) => page.historyMode === "paginated")
      ? "paginated"
      : (first.historyMode || ""),
    historyBase: "",
    forkedFrom: ordered.map((page) => page.forkedFrom).find(Boolean) || "",
    threadSource: ordered.map((page) => page.threadSource).find((value) => value && value !== "user")
      || first.threadSource
      || "",
    models,
    pirtenModels,
    lastModel: last.lastModel || models.at(-1) || "",
    switchedModels: models.length > 1 || ordered.some((page) => page.switchedModels),
    firstUser: ordered.map((page) => page.firstUser).find(Boolean) || "",
    realUserTurns: sum("realUserTurns"),
    meaningfulUserTurns: sum("meaningfulUserTurns"),
    assistantTurns: sum("assistantTurns"),
    pirtenRealUserTurns: sum("pirtenRealUserTurns"),
    pirtenMeaningfulUserTurns: sum("pirtenMeaningfulUserTurns"),
    pirtenAssistantTurns: sum("pirtenAssistantTurns"),
    startedAt: ordered.map((page) => String(page.startedAt || "")).filter(Boolean).sort()[0] || "",
    cwd: ordered.map((page) => page.cwd).find(Boolean) || "",
    originator: ordered.map((page) => page.originator).find(Boolean) || "",
    events: ordered.flatMap((page) => page.events || []),
    rawUserEvents: ordered.flatMap((page) => page.rawUserEvents || []),
    usageTimes: ordered.flatMap((page) => page.usageTimes || [])
      .map(Number)
      .filter(Number.isFinite)
      .sort((left, right) => left - right),
    taskCompletes: ordered.flatMap((page) => page.taskCompletes || [])
      .sort((left, right) => Number(left?.time) - Number(right?.time)),
    lastAssistantAt: maxIso("lastAssistantAt"),
    lastActivityAt: maxIso("lastActivityAt"),
    lastInputTokens: Math.max(0, ...ordered.map((page) => Number(page.lastInputTokens) || 0)),
    unmatchedToolCalls: sum("unmatchedToolCalls"),
    orphanToolOutputs: sum("orphanToolOutputs"),
    taskOpen: Boolean(last.taskOpen),
    blocked: ordered.some((page) => Boolean(page.blocked)),
    pageCount: ordered.length,
    matchPages: ordered,
    eventsDigest: createHash("sha256").update(JSON.stringify(pageDigests)).digest("hex"),
  }
}

function groupCodexRollouts(summaries) {
  const groups = new Map()
  const standalone = []
  for (const summary of summaries) {
    if (!summary?.sessionId) continue
    if (summary.threadSource && summary.threadSource !== "user") {
      standalone.push(summary)
      continue
    }
    const key = summary.sessionId
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(summary)
  }
  const results = [...standalone]
  for (const pages of groups.values()) {
    const paginated = pages.length > 1
      && pages.some((page) => page.historyMode === "paginated" || page.historyBase)
    if (paginated) results.push(mergeRolloutLineage(pages))
    else results.push(...pages)
  }
  return results
}

function compactSummaryForCache(summary) {
  return {
    ...summary,
    eventsDigest: eventsDigest(summary),
    events: summary.events.map(({ role, time }) => ({ role, time })),
  }
}

function createScanCache(cachePath) {
  const map = new Map()
  let dirty = false
  if (cachePath && existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, "utf8"))
      if (parsed && parsed.version === SCAN_CACHE_VERSION && parsed.entries && typeof parsed.entries === "object") {
        for (const [k, v] of Object.entries(parsed.entries)) {
          if (v && typeof v === "object" && Number.isFinite(v.mtimeMs) && Number.isFinite(v.size)) {
            map.set(k, v)
          }
        }
      }
    } catch {}
  }
  return {
    get(key) {
      return map.get(key)
    },
    set(key, entry) {
      if (!entry) return
      const stored = {
        mtimeMs: entry.mtimeMs,
        size: entry.size,
        hasPirten: entry.hasPirten,
        summary: entry.summary ? compactSummaryForCache(entry.summary) : null,
      }
      if (map.has(key)) map.delete(key)
      map.set(key, stored)
      while (map.size > SCAN_CACHE_MAX_ENTRIES) {
        map.delete(map.keys().next().value)
      }
      dirty = true
    },
    flush() {
      if (!dirty || !cachePath) return
      try {
        writeJsonAtomic(cachePath, {
          version: SCAN_CACHE_VERSION,
          entries: Object.fromEntries(map),
        })
        dirty = false
      } catch {}
    },
  }
}

function codexCacheSet(key, entry) {
  if (CODEX_SUMMARY_CACHE.has(key)) CODEX_SUMMARY_CACHE.delete(key)
  CODEX_SUMMARY_CACHE.set(key, entry)
  if (CODEX_SUMMARY_CACHE.size > SCAN_CACHE_MAX_ENTRIES) {
    CODEX_SUMMARY_CACHE.delete(CODEX_SUMMARY_CACHE.keys().next().value)
  }
}

function runScanJob(job) {
  if (job.kind === "claude") {
    return summarizeClaudeLikeRollout(job.file, job.client, { pirtenOnly: job.pirtenOnly })
  }
  return summarizeRollout(job.file, { pirtenOnly: job.pirtenOnly })
}

function runScanWorkerPool(jobs) {
  const workerCount = Math.min(CODEX_SCAN_WORKER_MAX, availableParallelism(), jobs.length)
  if (jobs.length < CODEX_SCAN_WORKER_THRESHOLD || workerCount <= 1) {
    return jobs.map(runScanJob)
  }
  const sorted = jobs
    .map((job, index) => ({ ...job, index }))
    .sort((left, right) => Number(right.size || 0) - Number(left.size || 0))
  const buckets = Array.from({ length: workerCount }, () => [])
  sorted.forEach((job, index) => buckets[index % workerCount].push(job))
  const done = new SharedArrayBuffer(4)
  const doneView = new Int32Array(done)
  const ports = []
  const workers = []
  const workerExecArgv = []
  for (let index = 0; index < process.execArgv.length; index++) {
    const arg = process.execArgv[index]
    if (arg === "--input-type") {
      index++
      continue
    }
    if (arg.startsWith("--input-type=")) continue
    workerExecArgv.push(arg)
  }
  try {
    for (const bucket of buckets) {
      const { port1, port2 } = new MessageChannel()
      ports.push(port1)
      workers.push(new Worker(new URL(import.meta.url), {
        workerData: { qualityRepairScan: true, jobs: bucket, done, port: port2 },
        execArgv: workerExecArgv,
        transferList: [port2],
      }))
    }
  } catch {
    for (const worker of workers) worker.terminate().catch(() => {})
    for (const port of ports) port.close()
    return jobs.map(runScanJob)
  }
  const sleepView = new Int32Array(new SharedArrayBuffer(4))
  let received = 0
  const payloads = Array.from({ length: ports.length })
  const deadline = Date.now() + 60_000
  while (received < ports.length && Date.now() < deadline) {
    const doneCount = Atomics.load(doneView, 0)
    if (doneCount < ports.length) Atomics.wait(doneView, 0, doneCount, Math.min(250, deadline - Date.now()))
    for (let index = 0; index < ports.length; index++) {
      if (payloads[index]) continue
      const entry = receiveMessageOnPort(ports[index])
      if (entry) {
        payloads[index] = entry.message
        received++
      }
    }
    if (received < ports.length) Atomics.wait(sleepView, 0, 0, 10)
  }
  const results = new Array(jobs.length)
  for (const payload of payloads) {
    if (!Array.isArray(payload?.results)) continue
    for (const item of payload.results) {
      if (item && Number.isInteger(item.index) && item.index >= 0 && item.index < results.length) {
        results[item.index] = item
      }
    }
  }
  for (const worker of workers) worker.terminate().catch(() => {})
  for (const port of ports) port.close()
  return jobs.map((job, index) => {
    const result = results[index]
    if (result?.ok) return result.summary
    return runScanJob(job)
  })
}

export function scanRollouts(codexHome, {
  claudeHome = "",
  client = "codex,claude",
  clients = null,
  agentLocations = null,
  sessionId = "",
  minMtimeMs = 0,
  pirtenOnly = false,
  stats = null,
  cache = null,
  fresh = false,
} = {}) {
  const selectedClients = qualityRepairClients(Array.isArray(clients) && clients.length ? clients : client)
  const locations = {
    ...(agentLocations || {}),
    ...(codexHome ? { codex: codexHome } : {}),
    ...(claudeHome ? { claude: claudeHome } : {}),
  }
  const bump = (key) => { if (stats) stats[key] = (stats[key] || 0) + 1 }
  const results = []
  const pendingJobs = []
  const findCached = (entry, st, allowPirtenPrune) => {
    if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) return undefined
    const prune = allowPirtenPrune && pirtenOnly
    if (entry.summary) {
      bump("cacheHits")
      if (prune && entry.hasPirten === false) {
        bump("modelPruned")
        return null
      }
      return entry.summary
    }
    if (prune && entry.hasPirten === false) {
      bump("cacheHits")
      bump("modelPruned")
      return null
    }
    return undefined
  }
  const queueFile = (client, file, items, allowPirtenPrune, skipMtimePrune = false) => {
    bump("filesChecked")
    let st = null
    try { st = lstatSync(file) } catch { return }
    if (!skipMtimePrune && minMtimeMs > 0 && !sessionId && st.mtimeMs < minMtimeMs) {
      bump("mtimePruned")
      return
    }
    const cacheKey = `${client}\0${file}`
    let summary
    if (!fresh) summary = findCached(cache?.get?.(cacheKey), st, allowPirtenPrune)
    if (!fresh && summary === undefined) summary = findCached(CODEX_SUMMARY_CACHE.get(cacheKey), st, allowPirtenPrune)
    if (summary !== undefined) {
      items.push({ summary })
      return
    }
    const pendingIndex = pendingJobs.length
    pendingJobs.push({
      kind: client === "codex" ? "codex" : "claude",
      client,
      file,
      pirtenOnly: pirtenOnly && !sessionId,
      size: st.size,
    })
    items.push({ pendingIndex, st, cacheKey, client, allowPirtenPrune })
  }
  const codexItems = []
  if (selectedClients.includes("codex") && locations.codex) {
    const roots = [join(locations.codex, "sessions"), join(locations.codex, "archived_sessions")]
    const files = [...new Set(roots.flatMap(walkJsonl))]
    const wanted = String(sessionId || "").toLowerCase()
    const matchingFiles = wanted
      ? files.filter((file) => fileNameSessionIds(file).some((id) => id.toLowerCase() === wanted))
      : files
    const recentLineageRoots = new Set()
    if (minMtimeMs > 0 && !wanted) {
      for (const file of matchingFiles) {
        const root = fileNameSessionIds(file)[0]
        if (!root) continue
        try {
          if (lstatSync(file).mtimeMs >= minMtimeMs) recentLineageRoots.add(root)
        } catch {}
      }
    }
    for (const file of matchingFiles) {
      const root = fileNameSessionIds(file)[0]
      queueFile("codex", file, codexItems, !sessionId, Boolean(root && recentLineageRoots.has(root)))
    }
  }
  const claudeItems = []
  if (selectedClients.includes("claude") && locations.claude) {
    let files = claudeProjectsFiles(locations.claude)
    if (sessionId) {
      const matched = files.filter((file) => basename(file).includes(sessionId))
      if (matched.length) files = matched
    }
    if (pirtenOnly && !sessionId) {
      files = files.filter((file) => !file.split(/[\\/]/).includes("subagents"))
    }
    for (const file of files) queueFile("claude", file, claudeItems, !sessionId)
  }
  if (pendingJobs.length) {
    const parsed = runScanWorkerPool(pendingJobs)
    const finalize = (items) => {
      for (const item of items) {
        if (item.pendingIndex === undefined) continue
        bump("filesParsed")
        const summary = parsed[item.pendingIndex]
        const allowPrune = item.allowPirtenPrune
        if (!summary && allowPrune && item.client === "claude" && pirtenOnly) bump("modelPruned")
        if (!summary && item.client === "codex") bump("modelPruned")
        const hasPirten = summary
          ? Boolean(
            (summary.pirtenModels?.length > 0)
            || (summary.pirtenAssistantTurns > 0)
            || summary.historyMode === "paginated"
            || Boolean(summary.historyBase)
            || !(summary.models?.length > 0),
          )
          : false
        const entry = { mtimeMs: item.st.mtimeMs, size: item.st.size, hasPirten, summary: summary || null }
        if (!pirtenOnly || summary) {
          codexCacheSet(item.cacheKey, entry)
          cache?.set?.(item.cacheKey, entry)
        } else if (allowPrune) {
          const pruned = { mtimeMs: item.st.mtimeMs, size: item.st.size, hasPirten: false, summary: null }
          codexCacheSet(item.cacheKey, pruned)
          cache?.set?.(item.cacheKey, pruned)
        }
        item.summary = summary || null
      }
    }
    finalize(codexItems)
    finalize(claudeItems)
  }
  const codexResults = groupCodexRollouts(codexItems.map((item) => item.summary).filter(Boolean))
  const wanted = String(sessionId || "").toLowerCase()
  for (const summary of codexResults) {
    if (!summary?.sessionId) continue
    if (!wanted
        || summary.sessionId.toLowerCase() === wanted
        || (summary.pageIds || []).some((id) => String(id).toLowerCase() === wanted)) {
      results.push(summary)
    }
  }
  for (const item of claudeItems) {
    const summary = item.summary
    if (summary?.sessionId && (!sessionId || summary.sessionId === sessionId)) results.push(summary)
  }
  return results
}

function loadAliasStateForCodexHome(codexHome) {
  const candidates = [
    join(dirname(resolve(codexHome)), "runtime-state", "sessions.json"),
    join(defaultStateDir(), "sessions.json"),
  ]
  for (const file of [...new Set(candidates)]) {
    if (!existsSync(file)) continue
    try {
      return JSON.parse(readFileSync(file, "utf8"))
    } catch {}
  }
  return null
}

function assistantTurnsByAliasNode(rows, state, sessionId, fallbackAssistantTurns) {
  const matches = state ? resolveAliasRow(state, sessionId) : []
  const aliasRow = matches
    .slice()
    .sort((left, right) => Number(right?.row?.lastSeen || 0) - Number(left?.row?.lastSeen || 0))[0] || null
  const nodes = Array.isArray(aliasRow?.row?.nodes)
    ? aliasRow.row.nodes.slice().sort((left, right) => Number(left?.index || 0) - Number(right?.index || 0))
    : []
  if (!nodes.length) {
    return { maxAssistantTurnsPerNode: fallbackAssistantTurns, assistantTurnsByNode: [] }
  }
  const boundaries = computeNodeSplits(rows, nodes)
  const assistantTurnsByNode = nodes.map((node, index) => {
    const metrics = segmentMetrics(rows.slice(boundaries[index], boundaries[index + 1]))
    return {
      index: Number.isFinite(Number(node?.index)) ? Number(node.index) : index,
      assistantTurns: metrics.assistantTurns,
      syntheticContinuation: Boolean(metrics.syntheticContinuation),
    }
  })
  return {
    maxAssistantTurnsPerNode: Math.max(0, ...assistantTurnsByNode.map((node) => node.assistantTurns)),
    assistantTurnsByNode,
  }
}

export function inspectCodexSessionStatus({ codexHome = "", sessionId = "", cwd = "" } = {}) {
  if (!codexHome) return null
  let targetId = String(sessionId || "").trim()
  if (!targetId && cwd) targetId = findLatestCodexSessionForCwd(codexHome, cwd)?.sessionId || ""
  if (!targetId) return null

  const summaries = scanRollouts(codexHome, {
    client: "codex",
    sessionId: targetId,
    fresh: true,
  })
  if (!summaries.length) return null
  const targetLower = targetId.toLowerCase()
  const matching = summaries.filter((item) =>
    String(item.sessionId || "").toLowerCase() === targetLower
    || (item.pageIds || []).some((id) => String(id).toLowerCase() === targetLower)
  )
  const userMatching = matching.filter((item) => !item.threadSource || item.threadSource === "user")
  const summary = userMatching[0] || matching[0] || summaries[0]
  const files = Array.isArray(summary.files) && summary.files.length
    ? summary.files
    : [summary.file].filter(Boolean)
  const inspected = files.map((file) => inspectCodexSessionFile(file))
  const rows = inspected.flatMap((hit) => hit.rows)
  const metrics = inspectSessionRows(rows)
  const aliasState = loadAliasStateForCodexHome(codexHome)
  const nodeMetrics = assistantTurnsByAliasNode(
    rows,
    aliasState,
    summary.sessionId || targetId,
    metrics.assistantTurns,
  )
  return {
    ...metrics,
    ...nodeMetrics,
    rows,
    file: summary.file || files.at(-1) || null,
    files,
    ambiguousRollouts: (userMatching.length || matching.length) > 1,
    sessionId: summary.sessionId || targetId,
    pageCount: summary.pageCount || files.length,
    historyMode: summary.historyMode || "",
    historyBase: summary.historyBase || "",
    threadSource: summary.threadSource || "user",
    badLines: inspected.reduce((sum, hit) => sum + (hit.badLines || 0), 0),
    forkedFrom: summary.forkedFrom || "",
    models: summary.models || [],
    startedAt: summary.startedAt || "",
    lastActivityAt: summary.lastActivityAt || "",
    taskOpen: Boolean(summary.taskOpen),
    realUserTurns: metrics.userTurns,
    finishedAt: metrics.segments.at(-1)?.finishedAt || metrics.lastEventAt || summary.lastAssistantAt || null,
  }
}

function lowerBound(values, target, valueOf = (value) => value) {
  let low = 0
  let high = values.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (valueOf(values[mid]) < target) low = mid + 1
    else high = mid
  }
  return low
}

function upperBound(values, target, valueOf = (value) => value) {
  let low = 0
  let high = values.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (valueOf(values[mid]) <= target) low = mid + 1
    else high = mid
  }
  return low
}

function buildRolloutTimeline(summary, { completed = false } = {}) {
  const events = Array.isArray(summary?.events) ? summary.events : []
  const timelineEntries = []
  const assistantEvents = events.filter((event) => event?.role === "assistant")
  const usageTimes = (Array.isArray(summary?.usageTimes) ? summary.usageTimes : [])
    .map((time) => Number(time))
    .filter(Number.isFinite)
    .sort((left, right) => left - right)
  const useUsageTimes = completed && usageTimes.length > 0 && usageTimes.length === assistantEvents.length
  let baseUsers = 0
  let baseAssistants = 0
  for (const event of events) {
    if (!event || (event.role !== "user" && event.role !== "assistant")) continue
    const time = Number(event.time)
    if (!Number.isFinite(time)) {
      if (event.role === "user") baseUsers++
      else if (!useUsageTimes) baseAssistants++
      continue
    }
    if (event.role === "assistant" && useUsageTimes) continue
    timelineEntries.push({
      time,
      realUser: event.role === "user" ? 1 : 0,
      rawUser: 0,
      assistant: event.role === "assistant" ? 1 : 0,
    })
  }
  if (useUsageTimes) {
    for (const time of usageTimes) {
      timelineEntries.push({ time, realUser: 0, rawUser: 0, assistant: 1 })
    }
  }
  let baseRawUsers = baseUsers
  if (Array.isArray(summary?.rawUserEvents)) {
    baseRawUsers = 0
    for (const rawTime of summary.rawUserEvents) {
      const time = Number(rawTime)
      if (!Number.isFinite(time)) {
        baseRawUsers++
        continue
      }
      timelineEntries.push({ time, realUser: 0, rawUser: 1, assistant: 0 })
    }
  } else {
    for (const event of events) {
      if (!event || event.role !== "user") continue
      const time = Number(event.time)
      if (!Number.isFinite(time)) continue
      timelineEntries.push({ time, realUser: 0, rawUser: 1, assistant: 0 })
    }
  }
  timelineEntries.sort((left, right) => left.time - right.time)
  const times = [-Infinity]
  const users = [baseUsers]
  const rawUsers = [baseRawUsers]
  const assistants = [baseAssistants]
  const lastAssistants = [0]
  const lastUsers = [0]
  let userTurns = baseUsers
  let rawUserTurns = baseRawUsers
  let assistantTurns = baseAssistants
  let lastAssistantMs = 0
  let lastUserMs = 0
  let index = 0
  while (index < timelineEntries.length) {
    const time = timelineEntries[index].time
    let hasAssistant = false
    let hasUser = false
    while (index < timelineEntries.length && timelineEntries[index].time === time) {
      userTurns += timelineEntries[index].realUser
      rawUserTurns += timelineEntries[index].rawUser
      assistantTurns += timelineEntries[index].assistant
      if (timelineEntries[index].assistant) hasAssistant = true
      if (timelineEntries[index].realUser || timelineEntries[index].rawUser) hasUser = true
      index++
    }
    if (hasAssistant && time > lastAssistantMs) lastAssistantMs = time
    if (hasUser && time > lastUserMs) lastUserMs = time
    times.push(time)
    users.push(userTurns)
    rawUsers.push(rawUserTurns)
    assistants.push(assistantTurns)
    lastAssistants.push(lastAssistantMs)
    lastUsers.push(lastUserMs)
  }
  return {
    times,
    users,
    rawUsers,
    assistants,
    lastAssistants,
    lastUsers,
    totalUsers: userTurns,
    totalRawUsers: rawUserTurns,
  }
}

function snapshotFromTimeline(timeline, cutoffMs) {
  const cutoff = Number(cutoffMs)
  let index
  if (Number.isNaN(cutoff) || cutoff === Infinity) index = timeline.times.length - 1
  else index = Math.max(0, upperBound(timeline.times, cutoff) - 1)
  const userTurns = timeline.users[index]
  return {
    userTurns,
    rawUserTurns: timeline.rawUsers[index],
    assistantTurns: timeline.assistants[index],
    lastAssistantMs: timeline.lastAssistants[index],
    lastUserMs: timeline.lastUsers[index],
    afterUser: timeline.totalUsers - userTurns,
  }
}

function createMatchIndex(rollouts) {
  const eligible = []
  const completionEntries = []
  const usageEntries = []
  for (const summary of rollouts || []) {
    const views = Array.isArray(summary?.matchPages) && summary.matchPages.length
      ? summary.matchPages
      : [summary]
    const eligibleViews = views.filter((view) => view === summary
      ? isAutoMatchCandidate(summary)
      : isAutoMatchCandidate(view))
    if (!eligibleViews.length) continue
    eligible.push(summary)
    for (const view of eligibleViews) {
      for (const completion of view.taskCompletes || []) {
        const time = Number(completion?.time)
        if (!Number.isFinite(time)) continue
        completionEntries.push({
          time,
          summary,
          view,
          completion,
          order: completionEntries.length,
        })
      }
      for (const value of view.usageTimes || []) {
        const time = Number(value)
        if (!Number.isFinite(time)) continue
        usageEntries.push({
          time,
          summary,
          view,
          order: usageEntries.length,
        })
      }
    }
  }
  completionEntries.sort((left, right) => left.time - right.time || left.order - right.order)
  usageEntries.sort((left, right) => left.time - right.time || left.order - right.order)
  return {
    eligible,
    completionEntries,
    usageEntries,
    timelines: new Map(),
    completedTimelines: new Map(),
    fallbackBuckets: null,
    completedFallbackBuckets: null,
  }
}

function getRolloutTimeline(index, summary, completed = false) {
  const cache = completed ? index.completedTimelines : index.timelines
  let timeline = cache.get(summary)
  if (!timeline) {
    timeline = buildRolloutTimeline(summary, { completed })
    cache.set(summary, timeline)
  }
  return timeline
}

function snapshotAt(index, summary, cutoffMs, completed = false) {
  return snapshotFromTimeline(getRolloutTimeline(index, summary, completed), cutoffMs)
}

function getFallbackBuckets(index, completed = false) {
  if (completed && index.completedFallbackBuckets) return index.completedFallbackBuckets
  if (!completed && index.fallbackBuckets) return index.fallbackBuckets
  const buckets = new Map()
  for (let order = 0; order < index.eligible.length; order++) {
    const summary = index.eligible[order]
    const views = Array.isArray(summary.matchPages) && summary.matchPages.length
      ? summary.matchPages.filter((view) => isAutoMatchCandidate(view))
      : [summary]
    for (const view of views) {
      const timeline = getRolloutTimeline(index, view, completed)
      for (let stateIndex = 1; stateIndex < timeline.times.length; stateIndex++) {
        const lastAssistantMs = timeline.lastAssistants[stateIndex]
        const lastUserMs = timeline.lastUsers[stateIndex]
        if (!lastAssistantMs && !(completed && lastUserMs)) continue
        const previousIndex = stateIndex - 1
        const assistantsChanged = timeline.assistants[stateIndex] !== timeline.assistants[previousIndex]
        const usersChanged = timeline.users[stateIndex] !== timeline.users[previousIndex] || assistantsChanged
        const rawUsersChanged = timeline.rawUsers[stateIndex] !== timeline.rawUsers[previousIndex] || assistantsChanged
        const push = (userTurns) => {
          const key = `${userTurns}|${timeline.assistants[stateIndex]}`
          let bucket = buckets.get(key)
          if (!bucket) {
            bucket = []
            buckets.set(key, bucket)
          }
          bucket.push({
            summary,
            view,
            lastAssistantMs,
            lastUserMs,
            validUntil: timeline.times[stateIndex + 1] ?? Infinity,
            order,
          })
        }
        if (usersChanged) push(timeline.users[stateIndex])
        if (timeline.rawUsers[stateIndex] !== timeline.users[stateIndex] && rawUsersChanged) push(timeline.rawUsers[stateIndex])
      }
    }
  }
  for (const bucket of buckets.values()) {
    bucket.sort((left, right) => left.lastAssistantMs - right.lastAssistantMs || left.order - right.order)
  }
  if (completed) index.completedFallbackBuckets = buckets
  else index.fallbackBuckets = buckets
  return buckets
}

function completionMatchesFor(index, recordedMs, toleranceMs = DEFAULT_COMPLETION_TOLERANCE_MS) {
  const entries = index.completionEntries
  const start = lowerBound(entries, recordedMs - toleranceMs, (entry) => entry.time)
  const end = recordedMs + toleranceMs
  const found = []
  for (let i = start; i < entries.length && entries[i].time <= end; i++) {
    found.push({
      order: entries[i].order,
      match: {
        summary: entries[i].summary,
        view: entries[i].view,
        completion: entries[i].completion,
        deltaMs: Math.abs(entries[i].time - recordedMs),
      },
    })
  }
  found.sort((left, right) => left.order - right.order)
  return found.map((entry) => entry.match)
}

function usageMatchesFor(index, recordedMs, toleranceMs = DEFAULT_USAGE_TOLERANCE_MS) {
  const entries = index.usageEntries || []
  const start = lowerBound(entries, recordedMs - toleranceMs, (entry) => entry.time)
  const end = recordedMs + toleranceMs
  const found = []
  for (let i = start; i < entries.length && entries[i].time <= end; i++) {
    found.push({
      order: entries[i].order,
      match: {
        summary: entries[i].summary,
        view: entries[i].view,
        deltaMs: Math.abs(entries[i].time - recordedMs),
      },
    })
  }
  found.sort((left, right) => left.order - right.order)
  return found.map((entry) => entry.match)
}

function uniqueTimestampMatch(index, matches, recordedMs, matchType, targetUsers, targetAssistants) {
  if (!matches.length) return { status: "missing", candidates: [] }
  const bySummary = new Map()
  for (const match of matches) {
    const previous = bySummary.get(match.summary)
    if (!previous || match.deltaMs < previous.deltaMs
        || (match.deltaMs === previous.deltaMs && match.view === match.summary)) {
      bySummary.set(match.summary, match)
    }
  }
  if (bySummary.size !== 1) return { status: "ambiguous", candidates: matches }
  const match = bySummary.values().next().value
  const events = Array.isArray(match.summary?.events) ? match.summary.events : []
  const totalUsers = Math.max(
    Number(match.summary?.realUserTurns) || 0,
    Number(match.summary?.meaningfulUserTurns) || 0,
    events.filter((event) => event?.role === "user").length,
    (match.summary?.rawUserEvents || []).length,
  )
  const totalAssistants = Math.max(
    Number(match.summary?.assistantTurns) || 0,
    events.filter((event) => event?.role === "assistant").length,
  )
  if ((Number.isInteger(targetUsers) && targetUsers > totalUsers)
      || (Number.isInteger(targetAssistants) && targetAssistants > totalAssistants)) {
    return { status: "unmatched", candidates: matches }
  }
  const timeline = getRolloutTimeline(index, match.view)
  const snapshot = snapshotFromTimeline(timeline, recordedMs)
  const status = hasLaterCompletedUser(match.summary, recordedMs, timeline) ? "already_remediated" : "matched"
  return {
    status,
    summary: match.summary,
    view: match.view,
    snapshot,
    matchType,
    deltaMs: match.deltaMs,
    candidates: matches,
  }
}

function qualityTurns(summary, anyModel = false) {
  const users = summary.meaningfulUserTurns ?? summary.events.filter(event => event.role === "user").length
  const assistants = summary.assistantTurns ?? summary.events.filter(event => event.role === "assistant").length
  return {
    users: anyModel ? users : summary.pirtenMeaningfulUserTurns ?? users,
    assistants: anyModel ? assistants : summary.pirtenAssistantTurns ?? assistants,
  }
}

function meetsQualityThreshold({ users, assistants }) {
  return users >= 2 && assistants >= SHORT_TRAJECTORY_THRESHOLD && assistants <= MAX_ASSISTANT_TURNS
}

export function warmupTurnsNeeded(summary) {
  const turns = qualityTurns(summary, true)
  return Math.max(0, SHORT_TRAJECTORY_THRESHOLD - turns.assistants, 1 - turns.users)
}

function recordQualityTurns(record) {
  if (!record) return null
  const users = Number(record.user_turns)
  const assistants = Number(record.assistant_turns)
  return Number.isInteger(users) && Number.isInteger(assistants)
    ? { users, assistants }
    : null
}

function repairFinalTurns(plan, before, after, opts) {
  const localTurns = qualityTurns(before, opts.anyModel)
  const anyTurns = qualityTurns(before, true)
  const recordTurns = recordQualityTurns(plan.record)
  const aggregated = Number(before?.pageCount) > 1
  const recordBaseline = Boolean(recordTurns && (aggregated || localTurns.assistants > MAX_ASSISTANT_TURNS))
  const baseline = recordBaseline ? recordTurns : localTurns
  const added = after.events.slice(before.events.length)
  const addedUsers = added.filter((event) => event.role === "user").length
  const addedAssistants = added.filter((event) => event.role === "assistant").length
  const users = baseline.users + addedUsers
  const assistants = baseline.assistants + addedAssistants
  if (!plan.warmup?.beforeFinal) return { baseline, users, assistants }
  if (recordBaseline) {
    const warmupAssistants = Math.max(0, plan.warmup.beforeFinal.assistants - anyTurns.assistants)
    return { baseline, users, assistants: baseline.assistants + warmupAssistants }
  }
  return {
    baseline: anyTurns,
    users: qualityTurns(after, true).users,
    assistants: plan.warmup.beforeFinal.assistants,
  }
}

function hasLaterCompletedUser(summary, recordedMs, timeline) {
  if (summary.taskOpen || !meetsQualityThreshold(qualityTurns(summary))) return false
  const completion = summary.taskCompletes?.at(-1)?.time
  if (!(completion > recordedMs)) return false
  for (let i = upperBound(timeline.times, recordedMs); i < timeline.times.length && timeline.times[i] <= completion; i++) {
    if (timeline.users[i] > timeline.users[i - 1] && timeline.lastAssistants.at(-1) >= timeline.times[i]
        && timeline.lastAssistants.at(-1) <= completion) return true
  }
  return false
}

function matchesUserTurns(snapshot, expected) {
  return snapshot.userTurns === expected || snapshot.rawUserTurns === expected
}

function matchesMeaningfulUserTurns(summary, expected) {
  return Number.isInteger(summary?.meaningfulUserTurns) && summary.meaningfulUserTurns === expected
}

function summaryMatchesSessionId(summary, sessionId) {
  if (!sessionId) return true
  const wanted = String(sessionId).toLowerCase()
  if (String(summary?.sessionId || "").toLowerCase() === wanted) return true
  return (summary?.pageIds || []).some((id) => String(id).toLowerCase() === wanted)
}

function resolveCompletionCandidates(index, matches, recordedMs, targetUsers, targetAssistants) {
  const resolved = matches.map((match) => {
    const view = match.view || match.summary
    const timeline = getRolloutTimeline(index, view)
    return { match, timeline, snapshot: snapshotFromTimeline(timeline, recordedMs) }
  })
  let chosen = resolved.filter((item) =>
    matchesUserTurns(item.snapshot, targetUsers)
    || matchesMeaningfulUserTurns(item.match.view || item.match.summary, targetUsers)
    || matchesMeaningfulUserTurns(item.match.summary, targetUsers))
  if (chosen.length > 1) {
    const assistantMatches = chosen.filter((item) => item.snapshot.assistantTurns === targetAssistants)
    if (assistantMatches.length === 1) chosen = assistantMatches
  }
  return chosen
}

function findFallbackMatches(index, record, recordedMs, targetUsers, targetAssistants, toleranceMs, completed = false) {
  const bucket = getFallbackBuckets(index, completed).get(`${targetUsers}|${targetAssistants}`)
  if (!bucket?.length) return []
  const zeroAssistantPending = completed && record.verdict === "pending" && targetAssistants === 0
  const candidates = []
  if (zeroAssistantPending) {
    for (const entry of bucket) {
      if (entry.validUntil <= recordedMs || !entry.lastUserMs) continue
      if (Math.abs(entry.lastUserMs - recordedMs) <= toleranceMs) candidates.push(entry)
    }
  } else {
    const start = lowerBound(bucket, recordedMs - toleranceMs, (entry) => entry.lastAssistantMs)
    const end = upperBound(bucket, recordedMs, (entry) => entry.lastAssistantMs)
    for (let i = start; i < end; i++) {
      if (bucket[i].validUntil > recordedMs) candidates.push(bucket[i])
    }
  }
  candidates.sort((left, right) => left.order - right.order)
  const matches = []
  for (const entry of candidates) {
    // Quality is recorded shortly after the session stops. Compare the
    // recorded turn counts against that historical snapshot. Pending records
    // are timestamped while the task may still be active; their assistant
    // count comes from completed responses, and a 0-assistant snapshot is
    // anchored by recent user activity instead.
    const view = entry.view || entry.summary
    const snapshot = snapshotAt(index, view, recordedMs, completed)
    if (!matchesUserTurns(snapshot, targetUsers)
        && !matchesMeaningfulUserTurns(view, targetUsers)
        && !matchesMeaningfulUserTurns(entry.summary, targetUsers)) continue
    if (snapshot.assistantTurns !== targetAssistants) continue
    const anchorMs = zeroAssistantPending ? snapshot.lastUserMs : snapshot.lastAssistantMs
    if (!anchorMs) continue
    const delta = Math.abs(anchorMs - recordedMs)
    if (delta > toleranceMs) continue
    matches.push({ summary: entry.summary, view, snapshot, deltaMs: delta })
  }
  return matches.sort((left, right) => left.deltaMs - right.deltaMs)
}

function matchRecordWithIndex(record, index, {
  toleranceMs = DEFAULT_MATCH_TOLERANCE_MS,
  exactOnly = false,
  ownerKey,
  accountKey,
} = {}) {
  const restrict = (matches) => {
    if (record.session_id) matches = matches.filter(item => summaryMatchesSessionId(item.summary, record.session_id))
    if (!accountKey || !ownerKey || matches.length < 2) return matches
    return matches.filter(item => ownerKey(item.summary.sessionId) === accountKey)
  }
  const recordedMs = Date.parse(record.recorded_at || "")
  if (!Number.isFinite(recordedMs)) return { status: "unmatched", candidates: [] }
  const targetUsers = Number(record.user_turns)
  const targetAssistants = Number(record.assistant_turns)
  // The quality recorder stamps `recorded_at` from the same completion event
  // as `task_complete`, so exact completion times are the strongest identity
  // signal available without a session ID.
  const exactMatches = restrict(completionMatchesFor(index, recordedMs))
  const exactChosen = exactMatches.length
    ? resolveCompletionCandidates(index, exactMatches, recordedMs, targetUsers, targetAssistants)
    : []
  if (exactChosen.length === 1) {
    const { match, timeline, snapshot } = exactChosen[0]
    const status = hasLaterCompletedUser(match.summary, recordedMs, timeline) ? "already_remediated" : "matched"
    return {
      status,
      summary: match.summary,
      view: match.view,
      snapshot,
      matchType: "task_complete",
      deltaMs: match.deltaMs,
      candidates: exactMatches,
    }
  }
  if (exactChosen.length > 1) return { status: "ambiguous", candidates: exactMatches }
  const nearMatches = exactOnly
    ? []
    : restrict(completionMatchesFor(index, recordedMs, DEFAULT_NEAR_COMPLETION_TOLERANCE_MS)
        .filter((match) => match.deltaMs > DEFAULT_COMPLETION_TOLERANCE_MS))
  if (nearMatches.length) {
    const chosen = resolveCompletionCandidates(index, nearMatches, recordedMs, targetUsers, targetAssistants)
    if (chosen.length === 1) {
      const { match, timeline, snapshot } = chosen[0]
      const status = hasLaterCompletedUser(match.summary, recordedMs, timeline) ? "already_remediated" : "matched"
      return {
        status,
        summary: match.summary,
        view: match.view,
        snapshot,
        matchType: "task_complete",
        deltaMs: match.deltaMs,
        candidates: nearMatches,
      }
    }
    if (chosen.length > 1) return { status: "ambiguous", candidates: nearMatches }
  }
  const completionMatches = [...exactMatches, ...nearMatches]
  if (completionMatches.length) {
    const unique = uniqueTimestampMatch(
      index, completionMatches, recordedMs, "task_complete", targetUsers, targetAssistants,
    )
    if (unique.status !== "missing") return unique
  }
  if (exactOnly) return { status: "unmatched", candidates: exactMatches }
  if (record.verdict !== "pending" && targetAssistants > 0) {
    const usageMatches = restrict(usageMatchesFor(index, recordedMs))
    if (usageMatches.length) {
      const unique = uniqueTimestampMatch(
        index, usageMatches, recordedMs, "usage_event", targetUsers, targetAssistants,
      )
      if (unique.status !== "missing") return unique
    }
  }
  if (!Number.isInteger(targetUsers) || !Number.isInteger(targetAssistants)) {
    return { status: "unmatched", candidates: [] }
  }
  let matches = restrict(findFallbackMatches(index, record, recordedMs, targetUsers, targetAssistants, toleranceMs))
  let matchType = "window_fallback"
  if (!matches.length && record.verdict === "pending") {
    matches = restrict(findFallbackMatches(index, record, recordedMs, targetUsers, targetAssistants, toleranceMs, true))
    if (matches.length) matchType = "pending_snapshot"
  }
  if (matches.length === 0) return { status: "unmatched", candidates: [] }
  if (matches.length > 1) return { status: "ambiguous", candidates: matches }
  const { summary, snapshot, deltaMs } = matches[0]
  const timeline = getRolloutTimeline(index, summary)
  const status = hasLaterCompletedUser(summary, recordedMs, timeline) ? "already_remediated" : "matched"
  return { status, summary, view: matches[0].view, snapshot, matchType, deltaMs, candidates: matches }
}

export function matchRecordToRollouts(record, rollouts, opts = {}) {
  return matchRecordWithIndex(record, createMatchIndex(rollouts), opts)
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
  renameSync(tmp, path)
}

export function loadState(path) {
  let text
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if (error?.code === "ENOENT") return { version: STATE_VERSION, records: {} }
    throw new Error(`cannot read state file ${path}: ${error?.message || error}`)
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error(`state file is not valid JSON: ${path}`)
  }
  if (!object(raw) || raw.version !== STATE_VERSION || !object(raw.records) || !Object.values(raw.records).every(object)) {
    throw new Error(`state file has an unsupported format: ${path}`)
  }
  return raw
}

export function saveState(path, state) {
  writeJsonAtomic(path, state)
}

function defaultStatePath(env) {
  return join(defaultStateDir(env), "quality-repair-state.json")
}

function acquireLock(path) {
  const lock = `${path}.lock`
  const owner = {
    pid: process.pid,
    token: randomUUID(),
    started_at: new Date().toISOString(),
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      writeFileSync(lock, JSON.stringify(owner), { flag: "wx", mode: 0o600 })
      return () => {
        try {
          const current = JSON.parse(readFileSync(lock, "utf8"))
          if (current?.token === owner.token) unlinkSync(lock)
        } catch {}
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      let text = ""
      let mtimeMs = Date.now()
      try {
        text = readFileSync(lock, "utf8").trim()
        mtimeMs = lstatSync(lock).mtimeMs
      } catch (readErr) {
        if (readErr?.code === "ENOENT") continue
        throw readErr
      }
      let existing = null
      try { existing = JSON.parse(text) } catch {
        const pid = Number(text)
        if (Number.isInteger(pid) && pid > 0) existing = { pid }
      }
      const alive = existing?.pid ? processAlive(existing.pid) : false
      const malformedOld = !existing && Date.now() - mtimeMs > 24 * 60 * 60_000
      if ((existing && !alive) || malformedOld) {
        try { unlinkSync(lock) } catch {}
        continue
      }
      throw new Error(`state lock exists: ${lock} (pid=${existing?.pid ?? "unknown"}; another run is active)`)
    }
  }
  throw new Error(`failed to acquire state lock after retries: ${lock}`)
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

export function resolveModel({ provider = "", model = "" }) {
  return resolvePirtenModelParts({ provider, model, field: "--model" }).ref
}

export function buildResumeArgs({ provider, model, effort, prompt, sessionId, standalone = false }) {
  const resolved = resolveModel({ provider, model })
  return [
    "exec", "resume",
    "-m", standalone ? standaloneCodexModel(resolved) : resolved,
    "--effort", effort,
    "-c", 'approval_policy="never"',
    "--skip-git-repo-check",
    sessionId,
    prompt,
  ]
}

export function buildWarmupResumeArgs({ model, effort = "", prompt, sessionId }) {
  const ref = String(model || "").trim()
  if (!ref) throw new Error("warm-up model must not be empty")
  return [
    "exec", "resume",
    "-m", ref,
    ...(effort ? ["--effort", effort] : []),
    "-c", 'approval_policy="never"',
    "--skip-git-repo-check",
    sessionId,
    prompt,
  ]
}

export function buildClaudeResumeArgs({ provider, model, effort, prompt, sessionId }) {
  return [
    "-p",
    "--resume", sessionId,
    "--model", resolveModel({ provider, model }),
    "--effort", effort,
    "--permission-mode", "plan",
    prompt,
  ]
}

export function estimateInputTokens(file) {
  try {
    return Math.ceil(lstatSync(file).size / 4)
  } catch {
    return Infinity
  }
}

function repairEvent(plan, outcome, detail = "") {
  const { record, summary } = plan
  return {
    recorded_at: record.recorded_at,
    judged_at: record.judged_at,
    reason_code: record.reason_code,
    user_turns: record.user_turns,
    assistant_turns: record.assistant_turns,
    session_id: summary.sessionId,
    client: summary.client || "codex",
    account_key: plan.accountKey || undefined,
    account_source: record.account_source || plan.accountSource || undefined,
    node_alias: plan.node?.alias || undefined,
    node_index: Number.isSafeInteger(plan.node?.index) ? plan.node.index : undefined,
    repair_mode: plan.repairMode || undefined,
    rewind_at: plan.rewind?.at || undefined,
    rewind_task_complete_at: plan.rewind?.taskCompleteAt || undefined,
    warmup_rounds: plan.warmup?.rounds || undefined,
    final_history_user_turns: plan.warmup?.beforeFinal?.users ?? undefined,
    final_history_assistant_turns: plan.warmup?.beforeFinal?.assistants ?? undefined,
    outcome,
    detail: String(detail || "").slice(0, 240),
    updated_at: new Date().toISOString(),
  }
}

function repairAccountRecords(records, source, profile, authTokenFile) {
  const boundFile = profile && authTokenFile ? "file:" + authTokenFile : null
  return records.map(record => {
    const actual = record.account_source || source
    const account = boundFile && actual === boundFile ? profile : actual
    return !account || account === record.account_source ? record : { ...record, account_source: account }
  })
}

function reconcileRepairs(state, records, accountSource = "", accountKey = "") {
  const scope = normalizeProfileName(accountSource)
  const matches = new Map()
  const claimed = new Set(Object.values(state.records).filter(entry => entry.outcome === "confirmed").map(entry => entry.remote_key))
  for (const [key, entry] of Object.entries(state.records)) {
    if (entry.outcome !== "applied" || !entry.finished_at) continue
    if (accountKey && entry.account_key && entry.account_key !== accountKey) continue
    const source = normalizeProfileName(entry.account_source)
    const candidates = records.filter(row => {
      if (row.session_id && row.session_id !== entry.session_id) return false
      const remoteSource = normalizeProfileName(row.account_source || accountSource)
      if (scope && remoteSource !== scope) return false
      if (source && remoteSource) return source === remoteSource
      return row.session_id === entry.session_id
    })
    const { record } = matchRemoteQualityRecord(candidates, {
      finishedAt: entry.finished_at,
      userTurns: entry.final_user_turns,
      assistantTurns: entry.final_assistant_turns,
    })
    if (record?.verdict !== "pass" || record.retracted || Number(record.user_turns) !== entry.final_user_turns
        || Number(record.assistant_turns) !== entry.final_assistant_turns) continue
    const remoteKey = qualityRecordKey({ ...record, account_source: record.account_source || accountSource })
    if (claimed.has(remoteKey)) continue
    // A remote result must also identify just one locally completed repair.
    matches.set(remoteKey, matches.has(remoteKey) ? null : { key, entry, record, remoteKey })
  }
  const confirmed = []
  for (const match of matches.values()) {
    if (!match) continue
    const { key, entry, record } = match
    entry.outcome = "confirmed"
    entry.confirmed_at = record.recorded_at
    entry.remote_key = match.remoteKey
    entry.updated_at = new Date().toISOString()
    confirmed.push({ key, status: "confirmed", client: entry.client, sessionId: entry.session_id, accountKey: entry.account_key })
  }
  return confirmed
}

export function confirmPriorRepairs(env, records, accountSource, account) {
  const path = defaultStatePath(env)
  if (!records?.length || !existsSync(path)) return []
  const release = acquireLock(path)
  try {
    const state = loadState(path)
    const rows = repairAccountRecords(records, accountSource, account.profile, account.authTokenFile)
    const confirmed = reconcileRepairs(state, rows, account.profile || accountSource, account.id)
    if (confirmed.length) saveState(path, state)
    return confirmed
  } finally {
    release()
  }
}

export function planRepairs(records, rollouts, opts) {
  return matchSelectedRecords(selectRepairRecords(records, opts), rollouts, opts, records)
}

function matchSelectedRecords(selected, rollouts, opts, records) {
  if (!selected.length) return []
  const cutoffMs = opts.rewindAt ? Date.parse(opts.rewindAt) : Number.NaN
  const candidates = Number.isFinite(cutoffMs)
    ? (rollouts || []).flatMap((summary) => {
        if ((summary.client || "codex") !== "codex") return []
        const rewound = rewindRolloutLineage(summary, cutoffMs)
        if (!rewound) return []
        return [{
          ...rewound.summary,
          rewind: {
            at: new Date(cutoffMs).toISOString(),
            taskCompleteAt: rewound.taskCompleteAt,
            sourceFile: rewound.sourceFile,
            bytes: rewound.bytes,
          },
        }]
      })
    : rollouts
  const index = createMatchIndex(candidates)
  const accountFor = record => accountKeyForRecord(record, opts.accountProfiles) || opts.accountKey
  const revoked = new Set()
  const identity = (record, summary) => `${normalizeProfileName(record.account_source)}|${sessionIdentity(summary.client, summary.sessionId)}`
  // An exact withdrawal owns its completion even when the active record has no local file.
  for (const record of records) {
    if (!record.retracted) continue
    const { summary } = matchRecordWithIndex(record, index, {
      exactOnly: true, accountKey: accountFor(record), ownerKey: opts.ownerKey,
    })
    if (summary) revoked.add(identity(record, summary))
  }
  const plans = selected.map(record => {
    const accountKey = accountFor(record)
    const match = matchRecordWithIndex(record, index, {
      toleranceMs: opts.matchToleranceMs,
      exactOnly: opts.exactOnly,
      accountKey,
      ownerKey: opts.ownerKey,
    })
    if (match.summary && ((!record.session_id && revoked.has(identity(record, match.summary)))
        || (opts.session && accountKey && opts.ownerKey && opts.ownerKey(match.summary.sessionId) !== accountKey))) {
      return { record, status: "unmatched", summary: null, candidates: [] }
    }
    const plan = { record, summary: null, ...match }
    if (plan.summary?.rewind) plan.rewind = plan.summary.rewind
    return plan
  })
  if (!opts.session) return plans
  const matched = plans.filter(plan => summaryMatchesSessionId(plan.summary, opts.session))
  if (matched.length > 1) throw new Error(`--session matches ${matched.length} quality records; pass --recorded-at <ISO>`)
  if (matched.length) return matched
  return [{
    record: selected[0],
    status: "unmatched",
    candidates: [],
    summary: null,
    ...(opts.rewindAt ? { rewindError: `no unique rollout match at or before ${opts.rewindAt}` } : {}),
  }]
}

export function planLocalScans(rollouts, opts = {}, nowMs = Date.now()) {
  const anyModel = Boolean(opts.anyModel)
  const minAssistants = opts.minAssistants ?? DEFAULT_SCAN_MIN_ASSISTANTS
  const maxAssistants = Math.min(opts.maxAssistants || Infinity, MAX_ASSISTANT_TURNS - 1)
  const minUsers = opts.minUsers > 0 ? opts.minUsers : 1
  const explicitMaxUsers = opts.maxUsers > 0
  const maxUsers = explicitMaxUsers ? opts.maxUsers : (anyModel ? 8 : 1)
  const detectShortTrajectory = !anyModel && !explicitMaxUsers && opts.includeShortTrajectory !== false
  const sinceCutoff = opts.sinceHours > 0 ? nowMs - opts.sinceHours * 60 * 60 * 1000 : 0
  const candidates = (rollouts || []).filter((summary) => {
    if (!isAutoMatchCandidate(summary, { anyModel })) return false
    if (opts.session && !summaryMatchesSessionId(summary, opts.session)) return false
    if (!(summary.taskCompletes?.length > 0)) return false
    const { users: effectiveUsers, assistants: effectiveAssistants } = qualityTurns(summary, anyModel)
    if (effectiveAssistants < minAssistants || effectiveAssistants > maxAssistants) return false
    const matchesUserRange = effectiveUsers >= minUsers && effectiveUsers <= maxUsers
    const matchesMultiUserShort = detectShortTrajectory
      && effectiveUsers >= minUsers
      && effectiveUsers > maxUsers
      && effectiveAssistants < SHORT_TRAJECTORY_THRESHOLD
    if (!matchesUserRange && !matchesMultiUserShort) return false
    if (sinceCutoff > 0) {
      const activityMs = Date.parse(summary.lastActivityAt || summary.lastAssistantAt || "")
      if (!Number.isFinite(activityMs) || activityMs < sinceCutoff) return false
    }
    return true
  })
  candidates.sort((a, b) => String(b.lastActivityAt || "").localeCompare(String(a.lastActivityAt || "")))
  return candidates.map((summary) => {
    const { users: effectiveUsers, assistants } = qualityTurns(summary, anyModel)
    const recordedAt = summary.lastActivityAt || summary.lastAssistantAt || ""
    const reasonCode = anyModel
      ? "local_boost_candidate"
      : effectiveUsers > 1
        ? "local_short_trajectory"
        : "local_few_user_turns"
    return {
      record: {
        recorded_at: recordedAt,
        judged_at: "",
        reason_code: reasonCode,
        client: summary.client,
        user_turns: effectiveUsers,
        assistant_turns: assistants,
        session_id: summary.sessionId,
      },
      status: "matched",
      summary,
      matchType: anyModel ? "local_any_model" : "local_scan",
      deltaMs: 0,
      candidates: [{ summary }],
    }
  })
}

export function planDirectRepair(rollouts, opts = {}) {
  const unmatched = (rewindError = "") => [{
    record: {
      recorded_at: "",
      judged_at: "",
      reason_code: "direct",
      user_turns: 0,
      assistant_turns: 0,
      session_id: opts.session || "",
    },
    status: "unmatched",
    summary: null,
    matchType: "direct",
    deltaMs: 0,
    candidates: [],
    ...(rewindError ? { rewindError } : {}),
  }]
  const original = (rollouts || []).find((item) => summaryMatchesSessionId(item, opts.session))
  if (!original) return unmatched()
  let summary = original
  let rewind = null
  if (opts.rewindAt) {
    if ((original.client || "codex") !== "codex") return unmatched("--rewind-at supports only Codex sessions")
    const cutoffMs = Date.parse(opts.rewindAt)
    const rewound = rewindRolloutLineage(original, cutoffMs)
    if (!rewound) return unmatched(`no task_complete at or before ${opts.rewindAt}`)
    summary = rewound.summary
    rewind = {
      at: new Date(cutoffMs).toISOString(),
      taskCompleteAt: rewound.taskCompleteAt,
      sourceFile: rewound.sourceFile,
      bytes: rewound.bytes,
    }
  }
  const users = summary.meaningfulUserTurns ?? summary.events.filter((event) => event.role === "user").length
  const assistants = summary.assistantTurns ?? summary.events.filter((event) => event.role === "assistant").length
  const plan = {
    record: {
      recorded_at: summary.lastActivityAt || summary.lastAssistantAt || "",
      judged_at: "",
      reason_code: "direct",
      client: summary.client,
      user_turns: users,
      assistant_turns: assistants,
      session_id: summary.sessionId,
    },
    status: "matched",
    summary,
    matchType: "direct",
    deltaMs: 0,
    candidates: [{ summary }],
  }
  if (rewind) plan.rewind = rewind
  return [plan]
}

function preflight(match, opts) {
  const summary = match.summary
  if (!summary) return "no matching rollout"
  const client = summary.client || "codex"
  if (opts.rewindAt && client !== "codex") return "--rewind-at supports only Codex sessions"
  if (hasCargoManifest(summary.cwd)) return "Rust project (Cargo.toml)"
  if (client !== "codex" && client !== "claude") return `client "${client}" is unsupported`
  const turns = qualityTurns(summary, opts.anyModel)
  const recordTurns = recordQualityTurns(match.record)
  const scopeTurns = recordTurns && !opts.scanLocal ? recordTurns : turns
  if (!opts.direct && scopeTurns.assistants >= MAX_ASSISTANT_TURNS) {
    return "session exceeds assistant turn limit"
  }
  if (!opts.direct && !opts.scanLocal
      && (meetsQualityThreshold(turns) || (recordTurns && meetsQualityThreshold(recordTurns)))) {
    return "local session already meets quality thresholds"
  }
  const isShortTrajectory = match.record?.reason_code === "short_trajectory"
    || match.record?.reason_code === "local_short_trajectory"
  if (!opts.direct && !opts.anyModel && !isShortTrajectory && Number(match.record?.user_turns) !== 1) {
    return `one short turn only repairs user_turns=1 (got ${match.record?.user_turns ?? "unknown"})`
  }
  if (match.status === "ambiguous") return `ambiguous match (${match.candidates.length} candidates)`
  if (match.status === "already_remediated") return "already has a completed user follow-up after recorded_at"
  if (summary.taskOpen) {
    let info
    try {
      info = lstatSync(summary.file)
    } catch {
      return "rollout file missing"
    }
    if (!info.isFile() || info.isSymbolicLink()) return "rollout is not a regular file"
    const closedNode = Boolean(match.node && !match.node.current)
    if (!closedNode && Date.now() - info.mtimeMs < STALE_ACTIVE_TASK_MS) return "session still has an active task"
  }
  const nodeScope = nodeScopeMetrics(summary, match.node, match.nodeChain)
  const unmatchedToolCalls = nodeScope ? nodeScope.unmatchedToolCalls : summary.unmatchedToolCalls
  const orphanToolOutputs = nodeScope ? nodeScope.orphanToolOutputs : summary.orphanToolOutputs
  if (unmatchedToolCalls > 0) {
    return `session has ${unmatchedToolCalls} unmatched tool call(s) (Missing tool result risk)`
  }
  if (orphanToolOutputs > 0) {
    return `session has ${orphanToolOutputs} orphan tool output(s)`
  }
  if (summary.blocked) return "session is blocked by cyber policy"
  if (!existsSync(summary.file)) return "rollout file missing"
  const info = lstatSync(summary.file)
  if (!info.isFile() || info.isSymbolicLink()) return "rollout is not a regular file"
  const tokens = summary.lastInputTokens > 0
    ? summary.lastInputTokens
    : Number(match.rewind?.bytes) > 0
      ? Math.ceil(Number(match.rewind.bytes) / 4)
      : estimateInputTokens(summary.file)
  if (tokens > opts.maxInputTokens) return `estimated context ${tokens} exceeds limit ${opts.maxInputTokens}`
  return ""
}

export function buildPrompt(opts, random, match = null) {
  const pool = Array.isArray(opts.prompts) && opts.prompts.length
    ? opts.prompts.map((item) => String(item || "").trim()).filter(Boolean)
    : [String(opts.prompt || "").trim()].filter(Boolean)
  if (!pool.length) throw new Error("prompt must not be empty")
  let index = 0
  if (pool.length > 1) {
    if (typeof random === "function") {
      const value = Number(random())
      const clamped = Number.isFinite(value) ? Math.min(Math.max(value, 0), 0.999999999999) : 0
      index = Math.floor(clamped * pool.length)
    } else {
      index = randomInt(pool.length)
    }
  }
  const prefix = opts.promptPrefix === undefined
    ? DEFAULT_OPTIONS.qualityRepairPromptPrefix
    : opts.promptPrefix
  return formatQualityRepairPrompt(pool[index], prefix)
}

function cliEnvFor(client, opts, match = null) {
  const codexHome = match?.codexHome || opts.sessionsDir
  if (client === "codex" && codexHome) {
    return { ...opts.env, CODEX_HOME: codexHome }
  }
  if (client === "claude" && opts.claudeHome) {
    return { ...opts.env, CLAUDE_CONFIG_DIR: opts.claudeHome }
  }
  return opts.env
}

async function ensureUnarchived(match, opts) {
  if ((match.summary.client || "codex") !== "codex") return ""
  const normalized = String(match.summary.file || "").replace(/\\/g, "/")
  if (!normalized.includes("/archived_sessions/")) return ""
  const result = await spawnCliAsync(opts.codex, ["unarchive", match.summary.sessionId], {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
    env: cliEnvFor("codex", opts, match),
  })
  if (result.error) return String(result.error.message || result.error)
  if (result.status !== 0) return String(result.stderr || result.stdout || `unarchive exit ${result.status}`).trim()
  return ""
}

function tomlKey(value) {
  const text = String(value || "")
  return /^[A-Za-z0-9_-]+$/.test(text) ? text : JSON.stringify(text)
}

function mergeNodeHeader(inner, alias) {
  const entry = `"${NODE_HEADER}" = ${JSON.stringify(alias)}`
  const existing = /["']x-pirten-longrun-node["']\s*=\s*["'][^"']*["']/
  if (existing.test(inner)) return inner.replace(existing, entry)
  const trimmed = inner.trim().replace(/,\s*$/, "")
  return trimmed ? `${trimmed}, ${entry}` : entry
}

export function withCodexNodeHeader(configText, alias) {
  const value = String(alias || "").trim()
  if (!/^[0-9a-f-]{36}$/i.test(value)) throw new Error("node alias must be a UUID")
  const lines = String(configText || "").replace(/\r\n/g, "\n").split("\n")
  while (lines.length && lines.at(-1) === "") lines.pop()
  let provider = "magpie"
  let firstSection = lines.findIndex((line) => /^\s*\[/.test(line))
  if (firstSection < 0) firstSection = lines.length
  for (let index = 0; index < firstSection; index++) {
    const match = /^\s*model_provider\s*=\s*(["'])([^"']+)\1\s*(?:#.*)?$/.exec(lines[index])
    if (match) {
      provider = match[2]
      break
    }
  }
  let sectionStart = -1
  for (let index = 0; index < lines.length; index++) {
    const match = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(lines[index])
    if (!match || !match[1].trim().startsWith("model_providers.")) continue
    const rawName = match[1].trim().slice("model_providers.".length).trim()
    const name = /^(["'])(.*)\1$/.exec(rawName)?.[2] ?? rawName
    if (name === provider) {
      sectionStart = index
      break
    }
  }
  const entry = `"${NODE_HEADER}" = ${JSON.stringify(value)}`
  if (sectionStart < 0) {
    if (lines.length) lines.push("")
    lines.push(`[model_providers.${tomlKey(provider)}]`, `http_headers = { ${entry} }`)
    return `${lines.join("\n")}\n`
  }
  let sectionEnd = lines.length
  for (let index = sectionStart + 1; index < lines.length; index++) {
    if (/^\s*\[/.test(lines[index])) {
      sectionEnd = index
      break
    }
  }
  let headerLine = -1
  for (let index = sectionStart + 1; index < sectionEnd; index++) {
    if (/^\s*http_headers\s*=/.test(lines[index])) {
      headerLine = index
      break
    }
  }
  if (headerLine < 0) {
    lines.splice(sectionStart + 1, 0, `http_headers = { ${entry} }`)
  } else {
    const match = /^\s*http_headers\s*=\s*\{(.*)\}\s*(?:#.*)?$/.exec(lines[headerLine])
    if (!match) throw new Error("cannot merge node header into multi-line http_headers")
    lines[headerLine] = `http_headers = { ${mergeNodeHeader(match[1], value)} }`
  }
  return `${lines.join("\n")}\n`
}

function createRepairSnapshot(plan, opts, raw, sourceFile, lineageFiles = null) {
  const home = mkdtempSync(join(tmpdir(), "quality-repair-snapshot-"))
  try {
    const templateHomes = [...new Set([plan.codexHome, opts.sessionsDir].filter(Boolean))]
    for (const name of SNAPSHOT_TEMPLATE_FILES) {
      const source = templateHomes.map((dir) => join(dir, name)).find((file) => existsSync(file))
      if (source) copyFileSync(source, join(home, name))
    }
    if (plan.standaloneRuntime) {
      let configText = buildMinimalCodexConfigToml({
        gatewayBaseOrigin: plan.standaloneRuntime.url,
        sandboxMode: "workspace-write",
        model: standaloneCodexModel(opts.model),
        providerId: "pirten-longrun",
        includeModelCatalog: false,
        hostWindows: process.platform === "win32",
      })
      if (plan.node?.alias) configText = withCodexNodeHeader(configText, plan.node.alias)
      writeFileSync(join(home, "config.toml"), configText, { encoding: "utf8", mode: 0o600 })
      writeFileSync(
        join(home, "auth.json"),
        JSON.stringify({ OPENAI_API_KEY: plan.standaloneRuntime.clientToken }, null, 2) + "\n",
        { encoding: "utf8", mode: 0o600 },
      )
    } else if (plan.node?.alias) {
      const configFile = join(home, "config.toml")
      if (!existsSync(configFile)) throw new Error("cannot prepare node snapshot without config.toml")
      writeFileSync(configFile, withCodexNodeHeader(readFileSync(configFile, "utf8"), plan.node.alias), "utf8")
    }
    const resolvedSource = resolve(sourceFile)
    const scanHome = resolve(opts.sessionsDir || dirname(resolvedSource))
    const snapshotPath = (file) => {
      const resolved = resolve(file)
      let rel = relative(scanHome, resolved)
      if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes(`..${sep}`)) {
        rel = join("sessions", basename(resolved))
      } else {
        const parts = rel.split(sep)
        const top = parts[0].toLowerCase()
        if (top === "archived_sessions") rel = join("sessions", ...parts.slice(1))
        else if (top !== "sessions") rel = join("sessions", rel)
      }
      return join(home, rel)
    }
    const lineage = Array.isArray(lineageFiles) && lineageFiles.length
      ? [...new Set(lineageFiles.map((file) => resolve(file)))]
      : Array.isArray(plan.summary?.files) && plan.summary.files.length
        ? [...new Set(plan.summary.files.map((file) => resolve(file)))]
        : [resolvedSource]
    if (!lineage.includes(resolvedSource)) lineage.push(resolvedSource)
    const copied = []
    let file = ""
    for (const source of lineage) {
      const target = snapshotPath(source)
      mkdirSync(dirname(target), { recursive: true })
      if (source === resolvedSource) writeFileSync(target, raw)
      else copyFileSync(source, target)
      copied.push(target)
      if (source === resolvedSource) file = target
    }
    return { home, file: file || copied.at(-1), files: copied }
  } catch (error) {
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
    throw error
  }
}

async function executeResume(match, opts, onStderr) {
  const { prompt } = match
  const client = match.summary.client || "codex"
  const cwd = match.summary.cwd && existsSync(match.summary.cwd) ? match.summary.cwd : undefined
  const spawnResume = async (bin, args, runPrompt) => {
    const started = Date.now()
    const result = await spawnCliAsync(bin, args, {
      onStderr,
      encoding: "utf8",
      timeout: opts.timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      cwd,
      env: cliEnvFor(client, opts, match),
    })
    return { result, args, bin, prompt: runPrompt, elapsedMs: Date.now() - started }
  }
  if (client === "claude") {
    const args = buildClaudeResumeArgs({
      provider: opts.provider,
      model: opts.model,
      effort: opts.effort,
      prompt,
      sessionId: match.summary.sessionId,
    })
    return spawnResume(opts.claude, args, prompt)
  }
  if (client !== "codex") throw new Error(`client "${client}" is unsupported`)
  let current = match.summary
  let warmupRounds = 0
  let elapsedMs = 0
  let lastRun = null
  const warmupModel = String(opts.subagentModel || "").trim()
  if (!match.standaloneRuntime) {
    let gap = warmupTurnsNeeded(current)
    while (gap > 0 && warmupRounds < SHORT_TRAJECTORY_THRESHOLD) {
      if (!warmupModel) {
        return {
          result: { status: 1, stderr: "warm-up requires a non-Pirten model (subagentModel is empty)" },
          args: [], bin: opts.codex, prompt, elapsedMs, warmupRounds,
        }
      }
      const warmupPrompt = WARMUP_PROMPTS[warmupRounds % WARMUP_PROMPTS.length]
      const args = buildWarmupResumeArgs({
        model: warmupModel,
        effort: opts.subagentEffort || "low",
        prompt: warmupPrompt,
        sessionId: match.summary.sessionId,
      })
      lastRun = await spawnResume(opts.codex, args, warmupPrompt)
      elapsedMs += lastRun.elapsedMs
      warmupRounds++
      const failed = lastRun.result.error || lastRun.result.status !== 0 || lastRun.result.signal === "SIGTERM"
      if (failed) return { ...lastRun, elapsedMs, warmupRounds }
      const next = currentRollout(match, opts, scanRollouts)
      if (!next || next.sessionId !== match.summary.sessionId) {
        return {
          result: { status: 1, stderr: "cannot reload rollout after warm-up" },
          args, bin: opts.codex, prompt: warmupPrompt, elapsedMs, warmupRounds,
        }
      }
      const nextGap = warmupTurnsNeeded(next)
      if (nextGap >= gap) {
        const turns = qualityTurns(next, true)
        return {
          result: { status: 1, stderr: `warm-up did not advance assistant history (users=${turns.users}, assistants=${turns.assistants})` },
          args, bin: opts.codex, prompt: warmupPrompt, elapsedMs, warmupRounds,
        }
      }
      current = next
      gap = nextGap
    }
    if (gap > 0) {
      return {
        result: { status: 1, stderr: `warm-up did not reach the required history (gap=${gap})` },
        args: lastRun?.args || [], bin: opts.codex, prompt, elapsedMs, warmupRounds,
      }
    }
  } else if (warmupTurnsNeeded(current) > 0) {
    const turns = qualityTurns(current, true)
    return {
      result: { status: 1, stderr: `standalone runtime cannot warm up history (users=${turns.users}, assistants=${turns.assistants})` },
      args: [], bin: opts.codex, prompt, elapsedMs, warmupRounds,
    }
  }
  const beforeFinal = qualityTurns(current, true)
  const args = buildResumeArgs({
    provider: opts.provider,
    model: opts.model,
    effort: opts.effort,
    prompt,
    sessionId: match.summary.sessionId,
    standalone: Boolean(match.standaloneRuntime),
  })
  const finalRun = await spawnResume(opts.codex, args, prompt)
  elapsedMs += finalRun.elapsedMs
  match.warmup = { rounds: warmupRounds, beforeFinal }
  return { ...finalRun, elapsedMs, warmupRounds, warmupBeforeFinal: beforeFinal }
}

function currentRollout(plan, opts, scan) {
  const { client, file, sessionId } = plan.summary
  const hasLineage = Array.isArray(plan.summary.files) && plan.summary.files.length > 1
  if (!hasLineage && existsSync(file) && (!plan.codexHome || plan.codexHome === opts.sessionsDir || client === "claude")) {
    return runScanJob({ kind: client, client, file })
  }
  const matches = scan(plan.codexHome || opts.sessionsDir, {
    claudeHome: opts.claudeHome, clients: [client || "codex"], sessionId, fresh: true,
  })
  if (matches.length === 1) return matches[0]
  return null
}

function verifyRepair(plan, after, opts) {
  const before = plan.summary
  if (!after || after.sessionId !== before.sessionId || !isDeepStrictEqual(after.events.slice(0, before.events.length), before.events)) {
    return "cannot verify the original rollout"
  }
  const added = after.events.slice(before.events.length)
  if (!added.length) return "expected the submitted follow-up"
  const groups = []
  for (const event of added) {
    if (event.role === "user") {
      groups.push({ user: event, replies: [] })
    } else if (event.role === "assistant") {
      if (!groups.length) return "expected a user message before assistant reply"
      groups.at(-1).replies.push(event)
    } else {
      return "expected only user and assistant events"
    }
  }
  if (!groups.length || groups.some((group) => !group.replies.length)) {
    return "expected a completed assistant response to the follow-up"
  }
  const finalGroup = groups.at(-1)
  if (finalGroup.user.text !== plan.prompt) return "expected exactly the submitted follow-up"
  if (plan.warmup) {
    if (groups.length !== plan.warmup.rounds + 1) return "warm-up history does not match the submitted turns"
    const history = plan.warmup.beforeFinal
    if (!history || history.users < 1 || history.assistants < SHORT_TRAJECTORY_THRESHOLD) {
      return `final request history below quality threshold (users=${history?.users ?? 0}, assistants=${history?.assistants ?? 0})`
    }
  }
  const completion = after.taskCompletes.at(-1)
  const newUnmatched = Number(after.unmatchedToolCalls || 0) > Number(before.unmatchedToolCalls || 0)
  const newOrphans = Number(after.orphanToolOutputs || 0) > Number(before.orphanToolOutputs || 0)
  const finalReplies = finalGroup.replies
  if (!finalReplies.at(-1)?.text?.trim() || !after.lastAssistantAt || after.taskOpen || after.blocked
      || newUnmatched || newOrphans || after.taskCompletes.length <= before.taskCompletes.length
      || !completion.lastAgentLength || completion.time < finalReplies.at(-1).time
      || groups.some((group) => group.replies[0].time < group.user.time)) {
    return "no completed assistant response to the follow-up"
  }
  const turns = repairFinalTurns(plan, before, after, opts)
  const withinLimit = turns.baseline.assistants > MAX_ASSISTANT_TURNS || turns.assistants <= MAX_ASSISTANT_TURNS
  if (turns.users < 2 || turns.assistants < SHORT_TRAJECTORY_THRESHOLD || !withinLimit) {
    return `quality threshold not met (users=${turns.users}, assistants=${turns.assistants})`
  }
  return ""
}

export async function run(argv = process.argv.slice(2), io = {}, deps = {}) {
  const stdout = io.stdout || ((text) => process.stdout.write(text))
  const env = deps.env || process.env
  const helpRequested = argv.includes("-h") || argv.includes("--help")
  if (helpRequested) {
    printHelp(DEFAULT_OPTIONS, (line) => stdout(`${line}\n`))
    return { exitCode: 0 }
  }
  const defaults = loadPluginOptionsForRun(argv, deps, env)
  const opts = parseArgs(argv, defaults, env)
  opts.env = env
  const standaloneContext = discoverStandaloneRepairContext(opts, env)
  const standaloneRuntimeState = { handle: null, binding: null }
  const startRuntime = deps.startRuntime || startPirtenRuntimeServer
  const accountProfiles = deps.accountProfiles || loadAccountProfilesOption({ pluginOptionsFile: opts.pluginOptionsFile, env })
  let sessionBoundKey = ""
  let sessionBindingError = ""
  if (opts.accountKey) {
    if (standaloneContext) {
      opts.accountKey = normalizeAccountKeyId(opts.accountKey, "--key")
    } else {
      const resolved = resolveProfileForKey(opts.accountKey, {
        accountProfiles,
        pluginOptionsFile: opts.pluginOptionsFile || "",
        env,
      })
      opts.accountKey = resolved.key
      opts.browserProfile = resolved.profile
    }
  } else if (!standaloneContext && opts.session && !opts.browserProfile && !opts.allAccounts && !opts.authTokenFile
    && !(opts.authTokenFiles && opts.authTokenFiles.length) && !opts.authToken) {
    const sessionBound = resolveSessionProfileBinding(opts.session, {
      accountProfiles,
      pluginOptionsFile: opts.pluginOptionsFile || "",
      env,
    })
    if (sessionBound.status === "mapped") {
      opts.browserProfile = sessionBound.profile
      sessionBoundKey = sessionBound.key
    } else if (sessionBound.status === "unmapped" || sessionBound.status === "ambiguous") {
      sessionBindingError = `session account owner has no unique fresh browser profile binding (${sessionBound.status}: ${sessionBound.reason || "unknown"})`
    }
  }
  if (opts.apply && standaloneContext && opts.clients.includes("codex")) {
    const keyFile = standaloneKeyFileFor(standaloneContext, opts, env)
    if (keyFile) {
      resolvePirtenApiKeyBinding({ apiKeyFile: keyFile, accountId: opts.accountKey || "", env })
    } else if (!String(env.PIRTEN_API_KEY || "").trim()) {
      throw new Error(
        (standaloneContext.candidateKeyFiles?.length > 1
          ? "multiple standalone runtime key files were recorded; pass --api-key-file"
          : "standalone Codex repair requires --api-key-file, runtimeBinding apiKeyFile, or PIRTEN_API_KEY"),
      )
    }
  }
  if (opts.browserProfile || opts.authTokenFiles.length) {
    opts.env = { ...env }
    delete opts.env.PIRTEN_AUTH_TOKEN
    delete opts.env.PIRTEN_AUTH_TOKEN_FILE
    opts.authToken = ""
    opts.authTokenFile = opts.authTokenFiles[0] || ""
  }
  const statePath = opts.state || defaultStatePath(env)
  const scan = deps.scanRollouts || scanRollouts
  const unarchive = deps.ensureUnarchived || ensureUnarchived
  const resume = deps.executeResume || executeResume
  const pluginStateDir = deps.pluginStateDir || standaloneContext?.stateDir || defaultStateDir(env)
  let aliasStoreCache = null
  const aliasStore = () => {
    if (!aliasStoreCache) aliasStoreCache = createAliasStore({ stateDir: pluginStateDir, persist: true })
    return aliasStoreCache
  }
  const resolveOwner = deps.resolveSessionOwner || ((sessionId) => {
    const mapped = resolveProfileForSession(sessionId, {
      accountProfiles,
      pluginOptionsFile: opts.pluginOptionsFile || "",
      env,
    })
    if (mapped?.key) return mapped
    return aliasOwner(sessionId, findAliasSession(aliasStore(), sessionId, {
      accountProfiles,
      accountKey: opts.accountKey || sessionBoundKey,
    }))
  })
  const owners = new Map()
  const ownerKey = (sessionId) => {
    if (!owners.has(sessionId)) owners.set(sessionId, resolveOwner(sessionId))
    return owners.get(sessionId)?.key?.toLowerCase() || ""
  }
  let standaloneRuntimePromise = null
  const ensureStandaloneRuntime = async () => {
    if (!standaloneContext) return null
    if (!standaloneRuntimePromise) {
      standaloneRuntimePromise = (async () => {
        const keyFile = standaloneKeyFileFor(standaloneContext, opts, env)
        const directKey = String(env.PIRTEN_API_KEY || "").trim()
        const resolved = keyFile
          ? resolvePirtenApiKeyBinding({ apiKeyFile: keyFile, accountId: opts.accountKey || "", env })
          : resolvePirtenApiKeyBinding({ apiKey: directKey, accountId: opts.accountKey || "", env })
        const handle = await startRuntime({
          port: 0,
          apiKey: resolved.apiKey,
          stateDir: standaloneContext.stateDir,
          env,
        })
        standaloneRuntimeState.handle = handle
        standaloneRuntimeState.binding = {
          ...resolved.binding,
          runtimeVersion: handle.version || null,
          runtimeUrl: handle.url || "",
          runtimePort: handle.port || null,
          runtimeStateDir: standaloneContext.stateDir,
        }
        return standaloneRuntimeState
      })()
    }
    return await standaloneRuntimePromise
  }
  const lock = deps.acquireLock || acquireLock
  let releaseRunLock = () => {}
  if (opts.apply) {
    mkdirSync(dirname(statePath), { recursive: true })
    releaseRunLock = lock(statePath)
  }
  try {
    const state = loadState(statePath)
    const now = deps.now || Date.now
    const nowMs = now()
    const realClock = !deps.now || Math.abs(nowMs - Date.now()) < 24 * 3_600_000
    const scanCachePath = opts.scanCache && !deps.scanRollouts
      ? join(dirname(statePath), "scan-cache.json")
      : ""
    const scanCache = scanCachePath ? createScanCache(scanCachePath) : null
    const scanStats = { filesChecked: 0, filesParsed: 0, cacheHits: 0, mtimePruned: 0, modelPruned: 0 }
    let scanMs = 0
    const rollouts = ({ minMtimeMs = 0, pirtenOnly = false, sessionId = opts.session } = {}) => {
      const scanStarted = Date.now()
      const safeMinMtime = realClock && minMtimeMs > 0 && minMtimeMs <= Date.now() ? minMtimeMs : 0
      try {
        if (sessionId && opts.clients.length > 1) {
          for (const client of opts.clients) {
            const found = scan(opts.sessionsDir, {
              claudeHome: opts.claudeHome,
              client,
              clients: [client],
              agentLocations: opts.agentLocations,
              sessionId,
              minMtimeMs: safeMinMtime,
              pirtenOnly: false,
              stats: scanStats,
              cache: scanCache,
            })
            if (found.length) return found
          }
          return []
        }
        return scan(opts.sessionsDir, {
          claudeHome: opts.claudeHome,
          client: opts.client,
          clients: opts.clients,
          agentLocations: opts.agentLocations,
          sessionId,
          minMtimeMs: safeMinMtime,
          pirtenOnly: pirtenOnly && !sessionId,
          stats: scanStats,
          cache: scanCache,
        })
      } finally {
        scanMs += Math.max(0, Date.now() - scanStarted)
        scanCache?.flush()
      }
    }
    const sessionBindingBlocked = Boolean(opts.session && sessionBindingError)
    let plans = []
    const accountSource = opts.browserProfile
    let confirmed = []
    if (sessionBindingBlocked && !opts.direct && !opts.scanLocal) {
      plans = []
    } else if (opts.direct) {
      plans = planDirectRepair(rollouts(), opts)
    } else if (opts.scanLocal) {
      const minMtimeMs = opts.sinceHours > 0
        ? Math.max(0, nowMs - opts.sinceHours * 3_600_000 - 60_000)
        : 0
      plans = planLocalScans(rollouts({ minMtimeMs, pirtenOnly: !opts.anyModel }), opts, nowMs)
    } else {
      const report = deps.fetchQuality ? { records: await deps.fetchQuality(opts) } : await fetchPirtenQuality(opts)
      const records = repairAccountRecords(report.records, accountSource, opts.browserProfile, opts.authTokenFile)
      if (opts.apply) {
        confirmed = reconcileRepairs(state, records, accountSource, opts.accountKey)
        if (confirmed.length) saveState(statePath, state)
      }
      const selectedRecords = selectRepairRecords(records, {
        recordedAt: opts.recordedAt,
        includePending: opts.includePending,
      })
      if (selectedRecords.length) {
        const recordedTimes = selectedRecords
          .map((r) => Date.parse(r.recorded_at || ""))
          .filter((ms) => Number.isFinite(ms) && ms > 0)
        const minMtimeMs = recordedTimes.length && !opts.session
          ? Math.max(0, Math.min(...recordedTimes) - opts.matchToleranceMs - 60_000)
          : 0
        // Without a remote ID the requested session must compete with all other candidates.
        const sessionId = selectedRecords.every(record => record.session_id) ? opts.session : ""
        const candidates = rollouts({ minMtimeMs, pirtenOnly: true, sessionId })
        plans = matchSelectedRecords(selectedRecords, candidates, { ...opts, accountProfiles, ownerKey }, records)
      } else {
        plans = []
      }
    }
    const results = []
    if (sessionBindingBlocked && !plans.length) {
      results.push({ key: "", status: "skipped", reason: sessionBindingError, sessionId: opts.session })
    }
    const jobs = []
    const queuedSessions = new Set()
    const priorBySession = new Map()
    const blockedSessions = new Set()
    for (const entry of Object.values(state.records)) {
      if (!entry.session_id) continue
      const id = sessionIdentity(entry.client, entry.session_id)
      if (isSafetyPolicyBlock(entry.detail)) blockedSessions.add(id)
      const priorId = entry.node_alias ? `${id}|${entry.node_alias}` : id
      if (!priorBySession.has(priorId) || entry.outcome !== "failed") priorBySession.set(priorId, entry)
    }
    const nodeAliasFor = (plan) => {
      if (!plan?.summary || (plan.summary.client || "codex") !== "codex") return ""
      const aliasSession = findAliasSession(aliasStore(), plan.summary.sessionId, {
        accountProfiles,
        accountKey: plan.accountKey || opts.accountKey || "",
      })
      if (!aliasSession) return ""
      const at = opts.direct
        ? (opts.rewindAt || plan.record?.recorded_at || plan.summary.lastActivityAt || "")
        : (plan.record?.recorded_at || opts.rewindAt || plan.summary.lastActivityAt || "")
      return selectSessionNode(aliasSession.row, at)?.alias || ""
    }

    const auditFields = (plan) => {
      if (!plan.summary) return {}
      return {
        client: plan.summary.client || "codex",
        matchType: plan.matchType || "",
        deltaMs: Number.isFinite(plan.deltaMs) ? plan.deltaMs : undefined,
        models: Array.isArray(plan.summary.models) ? plan.summary.models : [],
        lastModel: plan.summary.lastModel || "",
        switchedModels: Boolean(plan.summary.switchedModels),
        cwd: plan.summary.cwd || "",
        firstUser: plan.summary.firstUser || "",
        userTurns: plan.summary.realUserTurns,
        meaningfulUserTurns: plan.summary.meaningfulUserTurns,
        pirtenMeaningfulUserTurns: plan.summary.pirtenMeaningfulUserTurns,
        assistantTurns: plan.summary.assistantTurns,
        pirtenAssistantTurns: plan.summary.pirtenAssistantTurns,
        accountKey: plan.accountKey || undefined,
        nodeAlias: plan.node?.alias || undefined,
        nodeIndex: Number.isSafeInteger(plan.node?.index) ? plan.node.index : undefined,
        repairMode: plan.repairMode || undefined,
        rewindAt: plan.rewind?.at,
        rewindTaskCompleteAt: plan.rewind?.taskCompleteAt,
      }
    }

    for (const plan of plans) {
      const resultIndex = results.length
      results.push(null)
      const key = qualityRecordKey(plan.record)
      const identity = plan.summary && sessionIdentity(plan.summary.client, plan.summary.sessionId)
      if (blockedSessions.has(identity)) {
        results[resultIndex] = { key, status: "skipped", reason: "session_blocked_by_cyber_policy", sessionId: plan.summary.sessionId, ...auditFields(plan) }
        continue
      }
      const nodeAlias = plan.status === "matched" ? nodeAliasFor(plan) : ""
      const prior = (nodeAlias ? priorBySession.get(`${identity}|${nodeAlias}`) : undefined)
        || priorBySession.get(identity)
        || state.records[key]
      if (prior?.outcome === "running" && opts.retryFailed && plan.summary) {
        const since = Date.parse(prior.updated_at)
        const written = plan.summary.events.some(event => event.role === "user" && event.time >= since)
        if (written) {
          const reason = "interrupted repair already has a new user turn; inspect before retry"
          if (opts.apply) {
            prior.outcome = "partial"
            prior.detail = reason
            saveState(statePath, state)
          }
          results[resultIndex] = { key, status: "partial", reason, sessionId: prior.session_id, ...auditFields(plan) }
          continue
        }
      }
      if (prior && !(opts.retryFailed && prior.outcome === "failed")) {
        const reason = prior.outcome === "failed" ? "state=failed (pass --retry-failed to retry)" : `state=${prior.outcome}`
        results[resultIndex] = { key, status: "skipped", reason, sessionId: prior.session_id, ...auditFields(plan) }
        continue
      }
      if (plan.status !== "matched") {
        const reason = plan.rewindError || (
          plan.status === "already_remediated"
            ? "already has a completed user follow-up after recorded_at"
            : plan.status === "ambiguous"
              ? "mapping has multiple candidates; pass --session <uuid> --recorded-at <ISO>"
              : "no unique rollout match; pass --session <uuid> --recorded-at <ISO>"
        )
        results[resultIndex] = {
          key,
          status: plan.status,
          reason,
          sessionId: plan.summary?.sessionId || "",
          ...auditFields(plan),
        }
        continue
      }
      if (plan.summary?.metaSessionId && plan.summary.metaSessionId !== plan.summary.sessionId) {
        results[resultIndex] = {
          key,
          status: "ambiguous",
          reason: "rollout belongs to a subagent; pass --session only after checking its file UUID",
          sessionId: plan.summary.sessionId,
          ...auditFields(plan),
        }
        continue
      }
      const local = opts.scanLocal || opts.direct
      const source = plan.record.account_source || opts.browserProfile
      const expected = opts.accountKey || accountKeyForRecord({ account_source: source }, accountProfiles)
      const owner = sessionBoundKey || ((opts.allAccounts || expected || opts.pausedKeys.length || opts.apply)
        ? ownerKey(plan.summary.sessionId) : "")
      const paused = isAccountKeyPaused(expected || owner, opts.pausedKeys)
      let reason = ""
      if (opts.session && sessionBindingError) reason = sessionBindingError
      else if (paused) reason = `account ${expected || owner} is paused in pausedKeys (${paused})`
      else if (opts.browserProfile && source && normalizeProfileName(source) !== normalizeProfileName(opts.browserProfile)) {
        reason = "quality record account does not match requested profile"
      } else if (opts.browserProfile && !expected) reason = "cannot map browser profile to an account key"
      else if (opts.allAccounts && !local && !expected) reason = "cannot map quality record to an account key"
      else if ((opts.allAccounts || expected) && !owner) reason = "session account owner unknown"
      else if (expected && owner !== expected.toLowerCase()) reason = `session owner ${owner} does not match record account ${expected}`
      if (reason) {
        results[resultIndex] = { key, status: "skipped", reason, sessionId: plan.summary.sessionId, ...auditFields(plan) }
        continue
      }
      plan.accountKey = owner
      plan.accountSource = accountProfiles?.[owner] || owners.get(plan.summary.sessionId)?.profile || accountSource
      if (owner && opts.sessionsDir) plan.codexHome = repairHomeForAccount(opts.sessionsDir, owner)
      attachPlanNode(plan, opts, aliasStore(), accountProfiles)
      const strategyBlock = prepareRepairStrategy(plan, opts)
      if (strategyBlock) {
        results[resultIndex] = { key, status: "skipped", reason: strategyBlock, sessionId: plan.summary.sessionId, ...auditFields(plan) }
        continue
      }
      const nodeBlock = nodeRepairGuard(plan)
      if (nodeBlock) {
        results[resultIndex] = { key, status: "skipped", reason: nodeBlock, sessionId: plan.summary.sessionId, ...auditFields(plan) }
        continue
      }
      const block = preflight(plan, opts)
      if (block) {
        results[resultIndex] = { key, status: plan.status === "matched" ? "skipped" : plan.status, reason: block, sessionId: plan.summary?.sessionId || "", ...auditFields(plan) }
        continue
      }
      const queuedKey = plan.node?.alias ? `${identity}|${plan.node.alias}` : identity
      if (queuedSessions.has(queuedKey) || jobs.length >= opts.limit) {
        const reason = queuedSessions.has(queuedKey) ? "session already scheduled in this run" : `limit=${opts.limit}`
        results[resultIndex] = { key, status: "deferred", reason, sessionId: plan.summary.sessionId, ...auditFields(plan) }
        continue
      }
      queuedSessions.add(queuedKey)
      if (!opts.apply) {
        results[resultIndex] = { key, status: "would_apply", sessionId: plan.summary.sessionId, ...auditFields(plan) }
        continue
      }
      let account = owner || normalizeProfileName(source)
      if (!account && opts.authTokenFile) account = createHash("sha256").update(resolve(opts.authTokenFile)).digest("hex")
      jobs.push({ plan, key, resultIndex, audit: auditFields(plan), account })
    }

    const pausedAccounts = new Set()
    const runRepairJob = async ({ plan, key, resultIndex, audit, account }) => {
      const sessionId = plan.summary.sessionId
      const report = (status, reason) => {
        results[resultIndex] = { key, status, sessionId, ...audit, reason }
      }
      const deferIfPaused = () => {
        const retryAt = state.suspensions?.[account]
        if (Date.parse(retryAt) > now()) {
          audit.accountGate = "account_suspension"
          audit.retryAt = retryAt
          report("deferred", "account_suspension")
          return true
        }
        if (!pausedAccounts.has(account)) return false
        report("deferred", "account paused for this run after rate limit or suspension")
        return true
      }
      if (deferIfPaused()) return
      const suspend = retryAt => {
        state.suspensions ||= {}
        if (retryAt > (state.suspensions[account] || "")) state.suspensions[account] = retryAt
        audit.retryAt = state.suspensions[account]
        audit.accountGate = "account_suspension"
        pausedAccounts.add(account)
      }
      let outcome = "failed"
      let detail = ""
      let before = null
      let after
      let snapshotHome = ""
      try {
        if (standaloneContext && (plan.summary?.client || "codex") === "codex") {
          const runtime = await ensureStandaloneRuntime()
          plan.standaloneRuntime = {
            url: runtime.handle.url,
            clientToken: runtime.handle.clientToken,
            keyHint: runtime.binding?.keyHint || "",
          }
        }
        if (plan.rewind) {
          const fresh = plan.rewind.kind === "node_boundary"
            ? cutRolloutAtNodeBoundary(plan.summary, plan.nodeChain, plan.node.index)
            : rewindRolloutLineage(plan.summary, Date.parse(plan.rewind.at))
          if (!fresh || fresh.summary.sessionId !== plan.summary.sessionId
              || fresh.summary.lastActivityAt !== plan.summary.lastActivityAt
              || fresh.summary.taskOpen !== plan.summary.taskOpen
              || fresh.summary.lastModel !== plan.summary.lastModel
              || !isDeepStrictEqual(fresh.summary.taskCompletes, plan.summary.taskCompletes)
              || eventsDigest(fresh.summary) !== eventsDigest(plan.summary)) {
            report("skipped", "session changed while queued")
            return
          }
          const snapshot = createRepairSnapshot(plan, opts, fresh.raw, fresh.sourceFile, fresh.files)
          snapshotHome = snapshot.home
          plan.codexHome = snapshot.home
          plan.summary = { ...fresh.summary, file: snapshot.file, files: snapshot.files }
        } else {
          const unarchiveError = await unarchive(plan, opts)
          if (unarchiveError) throw new Error(`unarchive failed: ${unarchiveError}`)
        }
        if (deferIfPaused()) return
        before = currentRollout(plan, opts, scan)
        if (!before || before.sessionId !== sessionId || before.lastActivityAt !== plan.summary.lastActivityAt
            || before.taskOpen !== plan.summary.taskOpen || before.lastModel !== plan.summary.lastModel
            || !isDeepStrictEqual(before.taskCompletes, plan.summary.taskCompletes)
            || eventsDigest(before) !== eventsDigest(plan.summary)) {
          report("skipped", "session changed while queued")
          return
        }
        plan.summary = before
        const block = preflight(plan, opts)
        if (block) {
          report("skipped", block)
          return
        }
        if (!plan.rewind && (plan.node?.alias || plan.standaloneRuntime)) {
          const snapshot = createRepairSnapshot(plan, opts, readFileSync(before.file), before.file)
          snapshotHome = snapshot.home
          plan.codexHome = snapshot.home
          plan.summary = { ...before, file: snapshot.file, files: snapshot.files }
        }
        plan.prompt = buildPrompt(opts, deps.random, plan)
        state.records[key] = repairEvent(plan, "running")
        saveState(statePath, state)
        let result
        try {
          result = (await resume(plan, opts, createSuspensionListener(suspend, now)))?.result || {}
        } catch (error) {
          result = { error }
        }
        const timeout = result.error?.code === "ETIMEDOUT" || result.signal === "SIGTERM"
        const message = [result.error?.message, result.stderr, result.stdout].filter(Boolean).join("\n").trim() || `exit ${result.status}`
        const failed = timeout || result.error || result.status !== 0
        if (failed) {
          if (isAccountSuspensionMessage(message)) {
            suspend(parseSuspensionRetryAt(message, now()) || audit.retryAt || new Date(now() + 60_000).toISOString())
          } else if (!audit.accountGate && /\b429\b|too many requests|rate[_ -]?limit/i.test(message)) {
            audit.accountGate = "account_rate_limit"
            pausedAccounts.add(account)
          }
        }
        outcome = "partial"
        after = currentRollout(plan, opts, scan)
        if (failed) {
          detail = timeout ? `timeout after ${opts.timeoutMs}ms` : message
          if (isSafetyPolicyBlock(message)) detail = "session_blocked_by_cyber_policy"
          if (!timeout && after && after.events.length === before.events.length && after.lastActivityAt === before.lastActivityAt) {
            outcome = "failed"
          }
        } else {
          detail = verifyRepair(plan, after, opts)
          if (!detail) outcome = "applied"
        }
      } catch (error) {
        detail = String(error?.message || error)
      } finally {
        if (snapshotHome) {
          try { rmSync(snapshotHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
        }
      }
      const entry = repairEvent(plan, outcome, detail)
      if (outcome === "applied") {
        const { users, assistants } = repairFinalTurns(plan, before || plan.summary, after, opts)
        entry.finished_at = new Date(after.taskCompletes.at(-1).time).toISOString()
        entry.final_user_turns = users
        entry.final_assistant_turns = assistants
      }
      state.records[key] = entry
      if (Date.parse(state.suspensions?.[account]) <= now()) delete state.suspensions[account]
      saveState(statePath, state)
      report(outcome, entry.detail || undefined)
    }

    const activeAccounts = new Set()
    const runLane = async () => {
      while (jobs.length) {
        const index = jobs.findIndex(({ account }) => !activeAccounts.has(account) || (!account && !state.suspensions?.[account]))
        if (index < 0) return
        const [job] = jobs.splice(index, 1)
        activeAccounts.add(job.account)
        try {
          await runRepairJob(job)
        } finally {
          activeAccounts.delete(job.account)
        }
      }
    }
    const lanes = await Promise.allSettled(Array.from({ length: Math.min(opts.concurrency, jobs.length) }, runLane))
    const rejected = lanes.find(lane => lane.status === "rejected")
    if (rejected) throw rejected.reason

    results.push(...confirmed)
    const summary = {
      mode: opts.apply ? "apply" : "dry-run",
      source: opts.direct ? "direct" : opts.scanLocal ? (opts.anyModel ? "local-any-model" : "local-scan") : "quality-api",
      client: opts.client,
      clients: opts.clients,
      includePending: opts.includePending,
      allAccounts: opts.allAccounts,
      accountKey: opts.accountKey || "",
      anyModel: opts.anyModel,
      provider: opts.provider,
      model: resolveModel(opts),
      effort: opts.effort,
      promptPrefix: opts.promptPrefix,
      promptPoolSize: opts.prompts.length,
      exactOnly: opts.exactOnly,
      matchToleranceMs: opts.matchToleranceMs,
      rewindAt: opts.rewindAt || undefined,
      timeoutMs: opts.timeoutMs,
      concurrency: opts.concurrency,
      scanMs,
      scanStats,
      selected: sessionBindingBlocked && !plans.length ? 1 : plans.length,
      confirmed: confirmed.length,
      applied: results.filter((item) => item.status === "applied").length,
      wouldApply: results.filter((item) => item.status === "would_apply").length,
      skipped: results.filter((item) => item.status === "skipped").length,
      deferred: results.filter((item) => item.status === "deferred").length,
      alreadyRemediated: results.filter((item) => item.status === "already_remediated").length,
      failed: results.filter((item) => item.status === "failed").length,
      partial: results.filter((item) => item.status === "partial").length,
      unmatched: results.filter((item) => item.status === "unmatched").length,
      ambiguous: results.filter((item) => item.status === "ambiguous").length,
      results,
    }
    if (opts.json) stdout(JSON.stringify(summary, null, 2) + "\n")
    else {
      const extraCounts = [
        summary.deferred ? ` deferred=${summary.deferred}` : "",
        summary.alreadyRemediated ? ` already_remediated=${summary.alreadyRemediated}` : "",
      ].join("")
      const lines = [`[quality-repair] mode=${summary.mode} source=${summary.source} client=${summary.client} concurrency=${summary.concurrency} selected=${summary.selected} applied=${summary.applied} confirmed=${summary.confirmed} would_apply=${summary.wouldApply} skipped=${summary.skipped}${extraCounts} failed=${summary.failed} partial=${summary.partial} unmatched=${summary.unmatched} ambiguous=${summary.ambiguous}`]
      for (const item of results) {
        const meta = []
        if (item.client) meta.push(`client=${item.client}`)
        if (item.matchType) {
          const showDelta = Number.isFinite(item.deltaMs) && !["local_scan", "local_any_model", "direct"].includes(item.matchType)
          meta.push(`match=${item.matchType}${showDelta ? `(${item.deltaMs}ms)` : ""}`)
        }
        if (typeof item.meaningfulUserTurns === "number" && typeof item.assistantTurns === "number") {
          const pu = typeof item.pirtenMeaningfulUserTurns === "number" && item.switchedModels
            ? `(pirten:${item.pirtenMeaningfulUserTurns})`
            : ""
          const pa = typeof item.pirtenAssistantTurns === "number" && item.switchedModels
            ? `(pirten:${item.pirtenAssistantTurns})`
            : ""
          meta.push(`u=${item.meaningfulUserTurns}${pu} a=${item.assistantTurns}${pa}`)
        }
        if (item.switchedModels) meta.push("switched=yes")
        if (item.repairMode) meta.push(`repair=${item.repairMode}`)
        if (item.rewindTaskCompleteAt) meta.push(`rewind=${item.rewindTaskCompleteAt}`)
        if (item.models?.length) meta.push(`model=${item.models.join(",")}`)
        if (item.cwd) meta.push(`cwd=${item.cwd}`)
        const tag = meta.length ? ` [${meta.join(" ")}]` : ""
        const preview = item.firstUser ? ` "${item.firstUser}"` : ""
        lines.push(`- ${item.status} ${item.sessionId || "-"} ${item.key}${tag}${preview}${item.reason ? ` :: ${item.reason}` : ""}`)
      }
      stdout(lines.join("\n") + "\n")
    }
    return { exitCode: summary.failed > 0 || summary.partial > 0 ? 1 : 0, summary }
  } finally {
    await standaloneRuntimeState.handle?.close?.()
    releaseRunLock()
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (!isMainThread && workerData?.qualityRepairScan) {
  try {
    const results = []
    for (const job of workerData.jobs || []) {
      try {
        results.push({ index: job.index, ok: true, summary: runScanJob(job) })
      } catch (error) {
        results.push({ index: job.index, ok: false, error: String(error?.message || error) })
      }
    }
    workerData.port.postMessage({ results })
  } catch (error) {
    workerData.port.postMessage({ error: String(error?.message || error), results: [] })
  } finally {
    const doneView = new Int32Array(workerData.done)
    Atomics.add(doneView, 0, 1)
    Atomics.notify(doneView, 0)
  }
} else if (isMain) {
  try {
    const result = await run()
    process.exitCode = result.exitCode
  } catch (error) {
    console.error(`[quality-repair] ${error?.message || error}`)
    process.exitCode = 1
  }
}
