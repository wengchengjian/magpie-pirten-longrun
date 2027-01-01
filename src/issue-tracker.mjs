import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

import {
  buildIssueBranchName,
  buildIssueTaskPrompts,
  buildPrFeedbackTasks,
  collectOpenPrSignals,
  createGithubClient,
  DEFAULT_MAX_ISSUE_RESUME_ATTEMPTS,
  filterAndScoreIssue,
  hasOpenCrossReferencedPr,
  inspectTrackedPrs,
  issueKey,
  loadIssueLedger,
  parseRepoFullName,
  promoteReadyPrs,
  readRepoContributionGuide,
  saveIssueLedger,
  summarizeIssueComments,
  updateIssueLedger,
} from "./issue-farming.mjs"
import {
  classifyRepoDenyReason,
  getDeniedRepoEntry,
  loadRepoDenylist,
  recordDeniedRepo,
} from "./repo-policy.mjs"

export const TRACKER_STATE_VERSION = 1
export const DEFAULT_TRACKER_CONCURRENCY = 2
export const DEFAULT_TRACKER_MAX_ACTIVE_PRS = 3
export const DEFAULT_TRACKER_INTERVAL_MS = 5 * 60 * 1000
export const DEFAULT_TRACKER_MAX_PAGES = 5
export const DEFAULT_TRACKER_WATCH_INTERVAL_MS = 5_000
export const DEFAULT_TRACKER_STALL_WARN_MS = 10 * 60 * 1000
export const TRACKER_SUMMARY_FILE = "SUMMARY.md"
export const TRACKER_SETTLED_STATUSES = new Set([
  "planned",
  "dispatched",
  "timeout_resumable",
  "at_pr_cap",
  "idle",
  "stopped_gracefully",
  "execution_failed",
  "denied",
  "license_blocked",
])

const MONOREPO_SCAN_CONTAINERS = Object.freeze([
  "packages",
  "sdk",
  "services",
  "runtime",
  "apps",
  "app",
  "tooling",
  "modules",
  "libs",
  "plugins",
  "cmd",
  "crates",
])

const SKIP_SCAN_NAMES = new Set([
  ".git", "node_modules", "dist", "build", "out", "target", ".next", ".nuxt",
  ".venv", "venv", "__pycache__", "vendor", ".cache", ".turbo", "coverage",
])

const PLACEHOLDER_NPM_TEST_RE = /no test specified/i
const TRIAGE_MARKER_RE = /\[ISSUE_TRIAGE:\s*(not_reproducible|already_fixed|needs_info)\s*\]([^\n]*)/i

function isObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function writeJsonAtomic(filePath, data) {
  const abs = resolve(filePath)
  mkdirSync(dirname(abs), { recursive: true })
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`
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

const binaryCache = new Map()
export function defaultCheckBinary(cmd) {
  const key = String(cmd || "").trim()
  if (!key || !/^[A-Za-z0-9._-]+$/.test(key)) return false
  if (binaryCache.has(key)) return binaryCache.get(key)
  let ok = false
  try {
    const res = process.platform === "win32"
      ? spawnSync(`${key} --version`, {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "pipe"],
          shell: true,
          windowsHide: true,
        })
      : spawnSync(key, ["--version"], {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
    ok = !res.error && res.status === 0
  } catch {
    ok = false
  }
  binaryCache.set(key, ok)
  return ok
}

function normalizeRelPath(rel) {
  const cleaned = String(rel || ".").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
  return cleaned || "."
}

function detectWorkspaceEntry(dir, relPath, { checkBinary = defaultCheckBinary } = {}) {
  const normRel = normalizeRelPath(relPath)
  const isRoot = normRel === "."
  const segments = isRoot ? [] : normRel.split("/").filter(Boolean)

  if (existsSync(join(dir, "Cargo.toml"))) {
    return {
      relPath: normRel,
      name: segments.at(-1) || "root",
      stack: "rust",
      verifyCmd: null,
      extraChecks: [],
      supported: false,
      toolchainReady: false,
      unsupportedReason: "Rust project (Cargo.toml)",
      keywords: [...segments],
    }
  }

  const pkgPath = join(dir, "package.json")
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
      const scripts = isObject(pkg?.scripts) ? pkg.scripts : {}
      const testScript = typeof scripts.test === "string" ? scripts.test.trim() : ""
      const hasValidTest = Boolean(testScript && !PLACEHOLDER_NPM_TEST_RE.test(testScript))
      const verifyCmd = hasValidTest
        ? (isRoot ? "npm test" : `npm --prefix ${normRel} test`)
        : null
      const extraChecks = []
      for (const name of ["typecheck", "lint", "check"]) {
        if (typeof scripts[name] === "string" && scripts[name].trim()) {
          extraChecks.push({
            name,
            command: isRoot ? `npm run ${name}` : `npm --prefix ${normRel} run ${name}`,
          })
        }
      }
      const pkgName = String(pkg?.name || "").replace(/^@[^/]+\//, "").trim()
      const keywords = [...new Set([...segments, pkgName].filter(Boolean).map((s) => s.toLowerCase()))]
      return {
        relPath: normRel,
        name: pkgName || segments.at(-1) || "root",
        stack: "node",
        verifyCmd,
        extraChecks,
        supported: Boolean(verifyCmd),
        toolchainReady: Boolean(checkBinary("node") && checkBinary("npm")),
        unsupportedReason: verifyCmd ? null : "no test script in package.json",
        keywords,
      }
    } catch {}
  }

  if (existsSync(join(dir, "go.mod"))) {
    const verifyCmd = isRoot ? "go test ./..." : `go -C ${normRel} test ./...`
    const keywords = [...new Set([...segments, "go", "golang"].filter(Boolean).map((s) => s.toLowerCase()))]
    return {
      relPath: normRel,
      name: segments.at(-1) || "root",
      stack: "go",
      verifyCmd,
      extraChecks: [],
      supported: true,
      toolchainReady: Boolean(checkBinary("go")),
      unsupportedReason: null,
      keywords,
    }
  }

  if (existsSync(join(dir, "pyproject.toml")) || existsSync(join(dir, "pytest.ini")) || existsSync(join(dir, "setup.py"))) {
    const verifyCmd = isRoot ? "pytest" : `pytest ${normRel}`
    const keywords = [...new Set([...segments, "python", "pytest"].filter(Boolean).map((s) => s.toLowerCase()))]
    const ready = Boolean(checkBinary("pytest") || checkBinary("python3") || checkBinary("python"))
    return {
      relPath: normRel,
      name: segments.at(-1) || "root",
      stack: "python",
      verifyCmd,
      extraChecks: [],
      supported: true,
      toolchainReady: ready,
      unsupportedReason: null,
      keywords,
    }
  }

  const pubspecPath = join(dir, "pubspec.yaml")
  if (existsSync(pubspecPath)) {
    let isFlutter = false
    try {
      const content = readFileSync(pubspecPath, "utf8").slice(0, 4096)
      isFlutter = /^\s*flutter\s*:/m.test(content) || /\bsdk:\s*flutter\b/i.test(content)
    } catch {}
    const stack = isFlutter ? "flutter" : "dart"
    const bin = isFlutter ? "flutter" : "dart"
    const verifyCmd = isRoot ? `${bin} test` : `cd ${normRel} && ${bin} test`
    const keywords = [...new Set([...segments, stack, "dart", ...(isFlutter ? ["flutter", "app"] : [])].filter(Boolean).map((s) => s.toLowerCase()))]
    return {
      relPath: normRel,
      name: segments.at(-1) || "root",
      stack,
      verifyCmd,
      extraChecks: [],
      supported: true,
      toolchainReady: Boolean(checkBinary(bin)),
      unsupportedReason: null,
      keywords,
    }
  }

  return null
}

export function buildRepoProfile(repoDir, {
  fullName = "",
  checkBinary = defaultCheckBinary,
} = {}) {
  if (!repoDir || !existsSync(repoDir)) {
    throw new Error(`Repository directory does not exist: ${repoDir}`)
  }
  const absDir = resolve(repoDir)
  const workspaces = []
  const seenPaths = new Set()

  const tryAdd = (dirPath, relPath) => {
    const norm = normalizeRelPath(relPath)
    if (seenPaths.has(norm)) return
    const entry = detectWorkspaceEntry(dirPath, norm, { checkBinary })
    if (!entry) return
    seenPaths.add(norm)
    workspaces.push(entry)
  }

  // 1. Check repository root
  tryAdd(absDir, ".")

  // 2. Scan monorepo container directories (depth 1 and 2)
  let topEntries = []
  try {
    topEntries = readdirSync(absDir, { withFileTypes: true })
  } catch {}
  for (const dirent of topEntries) {
    if (!dirent.isDirectory() || SKIP_SCAN_NAMES.has(dirent.name) || dirent.name.startsWith(".")) continue
    const childDir = join(absDir, dirent.name)
    tryAdd(childDir, dirent.name)
    if (MONOREPO_SCAN_CONTAINERS.includes(dirent.name.toLowerCase())) {
      let subEntries = []
      try {
        subEntries = readdirSync(childDir, { withFileTypes: true })
      } catch {}
      for (const sub of subEntries) {
        if (!sub.isDirectory() || SKIP_SCAN_NAMES.has(sub.name) || sub.name.startsWith(".")) continue
        tryAdd(join(childDir, sub.name), `${dirent.name}/${sub.name}`)
      }
    }
  }

  const guide = readRepoContributionGuide(absDir)
  let deliveryMode = "pr"
  let deliveryDowngradeReason = ""
  if (guide?.noExternalPrs) {
    deliveryMode = "local_patch"
    deliveryDowngradeReason = `policy_no_external_prs: ${guide.noExternalPrsMatch || "repository does not accept external PRs"}`
  } else if (guide?.noAiPrs) {
    deliveryMode = "local_patch"
    deliveryDowngradeReason = `policy_no_ai_prs: ${guide.noAiMatch || "explicit no-AI PR policy"}`
  }

  const runnableWorkspaces = workspaces.filter((ws) => ws.supported && ws.toolchainReady && ws.verifyCmd)
  return {
    version: 1,
    fullName: fullName || null,
    repoDir: absDir,
    isMonorepo: workspaces.length > 1 || (workspaces.length === 1 && workspaces[0].relPath !== "."),
    workspaces,
    runnableWorkspaceCount: runnableWorkspaces.length,
    contributionGuide: guide,
    deliveryMode,
    deliveryDowngradeReason: deliveryDowngradeReason || null,
    builtAt: new Date().toISOString(),
  }
}

export function saveRepoProfile(filePath, profile) {
  if (!filePath) return
  writeJsonAtomic(filePath, profile)
}

export function loadRepoProfile(filePath) {
  return readJsonIfExists(filePath)
}

const STACK_ISSUE_HINTS = {
  node: /\b(?:npm|pnpm|yarn|node(?:\.js)?|typescript|javascript|tsconfig|package\.json|sdk\/plugin-kit)\b|\.[cm]?[jt]sx?\b/i,
  go: /\b(?:golang|go\s+test|go\.mod|goroutine|nil pointer|panic:)\b|\.go\b/i,
  python: /\b(?:python|pytest|pyproject|pip|traceback|pydantic|flask|django)\b|\.py\b/i,
  flutter: /\b(?:flutter|widget|dart|pubspec|app\/|android|ios|webview|滚动容器)\b|\.dart\b/i,
  dart: /\b(?:dart|pubspec|flutter)\b|\.dart\b/i,
  rust: /\b(?:rust|cargo|crate|rustc)\b|\.rs\b/i,
}

export function routeIssueToWorkspace(issue, profile, {
  subsystems = [],
} = {}) {
  const workspaces = Array.isArray(profile?.workspaces) ? profile.workspaces : []
  if (!workspaces.length) {
    return { matched: false, reason: "no_detected_workspaces", workspace: null }
  }

  const allowedSubsystems = (Array.isArray(subsystems) ? subsystems : [])
    .map((s) => normalizeRelPath(s).toLowerCase())
    .filter((s) => s && s !== ".")

  const candidateWorkspaces = allowedSubsystems.length
    ? workspaces.filter((ws) => {
        const rel = ws.relPath.toLowerCase()
        return allowedSubsystems.some((sub) => rel === sub || rel.startsWith(`${sub}/`) || ws.name.toLowerCase() === sub)
      })
    : workspaces

  if (!candidateWorkspaces.length) {
    return { matched: false, reason: "no_matching_subsystem_workspace", workspace: null }
  }

  const text = [
    issue?.title || "",
    issue?.bodyExcerpt || issue?.body || "",
    issue?.commentsExcerpt || "",
    ...(Array.isArray(issue?.labels) ? issue.labels : []),
  ].join("\n").toLowerCase()

  // Single workspace repository (non-monorepo): direct match unless subsystem filter excluded it
  if (candidateWorkspaces.length === 1 && !profile.isMonorepo) {
    const ws = candidateWorkspaces[0]
    if (!ws.supported) return { matched: false, reason: ws.unsupportedReason || "unsupported_workspace", workspace: ws }
    if (!ws.toolchainReady) return { matched: false, reason: `toolchain_unavailable:${ws.stack}`, workspace: ws }
    return { matched: true, workspace: ws, score: 10, reason: "single_workspace" }
  }

  // Score each workspace against the issue text
  const scored = candidateWorkspaces.map((ws) => {
    let score = 0
    const rel = ws.relPath.toLowerCase()
    if (rel !== "." && text.includes(rel)) score += 50
    for (const kw of ws.keywords || []) {
      if (kw.length >= 3 && text.includes(kw)) score += 18
    }
    const stackRe = STACK_ISSUE_HINTS[ws.stack]
    if (stackRe && stackRe.test(text)) score += 20
    if (ws.relPath === ".") score += 5
    return { ws, score }
  })
  scored.sort((a, b) => b.score - a.score)

  const best = scored[0]
  // If we have an explicit top match (score > 0), honor its toolchain status so we don't misroute
  // a Flutter/Dart issue into a Node SDK workspace just because Node is installed!
  if (best && best.score >= 20) {
    if (!best.ws.supported) {
      return { matched: false, reason: best.ws.unsupportedReason || `unsupported_workspace:${best.ws.relPath}`, workspace: best.ws }
    }
    if (!best.ws.toolchainReady) {
      return { matched: false, reason: `toolchain_unavailable:${best.ws.stack} (${best.ws.relPath})`, workspace: best.ws }
    }
    return { matched: true, workspace: best.ws, score: best.score, reason: `matched:${best.ws.relPath}` }
  }

  // Ambiguous monorepo issue: pick the highest-scoring runnable workspace if root or single runnable exists
  const runnable = scored.filter((item) => item.ws.supported && item.ws.toolchainReady && item.ws.verifyCmd)
  if (!runnable.length) {
    const firstStack = best?.ws?.stack || "unknown"
    return { matched: false, reason: `toolchain_unavailable:${firstStack}`, workspace: best?.ws || null }
  }
  if (allowedSubsystems.length > 0 || runnable.length === 1 || runnable[0].score > 0) {
    return {
      matched: true,
      workspace: runnable[0].ws,
      score: runnable[0].score,
      reason: `fallback:${runnable[0].ws.relPath}`,
    }
  }
  return { matched: false, reason: "ambiguous_monorepo_workspace", workspace: null }
}

export async function syncRepoIssueQueue({
  repo,
  profile,
  queueFile = "",
  issueLedgerFile = "",
  denylistFile = "",
  client = null,
  requiredLabels = [],
  excludeLabels = [],
  subsystems = [],
  explicitIssues = [],
  includeEnhancements = false,
  allowHardwareIssues = false,
  maxPages = DEFAULT_TRACKER_MAX_PAGES,
  perPage = 100,
  enrichTopN = 10,
  nowMs = Date.now(),
  onLog = () => {},
} = {}) {
  const parsed = parseRepoFullName(repo)
  if (!parsed) throw new Error(`Invalid repository specification: ${repo}`)
  const denylist = denylistFile ? loadRepoDenylist(denylistFile) : null
  const denied = getDeniedRepoEntry(denylist, `github:${parsed.fullName.toLowerCase()}`)
  if (denied) {
    throw new Error(`Repository ${parsed.fullName} is denied (${denied.category}): ${denied.reason}`)
  }

  const gh = client || createGithubClient()
  let userLogin = ""
  if (gh.hasAuth()) {
    try {
      userLogin = (await gh.getAuthenticatedUser()).login
    } catch {}
  }

  const ledger = issueLedgerFile ? loadIssueLedger(issueLedgerFile) : null
  const openPulls = await gh.listOpenPulls(parsed.owner, parsed.repo, { perPage: 100 }).catch(() => [])
  const { linkedIssueNumbers, userOpenPrCount } = collectOpenPrSignals(openPulls, userLogin)

  const explicitSet = new Set(
    (Array.isArray(explicitIssues) ? explicitIssues : [])
      .map((n) => Number(n))
      .filter((n) => Number.isSafeInteger(n) && n > 0),
  )

  const rawIssues = []
  const seenIssueNums = new Set()
  const pagesToFetch = Math.max(1, Math.min(10, Math.floor(Number(maxPages)) || DEFAULT_TRACKER_MAX_PAGES))
  for (let page = 1; page <= pagesToFetch; page++) {
    const pageRows = await gh.listOpenIssues(parsed.owner, parsed.repo, { perPage, page })
    if (!Array.isArray(pageRows) || !pageRows.length) break
    for (const row of pageRows) {
      if (row?.pull_request) continue
      const num = Number(row?.number)
      if (!Number.isSafeInteger(num) || seenIssueNums.has(num)) continue
      seenIssueNums.add(num)
      rawIssues.push(row)
    }
    if (pageRows.length < perPage) break
    // If user explicitly asked for specific issue numbers and we already found all of them, stop paging early.
    if (explicitSet.size > 0 && [...explicitSet].every((n) => seenIssueNums.has(n))) break
  }

  // Fetch any explicitly requested issue numbers not seen in recent pages.
  if (explicitSet.size > 0 && typeof gh.getIssue === "function") {
    for (const num of explicitSet) {
      if (seenIssueNums.has(num)) continue
      try {
        const fetched = await gh.getIssue(parsed.owner, parsed.repo, num)
        if (fetched && !fetched.pull_request) {
          seenIssueNums.add(num)
          rawIssues.push(fetched)
        }
      } catch (err) {
        onLog(`[issue-tracker] failed to fetch explicit issue #${num}: ${err?.message || err}`)
      }
    }
  }

  const scored = []
  const skipped = []
  for (const row of rawIssues) {
    const num = Number(row?.number)
    if (explicitSet.size > 0 && !explicitSet.has(num)) continue
    const evalRes = filterAndScoreIssue(row, {
      fullName: parsed.fullName,
      requiredLabels,
      excludeLabels,
      linkedIssueNumbers,
      ledger,
      allowHardwareIssues,
      includeEnhancements,
      explicitIssueNumbers: explicitSet.size > 0 ? explicitSet : null,
      nowMs,
    })
    if (!evalRes.eligible) {
      skipped.push({ number: num, title: row?.title || "", reason: evalRes.reason })
      continue
    }
    const route = profile
      ? routeIssueToWorkspace(evalRes.normalized, profile, { subsystems })
      : { matched: true, workspace: null, score: 0, reason: "no_profile" }
    if (!route.matched) {
      skipped.push({ number: num, title: evalRes.normalized.title, reason: route.reason })
      continue
    }
    const ledgerEntry = ledger?.issues?.[issueKey(parsed.fullName, num)] || null
    const isResuming = ledgerEntry?.status === "timeout_resumable"
    scored.push({
      ...evalRes.normalized,
      score: evalRes.score + (route.score || 0) + (isResuming ? 200 : 0),
      resuming: isResuming,
      resumeAttempts: Number(ledgerEntry?.resumeAttempts || 0),
      workspace: route.workspace
        ? {
            relPath: route.workspace.relPath,
            name: route.workspace.name,
            stack: route.workspace.stack,
            verifyCmd: route.workspace.verifyCmd,
            extraChecks: route.workspace.extraChecks || [],
          }
        : null,
      routeReason: route.reason,
    })
  }

  scored.sort((a, b) => b.score - a.score || b.number - a.number)

  // Deeply verify Top N candidates with Timeline & Comments to avoid colliding with WIP/linked PRs
  const verified = []
  const inspectCount = Math.min(scored.length, Math.max(1, Number(enrichTopN) || 10))
  for (let i = 0; i < scored.length; i++) {
    const cand = scored[i]
    if (i < inspectCount) {
      let commentsExcerpt = ""
      if (typeof gh.listIssueTimeline === "function") {
        const timeline = await gh.listIssueTimeline(parsed.owner, parsed.repo, cand.number).catch(() => [])
        const cross = hasOpenCrossReferencedPr(timeline)
        if (cross.hasOpenPr) {
          skipped.push({ number: cand.number, title: cand.title, reason: `timeline_open_pr:#${cross.prNumber || "?"}` })
          continue
        }
      }
      if (typeof gh.listIssueComments === "function" && cand.comments > 0) {
        const comments = await gh.listIssueComments(parsed.owner, parsed.repo, cand.number).catch(() => [])
        const summary = summarizeIssueComments(comments)
        if (summary.blocked) {
          skipped.push({ number: cand.number, title: cand.title, reason: summary.blockedReason })
          continue
        }
        commentsExcerpt = summary.excerpt
      }
      verified.push({ ...cand, commentsExcerpt, verifiedAt: new Date(nowMs).toISOString() })
    } else {
      verified.push(cand)
    }
  }

  const queueDoc = {
    version: 1,
    fullName: parsed.fullName,
    syncedAt: new Date(nowMs).toISOString(),
    totalScanned: rawIssues.length,
    userOpenPrCount,
    eligibleCount: verified.length,
    skippedCount: skipped.length,
    candidates: verified,
    skippedSummary: skipped.reduce((acc, item) => {
      acc[item.reason] = (acc[item.reason] || 0) + 1
      return acc
    }, {}),
  }
  if (queueFile) writeJsonAtomic(queueFile, queueDoc)

  onLog(
    `[issue-tracker] synced ${parsed.fullName}: scanned=${rawIssues.length} eligible=${verified.length} skipped=${skipped.length} activeUserPrs=${userOpenPrCount}`,
  )
  return {
    fullName: parsed.fullName,
    owner: parsed.owner,
    repo: parsed.repo,
    candidates: verified,
    skipped,
    userOpenPrCount,
    totalScanned: rawIssues.length,
    queue: queueDoc,
  }
}

// ---------------------------------------------------------------------------
// Single-Repo Mirror + Isolated Per-Issue Git Worktrees
// ---------------------------------------------------------------------------

export function ensureRepoMirror({
  repoUrl,
  mirrorDir,
  defaultBranch = "",
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
  onLog = () => {},
} = {}) {
  const absMirror = resolve(mirrorDir)
  if (!existsSync(join(absMirror, ".git"))) {
    mkdirSync(dirname(absMirror), { recursive: true })
    onLog(`[issue-tracker] cloning primary mirror ${repoUrl} -> ${absMirror}`)
    gitExec(dirname(absMirror), ["clone", "--depth", "50", "--no-tags", repoUrl, absMirror], { gitBin, env, timeoutMs: 300_000 })
  } else {
    onLog(`[issue-tracker] fetching upstream updates in ${absMirror}`)
    try {
      gitExec(absMirror, ["fetch", "origin", "--prune", "--depth", "50"], { gitBin, env, timeoutMs: 120_000 })
    } catch {
      gitExec(absMirror, ["fetch", "origin", "--prune"], { gitBin, env, timeoutMs: 120_000 })
    }
  }

  let resolvedBranch = String(defaultBranch || "").trim()
  if (!resolvedBranch) {
    try {
      const ref = String(gitExec(absMirror, ["symbolic-ref", "refs/remotes/origin/HEAD"], { gitBin, env }) || "").trim()
      const m = ref.match(/refs\/remotes\/origin\/(.+)$/)
      if (m) resolvedBranch = m[1]
    } catch {}
  }
  if (!resolvedBranch) {
    try {
      resolvedBranch = String(gitExec(absMirror, ["rev-parse", "--abbrev-ref", "HEAD"], { gitBin, env }) || "").trim()
    } catch {
      resolvedBranch = "main"
    }
  }
  const baseRef = `origin/${resolvedBranch}`
  let headSha = ""
  try {
    headSha = String(gitExec(absMirror, ["rev-parse", baseRef], { gitBin, env }) || "").trim()
  } catch {
    headSha = String(gitExec(absMirror, ["rev-parse", "HEAD"], { gitBin, env }) || "").trim()
  }
  if (headSha && resolvedBranch && baseRef === `origin/${resolvedBranch}`) {
    try {
      gitExec(absMirror, ["update-ref", `refs/heads/${resolvedBranch}`, headSha], { gitBin, env, timeoutMs: 30_000 })
    } catch {}
  }
  return {
    mirrorDir: absMirror,
    defaultBranch: resolvedBranch,
    baseRef,
    headSha,
  }
}

export function ensureIssueWorktree({
  mirrorDir,
  worktreesDir,
  issue,
  baseRef = "HEAD",
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
} = {}) {
  const num = Number(issue?.number)
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid issue number for worktree: ${issue?.number}`)
  }
  const absWorktrees = resolve(worktreesDir)
  mkdirSync(absWorktrees, { recursive: true })
  const worktreePath = join(absWorktrees, `issue-${num}`)
  const branch = buildIssueBranchName(num, issue?.title || `issue-${num}`)
  return ensureStandaloneWorktree({
    sourceRepoDir: mirrorDir,
    worktreePath,
    branch,
    baseRef,
    gitBin,
    gitExec,
    env,
  })
}

export function ensureStandaloneWorktree({
  sourceRepoDir,
  worktreePath,
  branch,
  baseRef = "HEAD",
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
} = {}) {
  const absSource = resolve(sourceRepoDir)
  const absTarget = resolve(worktreePath)
  const dotGit = join(absTarget, ".git")

  const cloneAt = (commitSha, { linkedWorktree = false, legacyBranch = "" } = {}) => {
    let originUrl = ""
    try {
      originUrl = String(gitExec(absSource, ["config", "--get", "remote.origin.url"], {
        gitBin, env, timeoutMs: 10_000,
      }) || "").trim()
    } catch {}
    let sourceBranch = legacyBranch || (baseRef.startsWith("origin/") ? baseRef.slice("origin/".length) : baseRef)
    if (sourceBranch === "HEAD" || !sourceBranch) sourceBranch = ""
    let sourceBranchExists = false
    if (sourceBranch) {
      try {
        gitExec(absSource, ["show-ref", "--verify", "--quiet", `refs/heads/${sourceBranch}`], { gitBin, env, timeoutMs: 10_000 })
        sourceBranchExists = true
      } catch {}
    }
    mkdirSync(dirname(absTarget), { recursive: true })
    const tempTarget = `${absTarget}.clone-${process.pid}-${Date.now()}`
    rmSync(tempTarget, { recursive: true, force: true })
    const cloneArgs = ["clone", "--no-local", "--no-checkout", "--single-branch", "--no-tags"]
    if (sourceBranchExists) cloneArgs.push("--branch", sourceBranch)
    cloneArgs.push(absSource, tempTarget)
    try {
      gitExec(dirname(absTarget), cloneArgs, {
        gitBin, env, timeoutMs: 120_000,
      })
      gitExec(tempTarget, ["config", "core.autocrlf", "false"], { gitBin, env, timeoutMs: 10_000 })
      gitExec(tempTarget, ["config", "core.eol", "lf"], { gitBin, env, timeoutMs: 10_000 })
      gitExec(tempTarget, ["checkout", "-B", branch, commitSha], { gitBin, env, timeoutMs: 120_000 })
      if (originUrl) {
        gitExec(tempTarget, ["remote", "set-url", "origin", originUrl], { gitBin, env, timeoutMs: 15_000 })
      } else {
        gitExec(tempTarget, ["remote", "remove", "origin"], { gitBin, env, timeoutMs: 15_000 })
      }
      rmSync(join(tempTarget, ".git", "logs"), { recursive: true, force: true })
      if (linkedWorktree) {
        gitExec(absSource, ["worktree", "remove", "--force", absTarget], { gitBin, env, timeoutMs: 60_000 })
      } else {
        rmSync(absTarget, { recursive: true, force: true })
      }
      renameSync(tempTarget, absTarget)
    } finally {
      rmSync(tempTarget, { recursive: true, force: true })
    }
  }

  if (existsSync(dotGit)) {
    if (statSync(dotGit).isDirectory()) {
      const headSha = String(gitExec(absTarget, ["rev-parse", "HEAD"], { gitBin, env }) || "").trim()
      return { worktreePath: absTarget, branch, commit: headSha, reused: true }
    }
    const dirty = String(gitExec(absTarget, ["status", "--porcelain"], { gitBin, env }) || "").trim()
    if (dirty) {
      throw new Error(
        `Cannot move linked worktree "${absTarget}" into a standalone sandbox while it has uncommitted changes; commit or clean it first`,
      )
    }
  }

  const isLegacyWorktree = existsSync(dotGit) && statSync(dotGit).isFile()
  const legacyHead = isLegacyWorktree
    ? String(gitExec(absTarget, ["rev-parse", "HEAD"], { gitBin, env }) || "").trim()
    : ""
  let legacyBranch = ""
  if (isLegacyWorktree) {
    try {
      legacyBranch = String(gitExec(absTarget, ["symbolic-ref", "--short", "HEAD"], { gitBin, env }) || "").trim()
    } catch {}
  }
  const commitSha = legacyHead || String(gitExec(absSource, ["rev-parse", baseRef], { gitBin, env }) || "").trim()
  cloneAt(commitSha, { linkedWorktree: isLegacyWorktree, legacyBranch })
  const headSha = String(gitExec(absTarget, ["rev-parse", "HEAD"], { gitBin, env }) || "").trim()
  return { worktreePath: absTarget, branch, commit: headSha, reused: isLegacyWorktree }
}

export function cleanupIssueWorktree({
  mirrorDir,
  worktreePath,
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
} = {}) {
  if (!worktreePath || !existsSync(worktreePath)) return { removed: false }
  try {
    const dotGit = join(worktreePath, ".git")
    const linkedWorktree = existsSync(dotGit) && statSync(dotGit).isFile()
    if (linkedWorktree && mirrorDir && existsSync(join(mirrorDir, ".git"))) {
      gitExec(mirrorDir, ["worktree", "remove", "--force", worktreePath], { gitBin, env, timeoutMs: 60_000 })
      gitExec(mirrorDir, ["worktree", "prune"], { gitBin, env, timeoutMs: 30_000 })
    } else {
      rmSync(worktreePath, { recursive: true, force: true })
    }
    return { removed: true }
  } catch (error) {
    return { removed: false, error: String(error?.message || error) }
  }
}

// ---------------------------------------------------------------------------
// Deep Issue Task Construction & Triage Marker Parsing
// ---------------------------------------------------------------------------

export function parseIssueTriageMarker(text) {
  const match = String(text || "").match(TRIAGE_MARKER_RE)
  if (!match) return null
  return {
    status: String(match[1]).toLowerCase(),
    detail: String(match[2] || "").trim().replace(/^[:：\s-]+/, ""),
  }
}

export function buildDeepIssueTask({
  parsedRepo,
  issue,
  worktreePath,
  commit,
  profile = null,
  model = "",
  effort = "high",
  timeoutMs = 30 * 60 * 1000,
  maxSelfCorrections = 5,
  sandbox = "workspace-write",
  qualityMode = "strict",
  tier = "s-tier",
  commitChanges = true,
  allowCopyleft = false,
} = {}) {
  const fullName = parsedRepo.fullName
  const ws = issue.workspace || null
  const verifyCmd = ws?.verifyCmd || profile?.workspaces?.find((w) => w.supported && w.toolchainReady && w.verifyCmd)?.verifyCmd || null
  const guide = profile?.contributionGuide || null
  const mergedGuide = guide
    ? {
        ...guide,
        extraChecks: [...(ws?.extraChecks || []), ...(guide.extraChecks || [])].slice(0, 4),
      }
    : null

  const basePrompts = buildIssueTaskPrompts({
    repo: {
      name: parsedRepo.repo,
      fullName,
      cwd: worktreePath,
      stack: ws?.stack || "unknown",
    },
    issue: {
      owner: parsedRepo.owner,
      repo: parsedRepo.repo,
      fullName,
      ...issue,
    },
    verifyCmd,
    contributionGuide: mergedGuide,
  })

  const extraContext = []
  if (ws && ws.relPath && ws.relPath !== ".") {
    extraContext.push(`目标子包路径：\`${ws.relPath}\`（技术栈：${ws.stack}；定向测试命令：\`${verifyCmd}\`）。优先在该子包及直接依赖链范围内定位，不要改动无关子包。`)
  }
  if (guide?.agentGuideExcerpt) {
    extraContext.push(`仓库开发者 / Agent 指南（AGENTS.md / CLAUDE.md）摘录：\n${guide.agentGuideExcerpt}`)
  }
  if (guide?.ciChecks?.length) {
    extraContext.push(`仓库 CI 常见检查命令参考：${guide.ciChecks.slice(0, 4).map((c) => `\`${c}\``).join("、")}。`)
  }
  extraContext.push(
    "可行性诚实原则：如果你阅读源码后证实该 Issue 在当前最新主干已经修复、属于外部环境问题无法复现、或缺少关键复现信息，请不要硬写假测试或凑补丁；直接在结尾单独输出一行 `[ISSUE_TRIAGE: already_fixed | not_reproducible | needs_info] <简明源码依据>` 并停止。",
  )

  const repoSlug = parsedRepo.repo.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
  return {
    id: `${repoSlug}-issue-${issue.number}`,
    cwd: worktreePath,
    repoUrl: `https://github.com/${fullName}.git`,
    commit: commit || null,
    repoClaimKey: `remote:github.com/${fullName.toLowerCase()}#issue=${issue.number}`,
    worktreeIsolated: true,
    resuming: Boolean(issue.resuming),
    allowCopyleft: Boolean(allowCopyleft),
    keyword: `tracker:${ws?.relPath || "root"}`,
    commitChanges: Boolean(commitChanges),
    tier,
    qualityMode,
    archetype: "issue-fix",
    maxSelfCorrections,
    unboundedBudget: true,
    issue: {
      owner: parsedRepo.owner,
      repo: parsedRepo.repo,
      fullName,
      number: issue.number,
      title: issue.title,
      labels: issue.labels || [],
      url: issue.url || `https://github.com/${fullName}/issues/${issue.number}`,
      bodyExcerpt: issue.bodyExcerpt || "",
      commentsExcerpt: issue.commentsExcerpt || "",
    },
    contributionGuide: mergedGuide,
    prompt: `${extraContext.join("\n\n")}\n\n${basePrompts.prompt}`,
    followUpPrompt: basePrompts.followUpPrompt,
    verifyCmd,
    requireDiff: true,
    requireDiffFiles: 2,
    model: model || undefined,
    effort,
    sandbox,
    timeoutMs,
  }
}

// ---------------------------------------------------------------------------
// Single-Repo Continuous Issue Tracker Cycle & Daemon
// ---------------------------------------------------------------------------

export function loadTrackerState(campaignDir) {
  return readJsonIfExists(join(resolve(campaignDir), "tracker-state.json"))
}

export function saveTrackerState(campaignDir, state) {
  writeJsonAtomic(join(resolve(campaignDir), "tracker-state.json"), state)
}

function formatDurationShort(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  if (m < 60) return rem > 0 ? `${m}m${rem}s` : `${m}m`
  const h = Math.floor(m / 60)
  const remM = m % 60
  return remM > 0 ? `${h}h${remM}m` : `${h}h`
}

function inferLivePhaseFromTaskRecord(record, fallbackPhase = "starting") {
  if (!record || typeof record !== "object") return fallbackPhase
  if (record.status === "done") return "done"
  if (record.status === "failed") return "failed"
  if (record.livePhase) return String(record.livePhase)
  if (record.stage === "followup_done") return "verify"
  if (record.stage === "turn1_done") return "turn2_fix"
  if (record.sessionId) return "turn1_repro"
  return fallbackPhase
}

function filterLedgerEntriesForRepo(ledger, fullName) {
  const prefix = fullName ? `${String(fullName).toLowerCase()}#` : ""
  const entries = []
  for (const [key, entry] of Object.entries(ledger?.issues || {})) {
    if (!entry || typeof entry !== "object") continue
    if (prefix && !key.toLowerCase().startsWith(prefix)) continue
    const num = Number(entry.issueNumber ?? key.split("#")[1])
    if (!Number.isSafeInteger(num) || num <= 0) continue
    entries.push({ key, number: num, ...entry })
  }
  entries.sort((a, b) => b.number - a.number)
  return entries
}

export function buildTrackerStatusSnapshot(campaignDir, {
  nowMs = Date.now(),
  stallWarnMs = DEFAULT_TRACKER_STALL_WARN_MS,
  issueLedgerFile = "",
} = {}) {
  const absCampaign = resolve(String(campaignDir || ""))
  const state = loadTrackerState(absCampaign)
  const profile = loadRepoProfile(join(absCampaign, "repo-profile.json"))
  const queue = readJsonIfExists(join(absCampaign, "issue-queue.json"))
  const ledgerFile = issueLedgerFile ? resolve(issueLedgerFile) : join(absCampaign, "issue-ledger.json")
  const ledger = existsSync(ledgerFile) ? loadIssueLedger(ledgerFile) : { version: 1, issues: {} }

  const fullName = state?.fullName || profile?.fullName || queue?.fullName || ""
  const entries = filterLedgerEntriesForRepo(ledger, fullName)

  const openPrs = []
  const mergedPrs = []
  const closedPrs = []
  const localPatches = []
  const timeoutResumable = []
  const triaged = []
  const failed = []
  const skippedManual = []

  for (const item of entries) {
    const status = String(item.status || "")
    const prState = String(item.prState || "").toLowerCase()
    if (item.prUrl || status === "pr_created" || status === "submitted" || status === "merged" || status === "closed") {
      const prInfo = {
        number: item.number,
        title: item.issueTitle || item.title || "",
        prNumber: item.prNumber || null,
        prUrl: item.prUrl || null,
        branch: item.branch || null,
        draft: Boolean(item.draft),
        prState: prState || (status === "merged" ? "merged" : status === "closed" ? "closed" : "open"),
        ciState: item.ciState || item.checksStatus || "unknown",
        reviewState: item.reviewState || null,
        updatedAt: item.updatedAt || null,
      }
      if (prInfo.prState === "merged" || status === "merged") mergedPrs.push(prInfo)
      else if (prInfo.prState === "closed" || status === "closed") closedPrs.push(prInfo)
      else openPrs.push(prInfo)
      continue
    }
    if (status === "local_patch_bundle" || item.patchFile || item.draftFile) {
      localPatches.push({
        number: item.number,
        title: item.issueTitle || item.title || "",
        branch: item.branch || null,
        patchFile: item.patchFile || null,
        draftFile: item.draftFile || null,
        reason: item.reason || null,
        updatedAt: item.updatedAt || null,
      })
      continue
    }
    if (status === "timeout_resumable") {
      timeoutResumable.push({
        number: item.number,
        title: item.issueTitle || item.title || "",
        resumeAttempts: Number(item.resumeAttempts || 0),
        maxResumeAttempts: Number(item.maxResumeAttempts || DEFAULT_MAX_ISSUE_RESUME_ATTEMPTS),
        stage: item.stage || null,
        reason: item.reason || item.lastError || null,
        updatedAt: item.updatedAt || null,
      })
      continue
    }
    if (status === "already_fixed" || status === "not_reproducible" || status === "needs_info") {
      triaged.push({
        number: item.number,
        title: item.issueTitle || item.title || "",
        status,
        detail: item.triageDetail || item.reason || "",
        updatedAt: item.updatedAt || null,
      })
      continue
    }
    if (status === "skipped_manual") {
      skippedManual.push({
        number: item.number,
        title: item.issueTitle || item.title || "",
        reason: item.reason || "manual skip",
        updatedAt: item.updatedAt || null,
      })
      continue
    }
    if (status === "fix_failed" || status === "repro_failed" || status === "timeout_exhausted") {
      failed.push({
        number: item.number,
        title: item.issueTitle || item.title || "",
        status,
        reason: item.reason || item.lastError || "",
        updatedAt: item.updatedAt || null,
      })
    }
  }

  // Enrich active issues from live task-runner state.json files
  const rawActive = Array.isArray(state?.activeIssues) ? state.activeIssues : []
  const activeIssues = rawActive.map((item) => {
    const taskState = item.statePath ? readJsonIfExists(item.statePath) : null
    const rec = taskState?.tasks?.[item.taskId] || null
    const phase = inferLivePhaseFromTaskRecord(rec, item.phase || "starting")
    const startedMs = Date.parse(item.startedAt || "")
    const phaseUpdatedMs = Date.parse(rec?.livePhaseUpdatedAt || item.updatedAt || item.startedAt || "")
    const elapsedSec = Number.isFinite(startedMs) ? Math.max(0, Math.round((nowMs - startedMs) / 1000)) : 0
    const idleMs = Number.isFinite(phaseUpdatedMs) ? Math.max(0, nowMs - phaseUpdatedMs) : 0
    return {
      number: item.number,
      title: item.title || "",
      taskId: item.taskId || "",
      workspace: item.workspace || ".",
      cwd: item.cwd || "",
      phase,
      sessionId: rec?.sessionId || item.sessionId || null,
      resuming: Boolean(item.resuming),
      resumeAttempts: Number(item.resumeAttempts || 0),
      startedAt: item.startedAt || null,
      phaseUpdatedAt: rec?.livePhaseUpdatedAt || item.updatedAt || null,
      elapsedSec,
      stalled: Boolean(phase !== "done" && phase !== "failed" && stallWarnMs > 0 && idleMs >= stallWarnMs),
    }
  })

  const status = state?.status || (profile || queue ? "planned" : "missing")
  const deliveryMode = state?.deliveryMode || profile?.deliveryMode || "pr"
  const deliveryDowngradeReason = state?.deliveryDowngradeReason || profile?.deliveryDowngradeReason || null
  const maxActivePrsPerRepo = Number(state?.maxActivePrsPerRepo || DEFAULT_TRACKER_MAX_ACTIVE_PRS)
  const openPrCount = Math.max(Number(state?.openPrCount || 0), openPrs.length)
  const queueCandidates = Array.isArray(queue?.candidates) ? queue.candidates : []
  const queueTop = queueCandidates.slice(0, 10).map((c) => ({
    number: c.number,
    title: c.title,
    score: c.score,
    workspace: c.workspace?.relPath || ".",
    verifyCmd: c.workspace?.verifyCmd || null,
    resuming: Boolean(c.resuming),
    labels: c.labels || [],
  }))

  let nextAction = ""
  const repoArg = fullName || "<owner/repo>"
  if (status === "missing") {
    nextAction = `node scripts/quality-orchestrator.mjs track ${repoArg} --plan --json --compact`
  } else if (status === "license_blocked") {
    nextAction = `node scripts/quality-orchestrator.mjs track ${repoArg} --plan --allow-copyleft --json --compact`
  } else if (status === "denied") {
    nextAction = `node scripts/quality-orchestrator.mjs denylist list`
  } else if (activeIssues.length > 0 || status === "running" || status === "syncing" || status === "triaging") {
    nextAction = `node scripts/quality-orchestrator.mjs track watch ${repoArg} --until-done --compact`
  } else if (timeoutResumable.length > 0) {
    nextAction = `node scripts/quality-orchestrator.mjs track ${repoArg} --once`
  } else if (status === "planned" && queueCandidates.length > 0) {
    nextAction = `node scripts/quality-orchestrator.mjs track ${repoArg} --once`
  } else if (openPrs.length > 0 && status === "at_pr_cap") {
    nextAction = `node scripts/quality-orchestrator.mjs track status ${repoArg}`
  } else if (status === "idle") {
    nextAction = `node scripts/quality-orchestrator.mjs track queue ${repoArg}`
  } else {
    nextAction = `node scripts/quality-orchestrator.mjs track ${repoArg} --once`
  }

  return {
    version: TRACKER_STATE_VERSION,
    exists: Boolean(state || profile || queue || entries.length),
    fullName,
    campaignDir: absCampaign,
    summaryFile: join(absCampaign, TRACKER_SUMMARY_FILE),
    status,
    phase: state?.phase || null,
    reason: state?.reason || null,
    deliveryMode,
    deliveryDowngradeReason,
    pid: state?.pid || null,
    cycleCount: Number(state?.cycleCount || 0),
    openPrCount,
    maxActivePrsPerRepo,
    prCapacity: Number.isFinite(Number(state?.prCapacity)) ? Number(state.prCapacity) : Math.max(0, maxActivePrsPerRepo - openPrCount),
    workspaces: Array.isArray(profile?.workspaces) ? profile.workspaces : [],
    runnableWorkspaceCount: Number(profile?.runnableWorkspaceCount || 0),
    activeIssues,
    stalledCount: activeIssues.filter((a) => a.stalled).length,
    openPrs,
    mergedPrs,
    closedPrs,
    localPatches,
    timeoutResumable,
    triaged,
    failed,
    skippedManual,
    queueScanned: Number(queue?.totalScanned ?? state?.queueScanned ?? 0),
    queueEligible: queueCandidates.length,
    skippedSummary: queue?.skippedSummary || {},
    queueTop,
    nextSyncAt: state?.nextSyncAt || null,
    updatedAt: state?.updatedAt || queue?.syncedAt || profile?.builtAt || null,
    nextAction,
  }
}

export function compactTrackerSnapshot(snapshot) {
  if (!snapshot || !snapshot.exists) {
    return { status: "missing", fullName: snapshot?.fullName || null, nextAction: snapshot?.nextAction || null }
  }
  return {
    repo: snapshot.fullName,
    status: snapshot.status,
    phase: snapshot.phase || undefined,
    delivery: snapshot.deliveryMode,
    downgrade: snapshot.deliveryDowngradeReason || undefined,
    active: (snapshot.activeIssues || []).map((a) => ({
      issue: a.number,
      phase: a.phase,
      elapsed: formatDurationShort(a.elapsedSec),
      stalled: a.stalled || undefined,
    })),
    prs: `${snapshot.openPrCount}/${snapshot.maxActivePrsPerRepo}`,
    merged: snapshot.mergedPrs?.length || 0,
    patches: snapshot.localPatches?.length || 0,
    resumable: (snapshot.timeoutResumable || []).map((t) => `#${t.number}(${t.resumeAttempts}/${t.maxResumeAttempts})`),
    triaged: snapshot.triaged?.length || 0,
    failed: snapshot.failed?.length || 0,
    queue: snapshot.queueEligible,
    nextAction: snapshot.nextAction,
  }
}

function watchDigestForTracker(snapshot) {
  if (!snapshot || !snapshot.exists) return "missing"
  return JSON.stringify({
    repo: snapshot.fullName,
    status: snapshot.status,
    phase: snapshot.phase || null,
    delivery: snapshot.deliveryMode,
    active: (snapshot.activeIssues || []).map((a) => `${a.number}:${a.phase}:${a.stalled ? "stall" : "ok"}`),
    openPrs: snapshot.openPrCount,
    merged: snapshot.mergedPrs?.length || 0,
    patches: snapshot.localPatches?.length || 0,
    resumable: (snapshot.timeoutResumable || []).map((t) => `${t.number}:${t.resumeAttempts}`),
    triaged: snapshot.triaged?.length || 0,
    failed: snapshot.failed?.length || 0,
    queue: snapshot.queueEligible,
  })
}

export function formatTrackerStatusLine(snapshot) {
  if (!snapshot || !snapshot.exists) {
    return `[issue-tracker] no state found at ${snapshot?.campaignDir || ""}`
  }
  const activePart = snapshot.activeIssues?.length
    ? ` active=[${snapshot.activeIssues.map((a) => `#${a.number}:${a.phase}(${formatDurationShort(a.elapsedSec)})${a.stalled ? "!STALL" : ""}`).join(", ")}]`
    : ""
  const resumablePart = snapshot.timeoutResumable?.length
    ? ` resumable=[${snapshot.timeoutResumable.map((t) => `#${t.number}(${t.resumeAttempts}/${t.maxResumeAttempts})`).join(",")}]`
    : ""
  const patchPart = snapshot.localPatches?.length ? ` patches=${snapshot.localPatches.length}` : ""
  const triagedPart = snapshot.triaged?.length ? ` triaged=${snapshot.triaged.length}` : ""
  const failedPart = snapshot.failed?.length ? ` failed=${snapshot.failed.length}` : ""
  const reasonPart = snapshot.reason ? ` reason="${snapshot.reason}"` : ""
  return (
    `[issue-tracker] ${snapshot.fullName || "repo"} status=${snapshot.status}` +
    `${snapshot.phase && snapshot.status !== snapshot.phase ? `(${snapshot.phase})` : ""}` +
    ` delivery=${snapshot.deliveryMode}${activePart}` +
    ` prs=${snapshot.openPrCount}/${snapshot.maxActivePrsPerRepo}` +
    `${patchPart}${resumablePart}${triagedPart}${failedPart}` +
    ` queue=${snapshot.queueEligible}/${snapshot.queueScanned}${reasonPart}`
  )
}

export function renderTrackerSummaryMarkdown(snapshot) {
  const s = snapshot || {}
  const repo = s.fullName || "unknown-repo"
  const lines = []
  lines.push(`# Issue Tracker 战报 · ${repo}`)
  lines.push("")
  lines.push(`- **状态**：\`${s.status || "unknown"}\`${s.phase ? `（阶段：\`${s.phase}\`）` : ""}`)
  lines.push(`- **交付模式**：\`${s.deliveryMode || "pr"}\`${s.deliveryDowngradeReason ? `（已自动降级：${s.deliveryDowngradeReason}）` : ""}`)
  lines.push(`- **活跃 PR 配额**：${s.openPrCount ?? 0} / ${s.maxActivePrsPerRepo ?? DEFAULT_TRACKER_MAX_ACTIVE_PRS}（已合并：${s.mergedPrs?.length || 0}）`)
  lines.push(`- **候补队列**：${s.queueEligible ?? 0} 个符合条件（累计扫描 ${s.queueScanned ?? 0} 个开放 Issue）`)
  lines.push(`- **工作目录**：\`${s.campaignDir || ""}\``)
  if (s.updatedAt) lines.push(`- **更新时间**：${s.updatedAt}`)
  if (s.nextSyncAt) lines.push(`- **下次同步**：${s.nextSyncAt}`)
  if (s.reason) lines.push(`- **阻塞/说明**：${s.reason}`)
  lines.push("")

  if (Array.isArray(s.workspaces) && s.workspaces.length) {
    lines.push("## 仓库子包与工具链")
    lines.push("")
    lines.push("| 子包 | 技术栈 | 工具链就绪 | 验证命令 |")
    lines.push("| :--- | :--- | :---: | :--- |")
    for (const ws of s.workspaces) {
      lines.push(`| \`${ws.relPath}\` | ${ws.stack} | ${ws.toolchainReady ? "✅" : "❌"} | ${ws.verifyCmd ? `\`${ws.verifyCmd}\`` : (ws.unsupportedReason || "-")} |`)
    }
    lines.push("")
  }

  if (Array.isArray(s.activeIssues) && s.activeIssues.length) {
    lines.push("## 进行中")
    lines.push("")
    lines.push("| Issue | 当前阶段 | 已耗时 | 子包 | 标题 |")
    lines.push("| :--- | :--- | :--- | :--- | :--- |")
    for (const item of s.activeIssues) {
      lines.push(`| #${item.number} | \`${item.phase}\`${item.stalled ? " ⚠️疑似卡滞" : ""} | ${formatDurationShort(item.elapsedSec)} | \`${item.workspace}\` | ${item.title.replace(/\|/g, "\\|")} |`)
    }
    lines.push("")
  }

  const allPrs = [...(s.openPrs || []), ...(s.mergedPrs || []), ...(s.closedPrs || [])]
  if (allPrs.length) {
    lines.push("## 已提交 PR")
    lines.push("")
    lines.push("| Issue | PR | 状态 | CI | 分支 |")
    lines.push("| :--- | :--- | :--- | :--- | :--- |")
    for (const pr of allPrs) {
      const prCell = pr.prUrl ? `[#${pr.prNumber || "PR"}](${pr.prUrl})` : (pr.prNumber ? `#${pr.prNumber}` : "-")
      const stateText = pr.prState === "open" && pr.draft ? "draft" : pr.prState
      lines.push(`| #${pr.number} | ${prCell} | ${stateText} | ${pr.ciState || "unknown"} | \`${pr.branch || "-"}\` |`)
    }
    lines.push("")
  }

  if (Array.isArray(s.localPatches) && s.localPatches.length) {
    lines.push("## 本地 Patch 产物（未外推 PR）")
    lines.push("")
    for (const patch of s.localPatches) {
      lines.push(`- **Issue #${patch.number}** ${patch.title || ""}`)
      if (patch.patchFile) lines.push(`  - 应用补丁：\`git apply "${patch.patchFile}"\``)
      if (patch.draftFile) lines.push(`  - PR 草稿说明：\`${patch.draftFile}\``)
      if (patch.reason) lines.push(`  - 降级原因：${patch.reason}`)
    }
    lines.push("")
  }

  if (Array.isArray(s.timeoutResumable) && s.timeoutResumable.length) {
    lines.push("## ⏳ 超时待续跑")
    lines.push("")
    for (const item of s.timeoutResumable) {
      lines.push(`- **#${item.number}**（已尝试 ${item.resumeAttempts}/${item.maxResumeAttempts}${item.stage ? `，停在 \`${item.stage}\`` : ""}）${item.title ? `：${item.title}` : ""}`)
    }
    lines.push("")
    lines.push("一键续跑：")
    lines.push("```bash")
    lines.push(`node scripts/quality-orchestrator.mjs track ${repo} --once`)
    lines.push("```")
    lines.push("")
  }

  if (Array.isArray(s.triaged) && s.triaged.length) {
    lines.push("## 🔍 诚实分诊结论（无需硬写补丁）")
    lines.push("")
    for (const item of s.triaged) {
      lines.push(`- **#${item.number}** [\`${item.status}\`]：${item.detail || item.title || "(无补充说明)"}`)
    }
    lines.push("")
  }

  if (Array.isArray(s.failed) && s.failed.length) {
    lines.push("## 失败记录")
    lines.push("")
    for (const item of s.failed) {
      lines.push(`- **#${item.number}** [\`${item.status}\`]：${String(item.reason || "").slice(0, 240)}`)
    }
    lines.push("")
  }

  if (Array.isArray(s.skippedManual) && s.skippedManual.length) {
    lines.push("## 人工跳过")
    lines.push("")
    for (const item of s.skippedManual) {
      lines.push(`- **#${item.number}**：${item.reason}`)
    }
    lines.push("")
  }

  if (Array.isArray(s.queueTop) && s.queueTop.length) {
    lines.push("## 候补队列（Top 10）")
    lines.push("")
    lines.push("| Issue | 评分 | 子包 | 验证命令 | 标题 |")
    lines.push("| :--- | :---: | :--- | :--- | :--- |")
    for (const cand of s.queueTop) {
      const badge = cand.resuming ? " ⏳续跑" : ""
      lines.push(`| #${cand.number}${badge} | ${cand.score} | \`${cand.workspace}\` | ${cand.verifyCmd ? `\`${cand.verifyCmd}\`` : "-"} | ${String(cand.title || "").replace(/\|/g, "\\|")} |`)
    }
    lines.push("")
  }

  const skipEntries = Object.entries(s.skippedSummary || {}).sort((a, b) => b[1] - a[1])
  if (skipEntries.length) {
    lines.push("## 队列过滤分布")
    lines.push("")
    for (const [reason, count] of skipEntries.slice(0, 12)) {
      lines.push(`- \`${reason}\`：${count}`)
    }
    lines.push("")
  }

  lines.push("## 常用控制命令")
  lines.push("")
  lines.push("```bash")
  lines.push(`node scripts/quality-orchestrator.mjs track status ${repo}`)
  lines.push(`node scripts/quality-orchestrator.mjs track watch ${repo} --until-done --compact`)
  lines.push(`node scripts/quality-orchestrator.mjs track queue ${repo}`)
  lines.push(`node scripts/quality-orchestrator.mjs track skip ${repo} <issue#> --reason "..."`)
  lines.push(`node scripts/quality-orchestrator.mjs track retry ${repo} <issue#>`)
  lines.push(`node scripts/quality-orchestrator.mjs track stop ${repo} --reason "manual stop"`)
  lines.push("```")
  lines.push("")
  return lines.join("\n")
}

export function writeTrackerSummary(campaignDir, {
  snapshot = null,
  issueLedgerFile = "",
  nowMs = Date.now(),
} = {}) {
  const absCampaign = resolve(String(campaignDir || ""))
  mkdirSync(absCampaign, { recursive: true })
  const snap = snapshot || buildTrackerStatusSnapshot(absCampaign, { nowMs, issueLedgerFile })
  const markdown = renderTrackerSummaryMarkdown(snap)
  const filePath = join(absCampaign, TRACKER_SUMMARY_FILE)
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, markdown, "utf8")
  renameSync(tmp, filePath)
  return { filePath, markdown, snapshot: snap }
}

export function skipTrackedIssues({
  campaignDir,
  repo,
  issueNumbers = [],
  issueLedgerFile = "",
  reason = "skipped by operator",
  now = Date.now,
} = {}) {
  const parsed = parseRepoFullName(repo)
  if (!parsed) throw new Error(`Invalid repository specification: ${repo}`)
  const absCampaign = resolve(String(campaignDir || ""))
  mkdirSync(absCampaign, { recursive: true })
  const ledgerFile = issueLedgerFile ? resolve(issueLedgerFile) : join(absCampaign, "issue-ledger.json")
  const queueFile = join(absCampaign, "issue-queue.json")
  const nums = [...new Set(
    (Array.isArray(issueNumbers) ? issueNumbers : [issueNumbers])
      .map((n) => Number(n))
      .filter((n) => Number.isSafeInteger(n) && n > 0),
  )]
  if (!nums.length) throw new Error("At least one valid positive issue number is required for skip")

  const nowIso = new Date(now()).toISOString()
  for (const num of nums) {
    updateIssueLedger(ledgerFile, issueKey(parsed.fullName, num), {
      issueNumber: num,
      repo: parsed.fullName,
      status: "skipped_manual",
      reason: String(reason || "skipped by operator").trim(),
      skippedAt: nowIso,
    })
  }

  const queue = readJsonIfExists(queueFile)
  if (queue && Array.isArray(queue.candidates)) {
    const skipSet = new Set(nums)
    const before = queue.candidates.length
    queue.candidates = queue.candidates.filter((c) => !skipSet.has(Number(c.number)))
    if (queue.candidates.length !== before) {
      queue.eligibleCount = queue.candidates.length
      queue.skippedCount = Number(queue.skippedCount || 0) + (before - queue.candidates.length)
      queue.skippedSummary = queue.skippedSummary || {}
      queue.skippedSummary.skipped_manual = (queue.skippedSummary.skipped_manual || 0) + (before - queue.candidates.length)
      writeJsonAtomic(queueFile, queue)
    }
  }

  const summary = writeTrackerSummary(absCampaign, { issueLedgerFile: ledgerFile, nowMs: now() })
  return {
    ok: true,
    action: "skip",
    fullName: parsed.fullName,
    skipped: nums,
    reason: String(reason || "skipped by operator").trim(),
    ledgerFile,
    summaryFile: summary.filePath,
  }
}

export function retryTrackedIssues({
  campaignDir,
  repo,
  issueNumbers = [],
  issueLedgerFile = "",
  now = Date.now,
} = {}) {
  const parsed = parseRepoFullName(repo)
  if (!parsed) throw new Error(`Invalid repository specification: ${repo}`)
  const absCampaign = resolve(String(campaignDir || ""))
  mkdirSync(absCampaign, { recursive: true })
  const ledgerFile = issueLedgerFile ? resolve(issueLedgerFile) : join(absCampaign, "issue-ledger.json")
  const nums = [...new Set(
    (Array.isArray(issueNumbers) ? issueNumbers : [issueNumbers])
      .map((n) => Number(n))
      .filter((n) => Number.isSafeInteger(n) && n > 0),
  )]
  if (!nums.length) throw new Error("At least one valid positive issue number is required for retry")

  const ledger = loadIssueLedger(ledgerFile)
  const nowIso = new Date(now()).toISOString()
  const updated = []
  for (const num of nums) {
    const key = issueKey(parsed.fullName, num)
    const prev = isObject(ledger.issues[key]) ? ledger.issues[key] : {}
    ledger.issues[key] = {
      ...prev,
      issueNumber: num,
      repo: parsed.fullName,
      previousStatus: prev.status || null,
      status: "timeout_resumable",
      resumeAttempts: 0,
      manualRetryAt: nowIso,
      updatedAt: nowIso,
    }
    updated.push({ number: num, previousStatus: prev.status || null })
  }
  saveIssueLedger(ledgerFile, ledger)
  const summary = writeTrackerSummary(absCampaign, { issueLedgerFile: ledgerFile, nowMs: now() })
  return {
    ok: true,
    action: "retry",
    fullName: parsed.fullName,
    retried: updated,
    ledgerFile,
    summaryFile: summary.filePath,
    nextCommand: `node scripts/quality-orchestrator.mjs track ${parsed.fullName} --issues ${nums.join(",")} --once`,
  }
}

export async function watchIssueTracker({
  campaignDir,
  intervalMs = DEFAULT_TRACKER_WATCH_INTERVAL_MS,
  stallWarnMs = DEFAULT_TRACKER_STALL_WARN_MS,
  untilDone = false,
  compact = false,
  json = false,
  issueLedgerFile = "",
  stdout = (text) => process.stdout.write(text),
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  maxTicks = 0,
} = {}) {
  const absDir = resolve(String(campaignDir || ""))
  if (!absDir) throw new Error("campaignDir is required")
  let lastDigest = ""
  let ticks = 0
  let lastSnapshot = null
  for (;;) {
    ticks++
    const nowMs = now()
    const snapshot = buildTrackerStatusSnapshot(absDir, { nowMs, stallWarnMs, issueLedgerFile })
    lastSnapshot = snapshot
    const digest = watchDigestForTracker(snapshot)
    if (digest !== lastDigest) {
      const payload = compact ? compactTrackerSnapshot(snapshot) : snapshot
      const line = json
        ? (compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2))
        : formatTrackerStatusLine(snapshot)
      stdout(`${line}\n`)
      lastDigest = digest
    }
    const status = snapshot.status || "missing"
    const isActive = snapshot.activeIssues.length > 0 || status === "running" || status === "syncing" || status === "triaging"
    if (untilDone && !isActive && TRACKER_SETTLED_STATUSES.has(status)) {
      const ok = !["execution_failed", "denied", "license_blocked"].includes(status)
      return { status, exitCode: ok ? 0 : 1, ticks, snapshot: lastSnapshot }
    }
    if (!untilDone && maxTicks > 0 && ticks >= maxTicks) {
      return { status, exitCode: snapshot.exists ? 0 : 1, ticks, snapshot: lastSnapshot }
    }
    if (maxTicks > 0 && ticks >= maxTicks) {
      return { status, exitCode: 2, ticks, snapshot: lastSnapshot }
    }
    await sleepImpl(Math.max(50, Number(intervalMs) || DEFAULT_TRACKER_WATCH_INTERVAL_MS))
  }
}

export async function runIssueTrackerCycle({
  repo,
  campaignDir,
  planOnly = false,
  cycleCount = 1,
  submitPr = true,
  prDraft = true,
  autoPromote = false,
  runPrePrChecks = false,
  allowCopyleft = false,
  concurrency = DEFAULT_TRACKER_CONCURRENCY,
  maxActivePrsPerRepo = DEFAULT_TRACKER_MAX_ACTIVE_PRS,
  requiredLabels = [],
  excludeLabels = [],
  subsystems = [],
  explicitIssues = [],
  includeEnhancements = false,
  allowHardwareIssues = false,
  maxPages = DEFAULT_TRACKER_MAX_PAGES,
  repoDenylistFile = "",
  issueLedgerFile = "",
  model = "",
  effort = "high",
  timeoutMs = 30 * 60 * 1000,
  maxSelfCorrections = 5,
  qualityMode = "strict",
  tier = "s-tier",
  sandbox = "workspace-write",
  heartbeatPollMs = 2_000,
  client = null,
  licenseChecker = null,
  checkBinary = defaultCheckBinary,
  gitBin = "git",
  gitExec = defaultGitExec,
  executeTasks = null,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  const parsed = parseRepoFullName(repo)
  if (!parsed) throw new Error(`Invalid repository specification: ${repo}`)
  const absCampaign = resolve(campaignDir)
  mkdirSync(absCampaign, { recursive: true })

  const nowMs = now()
  const mirrorDir = join(absCampaign, "mirror")
  const worktreesDir = join(absCampaign, "worktrees")
  const draftDir = join(absCampaign, "pr-drafts")
  const profileFile = join(absCampaign, "repo-profile.json")
  const queueFile = join(absCampaign, "issue-queue.json")
  const ledgerFile = issueLedgerFile ? resolve(issueLedgerFile) : join(absCampaign, "issue-ledger.json")
  const repoUrl = `https://github.com/${parsed.fullName}.git`
  const repoKey = `github:${parsed.fullName.toLowerCase()}`
  const summaryFile = join(absCampaign, TRACKER_SUMMARY_FILE)

  const persistLiveState = (patch) => {
    const prev = loadTrackerState(absCampaign) || {}
    saveTrackerState(absCampaign, {
      ...prev,
      version: TRACKER_STATE_VERSION,
      fullName: parsed.fullName,
      campaignDir: absCampaign,
      summaryFile,
      pid: process.pid,
      cycleCount,
      maxActivePrsPerRepo,
      ...patch,
      updatedAt: new Date(now()).toISOString(),
    })
  }

  const waitingForAccount = (executionSummary = null) => {
    const retryAt = readJsonIfExists(env.PIRTEN_ACCOUNT_SUSPENSION_FILE)?.retryAt
    if (!(Date.parse(retryAt) > now())) return null
    const report = { ok: true, status: "waiting_gate", fullName: parsed.fullName, retryAt, executionSummary }
    persistLiveState({ ...report, phase: report.status, activeIssues: [], nextSyncAt: retryAt })
    return report
  }
  const waiting = !planOnly && waitingForAccount()
  if (waiting) return waiting
  const recovering = loadTrackerState(absCampaign)?.status === "waiting_gate"

  // 1. Check global repository denylist before doing any work
  if (repoDenylistFile) {
    const denied = getDeniedRepoEntry(loadRepoDenylist(repoDenylistFile), repoKey)
    if (denied) {
      const deniedRes = {
        ok: false,
        status: "denied",
        phase: "denied",
        fullName: parsed.fullName,
        campaignDir: absCampaign,
        summaryFile,
        activeIssues: [],
        reason: `repository denied (${denied.category}): ${denied.reason}`,
        denied,
      }
      persistLiveState(deniedRes)
      writeTrackerSummary(absCampaign, { issueLedgerFile: ledgerFile, nowMs: now() })
      return deniedRes
    }
  }

  if (!planOnly) {
    persistLiveState({ status: "syncing", phase: "sync_mirror", retryAt: null, activeIssues: [], reason: null, nextSyncAt: null })
  }

  const gh = client || createGithubClient({ env })
  const upstreamMeta = await gh.getRepo(parsed.owner, parsed.repo).catch(() => null)
  const declaredLicense = String(upstreamMeta?.license?.spdx_id || "")

  // 2. Sync mirror & build Monorepo/Policy profile (in planOnly mode, build from mirror if present or clone mirror)
  const mirror = ensureRepoMirror({
    repoUrl,
    mirrorDir,
    defaultBranch: upstreamMeta?.default_branch || "",
    gitBin,
    gitExec,
    env,
    onLog,
  })

  // 3. Enforce license gate (copyleft requires explicit --allow-copyleft; missing/unclear always blocked)
  if (typeof licenseChecker === "function") {
    const licRisk = licenseChecker(mirror.mirrorDir, {
      declaredLicense,
      requireAuthorization: true,
      allowCopyleft: Boolean(allowCopyleft),
    })
    if (licRisk) {
      const denyMatch = classifyRepoDenyReason(licRisk)
      // Do not permanently denylist copyleft when the user simply forgot --allow-copyleft;
      // only record missing/unclear license blocks or let the user pass --allow-copyleft explicitly.
      if (repoDenylistFile && denyMatch && !/restricted copyleft license/i.test(licRisk)) {
        try {
          recordDeniedRepo(repoDenylistFile, {
            fullName: parsed.fullName,
            repoUrl,
            category: denyMatch.category,
            reason: denyMatch.reason,
            source: "preflight",
            now,
          })
        } catch {}
      }
      const blockedRes = {
        ok: false,
        status: "license_blocked",
        phase: "license_blocked",
        fullName: parsed.fullName,
        campaignDir: absCampaign,
        summaryFile,
        activeIssues: [],
        license: declaredLicense || null,
        reason: /restricted copyleft license/i.test(licRisk)
          ? `${licRisk} (pass --allow-copyleft to explicitly allow this repository)`
          : licRisk,
      }
      persistLiveState(blockedRes)
      writeTrackerSummary(absCampaign, { issueLedgerFile: ledgerFile, nowMs: now() })
      return blockedRes
    }
  }

  const profile = buildRepoProfile(mirror.mirrorDir, {
    fullName: parsed.fullName,
    checkBinary,
  })
  saveRepoProfile(profileFile, profile)

  const effectiveSubmitPr = Boolean(submitPr && profile.deliveryMode === "pr")
  const deliveryMode = effectiveSubmitPr ? "pr" : "local_patch"

  // 4. Inspect tracked PRs (cleanup merged/closed worktrees, process feedback, optionally auto-promote)
  let prReport = null
  let promotedResult = null
  let feedbackResults = []
  let cleanedWorktrees = 0

  if (!planOnly && existsSync(ledgerFile)) {
    persistLiveState({ status: "syncing", phase: "inspect_prs", deliveryMode, deliveryDowngradeReason: profile.deliveryDowngradeReason })
    prReport = await inspectTrackedPrs({ issueLedgerFile: ledgerFile, client: gh, updateLedger: true })
    for (const item of prReport.items || []) {
      if ((item.prState === "merged" || item.prState === "closed") && item.cwd && item.cwd.startsWith(worktreesDir)) {
        const res = cleanupIssueWorktree({ mirrorDir: mirror.mirrorDir, worktreePath: item.cwd, gitBin, gitExec, env })
        if (res.removed) cleanedWorktrees++
      }
    }
    if (autoPromote && effectiveSubmitPr && prReport.readyToPromote > 0) {
      promotedResult = await promoteReadyPrs({
        issueLedgerFile: ledgerFile,
        client: gh,
        apply: true,
        maxPromote: maxActivePrsPerRepo,
      })
    }
    if (effectiveSubmitPr && prReport.needsFeedback > 0 && typeof executeTasks === "function") {
      const fbTasks = buildPrFeedbackTasks(prReport, {
        model,
        effort,
        timeoutMs,
        maxSelfCorrections,
      })
      if (fbTasks.length) {
        onLog(`[issue-tracker] dispatching ${fbTasks.length} PR feedback repair task(s)`)
        persistLiveState({ status: "running", phase: "pr_feedback", deliveryMode })
        const fbSummary = await executeTasks({
          recovering,
          tasks: fbTasks,
          mode: "pr-feedback",
          submitPr: true,
          prDraft,
          runPrePrChecks,
          allowCopyleft,
          maxActivePrsPerRepo,
          draftDir,
          issueLedgerFile: ledgerFile,
          repoDenylistFile,
        })
        const paused = waitingForAccount(fbSummary)
        if (paused) return paused
        feedbackResults = Array.isArray(fbSummary?.results) ? fbSummary.results : [fbSummary]
      }
    }
  }

  // 5. Sync & triage open issues into persistent queue
  if (!planOnly) {
    persistLiveState({ status: "triaging", phase: "sync_queue", deliveryMode, deliveryDowngradeReason: profile.deliveryDowngradeReason })
  }
  const queueSync = await syncRepoIssueQueue({
    repo: parsed.fullName,
    profile,
    queueFile,
    issueLedgerFile: ledgerFile,
    denylistFile: repoDenylistFile,
    client: gh,
    requiredLabels,
    excludeLabels,
    subsystems,
    explicitIssues,
    includeEnhancements,
    allowHardwareIssues,
    maxPages,
    nowMs,
    onLog,
  })

  const openPrCount = Math.max(
    Number(queueSync.userOpenPrCount || 0),
    Number(prReport?.open || 0),
  )
  const prCapacity = effectiveSubmitPr
    ? Math.max(0, Math.max(1, Number(maxActivePrsPerRepo) || DEFAULT_TRACKER_MAX_ACTIVE_PRS) - openPrCount)
    : Math.max(1, Number(concurrency) || DEFAULT_TRACKER_CONCURRENCY)
  const dispatchLimit = Math.min(Math.max(1, Number(concurrency) || DEFAULT_TRACKER_CONCURRENCY), prCapacity)

  if (planOnly) {
    const planResult = {
      ok: true,
      status: "planned",
      phase: "planned",
      fullName: parsed.fullName,
      campaignDir: absCampaign,
      summaryFile,
      license: declaredLicense || null,
      deliveryMode,
      deliveryDowngradeReason: profile.deliveryDowngradeReason,
      profile: {
        isMonorepo: profile.isMonorepo,
        workspaces: profile.workspaces,
        runnableWorkspaceCount: profile.runnableWorkspaceCount,
        noExternalPrs: Boolean(profile.contributionGuide?.noExternalPrs),
        noAiPrs: Boolean(profile.contributionGuide?.noAiPrs),
        requiresDcoSignoff: Boolean(profile.contributionGuide?.requiresDcoSignoff),
        ciChecks: profile.contributionGuide?.ciChecks || [],
      },
      queue: {
        totalScanned: queueSync.totalScanned,
        eligibleCount: queueSync.candidates.length,
        skippedCount: queueSync.skipped.length,
        skippedSummary: queueSync.queue.skippedSummary,
        topCandidates: queueSync.candidates.slice(0, 10).map((c) => ({
          number: c.number,
          title: c.title,
          score: c.score,
          workspace: c.workspace?.relPath || ".",
          verifyCmd: c.workspace?.verifyCmd || null,
          resuming: Boolean(c.resuming),
          labels: c.labels,
        })),
      },
      openPrCount,
      maxActivePrsPerRepo,
      prCapacity,
      dispatchLimit,
      activeIssues: [],
    }
    persistLiveState(planResult)
    writeTrackerSummary(absCampaign, { issueLedgerFile: ledgerFile, nowMs: now() })
    return planResult
  }

  // 6. Dispatch new issue repair tasks in isolated per-issue git worktrees
  const pickedIssues = dispatchLimit > 0 ? queueSync.candidates.slice(0, dispatchLimit) : []
  const builtTasks = []
  for (const issue of pickedIssues) {
    const wt = ensureIssueWorktree({
      mirrorDir: mirror.mirrorDir,
      worktreesDir,
      issue,
      baseRef: mirror.baseRef,
      gitBin,
      gitExec,
      env,
    })
    builtTasks.push(buildDeepIssueTask({
      parsedRepo: parsed,
      issue,
      worktreePath: wt.worktreePath,
      commit: wt.commit,
      profile,
      model,
      effort,
      timeoutMs,
      maxSelfCorrections,
      sandbox,
      qualityMode,
      tier,
      commitChanges: true,
      allowCopyleft,
    }))
  }

  let executionSummary = null
  if (builtTasks.length && typeof executeTasks === "function") {
    const startedIso = new Date(now()).toISOString()
    const activeMap = new Map()
    for (const t of builtTasks) {
      const issueNum = t.issue.number
      activeMap.set(t.id, {
        number: issueNum,
        title: t.issue.title,
        taskId: t.id,
        workspace: String(t.keyword || "").replace(/^tracker:/, "") || ".",
        cwd: t.cwd,
        verifyCmd: t.verifyCmd,
        statePath: join(absCampaign, "runs", `issue-${issueNum}`, "state.json"),
        reportPath: join(absCampaign, "runs", `issue-${issueNum}`, "report.md"),
        phase: t.resuming ? "resuming" : "starting",
        sessionId: null,
        resuming: Boolean(t.resuming),
        startedAt: startedIso,
        updatedAt: startedIso,
      })
    }
    const flushActiveState = () => {
      persistLiveState({
        status: "running",
        phase: "fixing",
        deliveryMode,
        deliveryDowngradeReason: profile.deliveryDowngradeReason,
        openPrCount,
        prCapacity,
        queueEligible: queueSync.candidates.length,
        queueScanned: queueSync.totalScanned,
        activeIssues: [...activeMap.values()],
      })
    }
    flushActiveState()

    const updateTaskPhase = (taskId, phase, extra = {}) => {
      const entry = activeMap.get(taskId)
      if (!entry) return
      const nextPhase = phase || entry.phase
      const changed = nextPhase !== entry.phase || (extra.sessionId && extra.sessionId !== entry.sessionId)
      entry.phase = nextPhase
      if (extra.sessionId) entry.sessionId = extra.sessionId
      if (extra.statePath) entry.statePath = extra.statePath
      if (extra.reportPath) entry.reportPath = extra.reportPath
      entry.updatedAt = new Date(now()).toISOString()
      if (changed) {
        const startedMs = Date.parse(entry.startedAt || "")
        const elapsed = Number.isFinite(startedMs) ? formatDurationShort((now() - startedMs) / 1000) : "0s"
        onLog(`[issue-tracker] #${entry.number} phase=${entry.phase} elapsed=${elapsed} ws=${entry.workspace}`)
        flushActiveState()
      }
    }

    const pollHeartbeats = () => {
      for (const [taskId, entry] of activeMap.entries()) {
        const taskState = entry.statePath ? readJsonIfExists(entry.statePath) : null
        const rec = taskState?.tasks?.[taskId]
        if (!rec) continue
        const inferred = inferLivePhaseFromTaskRecord(rec, entry.phase)
        if (inferred !== entry.phase || (rec.sessionId && rec.sessionId !== entry.sessionId)) {
          updateTaskPhase(taskId, inferred, { sessionId: rec.sessionId || null })
        }
      }
    }

    const heartbeatTimer = heartbeatPollMs > 0
      ? setInterval(pollHeartbeats, Math.max(250, Number(heartbeatPollMs) || 2_000))
      : null
    heartbeatTimer?.unref?.()

    onLog(`[issue-tracker] dispatching ${builtTasks.length} issue task(s) for ${parsed.fullName} (delivery=${deliveryMode})`)
    try {
      executionSummary = await executeTasks({
        recovering,
        tasks: builtTasks,
        mode: "issue-fix",
        submitPr: effectiveSubmitPr,
        prDraft,
        runPrePrChecks,
        allowCopyleft,
        maxActivePrsPerRepo,
        draftDir,
        issueLedgerFile: ledgerFile,
        repoDenylistFile,
        onTaskPhase: ({ taskId, phase, sessionId, statePath, reportPath }) => {
          updateTaskPhase(taskId, phase, { sessionId, statePath, reportPath })
        },
      })
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer)
    }
    const paused = waitingForAccount(executionSummary)
    if (paused) return paused
  }

  const hasResumableTimeouts = Array.isArray(executionSummary?.resumableTimeouts) && executionSummary.resumableTimeouts.length > 0
  const executionFailed = Boolean(
    executionSummary
    && Number.isInteger(executionSummary.exitCode)
    && executionSummary.exitCode !== 0
    && Number(executionSummary.done || 0) === 0
    && !hasResumableTimeouts,
  )
  const finalStatus = executionFailed
    ? "execution_failed"
    : (hasResumableTimeouts && Number(executionSummary?.done || 0) === 0
        ? "timeout_resumable"
        : (builtTasks.length ? "dispatched" : (prCapacity === 0 ? "at_pr_cap" : "idle")))
  const cycleReport = {
    ok: !executionFailed,
    status: finalStatus,
    phase: finalStatus,
    fullName: parsed.fullName,
    campaignDir: absCampaign,
    summaryFile,
    license: declaredLicense || null,
    deliveryMode,
    deliveryDowngradeReason: profile.deliveryDowngradeReason,
    openPrCount,
    maxActivePrsPerRepo,
    prCapacity,
    activeIssues: [],
    dispatchedIssues: builtTasks.map((t) => ({
      id: t.id,
      number: t.issue.number,
      title: t.issue.title,
      cwd: t.cwd,
      verifyCmd: t.verifyCmd,
    })),
    queueEligible: queueSync.candidates.length,
    queueScanned: queueSync.totalScanned,
    cleanedWorktrees,
    promoted: promotedResult?.promoted || 0,
    feedbackDispatched: feedbackResults.length,
    executionSummary,
    updatedAt: new Date(now()).toISOString(),
  }
  persistLiveState(cycleReport)
  writeTrackerSummary(absCampaign, { issueLedgerFile: ledgerFile, nowMs: now() })
  return cycleReport
}

export async function runIssueTrackerDaemon(options = {}) {
  const {
    once = false,
    intervalMs = DEFAULT_TRACKER_INTERVAL_MS,
    maxCycles = 0,
    shouldStop = () => false,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
    onLog = () => {},
  } = options
  const markStopped = () => {
    if (!options.campaignDir) return
    const prev = loadTrackerState(options.campaignDir)
    if (!prev) return
    saveTrackerState(options.campaignDir, {
      ...prev,
      status: "stopped_gracefully",
      phase: "stopped_gracefully",
      activeIssues: [],
      nextSyncAt: null,
      updatedAt: new Date(now()).toISOString(),
    })
    writeTrackerSummary(options.campaignDir, {
      issueLedgerFile: options.issueLedgerFile || "",
      nowMs: now(),
    })
  }
  const cycles = []
  let cycleCount = 0
  for (;;) {
    if (shouldStop()) {
      markStopped()
      break
    }
    cycleCount++
    const res = await runIssueTrackerCycle({ ...options, cycleCount })
    cycles.push(res)
    if (once || options.planOnly || !res.ok || (maxCycles > 0 && cycleCount >= maxCycles)) {
      if (shouldStop()) markStopped()
      return { cycles, last: res, stopped: Boolean(shouldStop()) }
    }
    if (shouldStop()) {
      markStopped()
      return { cycles, last: res, stopped: true }
    }
    const waitMs = res.retryAt
      ? Math.max(100, Date.parse(res.retryAt) - now())
      : Math.max(100, Number(intervalMs) || DEFAULT_TRACKER_INTERVAL_MS)
    const nextSyncAt = new Date(now() + waitMs).toISOString()
    if (options.campaignDir) {
      const prev = loadTrackerState(options.campaignDir)
      if (prev) {
        saveTrackerState(options.campaignDir, { ...prev, nextSyncAt, updatedAt: new Date(now()).toISOString() })
        writeTrackerSummary(options.campaignDir, {
          issueLedgerFile: options.issueLedgerFile || "",
          nowMs: now(),
        })
      }
    }
    onLog(`[issue-tracker] cycle #${cycleCount} finished (${res.status}); sleeping ${Math.round(waitMs / 1000)}s before next sync`)
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      if (shouldStop()) {
        markStopped()
        return { cycles, last: res, stopped: true }
      }
      await sleepImpl(Math.min(1_000, Math.max(50, deadline - Date.now())))
    }
  }
  return { cycles, last: cycles.at(-1) || null, stopped: true }
}
