#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process"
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
import { homedir, hostname, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  buildContainerCommandRunArgs,
  buildInstallPlan,
  clearContainerRuntimeCache,
  CONTAINER_WORKDIR,
  DEFAULT_SANDBOX_IMAGE,
  detectContainerRuntime,
  normalizeContainerEngine,
  normalizeIsolationMode,
  normalizeWorkspaceMounts,
  readGatewayApiKeyFile,
} from "../src/container-sandbox.mjs"
import { isPirtenModelRef } from "../src/agent-sessions.mjs"
import { resolvePirtenApiKeyBinding } from "../src/runtime.mjs"
import {
  DEFAULT_OPTIONS,
  isAccountKeyPaused,
  normalizeAccountKeyId,
  normalizeBrowserProfileName,
  normalizePausedKeys,
} from "../src/options.mjs"
import {
  buildPrFeedbackTasks,
  DEFAULT_MAX_PRS_PER_RUN,
  inspectTrackedPrs,
  issueKey,
  loadIssueLedger,
  parseRepoFullName,
  promoteReadyPrs,
  renderPrReportMarkdown,
  searchGithubIssueRepos,
  selectCandidateIssuesForRepos,
  summarizeIssueLedgerReport,
} from "../src/issue-farming.mjs"
import {
  checkRemoteQuality,
  fetchPirtenQuality,
  isAccountSuspensionMessage,
  loadAccountProfilesOption,
  loadPausedKeysOption,
  parseSuspensionRetryAt,
  resolveGatewayKeyBinding,
  resolvePirtenAuthToken,
} from "./pirten-quality.mjs"
import {
  DEFAULT_S_TIER_MIN_SOURCE_FILES,
  GITHUB_KEYWORD_PRESETS,
  MAX_CONCURRENCY,
  buildCodexExecArgs,
  buildCodexResumeArgs,
  buildPresetTasks,
  canRemoveManagedRepo,
  cloneGithubRepos,
  createIsolatedExecRunner,
  detectRepoLicenseRisk,
  discoverCuratedOrPinnedRepos,
  discoverOrReuseGithubRepos,
  generatedManifest,
  isRecoverableLowQualityRecord,
  loadRepoCatalog,
  loadRepoLedger,
  parseSessionId,
  qualityGatePassed,
  remoteQualityOutcome,
  normalizeQualityMode,
  normalizeQualityTier,
  isAccountMismatch,
  normalizeRepoIdentity,
  parseManifest,
  parseOptionNumber,
  renderMarkdownReport,
  repoClaimKeyFor,
  sharedQualityCooldownRetryAt,
} from "./task-runner.mjs"
import {
  CURATED_OPEN_SOURCE_REPOS,
  classifyRepoDenyReason,
  clearRepoDenylist,
  getDeniedRepoEntry,
  loadRepoDenylist,
  loadReposFromFile,
  parseRepoListInput,
  recordDeniedRepo,
  removeDeniedRepo,
  resolveDefaultRepoDenylistPath,
  summarizeRepoDenylist,
} from "../src/repo-policy.mjs"
import {
  DEFAULT_TRACKER_CONCURRENCY,
  DEFAULT_TRACKER_INTERVAL_MS,
  DEFAULT_TRACKER_MAX_ACTIVE_PRS,
  DEFAULT_TRACKER_MAX_PAGES,
  DEFAULT_TRACKER_WATCH_INTERVAL_MS,
  buildTrackerStatusSnapshot,
  compactTrackerSnapshot,
  formatTrackerStatusLine,
  retryTrackedIssues,
  runIssueTrackerDaemon,
  skipTrackedIssues,
  watchIssueTracker,
  writeTrackerSummary,
} from "../src/issue-tracker.mjs"
import {
  buildExpertLeaderPrompt,
  ensureIssueEnvironmentPreflight,
  finalizeLeaderWorkers,
  inspectLeaderWorkers,
  prepareIssueBriefs,
  runLeaderTurnBatch,
  triageLeaderIssues,
} from "../src/issue-leader.mjs"
import { detectNodeDependencyPlan, ensureSandboxDeps } from "./prepare-sandbox-deps.mjs"
import {
  addMissionMemory,
  buildUnattendedMissionPrompt,
  completeMissionTask,
  DEFAULT_MISSION_WORKERS,
  DEFAULT_SESSION_REUSE_MAX_ASSISTANTS,
  DEFAULT_SESSION_REUSE_MAX_USERS,
  DEFAULT_WAIT_POLL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  dispatchMissionWorkers,
  enqueueMissionTasks,
  executeSingleMissionWorkerTurn,
  initMission,
  inspectMission,
  listMissionMemory,
  loadMissionState,
  MAX_MISSION_WORKERS,
  resumeMission,
  runMissionQuickstart,
  stopMission,
  waitForMissionEvent,
  writeMissionSummary,
} from "../src/leader-mission.mjs"
import {
  discoverGithubComplexIssues,
  discoverRepoHotspots,
  importSweDatasetTasks,
  writeDiscoveredTasksFile,
} from "../src/mission-discover.mjs"
import {
  findCodexSessionFiles,
  findLatestAgentSessionForCwd,
  findLatestCodexSessionForCwd,
} from "./quality-slices.mjs"
import { confirmPriorRepairs, inspectCodexSessionStatus, run as runQualityRepairCli } from "./quality-repair.mjs"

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

export function assertContainerWorkerIsolation(isolation, fallback = "container") {
  const effectiveIsolation = isolation || fallback
  if (effectiveIsolation !== "container") {
    throw new Error("Worker execution requires the container sandbox; refusing to run on the host")
  }
  return effectiveIsolation
}

export async function runContainerCodexWorker({
  mode,
  sessionId,
  prompt,
  cwd,
  codexHome,
  model,
  effort,
  timeoutMs,
  env,
  gatewayKeyFile = "",
  standaloneRuntime = null,
  containerEngine = "auto",
  containerImage = DEFAULT_SANDBOX_IMAGE,
  containerMemory = "4g",
  containerCpus = "2",
  workspaceMounts = [],
  detectRuntime,
  baseRunner,
}) {
  const sandbox = createIsolatedExecRunner({
    isolation: "container",
    containerEngine,
    containerImage,
    containerMemory,
    containerCpus,
    workspaceMounts,
    isolatedCodexHome: codexHome,
    gatewayApiKey: standaloneRuntime ? "" : readGatewayApiKeyFile(gatewayKeyFile),
    standaloneRuntime,
    reuseContainer: false,
    platform: process.platform,
    env,
    ...(detectRuntime ? { detectRuntime } : {}),
    ...(baseRunner ? { baseRunner } : {}),
  })
  const args = mode === "resume"
    ? buildCodexResumeArgs({ sessionId, prompt, model, effort })
    : buildCodexExecArgs({ prompt, model, effort, sandbox: "workspace-write" })
  let res
  try {
    res = await sandbox.execRunner("codex", args, { cwd, env, timeoutMs })
  } finally {
    if (typeof sandbox.cleanupAll === "function") {
      await sandbox.cleanupAll().catch(() => {})
    }
  }
  let parsedId = parseSessionId(`${res.stdout || ""}\n${res.stderr || ""}`) || sessionId || null
  if (!parsedId && codexHome) {
    const latest = findLatestCodexSessionForCwd(codexHome, CONTAINER_WORKDIR)
      || findLatestCodexSessionForCwd(codexHome, cwd)
    const match = latest?.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
    if (match) parsedId = match[1]
  }
  return { ...res, sessionId: parsedId }
}

export function runContainerShellCommand({
  command,
  cwd,
  containerEngine = "auto",
  containerImage = DEFAULT_SANDBOX_IMAGE,
  containerMemory = "4g",
  containerCpus = "2",
  workspaceMounts = [],
  timeoutMs = 180_000,
  env = process.env,
  platform = process.platform,
  detect = detectContainerRuntime,
  spawnSyncImpl = spawnSync,
} = {}) {
  const runtime = detect({
    preferred: containerEngine,
    provider: "auto",
    image: containerImage,
    env,
    platform,
  })
  if (!runtime.fullyReady) {
    throw new Error(
      `[isolation=container] container runtime is not ready (engine=${runtime.engine || containerEngine}, image=${containerImage})`,
    )
  }
  const args = buildContainerCommandRunArgs({
    engine: runtime.engine,
    image: containerImage,
    cwd,
    command,
    workspaceMounts,
    memory: containerMemory,
    cpus: containerCpus,
    platform,
  })
  const res = spawnSyncImpl(runtime.engine, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  })
  const errorCode = res?.error?.code || ""
  return {
    status: typeof res?.status === "number" ? res.status : 1,
    stdout: String(res?.stdout || ""),
    stderr: String(res?.stderr || res?.error?.message || ""),
    timedOut: errorCode === "ETIMEDOUT",
  }
}
const DEFAULT_PROBE_TTL_MS = 5 * 60 * 1000
const DEFAULT_POLL_MS = 5_000
const DEFAULT_WATCH_INTERVAL_MS = 3_000
const DEFAULT_STALL_WARN_MS = 180_000
const DEFAULT_STOP_POLL_MS = 50
const DEFAULT_LOCK_STALE_MS = 60_000
const DEFAULT_CLEANUP_IDLE_MS = 24 * 60 * 60 * 1000
const DEFAULT_CLEANUP_MIN_AGE_MS = 60 * 60 * 1000
const DEFAULT_CLEANUP_MAX_REPOS = 32
const TERMINAL_STATUSES = new Set(["completed", "paused", "stopped_gracefully", "failed"])
const ACCOUNT_ENV_KEYS = [
  "PIRTEN_AUTH_TOKEN",
  "PIRTEN_AUTH_TOKEN_FILE",
  "PIRTEN_API_KEY",
  "PIRTEN_BROWSER_PROFILE",
  "PIRTEN_NO_BROWSER_CREDS",
  "CODEX_HOME",
]

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))
const nowIso = (now) => new Date(now()).toISOString()

function integerOption(value, field, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === "") return fallback
  const number = parseOptionNumber(value)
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

function booleanOption(options, field, fallback = false) {
  const value = options[field] ?? fallback
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`)
  return value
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

export function resolveDefaultCampaignDir(options = {}, home = homedir()) {
  const root = join(home, "pirten-quality-campaigns")
  if (options.command === "track" && options.trackRepo) {
    const parsed = parseRepoFullName(options.trackRepo)
    const slug = (parsed ? parsed.fullName : String(options.trackRepo))
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
    return join(root, `track-${slug || "repo"}`)
  }
  if (options.command === "mission" && options.trackRepo) {
    const parsed = parseRepoFullName(options.trackRepo)
    const base = parsed ? parsed.fullName : basename(resolve(options.trackRepo))
    const slug = String(base)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
    const goalTag = options.missionGoal
      ? `-${createHash("sha256").update(options.missionGoal).digest("hex").slice(0, 6)}`
      : ""
    return join(root, `mission-${slug || "repo"}${goalTag}`)
  }
  if (options.allAccounts) return join(root, "all-accounts")
  const accounts = Array.isArray(options.accounts) ? options.accounts.filter(Boolean) : []
  if (accounts.length === 1) {
    const clean = String(accounts[0]).replace(/[^a-zA-Z0-9._-]+/g, "-")
    return join(root, `acct-${clean}`)
  }
  if (accounts.length > 1) {
    const slug = accounts.map((a) => String(a).replace(/[^a-zA-Z0-9._-]+/g, "-")).join("-")
    return join(root, `accts-${slug}`)
  }
  return ""
}

export function resolveDefaultRepoCatalogPath(home = homedir()) {
  return join(home, "pirten-quality-campaigns", "repo-catalog.json")
}

export function isDynamicRepoSource(source) {
  return source?.type === "curated-pool" || source?.type === "github-search"
}

export function parseOrchestratorCli(argv = []) {
  const commands = new Set([
    "run", "daemon", "supervise", "plan", "status", "watch", "stop", "cleanup", "resume",
    "pr-status", "pr-promote", "pr-feedback", "pr-report", "denylist", "track", "mission",
  ])
  const options = {
    command: "run",
    campaign: "",
    config: "",
    tasks: "",
    accountsFile: "",
    accounts: [],
    allAccounts: false,
    browserProfile: "",
    authTokenFile: "",
    gatewayKeyFile: "",
    gatewayKeysDir: "",
    apiKeyFile: "",
    workerApiKeyFiles: {},
    pluginOptionsFile: "",
    curatedRepos: false,
    repos: [],
    reposFile: "",
    includeCurated: null,
    reuseRepos: false,
    repoDenylist: "",
    denylistAction: "list",
    denylistTarget: "",
    denylistCategory: "manual",
    trackAction: "run",
    trackRepo: "",
    trackOnce: false,
    trackPlan: false,
    trackIssues: [],
    trackSubsystems: [],
    trackExcludeLabels: [],
    trackMaxActivePrs: null,
    trackAutoPromote: false,
    trackAllowCopyleft: false,
    trackIncludeEnhancements: false,
    trackAllowHardwareIssues: false,
    trackMaxPages: null,
    leaderPrompt: "",
    leaderPromptFile: "",
    leaderBatchFile: "",
    leaderVerify: "auto",
    leaderAllowSimilar: false,
    leaderAllowLowComplexity: false,
    leaderIncludeDiff: true,
    leaderForceFinalize: false,
    leaderPrSummary: "",
    leaderTriageStatus: "not_reproducible",
    leaderKeepWorktree: false,
    leaderAllowNewWhileAtRisk: false,
    leaderAllowShortTriage: false,
    missionAction: "inspect",
    missionGoal: "",
    missionWorkers: null,
    missionWorkerIds: [],
    missionTaskId: "",
    missionTitle: "",
    missionWorkstream: "",
    missionBranch: "",
    missionWorkspace: "",
    missionVerifyCmd: undefined,
    missionTasksFile: "",
    missionAsync: false,
    missionWaitAll: false,
    missionKeepSession: null,
    missionFixedWorkers: true,
    missionSetupDeps: false,
    missionSimulate: false,
    missionSkipBaselineVerify: false,
    missionReuseSession: null,
    missionResetDirty: false,
    missionAllowScopeOverlap: false,
    missionAllowUnmetDeps: false,
    missionScope: [],
    missionDependsOn: [],
    missionBaseCommit: "",
    missionLesson: "",
    missionLessonKind: "convention",
    missionMemoryAction: "list",
    missionMemoryKind: "",
    missionMemoryText: "",
    missionSessionReuseMaxAssistants: null,
    missionSessionReuseMaxUsers: null,
    missionJobFile: "",
    discoverSource: "auto",
    discoverDatasetFile: "",
    discoverRepoFilter: "",
    discoverDifficulty: "",
    discoverMinFiles: 1,
    discoverMinComplexity: "medium",
    discoverMaxRepos: 5,
    discoverMinLines: 180,
    discoverEnqueue: false,
    discoverNoEnhancements: false,
    verifySession: null,
    intervalExplicit: false,
    githubSearch: false,
    preset: "",
    concurrency: null,
    model: "",
    effort: "",
    timeoutMs: null,
    qualityTimeBudgetMs: null,
    maxSelfCorrections: null,
    commitChanges: null,
    submitPr: null,
    prReady: false,
    runPrePrChecks: false,
    maxPrs: null,
    issueRepos: [],
    issueLabels: [],
    issueLedger: "",
    issueSearch: false,
    apply: false,
    out: "",
    allowGithubVerifyCmd: false,
    keywordPreset: "",
    keywords: [],
    language: "",
    sourceLimit: null,
    repoCatalog: "",
    refreshCatalog: false,
    catalogTtlMs: null,
    rounds: null,
    tasksPerRound: null,
    qualityMode: "strict",
    qualityModeExplicit: false,
    tier: "standard",
    tierExplicit: false,
    prefetchNextRound: null,
    maxSessionRecoveries: null,
    repairPriorSessions: null,
    repairClients: "",
    isolation: "",
    containerEngine: "auto",
    containerImage: DEFAULT_SANDBOX_IMAGE,
    containerMemory: "2g",
    containerCpus: "2",
    nodeModulesVolume: "",
    autoInstallSandbox: false,
    browserCreds: null,
    pollMs: DEFAULT_POLL_MS,
    intervalMs: DEFAULT_WATCH_INTERVAL_MS,
    stallWarnMs: DEFAULT_STALL_WARN_MS,
    untilDone: false,
    compact: false,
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
    if (options.command === "denylist") {
      if (argv[start] && !argv[start].startsWith("-")) {
        const sub = String(argv[start]).trim().toLowerCase()
        if (!["list", "add", "remove", "rm", "clear"].includes(sub)) {
          throw new Error(`Unknown denylist action: ${argv[start]} (expected list | add | remove | clear)`)
        }
        options.denylistAction = sub === "rm" ? "remove" : sub
        start++
        if ((options.denylistAction === "add" || options.denylistAction === "remove") && argv[start] && !argv[start].startsWith("-")) {
          options.denylistTarget = argv[start].trim()
          start++
        }
      }
    } else if (options.command === "mission" && argv[start] && !argv[start].startsWith("-")) {
      const sub = String(argv[start]).trim().toLowerCase()
      if (!["init", "enqueue", "assign", "reply", "inspect", "wait", "complete", "stop", "resume", "summary", "prompt", "discover", "memory", "quickstart", "_run-worker"].includes(sub)) {
        throw new Error(`Unknown mission action: ${argv[start]}`)
      }
      options.missionAction = sub
      start++
      if ((sub === "init" || sub === "prompt" || sub === "discover" || sub === "quickstart") && argv[start] && !argv[start].startsWith("-")) {
        options.trackRepo = argv[start].trim()
        start++
      } else if (sub === "memory" && argv[start] && !argv[start].startsWith("-")) {
        const memSub = String(argv[start]).trim().toLowerCase()
        if (!["list", "add"].includes(memSub)) {
          throw new Error(`Unknown mission memory action: ${argv[start]} (expected list | add)`)
        }
        options.missionMemoryAction = memSub
        start++
      }
    } else if (options.command === "track" && argv[start] && !argv[start].startsWith("-")) {
      const token = String(argv[start]).trim()
      const lowerToken = token.toLowerCase()
      if (["status", "watch", "stop", "queue", "skip", "retry", "summary", "brief", "send", "reply", "inspect", "finalize", "triage", "leader-prompt"].includes(lowerToken)) {
        options.trackAction = lowerToken
        start++
        if (argv[start] && !argv[start].startsWith("-")) {
          options.trackRepo = argv[start].trim()
          start++
        }
        if (["skip", "retry", "brief", "send", "reply", "inspect", "finalize", "triage"].includes(lowerToken) && argv[start] && !argv[start].startsWith("-")) {
          options.trackIssues.push(
            ...String(argv[start]).split(",").map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n) && n > 0),
          )
          start++
        }
      } else {
        options.trackRepo = token
        start++
      }
    }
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
    else if (arg === "--account" || arg === "--key") {
      options.accounts.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg === "--all-accounts") options.allAccounts = true
    else if (arg === "--browser-profile") options.browserProfile = next().trim()
    else if (arg === "--auth-token-file") options.authTokenFile = next()
    else if (arg === "--gateway-key-file") options.gatewayKeyFile = next()
    else if (arg === "--gateway-keys-dir") options.gatewayKeysDir = next()
    else if (arg === "--api-key-file") options.apiKeyFile = next()
    else if (arg === "--worker-api-key-file") {
      const spec = next()
      const eq = spec.indexOf("=")
      if (eq <= 0 || eq === spec.length - 1) throw new Error("--worker-api-key-file must use <worker-id>=<key-file>")
      const workerId = spec.slice(0, eq).trim()
      if (!/^worker-\d+$/.test(workerId)) throw new Error(`invalid worker id in --worker-api-key-file: ${workerId}`)
      options.workerApiKeyFiles[workerId] = spec.slice(eq + 1).trim()
    }
    else if (arg === "--plugin-options-file") options.pluginOptionsFile = next()
    else if (arg === "--curated-repos") options.curatedRepos = true
    else if (arg === "--repos") {
      options.repos.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg === "--repos-file") options.reposFile = next()
    else if (arg === "--include-curated") options.includeCurated = true
    else if (arg === "--no-include-curated") options.includeCurated = false
    else if (arg === "--reuse-repos") options.reuseRepos = true
    else if (arg === "--repo-denylist") options.repoDenylist = next()
    else if (arg === "--category") options.denylistCategory = next().trim()
    else if (arg === "--repo") options.trackRepo = next().trim()
    else if (arg === "--once") options.trackOnce = true
    else if (arg === "--plan") options.trackPlan = true
    else if (arg === "--issues") {
      options.trackIssues.push(...next().split(",").map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n) && n > 0))
    } else if (arg === "--subsystem" || arg === "--subsystems") {
      options.trackSubsystems.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg === "--exclude-labels") {
      options.trackExcludeLabels.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg === "--max-active-prs") {
      options.trackMaxActivePrs = integerOption(next(), "--max-active-prs", DEFAULT_TRACKER_MAX_ACTIVE_PRS, { min: 1 })
    } else if (arg === "--auto-promote") options.trackAutoPromote = true
    else if (arg === "--allow-copyleft") options.trackAllowCopyleft = true
    else if (arg === "--include-enhancements") options.trackIncludeEnhancements = true
    else if (arg === "--allow-hardware-issues") options.trackAllowHardwareIssues = true
    else if (arg === "--prompt") options.leaderPrompt = next()
    else if (arg === "--prompt-file") options.leaderPromptFile = next()
    else if (arg === "--batch") options.leaderBatchFile = next()
    else if (arg === "--verify") options.leaderVerify = true
    else if (arg === "--no-verify") options.leaderVerify = false
    else if (arg === "--allow-similar") options.leaderAllowSimilar = true
    else if (arg === "--allow-low-complexity") options.leaderAllowLowComplexity = true
    else if (arg === "--no-diff") options.leaderIncludeDiff = false
    else if (arg === "--force-finalize") options.leaderForceFinalize = true
    else if (arg === "--summary") options.leaderPrSummary = next()
    else if (arg === "--triage-status" || arg === "--status") options.leaderTriageStatus = next().trim()
    else if (arg === "--keep-worktree") options.leaderKeepWorktree = true
    else if (arg === "--allow-new-while-at-risk") options.leaderAllowNewWhileAtRisk = true
    else if (arg === "--allow-short-triage") options.leaderAllowShortTriage = true
    else if (arg === "--goal") options.missionGoal = next()
    else if (arg === "--workers") options.missionWorkers = integerOption(next(), "--workers", DEFAULT_MISSION_WORKERS, { min: 1, max: MAX_MISSION_WORKERS })
    else if (arg === "--worker") {
      options.missionWorkerIds.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg === "--task-id") options.missionTaskId = next().trim()
    else if (arg === "--title") options.missionTitle = next()
    else if (arg === "--workstream") options.missionWorkstream = next().trim()
    else if (arg === "--branch") options.missionBranch = next().trim()
    else if (arg === "--workspace") options.missionWorkspace = next().trim()
    else if (arg === "--verify-cmd") options.missionVerifyCmd = next()
    else if (arg === "--tasks-file") options.missionTasksFile = next()
    else if (arg === "--async") options.missionAsync = true
    else if (arg === "--wait-all") options.missionWaitAll = true
    else if (arg === "--keep-session") options.missionKeepSession = true
    else if (arg === "--retire-session" || arg === "--no-keep-session") options.missionKeepSession = false
    else if (arg === "--fixed-workers") options.missionFixedWorkers = true
    else if (arg === "--no-fixed-workers") options.missionFixedWorkers = false
    else if (arg === "--setup-deps") options.missionSetupDeps = true
    else if (arg === "--simulate" || arg === "--demo") options.missionSimulate = true
    else if (arg === "--skip-baseline-verify") options.missionSkipBaselineVerify = true
    else if (arg === "--reuse-session") options.missionReuseSession = true
    else if (arg === "--no-reuse-session") options.missionReuseSession = false
    else if (arg === "--reset-dirty") options.missionResetDirty = true
    else if (arg === "--allow-scope-overlap") options.missionAllowScopeOverlap = true
    else if (arg === "--allow-unmet-deps") options.missionAllowUnmetDeps = true
    else if (arg === "--scope") {
      options.missionScope.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg === "--depends-on") {
      options.missionDependsOn.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg === "--base-commit") options.missionBaseCommit = next().trim()
    else if (arg === "--lesson") options.missionLesson = next()
    else if (arg === "--lesson-kind" || arg === "--kind") {
      const k = next().trim().toLowerCase()
      options.missionLessonKind = k
      options.missionMemoryKind = k
    } else if (arg === "--text") options.missionMemoryText = next()
    else if (arg === "--session-reuse-max-assistants") {
      options.missionSessionReuseMaxAssistants = integerOption(next(), "--session-reuse-max-assistants", DEFAULT_SESSION_REUSE_MAX_ASSISTANTS, { min: 15, max: 90 })
    } else if (arg === "--session-reuse-max-users") {
      options.missionSessionReuseMaxUsers = integerOption(next(), "--session-reuse-max-users", DEFAULT_SESSION_REUSE_MAX_USERS, { min: 2, max: 12 })
    } else if (arg === "--job-file") options.missionJobFile = next()
    else if (arg === "--source") options.discoverSource = next().trim().toLowerCase()
    else if (arg === "--file" || arg === "--dataset") options.discoverDatasetFile = next()
    else if (arg === "--repo-filter") options.discoverRepoFilter = next().trim()
    else if (arg === "--difficulty") options.discoverDifficulty = next().trim().toLowerCase()
    else if (arg === "--min-files") options.discoverMinFiles = integerOption(next(), "--min-files", 1, { min: 1, max: 50 })
    else if (arg === "--min-complexity") options.discoverMinComplexity = next().trim().toLowerCase()
    else if (arg === "--max-repos") options.discoverMaxRepos = integerOption(next(), "--max-repos", 5, { min: 1, max: 30 })
    else if (arg === "--min-lines") options.discoverMinLines = integerOption(next(), "--min-lines", 180, { min: 40, max: 5000 })
    else if (arg === "--enqueue") options.discoverEnqueue = true
    else if (arg === "--no-enhancements") options.discoverNoEnhancements = true
    else if (arg === "--verify-session") options.verifySession = true
    else if (arg === "--no-verify-session") options.verifySession = false
    else if (arg === "--max-pages") {
      options.trackMaxPages = integerOption(next(), "--max-pages", DEFAULT_TRACKER_MAX_PAGES, { min: 1, max: 10 })
    }
    else if (arg === "--github-search") options.githubSearch = true
    else if (arg === "--preset") options.preset = next().trim()
    else if (arg === "--concurrency") {
      options.concurrency = integerOption(next(), "--concurrency", 1, { min: 1, max: MAX_CONCURRENCY })
    } else if (arg === "--model") options.model = next().trim()
    else if (arg === "--effort") options.effort = next().trim()
    else if (arg === "--timeout-ms") options.timeoutMs = integerOption(next(), "--timeout-ms", 1_800_000, { min: 1_000 })
    else if (arg === "--quality-time-budget-ms" || arg === "--github-quality-time-budget-ms") {
      const val = integerOption(next(), arg, 0, { min: 0 })
      if (val > 0 && val < 1_000) throw new Error(`${arg} must be 0 (unlimited) or at least 1000`)
      options.qualityTimeBudgetMs = val
    } else if (arg === "--max-self-corrections") {
      options.maxSelfCorrections = integerOption(next(), "--max-self-corrections", 5, { min: 0 })
    } else if (arg === "--commit-changes") options.commitChanges = true
    else if (arg === "--no-commit-changes") options.commitChanges = false
    else if (arg === "--submit-pr") options.submitPr = true
    else if (arg === "--no-submit-pr") options.submitPr = false
    else if (arg === "--pr-ready") options.prReady = true
    else if (arg === "--run-pre-pr-checks") options.runPrePrChecks = true
    else if (arg === "--max-prs") options.maxPrs = integerOption(next(), "--max-prs", DEFAULT_MAX_PRS_PER_RUN, { min: 0 })
    else if (arg === "--issue-repos") {
      options.issueRepos.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg === "--issue-labels") {
      options.issueLabels.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg === "--issue-ledger") options.issueLedger = next()
    else if (arg === "--issue-search") options.issueSearch = true
    else if (arg === "--apply") options.apply = true
    else if (arg === "--out") options.out = next()
    else if (arg === "--allow-github-verify-cmd") options.allowGithubVerifyCmd = true
    else if (arg === "--keyword-preset") options.keywordPreset = next().trim()
    else if (arg === "--keywords") {
      options.keywords.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    } else if (arg === "--language") options.language = next().trim()
    else if (arg === "--limit") {
      options.sourceLimit = integerOption(next(), "--limit", 1, { min: 1 })
    } else if (arg === "--repo-catalog") options.repoCatalog = next()
    else if (arg === "--refresh-catalog") options.refreshCatalog = true
    else if (arg === "--catalog-ttl-ms") {
      options.catalogTtlMs = integerOption(next(), "--catalog-ttl-ms", 7 * 24 * 60 * 60 * 1000, { min: 0 })
    } else if (arg === "--rounds") options.rounds = integerOption(next(), "--rounds", 0, { min: 0 })
    else if (arg === "--tasks-per-round") {
      options.tasksPerRound = integerOption(next(), "--tasks-per-round", 1, { min: 1 })
    } else if (arg === "--quality-mode") {
      options.qualityMode = qualityModeOption(next())
      options.qualityModeExplicit = true
    } else if (arg === "--tier") {
      options.tier = normalizeQualityTier(next())
      options.tierExplicit = true
    } else if (arg === "--no-prefetch") {
      options.prefetchNextRound = false
    } else if (arg === "--max-session-recoveries") {
      options.maxSessionRecoveries = integerOption(next(), "--max-session-recoveries", 2, { min: 0, max: 10 })
    } else if (arg === "--repair-prior-sessions") {
      options.repairPriorSessions = true
    } else if (arg === "--no-repair-prior-sessions") {
      options.repairPriorSessions = false
    } else if (arg === "--repair-clients") {
      options.repairClients = next().trim()
    } else if (arg === "--isolation") {
      options.isolation = normalizeIsolationMode(next(), "container")
    } else if (arg === "--container-engine") {
      options.containerEngine = normalizeContainerEngine(next(), "auto")
    } else if (arg === "--container-image") {
      options.containerImage = next().trim()
    } else if (arg === "--container-memory") {
      options.containerMemory = next().trim()
    } else if (arg === "--container-cpus") {
      options.containerCpus = next().trim()
    } else if (arg === "--node-modules-volume") {
      options.nodeModulesVolume = next().trim()
    } else if (arg === "--auto-install-sandbox") options.autoInstallSandbox = true
    else if (arg === "--browser-creds") options.browserCreds = true
    else if (arg === "--no-browser-creds") options.browserCreds = false
    else if (arg === "--poll-ms") options.pollMs = integerOption(next(), "--poll-ms", DEFAULT_POLL_MS, { min: 1 })
    else if (arg === "--interval-ms") {
      options.intervalMs = integerOption(next(), "--interval-ms", DEFAULT_WATCH_INTERVAL_MS, { min: 50 })
      options.intervalExplicit = true
    }
    else if (arg === "--stall-warn-ms") options.stallWarnMs = integerOption(next(), "--stall-warn-ms", DEFAULT_STALL_WARN_MS, { min: 1_000 })
    else if (arg === "--until-done") options.untilDone = true
    else if (arg === "--compact") options.compact = true
    else if (arg === "--restart-delay-ms") {
      options.restartDelayMs = integerOption(next(), "--restart-delay-ms", 5_000, { min: 0 })
    } else if (arg === "--max-restarts") {
      options.maxRestarts = integerOption(next(), "--max-restarts", 0, { min: 0 })
    } else if (arg === "--reason") options.reason = next()
    else if (arg === "--json") options.json = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  if (options.help) return options
  if (options.accounts.length && options.allAccounts) {
    throw new Error("--account and --all-accounts cannot be combined")
  }
  if (!options.campaign) {
    const inferred = resolveDefaultCampaignDir(options)
    if (inferred) options.campaign = inferred
  }
  const isPrCommand = ["pr-status", "pr-promote", "pr-feedback", "pr-report"].includes(options.command)
  const isDenylistCommand = options.command === "denylist"
  const isTrackCommand = options.command === "track"
  const isMissionCommand = options.command === "mission"
  const trackCampaignOnlyActions = new Set(["status", "watch", "stop", "queue", "summary", "inspect", "leader-prompt"])
  if (isTrackCommand && options.trackAction !== "leader-prompt" && !options.trackRepo && !(options.campaign && trackCampaignOnlyActions.has(options.trackAction))) {
    throw new Error("track requires --repo <owner/repo|url> (or positional <owner/repo>)")
  }
  if (!options.campaign && !(isPrCommand && options.issueLedger) && !isDenylistCommand && !(isTrackCommand && options.trackAction === "leader-prompt") && !(isMissionCommand && (options.missionAction === "prompt" || options.missionAction === "discover" || options.missionAction === "quickstart"))) {
    throw new Error("--campaign is required (or pass --account <key> / --all-accounts to auto-resolve)")
  }
  const hasQuickStart = options.githubSearch || options.curatedRepos || options.repos.length > 0 || Boolean(options.reposFile) || options.accounts.length > 0 || options.allAccounts
  if (!["status", "watch", "stop", "cleanup", "resume", "pr-status", "pr-promote", "pr-feedback", "pr-report", "denylist", "track", "mission"].includes(options.command) && !options.config && !options.tasks && !hasQuickStart) {
    throw new Error("run/daemon/supervise/plan requires --config, --tasks, --curated-repos, --repos, --github-search, --account, or --all-accounts")
  }
  return options
}

function normalizeSource(raw, { baseDir, campaignDir, tier = "standard" }) {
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
  if (source.type === "curated-pool") {
    const reposFile = source.reposFile ? resolve(baseDir, String(source.reposFile)) : ""
    const fileRepos = reposFile ? loadReposFromFile(reposFile) : []
    const inlineRepos = parseRepoListInput(source.repos || [])
    const deduped = []
    const seen = new Set()
    for (const entry of [...inlineRepos, ...fileRepos]) {
      if (seen.has(entry.repoKey)) continue
      seen.add(entry.repoKey)
      deduped.push(entry.fullName)
    }
    const includeCurated = booleanOption(source, "includeCurated", deduped.length === 0)
    return {
      type: "curated-pool",
      limit: source.limit === undefined || source.limit === null || source.limit === ""
        ? null
        : integerOption(source.limit, "source.limit", 0, { min: 1 }),
      repos: deduped,
      ...(reposFile ? { reposFile } : {}),
      includeCurated,
      reuseRepos: booleanOption(source, "reuseRepos"),
      language: String(source.language || "").trim(),
      exclude: Array.isArray(source.exclude) ? source.exclude.map(String).filter(Boolean) : [],
      allowVerifyCmd: booleanOption(source, "allowVerifyCmd"),
    }
  }
  if (source.type === "github-search") {
    const isSTier = tier === "s-tier"
    return {
      type: "github-search",
      limit: source.limit === undefined || source.limit === null || source.limit === ""
        ? null
        : integerOption(source.limit, "source.limit", 0, { min: 1 }),
      keywordPreset: String(source.keywordPreset || source.keyword_preset || (isSTier ? "s-tier" : "general")).trim(),
      keywords: Array.isArray(source.keywords)
        ? source.keywords.map((item) => String(item).trim()).filter(Boolean)
        : [],
      perKeyword: integerOption(source.perKeyword, "source.perKeyword", 100, { min: 1 }),
      minStars: integerOption(source.minStars, "source.minStars", 500, { min: 0 }),
      updatedDays: integerOption(source.updatedDays, "source.updatedDays", 365, { min: 0 }),
      minSizeKb: integerOption(source.minSizeKb, "source.minSizeKb", isSTier ? 50 : 0, { min: 0 }),
      maxSizeKb: integerOption(source.maxSizeKb, "source.maxSizeKb", 20_000, { min: 0 }),
      language: String(source.language || "").trim(),
      exclude: Array.isArray(source.exclude) ? source.exclude.map(String).filter(Boolean) : [],
      allowVerifyCmd: booleanOption(source, "allowVerifyCmd"),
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
  const tier = normalizeQualityTier(raw.tier, "standard")
  const isSTier = tier === "s-tier"
  const source = normalizeSource(raw, { baseDir: configBase, campaignDir: campaign, tier })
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
  const concurrency = integerOption(raw.concurrency, "concurrency", 1, { min: 1, max: MAX_CONCURRENCY })
  const maxConcurrency = integerOption(raw.maxConcurrency, "maxConcurrency", MAX_CONCURRENCY, { min: 1, max: MAX_CONCURRENCY })
  if (concurrency > maxConcurrency) throw new Error("concurrency must not exceed maxConcurrency")
  const repoLedgerFile = resolve(configBase, String(raw.repoLedgerFile || join("repo-ledger.json")))
  const defaultRepoLedger = raw.repoLedgerFile ? repoLedgerFile : join(campaign, "repo-ledger.json")
  const envCatalog = String(env?.PIRTEN_REPO_CATALOG_FILE || "").trim()
  const repoCatalogFile = raw.repoCatalogFile
    ? resolve(configBase, String(raw.repoCatalogFile))
    : (envCatalog ? resolve(envCatalog) : join(campaign, "repo-catalog.json"))
  const envDenylist = String(env?.PIRTEN_REPO_DENYLIST_FILE || "").trim()
  const repoDenylistFile = raw.repoDenylistFile === false
    ? ""
    : (raw.repoDenylistFile
        ? resolve(configBase, String(raw.repoDenylistFile))
        : (envDenylist ? resolve(envDenylist) : resolveDefaultRepoDenylistPath()))
  const reposDir = raw.reposDir ? resolve(configBase, String(raw.reposDir)) : join(campaign, "repos")
  const cleanupRaw = isObject(raw.cleanup) ? raw.cleanup : {}
  const defaultIsolation = "container"
  const qualityMode = qualityModeOption(raw.qualityMode)
  const resolvedPreset = String(raw.preset || raw.source?.preset || (isSTier ? "engineering" : "audit")).trim()
  const isIssuePreset = resolvedPreset === "issue"
  const submitPr = booleanOption(raw, "submitPr")
  const resolvedQualityBudget = integerOption(
    raw.qualityTimeBudgetMs,
    "qualityTimeBudgetMs",
    isIssuePreset ? 0 : 480_000,
    { min: 0 },
  )
  if (resolvedQualityBudget > 0 && resolvedQualityBudget < 1_000) {
    throw new Error("qualityTimeBudgetMs must be 0 (unlimited) or at least 1000")
  }
  return {
    version: 1,
    campaignDir: campaign,
    baseDir: configBase,
    source,
    qualityMode,
    tier,
    accounts: accounts ?? null,
    accountProfiles: accountProfiles ?? null,
    pausedKeys: raw.pausedKeys !== undefined && raw.pausedKeys !== null
      ? normalizePausedKeys(raw.pausedKeys, "pausedKeys")
      : null,
    accountsFile,
    accountsBaseDir,
    pluginOptionsFile: raw.pluginOptionsFile ? resolve(configBase, String(raw.pluginOptionsFile)) : "",
    repoLedgerFile: defaultRepoLedger,
    repoCatalogFile,
    repoDenylistFile,
    catalogTtlMs: integerOption(raw.catalogTtlMs, "catalogTtlMs", 7 * 24 * 60 * 60 * 1000, { min: 0 }),
    refreshCatalog: booleanOption(raw, "refreshCatalog"),
    reposDir,
    model: String(raw.model || DEFAULT_OPTIONS.qualityRepairModel).trim(),
    effort: String(raw.effort || (isIssuePreset ? "high" : isSTier ? "medium" : "low")).trim(),
    preset: resolvedPreset,
    timeoutMs: integerOption(raw.timeoutMs, "timeoutMs", isIssuePreset ? 1_800_000 : 300_000, { min: 1_000 }),
    qualityTimeBudgetMs: resolvedQualityBudget,
    remoteQualityTimeoutMs: integerOption(raw.remoteQualityTimeoutMs, "remoteQualityTimeoutMs", 60_000, { min: 0 }),
    maxContinuations: integerOption(raw.maxContinuations, "maxContinuations", isIssuePreset ? 6 : (isSTier ? 2 : 16), { min: 0 }),
    maxSelfCorrections: integerOption(raw.maxSelfCorrections, "maxSelfCorrections", isIssuePreset ? 5 : 2, { min: 0 }),
    stallWarnMs: integerOption(raw.stallWarnMs, "stallWarnMs", isIssuePreset ? 600_000 : DEFAULT_STALL_WARN_MS, { min: 5_000 }),
    cloneConcurrency: integerOption(raw.cloneConcurrency, "cloneConcurrency", isSTier ? 12 : 8, { min: 1, max: 16 }),
    prefetchNextRound: booleanOption(raw, "prefetchNextRound", true),
    rollingWindowSize: integerOption(raw.rollingWindowSize, "rollingWindowSize", 50, { min: 1, max: 200 }),
    rollingPassRateTargetPct: integerOption(raw.rollingPassRateTargetPct, "rollingPassRateTargetPct", isSTier ? 95 : 90, { min: 1, max: 100 }),
    maxRetries: integerOption(raw.maxRetries, "maxRetries", 2, { min: 0 }),
    cooldownMs: integerOption(raw.cooldownMs, "cooldownMs", 60_000, { min: 0 }),
    minSessionToolCalls: integerOption(raw.minSessionToolCalls, "minSessionToolCalls", 1, { min: 0 }),
    sandbox: raw.sandbox ? String(raw.sandbox).trim() : "",
    isolation: normalizeIsolationMode(raw.isolation ?? defaultIsolation, defaultIsolation),
    containerEngine: normalizeContainerEngine(raw.containerEngine ?? "auto", "auto"),
    containerImage: String(raw.containerImage || DEFAULT_SANDBOX_IMAGE).trim(),
    containerMemory: String(raw.containerMemory || "4g").trim(),
    containerCpus: String(raw.containerCpus || "2").trim(),
    verifySession: booleanOption(raw, "verifySession", true),
    commitChanges: booleanOption(raw, "commitChanges", submitPr),
    submitPr,
    prDraft: raw.prReady == null ? booleanOption(raw, "prDraft", true) : !booleanOption(raw, "prReady"),
    runPrePrChecks: booleanOption(raw, "runPrePrChecks"),
    maxPrs: integerOption(raw.maxPrs, "maxPrs", DEFAULT_MAX_PRS_PER_RUN, { min: 0 }),
    issueRepos: Array.isArray(raw.issueRepos) ? raw.issueRepos.map((s) => String(s).trim()).filter(Boolean) : [],
    issueLabels: Array.isArray(raw.issueLabels) ? raw.issueLabels.map((s) => String(s).trim()).filter(Boolean) : [],
    issueSearch: booleanOption(raw, "issueSearch"),
    issueLedgerFile: raw.issueLedgerFile
      ? resolve(configBase, String(raw.issueLedgerFile))
      : join(campaignDir, "issue-ledger.json"),
    browserCreds: booleanOption(raw, "browserCreds"),
    probeSummary: booleanOption(raw, "probeSummary", true),
    autoInstallSandbox: booleanOption(raw, "autoInstallSandbox"),
    maxRounds: integerOption(raw.maxRounds, "maxRounds", 1, { min: 0 }),
    tasksPerRound: integerOption(raw.tasksPerRound, "tasksPerRound", 0, { min: 0 }),
    concurrency,
    maxConcurrency,
    maxReplacementsPerSlot: integerOption(raw.maxReplacementsPerSlot, "maxReplacementsPerSlot", 3, { min: 0 }),
    maxSessionRecoveries: integerOption(raw.maxSessionRecoveries, "maxSessionRecoveries", 2, { min: 0, max: 10 }),
    repairPriorSessions: booleanOption(raw, "repairPriorSessions"),
    repairClients: String(raw.repairClients || "resumable").trim() || "resumable",
    pauseAfterFailures: integerOption(raw.pauseAfterFailures, "pauseAfterFailures", 4, { min: 0 }),
    pauseAfterFailuresExplicit: raw.pauseAfterFailures !== undefined && raw.pauseAfterFailures !== null,
    maxUnresolvedRetries: integerOption(raw.maxUnresolvedRetries, "maxUnresolvedRetries", 12, { min: 0 }),
    maxWorkerCrashes: integerOption(raw.maxWorkerCrashes, "maxWorkerCrashes", 5, { min: 0 }),
    retryBaseMs: integerOption(raw.retryBaseMs, "retryBaseMs", DEFAULT_RETRY_BASE_MS, { min: 0 }),
    retryMaxMs: integerOption(raw.retryMaxMs, "retryMaxMs", DEFAULT_RETRY_MAX_MS, { min: 0 }),
    probeTtlMs: integerOption(raw.probeTtlMs, "probeTtlMs", DEFAULT_PROBE_TTL_MS, { min: 0 }),
    stopPollMs: integerOption(raw.stopPollMs, "stopPollMs", DEFAULT_STOP_POLL_MS, { min: 5 }),
    roundPauseMs: integerOption(raw.roundPauseMs, "roundPauseMs", 0, { min: 0 }),
    cleanup: {
      enabled: booleanOption(cleanupRaw, "enabled", true),
      idleMs: integerOption(cleanupRaw.idleMs, "cleanup.idleMs", DEFAULT_CLEANUP_IDLE_MS, { min: 1_000 }),
      minAgeMs: integerOption(cleanupRaw.minAgeMs, "cleanup.minAgeMs", DEFAULT_CLEANUP_MIN_AGE_MS, { min: 0 }),
      maxRepos: integerOption(cleanupRaw.maxRepos, "cleanup.maxRepos", DEFAULT_CLEANUP_MAX_REPOS, { min: 0 }),
      keepFailed: booleanOption(cleanupRaw, "keepFailed", true),
      tempFiles: booleanOption(cleanupRaw, "tempFiles", true),
    },
  }
}

function resolveEffectivePausedKeys(config = {}, {
  env = process.env,
  loadProfiles = loadAccountProfilesOption,
  loadPausedKeys,
  allowAutoDiscovery = false,
} = {}) {
  const merged = []
  const seen = new Set()
  const add = (list) => {
    for (const item of normalizePausedKeys(list, "pausedKeys")) {
      if (seen.has(item)) continue
      seen.add(item)
      merged.push(item)
    }
  }
  if (Array.isArray(config.pausedKeys)) add(config.pausedKeys)
  if (typeof loadPausedKeys === "function") {
    add(loadPausedKeys({ pluginOptionsFile: config.pluginOptionsFile || "", env }) || [])
  } else if (
    config.pluginOptionsFile
    || env.MAGPIE_PLUGINS_FILE
    || (allowAutoDiscovery && loadProfiles === loadAccountProfilesOption)
  ) {
    add(loadPausedKeysOption({ pluginOptionsFile: config.pluginOptionsFile || "", env }) || [])
  }
  return merged
}

export function resolveOrchestratorAccounts(config, {
  env = process.env,
  loadProfiles = loadAccountProfilesOption,
  loadPausedKeys,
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
        gatewayKeyFile: entry.gatewayKeyFile || entry.gatewayKey || "",
        apiKeyFile: entry.apiKeyFile || "",
      }
    })
  } else if (isObject(rawAccounts)) {
    entries = Object.entries(rawAccounts).map(([id, value]) => isObject(value)
      ? {
          id,
          profile: value.profile ?? value.browserProfile,
          authTokenFile: value.authTokenFile || value.tokenFile || "",
          gatewayKeyFile: value.gatewayKeyFile || value.gatewayKey || "",
          apiKeyFile: value.apiKeyFile || "",
        }
      : { id, profile: value, authTokenFile: "", gatewayKeyFile: "", apiKeyFile: "" })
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
  const pausedKeys = resolveEffectivePausedKeys(config, {
    env,
    loadProfiles,
    loadPausedKeys,
    allowAutoDiscovery: rawAccounts === null || rawAccounts === undefined,
  })
  const skippedPaused = []
  if (pausedKeys.length) {
    const activeEntries = []
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]
      const id = normalizeAccountKeyId(entry.id, `accounts[${index}].id`)
      if (isAccountKeyPaused(id, pausedKeys)) {
        skippedPaused.push(id)
        continue
      }
      activeEntries.push(entry)
    }
    if (!activeEntries.length) {
      throw new Error(
        `all configured accounts are paused in pausedKeys (${skippedPaused.join(", ")}); unpause at least one key before running`,
      )
    }
    entries = activeEntries
  }
  const profileMap = {}
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    const id = normalizeAccountKeyId(entry.id, `accounts[${index}].id`)
    const lenient = config.qualityMode === "lenient"
    const standalone = Boolean(String(entry.apiKeyFile || "").trim())
    const emptyProfile = entry.profile === undefined || entry.profile === null || entry.profile === ""
    const profile = emptyProfile && (lenient || standalone)
      ? ""
      : normalizeBrowserProfileName(entry.profile, `accounts[${index}].profile`)
    if (!/^[a-z0-9_-]{4,64}$/i.test(id)) throw new Error(`invalid account id: ${entry.id}`)
    if (profileMap[id]) throw new Error(`duplicate account id: ${id}`)
    profileMap[id] = profile
  }
  const seenProfiles = new Map()
  for (const [id, profile] of Object.entries(profileMap)) {
    if (!profile) continue
    const canonical = profile.trim().toLowerCase()
    if (seenProfiles.has(canonical)) {
      throw new Error(
        `accounts ${seenProfiles.get(canonical)} and ${id} share browser profile ${profile}; each key must map 1-to-1 to a distinct profile`,
      )
    }
    seenProfiles.set(canonical, id)
  }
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
  const apiKeyFiles = new Map(entries.map((entry) => {
    const id = normalizeAccountKeyId(entry.id, "accounts.id")
    return [
      id,
      entry.apiKeyFile
        ? resolve(config.accountsBaseDir || config.baseDir || config.campaignDir, String(entry.apiKeyFile))
        : "",
    ]
  }))
  return Object.entries(profileMap).map(([id, profile]) => {
    const shardId = accountShardId(id)
    return {
      id,
      keyHint: id,
      profile,
      authTokenFile: tokenFiles.get(id) || null,
      gatewayKeyFile: gatewayKeyFiles.get(id) || null,
      apiKeyFile: apiKeyFiles.get(id) || null,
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

function gatewayBindingMatchesAccount(binding, accountId) {
  const expected = String(accountId || "").trim().toLowerCase()
  if (!expected || !Array.isArray(binding?.hints)) return false
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const suffix = new RegExp(`(?:^|[-_/.])${escaped}$`, "i")
  return binding.hints.some((hint) => {
    const value = String(hint || "").trim().toLowerCase()
    return value === expected || value.endsWith(`/${expected}`) || suffix.test(value)
  })
}

export function validateAccountIsolation({
  config,
  accounts,
  env = process.env,
  readGatewayKeyBinding = resolveGatewayKeyBinding,
} = {}) {
  const list = Array.isArray(accounts) ? accounts : Object.values(accounts || {})
  if (!list.length) return
  if (list.length === 1) {
    const account = list[0]
    if (account.apiKeyFile) {
      resolvePirtenApiKeyBinding({ apiKeyFile: account.apiKeyFile, accountId: account.id, env })
      return
    }
    if (config.qualityMode === "lenient") return
    if (!account.gatewayKeyFile) {
      throw new Error(
        `strict single-account mode requires a dedicated Magpie gateway key (gatewayKeyFile) or standalone apiKeyFile; account ${account.id} has none`,
      )
    }
    let binding
    try {
      binding = readGatewayKeyBinding({ gatewayKeyFile: account.gatewayKeyFile, account, env })
    } catch {
      binding = null
    }
    if (!gatewayBindingMatchesAccount(binding, account.id)) {
      throw new Error(`gateway key for account ${account.id} could not be confirmed as bound to the expected provider account`)
    }
    return
  }
  if (config.isolation === "off") {
    throw new Error("multi-account isolation requires host or container isolation with isolated CODEX_HOME; refusing isolation=off")
  }
  const seen = new Map()
  const seenStandalone = new Map()
  for (const account of list) {
    if (account?.apiKeyFile) {
      const resolved = resolvePirtenApiKeyBinding({ apiKeyFile: account.apiKeyFile, accountId: account.id, env })
      const fingerprint = resolved.binding.keyFingerprint
      const prior = seenStandalone.get(fingerprint)
      if (prior) {
        throw new Error(
          `accounts ${prior} and ${account.id} use the same standalone Pirten API key; each account needs its own apiKeyFile`,
        )
      }
      seenStandalone.set(fingerprint, account.id)
      continue
    }
    if (!account?.gatewayKeyFile) {
      throw new Error(
        `multi-account isolation requires a distinct Magpie gateway key (gatewayKeyFile) or standalone apiKeyFile per account; account ${account?.id || "unknown"} has none`,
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
      maxSelfCorrections: raw?.defaults?.maxSelfCorrections ?? config.maxSelfCorrections,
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
    sessionsRecovered: 0,
    selfCorrections: 0,
    sTierClosedLoops: 0,
    prsSubmitted: 0,
    prDraftsCreated: 0,
    rollingSampleCount: 0,
    rollingPassRatePct: null,
    sTierTargetMet: null,
  }
}

function updateRollingMetrics(state, config) {
  const windowSize = Math.max(1, Number(config?.rollingWindowSize) || 50)
  const targetPct = Math.max(1, Number(config?.rollingPassRateTargetPct) || (config?.tier === "s-tier" ? 95 : 90))
  const outcomes = Array.isArray(state.rollingOutcomes) ? state.rollingOutcomes.slice(-windowSize) : []
  state.rollingOutcomes = outcomes
  const count = outcomes.length
  const passed = outcomes.filter((item) => item?.pass === true).length
  const pct = count ? Number(((passed / count) * 100).toFixed(2)) : null
  state.summary ||= emptySummary()
  state.summary.rollingSampleCount = count
  state.summary.rollingPassRatePct = pct
  state.summary.sTierTargetMet = pct === null ? null : pct >= targetPct
  return { count, passed, pct, targetPct, met: state.summary.sTierTargetMet }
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
    overlappingRounds: [],
    rounds: [],
    recoveryRounds: [],
    recoveredSessions: {},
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
  // The campaign cap applies to live workers. Reserving it per account can
  // strand pinned work when there are fewer slots than accounts.
  for (const account of Object.values(state.accounts)) {
    const demand = account.resumeLimited ? 1 : account.demandConcurrency
    account.maxConcurrency = account.gate ? 0 : Math.min(demand, config.concurrency)
  }
}

function addEvent(state, type, now, details = {}) {
  const event = { at: new Date(now()).toISOString(), type, ...details }
  state.events = [...(state.events || []).slice(-299), event]
  if (event.message) process.stderr.write(`[quality-orchestrator] ${event.message}\n`)
  return event
}

function liveActiveRoundProgress(round, { nowMs = Date.now(), stallWarnMs = DEFAULT_STALL_WARN_MS } = {}) {
  if (!round) return null
  const accountStates = readAccountStates(round)
  const inFlightByTask = new Map()
  for (const worker of Object.values(round.inFlight || {})) {
    for (const taskId of worker.taskIds || []) inFlightByTask.set(taskId, worker)
  }
  let done = 0
  let failed = 0
  let running = 0
  let pending = 0
  let baselineFailed = 0
  let recovered = 0
  const stalledTasks = []
  const byAccount = {}
  const warnMs = Math.max(1_000, Number(stallWarnMs) || DEFAULT_STALL_WARN_MS)
  for (const slot of round.slots || []) {
    const acc = slot.accountId
    byAccount[acc] ||= { total: 0, done: 0, failed: 0, running: 0, pending: 0 }
    byAccount[acc].total++
    const rec = accountStates[acc]?.tasks?.[slot.currentTaskId]
    if (rec?.sessionRecovered) recovered++
    const worker = inFlightByTask.get(slot.currentTaskId)
    if (!worker && (slot.status === "done" || rec?.status === "done")) {
      done++
      byAccount[acc].done++
    } else if (!worker && (slot.status === "failed" || rec?.status === "failed")) {
      failed++
      byAccount[acc].failed++
      if (Number.isInteger(rec?.baselineExitCode) && rec.baselineExitCode !== 0 && !rec?.sessionId) {
        baselineFailed++
      }
    } else if (worker || slot.status === "running" || rec?.status === "running" || rec?.workFinishedAt) {
      running++
      byAccount[acc].running++
      let lastActivityMs = Math.max(Date.parse(worker?.startedAt) || 0, Date.parse(rec?.startedAt) || 0)
        || Date.parse(round.startedAt) || 0
      const entry = round.accounts?.[acc]
      if (rec?.sessionId && entry?.isolatedCodexHome) {
        try {
          const files = findCodexSessionFiles(entry.isolatedCodexHome, rec.sessionId)
          for (const f of files) {
            const mt = statSync(f).mtimeMs
            if (mt > lastActivityMs) lastActivityMs = mt
          }
        } catch {}
      }
      if (lastActivityMs > 0 && nowMs - lastActivityMs >= warnMs) {
        stalledTasks.push({
          taskId: slot.currentTaskId,
          accountId: acc,
          sessionId: rec?.sessionId || null,
          silentSec: Math.round((nowMs - lastActivityMs) / 1000),
        })
      }
    } else {
      pending++
      byAccount[acc].pending++
    }
  }
  return {
    roundId: round.roundId,
    isRecoveryRound: Boolean(round.isRecoveryRound),
    total: (round.slots || []).length,
    done,
    failed,
    running,
    pending,
    baselineFailed,
    recovered,
    stalledTasks,
    byAccount,
  }
}

function progressRound(state) {
  const rounds = activeRounds(state)
  if (state.status === "paused") {
    return rounds.find((round) => /^paused(?:_|$)/.test(round.status))
      || rounds.find((round) => round.failurePause) || state.activeRound
  }
  if (state.status === "stopping") {
    return rounds.find((round) => Object.keys(round.inFlight || {}).length) || state.activeRound
  }
  return state.activeRound
}

export function compactProgressSnapshot(state, { nowMs = Date.now(), stallWarnMs = DEFAULT_STALL_WARN_MS } = {}) {
  const full = progressSnapshot(state, { nowMs, stallWarnMs })
  const activeGates = []
  if (full.gates.sandbox) activeGates.push(`sandbox:${full.gates.sandbox.kind}`)
  if (full.gates.source) activeGates.push(`source:${full.gates.source.kind}`)
  if (full.gates.failure) activeGates.push(`failure:${full.gates.failure.kind}`)
  if (full.gates.remote_quality) activeGates.push(`remote:${full.gates.remote_quality.kind}`)
  for (const b of full.gates.blockedAccounts || []) activeGates.push(`acct:${b.id}=${b.gate?.kind || "blocked"}`)
  const live = full.liveRound
    ? {
        round: full.liveRound.roundId,
        done: full.liveRound.done,
        run: full.liveRound.running,
        fail: full.liveRound.failed,
        pend: full.liveRound.pending,
        total: full.liveRound.total,
        stalled: full.liveRound.stalledTasks.length,
      }
    : null
  let nextAction = "wait"
  if (full.status === "completed") nextAction = "review"
  else if (full.status === "stopped_gracefully") nextAction = "stopped"
  else if (full.status === "paused") nextAction = "fix_gate_and_resume"
  else if (full.status === "failed") nextAction = "inspect_error"
  else if ((full.liveRound?.stalledTasks?.length || 0) > 0) nextAction = "check_stalled"
  return {
    status: full.status,
    tier: full.tier,
    rounds: full.roundsCompleted,
    queue: full.queueRemaining,
    live,
    passRatePct: full.summary?.rollingPassRatePct ?? null,
    samples: full.summary?.rollingSampleCount ?? 0,
    sTierMet: full.summary?.sTierTargetMet ?? null,
    recovered: full.summary?.sessionsRecovered ?? 0,
    ...((full.summary?.prsSubmitted || full.summary?.prDraftsCreated)
      ? { prs: full.summary?.prsSubmitted ?? 0, prDrafts: full.summary?.prDraftsCreated ?? 0 }
      : {}),
    gates: activeGates,
    stalled: full.liveRound?.stalledTasks || [],
    reason: full.statusReason || "",
    nextAction,
  }
}

export function formatHumanProgressLine(snapshot) {
  const live = snapshot.liveRound
  const livePart = live
    ? ` | live=${live.done}/${live.total} done, ${live.running} run, ${live.failed} fail${live.stalledTasks?.length ? `, ${live.stalledTasks.length} STALLED` : ""}`
    : ""
  const rate = snapshot.summary?.rollingPassRatePct
  const samples = snapshot.summary?.rollingSampleCount || 0
  const tierPart = rate != null
    ? ` | pass=${rate}% (${samples}/50)${snapshot.summary?.sTierTargetMet ? " S-OK" : ""}`
    : ""
  const recPart = (snapshot.summary?.sessionsRecovered || 0) > 0
    ? ` | recovered=${snapshot.summary.sessionsRecovered}`
    : ""
  const prPart = (snapshot.summary?.prsSubmitted || snapshot.summary?.prDraftsCreated)
    ? ` | prs=${snapshot.summary?.prsSubmitted || 0} (drafts=${snapshot.summary?.prDraftsCreated || 0})`
    : ""
  const reasonPart = snapshot.statusReason ? ` | reason=${snapshot.statusReason}` : ""
  return `[quality-orchestrator] status=${snapshot.status} rounds=${snapshot.roundsCompleted} queue=${snapshot.queueRemaining}${livePart}${tierPart}${recPart}${prPart}${reasonPart}`
}

function activeRounds(state) {
  return state.activeRound ? [state.activeRound, ...(state.overlappingRounds || [])] : []
}

function progressSnapshot(state, { nowMs = Date.now(), stallWarnMs = DEFAULT_STALL_WARN_MS } = {}) {
  const visibleRound = progressRound(state)
  const blockedAccounts = Object.values(state.accounts)
    .filter((account) => account.gate)
    .map((account) => ({ id: account.id, profile: account.profile, gate: account.gate }))
  return {
    version: 1,
    campaignDir: state.campaignDir,
    qualityMode: state.config?.qualityMode || "strict",
    tier: state.config?.tier || "standard",
    status: state.status,
    statusReason: state.statusReason,
    updatedAt: state.updatedAt,
    owner: state.owner || null,
    activeRound: visibleRound?.roundId || null,
    activeRoundStatus: visibleRound?.status || null,
    liveRound: liveActiveRoundProgress(visibleRound, { nowMs, stallWarnMs }),
    activeRounds: activeRounds(state).map((round) => ({
      roundId: round.roundId,
      status: round.status,
      inFlightTaskIds: Object.values(round.inFlight || {}).flatMap((worker) => worker.taskIds || []),
    })),
    roundsCompleted: state.rounds.length,
    recoveryRoundsCompleted: (state.recoveryRounds || []).length,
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
    for (const task of round.tasks || []) keys.add(repoClaimKeyFor(task.repoKey || taskRepoKey(task), task))
  }
  for (const round of activeRounds(state)) {
    for (const task of round.tasks || []) keys.add(repoClaimKeyFor(task.repoKey || taskRepoKey(task), task))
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

function cleanupBuildCaches(env, campaignDir, cutoffMs, result) {
  const home = env.USERPROFILE || env.HOME || ""
  const xdg = env.XDG_CACHE_HOME || join(home, ".cache")
  const local = process.platform === "win32" ? env.LOCALAPPDATA || join(home, "AppData", "Local") : xdg
  const systemCache = process.platform === "darwin" ? join(home, "Library", "Caches") : local
  const sccache = env.SCCACHE_DIR || (process.platform === "win32"
    ? join(local, "Mozilla", "sccache", "cache")
    : join(systemCache, process.platform === "darwin" ? "Mozilla.sccache" : "sccache"))
  const zig = env.ZIG_GLOBAL_CACHE_DIR || join(local, "zig")
  const temp = env === process.env ? tmpdir() : env.TMPDIR || env.TEMP || env.TMP || ""
  const node = env.NODE_COMPILE_CACHE || join(temp, "node-compile-cache")
  let go = env.GOCACHE || ""
  if (!go && isAbsolute(systemCache)) {
    // go env -w 可以把缓存放到平台默认目录以外。
    const query = spawnSync("go", ["env", "GOCACHE"], {
      cwd: SCRIPT_DIR, env: { ...env, GOTOOLCHAIN: "local" }, encoding: "utf8", windowsHide: true, timeout: 5000,
    })
    if (query.error?.code === "ENOENT") go = join(systemCache, "go-build")
    else if (query.status === 0) go = query.stdout.trim()
    else result.errors.push("go env GOCACHE: " + sanitizeLogMessage(query.error || query.stderr))
  }

  const bytes = result.removedBuildCacheBytes
  function removeFile(tool, path, info) {
    if (!info?.isFile() || info.mtimeMs > cutoffMs) return
    unlinkSync(path)
    bytes[tool] = (bytes[tool] || 0) + info.size
  }

  // 只遍历已知缓存布局，逐层跳过符号链接和 Windows 目录联接。
  function clean(tool, dir, [pattern, ...children]) {
    if (!dir || !isAbsolute(dir)) return
    dir = resolve(dir)
    if (dirname(dir) === dir) return
    let entries
    try {
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      result.errors.push("clean " + tool + ": " + sanitizeLogMessage(error))
      return
    }
    for (const entry of entries) {
      if (!pattern.test(entry.name) || entry.isSymbolicLink()) continue
      const path = join(dir, entry.name)
      if (children.length) {
        if (entry.isDirectory()) clean(tool, path, children)
        continue
      }
      try {
        const info = lstatSync(path, { throwIfNoEntry: false })
        if (!info?.isDirectory()) {
          removeFile(tool, path, info)
          continue
        }
        // Go 可执行文件和 Zig 对象以哈希目录为单位，目录本身也有使用时间。
        if (info.mtimeMs > cutoffMs) continue
        const executable = tool === "go" && entry.name.endsWith("-d")
        const zigObject = tool === "zig" && ["b", "o"].includes(basename(dir))
        if (!executable && !zigObject) continue
        for (const name of readdirSync(path)) {
          const file = join(path, name)
          removeFile(tool, file, lstatSync(file, { throwIfNoEntry: false }))
        }
        if (readdirSync(path).length === 0) rmdirSync(path)
      } catch (error) {
        if (error.code !== "ENOENT") result.errors.push("clean " + tool + ": " + sanitizeLogMessage(error))
      }
    }
  }

  const hex = /^[a-f0-9]$/
  const digest = /^[a-f0-9]{64}$/
  const nodeEntries = [/^v\d+\.\d+\.\d+-\w+-[a-f0-9]{8}$/, /^[a-f0-9]{8}$/]
  clean("go", go, [/^[a-f0-9]{2}$/, /^[a-f0-9]{64}-[ad]$/])
  clean("sccache", sccache, [hex, hex, digest])
  clean("sccache", sccache, [/^preprocessor$/, hex, hex, hex, digest])
  clean("zig", zig, [/^[bhoz]$/, /^[a-f0-9]{32}$/])
  clean("node", node, nodeEntries)
  clean("node", campaignDir, [/^accounts$/, /.+/, /^isolated-codex-home$/, /^tmp$/, /^node-compile-cache$/, ...nodeEntries])
}

export function cleanupIdleRepos({ state, config = state?.config, now = Date.now, env = process.env } = {}) {
  const result = {
    at: new Date(now()).toISOString(),
    removedRepos: [],
    removedTempFiles: [],
    removedBuildCacheBytes: {},
    skippedProtected: 0,
    errors: [],
  }
  if (!state || !config) return result
  const settings = {
    idleMs: DEFAULT_CLEANUP_IDLE_MS,
    maxRepos: DEFAULT_CLEANUP_MAX_REPOS,
    keepFailed: true,
    tempFiles: true,
    ...config.cleanup,
    minAgeMs: integerOption(config.cleanup?.minAgeMs, "cleanup.minAgeMs", DEFAULT_CLEANUP_MIN_AGE_MS),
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
  const active = activeRounds(state)
  const roundsForCleanup = [...(state.rounds || []), ...active]
  for (const round of roundsForCleanup) {
    const roundStatus = String(round.status || "")
    const unsettled = active.includes(round)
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
      if (!canRemoveManagedRepo(target)) {
        result.skippedProtected++
        return
      }
      rmSync(target, { recursive: true, force: true })
      result.removedRepos.push({ repoKey, cwd: target, reason })
      delete state.managedRepos[repoKey]
    } catch (error) {
      result.errors.push(`remove ${repoKey}: ${sanitizeLogMessage(error)}`)
    }
  }

  for (const candidate of candidates.sort((a, b) => a.usedAtMs - b.usedAtMs)) {
    const idle = nowMs - candidate.usedAtMs >= settings.idleMs
    const overLimit = settings.maxRepos > 0 && candidates.length - result.removedRepos.length > settings.maxRepos
    if (!idle && !overLimit) break
    if (evaluate(candidate) === "eligible") removeCandidate(candidate, idle ? "idle" : "max_repos")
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
  // 流式补位可能一直有在途任务。以最早的任务启动时间为界，仍可回收更旧的缓存。
  const workers = active.flatMap((round) => Object.values(round.inFlight || {}))
  const oldestStartMs = Math.min(nowMs, ...workers.map((worker) => Date.parse(worker?.startedAt)))
  if (config.isolation === "container") result.buildCachesSkipped = "container"
  else if (!Number.isFinite(oldestStartMs)) result.buildCachesSkipped = "unknown_worker_start"
  else cleanupBuildCaches(env, state.campaignDir, oldestStartMs - settings.minAgeMs, result)
  state.summary ||= emptySummary()
  state.summary.cleanedRepos = (state.summary.cleanedRepos || 0) + result.removedRepos.length
  state.summary.cleanedTempFiles = (state.summary.cleanedTempFiles || 0) + result.removedTempFiles.length
  const cleanedBytes = Object.values(result.removedBuildCacheBytes).reduce((total, bytes) => total + bytes, 0)
  state.summary.cleanedBuildCacheBytes = (state.summary.cleanedBuildCacheBytes || 0) + cleanedBytes
  state.lastCleanup = result
  state.managedRepoCleanupHistory = [
    ...(state.managedRepoCleanupHistory || []).slice(-19),
    { ...result, removedTempFiles: result.removedTempFiles.length },
  ]
  return result
}

function runAutomaticCleanup(state, config, now, env) {
  if (!config.cleanup?.enabled) return null
  try {
    const result = cleanupIdleRepos({ state, config, now, env })
    if (result.removedRepos.length || result.removedTempFiles.length ||
        Object.keys(result.removedBuildCacheBytes).length || result.errors.length) {
      addEvent(state, "cleanup", now, {
        removedRepos: result.removedRepos.length,
        removedTempFiles: result.removedTempFiles.length,
        removedBuildCacheBytes: result.removedBuildCacheBytes,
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
  const denylist = config.repoDenylistFile ? loadRepoDenylist(config.repoDenylistFile) : null
  const remaining = []
  const selected = []
  let dropped = 0
  let droppedDenied = 0
  for (const original of state.queue) {
    const key = taskRepoKey(original)
    if (getDeniedRepoEntry(denylist, key)) {
      droppedDenied++
      continue
    }
    if (selected.length >= limit) {
      remaining.push(original)
      continue
    }
    if (original.accountId && !readyIds.has(original.accountId)) {
      remaining.push(original)
      continue
    }
    const claimKey = repoClaimKeyFor(key, original)
    if (usedRepos.has(claimKey)) {
      dropped++
      continue
    }
    let task = allocateUniqueTaskId(original, state)
    const existingOwner = selected.find((item) => item.repoKey === key)
    if (existingOwner) {
      remaining.push(original)
      continue
    }
    usedRepos.add(claimKey)
    state.usedTaskIds = [...(state.usedTaskIds || []), task.id]
    selected.push({ task, repoKey: key, claimKey })
  }
  state.queue = remaining
  if (selected.length) {
    state.usedRepoKeys = [...new Set([...(state.usedRepoKeys || []), ...selected.map((item) => item.claimKey || item.repoKey)])]
  }
  if (dropped) addEvent(state, "queue_skip_used_repo", now, { count: dropped })
  if (droppedDenied) addEvent(state, "queue_skip_denied_repo", now, { count: droppedDenied })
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

function ensureRoundAccount(state, round, accountId) {
  if (round.accounts[accountId]) return round.accounts[accountId]
  const account = state.accounts[accountId]
  if (!account) throw new Error(`unknown account ${accountId}`)
  const shardDir = join(round.dir, "accounts", account.shardId)
  const entry = {
    id: account.id,
    profile: account.profile,
    concurrency: Math.max(1, Math.min(MAX_CONCURRENCY, Number(account.maxConcurrency) || 1)),
    expectedAccountSource: (round.qualityMode || state.config.qualityMode) === "lenient"
      ? ""
      : account.probe?.accountSource || (account.profile ? `browser:${account.profile}` : ""),
    apiKeyFile: account.apiKeyFile || "",
    isolatedCodexHome: account.isolatedCodexHome,
    manifestPath: join(shardDir, "tasks.json"),
    statePath: join(shardDir, "state.json"),
    reportPath: join(shardDir, "report.md"),
  }
  round.accounts[accountId] = entry
  mkdirSync(shardDir, { recursive: true })
  return entry
}

function writeRoundManifests(state, round) {
  const config = configForRound(state.config, round)
  const owners = round.taskOwners || {}
  for (const [accountId, entry] of Object.entries(round.accounts)) {
    const tasks = round.tasks.filter((task) => owners[task.id] === accountId)
    writeJsonAtomic(entry.manifestPath, generatedManifest(tasks, config))
  }
  writeJsonAtomic(join(round.dir, "tasks.json"), generatedManifest(round.tasks, config))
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
  let selfCorrectionCount = 0
  let sTierClosedLoopCount = 0
  for (const slot of slots) {
    const record = accountStates[slot.accountId]?.tasks?.[slot.currentTaskId]
    if (!record) continue
    if (record.status !== "done" && record.status !== "failed") continue
    localTotal++
    const localOk = record.status === "done" && record.quality?.ok === true
    if (localOk) localPassed++
    else failedLocal++
    selfCorrectionCount += Array.isArray(record.selfCorrections) ? record.selfCorrections.length : 0
    if (record.quality?.engineeringDepth === "s_tier" || (record.quality?.hasClosedLoop && record.selfCorrections?.length > 0)) {
      sTierClosedLoopCount++
    }
    const remoteKey = remoteQualityOutcome(record.remoteQuality)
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
    selfCorrectionCount,
    sTierClosedLoopCount,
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
      for (const record of Object.values(out[accountId].tasks || {})) {
        if (isAccountMismatch(record, entry.expectedAccountSource)) {
          record.remoteQuality = { ...record.remoteQuality, applicable: true, ok: false, status: "account_mismatch", verdict: null }
        }
      }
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
    const outcome = remoteQualityOutcome(record?.remoteQuality)
    const remote = !record?.remoteQuality ? "—" : outcome === "pass" ? "PASS" : outcome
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
  if (report) {
    const tasks = {}
    for (const [accountId, accountState] of Object.entries(accountStates)) {
      const entry = round.accounts[accountId]
      writeFileSync(entry.reportPath, renderMarkdownReport({
        manifestPath: entry.manifestPath, state: accountState,
        tasks: round.tasks.filter((task) => round.taskOwners[task.id] === accountId),
        startedAt: round.startedAt, finishedAt: round.finishedAt || round.pausedAt,
      }), "utf8")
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

function accountMismatchMessage(record, expectedAccountSource) {
  const reason = record?.remoteQuality?.reasons?.find((item) => String(item || "").trim())
  if (reason) return String(reason)
  const actual = remoteAccountSource(record) || "unknown"
  return `remote quality record account ${actual} does not match expected ${expectedAccountSource || "unknown"}`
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

function failureClassification(record, config = {}, nowMs = Date.now()) {
  const error = String(record?.error || "")
  if (record?.suspensionRetryAt || isAccountSuspensionMessage(error)) {
    return { kind: "account_suspension", retryAt: record.suspensionRetryAt || parseSuspensionRetryAt(error, nowMs) }
  }
  const denyMatch = classifyRepoDenyReason(error, {
    reasonCode: record?.remoteQuality?.record?.reasonCode || "",
  })
  if (denyMatch) {
    return { kind: "repo_denied", denyCategory: denyMatch.category, denyReason: denyMatch.reason }
  }
  if (config.isolation === "container" &&
      /isolation=container|sandbox runtime|container engine|隔离镜像|setup-sandbox/i.test(error)) {
    return { kind: "sandbox_required" }
  }
  const authError = /\b401\b|unauthorized|authentication|auth_token|sign in|expired/i.test(error)
  if (authError || /\b403\b|forbidden/i.test(error)) {
    if (/quality API|cloudflare|temporarily blocked/i.test(error)) {
      return { kind: "account_rate_limit" }
    }
    return { kind: authError ? "account_auth" : "task_failure" }
  }
  if (/\b429\b|rate[- ]?limit/i.test(error)) {
    return { kind: "account_rate_limit" }
  }
  return { kind: "task_failure" }
}

function defaultCheckSandbox(config, env) {
  const status = detectContainerRuntime({
    preferred: config.containerEngine,
    image: config.containerImage,
    env,
  })
  if (status.fullyReady) return status
  return { ...status, blocked: buildInstallPlan(status, { engine: config.containerEngine }).blocked }
}

async function defaultInstallSandbox(config, env) {
  const args = [
    "--authorized",
    "--engine", config.containerEngine,
    "--image", config.containerImage,
  ]
  const result = await spawnAndWait(process.execPath, [SETUP_SANDBOX_PATH, ...args], { env })
  clearContainerRuntimeCache()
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
  if (config.autoInstallSandbox && !status?.blocked) {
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
    status?.blocked || "container isolation is not ready; run node scripts/setup-sandbox.mjs --authorized or enable autoInstallSandbox",
    { nowMs, config, attempts, requiresHuman: true },
  )
  return false
}

function accountProbeError(message, nowMs = Date.now()) {
  if (isAccountSuspensionMessage(message)) {
    return {
      ready: false,
      gate: {
        kind: "account_suspension",
        message: message.slice(0, 800),
        retryAt: parseSuspensionRetryAt(message, nowMs),
        requiresHuman: false,
      },
    }
  }
  if (/cloudflare|temporarily blocked by cloudflare/i.test(message)) {
    return {
      ready: false,
      gate: {
        kind: "account_rate_limit",
        message: message.slice(0, 800),
        requiresHuman: false,
      },
    }
  }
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
    return accountProbeError(message, now())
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
  const cooldownRetryAt = sharedQualityCooldownRetryAt({ env, authSource: auth.source || "" })
  if (cooldownRetryAt > now()) {
    return {
      ready: false,
      gate: {
        kind: "account_rate_limit",
        message: "Pirten quality API temporarily blocked by Cloudflare (HTTP 403); back off and retry later",
        retryAt: new Date(cooldownRetryAt).toISOString(),
        requiresHuman: false,
      },
    }
  }
  try {
    const report = await fetchQuality({
      resolvedAuth: auth,
      allAccounts: false,
      maxPages: 1,
      env: cleanEnv,
      browserCreds: config.browserCreds,
      now: now(),
    })
    const concurrency = Math.min(
      config.concurrency,
      Math.max(1, Math.floor(Number(report?.summary?.concurrency) || config.concurrency)),
    )
    const summary = report?.summary || null
    if (isAccountSuspensionMessage(summary?.suspend_warning || "") ||
        String(summary?.status || "").toLowerCase() === "suspended") {
      const warning = String(summary?.suspend_warning || "Pirten account is temporarily suspended").trim()
      return {
        ready: false,
        gate: {
          kind: "account_suspension",
          message: warning.slice(0, 800),
          retryAt: parseSuspensionRetryAt(warning, now()),
          requiresHuman: false,
        },
      }
    }
    return {
      ready: true,
      concurrency,
      accountSource: auth.source || report?.auth?.source || "",
      authSource: auth.source || report?.auth?.source || "",
      expiresAt: auth.expiresAt || report?.auth?.expiresAt || null,
      records: report.records,
      summary,
      checkedAt: new Date(now()).toISOString(),
    }
  } catch (error) {
    const message = sanitizeLogMessage(error).replaceAll(auth?.token || "\u0000", "[redacted]")
    return accountProbeError(message, now())
  }
}

function suspensionFile(campaignDir, accountId) {
  return join(campaignDir, "accounts", accountShardId(accountId), "suspension.json")
}

function syncAccountSuspensions(state, nowMs) {
  for (const account of Object.values(state.accounts)) {
    const retryAt = readJsonIfExists(suspensionFile(state.campaignDir, account.id))?.retryAt
    if (!(Date.parse(retryAt) > nowMs)) continue
    if (account.gate?.kind === "account_suspension" && gateRetryMs(account.gate) >= Date.parse(retryAt)) continue
    account.gate = makeGate("account_suspension", "API 调用暂停", { nowMs, config: state.config, retryAt })
    account.maxConcurrency = 0
  }
}

async function refreshAccountGates({ state, config, env, deps, now }) {
  const nowMs = now()
  syncAccountSuspensions(state, nowMs)
  for (const account of Object.values(state.accounts)) {
    if (account.gate?.kind === "account_suspension") account.resumeLimited = true
  }
  if (config.qualityMode === "lenient") {
    for (const account of Object.values(state.accounts)) {
      if (account.gate?.kind === "account_suspension" && gateRetryMs(account.gate) > nowMs) continue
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
  const dueAccounts = Object.values(state.accounts).filter((account) => {
    const probeAge = account.probe?.at ? nowMs - Date.parse(account.probe.at) : Infinity
    return account.gate
      ? gateRetryMs(account.gate) <= nowMs
      : !account.probe || config.probeTtlMs === 0 || probeAge >= config.probeTtlMs
  })
  const probed = await Promise.all(dueAccounts.map(async (account) => {
    try {
      const result = await probe({ account, config, env, now })
      return { account, result }
    } catch (error) {
      return { account, result: accountProbeError(sanitizeLogMessage(error), now()) }
    }
  }))
  for (const { account, result } of probed) {
    const gate = account.gate
    if (result?.ready) {
      const accountSource = String(
        result.accountSource || result.authSource || (account.profile ? `browser:${account.profile}` : ""),
      ).trim()
      if (config.repairPriorSessions && result.records?.length) {
        try {
          const confirmed = confirmPriorRepairs(env, result.records, accountSource, account)
          if (confirmed.length) recordConfirmedRepairs(state, confirmed, now)
        } catch (error) {
          addEvent(state, "prior_client_repair_warn", now, { errors: [sanitizeLogMessage(error)] })
        }
      }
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
      const attempts = (account.gate?.attempts || 0) + 1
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

function earliestWakeAt(state, config, nowMs, running = false) {
  const times = []
  for (const account of Object.values(state.accounts)) {
    if (account.gate) times.push(gateRetryMs(account.gate))
  }
  for (const gate of Object.values(state.gates)) {
    if (gate && typeof gate === "object" && gate.retryAt) times.push(gateRetryMs(gate))
  }
  for (const round of activeRounds(state)) {
    for (const slot of round.slots || []) {
      if (slot.retry?.nextAt) times.push(parseRetryAt(slot.retry.nextAt, 0))
      else if (slot.retry?.retryAt) times.push(parseRetryAt(slot.retry.retryAt, 0))
    }
  }
  const future = times.filter((item) => Number.isFinite(item) && item > nowMs)
  if (!future.length) return running ? Infinity : nowMs + computeBackoff(config, 1)
  return Math.min(...future)
}

async function refillQueueFromSource({ state, config, env, deps, limit, now }) {
  if (!isDynamicRepoSource(config.source) || state.source.exhausted || limit <= 0) return 0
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

export async function defaultGenerateTasks({ limit, config, state, env, deps }) {
  const outDir = join(config.campaignDir, "generated")
  mkdirSync(outDir, { recursive: true })
  const outPath = join(outDir, `manifest-${Date.now()}-${randomUUID().slice(0, 8)}.json`)
  const source = config.source
  const isCuratedPool = source.type === "curated-pool"
  // Fast in-process path: avoid spawning a cold Node subprocess and re-parsing manifest JSON
  // when no custom spawnGenerator hook is injected.
  if (!deps?.spawnGenerator) {
    const usedRepos = { ...loadRepoLedger(config.repoLedgerFile).repos }
    for (const repoKey of allUsedRepoKeys(state, config)) {
      if (!usedRepos[repoKey]) usedRepos[repoKey] = { repoKey, status: "campaign-used" }
    }
    const preset = String(config.preset || "audit")
    const allowRepoVerify = Boolean(source.allowVerifyCmd || preset === "engineering" || preset === "issue")
    let cloned
    try {
      if (preset === "issue" && Array.isArray(config.issueRepos) && config.issueRepos.length) {
        const denylist = config.repoDenylistFile ? loadRepoDenylist(config.repoDenylistFile) : null
        const explicitCandidates = config.issueRepos
          .map((raw) => parseRepoFullName(raw))
          .filter(Boolean)
          .filter((parsed) => !getDeniedRepoEntry(denylist, `github:${parsed.fullName.toLowerCase()}`))
          .map((parsed) => ({
            fullName: parsed.fullName,
            cloneUrl: `https://github.com/${parsed.fullName}.git`,
            htmlUrl: `https://github.com/${parsed.fullName}`,
            keyword: "explicit-issue-repo",
          }))
        cloned = await cloneGithubRepos(explicitCandidates, {
          workDir: config.reposDir,
          limit: Math.max(limit, explicitCandidates.length),
          requireVerify: true,
          cloneConcurrency: config.cloneConcurrency,
        })
      } else if (isCuratedPool) {
        const discoverPool = deps?.discoverCuratedOrPinnedRepos || discoverCuratedOrPinnedRepos
        cloned = await discoverPool({
          repos: source.repos || [],
          includeCurated: source.includeCurated,
          denylistFile: config.repoDenylistFile || "",
          catalogFile: config.repoCatalogFile,
          usedRepos,
          reuseRepos: Boolean(source.reuseRepos),
          limit: preset === "issue" ? Math.max(limit * 2, limit + 4) : limit,
          language: source.language || "",
          exclude: source.exclude || [],
          workDir: config.reposDir,
          requireVerify: preset === "engineering" || preset === "issue",
          minSourceFiles: config.tier === "s-tier" ? DEFAULT_S_TIER_MIN_SOURCE_FILES : 0,
          cloneConcurrency: config.cloneConcurrency,
        })
      } else {
        const presetName = String(source.keywordPreset || "general").trim()
        const presetKeywords = GITHUB_KEYWORD_PRESETS[presetName]
        if (!presetKeywords) {
          throw new Error(`Unknown GitHub keyword preset "${presetName}"`)
        }
        const keywords = Array.isArray(source.keywords) && source.keywords.length ? source.keywords : presetKeywords
        const discoverCandidates = deps?.discoverOrReuseGithubRepos || discoverOrReuseGithubRepos
        const refreshCatalog = Boolean(config.refreshCatalog && !state._catalogRefreshed)
        if (refreshCatalog) state._catalogRefreshed = true
        cloned = await discoverCandidates({
          catalogFile: config.repoCatalogFile,
          catalogTtlMs: config.catalogTtlMs ?? 7 * 24 * 60 * 60 * 1000,
          refreshCatalog,
          denylistFile: config.repoDenylistFile || "",
          usedRepos,
          limit: preset === "issue" ? Math.max(limit * 2, limit + 4) : limit,
          keywords,
          perKeyword: source.perKeyword,
          minStars: source.minStars,
          updatedWithinDays: source.updatedDays,
          language: source.language || "",
          minSizeKb: source.minSizeKb || 0,
          maxSizeKb: source.maxSizeKb,
          exclude: source.exclude || [],
          excludeToyRepos: config.tier === "s-tier",
          workDir: config.reposDir,
          requireVerify: preset === "engineering" || preset === "issue",
          minSourceFiles: config.tier === "s-tier" ? DEFAULT_S_TIER_MIN_SOURCE_FILES : 0,
          cloneConcurrency: config.cloneConcurrency,
        })
      }
    } catch (error) {
      const detail = sanitizeLogMessage(error)
      if (/all eligible (?:github|curated\/pinned) repositories|no eligible repositories|returned no eligible/i.test(detail)) {
        return { tasks: [], exhausted: true, error: detail }
      }
      throw error
    }
    if (!cloned.repos.length) {
      return { tasks: [], exhausted: true, error: "No eligible repositories remain after cloning and filtering" }
    }
    let reposForTasks = cloned.repos
    if (preset === "issue") {
      const issueSelector = deps?.selectIssues || selectCandidateIssuesForRepos
      let issueSelection = await issueSelector(cloned.repos, {
        requiredLabels: config.issueLabels || [],
        ledger: loadIssueLedger(config.issueLedgerFile),
      })
      if (!(issueSelection.repos || []).length && !config.issueRepos?.length && config.issueSearch) {
        const globalCandidates = await (deps?.searchGlobalIssues || searchGithubIssueRepos)({
          labels: config.issueLabels?.length ? config.issueLabels : ["bug"],
          language: source.language || "",
          limit: Math.max(limit * 2, 8),
          exclude: source.exclude || [],
        })
        if (globalCandidates.length) {
          const clonedGlobal = await cloneGithubRepos(globalCandidates, {
            workDir: config.reposDir,
            limit: Math.max(limit, globalCandidates.length),
            requireVerify: true,
            cloneConcurrency: config.cloneConcurrency,
          })
          issueSelection = await issueSelector(clonedGlobal.repos, {
            requiredLabels: config.issueLabels || [],
            ledger: loadIssueLedger(config.issueLedgerFile),
          })
        }
      }
      reposForTasks = (issueSelection.repos || []).slice(0, limit)
      if (!reposForTasks.length) {
        return { tasks: [], exhausted: true, error: "No eligible open GitHub issues found across candidate repositories" }
      }
    }
    const cliDefaults = {
      model: config.model,
      effort: config.effort,
      timeoutMs: config.timeoutMs,
      sandbox: config.sandbox || undefined,
      commitChanges: config.commitChanges ?? Boolean(config.submitPr),
      submitPr: config.submitPr,
      qualityMode: config.qualityMode,
      tier: config.tier,
      maxSelfCorrections: config.maxSelfCorrections,
    }
    const builtTasks = buildPresetTasks(reposForTasks, {
      preset,
      cliDefaults,
      allowRepoVerify,
      tier: config.tier,
    })
    const manifestObj = generatedManifest(builtTasks, cliDefaults)
    writeJsonAtomic(outPath, manifestObj)
    const parsed = parseManifest(manifestObj, { manifestDir: outDir }).tasks
    return { tasks: parsed, exhausted: false }
  }
  const args = [
    TASK_RUNNER_PATH,
    ...(isCuratedPool
      ? (source.repos?.length
          ? ["--repos", source.repos.join(","), ...(source.includeCurated ? ["--include-curated"] : [])]
          : ["--curated-repos"])
      : ["--github-search"]),
    "--out", outPath,
    "--limit", String(limit),
    "--preset", String(config.preset || "audit"),
    "--model", config.model,
    "--effort", config.effort,
    "--timeout-ms", String(config.timeoutMs),
    "--github-workdir", config.reposDir,
    "--repo-ledger", config.repoLedgerFile,
    "--repo-catalog", config.repoCatalogFile,
    ...(config.repoDenylistFile ? ["--repo-denylist", config.repoDenylistFile] : []),
  ]
  if (isCuratedPool) {
    if (source.reuseRepos) args.push("--reuse-repos")
  } else {
    args.push(
      "--github-keyword-preset", source.keywordPreset,
      "--github-per-keyword", String(source.perKeyword),
      "--github-min-stars", String(source.minStars),
      "--github-updated-days", String(source.updatedDays),
      "--github-max-size-kb", String(source.maxSizeKb),
      "--catalog-ttl-ms", String(config.catalogTtlMs ?? 7 * 24 * 60 * 60 * 1000),
    )
    if (config.refreshCatalog && !state._catalogRefreshed) {
      args.push("--refresh-catalog")
      state._catalogRefreshed = true
    }
    if (source.minSizeKb > 0) args.push("--github-min-size-kb", String(source.minSizeKb))
    if (source.keywords?.length) args.push("--github-keywords", source.keywords.join(","))
  }
  if (config.cloneConcurrency) args.push("--clone-concurrency", String(config.cloneConcurrency))
  if (config.tier && config.tier !== "standard") args.push("--tier", config.tier)
  if (Number.isSafeInteger(config.maxSelfCorrections)) {
    args.push("--max-self-corrections", String(config.maxSelfCorrections))
  }
  if (source.language) args.push("--github-language", source.language)
  if (source.exclude.length) args.push("--exclude", source.exclude.join(","))
  if (source.allowVerifyCmd) args.push("--allow-github-verify-cmd")
  args.push("--quality-mode", config.qualityMode)
  if (config.commitChanges || config.submitPr) args.push("--commit-changes")
  if (config.submitPr) {
    args.push("--submit-pr", "--max-prs", String(config.maxPrs ?? DEFAULT_MAX_PRS_PER_RUN))
    if (!config.prDraft) args.push("--pr-ready")
  }
  if (config.issueRepos?.length) args.push("--issue-repos", config.issueRepos.join(","))
  if (config.issueLabels?.length) args.push("--issue-labels", config.issueLabels.join(","))
  if (config.issueSearch) args.push("--issue-search")
  if (config.issueLedgerFile) args.push("--issue-ledger", config.issueLedgerFile)
  if (config.sandbox) args.push("--sandbox", config.sandbox)
  if (!config.verifySession) args.push("--no-verify-session")
  const child = await (deps.spawnGenerator || spawnAndWait)(process.execPath, args, {
    env: accountEnvironment(config, env),
    cwd: config.baseDir || config.campaignDir,
  })
  if (child.exitCode !== 0) {
    const detail = String(child.stderr || child.stdout || "manifest generation failed").trim()
    if (/all eligible (?:github|curated\/pinned) repositories|no eligible repositories|returned no eligible/i.test(detail)) {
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

async function prepareRound({ state, config, env, deps, now, shouldStop }) {
  const ready = readyAccounts(state)
  if (!ready.length) return { kind: "waiting" }
  if (state.gates.source && gateRetryMs(state.gates.source) > now()) return { kind: "waiting" }
  const totalConcurrency = Math.min(config.maxConcurrency, ready.reduce((sum, account) => sum + (Number(account.maxConcurrency) || 1), 0))
  // Cold-start TTFA optimization: when auto-sizing a GitHub search round with background prefetching
  // enabled and an empty queue, prepare 1x concurrency for the first wave so agents launch twice as fast
  // while the streaming scheduler opens the next wave in parallel.
  const coldStartSingleWave = config.tasksPerRound === 0
    && isDynamicRepoSource(config.source)
    && config.prefetchNextRound !== false
    && state.queue.length === 0
  const desired = config.tasksPerRound > 0
    ? config.tasksPerRound
    : Math.max(1, coldStartSingleWave ? totalConcurrency : 2 * totalConcurrency)
  if (isDynamicRepoSource(config.source) && state.queue.length < desired) {
    await refillQueueFromSource({
      state,
      config,
      env,
      deps,
      limit: Math.max(1, desired - state.queue.length),
      now,
    })
    if (shouldStop() || state.gates.source) return { kind: "waiting" }
  }
  const selected = consumeQueueTasks(state, config, ready, desired, now)
  if (!selected.length) {
    if (state.queue.length) return { kind: "waiting" }
    if (isDynamicRepoSource(config.source) && !state.source.exhausted) {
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
    sequence: roundSequence,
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
  writeRoundArtifacts(state, round, readAccountStates(round), roundSummary(round, {}))
  addEvent(state, "round_started", now, { roundId, tasks: round.manifestTaskCount })
  return { kind: "round", round }
}

function buildAccountInvocation({
  state,
  round,
  slot,
  retryFailed,
  retryUnresolved,
  env,
  onSpawn,
}) {
  const config = configForRound(state.config, round)
  const { accountId, currentTaskId: taskId } = slot
  const account = state.accounts[accountId]
  const entry = ensureRoundAccount(state, round, accountId)
  const recovery = Boolean(round.isRecoveryRound)
  // task-runner holds its state lock until settlement. Each slot needs its own writer.
  const slotDir = join(dirname(entry.statePath), "slots", recovery ? `recovery-${slot.slotId}` : String(slot.slotId))
  // Each runner prepares its own sandbox config. Retries must find the same session.
  const isolatedCodexHome = recovery
    ? entry.isolatedCodexHome
    : join(entry.isolatedCodexHome, "r" + round.sequence, String(slot.slotId))
  const statePath = recovery ? entry.statePath : join(slotDir, "state.json")
  const reportPath = join(slotDir, "report.md")
  const manifestPath = recovery ? entry.manifestPath : join(slotDir, "tasks.json")
  const task = round.tasks.find((item) => item.id === taskId)
  if (!recovery) writeJsonAtomic(manifestPath, generatedManifest([task], config))
  const args = [
    TASK_RUNNER_PATH,
    "--apply",
    "--tasks", manifestPath,
    "--state", statePath,
    "--report", reportPath,
    "--repo-ledger", config.repoLedgerFile,
    ...(config.repoCatalogFile ? ["--repo-catalog", config.repoCatalogFile] : []),
    ...(config.repoDenylistFile ? ["--repo-denylist", config.repoDenylistFile] : []),
    "--isolation", config.isolation,
    "--codex-home", isolatedCodexHome,
    "--concurrency", "1",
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
  if (config.tier && config.tier !== "standard") args.push("--tier", config.tier)
  const maxSelfCorrections = task.maxSelfCorrections ?? config.maxSelfCorrections
  if (Number.isSafeInteger(maxSelfCorrections)) {
    args.push("--max-self-corrections", String(maxSelfCorrections))
  }
  if (config.verifySession) args.push("--verify-session")
  else args.push("--no-verify-session")
  if (config.commitChanges || config.submitPr) args.push("--commit-changes")
  if (config.submitPr) {
    args.push("--submit-pr", "--max-prs", String(config.maxPrs ?? DEFAULT_MAX_PRS_PER_RUN))
    if (!config.prDraft) args.push("--pr-ready")
    if (config.runPrePrChecks) args.push("--run-pre-pr-checks")
  }
  if (config.issueLedgerFile) args.push("--issue-ledger", config.issueLedgerFile)
  if (config.qualityMode !== "lenient" && account.profile) args.push("--browser-profile", account.profile)
  if (config.qualityMode !== "lenient" && account.authTokenFile) args.push("--auth-token-file", account.authTokenFile)
  if (account.apiKeyFile) {
    args.push(
      "--api-key-file", account.apiKeyFile,
      "--runtime-state-dir", join(dirname(entry.isolatedCodexHome), "runtime-state"),
      "--key", account.id,
    )
  } else if (account.gatewayKeyFile) {
    args.push("--gateway-api-key-file", account.gatewayKeyFile)
  }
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
  if (recovery) args.push("--only", taskId)
  if (config.sandbox) args.push("--sandbox", config.sandbox)
  return {
    accountId,
    account,
    roundId: round.roundId,
    taskIds: [taskId],
    retryFailed,
    retryUnresolved,
    manifestPath,
    statePath,
    reportPath,
    logPath: join(slotDir, "task-runner.log"),
    isolatedCodexHome,
    expectedAccountSource: entry.expectedAccountSource,
    stopFile: round.stopFile,
    args,
    env: { ...accountEnvironment(config, env), PIRTEN_ACCOUNT_SUSPENSION_FILE: suspensionFile(state.campaignDir, accountId) },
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

function startStopWatcher({ state, env, deps, lock, onStop }) {
  let request = null
  const check = () => {
    if (request) return request
    request = readStopRequest(state.campaignDir, env)
    if (!request && (lock?.signal.aborted || deps.shouldStop?.())) {
      request = { reason: lock?.signal.reason?.message || "stop requested by coordinator", requestedAt: null }
    }
    if (request) {
      for (const round of activeRounds(state)) writeRoundStopFile(round, request)
      onStop()
    }
    return request
  }
  const timer = setInterval(check, state.config.stopPollMs)
  return { check, stop: () => clearInterval(timer) }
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
    slot.status = "retry_wait"
    slot.retry = { kind: "worker", nextAt: account.gate.retryAt }
    if (config.maxWorkerCrashes > 0 && slot.retries.worker >= config.maxWorkerCrashes) {
      round.failurePause = true
      round.failurePauseKind = "worker_crash_limit"
      round.failurePauseReason = `worker crash limit reached for task ${slot.currentTaskId}`
      continue
    }
    needsRetry = true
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

function startWorker({ state, round, slot, env, deps, now, lock, retryFailed = false, retryUnresolved = false }) {
  const { accountId, currentTaskId: taskId } = slot
  const key = round.inFlight[accountId] ? accountId + ":" + slot.slotId : accountId
  const invocation = buildAccountInvocation({
    state, round, slot, env, retryFailed, retryUnresolved,
    onSpawn(pid) {
      info.pid = pid
      try {
        assertLockHeld(lock)
        saveCampaignState(state.campaignDir, state, { now })
      } catch (error) {
        // The process is already live. Keep it in the pool until it exits.
        addEvent(state, "worker_pid_save_failed", now, { accountId, taskId, pid, message: sanitizeLogMessage(error) })
      }
    },
  })
  const info = {
    accountId, taskIds: [taskId], statePath: invocation.statePath,
    startedAt: nowIso(now), pid: null,
  }
  round.inFlight[key] = info
  slot.status = "running"
  slot.resumeProbe = Boolean(state.accounts[accountId].resumeLimited)
  if (slot.retry?.cause === "session_recovery" || slot.retry?.cause === "prior_round_recovery") {
    markSessionRecoveryDispatched({ state, round, slot, now })
  }
  slot.retry = null
  saveCampaignState(state.campaignDir, state, { now })
  const run = async () => {
    try {
      return await (deps.spawnTaskRunner || spawnTaskRunnerProcess)(invocation)
    } catch (error) {
      return { exitCode: -1, error: sanitizeLogMessage(error) }
    }
  }
  return { info, promise: run() }
}

function finishWorker({ state, round, key, info, result, stopping, now }) {
  const { accountId = key, taskIds } = info
  const entry = round.accounts[accountId]
  const accountState = readJsonIfExists(entry.statePath) || { version: 1, tasks: {} }
  const workerState = readJsonIfExists(info.statePath || entry.statePath)
  const incomplete = []
  for (const id of taskIds) {
    const record = workerState?.tasks?.[id]
    const previous = accountState.tasks[id]
    if (record) accountState.tasks[id] = record
    const stale = result?.exitCode !== 0 && result && previous && previous.attempts === record?.attempts
    if (!record || !["done", "failed"].includes(record.status) || stale) incomplete.push(id)
  }
  writeJsonAtomic(entry.statePath, accountState)
  delete round.inFlight[key]
  if (!stopping && incomplete.length && !workerState?.suspensionRetryAt) {
    markWorkerCrash({
      state, round, accountId, taskIds: incomplete, now,
      reason: result?.error || (result
        ? `task-runner exited ${result.exitCode} without persisting task state`
        : "orchestrator recovered an interrupted task-runner"),
    })
  }
}

function effectivePauseThreshold(round, config) {
  const base = Number(config?.pauseAfterFailures) || 0
  if (base <= 0) return 0
  if (config?.pauseAfterFailuresExplicit) return base
  const total = Math.max(1, Number(round?.initialManifestTaskCount || round?.slots?.length || 1))
  return Math.max(base, Math.ceil(total * 0.25))
}

function isPreCodexBaselineFailure(record) {
  if (!record || record.sessionId) return false
  return (Number.isInteger(record.baselineExitCode) && record.baselineExitCode !== 0)
    || record.preflightSkipped === true
    || /verifyCmd baseline failed/i.test(String(record.error || ""))
}

function updateFailureState(round, slot, record, now) {
  const recordKey = `${slot.accountId}:${slot.currentTaskId}:${record?.attempts || 0}:${record?.finishedAt || ""}`
  if (round.failuresRecorded[recordKey]) return
  round.failuresRecorded[recordKey] = true
  const entry = {
    slotId: slot.slotId,
    taskId: slot.currentTaskId,
    accountId: slot.accountId,
    error: record?.error || "task failed",
    at: new Date(now()).toISOString(),
  }
  if (isPreCodexBaselineFailure(record)) {
    round.baselineFailures ||= []
    round.baselineFailures.push(entry)
  } else {
    round.conclusiveFailures.push(entry)
  }
  slot.history.push({
    taskId: slot.currentTaskId,
    accountId: slot.accountId,
    status: "failed",
    attempts: record?.attempts || 1,
    error: record?.error || "task failed",
    finishedAt: record?.finishedAt || null,
  })
}

async function takeReplacementTask({ state, config, env, deps, ready, now, shouldStop }) {
  const selected = consumeQueueTasks(state, config, ready, 1, now)
  if (selected.length) return selected[0]
  if (isDynamicRepoSource(config.source) && !state.source.exhausted) {
    await refillQueueFromSource({ state, config, env, deps, limit: 1, now })
    if (shouldStop()) return { stopped: true }
    if (state.gates.source) return { error: state.gates.source.message }
    const retried = consumeQueueTasks(state, config, ready, 1, now)
    if (retried.length) return retried[0]
  }
  return null
}

function recordDeniedRepositoryFromFailure({ state, round, slot, record, config, now }) {
  const denyMatch = classifyRepoDenyReason(record?.error || "", {
    reasonCode: record?.remoteQuality?.record?.reasonCode || "",
  })
  if (!denyMatch) return null
  const failedTask = (round.tasks || []).find((task) => task.id === slot.currentTaskId)
  const repoKey = failedTask?.repoKey || (failedTask ? taskRepoKey(failedTask) : "")
  if (!repoKey) return null
  if (config.repoDenylistFile) {
    try {
      recordDeniedRepo(config.repoDenylistFile, {
        repoKey,
        repoUrl: failedTask?.repoUrl || "",
        category: denyMatch.category,
        reason: denyMatch.reason,
        source: "runtime",
        taskId: slot.currentTaskId,
        accountId: slot.accountId,
        now,
      })
    } catch {}
  }
  const before = state.queue.length
  state.queue = state.queue.filter((task) => taskRepoKey(task) !== repoKey)
  const purged = before - state.queue.length
  addEvent(state, "repo_denied", now, {
    repoKey,
    category: denyMatch.category,
    taskId: slot.currentTaskId,
    accountId: slot.accountId,
    purgedQueuedTasks: purged,
  })
  return { repoKey, ...denyMatch, purgedQueuedTasks: purged }
}

function slotTerminalFailed(slot, reason) {
  slot.status = "failed"
  slot.failureReason = reason
  slot.retry = null
}

async function applyReplacement({ state, round, config, env, deps, ready, slot, record, now, shouldStop }) {
  const failureReason = record?.error || "task failed"
  const pauseLimit = effectivePauseThreshold(round, config)
  if (pauseLimit > 0 && round.conclusiveFailures.length >= pauseLimit) {
    slotTerminalFailed(slot, `failure pause threshold reached: ${failureReason}`)
    return { terminal: true, pause: true }
  }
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
  const candidate = await takeReplacementTask({ state, config, env, deps, ready, now, shouldStop })
  if (candidate?.stopped) return candidate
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

function recoverMissingSessionIdsFromDisk(round, accountStates, { env = process.env } = {}) {
  let recoveredCount = 0
  for (const [accountId, entry] of Object.entries(round.accounts || {})) {
    if (!entry?.isolatedCodexHome || !entry?.statePath) continue
    const accState = accountStates[accountId] || { version: 1, tasks: {} }
    accState.tasks ||= {}
    const knownIds = new Set(
      Object.values(accState.tasks)
        .map((item) => item?.sessionId)
        .filter(Boolean),
    )
    let dirty = false
    for (const slot of round.slots || []) {
      if (slot.accountId !== accountId || slot.status === "done" || slot.status === "failed") continue
      const taskId = slot.currentTaskId
      const task = (round.tasks || []).find((t) => t.id === taskId)
      if (!task?.cwd) continue
      const rec = accState.tasks[taskId]
      if (rec?.sessionId) continue
      if (rec && rec.status !== "running" && rec.status !== "failed") continue
      const startedAfterMs = Date.parse(rec?.startedAt || round.startedAt || "") || 0
      const found = findLatestAgentSessionForCwd({
        codexHome: entry.isolatedCodexHome,
        cwd: task.cwd,
        startedAfterMs,
        excludeIds: knownIds,
      })
      if (!found?.sessionId) continue
      knownIds.add(found.sessionId)
      accState.tasks[taskId] = {
        ...(rec || {
          id: taskId,
          cwd: task.cwd,
          model: task.model,
          status: "running",
          attempts: 1,
          startedAt: round.startedAt,
        }),
        sessionId: found.sessionId,
        sessionClient: found.client || "codex",
        ...(found.file ? { sessionFile: found.file } : {}),
        sessionRecoveredFromDisk: true,
      }
      accountStates[accountId] = accState
      dirty = true
      recoveredCount++
    }
    if (dirty) {
      writeJsonAtomic(entry.statePath, accState)
    }
  }
  return recoveredCount
}

function collectRecoverableSessionsFromPriorRounds({ state, config, ready }) {
  const maxRec = Math.max(0, Number(config.maxSessionRecoveries) || 0)
  if (maxRec <= 0) return []
  const readyIds = new Set(ready.map((acc) => acc.id))
  const seenSessions = new Set()
  const candidates = []
  const priorRounds = [...(state.rounds || [])].reverse()
  for (const prevRound of priorRounds) {
    const roundMode = prevRound.qualityMode || config.qualityMode
    const accountStates = readAccountStates(prevRound)
    recoverMissingSessionIdsFromDisk(prevRound, accountStates)
    for (const slot of prevRound.slots || []) {
      const accountId = slot.accountId
      if (!readyIds.has(accountId)) continue
      const taskId = slot.currentTaskId
      const task = (prevRound.tasks || []).find((item) => item.id === taskId)
      if (!task?.cwd || !existsSync(task.cwd)) continue
      const entry = prevRound.accounts?.[accountId]
      const record = accountStates[accountId]?.tasks?.[taskId]
      if (!record || !record.sessionId) continue
      if (record.status === "done" && qualityGatePassed(record, roundMode)) continue
      if (!isRecoverableLowQualityRecord(record, { qualityMode: roundMode })) continue
      const sessionKey = `${record.sessionClient || "codex"}:${record.sessionId}`
      if (seenSessions.has(sessionKey)) continue
      const tracked = state.recoveredSessions?.[sessionKey]
      if (tracked?.status === "done" || (tracked?.attempts || 0) >= maxRec) continue
      seenSessions.add(sessionKey)
      candidates.push({
        sessionKey,
        sessionId: record.sessionId,
        sessionClient: record.sessionClient || "codex",
        sourceRoundId: prevRound.roundId,
        accountId,
        task,
        record,
        sourceAccountEntry: entry,
      })
    }
  }
  return candidates
}

function prepareRecoveryRound({ state, config, now }) {
  const ready = readyAccounts(state)
  if (!ready.length) return null
  const candidates = collectRecoverableSessionsFromPriorRounds({ state, config, ready })
  if (!candidates.length) return null
  const nowMs = now()
  const recoverySeq = (state.recoveryRounds?.length || 0) + 1
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
  const roundId = `recovery-${stamp}-r${recoverySeq}`
  const roundDir = join(state.campaignDir, roundId)
  mkdirSync(join(roundDir, "accounts"), { recursive: true })
  const totalConcurrency = ready.reduce((sum, account) => sum + (Number(account.maxConcurrency) || 1), 0)
  const taskOwners = {}
  const slots = []
  const tasks = []
  const accounts = {}
  state.recoveredSessions ||= {}
  for (const cand of candidates) {
    const { accountId, task, record, sourceAccountEntry, sessionKey } = cand
    const prevTracked = state.recoveredSessions[sessionKey] || { attempts: 0 }
    state.recoveredSessions[sessionKey] = {
      ...prevTracked,
      status: "queued",
      taskId: task.id,
      accountId,
      client: cand.sessionClient,
    }
    taskOwners[task.id] = accountId
    tasks.push({ ...task })
    const isUnresolved = record.status === "done"
    slots.push({
      slotId: slots.length + 1,
      initialTaskId: task.id,
      currentTaskId: task.id,
      accountId,
      status: "retry_wait",
      replacements: 0,
      history: [],
      retries: { unresolved: 0, remote: 0, account: 0, worker: 0, recovery: 0 },
      retry: isUnresolved
        ? { kind: "unresolved", cause: "prior_round_recovery", nextAt: new Date(nowMs).toISOString() }
        : { kind: "failed", cause: "prior_round_recovery", nextAt: new Date(nowMs).toISOString() },
      failureReason: record.error || "prior session incomplete or below quality threshold",
      recoverySessionKey: sessionKey,
      recoverySessionId: record.sessionId,
      recoverySessionClient: cand.sessionClient,
      recoveryReason: record.error || "prior session incomplete or below quality threshold",
    })
    if (!accounts[accountId]) {
      const account = state.accounts[accountId]
      const shard = accountShardId(account)
      const accDir = join(roundDir, "accounts", shard)
      mkdirSync(accDir, { recursive: true })
      const sharedRoot = join(state.campaignDir, "accounts", shard)
      const isolatedCodexHome = sourceAccountEntry?.isolatedCodexHome || join(sharedRoot, "isolated-codex-home")
      mkdirSync(isolatedCodexHome, { recursive: true })
      accounts[accountId] = {
        accountId,
        profile: account.profile || "",
        authTokenFile: account.authTokenFile || "",
        gatewayKeyFile: account.gatewayKeyFile || "",
        apiKeyFile: account.apiKeyFile || "",
        expectedAccountSource: sourceAccountEntry?.expectedAccountSource || account.probe?.accountSource || "",
        concurrency: Math.max(1, Number(account.maxConcurrency) || 1),
        manifestPath: join(accDir, "tasks.json"),
        // Point directly at the original round's statePath so task-runner resumes the exact sessionId & stage.
        statePath: sourceAccountEntry?.statePath || join(accDir, "state.json"),
        reportPath: join(accDir, "report.md"),
        logPath: join(accDir, "runner.log"),
        isolatedCodexHome,
      }
    }
  }
  const round = {
    version: 1,
    roundId,
    isRecoveryRound: true,
    qualityMode: config.qualityMode,
    dir: roundDir,
    startedAt: new Date(nowMs).toISOString(),
    status: "running",
    concurrency: totalConcurrency,
    concurrencySource: "session-recovery-priority",
    initialManifestTaskCount: tasks.length,
    manifestTaskCount: tasks.length,
    slots,
    tasks,
    taskOwners,
    accounts,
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
  writeRoundManifests(state, round)
  writeRoundArtifacts(state, round, readAccountStates(round), roundSummary(round, {}))
  addEvent(state, "recovery_round_started", now, {
    roundId,
    sessions: candidates.map((c) => ({ taskId: c.task.id, sessionId: c.sessionId, client: c.sessionClient })),
  })
  return round
}

function recordConfirmedRepairs(state, items, now, summary = {}) {
  const byClient = {}
  for (const { client } of items) byClient[client] = (byClient[client] || 0) + 1
  state.summary ||= emptySummary()
  state.summary.sessionsRecovered = (state.summary.sessionsRecovered || 0) + items.length
  addEvent(state, "prior_client_sessions_repaired", now, { ...summary, totalRepaired: items.length, byClient })
}

async function runPriorClientSessionRepair({ state, config, env, deps, now, shouldStop }) {
  if (!config.repairPriorSessions || state._priorClientRepairDone) return null
  if (config.qualityMode === "lenient") {
    state._priorClientRepairDone = true
    return null
  }
  const ready = readyAccounts(state)
  if (!ready.length) return null
  state._priorClientRepairDone = true
  const accountProfiles = Object.fromEntries(Object.values(state.accounts).map(account => [account.id, account.profile]))
  const repairRunner = deps.runQualityRepair || (async ({ argv, env: repairEnv }) => {
    const res = await runQualityRepairCli(argv, { stdout() {} }, { env: repairEnv, accountProfiles })
    return { exitCode: res.exitCode, report: res.summary }
  })
  const confirmed = []
  const errors = []
  for (const account of ready) {
    if (shouldStop()) break
    const argv = [
      "--apply",
      "--json",
      "--client", config.repairClients || "resumable",
      "--model", config.model,
      "--effort", config.effort,
      "--key", account.id,
    ]
    if (account.authTokenFile) argv.push("--auth-token-file", account.authTokenFile)
    if (account.apiKeyFile) {
      argv.push("--api-key-file", account.apiKeyFile)
      if (account.isolatedCodexHome) {
        argv.push("--runtime-state-dir", join(dirname(account.isolatedCodexHome), "runtime-state"))
      }
    }
    if (config.pluginOptionsFile) argv.push("--plugin-options-file", config.pluginOptionsFile)
    if (config.browserCreds) argv.push("--browser-creds")
    else argv.push("--no-browser-creds")
    let gate
    try {
      const outcome = await repairRunner({ account, argv, config, env: accountEnvironment(config, env) })
      const items = Array.isArray(outcome?.report?.results) ? outcome.report.results : []
      confirmed.push(...items.filter(item => item.status === "confirmed"))
      const blocked = items.find(item => item.accountGate || isAccountSuspensionMessage(item.reason))
      if (blocked) {
        const message = sanitizeLogMessage(blocked.reason || blocked.accountGate)
        gate = { kind: blocked.accountGate || "account_suspension", message, retryAt: blocked.retryAt || parseSuspensionRetryAt(message, now()) }
      }
      if (outcome.exitCode) errors.push(`${account.id}: repair failed or needs review`)
    } catch (error) {
      const message = sanitizeLogMessage(error)
      errors.push(`${account.id}: ${message}`)
      const failure = accountProbeError(message, now()).gate
      if (failure.kind !== "account_probe") gate = failure
    }
    if (gate) {
      account.gate = makeGate(gate.kind, gate.message, { ...gate, nowMs: now(), config })
      account.maxConcurrency = 0
    }
  }
  if (confirmed.length) recordConfirmedRepairs(state, confirmed, now, { accountsChecked: ready.length, errors })
  else if (errors.length) addEvent(state, "prior_client_repair_warn", now, { errors })
}

function markSlotDone(slot, record) {
  slot.status = "done"
  slot.retry = null
  slot.history.push({
    taskId: slot.currentTaskId,
    accountId: slot.accountId,
    status: "done",
    attempts: record.attempts || 1,
    finishedAt: record.finishedAt || null,
  })
}

function markSessionRecoveryDispatched({ state, round, slot, now }) {
  const attempt = (slot.retries.recovery || 0) + 1
  slot.retries.recovery = attempt
  if (slot.recoverySessionKey) {
    const prior = state.recoveredSessions?.[slot.recoverySessionKey] || {}
    state.recoveredSessions ||= {}
    state.recoveredSessions[slot.recoverySessionKey] = {
      ...prior,
      attempts: (prior.attempts || 0) + 1,
      lastAt: nowIso(now),
      status: "recovering",
      taskId: slot.currentTaskId,
      accountId: slot.accountId,
      client: slot.recoverySessionClient || prior.client || "codex",
    }
  }
  addEvent(state, "session_recovery_scheduled", now, {
    roundId: round.roundId,
    accountId: slot.accountId,
    taskId: slot.currentTaskId,
    sessionId: slot.recoverySessionId || null,
    client: slot.recoverySessionClient || "codex",
    attempt,
    reason: String(slot.recoveryReason || "low_quality").slice(0, 200),
  })
}

function collectRoundWork({ state, round, config, env = process.env, now, jobs, replacementNeeds }) {
  const nowMs = now()
  const accountStates = readAccountStates(round)
  round.qualityMode ||= round.qualityMode || config.qualityMode
  const diskRecovered = recoverMissingSessionIdsFromDisk(round, accountStates, { env })
  if (diskRecovered > 0) {
    addEvent(state, "sessions_recovered_from_disk", now, { roundId: round.roundId, count: diskRecovered })
  }
  const running = new Set(Object.values(round.inFlight).flatMap((worker) => worker.taskIds))
  for (const slot of round.slots) {
    if (slot.status === "done" || slot.status === "failed" || running.has(slot.currentTaskId)) continue
    const account = state.accounts[slot.accountId]
    const entry = round.accounts[slot.accountId]
    const record = accountStates[slot.accountId]?.tasks?.[slot.currentTaskId]
    if (config.qualityMode !== "lenient" && isAccountMismatch(record, entry.expectedAccountSource)) {
      if (slot.retry?.kind === "unresolved") {
        if (account.gate) {
          slot.status = "retry_wait"
          slot.retry.nextAt = account.gate.retryAt
          continue
        }
        if (parseRetryAt(slot.retry.nextAt, 0) > nowMs) {
          slot.status = "retry_wait"
          continue
        }
        jobs.push({ round, slot, retryUnresolved: true })
        continue
      }

      const existingGate = account.gate?.kind === "account_mismatch" ? account.gate : null
      const attempts = (existingGate?.attempts || 0) + 1
      const message = accountMismatchMessage(record, entry.expectedAccountSource)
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
      replacementNeeds.push({ round, slot, record: record || { error: slot.failureReason || "previous task failed" } })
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
        jobs.push({ round, slot })
        continue
      }
      slot.retry = null
    }
    if (!record) {
      slot.status = "pending"
      const task = round.tasks.find((item) => item.id === slot.currentTaskId)
      if (account.gate && (task.accountId || slot.started)) {
        slot.status = "retry_wait"
        slot.retry = { kind: "account", nextAt: account.gate.retryAt }
      } else {
        jobs.push({ round, slot, movable: !task.accountId && !slot.started })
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
          jobs.push({ round, slot, retryUnresolved: true })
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
          continue
        }
        slot.retries.unresolved = (slot.retries.unresolved || 0) + 1
        slot.retry = {
          kind: "unresolved",
          nextAt: new Date(nowMs + computeBackoff(config, slot.retries.unresolved)).toISOString(),
        }
        slot.status = "retry_wait"
        if (parseRetryAt(slot.retry.nextAt, 0) <= nowMs) jobs.push({ round, slot, retryUnresolved: true })
        continue
      }
      if (state.gates.remote_quality?.taskId === slot.currentTaskId) delete state.gates.remote_quality
      if (slot.resumeProbe && !account.gate) {
        account.resumeLimited = false
        rebalanceAccountConcurrency(state, config)
      }
      markSlotDone(slot, record)
      continue
    }
    if (record.status === "failed") {
      const classification = failureClassification(record, config, nowMs)
      if (slot.retry?.kind === "failed") {
        if (account.gate || parseRetryAt(slot.retry.nextAt, 0) > nowMs) {
          slot.status = "retry_wait"
          if (account.gate) slot.retry.nextAt = account.gate.retryAt
          continue
        }
        jobs.push({ round, slot, retryFailed: true })
        continue
      }
      if (classification.kind === "account_auth" || classification.kind === "account_rate_limit" || classification.kind === "account_suspension") {
        const longerPause = classification.kind === "account_suspension" &&
          (account.gate?.kind !== "account_suspension" || Date.parse(classification.retryAt) > gateRetryMs(account.gate))
        if (!account.gate || longerPause) {
          const attempts = (slot.retries.account || 0) + 1
          account.gate = makeGate(classification.kind, record.error || "account gate", {
            nowMs,
            config,
            attempts,
            retryAt: classification.retryAt || null,
            requiresHuman: classification.kind === "account_auth",
          })
          account.maxConcurrency = 0
          slot.retries.account = attempts
          rebalanceAccountConcurrency(state, config)
        }
        slot.status = "retry_wait"
        slot.retry = { kind: "failed", cause: classification.kind, nextAt: account.gate.retryAt }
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
        continue
      }
      if (config.qualityMode !== "lenient" && classification.kind === "account_mismatch") {
        const attempts = (slot.retries.unresolved || 0) + 1
        const message = accountMismatchMessage(record, entry.expectedAccountSource)
        account.gate = makeGate("account_mismatch", message, {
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
        continue
      }
      const recoverableLowQuality = isRecoverableLowQualityRecord(record, { qualityMode: config.qualityMode })
      const recoveryAttempts = slot.retries.recovery || 0
      const taskForSlot = (round.tasks || []).find((item) => item.id === slot.currentTaskId)
      if (recoverableLowQuality && recoveryAttempts < (config.maxSessionRecoveries ?? 2) &&
          taskForSlot?.cwd && existsSync(taskForSlot.cwd)) {
        slot.recoverySessionId = record.sessionId || null
        slot.recoverySessionClient = record.sessionClient || "codex"
        slot.recoveryReason = record.error || record.remoteQuality?.record?.reasonCode || record.quality?.status || "low_quality"
        slot.retry = { kind: "failed", cause: "session_recovery", nextAt: new Date(nowMs).toISOString() }
        if (account.gate) {
          slot.retry.nextAt = account.gate.retryAt
          slot.status = "retry_wait"
        } else {
          jobs.push({ round, slot, retryFailed: true })
        }
        continue
      }
      replacementNeeds.push({ round, slot, record })
    }
  }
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
  const retry = activeRounds(state).flatMap((round) => round.slots).find((slot) => slot.retry)
  if (retry?.retry) parts.push(`slot:${retry.slotId}=${retry.retry.kind}`)
  return parts.join("; ")
}

async function finalizeRound({ state, round, config, now, env }) {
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
    runAutomaticCleanup(state, config, now, env)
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
  if (round.isRecoveryRound) {
    state.recoveryRounds ||= []
    state.recoveredSessions ||= {}
    let recoveredDone = 0
    for (const slot of round.slots || []) {
      const key = slot.recoverySessionKey
      if (!key) continue
      const entry = state.recoveredSessions[key] || { attempts: 1 }
      if (slot.status === "done") {
        entry.status = "done"
        recoveredDone++
      } else {
        entry.status = "failed"
      }
      entry.finishedAt = new Date(now()).toISOString()
      state.recoveredSessions[key] = entry
    }
    state.recoveryRounds.push({
      roundId: round.roundId,
      startedAt: round.startedAt,
      finishedAt: round.finishedAt,
      status: round.status,
      recoveredDone,
      total: (round.slots || []).length,
      summary,
    })
    state.summary.sessionsRecovered = (state.summary.sessionsRecovered || 0) + recoveredDone
    const remaining = activeRounds(state).filter((item) => item !== round)
    state.activeRound = remaining.shift() || null
    state.overlappingRounds = remaining
    runAutomaticCleanup(state, config, now, env)
    addEvent(state, "recovery_round_finished", now, { roundId: round.roundId, status: round.status, recoveredDone })
    state.status = "running"
    state.statusReason = ""
    return { kind: "completed" }
  }
  state.rounds.push({
    sequence: round.sequence,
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
  state.rounds.sort((a, b) => a.sequence - b.sequence)
  state.summary.roundsCompleted = state.rounds.length
  state.summary.tasksDone += summary.activeDone
  state.summary.tasksFailed += summary.activeFailed
  state.summary.selfCorrections = (state.summary.selfCorrections || 0) + (summary.selfCorrectionCount || 0)
  state.summary.sTierClosedLoops = (state.summary.sTierClosedLoops || 0) + (summary.sTierClosedLoopCount || 0)
  state.rollingOutcomes ||= []
  const settledAt = new Date(now()).toISOString()
  for (const slot of round.slots || []) {
    if (slot.status !== "done" && slot.status !== "failed") continue
    const record = accountStates[slot.accountId]?.tasks?.[slot.currentTaskId]
    if (record?.pr?.status === "pr_created") {
      state.summary.prsSubmitted = (state.summary.prsSubmitted || 0) + 1
    } else if (record?.pr?.status === "local_draft" || record?.pr?.draftFile) {
      state.summary.prDraftsCreated = (state.summary.prDraftsCreated || 0) + 1
    }
    const passed = slot.status === "done" && qualityGatePassed(record, round.qualityMode || config.qualityMode)
    const sTierClosedLoop = record?.quality?.engineeringDepth === "s_tier"
      || Boolean(record?.quality?.hasClosedLoop && record?.selfCorrections?.length > 0)
    state.rollingOutcomes.push({ pass: passed, sTierClosedLoop, at: settledAt })
  }
  updateRollingMetrics(state, config)
  const remaining = activeRounds(state).filter((item) => item !== round)
  state.activeRound = remaining.shift() || null
  state.overlappingRounds = remaining
  runAutomaticCleanup(state, config, now, env)
  addEvent(state, "round_finished", now, { roundId: round.roundId, status: round.status })
  state.status = "running"
  state.statusReason = ""
  return { kind: "completed" }
}

function finalizeRoundStop({ state, round, stop, now }) {
  const config = configForRound(state.config, round)
  const stopDecision = "stopped_gracefully"
  const accountStates = readAccountStates(round)
  const startedTaskIds = []
  const notStartedTaskIds = []
  for (const slot of round.slots) {
    const record = accountStates[slot.accountId]?.tasks?.[slot.currentTaskId]
    if (slot.status === "done" || slot.status === "failed") {
      if (slot.status === "done" || slot.started || record) startedTaskIds.push(slot.currentTaskId)
      continue
    }
    if (slot.started || record) {
      startedTaskIds.push(slot.currentTaskId)
      const task = round.tasks.find((task) => task.id === slot.currentTaskId)
      if (record?.status === "done" && (config.qualityMode === "lenient" || !isUnresolvedRecord(record, config, task))) {
        markSlotDone(slot, record)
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
  const reason = stop.reason || "stop requested"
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
  addEvent(state, "round_stopped", now, { roundId: round.roundId, ...round.stop })
  return stopSummary
}

function finishStop({ state, config, stop, now, env }) {
  const summaries = activeRounds(state).map((round) => finalizeRoundStop({ state, round, stop, now }))
  const startedTaskIds = summaries.flatMap((summary) => summary.startedTaskIds)
  const notStartedTaskIds = summaries.flatMap((summary) => summary.notStartedTaskIds)
  const counts = {
    startedTaskCount: startedTaskIds.length, notStartedTaskCount: notStartedTaskIds.length,
    startedTaskIds, notStartedTaskIds,
  }
  state.status = "stopped_gracefully"
  state.statusReason = stop.reason || "stop requested"
  state.stopReason = state.statusReason
  state.stopDecision = state.status
  state.stop = { reason: state.stopReason, requestedAt: stop.requestedAt, decision: state.status, ...counts }
  Object.assign(state.summary, counts)
  state.lastRoundSummary = summaries.at(-1) || null
  state.nextWakeAt = null
  runAutomaticCleanup(state, config, now, env)
  saveCampaignState(state.campaignDir, state, { now })
  archiveStopRequest(state.campaignDir, stop, now)
  return { state, outcome: "stopped" }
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
  for (const round of activeRounds(state)) {
    round.failurePause = false
    round.failurePauseKind = ""
    round.failurePauseReason = ""
    round.pauseReason = ""
    round.pausedAt = null
    round.finishedAt = null
    if (String(round.status || "").startsWith("paused_") || round.status === "running") {
      round.status = "running"
    }
    if (Array.isArray(round.conclusiveFailures) && round.conclusiveFailures.length) {
      round.acknowledgedFailures = [
        ...(Array.isArray(round.acknowledgedFailures) ? round.acknowledgedFailures : []),
        ...round.conclusiveFailures,
      ]
      round.conclusiveFailures = []
    }
    const nowIso = new Date(nowMs).toISOString()
    for (const slot of round.slots || []) {
      if (!slot.retry) continue
      slot.retry.nextAt = nowIso
      if (slot.retry.kind === "unresolved") slot.retries.unresolved = 0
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
    const incomingMap = normalized.accounts || normalized.accountProfiles
    if (incomingMap) {
      const incomingAccounts = resolveOrchestratorAccounts(normalized, {
        env,
        loadProfiles: deps.loadProfiles,
        loadPausedKeys: deps.loadPausedKeys,
      })
      const existingAccounts = Object.values(state.accounts || {})
      const existingById = new Map(existingAccounts.map((account) => [account.id, account]))
      const incomingById = new Map(incomingAccounts.map((account) => [account.id, account]))
      const sameIdentity = (a, b) => a && b
        && a.profile === b.profile
        && (a.authTokenFile || "") === (b.authTokenFile || "")
      if (existingAccounts.length !== incomingAccounts.length
          || existingAccounts.some((account) => !sameIdentity(account, incomingById.get(account.id)))
          || incomingAccounts.some((account) => !sameIdentity(existingById.get(account.id), account))) {
        throw new Error("accounts cannot change after campaign state has been created")
      }
      for (const incoming of incomingAccounts) {
        const existing = existingById.get(incoming.id)
        if (existing.gatewayKeyFile && existing.gatewayKeyFile !== incoming.gatewayKeyFile) {
          throw new Error("accounts cannot change after campaign state has been created")
        }
        if (!existing.gatewayKeyFile && incoming.gatewayKeyFile) {
          existing.gatewayKeyFile = incoming.gatewayKeyFile
        } else if (existing.gatewayKeyFile && !incoming.gatewayKeyFile) {
          throw new Error("accounts cannot change after campaign state has been created")
        }
        if (existing.apiKeyFile && existing.apiKeyFile !== incoming.apiKeyFile) {
          throw new Error("accounts cannot change after campaign state has been created")
        }
        if (!existing.apiKeyFile && incoming.apiKeyFile) {
          existing.apiKeyFile = incoming.apiKeyFile
        } else if (existing.apiKeyFile && !incoming.apiKeyFile) {
          throw new Error("accounts cannot change after campaign state has been created")
        }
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
  state.overlappingRounds ||= []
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
      loadPausedKeys: deps.loadPausedKeys,
    })
  }
  validateAccountIsolation({
    config,
    accounts: accounts || state.accounts,
    env,
    readGatewayKeyBinding: deps.readGatewayKeyBinding,
  })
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
    for (const round of activeRounds(state)) {
      if (round.status !== "stopped_gracefully") continue
      round.status = "running"
      round.stop = null
      round.stopReason = ""
      round.stopDecision = ""
      round.finishedAt = null
    }
  }
  state.status = "running"
  state.lastError = null
  saveCampaignState(state.campaignDir, state, { now })
  for (const round of activeRounds(state)) {
    if (!Object.keys(round.inFlight).length) rmSync(round.stopFile, { force: true })
  }
  const workers = new Map()
  let wake
  const watcher = startStopWatcher({ state, env, deps, lock, onStop: () => wake?.() })
  const context = { state, config, env, deps, now, lock, shouldStop: watcher.check }
  const canOpenRound = () => (!config.maxRounds || state.roundSequence < config.maxRounds) &&
    (!config.roundPauseMs || !state.activeRound)
  let dispatched
  const dispatch = (jobs, loads) => {
    let total = Object.values(loads).reduce((sum, count) => sum + count, 0)
    syncAccountSuspensions(state, now())
    const ready = readyAccounts(state)
    const hasCapacity = (account) => (loads[account.id] || 0) < account.maxConcurrency
    while (total < config.maxConcurrency && jobs.length && !watcher.check()) {
      const idle = ready.filter(hasCapacity)
      if (!idle.length) break
      // Keep local work on its owner. Steal only when the owner has no slot.
      let index = jobs.findIndex(({ slot }) => hasCapacity(state.accounts[slot.accountId]))
      if (index < 0) index = jobs.findIndex((job) => job.movable)
      if (index < 0) break
      assertLockHeld(lock)
      const [job] = jobs.splice(index, 1)
      const { round, slot } = job
      if (!hasCapacity(state.accounts[slot.accountId])) {
        slot.accountId = chooseAccountForTask({}, idle, loads).id
        round.taskOwners[slot.currentTaskId] = slot.accountId
        ensureRoundAccount(state, round, slot.accountId)
      }
      const worker = startWorker({ ...context, ...job })
      dispatched = true
      workers.set(worker.info, worker)
      worker.promise.then((result) => {
        worker.result = result
        worker.finished = true
        wake?.()
      })
      loads[slot.accountId] = (loads[slot.accountId] || 0) + 1
      total++
    }
    return total < config.maxConcurrency && ready.some((account) => hasCapacity(account) &&
      (state.queue.some((task) => !task.accountId || task.accountId === account.id) ||
       (isDynamicRepoSource(config.source) && !state.source.exhausted)))
  }
  try {
    for (;;) {
      assertLockHeld(lock)
      const stop = watcher.check()
      dispatched = false
      const loads = {}
      let recoveredLive = false
      for (const round of activeRounds(state)) {
        for (const [key, info] of Object.entries(round.inFlight)) {
          const worker = workers.get(info)
          if (worker ? worker.finished : !isProcessAlive(Number(info.pid))) {
            finishWorker({ ...context, round, key, info, result: worker?.result, stopping: Boolean(stop) })
            workers.delete(info)
          } else {
            if (!worker) recoveredLive = true
            const id = info.accountId || key
            loads[id] = (loads[id] || 0) + info.taskIds.length
          }
        }
      }
      let paused = activeRounds(state).find((round) => round.failurePause)
      if (stop) {
        if (!workers.size && !recoveredLive) return finishStop({ ...context, stop })
        state.status = "stopping"
        state.statusReason = stop.reason
      } else if (!paused) {
        const jobs = []
        const replacementNeeds = []
        const [sandboxReady] = await Promise.all([
          ensureSandboxReady(context),
          refreshAccountGates({ ...context, config: configForRound(context.config, paused) }),
        ])
        assertLockHeld(lock)
        if (watcher.check()) continue
        for (const round of activeRounds(state)) {
          collectRoundWork({ ...context, round, config: configForRound(context.config, round), jobs, replacementNeeds })
        }
        paused = activeRounds(state).find((round) => round.failurePause)
        if (!paused && sandboxReady && !state.gates.sandbox) {
          for (const need of replacementNeeds) {
            if (watcher.check()) break
            const { round, slot, record } = need
            recordDeniedRepositoryFromFailure({
              state,
              round,
              slot,
              record,
              config: configForRound(context.config, round),
              now,
            })
            updateFailureState(round, slot, record, now)
            const result = await applyReplacement({ ...context, ...need, ready: readyAccounts(state) })
            assertLockHeld(lock)
            if (result.pause) {
              round.failurePause = true
              paused = round
              break
            }
            if (result.replaced) {
              const replacement = round.tasks.at(-1)
              jobs.unshift({ round, slot, movable: !replacement.accountId })
            }
          }
        }
        if (watcher.check()) continue
        for (const round of activeRounds(state)) {
          if (round.failurePause || !round.slots.every((slot) => ["done", "failed"].includes(slot.status))) continue
          await finalizeRound({ ...context, round })
          if (config.roundPauseMs > 0 && canOpenRound() && !watcher.check()) {
            saveCampaignState(state.campaignDir, state, { now })
            await waitWhileRunning({
              campaignDir: state.campaignDir, wakeAt: now() + config.roundPauseMs,
              pollMs: config.stopPollMs, env, deps, now, signal: lock?.signal,
            })
            assertLockHeld(lock)
          }
        }
        if (!paused && sandboxReady && !state.gates.sandbox) {
          if (activeRounds(state).length === 0) {
            const recoveryRound = prepareRecoveryRound({ state, config, now })
            if (recoveryRound) {
              state.activeRound = recoveryRound
              collectRoundWork({
                ...context, round: recoveryRound, config: configForRound(context.config, recoveryRound),
                jobs, replacementNeeds,
              })
            } else {
              await runPriorClientSessionRepair(context)
              assertLockHeld(lock)
            }
          }
          while (dispatch(jobs, loads) && canOpenRound() && !watcher.check()) {
            if (activeRounds(state).some((round) => round.isRecoveryRound)) break
            const prepared = await prepareRound(context)
            assertLockHeld(lock)
            if (prepared.kind !== "round") break
            const { round } = prepared
            if (state.activeRound) state.overlappingRounds.push(round)
            else state.activeRound = round
            collectRoundWork({ ...context, round, config: configForRound(context.config, round), jobs, replacementNeeds })
          }
        }
        if (watcher.check()) continue
        if (!state.activeRound && (!canOpenRound() || (!state.queue.length &&
            (config.source.type === "manifest" || state.source.exhausted)))) {
          state.status = state.rounds.length || state.recoveryRounds?.length ? "completed" : "failed"
          state.statusReason = !state.rounds.length && !state.recoveryRounds?.length
            ? "no tasks available for the first round"
            : !canOpenRound() ? "maxRounds reached" : "queue exhausted"
          state.finishedAt = nowIso(now)
          state.nextWakeAt = null
          saveCampaignState(state.campaignDir, state, { now })
          return { state, outcome: state.status }
        }
      }
      if (!stop && paused && !workers.size && !recoveredLive) {
        await finalizeRound({ ...context, round: paused })
        saveCampaignState(state.campaignDir, state, { now })
        return { state, outcome: "paused" }
      }
      const nowMs = now()
      const wakeAt = recoveredLive ? nowMs + 500 : earliestWakeAt(state, config, nowMs, workers.size > 0)
      if (!workers.size) {
        if (!stop) {
          state.status = "waiting_gate"
          state.statusReason = describeGates(state) || "waiting for available tasks"
        }
        state.nextWakeAt = new Date(wakeAt).toISOString()
        saveCampaignState(state.campaignDir, state, { now })
        return { state, outcome: "waiting", wakeAt }
      }
      if (!dispatched) saveCampaignState(state.campaignDir, state, { now })
      if ([...workers.values()].some((worker) => worker.finished)) continue
      let timer
      await new Promise((resolve) => {
        wake = resolve
        if (Number.isFinite(wakeAt)) timer = setTimeout(resolve, Math.max(1, wakeAt - nowMs))
      })
      clearTimeout(timer)
      wake = null
    }
  } finally {
    if (workers.size) await Promise.allSettled([...workers.values()].map((worker) => worker.promise))
    watcher.stop()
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

function findGatewayKeyInDir(dir, accountId) {
  if (!dir) return ""
  const absDir = resolve(dir)
  for (const name of [`${accountId}.key`, `${accountId}.txt`, `gateway-${accountId}.key`, `gateway-${accountId}.txt`, accountId]) {
    const candidate = join(absDir, name)
    if (existsSync(candidate)) return candidate
  }
  return ""
}

function resolveCliWorkerApiKeyFiles(raw) {
  const out = {}
  for (const [workerId, file] of Object.entries(raw || {})) {
    const rawFile = String(file || "").trim()
    if (rawFile) out[workerId] = resolve(rawFile)
  }
  return out
}

function resolveProfileEntryFromMap(requestedId, map) {
  const id = normalizeAccountKeyId(requestedId, "--account")
  if (Object.prototype.hasOwnProperty.call(map, id)) return { id, profile: map[id] }
  const matched = Object.entries(map).filter(([key]) => key.endsWith(id) || id.endsWith(key))
  if (matched.length === 1) return { id: matched[0][0], profile: matched[0][1] }
  if (matched.length > 1) {
    throw new Error(`account "${requestedId}" matched multiple mapped accounts: ${matched.map(([k]) => k).join(", ")}`)
  }
  return { id, profile: "" }
}

export function buildQuickStartConfig(options, {
  env = process.env,
  loadProfiles = loadAccountProfilesOption,
  loadPausedKeys,
} = {}) {
  const campaignDir = resolve(options.campaign || resolveDefaultCampaignDir(options) || "")
  if (!campaignDir) throw new Error("--campaign is required")
  let raw = {}
  let baseDir = process.cwd()
  if (options.config) {
    const configPath = resolve(options.config)
    raw = readJson(configPath)
    baseDir = dirname(configPath)
  }
  const allAccounts = booleanOption(options, "allAccounts")
  const curatedRepos = booleanOption(options, "curatedRepos")
  const githubSearch = booleanOption(options, "githubSearch")
  const quickApiKeyFile = options.apiKeyFile ? resolve(options.apiKeyFile) : ""
  const hasQuickAccount = allAccounts
    || (Array.isArray(options.accounts) && options.accounts.length > 0)
    || Boolean(quickApiKeyFile)
  const hasCuratedCli = curatedRepos || (Array.isArray(options.repos) && options.repos.length > 0) || Boolean(options.reposFile)
  const zeroConfigQuickStart = (hasQuickAccount || hasCuratedCli) && !options.config
  if (options.pluginOptionsFile) raw = { ...raw, pluginOptionsFile: resolve(options.pluginOptionsFile) }
  if (options.tasks) {
    raw = { ...raw, source: { type: "manifest", manifest: resolve(options.tasks) } }
  } else if (githubSearch) {
    const existingSource = isObject(raw.source) && raw.source.type === "github-search" ? raw.source : {}
    const allowVerify = booleanOption(options, "allowGithubVerifyCmd") || (zeroConfigQuickStart && existingSource.allowVerifyCmd === undefined)
    raw = {
      ...raw,
      source: {
        ...existingSource,
        type: "github-search",
        ...(options.keywordPreset ? { keywordPreset: options.keywordPreset } : {}),
        ...(options.keywords?.length ? { keywords: options.keywords } : {}),
        ...(options.language ? { language: options.language } : {}),
        ...(options.sourceLimit !== null && options.sourceLimit !== undefined ? { limit: options.sourceLimit } : {}),
        ...(allowVerify ? { allowVerifyCmd: true } : {}),
      },
    }
  } else if (hasCuratedCli || (hasQuickAccount && !raw.source && !raw.tasks)) {
    const existingSource = isObject(raw.source) && raw.source.type === "curated-pool" ? raw.source : {}
    const allowVerify = booleanOption(options, "allowGithubVerifyCmd") || (zeroConfigQuickStart && existingSource.allowVerifyCmd === undefined)
    const cliRepos = Array.isArray(options.repos) && options.repos.length ? options.repos : null
    const mergedRepos = cliRepos
      ? [...(Array.isArray(existingSource.repos) ? existingSource.repos : []), ...cliRepos]
      : (Array.isArray(existingSource.repos) ? existingSource.repos : [])
    const includeCurated = options.includeCurated !== null && options.includeCurated !== undefined
      ? options.includeCurated
      : (curatedRepos
          ? true
          : (existingSource.includeCurated !== undefined
              ? existingSource.includeCurated
              : (mergedRepos.length === 0 && !options.reposFile && !existingSource.reposFile)))
    raw = {
      ...raw,
      source: {
        ...existingSource,
        type: "curated-pool",
        ...(mergedRepos.length ? { repos: mergedRepos } : {}),
        ...(options.reposFile ? { reposFile: resolve(options.reposFile) } : {}),
        includeCurated,
        ...(booleanOption(options, "reuseRepos") ? { reuseRepos: true } : {}),
        ...(options.language ? { language: options.language } : {}),
        ...(options.sourceLimit !== null && options.sourceLimit !== undefined ? { limit: options.sourceLimit } : {}),
        ...(allowVerify ? { allowVerifyCmd: true } : {}),
      },
    }
  }
  if (options.accountsFile) raw = { ...raw, accountsFile: resolve(options.accountsFile) }
  const qualityModeExplicit = booleanOption(options, "qualityModeExplicit")
  const effectiveQualityMode = qualityModeExplicit
    ? options.qualityMode
    : qualityModeOption(raw.qualityMode, "strict")
  if (hasQuickAccount) {
    const discovered = loadProfiles({
      pluginOptionsFile: raw.pluginOptionsFile || options.pluginOptionsFile || "",
      env,
    }) || {}
    const pausedKeys = resolveEffectivePausedKeys(
      {
        pausedKeys: raw.pausedKeys,
        pluginOptionsFile: raw.pluginOptionsFile || options.pluginOptionsFile || "",
      },
      {
        env,
        loadProfiles,
        loadPausedKeys,
        allowAutoDiscovery: true,
      },
    )
    if (allAccounts) {
      if (quickApiKeyFile) {
        throw new Error("--all-accounts cannot be combined with --api-key-file; pass one --account or use accounts-file apiKeyFile entries")
      }
      const skippedPaused = []
      const entries = Object.entries(discovered)
        .filter(([id]) => {
          if (isAccountKeyPaused(id, pausedKeys)) {
            skippedPaused.push(id)
            return false
          }
          return true
        })
        .map(([id, profile]) => ({
          id,
          profile,
          ...(findGatewayKeyInDir(options.gatewayKeysDir, id)
            ? { gatewayKeyFile: findGatewayKeyInDir(options.gatewayKeysDir, id) }
            : {}),
        }))
      if (!entries.length && skippedPaused.length && !options.accountsFile && !raw.accounts && !raw.accountProfiles) {
        throw new Error(
          `all mapped accounts are paused in pausedKeys (${skippedPaused.join(", ")}); unpause at least one key before running`,
        )
      }
      if (!entries.length && !options.accountsFile && !raw.accounts && !raw.accountProfiles) {
        throw new Error(
          'no mapped accounts found for --all-accounts; run "node scripts/pirten-quality.mjs --map-accounts" or pass --accounts-file',
        )
      }
      if (entries.length) {
        raw = { ...raw, accounts: entries }
        delete raw.accountProfiles
      }
    } else {
      if (quickApiKeyFile && options.accounts.length > 1) {
        throw new Error("--api-key-file requires exactly one --account")
      }
      if (quickApiKeyFile && options.gatewayKeyFile) {
        throw new Error("--api-key-file and --gateway-key-file cannot be combined")
      }
      const requestedAccounts = options.accounts.length
        ? options.accounts
        : (quickApiKeyFile
            ? [resolvePirtenApiKeyBinding({ apiKeyFile: quickApiKeyFile, env }).binding.accountId]
            : [])
      const single = requestedAccounts.length === 1
      const entries = requestedAccounts.map((rawId) => {
        const resolved = quickApiKeyFile
          ? { id: normalizeAccountKeyId(rawId, "--account"), profile: options.browserProfile || "" }
          : resolveProfileEntryFromMap(rawId, discovered)
        const pausedMatch = isAccountKeyPaused(resolved.id, pausedKeys)
        if (pausedMatch) {
          throw new Error(
            `account "${resolved.id}" is paused in pausedKeys (${pausedMatch}); unpause it before running`,
          )
        }
        const profile = (single && options.browserProfile) ? options.browserProfile : resolved.profile
        if (effectiveQualityMode !== "lenient" && !profile && !quickApiKeyFile) {
          throw new Error(
            `account "${resolved.id}" has no mapped browser profile; pass --browser-profile <name>, configure accountProfiles, or run "node scripts/pirten-quality.mjs --map-accounts"`,
          )
        }
        const gatewayKeyFile = quickApiKeyFile
          ? ""
          : ((single && options.gatewayKeyFile)
              ? resolve(options.gatewayKeyFile)
              : findGatewayKeyInDir(options.gatewayKeysDir, resolved.id))
        const authTokenFile = (single && options.authTokenFile) ? resolve(options.authTokenFile) : ""
        return {
          id: resolved.id,
          profile,
          ...(authTokenFile ? { authTokenFile } : {}),
          ...(gatewayKeyFile ? { gatewayKeyFile } : {}),
          ...(quickApiKeyFile ? { apiKeyFile: quickApiKeyFile } : {}),
        }
      })
      raw = { ...raw, accounts: entries }
      delete raw.accountProfiles
    }
    if (pausedKeys.length) raw = { ...raw, pausedKeys }
  } else if (options.gatewayKeysDir && isObject(raw.accountProfiles)) {
    raw = {
      ...raw,
      accounts: Object.entries(raw.accountProfiles).map(([id, profile]) => ({
        id,
        profile,
        ...(findGatewayKeyInDir(options.gatewayKeysDir, id)
          ? { gatewayKeyFile: findGatewayKeyInDir(options.gatewayKeysDir, id) }
          : {}),
      })),
    }
    delete raw.accountProfiles
  }
  if (options.isolation) raw = { ...raw, isolation: options.isolation }
  else if (zeroConfigQuickStart && !raw.isolation) raw = { ...raw, isolation: "container" }
  if (booleanOption(options, "autoInstallSandbox")) raw = { ...raw, autoInstallSandbox: true }
  if (options.browserCreds !== null) raw = { ...raw, browserCreds: options.browserCreds }
  if (options.rounds !== null) raw = { ...raw, maxRounds: options.rounds }
  else if (zeroConfigQuickStart && (options.command === "supervise" || options.command === "daemon") && raw.maxRounds === undefined) {
    raw = { ...raw, maxRounds: 0 }
  }
  if (options.tasksPerRound !== null) raw = { ...raw, tasksPerRound: options.tasksPerRound }
  if (options.concurrency !== null && options.concurrency !== undefined) {
    raw = { ...raw, concurrency: options.concurrency }
  } else if (zeroConfigQuickStart && raw.concurrency === undefined) {
    raw = { ...raw, concurrency: 32 }
  }
  if (options.preset) raw = { ...raw, preset: options.preset }
  if (options.model) raw = { ...raw, model: options.model }
  if (options.effort) raw = { ...raw, effort: options.effort }
  if (options.timeoutMs !== null && options.timeoutMs !== undefined) raw = { ...raw, timeoutMs: options.timeoutMs }
  if (options.qualityTimeBudgetMs !== null && options.qualityTimeBudgetMs !== undefined) {
    raw = { ...raw, qualityTimeBudgetMs: options.qualityTimeBudgetMs }
  }
  if (options.maxSelfCorrections !== null && options.maxSelfCorrections !== undefined) {
    raw = { ...raw, maxSelfCorrections: options.maxSelfCorrections }
  }
  if (options.verifySession != null) raw = { ...raw, verifySession: options.verifySession }
  if (options.commitChanges != null) raw = { ...raw, commitChanges: options.commitChanges }
  else if (zeroConfigQuickStart && raw.commitChanges === undefined) raw = { ...raw, commitChanges: true }
  if (options.submitPr != null) raw = { ...raw, submitPr: options.submitPr }
  if (booleanOption(options, "prReady")) raw = { ...raw, prReady: true }
  if (booleanOption(options, "runPrePrChecks")) raw = { ...raw, runPrePrChecks: true }
  if (options.maxPrs !== null && options.maxPrs !== undefined) raw = { ...raw, maxPrs: options.maxPrs }
  if (options.issueRepos.length) raw = { ...raw, issueRepos: options.issueRepos }
  if (options.issueLabels.length) raw = { ...raw, issueLabels: options.issueLabels }
  if (booleanOption(options, "issueSearch")) raw = { ...raw, issueSearch: true }
  if (options.issueLedger) raw = { ...raw, issueLedgerFile: resolve(options.issueLedger) }
  if (options.repoCatalog) raw = { ...raw, repoCatalogFile: resolve(options.repoCatalog) }
  else if (zeroConfigQuickStart && !raw.repoCatalogFile && !env?.PIRTEN_REPO_CATALOG_FILE) {
    raw = { ...raw, repoCatalogFile: resolveDefaultRepoCatalogPath() }
  }
  if (options.repoDenylist) raw = { ...raw, repoDenylistFile: resolve(options.repoDenylist) }
  if (booleanOption(options, "refreshCatalog")) raw = { ...raw, refreshCatalog: true }
  if (options.catalogTtlMs !== null && options.catalogTtlMs !== undefined) {
    raw = { ...raw, catalogTtlMs: options.catalogTtlMs }
  }
  if (qualityModeExplicit) raw = { ...raw, qualityMode: options.qualityMode }
  if (booleanOption(options, "tierExplicit")) {
    raw = { ...raw, tier: options.tier }
  } else if ((hasQuickAccount || githubSearch || hasCuratedCli) && !options.config && !raw.tier) {
    raw = { ...raw, tier: "s-tier" }
  }
  if (options.prefetchNextRound !== null) raw = { ...raw, prefetchNextRound: options.prefetchNextRound }
  if (options.maxSessionRecoveries !== null && options.maxSessionRecoveries !== undefined) {
    raw = { ...raw, maxSessionRecoveries: options.maxSessionRecoveries }
  }
  if (options.repairPriorSessions !== null) {
    raw = { ...raw, repairPriorSessions: options.repairPriorSessions }
  } else if (hasQuickAccount && !allAccounts && options.accounts.length === 1 && !options.config && effectiveQualityMode !== "lenient") {
    raw = { ...raw, repairPriorSessions: true }
  }
  if (options.repairClients) raw = { ...raw, repairClients: options.repairClients }
  raw = { ...raw, campaignDir }
  return normalizeCampaignConfig(raw, { campaignDir, baseDir, env })
}

export function planCampaign({ config, env = process.env, deps = {} } = {}) {
  const errors = []
  let accounts = []
  try {
    accounts = resolveOrchestratorAccounts(config, {
      env,
      loadProfiles: deps.loadProfiles || loadAccountProfilesOption,
      loadPausedKeys: deps.loadPausedKeys,
    })
  } catch (error) {
    errors.push(sanitizeLogMessage(error))
  }
  if (accounts.length > 1 || accounts.some((account) => Boolean(account?.apiKeyFile))) {
    try {
      validateAccountIsolation({
        config,
        accounts,
        env,
        readGatewayKeyBinding: deps.readGatewayKeyBinding,
      })
    } catch (error) {
      errors.push(sanitizeLogMessage(error))
    }
  }
  let sandbox = null
  if (config.isolation === "container") {
    try {
      const check = deps.checkSandbox || (() => defaultCheckSandbox(config, env))
      sandbox = check()
      if (sandbox?.blocked) errors.push(sandbox.blocked)
      else if (!sandbox?.fullyReady && !config.autoInstallSandbox) {
        errors.push("container isolation is not ready; run node scripts/setup-sandbox.mjs --check or switch to --isolation host")
      }
    } catch (error) {
      errors.push(sanitizeLogMessage(error))
    }
  }
  const catalogData = config.repoCatalogFile ? loadRepoCatalog(config.repoCatalogFile) : { repos: {} }
  const catalogEntries = Object.values(catalogData.repos || {})
  const catalogStats = {
    file: config.repoCatalogFile,
    total: catalogEntries.length,
    ready: catalogEntries.filter((e) => e?.status === "ready").length,
    candidate: catalogEntries.filter((e) => !e?.status || e.status === "candidate").length,
    rejected: catalogEntries.filter((e) => e?.status === "rejected").length,
  }
  const denylistData = config.repoDenylistFile ? loadRepoDenylist(config.repoDenylistFile) : { repos: {} }
  const denylistStats = summarizeRepoDenylist(denylistData, config.repoDenylistFile)
  return {
    ok: errors.length === 0,
    mode: "plan",
    campaignDir: config.campaignDir,
    tier: config.tier,
    qualityMode: config.qualityMode,
    preset: config.preset,
    model: config.model,
    effort: config.effort,
    timeoutMs: config.timeoutMs,
    qualityTimeBudgetMs: config.qualityTimeBudgetMs,
    unboundedTimeBudget: config.qualityTimeBudgetMs === 0,
    maxSelfCorrections: config.maxSelfCorrections,
    maxContinuations: config.maxContinuations,
    stallWarnMs: config.stallWarnMs,
    isolation: config.isolation,
    concurrency: config.concurrency,
    maxConcurrency: config.maxConcurrency,
    maxRounds: config.maxRounds,
    tasksPerRound: config.tasksPerRound,
    commitChanges: config.commitChanges,
    issueFarming: config.preset === "issue"
      ? {
          enabled: true,
          submitPr: Boolean(config.submitPr),
          prDraft: Boolean(config.prDraft),
          maxPrs: config.maxPrs,
          issueRepos: config.issueRepos,
          issueLabels: config.issueLabels,
          issueLedgerFile: config.issueLedgerFile,
        }
      : { enabled: false },
    browserCreds: config.browserCreds,
    prefetchNextRound: config.prefetchNextRound,
    maxSessionRecoveries: config.maxSessionRecoveries,
    repairPriorSessions: config.repairPriorSessions,
    repairClients: config.repairClients,
    repoCatalogFile: config.repoCatalogFile,
    catalog: catalogStats,
    repoDenylistFile: config.repoDenylistFile || null,
    denylist: denylistStats,
    curatedPoolSize: CURATED_OPEN_SOURCE_REPOS.length,
    source: config.source,
    accountCount: accounts.length,
    accounts: accounts.map((a) => ({
      id: a.id,
      profile: a.profile || null,
      hasAuthTokenFile: Boolean(a.authTokenFile),
      hasGatewayKeyFile: Boolean(a.gatewayKeyFile),
      hasApiKeyFile: Boolean(a.apiKeyFile),
    })),
    sandbox: sandbox ? { engine: sandbox.engine, ready: sandbox.ready, fullyReady: sandbox.fullyReady } : null,
    errors,
  }
}

async function loadCliConfig(options) {
  return buildQuickStartConfig(options)
}

function printOrchestratorHelp() {
  process.stdout.write(`Usage:
  node scripts/quality-orchestrator.mjs plan --campaign <dir> --account <key> [--isolation host] [--json]
  node scripts/quality-orchestrator.mjs run --campaign <dir> --account <key> [--tier s-tier] [--concurrency 32] [--isolation host] [--commit-changes] [--allow-github-verify-cmd]
  node scripts/quality-orchestrator.mjs supervise --campaign <dir> --all-accounts --gateway-keys-dir <dir> [--tier s-tier] [--concurrency 32] [--isolation host]
  node scripts/quality-orchestrator.mjs run --campaign <dir> --config <campaign.json> [--json]
  node scripts/quality-orchestrator.mjs daemon --campaign <dir> --config <campaign.json>
  node scripts/quality-orchestrator.mjs supervise --campaign <dir> --config <campaign.json>
  node scripts/quality-orchestrator.mjs status --campaign <dir> [--json]
  node scripts/quality-orchestrator.mjs stop --campaign <dir> [--reason "..."]
  node scripts/quality-orchestrator.mjs cleanup --campaign <dir> [--config <campaign.json>] [--json]
    Each round and manual cleanup reclaim shared Go, sccache, Zig and Node.js build caches older than cleanup.minAgeMs on the host.
  node scripts/quality-orchestrator.mjs resume --campaign <dir> [--config <campaign.json>] [--json]
  node scripts/quality-orchestrator.mjs denylist [list | add <owner/repo> | remove <owner/repo> | clear] [--repo-denylist <file>] [--reason "..."] [--json]
  node scripts/quality-orchestrator.mjs track <owner/repo|url> [--account <key>] [--api-key-file <file>] [--plan] [--once] [--concurrency 2] [--max-active-prs 3] [--subsystem <a,b>] [--issues <1,2>] [--auto-promote] [--allow-copyleft] [--no-submit-pr] [--json] [--compact]
  node scripts/quality-orchestrator.mjs track [status | watch | stop | queue | skip | retry | summary] <owner/repo|url> [issue#,...] [--until-done] [--compact] [--json] [--reason "..."]

Quick-Start Account & Source Options (zero-config mode, defaults to --tier s-tier + curated-pool):
  --account, --key <id>       Target single or comma-separated account key(s) (e.g. 182b)
  --all-accounts              Target all mapped accounts from accountProfiles / auto-binding cache
  --browser-profile <name>    Explicit browser profile for single --account
  --auth-token-file <file>    Explicit Pirten auth_token file for single --account
  --api-key-file <file>       Upstream Pirten API key file for standalone runtime (default for all Workers)
  --worker-api-key-file <worker-id>=<file>
                              Per-Worker upstream Pirten API key file (repeatable; mission)
  --gateway-key-file <file>   Optional Magpie adapter gateway key file for single --account
  --gateway-keys-dir <dir>    Optional Magpie adapter directory containing per-account gateway keys
  --plugin-options-file <p>   Path to Magpie plugins.json or plugin options JSON
  --curated-repos             Use built-in high-confidence permissive OSS pool (default for quick-start)
  --repos <a/b,c/d>           Pin explicit GitHub repositories (owner/repo or URL; skips built-in pool unless --include-curated)
  --repos-file <file>         Load pinned repositories from text (1/line) or JSON array file
  --include-curated           Merge built-in curated pool after explicit --repos / --repos-file
  --reuse-repos               Allow reusing fixed repositories across distinct engineering focus angles
  --repo-denylist <file>      Global persistent repository denylist JSON (default: ~/pirten-quality-campaigns/repo-denylist.json)
  --github-search             Opt in to dynamic GitHub OSS discovery instead of the fixed curated pool
  --preset <name>             Task preset: engineering | audit | tests | hygiene (s-tier defaults to engineering)
  --concurrency <n>           Per-account concurrency target (1..${MAX_CONCURRENCY})
  --model <ref>               Override Codex model
  --effort <level>            Override reasoning effort (s-tier defaults to medium)
  --commit-changes            Auto-commit verified fixes into original repos
  --allow-github-verify-cmd   Allow auto-detected test commands inside cloned GitHub repos
  --keyword-preset <name>     GitHub keyword preset (s-tier | general | systems | frontend | backend | devtools)
  --keywords <a,b>            Explicit GitHub search keywords
  --language <lang>           Optional GitHub language filter (Rust excluded)
  --limit <n>                 Max total generated GitHub tasks across campaign
  --repo-catalog <file>       Persistent GitHub repo candidate pool (reused across rounds/campaigns without re-searching GitHub)
  --refresh-catalog           Force one fresh GitHub search to top up --repo-catalog
  --catalog-ttl-ms <ms>       Catalog query freshness TTL (default: 7d; 0 = reuse until exhausted)

Options:
  --campaign <dir>            Persistent campaign directory (required)
  --config <file>             Campaign JSON config
  --tasks <file>              Manifest source override (manifest mode)
  --accounts-file <file>      Explicit accountProfiles/accounts mapping
  --rounds <n>                Max rounds; 0 means unlimited
  --tasks-per-round <n>       Tasks per report round (workers refill across rounds by default)
  --quality-mode <mode>       strict | lenient (default: strict)
  --tier <tier>               standard | s-tier (s-tier defaults to engineering, medium effort, self-correction loop, 48 peak concurrency)
  --no-prefetch               Disable background GitHub repo prefetching between rounds
  --isolation <mode>          host | container | off (default: container; track/mission workers require container)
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

export async function watchCampaign({
  campaignDir,
  intervalMs = DEFAULT_WATCH_INTERVAL_MS,
  stallWarnMs = DEFAULT_STALL_WARN_MS,
  untilDone = false,
  compact = false,
  json = false,
  stdout = (text) => process.stdout.write(text),
  sleepImpl = sleep,
  now = Date.now,
  maxTicks = 0,
} = {}) {
  const absDir = resolve(String(campaignDir || ""))
  if (!absDir) throw new Error("campaignDir is required")
  let lastDigest = ""
  let ticks = 0
  let lastState = null
  for (;;) {
    ticks++
    const state = loadCampaignState(absDir)
    lastState = state
    const nowMs = now()
    if (!state) {
      const missingLine = json ? JSON.stringify({ status: "missing" }) : `[quality-orchestrator] waiting for state at ${absDir}`
      if (missingLine !== lastDigest) {
        stdout(`${missingLine}\n`)
        lastDigest = missingLine
      }
      if (!untilDone || (maxTicks > 0 && ticks >= maxTicks)) {
        return { status: "missing", exitCode: 1, ticks }
      }
      await sleepImpl(Math.max(50, intervalMs))
      continue
    }
    const payload = compact
      ? compactProgressSnapshot(state, { nowMs, stallWarnMs })
      : progressSnapshot(state, { nowMs, stallWarnMs })
    const line = json
      ? (compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2))
      : formatHumanProgressLine(progressSnapshot(state, { nowMs, stallWarnMs }))
    const digest = JSON.stringify(compactProgressSnapshot(state, { nowMs, stallWarnMs }))
    if (digest !== lastDigest) {
      stdout(`${line}\n`)
      lastDigest = digest
    }
    const status = state.status || "unknown"
    if (TERMINAL_STATUSES.has(status) || (untilDone && status === "paused")) {
      const ok = status === "completed" || status === "stopped_gracefully"
      return { status, exitCode: ok ? 0 : 1, ticks, state: lastState }
    }
    if (!untilDone && maxTicks > 0 && ticks >= maxTicks) {
      return { status, exitCode: 0, ticks, state: lastState }
    }
    if (maxTicks > 0 && ticks >= maxTicks) {
      return { status, exitCode: 2, ticks, state: lastState }
    }
    await sleepImpl(Math.max(50, intervalMs))
  }
}

export function resolveIssueLedgerPath(options = {}, home = homedir()) {
  if (options.issueLedger) return resolve(options.issueLedger)
  const camp = options.campaign ? resolve(options.campaign) : resolveDefaultCampaignDir(options, home)
  if (camp) return join(camp, "issue-ledger.json")
  throw new Error("pr-status / pr-promote / pr-feedback requires --issue-ledger <path>, --campaign <dir>, or --account <key>")
}

export async function runPrLifecycleCommand(options, {
  client = null,
  stdout = (s) => process.stdout.write(s),
  home = homedir(),
} = {}) {
  const issueLedgerFile = resolveIssueLedgerPath(options, home)
  if (options.command === "pr-report") {
    const ledger = loadIssueLedger(issueLedgerFile)
    const summary = summarizeIssueLedgerReport(ledger)
    const markdown = renderPrReportMarkdown(summary)
    if (options.out) {
      const outPath = resolve(options.out)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, markdown, "utf8")
    }
    if (options.json) {
      stdout(JSON.stringify(summary, null, 2) + "\n")
    } else {
      stdout(markdown)
    }
    return { exitCode: 0, summary, markdown }
  }
  if (options.command === "pr-status") {
    const report = await inspectTrackedPrs({ issueLedgerFile, client, updateLedger: true })
    if (options.json) {
      stdout(JSON.stringify(options.compact
        ? {
            total: report.total,
            open: report.open,
            draft: report.draft,
            merged: report.merged,
            ciPassing: report.ciPassing,
            ciFailing: report.ciFailing,
            readyToPromote: report.readyToPromote,
            needsFeedback: report.needsFeedback,
            items: report.items.map((i) => ({
              pr: `${i.fullName}#${i.prNumber}`,
              state: i.prState,
              draft: i.draft,
              ci: i.ciState,
              review: i.reviewState,
              ready: i.readyToPromote,
              feedback: i.needsFeedback,
            })),
          }
        : report, null, 2) + "\n")
    } else {
      stdout(`[quality-orchestrator] pr-status total=${report.total} open=${report.open} draft=${report.draft} merged=${report.merged} ci_pass=${report.ciPassing} ci_fail=${report.ciFailing} ready_to_promote=${report.readyToPromote} needs_feedback=${report.needsFeedback}\n`)
      for (const item of report.items) {
        stdout(`  - ${item.fullName}#${item.prNumber} [${item.prState}${item.draft ? " draft" : ""} ci=${item.ciState || "-"} review=${item.reviewState || "-"}] ${item.prUrl}\n`)
      }
    }
    return { exitCode: 0, report }
  }
  if (options.command === "pr-promote") {
    const result = await promoteReadyPrs({
      issueLedgerFile,
      client,
      apply: Boolean(options.apply),
      maxPromote: options.maxPrs ?? 5,
    })
    if (options.json) {
      stdout(JSON.stringify(result, null, 2) + "\n")
    } else {
      stdout(`[quality-orchestrator] pr-promote mode=${result.mode} eligible=${result.eligible} promoted=${result.promoted} would_promote=${result.wouldPromote} failed=${result.failed}\n`)
      for (const r of result.results) {
        stdout(`  - ${r.action} ${r.fullName}#${r.prNumber} ${r.prUrl}${r.error ? ` :: ${r.error}` : ""}\n`)
      }
    }
    return { exitCode: result.failed > 0 ? 1 : 0, result }
  }
  const report = await inspectTrackedPrs({ issueLedgerFile, client, updateLedger: false })
  const tasks = buildPrFeedbackTasks(report, {
    model: options.model || DEFAULT_OPTIONS.qualityRepairModel,
    effort: options.effort || "high",
  })
  const manifest = generatedManifest(tasks, {
    model: options.model || DEFAULT_OPTIONS.qualityRepairModel,
    effort: options.effort || "high",
    timeoutMs: integerOption(options.timeoutMs, "timeoutMs", 1_800_000, { min: 1_000 }),
  })
  if (options.out) {
    const outPath = resolve(options.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeJsonAtomic(outPath, manifest)
  }
  if (options.json) {
    stdout(JSON.stringify({ totalFeedbackTasks: tasks.length, out: options.out ? resolve(options.out) : null, tasks }, null, 2) + "\n")
  } else {
    stdout(`[quality-orchestrator] pr-feedback tasks=${tasks.length}${options.out ? ` -> ${resolve(options.out)}` : ""}\n`)
  }
  return { exitCode: 0, tasks, manifest }
}

export function runDenylistCommand(options, {
  env = process.env,
  stdout = (s) => process.stdout.write(s),
} = {}) {
  const filePath = resolve(
    options.repoDenylist || env?.PIRTEN_REPO_DENYLIST_FILE || resolveDefaultRepoDenylistPath(),
  )
  const action = String(options.denylistAction || "list").toLowerCase()
  if (action === "list") {
    const denylist = loadRepoDenylist(filePath)
    const entries = Object.values(denylist.repos || {})
    const summary = summarizeRepoDenylist(denylist, filePath)
    if (options.json) {
      stdout(JSON.stringify({ ...summary, repos: entries }, null, 2) + "\n")
    } else {
      stdout(`[quality-orchestrator] denylist file=${filePath} total=${summary.total}\n`)
      for (const entry of entries) {
        stdout(`  - ${entry.fullName || entry.repoKey} [${entry.category}] (${entry.source || "manual"}, hits=${entry.hits || 1}) :: ${entry.reason}\n`)
      }
    }
    return { exitCode: 0, file: filePath, summary, repos: entries }
  }
  if (action === "add") {
    if (!options.denylistTarget) throw new Error("denylist add requires <owner/repo> or repoKey")
    const entry = recordDeniedRepo(filePath, {
      fullName: options.denylistTarget,
      category: options.denylistCategory || "manual",
      reason: options.reason === "stop requested by operator" ? "added manually by operator" : options.reason,
      source: "manual",
    })
    if (options.json) stdout(JSON.stringify({ action: "add", file: filePath, entry }, null, 2) + "\n")
    else stdout(`[quality-orchestrator] denied ${entry.fullName || entry.repoKey} [${entry.category}] -> ${filePath}\n`)
    return { exitCode: 0, file: filePath, entry }
  }
  if (action === "remove") {
    if (!options.denylistTarget) throw new Error("denylist remove requires <owner/repo> or repoKey")
    const res = removeDeniedRepo(filePath, options.denylistTarget)
    if (options.json) stdout(JSON.stringify({ action: "remove", file: filePath, ...res }, null, 2) + "\n")
    else stdout(`[quality-orchestrator] denylist remove ${res.repoKey}: ${res.removed ? "removed" : "not found"}\n`)
    return { exitCode: 0, file: filePath, ...res }
  }
  if (action === "clear") {
    const res = clearRepoDenylist(filePath)
    if (options.json) stdout(JSON.stringify({ action: "clear", file: filePath, ...res }, null, 2) + "\n")
    else stdout(`[quality-orchestrator] denylist cleared (${res.cleared} entries) -> ${filePath}\n`)
    return { exitCode: 0, file: filePath, ...res }
  }
  throw new Error(`Unknown denylist action: ${action}`)
}

export async function runTrackCommand(options, {
  env = process.env,
  deps = {},
  stdout = (s) => process.stdout.write(s),
} = {}) {
  const action = String(options.trackAction || "run").toLowerCase()
  const parsed = options.trackRepo ? parseRepoFullName(options.trackRepo) : null
  if (options.trackRepo && !parsed) {
    throw new Error(`Invalid repository for track: ${options.trackRepo}`)
  }
  const campaignDir = resolve(options.campaign || resolveDefaultCampaignDir(options))
  const issueLedgerFile = options.issueLedger
    ? resolve(options.issueLedger)
    : join(campaignDir, "issue-ledger.json")

  if (action === "status") {
    const snap = buildTrackerStatusSnapshot(campaignDir, {
      nowMs: (deps.now || Date.now)(),
      stallWarnMs: options.stallWarnMs,
      issueLedgerFile,
    })
    if (!snap.exists) {
      if (options.json) stdout(JSON.stringify(options.compact ? compactTrackerSnapshot(snap) : { status: "missing", campaignDir }) + "\n")
      else stdout(`[quality-orchestrator] no track state at ${campaignDir} (run: node scripts/quality-orchestrator.mjs track ${parsed?.fullName || "<owner/repo>"} --plan)\n`)
      return { exitCode: 1, snapshot: snap }
    }
    if (options.json) {
      stdout(JSON.stringify(options.compact ? compactTrackerSnapshot(snap) : snap, null, options.compact ? 0 : 2) + "\n")
    } else {
      stdout(`${formatTrackerStatusLine(snap)}\n`)
      if (snap.activeIssues.length) {
        for (const a of snap.activeIssues) {
          stdout(`  active #${a.number} phase=${a.phase} elapsed=${a.elapsedSec}s ws=${a.workspace}${a.stalled ? " [STALLED]" : ""} ${a.title}\n`)
        }
      }
      if (snap.openPrs.length) {
        for (const pr of snap.openPrs) {
          stdout(`  pr #${pr.number} -> ${pr.prUrl || `#${pr.prNumber || "?"}`} (${pr.draft ? "draft" : pr.prState}, ci=${pr.ciState})\n`)
        }
      }
      if (snap.timeoutResumable.length) {
        for (const t of snap.timeoutResumable) {
          stdout(`  resumable #${t.number} (${t.resumeAttempts}/${t.maxResumeAttempts}) ${t.title}\n`)
        }
      }
      stdout(`  summary: ${snap.summaryFile}\n`)
      if (snap.nextAction) stdout(`  next: ${snap.nextAction}\n`)
    }
    return { exitCode: 0, snapshot: snap }
  }

  if (action === "watch") {
    const watchInterval = options.intervalExplicit ? options.intervalMs : DEFAULT_TRACKER_WATCH_INTERVAL_MS
    const watched = await watchIssueTracker({
      campaignDir,
      intervalMs: watchInterval,
      stallWarnMs: options.stallWarnMs,
      untilDone: Boolean(options.untilDone),
      compact: Boolean(options.compact),
      json: Boolean(options.json),
      issueLedgerFile,
      stdout,
      sleepImpl: deps.sleep,
      now: deps.now,
      maxTicks: deps.maxTicks || 0,
    })
    return { exitCode: watched.exitCode, result: watched }
  }

  if (action === "stop") {
    mkdirSync(campaignDir, { recursive: true })
    const request = writeStopRequest(campaignDir, options.reason)
    if (options.json) stdout(JSON.stringify({ ok: true, action: "stop", campaignDir, ...request }) + "\n")
    else stdout(`[quality-orchestrator] track stop requested for ${parsed?.fullName || campaignDir}: ${request.reason}\n`)
    return { exitCode: 0, request }
  }

  if (action === "queue") {
    const queueFile = join(campaignDir, "issue-queue.json")
    const queue = readJsonIfExists(queueFile)
    if (!queue) {
      if (options.json) stdout(JSON.stringify({ ok: false, status: "missing", queueFile }) + "\n")
      else stdout(`[quality-orchestrator] no issue queue at ${queueFile} (run --plan first)\n`)
      return { exitCode: 1, queue: null }
    }
    const limit = Math.max(1, Number(options.sourceLimit) || 20)
    const items = (Array.isArray(queue.candidates) ? queue.candidates : []).slice(0, limit)
    if (options.json) {
      const payload = options.compact
        ? {
            repo: queue.fullName,
            syncedAt: queue.syncedAt,
            scanned: queue.totalScanned,
            eligible: queue.eligibleCount,
            items: items.map((c) => ({
              number: c.number,
              score: c.score,
              ws: c.workspace?.relPath || ".",
              resuming: c.resuming || undefined,
              title: c.title,
            })),
            skippedSummary: queue.skippedSummary,
          }
        : { ...queue, candidates: items }
      stdout(JSON.stringify(payload, null, options.compact ? 0 : 2) + "\n")
    } else {
      stdout(
        `[quality-orchestrator] track queue ${queue.fullName} eligible=${queue.eligibleCount}/${queue.totalScanned} syncedAt=${queue.syncedAt}\n`,
      )
      for (const c of items) {
        const badge = c.resuming ? " [RESUMING]" : ""
        stdout(`  #${c.number}${badge} score=${c.score} ws=${c.workspace?.relPath || "."} verify=${c.workspace?.verifyCmd || "-"} | ${c.title}\n`)
      }
      const skips = Object.entries(queue.skippedSummary || {}).sort((a, b) => b[1] - a[1])
      if (skips.length) {
        stdout(`  skipped: ${skips.map(([k, v]) => `${k}=${v}`).join(", ")}\n`)
      }
    }
    return { exitCode: 0, queue }
  }

  if (action === "skip") {
    const repoName = parsed?.fullName || buildTrackerStatusSnapshot(campaignDir, { issueLedgerFile }).fullName
    if (!repoName) throw new Error("track skip requires <owner/repo>")
    const res = skipTrackedIssues({
      campaignDir,
      repo: repoName,
      issueNumbers: options.trackIssues,
      issueLedgerFile,
      reason: options.reason,
      now: deps.now,
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else stdout(`[quality-orchestrator] track skipped ${res.fullName} issues=${res.skipped.map((n) => `#${n}`).join(",")} (${res.reason})\n`)
    return { exitCode: 0, result: res }
  }

  if (action === "retry") {
    const repoName = parsed?.fullName || buildTrackerStatusSnapshot(campaignDir, { issueLedgerFile }).fullName
    if (!repoName) throw new Error("track retry requires <owner/repo>")
    const res = retryTrackedIssues({
      campaignDir,
      repo: repoName,
      issueNumbers: options.trackIssues,
      issueLedgerFile,
      now: deps.now,
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else {
      stdout(`[quality-orchestrator] track re-queued ${res.fullName} issues=${res.retried.map((r) => `#${r.number}`).join(",")} for priority resume\n`)
      stdout(`  next: ${res.nextCommand}\n`)
    }
    return { exitCode: 0, result: res }
  }

  if (action === "leader-prompt") {
    const promptText = buildExpertLeaderPrompt({
      repo: parsed?.fullName || options.trackRepo || "",
      account: options.accounts?.[0] || "",
      workerModel: options.model || DEFAULT_OPTIONS.qualityRepairModel,
      concurrency: options.concurrency ?? DEFAULT_TRACKER_CONCURRENCY,
      maxActivePrs: options.trackMaxActivePrs ?? DEFAULT_TRACKER_MAX_ACTIVE_PRS,
    })
    if (options.json) {
      stdout(JSON.stringify({ ok: true, repo: parsed?.fullName || options.trackRepo || null, prompt: promptText }, null, options.compact ? 0 : 2) + "\n")
    } else {
      stdout(promptText + "\n")
    }
    return { exitCode: 0, prompt: promptText }
  }

  if (action === "summary") {
    const generated = writeTrackerSummary(campaignDir, {
      issueLedgerFile,
      nowMs: (deps.now || Date.now)(),
    })
    if (options.json) {
      stdout(JSON.stringify({ ok: true, filePath: generated.filePath, snapshot: options.compact ? compactTrackerSnapshot(generated.snapshot) : generated.snapshot }, null, options.compact ? 0 : 2) + "\n")
    } else {
      stdout(generated.markdown)
    }
    return { exitCode: 0, result: generated }
  }

  if (!parsed) throw new Error(`Invalid repository for track: ${options.trackRepo}`)
  mkdirSync(campaignDir, { recursive: true })
  const repoDenylistFile = resolve(
    options.repoDenylist || env?.PIRTEN_REPO_DENYLIST_FILE || resolveDefaultRepoDenylistPath(),
  )
  const concurrency = integerOption(options.concurrency, "concurrency", DEFAULT_TRACKER_CONCURRENCY, { min: 1, max: MAX_CONCURRENCY })
  const maxActivePrsPerRepo = integerOption(options.trackMaxActivePrs, "trackMaxActivePrs", DEFAULT_TRACKER_MAX_ACTIVE_PRS, { min: 1 })
  const intervalMs = booleanOption(options, "intervalExplicit")
    ? integerOption(options.intervalMs, "intervalMs", DEFAULT_TRACKER_INTERVAL_MS, { min: 50 })
    : DEFAULT_TRACKER_INTERVAL_MS
  const submitPr = booleanOption(options, "submitPr", true)
  const prDraft = !booleanOption(options, "prReady")
  const qualityMode = booleanOption(options, "qualityModeExplicit") ? options.qualityMode : "strict"
  const model = options.model || DEFAULT_OPTIONS.qualityRepairModel
  const effort = options.effort || "high"
  const timeoutMs = integerOption(options.timeoutMs, "timeoutMs", 1_800_000, { min: 1_000 })
  const maxSelfCorrections = integerOption(options.maxSelfCorrections, "maxSelfCorrections", 5)
  const isolation = options.isolation || "container"
  const containerEngine = options.containerEngine || "auto"
  const containerImage = options.containerImage || DEFAULT_SANDBOX_IMAGE
  const containerMemory = options.containerMemory || "2g"
  const containerCpus = options.containerCpus || "2"
  const explicitWorkspaceMounts = options.nodeModulesVolume
    ? normalizeWorkspaceMounts([{
        name: options.nodeModulesVolume,
        target: `${CONTAINER_WORKDIR}/node_modules`,
        readOnly: false,
      }])
    : []
  const workspaceMountCache = new Map()
  const shouldVerifySession = booleanOption(options, "verifySession", isPirtenModelRef(model))
  const trackOnce = booleanOption(options, "trackOnce")
  const trackPlan = booleanOption(options, "trackPlan")
  const trackAutoPromote = booleanOption(options, "trackAutoPromote")
  const runPrePrChecks = booleanOption(options, "runPrePrChecks")
  const trackAllowCopyleft = booleanOption(options, "trackAllowCopyleft")
  const trackIncludeEnhancements = booleanOption(options, "trackIncludeEnhancements")
  const trackAllowHardwareIssues = booleanOption(options, "trackAllowHardwareIssues")
  const trackMaxPages = integerOption(options.trackMaxPages, "trackMaxPages", DEFAULT_TRACKER_MAX_PAGES, { min: 1, max: 10 })

  // Resolve optional account profile & pausedKeys guard if --account / --all-accounts is supplied
  let selectedAccount = null
  const allAccounts = booleanOption(options, "allAccounts")
  const standaloneApiKeyFile = String(options.apiKeyFile || "").trim() ? resolve(options.apiKeyFile) : ""
  const hasAccounts = allAccounts
    || (Array.isArray(options.accounts) && options.accounts.length > 0)
    || Boolean(standaloneApiKeyFile)
  if (hasAccounts) {
    if (standaloneApiKeyFile) {
      if (allAccounts) {
        throw new Error("--all-accounts cannot be combined with --api-key-file; pass one --account or omit --account")
      }
      selectedAccount = {
        id: options.accounts?.[0] ? normalizeAccountKeyId(options.accounts[0], "--account") : "",
        profile: options.browserProfile || "",
        authTokenFile: options.authTokenFile ? resolve(options.authTokenFile) : "",
        gatewayKeyFile: options.gatewayKeyFile ? resolve(options.gatewayKeyFile) : "",
        apiKeyFile: standaloneApiKeyFile,
      }
    } else {
    const loadProfiles = deps.loadProfiles || loadAccountProfilesOption
    const discovered = loadProfiles({ pluginOptionsFile: options.pluginOptionsFile || "", env }) || {}
    const pausedKeys = resolveEffectivePausedKeys(
      { pluginOptionsFile: options.pluginOptionsFile || "" },
      { env, loadProfiles, loadPausedKeys: deps.loadPausedKeys, allowAutoDiscovery: true },
    )
    if (allAccounts) {
      const entries = Object.entries(discovered).filter(([id]) => !isAccountKeyPaused(id, pausedKeys))
      if (!entries.length) {
        throw new Error("no active (non-paused) mapped accounts available for track")
      }
      const [id, profile] = entries[0]
      selectedAccount = {
        id,
        profile,
        gatewayKeyFile: findGatewayKeyInDir(options.gatewayKeysDir, id) || "",
      }
    } else {
      const resolved = resolveProfileEntryFromMap(options.accounts[0], discovered)
      const pausedMatch = isAccountKeyPaused(resolved.id, pausedKeys)
      if (pausedMatch) {
        throw new Error(`account "${resolved.id}" is paused in pausedKeys (${pausedMatch}); unpause it before running`)
      }
      selectedAccount = {
        id: resolved.id,
        profile: options.browserProfile || resolved.profile || "",
        authTokenFile: options.authTokenFile ? resolve(options.authTokenFile) : "",
        gatewayKeyFile: options.gatewayKeyFile
          ? resolve(options.gatewayKeyFile)
          : (findGatewayKeyInDir(options.gatewayKeysDir, resolved.id) || ""),
      }
    }
    }
  }

  const pauseFile = suspensionFile(campaignDir, selectedAccount?.id || "default")
  const trackEnv = { ...env, PIRTEN_ACCOUNT_SUSPENSION_FILE: pauseFile }
  const now = deps.now || Date.now
  const resolveWorkspaceMounts = (cwd) => {
    if (explicitWorkspaceMounts.length) return explicitWorkspaceMounts
    const absCwd = String(cwd || "").trim() ? resolve(cwd) : ""
    if (!absCwd) return []
    if (workspaceMountCache.has(absCwd)) return workspaceMountCache.get(absCwd)
    let mounts = []
    try {
      const plan = detectNodeDependencyPlan(absCwd)
      const prepared = ensureSandboxDeps({
        repoDir: absCwd,
        engine: containerEngine,
        image: containerImage,
        env: trackEnv,
        detect: deps.detectRuntime || detectContainerRuntime,
        runner: deps.containerRunner,
      })
      mounts = normalizeWorkspaceMounts([{
        name: prepared.result.volume,
        target: `${CONTAINER_WORKDIR}/node_modules`,
        readOnly: false,
      }])
      if (!options.json) {
        process.stderr.write(
          `[quality-orchestrator] deps ${prepared.result.reused ? "reused" : "ready"} volume=${prepared.result.volume} manager=${plan.packageManager}\n`,
        )
      }
    } catch (error) {
      const message = String(error?.message || error)
      if (!/supported lockfile not found/.test(message)) throw error
    }
    workspaceMountCache.set(absCwd, mounts)
    return mounts
  }
  const defaultTrackRunShell = (command, opts = {}) => {
    if (deps.runShell) return deps.runShell(command, opts)
    assertContainerWorkerIsolation(isolation, "container")
    const workspaceMounts = resolveWorkspaceMounts(opts.cwd)
    return runContainerShellCommand({
      command,
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs,
      env: opts.env || trackEnv,
      containerEngine,
      containerImage,
      containerMemory,
      containerCpus,
      workspaceMounts,
    })
  }

  const defaultInspectCodexSession = async ({ sessionId, codexHome, cwd }) => {
    return inspectCodexSessionStatus({ codexHome, sessionId, cwd })
  }

  const defaultExecCodexWorker = async ({
    mode: workerMode,
    sessionId,
    prompt,
    cwd,
    codexHome,
    model: workerModel,
    codexModel,
    effort: workerEffort,
    sandbox,
    timeoutMs: workerTimeoutMs,
    env: workerEnv,
    isolation: workerIsolation,
    gatewayKeyFile: workerGatewayKeyFile,
    standaloneRuntime,
  }) => {
    assertContainerWorkerIsolation(workerIsolation, isolation)
    const workspaceMounts = resolveWorkspaceMounts(cwd)
    return runContainerCodexWorker({
      mode: workerMode,
      sessionId,
      prompt,
      model: codexModel || workerModel,
      effort: workerEffort,
      cwd,
      codexHome,
      env: workerEnv,
      timeoutMs: workerTimeoutMs,
      gatewayKeyFile: workerGatewayKeyFile || selectedAccount?.gatewayKeyFile || options.gatewayKeyFile || "",
      standaloneRuntime,
      containerEngine,
      containerImage,
      containerMemory,
      containerCpus,
      workspaceMounts,
    })
  }

  if (action === "brief") {
    let res = await prepareIssueBriefs({
      repo: parsed.fullName,
      campaignDir,
      explicitIssues: options.trackIssues,
      maxPick: options.sourceLimit ?? concurrency,
      subsystems: options.trackSubsystems || [],
      requiredLabels: options.issueLabels || [],
      excludeLabels: options.trackExcludeLabels || [],
      includeEnhancements: trackIncludeEnhancements,
      allowHardwareIssues: trackAllowHardwareIssues,
      allowCopyleft: trackAllowCopyleft,
      maxPages: trackMaxPages,
      repoDenylistFile,
      issueLedgerFile,
      client: deps.client || null,
      licenseChecker: deps.licenseChecker || detectRepoLicenseRisk,
      checkBinary: deps.checkBinary,
      gitExec: deps.gitExec,
      now,
      env: trackEnv,
      onLog: (line) => { if (!options.json) process.stderr.write(`${line}\n`) },
    })
    if (res.ok && Array.isArray(res.briefs) && res.briefs.length) {
      const readyBriefs = []
      const blockedBriefs = []
      for (const brief of res.briefs) {
        try {
          await ensureIssueEnvironmentPreflight({
            campaignDir,
            brief,
            runShell: defaultTrackRunShell,
            gitExec: deps.gitExec,
            env: trackEnv,
            now,
          })
          readyBriefs.push(brief)
        } catch (error) {
          blockedBriefs.push({
            issue: brief.issue?.number ?? null,
            title: brief.issue?.title || "",
            url: brief.issue?.url || "",
            reason: String(error?.message || error).replace(/\s+/g, " ").slice(0, 1200),
          })
        }
      }
      res = {
        ...res,
        briefs: readyBriefs,
        blockedBriefs,
        skippedSummary: {
          ...(res.skippedSummary || {}),
          ...(blockedBriefs.length ? { baseline_blocked: blockedBriefs.length } : {}),
        },
        ...(readyBriefs.length
          ? {}
          : {
              ok: false,
              status: "baseline_blocked",
              reason: "all candidate baselines failed in the offline sandbox; see blockedBriefs for setup hints",
            }),
      }
    }
    if (options.json) {
      const payload = options.compact && res.ok
        ? {
            ok: true,
            repo: res.fullName,
            license: res.license,
            delivery: res.deliveryMode,
            downgrade: res.deliveryDowngradeReason || undefined,
            briefs: res.briefs.map((b) => ({
              issue: b.issue.number,
              title: b.issue.title,
              url: b.issue.url,
              ws: b.workspace.relPath,
              stack: b.workspace.stack,
              verify: b.verifyCmd,
              complexity: b.complexity,
              sessionMode: b.sessionMode,
              existingSession: b.existingSession || undefined,
              files: b.worktreeSnapshot.workspaceFiles.slice(0, 25),
              recentCommits: b.worktreeSnapshot.recentCommits,
              body: b.issue.bodyExcerpt,
              comments: b.issue.commentsExcerpt || undefined,
            })),
            blockedBriefs: res.blockedBriefs?.length
              ? res.blockedBriefs.map((b) => ({ issue: b.issue, title: b.title, reason: b.reason }))
              : undefined,
            skippedSummary: res.skippedSummary,
          }
        : res
      stdout(JSON.stringify(payload, null, options.compact ? 0 : 2) + "\n")
    } else if (!res.ok) {
      stdout(`[quality-orchestrator] track brief blocked (${res.status}): ${res.reason}\n`)
      for (const b of res.blockedBriefs || []) {
        stdout(`  #${b.issue} baseline blocked: ${b.reason}\n`)
      }
    } else {
      stdout(`[quality-orchestrator] track brief ${res.fullName} delivery=${res.deliveryMode} briefs=${res.briefs.length}\n`)
      for (const b of res.briefs) {
        stdout(`  #${b.issue.number} [${b.sessionMode}] (${b.complexity.level}) ws=${b.workspace.relPath} verify=${b.verifyCmd || "-"} | ${b.issue.title}\n`)
      }
      for (const b of res.blockedBriefs || []) {
        stdout(`  #${b.issue} baseline blocked: ${b.reason}\n`)
      }
    }
    return { exitCode: res.ok ? 0 : 1, result: res }
  }

  if (action === "send" || action === "reply") {
    let items = []
    if (options.leaderBatchFile) {
      const rawBatch = JSON.parse(readFileSync(resolve(options.leaderBatchFile), "utf8"))
      items = Array.isArray(rawBatch) ? rawBatch : (Array.isArray(rawBatch?.items) ? rawBatch.items : [])
    } else {
      const promptText = options.leaderPromptFile
        ? readFileSync(resolve(options.leaderPromptFile), "utf8").trim()
        : String(options.leaderPrompt || "").trim()
      if (!options.trackIssues.length) {
        throw new Error(`track ${action} requires an issue number or --batch <file>`)
      }
      if (options.trackIssues.length > 1) {
        throw new Error(`track ${action} with multiple issues requires --batch <file> so each Worker gets a unique prompt`)
      }
      items = [{ issue: options.trackIssues[0], prompt: promptText }]
    }
    const res = await runLeaderTurnBatch({
      repo: parsed.fullName,
      campaignDir,
      mode: action,
      items,
      concurrency,
      model,
      effort,
      timeoutMs,
      isolation,
      runVerify: options.leaderVerify,
      allowSimilar: Boolean(options.leaderAllowSimilar),
      allowNewWhileAtRisk: Boolean(options.leaderAllowNewWhileAtRisk),
      allowLowComplexity: Boolean(options.leaderAllowLowComplexity),
      gatewayKeyFile: selectedAccount?.gatewayKeyFile || options.gatewayKeyFile || "",
      apiKeyFile: selectedAccount?.apiKeyFile || (options.apiKeyFile ? resolve(options.apiKeyFile) : ""),
      accountId: selectedAccount?.id || "",
      profile: selectedAccount?.profile || options.browserProfile || "",
      issueLedgerFile,
      execWorker: deps.execWorker || defaultExecCodexWorker,
      inspectSession: deps.inspectSession || defaultInspectCodexSession,
      runShell: defaultTrackRunShell,
      gitExec: deps.gitExec,
      now,
      env: trackEnv,
      onLog: (line) => { if (!options.json) process.stderr.write(`${line}\n`) },
    })
    if (options.json) {
      const payload = options.compact
        ? {
            ok: res.ok,
            mode: res.mode,
            repo: res.fullName,
            model: res.model,
            results: res.results.map((r) => ({
              issue: r.issueNumber,
              sessionId: r.sessionId,
              turn: r.turnCount,
              exit: r.turnExitCode,
              resumedExisting: r.resumedExisting || undefined,
              files: r.files,
              diffStat: r.diffStat || undefined,
              diffExcerpt: r.diffExcerpt || undefined,
              verify: r.verify ? { exit: r.verify.exitCode, passed: r.verify.passed, out: r.verify.outputExcerpt } : null,
              metrics: r.sessionMetrics,
              sTier: r.sTier,
              next: r.recommendedNextAction,
              triage: r.triage || undefined,
              workerTail: r.workerOutputTail,
            })),
          }
        : res
      stdout(JSON.stringify(payload, null, options.compact ? 0 : 2) + "\n")
    } else {
      stdout(`[quality-orchestrator] track ${action} ${res.fullName} ok=${res.ok} workers=${res.results.length}\n`)
      for (const r of res.results) {
        stdout(`  #${r.issueNumber} turn=${r.turnCount} files=${r.files.total} (src=${r.files.source.length},test=${r.files.test.length}) u=${r.sessionMetrics.meaningfulUserTurns} a=${r.sessionMetrics.assistantTurns} verify=${r.verify ? (r.verify.passed ? "PASS" : "FAIL") : "-"} next=${r.recommendedNextAction}\n`)
      }
    }
    return { exitCode: res.ok ? 0 : 1, result: res }
  }

  if (action === "inspect") {
    const repoName = parsed?.fullName || buildTrackerStatusSnapshot(campaignDir, { issueLedgerFile }).fullName
    if (!repoName) throw new Error("track inspect requires <owner/repo>")
    const res = await inspectLeaderWorkers({
      repo: repoName,
      campaignDir,
      issues: options.trackIssues,
      includeDiff: Boolean(options.leaderIncludeDiff),
      stallWarnMs: options.stallWarnMs,
      now,
      inspectSession: deps.inspectSession || defaultInspectCodexSession,
      gitExec: deps.gitExec,
      env: trackEnv,
    })
    if (options.json) {
      const payload = options.compact
        ? {
            ok: true,
            repo: res.fullName,
            count: res.count,
            atRiskShortSessions: res.atRiskShortSessions,
            workers: res.workers.map((r) => ({
              issue: r.issueNumber,
              status: r.status,
              livePhase: r.livePhase,
              running: r.running || undefined,
              elapsedSec: r.elapsedSec,
              idleSec: r.idleSec,
              stalled: r.stalled || undefined,
              sessionId: r.sessionId,
              turn: r.turnCount,
              files: r.files,
              diffStat: r.diffStat || undefined,
              diffExcerpt: r.diffExcerpt || undefined,
              verify: r.verify ? { exit: r.verify.exitCode, passed: r.verify.passed, out: r.verify.outputExcerpt } : null,
              metrics: r.sessionMetrics,
              sTier: r.sTier,
              health: r.sessionHealth,
              next: r.recommendedNextAction,
              triage: r.triage || undefined,
              workerTail: r.workerOutputTail,
            })),
          }
        : res
      stdout(JSON.stringify(payload, null, options.compact ? 0 : 2) + "\n")
    } else {
      stdout(`[quality-orchestrator] track inspect ${res.fullName} workers=${res.count}\n`)
      for (const r of res.workers) {
        const stallTag = r.stalled ? " [STALLED]" : ""
        stdout(`  #${r.issueNumber} [${r.status}/${r.livePhase}]${stallTag} elapsed=${r.elapsedSec}s idle=${r.idleSec}s turn=${r.turnCount} files=${r.files.total} u=${r.sessionMetrics.meaningfulUserTurns} a=${r.sessionMetrics.assistantTurns} ready=${r.sTier.readyToFinalize} next=${r.recommendedNextAction}\n`)
        if (r.sTier.gaps.length) stdout(`    gaps: ${r.sTier.gaps.join(" | ")}\n`)
      }
    }
    return { exitCode: 0, result: res }
  }

  if (action === "finalize") {
    const defaultRemoteCheck = shouldVerifySession && qualityMode === "strict"
      ? async ({ sessionId, model: workerModel, sessionMetrics }) => {
          const auth = resolvePirtenAuthToken({
            browserProfile: selectedAccount?.profile || options.browserProfile || "",
            authTokenFile: selectedAccount?.authTokenFile || options.authTokenFile || "",
            env: trackEnv,
          })
          return checkRemoteQuality({
            sessionId,
            model: workerModel,
            finishedAt: sessionMetrics?.finishedAt || new Date(now()).toISOString(),
            assistantTurns: sessionMetrics?.assistantTurns ?? null,
            userTurns: sessionMetrics?.realUserTurns ?? null,
            token: auth?.token || "",
            accountSource: auth?.source || "",
          })
        }
      : null
    const res = await finalizeLeaderWorkers({
      repo: parsed.fullName,
      campaignDir,
      issues: options.trackIssues,
      submitPr,
      prDraft,
      runPrePrChecks: Boolean(options.runPrePrChecks),
      allowCopyleft: trackAllowCopyleft,
      maxActivePrsPerRepo,
      verifySession: shouldVerifySession,
      qualityMode,
      forceFinalize: Boolean(options.leaderForceFinalize),
      prSummary: options.leaderPrSummary || "",
      issueLedgerFile,
      repoDenylistFile,
      client: deps.client || null,
      inspectSession: deps.inspectSession || defaultInspectCodexSession,
      checkRemoteQuality: deps.checkRemoteQuality || defaultRemoteCheck,
      runShell: defaultTrackRunShell,
      submitPrImpl: deps.submitPrImpl,
      gitExec: deps.gitExec,
      now,
      env: trackEnv,
      onLog: (line) => { if (!options.json) process.stderr.write(`${line}\n`) },
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else {
      stdout(`[quality-orchestrator] track finalize ${res.fullName} ok=${res.ok}\n`)
      for (const r of res.results) {
        stdout(`  #${r.issueNumber} ok=${r.ok} status=${r.status}${r.pr?.url ? ` pr=${r.pr.url}` : ""}${r.reason ? ` (${r.reason})` : ""}\n`)
      }
    }
    return { exitCode: res.ok ? 0 : 1, result: res }
  }

  if (action === "triage") {
    const res = triageLeaderIssues({
      repo: parsed.fullName,
      campaignDir,
      issues: options.trackIssues,
      status: options.leaderTriageStatus || "not_reproducible",
      reason: options.reason || "",
      cleanupWorktree: !Boolean(options.leaderKeepWorktree),
      allowShortTriage: Boolean(options.leaderAllowShortTriage),
      issueLedgerFile,
      gitExec: deps.gitExec,
      now,
      env: trackEnv,
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else {
      stdout(`[quality-orchestrator] track triage ${res.fullName} issues=${res.triaged.map((t) => `#${t.issueNumber}=${t.status}`).join(",")}\n`)
    }
    return { exitCode: 0, result: res }
  }
  let cycleSeq = 0
  const defaultExecuteTasks = async ({
    tasks,
    mode,
    submitPr: effectiveSubmitPr,
    prDraft: effectiveDraft,
    runPrePrChecks,
    allowCopyleft,
    maxActivePrsPerRepo: activeCap,
    issueLedgerFile: ledgerPath,
    repoDenylistFile: denyPath,
    recovering,
    onTaskPhase = () => {},
  }) => {
    const runner = deps.spawnAndWait || spawnAndWait
    const repoLedgerPath = join(campaignDir, "repo-ledger.json")
    const runSingleTask = async (task) => {
      const issueNum = task.issue?.number || task.prFeedback?.prNumber || ++cycleSeq
      const runDir = mode === "pr-feedback"
        ? join(campaignDir, "runs", `pr-${issueNum}-feedback`)
        : join(campaignDir, "runs", `issue-${issueNum}`)
      mkdirSync(runDir, { recursive: true })
      const manifestPath = join(runDir, "tasks.json")
      const statePath = join(runDir, "state.json")
      const reportPath = join(runDir, "report.md")
      const priorState = readJsonIfExists(statePath)
      const priorTaskRecord = priorState?.tasks?.[task.id]
      const shouldRetryFailed = Boolean(
        task.resuming || (priorTaskRecord && (priorTaskRecord.status === "failed" || priorTaskRecord.status === "running")),
      )
      onTaskPhase({
        taskId: task.id,
        phase: shouldRetryFailed ? "resuming" : "launched",
        statePath,
        reportPath,
      })
      writeJsonAtomic(manifestPath, generatedManifest([task], {
        model,
        effort,
        timeoutMs,
        qualityMode,
        tier: "s-tier",
      }))
      const args = [
        TASK_RUNNER_PATH,
        "--apply",
        "--tasks", manifestPath,
        "--state", statePath,
        "--report", reportPath,
        "--repo-ledger", repoLedgerPath,
        "--repo-denylist", denyPath,
        "--issue-ledger", ledgerPath,
        "--concurrency", "1",
        "--isolation", isolation,
        "--codex-home", join(runDir, "isolated-codex-home"),
        "--stop-file", join(campaignDir, STOP_FILE),
        "--timeout-ms", String(timeoutMs),
        "--github-quality-time-budget-ms", "0",
        "--max-self-corrections", String(maxSelfCorrections),
        "--model", model,
        "--effort", effort,
        "--quality-mode", qualityMode,
        "--tier", "s-tier",
        "--commit-changes",
        "--max-prs", String(activeCap),
        "--max-active-prs", String(activeCap),
        ...(shouldVerifySession ? ["--verify-session"] : ["--no-verify-session"]),
      ]
      if (shouldRetryFailed) args.push("--retry-failed")
      if (effectiveSubmitPr) args.push("--submit-pr")
      if (!effectiveDraft) args.push("--pr-ready")
      if (runPrePrChecks) args.push("--run-pre-pr-checks")
      if (allowCopyleft) args.push("--allow-copyleft")
      if (qualityMode !== "lenient" && selectedAccount?.profile) args.push("--browser-profile", selectedAccount.profile)
      if (qualityMode !== "lenient" && selectedAccount?.authTokenFile) args.push("--auth-token-file", selectedAccount.authTokenFile)
      if (selectedAccount?.apiKeyFile) {
        args.push("--api-key-file", selectedAccount.apiKeyFile, "--runtime-state-dir", join(runDir, "runtime-state"))
        if (selectedAccount.id) args.push("--key", selectedAccount.id)
      } else if (selectedAccount?.gatewayKeyFile) {
        args.push("--gateway-api-key-file", selectedAccount.gatewayKeyFile)
      }
      if (options.pluginOptionsFile) args.push("--plugin-options-file", resolve(options.pluginOptionsFile))
      const res = await runner(process.execPath, args, { env: trackEnv, cwd: campaignDir })
      const savedState = readJsonIfExists(statePath)
      const rec = savedState?.tasks?.[task.id] || null
      onTaskPhase({
        taskId: task.id,
        phase: rec?.status === "done" ? "done" : (res.exitCode === 0 ? "done" : "failed"),
        sessionId: rec?.sessionId || null,
        statePath,
        reportPath,
      })
      return { exitCode: res.exitCode, manifestPath, statePath, reportPath, taskId: task.id, record: rec, resumed: shouldRetryFailed }
    }

    const workers = recovering ? 1 : Math.max(1, Math.min(concurrency, tasks.length))
    const results = []
    let cursor = 0
    await Promise.all(Array.from({ length: workers }, async () => {
      while (cursor < tasks.length) {
        if (Date.parse(readJsonIfExists(pauseFile)?.retryAt) > now()) break
        const idx = cursor++
        results[idx] = await runSingleTask(tasks[idx])
      }
    }))

    const records = results.map((r) => r.record).filter(Boolean)
    const done = records.filter((r) => r.status === "done").length
    const failed = records.filter((r) => r.status === "failed").length
    const anyFailed = results.some((r) => r.exitCode !== 0)
    const ledgerNow = loadIssueLedger(ledgerPath)
    const resumableTimeouts = tasks.filter((t) => {
      const fn = t.issue?.fullName
      const num = t.issue?.number
      return fn && num && ledgerNow.issues?.[issueKey(fn, num)]?.status === "timeout_resumable"
    }).map((t) => t.issue.number)

    return {
      exitCode: anyFailed && done === 0 ? 1 : 0,
      done,
      failed,
      resumableTimeouts,
      prs: records.filter((r) => r.pr).map((r) => ({
        taskId: r.id,
        status: r.pr.status,
        url: r.pr.url || null,
        number: r.pr.number || null,
        branch: r.pr.branch || null,
        draftFile: r.pr.draftFile || null,
        patchFile: r.pr.patchFile || null,
        reason: r.pr.reason || null,
      })),
      errors: records.filter((r) => r.status === "failed" && r.error).map((r) => ({ taskId: r.id, error: r.error })),
      runs: results.map(({ taskId, statePath, reportPath, resumed, exitCode }) => ({ taskId, statePath, reportPath, resumed, exitCode })),
      taskIds: tasks.map((t) => t.id),
    }
  }

  const removeStopHandlers = installStopSignalHandlers(campaignDir, env)
  try {
    const result = await runIssueTrackerDaemon({
      repo: parsed.fullName,
      campaignDir,
      once: trackOnce,
      planOnly: trackPlan,
      intervalMs,
      maxCycles: deps.maxCycles || 0,
      submitPr,
      prDraft,
      autoPromote: trackAutoPromote,
      runPrePrChecks,
      allowCopyleft: trackAllowCopyleft,
      concurrency,
      maxActivePrsPerRepo,
      requiredLabels: options.issueLabels || [],
      excludeLabels: options.trackExcludeLabels || [],
      subsystems: options.trackSubsystems || [],
      explicitIssues: options.trackIssues || [],
      includeEnhancements: trackIncludeEnhancements,
      allowHardwareIssues: trackAllowHardwareIssues,
      maxPages: trackMaxPages,
      repoDenylistFile,
      issueLedgerFile,
      model,
      effort,
      timeoutMs,
      maxSelfCorrections,
      qualityMode,
      tier: "s-tier",
      client: deps.client || null,
      licenseChecker: deps.licenseChecker || detectRepoLicenseRisk,
      checkBinary: deps.checkBinary,
      gitExec: deps.gitExec,
      executeTasks: deps.executeTasks || defaultExecuteTasks,
      shouldStop: () => Boolean(readStopRequest(campaignDir, env) || deps.shouldStop?.()),
      sleepImpl: deps.sleep,
      now,
      env: trackEnv,
      onLog: (line) => { if (!options.json) process.stderr.write(`${line}\n`) },
    })
    const last = result.last || {}
    if (options.json) {
      if (options.compact && last.status === "planned") {
        stdout(JSON.stringify({
          ok: true,
          repo: last.fullName,
          status: last.status,
          license: last.license || null,
          delivery: last.deliveryMode,
          downgrade: last.deliveryDowngradeReason || undefined,
          workspaces: (last.profile?.workspaces || []).map((w) => ({
            path: w.relPath,
            stack: w.stack,
            ready: w.toolchainReady,
            verify: w.verifyCmd || null,
          })),
          scanned: last.queue?.totalScanned || 0,
          eligible: last.queue?.eligibleCount || 0,
          openPrs: `${last.openPrCount || 0}/${last.maxActivePrsPerRepo || maxActivePrsPerRepo}`,
          skippedSummary: last.queue?.skippedSummary || {},
          topCandidates: (last.queue?.topCandidates || []).slice(0, 5).map((c) => ({
            number: c.number,
            score: c.score,
            ws: c.workspace,
            resuming: c.resuming || undefined,
            title: c.title,
          })),
          summaryFile: last.summaryFile || null,
          nextAction: `node scripts/quality-orchestrator.mjs track ${last.fullName} --once`,
        }) + "\n")
      } else if (options.compact) {
        const snap = buildTrackerStatusSnapshot(campaignDir, { issueLedgerFile, nowMs: (deps.now || Date.now)() })
        stdout(JSON.stringify(compactTrackerSnapshot(snap)) + "\n")
      } else {
        stdout(JSON.stringify(options.trackPlan || options.trackOnce ? last : result, null, 2) + "\n")
      }
    } else if (last.status === "planned") {
      stdout(
        `[quality-orchestrator] track plan repo=${last.fullName} license=${last.license || "unknown"} delivery=${last.deliveryMode}` +
        `${last.deliveryDowngradeReason ? ` (${last.deliveryDowngradeReason})` : ""}` +
        ` workspaces=${last.profile.runnableWorkspaceCount}/${last.profile.workspaces.length}` +
        ` scanned=${last.queue.totalScanned} eligible=${last.queue.eligibleCount} activePrs=${last.openPrCount}\n`,
      )
      for (const ws of last.profile.workspaces) {
        stdout(`  ws ${ws.relPath} [${ws.stack}] ready=${ws.toolchainReady} verify=${ws.verifyCmd || "-"}\n`)
      }
      for (const cand of last.queue.topCandidates) {
        const badge = cand.resuming ? " [RESUMING]" : ""
        stdout(`  #${cand.number}${badge} (score=${cand.score}, ws=${cand.workspace}) ${cand.title}\n`)
      }
      if (last.summaryFile) stdout(`  summary: ${last.summaryFile}\n`)
    } else if (!last.ok) {
      stdout(`[quality-orchestrator] track blocked repo=${last.fullName || parsed.fullName} status=${last.status}: ${last.reason}\n`)
      if (last.summaryFile) stdout(`  summary: ${last.summaryFile}\n`)
    } else {
      stdout(
        `[quality-orchestrator] track repo=${last.fullName} status=${last.status} delivery=${last.deliveryMode}` +
        ` dispatched=${last.dispatchedIssues?.length || 0} feedback=${last.feedbackDispatched || 0}` +
        ` promoted=${last.promoted || 0} cleanedWorktrees=${last.cleanedWorktrees || 0}` +
        ` openPrs=${last.openPrCount}/${last.maxActivePrsPerRepo}\n`,
      )
      if (last.status === "timeout_resumable") {
        stdout(`  resumable timeout detected; resume with: node scripts/quality-orchestrator.mjs track ${last.fullName} --once\n`)
      }
      if (last.summaryFile) stdout(`  summary: ${last.summaryFile}\n`)
    }
    return { exitCode: last.ok ? 0 : 1, result }
  } finally {
    removeStopHandlers()
  }
}

export async function runMissionCommand(options, {
  env = process.env,
  stdout = (s) => process.stdout.write(s),
  deps = {},
} = {}) {
  const action = String(options.missionAction || "inspect").toLowerCase()
  const now = deps.now || Date.now
  const model = options.model || DEFAULT_OPTIONS.qualityRepairModel
  const effort = options.effort || "high"
  const isolation = options.isolation || "container"
  const qualityMode = options.qualityModeExplicit ? options.qualityMode : "strict"
  const shouldVerifySession = options.verifySession !== null && options.verifySession !== undefined
    ? Boolean(options.verifySession)
    : isPirtenModelRef(model)

  if (action === "quickstart") {
    const quickCampaign = options.campaign
      ? resolve(options.campaign)
      : (options.missionSimulate ? "" : resolveDefaultCampaignDir({
          ...options,
          trackRepo: options.trackRepo || ".",
          missionGoal: options.missionGoal || "quickstart",
        }))
    const quickDenylist = resolve(
      options.repoDenylist || env?.PIRTEN_REPO_DENYLIST_FILE || resolveDefaultRepoDenylistPath(),
    )
    const res = await runMissionQuickstart({
      repo: options.trackRepo || ".",
      goal: options.missionGoal || "",
      campaignDir: quickCampaign,
      datasetFile: options.discoverDatasetFile || "",
      workerCount: options.missionWorkers ?? options.concurrency ?? DEFAULT_MISSION_WORKERS,
      limit: options.sourceLimit || 6,
      language: options.language || "",
      model,
      effort,
      isolation,
      account: options.accounts?.[0] || "",
      allowCopyleft: Boolean(options.trackAllowCopyleft),
      setupDeps: Boolean(options.missionSetupDeps),
      skipBaselineVerify: Boolean(options.missionSkipBaselineVerify),
      simulate: Boolean(options.missionSimulate),
      gatewayKeyFile: options.gatewayKeyFile || "",
      apiKeyFile: options.apiKeyFile ? resolve(options.apiKeyFile) : "",
      workerApiKeyFiles: resolveCliWorkerApiKeyFiles(options.workerApiKeyFiles),
      accountId: Object.keys(options.workerApiKeyFiles || {}).length
        ? ""
        : (options.accounts?.[0] ? normalizeAccountKeyId(options.accounts[0], "--account") : ""),
      accountProfile: options.browserProfile || "",
      repoDenylistFile: quickDenylist,
      client: deps.client || null,
      licenseChecker: deps.licenseChecker || detectRepoLicenseRisk,
      checkBinary: deps.checkBinary,
      runShell: deps.runShell,
      gitExec: deps.gitExec,
      now,
      env,
      onLog: (line) => { if (!options.json) process.stderr.write(`${line}\n`) },
    })
    if (options.json) {
      stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    } else if (res.simulate) {
      stdout(`[quality-orchestrator] mission quickstart --simulate ok=${res.ok}\n`)
      for (const item of res.timeline || []) {
        stdout(`  [${item.ok ? "PASS" : "FAIL"}] ${item.stage}: ${item.summary}\n`)
      }
      stdout(`  summary: ${res.summaryFile}\n`)
      stdout(`  memory:  ${res.memoryFile}\n`)
    } else if (!res.ok) {
      stdout(`[quality-orchestrator] mission quickstart blocked (${res.status}): ${res.reason}\n`)
    } else {
      stdout(`[quality-orchestrator] mission quickstart ready repo=${res.repo} campaign=${res.campaignDir}\n`)
      stdout(`  workers=${res.workers.length} discovered=${res.discoveredCount} queued=${res.queuedCount} rejected=${res.rejectedCount} selfVerify=${res.environment?.workerCanSelfVerify}\n`)
      for (const t of res.topTasks || []) {
        stdout(`  - ${t.id} [${t.workstream}] ${t.title}\n`)
      }
      stdout(`\n--- 复制下方提示词到主会话 Leader（DeepSeek / Claude / GPT）即可直接开跑 ---\n\n${res.leaderPrompt}\n`)
    }
    return { exitCode: res.ok ? 0 : 1, result: res }
  }

  if (action === "prompt") {
    const promptText = buildUnattendedMissionPrompt({
      repo: options.trackRepo || "",
      goal: options.missionGoal || "",
      campaignDir: options.campaign || "",
      workerCount: options.missionWorkers ?? options.concurrency ?? DEFAULT_MISSION_WORKERS,
      workerModel: model,
      account: options.accounts?.[0] || "",
    })
    if (options.json) stdout(JSON.stringify({ ok: true, prompt: promptText }, null, options.compact ? 0 : 2) + "\n")
    else stdout(promptText + "\n")
    return { exitCode: 0, prompt: promptText }
  }

  if (action === "discover") {
    const rawTarget = String(options.trackRepo || "").trim()
    const datasetFileArg = String(options.discoverDatasetFile || "").trim()
      || (rawTarget && /\.(?:jsonl|json)$/i.test(rawTarget) && existsSync(rawTarget) ? rawTarget : "")
    const isLocalDir = Boolean(rawTarget && !datasetFileArg && existsSync(rawTarget))
    const rawSource = String(options.discoverSource || "auto").toLowerCase()
    if (!["auto", "github", "hotspots", "both", "swe-dataset"].includes(rawSource)) {
      throw new Error(`Invalid --source "${options.discoverSource}"; expected auto | github | hotspots | both | swe-dataset`)
    }
    const effectiveSource = rawSource === "auto"
      ? (datasetFileArg ? "swe-dataset" : (isLocalDir ? "hotspots" : "github"))
      : rawSource
    const discoverDenylist = resolve(
      options.repoDenylist || env?.PIRTEN_REPO_DENYLIST_FILE || resolveDefaultRepoDenylistPath(),
    )
    const issueLedger = options.issueLedger ? resolve(options.issueLedger) : ""
    const combinedTasks = []
    let githubReport = null
    let hotspotReport = null
    let sweReport = null

    if (effectiveSource === "swe-dataset") {
      if (!datasetFileArg) {
        throw new Error("mission discover --source swe-dataset requires --file <dataset.json|dataset.jsonl> (or positional file path)")
      }
      const completedIds = []
      if (options.campaign) {
        const existingMission = loadMissionState(resolve(options.campaign))
        for (const c of existingMission?.completedTasks || []) {
          if (c?.id) completedIds.push(c.id)
        }
      }
      sweReport = importSweDatasetTasks({
        filePath: datasetFileArg,
        repoFilter: options.discoverRepoFilter || "",
        language: options.language || "",
        difficulty: options.discoverDifficulty || "",
        minFiles: options.discoverMinFiles || 1,
        limit: options.sourceLimit || 10,
        completedIds,
      })
      combinedTasks.push(...sweReport.tasks)
    }

    if (effectiveSource === "github" || effectiveSource === "both") {
      const explicitRepos = [
        ...(Array.isArray(options.repos) ? options.repos : []),
        ...(!isLocalDir && rawTarget ? [rawTarget] : []),
      ]
      githubReport = await discoverGithubComplexIssues({
        repos: explicitRepos,
        language: options.language || "",
        maxRepos: options.discoverMaxRepos || 5,
        maxIssuesPerRepo: options.sourceLimit || 4,
        maxPages: options.trackMaxPages ?? 2,
        includeEnhancements: !Boolean(options.discoverNoEnhancements),
        minComplexity: options.discoverMinComplexity || "medium",
        excludeLabels: options.trackExcludeLabels || [],
        requiredLabels: options.issueLabels || [],
        repoDenylistFile: discoverDenylist,
        issueLedgerFile: issueLedger,
        client: deps.client || null,
        now,
        env,
        onLog: (line) => { if (!options.json) process.stderr.write(`${line}\n`) },
      })
      combinedTasks.push(...githubReport.tasks)
    }

    if (effectiveSource === "hotspots" || effectiveSource === "both") {
      let localTarget = isLocalDir ? resolve(rawTarget) : ""
      if (!localTarget && options.campaign) {
        const existingMission = loadMissionState(resolve(options.campaign))
        if (existingMission?.sourceRepoDir && existsSync(existingMission.sourceRepoDir)) {
          localTarget = existingMission.sourceRepoDir
        }
      }
      if (!localTarget) {
        throw new Error("mission discover --source hotspots requires a local repository path or an initialized --campaign")
      }
      hotspotReport = discoverRepoHotspots({
        repoPath: localTarget,
        subsystems: options.trackSubsystems || [],
        maxTasks: options.sourceLimit || 6,
        minHotspotLines: options.discoverMinLines || 180,
        checkBinary: deps.checkBinary,
        gitExec: deps.gitExec,
        env,
      })
      combinedTasks.push(...hotspotReport.tasks)
    }

    const report = {
      ok: true,
      source: effectiveSource,
      totalTasks: combinedTasks.length,
      ...(githubReport ? { github: { scannedRepos: githubReport.scannedRepos, repos: githubReport.repos } } : {}),
      ...(hotspotReport ? { hotspots: hotspotReport.hotspots, inventory: hotspotReport.inventory, workspaces: hotspotReport.workspaces } : {}),
      ...(sweReport ? { sweDataset: { filePath: sweReport.filePath, totalRecords: sweReport.totalRecords, matchedCount: sweReport.matchedCount, filteredOut: sweReport.filteredOut } } : {}),
      tasks: combinedTasks,
    }

    if (options.out) {
      report.outFile = writeDiscoveredTasksFile(options.out, report)
    }
    if (options.discoverEnqueue) {
      if (!options.campaign) throw new Error("--enqueue requires --campaign <dir>")
      report.enqueued = enqueueMissionTasks({
        campaignDir: resolve(options.campaign),
        tasks: combinedTasks,
        now,
      })
    }

    if (options.json) {
      const payload = options.compact
        ? {
            ok: true,
            source: report.source,
            totalTasks: report.totalTasks,
            outFile: report.outFile || undefined,
            enqueued: report.enqueued ? { added: report.enqueued.addedCount, skipped: report.enqueued.skippedCount, queued: report.enqueued.queuedCount } : undefined,
            repos: githubReport?.repos?.map((r) => ({ repo: r.repo, lang: r.language, selected: r.selectedIssues, workstreams: r.workstreams.length })) || undefined,
            inventory: hotspotReport?.inventory || undefined,
            tasks: combinedTasks.map((t) => ({
              id: t.id,
              repo: t.repo || undefined,
              ws: t.workstream,
              branch: t.branch,
              phase: t.phase || 1,
              complexity: t.complexity,
              issue: t.issueNumber || undefined,
              baseCommit: t.baseCommit || undefined,
              scope: t.scope?.length ? t.scope : undefined,
              dependsOn: t.dependsOn?.length ? t.dependsOn : undefined,
              files: t.targetFiles || t.fileMentions || undefined,
              title: t.title,
            })),
          }
        : report
      stdout(JSON.stringify(payload, null, options.compact ? 0 : 2) + "\n")
    } else {
      stdout(`[quality-orchestrator] mission discover source=${report.source} tasks=${report.totalTasks}\n`)
      for (const t of combinedTasks.slice(0, 15)) {
        stdout(`  [${t.complexity || "high"}] ${t.id} (ws=${t.workstream}, p${t.phase || 1}) ${t.title}\n`)
      }
      if (report.outFile) stdout(`  out: ${report.outFile}\n`)
      if (report.enqueued) stdout(`  enqueued: added=${report.enqueued.addedCount} skipped=${report.enqueued.skippedCount} queued=${report.enqueued.queuedCount}\n`)
    }
    return { exitCode: 0, result: report }
  }

  const campaignDir = resolve(options.campaign)
  const repoDenylistFile = resolve(
    options.repoDenylist || env?.PIRTEN_REPO_DENYLIST_FILE || resolveDefaultRepoDenylistPath(),
  )

  let selectedAccount = null
  const hasAccounts = (Array.isArray(options.accounts) && options.accounts.length > 0) || Boolean(options.allAccounts)
  if (hasAccounts) {
    const hasStandaloneKeys = Boolean(String(options.apiKeyFile || "").trim())
      || Object.keys(options.workerApiKeyFiles || {}).length > 0
    if (hasStandaloneKeys) {
      selectedAccount = {
        id: options.accounts?.[0] ? normalizeAccountKeyId(options.accounts[0], "--account") : "",
        profile: options.browserProfile || "",
        authTokenFile: options.authTokenFile ? resolve(options.authTokenFile) : "",
        gatewayKeyFile: options.gatewayKeyFile ? resolve(options.gatewayKeyFile) : "",
        apiKeyFile: options.apiKeyFile ? resolve(options.apiKeyFile) : "",
      }
    } else {
    const loadProfiles = deps.loadProfiles || loadAccountProfilesOption
    const discovered = loadProfiles({ pluginOptionsFile: options.pluginOptionsFile || "", env }) || {}
    const pausedKeys = resolveEffectivePausedKeys(
      { pluginOptionsFile: options.pluginOptionsFile || "" },
      { env, loadProfiles, loadPausedKeys: deps.loadPausedKeys, allowAutoDiscovery: true },
    )
    if (options.allAccounts) {
      const entries = Object.entries(discovered).filter(([id]) => !isAccountKeyPaused(id, pausedKeys))
      if (!entries.length) throw new Error("no active (non-paused) mapped accounts available for mission")
      const [id, profile] = entries[0]
      selectedAccount = { id, profile, gatewayKeyFile: findGatewayKeyInDir(options.gatewayKeysDir, id) || "" }
    } else {
      const resolved = resolveProfileEntryFromMap(options.accounts[0], discovered)
      const pausedMatch = isAccountKeyPaused(resolved.id, pausedKeys)
      if (pausedMatch) throw new Error(`account "${resolved.id}" is paused in pausedKeys (${pausedMatch})`)
      selectedAccount = {
        id: resolved.id,
        profile: options.browserProfile || resolved.profile || "",
        authTokenFile: options.authTokenFile ? resolve(options.authTokenFile) : "",
        gatewayKeyFile: options.gatewayKeyFile ? resolve(options.gatewayKeyFile) : (findGatewayKeyInDir(options.gatewayKeysDir, resolved.id) || ""),
      }
    }
    }
  }

  const defaultInspectSession = async ({ sessionId, codexHome, cwd }) => {
    return inspectCodexSessionStatus({ codexHome, sessionId, cwd })
  }

  const defaultExecWorker = async ({
    mode: workerMode,
    sessionId,
    prompt,
    cwd,
    codexHome,
    model: m,
    codexModel,
    effort: eff,
    sandbox,
    timeoutMs: tMs,
    env: wEnv,
    isolation: workerIsolation,
    gatewayKeyFile: workerGatewayKeyFile,
    standaloneRuntime,
  }) => {
    assertContainerWorkerIsolation(workerIsolation, isolation)
    return runContainerCodexWorker({
      mode: workerMode,
      sessionId,
      prompt,
      model: codexModel || m,
      effort: eff,
      cwd,
      codexHome,
      env: wEnv,
      timeoutMs: tMs,
      gatewayKeyFile: workerGatewayKeyFile || selectedAccount?.gatewayKeyFile || options.gatewayKeyFile || "",
      standaloneRuntime,
    })
  }

  const defaultSpawnDetachedWorker = async ({ campaignDir: cDir, workerId, jobFile, logFile }) => {
    mkdirSync(dirname(logFile), { recursive: true })
    const logFd = openSync(logFile, "a")
    try {
      const child = spawn(
        process.execPath,
        [fileURLToPath(import.meta.url), "mission", "_run-worker", "--campaign", cDir, "--worker", workerId, "--job-file", jobFile],
        {
          cwd: cDir,
          env,
          detached: true,
          windowsHide: true,
          stdio: ["ignore", logFd, logFd],
        },
      )
      child.unref()
      return { pid: child.pid }
    } finally {
      closeSync(logFd)
    }
  }

  if (action === "_run-worker") {
    const jobFile = options.missionJobFile || join(campaignDir, "workers", options.missionWorkerIds[0] || "", "pending-job.json")
    const job = readJsonIfExists(jobFile)
    if (!job) throw new Error(`Missing mission worker job file: ${jobFile}`)
    const res = await executeSingleMissionWorkerTurn({
      campaignDir: job.campaignDir || campaignDir,
      workerId: job.workerId || options.missionWorkerIds[0],
      mode: job.mode || "assign",
      prompt: job.prompt,
      task: job.task || null,
      reuseSessionOverride: job.reuseSessionOverride ?? null,
      resetDirty: Boolean(job.resetDirty),
      runVerify: job.runVerify ?? "auto",
      timeoutMs: job.timeoutMs || 30 * 60 * 1000,
      apiKeyFile: job.apiKeyFile || "",
      execWorker: deps.execWorker || defaultExecWorker,
      inspectSession: deps.inspectSession || defaultInspectSession,
      runShell: deps.runShell,
      gitExec: deps.gitExec,
      now,
      env,
    })
    try { unlinkSync(jobFile) } catch {}
    return { exitCode: res.turnExitCode === 0 && !res.turnTimedOut ? 0 : 1, result: res }
  }

  if (action === "init") {
    let initialTasks = []
    if (options.missionTasksFile) {
      const raw = JSON.parse(readFileSync(resolve(options.missionTasksFile), "utf8"))
      initialTasks = Array.isArray(raw) ? raw : (Array.isArray(raw?.tasks) ? raw.tasks : [])
    }
    const res = await initMission({
      repo: options.trackRepo,
      goal: options.missionGoal,
      campaignDir,
      workerCount: options.missionWorkers ?? options.concurrency ?? DEFAULT_MISSION_WORKERS,
      model,
      effort,
      isolation,
      allowCopyleft: Boolean(options.trackAllowCopyleft),
      fixedWorkers: Boolean(options.missionFixedWorkers),
      setupDeps: Boolean(options.missionSetupDeps),
      skipBaselineVerify: Boolean(options.missionSkipBaselineVerify),
      maxRounds: options.rounds ?? 0,
      sessionReuseMaxAssistants: options.missionSessionReuseMaxAssistants ?? DEFAULT_SESSION_REUSE_MAX_ASSISTANTS,
      sessionReuseMaxUsers: options.missionSessionReuseMaxUsers ?? DEFAULT_SESSION_REUSE_MAX_USERS,
      initialTasks,
      gatewayKeyFile: selectedAccount?.gatewayKeyFile || options.gatewayKeyFile || "",
      apiKeyFile: options.apiKeyFile ? resolve(options.apiKeyFile) : (selectedAccount?.apiKeyFile || ""),
      workerApiKeyFiles: resolveCliWorkerApiKeyFiles(options.workerApiKeyFiles),
      accountId: Object.keys(options.workerApiKeyFiles || {}).length ? "" : (selectedAccount?.id || ""),
      accountProfile: selectedAccount?.profile || options.browserProfile || "",
      repoDenylistFile,
      client: deps.client || null,
      licenseChecker: deps.licenseChecker || detectRepoLicenseRisk,
      checkBinary: deps.checkBinary,
      gitExec: deps.gitExec,
      now,
      env,
      onLog: (line) => { if (!options.json) process.stderr.write(`${line}\n`) },
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else if (!res.ok) stdout(`[quality-orchestrator] mission init blocked (${res.status}): ${res.reason}\n`)
    else stdout(`[quality-orchestrator] mission init id=${res.id} repo=${res.repo} workers=${res.workers.length} campaign=${res.campaignDir}\n`)
    return { exitCode: res.ok ? 0 : 1, result: res }
  }

  if (action === "enqueue") {
    let tasks = []
    if (options.missionTasksFile) {
      const raw = JSON.parse(readFileSync(resolve(options.missionTasksFile), "utf8"))
      tasks = Array.isArray(raw) ? raw : (Array.isArray(raw?.tasks) ? raw.tasks : [])
    } else if (options.missionTitle) {
      tasks = [{
        id: options.missionTaskId || undefined,
        title: options.missionTitle,
        workstream: options.missionWorkstream || undefined,
        branch: options.missionBranch || undefined,
        workspace: options.missionWorkspace || undefined,
        verifyCmd: options.missionVerifyCmd,
        issueNumber: options.trackIssues[0] || null,
        scope: options.missionScope,
        dependsOn: options.missionDependsOn,
        baseCommit: options.missionBaseCommit || undefined,
        reuseSession: options.missionReuseSession,
      }]
    } else {
      throw new Error("mission enqueue requires --tasks-file <json> or --title \"...\"")
    }
    const res = enqueueMissionTasks({
      campaignDir,
      tasks,
      allowLowComplexity: Boolean(options.leaderAllowLowComplexity),
      now,
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else {
      stdout(`[quality-orchestrator] mission enqueue added=${res.addedCount} skipped=${res.skippedCount} rejected=${res.rejectedCount} queued=${res.queuedCount}\n`)
      for (const r of res.rejected || []) {
        stdout(`  rejected ${r.id} (${r.violations.join(",")}): ${r.reason}\n`)
      }
    }
    return { exitCode: res.ok ? 0 : 1, result: res }
  }

  if (action === "assign" || action === "reply") {
    let assignments = []
    if (options.leaderBatchFile) {
      const raw = JSON.parse(readFileSync(resolve(options.leaderBatchFile), "utf8"))
      assignments = Array.isArray(raw) ? raw : (Array.isArray(raw?.assignments) ? raw.assignments : (Array.isArray(raw?.items) ? raw.items : []))
    } else {
      const promptText = options.leaderPromptFile
        ? readFileSync(resolve(options.leaderPromptFile), "utf8").trim()
        : String(options.leaderPrompt || "").trim()
      assignments = [{
        workerId: options.missionWorkerIds[0] || undefined,
        taskId: options.missionTaskId || undefined,
        title: options.missionTitle || undefined,
        workstream: options.missionWorkstream || undefined,
        branch: options.missionBranch || undefined,
        workspace: options.missionWorkspace || undefined,
        verifyCmd: options.missionVerifyCmd,
        scope: options.missionScope,
        dependsOn: options.missionDependsOn,
        baseCommit: options.missionBaseCommit || undefined,
        reuseSession: options.missionReuseSession,
        prompt: promptText,
      }]
    }
    const res = await dispatchMissionWorkers({
      campaignDir,
      mode: action,
      assignments,
      asyncMode: Boolean(options.missionAsync),
      allowSimilar: Boolean(options.leaderAllowSimilar),
      allowNewWhileAtRisk: Boolean(options.leaderAllowNewWhileAtRisk),
      allowLowComplexity: Boolean(options.leaderAllowLowComplexity),
      allowScopeOverlap: Boolean(options.missionAllowScopeOverlap),
      allowUnmetDeps: Boolean(options.missionAllowUnmetDeps),
      resetDirty: Boolean(options.missionResetDirty),
      runVerify: options.leaderVerify,
      timeoutMs: options.timeoutMs || 30 * 60 * 1000,
      apiKeyFile: options.apiKeyFile ? resolve(options.apiKeyFile) : "",
      workerApiKeyFiles: resolveCliWorkerApiKeyFiles(options.workerApiKeyFiles),
      spawnDetachedWorker: deps.spawnDetachedWorker || defaultSpawnDetachedWorker,
      execWorker: deps.execWorker || defaultExecWorker,
      inspectSession: deps.inspectSession || defaultInspectSession,
      runShell: deps.runShell,
      gitExec: deps.gitExec,
      now,
      env,
      onLog: (line) => { if (!options.json) process.stderr.write(`${line}\n`) },
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else if (res.async) {
      stdout(`[quality-orchestrator] mission ${action} --async launched=${res.launched.map((l) => `${l.workerId}(pid=${l.pid || "?"})`).join(", ")}\n`)
    } else {
      stdout(`[quality-orchestrator] mission ${action} ok=${res.ok} workers=${res.results.length}\n`)
      for (const r of res.results) {
        stdout(`  ${r.workerId} task=${r.taskId} reuseSession=${r.reuseDecision?.reuseSession} turn=${r.turnCount} files=${r.files.total} u=${r.sessionMetrics.meaningfulUserTurns} a=${r.sessionMetrics.assistantTurns} next=${r.recommendedNextAction}\n`)
      }
    }
    return { exitCode: res.ok ? 0 : 1, result: res }
  }

  if (action === "inspect") {
    const res = await inspectMission({
      campaignDir,
      workerIds: options.missionWorkerIds,
      includeDiff: Boolean(options.leaderIncludeDiff),
      stallWarnMs: options.stallWarnMs,
      inspectSession: deps.inspectSession || defaultInspectSession,
      pidAlive: deps.pidAlive,
      gitExec: deps.gitExec,
      now,
      env,
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else {
      stdout(`[quality-orchestrator] mission ${res.repo} status=${res.status} rounds=${res.roundCount} backlog=${res.backlogCount} completed=${res.completedCount}\n`)
      for (const w of res.workers) {
        const stallTag = w.stalled ? " [STALLED]" : ""
        stdout(`  ${w.workerId} [${w.state}/${w.livePhase}]${stallTag} task=${w.taskId || "-"} branch=${w.branch || "-"} u/a=${w.sessionMetrics.meaningfulUserTurns}/${w.sessionMetrics.assistantTurns} reuse=${w.sessionReuse.reuseSession ? "warm_session" : "warm_wt"} next=${w.recommendedNextAction}\n`)
      }
    }
    return { exitCode: 0, result: res }
  }

  if (action === "wait") {
    const res = await waitForMissionEvent({
      campaignDir,
      waitAll: Boolean(options.missionWaitAll),
      pollMs: options.pollMs || DEFAULT_WAIT_POLL_MS,
      timeoutMs: options.timeoutMs || DEFAULT_WAIT_TIMEOUT_MS,
      stallWarnMs: options.stallWarnMs,
      inspectSession: deps.inspectSession || defaultInspectSession,
      pidAlive: deps.pidAlive,
      sleepImpl: deps.sleep,
      gitExec: deps.gitExec,
      now,
      env,
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else stdout(`[quality-orchestrator] mission wait event=${res.event} waited=${Math.round(res.waitedMs / 1000)}s\n`)
    return { exitCode: 0, result: res }
  }

  if (action === "complete") {
    const workerId = options.missionWorkerIds[0]
    if (!workerId) throw new Error("mission complete requires --worker <worker-id>")
    const defaultRemoteCheck = shouldVerifySession && qualityMode === "strict"
      ? async ({ sessionId, model: wModel, sessionMetrics }) => {
          const auth = resolvePirtenAuthToken({
            browserProfile: selectedAccount?.profile || options.browserProfile || "",
            authTokenFile: selectedAccount?.authTokenFile || options.authTokenFile || "",
            env,
          })
          return checkRemoteQuality({
            sessionId,
            model: wModel,
            finishedAt: sessionMetrics?.finishedAt || new Date(now()).toISOString(),
            assistantTurns: sessionMetrics?.assistantTurns ?? null,
            userTurns: sessionMetrics?.realUserTurns ?? null,
            token: auth?.token || "",
            accountSource: auth?.source || "",
          })
        }
      : null
    const res = await completeMissionTask({
      campaignDir,
      workerId,
      commit: options.commitChanges !== false,
      keepSessionOpen: options.missionKeepSession,
      summary: options.leaderPrSummary || "",
      lesson: options.missionLesson || "",
      lessonKind: options.missionLessonKind || "convention",
      forceFinalize: Boolean(options.leaderForceFinalize),
      submitPr: Boolean(options.submitPr),
      prDraft: !Boolean(options.prReady),
      verifySession: shouldVerifySession,
      qualityMode,
      inspectSession: deps.inspectSession || defaultInspectSession,
      checkRemoteQuality: deps.checkRemoteQuality || defaultRemoteCheck,
      runShell: deps.runShell,
      submitPrImpl: deps.submitPrImpl,
      client: deps.client || null,
      gitExec: deps.gitExec,
      now,
      env,
      onLog: (line) => { if (!options.json) process.stderr.write(`${line}\n`) },
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else stdout(`[quality-orchestrator] mission complete ${workerId} ok=${res.ok} status=${res.status}${res.reason ? ` (${res.reason})` : ""}\n`)
    return { exitCode: res.ok ? 0 : 1, result: res }
  }

  if (action === "stop") {
    const res = stopMission({ campaignDir, reason: options.reason, now })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else stdout(`[quality-orchestrator] mission stop requested: ${res.reason}\n`)
    return { exitCode: 0, result: res }
  }

  if (action === "resume") {
    const res = await resumeMission({
      campaignDir,
      inspectSession: deps.inspectSession || defaultInspectSession,
      gitExec: deps.gitExec,
      now,
      env,
    })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else stdout(`[quality-orchestrator] mission resumed status=${res.status} reply=${res.nextActions.replyWorkers.join(",") || "-"} idle=${res.nextActions.idleWorkers.join(",") || "-"}\n`)
    return { exitCode: 0, result: res }
  }

  if (action === "memory") {
    const memAction = String(options.missionMemoryAction || "list").toLowerCase()
    if (memAction === "add") {
      const res = addMissionMemory({
        campaignDir,
        kind: options.missionMemoryKind || "convention",
        text: options.missionMemoryText || options.reason || "",
        scope: options.missionScope,
        source: options.missionWorkerIds[0] || "leader",
        now,
      })
      if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
      else stdout(`[quality-orchestrator] mission memory ${res.added ? "added" : "updated"} [${res.entry.kind}] ${res.entry.text}\n`)
      return { exitCode: 0, result: res }
    }
    const res = listMissionMemory(campaignDir, { kind: options.missionMemoryKind || "" })
    if (options.json) stdout(JSON.stringify(res, null, options.compact ? 0 : 2) + "\n")
    else {
      stdout(`[quality-orchestrator] mission memory entries=${res.total} (${res.markdownFile})\n`)
      for (const e of res.entries) stdout(`  [${e.kind}] ${e.text}\n`)
    }
    return { exitCode: 0, result: res }
  }

  if (action === "summary") {
    const generated = writeMissionSummary(campaignDir, { nowMs: now() })
    if (options.json) stdout(JSON.stringify({ ok: true, filePath: generated.filePath, mission: loadMissionState(campaignDir) }, null, options.compact ? 0 : 2) + "\n")
    else stdout(generated.markdown)
    return { exitCode: 0, result: generated }
  }

  throw new Error(`Unsupported mission action: ${action}`)
}

async function main(argv = process.argv.slice(2)) {
  const options = parseOrchestratorCli(argv)
  if (options.help) {
    printOrchestratorHelp()
    return 0
  }
  if (options.command === "denylist") {
    const res = runDenylistCommand(options)
    return res.exitCode
  }
  if (options.command === "track") {
    const res = await runTrackCommand(options)
    return res.exitCode
  }
  if (options.command === "mission") {
    const res = await runMissionCommand(options)
    return res.exitCode
  }
  if (options.command === "pr-status" || options.command === "pr-promote" || options.command === "pr-feedback" || options.command === "pr-report") {
    const res = await runPrLifecycleCommand(options)
    return res.exitCode
  }
  if (options.command === "plan") {
    const config = await loadCliConfig(options)
    const report = planCampaign({ config, env: process.env })
    if (options.json) {
      if (options.compact) {
        process.stdout.write(JSON.stringify({
          ok: report.ok,
          campaignDir: report.campaignDir,
          tier: report.tier,
          mode: report.qualityMode,
          preset: report.preset,
          isolation: report.isolation,
          concurrency: report.concurrency,
          accounts: report.accounts.map((a) => `${a.id}:${a.profile || "none"}`),
          catalog: report.catalog ? `${report.catalog.ready}r/${report.catalog.candidate}c/${report.catalog.rejected}x` : null,
          repairPrior: report.repairPriorSessions,
          errors: report.errors,
        }) + "\n")
      } else {
        process.stdout.write(JSON.stringify(report, null, 2) + "\n")
      }
    } else {
      const accountList = report.accounts.map((a) => `${a.id}(${a.profile || "no-profile"})`).join(", ") || "none"
      process.stdout.write(
        `[quality-orchestrator] plan ok=${report.ok} tier=${report.tier} mode=${report.qualityMode} ` +
        `preset=${report.preset} isolation=${report.isolation} concurrency=${report.concurrency}/${report.maxConcurrency} ` +
        `accounts=[${accountList}]${report.errors.length ? ` errors=${report.errors.join("; ")}` : ""}\n`,
      )
    }
    return report.ok ? 0 : 1
  }
  if (options.command === "watch") {
    const watched = await watchCampaign({
      campaignDir: options.campaign,
      intervalMs: options.intervalMs,
      stallWarnMs: options.stallWarnMs,
      untilDone: options.untilDone,
      compact: options.compact,
      json: options.json,
    })
    return watched.exitCode
  }
  if (options.command === "status") {
    const state = loadCampaignState(options.campaign)
    if (!state) {
      if (options.json) process.stdout.write(JSON.stringify({ status: "missing" }) + "\n")
      else process.stdout.write(`[quality-orchestrator] no state at ${join(resolve(options.campaign), STATE_FILE)}\n`)
      return 1
    }
    if (options.json) {
      if (options.compact) {
        process.stdout.write(JSON.stringify(compactProgressSnapshot(state, { stallWarnMs: options.stallWarnMs })) + "\n")
      } else {
        process.stdout.write(JSON.stringify(progressSnapshot(state, { stallWarnMs: options.stallWarnMs }), null, 2) + "\n")
      }
    } else {
      const snapshot = progressSnapshot(state, { stallWarnMs: options.stallWarnMs })
      process.stdout.write(`${formatHumanProgressLine(snapshot)}\n`)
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
      assertLockHeld(lock)
      saveCampaignState(state.campaignDir, state)
      if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n")
      else {
        const caches = Object.entries(result.removedBuildCacheBytes)
          .map(([tool, bytes]) => `${tool}=${(bytes / 1024 ** 2).toFixed(1)}MiB`).join(",")
        process.stdout.write(
          `[quality-orchestrator] cleanup removedRepos=${result.removedRepos.length} ` +
          `removedTempFiles=${result.removedTempFiles.length} skippedProtected=${result.skippedProtected} ` +
          `buildCaches=${result.buildCachesSkipped || caches || "none"} ` +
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
