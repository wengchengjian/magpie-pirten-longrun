#!/usr/bin/env node
/**
 * Repair Pirten `few_user_turns` quality failures with one short Pirten-model turn.
 *
 *   node scripts/quality-repair.mjs                    # dry-run
 *   node scripts/quality-repair.mjs --apply            # append one real user turn
 *   node scripts/quality-repair.mjs --quality-file work/quality.json
 *   node scripts/quality-repair.mjs --session <uuid> --apply
 *
 * The quality API does not expose session IDs. The script therefore matches
 * quality records against the historical snapshot of each local Codex rollout
 * (user/assistant turn counts at `recorded_at`) and only acts on a unique match.
 */

import { randomInt, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"

import { NEON_ID } from "../src/context.mjs"
import {
  DEFAULT_OPTIONS,
  DEFAULT_QUALITY_REPAIR_PROMPT,
  formatQualityRepairPrompt,
  normalizeOptions,
  normalizePirtenEffort,
  normalizePromptPrefix,
  parsePirtenModel,
} from "../src/options.mjs"
import {
  defaultAgentLocations,
  isPirtenModelRef,
  parseClientList,
  RESUMABLE_CLIENTS,
  scanOtherAgentSummaries,
  summarizeClaudeLikeRollout,
  SUPPORTED_CLIENTS,
} from "../src/agent-sessions.mjs"
import { fetchQuality, resolveProfileForKey, resolveProfileForSession } from "./pirten-quality.mjs"
import { assistantTurnRows, contentText, isMeaningfulUser, isRealUser, toolPairing } from "./quality-slices.mjs"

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
const DEFAULT_SCAN_MIN_ASSISTANTS = 1
const SHORT_TRAJECTORY_THRESHOLD = 15
const MAX_APPLY_PER_RUN = 10
const STATE_VERSION = 1
const SCAN_CACHE_VERSION = 1
const SCAN_CACHE_MAX_ENTRIES = 8192
const PLUGIN_OPTION_KEYS = new Set(Object.keys(DEFAULT_OPTIONS))
export const REPAIRABLE_REASON_CODES = Object.freeze(new Set(["few_user_turns", "short_trajectory"]))
export const DEFAULT_SHORT_TRAJECTORY_PROMPTS = Object.freeze([
  "请结合刚才的改动或结论，进一步核查最容易漏测的 2 个边界分支与调用链上下文，运行或核对对应的最小验证命令并汇报具体文件与行号结论（不要提交或推送）。",
  "请基于当前进展补充一轮深度复核：检查异常/并发/回退路径是否存在竞态或静默失败，对照相关源码与测试核实后给出可验证结论（不要提交或推送）。",
  "请沿着刚才定位到的模块继续核查上游调用方与下游消费者，验证关键不变量与边界输入是否已被测试覆盖，并汇总验证结果（不要提交或推送）。",
])
const CODEX_SKIP_REASONING_RE = /"type"\s*:\s*"reasoning"/
const CODEX_FAST_TOOL_OUT_RE = /"type"\s*:\s*"function_call_output"/
const CODEX_CALL_ID_RE = /"call_id"\s*:\s*"([^"\\]+)"/
const CODEX_RAW_TIMESTAMP_RE = /"timestamp"\s*:\s*"([^"]+)"/
const CODEX_HAS_MODEL_RE = /"type"\s*:\s*"turn_context"|"model"\s*:/
const CODEX_PIRTEN_MODEL_RE = /(?:pirten|gpt-6(?:[.-]3[.-]astra|[.-]2[.-]sol))/i
const CODEX_SUMMARY_CACHE = new Map()

export function clearScanCaches() {
  CODEX_SUMMARY_CACHE.clear()
}

function object(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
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
    const found = spawnSync("where.exe", [raw], { encoding: "utf8", timeout: 5_000 })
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

function spawnCli(bin, args, options = {}) {
  const resolved = resolveExecutable(bin)
  const env = resolved.nodePath
    ? { ...(options.env || process.env), NODE_PATH: resolved.nodePath }
    : options.env
  if (resolved.cmdFallback) {
    const comspec = process.env.ComSpec || "cmd.exe"
    const cmdLine = [resolved.bin, ...resolved.prefixArgs, ...args].map(quoteWindowsCmdArg).join(" ")
    return spawnSync(comspec, ["/d", "/s", "/c", `"${cmdLine}"`], {
      ...options,
      env,
      windowsVerbatimArguments: true,
    })
  }
  return spawnSync(resolved.bin, [...resolved.prefixArgs, ...args], {
    ...options,
    env,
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
    anyModel: false,
    limit: 1,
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
    opencode: env.OPENCODE_BIN || "opencode",
    opencodeModelPrefix: env.QUALITY_REPAIR_OPENCODE_PREFIX || "",
    pi: env.PI_BIN || "pi",
    client: "all",
    clients: [...SUPPORTED_CLIENTS],
    provider: "",
    model: "",
    effort: env.QUALITY_REPAIR_EFFORT || config.qualityRepairEffort,
    prompt: env.QUALITY_REPAIR_PROMPT || config.qualityRepairPrompt,
    prompts: defaultPrompts,
    promptPrefix: env.QUALITY_REPAIR_PROMPT_PREFIX !== undefined
      ? env.QUALITY_REPAIR_PROMPT_PREFIX
      : config.qualityRepairPromptPrefix,
    timeoutMs: envTimeout,
    matchToleranceMs: DEFAULT_MATCH_TOLERANCE_MS,
    exactOnly: false,
    maxInputTokens: DEFAULT_MAX_INPUT_TOKENS,
    session: "",
    recordedAt: "",
    retryFailed: false,
    proxy: env.HTTPS_PROXY || env.HTTP_PROXY || "",
    authToken: env.PIRTEN_AUTH_TOKEN || "",
    authTokenFile: env.PIRTEN_AUTH_TOKEN_FILE || "",
    authTokenFiles: [],
    browserProfile: env.PIRTEN_BROWSER_PROFILE || "",
    browserCreds: true,
    scanCache: true,
    accountKey: "",
    allAccounts: false,
    explicitPrompts: Boolean(env.QUALITY_REPAIR_PROMPT),
    sessionsDir: locations.codex,
    claudeHome: locations.claude,
    agentLocations: { ...locations },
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
      case "--opencode": opts.opencode = next(); break
      case "--opencode-model-prefix": opts.opencodeModelPrefix = String(next()).trim().replace(/\/+$/, ""); break
      case "--pi": opts.pi = next(); break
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
        explicitLocationClients.add("codex")
        break
      case "--claude-home":
        opts.claudeHome = resolve(next())
        opts.agentLocations.claude = opts.claudeHome
        explicitLocationClients.add("claude")
        break
      case "--opencode-db":
        opts.agentLocations.opencode = resolve(next())
        explicitLocationClients.add("opencode")
        break
      case "--pi-home":
        opts.agentLocations.pi = resolve(next())
        explicitLocationClients.add("pi")
        break
      case "--dsh-home":
        opts.agentLocations.dsh = resolve(next())
        explicitLocationClients.add("dsh")
        break
      case "--zcode-db":
        opts.agentLocations.zcode = resolve(next())
        explicitLocationClients.add("zcode")
        break
      case "--qoder-cn-home":
        opts.agentLocations["qoder-cn"] = resolve(next())
        explicitLocationClients.add("qoder-cn")
        break
      case "--qoder-home":
        opts.agentLocations.qoder = resolve(next())
        explicitLocationClients.add("qoder")
        break
      case "--qoderwork-home":
        opts.agentLocations.qoderwork = resolve(next())
        explicitLocationClients.add("qoderwork")
        break
      case "--qwenwork-home":
        opts.agentLocations.qwenwork = resolve(next())
        explicitLocationClients.add("qwenwork")
        break
      case "--workbuddy-home":
        opts.agentLocations.workbuddy = resolve(next())
        explicitLocationClients.add("workbuddy")
        break
      case "--antigravity-home":
        opts.agentLocations.antigravity = resolve(next())
        explicitLocationClients.add("antigravity")
        break
      case "--gemini-home":
        opts.agentLocations.gemini = resolve(next())
        explicitLocationClients.add("gemini")
        break
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  opts.clients = parseClientList(opts.client)
  if (!explicitClient && explicitLocationClients.size > 0) {
    opts.clients = [...explicitLocationClients]
  }
  if (!opts.clients.includes("codex")) opts.sessionsDir = ""
  if (!opts.clients.includes("claude")) opts.claudeHome = ""
  for (const key of SUPPORTED_CLIENTS) {
    if (!opts.clients.includes(key)) opts.agentLocations[key] = ""
  }
  if (opts.minUsers > 0 && opts.maxUsers > 0 && opts.maxUsers < opts.minUsers) {
    throw new Error("--max-users must be greater than or equal to --min-users")
  }
  if (opts.maxAssistants > 0 && opts.maxAssistants < opts.minAssistants) {
    throw new Error("--max-assistants must be greater than or equal to --min-assistants")
  }
  opts.limit = Math.min(opts.limit, MAX_APPLY_PER_RUN)
  if (opts.scanLocal && opts.direct) {
    throw new Error("--scan-local and --direct cannot be combined")
  }
  if (opts.direct && !opts.session) {
    throw new Error("--direct requires --session <uuid>")
  }
  if ((opts.scanLocal || opts.direct) && (opts.qualityFile || opts.recordedAt)) {
    throw new Error("--scan-local/--direct do not use --quality-file or --recorded-at")
  }
  if (cliPrompts.length) {
    opts.prompts = cliPrompts
    opts.prompt = cliPrompts[0]
    opts.explicitPrompts = true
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

function printHelp(configured = DEFAULT_OPTIONS, write = (line) => console.log(line)) {
  const config = normalizeOptions(configured)
  const model = parsePirtenModel(config.qualityRepairModel, { field: "qualityRepairModel" })
  write(`用法：node scripts/quality-repair.mjs [选项]

默认干跑；只有传 --apply 才会给匹配到的会话追加一条短用户轮次。

  --apply                 真正调用对应客户端 CLI 续跑
  --scan-local            事前模式：不访问质量接口，直接扫描本机风险/候选会话
  --direct                单会话直连模式：不访问质量接口，直接对 --session <id> 补 1 轮只读追问
  --any-model             配合 --scan-local 使用：不限于 Pirten 历史模型，扫描其他模型/Agent 的高质量候选会话
  --min-users <N>         --scan-local 最小有意义用户轮次（默认 1）
  --max-users <N>         --scan-local 最大有意义用户轮次（默认 Pirten 模式为 1，--any-model 为 8）
  --min-assistants <N>    --scan-local 的最小助手轮次门槛（默认 ${DEFAULT_SCAN_MIN_ASSISTANTS}，检测任意低质量单轮/短轨迹对话）
  --max-assistants <N>    --scan-local 的最大助手轮次门槛（默认 Pirten 模式不限，--any-model 为 99）
  --since-hours <H>       --scan-local 仅扫描最近 H 小时内活跃的会话（按 mtime 预剪枝加速，默认不限）
  --no-scan-cache         禁用增量扫描索引缓存，强制全量重解析
  --limit <N>             每次最多处理 N 条（默认 1，最大 ${MAX_APPLY_PER_RUN}）
  --quality-file <path>   读取已保存的质量 JSON，不访问网络
  --quality-api <url>     质量接口地址
  --recorded-at <ISO>     只处理指定 recorded_at
  --session <id>          人工指定会话（跳过模糊匹配，仍执行安全检查）
  --state <path>          幂等状态文件
  --codex <path>          codex 可执行文件
  --claude <path>         claude 可执行文件
  --opencode <path>       opencode 可执行文件
  --opencode-model-prefix <p>  OpenCode 模型 provider 前缀（如 magpie -> magpie/pirten-longrun/gpt-6.3-astra）
  --pi <path>             pi 可执行文件
  --client <scope>        扫描客户端范围：all / resumable / 逗号分隔列表（${SUPPORTED_CLIENTS.join(",")}）
  --provider <id>         Pirten provider：pirten-longrun / pirten / pirten-2（默认 ${model.providerId}）
  --model <id>            仅支持 Pirten 模型：gpt-6.3-astra / gpt-6.2-sol（默认 ${model.modelId}）
  --effort <level>        推理档位（默认 ${config.qualityRepairEffort}）
  --prompt <text>         追加给会话的短用户提示（可重复传入构成随机池；默认从 ${config.qualityRepairPrompts.length} 条只读短任务随机抽取）
  --prompt-prefix <text>  追问前缀，便于 grep 检索（默认 ${config.qualityRepairPromptPrefix}；传空串可关闭）
  --timeout-ms <ms>       单次续跑超时（默认 ${config.qualityRepairTimeoutMs}）
  --match-tolerance-ms <ms>  历史快照兜底时间窗口（默认 ${DEFAULT_MATCH_TOLERANCE_MS}）
  --exact-only            仅允许 task_complete ±1s 精确匹配，禁用时间窗兜底
  --max-input-tokens <N>  跳过估算上下文超过 N 的会话（默认 ${DEFAULT_MAX_INPUT_TOKENS}）
  --retry-failed          重试之前 failed 的记录
  --proxy <url>           质量接口代理；默认使用 HTTPS_PROXY/HTTP_PROXY
  --auth-token-file <path> 从文件读取 Pirten 登录令牌
  --plugin-options-file <path> 读取插件选项 JSON 或 Magpie plugins.json
  --codex-home <dir>      本地 Codex 数据目录（默认 ~/.codex）
  --claude-home <dir>     本地 Claude 数据目录（默认 ~/.claude）
  --opencode-db <file>    本地 OpenCode SQLite 文件（默认 ~/.local/share/opencode/opencode.db）
  --pi-home <dir>         本地 Pi Agent 目录（默认 ~/.pi/agent）
  --dsh-home <dir>        本地 DSH 目录（默认 ~/.dsh）
  --zcode-db <file>       本地 ZCode SQLite 文件（默认 ~/.zcode/cli/db/db.sqlite）
  --qoder-cn-home <dir>   本地 Qoder CN 目录（默认 ~/.qoder-cn）
  --qoder-home <dir>      本地 Qoder 目录（默认 ~/.qoder）
  --qoderwork-home <dir>  本地 QoderWork 目录（默认 ~/.qoderworkcn）
  --qwenwork-home <dir>   本地 QwenWork 目录（默认 ~/.qwenworkcn）
  --workbuddy-home <dir>  本地 WorkBuddy 目录（默认 ~/.workbuddy）
  --antigravity-home <dir> 本地 Antigravity 目录（默认 ~/.gemini/antigravity）
  --gemini-home <dir>     本地 Gemini CLI 目录（默认 ~/.gemini）
  --json                  输出机器可读结果
  -h, --help              显示帮助

Pirten 登录态：优先 PIRTEN_AUTH_TOKEN 或 --auth-token-file；未提供时读取本机浏览器里 free.pirten.com 的 auth_token。
模型优先级：CLI > QUALITY_REPAIR_* 环境变量 > Magpie 插件 Options > 内置默认值；只接受 Pirten 自有模型。`)
}

export function qualityRecordKey(record) {
  const base = [
    record.recorded_at || "",
    record.judged_at || "",
    record.reason_code || "",
    record.user_turns ?? "",
    record.assistant_turns ?? "",
  ]
  if (record.session_id && (
    record.reason_code === "local_few_user_turns"
    || record.reason_code === "local_short_trajectory"
    || record.reason_code === "local_boost_candidate"
    || record.reason_code === "direct"
  )) {
    return [record.reason_code, record.session_id, record.recorded_at || "", record.user_turns ?? "", record.assistant_turns ?? ""].join("|")
  }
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
} = {}) {
  const allowed = reasonCodes instanceof Set ? reasonCodes : new Set(reasonCodes || REPAIRABLE_REASON_CODES)
  return dedupeQualityRecords(records).filter((record) => {
    if (record.retracted === true) return false
    if (!allowed.has(record.reason_code)) return false
    if (record.verdict !== "fail") return false
    if (recordedAt && record.recorded_at !== recordedAt) return false
    return true
  })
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
  if (summary.historyBase) return false
  if (summary.forkedFrom) return false
  // 自动补全使用 Responses，不能接管 Gemini 分组的会话。
  const lastModel = summary.lastModel || summary.models?.at(-1)
  if (!anyModel && lastModel?.split("/").at(-1) === NEON_ID) return false
  if (!anyModel && Array.isArray(summary.models) && summary.models.length > 0 && !summary.models.some(isPirtenModelRef)) {
    return false
  }
  return true
}

export function summarizeRollout(file, { pirtenOnly = false } = {}) {
  let rawText = ""
  try {
    rawText = readFileSync(file, "utf8")
  } catch {
    rawText = ""
  }
  if (pirtenOnly && rawText && CODEX_HAS_MODEL_RE.test(rawText) && !CODEX_PIRTEN_MODEL_RE.test(rawText)) {
    return null
  }
  const rows = []
  let skippedLastActivityAt = ""
  if (rawText) {
    for (const line of rawText.split(/\r?\n/)) {
      if (!line.trim()) continue
      // Fast-skip heavy encrypted_content reasoning rows: they do not affect turn counts or tool pairing.
      if (CODEX_SKIP_REASONING_RE.test(line) && !/session_blocked_by_cyber_policy/i.test(line) && line.includes('"response_item"')) {
        const tsMatch = line.match(CODEX_RAW_TIMESTAMP_RE)
        if (tsMatch && (!skippedLastActivityAt || tsMatch[1] > skippedLastActivityAt)) {
          skippedLastActivityAt = tsMatch[1]
        }
        continue
      }
      // Fast-extract large function_call_output rows without JSON.parsing huge stdout payloads.
      if (line.length > 4096 && CODEX_FAST_TOOL_OUT_RE.test(line) && line.includes('"response_item"') && !/session_blocked_by_cyber_policy/i.test(line)) {
        const callIdMatch = line.match(CODEX_CALL_ID_RE)
        if (callIdMatch) {
          const tsMatch = line.match(CODEX_RAW_TIMESTAMP_RE)
          rows.push({
            timestamp: tsMatch ? tsMatch[1] : "",
            type: "response_item",
            payload: { type: "function_call_output", call_id: callIdMatch[1] },
          })
          continue
        }
      }
      try {
        const value = JSON.parse(line)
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
            lastAgentLength: String(payload.last_agent_message || "").length,
          })
        }
      }
      continue
    }
    if (row.type !== "response_item") continue
    const role = turns.has(row) ? "assistant" : payload.role
    const text = contentText(payload.content)
    if (/session_blocked_by_cyber_policy/i.test(text)) blocked = true
    if (role === "user") {
      if (payload.type !== "message" || !isRealUser(text)) continue
      const meaningful = isMeaningfulUser(text)
      realUserTurns++
      if (meaningful) meaningfulUserTurns++
      pendingUser = { real: true, meaningful, countedForPirten: false }
      flushPendingUser(currentModel)
    } else if (turns.has(row)) {
      assistantTurns++
      if (isPirtenModelRef(currentModel)) {
        pirtenAssistantTurns++
        flushPendingUser(currentModel)
      }
    } else {
      continue
    }
    const time = ts ? Date.parse(ts) : Number.NaN
    events.push({ role, text, time: Number.isFinite(time) ? time : 0 })
    if (role === "assistant") lastAssistantAt = ts || lastAssistantAt
  }
  sessionId = fileSessionId || metaSessionId
  const firstUserEvent = events.find((event) => event.role === "user")
  const firstUser = firstUserEvent
    ? firstUserEvent.text.replace(/\s+/g, " ").trim().slice(0, 80)
    : ""
  const models = [...modelSet].filter(Boolean)
  const pirtenModels = models.filter(isPirtenModelRef)
  const pairing = toolPairing(rows, { ignoreUnpaired: true })
  return {
    client: "codex",
    resumable: true,
    file,
    sessionId,
    metaSessionId,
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

function fileNameSessionId(file) {
  return basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1] || ""
}

function compactSummaryForCache(summary) {
  if (!summary) return null
  return {
    ...summary,
    events: Array.isArray(summary.events)
      ? summary.events.map((ev) => ({
          role: ev.role,
          time: ev.time,
          text: typeof ev.text === "string" && ev.text.length > 120 ? ev.text.slice(0, 120) : (ev.text || ""),
        }))
      : [],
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

export function scanRollouts(codexHome, {
  claudeHome = "",
  client = "all",
  clients = null,
  agentLocations = null,
  sessionId = "",
  minMtimeMs = 0,
  pirtenOnly = false,
  stats = null,
  cache = null,
} = {}) {
  const selectedClients = Array.isArray(clients) && clients.length
    ? clients
    : parseClientList(client)
  const locations = {
    ...(agentLocations || {}),
    ...(codexHome ? { codex: codexHome } : {}),
    ...(claudeHome ? { claude: claudeHome } : {}),
  }
  const bump = (key) => { if (stats) stats[key] = (stats[key] || 0) + 1 }
  const results = []
  if (selectedClients.includes("codex") && locations.codex) {
    const roots = [join(locations.codex, "sessions"), join(locations.codex, "archived_sessions")]
    const files = [...new Set(roots.flatMap(walkJsonl))]
    const matchingFiles = sessionId ? files.filter((file) => fileNameSessionId(file) === sessionId) : files
    for (const file of matchingFiles) {
      bump("filesChecked")
      let st = null
      try { st = lstatSync(file) } catch { continue }
      if (minMtimeMs > 0 && !sessionId && st.mtimeMs < minMtimeMs) {
        bump("mtimePruned")
        continue
      }
      const cacheKey = `codex\0${file}`
      const tryEntry = (entry) => {
        if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) return undefined
        if (entry.summary) {
          bump("cacheHits")
          if (pirtenOnly && !sessionId && entry.hasPirten === false) {
            bump("modelPruned")
            return null
          }
          return entry.summary
        }
        if (pirtenOnly && !sessionId && entry.hasPirten === false) {
          bump("cacheHits")
          bump("modelPruned")
          return null
        }
        return undefined
      }
      let summary = tryEntry(cache?.get?.(cacheKey))
      if (summary === undefined) summary = tryEntry(CODEX_SUMMARY_CACHE.get(cacheKey))
      if (summary === undefined) {
        bump("filesParsed")
        summary = summarizeRollout(file, { pirtenOnly: pirtenOnly && !sessionId })
        if (!summary) {
          bump("modelPruned")
          const prunedEntry = { mtimeMs: st.mtimeMs, size: st.size, hasPirten: false, summary: null }
          codexCacheSet(cacheKey, prunedEntry)
          cache?.set?.(cacheKey, prunedEntry)
          continue
        }
        const hasPirten = Boolean(
          (summary.pirtenModels?.length > 0)
          || (summary.pirtenAssistantTurns > 0)
          || !(summary.models?.length > 0),
        )
        const entry = { mtimeMs: st.mtimeMs, size: st.size, hasPirten, summary }
        codexCacheSet(cacheKey, entry)
        cache?.set?.(cacheKey, entry)
      }
      if (summary?.sessionId && (!sessionId || summary.sessionId === sessionId)) {
        results.push(summary)
      }
    }
  }
  const otherClients = selectedClients.filter((item) => item !== "codex")
  if (otherClients.length) {
    results.push(...scanOtherAgentSummaries(locations, otherClients, {
      sessionId,
      minMtimeMs,
      pirtenOnly,
      stats,
      cache,
    }))
  }
  return results
}

function snapshotAt(summary, cutoffMs) {
  let userTurns = 0
  let assistantTurns = 0
  let lastAssistantMs = 0
  let afterUser = 0
  for (const event of summary.events) {
    if (event.time > cutoffMs) {
      if (event.role === "user") afterUser++
      continue
    }
    if (event.role === "user") userTurns++
    else if (event.role === "assistant") {
      assistantTurns++
      if (event.time > lastAssistantMs) lastAssistantMs = event.time
    }
  }
  return { userTurns, assistantTurns, lastAssistantMs, afterUser }
}

export function matchRecordToRollouts(record, rollouts, {
  toleranceMs = DEFAULT_MATCH_TOLERANCE_MS,
  exactOnly = false,
} = {}) {
  const recordedMs = Date.parse(record.recorded_at || "")
  if (!Number.isFinite(recordedMs)) return { status: "unmatched", candidates: [] }
  const eligible = (rollouts || []).filter(isAutoMatchCandidate)
  // The quality recorder stamps `recorded_at` from the same completion event
  // as `task_complete`, so exact completion times are the strongest identity
  // signal available without a session ID.
  const completionMatches = []
  for (const summary of eligible) {
    for (const completion of summary.taskCompletes || []) {
      const delta = Math.abs(completion.time - recordedMs)
      if (delta <= DEFAULT_COMPLETION_TOLERANCE_MS) {
        completionMatches.push({ summary, completion, deltaMs: delta })
      }
    }
  }
  if (completionMatches.length === 1) {
    const { summary, deltaMs } = completionMatches[0]
    const snapshot = snapshotAt(summary, recordedMs)
    if (snapshot.userTurns === Number(record.user_turns)) {
      if (hasLaterCompletedUser(summary, recordedMs)) {
        return { status: "already_remediated", summary, snapshot, matchType: "task_complete", deltaMs, candidates: completionMatches }
      }
      return { status: "matched", summary, snapshot, matchType: "task_complete", deltaMs, candidates: completionMatches }
    }
    return { status: "unmatched", candidates: completionMatches }
  }
  if (completionMatches.length > 1) {
    return { status: "ambiguous", candidates: completionMatches }
  }
  if (exactOnly) return { status: "unmatched", candidates: [] }
  const matches = []
  for (const summary of eligible) {
    // Quality is recorded shortly after the session stops. Compare the
    // recorded turn counts against that historical snapshot and require the
    // last assistant message to be close to recorded_at. This avoids matching
    // an older session that merely happens to have the same turn count.
    const snapshot = snapshotAt(summary, recordedMs)
    if (snapshot.userTurns !== Number(record.user_turns)) continue
    if (!snapshot.lastAssistantMs) continue
    if (snapshot.assistantTurns !== Number(record.assistant_turns)) continue
    const delta = Math.abs(snapshot.lastAssistantMs - recordedMs)
    if (delta > toleranceMs) continue
    matches.push({ summary, snapshot, deltaMs: delta })
  }
  matches.sort((a, b) => a.deltaMs - b.deltaMs)
  if (matches.length === 0) return { status: "unmatched", candidates: [] }
  if (matches.length > 1) return { status: "ambiguous", candidates: matches }
  const { summary, snapshot, deltaMs } = matches[0]
  if (hasLaterCompletedUser(summary, recordedMs)) {
    return { status: "already_remediated", summary, snapshot, matchType: "window_fallback", deltaMs, candidates: matches }
  }
  return { status: "matched", summary, snapshot, matchType: "window_fallback", deltaMs, candidates: matches }
}

function hasLaterCompletedUser(summary, recordedMs) {
  const completions = (summary.taskCompletes || []).map((item) => item.time).filter((time) => time > recordedMs)
  if (completions.length === 0) return false
  return completions.some((completion) => (
    summary.events.some((event) => event.role === "user" && event.time > recordedMs && event.time < completion)
  ))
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
  if (!raw || typeof raw !== "object" || raw.version !== STATE_VERSION || typeof raw.records !== "object") {
    throw new Error(`state file has an unsupported format: ${path}`)
  }
  return raw
}

export function saveState(path, state) {
  writeJsonAtomic(path, state)
}

function statePathFor(opts) {
  if (opts.state) return opts.state
  const base = process.env.LOCALAPPDATA || join(homedir(), ".local", "state")
  return join(base, "magpie-pirten-longrun", "quality-repair-state.json")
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

export function buildResumeArgs({ provider, model, effort, prompt, sessionId }) {
  return [
    "exec", "resume",
    "-m", resolveModel({ provider, model }),
    "--effort", effort,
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

export function buildOpenCodeResumeArgs({ provider, model, prompt, sessionId, opencodeModelPrefix = "" }) {
  const resolved = resolveModel({ provider, model })
  const prefix = String(opencodeModelPrefix || "").trim().replace(/\/+$/, "")
  const targetModel = prefix ? `${prefix}/${resolved}` : resolved
  return [
    "run",
    "--session", sessionId,
    "-m", targetModel,
    prompt,
  ]
}

export function buildPiResumeArgs({ provider, model, effort, prompt, sessionId, file = "" }) {
  const resolved = resolveModel({ provider, model })
  const modelSpec = effort ? `${resolved}:${effort}` : resolved
  return [
    "-p",
    "--session", file || sessionId,
    "--model", modelSpec,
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

function appendRepairEvent(record, sessionId, outcome, detail = "") {
  return {
    recorded_at: record.recorded_at,
    judged_at: record.judged_at,
    reason_code: record.reason_code,
    user_turns: record.user_turns,
    assistant_turns: record.assistant_turns,
    session_id: sessionId,
    outcome,
    detail: String(detail || "").slice(0, 240),
    updated_at: new Date().toISOString(),
  }
}

function hasCompletionAt(summary, recordedMs) {
  return (summary.taskCompletes || []).some(({ time }) => Math.abs(time - recordedMs) <= DEFAULT_COMPLETION_TOLERANCE_MS)
}

export function planRepairs(records, rollouts, opts) {
  const selected = selectRepairRecords(records, { recordedAt: opts.recordedAt })
  if (opts.session) {
    const summary = rollouts.find((item) => item.sessionId === opts.session)
    if (!summary) return [{ record: selected[0] || {}, status: "unmatched", candidates: [], summary: null }]
    if (selected.length > 1) {
      throw new Error(`--session matches ${selected.length} quality records; pass --recorded-at <ISO>`)
    }
    if (selected.length === 0) throw new Error("no pending few_user_turns record found for --session")
    const record = selected[0]
    const recordedMs = Date.parse(record.recorded_at)
    if (!hasCompletionAt(summary, recordedMs)) {
      const matchesRetracted = dedupeQualityRecords(records).some((row) => (
        row.retracted === true && REPAIRABLE_REASON_CODES.has(row.reason_code) && row.verdict === "fail"
        && hasCompletionAt(summary, Date.parse(row.recorded_at))
      ))
      const matchesOther = rollouts.some((item) => isAutoMatchCandidate(item) && hasCompletionAt(item, recordedMs))
      if (matchesRetracted || matchesOther) {
        return [{ record, status: "unmatched", candidates: [], summary: null }]
      }
    }
    const snapshot = snapshotAt(summary, recordedMs)
    return [{
      record,
      status: hasLaterCompletedUser(summary, recordedMs) ? "already_remediated" : "matched",
      summary,
      snapshot,
      matchType: "explicit_session",
      deltaMs: 0,
      candidates: [{ summary }],
    }]
  }
  const plans = []
  for (const record of selected) {
    const match = matchRecordToRollouts(record, rollouts, {
      toleranceMs: opts.matchToleranceMs,
      exactOnly: opts.exactOnly,
    })
    plans.push({ record, ...match })
  }
  return plans
}

export function planLocalScans(rollouts, opts = {}, nowMs = Date.now()) {
  const anyModel = Boolean(opts.anyModel)
  const minAssistants = opts.minAssistants ?? DEFAULT_SCAN_MIN_ASSISTANTS
  const maxAssistants = opts.maxAssistants > 0 ? opts.maxAssistants : (anyModel ? 99 : 0)
  const minUsers = opts.minUsers > 0 ? opts.minUsers : 1
  const explicitMaxUsers = opts.maxUsers > 0
  const maxUsers = explicitMaxUsers ? opts.maxUsers : (anyModel ? 8 : 1)
  const detectShortTrajectory = !anyModel && !explicitMaxUsers && opts.includeShortTrajectory !== false
  const sinceCutoff = opts.sinceHours > 0 ? nowMs - opts.sinceHours * 60 * 60 * 1000 : 0
  const effectiveAssistantTurns = (summary, fallback) => (
    !anyModel
    && typeof summary.pirtenAssistantTurns === "number"
    && (summary.pirtenAssistantTurns > 0 || (Array.isArray(summary.models) && summary.models.length > 0))
      ? summary.pirtenAssistantTurns
      : fallback
  )
  const candidates = (rollouts || []).filter((summary) => {
    if (!isAutoMatchCandidate(summary, { anyModel })) return false
    if (opts.session && summary.sessionId !== opts.session) return false
    if (!(summary.taskCompletes?.length > 0)) return false
    const totalMeaningfulUsers = summary.meaningfulUserTurns ?? summary.events.filter((event) => event.role === "user").length
    const pirtenUsers = typeof summary.pirtenMeaningfulUserTurns === "number"
      ? summary.pirtenMeaningfulUserTurns
      : totalMeaningfulUsers
    const totalAssistants = summary.assistantTurns ?? summary.events.filter((event) => event.role === "assistant").length
    const pirtenAssistants = typeof summary.pirtenAssistantTurns === "number"
      ? summary.pirtenAssistantTurns
      : totalAssistants
    if (!anyModel && Array.isArray(summary.models) && summary.models.length > 0 && pirtenAssistants <= 0 && !(summary.pirtenModels?.length > 0)) {
      return false
    }
    const effectiveUsers = anyModel
      ? totalMeaningfulUsers
      : (pirtenUsers > 0 ? pirtenUsers : totalMeaningfulUsers)
    const effectiveAssistants = effectiveAssistantTurns(summary, totalAssistants)
    if (effectiveAssistants < minAssistants) return false
    if (maxAssistants > 0 && effectiveAssistants > maxAssistants) return false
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
    const totalMeaningfulUsers = summary.meaningfulUserTurns ?? summary.events.filter((event) => event.role === "user").length
    const pirtenUsers = typeof summary.pirtenMeaningfulUserTurns === "number" && summary.pirtenMeaningfulUserTurns > 0
      ? summary.pirtenMeaningfulUserTurns
      : totalMeaningfulUsers
    const effectiveUsers = anyModel ? totalMeaningfulUsers : pirtenUsers
    const totalAssistants = summary.assistantTurns ?? summary.events.filter((event) => event.role === "assistant").length
    const assistants = effectiveAssistantTurns(summary, totalAssistants)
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
  const summary = (rollouts || []).find((item) => item.sessionId === opts.session)
  if (!summary) {
    return [{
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
    }]
  }
  const users = summary.meaningfulUserTurns ?? summary.events.filter((event) => event.role === "user").length
  const assistants = summary.assistantTurns ?? summary.events.filter((event) => event.role === "assistant").length
  return [{
    record: {
      recorded_at: summary.lastActivityAt || summary.lastAssistantAt || "",
      judged_at: "",
      reason_code: "direct",
      user_turns: users,
      assistant_turns: assistants,
      session_id: summary.sessionId,
    },
    status: "matched",
    summary,
    matchType: "direct",
    deltaMs: 0,
    candidates: [{ summary }],
  }]
}

function preflight(match, opts) {
  const summary = match.summary
  if (!summary) return "no matching rollout"
  const client = summary.client || "codex"
  if (hasCargoManifest(summary.cwd)) return "Rust project (Cargo.toml)"
  if (!RESUMABLE_CLIENTS.has(client)) {
    return `client "${client}" is read-only (no headless Pirten resume CLI; use quality-slices.mjs to export/slice)`
  }
  const isShortTrajectory = match.record?.reason_code === "short_trajectory"
    || match.record?.reason_code === "local_short_trajectory"
  if (!opts.direct && !opts.anyModel && !isShortTrajectory && Number(match.record?.user_turns) !== 1) {
    return `one short turn only repairs user_turns=1 (got ${match.record?.user_turns ?? "unknown"})`
  }
  if (match.status === "ambiguous") return `ambiguous match (${match.candidates.length} candidates)`
  if (match.status === "already_remediated") return "already has a completed user follow-up after recorded_at"
  if (summary.taskOpen) return "session still has an active task"
  if (summary.unmatchedToolCalls > 0) {
    return `session has ${summary.unmatchedToolCalls} unmatched tool call(s) (Missing tool result risk)`
  }
  if (summary.orphanToolOutputs > 0) {
    return `session has ${summary.orphanToolOutputs} orphan tool output(s)`
  }
  if (summary.blocked) return "session is blocked by cyber policy"
  if (!existsSync(summary.file)) return "rollout file missing"
  const info = lstatSync(summary.file)
  if (!info.isFile() || info.isSymbolicLink()) return "rollout is not a regular file"
  const tokens = summary.lastInputTokens > 0
    ? summary.lastInputTokens
    : ((client === "opencode" || client === "zcode") ? 0 : estimateInputTokens(summary.file))
  if (tokens > opts.maxInputTokens) return `estimated context ${tokens} exceeds limit ${opts.maxInputTokens}`
  return ""
}

export function buildPrompt(opts, random, match = null) {
  const needsDepthBoost = Boolean(
    match
    && !opts.explicitPrompts
    && (
      match.record?.reason_code === "short_trajectory"
      || match.record?.reason_code === "local_short_trajectory"
      || (Number.isFinite(Number(match.record?.assistant_turns)) && Number(match.record?.assistant_turns) < SHORT_TRAJECTORY_THRESHOLD - 1)
    ),
  )
  const pool = needsDepthBoost
    ? [...DEFAULT_SHORT_TRAJECTORY_PROMPTS]
    : Array.isArray(opts.prompts) && opts.prompts.length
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

function ensureUnarchived(match, opts) {
  if ((match.summary.client || "codex") !== "codex") return ""
  const normalized = String(match.summary.file || "").replace(/\\/g, "/")
  if (!normalized.includes("/archived_sessions/")) return ""
  const result = spawnCli(opts.codex, ["unarchive", match.summary.sessionId], {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (result.error) return String(result.error.message || result.error)
  if (result.status !== 0) return String(result.stderr || result.stdout || `unarchive exit ${result.status}`).trim()
  return ""
}

function executeResume(match, opts, deps = {}) {
  const prompt = buildPrompt(opts, deps.random, match)
  const client = match.summary.client || "codex"
  let bin = opts.codex
  let args
  if (client === "claude") {
    bin = opts.claude
    args = buildClaudeResumeArgs({
      provider: opts.provider,
      model: opts.model,
      effort: opts.effort,
      prompt,
      sessionId: match.summary.sessionId,
    })
  } else if (client === "opencode") {
    bin = opts.opencode
    args = buildOpenCodeResumeArgs({
      provider: opts.provider,
      model: opts.model,
      prompt,
      sessionId: match.summary.sessionId,
      opencodeModelPrefix: opts.opencodeModelPrefix,
    })
  } else if (client === "pi") {
    bin = opts.pi
    args = buildPiResumeArgs({
      provider: opts.provider,
      model: opts.model,
      effort: opts.effort,
      prompt,
      sessionId: match.summary.sessionId,
      file: match.summary.file,
    })
  } else {
    args = buildResumeArgs({
      provider: opts.provider,
      model: opts.model,
      effort: opts.effort,
      prompt,
      sessionId: match.summary.sessionId,
    })
  }
  const started = Date.now()
  const result = spawnCli(bin, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    cwd: match.summary.cwd && existsSync(match.summary.cwd) ? match.summary.cwd : undefined,
  })
  return { result, args, bin, prompt, elapsedMs: Date.now() - started }
}

function verifyNewUserTurn(before, match, opts) {
  const client = match.summary.client || "codex"
  const after = scanRollouts(opts.sessionsDir, {
    claudeHome: opts.claudeHome,
    clients: [client],
    agentLocations: opts.agentLocations,
    sessionId: match.summary.sessionId,
  }).find((item) => item.sessionId === match.summary.sessionId)
  if (!after) return { added: false }
  const beforeUsers = before.events.filter((event) => event.role === "user").length
  const afterUsers = after.events.filter((event) => event.role === "user").length
  return { added: afterUsers > beforeUsers, after }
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
  if (opts.accountKey) {
    opts.browserProfile = resolveProfileForKey(opts.accountKey, {
      pluginOptionsFile: opts.pluginOptionsFile || "",
      env,
    }).profile
  } else if (opts.session && !opts.browserProfile && !opts.allAccounts && !opts.authTokenFile
    && !(opts.authTokenFiles && opts.authTokenFiles.length) && !opts.authToken) {
    const sessionBound = resolveProfileForSession(opts.session, {
      pluginOptionsFile: opts.pluginOptionsFile || "",
      env,
    })
    if (sessionBound?.profile) opts.browserProfile = sessionBound.profile
  }
  const statePath = statePathFor(opts)
  const scan = deps.scanRollouts || scanRollouts
  const loadQuality = deps.fetchQuality || fetchQuality
  const unarchive = deps.ensureUnarchived || ensureUnarchived
  const resume = deps.executeResume || executeResume
  const verifyTurn = deps.verifyNewUserTurn || verifyNewUserTurn
  const lock = deps.acquireLock || acquireLock
  let releaseRunLock = () => {}
  if (opts.apply) {
    mkdirSync(dirname(statePath), { recursive: true })
    releaseRunLock = lock(statePath)
  }
  try {
    const state = loadState(statePath)
    const nowMs = deps.now ? deps.now() : Date.now()
    const realClock = !deps.now || Math.abs(nowMs - Date.now()) < 24 * 3_600_000
    const scanCachePath = opts.scanCache && !deps.scanRollouts
      ? join(dirname(statePath), "scan-cache.json")
      : ""
    const scanCache = scanCachePath ? createScanCache(scanCachePath) : null
    const scanStats = { filesChecked: 0, filesParsed: 0, cacheHits: 0, mtimePruned: 0, modelPruned: 0 }
    let scanMs = 0
    const rollouts = ({ minMtimeMs = 0, pirtenOnly = false } = {}) => {
      const scanStarted = Date.now()
      const safeMinMtime = realClock && minMtimeMs > 0 && minMtimeMs <= Date.now() ? minMtimeMs : 0
      try {
        if (opts.session && opts.clients.length > 1) {
          for (const client of opts.clients) {
            const found = scan(opts.sessionsDir, {
              claudeHome: opts.claudeHome,
              client,
              clients: [client],
              agentLocations: opts.agentLocations,
              sessionId: opts.session,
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
          sessionId: opts.session,
          minMtimeMs: safeMinMtime,
          pirtenOnly: pirtenOnly && !opts.session,
          stats: scanStats,
          cache: scanCache,
        })
      } finally {
        scanMs += Math.max(0, Date.now() - scanStarted)
        scanCache?.flush()
      }
    }
    let plans
    if (opts.direct) {
      plans = planDirectRepair(rollouts(), opts)
    } else if (opts.scanLocal) {
      const minMtimeMs = opts.sinceHours > 0
        ? Math.max(0, nowMs - opts.sinceHours * 3_600_000 - 60_000)
        : 0
      plans = planLocalScans(rollouts({ minMtimeMs, pirtenOnly: !opts.anyModel }), opts, nowMs)
    } else {
      const records = await loadQuality(opts)
      const selectedRecords = selectRepairRecords(records, { recordedAt: opts.recordedAt })
      if (selectedRecords.length || opts.session) {
        const recordedTimes = selectedRecords
          .map((r) => Date.parse(r.recorded_at || ""))
          .filter((ms) => Number.isFinite(ms) && ms > 0)
        const minMtimeMs = recordedTimes.length && !opts.session
          ? Math.max(0, Math.min(...recordedTimes) - opts.matchToleranceMs - 60_000)
          : 0
        plans = planRepairs(records, rollouts({ minMtimeMs, pirtenOnly: !opts.session }), opts)
      } else {
        plans = []
      }
    }
    const results = []
    let applied = 0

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
      }
    }

    for (const plan of plans) {
      const key = qualityRecordKey(plan.record)
      const prior = state.records[key]
      if (prior && prior.outcome !== "failed") {
        if (prior.outcome === "running" && opts.retryFailed) {
          const since = Date.parse(prior.updated_at || "")
          const alreadyAdded = Number.isFinite(since) && (plan.summary?.events || [])
            .some((event) => event.role === "user" && event.time > since)
          if (alreadyAdded) {
            if (opts.apply) {
              state.records[key] = appendRepairEvent(plan.record, prior.session_id || plan.summary?.sessionId || "", "partial", "stale running state already has a new user turn; inspect before retry")
              saveState(statePath, state)
            }
            results.push({ key, status: "partial", reason: "stale running state already has a new user turn", sessionId: prior.session_id || plan.summary?.sessionId || "", ...auditFields(plan) })
            continue
          }
        } else {
          results.push({ key, status: "skipped", reason: `state=${prior.outcome}`, sessionId: prior.session_id || "", ...auditFields(plan) })
          continue
        }
      }
      if (prior?.outcome === "failed" && !opts.retryFailed) {
        results.push({ key, status: "skipped", reason: "state=failed (pass --retry-failed to retry)", sessionId: prior.session_id || "", ...auditFields(plan) })
        continue
      }
      if (!opts.session && plan.status !== "matched") {
        const reason = plan.status === "already_remediated"
          ? "already has a completed user follow-up after recorded_at"
          : plan.status === "ambiguous"
            ? "mapping has multiple candidates; pass --session <uuid> --recorded-at <ISO>"
            : "no unique rollout match; pass --session <uuid> --recorded-at <ISO>"
        results.push({
          key,
          status: plan.status,
          reason,
          sessionId: plan.summary?.sessionId || "",
          ...auditFields(plan),
        })
        continue
      }
      if (!opts.session && plan.summary?.metaSessionId && plan.summary.metaSessionId !== plan.summary.sessionId) {
        results.push({
          key,
          status: "ambiguous",
          reason: "rollout belongs to a subagent; pass --session only after checking its file UUID",
          sessionId: plan.summary.sessionId,
          ...auditFields(plan),
        })
        continue
      }
      const block = preflight(plan, opts)
      if (block) {
        results.push({ key, status: plan.status === "matched" ? "skipped" : plan.status, reason: block, sessionId: plan.summary?.sessionId || "", ...auditFields(plan) })
        continue
      }
      if (!opts.apply) {
        results.push({ key, status: "would_apply", sessionId: plan.summary.sessionId, ...auditFields(plan) })
        continue
      }
      if (applied >= opts.limit) {
        results.push({ key, status: "deferred", reason: `limit=${opts.limit}`, sessionId: plan.summary.sessionId, ...auditFields(plan) })
        continue
      }
      applied++
      state.records[key] = appendRepairEvent(plan.record, plan.summary.sessionId, "running")
      saveState(statePath, state)
      try {
        const unarchiveError = unarchive(plan, opts)
        if (unarchiveError) throw new Error(`unarchive failed: ${unarchiveError}`)
        const runResult = resume(plan, opts, deps)
        const commandStdout = runResult.result?.stdout || ""
        const commandStderr = runResult.result?.stderr || ""
        const code = runResult.result?.status
        const verified = verifyTurn(plan.summary, plan, opts)
        const addedUser = verified === true || verified?.added === true
        const timeout = runResult.result?.error?.code === "ETIMEDOUT" || runResult.result?.signal === "SIGTERM"
        const errorDetail = timeout
          ? `timeout after ${opts.timeoutMs}ms`
          : runResult.result?.error
            ? String(runResult.result.error.message || runResult.result.error)
            : code !== 0
              ? (commandStderr || commandStdout || `exit ${code}`).trim()
              : ""
        if (addedUser && code === 0 && !errorDetail) {
          state.records[key] = appendRepairEvent(plan.record, plan.summary.sessionId, "applied", `elapsed=${runResult.elapsedMs}ms`)
          results.push({ key, status: "applied", sessionId: plan.summary.sessionId, ...auditFields(plan) })
        } else if (addedUser) {
          const detail = `user turn written; inspect before retry${errorDetail ? `: ${errorDetail}` : ""}`.slice(0, 240)
          state.records[key] = appendRepairEvent(plan.record, plan.summary.sessionId, "partial", detail)
          results.push({ key, status: "partial", reason: detail, sessionId: plan.summary.sessionId, ...auditFields(plan) })
        } else if (errorDetail) {
          const detail = errorDetail.slice(0, 240)
          state.records[key] = appendRepairEvent(plan.record, plan.summary.sessionId, "failed", detail)
          results.push({ key, status: "failed", reason: detail, sessionId: plan.summary.sessionId, ...auditFields(plan) })
        } else {
          state.records[key] = appendRepairEvent(plan.record, plan.summary.sessionId, "failed", "rollout has no new user turn")
          results.push({ key, status: "failed", reason: "rollout has no new user turn", sessionId: plan.summary.sessionId, ...auditFields(plan) })
        }
        saveState(statePath, state)
      } catch (error) {
        state.records[key] = appendRepairEvent(plan.record, plan.summary.sessionId, "failed", String(error?.message || error))
        saveState(statePath, state)
        results.push({ key, status: "failed", reason: String(error?.message || error), sessionId: plan.summary.sessionId, ...auditFields(plan) })
      }
    }

    const summary = {
      mode: opts.apply ? "apply" : "dry-run",
      source: opts.direct ? "direct" : opts.scanLocal ? (opts.anyModel ? "local-any-model" : "local-scan") : "quality-api",
      client: opts.client,
      clients: opts.clients,
      anyModel: opts.anyModel,
      provider: opts.provider,
      model: resolveModel(opts),
      effort: opts.effort,
      promptPrefix: opts.promptPrefix,
      promptPoolSize: opts.prompts.length,
      exactOnly: opts.exactOnly,
      matchToleranceMs: opts.matchToleranceMs,
      timeoutMs: opts.timeoutMs,
      scanMs,
      scanStats,
      selected: plans.length,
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
      const lines = [`[quality-repair] mode=${summary.mode} source=${summary.source} client=${summary.client} selected=${summary.selected} applied=${summary.applied} would_apply=${summary.wouldApply} skipped=${summary.skipped}${extraCounts} failed=${summary.failed} partial=${summary.partial} unmatched=${summary.unmatched} ambiguous=${summary.ambiguous}`]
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
    releaseRunLock()
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  try {
    const result = await run()
    process.exitCode = result.exitCode
  } catch (error) {
    console.error(`[quality-repair] ${error?.message || error}`)
    process.exitCode = 1
  }
}
