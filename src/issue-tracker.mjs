import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

import {
  buildIssueBranchName,
  buildIssueTaskPrompts,
  buildPrFeedbackTasks,
  collectOpenPrSignals,
  createGithubClient,
  filterAndScoreIssue,
  hasOpenCrossReferencedPr,
  inspectTrackedPrs,
  issueKey,
  loadIssueLedger,
  parseRepoFullName,
  promoteReadyPrs,
  readRepoContributionGuide,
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
        })
      : spawnSync(key, ["--version"], {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "pipe"],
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

  if (existsSync(join(worktreePath, ".git"))) {
    const headSha = String(gitExec(worktreePath, ["rev-parse", "HEAD"], { gitBin, env }) || "").trim()
    return { worktreePath, branch, commit: headSha, reused: true }
  }
  if (existsSync(worktreePath)) {
    try { rmSync(worktreePath, { recursive: true, force: true }) } catch {}
  }

  gitExec(mirrorDir, ["worktree", "add", "-B", branch, worktreePath, baseRef], { gitBin, env, timeoutMs: 120_000 })
  const headSha = String(gitExec(worktreePath, ["rev-parse", "HEAD"], { gitBin, env }) || "").trim()
  return { worktreePath, branch, commit: headSha, reused: false }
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
    if (mirrorDir && existsSync(join(mirrorDir, ".git"))) {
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

export async function runIssueTrackerCycle({
  repo,
  campaignDir,
  planOnly = false,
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
  const waitingForAccount = (executionSummary = null) => {
    const retryAt = readJsonIfExists(env.PIRTEN_ACCOUNT_SUSPENSION_FILE)?.retryAt
    if (!(Date.parse(retryAt) > now())) return null
    const report = { ok: true, status: "waiting_gate", fullName: parsed.fullName, retryAt, executionSummary }
    saveTrackerState(absCampaign, { version: TRACKER_STATE_VERSION, ...report })
    return report
  }
  const waiting = !planOnly && waitingForAccount()
  if (waiting) return waiting
  const mirrorDir = join(absCampaign, "mirror")
  const worktreesDir = join(absCampaign, "worktrees")
  const draftDir = join(absCampaign, "pr-drafts")
  const profileFile = join(absCampaign, "repo-profile.json")
  const queueFile = join(absCampaign, "issue-queue.json")
  const ledgerFile = issueLedgerFile ? resolve(issueLedgerFile) : join(absCampaign, "issue-ledger.json")
  const repoUrl = `https://github.com/${parsed.fullName}.git`
  const repoKey = `github:${parsed.fullName.toLowerCase()}`

  // 1. Check global repository denylist before doing any work
  if (repoDenylistFile) {
    const denied = getDeniedRepoEntry(loadRepoDenylist(repoDenylistFile), repoKey)
    if (denied) {
      return {
        ok: false,
        status: "denied",
        fullName: parsed.fullName,
        reason: `repository denied (${denied.category}): ${denied.reason}`,
        denied,
      }
    }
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
      return {
        ok: false,
        status: "license_blocked",
        fullName: parsed.fullName,
        license: declaredLicense || null,
        reason: /restricted copyleft license/i.test(licRisk)
          ? `${licRisk} (pass --allow-copyleft to explicitly allow this repository)`
          : licRisk,
      }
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
        const fbSummary = await executeTasks({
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
      fullName: parsed.fullName,
      campaignDir: absCampaign,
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
          labels: c.labels,
        })),
      },
      openPrCount,
      dispatchLimit,
    }
    saveTrackerState(absCampaign, {
      version: TRACKER_STATE_VERSION,
      ...planResult,
      updatedAt: new Date(nowMs).toISOString(),
    })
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
    onLog(`[issue-tracker] dispatching ${builtTasks.length} issue task(s) for ${parsed.fullName} (delivery=${deliveryMode})`)
    executionSummary = await executeTasks({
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
    })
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
  const cycleReport = {
    ok: !executionFailed,
    status: executionFailed
      ? "execution_failed"
      : (hasResumableTimeouts && Number(executionSummary?.done || 0) === 0
          ? "timeout_resumable"
          : (builtTasks.length ? "dispatched" : (prCapacity === 0 ? "at_pr_cap" : "idle"))),
    fullName: parsed.fullName,
    campaignDir: absCampaign,
    deliveryMode,
    deliveryDowngradeReason: profile.deliveryDowngradeReason,
    openPrCount,
    maxActivePrsPerRepo,
    prCapacity,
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
  saveTrackerState(absCampaign, {
    version: TRACKER_STATE_VERSION,
    ...cycleReport,
  })
  return cycleReport
}

export async function runIssueTrackerDaemon(options = {}) {
  const {
    once = false,
    intervalMs = DEFAULT_TRACKER_INTERVAL_MS,
    maxCycles = 0,
    shouldStop = () => false,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
    onLog = () => {},
  } = options
  const cycles = []
  let cycleCount = 0
  for (;;) {
    if (shouldStop()) break
    cycleCount++
    const res = await runIssueTrackerCycle(options)
    cycles.push(res)
    if (once || options.planOnly || !res.ok || (maxCycles > 0 && cycleCount >= maxCycles)) {
      return { cycles, last: res, stopped: Boolean(shouldStop()) }
    }
    if (shouldStop()) {
      return { cycles, last: res, stopped: true }
    }
    const waitMs = res.retryAt
      ? Math.max(100, Date.parse(res.retryAt) - (options.now || Date.now)())
      : Math.max(100, Number(intervalMs) || DEFAULT_TRACKER_INTERVAL_MS)
    onLog(`[issue-tracker] cycle #${cycleCount} finished (${res.status}); sleeping ${Math.round(waitMs / 1000)}s before next sync`)
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      if (shouldStop()) return { cycles, last: res, stopped: true }
      await sleepImpl(Math.min(1_000, Math.max(50, deadline - Date.now())))
    }
  }
  return { cycles, last: cycles.at(-1) || null, stopped: true }
}
