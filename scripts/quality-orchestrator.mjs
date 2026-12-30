#!/usr/bin/env node

import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  DEFAULT_SANDBOX_IMAGE,
  detectContainerRuntime,
  normalizeContainerEngine,
  normalizeIsolationMode,
} from "../src/container-sandbox.mjs"
import { isPirtenModelRef } from "../src/agent-sessions.mjs"
import {
  DEFAULT_OPTIONS,
  normalizeAccountKeyId,
  normalizeAccountProfiles,
  normalizeBrowserProfileName,
} from "../src/options.mjs"
import {
  fetchPirtenQuality,
  loadAccountProfilesOption,
  resolvePirtenAuthToken,
} from "./pirten-quality.mjs"
import {
  qualityGatePassed,
  normalizeQualityMode,
  normalizeRepoIdentity,
  parseManifest,
} from "./task-runner.mjs"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const TASK_RUNNER_PATH = resolve(SCRIPT_DIR, "task-runner.mjs")
const SETUP_SANDBOX_PATH = resolve(SCRIPT_DIR, "setup-sandbox.mjs")
const STATE_FILE = "orchestrator-state.json"
const PROGRESS_FILE = "progress.json"
const STOP_FILE = "stop.request"
const LOCK_FILE = "orchestrator.lock"
const SUPERVISOR_LOCK_FILE = "supervisor.lock"
const DEFAULT_RETRY_BASE_MS = 30_000
const DEFAULT_RETRY_MAX_MS = 15 * 60 * 1000
const DEFAULT_PROBE_TTL_MS = 5 * 60 * 1000
const DEFAULT_POLL_MS = 5_000
const DEFAULT_STOP_POLL_MS = 50
const DEFAULT_LOCK_STALE_MS = 60_000
const DEFAULT_CLEANUP_IDLE_MS = 24 * 60 * 60 * 1000
const DEFAULT_CLEANUP_MIN_AGE_MS = 60 * 60 * 1000
const DEFAULT_CLEANUP_MAX_REPOS = 32
const TERMINAL_STATUSES = new Set(["completed", "paused", "stopped_gracefully", "failed"])
const ACCOUNT_ENV_KEYS = [
  "PIRTEN_AUTH_TOKEN",
  "PIRTEN_AUTH_TOKEN_FILE",
  "PIRTEN_BROWSER_PROFILE",
  "PIRTEN_NO_BROWSER_CREDS",
  "CODEX_HOME",
]

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))
const nowIso = (now) => new Date(now()).toISOString()

function integerOption(value, field, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === "") return fallback
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${field} must be an integer from ${min} to ${max}`)
  }
  return number
}

function qualityModeOption(value, fallback = "strict") {
  try {
    return normalizeQualityMode(value, fallback)
  } catch {
    throw new Error("qualityMode must be one of: strict, lenient")
  }
}

function configForRound(config, round) {
  const qualityMode = qualityModeOption(round?.qualityMode || config.qualityMode)
  return qualityMode === config.qualityMode ? config : { ...config, qualityMode }
}

function booleanOption(value, fallback) {
  return value === undefined ? fallback : Boolean(value)
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"))
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return null
  return readJson(path)
}

function writeJsonAtomic(path, value, { mode = 0o600 } = {}) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", mode })
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    throw error
  }
}

function readStopRequest(campaignDir, env = process.env) {
  const campaignPath = join(campaignDir, STOP_FILE)
  const configuredPath = String(env?.PIRTEN_QUALITY_STOP_FILE || "").trim()
  const candidates = [campaignPath]
  if (configuredPath) candidates.push(resolve(configuredPath))
  for (const path of [...new Set(candidates)]) {
    if (!existsSync(path)) continue
    let parsed = null
    try { parsed = readStopRequestJson(path) } catch {}
    return {
      requestedAt: parsed?.requestedAt || null,
      reason: parsed?.reason || "stop requested",
      requesterPid: parsed?.requesterPid || null,
      path,
      managed: path === campaignPath,
    }
  }
  return null
}

function readStopRequestJson(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function writeStopRequest(campaignDir, reason = "stop requested by operator", { now = Date.now } = {}) {
  const abs = resolve(campaignDir)
  mkdirSync(abs, { recursive: true })
  const request = {
    reason: String(reason || "stop requested").trim() || "stop requested",
    requestedAt: new Date(now()).toISOString(),
    requesterPid: process.pid,
  }
  writeJsonAtomic(join(abs, STOP_FILE), request)
  return request
}

function archiveStopRequest(campaignDir, stop, now = Date.now) {
  const source = stop?.path || join(campaignDir, STOP_FILE)
  if (!existsSync(source)) return null
  const stamp = new Date(now()).toISOString().replace(/[^0-9A-Za-z._-]/g, "-")
  const target = stop?.managed === false
    ? join(dirname(source), `${basename(source)}.consumed-${stamp}.json`)
    : join(campaignDir, `stop.request.consumed-${stamp}.json`)
  try { renameSync(source, target) } catch { return null }
  return target
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== "ESRCH" && error?.code !== "EINVAL"
  }
}

function accountShardId(accountId) {
  const slug = String(accountId || "account").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 32) || "account"
  const digest = createHash("sha256").update(String(accountId)).digest("hex").slice(0, 10)
  return `${slug}-${digest}`
}

function environmentWithout(env, keys) {
  const normalized = new Set(keys.map((key) => String(key).toUpperCase()))
  const out = {}
  for (const [key, value] of Object.entries(env || {})) {
    if (!normalized.has(key.toUpperCase())) out[key] = value
  }
  return out
}

function accountEnvironment(config, env) {
  const out = environmentWithout(env || {}, ACCOUNT_ENV_KEYS)
  if (config.browserCreds === false) out.PIRTEN_NO_BROWSER_CREDS = "1"
  return out
}

function gateRetryMs(gate) {
  if (!gate) return 0
  if (Number.isFinite(Number(gate.retryAtMs))) return Number(gate.retryAtMs)
  const parsed = Date.parse(gate.retryAt || "")
  return Number.isFinite(parsed) ? parsed : 0
}

function computeBackoff(config, attempts) {
  const base = Math.max(0, Number(config.retryBaseMs) || 0)
  const cap = Math.max(base, Number(config.retryMaxMs) || base)
  if (base <= 0) return 0
  return Math.min(cap, base * (2 ** Math.min(20, Math.max(0, attempts - 1))))
}

function makeGate(kind, message, { nowMs, config, attempts = 1, retryAt = null, requiresHuman = false } = {}) {
  const retryMs = Number.isFinite(Date.parse(retryAt || ""))
    ? Date.parse(retryAt)
    : nowMs + computeBackoff(config, attempts)
  return {
    kind,
    message: String(message || kind),
    attempts,
    retryAt: new Date(retryMs).toISOString(),
    openedAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
    requiresHuman: Boolean(requiresHuman),
  }
}

function parseRetryAt(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  const parsed = Date.parse(value || "")
  return Number.isFinite(parsed) ? parsed : fallback
}

function sanitizeLogMessage(error) {
  return String(error?.message || error || "unknown error").replace(/\s+/g, " ").trim().slice(0, 800)
}

export function parseOrchestratorCli(argv = []) {
  const commands = new Set(["run", "daemon", "supervise", "status", "stop", "cleanup", "resume"])
  const options = {
    command: "run",
    campaign: "",
    config: "",
    tasks: "",
    accountsFile: "",
    rounds: null,
    tasksPerRound: null,
    qualityMode: "strict",
    qualityModeExplicit: false,
    isolation: "",
    autoInstallSandbox: false,
    browserCreds: null,
    pollMs: DEFAULT_POLL_MS,
    restartDelayMs: 5_000,
    maxRestarts: 0,
    reason: "stop requested by operator",
    json: false,
    help: false,
  }
  let start = 0
  if (argv[0] && !argv[0].startsWith("-")) {
    if (!commands.has(argv[0])) throw new Error(`Unknown command: ${argv[0]}`)
    options.command = argv[0]
    start = 1
  }
  for (let index = start; index < argv.length; index++) {
    const arg = argv[index]
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[++index]
    }
    if (arg === "-h" || arg === "--help") options.help = true
    else if (arg === "--campaign") options.campaign = next()
    else if (arg === "--config") options.config = next()
    else if (arg === "--tasks") options.tasks = next()
    else if (arg === "--accounts-file") options.accountsFile = next()
    else if (arg === "--rounds") options.rounds = integerOption(next(), "--rounds", 0, { min: 0 })
    else if (arg === "--tasks-per-round") {
      options.tasksPerRound = integerOption(next(), "--tasks-per-round", 1, { min: 1 })
    } else if (arg === "--quality-mode") {
      options.qualityMode = qualityModeOption(next())
      options.qualityModeExplicit = true
    } else if (arg === "--isolation") {
      options.isolation = normalizeIsolationMode(next(), "host")
    } else if (arg === "--auto-install-sandbox") options.autoInstallSandbox = true
    else if (arg === "--browser-creds") options.browserCreds = true
    else if (arg === "--no-browser-creds") options.browserCreds = false
    else if (arg === "--poll-ms") options.pollMs = integerOption(next(), "--poll-ms", DEFAULT_POLL_MS, { min: 1 })
    else if (arg === "--restart-delay-ms") {
      options.restartDelayMs = integerOption(next(), "--restart-delay-ms", 5_000, { min: 0 })
    } else if (arg === "--max-restarts") {
      options.maxRestarts = integerOption(next(), "--max-restarts", 0, { min: 0 })
    } else if (arg === "--reason") options.reason = next()
    else if (arg === "--json") options.json = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  if (options.help) return options
  if (!options.campaign) throw new Error("--campaign is required")
  if (!["status", "stop", "cleanup", "resume"].includes(options.command) && !options.config && !options.tasks) {
    throw new Error("run/daemon/supervise requires --config or --tasks")
  }
  return options
}

function normalizeSource(raw, { baseDir, campaignDir }) {
  const source = isObject(raw?.source)
    ? raw.source
    : raw?.tasks
      ? { type: "manifest", manifest: raw.tasks }
      : null
  if (!source) throw new Error("config.source is required")
  if (source.type === "manifest") {
    const manifest = String(source.manifest || "").trim()
    if (!manifest) throw new Error("manifest source requires source.manifest")
    return { type: "manifest", manifest: resolve(baseDir, manifest) }
  }
  if (source.type === "github-search") {
    return {
      type: "github-search",
      limit: source.limit === undefined || source.limit === null || source.limit === ""
        ? null
        : integerOption(source.limit, "source.limit", 0, { min: 1 }),
      keywordPreset: String(source.keywordPreset || source.keyword_preset || "general").trim(),
      keywords: Array.isArray(source.keywords)
        ? source.keywords.map((item) => String(item).trim()).filter(Boolean)
        : [],
      perKeyword: integerOption(source.perKeyword, "source.perKeyword", 100, { min: 1 }),
      minStars: integerOption(source.minStars, "source.minStars", 500, { min: 0 }),
      updatedDays: integerOption(source.updatedDays, "source.updatedDays", 365, { min: 0 }),
      maxSizeKb: integerOption(source.maxSizeKb, "source.maxSizeKb", 20_000, { min: 0 }),
      language: String(source.language || "").trim(),
      exclude: Array.isArray(source.exclude) ? source.exclude.map(String).filter(Boolean) : [],
      allowVerifyCmd: Boolean(source.allowVerifyCmd),
    }
  }
  throw new Error(`Unsupported source.type: ${source.type}`)
}

export function normalizeCampaignConfig(raw, {
  campaignDir = "",
  baseDir = "",
  env = process.env,
} = {}) {
  if (!isObject(raw)) throw new Error("campaign config must be an object")
  const campaignInput = String(campaignDir || raw.campaignDir || "").trim()
  if (!campaignInput) throw new Error("campaignDir is required")
  const campaign = resolve(campaignInput)
  const configBase = resolve(String(baseDir || raw.baseDir || campaign))
  const source = normalizeSource(raw, { baseDir: configBase, campaignDir: campaign })
  let accounts = raw.accounts
  let accountProfiles = raw.accountProfiles
  const accountsFile = raw.accountsFile ? resolve(configBase, String(raw.accountsFile)) : ""
  let accountsBaseDir = configBase
  if (!accounts && !accountProfiles && accountsFile) {
    if (!existsSync(accountsFile)) throw new Error(`accounts file not found: ${accountsFile}`)
    const fileValue = readJson(accountsFile)
    accounts = isObject(fileValue) && Array.isArray(fileValue.accounts)
      ? fileValue.accounts
      : isObject(fileValue) && isObject(fileValue.accountProfiles)
        ? fileValue.accountProfiles
        : fileValue
    accountsBaseDir = dirname(accountsFile)
  }
  const concurrency = integerOption(raw.concurrency, "concurrency", 1, { min: 1, max: 32 })
  const maxConcurrency = integerOption(raw.maxConcurrency, "maxConcurrency", 32, { min: 1, max: 32 })
  if (concurrency > maxConcurrency) throw new Error("concurrency must not exceed maxConcurrency")
  const repoLedgerFile = resolve(configBase, String(raw.repoLedgerFile || join("repo-ledger.json")))
  const defaultRepoLedger = raw.repoLedgerFile ? repoLedgerFile : join(campaign, "repo-ledger.json")
  const reposDir = raw.reposDir ? resolve(configBase, String(raw.reposDir)) : join(campaign, "repos")
  const cleanupRaw = isObject(raw.cleanup) ? raw.cleanup : {}
  const defaultIsolation = process.platform === "win32" ? "container" : "host"
  const qualityMode = qualityModeOption(raw.qualityMode)
  return {
    version: 1,
    campaignDir: campaign,
    baseDir: configBase,
    source,
    qualityMode,
    accounts: accounts ?? null,
    accountProfiles: accountProfiles ?? null,
    accountsFile,
    accountsBaseDir,
    pluginOptionsFile: raw.pluginOptionsFile ? resolve(configBase, String(raw.pluginOptionsFile)) : "",
    repoLedgerFile: defaultRepoLedger,
    reposDir,
    model: String(raw.model || DEFAULT_OPTIONS.qualityRepairModel).trim(),
    effort: String(raw.effort || "low").trim(),
    preset: String(raw.preset || raw.source?.preset || "audit").trim(),
    timeoutMs: integerOption(raw.timeoutMs, "timeoutMs", 300_000, { min: 1_000 }),
    qualityTimeBudgetMs: integerOption(raw.qualityTimeBudgetMs, "qualityTimeBudgetMs", 480_000, { min: 1_000 }),
    remoteQualityTimeoutMs: integerOption(raw.remoteQualityTimeoutMs, "remoteQualityTimeoutMs", 60_000, { min: 0 }),
    maxContinuations: integerOption(raw.maxContinuations, "maxContinuations", 16, { min: 0 }),
    maxRetries: integerOption(raw.maxRetries, "maxRetries", 2, { min: 0 }),
    cooldownMs: integerOption(raw.cooldownMs, "cooldownMs", 60_000, { min: 0 }),
    minSessionToolCalls: integerOption(raw.minSessionToolCalls, "minSessionToolCalls", 1, { min: 0 }),
    sandbox: raw.sandbox ? String(raw.sandbox).trim() : "",
    isolation: normalizeIsolationMode(raw.isolation ?? defaultIsolation, defaultIsolation),
    containerEngine: normalizeContainerEngine(raw.containerEngine ?? "auto", "auto"),
    containerImage: String(raw.containerImage || DEFAULT_SANDBOX_IMAGE).trim(),
    containerMemory: String(raw.containerMemory || "4g").trim(),
    containerCpus: String(raw.containerCpus || "2").trim(),
    verifySession: booleanOption(raw.verifySession, true),
    commitChanges: booleanOption(raw.commitChanges, false),
    browserCreds: booleanOption(raw.browserCreds, false),
    probeSummary: booleanOption(raw.probeSummary, true),
    autoInstallSandbox: booleanOption(raw.autoInstallSandbox, false),
    maxRounds: integerOption(raw.maxRounds, "maxRounds", 1, { min: 0 }),
    tasksPerRound: integerOption(raw.tasksPerRound, "tasksPerRound", 0, { min: 0 }),
    concurrency,
    maxConcurrency,
    maxReplacementsPerSlot: integerOption(raw.maxReplacementsPerSlot, "maxReplacementsPerSlot", 3, { min: 0 }),
    pauseAfterFailures: integerOption(raw.pauseAfterFailures, "pauseAfterFailures", 4, { min: 0 }),
    maxUnresolvedRetries: integerOption(raw.maxUnresolvedRetries, "maxUnresolvedRetries", 12, { min: 0 }),
    maxWorkerCrashes: integerOption(raw.maxWorkerCrashes, "maxWorkerCrashes", 5, { min: 0 }),
    retryBaseMs: integerOption(raw.retryBaseMs, "retryBaseMs", DEFAULT_RETRY_BASE_MS, { min: 0 }),
    retryMaxMs: integerOption(raw.retryMaxMs, "retryMaxMs", DEFAULT_RETRY_MAX_MS, { min: 0 }),
    probeTtlMs: integerOption(raw.probeTtlMs, "probeTtlMs", DEFAULT_PROBE_TTL_MS, { min: 0 }),
    stopPollMs: integerOption(raw.stopPollMs, "stopPollMs", DEFAULT_STOP_POLL_MS, { min: 5 }),
    roundPauseMs: integerOption(raw.roundPauseMs, "roundPauseMs", 0, { min: 0 }),
    cleanup: {
      enabled: booleanOption(cleanupRaw.enabled, true),
      idleMs: integerOption(cleanupRaw.idleMs, "cleanup.idleMs", DEFAULT_CLEANUP_IDLE_MS, { min: 1_000 }),
      minAgeMs: integerOption(cleanupRaw.minAgeMs, "cleanup.minAgeMs", DEFAULT_CLEANUP_MIN_AGE_MS, { min: 0 }),
      maxRepos: integerOption(cleanupRaw.maxRepos, "cleanup.maxRepos", DEFAULT_CLEANUP_MAX_REPOS, { min: 0 }),
      keepFailed: booleanOption(cleanupRaw.keepFailed, true),
      tempFiles: booleanOption(cleanupRaw.tempFiles, true),
    },
  }
}

export function resolveOrchestratorAccounts(config, {
  env = process.env,
  loadProfiles = loadAccountProfilesOption,
} = {}) {
  const rawAccounts = config.accounts ?? config.accountProfiles
  let entries = []
  if (Array.isArray(rawAccounts)) {
    entries = rawAccounts.map((entry) => {
      if (!isObject(entry)) throw new Error("accounts entries must be objects")
      return {
        id: entry.id ?? entry.key ?? entry.keySuffix,
        profile: entry.profile ?? entry.browserProfile,
        authTokenFile: entry.authTokenFile || entry.tokenFile || "",
        gatewayKeyFile: entry.gatewayKeyFile || entry.gatewayKey || entry.apiKeyFile || "",
      }
    })
  } else if (isObject(rawAccounts)) {
    entries = Object.entries(rawAccounts).map(([id, value]) => isObject(value)
      ? {
          id,
          profile: value.profile ?? value.browserProfile,
          authTokenFile: value.authTokenFile || value.tokenFile || "",
          gatewayKeyFile: value.gatewayKeyFile || value.gatewayKey || value.apiKeyFile || "",
        }
      : { id, profile: value, authTokenFile: "", gatewayKeyFile: "" })
  } else if (rawAccounts === null || rawAccounts === undefined) {
    const discovered = loadProfiles({
      pluginOptionsFile: config.pluginOptionsFile || "",
      env,
    }) || {}
    entries = Object.entries(discovered).map(([id, profile]) => ({ id, profile, authTokenFile: "" }))
  }
  if (!entries.length) {
    throw new Error("no accounts configured; set accounts/accountProfiles or run pirten-quality --map-accounts")
  }
  const profileMap = {}
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    const id = normalizeAccountKeyId(entry.id, `accounts[${index}].id`)
    const lenient = config.qualityMode === "lenient"
    const profile = lenient && (entry.profile === undefined || entry.profile === null || entry.profile === "")
      ? ""
      : normalizeBrowserProfileName(entry.profile, `accounts[${index}].profile`)
    if (!/^[a-z0-9_-]{4,64}$/i.test(id)) throw new Error(`invalid account id: ${entry.id}`)
    if (profileMap[id]) throw new Error(`duplicate account id: ${id}`)
    profileMap[id] = profile
  }
  const normalizedProfiles = config.qualityMode === "lenient"
    ? (() => {
        const seen = new Map()
        for (const [id, profile] of Object.entries(profileMap)) {
          if (!profile) continue
          if (seen.has(profile)) throw new Error(`accounts ${seen.get(profile)} and ${id} share browser profile ${profile}`)
          seen.set(profile, id)
        }
        return profileMap
      })()
    : normalizeAccountProfiles(profileMap, "accountProfiles")
  const tokenFiles = new Map(entries.map((entry) => {
    const id = normalizeAccountKeyId(entry.id, "accounts.id")
    return [
      id,
      entry.authTokenFile
        ? resolve(config.accountsBaseDir || config.baseDir || config.campaignDir, String(entry.authTokenFile))
        : "",
    ]
  }))
  const gatewayKeyFiles = new Map(entries.map((entry) => {
    const id = normalizeAccountKeyId(entry.id, "accounts.id")
    return [
      id,
      entry.gatewayKeyFile
        ? resolve(config.accountsBaseDir || config.baseDir || config.campaignDir, String(entry.gatewayKeyFile))
        : "",
    ]
  }))
  return Object.entries(normalizedProfiles).map(([id, profile]) => {
    const shardId = accountShardId(id)
    return {
      id,
      keyHint: id,
      profile,
      authTokenFile: tokenFiles.get(id) || null,
      gatewayKeyFile: gatewayKeyFiles.get(id) || null,
      shardId,
      isolatedCodexHome: join(config.campaignDir, "accounts", shardId, "isolated-codex-home"),
    }
  })
}

function readGatewayKeyFile(path) {
  const rawPath = String(path || "").trim()
  if (!rawPath) throw new Error("gateway key file path is empty")
  const abs = resolve(rawPath)
  if (!existsSync(abs)) throw new Error(`gateway key file not found: ${abs}`)
  const key = readFileSync(abs, "utf8").trim()
  if (!key || /\s/.test(key)) {
    throw new Error(`gateway key file must contain exactly one non-empty key: ${abs}`)
  }
  return key
}

export function validateAccountIsolation({ config, accounts }) {
  const list = Array.isArray(accounts) ? accounts : Object.values(accounts || {})
  if (list.length <= 1) return
  if (config.isolation === "off") {
    throw new Error("multi-account isolation requires host or container isolation with isolated CODEX_HOME; refusing isolation=off")
  }
  const seen = new Map()
  for (const account of list) {
    if (!account?.gatewayKeyFile) {
      throw new Error(
        `multi-account isolation requires a distinct Magpie gateway key per account (gatewayKeyFile); account ${account?.id || "unknown"} has none`,
      )
    }
    const key = readGatewayKeyFile(account.gatewayKeyFile)
    const prior = seen.get(key)
    if (prior) {
      throw new Error(
        `accounts ${prior} and ${account.id} use the same Magpie gateway key; each account needs its own gateway key restricted to that provider account`,
      )
    }
    seen.set(key, account.id)
  }
}

function validateAccountReferences(tasks, accounts) {
  for (const task of tasks) {
    if (task.accountId) {
      const normalized = normalizeAccountKeyId(task.accountId, `task "${task.id}".accountId`)
      task.accountId = normalized
      if (!accounts[normalized]) {
        throw new Error(`task "${task.id}" references unknown account "${task.accountId}"`)
      }
    }
  }
}

function loadManifestQueue(config, accounts) {
  if (config.source.type !== "manifest") return []
  const raw = readJson(config.source.manifest)
  const parsed = parseManifest(raw, {
    manifestDir: dirname(config.source.manifest),
    cliDefaults: {
      model: config.model,
      effort: config.effort,
      timeoutMs: config.timeoutMs,
      ...(config.sandbox ? { sandbox: config.sandbox } : {}),
      commitChanges: config.commitChanges,
    },
  })
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : []
  const tasks = parsed.tasks.map((task, index) => {
    const sourceTask = rawTasks[index] || {}
    const preferred = sourceTask.accountId ?? sourceTask.accountKey
    return {
      ...task,
      qualityMode: config.qualityMode,
      ...(preferred ? { accountId: String(preferred).trim() } : {}),
    }
  })
  validateAccountReferences(tasks, accounts)
  return tasks
}

function emptySummary() {
  return {
    roundsCompleted: 0,
    tasksDone: 0,
    tasksFailed: 0,
    replacements: 0,
    workerCrashes: 0,
  }
}

function createCampaignState({ campaignDir, config, accounts, now }) {
  const accountState = {}
  for (const account of accounts) {
    accountState[account.id] = {
      ...account,
      gate: null,
      probe: null,
      demandConcurrency: config.concurrency,
      maxConcurrency: 0,
    }
  }
  const state = {
    version: 1,
    campaignDir,
    qualityMode: config.qualityMode,
    createdAt: new Date(now()).toISOString(),
    updatedAt: new Date(now()).toISOString(),
    status: "running",
    statusReason: "",
    config,
    accounts: accountState,
    queue: [],
    queueInitialized: false,
    usedRepoKeys: [],
    usedTaskIds: [],
    source: {
      type: config.source.type,
      exhausted: false,
      generatedCount: 0,
    },
    gates: {
      sandbox: null,
      source: null,
      failure: null,
    },
    activeRound: null,
    rounds: [],
    roundSequence: 0,
    summary: emptySummary(),
    stop: null,
    stopReason: "",
    stopDecision: "",
    nextWakeAt: null,
    lastError: null,
    events: [],
  }
  rebalanceAccountConcurrency(state, config)
  return state
}

function rebalanceAccountConcurrency(state, config) {
  const ready = Object.values(state.accounts || {}).filter((account) => !account.gate)
  const wants = new Map(ready.map((account) => {
    const demand = Math.max(1, Number(account.demandConcurrency) || 1)
    return [account.id, demand]
  }))
  const allocated = new Map(ready.map((account) => [account.id, 0]))
  let budget = Math.max(1, Number(config.maxConcurrency) || 32)
  let progressed = true
  while (budget > 0 && progressed) {
    progressed = false
    for (const account of ready) {
      if (budget <= 0) break
      if ((allocated.get(account.id) || 0) >= (wants.get(account.id) || 0)) continue
      allocated.set(account.id, (allocated.get(account.id) || 0) + 1)
      budget--
      progressed = true
    }
  }
  for (const account of Object.values(state.accounts || {})) {
    if (account.gate) {
      account.maxConcurrency = 0
    } else {
      account.maxConcurrency = allocated.get(account.id) || 0
    }
  }
}

function addEvent(state, type, now, details = {}) {
  const event = { at: new Date(now()).toISOString(), type, ...details }
  state.events = [...(state.events || []).slice(-299), event]
  if (event.message) process.stderr.write(`[quality-orchestrator] ${event.message}\n`)
  return event
}

function progressSnapshot(state) {
  const blockedAccounts = Object.values(state.accounts)
    .filter((account) => account.gate)
    .map((account) => ({ id: account.id, profile: account.profile, gate: account.gate }))
  return {
    version: 1,
    campaignDir: state.campaignDir,
    qualityMode: state.config?.qualityMode || "strict",
    status: state.status,
    statusReason: state.statusReason,
    updatedAt: state.updatedAt,
    owner: state.owner || null,
    activeRound: state.activeRound?.roundId || null,
    activeRoundStatus: state.activeRound?.status || null,
    roundsCompleted: state.rounds.length,
    queueRemaining: state.queue.length,
    sourceExhausted: state.source.exhausted,
    gates: {
      sandbox: state.gates.sandbox,
      source: state.gates.source,
      failure: state.gates.failure,
      remote_quality: state.gates.remote_quality || null,
      blockedAccounts,
    },
    summary: state.summary,
    lastRoundSummary: state.lastRoundSummary || null,
    lastCleanup: state.lastCleanup || null,
    lastError: state.lastError,
    nextWakeAt: state.nextWakeAt,
  }
}

export function saveCampaignState(campaignDir, state, { now = Date.now } = {}) {
  state.updatedAt = new Date(now()).toISOString()
  writeJsonAtomic(join(campaignDir, STATE_FILE), state)
  writeJsonAtomic(join(campaignDir, PROGRESS_FILE), progressSnapshot(state))
  return state
}

export function loadCampaignState(campaignDir) {
  const path = join(resolve(campaignDir), STATE_FILE)
  if (!existsSync(path)) return null
  const state = readJson(path)
  if (!isObject(state) || state.version !== 1 || !isObject(state.accounts)) {
    throw new Error(`Invalid orchestrator state: ${path}`)
  }
  return state
}

function repoKeysFromLedger(file) {
  if (!file || !existsSync(file)) return []
  try {
    const ledger = readJson(file)
    return isObject(ledger?.repos) ? Object.keys(ledger.repos) : []
  } catch {
    return []
  }
}

function taskRepoKey(task) {
  const value = task.repoUrl || task.cwd
  if (!value) return `task:${task.id}`
  try { return normalizeRepoIdentity(value) } catch { return `task:${task.id}` }
}

function allUsedRepoKeys(state, config) {
  const keys = new Set([
    ...(state.usedRepoKeys || []),
    ...repoKeysFromLedger(config.repoLedgerFile),
  ])
  for (const round of state.rounds || []) {
    for (const task of round.tasks || []) keys.add(task.repoKey || taskRepoKey(task))
  }
  if (state.activeRound) {
    for (const task of state.activeRound.tasks || []) keys.add(task.repoKey || taskRepoKey(task))
  }
  return keys
}

function normalizedPath(path) {
  const abs = resolve(path)
  const canonical = existsSync(abs) ? realpathSync.native(abs) : abs
  return process.platform === "win32" ? canonical.toLowerCase() : canonical
}

function isDirectChild(parent, child) {
  const parentPath = normalizedPath(parent)
  const childPath = normalizedPath(child)
  const rel = relative(parentPath, childPath)
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel) && !rel.includes(sep)
}

function isManagedGithubTask(task, config) {
  if (!task?.repoUrl || !/^https?:\/\/github\.com\/[^/]+\/[^/]+/i.test(String(task.repoUrl))) return false
  return isDirectChild(config.reposDir, task.cwd)
}

function registerManagedRepos(state, tasks, now) {
  state.managedRepos ||= {}
  const stamp = new Date(now()).toISOString()
  for (const task of tasks || []) {
    if (!isManagedGithubTask(task, state.config)) continue
    const repoKey = task.repoKey || taskRepoKey(task)
    const existing = state.managedRepos[repoKey]
    state.managedRepos[repoKey] = {
      repoKey,
      repoUrl: task.repoUrl,
      cwd: resolve(task.cwd),
      registeredAt: existing?.registeredAt || stamp,
      lastUsedAt: stamp,
    }
  }
}

function repoLockIsLive(repoKey, nowMs) {
  const root = join(tmpdir(), "magpie-task-runner-locks")
  const name = `${createHash("sha256").update(`repo:${repoKey}`).digest("hex")}.lock`
  const dir = join(root, name)
  if (!existsSync(dir)) return false
  let names = []
  try { names = readdirSync(dir) } catch { return false }
  const currentHost = hostname()
  for (const entry of names) {
    if (!/^(?:owner|choosing)-.+\.json$/.test(entry)) continue
    const path = join(dir, entry)
    try {
      const meta = readJson(path)
      const pid = Number(meta?.pid)
      if (meta?.host === currentHost && Number.isSafeInteger(pid) && isProcessAlive(pid)) return true
      if (meta?.host !== currentHost && nowMs - statSync(path).mtimeMs < DEFAULT_LOCK_STALE_MS) return true
    } catch {
      try {
        if (nowMs - statSync(path).mtimeMs < Math.min(30_000, DEFAULT_LOCK_STALE_MS)) return true
      } catch {}
    }
  }
  return false
}

function collectStaleTempFiles(dir, cutoffMs, { depth = 2, skipNames = new Set() } = {}) {
  const found = []
  if (!dir || !existsSync(dir) || depth < 0) return found
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return found }
  for (const entry of entries) {
    if (skipNames.has(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (depth > 0) found.push(...collectStaleTempFiles(path, cutoffMs, { depth: depth - 1, skipNames }))
      continue
    }
    if (!entry.isFile() || !/\.tmp$/i.test(entry.name)) continue
    try {
      if (lstatSync(path).mtimeMs <= cutoffMs) found.push(path)
    } catch {}
  }
  return found
}

export function cleanupIdleRepos({ state, config = state?.config, now = Date.now, env = process.env } = {}) {
  const result = {
    at: new Date(now()).toISOString(),
    removedRepos: [],
    removedTempFiles: [],
    skippedProtected: 0,
    errors: [],
  }
  if (!state || !config) return result
  const settings = config.cleanup || {
    enabled: true,
    idleMs: DEFAULT_CLEANUP_IDLE_MS,
    minAgeMs: DEFAULT_CLEANUP_MIN_AGE_MS,
    maxRepos: DEFAULT_CLEANUP_MAX_REPOS,
    keepFailed: true,
    tempFiles: true,
  }
  const nowMs = now()
  state.managedRepos ||= {}
  state.managedRepoCleanupHistory ||= []
  state.config ||= config
  state.config.reposDir = resolve(config.reposDir)
  state.config.repoLedgerFile = resolve(config.repoLedgerFile)
  let ledger = { repos: {} }
  try {
    const parsed = readJsonIfExists(config.repoLedgerFile)
    if (isObject(parsed?.repos)) ledger = parsed
  } catch {}

  const protectedKeys = new Set()
  const protectTask = (task) => {
    if (!task) return
    protectedKeys.add(task.repoKey || taskRepoKey(task))
  }
  for (const task of state.queue || []) protectTask(task)
  const roundsForCleanup = [...(state.rounds || []), ...(state.activeRound ? [state.activeRound] : [])]
  for (const round of roundsForCleanup) {
    const roundStatus = String(round.status || "")
    const unsettled = round === state.activeRound
      || roundStatus.startsWith("paused_")
      || roundStatus === "stopped_gracefully"
      || (round.slots || []).some((slot) => slot.status !== "done" && slot.status !== "failed")
    if (unsettled) {
      for (const task of round.tasks || []) protectTask(task)
    }
    if (settings.keepFailed) {
      const failedTaskIds = new Set()
      for (const slot of round.slots || []) {
        if (slot.status === "failed") failedTaskIds.add(slot.currentTaskId)
        for (const item of slot.history || []) {
          if (item.status === "failed") failedTaskIds.add(item.taskId)
        }
      }
      for (const item of round.replacements || []) {
        if (item.failedTaskId) failedTaskIds.add(item.failedTaskId)
      }
      for (const task of round.tasks || []) {
        if (failedTaskIds.has(task.id)) protectTask(task)
      }
    }
  }
  for (const [repoKey, entry] of Object.entries(ledger.repos || {})) {
    if (!isObject(entry)) continue
    if (entry.repoUrl && entry.cwd && isManagedGithubTask({ repoUrl: entry.repoUrl, cwd: entry.cwd }, config) &&
        !state.managedRepos[repoKey]) {
      state.managedRepos[repoKey] = {
        repoKey,
        repoUrl: entry.repoUrl,
        cwd: resolve(entry.cwd),
        registeredAt: entry.startedAt || entry.updatedAt || new Date(nowMs).toISOString(),
        lastUsedAt: entry.updatedAt || entry.startedAt || new Date(nowMs).toISOString(),
      }
    }
  }

  const reposRoot = resolve(config.reposDir)
  const candidates = []
  for (const [repoKey, record] of Object.entries(state.managedRepos)) {
    if (!record?.cwd) {
      delete state.managedRepos[repoKey]
      continue
    }
    const target = resolve(record.cwd)
    if (!isDirectChild(reposRoot, target)) {
      result.errors.push(`refused non-managed path for ${repoKey}: ${target}`)
      continue
    }
    if (!existsSync(target)) {
      delete state.managedRepos[repoKey]
      continue
    }
    let info
    try { info = lstatSync(target) } catch { continue }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      result.errors.push(`refused non-directory or symlink: ${target}`)
      continue
    }
    if (record.repoUrl && !isManagedGithubTask({ repoUrl: record.repoUrl, cwd: target }, config)) {
      result.errors.push(`refused unmanaged repository path: ${target}`)
      continue
    }
    const ledgerEntry = ledger.repos?.[repoKey] || null
    const ledgerTime = Date.parse(ledgerEntry?.updatedAt || "")
    const recordTime = Date.parse(record.lastUsedAt || record.registeredAt || "")
    const usedAtMs = Math.max(
      Number.isFinite(ledgerTime) ? ledgerTime : 0,
      Number.isFinite(recordTime) ? recordTime : 0,
      info.mtimeMs || 0,
    )
    candidates.push({ repoKey, record, target, ledgerEntry, usedAtMs })
  }

  const evaluate = (candidate) => {
    const { repoKey, target, ledgerEntry, usedAtMs } = candidate
    if (protectedKeys.has(repoKey) || repoLockIsLive(repoKey, nowMs)) {
      result.skippedProtected++
      return "protected"
    }
    const status = String(ledgerEntry?.status || "")
    if (status.startsWith("paused_") || ["unresolved", "running", "paused", "stopped_gracefully", "retry_wait", "deferred", "pending"].includes(status)) {
      result.skippedProtected++
      return "protected"
    }
    if (settings.keepFailed && status === "failed") {
      result.skippedProtected++
      return "protected"
    }
    if (nowMs - usedAtMs < settings.minAgeMs) {
      result.skippedProtected++
      return "protected"
    }
    return "eligible"
  }
  const removeCandidate = (candidate, reason) => {
    const { repoKey, target } = candidate
    try {
      const parentReal = realpathSync.native(dirname(target))
      const rootReal = realpathSync.native(reposRoot)
      if (normalizedPath(parentReal) !== normalizedPath(rootReal)) {
        throw new Error("repository path escaped managed repos directory")
      }
      rmSync(target, { recursive: true, force: true })
      result.removedRepos.push({ repoKey, cwd: target, reason })
      delete state.managedRepos[repoKey]
    } catch (error) {
      result.errors.push(`remove ${repoKey}: ${sanitizeLogMessage(error)}`)
    }
  }

  for (const candidate of candidates) {
    if (evaluate(candidate) !== "eligible") continue
    if (nowMs - candidate.usedAtMs >= settings.idleMs) removeCandidate(candidate, "idle")
  }
  if (settings.maxRepos > 0) {
    const remaining = candidates
      .filter((candidate) => state.managedRepos[candidate.repoKey])
      .sort((a, b) => a.usedAtMs - b.usedAtMs)
    let count = remaining.length
    for (const candidate of remaining) {
      if (count <= settings.maxRepos) break
      if (evaluate(candidate) !== "eligible") continue
      removeCandidate(candidate, "max_repos")
      count--
    }
  }

  if (settings.tempFiles) {
    const cutoffMs = nowMs - settings.idleMs
    const paths = collectStaleTempFiles(resolve(state.campaignDir), cutoffMs, {
      depth: 4,
      skipNames: new Set(["repos", "generated", "isolated-codex-home", "sessions", ".git", "node_modules"]),
    })
    paths.push(...collectStaleTempFiles(reposRoot, cutoffMs, { depth: 0 }))
    try {
      for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
        if (entry.isFile() && /^task-runner-index-.*\.tmp$/i.test(entry.name)) {
          const path = join(tmpdir(), entry.name)
          try { if (lstatSync(path).mtimeMs <= cutoffMs) paths.push(path) } catch {}
        }
      }
    } catch {}
    for (const path of new Set(paths)) {
      try {
        rmSync(path, { force: true })
        result.removedTempFiles.push(path)
      } catch (error) {
        result.errors.push(`remove temp ${path}: ${sanitizeLogMessage(error)}`)
      }
    }
  }
  state.summary ||= emptySummary()
  state.summary.cleanedRepos = (state.summary.cleanedRepos || 0) + result.removedRepos.length
  state.summary.cleanedTempFiles = (state.summary.cleanedTempFiles || 0) + result.removedTempFiles.length
  state.lastCleanup = result
  state.managedRepoCleanupHistory = [
    ...(state.managedRepoCleanupHistory || []).slice(-19),
    { at: result.at, removedRepos: result.removedRepos, removedTempFiles: result.removedTempFiles.length, errors: result.errors },
  ]
  return result
}

function runAutomaticCleanup(state, config, now) {
  if (!config.cleanup?.enabled) return null
  try {
    const result = cleanupIdleRepos({ state, config, now })
    if (result.removedRepos.length || result.removedTempFiles.length || result.errors.length) {
      addEvent(state, "cleanup", now, {
        removedRepos: result.removedRepos.length,
        removedTempFiles: result.removedTempFiles.length,
        skippedProtected: result.skippedProtected,
        errors: result.errors.length,
      })
    }
    return result
  } catch (error) {
    addEvent(state, "cleanup_failed", now, { message: sanitizeLogMessage(error) })
    return null
  }
}

function allocateUniqueTaskId(task, state) {
  const used = new Set(state.usedTaskIds || [])
  if (!used.has(task.id)) return task
  let suffix = 2
  let candidate = `${task.id}-r${suffix}`
  while (used.has(candidate)) candidate = `${task.id}-r${++suffix}`
  return { ...task, id: candidate }
}

function consumeQueueTasks(state, config, readyAccounts, limit, now) {
  const readyIds = new Set(readyAccounts.map((account) => account.id))
  const usedRepos = allUsedRepoKeys(state, config)
  const remaining = []
  const selected = []
  let dropped = 0
  for (const original of state.queue) {
    if (selected.length >= limit) {
      remaining.push(original)
      continue
    }
    if (original.accountId && !readyIds.has(original.accountId)) {
      remaining.push(original)
      continue
    }
    const key = taskRepoKey(original)
    if (usedRepos.has(key)) {
      dropped++
      continue
    }
    let task = allocateUniqueTaskId(original, state)
    const existingOwner = selected.find((item) => item.repoKey === key)
    if (existingOwner) {
      remaining.push(original)
      continue
    }
    usedRepos.add(key)
    state.usedTaskIds = [...(state.usedTaskIds || []), task.id]
    selected.push({ task, repoKey: key })
  }
  state.queue = remaining
  if (selected.length) {
    state.usedRepoKeys = [...new Set([...(state.usedRepoKeys || []), ...selected.map((item) => item.repoKey)])]
  }
  if (dropped) addEvent(state, "queue_skip_used_repo", now, { count: dropped })
  return selected
}

function chooseAccountForTask(task, readyAccounts, loads) {
  if (task.accountId) return readyAccounts.find((account) => account.id === task.accountId) || null
  let best = null
  let bestLoad = Infinity
  for (const account of readyAccounts) {
    const concurrency = Math.max(1, Number(account.maxConcurrency) || 1)
    const load = (loads[account.id] || 0) / concurrency
    if (load < bestLoad) {
      best = account
      bestLoad = load
    }
  }
  return best
}

function sanitizedTask(task) {
  const thresholds = task.qualityThresholds || {}
  return {
    id: task.id,
    cwd: task.cwd,
    prompt: task.prompt,
    ...(task.followUpPrompt ? { followUpPrompt: task.followUpPrompt } : {}),
    ...(task.verifyCmd ? { verifyCmd: task.verifyCmd } : {}),
    ...(task.sandbox ? { sandbox: task.sandbox } : {}),
    ...(task.repoUrl ? { repoUrl: task.repoUrl } : {}),
    ...(task.commit ? { commit: task.commit } : {}),
    ...(task.keyword ? { keyword: task.keyword } : {}),
    ...(Number.isFinite(Number(task.stars)) ? { stars: Number(task.stars) } : {}),
    ...(task.requireDiff ? { requireDiff: true, requireDiffFiles: task.requireDiffFiles || 2 } : {}),
    model: task.model,
    effort: task.effort,
    timeoutMs: task.timeoutMs,
    commitChanges: Boolean(task.commitChanges),
    ...(thresholds.baseMinAssistants !== undefined ? { minAssistants: thresholds.baseMinAssistants } : {}),
    ...(thresholds.maxAssistants !== undefined ? { maxAssistants: thresholds.maxAssistants } : {}),
    ...(thresholds.baseMinToolCalls !== undefined ? { minToolCalls: thresholds.baseMinToolCalls } : {}),
  }
}

function manifestForTasks(config, tasks) {
  return {
    defaults: {
      model: config.model,
      effort: config.effort,
      timeoutMs: config.timeoutMs,
      qualityMode: config.qualityMode,
    },
    tasks: tasks.map(sanitizedTask),
  }
}

function ensureRoundAccount(state, round, accountId) {
  if (round.accounts[accountId]) return round.accounts[accountId]
  const account = state.accounts[accountId]
  if (!account) throw new Error(`unknown account ${accountId}`)
  const shardDir = join(round.dir, "accounts", account.shardId)
  const entry = {
    id: account.id,
    profile: account.profile,
    concurrency: Math.max(1, Math.min(32, Number(account.maxConcurrency) || 1)),
    expectedAccountSource: (round.qualityMode || state.config.qualityMode) === "lenient"
      ? ""
      : account.probe?.accountSource || (account.profile ? `browser:${account.profile}` : ""),
    isolatedCodexHome: account.isolatedCodexHome,
    manifestPath: join(shardDir, "tasks.json"),
    statePath: join(shardDir, "state.json"),
    reportPath: join(shardDir, "report.md"),
    logPath: join(shardDir, "task-runner.log"),
  }
  round.accounts[accountId] = entry
  mkdirSync(shardDir, { recursive: true })
  return entry
}

function writeRoundManifests(state, round) {
  const config = configForRound(state.config, round)
  const owners = round.taskOwners || {}
  for (const [accountId, entry] of Object.entries(round.accounts)) {
    const tasks = round.tasks
      .filter((task) => owners[task.id] === accountId)
      .map(sanitizedTask)
    writeJsonAtomic(entry.manifestPath, manifestForTasks(config, tasks))
  }
  writeJsonAtomic(join(round.dir, "tasks.json"), manifestForTasks(config, round.tasks))
}

function roundSummary(round, accountStates) {
  const slots = round.slots || []
  const qualityMode = qualityModeOption(round.qualityMode || round.config?.qualityMode)
  let localPassed = 0
  let localTotal = 0
  let qualityPassed = 0
  let qualityTotal = 0
  let pirtenPassed = 0
  let pirtenTotal = 0
  const remoteCounts = {}
  let within5mPassed = 0
  let within5mTotal = 0
  let committedCount = 0
  let deferredCount = 0
  let noChangesCount = 0
  let failedLocal = 0
  for (const slot of slots) {
    const record = accountStates[slot.accountId]?.tasks?.[slot.currentTaskId]
    if (!record) continue
    if (record.status !== "done" && record.status !== "failed") continue
    localTotal++
    const localOk = record.status === "done" && record.quality?.ok === true
    if (localOk) localPassed++
    else failedLocal++
    const remote = record.remoteQuality
    let remoteKey = "missing"
    if (remote?.applicable === false || remote?.status === "skipped") remoteKey = "skipped"
    else if (remote?.ok === true) remoteKey = "pass"
    else if (remote) remoteKey = String(remote.status || remote.verdict || "unknown")
    remoteCounts[remoteKey] = (remoteCounts[remoteKey] || 0) + 1
    if (remoteKey === "pass" || remoteKey === "fail") {
      pirtenTotal++
      if (remoteKey === "pass") pirtenPassed++
    }
    qualityTotal++
    const gateOk = record.status === "done" && qualityGatePassed(record, qualityMode)
    if (gateOk) qualityPassed++
    within5mTotal++
    if (record.status === "done" && record.attempts === 1 &&
        Number.isFinite(Number(record.durationMs)) &&
        Number(record.durationMs) <= 300_000 && gateOk) {
      within5mPassed++
    }
    if (record.status === "done") {
      if (record.commitStatus === "committed") committedCount++
      else if (record.commitStatus === "deferred") deferredCount++
      else if (record.commitStatus === "no_changes") noChangesCount++
    }
  }
  const activeDone = slots.filter((slot) => slot.status === "done").length
  const activeFailed = slots.filter((slot) => slot.status === "failed").length
  const unresolvedRetries = slots.reduce((sum, slot) => sum + (Number(slot.retries?.unresolved) || 0), 0)
  return {
    qualityMode,
    activeDone,
    activeFailed,
    conclusiveFailureCount: activeFailed,
    conclusiveFailureEvents: round.conclusiveFailures?.length || 0,
    libraryReplacementCount: round.replacements?.length || 0,
    replacementErrors: round.replacementErrors?.length || 0,
    replacementLimitReached: Boolean(round.replacementLimitReached),
    manifestTaskCount: round.tasks?.length || 0,
    concurrency: Math.max(0, Number(round.concurrency) || 0),
    concurrencySource: round.concurrencySource || "",
    historicalFailedTaskCount: slots.reduce((sum, slot) => sum + (slot.history?.filter((item) => item.status === "failed").length || 0), 0),
    historicalReplacedTaskCount: round.replacements?.length || 0,
    currentSlotCount: slots.length,
    localPassed,
    localTotal,
    localFailed: failedLocal,
    qualityPassed,
    qualityTotal,
    pirtenPassed,
    pirtenTotal,
    remoteCounts,
    within5m: {
      passed: within5mPassed,
      total: within5mTotal,
      percent: within5mTotal ? Number(((within5mPassed / within5mTotal) * 100).toFixed(2)) : null,
    },
    within5mPassed,
    within5mTotal,
    committedCount,
    deferredCount,
    noChangesCount,
    unresolvedRetries,
  }
}

function roundLibraries(round, accountStates) {
  return (round.slots || []).map((slot) => {
    const task = (round.tasks || []).find((item) => item.id === slot.currentTaskId) || {}
    const record = accountStates[slot.accountId]?.tasks?.[slot.currentTaskId]
    return {
      slotId: slot.slotId,
      initialTaskId: slot.initialTaskId,
      taskId: slot.currentTaskId,
      accountId: slot.accountId,
      status: slot.status,
      repoKey: task.repoKey || null,
      repoUrl: task.repoUrl || null,
      cwd: task.cwd || null,
      commit: task.commit || null,
      baseCommit: record?.baseCommit ?? null,
      commitAfter: record?.commitAfter ?? null,
      commitStatus: record?.commitStatus ?? null,
      replacementAttempt: slot.replacements || 0,
    }
  })
}

function readAccountStates(round) {
  const out = {}
  for (const [accountId, entry] of Object.entries(round.accounts || {})) {
    try {
      const state = readJsonIfExists(entry.statePath)
      out[accountId] = isObject(state) ? state : { version: 1, tasks: {} }
    } catch {
      out[accountId] = { version: 1, tasks: {} }
    }
  }
  return out
}

function renderRoundReport(round, accountStates, summary) {
  const lines = [
    "# Pirten Quality Orchestrator Round",
    "",
    `- Round: \`${round.roundId}\``,
    `- Quality mode: \`${summary.qualityMode}\``,
    `- Status: \`${round.status}\``,
    `- Started: ${round.startedAt}`,
    `- Finished: ${round.finishedAt || "—"}`,
    `- Active done: ${summary.activeDone}`,
    `- Active failed: ${summary.activeFailed}`,
    `- Replacements: ${summary.libraryReplacementCount}`,
    `- Concurrency: ${summary.concurrency} (${summary.concurrencySource || "unknown"})`,
    "",
    "| Slot | Account | Task | Status | Local | Remote | Commit | Error |",
    "| ---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
  ]
  for (const slot of round.slots || []) {
    const record = accountStates[slot.accountId]?.tasks?.[slot.currentTaskId]
    const local = record?.quality ? (record.quality.ok ? "PASS" : "FAIL") : "—"
    const remote = record?.remoteQuality
      ? record.remoteQuality.ok ? "PASS" : (record.remoteQuality.status || "WARN")
      : "—"
    const error = String(record?.error || slot.failureReason || "").replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 240)
    lines.push(`| ${slot.slotId} | ${slot.accountId} | \`${slot.currentTaskId}\` | ${slot.status} | ${local} | ${remote} | ${record?.commitStatus || "—"} | ${error || "—"} |`)
  }
  lines.push("")
  if (round.replacements?.length) {
    lines.push("## Replacements", "")
    for (const item of round.replacements) {
      lines.push(`- \`${item.failedTaskId}\` -> \`${item.replacementTaskId}\` (${item.reason})`)
    }
    lines.push("")
  }
  if (round.replacementErrors?.length) {
    lines.push("## Replacement errors", "")
    for (const item of round.replacementErrors) lines.push(`- ${item}`)
    lines.push("")
  }
  return lines.join("\n") + "\n"
}

function writeRoundArtifacts(state, round, accountStates, summary, { final = false, report = final } = {}) {
  mkdirSync(round.dir, { recursive: true })
  round.summary = summary
  round.updatedAt = new Date().toISOString()
  const libraries = roundLibraries(round, accountStates)
  const libraryIds = libraries.map((item) => item.taskId)
  const activeLibraryIds = libraries.filter((item) => item.status !== "failed").map((item) => item.taskId)
  const manifestPath = join(round.dir, "tasks.json")
  const statePath = join(round.dir, "state.json")
  const reportPath = join(round.dir, "report.md")
  const qualityMode = qualityModeOption(round.qualityMode || state.config.qualityMode)
  const persistedRound = {
    version: 1,
    roundId: round.roundId,
    qualityMode,
    campaign: state.campaignDir,
    startedAt: round.startedAt,
    finishedAt: round.finishedAt || null,
    status: round.status,
    concurrency: round.concurrency || 0,
    concurrencySource: round.concurrencySource || "",
    repoLedgerFile: state.config.repoLedgerFile,
    manifestPath,
    statePath,
    reportPath,
    model: state.config.model,
    effort: state.config.effort,
    preset: state.config.preset,
    initialManifestTaskCount: round.initialManifestTaskCount ?? round.manifestTaskCount ?? 0,
    manifestTaskCount: round.tasks?.length || 0,
    libraryIds,
    activeLibraryIds,
    libraries,
    accounts: Object.fromEntries(Object.entries(round.accounts).map(([id, entry]) => [id, {
      profile: entry.profile,
      concurrency: entry.concurrency,
      expectedAccountSource: entry.expectedAccountSource,
    }])),
    accountsMeta: Object.fromEntries(Object.entries(round.accounts).map(([id, entry]) => [id, {
      manifestPath: entry.manifestPath,
      statePath: entry.statePath,
      reportPath: entry.reportPath,
      logPath: entry.logPath,
      isolatedCodexHome: entry.isolatedCodexHome,
    }])),
    slots: round.slots,
    replacements: round.replacements,
    replacementErrors: round.replacementErrors,
    replacementLimitReached: Boolean(round.replacementLimitReached),
    conclusiveFailures: round.conclusiveFailures || [],
    failurePause: Boolean(round.failurePause),
    tasks: round.tasks,
    taskOwners: round.taskOwners,
    inFlight: round.inFlight || {},
    stop: round.stop || null,
    stopReason: round.stopReason || "",
    stopDecision: round.stopDecision || "",
    pausedAt: round.pausedAt || null,
    pauseReason: round.pauseReason || "",
    summary,
  }
  writeJsonAtomic(join(round.dir, "round.json"), persistedRound)
  writeRoundManifests(state, round)
  if (final) {
    const tasks = {}
    for (const [accountId, accountState] of Object.entries(accountStates)) {
      for (const [taskId, record] of Object.entries(accountState.tasks || {})) {
        tasks[taskId] = {
          ...record,
          accountId,
          expectedAccountSource: round.accounts[accountId]?.expectedAccountSource || "",
        }
      }
    }
    writeJsonAtomic(join(round.dir, "state.json"), {
      version: 1,
      tasks,
      orchestrator: {
        roundId: round.roundId,
        qualityMode,
        status: round.status,
        concurrency: persistedRound.concurrency,
        concurrencySource: persistedRound.concurrencySource,
        repoLedgerFile: persistedRound.repoLedgerFile,
        manifestPath,
        statePath,
        reportPath,
        startedAt: round.startedAt,
        finishedAt: round.finishedAt || null,
        accounts: persistedRound.accounts,
        accountsMeta: persistedRound.accountsMeta,
        slots: round.slots,
        libraryIds,
        activeLibraryIds,
        libraries,
        manifestTaskCount: persistedRound.manifestTaskCount,
        summary,
        replacements: round.replacements,
        replacementErrors: round.replacementErrors,
        replacementLimitReached: persistedRound.replacementLimitReached,
        stop: round.stop || null,
        stopReason: round.stopReason || "",
        stopDecision: round.stopDecision || "",
      },
    })
  }
  if (report) writeFileSync(reportPath, renderRoundReport(round, accountStates, summary), "utf8")
}

function allRoundRecords(round, accountStates) {
  const out = new Map()
  for (const [accountId, state] of Object.entries(accountStates)) {
    for (const [taskId, record] of Object.entries(state.tasks || {})) {
      out.set(`${accountId}:${taskId}`, record)
    }
  }
  return out
}

function remoteAccountSource(record) {
  return record?.remoteQuality?.record?.accountSource || ""
}

function isAccountMismatch(record, expectedAccountSource) {
  if (!expectedAccountSource) return false
  const remote = record?.remoteQuality
  if (remote?.status === "account_mismatch") return true
  if (!remote?.ok || remote.applicable === false) return false
  const actual = remoteAccountSource(record)
  return actual !== expectedAccountSource
}

function isUnresolvedRecord(record, config = {}, task = {}) {
  if (config.qualityMode === "lenient") return false
  const remote = record?.remoteQuality
  if (record?.commitStatus === "deferred") return true
  if (!remote) {
    return Boolean(config.verifySession && isPirtenModelRef(task.model || record?.model))
  }
  return !qualityGatePassed(record, "strict")
}

function failureClassification(record, config = {}) {
  const error = String(record?.error || "")
  const remoteStatus = record?.remoteQuality?.status || ""
  if (remoteStatus === "account_mismatch" || /account.*(?:mismatch|does not match expected)/i.test(error)) {
    return { kind: "account_mismatch" }
  }
  if (/safety policy|安全策略|请求存在安全风险|该会话已被安全策略屏蔽/i.test(error)) {
    return { kind: "task_failure" }
  }
  if (config.isolation === "container" &&
      /isolation=container|sandbox runtime|container engine|隔离镜像|setup-sandbox/i.test(error)) {
    return { kind: "sandbox_required" }
  }
  if (/\b401\b|\b403\b|unauthorized|forbidden|authentication|auth_token|sign in|expired/i.test(error)) {
    return { kind: "account_auth" }
  }
  if (/\b429\b|rate[- ]?limit/i.test(error)) {
    return { kind: "account_rate_limit" }
  }
  return { kind: "task_failure" }
}

function defaultCheckSandbox(config, env) {
  return detectContainerRuntime({
    preferred: config.containerEngine,
    image: config.containerImage,
    env,
  })
}

async function defaultInstallSandbox(config, env) {
  const args = [
    "--authorized",
    "--engine", config.containerEngine,
    "--image", config.containerImage,
  ]
  const result = await spawnAndWait(process.execPath, [SETUP_SANDBOX_PATH, ...args], { env })
  return { ok: result.exitCode === 0, exitCode: result.exitCode }
}

async function ensureSandboxReady({ state, config, env, deps, now }) {
  if (config.isolation !== "container") {
    state.gates.sandbox = null
    return true
  }
  const nowMs = now()
  const previous = state.gates.sandbox
  if (previous && gateRetryMs(previous) > nowMs &&
      !(config.autoInstallSandbox && previous.kind === "sandbox_install_required")) {
    return false
  }
  const check = deps.checkSandbox || (() => defaultCheckSandbox(config, env))
  let status
  try {
    status = await check()
  } catch (error) {
    const attempts = (previous?.attempts || 0) + 1
    state.gates.sandbox = makeGate("sandbox_check_failed", sanitizeLogMessage(error), {
      nowMs, config, attempts,
    })
    return false
  }
  if (status?.fullyReady) {
    state.gates.sandbox = null
    return true
  }
  if (config.autoInstallSandbox) {
    const attempts = (previous?.attempts || 0) + 1
    let installed = null
    try {
      installed = await (deps.installSandbox || (() => defaultInstallSandbox(config, env)))()
    } catch (error) {
      installed = { ok: false, error: sanitizeLogMessage(error) }
    }
    let after = null
    try { after = await check() } catch {}
    if (installed?.ok && after?.fullyReady) {
      state.gates.sandbox = null
      addEvent(state, "sandbox_installed", now)
      return true
    }
    state.gates.sandbox = makeGate(
      "sandbox_install_failed",
      installed?.error || "sandbox installation did not make container isolation ready",
      { nowMs, config, attempts, requiresHuman: false },
    )
    return false
  }
  const attempts = (previous?.attempts || 0) + 1
  state.gates.sandbox = makeGate(
    "sandbox_install_required",
    "container isolation is not ready; run node scripts/setup-sandbox.mjs --authorized or enable autoInstallSandbox",
    { nowMs, config, attempts, requiresHuman: true },
  )
  return false
}

function accountProbeError(message) {
  let kind = "account_probe"
  if (/expired|sign in|authentication|unauthorized|forbidden|auth_token|\b401\b|\b403\b|no Pirten auth_token/i.test(message)) {
    kind = "account_auth"
  } else if (/\b429\b|rate[- ]?limit/i.test(message)) {
    kind = "account_rate_limit"
  }
  return { ready: false, gate: { kind, message: message.slice(0, 800), requiresHuman: kind === "account_auth" } }
}

export async function defaultProbeAccount({
  account,
  config,
  env = process.env,
  now = Date.now,
  resolveAuth = resolvePirtenAuthToken,
  fetchQuality = fetchPirtenQuality,
} = {}) {
  if (config.qualityMode === "lenient") {
    const nowMs = now()
    return {
      ready: true,
      concurrency: config.concurrency,
      accountSource: "",
      authSource: "",
      expiresAt: null,
      summary: null,
      checkedAt: new Date(nowMs).toISOString(),
    }
  }
  const cleanEnv = accountEnvironment(config, env)
  let auth = null
  try {
    auth = resolveAuth({
      authTokenFile: account.authTokenFile || "",
      browserProfile: account.profile || "",
      env: cleanEnv,
      browserCreds: config.browserCreds,
      now: now(),
    })
  } catch (error) {
    const message = sanitizeLogMessage(error)
    return accountProbeError(message)
  }
  if (!config.probeSummary) {
    return {
      ready: true,
      concurrency: config.concurrency,
      accountSource: auth.source || "",
      authSource: auth.source || "",
      expiresAt: auth.expiresAt || null,
    }
  }
  try {
    const report = await fetchQuality({
      resolvedAuth: auth,
      allAccounts: false,
      env: cleanEnv,
      browserCreds: config.browserCreds,
      now: now(),
    })
    const concurrency = Math.min(
      config.concurrency,
      Math.max(1, Math.floor(Number(report?.summary?.concurrency) || config.concurrency)),
    )
    return {
      ready: true,
      concurrency,
      accountSource: auth.source || report?.auth?.source || "",
      authSource: auth.source || report?.auth?.source || "",
      expiresAt: auth.expiresAt || report?.auth?.expiresAt || null,
      summary: report?.summary || null,
      checkedAt: new Date(now()).toISOString(),
    }
  } catch (error) {
    const message = sanitizeLogMessage(error).replaceAll(auth?.token || "\u0000", "[redacted]")
    return accountProbeError(message)
  }
}

async function refreshAccountGates({ state, config, env, deps, now }) {
  const nowMs = now()
  if (config.qualityMode === "lenient") {
    for (const account of Object.values(state.accounts)) {
      account.gate = null
      account.probe = {
        at: new Date(nowMs).toISOString(),
        accountSource: "",
        authSource: "",
        expiresAt: null,
        summary: null,
      }
      account.demandConcurrency = config.concurrency
      if (!account._wasReady) {
        addEvent(state, "account_ready", now, { accountId: account.id, profile: account.profile })
        account._wasReady = true
      }
    }
    rebalanceAccountConcurrency(state, config)
    return
  }
  const probe = deps.probeAccount || ((args) => defaultProbeAccount(args))
  for (const account of Object.values(state.accounts)) {
    const gate = account.gate
    const ready = Boolean(account.probe)
    const probeAge = account.probe?.at ? nowMs - Date.parse(account.probe.at) : Infinity
    const due = account.gate
      ? gateRetryMs(account.gate) <= nowMs
      : !account.probe || config.probeTtlMs === 0 || probeAge >= config.probeTtlMs
    if (!due) continue
    let result
    try {
      result = await probe({ account, config, env, now: nowMs })
    } catch (error) {
      result = accountProbeError(sanitizeLogMessage(error))
    }
    if (result?.ready) {
      const accountSource = String(
        result.accountSource || result.authSource || (account.profile ? `browser:${account.profile}` : ""),
      ).trim()
      const concurrency = Number(result.concurrency)
      account.gate = null
      account.probe = {
        at: new Date(nowMs).toISOString(),
        accountSource,
        authSource: String(result.authSource || accountSource),
        expiresAt: result.expiresAt || null,
        summary: result.summary || null,
      }
      account.demandConcurrency = Math.min(
        config.concurrency,
        Math.max(1, Number.isFinite(concurrency) && concurrency > 0 ? Math.floor(concurrency) : config.concurrency),
      )
      if (!account._wasReady) {
        addEvent(state, "account_ready", now, { accountId: account.id, profile: account.profile })
        account._wasReady = true
      }
    } else {
      const gateInfo = result?.gate || { kind: "account_probe", message: "account probe failed" }
      const attempts = (gate?.attempts || 0) + 1
      const retryAtMs = parseRetryAt(gateInfo.retryAt, nowMs + computeBackoff(config, attempts))
      account.gate = makeGate(gateInfo.kind || "account_probe", gateInfo.message || "account unavailable", {
        nowMs,
        config,
        attempts,
        retryAt: new Date(retryAtMs).toISOString(),
        requiresHuman: gateInfo.requiresHuman ?? (gateInfo.kind === "account_auth"),
      })
      account.maxConcurrency = 0
      account._wasReady = false
      addEvent(state, "account_gate", now, {
        accountId: account.id,
        kind: account.gate.kind,
        message: account.gate.message,
      })
    }
  }
  rebalanceAccountConcurrency(state, config)
}

function readyAccounts(state) {
  return Object.values(state.accounts).filter((account) => !account.gate && account.maxConcurrency > 0)
}

function earliestWakeAt(state, config, nowMs) {
  const times = []
  for (const account of Object.values(state.accounts)) {
    if (account.gate) times.push(gateRetryMs(account.gate))
  }
  for (const gate of Object.values(state.gates)) {
    if (gate && typeof gate === "object" && gate.retryAt) times.push(gateRetryMs(gate))
  }
  if (state.activeRound) {
    for (const slot of state.activeRound.slots || []) {
      if (slot.retry?.nextAt) times.push(parseRetryAt(slot.retry.nextAt, 0))
      else if (slot.retry?.retryAt) times.push(parseRetryAt(slot.retry.retryAt, 0))
    }
  }
  const future = times.filter((item) => Number.isFinite(item) && item > nowMs)
  if (!future.length) return nowMs + computeBackoff(config, 1)
  return Math.min(...future)
}

async function refillQueueFromSource({ state, config, env, deps, limit, now }) {
  if (config.source.type !== "github-search" || state.source.exhausted || limit <= 0) return 0
  let effectiveLimit = limit
  if (config.source.limit !== null && config.source.limit !== undefined) {
    const remaining = Number(config.source.limit) - (Number(state.source.generatedCount) || 0)
    if (remaining <= 0) {
      state.source.exhausted = true
      return 0
    }
    effectiveLimit = Math.min(effectiveLimit, remaining)
  }
  const generator = deps.generateTasks || ((args) => defaultGenerateTasks(args))
  let result
  try {
    result = await generator({ limit: effectiveLimit, config, state, env, deps })
  } catch (error) {
    const previous = state.gates.source
    const attempts = (previous?.attempts || 0) + 1
    state.gates.source = makeGate("manifest_generation", sanitizeLogMessage(error), {
      nowMs: now(), config, attempts,
    })
    return 0
  }
  const tasks = Array.isArray(result) ? result : Array.isArray(result?.tasks) ? result.tasks : []
  if (result?.exhausted) state.source.exhausted = true
  if (result?.error && !tasks.length && !result.exhausted) {
    const previous = state.gates.source
    const attempts = (previous?.attempts || 0) + 1
    state.gates.source = makeGate("manifest_generation", String(result.error), { nowMs: now(), config, attempts })
    return 0
  }
  if (tasks.length) {
    validateAccountReferences(tasks, state.accounts)
    state.queue.push(...tasks.map((task) => ({ ...task })))
    registerManagedRepos(state, tasks, now)
    state.source.generatedCount += tasks.length
    if (config.source.limit !== null && config.source.limit !== undefined &&
        state.source.generatedCount >= Number(config.source.limit)) {
      state.source.exhausted = true
    }
    state.gates.source = null
    addEvent(state, "tasks_generated", now, { count: tasks.length })
  } else if (result?.exhausted) {
    addEvent(state, "source_exhausted", now)
  }
  return tasks.length
}

async function defaultGenerateTasks({ limit, config, state, env, deps }) {
  const outDir = join(config.campaignDir, "generated")
  mkdirSync(outDir, { recursive: true })
  const outPath = join(outDir, `manifest-${Date.now()}-${randomUUID().slice(0, 8)}.json`)
  const source = config.source
  const args = [
    TASK_RUNNER_PATH,
    "--github-search",
    "--out", outPath,
    "--limit", String(limit),
    "--preset", String(config.preset || "audit"),
    "--model", config.model,
    "--effort", config.effort,
    "--timeout-ms", String(config.timeoutMs),
    "--github-keyword-preset", source.keywordPreset,
    "--github-per-keyword", String(source.perKeyword),
    "--github-min-stars", String(source.minStars),
    "--github-updated-days", String(source.updatedDays),
    "--github-max-size-kb", String(source.maxSizeKb),
    "--github-workdir", config.reposDir,
    "--repo-ledger", config.repoLedgerFile,
  ]
  if (source.keywords.length) args.push("--github-keywords", source.keywords.join(","))
  if (source.language) args.push("--github-language", source.language)
  if (source.exclude.length) args.push("--exclude", source.exclude.join(","))
  if (source.allowVerifyCmd) args.push("--allow-github-verify-cmd")
  args.push("--quality-mode", config.qualityMode)
  if (config.commitChanges) args.push("--commit-changes")
  if (config.sandbox) args.push("--sandbox", config.sandbox)
  if (!config.verifySession) args.push("--no-verify-session")
  const child = await (deps.spawnGenerator || spawnAndWait)(process.execPath, args, {
    env: accountEnvironment(config, env),
    cwd: config.baseDir || config.campaignDir,
  })
  if (child.exitCode !== 0) {
    const detail = String(child.stderr || child.stdout || "github manifest generation failed").trim()
    if (/all eligible github repositories|no eligible repositories|returned no eligible/i.test(detail)) {
      return { tasks: [], exhausted: true, error: detail }
    }
    throw new Error(detail)
  }
  const parsed = loadManifestQueue({
    ...config,
    source: { type: "manifest", manifest: outPath },
  }, state.accounts)
  return { tasks: parsed, exhausted: false }
}

async function prepareRound({ state, config, env, deps, now }) {
  const ready = readyAccounts(state)
  if (!ready.length) return { kind: "waiting" }
  if (state.gates.source && gateRetryMs(state.gates.source) > now()) return { kind: "waiting" }
  const totalConcurrency = ready.reduce((sum, account) => sum + (Number(account.maxConcurrency) || 1), 0)
  const desired = config.tasksPerRound > 0
    ? config.tasksPerRound
    : Math.max(1, 2 * totalConcurrency)
  if (config.source.type === "github-search" && state.queue.length < desired) {
    await refillQueueFromSource({
      state,
      config,
      env,
      deps,
      limit: Math.max(1, desired - state.queue.length),
      now,
    })
    if (state.gates.source) return { kind: "waiting" }
  }
  const selected = consumeQueueTasks(state, config, ready, desired, now)
  if (!selected.length) {
    if (state.queue.length) return { kind: "waiting" }
    if (config.source.type === "github-search" && !state.source.exhausted) {
      return { kind: "waiting" }
    }
    return { kind: state.rounds.length ? "done" : "no_tasks" }
  }
  const roundSequence = (state.roundSequence || 0) + 1
  state.roundSequence = roundSequence
  const nowMs = now()
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
  const roundId = `round-${stamp}-r${roundSequence}`
  const roundDir = join(state.campaignDir, roundId)
  mkdirSync(join(roundDir, "accounts"), { recursive: true })
  const loads = {}
  registerManagedRepos(state, selected.map((item) => item.task), now)
  const taskOwners = {}
  const slots = []
  const tasks = []
  for (const item of selected) {
    const account = chooseAccountForTask(item.task, ready, loads)
    if (!account) throw new Error(`no ready account for task ${item.task.id}`)
    loads[account.id] = (loads[account.id] || 0) + 1
    taskOwners[item.task.id] = account.id
    tasks.push({ ...item.task, repoKey: item.repoKey })
    slots.push({
      slotId: slots.length + 1,
      initialTaskId: item.task.id,
      currentTaskId: item.task.id,
      accountId: account.id,
      status: "pending",
      replacements: 0,
      history: [],
      retries: { unresolved: 0, remote: 0, account: 0, worker: 0 },
      retry: null,
      failureReason: "",
    })
  }
  const round = {
    version: 1,
    roundId,
    qualityMode: config.qualityMode,
    dir: roundDir,
    startedAt: new Date(nowMs).toISOString(),
    status: "running",
    concurrency: totalConcurrency,
    concurrencySource: ready.map((account) => {
      const remote = account.probe?.summary?.concurrency
      return `${account.id}:${account.maxConcurrency}${Number.isFinite(Number(remote)) ? `(remote=${remote})` : "(fallback)"}`
    }).join("; "),
    initialManifestTaskCount: selected.length,
    manifestTaskCount: selected.length,
    slots,
    tasks,
    taskOwners,
    accounts: {},
    replacements: [],
    replacementErrors: [],
    replacementLimitReached: false,
    conclusiveFailures: [],
    failuresRecorded: {},
    inFlight: {},
    stopFile: join(roundDir, "task-runner.stop"),
    stop: null,
    stopReason: "",
    stopDecision: "",
  }
  for (const account of ready) {
    if (loads[account.id]) ensureRoundAccount(state, round, account.id)
  }
  writeRoundManifests(state, round)
  writeRoundArtifacts(state, round, readAccountStates(round), roundSummary(round, {}))
  addEvent(state, "round_started", now, { roundId, tasks: round.manifestTaskCount })
  return { kind: "round", round }
}

function buildAccountInvocation({
  state,
  round,
  accountId,
  taskIds,
  retryFailed,
  retryUnresolved,
  env,
  onSpawn,
}) {
  const config = configForRound(state.config, round)
  const account = state.accounts[accountId]
  const entry = ensureRoundAccount(state, round, accountId)
  const tasks = round.tasks.filter((task) => round.taskOwners[task.id] === accountId)
  writeJsonAtomic(entry.manifestPath, manifestForTasks(config, tasks))
  const args = [
    TASK_RUNNER_PATH,
    "--tasks", entry.manifestPath,
    "--state", entry.statePath,
    "--report", entry.reportPath,
    "--repo-ledger", config.repoLedgerFile,
    "--isolation", config.isolation,
    "--codex-home", entry.isolatedCodexHome,
    "--concurrency", String(Math.max(1, Math.min(entry.concurrency, taskIds.length))),
    "--only", taskIds.join(","),
    "--stop-file", round.stopFile,
    "--timeout-ms", String(config.timeoutMs),
    "--github-quality-time-budget-ms", String(config.qualityTimeBudgetMs),
    "--remote-quality-timeout-ms", String(config.remoteQualityTimeoutMs),
    "--github-max-continuations", String(config.maxContinuations),
    "--min-session-tool-calls", String(config.minSessionToolCalls),
    "--cooldown-ms", String(config.cooldownMs),
    "--max-retries", String(config.maxRetries),
    "--model", config.model,
    "--effort", config.effort,
    "--quality-mode", config.qualityMode,
  ]
  if (config.verifySession) args.push("--verify-session")
  else args.push("--no-verify-session")
  if (config.commitChanges) args.push("--commit-changes")
  if (config.qualityMode !== "lenient" && account.profile) args.push("--browser-profile", account.profile)
  if (config.qualityMode !== "lenient" && account.authTokenFile) args.push("--auth-token-file", account.authTokenFile)
  if (account.gatewayKeyFile) args.push("--gateway-api-key-file", account.gatewayKeyFile)
  if (config.qualityMode !== "lenient" && entry.expectedAccountSource) {
    args.push("--expected-account-source", entry.expectedAccountSource)
  }
  if (config.pluginOptionsFile) args.push("--plugin-options-file", config.pluginOptionsFile)
  if (config.isolation === "container") {
    args.push(
      "--container-engine", config.containerEngine,
      "--container-image", config.containerImage,
      "--container-memory", config.containerMemory,
      "--container-cpus", config.containerCpus,
    )
  }
  if (retryFailed) args.push("--retry-failed")
  if (retryUnresolved) args.push("--retry-unresolved")
  if (config.sandbox) args.push("--sandbox", config.sandbox)
  return {
    accountId,
    account,
    roundId: round.roundId,
    taskIds,
    retryFailed,
    retryUnresolved,
    manifestPath: entry.manifestPath,
    statePath: entry.statePath,
    reportPath: entry.reportPath,
    logPath: entry.logPath,
    isolatedCodexHome: entry.isolatedCodexHome,
    expectedAccountSource: entry.expectedAccountSource,
    stopFile: round.stopFile,
    args,
    env: accountEnvironment(config, env),
    onSpawn,
  }
}

async function spawnAndWait(command, args, { env = process.env, cwd = process.cwd(), stdio = ["ignore", "pipe", "pipe"] } = {}) {
  return await new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(command, args, { cwd, env, windowsHide: true, stdio })
    } catch (error) {
      resolvePromise({ exitCode: -1, signal: null, stdout: "", stderr: "", error: sanitizeLogMessage(error) })
      return
    }
    let stdout = ""
    let stderr = ""
    if (child.stdout) child.stdout.on("data", (chunk) => { stdout += chunk.toString() })
    if (child.stderr) child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
    child.on("error", (error) => {
      resolvePromise({ exitCode: -1, signal: null, stdout, stderr, error: sanitizeLogMessage(error) })
    })
    child.on("close", (code, signal) => {
      resolvePromise({ exitCode: code, signal: signal || null, stdout, stderr })
    })
  })
}

async function spawnTaskRunnerProcess(invocation) {
  mkdirSync(dirname(invocation.logPath), { recursive: true })
  const logPath = invocation.logPath
  const header = `\n[${new Date().toISOString()}] account=${invocation.accountId} tasks=${invocation.taskIds.join(",")}\n`
  writeFileSync(logPath, header, { encoding: "utf8", flag: "a" })
  const logFd = openSync(logPath, "a")
  try {
    return await new Promise((resolvePromise) => {
      let child
      try {
        child = spawn(process.execPath, invocation.args, {
          cwd: process.cwd(),
          env: invocation.env,
          windowsHide: true,
          stdio: ["ignore", logFd, logFd],
        })
      } catch (error) {
        resolvePromise({ exitCode: -1, signal: null, error: sanitizeLogMessage(error) })
        return
      }
      invocation.onSpawn?.(child.pid)
      child.on("error", (error) => {
        resolvePromise({ exitCode: -1, signal: null, error: sanitizeLogMessage(error) })
      })
      child.on("close", (code, signal) => {
        resolvePromise({ exitCode: code, signal: signal || null, error: null })
      })
    })
  } finally {
    closeSync(logFd)
  }
}

function writeRoundStopFile(round, request) {
  if (existsSync(round.stopFile)) return
  writeJsonAtomic(round.stopFile, {
    reason: request?.reason || "stop requested",
    requestedAt: request?.requestedAt || new Date().toISOString(),
    requestedBy: "quality-orchestrator",
  })
}

function startStopWatcher({ campaignDir, round, config, env, deps, signal = null }) {
  let stopTimer = null
  let triggered = false
  const check = () => {
    const request = readStopRequest(campaignDir, env)
    if (request || signal?.aborted || deps.shouldStop?.()) {
      const info = request || {
        reason: signal?.aborted
          ? (signal.reason?.message || "campaign lock lost")
          : "stop requested by coordinator",
        requestedAt: new Date().toISOString(),
      }
      writeRoundStopFile(round, info)
      triggered = true
    }
  }
  check()
  stopTimer = setInterval(check, Math.max(5, config.stopPollMs))
  return {
    check,
    stop() {
      if (stopTimer) clearInterval(stopTimer)
      stopTimer = null
    },
    get triggered() { return triggered },
  }
}

function markWorkerCrash({ state, round, accountId, taskIds, reason, now, accountStates = null }) {
  const config = state.config
  const account = state.accounts[accountId]
  const activeSlots = round.slots.filter((slot) => {
    if (slot.accountId !== accountId || !taskIds.includes(slot.currentTaskId)) return false
    const record = accountStates?.[accountId]?.tasks?.[slot.currentTaskId]
    return !record || (record.status !== "done" && record.status !== "failed")
  })
  state.summary.workerCrashes = (state.summary.workerCrashes || 0) + 1
  addEvent(state, "worker_crash", now, { accountId, taskIds, reason })
  if (!activeSlots.length) return false
  let needsRetry = false
  const attempts = (account.gate?.attempts || 0) + 1
  account.gate = makeGate("worker_crash", reason, {
    nowMs: now(), config, attempts, requiresHuman: false,
  })
  account.maxConcurrency = 0
  for (const slot of activeSlots) {
    slot.retries.worker = (slot.retries.worker || 0) + 1
    if (config.maxWorkerCrashes > 0 && slot.retries.worker >= config.maxWorkerCrashes) {
      slotTerminalFailed(slot, `worker crash limit reached: ${reason}`)
      round.failurePause = true
      round.failurePauseKind = "worker_crash_limit"
      round.failurePauseReason = `worker crash limit reached for task ${slot.currentTaskId}`
      continue
    }
    needsRetry = true
    slot.status = "retry_wait"
    slot.retry = { kind: "worker", nextAt: account.gate.retryAt }
  }
  if (!needsRetry) {
    account.gate = makeGate("worker_crash_limit", round.failurePauseReason || reason, {
      nowMs: now(), config, attempts, requiresHuman: true,
    })
    account.maxConcurrency = 0
  }
  rebalanceAccountConcurrency(state, config)
  return needsRetry
}

async function runAccountBatches({ state, round, batches, env, deps, now, lock = null }) {
  if (!batches.length) return []
  const runner = deps.spawnTaskRunner || spawnTaskRunnerProcess
  const signal = lock?.signal || null
  const watcher = startStopWatcher({ campaignDir: state.campaignDir, round, config: state.config, env, deps, signal })
  const prepared = batches.map((batch) => {
    const accountState = readJsonIfExists(round.accounts[batch.accountId].statePath)
    const before = {}
    for (const taskId of batch.taskIds) {
      before[taskId] = JSON.stringify(accountState?.tasks?.[taskId] ?? null)
    }
    const invocation = buildAccountInvocation({
      state,
      round,
      accountId: batch.accountId,
      taskIds: batch.taskIds,
      retryFailed: batch.retryFailed,
      retryUnresolved: batch.retryUnresolved,
      env,
      onSpawn: (pid) => {
        const info = round.inFlight[batch.accountId]
        if (info && info.pid !== pid) {
          info.pid = pid
          saveCampaignState(state.campaignDir, state, { now })
        }
      },
    })
    round.inFlight[batch.accountId] = {
      startedAt: new Date(now()).toISOString(),
      taskIds: batch.taskIds,
      pid: null,
      token: randomUUID(),
    }
    return { batch, invocation, before }
  })
  saveCampaignState(state.campaignDir, state, { now })
  const results = await Promise.all(prepared.map(async (item) => {
    let result
    try {
      result = await runner(item.invocation)
    } catch (error) {
      result = { exitCode: -1, signal: null, error: sanitizeLogMessage(error) }
    }
    delete round.inFlight[item.batch.accountId]
    return { ...item, result }
  }))
  watcher.stop()
  if (signal?.aborted) {
    saveCampaignState(state.campaignDir, state, { now })
    return results
  }
  const stopNow = readStopRequest(state.campaignDir, env)
  if (stopNow) {
    saveCampaignState(state.campaignDir, state, { now })
    return results
  }
  for (const item of results) {
    const accountState = readJsonIfExists(round.accounts[item.batch.accountId].statePath)
    let progressed = false
    for (const taskId of item.batch.taskIds) {
      const current = JSON.stringify(accountState?.tasks?.[taskId] ?? null)
      if (current !== item.before[taskId] || (current !== "null" && item.before[taskId] === "null")) {
        progressed = true
        break
      }
    }
    const processFailed = item.result?.exitCode !== 0 && item.result?.exitCode !== 1
    if (!progressed || processFailed || item.result?.error) {
      markWorkerCrash({
        state,
        round,
        accountId: item.batch.accountId,
        taskIds: item.batch.taskIds,
        reason: item.result?.error || `task-runner exited ${item.result?.exitCode} without persisting task state`,
        now,
        accountStates: { [item.batch.accountId]: accountState },
      })
      continue
    }
    const missingIds = item.batch.taskIds.filter((taskId) => !accountState?.tasks?.[taskId])
    if (missingIds.length) {
      markWorkerCrash({
        state,
        round,
        accountId: item.batch.accountId,
        taskIds: missingIds,
        reason: `task-runner did not persist task state for ${missingIds.join(",")}`,
        now,
        accountStates: { [item.batch.accountId]: accountState },
      })
    }
  }
  return results
}

function addBatch(batches, accountId, taskId, { retryFailed = false, retryUnresolved = false } = {}) {
  let batch = batches.find((item) => item.accountId === accountId)
  if (!batch) {
    batch = { accountId, taskIds: [], retryFailed: false, retryUnresolved: false }
    batches.push(batch)
  }
  if (!batch.taskIds.includes(taskId)) batch.taskIds.push(taskId)
  if (retryFailed) batch.retryFailed = true
  if (retryUnresolved) batch.retryUnresolved = true
}

function updateFailureState(state, round, slot, record, accountStates, now) {
  const recordKey = `${slot.accountId}:${slot.currentTaskId}:${record?.attempts || 0}:${record?.finishedAt || ""}`
  if (round.failuresRecorded[recordKey]) return
  round.failuresRecorded[recordKey] = true
  round.conclusiveFailures.push({
    slotId: slot.slotId,
    taskId: slot.currentTaskId,
    accountId: slot.accountId,
    error: record?.error || "task failed",
    at: new Date(now()).toISOString(),
  })
  slot.history.push({
    taskId: slot.currentTaskId,
    accountId: slot.accountId,
    status: "failed",
    attempts: record?.attempts || 1,
    error: record?.error || "task failed",
    finishedAt: record?.finishedAt || null,
  })
}

async function takeReplacementTask({ state, round, config, env, deps, ready, now }) {
  const selected = consumeQueueTasks(state, config, ready, 1, now)
  if (selected.length) return selected[0]
  if (config.source.type === "github-search" && !state.source.exhausted) {
    await refillQueueFromSource({ state, config, env, deps, limit: 1, now })
    if (state.gates.source) return { error: state.gates.source.message }
    const retried = consumeQueueTasks(state, config, ready, 1, now)
    if (retried.length) return retried[0]
  }
  return null
}

function slotTerminalFailed(slot, reason) {
  slot.status = "failed"
  slot.failureReason = reason
  slot.retry = null
}

async function applyReplacement({ state, round, config, env, deps, ready, slot, record, now }) {
  const failureReason = record?.error || "task failed"
  if (!ready.length) {
    const next = earliestWakeAt(state, config, now())
    slot.status = "retry_wait"
    slot.retry = { kind: "replacement", nextAt: new Date(next).toISOString() }
    return { waiting: true }
  }
  if (slot.replacements >= config.maxReplacementsPerSlot) {
    slotTerminalFailed(slot, `replacement limit reached: ${failureReason}`)
    round.replacementLimitReached = true
    round.replacementErrors.push(`slot ${slot.slotId} replacement limit reached: ${failureReason}`)
    return { terminal: true }
  }
  if (config.pauseAfterFailures > 0 && round.conclusiveFailures.length >= config.pauseAfterFailures) {
    slotTerminalFailed(slot, `failure pause threshold reached: ${failureReason}`)
    return { terminal: true, pause: true }
  }
  const candidate = await takeReplacementTask({ state, round, config, env, deps, ready, now })
  if (candidate?.error) {
    slot.retry = { kind: "replacement", nextAt: state.gates.source?.retryAt || new Date(now() + computeBackoff(config, 1)).toISOString() }
    return { waiting: true }
  }
  if (!candidate) {
    slotTerminalFailed(slot, `no replacement available: ${failureReason}`)
    round.replacementErrors.push(`slot ${slot.slotId} has no replacement: ${failureReason}`)
    return { terminal: true }
  }
  const failedTask = round.tasks.find((task) => task.id === slot.currentTaskId)
  const replacement = candidate.task
  const repoKey = candidate.repoKey || taskRepoKey(replacement)
  state.usedTaskIds = [...new Set([...(state.usedTaskIds || []), replacement.id])]
  const targetAccount = ready.find((account) => account.id === (replacement.accountId || slot.accountId)) || ready[0]
  if (!targetAccount) {
    state.queue.unshift(replacement)
    slot.retry = { kind: "replacement", nextAt: new Date(now() + computeBackoff(config, 1)).toISOString() }
    return { waiting: true }
  }
  const replacementTask = { ...replacement, repoKey }
  round.tasks.push(replacementTask)
  registerManagedRepos(state, [replacementTask], now)
  round.taskOwners[replacementTask.id] = targetAccount.id
  ensureRoundAccount(state, round, targetAccount.id)
  const replacementRecord = {
    failedTaskId: slot.currentTaskId,
    failedRepoKey: failedTask?.repoKey || (failedTask ? taskRepoKey(failedTask) : ""),
    failedRepoUrl: failedTask?.repoUrl || null,
    failedCommit: failedTask?.commit || null,
    failureClass: "task_not_passed",
    failureKind: record?.baselineExitCode && record.baselineExitCode !== 0
      ? "baseline_failed"
      : failureClassification(record, config).kind,
    reason: failureReason,
    replacementTaskId: replacementTask.id,
    replacementRepoKey: repoKey,
    replacementRepoUrl: replacementTask.repoUrl || null,
    replacementCommit: replacementTask.commit || null,
    replacementCwd: replacementTask.cwd,
    replacementAttempt: slot.replacements + 1,
    recordedAt: new Date(now()).toISOString(),
  }
  round.replacements.push(replacementRecord)
  round.manifestTaskCount = round.tasks.length
  state.summary.replacements = (state.summary.replacements || 0) + 1
  slot.currentTaskId = replacementTask.id
  slot.accountId = targetAccount.id
  slot.status = "pending"
  slot.replacements++
  slot.started = false
  slot.retries = { unresolved: 0, remote: 0, account: 0, worker: 0 }
  slot.retry = null
  slot.failureReason = ""
  addEvent(state, "task_replaced", now, {
    roundId: round.roundId,
    failedTaskId: replacementRecord.failedTaskId,
    replacementTaskId: replacementTask.id,
    accountId: targetAccount.id,
  })
  return { replaced: true }
}

async function advanceRound({ state, round, config, env, deps, now, lock = null }) {
  for (let guard = 0; guard < 2_000; guard++) {
    assertLockHeld(lock)
    const nowMs = now()
    const stop = readStopRequest(state.campaignDir, env)
    if (stop || deps.shouldStop?.()) {
      const stopInfo = stop || { reason: "coordinator stop", requestedAt: null }
      if (Object.keys(round.inFlight || {}).length) {
        writeRoundStopFile(round, stopInfo)
        if (Object.values(round.inFlight).some((item) => isProcessAlive(Number(item.pid)))) {
          state.status = "stopping"
          state.statusReason = stopInfo.reason || "stop requested"
          const wakeMs = nowMs + Math.max(250, config.stopPollMs)
          state.nextWakeAt = new Date(wakeMs).toISOString()
          return { kind: "waiting", stopping: true, wakeAt: wakeMs }
        }
        round.inFlight = {}
      }
      return await finalizeRoundStop({ state, round, config, stop: stopInfo, now })
    }
    if (round.inFlight && Object.keys(round.inFlight).length) {
      if (Object.values(round.inFlight).some((item) => isProcessAlive(Number(item.pid)))) {
        state.status = "waiting_gate"
        state.nextWakeAt = new Date(nowMs + Math.max(1_000, config.probeTtlMs || 5_000)).toISOString()
        return { kind: "waiting" }
      }
      const recoveredStates = readAccountStates(round)
      for (const [accountId, info] of Object.entries(round.inFlight)) {
        const active = (info.taskIds || []).filter((taskId) => {
          const slot = round.slots.find((item) => item.accountId === accountId && item.currentTaskId === taskId)
          if (!slot) return false
          const record = recoveredStates[accountId]?.tasks?.[taskId]
          return !record || (record.status !== "done" && record.status !== "failed")
        })
        if (active.length) {
          markWorkerCrash({
            state,
            round,
            accountId,
            taskIds: active,
            reason: "orchestrator recovered an interrupted task-runner",
            now,
            accountStates: recoveredStates,
          })
        }
      }
      round.inFlight = {}
    }
    if (existsSync(round.stopFile)) rmSync(round.stopFile, { force: true })
    if (config.isolation === "container" && !(await ensureSandboxReady({ state, config, env, deps, now }))) {
      return { kind: "waiting" }
    }
    await refreshAccountGates({ state, config, env, deps, now })
    round.qualityMode ||= config.qualityMode
    const accountStates = readAccountStates(round)
    const ready = readyAccounts(state)
    const batches = []
    const replacementNeeds = []
    let changed = false
    if (round.failurePause) return await finalizeRound({ state, round, config, now })
    for (const slot of round.slots) {
      if (slot.status === "done" || slot.status === "failed") continue
      const account = state.accounts[slot.accountId]
      const entry = round.accounts[slot.accountId]
      const record = accountStates[slot.accountId]?.tasks?.[slot.currentTaskId]
      if (config.qualityMode !== "lenient" && isAccountMismatch(record, entry.expectedAccountSource)) {
        if (slot.retry?.kind === "unresolved" && slot.retry.cause === "account_mismatch_resume") {
          if (account.gate) {
            slot.status = "retry_wait"
            slot.retry.nextAt = account.gate.retryAt
            continue
          }
          if (parseRetryAt(slot.retry.nextAt, 0) > nowMs) {
            slot.status = "retry_wait"
            continue
          }
          slot.status = "running"
          slot.retry = null
          addBatch(batches, account.id, slot.currentTaskId, { retryUnresolved: true })
          changed = true
          continue
        }
        const existingGate = account.gate?.kind === "account_mismatch" ? account.gate : null
        const attempts = (existingGate?.attempts || 0) + 1
        const message = `remote quality record account ${remoteAccountSource(record) || "unknown"} does not match expected ${entry.expectedAccountSource}`
        account.gate = makeGate(
          "account_mismatch",
          message,
          { nowMs, config, attempts, requiresHuman: true },
        )
        account.maxConcurrency = 0
        rebalanceAccountConcurrency(state, config)
        slot.status = "retry_wait"
        slot.retry = { kind: "unresolved", nextAt: account.gate.retryAt }
        slot.retries.unresolved = (slot.retries.unresolved || 0) + 1
        round.failurePause = true
        round.failurePauseKind = "account_mismatch"
        round.failurePauseReason = message
        addEvent(state, "account_mismatch", now, {
          accountId: account.id,
          taskId: slot.currentTaskId,
          expected: entry.expectedAccountSource,
          actual: remoteAccountSource(record),
        })
        changed = true
        continue
      }
      if (slot.retry?.kind === "replacement") {
        if (state.gates.source && gateRetryMs(state.gates.source) > nowMs) {
          slot.status = "retry_wait"
          slot.retry.nextAt = state.gates.source.retryAt
          continue
        }
        if (parseRetryAt(slot.retry.nextAt, 0) > nowMs) {
          slot.status = "retry_wait"
          continue
        }
        replacementNeeds.push({ slot, record: record || { error: slot.failureReason || "previous task failed" } })
        continue
      }
      if (slot.retry?.kind === "worker") {
        if (account.gate) {
          slot.status = "retry_wait"
          slot.retry.nextAt = account.gate.retryAt
          continue
        }
        if (parseRetryAt(slot.retry.nextAt, 0) > nowMs) {
          slot.status = "retry_wait"
          continue
        }
        if (!record || record.status === "running") {
          slot.status = "running"
          slot.retry = null
          addBatch(batches, slot.accountId, slot.currentTaskId)
          continue
        }
        slot.retry = null
      }
      if (!record) {
        slot.status = "pending"
        if (account.gate) {
          slot.status = "retry_wait"
          slot.retry = { kind: "account", nextAt: account.gate.retryAt }
        } else {
          slot.status = "running"
          addBatch(batches, slot.accountId, slot.currentTaskId)
        }
        continue
      }
      if (record.status === "running") {
        if (account.gate) {
          slot.status = "retry_wait"
          slot.retry = { kind: "worker", nextAt: account.gate.retryAt }
          continue
        }
        markWorkerCrash({
          state,
          round,
          accountId: slot.accountId,
          taskIds: [slot.currentTaskId],
          reason: `task ${slot.currentTaskId} remained running after worker exit`,
          now,
          accountStates,
        })
        changed = true
        continue
      }
      if (record.status === "done") {
        const task = (round.tasks || []).find((item) => item.id === slot.currentTaskId) || {}
        if (config.qualityMode !== "lenient" && isUnresolvedRecord(record, config, task)) {
          const pauseGate = state.gates.remote_quality
          if (pauseGate?.requiresHuman && pauseGate.taskId === slot.currentTaskId) {
            slot.status = "retry_wait"
            slot.retry = { kind: "unresolved", nextAt: pauseGate.retryAt }
            round.failurePause = true
            round.failurePauseKind = "remote_quality_unresolved"
            round.failurePauseReason = pauseGate.message
            changed = true
            continue
          }
          if (account.gate) {
            slot.status = "retry_wait"
            slot.retry = { kind: "unresolved", nextAt: account.gate.retryAt }
            continue
          }
          const retry = slot.retry?.kind === "unresolved" ? slot.retry : null
          if (retry) {
            if (parseRetryAt(retry.nextAt, 0) > nowMs) {
              slot.status = "retry_wait"
              continue
            }
            slot.status = "running"
            slot.retry = null
            addBatch(batches, account.id, slot.currentTaskId, { retryUnresolved: true })
            continue
          }
          if (slot.retries.unresolved >= config.maxUnresolvedRetries) {
            const gate = makeGate(
              "remote_quality_unresolved",
              `task ${slot.currentTaskId} unresolved after ${slot.retries.unresolved} retries`,
              { nowMs, config, attempts: slot.retries.unresolved + 1, requiresHuman: true },
            )
            gate.taskId = slot.currentTaskId
            state.gates.remote_quality = gate
            slot.status = "retry_wait"
            slot.retry = { kind: "unresolved", nextAt: gate.retryAt }
            round.failurePause = true
            round.failurePauseKind = "remote_quality_unresolved"
            round.failurePauseReason = gate.message
            changed = true
            continue
          }
          slot.retries.unresolved = (slot.retries.unresolved || 0) + 1
          slot.retry = {
            kind: "unresolved",
            nextAt: new Date(nowMs + computeBackoff(config, slot.retries.unresolved)).toISOString(),
          }
          slot.status = "retry_wait"
          changed = true
          continue
        }
        if (state.gates.remote_quality?.taskId === slot.currentTaskId) delete state.gates.remote_quality
        slot.status = "done"
        slot.retry = null
        if (!slot.history.some((item) => item.taskId === slot.currentTaskId && item.status === "done")) {
          slot.history.push({
            taskId: slot.currentTaskId,
            accountId: slot.accountId,
            status: "done",
            attempts: record.attempts || 1,
            finishedAt: record.finishedAt || null,
          })
        }
        continue
      }
      if (record.status === "failed") {
        const classification = failureClassification(record, config)
        if (slot.retry?.kind === "failed") {
          if (account.gate || parseRetryAt(slot.retry.nextAt, 0) > nowMs) {
            slot.status = "retry_wait"
            if (account.gate) slot.retry.nextAt = account.gate.retryAt
            continue
          }
          slot.status = "running"
          slot.retry = null
          addBatch(batches, account.id, slot.currentTaskId, { retryFailed: true })
          continue
        }
        if (classification.kind === "account_auth" || classification.kind === "account_rate_limit") {
          if (!account.gate) {
            const attempts = (slot.retries.account || 0) + 1
            account.gate = makeGate(classification.kind, record.error || "account gate", {
              nowMs, config, attempts, requiresHuman: classification.kind === "account_auth",
            })
            account.maxConcurrency = 0
            slot.retries.account = attempts
            rebalanceAccountConcurrency(state, config)
          }
          slot.status = "retry_wait"
          slot.retry = { kind: "failed", cause: classification.kind, nextAt: account.gate.retryAt }
          changed = true
          continue
        }
        if (classification.kind === "sandbox_required") {
          state.gates.sandbox = makeGate(
            "sandbox_runtime_error",
            record.error || "sandbox runtime unavailable",
            { nowMs, config, attempts: (slot.retries.account || 0) + 1 },
          )
          slot.status = "retry_wait"
          slot.retry = { kind: "failed", cause: "sandbox", nextAt: state.gates.sandbox.retryAt }
          changed = true
          continue
        }
        if (config.qualityMode !== "lenient" && classification.kind === "account_mismatch") {
          const attempts = (slot.retries.unresolved || 0) + 1
          const message = record.error || "account mismatch"
          account.gate = makeGate("account_mismatch", record.error || "account mismatch", {
            nowMs, config, attempts, requiresHuman: true,
          })
          account.maxConcurrency = 0
          rebalanceAccountConcurrency(state, config)
          slot.status = "retry_wait"
          slot.retry = { kind: "unresolved", nextAt: account.gate.retryAt }
          slot.retries.unresolved = attempts
          round.failurePause = true
          round.failurePauseKind = "account_mismatch"
          round.failurePauseReason = message
          changed = true
          continue
        }
        replacementNeeds.push({ slot, record })
      }
    }
    for (const need of replacementNeeds) {
      updateFailureState(state, round, need.slot, need.record, accountStates, now)
      const replacement = await applyReplacement({
        state,
        round,
        config,
        env,
        deps,
        ready,
        slot: need.slot,
        record: need.record,
        now,
      })
      if (replacement.pause) round.failurePause = true
      if (replacement.terminal || replacement.waiting || replacement.replaced) changed = true
    }
    if (round.failurePause) {
      return await finalizeRound({ state, round, config, now })
    }
    if (batches.length) {
      for (const slot of round.slots) {
        if (batches.some((batch) => batch.accountId === slot.accountId && batch.taskIds.includes(slot.currentTaskId))) {
          slot.status = "running"
          slot.retry = null
        }
      }
      state.status = "running"
      saveCampaignState(state.campaignDir, state, { now })
      await runAccountBatches({ state, round, batches, env, deps, now, lock })
      assertLockHeld(lock)
      saveCampaignState(state.campaignDir, state, { now })
      continue
    }
    if (changed) continue
    const allTerminal = round.slots.every((slot) => slot.status === "done" || slot.status === "failed")
    if (allTerminal) {
      return await finalizeRound({ state, round, config, now })
    }
    const wakeMs = earliestWakeAt(state, config, nowMs)
    state.status = "waiting_gate"
    state.nextWakeAt = new Date(wakeMs).toISOString()
    state.statusReason = describeGates(state)
    return { kind: "waiting", wakeAt: wakeMs }
  }
  throw new Error("round state machine exceeded iteration guard")
}

function describeGates(state) {
  const parts = []
  if (state.gates.sandbox) parts.push(`sandbox=${state.gates.sandbox.kind}`)
  if (state.gates.source) parts.push(`source=${state.gates.source.kind}`)
  if (state.gates.remote_quality) parts.push(`remote_quality=${state.gates.remote_quality.kind}`)
  if (state.gates.failure) parts.push(`failure=${state.gates.failure.kind}`)
  for (const account of Object.values(state.accounts)) {
    if (account.gate) parts.push(`account:${account.id}=${account.gate.kind}`)
  }
  const retry = state.activeRound?.slots?.find((slot) => slot.retry)
  if (retry?.retry) parts.push(`slot:${retry.slotId}=${retry.retry.kind}`)
  return parts.join("; ")
}

async function finalizeRound({ state, round, config, now }) {
  const accountStates = readAccountStates(round)
  round.inFlight = {}
  const summary = roundSummary(round, accountStates)
  if (round.failurePause) {
    round.status = round.failurePauseKind
      ? `paused_${round.failurePauseKind}`
      : "paused_failure_threshold"
    round.pausedAt = new Date(now()).toISOString()
    round.finishedAt = null
    round.pauseReason = round.failurePauseReason ||
      `${round.conclusiveFailures.length} conclusive failures reached pause threshold`
    state.gates.failure = makeGate(
      round.failurePauseKind || "failure_pause_threshold",
      round.pauseReason,
      { nowMs: now(), config, attempts: 1, requiresHuman: true },
    )
    writeRoundArtifacts(state, round, accountStates, summary, { final: false, report: true })
    runAutomaticCleanup(state, config, now)
    addEvent(state, "round_paused", now, {
      roundId: round.roundId,
      status: round.status,
      reason: state.gates.failure.message,
    })
    state.status = "paused"
    state.statusReason = state.gates.failure.message
    state.nextWakeAt = null
    return { kind: "paused" }
  }
  if (summary.activeFailed > 0) {
    round.status = "completed_with_failures"
  } else if (summary.libraryReplacementCount > 0) {
    round.status = "completed_with_replacements"
  } else {
    round.status = "completed"
  }
  round.finishedAt = new Date(now()).toISOString()
  writeRoundArtifacts(state, round, accountStates, summary, { final: true })
  state.rounds.push({
    roundId: round.roundId,
    qualityMode: round.qualityMode || config.qualityMode,
    startedAt: round.startedAt,
    finishedAt: round.finishedAt,
    status: round.status,
    concurrency: round.concurrency || 0,
    concurrencySource: round.concurrencySource || "",
    tasks: round.tasks,
    accounts: round.accounts,
    slots: round.slots,
    replacements: round.replacements,
    replacementErrors: round.replacementErrors,
    replacementLimitReached: Boolean(round.replacementLimitReached),
    summary,
  })
  state.summary.roundsCompleted = state.rounds.length
  state.summary.tasksDone += summary.activeDone
  state.summary.tasksFailed += summary.activeFailed
  state.activeRound = null
  runAutomaticCleanup(state, config, now)
  addEvent(state, "round_finished", now, { roundId: round.roundId, status: round.status })
  state.status = "running"
  state.statusReason = ""
  return { kind: "completed" }
}

async function finalizeRoundStop({
  state,
  round,
  config,
  stop,
  now,
  stopReason = null,
  stopDecision = "stopped_gracefully",
}) {
  const accountStates = readAccountStates(round)
  const startedTaskIds = []
  const notStartedTaskIds = []
  for (const slot of round.slots) {
    const record = accountStates[slot.accountId]?.tasks?.[slot.currentTaskId]
    if (slot.status === "done" || slot.status === "failed") {
      if (slot.status === "done" || slot.started) startedTaskIds.push(slot.currentTaskId)
      continue
    }
    if (slot.started || record) {
      startedTaskIds.push(slot.currentTaskId)
      if (record?.status === "done") {
        slot.status = "done"
        slot.retry = null
        if (!slot.history.some((item) => item.taskId === slot.currentTaskId && item.status === "done")) {
          slot.history.push({
            taskId: slot.currentTaskId,
            accountId: slot.accountId,
            status: "done",
            attempts: record.attempts || 1,
            finishedAt: record.finishedAt || null,
          })
        }
      } else if (record?.status === "failed") {
        slotTerminalFailed(slot, record.error || "task failed before stop")
      } else {
        slot.status = "retry_wait"
      }
    } else {
      notStartedTaskIds.push(slot.currentTaskId)
      slot.status = "pending"
      slot.retry = null
    }
  }
  round.inFlight = {}
  const summary = roundSummary(round, accountStates)
  const stopSummary = {
    ...summary,
    startedTaskCount: startedTaskIds.length,
    notStartedTaskCount: notStartedTaskIds.length,
    notStartedTaskIds,
    startedTaskIds,
  }
  const reason = stopReason || stop?.reason || "stop requested"
  round.status = "stopped_gracefully"
  round.stopReason = reason
  round.stopDecision = stopDecision
  round.stop = {
    reason,
    requestedAt: stop?.requestedAt || null,
    decision: stopDecision,
    startedTaskCount: startedTaskIds.length,
    notStartedTaskCount: notStartedTaskIds.length,
    notStartedTaskIds,
  }
  round.finishedAt = new Date(now()).toISOString()
  writeRoundArtifacts(state, round, accountStates, stopSummary, { final: true })
  state.status = "stopped_gracefully"
  state.statusReason = reason
  state.stop = round.stop
  state.stopReason = reason
  state.stopDecision = stopDecision
  state.summary = {
    ...(state.summary || emptySummary()),
    startedTaskCount: startedTaskIds.length,
    notStartedTaskCount: notStartedTaskIds.length,
    notStartedTaskIds,
    startedTaskIds,
  }
  state.lastRoundSummary = stopSummary
  state.nextWakeAt = null
  runAutomaticCleanup(state, config, now)
  saveCampaignState(state.campaignDir, state, { now })
  const archived = archiveStopRequest(state.campaignDir, stop, now)
  addEvent(state, "round_stopped", now, {
    roundId: round.roundId,
    reason,
    startedTaskCount: startedTaskIds.length,
    notStartedTaskCount: notStartedTaskIds.length,
    archivedStopRequest: archived || null,
  })
  return { kind: "stopped" }
}

function resetPausedStateForResume(state, nowMs) {
  state.gates ||= { sandbox: null, source: null, failure: null, remote_quality: null }
  state.gates.failure = null
  state.gates.remote_quality = null
  for (const account of Object.values(state.accounts || {})) {
    if (!account.gate) continue
    if (["account_mismatch", "account_auth", "account_rate_limit", "worker_crash", "worker_crash_limit"].includes(account.gate.kind)) {
      account.gate = null
    }
  }
  const round = state.activeRound
  if (round) {
    const pausedKind = round.failurePauseKind
      || (String(round.status || "").startsWith("paused_") ? String(round.status).slice("paused_".length) : "")
    round.failurePause = false
    round.failurePauseKind = ""
    round.failurePauseReason = ""
    round.pauseReason = ""
    round.pausedAt = null
    round.finishedAt = null
    if (String(round.status || "").startsWith("paused_") || round.status === "running") {
      round.status = "running"
    }
    const nowIso = new Date(nowMs).toISOString()
    for (const slot of round.slots || []) {
      if (!slot.retry) continue
      slot.retry.nextAt = nowIso
      if (slot.retry.kind === "unresolved") {
        slot.retries.unresolved = 0
        if (pausedKind === "account_mismatch") {
          slot.status = "retry_wait"
          slot.retry = { kind: "unresolved", cause: "account_mismatch_resume", nextAt: nowIso }
        }
      }
      if (slot.retry.kind === "worker") slot.retries.worker = 0
      if (slot.retry.kind === "failed") slot.retries.account = 0
    }
  }
  rebalanceAccountConcurrency(state, state.config)
}

function mergeIncomingConfig(state, rawConfig, { campaignDir, env, deps }) {
  if (!rawConfig) return state.config
  const normalized = normalizeCampaignConfig(rawConfig, {
    campaignDir,
    baseDir: rawConfig.baseDir || campaignDir,
    env,
  })
  if (state) {
    const existingAccounts = Object.values(state.accounts || {})
      .map((account) => `${account.id}:${account.profile}:${account.authTokenFile || ""}:${account.gatewayKeyFile || ""}`)
      .sort()
    const incomingMap = normalized.accounts || normalized.accountProfiles
    if (incomingMap) {
      const resolvedIncoming = resolveOrchestratorAccounts(normalized, {
        env,
        loadProfiles: deps.loadProfiles,
      }).map((account) => `${account.id}:${account.profile}:${account.authTokenFile || ""}:${account.gatewayKeyFile || ""}`).sort()
      if (existingAccounts.join("|") !== resolvedIncoming.join("|")) {
        throw new Error("accounts cannot change after campaign state has been created")
      }
    }
    state.config = normalized
    state.qualityMode = normalized.qualityMode
    return normalized
  }
  return normalized
}

function prepareStateForRun({ state, config, accounts, now, deps }) {
  if (!state) {
    state = createCampaignState({
      campaignDir: config.campaignDir,
      config,
      accounts,
      now,
    })
  }
  if (!state.queueInitialized) {
    const initial = loadManifestQueue(config, state.accounts)
    state.queue = initial
    registerManagedRepos(state, initial, now)
    state.queueInitialized = true
    state.usedRepoKeys = [...new Set([...(state.usedRepoKeys || []), ...repoKeysFromLedger(config.repoLedgerFile)])]
  }
  if (state.usedRepoKeys?.length === undefined) state.usedRepoKeys = []
  if (state.usedTaskIds === undefined) state.usedTaskIds = []
  state.managedRepos ||= {}
  if (!state.summary) state.summary = emptySummary()
  if (!state.events) state.events = []
  if (!state.gates) state.gates = { sandbox: null, source: null, failure: null, remote_quality: null }
  if (state.gates.remote_quality === undefined) state.gates.remote_quality = null
  for (const account of Object.values(state.accounts || {})) {
    const probeConcurrency = Number(account.probe?.summary?.concurrency)
    const demand = Number.isFinite(probeConcurrency) && probeConcurrency > 0
      ? probeConcurrency
      : Number(account.demandConcurrency) > 0
        ? Number(account.demandConcurrency)
        : config.concurrency
    account.demandConcurrency = Math.min(config.concurrency, Math.max(1, Math.floor(demand)))
  }
  rebalanceAccountConcurrency(state, config)
  return state
}

function assertLockHeld(lock) {
  if (!lock) return
  if (typeof lock.verify !== "function") return
  if (lock.verify()) return
  const error = new Error(lock.lostReason || "campaign lock was lost")
  error.code = "CAMPAIGN_LOCK_LOST"
  throw error
}

async function runCampaignUnlocked({
  campaignDir = "",
  config: rawConfig = null,
  env = process.env,
  deps = {},
  lock = null,
} = {}) {
  const resolvedCampaignDir = resolve(String(campaignDir || rawConfig?.campaignDir || "").trim())
  if (!resolvedCampaignDir) throw new Error("campaignDir is required")
  assertLockHeld(lock)
  const now = deps.now || Date.now
  let state = loadCampaignState(resolvedCampaignDir)
  let config = null
  let accounts = null
  if (rawConfig) {
    config = mergeIncomingConfig(state, rawConfig, { campaignDir: resolvedCampaignDir, env, deps })
  } else if (state) {
    config = normalizeCampaignConfig(state.config, {
      campaignDir: resolvedCampaignDir,
      baseDir: state.config.baseDir || resolvedCampaignDir,
      env,
    })
    state.config = config
  } else {
    throw new Error("campaign config is required for the first run")
  }
  if (!state) {
    accounts = resolveOrchestratorAccounts(config, {
      env,
      loadProfiles: deps.loadProfiles,
    })
  }
  validateAccountIsolation({ config, accounts: accounts || state.accounts })
  state = prepareStateForRun({ state, config, accounts, now, deps })
  if (state.status === "completed") {
    const maxRoundsReached = config.maxRounds > 0 && state.rounds.length >= config.maxRounds
    if (maxRoundsReached || state.statusReason === "queue exhausted") {
      return { state, outcome: "completed" }
    }
  }
  if (state.status === "paused" && state.gates?.failure) {
    return { state, outcome: "paused" }
  }
  if (["completed", "paused", "stopped_gracefully"].includes(state.status)) {
    state.stop = null
    state.stopReason = ""
    state.stopDecision = ""
    state.finishedAt = null
    delete state.summary?.startedTaskCount
    delete state.summary?.notStartedTaskCount
    delete state.summary?.notStartedTaskIds
    delete state.summary?.startedTaskIds
    delete state.lastRoundSummary
    if (state.status === "paused") resetPausedStateForResume(state, now())
    if (state.activeRound?.status === "stopped_gracefully") {
      state.activeRound.status = "running"
      state.activeRound.stop = null
      state.activeRound.stopReason = ""
      state.activeRound.stopDecision = ""
      state.activeRound.finishedAt = null
      state.activeRound.inFlight = {}
    }
  }
  state.status = "running"
  state.lastError = null
  saveCampaignState(state.campaignDir, state, { now })
  for (;;) {
    assertLockHeld(lock)
    const nowMs = now()
    const stop = readStopRequest(resolvedCampaignDir, env)
    if ((stop || deps.shouldStop?.()) && !state.activeRound) {
      const stopInfo = stop || { reason: "stop requested by coordinator", requestedAt: null }
      state.status = "stopped_gracefully"
      state.statusReason = stopInfo.reason || "stop requested"
      state.stopReason = state.statusReason
      state.stopDecision = "stopped_gracefully"
      state.stop = { reason: state.statusReason, requestedAt: stopInfo.requestedAt || null, decision: "stopped_gracefully" }
      state.summary = {
        ...(state.summary || emptySummary()),
        startedTaskCount: 0,
        notStartedTaskCount: 0,
        notStartedTaskIds: [],
      }
      saveCampaignState(resolvedCampaignDir, state, { now })
      if (stop) archiveStopRequest(resolvedCampaignDir, stopInfo, now)
      return { state, outcome: "stopped" }
    }
    if (!state.activeRound) {
      if (config.maxRounds > 0 && state.rounds.length >= config.maxRounds) {
        state.status = "completed"
        state.statusReason = "maxRounds reached"
        state.finishedAt = new Date(nowMs).toISOString()
        state.nextWakeAt = null
        state.summary = {
          ...(state.summary || emptySummary()),
          roundsCompleted: state.rounds.length,
        }
        saveCampaignState(state.campaignDir, state, { now })
        return { state, outcome: "completed" }
      }
      if (!await ensureSandboxReady({ state, config, env, deps, now })) {
        state.status = "waiting_gate"
        state.statusReason = describeGates(state)
        state.nextWakeAt = new Date(earliestWakeAt(state, config, nowMs)).toISOString()
        saveCampaignState(state.campaignDir, state, { now })
        return { state, outcome: "waiting", wakeAt: gateRetryMs(state.gates.sandbox) }
      }
      await refreshAccountGates({ state, config, env, deps, now })
      if (!readyAccounts(state).length) {
        const wakeMs = earliestWakeAt(state, config, nowMs)
        state.status = "waiting_gate"
        state.statusReason = describeGates(state)
        state.nextWakeAt = new Date(wakeMs).toISOString()
        saveCampaignState(state.campaignDir, state, { now })
        return { state, outcome: "waiting", wakeAt: wakeMs }
      }
      const prepared = await prepareRound({ state, config, env, deps, now })
      if (prepared.kind === "waiting") {
        const wakeMs = earliestWakeAt(state, config, nowMs)
        state.status = "waiting_gate"
        state.statusReason = describeGates(state) || "waiting for available tasks"
        state.nextWakeAt = new Date(wakeMs).toISOString()
        saveCampaignState(state.campaignDir, state, { now })
        return { state, outcome: "waiting", wakeAt: wakeMs }
      }
      if (prepared.kind === "done") {
        state.status = "completed"
        state.statusReason = "queue exhausted"
        state.finishedAt = new Date(now()).toISOString()
        state.nextWakeAt = null
        saveCampaignState(state.campaignDir, state, { now })
        return { state, outcome: "completed" }
      }
      if (prepared.kind === "no_tasks") {
        state.status = "failed"
        state.statusReason = "no tasks available for the first round"
        state.finishedAt = new Date(now()).toISOString()
        saveCampaignState(state.campaignDir, state, { now })
        return { state, outcome: "failed" }
      }
      state.activeRound = prepared.round
      saveCampaignState(state.campaignDir, state, { now })
    }
    const result = await advanceRound({
      state,
      round: state.activeRound,
      config: configForRound(config, state.activeRound),
      env,
      deps,
      now,
      lock,
    })
    assertLockHeld(lock)
    if (result.kind === "waiting") {
      state.status = result.stopping ? "stopping" : "waiting_gate"
      state.statusReason = state.statusReason || describeGates(state)
      const wakeMs = result.wakeAt ?? earliestWakeAt(state, configForRound(config, state.activeRound), now())
      state.nextWakeAt = new Date(wakeMs).toISOString()
      saveCampaignState(state.campaignDir, state, { now })
      return { state, outcome: "waiting", wakeAt: wakeMs }
    }
    if (result.kind === "stopped") {
      return { state, outcome: "stopped" }
    }
    if (result.kind === "paused") {
      saveCampaignState(state.campaignDir, state, { now })
      return { state, outcome: "paused" }
    }
    saveCampaignState(state.campaignDir, state, { now })
    if (config.roundPauseMs > 0 && !readStopRequest(resolvedCampaignDir, env)) {
      await (deps.sleep || sleep)(config.roundPauseMs)
    }
  }
}

export async function runCampaign({
  campaignDir = "",
  config: rawConfig = null,
  env = process.env,
  deps = {},
} = {}) {
  const requested = String(campaignDir || rawConfig?.campaignDir || "").trim()
  if (!requested) throw new Error("campaignDir is required")
  const target = resolve(requested)
  const lock = acquireInstanceLock(target)
  try {
    return await runCampaignUnlocked({ campaignDir: target, config: rawConfig, env, deps, lock })
  } finally {
    lock.release()
  }
}

export async function resumeCampaign({
  campaignDir = "",
  config: rawConfig = null,
  env = process.env,
  deps = {},
} = {}) {
  const requested = String(campaignDir || rawConfig?.campaignDir || "").trim()
  if (!requested) throw new Error("campaignDir is required")
  const target = resolve(requested)
  const lock = acquireInstanceLock(target)
  try {
    const state = loadCampaignState(target)
    if (!state) throw new Error(`no campaign state at ${join(target, STATE_FILE)}`)
    const paused = state.status === "paused" || Boolean(state.gates?.failure) || Boolean(state.activeRound?.failurePause)
    if (!paused) return { state, outcome: "not_paused" }
    const now = deps.now || Date.now
    resetPausedStateForResume(state, now())
    state.status = "running"
    state.statusReason = ""
    state.finishedAt = null
    state.lastError = null
    addEvent(state, "campaign_resumed", now, { reason: "manual resume" })
    saveCampaignState(target, state, { now })
    return await runCampaignUnlocked({ campaignDir: target, config: rawConfig, env, deps, lock })
  } finally {
    lock.release()
  }
}

export async function superviseCampaign({
  campaignDir = "",
  childArgs = [],
  env = process.env,
  deps = {},
} = {}) {
  const now = deps.now || Date.now
  const wait = deps.sleep || sleep
  const absoluteCampaign = resolve(campaignDir || ".")
  const readState = deps.readState || (async () => readJsonIfExists(join(absoluteCampaign, STATE_FILE)))
  const isStopRequested = deps.isStopRequested || (() => existsSync(join(absoluteCampaign, STOP_FILE)))
  const spawnWorker = deps.spawnWorker || (async (args) => {
    if (!args.length) throw new Error("supervise requires childArgs")
    return await spawnAndWait(args[0], args.slice(1), { cwd: process.cwd(), env, stdio: "inherit" })
  })
  const restartDelayMs = Math.max(0, Number(deps.restartDelayMs) || 0)
  const maxRestarts = Math.max(0, Number(deps.maxRestarts) || 0)
  let restarts = 0
  let spawns = 0
  for (;;) {
    if (isStopRequested()) return { status: "stopped", restarts, spawns }
    spawns++
    let exit = null
    try {
      exit = await spawnWorker(childArgs)
    } catch (error) {
      exit = { exitCode: -1, signal: null, error: sanitizeLogMessage(error) }
    }
    const state = await readState()
    const status = state?.status || "unknown"
    if (isStopRequested() || TERMINAL_STATUSES.has(status)) {
      return { status: isStopRequested() && !TERMINAL_STATUSES.has(status) ? "stopped" : status, restarts, spawns, exitCode: exit?.exitCode ?? null }
    }
    let lockHolder = null
    try { lockHolder = readJsonIfExists(join(absoluteCampaign, LOCK_FILE)) } catch {}
    let lockHeldByOther = false
    if (lockHolder) {
      const holderPid = Number(lockHolder.pid)
      if (lockHolder.host === hostname()) {
        lockHeldByOther = Number.isSafeInteger(holderPid) && holderPid !== process.pid && isProcessAlive(holderPid)
      } else {
        const beat = Date.parse(lockHolder.heartbeatAt || lockHolder.startedAt || "")
        lockHeldByOther = Number.isFinite(beat) && now() - beat <= DEFAULT_LOCK_STALE_MS
      }
    }
    if (exit?.exitCode !== 0 && lockHeldByOther) {
      return { status: "lock_lost", restarts, spawns, exitCode: exit.exitCode }
    }
    if (maxRestarts > 0 && restarts >= maxRestarts) {
      return { status: "restart_limit", restarts, spawns, exitCode: exit?.exitCode ?? null }
    }
    restarts++
    deps.logger?.({
      at: new Date(now()).toISOString(),
      type: "worker_restart",
      restart: restarts,
      exitCode: exit?.exitCode ?? null,
      error: exit?.error || null,
    })
    if (restartDelayMs > 0) await wait(restartDelayMs)
  }
}

export function acquireInstanceLock(campaignDir, {
  name = LOCK_FILE,
  staleMs = DEFAULT_LOCK_STALE_MS,
  now = Date.now,
  isAlive = isProcessAlive,
} = {}) {
  const absCampaign = resolve(campaignDir)
  mkdirSync(absCampaign, { recursive: true })
  const path = join(absCampaign, name)
  const token = randomUUID()
  const metadata = {
    pid: process.pid,
    host: hostname(),
    token,
    startedAt: new Date(now()).toISOString(),
    heartbeatAt: new Date(now()).toISOString(),
  }
  let lockFd = null
  let lost = false
  let lostReason = ""
  let timer = null
  const controller = new AbortController()
  const writeLockFile = () => {
    if (lockFd === null) return
    const payload = JSON.stringify(metadata, null, 2) + "\n"
    ftruncateSync(lockFd, 0)
    writeSync(lockFd, payload, 0, "utf8")
  }
  const readPrevious = () => {
    try { return readJsonIfExists(path) } catch { return null }
  }
  const markLost = (reason) => {
    if (lost) return false
    lost = true
    lostReason = String(reason || "campaign lock was replaced or removed")
    if (timer) clearInterval(timer)
    timer = null
    if (lockFd !== null) {
      try { closeSync(lockFd) } catch {}
      lockFd = null
    }
    try { controller.abort(new Error(lostReason)) } catch {}
    return false
  }
  const refreshHeartbeat = ({ verifyOnly = false } = {}) => {
    if (lost) return false
    const current = readPrevious()
    if (!current || current.token !== token) {
      return markLost("campaign lock was replaced or removed")
    }
    if (verifyOnly) return true
    metadata.heartbeatAt = new Date(now()).toISOString()
    try {
      writeLockFile()
    } catch (error) {
      return markLost(`campaign lock heartbeat failed: ${error?.message || error}`)
    }
    return true
  }
  const stalePrevious = (previous) => {
    let stale = false
    if (previous && previous.host === hostname() && Number.isSafeInteger(Number(previous.pid))) {
      stale = !isAlive(Number(previous.pid))
    } else if (previous) {
      const beat = Date.parse(previous.heartbeatAt || previous.startedAt || "")
      stale = !Number.isFinite(beat) || now() - beat > staleMs
    } else {
      try { stale = now() - statSync(path).mtimeMs > Math.min(staleMs, 30_000) } catch {}
    }
    return stale
  }
  const reclaimDirIsStale = (reclaimPath) => {
    let entries = []
    try { entries = readdirSync(reclaimPath) } catch { return false }
    const markers = entries.filter((entry) => /^owner-.+\.json$/.test(entry))
    if (!markers.length) {
      try {
        return now() - statSync(reclaimPath).mtimeMs > Math.min(staleMs, 30_000)
      } catch {
        return false
      }
    }
    for (const marker of markers) {
      let info
      try { info = readJsonIfExists(join(reclaimPath, marker)) } catch { info = null }
      if (info?.host === hostname() && Number.isSafeInteger(Number(info.pid)) && isAlive(Number(info.pid))) {
        return false
      }
      const beat = Date.parse(info?.startedAt || info?.heartbeatAt || "")
      if (!Number.isFinite(beat) || now() - beat > Math.max(staleMs, 60_000)) continue
      return false
    }
    return true
  }
  const tryCreate = () => {
    try {
      lockFd = openSync(path, "wx", 0o600)
      writeLockFile()
      return true
    } catch (error) {
      if (lockFd !== null) {
        try { closeSync(lockFd) } catch {}
        lockFd = null
      }
      if (error?.code === "EEXIST") return false
      throw error
    }
  }
  if (!tryCreate()) {
    const previous = readPrevious()
    const stale = previous ? stalePrevious(previous) : (!existsSync(path) || stalePrevious(null))
    if (!stale) {
      throw new Error(`campaign lock is held${previous?.pid ? ` by pid ${previous.pid}` : ""}: ${path}`)
    }
    const reclaimPath = `${path}.reclaim`
    const reclaimToken = randomUUID()
    const reclaimMarker = join(reclaimPath, `owner-${reclaimToken}.json`)
    let reclaim = false
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        mkdirSync(reclaimPath)
        writeFileSync(reclaimMarker, JSON.stringify({
          pid: process.pid,
          host: hostname(),
          token: reclaimToken,
          startedAt: new Date(now()).toISOString(),
        }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
        reclaim = true
        break
      } catch (error) {
        if (error?.code !== "EEXIST") throw error
        if (!reclaimDirIsStale(reclaimPath)) break
        const quarantine = `${reclaimPath}.stale-${randomUUID()}`
        try {
          renameSync(reclaimPath, quarantine)
        } catch (renameError) {
          if (renameError?.code === "ENOENT") continue
          break
        }
        try { rmSync(quarantine, { recursive: true, force: true }) } catch {}
        continue
      }
    }
    if (!reclaim) {
      throw new Error(`campaign lock is held while another process is reclaiming it: ${path}`)
    }
    const ownsReclaim = () => existsSync(reclaimMarker)
    try {
      if (!ownsReclaim()) throw new Error(`campaign lock reclaim ownership was lost: ${path}`)
      const current = readPrevious()
      const currentStale = current ? stalePrevious(current) : (!existsSync(path) || stalePrevious(null))
      if (!currentStale) {
        throw new Error(`campaign lock changed during stale recovery${current?.pid ? ` (pid ${current.pid})` : ""}: ${path}`)
      }
      if (!ownsReclaim()) throw new Error(`campaign lock reclaim ownership was lost: ${path}`)
      try { unlinkSync(path) } catch {}
      if (!tryCreate()) throw new Error(`could not acquire campaign lock: ${path}`)
    } finally {
      if (ownsReclaim()) {
        try { unlinkSync(reclaimMarker) } catch {}
        try { rmdirSync(reclaimPath) } catch {}
      }
    }
  }
  const heartbeatInterval = Math.max(500, Math.min(30_000, Math.floor(staleMs / 3)))
  timer = setInterval(() => {
    try { refreshHeartbeat() } catch {}
  }, heartbeatInterval)
  timer.unref?.()
  return {
    path,
    token,
    get lost() { return lost },
    get lostReason() { return lostReason },
    get signal() { return controller.signal },
    verify() {
      return refreshHeartbeat({ verifyOnly: true })
    },
    heartbeat() {
      return refreshHeartbeat()
    },
    release() {
      if (timer) clearInterval(timer)
      timer = null
      if (lockFd !== null) {
        try { closeSync(lockFd) } catch {}
        lockFd = null
      }
      try {
        const current = readJsonIfExists(path)
        if (current?.token === token) unlinkSync(path)
      } catch {}
    },
  }
}

async function loadCliConfig(options) {
  const campaignDir = resolve(options.campaign)
  let raw = {}
  let baseDir = process.cwd()
  if (options.config) {
    const configPath = resolve(options.config)
    raw = readJson(configPath)
    baseDir = dirname(configPath)
  }
  if (options.tasks) raw = { ...raw, source: { type: "manifest", manifest: resolve(options.tasks) } }
  if (options.accountsFile) raw = { ...raw, accountsFile: resolve(options.accountsFile) }
  if (options.isolation) raw = { ...raw, isolation: options.isolation }
  if (options.autoInstallSandbox) raw = { ...raw, autoInstallSandbox: true }
  if (options.browserCreds !== null) raw = { ...raw, browserCreds: options.browserCreds }
  if (options.rounds !== null) raw = { ...raw, maxRounds: options.rounds }
  if (options.tasksPerRound !== null) raw = { ...raw, tasksPerRound: options.tasksPerRound }
  if (options.qualityModeExplicit) raw = { ...raw, qualityMode: options.qualityMode }
  raw = { ...raw, campaignDir }
  return normalizeCampaignConfig(raw, { campaignDir, baseDir })
}

function printOrchestratorHelp() {
  process.stdout.write(`Usage:
  node scripts/quality-orchestrator.mjs run --campaign <dir> --config <campaign.json> [--json]
  node scripts/quality-orchestrator.mjs daemon --campaign <dir> --config <campaign.json>
  node scripts/quality-orchestrator.mjs supervise --campaign <dir> --config <campaign.json>
  node scripts/quality-orchestrator.mjs status --campaign <dir> [--json]
  node scripts/quality-orchestrator.mjs stop --campaign <dir> [--reason "..."]
  node scripts/quality-orchestrator.mjs cleanup --campaign <dir> [--config <campaign.json>] [--json]
  node scripts/quality-orchestrator.mjs resume --campaign <dir> [--config <campaign.json>] [--json]

Options:
  --campaign <dir>            Persistent campaign directory (required)
  --config <file>             Campaign JSON config
  --tasks <file>              Manifest source override (manifest mode)
  --accounts-file <file>      Explicit accountProfiles/accounts mapping
  --rounds <n>                Max rounds; 0 means unlimited
  --tasks-per-round <n>       Tasks selected for each round
  --quality-mode <mode>       strict | lenient (default: strict)
  --isolation <mode>          host | container | off (default: container on Windows, host elsewhere)
  --auto-install-sandbox      Explicitly pre-authorize container setup when missing
  --browser-creds / --no-browser-creds  Allow or forbid local browser token discovery (default: off)
  --poll-ms <ms>              Gate poll interval for daemon (default: ${DEFAULT_POLL_MS})
  --restart-delay-ms <ms>     Supervisor restart delay (default: 5000)
  --max-restarts <n>          Supervisor restart limit; 0 means unlimited
  --reason <text>             Stop reason for the stop subcommand
  --json                      JSON output
  -h, --help                  Show help
`)
}

async function waitWhileRunning({ campaignDir, wakeAt, pollMs, env = process.env, deps, now, signal = null }) {
  const wait = deps.sleep || sleep
  while (true) {
    if (readStopRequest(campaignDir, env) || signal?.aborted || deps.shouldStop?.()) return
    const target = Number.isFinite(Number(wakeAt)) ? Number(wakeAt) : now() + pollMs
    const delay = Math.max(1, Math.min(pollMs, target - now()))
    await wait(delay)
    if (signal?.aborted || now() >= target) return
  }
}

function installStopSignalHandlers(campaignDir, env = process.env) {
  const handler = (signal) => {
    if (!readStopRequest(campaignDir, env)) {
      writeStopRequest(campaignDir, `received ${signal}`)
    }
  }
  process.on("SIGINT", handler)
  process.on("SIGTERM", handler)
  return () => {
    process.removeListener("SIGINT", handler)
    process.removeListener("SIGTERM", handler)
  }
}

async function runDaemon(options, { deps = {} } = {}) {
  const lock = deps.acquireLock
    ? deps.acquireLock(options.campaign)
    : acquireInstanceLock(options.campaign)
  try {
    let config = await loadCliConfig(options)
    let state = loadCampaignState(options.campaign)
    const runEnv = deps.env || process.env
    const removeStopHandlers = installStopSignalHandlers(options.campaign, runEnv)
    try {
      for (;;) {
        let result
        try {
          result = await runCampaignUnlocked({
            campaignDir: options.campaign,
            config,
            env: deps.env || process.env,
            deps,
            lock,
          })
        } catch (error) {
          if (lock?.lost || error?.code === "CAMPAIGN_LOCK_LOST") throw error
          const message = sanitizeLogMessage(error)
          state = loadCampaignState(options.campaign) || state
          if (state) {
            state.lastError = message
            state.status = "waiting_gate"
            state.statusReason = `orchestrator error: ${message}`
            state.gates = state.gates || {}
            state.gates.orchestrator = makeGate("orchestrator_error", message, {
              nowMs: (deps.now || Date.now)(),
              config: state.config || config,
              attempts: (state.gates.orchestrator?.attempts || 0) + 1,
            })
            saveCampaignState(options.campaign, state, { now: deps.now || Date.now })
          }
          await (deps.sleep || sleep)(Math.max(100, options.pollMs))
          continue
        }
        assertLockHeld(lock)
        state = result.state
        if (TERMINAL_STATUSES.has(state.status)) return result
        if (state.status === "stopping") {
          await (deps.sleep || sleep)(Math.max(100, Math.min(options.pollMs, 1_000)))
          continue
        }
        if (readStopRequest(options.campaign, runEnv)) continue
        const now = deps.now || Date.now
        await waitWhileRunning({
          campaignDir: options.campaign,
          wakeAt: result.wakeAt || Date.parse(state.nextWakeAt || "") || now() + options.pollMs,
          pollMs: options.pollMs,
          env: runEnv,
          deps,
          now,
          signal: lock?.signal || null,
        })
      }
    } finally {
      removeStopHandlers()
    }
  } finally {
    lock.release()
  }
}

async function main(argv = process.argv.slice(2)) {
  const options = parseOrchestratorCli(argv)
  if (options.help) {
    printOrchestratorHelp()
    return 0
  }
  if (options.command === "status") {
    const state = loadCampaignState(options.campaign)
    if (!state) {
      if (options.json) process.stdout.write(JSON.stringify({ status: "missing" }) + "\n")
      else process.stdout.write(`[quality-orchestrator] no state at ${join(resolve(options.campaign), STATE_FILE)}\n`)
      return 1
    }
    if (options.json) process.stdout.write(JSON.stringify(progressSnapshot(state), null, 2) + "\n")
    else {
      const snapshot = progressSnapshot(state)
      process.stdout.write(`[quality-orchestrator] status=${snapshot.status} rounds=${snapshot.roundsCompleted} queue=${snapshot.queueRemaining} activeRound=${snapshot.activeRound || "none"} reason=${snapshot.statusReason || "-"}\n`)
    }
    return 0
  }
  if (options.command === "stop") {
    const request = writeStopRequest(options.campaign, options.reason)
    if (options.json) process.stdout.write(JSON.stringify({ ok: true, ...request }) + "\n")
    else process.stdout.write(`[quality-orchestrator] stop requested: ${request.reason}\n`)
    return 0
  }
  if (options.command === "cleanup") {
    const lock = acquireInstanceLock(options.campaign)
    try {
      const state = loadCampaignState(options.campaign)
      if (!state) throw new Error(`no campaign state at ${join(resolve(options.campaign), STATE_FILE)}`)
      const config = options.config
        ? await loadCliConfig(options)
        : normalizeCampaignConfig(state.config, {
            campaignDir: resolve(options.campaign),
            baseDir: state.config.baseDir || resolve(options.campaign),
          })
      const result = cleanupIdleRepos({ state, config })
      saveCampaignState(state.campaignDir, state)
      if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n")
      else {
        process.stdout.write(
          `[quality-orchestrator] cleanup removedRepos=${result.removedRepos.length} ` +
          `removedTempFiles=${result.removedTempFiles.length} skippedProtected=${result.skippedProtected} ` +
          `errors=${result.errors.length}\n`,
        )
      }
      return result.errors.length ? 1 : 0
    } finally {
      lock.release()
    }
  }
  if (options.command === "resume") {
    const result = await resumeCampaign({
      campaignDir: options.campaign,
      config: options.config ? await loadCliConfig(options) : null,
    })
    if (options.json) process.stdout.write(JSON.stringify(progressSnapshot(result.state), null, 2) + "\n")
    else process.stdout.write(`[quality-orchestrator] resume ${result.outcome}: ${result.state.status}\n`)
    return result.outcome === "failed" || result.outcome === "paused" ? 1 : result.outcome === "waiting" ? 2 : 0
  }
  if (options.command === "daemon") {
    const result = await runDaemon(options)
    if (options.json) process.stdout.write(JSON.stringify(progressSnapshot(result.state), null, 2) + "\n")
    else process.stdout.write(`[quality-orchestrator] daemon ${result.outcome}: ${result.state.status}\n`)
    return result.state.status === "failed" || result.state.status === "paused" ? 1 : 0
  }
  if (options.command === "supervise") {
    const supervisorLock = acquireInstanceLock(options.campaign, { name: SUPERVISOR_LOCK_FILE })
    const removeStopHandlers = installStopSignalHandlers(options.campaign)
    try {
      const raw = argv[0] === "supervise" ? argv.slice(1) : argv
      const childArgs = [process.execPath, fileURLToPath(import.meta.url), "daemon", ...raw]
      const result = await superviseCampaign({
        campaignDir: options.campaign,
        childArgs,
        env: process.env,
        deps: {
          restartDelayMs: options.restartDelayMs,
          maxRestarts: options.maxRestarts,
        },
      })
      if (options.json) process.stdout.write(JSON.stringify(result) + "\n")
      else process.stdout.write(`[quality-orchestrator] supervisor ${result.status} restarts=${result.restarts}\n`)
      return result.status === "completed" || result.status === "stopped" || result.status === "stopped_gracefully" ? 0 : 1
    } finally {
      removeStopHandlers()
      supervisorLock.release()
    }
  }
  const removeStopHandlers = installStopSignalHandlers(options.campaign)
  try {
    const config = await loadCliConfig(options)
    const result = await runCampaign({
      campaignDir: options.campaign,
      config,
      env: process.env,
    })
    if (options.json) process.stdout.write(JSON.stringify(progressSnapshot(result.state), null, 2) + "\n")
    else process.stdout.write(`[quality-orchestrator] run ${result.outcome}: ${result.state.status}\n`)
    return result.outcome === "failed" || result.outcome === "paused" ? 1 : result.outcome === "waiting" ? 2 : 0
  } finally {
    removeStopHandlers()
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => {
    process.exitCode = code
  }).catch((error) => {
    process.stderr.write(`[quality-orchestrator] error: ${sanitizeLogMessage(error)}\n`)
    process.exitCode = 1
  })
}
