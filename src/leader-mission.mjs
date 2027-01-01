import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

import { isPirtenModelRef } from "./agent-sessions.mjs"
import {
  deepSanitizeEnv,
  prepareIsolatedCodexHome,
  readGatewayApiKeyFile,
  resolveGatewayPort,
  validateIsolationWorkspace,
} from "./container-sandbox.mjs"
import {
  createGithubClient,
  parseRepoFullName,
  submitIssuePr,
  validatePrDiff,
} from "./issue-farming.mjs"
import {
  collectWorktreeDiff,
  collectWorktreeSnapshot,
  DEFAULT_S_TIER_COMPLEX_MIN_FILES,
  DEFAULT_S_TIER_COMPLEX_MIN_SOURCE_FILES,
  DEFAULT_S_TIER_COMPLEX_MIN_TEST_FILES,
  DEFAULT_S_TIER_MIN_ASSISTANTS,
  DEFAULT_S_TIER_MIN_USER_TURNS,
  DEFAULT_WORKER_STALL_WARN_MS,
  evaluateTaskDispatchComplexity,
  evaluateWorkerCheckpoint,
  validateLeaderPrompt,
} from "./issue-leader.mjs"

export { evaluateTaskDispatchComplexity }
import {
  buildRepoProfile,
  defaultCheckBinary,
  ensureRepoMirror,
  ensureStandaloneWorktree,
  saveRepoProfile,
} from "./issue-tracker.mjs"
import {
  discoverGithubComplexIssues,
  discoverRepoHotspots,
  importSweDatasetTasks,
} from "./mission-discover.mjs"
import { DEFAULT_OPTIONS } from "./options.mjs"
import { classifyRepoDenyReason, getDeniedRepoEntry, loadRepoDenylist, recordDeniedRepo } from "./repo-policy.mjs"
import { resolvePirtenApiKeyBinding, standaloneCodexModel, startPirtenRuntimeServer } from "./runtime.mjs"

export const MISSION_STATE_VERSION = 1
export const DEFAULT_MISSION_WORKERS = 2
export const MAX_MISSION_WORKERS = 8
export const DEFAULT_SESSION_REUSE_MAX_ASSISTANTS = 65
export const DEFAULT_SESSION_REUSE_MAX_USERS = 8
export const DEFAULT_WAIT_POLL_MS = 2_000
export const DEFAULT_WAIT_TIMEOUT_MS = 15 * 60 * 1000
export const MISSION_SUMMARY_FILE = "MISSION-SUMMARY.md"
export const MISSION_MEMORY_FILE = "memory.json"
export const MISSION_MEMORY_MD = "MEMORY.md"
const VALID_MEMORY_KINDS = new Set(["env", "verify", "convention", "pitfall", "architecture"])
const STOP_FILE = "stop.request"

function isObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function normalizeWorkerApiKeyFiles(raw, workerCount) {
  const out = {}
  if (!isObject(raw)) return out
  for (const [workerId, file] of Object.entries(raw)) {
    if (!/^worker-\d+$/.test(workerId)) throw new Error(`invalid worker id in workerApiKeyFiles: ${workerId}`)
    if (Number(workerId.slice("worker-".length)) > workerCount) {
      throw new Error(`workerApiKeyFiles references unknown worker "${workerId}"`)
    }
    const rawFile = String(file || "").trim()
    if (rawFile) out[workerId] = resolve(rawFile)
  }
  return out
}

function writeJsonAtomic(filePath, data) {
  const abs = resolve(filePath)
  mkdirSync(dirname(abs), { recursive: true })
  const tmp = `${abs}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8")
  renameSync(tmp, abs)
}

function readJsonIfExists(filePath) {
  if (!filePath || !existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, "utf8"))
  } catch {
    return null
  }
}

function slugify(value, maxLen = 40) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen) || "task"
}

function defaultGitExec(cwd, args, { gitBin = "git", env = process.env, timeoutMs = 120_000 } = {}) {
  return execFileSync(gitBin, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
}

function addGitExcludeEntry(worktreePath, rel, { gitExec, gitBin, env }) {
  const rawPath = String(gitExec(worktreePath, ["rev-parse", "--git-path", "info/exclude"], { gitBin, env, timeoutMs: 10_000 }) || "").trim()
  if (!rawPath) return
  const excludePath = resolve(worktreePath, rawPath)
  let current = ""
  try {
    current = readFileSync(excludePath, "utf8")
  } catch {}
  const pattern = `/${rel}`
  if (current.split(/\r?\n/).includes(pattern)) return
  mkdirSync(dirname(excludePath), { recursive: true })
  writeFileSync(excludePath, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${pattern}\n`, "utf8")
}

function defaultRunShell(command, { cwd, env = process.env, timeoutMs = 180_000 } = {}) {
  const cleanEnv = { ...(env || process.env) }
  delete cleanEnv.NODE_TEST_CONTEXT
  const res = spawnSync(command, {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    shell: true,
    windowsHide: true,
  })
  return {
    status: typeof res.status === "number" ? res.status : (res.error ? 1 : 0),
    stdout: String(res.stdout || ""),
    stderr: String(res.stderr || ""),
    timedOut: Boolean(res.error?.code === "ETIMEDOUT"),
  }
}

export function isProcessAlive(pid) {
  const num = Number(pid)
  if (!Number.isSafeInteger(num) || num <= 0) return false
  try {
    process.kill(num, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
  }
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, Math.max(10, Number(ms) || 100)))
}

function missionFilePath(campaignDir) {
  return join(resolve(campaignDir), "mission.json")
}

function workerDirPath(campaignDir, workerId) {
  return join(resolve(campaignDir), "workers", workerId)
}

function workerStatePath(campaignDir, workerId) {
  return join(workerDirPath(campaignDir, workerId), "worker.json")
}

function missionPromptsPath(campaignDir) {
  return join(resolve(campaignDir), "leader-prompts.json")
}

function loadMissionPrompts(campaignDir) {
  const doc = readJsonIfExists(missionPromptsPath(campaignDir))
  return Array.isArray(doc?.prompts) ? doc.prompts : []
}

function recordMissionPrompt(campaignDir, entry) {
  const list = loadMissionPrompts(campaignDir)
  list.push(entry)
  writeJsonAtomic(missionPromptsPath(campaignDir), {
    version: 1,
    updatedAt: entry.recordedAt,
    prompts: list.slice(-500),
  })
}

function missionMemoryPath(campaignDir) {
  return join(resolve(campaignDir), MISSION_MEMORY_FILE)
}

export function loadMissionMemory(campaignDir) {
  const doc = readJsonIfExists(missionMemoryPath(campaignDir))
  return Array.isArray(doc?.entries) ? doc.entries : []
}

export function renderMissionMemoryMarkdown(entries = [], repo = "") {
  const lines = [
    `# Project Memory${repo ? ` · ${repo}` : ""}`,
    "",
    "Verified repository conventions, environment quirks, and pitfalls shared across Workers.",
    "",
  ]
  if (!entries.length) {
    lines.push("_No recorded lessons yet._", "")
    return lines.join("\n")
  }
  for (const e of entries) {
    const scopeStr = Array.isArray(e.scope) && e.scope.length ? ` (${e.scope.join(", ")})` : ""
    lines.push(`- **[${e.kind}]**${scopeStr} ${e.text} _(${e.source || "leader"}, ${String(e.recordedAt || "").slice(0, 10)})_`)
  }
  lines.push("")
  return lines.join("\n")
}

export function addMissionMemory({
  campaignDir,
  kind = "convention",
  text,
  scope = [],
  source = "leader",
  now = Date.now,
} = {}) {
  const absCampaign = resolve(campaignDir)
  const cleanText = String(text || "").replace(/\s+/g, " ").trim()
  if (!cleanText || cleanText.length < 6) {
    throw new Error("Memory entry requires a concise non-empty --text (>= 6 chars)")
  }
  const normKind = VALID_MEMORY_KINDS.has(String(kind || "").trim().toLowerCase())
    ? String(kind).trim().toLowerCase()
    : "convention"
  const normScope = normalizeScopeList(scope)
  const nowIso = new Date(now()).toISOString()
  const entries = loadMissionMemory(absCampaign)
  const dedupKey = `${normKind}::${cleanText.toLowerCase()}`
  const existing = entries.find((e) => `${e.kind}::${String(e.text || "").toLowerCase()}` === dedupKey)
  if (existing) {
    existing.recordedAt = nowIso
    if (normScope.length) existing.scope = [...new Set([...(existing.scope || []), ...normScope])]
    writeJsonAtomic(missionMemoryPath(absCampaign), { version: 1, updatedAt: nowIso, entries: entries.slice(-60) })
    const mission = loadMissionState(absCampaign)
    writeFileSync(join(absCampaign, MISSION_MEMORY_MD), renderMissionMemoryMarkdown(entries.slice(-60), mission?.repo || ""), "utf8")
    return { ok: true, added: false, entry: existing, total: entries.length }
  }
  const entry = {
    id: `mem-${createHash("sha256").update(`${dedupKey}:${nowIso}`).digest("hex").slice(0, 8)}`,
    kind: normKind,
    text: cleanText.slice(0, 400),
    scope: normScope,
    source: String(source || "leader").trim(),
    recordedAt: nowIso,
  }
  const nextEntries = [...entries, entry].slice(-60)
  writeJsonAtomic(missionMemoryPath(absCampaign), { version: 1, updatedAt: nowIso, entries: nextEntries })
  const mission = loadMissionState(absCampaign)
  writeFileSync(join(absCampaign, MISSION_MEMORY_MD), renderMissionMemoryMarkdown(nextEntries, mission?.repo || ""), "utf8")
  return { ok: true, added: true, entry, total: nextEntries.length }
}

export function listMissionMemory(campaignDir, { kind = "" } = {}) {
  const absCampaign = resolve(campaignDir)
  const normKind = String(kind || "").trim().toLowerCase()
  const entries = loadMissionMemory(absCampaign)
  const filtered = normKind ? entries.filter((e) => e.kind === normKind) : entries
  return {
    ok: true,
    campaignDir: absCampaign,
    memoryFile: missionMemoryPath(absCampaign),
    markdownFile: join(absCampaign, MISSION_MEMORY_MD),
    total: filtered.length,
    entries: filtered,
  }
}

// ---------------------------------------------------------------------------
// 0.5 DAG Dependencies, Disjoint Scope Guard, Diagnostics & Merge Readiness
// ---------------------------------------------------------------------------

export function normalizeScopeList(rawScope = [], fallbackFiles = []) {
  const list = Array.isArray(rawScope) && rawScope.length
    ? rawScope
    : (Array.isArray(fallbackFiles) ? fallbackFiles : [])
  const out = new Set()
  for (const item of list) {
    const clean = String(item || "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "")
    if (clean) out.add(clean)
  }
  return [...out]
}

export function scopesOverlap(scopeA = [], scopeB = []) {
  const aList = normalizeScopeList(scopeA)
  const bList = normalizeScopeList(scopeB)
  if (!aList.length || !bList.length) return { overlap: false, pairs: [] }
  const pairs = []
  for (const a of aList) {
    for (const b of bList) {
      const wildcard = a === "*" || a === "." || b === "*" || b === "."
      if (wildcard || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        pairs.push([a, b])
      }
    }
  }
  return { overlap: pairs.length > 0, pairs }
}

export function evaluateTaskScheduling(mission, workers = []) {
  const completedIds = new Set([
    ...(mission?.completedTasks || []).map((t) => t.id),
    ...(mission?.tasks || []).filter((t) => t.status === "completed").map((t) => t.id),
  ])
  const taskById = new Map((mission?.tasks || []).map((t) => [t.id, t]))
  const activeWorkers = (workers || [])
    .filter((w) => w && (w.state === "running" || (w.currentTaskId && w.state !== "idle")))
    .map((w) => {
      const t = taskById.get(w.currentTaskId)
      return {
        workerId: w.workerId,
        taskId: w.currentTaskId,
        workstream: w.workstream || t?.workstream || null,
        scope: normalizeScopeList(t?.scope || w.currentTaskScope || [], t?.targetFiles || []),
      }
    })

  const runnable = []
  const blockedByDeps = []
  const blockedByScope = []
  const queued = (mission?.tasks || [])
    .filter((t) => t.status === "queued")
    .slice()
    .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0))

  for (const task of queued) {
    const unmetDeps = (Array.isArray(task.dependsOn) ? task.dependsOn : []).filter((dep) => !completedIds.has(dep))
    if (unmetDeps.length > 0) {
      blockedByDeps.push({ taskId: task.id, title: task.title, unmetDeps })
      continue
    }
    const taskScope = normalizeScopeList(task.scope || [], task.targetFiles || [])
    const conflicts = []
    if (taskScope.length > 0) {
      for (const aw of activeWorkers) {
        if (aw.workstream && task.workstream && aw.workstream === task.workstream) continue
        const ov = scopesOverlap(taskScope, aw.scope)
        if (ov.overlap) {
          conflicts.push({ workerId: aw.workerId, taskId: aw.taskId, pairs: ov.pairs.slice(0, 4) })
        }
      }
    }
    if (conflicts.length > 0) {
      blockedByScope.push({ taskId: task.id, title: task.title, conflicts })
      continue
    }
    runnable.push(task)
  }

  return { runnable, blockedByDeps, blockedByScope }
}

const UNINTENDED_FILE_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|\.env(?:\.[^/]+)?|\.DS_Store|Thumbs\.db)$|(?:^|\/)(?:dist|build|coverage|__pycache__)\//i

export function extractVerifyDiagnostics(outputText = "", changedFiles = []) {
  const lines = String(outputText || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const failedTests = []
  const errorHighlights = []
  const seenTests = new Set()
  const seenErrs = new Set()

  for (const line of lines) {
    if (
      /^(?:not ok \d+|✖ |✕ |FAIL\s+|FAILED\s+|---\s+FAIL:|test\s+\S+\s+\.\.\.\s+FAILED)/i.test(line)
      && !seenTests.has(line)
    ) {
      seenTests.add(line)
      failedTests.push(line.slice(0, 180))
    } else if (
      /(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|error TS\d+|panic:|E\s+assert\b|Expected:|Received:|Error:)/i.test(line)
      && !seenErrs.has(line)
    ) {
      seenErrs.add(line)
      errorHighlights.push(line.slice(0, 200))
    }
    if (failedTests.length >= 10 && errorHighlights.length >= 8) break
  }

  const unintendedFiles = (Array.isArray(changedFiles) ? changedFiles : [])
    .filter((f) => UNINTENDED_FILE_RE.test(String(f || "").replace(/\\/g, "/")))

  return {
    failedTests: failedTests.slice(0, 10),
    errorHighlights: errorHighlights.slice(0, 8),
    unintendedFiles,
    hasIssues: failedTests.length > 0 || errorHighlights.length > 0 || unintendedFiles.length > 0,
  }
}

export function checkBranchMergeReadiness(worktreePath, baseRef, {
  baseRepoDir = "",
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
} = {}) {
  if (!worktreePath || !baseRef || !existsSync(worktreePath)) {
    return { status: "unknown", ahead: 0, behind: 0, conflictFiles: [] }
  }
  let baseRevision = baseRef
  let fetchedRef = ""
  if (baseRepoDir && existsSync(baseRepoDir)) {
    fetchedRef = "refs/tmp-base-sync/head"
    try {
      gitExec(worktreePath, ["fetch", "--no-tags", "--no-write-fetch-head", baseRepoDir, `+${baseRef}:${fetchedRef}`], {
        gitBin, env, timeoutMs: 30_000,
      })
      baseRevision = String(gitExec(worktreePath, ["rev-parse", fetchedRef], { gitBin, env, timeoutMs: 10_000 }) || "").trim() || baseRef
    } catch {
      baseRevision = baseRef
    }
  }
  try {
    let ahead = 0
    let behind = 0
    try {
      const counts = String(
        gitExec(worktreePath, ["rev-list", "--left-right", "--count", `${baseRevision}...HEAD`], { gitBin, env, timeoutMs: 10_000 }) || "",
      ).trim()
      const parts = counts.split(/\s+/).map(Number)
      if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
        behind = parts[0]
        ahead = parts[1]
      }
    } catch {
      return { status: "unknown", ahead: 0, behind: 0, conflictFiles: [] }
    }
    if (behind === 0) {
      return { status: "clean", ahead, behind: 0, conflictFiles: [] }
    }
    // Zero-mutation merge-conflict check using git merge-tree --write-tree (Git >= 2.38)
    try {
      const res = spawnSync(gitBin, ["merge-tree", "--write-tree", baseRevision, "HEAD"], {
        cwd: worktreePath,
        encoding: "utf8",
        env,
        timeout: 15_000,
        windowsHide: true,
      })
      if (res.status === 0) {
        return { status: "behind", ahead, behind, conflictFiles: [] }
      }
      const combined = `${res.stdout || ""}\n${res.stderr || ""}`
      if (/CONFLICT/i.test(combined)) {
        const conflictFiles = []
        const re = /CONFLICT \([^)]+\): .*? in ([^\r\n]+)/g
        let m
        while ((m = re.exec(combined)) !== null) {
          const file = m[1].trim()
          if (file && !conflictFiles.includes(file)) conflictFiles.push(file)
        }
        return { status: "conflict", ahead, behind, conflictFiles }
      }
      return { status: "behind", ahead, behind, conflictFiles: [] }
    } catch {
      return { status: "behind", ahead, behind, conflictFiles: [] }
    }
  } finally {
    if (fetchedRef) {
      try {
        gitExec(worktreePath, ["update-ref", "-d", fetchedRef], { gitBin, env, timeoutMs: 10_000 })
      } catch {}
    }
  }
}

export function detectRepoToolchain(repoDir, workspaceRelPath = ".") {
  const normWs = String(workspaceRelPath || ".").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "."
  const targetDir = normWs === "." ? repoDir : join(repoDir, normWs)
  if (!targetDir || !existsSync(targetDir)) {
    return { stack: "unknown", manifest: null, suggestedSetupCmd: null, depsPresent: true }
  }
  if (existsSync(join(targetDir, "package.json"))) {
    const depsPresent = existsSync(join(targetDir, "node_modules")) || existsSync(join(repoDir, "node_modules"))
    if (existsSync(join(targetDir, "pnpm-lock.yaml"))) {
      return { stack: "node", manifest: "pnpm-lock.yaml", suggestedSetupCmd: "pnpm install --frozen-lockfile", depsPresent }
    }
    if (existsSync(join(targetDir, "yarn.lock"))) {
      return { stack: "node", manifest: "yarn.lock", suggestedSetupCmd: "yarn install --frozen-lockfile", depsPresent }
    }
    if (existsSync(join(targetDir, "package-lock.json"))) {
      return { stack: "node", manifest: "package-lock.json", suggestedSetupCmd: "npm ci", depsPresent }
    }
    return { stack: "node", manifest: "package.json", suggestedSetupCmd: "npm install", depsPresent }
  }
  if (existsSync(join(targetDir, "go.mod"))) {
    return { stack: "go", manifest: "go.mod", suggestedSetupCmd: "go mod download", depsPresent: true }
  }
  if (existsSync(join(targetDir, "Cargo.toml"))) {
    return { stack: "rust", manifest: "Cargo.toml", suggestedSetupCmd: "cargo fetch", depsPresent: true }
  }
  if (existsSync(join(targetDir, "pyproject.toml")) || existsSync(join(targetDir, "requirements.txt"))) {
    const depsPresent = existsSync(join(targetDir, ".venv")) || existsSync(join(targetDir, "venv"))
      || existsSync(join(repoDir, ".venv")) || existsSync(join(repoDir, "venv"))
    if (existsSync(join(targetDir, "uv.lock"))) {
      return { stack: "python", manifest: "uv.lock", suggestedSetupCmd: "uv sync", depsPresent }
    }
    if (existsSync(join(targetDir, "requirements.txt"))) {
      return { stack: "python", manifest: "requirements.txt", suggestedSetupCmd: "pip install -r requirements.txt", depsPresent }
    }
    return { stack: "python", manifest: "pyproject.toml", suggestedSetupCmd: "pip install -e .", depsPresent }
  }
  return { stack: "unknown", manifest: null, suggestedSetupCmd: null, depsPresent: true }
}

export function loadMissionState(campaignDir) {
  return readJsonIfExists(missionFilePath(campaignDir))
}

export function saveMissionState(campaignDir, state) {
  writeJsonAtomic(missionFilePath(campaignDir), state)
}

export function loadWorkerState(campaignDir, workerId) {
  return readJsonIfExists(workerStatePath(campaignDir, workerId))
}

export function saveWorkerState(campaignDir, workerId, state) {
  writeJsonAtomic(workerStatePath(campaignDir, workerId), state)
}

function listWorkerIds(campaignDir, mission = null) {
  if (Array.isArray(mission?.workerIds) && mission.workerIds.length) return [...mission.workerIds]
  const dir = join(resolve(campaignDir), "workers")
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^worker-\d+$/.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]))
}

function compactOutput(stdout, stderr, maxChars = 2400) {
  const combined = [String(stdout || "").trim(), String(stderr || "").trim()].filter(Boolean).join("\n")
  if (combined.length <= maxChars) return combined
  return `... [truncated]\n${combined.slice(-maxChars)}`
}

// ---------------------------------------------------------------------------
// 1. Worker Reuse Policy (Warm Worktree + Smart Session Continuity)
// ---------------------------------------------------------------------------

function isWorkerAtRiskShortSession(workerState) {
  if (!workerState?.sessionId || !isPirtenModelRef(workerState.model)) return false
  const u = Number(workerState.sessionUserTurns ?? workerState.turnCount ?? 0)
  const a = Number(workerState.sessionAssistantTurns ?? 0)
  return u < DEFAULT_S_TIER_MIN_USER_TURNS || a < DEFAULT_S_TIER_MIN_ASSISTANTS
}

function assertMissionEnvironmentReady(mission) {
  const environment = mission?.environment
  const baseline = environment?.baselineVerify
  const baselineFailed = Boolean(
    baseline
    && (baseline.ok === false || baseline.timedOut || Number(baseline.exitCode || 0) !== 0),
  )
  if (!baselineFailed && environment?.workerCanSelfVerify !== false) return
  const command = baseline?.command || mission?.defaultWorkspace?.verifyCmd || "verifyCmd"
  const exit = baseline?.exitCode !== undefined ? ` exit=${baseline.exitCode}` : ""
  const setup = environment?.toolchain?.suggestedSetupCmd
    ? ` Setup hint: ${environment.toolchain.suggestedSetupCmd}.`
    : ""
  const excerpt = String(baseline?.outputExcerpt || "").replace(/\s+/g, " ").trim().slice(-500)
  throw new Error(
    `Worker environment preflight blocked mission dispatch (worker_environment_not_ready):`
    + ` baseline \`${command}\`${exit} failed.${setup}${excerpt ? ` ${excerpt}` : ""}`
    + " Fix the environment and re-run mission init/preflight before assigning Workers.",
  )
}

export function evaluateWorkerReuse(workerState, nextTask = {}, {
  fixedWorkers = true,
  sessionReuseMaxAssistants = DEFAULT_SESSION_REUSE_MAX_ASSISTANTS,
  sessionReuseMaxUsers = DEFAULT_SESSION_REUSE_MAX_USERS,
} = {}) {
  const maxA = Math.max(15, Number(sessionReuseMaxAssistants) || DEFAULT_SESSION_REUSE_MAX_ASSISTANTS)
  const maxU = Math.max(2, Number(sessionReuseMaxUsers) || DEFAULT_SESSION_REUSE_MAX_USERS)
  const curA = Number(workerState?.sessionAssistantTurns || 0)
  const curU = Number(workerState?.sessionUserTurns || 0)
  const remainingAssistants = Math.max(0, maxA - curA)
  const remainingUsers = Math.max(0, maxU - curU)

  if (!workerState?.sessionId) {
    return {
      reuseWorktree: true,
      reuseSession: false,
      mustRescueShortSession: false,
      reason: "no_active_session",
      remainingAssistants: maxA,
      remainingUsers: maxU,
    }
  }
  if (nextTask?.reuseSession === false) {
    return {
      reuseWorktree: true,
      reuseSession: false,
      mustRescueShortSession: false,
      reason: "explicit_fresh_session",
      remainingAssistants,
      remainingUsers,
    }
  }
  if (["turn_failed", "timeout_resumable", "stalled"].includes(workerState.state) || Number(workerState.unmatchedToolCalls || 0) > 0) {
    return {
      reuseWorktree: true,
      reuseSession: false,
      mustRescueShortSession: false,
      reason: `previous_session_unhealthy:${workerState.state}`,
      remainingAssistants,
      remainingUsers,
    }
  }
  // Short-Session Rescue: if an open Pirten session is still below the S-tier floor (u<2 or a<15),
  // ALWAYS rescue it by reusing the live sessionId instead of abandoning a guaranteed low-quality session!
  if (isWorkerAtRiskShortSession(workerState)) {
    return {
      reuseWorktree: true,
      reuseSession: true,
      mustRescueShortSession: true,
      reason: `under_threshold_session_rescue:u=${curU}/${DEFAULT_S_TIER_MIN_USER_TURNS},a=${curA}/${DEFAULT_S_TIER_MIN_ASSISTANTS}`,
      remainingAssistants,
      remainingUsers,
    }
  }
  if (curA >= maxA) {
    return {
      reuseWorktree: true,
      reuseSession: false,
      mustRescueShortSession: false,
      reason: `session_assistant_budget_reached:${curA}/${maxA}`,
      remainingAssistants: 0,
      remainingUsers,
    }
  }
  if (curU >= maxU) {
    return {
      reuseWorktree: true,
      reuseSession: false,
      mustRescueShortSession: false,
      reason: `session_user_budget_reached:${curU}/${maxU}`,
      remainingAssistants,
      remainingUsers: 0,
    }
  }

  // Fixed Persistent Worker Mode (default): keep the fixed Worker's live sessionId continuously
  // across tasks/branches until it hits the healthy retirement window (maxA/maxU).
  if (fixedWorkers) {
    return {
      reuseWorktree: true,
      reuseSession: true,
      mustRescueShortSession: false,
      reason: `fixed_worker_continuous_session:u=${curU}/${maxU},a=${curA}/${maxA}`,
      remainingAssistants,
      remainingUsers,
    }
  }

  const sameWorkstream = Boolean(
    nextTask?.workstream
    && workerState.workstream
    && String(nextTask.workstream).toLowerCase() === String(workerState.workstream).toLowerCase(),
  )
  const sameBranch = Boolean(
    nextTask?.branch
    && workerState.branch
    && String(nextTask.branch) === String(workerState.branch),
  )
  const forceContinue = nextTask?.reuseSession === true || nextTask?.continueSession === true

  if (forceContinue || sameWorkstream || sameBranch) {
    return {
      reuseWorktree: true,
      reuseSession: true,
      mustRescueShortSession: false,
      reason: forceContinue
        ? "explicit_session_reuse"
        : (sameWorkstream ? `same_workstream:${workerState.workstream}` : `same_branch:${workerState.branch}`),
      remainingAssistants,
      remainingUsers,
    }
  }

  return {
    reuseWorktree: true,
    reuseSession: false,
    mustRescueShortSession: false,
    reason: "different_workstream_rotate_session_keep_warm_worktree",
    remainingAssistants,
    remainingUsers,
  }
}

export function bootstrapWorktreeEnvironment({
  sourceRepoDir = "",
  depSourceDir = "",
  worktreePath,
  workspaceRelPath = ".",
  verifyCmd = null,
  repoType = "github",
  allowHostLinks = true,
  setupDeps = false,
  skipBaselineVerify = false,
  runShell = defaultRunShell,
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
} = {}) {
  const linkedDeps = []
  const normWs = String(workspaceRelPath || ".").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "."
  const linkOrigin = depSourceDir || (repoType === "local" ? sourceRepoDir : "")
  if (linkOrigin && existsSync(linkOrigin) && existsSync(worktreePath) && resolve(linkOrigin) !== resolve(worktreePath)) {
    const candidates = ["node_modules", ".venv", "venv"]
    if (normWs !== ".") candidates.push(`${normWs}/node_modules`, `${normWs}/.venv`)
    for (const rel of candidates) {
      const srcPath = join(linkOrigin, rel)
      const dstPath = join(worktreePath, rel)
      if (!existsSync(srcPath) || existsSync(dstPath)) continue
      try {
        // Only link paths that git explicitly ignores (append "/" so directory-only .gitignore rules like "node_modules/" match before creation!)
        gitExec(worktreePath, ["check-ignore", "-q", `${rel}/`], { gitBin, env, timeoutMs: 10_000 })
      } catch {
        continue
      }
      try {
        mkdirSync(dirname(dstPath), { recursive: true })
        if (!allowHostLinks) {
          try {
            cpSync(srcPath, dstPath, { recursive: true, verbatimSymlinks: true })
            if (existsSync(dstPath)) linkedDeps.push(rel)
          } catch {
            rmSync(dstPath, { recursive: true, force: true })
          }
          continue
        }
        // A symlink is not a directory to Git, so directory-only ignore rules do not match it.
        addGitExcludeEntry(worktreePath, rel, { gitExec, gitBin, env })
        symlinkSync(srcPath, dstPath, process.platform === "win32" ? "junction" : "dir")
        if (existsSync(dstPath)) linkedDeps.push(rel)
      } catch {}
    }
  }

  let toolchain = detectRepoToolchain(worktreePath, normWs)
  let depSetup = null
  if (setupDeps && !toolchain.depsPresent && toolchain.suggestedSetupCmd && existsSync(worktreePath)) {
    const setupCwd = normWs === "." ? worktreePath : join(worktreePath, normWs)
    const sRes = runShell(toolchain.suggestedSetupCmd, { cwd: setupCwd, env, timeoutMs: 180_000 })
    depSetup = {
      command: toolchain.suggestedSetupCmd,
      cwd: normWs,
      exitCode: sRes.status,
      ok: sRes.status === 0 && !sRes.timedOut,
      timedOut: Boolean(sRes.timedOut),
      outputExcerpt: compactOutput(sRes.stdout, sRes.stderr, 1200),
    }
    toolchain = detectRepoToolchain(worktreePath, normWs)
  }

  let baselineVerify = null
  if (verifyCmd && !skipBaselineVerify && existsSync(worktreePath)) {
    const vRes = runShell(verifyCmd, { cwd: worktreePath, env, timeoutMs: 120_000 })
    const outputExcerpt = compactOutput(vRes.stdout, vRes.stderr, 1200)
    baselineVerify = {
      command: verifyCmd,
      exitCode: vRes.status,
      ok: vRes.status === 0 && !vRes.timedOut,
      timedOut: Boolean(vRes.timedOut),
      outputExcerpt,
      diagnostics: vRes.status !== 0 ? extractVerifyDiagnostics(outputExcerpt) : null,
    }
  }

  return {
    toolchain,
    depSetup,
    linkedDeps,
    baselineVerify,
    workerCanSelfVerify: !verifyCmd || skipBaselineVerify || Boolean(baselineVerify?.ok),
  }
}

function ensureWarmWorkerWorktree({
  sourceRepoDir,
  worktreePath,
  branch,
  baseRef,
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
}) {
  const result = ensureStandaloneWorktree({
    sourceRepoDir,
    worktreePath,
    branch,
    baseRef,
    gitBin,
    gitExec,
    env,
  })
  return { worktreePath: result.worktreePath, branch: result.branch, commit: result.commit }
}

// ---------------------------------------------------------------------------
// 2. Mission Initialization (GitHub OR Local Repo + Goal + Warm Worker Pool)
// ---------------------------------------------------------------------------

export async function initMission({
  repo,
  goal,
  campaignDir,
  workerCount = DEFAULT_MISSION_WORKERS,
  model = DEFAULT_OPTIONS.qualityRepairModel,
  effort = "high",
  isolation = "container",
  allowCopyleft = false,
  fixedWorkers = true,
  setupDeps = false,
  skipBaselineVerify = false,
  maxRounds = 0,
  sessionReuseMaxAssistants = DEFAULT_SESSION_REUSE_MAX_ASSISTANTS,
  sessionReuseMaxUsers = DEFAULT_SESSION_REUSE_MAX_USERS,
  initialTasks = [],
  gatewayKeyFile = "",
  apiKeyFile = "",
  workerApiKeyFiles = {},
  accountId = "",
  accountProfile = "",
  repoDenylistFile = "",
  client = null,
  licenseChecker = null,
  checkBinary = defaultCheckBinary,
  runShell = defaultRunShell,
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  const rawRepo = String(repo || "").trim()
  const cleanGoal = String(goal || "").trim()
  if (!rawRepo) throw new Error("mission init requires a repository (owner/repo, GitHub URL, or local git path)")
  if (!cleanGoal || cleanGoal.length < 8) {
    throw new Error("mission init requires a clear --goal describing the target engineering objective (>= 8 chars)")
  }

  const absCampaign = resolve(campaignDir)
  mkdirSync(absCampaign, { recursive: true })
  const count = Math.max(1, Math.min(MAX_MISSION_WORKERS, Math.floor(Number(workerCount)) || DEFAULT_MISSION_WORKERS))
  const nowIso = new Date(now()).toISOString()
  const defaultApiKeyFile = String(apiKeyFile || "").trim() ? resolve(String(apiKeyFile)) : ""
  const perWorkerApiKeyFiles = normalizeWorkerApiKeyFiles(workerApiKeyFiles, count)
  const initialRuntimeBindings = {}
  for (let i = 1; i <= count; i++) {
    const workerId = `worker-${i}`
    const keyFile = perWorkerApiKeyFiles[workerId] || defaultApiKeyFile
    if (!keyFile) continue
    initialRuntimeBindings[workerId] = resolvePirtenApiKeyBinding({
      apiKeyFile: keyFile,
      accountId,
      profile: accountProfile,
      env,
      now,
    }).binding
  }
  if (defaultApiKeyFile || Object.keys(perWorkerApiKeyFiles).length) {
    const missing = []
    for (let i = 1; i <= count; i++) {
      const workerId = `worker-${i}`
      if (!initialRuntimeBindings[workerId]) missing.push(workerId)
    }
    if (missing.length) {
      throw new Error(
        `worker_account_binding_not_ready: missing per-Worker API key file for ${missing.join(", ")}; pass --api-key-file for all workers or map each one with --worker-api-key-file`,
      )
    }
  }

  const isLocalPath = existsSync(rawRepo)
  let repoType = "github"
  let repoFullName = ""
  let repoUrl = ""
  let sourceRepoDir = ""
  let baseRef = "HEAD"
  let defaultBranch = "main"
  let declaredLicense = null

  if (isLocalPath) {
    repoType = "local"
    sourceRepoDir = String(gitExec(resolve(rawRepo), ["rev-parse", "--show-toplevel"], { gitBin, env, timeoutMs: 15_000 }) || "").trim()
    if (!sourceRepoDir) throw new Error(`Not a valid git repository: ${rawRepo}`)
    repoFullName = basename(sourceRepoDir)
    repoUrl = sourceRepoDir
    try {
      defaultBranch = String(gitExec(sourceRepoDir, ["symbolic-ref", "--short", "HEAD"], { gitBin, env, timeoutMs: 15_000 }) || "").trim() || "HEAD"
    } catch {
      defaultBranch = "HEAD"
    }
    baseRef = defaultBranch
  } else {
    const parsed = parseRepoFullName(rawRepo)
    if (!parsed) throw new Error(`Invalid repository specification: ${rawRepo}`)
    repoFullName = parsed.fullName
    repoUrl = `https://github.com/${parsed.fullName}.git`
    const repoKey = `github:${parsed.fullName.toLowerCase()}`
    if (repoDenylistFile) {
      const denied = getDeniedRepoEntry(loadRepoDenylist(repoDenylistFile), repoKey)
      if (denied) {
        return { ok: false, status: "denied", repo: repoFullName, reason: `repository denied (${denied.category}): ${denied.reason}` }
      }
    }
    const gh = client || createGithubClient({ env })
    const upstreamMeta = await gh.getRepo(parsed.owner, parsed.repo).catch(() => null)
    declaredLicense = String(upstreamMeta?.license?.spdx_id || "") || null
    const mirror = ensureRepoMirror({
      repoUrl,
      mirrorDir: join(absCampaign, "mirror"),
      defaultBranch: upstreamMeta?.default_branch || "",
      gitBin,
      gitExec,
      env,
      onLog,
    })
    sourceRepoDir = mirror.mirrorDir
    baseRef = mirror.baseRef
    defaultBranch = upstreamMeta?.default_branch || mirror.baseRef.replace(/^origin\//, "")
  }

  if (typeof licenseChecker === "function") {
    const licRisk = licenseChecker(sourceRepoDir, {
      declaredLicense: declaredLicense || "",
      requireAuthorization: true,
      allowCopyleft: Boolean(allowCopyleft),
    })
    if (licRisk) {
      const denyMatch = classifyRepoDenyReason(licRisk)
      if (repoType === "github" && repoDenylistFile && denyMatch && !/restricted copyleft license/i.test(licRisk)) {
        try {
          recordDeniedRepo(repoDenylistFile, {
            fullName: repoFullName,
            repoUrl,
            category: denyMatch.category,
            reason: denyMatch.reason,
            source: "preflight",
            now,
          })
        } catch {}
      }
      return {
        ok: false,
        status: "license_blocked",
        repo: repoFullName,
        license: declaredLicense,
        reason: /restricted copyleft license/i.test(licRisk)
          ? `${licRisk} (pass --allow-copyleft to explicitly allow this repository)`
          : licRisk,
      }
    }
  }

  const profile = buildRepoProfile(sourceRepoDir, { fullName: repoFullName, checkBinary })
  saveRepoProfile(join(absCampaign, "repo-profile.json"), profile)
  const defaultWs = profile.workspaces.find((w) => w.supported && w.toolchainReady && w.verifyCmd)
    || profile.workspaces[0]
    || { relPath: ".", name: "root", stack: "unknown", verifyCmd: null, extraChecks: [] }

  // Provision warm Worker Pool (persistent worktrees + isolated CODEX_HOME + local dep bootstrap)
  const workerIds = []
  const workers = []
  let poolEnvironment = null
  let firstWorktreePath = ""
  for (let i = 1; i <= count; i++) {
    const workerId = `worker-${i}`
    workerIds.push(workerId)
    const wDir = workerDirPath(absCampaign, workerId)
    const wtPath = join(wDir, "worktree")
    if (i === 1) firstWorktreePath = wtPath
    const codexHome = join(wDir, "isolated-codex-home")
    const tmpDir = join(wDir, "tmp")
    mkdirSync(tmpDir, { recursive: true })
    const initialBranch = `mission/${workerId}`
    const wt = ensureWarmWorkerWorktree({
      sourceRepoDir,
      worktreePath: wtPath,
      branch: initialBranch,
      baseRef,
      gitBin,
      gitExec,
      env,
    })
    const envBoot = bootstrapWorktreeEnvironment({
      sourceRepoDir,
      depSourceDir: repoType === "local" ? sourceRepoDir : (i > 1 ? firstWorktreePath : ""),
      worktreePath: wt.worktreePath,
      workspaceRelPath: defaultWs.relPath,
      verifyCmd: i === 1 ? defaultWs.verifyCmd : null,
      repoType,
      allowHostLinks: isolation !== "container",
      setupDeps: Boolean(setupDeps && i === 1),
      skipBaselineVerify: skipBaselineVerify || i > 1,
      runShell,
      gitBin,
      gitExec,
      env,
    })
    if (i === 1) poolEnvironment = envBoot
    const runtimeBinding = initialRuntimeBindings[workerId] || null
    if (isolation !== "off" && !runtimeBinding) {
      validateIsolationWorkspace(wt.worktreePath)
      prepareIsolatedCodexHome({
        dir: codexHome,
        gatewayBaseOrigin: `http://127.0.0.1:${resolveGatewayPort(env)}`,
        gatewayApiKey: readGatewayApiKeyFile(gatewayKeyFile),
        hostWindows: process.platform === "win32" && isolation === "host",
      })
    }
    const existing = loadWorkerState(absCampaign, workerId)
    const workerState = existing || {
      version: MISSION_STATE_VERSION,
      workerId,
      state: "idle",
      livePhase: "idle",
      pid: null,
      worktreePath: wt.worktreePath,
      codexHome,
      tmpDir,
      branch: wt.branch,
      baseCommit: wt.commit,
      sessionBaseCommit: wt.commit,
      workstream: null,
      currentTaskId: null,
      currentTaskTitle: "",
      workspace: defaultWs.relPath,
      verifyCmd: defaultWs.verifyCmd,
      model,
      effort,
      sessionId: null,
      sessionUserTurns: 0,
      sessionAssistantTurns: 0,
      turnCount: 0,
      unmatchedToolCalls: 0,
      verifyFailureCount: 0,
      completedTaskIds: [],
      sessionRotations: 0,
      sessionReuses: 0,
      worktreeReuses: 0,
      lastVerify: null,
      lastWorkerOutput: "",
      lastWorkerError: null,
      runtimeBinding,
      turns: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    if (runtimeBinding) workerState.runtimeBinding = runtimeBinding
    saveWorkerState(absCampaign, workerId, workerState)
    workers.push({
      workerId,
      state: workerState.state,
      worktreePath: workerState.worktreePath,
      branch: workerState.branch,
      sessionId: workerState.sessionId,
      completedTasks: workerState.completedTaskIds.length,
    })
  }

  const repoSnapshot = collectWorktreeSnapshot(join(workerDirPath(absCampaign, "worker-1"), "worktree"), defaultWs.relPath, {
    gitBin,
    gitExec,
    env,
  })

  const existingMission = loadMissionState(absCampaign)
  const normalizedInitial = normalizeMissionTasks(initialTasks, defaultWs, nowIso)
  const missionId = existingMission?.id || `mission-${slugify(repoFullName, 24)}-${createHash("sha256").update(cleanGoal).digest("hex").slice(0, 6)}`
  const missionState = {
    version: MISSION_STATE_VERSION,
    id: missionId,
    repo: repoFullName,
    repoType,
    repoUrl,
    sourceRepoDir,
    baseRef,
    defaultBranch,
    license: declaredLicense,
    deliveryMode: repoType === "local" ? "local_branch" : profile.deliveryMode,
    goal: cleanGoal,
    campaignDir: absCampaign,
    model,
    effort,
    isolation,
    gatewayKeyFile: gatewayKeyFile || "",
    apiKeyFile: defaultApiKeyFile || "",
    workerApiKeyFiles: perWorkerApiKeyFiles,
    accountId: String(accountId || "").trim(),
    profile: String(accountProfile || "").trim(),
    maxRounds: Math.max(0, Math.floor(Number(maxRounds)) || 0),
    roundCount: Number(existingMission?.roundCount || 0),
    fixedWorkers: existingMission?.fixedWorkers !== undefined ? Boolean(existingMission.fixedWorkers) : Boolean(fixedWorkers),
    sessionReuseMaxAssistants,
    sessionReuseMaxUsers,
    workerCount: count,
    workerIds,
    status: "active",
    defaultWorkspace: defaultWs,
    environment: poolEnvironment,
    tasks: existingMission?.tasks?.length ? existingMission.tasks : normalizedInitial,
    completedTasks: Array.isArray(existingMission?.completedTasks) ? existingMission.completedTasks : [],
    events: [
      ...(Array.isArray(existingMission?.events) ? existingMission.events.slice(-40) : []),
      { at: nowIso, kind: existingMission ? "mission_reinitialized" : "mission_initialized", goal: cleanGoal, workers: count },
    ],
    createdAt: existingMission?.createdAt || nowIso,
    updatedAt: nowIso,
  }
  saveMissionState(absCampaign, missionState)
  // Auto-seed persistent project memory with verified environment / toolchain insights
  if (poolEnvironment?.toolchain?.manifest) {
    try {
      addMissionMemory({
        campaignDir: absCampaign,
        kind: "env",
        text: `Detected stack=${poolEnvironment.toolchain.stack} (${poolEnvironment.toolchain.manifest}); verifyCmd=${defaultWs.verifyCmd || "none"}; depsPresent=${poolEnvironment.toolchain.depsPresent}${poolEnvironment.linkedDeps?.length ? `; linked=${poolEnvironment.linkedDeps.join(",")}` : ""}`,
        source: "bootstrap",
        now,
      })
    } catch {}
  }
  if (poolEnvironment?.baselineVerify && !poolEnvironment.baselineVerify.ok) {
    try {
      addMissionMemory({
        campaignDir: absCampaign,
        kind: "pitfall",
        text: `Baseline verify failed (${poolEnvironment.baselineVerify.command}, exit=${poolEnvironment.baselineVerify.exitCode})${poolEnvironment.toolchain?.suggestedSetupCmd ? `; suggested setup: ${poolEnvironment.toolchain.suggestedSetupCmd}` : ""}`,
        source: "bootstrap",
        now,
      })
    } catch {}
  }
  writeMissionSummary(absCampaign, { nowMs: now() })

  return {
    ok: true,
    status: "initialized",
    id: missionState.id,
    repo: repoFullName,
    repoType,
    goal: cleanGoal,
    campaignDir: absCampaign,
    deliveryMode: missionState.deliveryMode,
    license: declaredLicense,
    workspaces: profile.workspaces.map((w) => ({
      path: w.relPath,
      stack: w.stack,
      ready: w.toolchainReady,
      verifyCmd: w.verifyCmd,
      extraChecks: w.extraChecks || [],
    })),
    workers,
    environment: poolEnvironment,
    backlogCount: missionState.tasks.filter((t) => t.status === "queued").length,
    repoSnapshot,
    summaryFile: join(absCampaign, MISSION_SUMMARY_FILE),
  }
}

function normalizeMissionTasks(rawTasks = [], defaultWs = {}, nowIso = new Date().toISOString(), { dedup = true } = {}) {
  const out = []
  const seen = new Set()
  for (let i = 0; i < (Array.isArray(rawTasks) ? rawTasks.length : 0); i++) {
    const item = rawTasks[i]
    if (!isObject(item)) continue
    const title = String(item.title || "").trim()
    if (!title) continue
    const id = String(item.id || `task-${i + 1}-${slugify(title, 20)}`).trim()
    if (dedup && seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      title,
      workstream: String(item.workstream || slugify(title, 20)).trim(),
      branch: String(item.branch || `mission/${slugify(item.workstream || id, 32)}`).trim(),
      workspace: String(item.workspace || defaultWs.relPath || ".").trim(),
      verifyCmd: item.verifyCmd !== undefined ? (String(item.verifyCmd || "").trim() || null) : (defaultWs.verifyCmd || null),
      issueNumber: Number.isSafeInteger(Number(item.issueNumber)) && Number(item.issueNumber) > 0 ? Number(item.issueNumber) : null,
      priority: Number.isFinite(Number(item.priority)) ? Number(item.priority) : 0,
      complexity: String(item.complexity || "").trim().toLowerCase(),
      dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn.map(String).filter(Boolean) : [],
      scope: normalizeScopeList(item.scope || [], item.targetFiles || item.fileMentions || []),
      baseCommit: String(item.baseCommit || item.base_commit || "").trim() || null,
      failToPass: Array.isArray(item.failToPass) ? item.failToPass.map(String).filter(Boolean) : [],
      notes: String(item.notes || "").trim(),
      reuseSession: item.reuseSession === undefined ? null : Boolean(item.reuseSession),
      status: "queued",
      assignedWorkerId: null,
      createdAt: nowIso,
    })
  }
  return out
}

export function enqueueMissionTasks({ campaignDir, tasks = [], allowLowComplexity = false, now = Date.now } = {}) {
  const absCampaign = resolve(campaignDir)
  const mission = loadMissionState(absCampaign)
  if (!mission) throw new Error(`No mission found at ${absCampaign}; run \`mission init\` first`)
  const nowIso = new Date(now()).toISOString()
  const existingIds = new Set([
    ...(mission.tasks || []).map((t) => t.id),
    ...(mission.completedTasks || []).map((t) => t.id),
  ])
  const existingTitles = new Set([
    ...(mission.tasks || []).map((t) => t.title.toLowerCase()),
    ...(mission.completedTasks || []).map((t) => String(t.title || "").toLowerCase()),
  ])
  const added = []
  const skipped = []
  const rejected = []
  const normalized = normalizeMissionTasks(tasks, mission.defaultWorkspace || {}, nowIso, { dedup: false })
  for (const task of normalized) {
    if (existingIds.has(task.id) || existingTitles.has(task.title.toLowerCase())) {
      skipped.push({ id: task.id, title: task.title, reason: "duplicate_task" })
      continue
    }
    const complexityGate = evaluateTaskDispatchComplexity({
      title: task.title,
      scope: task.scope,
      worktreePath: mission.sourceRepoDir || "",
      verifyCmd: task.verifyCmd,
      complexity: task.complexity,
      isEnqueue: true,
    })
    const openEndedBlocked = complexityGate.violations.includes("open_ended_task")
    if (!complexityGate.ok && (openEndedBlocked || !allowLowComplexity)) {
      rejected.push({
        id: task.id,
        title: task.title,
        violations: complexityGate.violations,
        reason: complexityGate.reason,
      })
      continue
    }
    existingIds.add(task.id)
    existingTitles.add(task.title.toLowerCase())
    mission.tasks.push(task)
    added.push(task)
  }
  mission.updatedAt = nowIso
  saveMissionState(absCampaign, mission)
  writeMissionSummary(absCampaign, { nowMs: now() })
  return {
    ok: rejected.length === 0 || added.length > 0,
    campaignDir: absCampaign,
    addedCount: added.length,
    skippedCount: skipped.length,
    rejectedCount: rejected.length,
    added,
    skipped,
    rejected,
    queuedCount: mission.tasks.filter((t) => t.status === "queued").length,
  }
}

// ---------------------------------------------------------------------------
// 3. Smart Worker Selection, Turn Execution & Detached Async Runner
// ---------------------------------------------------------------------------

function pickBestIdleWorker(mission, workers, task = {}) {
  const idle = workers.filter((w) => w.state === "idle")
  if (!idle.length) return null
  const scored = idle.map((w) => {
    const reuse = evaluateWorkerReuse(w, task, {
      fixedWorkers: mission.fixedWorkers !== false,
      sessionReuseMaxAssistants: mission.sessionReuseMaxAssistants,
      sessionReuseMaxUsers: mission.sessionReuseMaxUsers,
    })
    let score = 0
    if (reuse.mustRescueShortSession) score += 500
    if (reuse.reuseSession) score += 100
    if (task.workstream && w.workstream === task.workstream) score += 50
    // Prefer workers with fewer turns so load stays balanced when not reusing a session
    score -= Number(w.sessionAssistantTurns || 0) * 0.1
    return { worker: w, reuse, score }
  })
  scored.sort((a, b) => b.score - a.score)
  return scored[0]
}

export async function executeSingleMissionWorkerTurn({
  campaignDir,
  workerId,
  mode = "assign",
  prompt,
  task = null,
  reuseSessionOverride = null,
  resetDirty = false,
  runVerify = "auto",
  timeoutMs = 30 * 60 * 1000,
  apiKeyFile = "",
  runtimeOptions = null,
  startRuntime = startPirtenRuntimeServer,
  execWorker,
  inspectSession = null,
  runShell = defaultRunShell,
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  const absCampaign = resolve(campaignDir)
  const mission = loadMissionState(absCampaign)
  if (!mission) throw new Error(`No mission found at ${absCampaign}`)
  const worker = loadWorkerState(absCampaign, workerId)
  if (!worker) throw new Error(`Unknown worker "${workerId}" in mission ${absCampaign}`)
  if (typeof execWorker !== "function") throw new Error("executeSingleMissionWorkerTurn requires execWorker")
  assertMissionEnvironmentReady(mission)
  const promptValidation = validateLeaderPrompt(prompt, {
    turnIndex: Number(worker.turnCount || 0) + 1,
    issueNumber: task?.id || worker.currentTaskId || workerId,
    sameSessionPrompts: Array.isArray(worker.turns) ? worker.turns.map((t) => t.prompt) : [],
  })
  if (!promptValidation.ok) {
    throw new Error(`Prompt rejected for ${workerId} (${promptValidation.violation}): ${promptValidation.reason}`)
  }
  const keyFile = String(
    apiKeyFile
    || worker.runtimeBinding?.apiKeyFile
    || mission.workerApiKeyFiles?.[workerId]
    || mission.apiKeyFile
    || "",
  ).trim()
  let runtimeResolved = null
  if (keyFile) {
    runtimeResolved = resolvePirtenApiKeyBinding({
      apiKeyFile: keyFile,
      accountId: mission.accountId || "",
      profile: worker.runtimeBinding?.profile || mission.profile || "",
      env,
      now,
    })
  }

  const startedMs = now()
  const startedAt = new Date(startedMs).toISOString()
  let reuseDecision = {
    reuseWorktree: true,
    reuseSession: Boolean(worker.sessionId),
    reason: mode === "reply" ? "reply_existing_session" : "new_session",
  }

  if (mode === "assign") {
    const targetTask = task || {
      id: worker.currentTaskId || `task-${Date.now()}`,
      title: worker.currentTaskTitle || mission.goal.slice(0, 72),
      workstream: worker.workstream || workerId,
      branch: worker.branch || `mission/${workerId}`,
      workspace: worker.workspace || mission.defaultWorkspace?.relPath || ".",
      verifyCmd: worker.verifyCmd ?? mission.defaultWorkspace?.verifyCmd ?? null,
      reuseSession: reuseSessionOverride,
    }
    reuseDecision = evaluateWorkerReuse(worker, {
      ...targetTask,
      reuseSession: reuseSessionOverride !== null ? reuseSessionOverride : targetTask.reuseSession,
    }, {
      fixedWorkers: mission.fixedWorkers !== false,
      sessionReuseMaxAssistants: mission.sessionReuseMaxAssistants,
      sessionReuseMaxUsers: mission.sessionReuseMaxUsers,
    })

    let switchedBranchWhileReusing = false
    if (!reuseDecision.reuseSession) {
      // Reuse warm worktree + CODEX_HOME, but rotate to a fresh Codex session.
      const nextBranch = targetTask.branch || `mission/${slugify(targetTask.workstream || targetTask.id, 32)}`
      const sameBranch = nextBranch === worker.branch
      const statusOut = String(gitExec(worker.worktreePath, ["status", "--porcelain"], { gitBin, env }) || "").trim()
      const keepDirtyHandoff = Boolean(statusOut && sameBranch && !resetDirty)
      if (statusOut && !keepDirtyHandoff) {
        if (!resetDirty) {
          throw new Error(`Worker ${workerId} worktree has uncommitted changes; run \`mission complete\` or pass --reset-dirty before switching tasks`)
        }
        gitExec(worker.worktreePath, ["reset", "--hard", "HEAD"], { gitBin, env })
        gitExec(worker.worktreePath, ["clean", "-fd"], { gitBin, env })
      }
      const branchRef = `refs/heads/${nextBranch}`
      let branchExists = false
      try {
        gitExec(worker.worktreePath, ["show-ref", "--verify", "--quiet", branchRef], { gitBin, env })
        branchExists = true
      } catch {}
      if (branchExists) {
        gitExec(worker.worktreePath, ["checkout", nextBranch], { gitBin, env })
      } else {
        const startRef = targetTask.baseCommit || mission.baseRef
        gitExec(worker.worktreePath, ["checkout", "-B", nextBranch, startRef], { gitBin, env })
      }
      const baseCommit = String(gitExec(worker.worktreePath, ["rev-parse", "HEAD"], { gitBin, env }) || "").trim()
      if (worker.sessionId) worker.sessionRotations = Number(worker.sessionRotations || 0) + 1
      if (worker.completedTaskIds?.length) worker.worktreeReuses = Number(worker.worktreeReuses || 0) + 1
      worker.sessionId = null
      worker.sessionUserTurns = 0
      worker.sessionAssistantTurns = 0
      worker.turnCount = 0
      worker.verifyFailureCount = 0
      worker.unmatchedToolCalls = 0
      worker.turns = []
      worker.lastVerify = null
      worker.branch = nextBranch
      worker.baseCommit = baseCommit
      worker.sessionBaseCommit = keepDirtyHandoff && worker.sessionBaseCommit
        ? worker.sessionBaseCommit
        : baseCommit
    } else {
      // Coherent Single-Branch Multi-Stage Continuity:
      // Never silently teleport a live Codex session to a different base branch (which makes prior files vanish!).
      // Keep the fixed Worker building cumulatively on its coherent branch until session retirement.
      const desiredBranch = targetTask.branch || worker.branch
      if (desiredBranch && desiredBranch !== worker.branch && !reuseDecision.mustRescueShortSession) {
        throw new Error(
          `Worker ${workerId} has an active coherent session on branch "${worker.branch}"; keep building cumulatively on "${worker.branch}" (omit/match branch) or run \`mission complete --worker ${workerId} --retire-session\` before starting unrelated branch "${desiredBranch}".`,
        )
      }
      worker.sessionBaseCommit = worker.sessionBaseCommit || worker.baseCommit
      worker.sessionReuses = Number(worker.sessionReuses || 0) + 1
      worker.worktreeReuses = Number(worker.worktreeReuses || 0) + 1
    }

    worker.currentTaskId = targetTask.id
    worker.currentTaskTitle = targetTask.title
    worker.currentTaskScope = normalizeScopeList(targetTask.scope || [], targetTask.targetFiles || [])
    worker.workstream = targetTask.workstream || worker.workstream || workerId
    worker.workspace = targetTask.workspace || worker.workspace || "."
    worker.verifyCmd = targetTask.verifyCmd !== undefined ? targetTask.verifyCmd : worker.verifyCmd
  } else if (mode === "reply") {
    if (!worker.sessionId) {
      throw new Error(`Worker ${workerId} has no active session to reply to; use \`mission assign\` first`)
    }
  }

  const nextTurnIndex = Number(worker.turnCount || 0) + 1
  const workerMode = worker.sessionId ? "resume" : "exec"
  const effectiveModel = worker.model || mission.model || DEFAULT_OPTIONS.qualityRepairModel
  const effectiveEffort = worker.effort || mission.effort || "high"

  let runtimeHandle = null
  let runtimeBinding = runtimeResolved?.binding || worker.runtimeBinding || null
  let workerEnv
  let execRes
  try {
    if (runtimeResolved) {
      runtimeHandle = await startRuntime({
        port: 0,
        host: mission.isolation === "container" ? "0.0.0.0" : "127.0.0.1",
        apiKey: runtimeResolved.apiKey,
        stateDir: join(workerDirPath(absCampaign, workerId), "runtime-state"),
        options: runtimeOptions || {},
        env,
      })
      runtimeBinding = {
        ...runtimeResolved.binding,
        runtimeVersion: runtimeHandle?.version || null,
        runtimeUrl: runtimeHandle?.url || "",
        runtimePort: runtimeHandle?.port || null,
      }
    }
    const codexModel = runtimeHandle ? standaloneCodexModel(effectiveModel) : effectiveModel
    if (mission.isolation !== "off" || runtimeHandle) {
      if (mission.isolation !== "off") validateIsolationWorkspace(worker.worktreePath)
      prepareIsolatedCodexHome({
        dir: worker.codexHome,
        gatewayBaseOrigin: runtimeHandle?.url || `http://127.0.0.1:${resolveGatewayPort(env)}`,
        gatewayApiKey: runtimeHandle?.clientToken || readGatewayApiKeyFile(mission.gatewayKeyFile),
        hostWindows: process.platform === "win32" && mission.isolation === "host",
        model: codexModel,
        providerId: runtimeHandle ? "pirten-longrun" : "magpie",
        includeHostModelCatalog: !runtimeHandle,
      })
    }
    workerEnv = mission.isolation !== "off"
      ? deepSanitizeEnv(env, { isolatedCodexHome: worker.codexHome, isolatedTmpDir: worker.tmpDir })
      : { ...env, CODEX_HOME: worker.codexHome }
    if (runtimeBinding) worker.runtimeBinding = runtimeBinding

    // Persist live running state before spawning Worker
    worker.state = "running"
    worker.livePhase = `worker_running_turn_${nextTurnIndex}`
    worker.pid = process.pid
    worker.turnStartedAt = startedAt
    worker.updatedAt = startedAt
    saveWorkerState(absCampaign, workerId, worker)

    onLog(`[leader-mission] ${workerId} task=${worker.currentTaskId} ${workerMode} turn=${nextTurnIndex} reuseSession=${reuseDecision.reuseSession}`)
    execRes = await execWorker({
      mode: workerMode,
      sessionId: worker.sessionId || null,
      prompt,
      cwd: worker.worktreePath,
      codexHome: worker.codexHome,
      model: effectiveModel,
      codexModel,
      effort: effectiveEffort,
      sandbox: "workspace-write",
      timeoutMs,
      env: workerEnv,
      workerId,
      taskId: worker.currentTaskId,
      turnIndex: nextTurnIndex,
      isolation: mission.isolation,
      gatewayKeyFile: mission.gatewayKeyFile || "",
      standaloneRuntime: runtimeHandle
        ? { port: runtimeHandle.port, clientToken: runtimeHandle.clientToken }
        : null,
    })
  } finally {
    await runtimeHandle?.close?.()
  }

  const finishedMs = now()
  const finishedAt = new Date(finishedMs).toISOString()
  const sessionId = execRes?.sessionId || worker.sessionId || null
  const workerOutput = String(execRes?.stdout || execRes?.output || "").trim()
  const workerStderr = String(execRes?.stderr || "").trim()
  const exitCode = Number.isInteger(execRes?.status) ? execRes.status : (execRes?.exitCode ?? 0)
  const timedOut = Boolean(execRes?.timedOut)

  const diffNow = collectWorktreeDiff(worker.worktreePath, { gitBin, gitExec, env, maxDiffChars: 0 })
  const shouldVerify = Boolean(
    worker.verifyCmd
    && !timedOut
    && exitCode === 0
    && (runVerify === true || (runVerify === "auto" && !diffNow.clean)),
  )
  let verifyResult = worker.lastVerify || null
  if (shouldVerify) {
    onLog(`[leader-mission] ${workerId} verify: ${worker.verifyCmd}`)
    const vRes = await runShell(worker.verifyCmd, {
      cwd: worker.worktreePath,
      env: workerEnv,
      timeoutMs: Math.min(timeoutMs, 10 * 60 * 1000),
    })
    verifyResult = {
      command: worker.verifyCmd,
      exitCode: vRes.status,
      passed: vRes.status === 0 && !vRes.timedOut,
      timedOut: Boolean(vRes.timedOut),
      outputExcerpt: compactOutput(vRes.stdout, vRes.stderr),
      checkedAt: new Date(now()).toISOString(),
    }
    if (!verifyResult.passed) worker.verifyFailureCount = Number(worker.verifyFailureCount || 0) + 1
  }

  let sessionMetrics = null
  if (typeof inspectSession === "function" && sessionId) {
    try {
      sessionMetrics = await inspectSession({ sessionId, codexHome: worker.codexHome, cwd: worker.worktreePath })
    } catch {}
  }

  const turnEntry = {
    turnIndex: nextTurnIndex,
    taskId: worker.currentTaskId,
    mode: workerMode,
    reuseSession: reuseDecision.reuseSession,
    prompt,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedMs - startedMs),
    exitCode,
    timedOut,
    runtimeBinding,
    workerOutputTail: workerOutput.slice(-2400),
    verifyPassed: verifyResult ? verifyResult.passed : null,
  }
  worker.turns = [...(Array.isArray(worker.turns) ? worker.turns : []), turnEntry]
  worker.sessionId = sessionId
  worker.turnCount = worker.turns.length
  worker.sessionUserTurns = Number(sessionMetrics?.meaningfulUserTurns ?? sessionMetrics?.realUserTurns ?? worker.turnCount)
  worker.sessionAssistantTurns = Number(sessionMetrics?.assistantTurns ?? worker.sessionAssistantTurns ?? 0)
  worker.unmatchedToolCalls = Number(sessionMetrics?.unmatchedToolCalls ?? 0)
  worker.pid = null
  worker.state = timedOut ? "timeout_resumable" : (exitCode !== 0 ? "turn_failed" : "awaiting_leader")
  worker.livePhase = timedOut ? "timeout_resumable" : (exitCode !== 0 ? "turn_failed" : `awaiting_leader_after_turn_${worker.turnCount}`)
  worker.lastVerify = verifyResult
  worker.lastWorkerOutput = workerOutput.slice(-4000)
  worker.lastWorkerError = exitCode !== 0 || timedOut ? (workerStderr || workerOutput).slice(-800) : null
  worker.updatedAt = finishedAt
  saveWorkerState(absCampaign, workerId, worker)

  // Sync task status in mission.json
  const freshMission = loadMissionState(absCampaign)
  if (freshMission) {
    const t = (freshMission.tasks || []).find((x) => x.id === worker.currentTaskId)
    if (t) {
      t.status = "in_progress"
      t.assignedWorkerId = workerId
      t.updatedAt = finishedAt
    }
    freshMission.updatedAt = finishedAt
    saveMissionState(absCampaign, freshMission)
    writeMissionSummary(absCampaign, { nowMs: now() })
  }

  const checkpoint = evaluateWorkerCheckpoint({
    brief: {
      issue: { number: null, title: worker.currentTaskTitle },
      workspace: { relPath: worker.workspace },
      verifyCmd: worker.verifyCmd,
      worktreePath: worker.worktreePath,
    },
    sessionRecord: {
      ...worker,
      status: worker.state,
    },
    worktreePath: worker.worktreePath,
    sessionMetrics,
    verifyResult,
    workerOutput,
    includeDiff: true,
    minFiles: DEFAULT_S_TIER_COMPLEX_MIN_FILES,
    minSourceFiles: DEFAULT_S_TIER_COMPLEX_MIN_SOURCE_FILES,
    minTestFiles: DEFAULT_S_TIER_COMPLEX_MIN_TEST_FILES,
    sessionBaseCommit: worker.sessionBaseCommit || worker.baseCommit || "",
    requireWorkerRolloutEvidence: true,
    nowMs: now(),
    gitBin,
    gitExec,
    env,
  })

  return {
    ...checkpoint,
    workerId,
    taskId: worker.currentTaskId,
    workstream: worker.workstream,
    branch: worker.branch,
    reuseDecision,
    reuseStats: {
      sessionReuses: worker.sessionReuses || 0,
      worktreeReuses: worker.worktreeReuses || 0,
      sessionRotations: worker.sessionRotations || 0,
    },
    turnExitCode: exitCode,
    turnTimedOut: timedOut,
    turnDurationMs: turnEntry.durationMs,
    runtimeBinding,
  }
}

export async function dispatchMissionWorkers({
  campaignDir,
  mode = "assign",
  assignments = [],
  asyncMode = false,
  allowSimilar = false,
  allowNewWhileAtRisk = false,
  allowLowComplexity = false,
  allowScopeOverlap = false,
  allowUnmetDeps = false,
  resetDirty = false,
  runVerify = "auto",
  timeoutMs = 30 * 60 * 1000,
  apiKeyFile = "",
  workerApiKeyFiles = {},
  runtimeOptions = null,
  startRuntime = startPirtenRuntimeServer,
  spawnDetachedWorker = null,
  execWorker = null,
  inspectSession = null,
  runShell = defaultRunShell,
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  const absCampaign = resolve(campaignDir)
  const mission = loadMissionState(absCampaign)
  if (!mission) throw new Error(`No mission found at ${absCampaign}`)
  assertMissionEnvironmentReady(mission)
  const stopActive = existsSync(join(absCampaign, STOP_FILE))
  if (!["assign", "reply"].includes(mode)) throw new Error(`Invalid dispatch mode: ${mode}`)
  if (!Array.isArray(assignments) || !assignments.length) {
    throw new Error("At least one assignment { workerId?, taskId?, prompt } is required")
  }

  const allWorkers = listWorkerIds(absCampaign, mission).map((id) => loadWorkerState(absCampaign, id)).filter(Boolean)
  const perWorkerKeyOverrides = normalizeWorkerApiKeyFiles(
    workerApiKeyFiles,
    Math.max(Number(mission.workerCount) || 0, allWorkers.length),
  )
  const defaultApiKeyFile = String(apiKeyFile || "").trim() ? resolve(String(apiKeyFile)) : ""
  const scheduling = evaluateTaskScheduling(mission, allWorkers)
  const completedIdSet = new Set([
    ...(mission.completedTasks || []).map((t) => t.id),
    ...(mission.tasks || []).filter((t) => t.status === "completed").map((t) => t.id),
  ])
  const activeTaskById = new Map((mission.tasks || []).map((t) => [t.id, t]))
  const occupiedScopes = allWorkers
    .filter((w) => w.state === "running" || (w.currentTaskId && w.state !== "idle"))
    .map((w) => {
      const t = activeTaskById.get(w.currentTaskId)
      return {
        workerId: w.workerId,
        taskId: w.currentTaskId,
        workstream: w.workstream || t?.workstream || null,
        scope: normalizeScopeList(t?.scope || w.currentTaskScope || [], t?.targetFiles || []),
      }
    })
  const priorPrompts = loadMissionPrompts(absCampaign)
  const batchPrompts = []
  const reservedWorkers = new Set()
  const plan = []

  // Phase 1: Validate all prompts & resolve Worker slots upfront (atomic preflight)
  for (const item of assignments) {
    const prompt = String(item?.prompt || "").trim()
    let targetTask = null
    if (item?.taskId) {
      targetTask = (mission.tasks || []).find((t) => t.id === item.taskId) || {
        id: String(item.taskId),
        title: String(item.title || item.taskId),
        workstream: String(item.workstream || item.taskId),
        branch: item.branch || `mission/${slugify(item.workstream || item.taskId, 32)}`,
        workspace: item.workspace || mission.defaultWorkspace?.relPath || ".",
        verifyCmd: item.verifyCmd !== undefined ? item.verifyCmd : (mission.defaultWorkspace?.verifyCmd ?? null),
        dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn.map(String).filter(Boolean) : [],
        scope: normalizeScopeList(item.scope || [], item.targetFiles || []),
        baseCommit: String(item.baseCommit || item.base_commit || "").trim() || null,
        reuseSession: item.reuseSession ?? null,
      }
    } else if (mode === "assign" && item?.title) {
      targetTask = normalizeMissionTasks([item], mission.defaultWorkspace || {}, new Date(now()).toISOString())[0]
      mission.tasks.push(targetTask)
    }

    let worker = null
    if (item?.workerId) {
      worker = allWorkers.find((w) => w.workerId === item.workerId)
      if (!worker) throw new Error(`Unknown workerId "${item.workerId}"`)
      if (worker.state === "running" && isProcessAlive(worker.pid)) {
        throw new Error(`Worker ${worker.workerId} is currently running (pid=${worker.pid})`)
      }
      if (reservedWorkers.has(worker.workerId)) {
        throw new Error(`Duplicate assignment for worker ${worker.workerId} in the same batch`)
      }
    } else if (mode === "assign") {
      const available = allWorkers.filter((w) => !reservedWorkers.has(w.workerId))
      const picked = pickBestIdleWorker(mission, available, targetTask || {})
      if (!picked) throw new Error("No idle Worker slot available; wait for an active Worker or complete a finished task first")
      worker = picked.worker
    } else {
      throw new Error("mission reply requires explicit workerId in each assignment")
    }

    if (mode === "assign" && !targetTask) {
      const nextQueued = scheduling.runnable.find((t) => {
        if (plan.some((p) => p.task?.id === t.id)) return false
        const tScope = normalizeScopeList(t.scope || [], t.targetFiles || [])
        if (!allowScopeOverlap && tScope.length > 0) {
          const hit = occupiedScopes.find((occ) =>
            occ.workerId !== worker.workerId
            && (!occ.workstream || !t.workstream || occ.workstream !== t.workstream)
            && scopesOverlap(tScope, occ.scope).overlap,
          )
          if (hit) return false
        }
        return true
      })
      if (!nextQueued) {
        if (scheduling.blockedByDeps.length || scheduling.blockedByScope.length) {
          const depMsg = scheduling.blockedByDeps.length
            ? `deps-blocked=[${scheduling.blockedByDeps.map((b) => `${b.taskId} waiting on ${b.unmetDeps.join(",")}`).join("; ")}]`
            : ""
          const scopeMsg = scheduling.blockedByScope.length
            ? `scope-blocked=[${scheduling.blockedByScope.map((b) => `${b.taskId} overlaps ${b.conflicts.map((c) => c.workerId).join(",")}`).join("; ")}]`
            : ""
          throw new Error(`No runnable queued task available for ${worker.workerId}: ${[depMsg, scopeMsg].filter(Boolean).join(" | ")}`)
        }
        throw new Error(`No queued task specified or available for ${worker.workerId}; pass --task-id / --title or run \`mission enqueue\``)
      }
      targetTask = nextQueued
    }

    if (mode === "assign" && targetTask) {
      const unmetDeps = (Array.isArray(targetTask.dependsOn) ? targetTask.dependsOn : []).filter((dep) => !completedIdSet.has(dep))
      if (unmetDeps.length > 0 && !allowUnmetDeps) {
        throw new Error(
          `DAG dependency guard blocked assigning "${targetTask.id}" to ${worker.workerId}: waiting for prerequisite task(s) [${unmetDeps.join(", ")}] to complete first (or pass --allow-unmet-deps).`,
        )
      }
      const targetScope = normalizeScopeList(targetTask.scope || [], targetTask.targetFiles || [])
      if (targetScope.length > 0 && !allowScopeOverlap) {
        const collision = occupiedScopes.find((occ) =>
          occ.workerId !== worker.workerId
          && (!occ.workstream || !targetTask.workstream || occ.workstream !== targetTask.workstream)
          && scopesOverlap(targetScope, occ.scope).overlap,
        )
        if (collision) {
          const pairs = scopesOverlap(targetScope, collision.scope).pairs.map(([a, b]) => `${a}<->${b}`).slice(0, 3).join(", ")
          throw new Error(
            `Scope-disjoint guard blocked assigning "${targetTask.id}" to ${worker.workerId}: file scope overlaps active ${collision.workerId} (${collision.taskId}: ${pairs}). Wait for ${collision.workerId} or pass --allow-scope-overlap.`,
          )
        }
      }
    }

    if (mode === "reply" && !worker.sessionId) {
      throw new Error(`Worker ${worker.workerId} has no active session; use \`mission assign\` first`)
    }

    const reuseCheck = mode === "assign"
      ? evaluateWorkerReuse(worker, {
          ...targetTask,
          reuseSession: item?.reuseSession === undefined ? targetTask?.reuseSession : Boolean(item.reuseSession),
        }, {
          fixedWorkers: mission.fixedWorkers !== false,
          sessionReuseMaxAssistants: mission.sessionReuseMaxAssistants,
          sessionReuseMaxUsers: mission.sessionReuseMaxUsers,
        })
      : { reuseSession: true, mustRescueShortSession: isWorkerAtRiskShortSession(worker) }

    // Graceful Stop Drain Mode: when stop.request is active, block all brand-new work,
    // but ALLOW draining already-open under-threshold Pirten sessions (u<2 or a<15) so they never die as FAIL!
    if (stopActive) {
      const isShortDrain = Boolean(reuseCheck.reuseSession && isWorkerAtRiskShortSession(worker))
      if (!isShortDrain) {
        throw new Error(
          `Mission stop.request is active; only draining at-risk short Pirten sessions (u<${DEFAULT_S_TIER_MIN_USER_TURNS} or a<${DEFAULT_S_TIER_MIN_ASSISTANTS}) is allowed before resuming (\`mission resume\`).`,
        )
      }
    }

    // Drain-First Backpressure Gate: never open a brand-new Pirten session while another non-running
    // Worker is sitting below the S-tier floor (u<2 or a<15) waiting for Leader's reply!
    if (mode === "assign" && !reuseCheck.reuseSession && !allowNewWhileAtRisk && isPirtenModelRef(worker.model || mission.model)) {
      const strandedAtRisk = allWorkers.filter((other) =>
        other.workerId !== worker.workerId
        && !reservedWorkers.has(other.workerId)
        && other.state !== "running"
        && isWorkerAtRiskShortSession(other),
      )
      if (strandedAtRisk.length > 0) {
        const desc = strandedAtRisk
          .map((w) => `${w.workerId}(u=${w.sessionUserTurns || w.turnCount || 0}/${DEFAULT_S_TIER_MIN_USER_TURNS},a=${w.sessionAssistantTurns || 0}/${DEFAULT_S_TIER_MIN_ASSISTANTS})`)
          .join(", ")
        throw new Error(
          `Short-session guard blocked opening a fresh Pirten session on ${worker.workerId} while existing worker(s) are below S-tier floor: ${desc}. Reply to deepen or reuse those sessions first (or pass --allow-new-while-at-risk to override).`,
        )
      }
    }

    const sameSessionPrompts = Array.isArray(worker.turns) ? worker.turns.map((t) => t.prompt) : []
    const validation = validateLeaderPrompt(prompt, {
      turnIndex: Number(worker.turnCount || 0) + 1,
      issueNumber: targetTask?.id || worker.currentTaskId || worker.workerId,
      priorPrompts: [...priorPrompts, ...batchPrompts],
      sameSessionPrompts,
      allowSimilar,
    })
    if (!validation.ok) {
      throw new Error(`Prompt rejected for ${worker.workerId} (${validation.violation}): ${validation.reason}`)
    }
    const complexityGate = evaluateTaskDispatchComplexity({
      title: targetTask?.title || worker.currentTaskTitle || "",
      prompt,
      scope: targetTask?.scope || worker.currentTaskScope || [],
      worktreePath: worker.worktreePath || "",
      verifyCmd: targetTask?.verifyCmd !== undefined ? targetTask.verifyCmd : worker.verifyCmd,
      complexity: targetTask?.complexity || "",
      isContinuation: mode === "reply" || Boolean(reuseCheck.reuseSession && worker.sessionId),
    })
    const openEndedBlocked = complexityGate.violations.includes("open_ended_task")
    if (!complexityGate.ok && (openEndedBlocked || !allowLowComplexity)) {
      throw new Error(
        `Complexity gate rejected assignment for ${worker.workerId} (${complexityGate.violations.join(",")}): ${complexityGate.reason} ${openEndedBlocked ? "(open-ended tasks cannot be overridden)" : "(pass --allow-low-complexity to override)"}`,
      )
    }
    const planKeyFile = String(
      item?.apiKeyFile
      || perWorkerKeyOverrides[worker.workerId]
      || defaultApiKeyFile
      || worker.runtimeBinding?.apiKeyFile
      || mission.workerApiKeyFiles?.[worker.workerId]
      || mission.apiKeyFile
      || "",
    ).trim()
    let runtimeBinding = worker.runtimeBinding || null
    if (planKeyFile) {
      runtimeBinding = resolvePirtenApiKeyBinding({
        apiKeyFile: planKeyFile,
        accountId: mission.accountId || "",
        profile: worker.runtimeBinding?.profile || mission.profile || "",
        env,
        now,
      }).binding
    }

    reservedWorkers.add(worker.workerId)
    if (mode === "assign" && targetTask) {
      const assignedScope = normalizeScopeList(targetTask.scope || [], targetTask.targetFiles || [])
      if (assignedScope.length > 0) {
        occupiedScopes.push({
          workerId: worker.workerId,
          taskId: targetTask.id,
          workstream: targetTask.workstream || null,
          scope: assignedScope,
        })
      }
    }
    batchPrompts.push({ issueNumber: targetTask?.id || worker.currentTaskId || worker.workerId, text: prompt })
    plan.push({
      workerId: worker.workerId,
      task: targetTask,
      prompt,
      validation,
      apiKeyFile: planKeyFile,
      runtimeBinding,
      reuseSessionOverride: item?.reuseSession === undefined ? null : Boolean(item.reuseSession),
    })
  }

  saveMissionState(absCampaign, mission)

  // Record validated prompts immediately so concurrent waves stay de-homogenized
  const nowIso = new Date(now()).toISOString()
  for (const p of plan) {
    recordMissionPrompt(absCampaign, {
      repo: mission.repo,
      issueNumber: p.task?.id || p.workerId,
      turnIndex: 1,
      hash: p.validation.hash,
      text: p.prompt.slice(0, 1200),
      recordedAt: nowIso,
    })
  }

  // Phase 2A: Non-blocking detached launch for unattended event-driven orchestration
  if (asyncMode) {
    if (typeof spawnDetachedWorker !== "function") {
      throw new Error("asyncMode requires spawnDetachedWorker implementation")
    }
    const launched = []
    for (const entry of plan) {
      const jobFile = join(workerDirPath(absCampaign, entry.workerId), "pending-job.json")
      writeJsonAtomic(jobFile, {
        campaignDir: absCampaign,
        workerId: entry.workerId,
        mode,
        prompt: entry.prompt,
        task: entry.task,
        reuseSessionOverride: entry.reuseSessionOverride,
        resetDirty,
        runVerify,
        timeoutMs,
        apiKeyFile: entry.apiKeyFile || "",
      })
      const worker = loadWorkerState(absCampaign, entry.workerId)
      const spawned = await spawnDetachedWorker({
        campaignDir: absCampaign,
        workerId: entry.workerId,
        jobFile,
        logFile: join(workerDirPath(absCampaign, entry.workerId), "worker.log"),
      })
      worker.state = "running"
      worker.livePhase = `worker_running_turn_${Number(worker.turnCount || 0) + 1}`
      worker.pid = spawned?.pid || null
      worker.turnStartedAt = nowIso
      worker.updatedAt = nowIso
      if (entry.runtimeBinding) worker.runtimeBinding = entry.runtimeBinding
      if (entry.task) {
        worker.currentTaskId = entry.task.id
        worker.currentTaskTitle = entry.task.title
      }
      saveWorkerState(absCampaign, entry.workerId, worker)
      launched.push({
        workerId: entry.workerId,
        taskId: entry.task?.id || worker.currentTaskId,
        pid: worker.pid,
        state: "running",
      })
    }
    writeMissionSummary(absCampaign, { nowMs: now() })
    return {
      ok: true,
      async: true,
      mode,
      campaignDir: absCampaign,
      launched,
    }
  }

  // Phase 2B: Parallel synchronous turn execution
  const results = await Promise.all(
    plan.map((entry) =>
      executeSingleMissionWorkerTurn({
        campaignDir: absCampaign,
        workerId: entry.workerId,
        mode,
        prompt: entry.prompt,
        task: entry.task,
        reuseSessionOverride: entry.reuseSessionOverride,
        resetDirty,
        runVerify,
        timeoutMs,
        apiKeyFile: entry.apiKeyFile || "",
        runtimeOptions,
        startRuntime,
        execWorker,
        inspectSession,
        runShell,
        gitBin,
        gitExec,
        now,
        env,
        onLog,
      }),
    ),
  )

  return {
    ok: results.every((r) => r.turnExitCode === 0 && !r.turnTimedOut),
    async: false,
    mode,
    campaignDir: absCampaign,
    results,
  }
}

// ---------------------------------------------------------------------------
// 4. Zero-Token Event-Driven Waiter & Full-Fleet Inspector
// ---------------------------------------------------------------------------

export async function inspectMission({
  campaignDir,
  workerIds = [],
  includeDiff = true,
  maxDiffChars = 8_000,
  stallWarnMs = DEFAULT_WORKER_STALL_WARN_MS,
  inspectSession = null,
  pidAlive = isProcessAlive,
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
} = {}) {
  const absCampaign = resolve(campaignDir)
  const mission = loadMissionState(absCampaign)
  if (!mission) throw new Error(`No mission found at ${absCampaign}`)
  const targetSet = new Set(Array.isArray(workerIds) && workerIds.length ? workerIds : listWorkerIds(absCampaign, mission))
  const nowMs = now()
  const workers = []

  for (const workerId of listWorkerIds(absCampaign, mission)) {
    if (!targetSet.has(workerId)) continue
    const worker = loadWorkerState(absCampaign, workerId)
    if (!worker) continue

    // Auto-recover crashed detached Worker PIDs
    let alive = false
    if (worker.state === "running" && worker.pid) {
      alive = Boolean(pidAlive(worker.pid))
      if (!alive && worker.pid !== process.pid) {
        worker.state = "turn_failed"
        worker.livePhase = "worker_process_exited"
        worker.lastWorkerError = worker.lastWorkerError || `detached worker process ${worker.pid} exited unexpectedly`
        worker.pid = null
        worker.updatedAt = new Date(nowMs).toISOString()
        saveWorkerState(absCampaign, workerId, worker)
      }
    }

    let sessionMetrics = null
    if (typeof inspectSession === "function" && worker.codexHome) {
      try {
        sessionMetrics = await inspectSession({
          sessionId: worker.sessionId || null,
          codexHome: worker.codexHome,
          cwd: worker.worktreePath,
        })
      } catch {}
    }

    const checkpoint = evaluateWorkerCheckpoint({
      brief: {
        issue: { number: null, title: worker.currentTaskTitle || "" },
        workspace: { relPath: worker.workspace || "." },
        verifyCmd: worker.verifyCmd,
        worktreePath: worker.worktreePath,
      },
      sessionRecord: {
        ...worker,
        status: worker.state,
      },
      worktreePath: worker.worktreePath,
      sessionMetrics,
      verifyResult: worker.lastVerify || null,
      workerOutput: worker.lastWorkerOutput || "",
      includeDiff,
      maxDiffChars,
      minFiles: DEFAULT_S_TIER_COMPLEX_MIN_FILES,
      minSourceFiles: DEFAULT_S_TIER_COMPLEX_MIN_SOURCE_FILES,
      minTestFiles: DEFAULT_S_TIER_COMPLEX_MIN_TEST_FILES,
      sessionBaseCommit: worker.sessionBaseCommit || worker.baseCommit || "",
      requireWorkerRolloutEvidence: true,
      stallWarnMs,
      nowMs,
      gitBin,
      gitExec,
      env,
    })

    const reusePolicy = evaluateWorkerReuse(worker, { workstream: worker.workstream, branch: worker.branch }, {
      fixedWorkers: mission.fixedWorkers !== false,
      sessionReuseMaxAssistants: mission.sessionReuseMaxAssistants,
      sessionReuseMaxUsers: mission.sessionReuseMaxUsers,
    })

    const diagnostics = extractVerifyDiagnostics(
      worker.lastVerify && !worker.lastVerify.passed ? worker.lastVerify.outputExcerpt : "",
      checkpoint.files?.all || [],
    )
    const mergeReadiness = checkBranchMergeReadiness(worker.worktreePath, mission.baseRef, {
      baseRepoDir: mission.sourceRepoDir || "",
      gitBin,
      gitExec,
      env,
    })

    workers.push({
      ...checkpoint,
      workerId,
      state: worker.state,
      pid: worker.pid,
      pidAlive: alive,
      taskId: worker.currentTaskId,
      workstream: worker.workstream,
      branch: worker.branch,
      completedTasksCount: Array.isArray(worker.completedTaskIds) ? worker.completedTaskIds.length : 0,
      reuseStats: {
        sessionReuses: worker.sessionReuses || 0,
        worktreeReuses: worker.worktreeReuses || 0,
        sessionRotations: worker.sessionRotations || 0,
      },
      sessionReuse: reusePolicy,
      diagnostics,
      mergeReadiness,
    })
  }

  const allWorkerStates = listWorkerIds(absCampaign, mission).map((id) => loadWorkerState(absCampaign, id)).filter(Boolean)
  const scheduling = evaluateTaskScheduling(mission, allWorkerStates)
  const memoryEntries = loadMissionMemory(absCampaign).slice(-10)

  const atRiskShortSessions = workers
    .filter((w) => w.sessionHealth?.atRiskShortSession)
    .map((w) => ({
      workerId: w.workerId,
      taskId: w.taskId,
      sessionId: w.sessionId,
      userTurns: w.sessionMetrics.meaningfulUserTurns,
      assistantTurns: w.sessionMetrics.assistantTurns,
      needUserTurns: w.sessionHealth.needUserTurns,
      needAssistantTurns: w.sessionHealth.needAssistantTurns,
    }))

  return {
    ok: true,
    id: mission.id,
    repo: mission.repo,
    repoType: mission.repoType,
    goal: mission.goal,
    status: existsSync(join(absCampaign, STOP_FILE))
      ? (atRiskShortSessions.length > 0 ? "draining_short_sessions" : "stopping")
      : mission.status,
    roundCount: mission.roundCount || 0,
    maxRounds: mission.maxRounds || 0,
    campaignDir: absCampaign,
    backlogCount: (mission.tasks || []).filter((t) => t.status === "queued").length,
    completedCount: (mission.completedTasks || []).length,
    scheduling: {
      runnableCount: scheduling.runnable.length,
      runnableIds: scheduling.runnable.slice(0, 10).map((t) => t.id),
      blockedByDeps: scheduling.blockedByDeps,
      blockedByScope: scheduling.blockedByScope,
    },
    memory: memoryEntries,
    atRiskShortSessions,
    workers,
  }
}

export async function waitForMissionEvent({
  campaignDir,
  waitAll = false,
  pollMs = DEFAULT_WAIT_POLL_MS,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  stallWarnMs = DEFAULT_WORKER_STALL_WARN_MS,
  inspectSession = null,
  pidAlive = isProcessAlive,
  sleepImpl = sleepMs,
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
} = {}) {
  const absCampaign = resolve(campaignDir)
  const startedMs = now()
  const deadlineMs = startedMs + Math.max(50, Number(timeoutMs) || DEFAULT_WAIT_TIMEOUT_MS)

  for (;;) {
    if (existsSync(join(absCampaign, STOP_FILE))) {
      const snap = await inspectMission({ campaignDir: absCampaign, includeDiff: false, stallWarnMs, inspectSession, pidAlive, gitBin, gitExec, now, env })
      return { ok: true, event: "stop_requested", waitedMs: Math.max(0, now() - startedMs), mission: snap }
    }
    const snap = await inspectMission({ campaignDir: absCampaign, includeDiff: false, stallWarnMs, inspectSession, pidAlive, gitBin, gitExec, now, env })
    const running = snap.workers.filter((w) => w.state === "running")
    const stalled = snap.workers.filter((w) => w.stalled)
    const awaiting = snap.workers.filter((w) => ["awaiting_leader", "turn_failed", "timeout_resumable"].includes(w.state))

    if (stalled.length > 0) {
      return {
        ok: true,
        event: "worker_stalled",
        waitedMs: Math.max(0, now() - startedMs),
        stalledWorkers: stalled.map((w) => w.workerId),
        mission: snap,
      }
    }
    if (!waitAll && awaiting.length > 0) {
      return {
        ok: true,
        event: "worker_turn_done",
        waitedMs: Math.max(0, now() - startedMs),
        readyWorkers: awaiting.map((w) => w.workerId),
        mission: snap,
      }
    }
    if (running.length === 0) {
      return {
        ok: true,
        event: awaiting.length > 0 ? "all_workers_done" : "all_workers_idle",
        waitedMs: Math.max(0, now() - startedMs),
        readyWorkers: awaiting.map((w) => w.workerId),
        mission: snap,
      }
    }
    if (now() >= deadlineMs) {
      return {
        ok: true,
        event: "wait_timeout",
        waitedMs: Math.max(0, now() - startedMs),
        runningWorkers: running.map((w) => w.workerId),
        mission: snap,
      }
    }
    await sleepImpl(pollMs)
  }
}

// ---------------------------------------------------------------------------
// 5. Complete Task & Recycle Worker Slot (With Optional Warm Session Reuse)
// ---------------------------------------------------------------------------

export async function completeMissionTask({
  campaignDir,
  workerId,
  commit = true,
  keepSessionOpen = null,
  summary = "",
  lesson = "",
  lessonKind = "convention",
  forceFinalize = false,
  submitPr = false,
  prDraft = true,
  verifySession = true,
  qualityMode = "strict",
  inspectSession = null,
  checkRemoteQuality = null,
  runShell = defaultRunShell,
  submitPrImpl = submitIssuePr,
  client = null,
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  const absCampaign = resolve(campaignDir)
  const mission = loadMissionState(absCampaign)
  if (!mission) throw new Error(`No mission found at ${absCampaign}`)
  const worker = loadWorkerState(absCampaign, workerId)
  if (!worker) throw new Error(`Unknown worker "${workerId}"`)
  if (!worker.currentTaskId) {
    return { ok: false, status: "no_active_task", workerId, reason: "Worker has no active task to complete" }
  }

  // 1. Deterministic verifyCmd gate
  let verifyResult = worker.lastVerify || null
  if (worker.verifyCmd) {
    onLog(`[leader-mission] ${workerId} final verify: ${worker.verifyCmd}`)
    const vRes = await runShell(worker.verifyCmd, { cwd: worker.worktreePath, env })
    verifyResult = {
      command: worker.verifyCmd,
      exitCode: vRes.status,
      passed: vRes.status === 0 && !vRes.timedOut,
      timedOut: Boolean(vRes.timedOut),
      outputExcerpt: compactOutput(vRes.stdout, vRes.stderr),
      checkedAt: new Date(now()).toISOString(),
    }
    worker.lastVerify = verifyResult
    if (!verifyResult.passed) {
      worker.verifyFailureCount = Number(worker.verifyFailureCount || 0) + 1
      saveWorkerState(absCampaign, workerId, worker)
      const diffNow = collectWorktreeDiff(worker.worktreePath, { gitBin, gitExec, env, maxDiffChars: 0 })
      const diagnostics = extractVerifyDiagnostics(verifyResult.outputExcerpt, diffNow.allFiles)
      return { ok: false, status: "verify_failed", workerId, taskId: worker.currentTaskId, verify: verifyResult, diagnostics }
    }
  }

  let sessionMetrics = null
  if (typeof inspectSession === "function" && worker.sessionId && worker.codexHome) {
    try {
      sessionMetrics = await inspectSession({ sessionId: worker.sessionId, codexHome: worker.codexHome, cwd: worker.worktreePath })
    } catch {}
  }

  const checkpoint = evaluateWorkerCheckpoint({
    brief: {
      issue: { number: null, title: worker.currentTaskTitle },
      workspace: { relPath: worker.workspace },
      verifyCmd: worker.verifyCmd,
      worktreePath: worker.worktreePath,
    },
    sessionRecord: { ...worker, status: "active" },
    worktreePath: worker.worktreePath,
    sessionMetrics,
    verifyResult,
    workerOutput: worker.lastWorkerOutput || "",
    includeDiff: false,
    minFiles: DEFAULT_S_TIER_COMPLEX_MIN_FILES,
    minSourceFiles: DEFAULT_S_TIER_COMPLEX_MIN_SOURCE_FILES,
    minTestFiles: DEFAULT_S_TIER_COMPLEX_MIN_TEST_FILES,
    sessionBaseCommit: worker.sessionBaseCommit || worker.baseCommit || "",
    requireWorkerRolloutEvidence: true,
    nowMs: now(),
    gitBin,
    gitExec,
    env,
  })

  // Fixed Persistent Worker default: when keepSessionOpen is null (auto), keep the Worker's live
  // sessionId open across tasks until it naturally reaches the healthy retirement window (maxA/maxU).
  const fixedMode = mission.fixedWorkers !== false
  const reuseProbe = evaluateWorkerReuse(worker, { workstream: worker.workstream, branch: worker.branch }, {
    fixedWorkers: fixedMode,
    sessionReuseMaxAssistants: mission.sessionReuseMaxAssistants,
    sessionReuseMaxUsers: mission.sessionReuseMaxUsers,
  })
  const effectiveKeepSession = keepSessionOpen === null || keepSessionOpen === undefined
    ? Boolean(fixedMode && reuseProbe.reuseSession)
    : Boolean(keepSessionOpen)

  // When retiring/closing a session (effectiveKeepSession=false), enforce S-tier gate unless overridden
  if (!effectiveKeepSession && !forceFinalize && !checkpoint.sTier.readyToFinalize) {
    return {
      ok: false,
      status: "s_tier_not_ready",
      workerId,
      taskId: worker.currentTaskId,
      reason: `S-tier criteria not yet met: ${checkpoint.sTier.gaps.join("; ")}`,
      sTier: checkpoint.sTier,
      recommendedNextAction: checkpoint.recommendedNextAction,
    }
  }

  // Optional remote Pirten quality gate on full session closeout
  let remoteQuality = null
  if (
    !effectiveKeepSession
    && verifySession
    && qualityMode === "strict"
    && isPirtenModelRef(worker.model)
    && typeof checkRemoteQuality === "function"
  ) {
    remoteQuality = await checkRemoteQuality({
      sessionId: worker.sessionId,
      model: worker.model,
      sessionMetrics,
      worker,
    })
    if (!remoteQuality?.ok && !forceFinalize) {
      return {
        ok: false,
        status: "remote_quality_not_passed",
        workerId,
        taskId: worker.currentTaskId,
        reason: (remoteQuality?.reasons || [remoteQuality?.status || "remote quality did not pass"]).join("; "),
        remoteQuality,
      }
    }
  }

  // 2. Diff hygiene check & clean local commit on workstream branch
  let commitAfter = worker.baseCommit
  const fullDiff = collectWorktreeDiff(worker.worktreePath, { gitBin, gitExec, env, maxDiffChars: 200_000 })
  const statusBefore = String(gitExec(worker.worktreePath, ["status", "--porcelain"], { gitBin, env }) || "").trim()
  if (statusBefore && commit) {
    const diffCheck = validatePrDiff({
      diffText: fullDiff.diffExcerpt,
      changedFiles: fullDiff.allFiles,
      requireSourceChange: true,
    })
    if (!diffCheck.ok && !forceFinalize) {
      return {
        ok: false,
        status: "diff_hygiene_failed",
        workerId,
        taskId: worker.currentTaskId,
        reason: diffCheck.reason,
        diffCheck,
      }
    }
    gitExec(worker.worktreePath, ["add", "-A"], { gitBin, env })
    const commitMsg = `feat(${slugify(worker.workstream || workerId, 20)}): ${String(worker.currentTaskTitle || worker.currentTaskId).slice(0, 72)}`
    gitExec(worker.worktreePath, ["commit", "-m", commitMsg], { gitBin, env })
    commitAfter = String(gitExec(worker.worktreePath, ["rev-parse", "HEAD"], { gitBin, env }) || "").trim()
  }

  // Optional PR submission for GitHub issue-linked mission tasks
  let prResult = null
  const taskObj = (mission.tasks || []).find((t) => t.id === worker.currentTaskId)
  if (submitPr && mission.repoType === "github" && taskObj?.issueNumber) {
    const parsed = parseRepoFullName(mission.repo)
    if (parsed) {
      prResult = await submitPrImpl({
        task: {
          id: worker.currentTaskId,
          cwd: worker.worktreePath,
          verifyCmd: worker.verifyCmd,
          issue: {
            owner: parsed.owner,
            repo: parsed.repo,
            fullName: parsed.fullName,
            number: taskObj.issueNumber,
            title: worker.currentTaskTitle,
          },
        },
        record: {
          id: worker.currentTaskId,
          sessionId: worker.sessionId,
          model: worker.model,
          commitBefore: worker.baseCommit,
          commitAfter,
          commitStatus: commitAfter !== worker.baseCommit ? "committed" : "no_changes",
          verifyExitCode: verifyResult ? verifyResult.exitCode : 0,
          prSummary: summary || worker.lastWorkerOutput || "",
          qualityGatePassed: true,
          remoteQuality,
        },
        client: client || createGithubClient({ env }),
        draft: prDraft,
        submit: true,
        draftDir: join(absCampaign, "pr-drafts"),
        gitBin,
        gitExec,
        env,
      })
    }
  }

  const mergeReadiness = checkBranchMergeReadiness(worker.worktreePath, mission.baseRef, {
    baseRepoDir: mission.sourceRepoDir || "",
    gitBin,
    gitExec,
    env,
  })
  if (lesson && String(lesson).trim().length >= 6) {
    try {
      const taskRec = (mission.tasks || []).find((t) => t.id === worker.currentTaskId)
      addMissionMemory({
        campaignDir: absCampaign,
        kind: lessonKind,
        text: lesson,
        scope: taskRec?.scope || checkpoint.files?.source || [],
        source: workerId,
        now,
      })
    } catch {}
  }

  const nowIso = new Date(now()).toISOString()
  const completedRecord = {
    id: worker.currentTaskId,
    title: worker.currentTaskTitle,
    workstream: worker.workstream,
    workerId,
    branch: worker.branch,
    commitBefore: worker.baseCommit,
    commitAfter,
    sessionId: worker.sessionId,
    sessionKeptOpen: effectiveKeepSession,
    turns: worker.turnCount,
    files: checkpoint.files,
    sTier: checkpoint.sTier,
    mergeReadiness,
    pr: prResult,
    summary: summary || worker.lastWorkerOutput.slice(-600),
    completedAt: nowIso,
  }

  mission.completedTasks = [...(mission.completedTasks || []), completedRecord]
  mission.tasks = (mission.tasks || []).map((t) =>
    t.id === worker.currentTaskId ? { ...t, status: "completed", completedAt: nowIso, commitAfter } : t,
  )
  mission.roundCount = Number(mission.roundCount || 0) + 1
  mission.events = [
    ...(mission.events || []).slice(-40),
    { at: nowIso, kind: "task_completed", workerId, taskId: worker.currentTaskId, keepSessionOpen: effectiveKeepSession, commitAfter },
  ]
  mission.updatedAt = nowIso
  saveMissionState(absCampaign, mission)

  // Recycle Worker slot cleanly!
  worker.completedTaskIds = [...(worker.completedTaskIds || []), worker.currentTaskId]
  worker.state = "idle"
  worker.livePhase = effectiveKeepSession ? "idle_fixed_worker_ready" : "idle_warm_worktree_reusable"
  worker.currentTaskId = null
  worker.currentTaskTitle = ""
  worker.currentTaskScope = []
  worker.baseCommit = commitAfter
  worker.updatedAt = nowIso

  const reuseAfter = evaluateWorkerReuse(worker, { workstream: worker.workstream, branch: worker.branch }, {
    fixedWorkers: fixedMode,
    sessionReuseMaxAssistants: mission.sessionReuseMaxAssistants,
    sessionReuseMaxUsers: mission.sessionReuseMaxUsers,
  })
  if (!effectiveKeepSession || !reuseAfter.reuseSession) {
    // Rotate session on next assign while preserving warm worktree + CODEX_HOME
    worker.sessionId = null
    worker.sessionBaseCommit = commitAfter
    worker.sessionUserTurns = 0
    worker.sessionAssistantTurns = 0
    worker.turnCount = 0
    worker.verifyFailureCount = 0
    worker.turns = []
  }
  saveWorkerState(absCampaign, workerId, worker)
  writeMissionSummary(absCampaign, { nowMs: now() })

  return {
    ok: true,
    status: "completed",
    workerId,
    completed: completedRecord,
    workerRecycled: {
      state: worker.state,
      warmWorktreeReusable: true,
      warmSessionReusable: Boolean(worker.sessionId),
      remainingAssistants: reuseAfter.remainingAssistants,
    },
  }
}

export function stopMission({ campaignDir, reason = "operator requested graceful stop", now = Date.now } = {}) {
  const absCampaign = resolve(campaignDir)
  const payload = { reason, requestedAt: new Date(now()).toISOString() }
  writeJsonAtomic(join(absCampaign, STOP_FILE), payload)
  const mission = loadMissionState(absCampaign)
  const atRiskShortSessions = []
  if (mission) {
    for (const workerId of listWorkerIds(absCampaign, mission)) {
      const w = loadWorkerState(absCampaign, workerId)
      if (w && isWorkerAtRiskShortSession(w)) {
        atRiskShortSessions.push({
          workerId,
          taskId: w.currentTaskId,
          sessionId: w.sessionId,
          userTurns: Number(w.sessionUserTurns ?? w.turnCount ?? 0),
          assistantTurns: Number(w.sessionAssistantTurns ?? 0),
        })
      }
    }
    mission.status = atRiskShortSessions.length > 0 ? "draining_short_sessions" : "stopped_gracefully"
    mission.updatedAt = payload.requestedAt
    mission.events = [...(mission.events || []).slice(-40), { at: payload.requestedAt, kind: "stop_requested", reason, atRiskCount: atRiskShortSessions.length }]
    saveMissionState(absCampaign, mission)
    writeMissionSummary(absCampaign, { nowMs: now() })
  }
  return {
    ok: true,
    status: atRiskShortSessions.length > 0 ? "draining_short_sessions" : "stopped_gracefully",
    atRiskShortSessions,
    drainAdvice: atRiskShortSessions.length > 0
      ? "Reply to drain the listed under-threshold Pirten sessions to u>=2 & a>=15 before exiting; new session dispatches are blocked."
      : null,
    ...payload,
  }
}

export async function resumeMission({ campaignDir, inspectSession = null, gitBin = "git", gitExec = defaultGitExec, now = Date.now, env = process.env } = {}) {
  const absCampaign = resolve(campaignDir)
  const stopPath = join(absCampaign, STOP_FILE)
  if (existsSync(stopPath)) {
    try { unlinkSync(stopPath) } catch {}
  }
  const mission = loadMissionState(absCampaign)
  if (!mission) throw new Error(`No mission found at ${absCampaign}`)
  const nowIso = new Date(now()).toISOString()
  mission.status = "active"
  mission.updatedAt = nowIso
  mission.events = [...(mission.events || []).slice(-40), { at: nowIso, kind: "mission_resumed" }]
  saveMissionState(absCampaign, mission)
  const snapshot = await inspectMission({ campaignDir: absCampaign, includeDiff: false, inspectSession, gitBin, gitExec, now, env })
  writeMissionSummary(absCampaign, { nowMs: now() })
  return {
    ok: true,
    status: "active",
    mission: snapshot,
    nextActions: {
      replyWorkers: snapshot.workers.filter((w) => ["awaiting_leader", "turn_failed", "timeout_resumable"].includes(w.state)).map((w) => w.workerId),
      idleWorkers: snapshot.workers.filter((w) => w.state === "idle").map((w) => w.workerId),
      runningWorkers: snapshot.workers.filter((w) => w.state === "running").map((w) => w.workerId),
      queuedTasks: (mission.tasks || []).filter((t) => t.status === "queued").map((t) => ({ id: t.id, title: t.title, workstream: t.workstream })),
    },
  }
}

// ---------------------------------------------------------------------------
// 6. Mission Summary Markdown & Unattended Commander Prompt
// ---------------------------------------------------------------------------

export function renderMissionSummaryMarkdown(campaignDir, { nowMs = Date.now() } = {}) {
  const absCampaign = resolve(campaignDir)
  const mission = loadMissionState(absCampaign)
  if (!mission) return "# Mission Summary\n\nNo mission initialized.\n"
  const workers = listWorkerIds(absCampaign, mission).map((id) => loadWorkerState(absCampaign, id)).filter(Boolean)
  const queued = (mission.tasks || []).filter((t) => t.status === "queued")
  const completed = mission.completedTasks || []
  const lines = [
    `# Mission Report · ${mission.repo}`,
    "",
    `- **Goal**: ${mission.goal}`,
    `- **Status**: \`${mission.status}\` | **Rounds Completed**: ${mission.roundCount || 0}${mission.maxRounds ? `/${mission.maxRounds}` : ""} | **Updated**: ${new Date(nowMs).toISOString()}`,
    `- **Worker Pool**: ${workers.length} warm slot(s) (\`${mission.model}\`, effort=\`${mission.effort}\`) | **Backlog**: ${queued.length} queued | **Completed**: ${completed.length}`,
    "",
    "## Worker Pool Live State",
    "",
    "| Worker | State | Current Task | Branch | Session Turns (u/a) | Reuse (session/wt) | Completed |",
    "|---|---|---|---|---:|---:|---:|",
  ]
  for (const w of workers) {
    const shortFlag = isWorkerAtRiskShortSession(w) ? " ⚠️SHORT" : ""
    lines.push(
      `| \`${w.workerId}\` | \`${w.state}\`${shortFlag} | ${w.currentTaskId ? `\`${w.currentTaskId}\` ${w.currentTaskTitle}` : "-"} | \`${w.branch || "-"}\` | ${w.sessionUserTurns || 0}/${w.sessionAssistantTurns || 0} | ${w.sessionReuses || 0}/${w.worktreeReuses || 0} | ${(w.completedTaskIds || []).length} |`,
    )
  }
  if (completed.length) {
    lines.push("", "## Completed Workstreams", "")
    for (const c of completed.slice(-20)) {
      lines.push(`- **${c.id}** (${c.workerId}, \`${c.branch}\`, commit \`${String(c.commitAfter || "").slice(0, 8)}\`, files=${c.files?.total ?? "?"}): ${c.title}`)
    }
  }
  if (queued.length) {
    lines.push("", "## Queued Backlog", "")
    for (const q of queued.slice(0, 20)) {
      const depTag = q.dependsOn?.length ? ` (after: ${q.dependsOn.join(",")})` : ""
      const scopeTag = q.scope?.length ? ` [scope: ${q.scope.slice(0, 3).join(", ")}]` : ""
      lines.push(`- \`${q.id}\` [${q.workstream}] ${q.title}${depTag}${scopeTag}`)
    }
  }
  const memEntries = loadMissionMemory(absCampaign)
  if (memEntries.length) {
    lines.push("", "## Project Memory (Recent)", "")
    for (const m of memEntries.slice(-8)) {
      lines.push(`- **[${m.kind}]** ${m.text}`)
    }
  }
  lines.push("")
  return lines.join("\n")
}

export function writeMissionSummary(campaignDir, { nowMs = Date.now() } = {}) {
  const absCampaign = resolve(campaignDir)
  const filePath = join(absCampaign, MISSION_SUMMARY_FILE)
  const markdown = renderMissionSummaryMarkdown(absCampaign, { nowMs })
  mkdirSync(absCampaign, { recursive: true })
  writeFileSync(filePath, markdown, "utf8")
  return { filePath, markdown }
}

export function buildUnattendedMissionPrompt({
  repo = "",
  goal = "",
  campaignDir = "",
  workerCount = DEFAULT_MISSION_WORKERS,
  workerModel = DEFAULT_OPTIONS.qualityRepairModel,
  account = "",
} = {}) {
  const repoLine = repo ? `- **目标仓库**：\`${repo}\`` : "- **目标仓库**：用户给出的 GitHub 仓库或本地 Git 仓库路径"
  const goalLine = goal ? `- **总目标**：${goal}` : "- **总目标**：用户给出的复杂研发目标"
  const campArg = campaignDir ? `--campaign "${campaignDir}"` : "--campaign <dir>"
  const acctArg = account ? ` --account "${account}"` : ""
  return [
    "你现在是无人值守多轮复杂工程任务的 **首席工程负责人（Unattended Principal Lead）**。",
    `你统领一个可复用的 **${workerCount} 槽位热 Worker 池**（默认 \`${workerModel}\`，每槽位独占持久化隔离 \`worktree\` 与 \`CODEX_HOME\`），把用户的仓库与总目标拆解为有限交付物并逐个验收；每个任务必须锚定具体文件/符号、可执行验收与完成即停止，禁止开放式任务与无限扩题。`,
    "",
    "## 任务信息",
    repoLine,
    goalLine,
    "",
    "## 无人值守多轮指挥协议（全程自主，禁止中途问「要不要继续」）",
    `1. **初始化、环境基线预检与有限任务拆解**：执行 \`node scripts/quality-orchestrator.mjs mission init "<repo>" --goal "<goal>" --workers ${workerCount} [--setup-deps] ${campArg}${acctArg} --json --compact\`；必须先确认基线 \`verifyCmd\` 通过（\`environment.workerCanSelfVerify=true\`），基线失败时 \`mission assign\` 会硬拒绝启动 Worker，先修复依赖/环境并重新 init，禁止让 Worker 现场装依赖排障；缺具体任务时先跑 \`mission discover --source github|hotspots|swe-dataset\` 自动生成带 \`dependsOn\` 与 \`scope\`（互不重叠文件范围）的任务队列，通过 \`mission enqueue\` 入队；每个任务只允许 1 个明确缺陷/交付物、具体文件/符号、可执行验收与「完成即停止」条件，禁止「全面审查/审计/重构」「核对所有调用方/所有路径」「定位边界隐患」「修复发现的问题」「尽可能/继续审查」等开放式请求（\`open_ended_task\` 硬拒绝且不可用 \`--allow-low-complexity\` 绕过）；随时用 \`mission memory list|add\` 读写跨 Worker 共享的仓库避坑记忆。`,
    `2. **DAG 防撞 + 异步并发派发（不阻塞慢 Worker）**：为每个空闲 Worker 现写独一无二的自然 Turn 1 提示词（零模板、零剧透行级补丁），每条提示词限定 1 个明确缺陷/交付物 + 指定文件/符号 + 可执行验收（直接给出仓库原生 \`verifyCmd\`）+ 完成即停止，写 \`--batch\` JSON 后执行 \`mission assign --batch <file> --async ${campArg} --json --compact\`（系统自动校验前置 \`dependsOn\` 与跨 Worker 文件范围防撞）；Worker 在容器沙箱中执行，只暴露自己的工作目录（\`/workspace\`）与隔离 \`CODEX_HOME\`，\`host\`/\`off\` 会被拒绝；提示词原样发送、不追加执行契约，禁止出现 campaign 路径、包装脚本、\`brief.verifyCmd\` 或任何内部标记（\`automation_trace_leak\` 硬拒绝）。`,
    `3. **零 Token 事件驱动盯盘与结构化诊断**：立刻执行 \`mission wait ${campArg} --json --compact\`（任一 Worker 完轮或卡滞立即唤醒！），再执行 \`mission inspect ${campArg} --json --compact\` 读取 \`diffExcerpt\`、\`verify\`、结构化 \`diagnostics\`（失败用例名、报错摘要、lockfile 等越界文件）、\`mergeReadiness\`（是否落后/冲突）、\`scheduling\`、\`memory\` 与 \`sTier.gaps\`。`,
    "4. **聚焦复核与有限纠偏（禁止无限扩题）**：",
    "   - 测试失败 / 跑偏 / 单一缺口（`u<2` 或 `a<15` 或单文件）→ 只针对 `diffExcerpt` 或 `verify` 里的 1 个具体文件、函数、断言或报错栈，限定 1 个修复目标、验收命令与完成即停止，通过 `mission reply --worker <id> --prompt \"...\" --async` 原位纠偏；禁止改写成「全面审查」「核对所有调用方」「修复发现的问题」；",
    "   - 每个任务首轮后最多追加 1 轮聚焦复核；验收通过立即 `mission complete`，不得为了凑轮次继续扩题或反复审查；",
    "   - `stalled=true` 或进程异常退出 → 不强杀、不丢现场，检查 `diff` 后原位 `reply` 拆小步续接；",
    "   - `maxAssistantTurnsPerNode >= 75` → 主动收敛当前分支并收尾提交。",
    "5. **固定长寿命 Worker · 单主线递增深耕（根治短会话 + 真 S 档轨迹）**：",
    "   - 每个固定 Worker（`worker-1`、`worker-2`）对应**一条连贯的复杂多文件主线分支**，按 2～4 个有限递进任务在同一分支递增提交并沿用同一 `sessionId`；每个递进任务单独验收即停，绝不中途切无关分支或用开放式审阅凑阶段；",
    "   - **Worker 自身会话内 S 档轨迹硬校验**：只有当 Worker **自己会话内**同时具备真实多文件改动（累计 `≥2` 源码 + `≥1` 测试）、自己运行测试通过（`testRunPassed >= 1`）以及真实的「红灯/报错/Review 发现问题 → 自主改码纠偏 → 重跑转绿」（`hasSelfCorrection=true`，`engineeringDepth=s_tier`）时，才允许 `mission complete --retire-session` 退役该会话并开启下一条主线分支；",
    "   - 收到 `mission stop` 时若仍有 `u<2` 或 `a<15` 的短会话会自动进入 `draining_short_sessions`，先排空达标再彻底停机。",
    "6. **优雅停机与断点续跑**：遇到 `stop.request` 或目标全部完成且队列清空时输出最终指挥官战报；中断后运行 `mission resume` 自动恢复所有未完成 Worker。",
  ].join("\n")
}

// ---------------------------------------------------------------------------
// 7. One-Command Quickstart & Zero-Cost Local Simulation Demo
// ---------------------------------------------------------------------------

function buildQuickstartBriefingPrompt({ repo, goal, campaignDir, workerCount, model, account, tasks = [], environment = null }) {
  const base = buildUnattendedMissionPrompt({
    repo,
    goal,
    campaignDir,
    workerCount,
    workerModel: model,
    account,
  })
  const topLines = (tasks || []).slice(0, 5).map((t, idx) =>
    `${idx + 1}. \`${t.id}\` [${t.workstream}] ${t.title}${t.scope?.length ? ` (scope: ${t.scope.slice(0, 3).join(", ")})` : ""}${t.dependsOn?.length ? ` [after: ${t.dependsOn.join(",")}]` : ""}`,
  )
  const envLine = environment?.toolchain?.manifest
    ? `- **已预检环境**：stack=\`${environment.toolchain.stack}\` (${environment.toolchain.manifest}), workerCanSelfVerify=\`${Boolean(environment.workerCanSelfVerify)}\`${environment.baselineVerify?.command ? `, verifyCmd=\`${environment.baselineVerify.command}\`` : ""}`
    : ""
  return [
    base,
    "",
    "## 已完成 Quickstart 预置（可直接跳过 init/discover/enqueue，立即进入派发）",
    `- **任务目录**：\`${campaignDir}\``,
    ...(envLine ? [envLine] : []),
    ...(topLines.length ? ["- **已通过复杂度门禁并入队的优先任务**：", ...topLines.map((l) => `  ${l}`)] : []),
    "- **执行纪律**：每个任务首轮只做一个有限交付物（1 个明确缺陷/交付物 + 指定文件/符号 + 可执行验收 + 完成即停止）；首轮后最多 1 轮聚焦复核，验收通过立即 `mission complete`。",
    `- **立刻开始第一步**：为上方第 1～${Math.min(workerCount, Math.max(1, topLines.length))} 个无依赖冲突的任务现写自然 Turn 1 提示词，执行 \`node scripts/quality-orchestrator.mjs mission assign --campaign "${campaignDir}" --batch <assign.json> --async --json --compact\`，随后执行 \`mission wait --campaign "${campaignDir}" --json --compact\`。`,
  ].join("\n")
}

export async function runMissionQuickstart({
  repo = "",
  goal = "",
  campaignDir = "",
  datasetFile = "",
  workerCount = DEFAULT_MISSION_WORKERS,
  limit = 6,
  language = "",
  model = DEFAULT_OPTIONS.qualityRepairModel,
  effort = "high",
  isolation = "container",
  account = "",
  allowCopyleft = false,
  setupDeps = false,
  skipBaselineVerify = false,
  simulate = false,
  gatewayKeyFile = "",
  apiKeyFile = "",
  workerApiKeyFiles = {},
  accountId = "",
  accountProfile = "",
  repoDenylistFile = "",
  client = null,
  licenseChecker = null,
  checkBinary = defaultCheckBinary,
  runShell = defaultRunShell,
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  if (simulate) {
    return runQuickstartSimulation({
      campaignDir,
      gitBin,
      gitExec,
      runShell,
      now,
      env,
      onLog,
    })
  }

  const rawTarget = String(repo || ".").trim() || "."
  const isDatasetTarget = Boolean(datasetFile) || (/\.(?:jsonl|json)$/i.test(rawTarget) && existsSync(rawTarget))
  const resolvedDataset = datasetFile ? resolve(datasetFile) : (isDatasetTarget ? resolve(rawTarget) : "")
  const isLocalDir = !isDatasetTarget && existsSync(rawTarget)
  const effectiveRepo = isLocalDir ? resolve(rawTarget) : rawTarget
  const steps = []

  // 1. Discover complex S-tier tasks
  let discovery = null
  if (resolvedDataset) {
    discovery = importSweDatasetTasks({ filePath: resolvedDataset, language, minFiles: 2, limit })
    steps.push({ step: "discover", ok: true, source: "swe-dataset", totalTasks: discovery.totalTasks })
  } else if (isLocalDir) {
    discovery = discoverRepoHotspots({ repoPath: effectiveRepo, maxTasks: limit, checkBinary, gitExec, env })
    steps.push({ step: "discover", ok: true, source: "hotspots", totalTasks: discovery.totalTasks })
  } else {
    discovery = await discoverGithubComplexIssues({
      repos: [effectiveRepo],
      language,
      maxRepos: 1,
      maxIssuesPerRepo: limit,
      repoDenylistFile,
      client,
      now,
      env,
      onLog,
    })
    steps.push({ step: "discover", ok: true, source: "github", totalTasks: discovery.totalTasks })
  }

  const discoveredTasks = Array.isArray(discovery?.tasks) ? discovery.tasks : []
  const topTitle = discoveredTasks[0]?.title || ""
  const effectiveGoal = String(goal || "").trim()
    || (topTitle
      ? `逐个完成 ${discoveredTasks.length} 个有限工程任务（首推：${topTitle.slice(0, 60)}）：每项只交付 1 个明确缺陷修复或验证目标，补齐指定回归并验收即停`
      : `为 ${basename(effectiveRepo)} 选定 1 个有源码依据的缺陷或缺口，补齐 1 条回归测试并验收通过后停止；禁止开放式全面审查`)

  const targetInitRepo = resolvedDataset
    ? (discoveredTasks[0]?.repo || effectiveRepo)
    : effectiveRepo

  // 2. Initialize Fixed Worker Pool + Environment Preflight + Project Memory
  const absCampaign = resolve(
    campaignDir || join(tmpdir(), `magpie-mission-quickstart-${slugify(basename(targetInitRepo), 20)}-${String(now()).slice(-6)}`),
  )
  const initRes = await initMission({
    repo: targetInitRepo,
    goal: effectiveGoal,
    campaignDir: absCampaign,
    workerCount,
    model,
    effort,
    isolation,
    allowCopyleft,
    fixedWorkers: true,
    setupDeps,
    skipBaselineVerify,
    gatewayKeyFile,
    apiKeyFile,
    workerApiKeyFiles,
    accountId,
    accountProfile,
    repoDenylistFile,
    client,
    licenseChecker,
    checkBinary,
    runShell,
    gitBin,
    gitExec,
    now,
    env,
    onLog,
  })
  if (!initRes.ok) {
    return { ok: false, mode: "quickstart", status: initRes.status, reason: initRes.reason, steps, init: initRes }
  }
  steps.push({
    step: "init",
    ok: true,
    campaignDir: initRes.campaignDir,
    workers: initRes.workers.length,
    workerCanSelfVerify: Boolean(initRes.environment?.workerCanSelfVerify),
  })

  // 3. Enqueue discovered tasks through Pre-Dispatch Complexity Gate
  const enqueueRes = discoveredTasks.length
    ? enqueueMissionTasks({ campaignDir: absCampaign, tasks: discoveredTasks, now })
    : { ok: true, addedCount: 0, skippedCount: 0, rejectedCount: 0, added: [], skipped: [], rejected: [], queuedCount: 0 }
  steps.push({
    step: "enqueue",
    ok: true,
    addedCount: enqueueRes.addedCount,
    rejectedCount: enqueueRes.rejectedCount,
    queuedCount: enqueueRes.queuedCount,
  })

  const missionNow = loadMissionState(absCampaign)
  const queuedTasks = (missionNow?.tasks || []).filter((t) => t.status === "queued")
  const leaderPrompt = buildQuickstartBriefingPrompt({
    repo: initRes.repo,
    goal: effectiveGoal,
    campaignDir: absCampaign,
    workerCount: initRes.workers.length,
    model,
    account,
    tasks: queuedTasks,
    environment: initRes.environment,
  })

  return {
    ok: true,
    mode: "quickstart",
    simulate: false,
    repo: initRes.repo,
    goal: effectiveGoal,
    campaignDir: absCampaign,
    summaryFile: initRes.summaryFile,
    environment: initRes.environment,
    workers: initRes.workers,
    discoveredCount: discoveredTasks.length,
    queuedCount: queuedTasks.length,
    rejectedCount: enqueueRes.rejectedCount,
    topTasks: queuedTasks.slice(0, 6).map((t) => ({
      id: t.id,
      workstream: t.workstream,
      branch: t.branch,
      scope: t.scope,
      dependsOn: t.dependsOn,
      title: t.title,
    })),
    memory: listMissionMemory(absCampaign).entries,
    steps,
    leaderPrompt,
  }
}

async function runQuickstartSimulation({
  campaignDir = "",
  gitBin = "git",
  gitExec = defaultGitExec,
  runShell = defaultRunShell,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  const simBase = resolve(campaignDir || join(tmpdir(), `magpie-mission-sim-${String(now()).slice(-8)}`))
  const demoRepo = join(simBase, "demo-repo")
  const simCampaign = join(simBase, "campaign")
  mkdirSync(join(demoRepo, "src"), { recursive: true })
  mkdirSync(join(demoRepo, "tests"), { recursive: true })

  const simGitEnv = {
    ...env,
    GIT_AUTHOR_NAME: "Quickstart Demo",
    GIT_AUTHOR_EMAIL: "demo@example.com",
    GIT_COMMITTER_NAME: "Quickstart Demo",
    GIT_COMMITTER_EMAIL: "demo@example.com",
  }

  // Create self-contained demo repo with a real multi-file bug (parser + router)
  if (!existsSync(join(demoRepo, ".git"))) {
    gitExec(demoRepo, ["init", "-b", "main"], { gitBin, env: simGitEnv })
    writeFileSync(join(demoRepo, "LICENSE"), "MIT License\nPermission is hereby granted, free of charge\n", "utf8")
    writeFileSync(join(demoRepo, "package.json"), JSON.stringify({
      name: "quickstart-demo-router",
      version: "1.0.0",
      type: "module",
      license: "MIT",
      scripts: { test: "node --test" },
    }, null, 2), "utf8")
    writeFileSync(join(demoRepo, "src", "parser.mjs"), [
      "export function parsePort(raw) {",
      "  // BUG: empty string coerces to 0 and negative values pass through",
      "  return Number(raw)",
      "}",
      "",
    ].join("\n"), "utf8")
    writeFileSync(join(demoRepo, "src", "router.mjs"), [
      "import { parsePort } from './parser.mjs'",
      "export function buildEndpoint(host, rawPort) {",
      "  const port = parsePort(rawPort)",
      "  return `${host}:${port}`",
      "}",
      "",
    ].join("\n"), "utf8")
    writeFileSync(join(demoRepo, "tests", "smoke.test.mjs"), [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "import { buildEndpoint } from '../src/router.mjs'",
      "test('builds basic endpoint', () => {",
      "  assert.equal(buildEndpoint('127.0.0.1', '8080'), '127.0.0.1:8080')",
      "})",
      "",
    ].join("\n"), "utf8")
    gitExec(demoRepo, ["add", "-A"], { gitBin, env: simGitEnv })
    gitExec(demoRepo, ["commit", "-m", "initial demo repo"], { gitBin, env: simGitEnv })
  }

  const timeline = []
  const logStep = (stage, detail) => {
    timeline.push({ stage, ...detail })
    onLog(`[quickstart-sim] ${stage}: ${detail.summary}`)
  }

  // Step 1: Init 2 Fixed Workers + Baseline Verify + Auto Memory
  const initRes = await initMission({
    repo: demoRepo,
    goal: "修复端口解析与路由构建的跨模块非法输入缺陷并建立回归测试网",
    campaignDir: simCampaign,
    workerCount: 2,
    model: "gpt-5.4",
    isolation: "off",
    runShell,
    gitBin,
    gitExec,
    now,
    env: simGitEnv,
  })
  logStep("1_init_pool", {
    ok: initRes.ok,
    summary: `初始化 ${initRes.workers.length} 个固定 Worker，基线测试=${initRes.environment?.workerCanSelfVerify ? "PASS" : "FAIL"}，自动写入项目记忆`,
  })

  // Step 2: Enqueue tasks showing Pre-Dispatch Complexity Gate rejecting B/C-tier chores
  const enqRes = enqueueMissionTasks({
    campaignDir: simCampaign,
    tasks: [
      { id: "sim-typo", title: "Fix typo in README only", workstream: "docs" },
      { id: "sim-readonly", title: "只读审查 src/parser.mjs 不要修改代码", workstream: "audit" },
      {
        id: "sim-port-contract",
        title: "跨模块修复 src/parser.mjs 与 src/router.mjs 的非法端口校验并补全边界回归测试",
        workstream: "port-contract",
        branch: "mission/port-contract",
        scope: ["src/parser.mjs", "src/router.mjs", "tests/router-port.test.mjs"],
      },
    ],
    now,
  })
  logStep("2_complexity_gate_enqueue", {
    ok: enqRes.addedCount === 1 && enqRes.rejectedCount === 2,
    added: enqRes.addedCount,
    rejected: enqRes.rejectedCount,
    summary: `派前门禁拦下 ${enqRes.rejectedCount} 个 B/C 档浅任务（typo/只读），放行 ${enqRes.addedCount} 个真多文件复杂任务`,
  })

  // Step 3: Prove spoon-fed Turn 1 is rejected with ZERO Worker calls
  let spoonBlocked = false
  try {
    await dispatchMissionWorkers({
      campaignDir: simCampaign,
      mode: "assign",
      assignments: [{
        workerId: "worker-1",
        taskId: "sim-port-contract",
        prompt: "直接应用下面 diff：\ndiff --git a/src/parser.mjs b/src/parser.mjs\n+++ b/src/parser.mjs\n@@ -1 +1 @@\n+export const parsePort = () => 80",
      }],
      execWorker: async () => ({ status: 0, sessionId: "never-called", stdout: "" }),
      runShell,
      gitBin,
      gitExec,
      now,
      env: simGitEnv,
    })
  } catch (err) {
    spoonBlocked = /spoon_fed_solution/.test(String(err.message))
  }
  logStep("3_anti_spoon_feed", {
    ok: spoonBlocked,
    summary: spoonBlocked ? "成功拦截 Turn 1 剧透 diff 补丁（零会话消耗）" : "未拦截剧透",
  })

  // Step 4: Turn 1 — Worker writes failing regression test + incomplete fix -> red verify + structured diagnostics
  const mockSessionMetrics = new Map()
  const turn1Res = await dispatchMissionWorkers({
    campaignDir: simCampaign,
    mode: "assign",
    assignments: [{
      workerId: "worker-1",
      taskId: "sim-port-contract",
      prompt: "追踪 src/parser.mjs 到 src/router.mjs 的端口解析与调用契约，先为非法端口（空串、负数、超 65535）补写失败回归测试，再跨文件实现严格校验并跑通 node --test。",
    }],
    execWorker: async ({ cwd }) => {
      writeFileSync(join(cwd, "src", "parser.mjs"), [
        "export function parsePort(raw) {",
        "  const n = Number(raw)",
        "  if (!Number.isInteger(n) || n < 0) throw new RangeError(`Invalid port: ${raw}`)",
        "  return n",
        "}",
        "",
      ].join("\n"), "utf8")
      writeFileSync(join(cwd, "tests", "router-port.test.mjs"), [
        "import assert from 'node:assert/strict'",
        "import test from 'node:test'",
        "import { buildEndpoint } from '../src/router.mjs'",
        "test('rejects empty string, zero, negative, and >65535 ports', () => {",
        "  assert.throws(() => buildEndpoint('127.0.0.1', ''), /Invalid port/)",
        "  assert.throws(() => buildEndpoint('127.0.0.1', '-5'), /Invalid port/)",
        "  assert.throws(() => buildEndpoint('127.0.0.1', '70000'), /Invalid port/)",
        "})",
        "",
      ].join("\n"), "utf8")
      mockSessionMetrics.set("sim-sess-1", {
        realUserTurns: 1,
        meaningfulUserTurns: 1,
        assistantTurns: 9,
        toolCalls: 5,
        unmatchedToolCalls: 0,
        codeEditCalls: 2,
        testRunCalls: 1,
        testRunPassed: 0,
        testRunFailed: 1,
        selfCorrectionCycles: 0,
      })
      return { status: 0, sessionId: "sim-sess-1", stdout: "Wrote regression test and initial parsePort check; empty string and >65535 still failing." }
    },
    inspectSession: async ({ sessionId }) => mockSessionMetrics.get(sessionId) || null,
    runShell,
    gitBin,
    gitExec,
    now,
    env: simGitEnv,
  })
  const insp1 = await inspectMission({
    campaignDir: simCampaign,
    includeDiff: false,
    inspectSession: async ({ sessionId }) => mockSessionMetrics.get(sessionId) || null,
    gitBin,
    gitExec,
    now,
    env: simGitEnv,
  })
  const w1AfterT1 = insp1.workers.find((w) => w.workerId === "worker-1")
  logStep("4_turn1_repro_and_diagnose", {
    ok: w1AfterT1.verify?.passed === false && w1AfterT1.diagnostics?.hasIssues === true,
    verifyPassed: w1AfterT1.verify?.passed,
    failedTests: w1AfterT1.diagnostics?.failedTests?.slice(0, 2),
    recommendedNext: w1AfterT1.recommendedNextAction,
    summary: `Turn 1 产出红灯测试（verify=FAIL），inspect 自动抽取失败诊断并提示 next=${w1AfterT1.recommendedNextAction}`,
  })

  // Step 5: Turn 2 Reply — Leader reviews diagnostics -> Worker self-corrects across 2 source files + 1 test file -> S-tier green!
  await dispatchMissionWorkers({
    campaignDir: simCampaign,
    mode: "reply",
    assignments: [{
      workerId: "worker-1",
      prompt: "看到 tests/router-port.test.mjs 报错：空字符串转成 0 且 70000 漏检。请在 src/parser.mjs 先判空串并限定 1..65535，同时在 src/router.mjs 补齐空 host 校验与清晰错误信息，重跑 node --test 验证全绿。",
    }],
    execWorker: async ({ cwd }) => {
      writeFileSync(join(cwd, "src", "parser.mjs"), [
        "export function parsePort(raw) {",
        "  const text = String(raw ?? '').trim()",
        "  if (!text) throw new RangeError('Invalid port: empty')",
        "  const n = Number(text)",
        "  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new RangeError(`Invalid port: ${raw}`)",
        "  return n",
        "}",
        "",
      ].join("\n"), "utf8")
      writeFileSync(join(cwd, "src", "router.mjs"), [
        "import { parsePort } from './parser.mjs'",
        "export function buildEndpoint(host, rawPort) {",
        "  const cleanHost = String(host ?? '').trim()",
        "  if (!cleanHost) throw new TypeError('Invalid host: empty')",
        "  const port = parsePort(rawPort)",
        "  return `${cleanHost}:${port}`",
        "}",
        "",
      ].join("\n"), "utf8")
      mockSessionMetrics.set("sim-sess-1", {
        realUserTurns: 2,
        meaningfulUserTurns: 2,
        assistantTurns: 19,
        toolCalls: 11,
        unmatchedToolCalls: 0,
        codeEditCalls: 4,
        testRunCalls: 2,
        testRunPassed: 1,
        testRunFailed: 1,
        selfCorrectionCycles: 1,
      })
      return { status: 0, sessionId: "sim-sess-1", stdout: "Fixed parser and router across 2 source files; node --test passed." }
    },
    inspectSession: async ({ sessionId }) => mockSessionMetrics.get(sessionId) || null,
    runShell,
    gitBin,
    gitExec,
    now,
    env: simGitEnv,
  })
  logStep("5_turn2_self_correct_green", {
    ok: true,
    summary: "Turn 2 纠偏跨 2 源码 + 1 测试文件，Worker 自跑单测转绿（u=2, a=19, engineeringDepth=s_tier）",
  })

  // Step 6: Complete & Retire Session + Persist Lesson into MEMORY.md
  const compRes = await completeMissionTask({
    campaignDir: simCampaign,
    workerId: "worker-1",
    keepSessionOpen: false,
    lesson: "端口校验必须先 trim 判空再校验 1..65535，避免 Number('') === 0 漏检",
    lessonKind: "pitfall",
    inspectSession: async ({ sessionId }) => mockSessionMetrics.get(sessionId) || null,
    runShell,
    gitBin,
    gitExec,
    now,
    env: simGitEnv,
  })
  logStep("6_complete_s_tier_and_memory", {
    ok: compRes.ok,
    engineeringDepth: compRes.completed?.sTier?.engineeringDepth,
    mergeStatus: compRes.completed?.mergeReadiness?.status,
    commit: compRes.completed?.commitAfter?.slice(0, 8),
    summary: `S 档终验通过（depth=${compRes.completed?.sTier?.engineeringDepth}，merge=${compRes.completed?.mergeReadiness?.status}），已提交并沉淀 MEMORY.md`,
  })

  return {
    ok: Boolean(compRes.ok && spoonBlocked && enqRes.rejectedCount === 2),
    mode: "quickstart",
    simulate: true,
    sandboxDir: simBase,
    campaignDir: simCampaign,
    summaryFile: join(simCampaign, MISSION_SUMMARY_FILE),
    memoryFile: join(simCampaign, MISSION_MEMORY_MD),
    completed: compRes.completed,
    memory: listMissionMemory(simCampaign).entries,
    timeline,
  }
}
