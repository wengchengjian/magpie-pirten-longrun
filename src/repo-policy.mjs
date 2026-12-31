import { randomUUID } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const LOCK_STALE_MS = 60_000
const LOCK_WAIT_MS = 15_000
const LOCK_POLL_MS = 40

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function rawCurated(fullName, language, license, category, description) {
  const [, name] = fullName.split("/")
  return Object.freeze({
    fullName,
    name,
    repoKey: `github:${fullName.toLowerCase()}`,
    repoUrl: `https://github.com/${fullName}.git`,
    htmlUrl: `https://github.com/${fullName}`,
    language,
    license,
    category,
    keyword: `curated:${category}`,
    confidence: "high",
    curated: true,
    description,
  })
}

// 60 high-confidence, well-maintained OSS engineering libraries with clear permissive licenses
// (MIT / Apache-2.0 / BSD-3-Clause / ISC), non-Rust toolchains, explicit test suites,
// and low safety-policy false-positive risk (no auth/crypto/scraper/shell-exploit domains).
const CURATED_JS_TS = [
  rawCurated("tj/commander.js", "JavaScript", "MIT", "cli", "Node.js command-line interfaces made easy"),
  rawCurated("colinhacks/zod", "TypeScript", "MIT", "validation", "TypeScript-first schema validation with static type inference"),
  rawCurated("honojs/hono", "TypeScript", "MIT", "web-framework", "Web framework built on Web Standards"),
  rawCurated("unjs/ufo", "TypeScript", "MIT", "url", "URL utils for humans"),
  rawCurated("iamkun/dayjs", "JavaScript", "MIT", "datetime", "Fast 2kB immutable date-time library"),
  rawCurated("immerjs/immer", "TypeScript", "MIT", "state-management", "Create the next immutable state by mutating the current one"),
  rawCurated("markedjs/marked", "TypeScript", "MIT", "parser", "Markdown parser and compiler"),
  rawCurated("eemeli/yaml", "TypeScript", "ISC", "parser", "JavaScript parser and stringifier for YAML"),
  rawCurated("isaacs/lru-cache", "TypeScript", "ISC", "caching", "Least-recently-used cache object"),
  rawCurated("npm/node-semver", "JavaScript", "ISC", "semver", "The semantic versioner for npm"),
  rawCurated("yargs/yargs", "TypeScript", "MIT", "cli", "Interactive command-line argument parser"),
  rawCurated("fabian-hiller/valibot", "TypeScript", "MIT", "validation", "Modular and type-safe schema library"),
  rawCurated("ajv-validator/ajv", "TypeScript", "MIT", "validation", "JSON schema validator"),
  rawCurated("unjs/defu", "TypeScript", "MIT", "utils", "Assign default properties recursively"),
  rawCurated("unjs/pathe", "TypeScript", "MIT", "path", "Universal filesystem path utils"),
  rawCurated("unjs/ofetch", "TypeScript", "MIT", "http-client", "Better fetch API working on Node, browser and workers"),
  rawCurated("fastify/fastify", "JavaScript", "MIT", "web-framework", "Fast and low overhead web framework for Node.js"),
  rawCurated("markdown-it/markdown-it", "JavaScript", "MIT", "parser", "Markdown parser with 100% CommonMark support"),
  rawCurated("pinojs/pino", "JavaScript", "MIT", "logging", "Super fast, all natural JSON logger"),
  rawCurated("acornjs/acorn", "JavaScript", "MIT", "compiler", "Small, fast JavaScript parser written in JavaScript"),
]

const CURATED_PYTHON = [
  rawCurated("pallets/click", "Python", "BSD-3-Clause", "cli", "Python composable command line interface toolkit"),
  rawCurated("pydantic/pydantic", "Python", "MIT", "validation", "Data validation using Python type hints"),
  rawCurated("pallets/flask", "Python", "BSD-3-Clause", "web-framework", "Python micro framework for building web applications"),
  rawCurated("encode/httpx", "Python", "BSD-3-Clause", "http-client", "Next-generation HTTP client for Python"),
  rawCurated("pytest-dev/pluggy", "Python", "MIT", "plugin-system", "Minimalist production-ready plugin system"),
  rawCurated("python-attrs/attrs", "Python", "MIT", "data-model", "Python classes without boilerplate"),
  rawCurated("pallets/jinja", "Python", "BSD-3-Clause", "template", "Fast, expressive, extensible templating engine"),
  rawCurated("pallets/werkzeug", "Python", "BSD-3-Clause", "web-framework", "Comprehensive WSGI web application library"),
  rawCurated("encode/starlette", "Python", "BSD-3-Clause", "web-framework", "Little ASGI framework that shines"),
  rawCurated("tiangolo/typer", "Python", "MIT", "cli", "Build great CLIs with Python type hints"),
  rawCurated("Textualize/rich", "Python", "MIT", "cli", "Rich text and formatting in the terminal"),
  rawCurated("aio-libs/yarl", "Python", "Apache-2.0", "url", "Yet another URL library for Python"),
  rawCurated("aio-libs/multidict", "Python", "Apache-2.0", "data-structure", "Multidict implementation for Python"),
  rawCurated("pallets/markupsafe", "Python", "BSD-3-Clause", "template", "Safely add untrusted strings to HTML/XML markup"),
  rawCurated("pytest-dev/iniconfig", "Python", "MIT", "parser", "Brain-dead simple config-ini parsing"),
  rawCurated("yaml/pyyaml", "Python", "MIT", "parser", "Canonical YAML parser and emitter for Python"),
  rawCurated("hukkin/tomli", "Python", "MIT", "parser", "Lil' TOML parser for Python"),
  rawCurated("more-itertools/more-itertools", "Python", "MIT", "utils", "More routines for operating on iterables"),
  rawCurated("arrow-py/arrow", "Python", "Apache-2.0", "datetime", "Better dates and times for Python"),
  rawCurated("marshmallow-code/marshmallow", "Python", "MIT", "validation", "Lightweight library for converting complex objects"),
]

const CURATED_GO = [
  rawCurated("spf13/cobra", "Go", "Apache-2.0", "cli", "Commander for modern Go CLI interactions"),
  rawCurated("stretchr/testify", "Go", "MIT", "testing", "Toolkit with common assertions and mocks for Go"),
  rawCurated("go-chi/chi", "Go", "MIT", "web-framework", "Lightweight, idiomatic and composable router for Go HTTP services"),
  rawCurated("uber-go/zap", "Go", "MIT", "logging", "Blazing fast, structured, leveled logging in Go"),
  rawCurated("tidwall/gjson", "Go", "MIT", "parser", "Get JSON values quickly in Go"),
  rawCurated("spf13/viper", "Go", "MIT", "config", "Go configuration with fangs"),
  rawCurated("google/uuid", "Go", "BSD-3-Clause", "utils", "Go package for UUIDs based on RFC 4122"),
  rawCurated("google/go-cmp", "Go", "BSD-3-Clause", "testing", "Package for comparing Go values in tests"),
  rawCurated("gin-gonic/gin", "Go", "MIT", "web-framework", "HTTP web framework written in Go"),
  rawCurated("labstack/echo", "Go", "MIT", "web-framework", "High performance, minimalist Go web framework"),
  rawCurated("spf13/pflag", "Go", "BSD-3-Clause", "cli", "Drop-in replacement for Go's flag package"),
  rawCurated("spf13/cast", "Go", "MIT", "utils", "Safe and easy casting from one type to another in Go"),
  rawCurated("spf13/afero", "Go", "Apache-2.0", "filesystem", "Filesystem abstraction system for Go"),
  rawCurated("rs/zerolog", "Go", "MIT", "logging", "Zero allocation JSON logger for Go"),
  rawCurated("tidwall/sjson", "Go", "MIT", "parser", "Set JSON values quickly in Go"),
  rawCurated("gorilla/mux", "Go", "BSD-3-Clause", "web-framework", "HTTP request router and dispatcher for Go"),
  rawCurated("Masterminds/semver", "Go", "MIT", "semver", "Work with semantic versions in Go"),
  rawCurated("robfig/cron", "Go", "MIT", "scheduler", "Cron library for Go"),
  rawCurated("samber/lo", "Go", "MIT", "utils", "Lodash-style Go library based on generics"),
  rawCurated("alecthomas/kong", "Go", "MIT", "cli", "Command-line parser for Go"),
]

// Interleave across languages so any prefix (--limit N) maintains language diversity.
export const CURATED_OPEN_SOURCE_REPOS = Object.freeze((() => {
  const groups = [CURATED_JS_TS, CURATED_PYTHON, CURATED_GO]
  const out = []
  const maxLen = Math.max(...groups.map((g) => g.length))
  for (let i = 0; i < maxLen; i++) {
    for (const group of groups) {
      if (i < group.length) out.push(group[i])
    }
  }
  return out
})())

const CURATED_BY_KEY = new Map(CURATED_OPEN_SOURCE_REPOS.map((entry) => [entry.repoKey, entry]))

export function resolveDefaultRepoDenylistPath(home = homedir()) {
  return join(home, "pirten-quality-campaigns", "repo-denylist.json")
}

export function normalizeRepoKeyString(raw) {
  const value = String(raw || "").trim()
  if (!value) return ""
  const lower = value.toLowerCase()
  if (lower.startsWith("github:")) {
    const rest = lower.slice("github:".length).replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "")
    return REPO_NAME_RE.test(rest) ? `github:${rest}` : lower
  }
  if (lower.startsWith("remote:github.com/")) {
    const rest = lower.slice("remote:github.com/".length).replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "")
    return REPO_NAME_RE.test(rest) ? `github:${rest}` : value
  }
  if (lower.startsWith("local:") || lower.startsWith("remote:")) return value
  const ghUrl = value.match(/^(?:https?:\/\/|ssh:\/\/git@|git@)github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i)
  if (ghUrl) return `github:${ghUrl[1].toLowerCase()}`
  const cleaned = value.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "")
  if (REPO_NAME_RE.test(cleaned)) return `github:${cleaned.toLowerCase()}`
  return value
}

export function normalizePinnedRepoSpec(raw) {
  const input = isObject(raw)
    ? String(raw.fullName || raw.repo || raw.repoUrl || raw.url || "").trim()
    : String(raw || "").trim()
  if (!input) return null

  let fullName = ""
  const ghUrl = input.match(/^(?:https?:\/\/|ssh:\/\/git@|git@)github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i)
  if (ghUrl) {
    fullName = ghUrl[1]
  } else {
    const stripped = input.replace(/^github:/i, "").replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "")
    if (REPO_NAME_RE.test(stripped)) fullName = stripped
  }
  if (!fullName) return null

  const repoKey = `github:${fullName.toLowerCase()}`
  const curatedMatch = CURATED_BY_KEY.get(repoKey)
  const [, name] = fullName.split("/")
  return {
    fullName: curatedMatch?.fullName || fullName,
    name: curatedMatch?.name || name,
    repoKey,
    repoUrl: `https://github.com/${curatedMatch?.fullName || fullName}.git`,
    htmlUrl: `https://github.com/${curatedMatch?.fullName || fullName}`,
    language: (isObject(raw) && raw.language) || curatedMatch?.language || "",
    license: (isObject(raw) && raw.license) || curatedMatch?.license || "",
    category: (isObject(raw) && raw.category) || curatedMatch?.category || "pinned",
    keyword: curatedMatch ? curatedMatch.keyword : "pinned",
    confidence: curatedMatch ? "high" : "user-specified",
    curated: Boolean(curatedMatch),
    pinned: true,
    description: (isObject(raw) && raw.description) || curatedMatch?.description || "",
  }
}

export function parseRepoListInput(raw) {
  if (!raw) return []
  const items = Array.isArray(raw)
    ? raw
    : String(raw).split(/[\r\n,]+/)
  const out = []
  const seen = new Set()
  for (const item of items) {
    const parsed = normalizePinnedRepoSpec(item)
    if (!parsed) {
      const text = isObject(item) ? JSON.stringify(item) : String(item || "").trim()
      if (!text) continue
      throw new Error(`Invalid repository specification "${text}"; expected owner/repo or GitHub URL`)
    }
    if (seen.has(parsed.repoKey)) continue
    seen.add(parsed.repoKey)
    out.push(parsed)
  }
  return out
}

export function loadReposFromFile(filePath) {
  const abs = resolve(String(filePath || "").trim())
  if (!abs || !existsSync(abs)) {
    throw new Error(`repos file not found: ${abs || filePath}`)
  }
  const text = readFileSync(abs, "utf8").trim()
  if (!text) return []
  if (text.startsWith("[") || text.startsWith("{")) {
    const parsed = JSON.parse(text)
    const list = Array.isArray(parsed)
      ? parsed
      : (isObject(parsed) && Array.isArray(parsed.repos) ? parsed.repos : null)
    if (!list) throw new Error(`repos file must be a JSON array or { repos: [...] }: ${abs}`)
    return parseRepoListInput(list)
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter(Boolean)
  return parseRepoListInput(lines)
}

export function emptyRepoDenylist() {
  return { version: 1, updatedAt: null, repos: {} }
}

export function loadRepoDenylist(filePath) {
  if (!filePath || !existsSync(filePath)) return emptyRepoDenylist()
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"))
    if (!isObject(parsed) || !isObject(parsed.repos)) return emptyRepoDenylist()
    const normalizedRepos = {}
    for (const [key, entry] of Object.entries(parsed.repos)) {
      if (!isObject(entry)) continue
      const normKey = normalizeRepoKeyString(entry.repoKey || key)
      if (!normKey) continue
      normalizedRepos[normKey] = { ...entry, repoKey: normKey }
    }
    return {
      version: 1,
      updatedAt: parsed.updatedAt || null,
      repos: normalizedRepos,
    }
  } catch {
    return emptyRepoDenylist()
  }
}

export function saveRepoDenylistAtomic(filePath, denylist) {
  const abs = resolve(filePath)
  mkdirSync(dirname(abs), { recursive: true })
  const tmp = `${abs}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(denylist, null, 2) + "\n", "utf8")
  renameSync(tmp, abs)
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function acquireDenylistLockSync(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true })
  const deadline = Date.now() + LOCK_WAIT_MS
  while (true) {
    try {
      const fd = openSync(lockPath, "wx")
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8")
      } finally {
        closeSync(fd)
      }
      return () => {
        try { unlinkSync(lockPath) } catch {}
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      try {
        const raw = JSON.parse(readFileSync(lockPath, "utf8"))
        const age = Date.now() - Number(raw?.createdAt || 0)
        const dead = raw?.pid && !processIsAlive(Number(raw.pid))
        if (dead || age > LOCK_STALE_MS) {
          try { rmSync(lockPath, { force: true }) } catch {}
          continue
        }
      } catch {
        try { rmSync(lockPath, { force: true }) } catch {}
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for repo denylist lock: ${lockPath}`)
      }
      const waitUntil = Date.now() + LOCK_POLL_MS
      while (Date.now() < waitUntil) {
        // Short spin wait to keep sync helper simple without spawning timers.
      }
    }
  }
}

export function updateRepoDenylist(filePath, mutate) {
  if (!filePath) return null
  const abs = resolve(filePath)
  const lockPath = `${abs}.lock`
  const release = acquireDenylistLockSync(lockPath)
  try {
    const denylist = loadRepoDenylist(abs)
    const result = mutate(denylist)
    denylist.updatedAt = new Date().toISOString()
    saveRepoDenylistAtomic(abs, denylist)
    return result
  } finally {
    release()
  }
}

export function getDeniedRepoEntry(denylist, repoKeyOrSpec) {
  if (!denylist || !isObject(denylist.repos)) return null
  const key = normalizeRepoKeyString(repoKeyOrSpec)
  if (!key) return null
  return denylist.repos[key] || null
}

export function isRepoDenied(denylist, repoKeyOrSpec) {
  return Boolean(getDeniedRepoEntry(denylist, repoKeyOrSpec))
}

export function recordDeniedRepo(filePath, {
  repoKey = "",
  fullName = "",
  repoUrl = "",
  category = "manual",
  reason = "",
  source = "manual",
  taskId = "",
  accountId = "",
  now = Date.now,
} = {}) {
  const parsedSpec = normalizePinnedRepoSpec(fullName || repoUrl || repoKey)
  const key = normalizeRepoKeyString(repoKey || parsedSpec?.repoKey || fullName || repoUrl)
  if (!key) throw new Error("Cannot add repository to denylist without repoKey, fullName, or repoUrl")
  const stamp = new Date(now()).toISOString()
  const cleanReason = String(reason || category || "denied").trim().slice(0, 300)
  return updateRepoDenylist(filePath, (list) => {
    const existing = isObject(list.repos[key]) ? list.repos[key] : null
    const entry = {
      repoKey: key,
      fullName: parsedSpec?.fullName || existing?.fullName || String(fullName || "").trim() || null,
      repoUrl: parsedSpec?.repoUrl || existing?.repoUrl || String(repoUrl || "").trim() || null,
      category: String(category || existing?.category || "manual").trim() || "manual",
      reason: cleanReason,
      source: String(source || existing?.source || "manual").trim() || "manual",
      taskId: String(taskId || existing?.taskId || "").trim() || null,
      accountId: String(accountId || existing?.accountId || "").trim() || null,
      deniedAt: existing?.deniedAt || stamp,
      updatedAt: stamp,
      hits: (Number(existing?.hits) || 0) + 1,
    }
    list.repos[key] = entry
    return entry
  })
}

export function removeDeniedRepo(filePath, repoKeyOrSpec) {
  const key = normalizeRepoKeyString(repoKeyOrSpec)
  if (!key) return { removed: false, repoKey: "" }
  return updateRepoDenylist(filePath, (list) => {
    if (!Object.prototype.hasOwnProperty.call(list.repos, key)) {
      return { removed: false, repoKey: key }
    }
    const previous = list.repos[key]
    delete list.repos[key]
    return { removed: true, repoKey: key, previous }
  })
}

export function clearRepoDenylist(filePath) {
  return updateRepoDenylist(filePath, (list) => {
    const count = Object.keys(list.repos || {}).length
    list.repos = {}
    return { cleared: count }
  })
}

export function summarizeRepoDenylist(denylist, filePath = "") {
  const entries = Object.values(denylist?.repos || {}).filter(isObject)
  const byCategory = {}
  for (const entry of entries) {
    const cat = String(entry.category || "manual")
    byCategory[cat] = (byCategory[cat] || 0) + 1
  }
  return {
    file: filePath || null,
    total: entries.length,
    byCategory,
    updatedAt: denylist?.updatedAt || null,
  }
}

// Account-level auth/rate-limit errors must NEVER be misclassified as repository authorization denial.
const ACCOUNT_AUTH_NOISE_RE = /\b(?:authentication_error|auth_token|invalid_api_key|api[_ -]?key|pausedKeys|account_paused|account_suspension|cloudflare)\b|sign in|login expired|token expired|账号.*(?:暂停|封禁|过期|未登录)|密钥分组|请刷新模型列表/i

const SAFETY_POLICY_DENY_RE = /session_blocked_by_cyber_policy|audit_blocked|AuditFailed|cyber_policy|safety_policy|content_policy|safety policy|本次请求未通过模型安全审核|模型安全审核[^。\n]{0,12}退回|请求存在安全风险|该会话已被安全策略屏蔽|当前会话.{0,12}(?:安全策略|安全政策).{0,12}(?:屏蔽|拦截|拒绝)|安全策略.{0,12}(?:屏蔽|拦截|拒绝)|暂时无法回答此问题|请改一下提示词再发/i

const LICENSE_DENY_RE = /restricted copyleft license|missing license authorization|unclear license authorization|proprietary license|unlicensed repository|license compliance (?:failed|violation|denied|rejected)|disallowed license|forbidden license/i

const REPO_AUTHORIZATION_DENY_RE = /repo(?:sitory)?[_ -]?authorization[_ -]?(?:denied|failed|rejected|required|missing)|unauthorized[_ -]?repo(?:sitory)?|unapproved[_ -]?repo(?:sitory)?|not authorized (?:for|to (?:use|process|access)) (?:this )?(?:repo|repository|project|codebase)|(?:仓库|项目|开源(?:项目|仓库)?).{0,16}(?:未通过|缺少|没有|未经).{0,8}授权|(?:授权|合规).{0,10}(?:未通过|拒绝|失败|不合规).{0,16}(?:仓库|项目|开源)|(?:未通过|拒绝).{0,8}(?:开源|仓库|项目)?授权(?:审核|校验|检查)?|不允许处理该(?:仓库|项目)|版权(?:受限|未授权|合规)/i

const STRUCTURED_SAFETY_CODES = new Set([
  "audit_blocked",
  "safety_policy",
  "cyber_policy",
  "session_blocked_by_cyber_policy",
  "content_policy",
])

const STRUCTURED_AUTH_CODES = new Set([
  "repo_authorization_denied",
  "repository_unauthorized",
  "authorization_denied",
  "unapproved_repository",
])

const STRUCTURED_LICENSE_CODES = new Set([
  "license_violation",
  "restricted_license",
  "missing_license_authorization",
  "unclear_license_authorization",
])

export function classifyRepoDenyReason(text, extra = {}) {
  const code = String(extra?.reasonCode || extra?.code || "").trim().toLowerCase()
  const message = String(text || "").trim()

  if (code) {
    if (STRUCTURED_SAFETY_CODES.has(code)) {
      return {
        category: "safety_policy",
        reason: message || `blocked by safety policy (${code})`,
        matched: code,
      }
    }
    if (STRUCTURED_LICENSE_CODES.has(code)) {
      return {
        category: "license",
        reason: message || `blocked by license authorization (${code})`,
        matched: code,
      }
    }
    if (STRUCTURED_AUTH_CODES.has(code)) {
      return {
        category: "authorization",
        reason: message || `blocked by repository authorization (${code})`,
        matched: code,
      }
    }
  }

  if (!message) return null

  const safetyMatch = message.match(SAFETY_POLICY_DENY_RE)
  if (safetyMatch) {
    return {
      category: "safety_policy",
      reason: message.slice(0, 300),
      matched: safetyMatch[0],
    }
  }

  const licenseMatch = message.match(LICENSE_DENY_RE)
  if (licenseMatch) {
    return {
      category: "license",
      reason: message.slice(0, 300),
      matched: licenseMatch[0],
    }
  }

  if (!ACCOUNT_AUTH_NOISE_RE.test(message)) {
    const authMatch = message.match(REPO_AUTHORIZATION_DENY_RE)
    if (authMatch) {
      return {
        category: "authorization",
        reason: message.slice(0, 300),
        matched: authMatch[0],
      }
    }
  }

  return null
}

export function resolveCuratedPoolCandidates({
  repos = [],
  includeCurated = null,
  language = "",
  exclude = [],
  denylist = null,
  catalog = null,
} = {}) {
  const pinnedList = parseRepoListInput(repos)
  const shouldIncludeCurated = includeCurated === null || includeCurated === undefined
    ? pinnedList.length === 0
    : Boolean(includeCurated)

  const combined = []
  const seen = new Set()
  for (const item of pinnedList) {
    if (seen.has(item.repoKey)) continue
    seen.add(item.repoKey)
    combined.push(item)
  }
  if (shouldIncludeCurated) {
    for (const item of CURATED_OPEN_SOURCE_REPOS) {
      if (seen.has(item.repoKey)) continue
      seen.add(item.repoKey)
      combined.push({ ...item })
    }
  }

  const langFilter = String(language || "").trim().toLowerCase()
  const excludeList = (Array.isArray(exclude) ? exclude : String(exclude || "").split(","))
    .map((item) => String(item || "").trim().toLowerCase())
    .filter(Boolean)

  const eligible = []
  const skipped = []
  for (const repo of combined) {
    const denied = getDeniedRepoEntry(denylist, repo.repoKey)
    if (denied) {
      skipped.push({
        fullName: repo.fullName,
        repoKey: repo.repoKey,
        reason: `repository denied (${denied.category}): ${denied.reason}`,
        denied: true,
      })
      continue
    }
    const remoteCatalogKey = `remote:github.com/${repo.fullName.toLowerCase()}`
    const catalogEntry = catalog?.repos?.[remoteCatalogKey] || catalog?.repos?.[repo.repoKey]
    if (catalogEntry?.status === "rejected") {
      skipped.push({
        fullName: repo.fullName,
        repoKey: repo.repoKey,
        reason: `catalog rejected: ${catalogEntry.rejectReason || "rejected"}`,
      })
      continue
    }
    if (langFilter && repo.language && String(repo.language).toLowerCase() !== langFilter) {
      continue
    }
    const haystack = `${repo.fullName} ${repo.name} ${repo.description || ""}`.toLowerCase()
    if (excludeList.some((needle) => haystack.includes(needle))) {
      continue
    }
    eligible.push(repo)
  }

  return {
    candidates: eligible,
    skipped,
    pinnedCount: pinnedList.length,
    includeCurated: shouldIncludeCurated,
  }
}
