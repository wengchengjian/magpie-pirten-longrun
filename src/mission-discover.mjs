import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, extname, join, posix, relative, resolve } from "node:path"

import {
  collectOpenPrSignals,
  createGithubClient,
  filterAndScoreIssue,
  hasOpenCrossReferencedPr,
  loadIssueLedger,
  parseRepoFullName,
  summarizeIssueComments,
} from "./issue-farming.mjs"
import { buildRepoProfile, defaultCheckBinary, routeIssueToWorkspace } from "./issue-tracker.mjs"
import { CURATED_OPEN_SOURCE_REPOS, getDeniedRepoEntry, loadRepoDenylist } from "./repo-policy.mjs"

const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", "target", ".next", ".nuxt",
  ".venv", "venv", "__pycache__", "vendor", ".cache", ".turbo", "coverage",
  ".idea", ".vscode", "tmp", "fixtures", "testdata",
])

const SOURCE_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".go", ".py", ".dart", ".java", ".kt", ".rb", ".php", ".cs",
])

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec|e2e)\/|(?:^|\/)[^/]+(?:\.test|\.spec|_test)\.[A-Za-z0-9]+$|(?:^|\/)test_[^/]+\.py$/i
const MINIFIED_RE = /\.(?:min|bundle)\.[a-z]+$/i
const ARCH_COMPLEXITY_RE = /\b(?:race|concurren\w*|deadlock|memory\s*leak|leak|state\s*machine|sync|cache|retry|backoff|stream\w*|protocol|parser?|compil\w*|serializ\w*|deserializ\w*|migrat\w*|refactor\w*|regression|crash|hang|timeout|middleware|router|plugin|hook|lifecycle|backpressure|transaction|lock|schema|inference|scheduler|worktree|sandbox)\b/i
const TRIVIAL_ISSUE_RE = /\b(?:typo|spelling|readme|comment\s+only|broken\s+link|badge|changelog|formatting\s+only)\b/i
const STACK_OR_ERROR_RE = /(?:at\s+\S+:\d+|traceback|panic:|goroutine|TypeError|ReferenceError|RangeError|SyntaxError|AssertionError|Segmentation fault|DATA RACE)/i
const FILE_MENTION_RE = /\b[a-zA-Z0-9_/-]+\.(?:[cm]?[jt]sx?|go|py|dart|java|kt|rb|php)\b/g
const TODO_LINE_RE = /\b(TODO|FIXME|HACK|XXX)\b[:\s-]*(.*)$/i

const JS_IMPORT_RE = /(?:import\s+(?:[\s\S]*?\s+from\s+)?|require\s*\(\s*)["'](\.\.?\/[^"']+)["']/g
const PY_IMPORT_RE = /^\s*(?:from\s+(\.[A-Za-z0-9_.]*)\s+import|import\s+([A-Za-z0-9_.]+))/gm
const EXPORT_SYMBOL_RE = /^\s*(?:export\s+(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+|func\s+|def\s+|class\s+)([A-Za-z_$][\w$]*)/gm

function slugify(value, maxLen = 28) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen) || "workstream"
}

function defaultGitExec(cwd, args, { gitBin = "git", env = process.env, timeoutMs = 60_000 } = {}) {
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

function toolchainAdviceForLanguage(language) {
  const lang = String(language || "").toLowerCase()
  if (lang === "go" || lang === "golang") {
    return "Go: `go test ./...` runs cleanly in isolated worktrees with minimal setup (S-tier first choice)"
  }
  if (lang === "typescript" || lang === "javascript" || lang === "node") {
    return "Node/TS: link local `node_modules` or run `npm ci` once before Worker execution so Worker can run tests inside sandbox"
  }
  if (lang === "python") {
    return "Python: ensure virtualenv/pytest is installed or linked into worktree before Worker execution"
  }
  return "Verify baseline test command works in worktree before dispatching Workers"
}

// ---------------------------------------------------------------------------
// Direction A: High-Complexity Multi-File GitHub Issue Mining & Clustering
// ---------------------------------------------------------------------------

export function scoreComplexEngineeringIssue(normalizedIssue, rawIssue = null) {
  const title = String(normalizedIssue?.title || "")
  const body = String(rawIssue?.body || normalizedIssue?.bodyExcerpt || "")
  const comments = String(normalizedIssue?.commentsExcerpt || "")
  const combined = `${title}\n${body}\n${comments}`
  const labels = (normalizedIssue?.labels || []).map((l) => String(l).toLowerCase())

  const fileMatches = [...new Set((combined.match(FILE_MENTION_RE) || []).map((m) => m.toLowerCase()))]
  const hasCodeBlock = /```[\s\S]{15,}```/.test(body)
  const hasStack = STACK_OR_ERROR_RE.test(combined)
  const archMatches = [...new Set((combined.match(new RegExp(ARCH_COMPLEXITY_RE.source, "gi")) || []).map((m) => m.toLowerCase()))]
  const isEnhancement = labels.some((l) => /enhancement|feature|proposal|rfc/.test(l))
    || /\b(?:support|add|implement|allow|enable|feature|refactor)\b/i.test(title)
  const isTrivial = TRIVIAL_ISSUE_RE.test(title) && !hasStack && fileMatches.length <= 1

  let complexityScore = Number(normalizedIssue?.score || 50)
  const signals = []

  if (isTrivial) {
    complexityScore -= 60
    signals.push("trivial_doc_or_typo")
  }
  if (fileMatches.length >= 2) {
    complexityScore += 24
    signals.push(`multi_file_mentions:${fileMatches.length}`)
  } else if (fileMatches.length === 1) {
    complexityScore += 8
    signals.push("single_file_mention")
  }
  if (archMatches.length >= 2) {
    complexityScore += 22
    signals.push(`arch_keywords:${archMatches.slice(0, 3).join(",")}`)
  } else if (archMatches.length === 1) {
    complexityScore += 12
    signals.push(`arch_keyword:${archMatches[0]}`)
  }
  if (hasStack) {
    complexityScore += 16
    signals.push("stack_or_error_trace")
  }
  if (hasCodeBlock) {
    complexityScore += 12
    signals.push("repro_code_block")
  }
  if (isEnhancement && body.length >= 220) {
    complexityScore += 14
    signals.push("detailed_enhancement_or_feature")
  }
  if (/(?:expected|actual|steps to reproduce|reproduction|复现|预期|实际)/i.test(body)) {
    complexityScore += 8
    signals.push("clear_repro_spec")
  }
  if (Number(normalizedIssue?.comments || 0) > 25) {
    complexityScore -= 20
    signals.push("high_comment_churn")
  }

  let level = "low"
  if (!isTrivial && (complexityScore >= 95 || (fileMatches.length >= 2 && (archMatches.length >= 1 || hasStack)))) {
    level = "high"
  } else if (!isTrivial && complexityScore >= 72) {
    level = "medium"
  }

  // Infer workstream cluster key from mentioned directory/file prefix, architectural domain, or non-generic label
  let cluster = ""
  const genericLabels = new Set(["bug", "enhancement", "feature", "help wanted", "good first issue", "confirmed", "triage", "question", "documentation", "priority"])
  const domainLabel = labels.find((l) => !genericLabels.has(l) && /^[a-z0-9:_-]{2,24}$/.test(l))
  if (fileMatches.length) {
    const first = fileMatches[0].replace(/^\/+/, "")
    const seg = first.includes("/") ? first.split("/").filter((s) => !["src", "lib", "pkg", "internal", "packages"].includes(s))[0] : first.replace(/\.[^.]+$/, "")
    if (seg) cluster = slugify(seg, 20)
  }
  if (!cluster && domainLabel) cluster = slugify(domainLabel.replace(/^area[:/-]|^pkg[:/-]|^module[:/-]/, ""), 20)
  if (!cluster && archMatches.length) cluster = slugify(archMatches[0], 20)
  if (!cluster) cluster = `issue-${normalizedIssue?.number || "x"}`

  return {
    complexityScore,
    level,
    cluster,
    fileMentions: fileMatches.slice(0, 8),
    archKeywords: archMatches.slice(0, 6),
    isEnhancement,
    signals,
  }
}

export function clusterIssuesIntoWorkstreams(repoFullName, candidates = [], {
  maxWorkstreams = 4,
  maxIssuesPerWorkstream = 2,
  language = "",
  verifyCmd = null,
} = {}) {
  const byCluster = new Map()
  for (const item of candidates) {
    const key = item.complexity?.cluster || `issue-${item.number}`
    if (!byCluster.has(key)) byCluster.set(key, [])
    byCluster.get(key).push(item)
  }

  const orderedClusters = [...byCluster.entries()]
    .map(([cluster, items]) => {
      items.sort((a, b) => (b.complexity?.complexityScore || 0) - (a.complexity?.complexityScore || 0))
      const topScore = items[0]?.complexity?.complexityScore || 0
      const multiIssueBonus = items.length >= 2 ? 15 : 0
      return { cluster, items: items.slice(0, maxIssuesPerWorkstream), rankScore: topScore + multiIssueBonus }
    })
    .sort((a, b) => b.rankScore - a.rankScore)
    .slice(0, maxWorkstreams)

  const tasks = []
  const repoSlug = slugify(repoFullName.split("/").at(-1) || repoFullName, 16)
  for (const group of orderedClusters) {
    const wsName = `${repoSlug}-${group.cluster}`
    const branch = `mission/${wsName}`
    let prevTaskId = null
    for (let idx = 0; idx < group.items.length; idx++) {
      const issue = group.items[idx]
      const taskId = `${wsName}-issue-${issue.number}`
      tasks.push({
        id: taskId,
        repo: repoFullName,
        language: language || null,
        title: `#${issue.number} ${issue.title}`,
        workstream: wsName,
        branch,
        workspace: issue.workspace?.relPath || ".",
        verifyCmd: issue.workspace?.verifyCmd || verifyCmd || null,
        issueNumber: issue.number,
        issueUrl: issue.url,
        phase: idx + 1,
        totalPhasesInWorkstream: group.items.length,
        dependsOn: prevTaskId ? [prevTaskId] : [],
        scope: issue.complexity.fileMentions.slice(0, 8),
        reuseSession: idx > 0 ? true : null,
        complexity: issue.complexity.level,
        complexityScore: issue.complexity.complexityScore,
        signals: issue.complexity.signals,
        fileMentions: issue.complexity.fileMentions,
        priority: group.rankScore - idx,
        notes: [
          `GitHub Issue: ${issue.url}`,
          issue.complexity.fileMentions.length ? `Mentioned files: ${issue.complexity.fileMentions.join(", ")}` : "",
          issue.complexity.archKeywords.length ? `Domains: ${issue.complexity.archKeywords.join(", ")}` : "",
          `S-tier strategy: handle only the concrete defect described in this issue; add one failing regression/contract test, implement the minimal cross-file fix, verify green, then stop.`,
        ].filter(Boolean).join(" | "),
      })
      prevTaskId = taskId
    }
  }
  return {
    workstreams: orderedClusters.map((g) => ({
      workstream: `${repoSlug}-${g.cluster}`,
      branch: `mission/${repoSlug}-${g.cluster}`,
      rankScore: g.rankScore,
      issueNumbers: g.items.map((i) => i.number),
    })),
    tasks,
  }
}

export async function discoverGithubComplexIssues({
  repos = [],
  language = "",
  maxRepos = 5,
  maxIssuesPerRepo = 4,
  maxPages = 2,
  includeEnhancements = true,
  minComplexity = "medium",
  excludeLabels = [],
  requiredLabels = [],
  repoDenylistFile = "",
  issueLedgerFile = "",
  profileByRepo = null,
  client = null,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  const gh = client || createGithubClient({ env })
  const denylist = repoDenylistFile ? loadRepoDenylist(repoDenylistFile) : null
  const ledger = issueLedgerFile ? loadIssueLedger(issueLedgerFile) : null
  const wantedLang = String(language || "").trim().toLowerCase()
  const minLevelRank = minComplexity === "high" ? 3 : (minComplexity === "medium" ? 2 : 1)
  const levelRank = (lvl) => (lvl === "high" ? 3 : (lvl === "medium" ? 2 : 1))

  // Build target repo list: explicit repos or curated pool (prioritizing Go/TS/Python with permissive licenses)
  let targets = []
  if (Array.isArray(repos) && repos.length > 0) {
    for (const raw of repos) {
      const parsed = parseRepoFullName(raw)
      if (!parsed) continue
      const curated = CURATED_OPEN_SOURCE_REPOS.find((c) => c.fullName.toLowerCase() === parsed.fullName.toLowerCase())
      targets.push({
        fullName: parsed.fullName,
        owner: parsed.owner,
        repo: parsed.repo,
        language: curated?.language || "",
        license: curated?.license || "",
      })
    }
  } else {
    // Prioritize Go first (zero dependency friction for Worker self-verification), then TS/JS & Python
    const pool = [...CURATED_OPEN_SOURCE_REPOS].sort((a, b) => {
      const score = (lang) => (lang === "Go" ? 3 : (lang === "TypeScript" || lang === "JavaScript" ? 2 : 1))
      return score(b.language) - score(a.language)
    })
    for (const item of pool) {
      if (wantedLang && item.language.toLowerCase() !== wantedLang && !(wantedLang === "js" && item.language === "JavaScript") && !(wantedLang === "ts" && item.language === "TypeScript")) {
        continue
      }
      const parsed = parseRepoFullName(item.fullName)
      if (!parsed) continue
      targets.push({
        fullName: parsed.fullName,
        owner: parsed.owner,
        repo: parsed.repo,
        language: item.language,
        license: item.license,
      })
    }
  }

  // Filter denylisted repos and cap to maxRepos
  targets = targets.filter((t) => {
    if (!denylist) return true
    return !getDeniedRepoEntry(denylist, `github:${t.fullName.toLowerCase()}`)
  }).slice(0, Math.max(1, Number(maxRepos) || 5))

  const nowMs = now()
  const repoReports = []
  const allTasks = []

  for (const target of targets) {
    onLog(`[mission-discover] scanning GitHub issues for ${target.fullName} (${target.language || "unknown"})`)
    let openPulls = []
    try {
      openPulls = await gh.listOpenPulls(target.owner, target.repo, { perPage: 100 })
    } catch {}
    const { linkedIssueNumbers } = collectOpenPrSignals(openPulls, "")

    const rawIssues = []
    const seen = new Set()
    const pages = Math.max(1, Math.min(5, Number(maxPages) || 2))
    for (let page = 1; page <= pages; page++) {
      let rows = []
      try {
        rows = await gh.listOpenIssues(target.owner, target.repo, { perPage: 100, page })
      } catch (err) {
        onLog(`[mission-discover] ${target.fullName} page ${page} failed: ${err?.message || err}`)
        break
      }
      if (!Array.isArray(rows) || !rows.length) break
      for (const row of rows) {
        if (row?.pull_request) continue
        const num = Number(row?.number)
        if (!Number.isSafeInteger(num) || seen.has(num)) continue
        seen.add(num)
        rawIssues.push(row)
      }
      if (rows.length < 100) break
    }

    const repoProfile = profileByRepo?.get?.(target.fullName) || null
    const scored = []
    const skippedReasons = {}
    const bumpSkip = (r) => { skippedReasons[r] = (skippedReasons[r] || 0) + 1 }

    for (const row of rawIssues) {
      const baseEval = filterAndScoreIssue(row, {
        fullName: target.fullName,
        requiredLabels,
        excludeLabels,
        linkedIssueNumbers,
        ledger,
        includeEnhancements,
        nowMs,
      })
      if (!baseEval.eligible) {
        bumpSkip(baseEval.reason)
        continue
      }
      const complexity = scoreComplexEngineeringIssue(baseEval.normalized, row)
      if (levelRank(complexity.level) < minLevelRank) {
        bumpSkip(`complexity_below_${minComplexity}:${complexity.level}`)
        continue
      }
      let workspace = null
      if (repoProfile) {
        const route = routeIssueToWorkspace(baseEval.normalized, repoProfile)
        if (!route.matched) {
          bumpSkip(route.reason)
          continue
        }
        workspace = route.workspace
      }
      scored.push({
        ...baseEval.normalized,
        workspace,
        complexity,
      })
    }

    scored.sort((a, b) => b.complexity.complexityScore - a.complexity.complexityScore || b.number - a.number)

    // Verify top candidates via timeline & comments to skip issues with hidden open PRs or maintainer blocks
    const verified = []
    const topInspect = Math.min(scored.length, Math.max(4, (Number(maxIssuesPerRepo) || 4) * 2))
    for (let i = 0; i < topInspect && verified.length < (Number(maxIssuesPerRepo) || 4); i++) {
      const cand = scored[i]
      if (typeof gh.listIssueTimeline === "function") {
        const timeline = await gh.listIssueTimeline(target.owner, target.repo, cand.number).catch(() => [])
        const cross = hasOpenCrossReferencedPr(timeline)
        if (cross.hasOpenPr) {
          bumpSkip("timeline_open_pr")
          continue
        }
      }
      let commentsExcerpt = ""
      if (typeof gh.listIssueComments === "function" && cand.comments > 0) {
        const comments = await gh.listIssueComments(target.owner, target.repo, cand.number).catch(() => [])
        const summary = summarizeIssueComments(comments)
        if (summary.blocked) {
          bumpSkip(summary.blockedReason)
          continue
        }
        commentsExcerpt = summary.excerpt
      }
      verified.push({ ...cand, commentsExcerpt })
    }

    const defaultVerifyCmd = target.language === "Go"
      ? "go test ./..."
      : (target.language === "Python" ? "pytest" : (target.language === "TypeScript" || target.language === "JavaScript" ? "npm test" : null))
    const clustered = clusterIssuesIntoWorkstreams(target.fullName, verified, {
      maxWorkstreams: Math.max(1, Math.ceil((Number(maxIssuesPerRepo) || 4) / 2)),
      maxIssuesPerWorkstream: 2,
      language: target.language,
      verifyCmd: repoProfile?.workspaces?.find((w) => w.verifyCmd)?.verifyCmd || defaultVerifyCmd,
    })

    repoReports.push({
      repo: target.fullName,
      language: target.language || null,
      license: target.license || null,
      toolchainAdvice: toolchainAdviceForLanguage(target.language),
      scannedIssues: rawIssues.length,
      selectedIssues: verified.length,
      workstreams: clustered.workstreams,
      skippedReasons,
    })
    allTasks.push(...clustered.tasks)
  }

  allTasks.sort((a, b) => (b.complexityScore || 0) - (a.complexityScore || 0))

  return {
    ok: true,
    source: "github",
    scannedRepos: targets.length,
    totalTasks: allTasks.length,
    repos: repoReports,
    tasks: allTasks,
  }
}

// ---------------------------------------------------------------------------
// Direction B: Local / Cloned Repo Hotspot & Complex Engineering Diagnostics
// ---------------------------------------------------------------------------

function walkRepoCodeFiles(rootDir, { maxFiles = 600, subsystems = [] } = {}) {
  const sourceFiles = []
  const testFiles = []
  const allowedPrefixes = (Array.isArray(subsystems) ? subsystems : [])
    .map((s) => String(s || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)

  const stack = [rootDir]
  while (stack.length && sourceFiles.length + testFiles.length < maxFiles) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue
      const full = join(dir, entry.name)
      const rel = relative(rootDir, full).replace(/\\/g, "/")
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      const ext = extname(entry.name).toLowerCase()
      if (!SOURCE_EXTS.has(ext) || MINIFIED_RE.test(entry.name)) continue
      if (allowedPrefixes.length > 0 && !allowedPrefixes.some((p) => rel === p || rel.startsWith(`${p}/`))) {
        continue
      }
      if (TEST_FILE_RE.test(rel)) testFiles.push(rel)
      else sourceFiles.push(rel)
    }
  }
  sourceFiles.sort()
  testFiles.sort()
  return { sourceFiles, testFiles }
}

function resolveRelativeImport(fromRel, spec, fileSet) {
  const baseDir = posix.dirname(fromRel)
  const raw = posix.normalize(posix.join(baseDir, spec))
  const candidates = [
    raw,
    `${raw}.mjs`, `${raw}.js`, `${raw}.cjs`, `${raw}.ts`, `${raw}.tsx`,
    `${raw}/index.mjs`, `${raw}/index.js`, `${raw}/index.ts`,
  ]
  for (const cand of candidates) {
    if (fileSet.has(cand)) return cand
  }
  return null
}

function extractInternalImports(rel, content, fileSet) {
  const found = new Set()
  const ext = extname(rel).toLowerCase()
  if ([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"].includes(ext)) {
    JS_IMPORT_RE.lastIndex = 0
    let m
    while ((m = JS_IMPORT_RE.exec(content)) !== null) {
      const resolved = resolveRelativeImport(rel, m[1], fileSet)
      if (resolved && resolved !== rel) found.add(resolved)
    }
  } else if (ext === ".py") {
    PY_IMPORT_RE.lastIndex = 0
    let m
    while ((m = PY_IMPORT_RE.exec(content)) !== null) {
      const mod = (m[1] || m[2] || "").replace(/^\.+/, "").replace(/\./g, "/")
      if (!mod) continue
      for (const cand of [`${mod}.py`, `${mod}/__init__.py`]) {
        if (fileSet.has(cand) && cand !== rel) found.add(cand)
      }
    }
  }
  return [...found]
}

function collectGitChurn(repoDir, { gitBin = "git", gitExec = defaultGitExec, env = process.env, maxCommits = 60 } = {}) {
  const counts = new Map()
  try {
    const out = String(gitExec(repoDir, ["log", "--name-only", `-n`, String(maxCommits), "--format="], { gitBin, env, timeoutMs: 20_000 }) || "")
    for (const rawLine of out.split(/\r?\n/)) {
      const rel = rawLine.trim().replace(/\\/g, "/")
      if (!rel) continue
      counts.set(rel, (counts.get(rel) || 0) + 1)
    }
  } catch {}
  return counts
}

function stemName(rel) {
  return posix.basename(rel)
    .replace(/\.(?:test|spec)\.[a-z0-9]+$/i, "")
    .replace(/_test\.[a-z0-9]+$/i, "")
    .replace(/^test_/, "")
    .replace(/\.[a-z0-9]+$/i, "")
    .toLowerCase()
}

export function discoverRepoHotspots({
  repoPath,
  subsystems = [],
  maxTasks = 6,
  minHotspotLines = 180,
  checkBinary = defaultCheckBinary,
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
} = {}) {
  const absRepo = resolve(repoPath)
  if (!existsSync(absRepo)) throw new Error(`Repository path does not exist: ${absRepo}`)

  const profile = buildRepoProfile(absRepo, { fullName: posix.basename(absRepo.replace(/\\/g, "/")), checkBinary })
  const defaultWs = profile.workspaces.find((w) => w.supported && w.toolchainReady && w.verifyCmd)
    || profile.workspaces[0]
    || { relPath: ".", stack: "unknown", verifyCmd: null }

  const { sourceFiles, testFiles } = walkRepoCodeFiles(absRepo, { subsystems })
  const allFileSet = new Set([...sourceFiles, ...testFiles])
  const churn = collectGitChurn(absRepo, { gitBin, gitExec, env })

  const metrics = new Map()
  const importedBy = new Map()
  const testedBy = new Map()
  for (const f of sourceFiles) {
    importedBy.set(f, new Set())
    testedBy.set(f, new Set())
  }

  for (const rel of sourceFiles) {
    let text = ""
    try {
      text = readFileSync(join(absRepo, rel), "utf8")
    } catch {
      continue
    }
    const linesArr = text.split(/\r?\n/)
    const internalImports = extractInternalImports(rel, text, allFileSet)
    for (const dep of internalImports) {
      if (importedBy.has(dep)) importedBy.get(dep).add(rel)
    }
    const todos = []
    for (let i = 0; i < linesArr.length; i++) {
      const m = linesArr[i].match(TODO_LINE_RE)
      if (m) todos.push({ line: i + 1, tag: m[1].toUpperCase(), text: m[2].trim().slice(0, 120) })
    }
    const exportSymbols = [...text.matchAll(EXPORT_SYMBOL_RE)].map((match) => match[1]).filter(Boolean)
    const exportCount = exportSymbols.length
    const dirKey = posix.dirname(rel)
    metrics.set(rel, {
      file: rel,
      dir: dirKey,
      stem: stemName(rel),
      lines: linesArr.length,
      exportCount,
      exportSymbols: exportSymbols.slice(0, 8),
      internalImports,
      importedBy: [],
      churn: churn.get(rel) || 0,
      todos,
      coveringTests: [],
    })
  }

  // Link tests to source files via imports OR matching file stem / same Go package directory
  for (const tRel of testFiles) {
    let text = ""
    try {
      text = readFileSync(join(absRepo, tRel), "utf8")
    } catch {
      continue
    }
    const tImports = extractInternalImports(tRel, text, allFileSet)
    for (const dep of tImports) {
      if (testedBy.has(dep)) testedBy.get(dep).add(tRel)
    }
    const tStem = stemName(tRel)
    const tDir = posix.dirname(tRel)
    for (const [sRel, m] of metrics.entries()) {
      if (m.stem === tStem || (extname(tRel) === ".go" && m.dir === tDir)) {
        testedBy.get(sRel).add(tRel)
      }
    }
  }

  for (const [rel, m] of metrics.entries()) {
    m.importedBy = [...(importedBy.get(rel) || [])].sort()
    m.coveringTests = [...(testedBy.get(rel) || [])].sort()
    m.hotspotScore = Math.round(
      (m.lines / 40)
      + m.importedBy.length * 10
      + m.internalImports.length * 4
      + m.churn * 5
      + m.todos.length * 6
      + (m.coveringTests.length === 0 && m.lines >= 80 ? 14 : 0),
    )
  }

  const allMetrics = [...metrics.values()]
  const coupledLarge = allMetrics
    .filter((m) => m.lines >= minHotspotLines && (m.importedBy.length >= 1 || m.internalImports.length >= 2 || m.churn >= 2))
    .sort((a, b) => b.hotspotScore - a.hotspotScore)
  const untestedCore = allMetrics
    .filter((m) => m.coveringTests.length === 0 && m.lines >= 60)
    .sort((a, b) => (b.importedBy.length * 20 + b.lines + b.churn * 15) - (a.importedBy.length * 20 + a.lines + a.churn * 15))
  const todoFiles = allMetrics
    .filter((m) => m.todos.length > 0)
    .sort((a, b) => b.todos.length - a.todos.length)
  const highFanIn = allMetrics
    .filter((m) => m.importedBy.length >= 2)
    .sort((a, b) => b.importedBy.length - a.importedBy.length || b.lines - a.lines)

  const tasks = []
  const usedWorkstreams = new Set()
  const limit = Math.max(1, Number(maxTasks) || 6)

  // 1. High-coupling large module decomposition & contract hardening (2-phase coherent workstream)
  for (const hot of coupledLarge.slice(0, 2)) {
    if (tasks.length >= limit) break
    const ws = `refactor-${slugify(hot.stem, 18)}`
    if (usedWorkstreams.has(ws)) continue
    usedWorkstreams.add(ws)
    const primarySymbol = hot.exportSymbols?.[0] || posix.basename(hot.file, extname(hot.file))
    const partnerFile = hot.importedBy[0] || hot.internalImports[0] || hot.coveringTests[0] || ""
    const relatedFiles = [...new Set([hot.file, partnerFile].filter(Boolean))]
    const hotTodo = hot.todos[0] || null
    const branch = `mission/${ws}`
    const phase1Id = `${ws}-phase-1`
    tasks.push({
      id: phase1Id,
      category: "hotspot-refactor",
      title: hotTodo
        ? `复现并修复 ${hot.file}:${hotTodo.line} 的 ${hotTodo.tag} 对应 ${primarySymbol} 缺陷，补 2 条回归测试（完成即停止）`
        : `复现并修复 ${hot.file} 中 ${primarySymbol} 的 1 处缺陷，补 2 条回归测试（完成即停止）`,
      workstream: ws,
      branch,
      workspace: defaultWs.relPath,
      verifyCmd: defaultWs.verifyCmd,
      phase: 1,
      dependsOn: [],
      scope: relatedFiles,
      complexity: "high",
      targetFiles: relatedFiles,
      priority: 100 + hot.hotspotScore,
      notes: [
        `lines=${hot.lines}, fanIn=${hot.importedBy.length}, fanOut=${hot.internalImports.length}, churn=${hot.churn}, existingTests=${hot.coveringTests.join(",") || "none"}`,
        `symbol=${primarySymbol}`,
        hotTodo ? `target=${hot.file}:${hotTodo.line} ${hotTodo.tag} ${hotTodo.text}` : "",
        `Only touch ${relatedFiles.join(", ")}; write 2 failing regression tests, fix 1 reproducible defect, then stop when verification passes.`,
      ].filter(Boolean).join(" | "),
    })
    if (tasks.length < limit) {
      tasks.push({
        id: `${ws}-phase-2`,
        category: "hotspot-refactor",
        title: partnerFile
          ? `从 ${hot.file} 提取 ${primarySymbol} 到同目录子模块，更新 ${partnerFile} 并补 1 条回归测试（完成即停止）`
          : `从 ${hot.file} 提取 ${primarySymbol} 到同目录子模块并补 1 条回归测试（完成即停止）`,
        workstream: ws,
        branch,
        workspace: defaultWs.relPath,
        verifyCmd: defaultWs.verifyCmd,
        phase: 2,
        dependsOn: [phase1Id],
        scope: relatedFiles,
        reuseSession: true,
        complexity: "high",
        targetFiles: relatedFiles,
        priority: 95 + hot.hotspotScore,
        notes: `Continue on branch ${branch} in the same fixed Worker session; only extract ${primarySymbol} from ${hot.file}${partnerFile ? ` and update ${partnerFile}` : ""}, add 1 regression test, then stop when verification passes.`,
      })
    }
  }

  // 2. Untested core module cluster hardening (group >=2 untested files in same dir/subsystem)
  if (untestedCore.length >= 2 && tasks.length < limit) {
    const byDir = new Map()
    for (const u of untestedCore) {
      if (!byDir.has(u.dir)) byDir.set(u.dir, [])
      byDir.get(u.dir).push(u)
    }
    const clusters = [...byDir.entries()].sort((a, b) => b[1].length - a[1].length)
    for (const [dirKey, group] of clusters.slice(0, 2)) {
      if (tasks.length >= limit) break
      const picked = group.slice(0, 3)
      if (picked.length < 2 && untestedCore.length >= 2) continue
      const ws = `harden-${slugify(dirKey === "." ? "core" : dirKey, 18)}`
      if (usedWorkstreams.has(ws)) continue
      usedWorkstreams.add(ws)
      const branch = `mission/${ws}`
      const pickedLabels = picked.map((p) => posix.basename(p.file)).join("、")
      tasks.push({
        id: `${ws}-phase-1`,
        category: "test-hardening",
        title: `为 ${dirKey === "." ? "根目录核心" : dirKey} 下 ${pickedLabels} 各补 1 条契约回归测试，仅修复 1 处失败断言对应的缺陷（完成即停止）`,
        workstream: ws,
        branch,
        workspace: defaultWs.relPath,
        verifyCmd: defaultWs.verifyCmd,
        phase: 1,
        dependsOn: [],
        scope: picked.map((p) => p.file),
        complexity: "high",
        targetFiles: picked.map((p) => p.file),
        priority: 90 + picked.reduce((s, p) => s + p.lines, 0) / 50,
        notes: `Only touch ${picked.map((p) => p.file).join(", ")}; add at most 1 contract regression test per file, fix only the single failing assertion, then stop when verification passes.`,
      })
    }
  }

  // 3. High fan-in foundational contract hardening across callers
  for (const core of highFanIn.slice(0, 1)) {
    if (tasks.length >= limit) break
    const ws = `contract-${slugify(core.stem, 18)}`
    if (usedWorkstreams.has(ws)) continue
    usedWorkstreams.add(ws)
    const branch = `mission/${ws}`
    const primarySymbol = core.exportSymbols?.[0] || core.stem
    const callerFile = core.importedBy[0] || ""
    const related = [...new Set([core.file, callerFile].filter(Boolean))]
    tasks.push({
      id: `${ws}-phase-1`,
      category: "cross-module-integration",
      title: callerFile
        ? `为 ${core.file} 与 ${callerFile} 的 ${primarySymbol} 契约补 1 条跨模块回归测试，仅修 1 处失败路径（完成即停止）`
        : `为 ${core.file} 的 ${primarySymbol} 契约补 1 条回归测试，仅修 1 处失败路径（完成即停止）`,
      workstream: ws,
      branch,
      workspace: defaultWs.relPath,
      verifyCmd: defaultWs.verifyCmd,
      phase: 1,
      dependsOn: [],
      scope: related,
      complexity: "high",
      targetFiles: related,
      priority: 85 + core.importedBy.length * 8,
      notes: `Only touch ${related.join(", ")}; shared dependency ${core.file} is imported by ${core.importedBy.slice(0, 5).join(", ")}${core.importedBy.length > 5 ? ", ..." : ""}. Add 1 contract regression test, fix only the failure it exposes, then stop when verification passes.`,
    })
  }

  // 4. Clustered TODO/FIXME debt remediation across >=2 files
  if (todoFiles.length >= 2 && tasks.length < limit) {
    const picked = todoFiles.slice(0, 3)
    const ws = "debt-todo-remediation"
    if (!usedWorkstreams.has(ws)) {
      usedWorkstreams.add(ws)
      const todoFile = picked[0]
      const todo = todoFile.todos[0]
      tasks.push({
        id: `${ws}-phase-1`,
        category: "debt-remediation",
        title: `处理 ${todoFile.file}:${todo.line} 的 1 处 ${todo.tag} 并补 1 条回归测试（完成即停止）`,
        workstream: ws,
        branch: `mission/${ws}`,
        workspace: defaultWs.relPath,
        verifyCmd: defaultWs.verifyCmd,
        phase: 1,
        dependsOn: [],
        scope: [todoFile.file],
        complexity: "medium",
        targetFiles: [todoFile.file],
        priority: 75,
        notes: `Only handle ${todoFile.file}:${todo.line} ${todo.tag} ${todo.text}; do not expand to other TODO/FIXME files; add 1 regression test, then stop when verification passes.`,
      })
    }
  }

  return {
    ok: true,
    source: "hotspots",
    repoPath: absRepo,
    workspaces: profile.workspaces.map((w) => ({
      path: w.relPath,
      stack: w.stack,
      ready: w.toolchainReady,
      verifyCmd: w.verifyCmd,
    })),
    inventory: {
      sourceFiles: sourceFiles.length,
      testFiles: testFiles.length,
      coupledLargeCount: coupledLarge.length,
      untestedCoreCount: untestedCore.length,
      todoFileCount: todoFiles.length,
    },
    hotspots: {
      coupledLarge: coupledLarge.slice(0, 6).map((m) => ({
        file: m.file,
        lines: m.lines,
        fanIn: m.importedBy.length,
        fanOut: m.internalImports.length,
        churn: m.churn,
        tests: m.coveringTests.length,
        score: m.hotspotScore,
      })),
      untestedCore: untestedCore.slice(0, 6).map((m) => ({
        file: m.file,
        lines: m.lines,
        fanIn: m.importedBy.length,
        churn: m.churn,
      })),
      highFanIn: highFanIn.slice(0, 6).map((m) => ({
        file: m.file,
        fanIn: m.importedBy.length,
        callers: m.importedBy.slice(0, 4),
      })),
    },
    totalTasks: tasks.length,
    tasks,
  }
}

// ---------------------------------------------------------------------------
// Direction C: Structured SWE Benchmark Dataset Importer
// (SWE-bench-Pro / Multi-SWE-bench / SWE-bench-Live / SWE-rebench / SWE-smith)
// ---------------------------------------------------------------------------

function normalizeLanguageTag(raw = "") {
  const s = String(raw || "").trim().toLowerCase()
  if (!s) return ""
  const aliases = {
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    jsx: "javascript",
    py: "python",
    golang: "go",
    rs: "rust",
    "c++": "cpp",
    cxx: "cpp",
  }
  return aliases[s] || s
}

function parseFlexibleStringList(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x || "").trim()).filter(Boolean)
  if (typeof raw !== "string") return []
  const trimmed = raw.trim()
  if (!trimmed) return []
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) return parsed.map((x) => String(x || "").trim()).filter(Boolean)
    } catch {}
  }
  return trimmed.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean)
}

function extractPathsFromDiffText(diffText = "") {
  const text = String(diffText || "")
  if (!text) return []
  const paths = new Set()
  const re = /^\+\+\+\s+b\/([^\r\n]+)$/gm
  let m
  while ((m = re.exec(text)) !== null) {
    const p = m[1].trim().replace(/\\/g, "/")
    if (p && p !== "/dev/null") paths.add(p)
  }
  if (!paths.size) {
    const gitRe = /^diff --git a\/([^\s]+) b\/([^\s]+)$/gm
    while ((m = gitRe.exec(text)) !== null) {
      const p = m[2].trim().replace(/\\/g, "/")
      if (p) paths.add(p)
    }
  }
  return [...paths]
}

function extractMentionedPaths(text = "") {
  const paths = new Set()
  const re = /(?:^|[\s(`"'[])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:go|ts|tsx|js|jsx|mjs|cjs|py|rs|java|rb|c|cc|cpp|h|hpp|cs|php|swift|kt))\b/g
  let m
  while ((m = re.exec(String(text || ""))) !== null) {
    paths.add(m[1].replace(/\\/g, "/"))
  }
  return [...paths]
}

function normalizeDifficultyTag(raw = "", estimatedFiles = 0) {
  const s = String(raw || "").trim().toLowerCase()
  if (/hard|high|complex|expert|1-4|4\+|>1h|long/.test(s)) return "high"
  if (/medium|moderate|mid|15 min/.test(s)) return "medium"
  if (/easy|low|trivial|<15/.test(s)) return "low"
  if (estimatedFiles >= 3) return "high"
  if (estimatedFiles >= 2) return "medium"
  return "medium"
}

function detectSweRecordFormat(rec) {
  if (Array.isArray(rec.resolved_issues) || (rec.org && rec.fix_patch !== undefined)) return "multi-swe-bench"
  if (rec.requirements !== undefined || rec.interface !== undefined || rec.repo_language !== undefined) return "swe-bench-pro"
  if (rec.image_name && /swebench|swe-smith|swesmith/i.test(String(rec.image_name))) return "swe-smith"
  if (rec.rebench_version || rec.install_config) return "swe-rebench"
  if (rec.repo_launch || rec.created_at) return "swe-bench-live"
  return "swe-bench"
}

function deriveConciseSweTitle(rec, problemStatement, instanceId) {
  const fromResolved = Array.isArray(rec.resolved_issues) && rec.resolved_issues[0]?.title
    ? String(rec.resolved_issues[0].title).trim()
    : ""
  if (fromResolved) return fromResolved.slice(0, 120)
  if (rec.title && String(rec.title).trim()) return String(rec.title).trim().slice(0, 120)
  const lines = String(problemStatement || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").trim())
    .filter((l) => l.length >= 10 && !/^```/.test(l))
  if (lines[0]) return lines[0].slice(0, 120)
  return `Solve ${instanceId}`
}

export function importSweDatasetTasks({
  filePath,
  repoFilter = "",
  language = "",
  difficulty = "",
  minFiles = 1,
  limit = 10,
  completedIds = [],
} = {}) {
  if (!filePath) throw new Error("importSweDatasetTasks requires filePath (.json or .jsonl)")
  const absPath = resolve(filePath)
  if (!existsSync(absPath)) throw new Error(`SWE dataset file not found: ${absPath}`)
  const rawContent = readFileSync(absPath, "utf8").trim()
  if (!rawContent) {
    return { ok: true, source: "swe-dataset", filePath: absPath, totalRecords: 0, filteredOut: 0, totalTasks: 0, tasks: [] }
  }

  let records = []
  if (absPath.toLowerCase().endsWith(".jsonl") || (!rawContent.startsWith("[") && !rawContent.startsWith("{"))) {
    for (const line of rawContent.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === "object") records.push(parsed)
      } catch {}
    }
  } else {
    const parsed = JSON.parse(rawContent)
    if (Array.isArray(parsed)) records = parsed
    else if (Array.isArray(parsed?.tasks)) records = parsed.tasks
    else if (Array.isArray(parsed?.instances)) records = parsed.instances
    else if (Array.isArray(parsed?.data)) records = parsed.data
    else if (Array.isArray(parsed?.records)) records = parsed.records
    else if (parsed && typeof parsed === "object") records = [parsed]
  }

  const doneSet = new Set(Array.from(completedIds || [], (x) => String(x).trim().toLowerCase()).filter(Boolean))
  const normLangFilter = normalizeLanguageTag(language)
  const normRepoFilter = String(repoFilter || "").trim().toLowerCase()
  const normDiffFilter = String(difficulty || "").trim().toLowerCase()
  const minFileThreshold = Math.max(1, Number(minFiles) || 1)
  const maxOut = Math.max(1, Number(limit) || 10)

  const candidates = []
  let filteredOut = 0

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (!rec || typeof rec !== "object") {
      filteredOut++
      continue
    }
    const rawRepo = String(rec.repo || "").trim()
    const repo = rawRepo.includes("/")
      ? rawRepo
      : (rec.org && rawRepo ? `${String(rec.org).trim()}/${rawRepo}` : rawRepo)
    const instanceId = String(rec.instance_id || rec.id || (repo && rec.number ? `${repo.replace("/", "__")}-${rec.number}` : `swe-item-${i + 1}`)).trim()
    const taskId = `swe-${slugify(instanceId, 44)}`
    if (doneSet.has(instanceId.toLowerCase()) || doneSet.has(taskId.toLowerCase())) {
      filteredOut++
      continue
    }

    const resolvedIssueBody = Array.isArray(rec.resolved_issues)
      ? rec.resolved_issues.map((ri) => [ri.title, ri.body].filter(Boolean).join("\n")).join("\n\n")
      : ""
    const problemStatement = String(rec.problem_statement || resolvedIssueBody || rec.description || rec.prompt || "").trim()
    if (!problemStatement && !rec.title) {
      filteredOut++
      continue
    }

    const recLang = normalizeLanguageTag(rec.language || rec.lang || rec.repo_language || "")
    if (normLangFilter && recLang && recLang !== normLangFilter) {
      filteredOut++
      continue
    }
    if (normRepoFilter && !repo.toLowerCase().includes(normRepoFilter)) {
      filteredOut++
      continue
    }

    // Important anti-cheat rule: NEVER copy patch/fix_patch diffs into notes or prompts!
    // Only use patch paths (when present in dataset metadata) for difficulty estimation & scope scheduling.
    const patchPaths = extractPathsFromDiffText(rec.patch || rec.fix_patch || "")
    const mentionedPaths = extractMentionedPaths(`${problemStatement}\n${rec.hints_text || ""}`)
    const estimatedFiles = patchPaths.length > 0 ? patchPaths.length : mentionedPaths.length
    if (minFileThreshold > 1 && estimatedFiles > 0 && estimatedFiles < minFileThreshold) {
      filteredOut++
      continue
    }

    const normDifficulty = normalizeDifficultyTag(rec.difficulty || rec.complexity || "", estimatedFiles)
    if (normDiffFilter) {
      const wantRank = normDiffFilter === "high" || normDiffFilter === "hard" ? 3 : normDiffFilter === "medium" ? 2 : 1
      const gotRank = normDifficulty === "high" ? 3 : normDifficulty === "medium" ? 2 : 1
      if (gotRank < wantRank) {
        filteredOut++
        continue
      }
    }

    const failToPass = parseFlexibleStringList(rec.FAIL_TO_PASS ?? rec.fail_to_pass ?? rec.f2p_tests)
    const passToPass = parseFlexibleStringList(rec.PASS_TO_PASS ?? rec.pass_to_pass ?? rec.p2p_tests)
    const baseCommit = String(rec.base_commit || rec.base?.sha || rec.commit || "").trim() || null
    const verifyCmd = String(rec.verify_cmd || rec.test_cmd || "").trim() || null
    const formatName = detectSweRecordFormat(rec)
    const title = deriveConciseSweTitle(rec, problemStatement, instanceId)
    const workstream = `swe-${slugify(instanceId, 28)}`

    // Derive coarse directory/file scope for disjoint Worker scheduling without revealing exact patch lines
    const rawScope = mentionedPaths.length
      ? mentionedPaths.slice(0, 6)
      : [...new Set(patchPaths.map((p) => (p.includes("/") ? p.split("/").slice(0, 2).join("/") : p)))].slice(0, 6)

    const rankScore = (normDifficulty === "high" ? 40 : normDifficulty === "medium" ? 20 : 5)
      + Math.min(30, estimatedFiles * 7)
      + (failToPass.length > 0 ? 15 : 0)
      + (baseCommit ? 10 : 0)
      + Math.min(15, Math.floor(problemStatement.length / 250))

    const noteParts = [
      `Dataset: ${formatName} (${instanceId})`,
      baseCommit ? `Base commit: ${baseCommit.slice(0, 12)}` : "",
      failToPass.length ? `FAIL_TO_PASS targets (${failToPass.length}): ${failToPass.slice(0, 6).join(", ")}` : "",
      rec.requirements ? `Requirements: ${String(rec.requirements).replace(/\s+/g, " ").trim().slice(0, 320)}` : "",
      `Problem excerpt: ${problemStatement.replace(/\s+/g, " ").trim().slice(0, 520)}`,
    ].filter(Boolean)

    candidates.push({
      id: taskId,
      instanceId,
      category: "swe-dataset",
      datasetSource: formatName,
      repo: repo || null,
      language: recLang || null,
      baseCommit,
      title,
      workstream,
      branch: `mission/${workstream}`,
      workspace: ".",
      verifyCmd,
      issueNumber: Number.isSafeInteger(Number(rec.number)) && Number(rec.number) > 0 ? Number(rec.number) : null,
      phase: 1,
      dependsOn: [],
      scope: rawScope,
      complexity: normDifficulty === "low" ? "medium" : normDifficulty,
      difficulty: normDifficulty,
      estimatedFileCount: estimatedFiles,
      failToPass: failToPass.slice(0, 12),
      passToPassCount: passToPass.length,
      priority: 100 + rankScore,
      notes: noteParts.join(" | "),
    })
  }

  candidates.sort((a, b) => b.priority - a.priority)
  const selected = candidates.slice(0, maxOut)
  return {
    ok: true,
    source: "swe-dataset",
    filePath: absPath,
    totalRecords: records.length,
    filteredOut,
    matchedCount: candidates.length,
    totalTasks: selected.length,
    tasks: selected,
  }
}

export function writeDiscoveredTasksFile(outPath, discoveryReport) {
  const abs = resolve(outPath)
  mkdirSync(dirname(abs), { recursive: true })
  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    source: discoveryReport.source,
    tasks: Array.isArray(discoveryReport.tasks) ? discoveryReport.tasks : [],
  }
  writeFileSync(abs, JSON.stringify(payload, null, 2) + "\n", "utf8")
  return abs
}
