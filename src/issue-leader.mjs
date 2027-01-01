import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { isMeaningfulUser, isPirtenModelRef } from "./agent-sessions.mjs"
import {
  deepSanitizeEnv,
  prepareIsolatedCodexHome,
  readGatewayApiKeyFile,
  resolveGatewayPort,
  validateIsolationWorkspace,
} from "./container-sandbox.mjs"
import {
  buildIssueBranchName,
  createGithubClient,
  DEFAULT_MAX_ACTIVE_PRS_PER_REPO,
  ISSUE_INSTRUCTIONS,
  issueKey,
  parseRepoFullName,
  submitIssuePr,
  updateIssueLedger,
  validatePrDiff,
} from "./issue-farming.mjs"
import {
  buildRepoProfile,
  cleanupIssueWorktree,
  DEFAULT_TRACKER_CONCURRENCY,
  DEFAULT_TRACKER_MAX_PAGES,
  defaultCheckBinary,
  ensureIssueWorktree,
  ensureRepoMirror,
  loadRepoProfile,
  loadTrackerState,
  parseIssueTriageMarker,
  saveRepoProfile,
  saveTrackerState,
  syncRepoIssueQueue,
  TRACKER_STATE_VERSION,
  TRACKER_SUMMARY_FILE,
  writeTrackerSummary,
} from "./issue-tracker.mjs"
import { DEFAULT_OPTIONS, DEFAULT_QUALITY_REPAIR_PROMPTS } from "./options.mjs"
import { classifyRepoDenyReason, getDeniedRepoEntry, loadRepoDenylist, recordDeniedRepo } from "./repo-policy.mjs"
import { resolvePirtenApiKeyBinding, standaloneCodexModel, startPirtenRuntimeServer } from "./runtime.mjs"

export const LEADER_SESSION_VERSION = 1
const VERIFY_RUNNER_SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), "verify-runner.cjs")
export const DEFAULT_S_TIER_MIN_USER_TURNS = 2
export const DEFAULT_S_TIER_MIN_ASSISTANTS = 15
export const DEFAULT_S_TIER_MAX_ASSISTANTS = 100
export const DEFAULT_S_TIER_MIN_FILES = 2
export const DEFAULT_S_TIER_COMPLEX_MIN_SOURCE_FILES = 2
export const DEFAULT_S_TIER_COMPLEX_MIN_TEST_FILES = 1
export const DEFAULT_S_TIER_COMPLEX_MIN_FILES = 3
export const DEFAULT_PROMPT_SIMILARITY_LIMIT = 0.72
export const MAX_LEADER_USER_TURNS = 2
export const MIN_LEADER_PROMPT_CHARS = 24
export const DEFAULT_WORKER_STALL_WARN_MS = 5 * 60 * 1000
export const WORKER_EXECUTION_CONTRACT_VERSION = 1
const WORKER_CONTRACT_MARKER = `[Worker execution contract v${WORKER_EXECUTION_CONTRACT_VERSION}`
const ENVIRONMENT_PREFLIGHT_VERSION = 1

const SKIP_WALK_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", "target", ".next", ".nuxt",
  ".venv", "venv", "__pycache__", "vendor", ".cache", ".turbo", "coverage",
])

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec|e2e)\/|(?:^|\/)[^/]+(?:\.test|\.spec|_test)\.[A-Za-z0-9]+$/i
const DOC_OR_CONFIG_RE = /\.(?:md|txt|rst|json|ya?ml|toml|ini|lock|sum)$/i

const BOILERPLATE_PREFIXES = [
  ISSUE_INSTRUCTIONS.slice(0, 32),
  "首轮只读审查",
  "首轮沿公开入口、核心实现和调用方核对源码契约",
  "首轮用不超过",
  "失败回归测试已确认复现 Issue",
  "请基于刚才的结论，用不超过 200 字中文",
  "请基于刚才的改动或结论，用不超过 200 字中文",
  "请基于当前上下文，用不超过 200 字中文",
  "请基于刚才的分析，用不超过 200 字中文",
  "请基于当前进展，用不超过 200 字中文",
  "请基于刚才的排查结果，用不超过 200 字中文",
  ...DEFAULT_QUALITY_REPAIR_PROMPTS.map((p) => p.slice(0, 24)),
]

const MECHANICAL_FILLER_RE = /^(?:请?(?:继续|再?检查一下(?:边界)?|再看看|还有什么风险|有没有遗漏|帮我再核对一下|完善一下|优化一下|跑一下测试|修一下报错)[。！!?.？\s]*)$/i
const VALID_TRIAGE_STATUSES = new Set(["already_fixed", "not_reproducible", "needs_info"])
const FORBIDDEN_DEPENDENCY_DIRECTIVE_RE = /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci|add)\b|\bpip(?:3)?\s+install\b|\buv\s+(?:pip\s+install|add)\b|\bpoetry\s+add\b|\bgo\s+get\b|\bcargo\s+add\b|\bdotnet\s+add\s+package\b|\bgem\s+install\b|(?:安装|装|升级|更新|拉取|下载)(?:一下)?(?:项目|仓库|缺失|缺少|必要|相关|所有)?的?依赖|(?:install|upgrade)\s+(?:missing\s+)?(?:dependencies|deps|packages)\b/gi
const FORBIDDEN_CONFIG_DIRECTIVE_RE = /(?:修改|改动|更新|编辑|重写|删除|移除|生成|写入|改|edit|modify|update|change|rewrite|delete|remove|write)\s*(?:掉)?\s*(?:lockfile|锁文件|package(?:-lock)?\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|Cargo\.(?:toml|lock)|go\.(?:mod|sum|work)|jest\.config[^\s，。；;]*|vitest\.config[^\s，。；;]*|测试配置|测试脚本|测试框架|test\s*runner|测试运行器)/gi
const FORBIDDEN_TEST_WEAKENING_RE = /(?:跳过|禁用|删除|删掉|弱化|忽略|注释掉|disable|skip|remove|delete|weaken|comment\s+out)\s*(?:掉)?\s*(?:失败的|既有|现有|原有)?\s*(?:测试|用例|断言|test|tests|assertion|assertions)|(?:添加|加上|使用|改成|改为|设为|标记为)\s*(?:\.skip|\.only|it\.skip|test\.skip|pytest\.mark\.skip)/gi
const NEGATED_INSTRUCTION_RE = /(?:不要|禁止|不得|勿|无需|无须|(?<![特分区域类个])别|避免|不能|不许|严禁|do\s+not|don't|never|must\s+not|avoid|without)/i

function isObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function findUnnegatedDirective(text, pattern) {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`
  const matcher = new RegExp(pattern.source, flags)
  let match
  while ((match = matcher.exec(text)) !== null) {
    const prefix = text.slice(Math.max(0, match.index - 48), match.index)
    const lastBreak = Math.max(
      ...["。", "；", ";", "\n", "!", "！", "?", "？", ".", ",", "，"].map((char) => prefix.lastIndexOf(char)),
    )
    const clausePrefix = lastBreak >= 0 ? prefix.slice(lastBreak + 1) : prefix
    if (!NEGATED_INSTRUCTION_RE.test(clausePrefix)) return match[0]
    if (match[0].length === 0) matcher.lastIndex++
  }
  return ""
}

export function detectForbiddenWorkerInstruction(prompt = "") {
  const text = String(prompt || "")
  if (!text.trim()) return ""
  return findUnnegatedDirective(text, FORBIDDEN_DEPENDENCY_DIRECTIVE_RE)
    || findUnnegatedDirective(text, FORBIDDEN_CONFIG_DIRECTIVE_RE)
    || findUnnegatedDirective(text, FORBIDDEN_TEST_WEAKENING_RE)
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

export function buildWorkerExecutionContract({ verifyCommand = "", turnIndex = 1 } = {}) {
  const cleanVerify = String(verifyCommand || "").replace(/\s+/g, " ").trim().slice(0, 240)
  const verifyLine = cleanVerify
    ? `最后运行任务提供的验证入口 \`${cleanVerify}\` 确认；不得用更弱的过滤命令替代。`
    : "最后运行任务指定的仓库既有验证命令确认。"
  return [
    `${WORKER_CONTRACT_MARKER} — hard constraints]`,
    "- 使用预检通过的现有工具链与依赖；禁止运行依赖安装/升级命令（npm/pnpm/yarn/bun install|ci|add、pip install、go get、cargo add 等），禁止改动 lockfile、包清单、构建/测试/CI 配置或测试 runner/脚本。",
    "- 仅在任务范围内做最小必要源码与回归测试修改；不得无关重构或格式化；不得删除、跳过、禁用或弱化既有测试与断言（禁止 .skip/.only、删断言、降低覆盖、改写既有失败用例绕过）。",
    "- 按真实闭环推进：先让新增/现有回归断言真实失败，再修改源码使其通过并重跑；不得用缺依赖、命令不存在、配置/解析错误等环境失败充当红灯；同一失败命令不要无修改反复试探。",
    `- ${verifyLine} 验收通过或目标达成后立即停止，不追加无关轮次或扩展题目。`,
    ...(Number(turnIndex) > 1
      ? ["- 本轮只处理上一条反馈指出的 1 个具体缺口；基于当前 diff/报错修改，禁止借机扩展范围或重写无关测试。"]
      : []),
  ].join("\n")
}

export function applyWorkerExecutionContract(prompt, options = {}) {
  const raw = String(prompt || "").trim()
  if (!raw) return raw
  if (raw.includes(WORKER_CONTRACT_MARKER)) return raw
  return `${raw}\n\n${buildWorkerExecutionContract(options)}`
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

function runDirForIssue(campaignDir, issueNumber) {
  return join(resolve(campaignDir), "runs", `issue-${issueNumber}`)
}

function briefPathForIssue(campaignDir, issueNumber) {
  return join(runDirForIssue(campaignDir, issueNumber), "brief.json")
}

function leaderSessionPathForIssue(campaignDir, issueNumber) {
  return join(runDirForIssue(campaignDir, issueNumber), "leader-session.json")
}

function environmentFileForIssue(campaignDir, issueNumber) {
  return join(runDirForIssue(campaignDir, issueNumber), "environment.json")
}

function environmentDocPath(campaignDir) {
  return join(resolve(campaignDir), "ENVIRONMENT.md")
}

function fileSha256(filePath) {
  try {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex")
  } catch {
    return ""
  }
}

function markdownCell(value) {
  return String(value ?? "-").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim() || "-"
}

function suggestWorkspaceSetupCommand(worktreePath, workspaceRelPath = ".") {
  const rel = String(workspaceRelPath || ".").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
  const dir = !rel || rel === "." ? worktreePath : join(worktreePath, rel)
  const has = (name) => existsSync(join(dir, name))
  if (has("package.json")) {
    if (has("pnpm-lock.yaml")) return "pnpm install --frozen-lockfile"
    if (has("yarn.lock")) return "yarn install --frozen-lockfile"
    if (has("package-lock.json")) return "npm ci"
    return "npm install"
  }
  if (has("go.mod")) return "go mod download"
  if (has("Cargo.toml")) return "cargo fetch"
  if (has("uv.lock")) return "uv sync"
  if (has("requirements.txt")) return "pip install -r requirements.txt"
  if (has("pyproject.toml")) return "pip install -e ."
  return ""
}

function summarizeEnvironmentPreflight(record) {
  if (!record) return null
  return {
    ok: Boolean(record.ok),
    issueNumber: record.issueNumber ?? null,
    verifyCmd: record.verifyCmd || null,
    verifyScript: record.verifyScript || null,
    baseCommit: record.baseCommit || "",
    verifyRunnerSha256: record.verifyRunnerSha256 || "",
    setupSuggestion: record.setupSuggestion || null,
    runtime: record.runtime || null,
    checkedAt: record.checkedAt || null,
    outputExcerpt: record.ok ? "" : String(record.outputExcerpt || "").slice(-800),
  }
}

function writeCampaignEnvironmentDoc(campaignDir) {
  const absCampaign = resolve(campaignDir)
  const runsDir = join(absCampaign, "runs")
  const records = []
  if (existsSync(runsDir)) {
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      const match = entry.isDirectory() && /^issue-(\d+)$/.exec(entry.name)
      if (!match) continue
      const record = readJsonIfExists(environmentFileForIssue(absCampaign, Number(match[1])))
      if (record) records.push({ ...record, issueNumber: Number(record.issueNumber || match[1]) })
    }
  }
  records.sort((left, right) => left.issueNumber - right.issueNumber)
  const lines = [
    "# ENVIRONMENT.md",
    "",
    "> 由 `track send` 的派发前环境预检自动生成；Worker 只使用这里记录的已预检环境与验证入口。",
    "",
    "| Issue | Ready | Verify | Base | Node | Checked at | Setup hint |",
    "|---|---|---|---|---|---|---|",
  ]
  for (const record of records) {
    lines.push(
      `| #${record.issueNumber} | ${record.ok ? "✅" : "❌"}`
      + ` | ${markdownCell(record.verifyScript || record.verifyCmd || "-")}`
      + ` | ${markdownCell(String(record.baseCommit || "").slice(0, 10) || "-")}`
      + ` | ${markdownCell(record.runtime?.node || "-")}`
      + ` | ${markdownCell(record.checkedAt || "-")}`
      + ` | ${markdownCell(record.setupSuggestion || "-")} |`,
    )
  }
  if (!records.length) lines.push("| - | - | - | - | - | - | - |")
  const filePath = environmentDocPath(absCampaign)
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, lines.join("\n") + "\n", "utf8")
  renameSync(tmp, filePath)
  return filePath
}

export async function ensureIssueEnvironmentPreflight({
  campaignDir,
  brief,
  runShell = defaultRunShell,
  gitExec = defaultGitExec,
  gitBin = "git",
  env = process.env,
  now = Date.now,
} = {}) {
  const absCampaign = resolve(String(campaignDir || ""))
  const issueNumber = Number(brief?.issue?.number ?? brief?.issueNumber)
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    throw new Error("Worker environment preflight requires a valid issue number")
  }
  const worktreePath = String(brief?.worktreePath || "").trim()
  if (!worktreePath || !existsSync(worktreePath)) {
    throw new Error(`Worker environment preflight blocked issue #${issueNumber} (worktree_missing): ${worktreePath || "(empty)"}`)
  }
  const verifyCmd = String(brief?.verifyCmd || "").trim()
  if (!verifyCmd) {
    throw new Error(
      `Worker environment preflight blocked issue #${issueNumber} (worker_verify_command_missing): configure a runnable verifyCmd before dispatching a Worker.`,
    )
  }
  const runnerPath = join(absCampaign, "run-verify.cjs")
  writeFileSync(runnerPath, readFileSync(VERIFY_RUNNER_SOURCE))
  const verifyRunnerSha256 = fileSha256(runnerPath)
  const verifyScript = String(brief?.verifyScript || "").trim() || "node ../../run-verify.cjs"
  const preflightFile = environmentFileForIssue(absCampaign, issueNumber)
  const cached = readJsonIfExists(preflightFile)
  const runtime = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    abi: process.versions.modules || "",
  }
  if (
    cached?.ok === true
    && cached.issueNumber === issueNumber
    && cached.worktreePath === worktreePath
    && cached.baseCommit === String(brief?.baseCommit || "")
    && cached.verifyCmd === verifyCmd
    && cached.verifyScript === verifyScript
    && cached.verifyRunnerSha256 === verifyRunnerSha256
    && cached.runtime?.node === runtime.node
    && cached.runtime?.platform === runtime.platform
    && cached.runtime?.arch === runtime.arch
    && cached.runtime?.abi === runtime.abi
  ) {
    return cached
  }

  let submoduleError = ""
  if (existsSync(join(worktreePath, ".gitmodules"))) {
    try {
      gitExec(worktreePath, ["submodule", "update", "--init", "--recursive"], {
        gitBin,
        env,
        timeoutMs: 10 * 60 * 1000,
      })
    } catch (error) {
      submoduleError = String(error?.message || error)
    }
  }

  let res
  if (submoduleError) {
    res = { status: 1, stdout: "", stderr: `git submodule update failed: ${submoduleError}`, timedOut: false }
  } else {
    try {
      res = await runShell(verifyScript, { cwd: worktreePath, env, timeoutMs: 10 * 60 * 1000 })
    } catch (error) {
      res = { status: 1, stdout: "", stderr: String(error?.message || error), timedOut: false }
    }
  }
  const exitCode = Number.isInteger(res?.status) ? res.status : (Number.isInteger(res?.exitCode) ? res.exitCode : 1)
  const timedOut = Boolean(res?.timedOut)
  const ok = exitCode === 0 && !timedOut && !submoduleError
  const record = {
    version: ENVIRONMENT_PREFLIGHT_VERSION,
    ok,
    issueNumber,
    fullName: brief?.fullName || "",
    worktreePath,
    workspace: brief?.workspace?.relPath || ".",
    baseCommit: String(brief?.baseCommit || ""),
    verifyCmd,
    verifyScript,
    verifyRunnerSha256,
    exitCode,
    timedOut,
    setupSuggestion: suggestWorkspaceSetupCommand(worktreePath, brief?.workspace?.relPath || ".") || null,
    runtime,
    checkedAt: new Date(now()).toISOString(),
    outputExcerpt: compactVerifyOutput(res?.stdout, res?.stderr, 1600),
  }
  writeJsonAtomic(preflightFile, record)
  writeCampaignEnvironmentDoc(absCampaign)
  const latestBrief = readJsonIfExists(briefPathForIssue(absCampaign, issueNumber))
  if (latestBrief) {
    writeJsonAtomic(briefPathForIssue(absCampaign, issueNumber), {
      ...latestBrief,
      environmentFile: preflightFile,
      environment: summarizeEnvironmentPreflight(record),
    })
  }
  if (!ok) {
    const setupHint = record.setupSuggestion ? ` Suggested setup: ${record.setupSuggestion}.` : ""
    const timeoutHint = timedOut ? " (timed out)" : ""
    throw new Error(
      `Worker environment preflight blocked issue #${issueNumber} (worker_environment_not_ready):`
      + ` baseline \`${verifyScript}\` exited ${exitCode}${timeoutHint}.${setupHint}`
      + ` ${record.outputExcerpt || "No output captured."}`,
    )
  }
  return record
}

// ---------------------------------------------------------------------------
// 1. Prompt Quality & Anti-Homogenization Guardrails
// ---------------------------------------------------------------------------

export function normalizePromptForSimilarity(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/#\d+\b/g, " ")
    .replace(/\b[0-9a-f]{7,40}\b/g, " ")
    .replace(/`[^`\n]{1,120}`/g, " ")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}

export function promptHash(text) {
  return createHash("sha256").update(normalizePromptForSimilarity(text)).digest("hex")
}

function buildShingles(text) {
  const norm = normalizePromptForSimilarity(text)
  const shingles = new Set()
  if (!norm) return shingles
  // Latin/numeric word bigrams + unigrams
  const words = norm.split(" ").filter((w) => w.length >= 2)
  for (let i = 0; i < words.length; i++) {
    shingles.add(`w:${words[i]}`)
    if (i + 1 < words.length) shingles.add(`wb:${words[i]}_${words[i + 1]}`)
  }
  // CJK character 3-grams (captures Chinese phrasing similarity even when file/issue names change)
  const cjk = norm.replace(/[^\p{Script=Han}]/gu, "")
  for (let i = 0; i + 3 <= cjk.length; i++) {
    shingles.add(`c3:${cjk.slice(i, i + 3)}`)
  }
  if (cjk.length > 0 && cjk.length < 3) shingles.add(`c:${cjk}`)
  return shingles
}

export function promptSimilarity(a, b) {
  const sa = buildShingles(a)
  const sb = buildShingles(b)
  if (!sa.size || !sb.size) return 0
  let intersection = 0
  for (const token of sa) {
    if (sb.has(token)) intersection++
  }
  const union = sa.size + sb.size - intersection
  return union > 0 ? intersection / union : 0
}

export function validateLeaderPrompt(prompt, {
  turnIndex = 1,
  issueNumber = null,
  priorPrompts = [],
  sameSessionPrompts = [],
  allowSimilar = false,
  similarityThreshold = DEFAULT_PROMPT_SIMILARITY_LIMIT,
} = {}) {
  const raw = String(prompt ?? "").trim()
  if (!raw) {
    return { ok: false, violation: "empty_prompt", reason: "Prompt must not be empty" }
  }
  if (!isMeaningfulUser(raw) || MECHANICAL_FILLER_RE.test(raw)) {
    return {
      ok: false,
      violation: "trivial_or_filler_prompt",
      reason: "Prompt looks like trivial/mechanical filler; provide concrete codebase-grounded engineering direction or review feedback",
    }
  }
  if (raw.length < MIN_LEADER_PROMPT_CHARS) {
    return {
      ok: false,
      violation: "prompt_too_short",
      reason: `Prompt is too short (${raw.length} chars < ${MIN_LEADER_PROMPT_CHARS}); include concrete context, file/symbol hints, or review questions`,
    }
  }
  for (const prefix of BOILERPLATE_PREFIXES) {
    if (prefix && raw.startsWith(prefix)) {
      return {
        ok: false,
        violation: "boilerplate_template",
        reason: "Prompt starts with a static template prefix; write a natural, repo- and issue-specific engineering instruction instead",
      }
    }
  }
  const forbiddenInstruction = detectForbiddenWorkerInstruction(raw)
  if (forbiddenInstruction) {
    return {
      ok: false,
      violation: "forbidden_worker_instruction",
      reason: `Prompt asks the Worker to perform a forbidden action (${forbiddenInstruction}); do not require dependency installation, lockfile/package/test-config/test-runner changes, or skipping/weakening tests. Fix the environment before dispatch and let the Worker make minimal scoped source+test changes.`,
    }
  }

  const hash = promptHash(raw)
  for (const prev of Array.isArray(sameSessionPrompts) ? sameSessionPrompts : []) {
    const prevText = typeof prev === "string" ? prev : String(prev?.text || "")
    if (!prevText) continue
    if (promptHash(prevText) === hash || promptSimilarity(raw, prevText) >= 0.85) {
      return {
        ok: false,
        violation: "duplicate_in_session",
        reason: "Prompt repeats an earlier turn in the same Worker session; base each reply on new diff/test findings",
      }
    }
  }

  let maxSimilarity = 0
  let similarIssue = null
  for (const item of Array.isArray(priorPrompts) ? priorPrompts : []) {
    const prevIssue = item?.issueNumber ?? null
    if (issueNumber !== null && prevIssue !== null && Number(prevIssue) === Number(issueNumber)) continue
    const prevText = typeof item === "string" ? item : String(item?.text || "")
    if (!prevText) continue
    const sim = promptHash(prevText) === hash ? 1 : promptSimilarity(raw, prevText)
    if (sim > maxSimilarity) {
      maxSimilarity = sim
      similarIssue = prevIssue
    }
  }

  const warnings = []
  if (maxSimilarity >= similarityThreshold) {
    if (!allowSimilar) {
      return {
        ok: false,
        violation: "homogenized_prompt",
        hash,
        maxSimilarity: Number(maxSimilarity.toFixed(3)),
        similarIssue,
        reason: `Prompt is too similar (${Math.round(maxSimilarity * 100)}% >= ${Math.round(similarityThreshold * 100)}%) to previous issue #${similarIssue ?? "?"} (turn ${turnIndex}); rephrase around this issue's specific files, root cause, and verification angle to avoid task homogenization`,
      }
    }
    warnings.push(`high_similarity_${Math.round(maxSimilarity * 100)}pct_to_issue_${similarIssue ?? "?"}`)
  }

  return {
    ok: true,
    hash,
    length: raw.length,
    maxSimilarity: Number(maxSimilarity.toFixed(3)),
    similarIssue,
    warnings,
  }
}

const REPLY_EVIDENCE_STOPWORDS = new Set([
  "actual", "array", "assert", "async", "await", "boolean", "break", "case", "catch", "class",
  "console", "const", "continue", "default", "describe", "else", "equal", "error", "expect",
  "expected", "export", "false", "from", "function", "import", "instanceof", "module", "null",
  "number", "object", "process", "promise", "received", "require", "result", "return", "should",
  "source", "strict", "string", "test", "tests", "this", "throw", "true", "typeof",
  "undefined", "value", "values", "while", "with",
])

function normalizeEvidencePath(value) {
  return String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .toLowerCase()
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function promptMentionsIdentifier(prompt, identifier) {
  const token = String(identifier || "").trim()
  if (!token) return false
  return new RegExp(`(^|[^a-z0-9_$])${escapeRegExp(token)}(?![a-z0-9_$])`, "i").test(prompt)
}

function collectDiffEvidenceTokens(diffExcerpt) {
  const tokens = new Set()
  for (const line of String(diffExcerpt || "").split(/\r?\n/)) {
    if (!/^[+-]/.test(line) || /^(?:\+\+\+|---)/.test(line)) continue
    for (const match of line.matchAll(/[A-Za-z_$][A-Za-z0-9_$]{3,}/g)) {
      const token = match[0]
      if (token.length < 4 || REPLY_EVIDENCE_STOPWORDS.has(token.toLowerCase())) continue
      tokens.add(token)
    }
  }
  return [...tokens].slice(0, 200)
}

function collectVerifyEvidenceTokens(verifyResult) {
  if (!verifyResult || verifyResult.passed !== false) return []
  const output = String(verifyResult.outputExcerpt || "")
  const tokens = new Set()
  for (const match of output.matchAll(/(?:[A-Za-z]:)?[A-Za-z0-9_./\\-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|php|cs|cpp|cc|c|h|hpp|json|ya?ml)(?::\d+(?::\d+)?)?/g)) {
    const rawPath = normalizeEvidencePath(match[0]).replace(/:\d+(?::\d+)?$/, "")
    if (rawPath.length >= 5) {
      tokens.add(rawPath)
      const base = rawPath.split("/").pop()
      if (base && base.length >= 5) tokens.add(base)
    }
  }
  for (const line of output.split(/\r?\n/)) {
    if (!/(?:error|fail|expected|received|assert|not\s+ok|exception|timeout|✗|×)/i.test(line)) continue
    for (const match of line.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{4,}\b/g)) {
      const token = match[0]
      if (!REPLY_EVIDENCE_STOPWORDS.has(token.toLowerCase())) tokens.add(token)
    }
    const colonIndex = line.indexOf(":")
    if (colonIndex >= 0) {
      const detail = line.slice(colonIndex + 1).trim().toLowerCase().replace(/\s+/g, " ")
      if (detail.length >= 12 && detail.length <= 180) tokens.add(detail)
    }
    const collapsed = line.trim().toLowerCase().replace(/\s+/g, " ")
    if (collapsed.length >= 16 && collapsed.length <= 180) tokens.add(collapsed)
  }
  return [...tokens].slice(0, 120)
}

export function validateReplyEvidence(prompt, {
  changedFiles = [],
  diffExcerpt = "",
  verifyResult = null,
} = {}) {
  const raw = String(prompt || "")
  const promptLower = raw.toLowerCase().replace(/\\/g, "/")
  const promptCollapsed = promptLower.replace(/\s+/g, " ")
  const normalizedPaths = [...new Set(
    (Array.isArray(changedFiles) ? changedFiles : []).map(normalizeEvidencePath).filter(Boolean),
  )]
  const baseCounts = new Map()
  for (const file of normalizedPaths) {
    const base = file.split("/").pop()
    if (base) baseCounts.set(base, (baseCounts.get(base) || 0) + 1)
  }
  const matchedFiles = normalizedPaths.filter((file) => {
    if (promptLower.includes(file)) return true
    const base = file.split("/").pop() || ""
    return base.length >= 5 && baseCounts.get(base) === 1 && promptLower.includes(base)
  })
  const matchedDiffSymbols = collectDiffEvidenceTokens(diffExcerpt)
    .filter((token) => promptMentionsIdentifier(raw, token))
  const matchedVerifyTokens = collectVerifyEvidenceTokens(verifyResult)
    .filter((token) => {
      const needle = token.toLowerCase()
      return promptLower.includes(needle) || promptCollapsed.includes(needle.replace(/\s+/g, " "))
    })
  if (matchedFiles.length || matchedDiffSymbols.length || matchedVerifyTokens.length) {
    return {
      ok: true,
      matched: {
        files: matchedFiles.slice(0, 8),
        diffSymbols: [...new Set(matchedDiffSymbols)].slice(0, 8),
        verifyTokens: matchedVerifyTokens.slice(0, 8),
      },
    }
  }
  return {
    ok: false,
    violation: "reply_evidence_required",
    reason: "Reply must cite a changed file or symbol from the current diff, or a concrete failing-test location/error from verify.out; generic follow-ups are blocked",
    matched: { files: [], diffSymbols: [], verifyTokens: [] },
  }
}

// ---------------------------------------------------------------------------
// 1.5 Pre-Dispatch Complexity Gate (Block B/C-tier shallow / readonly / spoon-fed tasks BEFORE burning a session)
// ---------------------------------------------------------------------------

const READONLY_TASK_RE = /(?:只读审查|纯审查|仅审查|只分析不改|仅分析不改|不要修改代码|不要改动代码|不改代码|勿修改代码|仅输出审查报告|仅输出分析报告|\bread[-\s]?only\s+(?:audit|review|analysis)\b|\bdo\s+not\s+(?:modify|edit|change)\s+(?:any\s+)?(?:code|files)\b|\banalyze\s+only\b|\breview\s+only\b|\bno\s+code\s+changes\b)/i
const TRIVIAL_B_TIER_RE = /(?:修(?:复)?拼写|改错别字|仅改文档|只改文档|只改注释|加点注释|仅格式化|格式化代码|改个文案|修改文案|改常量名|调一下缩进|\bfix(?:es)?\s+typos?\b|\btypos?\b|\bspelling\b|\breadme\s+only\b|\bdocs?\s+only\b|\bformatting\s+only\b|\blint\s+only\b|\badd\s+comments?\s+only\b|\bbump\s+(?:version|deps?|dependencies)\b)/i
const DEEP_ENGINEERING_RE = /(?:并发|竞态|死锁|状态机|重构|契约|回归|内存泄漏|资源泄漏|错误传播|幂等|重试|解析器|调度|背压|边界|溢出|崩溃|兼容|跨文件|跨模块|调用链|上下游|\brace\b|\bdeadlock\b|\bconcurren|\bstate\s*machine\b|\brefactor|\bcontract\b|\bregression\b|\bmemory\s+leak\b|\bresource\s+leak\b|\berror\s+propagat|\bidempoten|\bparser\b|\bcompiler\b|\bprotocol\b|\bscheduler\b|\bbackpressure\b|\boverflow\b|\bcrash|\bmulti[-\s]?file\b|\bcross[-\s]?(?:file|module)\b|\bcall\s*chain\b|\bend[-\s]?to[-\s]?end\b)/i
const CROSS_MODULE_INTENT_RE = /(?:跨文件|跨模块|多文件|多模块|调用链|上下游|调用方|联动|契约|端到端|重构|拆分|\bcross[-\s]?(?:file|module)\b|\bmulti[-\s]?file\b|\bcallers?\b|\bcall\s*chain\b|\bupstream\b|\bdownstream\b|\bcontract\b|\bintegration\b|\brefactor|\bend[-\s]?to[-\s]?end\b)/i
const VERIFY_ORACLE_RE = /(?:测试|回归|单测|验证|复现|断言|构建|红灯|转绿|\btest(?:s|ing)?\b|\bverify\b|\bassert|\brepro(?:duce)?\b|\bspec\b|\bnpm\s+test\b|\bnode\s+--test\b|\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b|\bvitest\b|\bjest\b|\bbuild\b|\bcheck\b)/i
const OPEN_ENDED_TASK_RES = [
  /(?:全面|系统|彻底|整体|全局|全量)\s*(?:审查|审计|排查|检查|重构|优化|加固|清理|梳理|整改|扫描)|(?:审查|审计|排查|检查|重构|优化|加固|清理|梳理|扫描)\s*(?:整个|全仓|全仓库|全项目|全部|所有|各个|各类)|(?:全仓|全仓库|整个仓库|整个项目|全项目|全局)\s*(?:搜索|审查|审计|排查|检查|重构|优化|加固|清理|梳理|扫描)|(?:所有|全部|每个|逐个|逐一|各种|各类|全量).{0,16}(?:调用方|调用点|模块|路径|边界|分支|文件|入口|清单|分发)/i,
  /契约回归测试网|定位边界隐患|(?:异常|错误)(?:与|和|及|、)边界(?:路径|情况|场景|分支)?|(?:跨文件)?(?:拆分|收敛).{0,20}核心职责|(?:同步)?对齐.{0,12}关联调用模块|跨调用方契约一致|(?:审计|审查|梳理|排查).{0,60}跨调用方/i,
  /(?:修复|解决|处理|清理|修正)(?:所有|全部|剩余|其他|其它|发现|遗留)(?:的)?(?:问题|缺陷|错误|隐患|风险)|(?:有|发现|看到|遇到)(?:什么|任何)?(?:问题|缺陷|错误).{0,8}(?:就|都|直接|一并)(?:修|改|处理)|(?:定位|找出|发现|排查)(?:所有|全部|各类|各种|潜在|可能)(?:的)?(?:边界)?(?:问题|缺陷|隐患|风险)/i,
  /尽可能(?:多|全面|彻底|覆盖|修|改|完善|优化|排查|深挖|处理|检查|清理|补齐)|尽量多|(?:持续|不断).{0,10}(?:审查|重构|优化|加固|排查|修复|清理|迭代|深挖)|(?:直到(?:全部|所有|没有|没问题|无问题|完美)|不要停|别停|一直.{0,8}下去)|(?:继续|接着|再)(?:深入)?(?:审查|审计|重构|优化|加固|排查|清理)(?:一下|一遍|下)?(?:\s*(?:这个|当前|整个|上述)?(?:模块|项目|仓库|代码|改动|diff))?\s*(?:[。.!！?？；;，,\n]|$)|(?:核对|检查|确认|梳理|追踪).{0,16}(?:有无|是否有|有没有)(?:遗漏|问题|风险)|(?:系统性|全局性)(?:审查|审计|排查|重构|优化|加固|清理)/i,
  /\b(?:open[-\s]?ended|comprehensive\s+(?:audit|review|refactor|cleanup|hardening|optimization|scan)|thorough\s+(?:audit|review|refactor)|(?:audit|review|refactor|clean|harden|optimize)\s+(?:the\s+)?(?:entire|whole|full)\s+(?:repo|repository|codebase|project|module)|(?:all|every)\s+(?:callers?|modules?|paths?|edge\s+cases?|files?|branches?|entry\s*points?)|full\s+repo(?:sitory)?\s+(?:audit|review|cleanup|refactor)|(?:fix|resolve|handle)\s+(?:all|any|every)\s+(?:issues?|bugs?|problems?|defects?)(?:\s+you\s+find)?|fix\s+(?:whatever|anything)\s+(?:you\s+find|is\s+broken)|find\s+(?:all|any)\s+(?:issues?|bugs?|problems?|defects?)|keep\s+(?:going|fixing|refactoring|reviewing)\s+until|do\s+not\s+stop|don't\s+stop|as\s+much\s+as\s+possible|until\s+(?:everything|all\s+(?:issues?|tests?|paths?)|done|complete)|systematic\s+(?:cleanup|audit|review|hardening))\b/i,
]
const BROAD_ACTION_RE = /(?:审查|审计|重构|优化|加固|清理|排查|梳理|扫描|检视|整改|审阅|拆分|收敛|\b(?:audit|review|refactor|optimize|harden|clean\s*up|cleanup|investigate|sweep|scan|overhaul)\b)/i
const BOUNDED_DELIVERABLE_RES = [
  /(?:最多|仅限?|只|限定|限改|不超过)\s*(?:\d+|一|两|二|三|四|五)\s*(?:个|条|处|项|次)?/i,
  /(?:修复|修正|校正|处理|校验|验证|加固|补齐|补充|补写|添加|增加|写|覆盖|实现|规范化|限制|过滤|保护|防止|避免|消除|拆分|提取|迁移|替换|移除|删除|清理|解决|定位|重构|优化|排查|审查|审阅|fix|repair|validate|verify|harden|add|write|cover|normalize|limit|filter|protect|prevent|extract|split|migrate|replace|remove|delete|clean|resolve|locate|refactor|optimize|investigate|review).{0,40}(?:校验|验证|回归|断言|测试|契约|缺陷|异常|溢出|空值|负数|NaN|Infinity|null|undefined|竞态|死锁|泄漏|超时|取消|错误码|错误传播|精度|舍入|幂等|冲突|碰撞|重复|越界|权限|鉴权|令牌|过期|签名|缓存键|转义|编码|解码|解析|状态机|重试|退避|信号|并发|阻塞|背压|资源|规范化|过滤|边界值|非法输入|默认值|兼容性|保护|限制|上限|配额|配置|分发|regression|assert(?:ion)?s?|tests?|bug|defect|race|deadlock|leak|timeout|cancellation|error\s*propagation|overflow|empty|null|undefined|precision|rounding|idempotent|conflict|validation|parser|state\s*machine|retry|backoff|signal|concurrency|boundary\s*value|invalid\s*input|default\s*value|compatib(?:le|ility))/i,
  /(?:完成(?:后)?(?:即|就)?(?:停止|停|收尾)|验收(?:通过)?(?:即|就)停止|停止条件|到此为止|验收(?:标准|条件|点|通过|结果)|可执行验收|复现(?:步骤|条件|测试|缺陷|报错)|失败(?:测试|用例|回归|断言)|stop\s+when\s+done|acceptance\s+criteria)/i,
  /(?:\d+|一|两|二|三|one|two|single)\s*(?:个|条|处|项|次)?[^。\n]{0,16}(?:明确|具体|回归|单元|契约|边界|失败|single\s+)?(?:缺陷|问题|异常|测试|断言|用例|文件|调用方|路径|模块|检查|修复|交付物|bug|defect|test|assertion|case|file|caller|path|module|deliverable)/i,
  /(?:仅|只)(?:修|改|补|处理|检查|覆盖|验证|跟进|动).{0,16}/i,
]
const SPOON_FEED_DIRECTIVE_RE = /(?:照着下面|按下面(?:的)?代码(?:直接)?替换|直接粘贴以下|把下面补丁直接|apply\s+this\s+exact\s+patch|replace\s+(?:it\s+)?with\s+the\s+following\s+(?:code|implementation)|copy[-\s]?paste\s+this\s+(?:code|implementation))/i
const UNIFIED_DIFF_RE = /(?:^diff --git\s+a\/|^\+\+\+\s+b\/[^\r\n]+[\s\S]{0,200}^@@\s+-\d+)/m
const CODE_PATH_TOKEN_RE = /(?:^|[\s(`"'[（【：:,，])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)(?=$|[\s)`"'\]）】：:,，。；;])/g
const CODE_FENCE_RE = /```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g
const IMPL_CODE_LANGS = new Set(["js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "python", "go", "rs", "rust", "java", "c", "cpp", "cc", "cs", "rb", "php", "kt", "swift", "diff", "patch"])

function extractCandidatePathsFromText(text = "") {
  const out = new Set()
  const raw = String(text || "")
  CODE_PATH_TOKEN_RE.lastIndex = 0
  let m
  while ((m = CODE_PATH_TOKEN_RE.exec(raw)) !== null) {
    const token = m[1].replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
    if (!token || token.startsWith("http") || token.includes("://")) continue
    if (/^\d+(?:\/\d+)+$/.test(token)) continue // ignore ratios like 2/15 or dates 2026/01/01
    out.add(token)
  }
  return [...out]
}

function detectSpoonFedCodeInPrompt(prompt = "") {
  const raw = String(prompt || "")
  if (!raw) return false
  if (UNIFIED_DIFF_RE.test(raw)) return true
  const hasDirective = SPOON_FEED_DIRECTIVE_RE.test(raw)
  CODE_FENCE_RE.lastIndex = 0
  let m
  while ((m = CODE_FENCE_RE.exec(raw)) !== null) {
    const lang = String(m[1] || "").trim().toLowerCase()
    const bodyLines = String(m[2] || "").split(/\r?\n/).filter((l) => l.trim().length > 0)
    if ((lang === "diff" || lang === "patch") && bodyLines.length >= 6) return true
    if (IMPL_CODE_LANGS.has(lang) && bodyLines.length >= 40) return true
    if (hasDirective && bodyLines.length >= 10 && (IMPL_CODE_LANGS.has(lang) || !lang)) return true
  }
  return false
}

function countCodeFilesInDir(dirPath, maxCount = 5) {
  let count = 0
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue
      if (entry.isFile() && /\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|rb|c|cc|cpp|h|hpp|cs|php|kt|swift)$/i.test(entry.name)) {
        count++
        if (count >= maxCount) return count
      } else if (entry.isDirectory()) {
        count += countCodeFilesInDir(join(dirPath, entry.name), maxCount - count)
        if (count >= maxCount) return count
      }
    }
  } catch {}
  return count
}

export function evaluateTaskDispatchComplexity({
  title = "",
  prompt = "",
  scope = [],
  worktreePath = "",
  verifyCmd = null,
  complexity = "",
  isEnqueue = false,
  isContinuation = false,
  minHotspotLines = 180,
} = {}) {
  const cleanTitle = String(title || "").trim()
  const cleanPrompt = String(prompt || "").trim()
  const combined = [cleanTitle, cleanPrompt].filter(Boolean).join("\n")
  const normScope = Array.isArray(scope)
    ? [...new Set(scope.map((s) => String(s || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")).filter(Boolean))]
    : []
  const textPaths = extractCandidatePathsFromText(combined)
  const allPaths = [...new Set([...normScope, ...textPaths])]

  const existingFiles = []
  const existingDirs = []
  const missingPaths = []
  let maxSingleFileLines = 0
  let maxDirCodeFiles = 0
  const hasWorktree = Boolean(worktreePath && existsSync(worktreePath))

  if (hasWorktree) {
    for (const p of allPaths) {
      const full = join(worktreePath, p)
      if (!existsSync(full)) {
        missingPaths.push(p)
        continue
      }
      try {
        const st = statSync(full)
        if (st.isDirectory()) {
          existingDirs.push(p)
          const c = countCodeFilesInDir(full, 5)
          if (c > maxDirCodeFiles) maxDirCodeFiles = c
        } else if (st.isFile()) {
          existingFiles.push(p)
          const lines = readFileSync(full, "utf8").split(/\r?\n/).length
          if (lines > maxSingleFileLines) maxSingleFileLines = lines
        }
      } catch {}
    }
  }

  const hasDeepEngineeringSignals = DEEP_ENGINEERING_RE.test(combined)
  const hasPromptDeepEngineering = DEEP_ENGINEERING_RE.test(cleanPrompt)
  const hasCrossModuleIntent = CROSS_MODULE_INTENT_RE.test(combined)
  const readonlyDetected = READONLY_TASK_RE.test(combined)
  const trivialDetected = TRIVIAL_B_TIER_RE.test(combined) && !hasDeepEngineeringSignals
  const spoonFedDetected = !isEnqueue && !isContinuation && detectSpoonFedCodeInPrompt(cleanPrompt)
  const hasVerificationOracle = Boolean(String(verifyCmd || "").trim()) || VERIFY_ORACLE_RE.test(combined)
  const promptPaths = extractCandidatePathsFromText(cleanPrompt)
  const hasPromptCodeSymbolOrIssue = /`[^`]{2,}`|#\d+/.test(cleanPrompt)
  const openEndedDetected = OPEN_ENDED_TASK_RES.some((re) => re.test(combined))
    || (!isContinuation && BROAD_ACTION_RE.test(combined) && !BOUNDED_DELIVERABLE_RES.some((re) => re.test(combined)))

  const violations = []
  const warnings = []

  // 1. Hard block read-only review/audit tasks (biggest cause of B-tier downgrade)
  if (readonlyDetected) {
    violations.push("readonly_review_task")
  }

  // 2. Hard block trivial B-tier chores (typo/docs/formatting/version bump without engineering depth)
  if (trivialDetected) {
    violations.push("trivial_b_tier_task")
  }

  // 3. Hard block explicitly low-complexity tasks unless merged into a complex workstream
  if (String(complexity || "").trim().toLowerCase() === "low") {
    violations.push("low_complexity_task")
  }

  // 3.5. Hard block open-ended tasks that invite endless review/expansion in one Worker session
  if (openEndedDetected) {
    violations.push("open_ended_task")
  }

  if (!isEnqueue && !isContinuation) {
    // 4. Hard block spoon-fed patches/solutions in Turn 1 (Worker must independently investigate & implement)
    if (spoonFedDetected) {
      violations.push("spoon_fed_solution")
    }

    // 5. Hard block missing verification oracle (no verifyCmd AND no test/repro requirement in prompt)
    if (!hasVerificationOracle) {
      violations.push("missing_verification_oracle")
    }

    // 6. Hard block vague, ungrounded Turn 1 prompts with zero file/symbol/engineering anchors in the prompt itself
    if (promptPaths.length === 0 && !hasPromptCodeSymbolOrIssue && !hasPromptDeepEngineering) {
      violations.push("ungrounded_task_prompt")
    }

    // 7. Hard block narrow single-tiny-file scope when constrained to 1 small existing file with no cross-module intent
    if (
      hasWorktree
      && normScope.length === 1
      && allPaths.length === 1
      && existingFiles.length === 1
      && existingDirs.length === 0
      && maxSingleFileLines > 0
      && maxSingleFileLines < 80
      && !hasCrossModuleIntent
    ) {
      violations.push("single_tiny_file_scope")
    }

    // Non-blocking advisory warnings to help Leader elevate depth even further
    if (allPaths.length <= 1 && maxDirCodeFiles < 2 && maxSingleFileLines < minHotspotLines && !hasCrossModuleIntent) {
      warnings.push("single_target_scope_consider_expanding_to_callers_and_tests")
    }
    if (hasWorktree && missingPaths.length > 0 && existingFiles.length === 0 && existingDirs.length === 0) {
      warnings.push(`referenced_paths_not_yet_on_disk:${missingPaths.slice(0, 3).join(",")}`)
    }
  }

  let score = 40
  if (allPaths.length >= 2 || maxDirCodeFiles >= 2) score += 20
  else if (allPaths.length === 1 && maxSingleFileLines >= minHotspotLines) score += 15
  if (hasDeepEngineeringSignals) score += 18
  if (hasCrossModuleIntent) score += 12
  if (hasVerificationOracle) score += 10
  if (violations.length > 0) score = Math.min(score, 25)
  score = Math.max(0, Math.min(100, score))
  const level = violations.length > 0 ? "low" : (score >= 70 ? "high" : "medium")

  const reasonMap = {
    readonly_review_task: "Read-only audit/review tasks without code changes degrade account tier to B/C; assign a real implementation + test task instead.",
    trivial_b_tier_task: "Task looks like a trivial B-tier chore (typo/docs/formatting/comment/version bump); skip it or merge into a real multi-module engineering workstream.",
    low_complexity_task: "Task complexity is rated 'low' (B-tier risk); skip it or bundle 2-3 related issues in the same subsystem into one multi-phase workstream.",
    spoon_fed_solution: "Turn 1 prompt spoon-feeds a patch or full code implementation; provide symptoms, module clues, invariants, and verification criteria instead so the Worker independently investigates and implements.",
    missing_verification_oracle: "Task lacks an executable verification oracle (no verifyCmd and no test/repro requirement in Turn 1); configure verifyCmd or require failing-test reproduction and verification.",
    ungrounded_task_prompt: "Turn 1 prompt is too vague/ungrounded (no concrete file/module paths, code symbols, or deep engineering criteria); anchor it in specific repository modules and failure modes.",
    open_ended_task: "Task is open-ended (broad audit/cleanup/all-callers/keep-fixing scope without a finite deliverable); rewrite it as one concrete deliverable on named file(s)/symbol(s) with executable acceptance and an explicit stop-when-done condition.",
    single_tiny_file_scope: `Scope is restricted to a single small file (${existingFiles[0]}, ${maxSingleFileLines} lines) without cross-module callers or regression test targets; expand scope across callers/tests or merge related tasks.`,
  }

  return {
    ok: violations.length === 0,
    score,
    level,
    violations,
    warnings,
    signals: {
      pathMentions: allPaths.slice(0, 12),
      existingPaths: [...existingDirs, ...existingFiles].slice(0, 12),
      missingPaths: missingPaths.slice(0, 8),
      maxSingleFileLines,
      maxDirCodeFiles,
      hasVerificationOracle,
      hasDeepEngineeringSignals,
      hasCrossModuleIntent,
      spoonFedDetected,
      readonlyDetected,
      trivialDetected,
      openEndedDetected,
    },
    reason: violations.length ? violations.map((v) => reasonMap[v] || v).join(" ") : "",
  }
}

// ---------------------------------------------------------------------------
// 2. Worktree Snapshot & Diff Classification
// ---------------------------------------------------------------------------

function walkCompactFiles(rootDir, { maxFiles = 50, maxDepth = 4 } = {}) {
  const out = []
  const queue = [{ dir: rootDir, depth: 0 }]
  while (queue.length && out.length < maxFiles) {
    const { dir, depth } = queue.shift()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (out.length >= maxFiles) break
      if (entry.name.startsWith(".") && entry.name !== ".github") continue
      if (SKIP_WALK_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      const rel = relative(rootDir, full).replace(/\\/g, "/")
      if (entry.isDirectory()) {
        if (depth < maxDepth) queue.push({ dir: full, depth: depth + 1 })
      } else if (entry.isFile()) {
        out.push(rel)
      }
    }
  }
  return out
}

export function classifyChangedFiles(files = []) {
  const sourceFiles = []
  const testFiles = []
  const otherFiles = []
  for (const raw of files) {
    const file = String(raw || "").replace(/\\/g, "/").trim()
    if (!file) continue
    if (TEST_FILE_RE.test(file)) testFiles.push(file)
    else if (DOC_OR_CONFIG_RE.test(file)) otherFiles.push(file)
    else sourceFiles.push(file)
  }
  return {
    allFiles: [...new Set([...sourceFiles, ...testFiles, ...otherFiles])],
    sourceFiles: [...new Set(sourceFiles)],
    testFiles: [...new Set(testFiles)],
    otherFiles: [...new Set(otherFiles)],
  }
}

export function estimateIssueComplexity(issue = {}, snapshot = {}) {
  const text = `${issue.title || ""}\n${issue.bodyExcerpt || ""}\n${issue.commentsExcerpt || ""}`.toLowerCase()
  const fileMentions = (text.match(/[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|go|py|dart|java|kt|rb|php|cs|cpp|c|h)\b/g) || []).length
  const hasStackTrace = /(?:at\s+\S+:\d+|traceback|panic:|goroutine|error:|exception|stack)/i.test(text)
  const hasArchSignal = /(?:race|concurren|deadlock|memory|leak|state|sync|cache|retry|stream|protocol|parser|serialize|migration|refactor|regression|crash|hang|timeout|middleware|router|plugin|hook)/i.test(text)
  const isTrivial = /\b(?:typo|spelling|readme|comment only|broken link|badge)\b/i.test(text) && !hasStackTrace
  const fileCount = Number(snapshot?.workspaceFiles?.length || 0)
  if (isTrivial) return { level: "low", score: 1, reason: "looks like small doc/typo issue (B-tier risk)" }
  const score = (fileMentions >= 2 ? 2 : fileMentions) + (hasStackTrace ? 2 : 0) + (hasArchSignal ? 2 : 0) + (fileCount >= 8 ? 1 : 0)
  if (score >= 4) return { level: "high", score, reason: "multi-file / behavioral engineering issue (strong S-tier fit)" }
  if (score >= 2) return { level: "medium", score, reason: "standard engineering issue (verify multi-file test + caller impact for S-tier)" }
  return { level: "low", score, reason: "narrow scope; inspect callers/tests to confirm multi-file engineering depth" }
}

export function collectWorktreeSnapshot(worktreePath, workspaceRelPath = ".", {
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
} = {}) {
  const normWs = String(workspaceRelPath || ".").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "."
  const targetDir = normWs === "." ? worktreePath : join(worktreePath, normWs)
  const topLevel = []
  try {
    for (const entry of readdirSync(worktreePath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_WALK_DIRS.has(entry.name) || entry.name === ".git") continue
      topLevel.push(entry.isDirectory() ? `${entry.name}/` : entry.name)
      if (topLevel.length >= 25) break
    }
  } catch {}

  const workspaceFiles = existsSync(targetDir)
    ? walkCompactFiles(targetDir, { maxFiles: 45, maxDepth: 4 }).map((f) => (normWs === "." ? f : `${normWs}/${f}`))
    : []

  let recentCommits = []
  try {
    recentCommits = String(gitExec(worktreePath, ["log", "-n", "5", "--oneline"], { gitBin, env, timeoutMs: 15_000 }) || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
  } catch {}

  let manifestExcerpt = ""
  for (const candidate of ["package.json", "go.mod", "pyproject.toml", "pubspec.yaml"]) {
    const file = join(targetDir, candidate)
    if (existsSync(file)) {
      try {
        manifestExcerpt = `${candidate}:\n${readFileSync(file, "utf8").slice(0, 1400)}`
        break
      } catch {}
    }
  }

  return {
    workspaceRelPath: normWs,
    topLevel,
    workspaceFiles,
    recentCommits,
    manifestExcerpt,
  }
}

export function collectWorktreeDiff(worktreePath, {
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
  maxDiffChars = 8_000,
} = {}) {
  const statusOut = String(gitExec(worktreePath, ["status", "--porcelain"], { gitBin, env, timeoutMs: 20_000 }) || "")
  const statusLines = statusOut.split(/\r?\n/).filter((line) => line.trim())
  const changed = []
  const untracked = []
  for (const line of statusLines) {
    const parsedLine = line.match(/^([ MADRCU?!]{1,2})\s+(.+)$/)
    if (!parsedLine) continue
    const xy = parsedLine[1].trim()
    let pathPart = parsedLine[2].trim()
    if (pathPart.includes(" -> ")) pathPart = pathPart.split(" -> ").at(-1).trim()
    pathPart = pathPart.replace(/^"|"$/g, "")
    if (!pathPart) continue
    changed.push(pathPart)
    if (xy === "??") untracked.push(pathPart)
  }
  const classified = classifyChangedFiles(changed)
  let diffStat = ""
  try {
    diffStat = String(gitExec(worktreePath, ["diff", "--stat"], { gitBin, env, timeoutMs: 20_000 }) || "").trim()
  } catch {}
  let diffText = ""
  try {
    diffText = String(gitExec(worktreePath, ["diff", "--unified=3"], { gitBin, env, timeoutMs: 20_000 }) || "")
  } catch {}
  if (untracked.length) {
    const parts = [diffText.trim()].filter(Boolean)
    for (const rel of untracked.slice(0, 6)) {
      try {
        const full = join(worktreePath, rel)
        if (!existsSync(full) || !statSync(full).isFile()) continue
        const content = readFileSync(full, "utf8").slice(0, 2000)
        parts.push(`--- /dev/null\n+++ b/${rel}\n${content}`)
      } catch {}
    }
    diffText = parts.join("\n\n")
  }
  const truncated = diffText.length > maxDiffChars
  const diffExcerpt = truncated ? `${diffText.slice(0, maxDiffChars)}\n... [diff truncated at ${maxDiffChars} chars]` : diffText
  return {
    clean: classified.allFiles.length === 0,
    statusShort: statusLines.join("\n"),
    diffStat,
    diffExcerpt,
    diffTruncated: truncated,
    untrackedFiles: untracked,
    ...classified,
  }
}

function compactVerifyOutput(stdout, stderr, maxChars = 2400) {
  const combined = [String(stdout || "").trim(), String(stderr || "").trim()].filter(Boolean).join("\n")
  if (combined.length <= maxChars) return combined
  return `... [truncated]\n${combined.slice(-maxChars)}`
}

// ---------------------------------------------------------------------------
// 3. S-Tier Checkpoint Evaluator
// ---------------------------------------------------------------------------

export function collectCumulativeChangedFiles(worktreePath, {
  baseCommit = "",
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
} = {}) {
  const dirty = collectWorktreeDiff(worktreePath, { gitBin, gitExec, env, maxDiffChars: 0 })
  const committed = []
  if (baseCommit) {
    try {
      const out = String(gitExec(worktreePath, ["diff", "--name-only", `${baseCommit}..HEAD`], { gitBin, env, timeoutMs: 20_000 }) || "")
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed) committed.push(trimmed)
      }
    } catch {}
  }
  return classifyChangedFiles([...committed, ...dirty.allFiles])
}

export function evaluateWorkerCheckpoint({
  brief = null,
  sessionRecord = null,
  worktreePath,
  sessionMetrics = null,
  verifyResult = null,
  workerOutput = "",
  includeDiff = true,
  maxDiffChars = 8_000,
  minUserTurns = DEFAULT_S_TIER_MIN_USER_TURNS,
  minAssistants = DEFAULT_S_TIER_MIN_ASSISTANTS,
  maxAssistants = DEFAULT_S_TIER_MAX_ASSISTANTS,
  minFiles = DEFAULT_S_TIER_MIN_FILES,
  minSourceFiles = 1,
  minTestFiles = 1,
  sessionBaseCommit = "",
  requireWorkerRolloutEvidence = true,
  stallWarnMs = DEFAULT_WORKER_STALL_WARN_MS,
  nowMs = Date.now(),
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
} = {}) {
  const diff = worktreePath && existsSync(worktreePath)
    ? collectWorktreeDiff(worktreePath, { gitBin, gitExec, env, maxDiffChars: includeDiff ? maxDiffChars : 0 })
    : { clean: true, statusShort: "", diffStat: "", diffExcerpt: "", diffTruncated: false, untrackedFiles: [], allFiles: [], sourceFiles: [], testFiles: [], otherFiles: [] }

  const effectiveBase = sessionBaseCommit || sessionRecord?.sessionBaseCommit || ""
  const cumulativeFiles = effectiveBase && worktreePath && existsSync(worktreePath)
    ? collectCumulativeChangedFiles(worktreePath, { baseCommit: effectiveBase, gitBin, gitExec, env })
    : { allFiles: diff.allFiles, sourceFiles: diff.sourceFiles, testFiles: diff.testFiles, otherFiles: diff.otherFiles }

  const triage = parseIssueTriageMarker(workerOutput || sessionRecord?.lastWorkerOutput || "")
  const realUserTurns = Number(sessionMetrics?.realUserTurns ?? sessionMetrics?.userTurns ?? sessionRecord?.turnCount ?? 0)
  const meaningfulUserTurns = Number(sessionMetrics?.meaningfulUserTurns ?? realUserTurns)
  const assistantTurns = Number(sessionMetrics?.assistantTurns ?? 0)
  const toolCalls = Number(sessionMetrics?.toolCalls ?? 0)
  const unmatchedToolCalls = Number(sessionMetrics?.unmatchedToolCalls ?? 0)
  const taskOpen = Boolean(sessionMetrics?.taskOpen)

  // Worker's OWN rollout trajectory evidence (what Pirten actually grades!)
  const hasRolloutMetrics = Boolean(sessionMetrics && typeof sessionMetrics === "object")
  const codeEditCalls = Number(sessionMetrics?.codeEditCalls ?? 0)
  const testRunCalls = Number(sessionMetrics?.testRunCalls ?? 0)
  const testRunPassed = Number(sessionMetrics?.testRunPassed ?? 0)
  const testRunFailed = Number(sessionMetrics?.testRunFailed ?? 0)
  const selfCorrectionCycles = Number(sessionMetrics?.selfCorrectionCycles ?? 0)
  const hasClosedLoop = Boolean(sessionMetrics?.hasClosedLoop || (codeEditCalls > 0 && testRunPassed > 0))
  const hasSelfCorrection = Boolean(
    sessionMetrics?.hasSelfCorrection
    || selfCorrectionCycles > 0
    || (codeEditCalls > 0 && testRunFailed > 0 && testRunPassed > 0),
  )
  const engineeringDepth = sessionMetrics?.engineeringDepth
    || (hasClosedLoop && hasSelfCorrection
      ? "s_tier"
      : (hasClosedLoop ? "a_tier" : (toolCalls > 0 ? "b_tier" : "low")))

  const effectiveVerify = verifyResult || sessionRecord?.lastVerify || null
  const verified = Boolean(effectiveVerify && effectiveVerify.exitCode === 0)
  const verifyFailed = Boolean(effectiveVerify && effectiveVerify.exitCode !== 0)
  const reqFiles = Math.max(1, Number(minFiles) || DEFAULT_S_TIER_MIN_FILES)
  const reqSrc = Math.max(1, Number(minSourceFiles) || 1)
  const reqTest = Math.max(0, Number(minTestFiles) || 0)
  const multiFile = cumulativeFiles.allFiles.length >= reqFiles
    && cumulativeFiles.sourceFiles.length >= reqSrc
    && (reqTest === 0 || cumulativeFiles.testFiles.length >= reqTest || cumulativeFiles.sourceFiles.length >= Math.max(2, reqSrc + 1))
  const complexMultiFile = cumulativeFiles.sourceFiles.length >= DEFAULT_S_TIER_COMPLEX_MIN_SOURCE_FILES
    && cumulativeFiles.testFiles.length >= DEFAULT_S_TIER_COMPLEX_MIN_TEST_FILES
    && cumulativeFiles.allFiles.length >= DEFAULT_S_TIER_COMPLEX_MIN_FILES
  const multiTurn = realUserTurns >= minUserTurns && meaningfulUserTurns >= minUserTurns
  const depthMet = assistantTurns >= minAssistants && assistantTurns <= maxAssistants && toolCalls >= 1
  const cleanTools = unmatchedToolCalls === 0 && !taskOpen

  // Require real in-session Worker evidence (edit + self-verify + red->edit->green self-correction)
  const enforceRollout = Boolean(requireWorkerRolloutEvidence && hasRolloutMetrics)
  const workerEditedCode = !enforceRollout || codeEditCalls >= 1
  const workerSelfVerified = !enforceRollout || !brief?.verifyCmd || testRunPassed >= 1 || hasClosedLoop
  const workerSelfCorrected = !enforceRollout || hasSelfCorrection
  const rolloutSTier = !enforceRollout || (workerEditedCode && workerSelfVerified && workerSelfCorrected)
  const hasCorrectionOrRefinement = hasSelfCorrection || Number(sessionRecord?.verifyFailureCount || 0) > 0

  const gaps = []
  const advisories = []
  if (verifyFailed) gaps.push(`verifyCmd failed (exit=${effectiveVerify.exitCode})`)
  else if (!verified && brief?.verifyCmd) gaps.push("verifyCmd has not passed yet")
  if (cumulativeFiles.sourceFiles.length === 0) gaps.push("no source code changes yet")
  else if (!multiFile) {
    gaps.push(
      `multi-file scope not met (src=${cumulativeFiles.sourceFiles.length}/${reqSrc}, test=${cumulativeFiles.testFiles.length}/${reqTest}, total=${cumulativeFiles.allFiles.length}/${reqFiles})`,
    )
  } else if (!complexMultiFile) {
    advisories.push(`only ${cumulativeFiles.sourceFiles.length} source file changed — check callers/types/adjacent modules for true S-tier complex multi-file depth`)
  }
  if (!multiTurn) {
    gaps.push(`user turns ${meaningfulUserTurns}/${minUserTurns} — below S-tier threshold`)
  }
  if (assistantTurns < minAssistants) {
    gaps.push(`assistant turns ${assistantTurns}/${minAssistants} — below S-tier depth threshold`)
  } else if (assistantTurns > maxAssistants) {
    gaps.push(`assistant turns ${assistantTurns} exceeds ${maxAssistants}`)
  }
  if (toolCalls < 1) gaps.push("no tool calls recorded in session")
  if (!workerEditedCode) {
    gaps.push("Worker rollout shows 0 code edit tool calls — Worker must implement edits inside its own session")
  }
  if (!workerSelfVerified) {
    gaps.push("Worker rollout shows 0 passing test runs inside its own session")
  }
  if (!workerSelfCorrected) {
    gaps.push(`Worker rollout lacks an in-session red→fix→green self-correction cycle (engineeringDepth=${engineeringDepth}, below s_tier)`)
  }
  if (!cleanTools) gaps.push(`session has open turn or ${unmatchedToolCalls} unmatched tool calls`)

  const readyToFinalize = Boolean(
    !triage
    && multiFile
    && (verified || !brief?.verifyCmd)
    && multiTurn
    && depthMet
    && cleanTools
    && rolloutSTier,
  )

  const isPirten = isPirtenModelRef(sessionRecord?.model)
  const hasOpenSession = Boolean(sessionRecord?.sessionId && !["finalized", "triaged"].includes(sessionRecord?.status))
  const atRiskShortSession = Boolean(
    isPirten
    && hasOpenSession
    && (meaningfulUserTurns < minUserTurns || assistantTurns < minAssistants),
  )
  const needUserTurns = Math.max(0, minUserTurns - meaningfulUserTurns)
  const needAssistantTurns = Math.max(0, minAssistants - assistantTurns)
  let sessionHealth = "idle"
  if (hasOpenSession) {
    if (atRiskShortSession) sessionHealth = "at_risk_short_session"
    else if (assistantTurns >= 75) sessionHealth = "approaching_cap"
    else if (readyToFinalize) sessionHealth = "healthy_s_tier"
    else sessionHealth = "in_progress"
  }

  let recommendedNextAction = "ready_to_finalize"
  if (sessionRecord?.status === "running") recommendedNextAction = "monitor_running"
  else if (triage) recommendedNextAction = atRiskShortSession ? "repurpose_short_session_or_triage" : "triage"
  else if (verifyFailed) recommendedNextAction = "reply_fix_verify"
  else if (cumulativeFiles.sourceFiles.length === 0) recommendedNextAction = "reply_implement_fix"
  else if (!multiFile) recommendedNextAction = "reply_add_tests_or_multi_file"
  else if (!workerSelfVerified) recommendedNextAction = "reply_worker_self_verify"
  else if (!workerSelfCorrected) recommendedNextAction = "reply_tdd_edge_and_correct"
  else if (!multiTurn || !depthMet || !cleanTools) recommendedNextAction = "reply_review_and_deepen"
  else if (!verified && brief?.verifyCmd) recommendedNextAction = "reply_verify"

  const turnStartedMs = Date.parse(sessionRecord?.turnStartedAt || sessionRecord?.startedAt || "")
  const lastActivityIso = sessionMetrics?.finishedAt || sessionMetrics?.lastEventAt || sessionRecord?.updatedAt || sessionRecord?.turnStartedAt || null
  const lastActivityMs = Date.parse(lastActivityIso || "")
  const isRunning = sessionRecord?.status === "running"
  const elapsedSec = Number.isFinite(turnStartedMs) ? Math.max(0, Math.round((nowMs - turnStartedMs) / 1000)) : 0
  const idleSec = Number.isFinite(lastActivityMs) ? Math.max(0, Math.round((nowMs - lastActivityMs) / 1000)) : 0
  const stalled = Boolean(isRunning && idleSec * 1000 >= Math.max(30_000, Number(stallWarnMs) || DEFAULT_WORKER_STALL_WARN_MS))
  if (stalled) recommendedNextAction = "intervene_stalled_worker"

  return {
    issueNumber: brief?.issue?.number ?? sessionRecord?.issueNumber ?? null,
    title: brief?.issue?.title ?? sessionRecord?.title ?? "",
    workspace: brief?.workspace?.relPath ?? sessionRecord?.workspace ?? ".",
    verifyCmd: brief?.verifyCmd ?? sessionRecord?.verifyCmd ?? null,
    worktreePath: worktreePath || brief?.worktreePath || sessionRecord?.worktreePath || "",
    sessionId: sessionRecord?.sessionId || null,
    model: sessionRecord?.model || null,
    turnCount: Number(sessionRecord?.turnCount || 0),
    status: sessionRecord?.status || "briefed",
    livePhase: sessionRecord?.livePhase || (sessionRecord?.status || "briefed"),
    running: isRunning,
    elapsedSec,
    idleSec,
    stalled,
    triage,
    files: {
      total: cumulativeFiles.allFiles.length,
      source: cumulativeFiles.sourceFiles,
      test: cumulativeFiles.testFiles,
      other: cumulativeFiles.otherFiles,
      workingTreeTotal: diff.allFiles.length,
    },
    diffStat: diff.diffStat,
    ...(includeDiff ? { diffExcerpt: diff.diffExcerpt, diffTruncated: diff.diffTruncated } : {}),
    verify: effectiveVerify,
    sessionMetrics: {
      realUserTurns,
      meaningfulUserTurns,
      assistantTurns,
      toolCalls,
      unmatchedToolCalls,
      taskOpen,
      codeEditCalls,
      testRunCalls,
      testRunPassed,
      testRunFailed,
      selfCorrectionCycles,
      hasClosedLoop,
      hasSelfCorrection,
      engineeringDepth,
      models: sessionMetrics?.models || [],
      finishedAt: sessionMetrics?.finishedAt || sessionMetrics?.lastEventAt || null,
    },
    sTier: {
      multiFile,
      complexMultiFile,
      verified: verified || !brief?.verifyCmd,
      multiTurn,
      depthMet,
      cleanTools,
      workerEditedCode,
      workerSelfVerified,
      workerSelfCorrected,
      rolloutSTier,
      engineeringDepth,
      hasCorrectionOrRefinement,
      readyToFinalize,
      gaps,
      advisories,
    },
    sessionHealth: {
      status: sessionHealth,
      atRiskShortSession,
      needUserTurns,
      needAssistantTurns,
    },
    recommendedNextAction,
    workerOutputTail: String(workerOutput || sessionRecord?.lastWorkerOutput || "").slice(-1600),
  }
}

// ---------------------------------------------------------------------------
// 4. Ledger Prompt Registry & Sync Helpers
// ---------------------------------------------------------------------------

function promptRegistryPath(campaignDir) {
  return join(resolve(campaignDir), "leader-prompts.json")
}

function loadPromptRegistry(campaignDir) {
  const doc = readJsonIfExists(promptRegistryPath(campaignDir))
  return Array.isArray(doc?.prompts) ? doc.prompts : []
}

function recordPromptInRegistry(campaignDir, { fullName, issueNumber, turnIndex, prompt, hash, nowIso }) {
  const list = loadPromptRegistry(campaignDir)
  list.push({
    repo: fullName,
    issueNumber,
    turnIndex,
    hash,
    text: String(prompt || "").slice(0, 1200),
    recordedAt: nowIso,
  })
  // Keep last 400 prompts bounded
  writeJsonAtomic(promptRegistryPath(campaignDir), {
    version: 1,
    updatedAt: nowIso,
    prompts: list.slice(-400),
  })
}

function syncActiveLeaderState(campaignDir, fullName, issueLedgerFile, nowMs) {
  const runsDir = join(resolve(campaignDir), "runs")
  const activeIssues = []
  if (existsSync(runsDir)) {
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^issue-\d+$/.test(entry.name)) continue
      const rec = readJsonIfExists(join(runsDir, entry.name, "leader-session.json"))
      if (!rec || rec.status === "finalized" || rec.status === "triaged") continue
      activeIssues.push({
        number: rec.issueNumber,
        title: rec.title || "",
        taskId: `leader-issue-${rec.issueNumber}`,
        workspace: rec.workspace || ".",
        cwd: rec.worktreePath || "",
        verifyCmd: rec.verifyCmd || null,
        phase: rec.livePhase || `turn_${rec.turnCount || 0}`,
        sessionId: rec.sessionId || null,
        resuming: Number(rec.turnCount || 0) > 1,
        startedAt: rec.startedAt || new Date(nowMs).toISOString(),
        updatedAt: rec.updatedAt || new Date(nowMs).toISOString(),
      })
    }
  }
  const prev = loadTrackerState(campaignDir) || {}
  saveTrackerState(campaignDir, {
    ...prev,
    version: TRACKER_STATE_VERSION,
    fullName,
    campaignDir: resolve(campaignDir),
    summaryFile: join(resolve(campaignDir), TRACKER_SUMMARY_FILE),
    mode: "leader_interactive",
    status: activeIssues.length ? "running" : (prev.status || "idle"),
    phase: activeIssues.length ? "leader_interactive" : (prev.phase || "idle"),
    activeIssues,
    updatedAt: new Date(nowMs).toISOString(),
  })
  try {
    writeTrackerSummary(campaignDir, { issueLedgerFile, nowMs })
  } catch {}
}

// ---------------------------------------------------------------------------
// 5. Public Commands: brief, send/reply, inspect, finalize, triage
// ---------------------------------------------------------------------------

export async function prepareIssueBriefs({
  repo,
  campaignDir,
  explicitIssues = [],
  maxPick = DEFAULT_TRACKER_CONCURRENCY,
  subsystems = [],
  requiredLabels = [],
  excludeLabels = [],
  includeEnhancements = false,
  allowHardwareIssues = false,
  allowCopyleft = false,
  maxPages = DEFAULT_TRACKER_MAX_PAGES,
  repoDenylistFile = "",
  issueLedgerFile = "",
  client = null,
  licenseChecker = null,
  checkBinary = defaultCheckBinary,
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  const parsed = parseRepoFullName(repo)
  if (!parsed) throw new Error(`Invalid repository specification: ${repo}`)
  const absCampaign = resolve(campaignDir)
  mkdirSync(absCampaign, { recursive: true })
  writeFileSync(join(absCampaign, "run-verify.cjs"), readFileSync(VERIFY_RUNNER_SOURCE))
  const mirrorDir = join(absCampaign, "mirror")
  const worktreesDir = join(absCampaign, "worktrees")
  const profileFile = join(absCampaign, "repo-profile.json")
  const queueFile = join(absCampaign, "issue-queue.json")
  const ledgerFile = issueLedgerFile ? resolve(issueLedgerFile) : join(absCampaign, "issue-ledger.json")
  const repoUrl = `https://github.com/${parsed.fullName}.git`
  const repoKey = `github:${parsed.fullName.toLowerCase()}`
  const nowMs = now()

  if (repoDenylistFile) {
    const denied = getDeniedRepoEntry(loadRepoDenylist(repoDenylistFile), repoKey)
    if (denied) {
      return { ok: false, status: "denied", fullName: parsed.fullName, reason: `repository denied (${denied.category}): ${denied.reason}` }
    }
  }

  const gh = client || createGithubClient({ env })
  const upstreamMeta = await gh.getRepo(parsed.owner, parsed.repo).catch(() => null)
  const declaredLicense = String(upstreamMeta?.license?.spdx_id || "")

  const mirror = ensureRepoMirror({
    repoUrl,
    mirrorDir,
    defaultBranch: upstreamMeta?.default_branch || "",
    gitBin,
    gitExec,
    env,
    onLog,
  })

  if (typeof licenseChecker === "function") {
    const licRisk = licenseChecker(mirror.mirrorDir, {
      declaredLicense,
      requireAuthorization: true,
      allowCopyleft: Boolean(allowCopyleft),
    })
    if (licRisk) {
      const denyMatch = classifyRepoDenyReason(licRisk)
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

  const profile = buildRepoProfile(mirror.mirrorDir, { fullName: parsed.fullName, checkBinary })
  saveRepoProfile(profileFile, profile)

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

  const limit = explicitIssues.length > 0 ? explicitIssues.length : Math.max(1, Number(maxPick) || DEFAULT_TRACKER_CONCURRENCY)
  const picked = queueSync.candidates.slice(0, limit)
  const briefs = []

  for (const issue of picked) {
    const wt = ensureIssueWorktree({
      mirrorDir: mirror.mirrorDir,
      worktreesDir,
      issue,
      baseRef: mirror.baseRef,
      gitBin,
      gitExec,
      env,
    })
    const ws = issue.workspace || profile?.workspaces?.find((w) => w.supported && w.toolchainReady && w.verifyCmd) || null
    const verifyCmd = ws?.verifyCmd || null
    const verifyScript = verifyCmd ? "node ../../run-verify.cjs" : null
    const environmentFile = environmentFileForIssue(absCampaign, issue.number)
    const storedEnvironment = readJsonIfExists(environmentFile)
    const environmentRecord = storedEnvironment
      && storedEnvironment.baseCommit === String(wt.commit || "")
      && storedEnvironment.verifyCmd === verifyCmd
      ? storedEnvironment
      : null
    const snapshot = collectWorktreeSnapshot(wt.worktreePath, ws?.relPath || ".", { gitBin, gitExec, env })
    const complexity = estimateIssueComplexity(issue, snapshot)
    const existingSession = readJsonIfExists(leaderSessionPathForIssue(absCampaign, issue.number))
    const hasActiveSession = Boolean(
      existingSession?.sessionId
      && existingSession.status !== "finalized"
      && existingSession.status !== "triaged",
    )

    const briefDoc = {
      version: LEADER_SESSION_VERSION,
      fullName: parsed.fullName,
      owner: parsed.owner,
      repo: parsed.repo,
      repoUrl,
      baseRef: mirror.baseRef,
      baseCommit: wt.commit,
      branch: wt.branch || buildIssueBranchName(issue.number, issue.title),
      worktreePath: wt.worktreePath,
      deliveryMode: profile.deliveryMode,
      deliveryDowngradeReason: profile.deliveryDowngradeReason || null,
      workspace: ws
        ? { relPath: ws.relPath, name: ws.name, stack: ws.stack, verifyCmd, extraChecks: ws.extraChecks || [] }
        : { relPath: ".", name: "root", stack: "unknown", verifyCmd, extraChecks: [] },
      verifyCmd,
      verifyScript,
      environmentFile,
      environment: summarizeEnvironmentPreflight(environmentRecord),
      contributionGuide: profile.contributionGuide || null,
      issue: {
        number: issue.number,
        title: issue.title,
        url: issue.url || `https://github.com/${parsed.fullName}/issues/${issue.number}`,
        labels: issue.labels || [],
        score: issue.score,
        bodyExcerpt: issue.bodyExcerpt || "",
        commentsExcerpt: issue.commentsExcerpt || "",
      },
      complexity,
      worktreeSnapshot: snapshot,
      briefedAt: new Date(nowMs).toISOString(),
    }
    writeJsonAtomic(briefPathForIssue(absCampaign, issue.number), briefDoc)

    briefs.push({
      ...briefDoc,
      sessionMode: hasActiveSession ? "resume_existing" : "new_session",
      existingSession: hasActiveSession
        ? {
            sessionId: existingSession.sessionId,
            turnCount: existingSession.turnCount || 0,
            model: existingSession.model || null,
            lastVerify: existingSession.lastVerify || null,
            lastWorkerOutputTail: String(existingSession.lastWorkerOutput || "").slice(-800),
          }
        : null,
    })
  }

  return {
    ok: true,
    status: "briefed",
    fullName: parsed.fullName,
    campaignDir: absCampaign,
    license: declaredLicense || null,
    deliveryMode: profile.deliveryMode,
    deliveryDowngradeReason: profile.deliveryDowngradeReason || null,
    totalScanned: queueSync.totalScanned,
    eligibleCount: queueSync.candidates.length,
    skippedSummary: queueSync.queue.skippedSummary,
    briefs,
    sTierGuidance: "Author a unique, codebase-grounded Turn 1 prompt per issue with one concrete defect/deliverable, named files/symbols, executable acceptance, and a stop-when-done condition (never open-ended audits). Before any Worker launches, `track send` runs the baseline preflight (`node ../../run-verify.cjs`) and records `<campaign>/ENVIRONMENT.md`; a failed baseline blocks dispatch with a setup hint. Every dispatched prompt receives an idempotent Worker execution contract forbidding dependency installs, lockfile/manifest/test-config/test-runner edits, test weakening, and environment-only red lights; require real assertion failure → source fix → green and stop immediately when done. Let the Worker independently locate root cause within that scope, implement changes + regression tests, and run the brief's verifyScript (`node ../../run-verify.cjs`) instead of pasting raw shell commands; after inspecting diff/output, send at most one focused diff/error-grounded follow-up via `track reply` (hard-enforced: reply must cite a current changed file/symbol or concrete verify.out error; ready sessions must finalize), and finalize immediately once acceptance passes.",
  }
}

export async function runLeaderTurnBatch({
  repo,
  campaignDir,
  mode = "send",
  items = [],
  concurrency = DEFAULT_TRACKER_CONCURRENCY,
  model = DEFAULT_OPTIONS.qualityRepairModel,
  effort = "high",
  sandbox = "workspace-write",
  timeoutMs = 30 * 60 * 1000,
  isolation = "host",
  runVerify = "auto",
  allowSimilar = false,
  allowNewWhileAtRisk = false,
  allowLowComplexity = false,
  gatewayKeyFile = "",
  apiKeyFile = "",
  accountId = "",
  profile = "",
  runtimeOptions = null,
  startRuntime = startPirtenRuntimeServer,
  issueLedgerFile = "",
  execWorker = null,
  inspectSession = null,
  runShell = defaultRunShell,
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  const parsed = parseRepoFullName(repo)
  if (!parsed) throw new Error(`Invalid repository specification: ${repo}`)
  if (!["send", "reply"].includes(mode)) throw new Error(`Unsupported leader turn mode: ${mode}`)
  if (!Array.isArray(items) || !items.length) throw new Error("At least one { issue, prompt } item is required")
  if (typeof execWorker !== "function") throw new Error("runLeaderTurnBatch requires an execWorker implementation")

  const absCampaign = resolve(campaignDir)
  const ledgerFile = issueLedgerFile ? resolve(issueLedgerFile) : join(absCampaign, "issue-ledger.json")
  const priorPrompts = loadPromptRegistry(absCampaign)
  const batchPrompts = []
  const preparedItems = []

  // Drain-First Guard: before opening any brand-new Pirten session on `send`, verify no OTHER
  // waiting Worker is stranded below the S-tier floor (u < 2 or a < 15).
  if (mode === "send" && !allowNewWhileAtRisk && isPirtenModelRef(model)) {
    const incomingIssues = new Set(items.map((it) => Number(it?.issue)).filter((n) => Number.isSafeInteger(n) && n > 0))
    const runsDir = join(absCampaign, "runs")
    const atRiskOther = []
    if (existsSync(runsDir)) {
      for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
        const m = entry.isDirectory() && entry.name.match(/^issue-(\d+)$/)
        if (!m) continue
        const otherNum = Number(m[1])
        if (incomingIssues.has(otherNum)) continue
        const rec = readJsonIfExists(join(runsDir, entry.name, "leader-session.json"))
        if (!rec?.sessionId || !isPirtenModelRef(rec.model)) continue
        if (["finalized", "triaged", "running"].includes(rec.status)) continue
        const u = Number(rec.sessionUserTurns ?? rec.turnCount ?? 0)
        const a = Number(rec.sessionAssistantTurns ?? 0)
        if (u < DEFAULT_S_TIER_MIN_USER_TURNS || a < DEFAULT_S_TIER_MIN_ASSISTANTS) {
          atRiskOther.push(`#${otherNum}(u=${u}/${DEFAULT_S_TIER_MIN_USER_TURNS},a=${a}/${DEFAULT_S_TIER_MIN_ASSISTANTS})`)
        }
      }
    }
    const opensFreshSession = items.some((it) => {
      const existing = readJsonIfExists(leaderSessionPathForIssue(absCampaign, Number(it?.issue)))
      return !existing?.sessionId
    })
    if (opensFreshSession && atRiskOther.length > 0) {
      throw new Error(
        `Short-session guard blocked opening a new Pirten session while existing worker(s) are below S-tier floor: ${atRiskOther.join(", ")}. Reply to deepen/finish those sessions first (or pass --allow-new-while-at-risk to override).`,
      )
    }
  }

  // Phase 1: Validate every item & prompt BEFORE launching any Worker
  for (const rawItem of items) {
    const issueNumber = Number(rawItem?.issue)
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
      throw new Error(`Invalid issue number in batch item: ${rawItem?.issue}`)
    }
    const prompt = String(rawItem?.prompt || "").trim()
    const brief = readJsonIfExists(briefPathForIssue(absCampaign, issueNumber))
    if (!brief) {
      throw new Error(`No brief found for issue #${issueNumber}; run \`track brief ${parsed.fullName} ${issueNumber}\` first`)
    }
    const existing = readJsonIfExists(leaderSessionPathForIssue(absCampaign, issueNumber))
    if (existing?.status === "finalized" || existing?.status === "triaged") {
      throw new Error(`Issue #${issueNumber} is already ${existing.status}; run \`track retry\` if you want to reopen it`)
    }
    if (mode === "reply" && !existing?.sessionId) {
      throw new Error(`Issue #${issueNumber} has no active Worker session yet; use \`track send\` for Turn 1`)
    }
    const turnIndex = (Number(existing?.turnCount) || 0) + 1
    if (turnIndex > MAX_LEADER_USER_TURNS) {
      throw new Error(
        `Prompt rejected for issue #${issueNumber} (reply_turn_limit_reached): automatic Leader flow allows at most 1 focused follow-up (turn ${MAX_LEADER_USER_TURNS}); finalize or triage instead of padding turns`,
      )
    }
    const sameSessionPrompts = Array.isArray(existing?.turns) ? existing.turns.map((t) => t.prompt) : []
    const validation = validateLeaderPrompt(prompt, {
      turnIndex,
      issueNumber,
      priorPrompts: [...priorPrompts, ...batchPrompts],
      sameSessionPrompts,
      allowSimilar,
    })
    if (!validation.ok) {
      throw new Error(`Prompt rejected for issue #${issueNumber} (${validation.violation}): ${validation.reason}`)
    }
    if (turnIndex > 1) {
      let sessionMetrics = null
      if (typeof inspectSession === "function" && existing?.sessionId) {
        try {
          sessionMetrics = await inspectSession({
            sessionId: existing.sessionId,
            codexHome: existing.codexHome,
            cwd: brief.worktreePath,
          })
        } catch {}
      }
      const checkpoint = evaluateWorkerCheckpoint({
        brief,
        sessionRecord: existing,
        worktreePath: brief.worktreePath,
        sessionMetrics,
        verifyResult: existing?.lastVerify || null,
        workerOutput: existing?.lastWorkerOutput || "",
        includeDiff: true,
        maxDiffChars: 16_000,
        gitBin,
        gitExec,
        env,
      })
      if (checkpoint.sTier.readyToFinalize) {
        throw new Error(
          `Prompt rejected for issue #${issueNumber} (reply_not_needed_ready_to_finalize): session already meets S-tier acceptance; finalize it instead of adding another turn`,
        )
      }
      const evidence = validateReplyEvidence(prompt, {
        changedFiles: [...checkpoint.files.source, ...checkpoint.files.test, ...checkpoint.files.other],
        diffExcerpt: checkpoint.diffExcerpt || "",
        verifyResult: existing?.lastVerify || null,
      })
      if (!evidence.ok) {
        throw new Error(`Prompt rejected for issue #${issueNumber} (${evidence.violation}): ${evidence.reason}`)
      }
    }
    const complexityGate = evaluateTaskDispatchComplexity({
      title: brief.issue?.title || "",
      prompt,
      scope: brief.complexity?.fileMentions || [],
      worktreePath: brief.worktreePath || "",
      verifyCmd: brief.verifyCmd || null,
      complexity: brief.complexity?.level || "",
      isContinuation: Boolean(existing?.sessionId) || mode === "reply",
    })
    const openEndedBlocked = complexityGate.violations.includes("open_ended_task")
    if (!complexityGate.ok && (openEndedBlocked || !allowLowComplexity)) {
      throw new Error(
        `Complexity gate rejected issue #${issueNumber} (${complexityGate.violations.join(",")}): ${complexityGate.reason} ${openEndedBlocked ? "(open-ended tasks cannot be overridden)" : "(pass --allow-low-complexity to override)"}`,
      )
    }
    batchPrompts.push({ issueNumber, text: prompt })
    const runtimeApiKeyFile = String(
      rawItem?.apiKeyFile
      || apiKeyFile
      || existing?.runtimeBinding?.apiKeyFile
      || "",
    ).trim()
    const runtimeAccountId = String(
      rawItem?.accountId
      || accountId
      || "",
    ).trim()
    const runtimeProfile = String(
      rawItem?.profile
      || profile
      || existing?.runtimeBinding?.profile
      || "",
    ).trim()
    preparedItems.push({
      issueNumber,
      prompt,
      validation,
      complexityGate,
      brief,
      existing,
      turnIndex,
      runtimeApiKeyFile,
      runtimeAccountId,
      runtimeProfile,
    })
  }

  const standaloneIssues = preparedItems.filter((entry) => entry.runtimeApiKeyFile)
  if (standaloneIssues.length > 0 && standaloneIssues.length !== preparedItems.length) {
    const missing = preparedItems
      .filter((entry) => !entry.runtimeApiKeyFile)
      .map((entry) => `#${entry.issueNumber}`)
    throw new Error(
      `worker_account_binding_not_ready: standalone runtime key is missing for ${missing.join(", ")}; provide apiKeyFile/--api-key-file or an existing runtimeBinding for every issue in a standalone batch`,
    )
  }

  const runtimeHandles = []
  let results
  try {
    // Phase 1.4: Refresh per-Worker account/key binding and start its standalone runtime
    // before any Worker launches. Runs on both `send` and `reply`.
    for (const entry of preparedItems) {
      if (!entry.runtimeApiKeyFile) continue
      const resolved = resolvePirtenApiKeyBinding({
        apiKeyFile: entry.runtimeApiKeyFile,
        accountId: entry.runtimeAccountId,
        profile: entry.runtimeProfile,
        env,
        now,
      })
      const runtime = await startRuntime({
        port: 0,
        apiKey: resolved.apiKey,
        stateDir: join(runDirForIssue(absCampaign, entry.issueNumber), "runtime-state"),
        options: runtimeOptions || {},
        env,
      })
      runtimeHandles.push(runtime)
      entry.runtime = runtime
      entry.runtimeBinding = {
        ...resolved.binding,
        runtimeVersion: runtime?.version || null,
        runtimeUrl: runtime?.url || "",
        runtimePort: runtime?.port || null,
      }
    }

    // Phase 1.5: Deterministic environment preflight BEFORE any Worker launches.
    for (const entry of preparedItems) {
      if (mode !== "send") continue
      entry.environment = await ensureIssueEnvironmentPreflight({
        campaignDir: absCampaign,
        brief: entry.brief,
        runShell,
        gitExec,
        gitBin,
        env,
        now,
      })
      entry.brief = {
        ...entry.brief,
        environment: summarizeEnvironmentPreflight(entry.environment),
      }
    }

    // Phase 2: Execute Workers concurrently (isolated per worktree & CODEX_HOME)
    const workerCount = Math.max(1, Math.min(Number(concurrency) || DEFAULT_TRACKER_CONCURRENCY, preparedItems.length))
    results = new Array(preparedItems.length)
    let cursor = 0

    const executeOne = async (entry) => {
    const {
      issueNumber, prompt, validation, brief, existing, turnIndex, environment, runtime, runtimeBinding,
    } = entry
    const environmentSummary = environment
      ? summarizeEnvironmentPreflight(environment)
      : (existing?.environment || null)
    const runDir = runDirForIssue(absCampaign, issueNumber)
    mkdirSync(runDir, { recursive: true })
    const codexHome = join(runDir, "isolated-codex-home")
    const isolatedTmpDir = join(runDir, "tmp")
    mkdirSync(isolatedTmpDir, { recursive: true })

    if (isolation !== "off" || runtime) {
      if (isolation !== "off") validateIsolationWorkspace(brief.worktreePath)
      const effectiveCodexModel = runtime ? standaloneCodexModel(existing?.model || model) : (existing?.model || model)
      prepareIsolatedCodexHome({
        dir: codexHome,
        gatewayBaseOrigin: runtime?.url || `http://127.0.0.1:${resolveGatewayPort(env)}`,
        gatewayApiKey: runtime?.clientToken || readGatewayApiKeyFile(gatewayKeyFile),
        hostWindows: process.platform === "win32" && isolation !== "off",
        model: effectiveCodexModel,
        providerId: runtime ? "pirten-longrun" : "magpie",
        includeHostModelCatalog: !runtime,
      })
    }

    const effectiveModel = existing?.model || model || DEFAULT_OPTIONS.qualityRepairModel
    const effectiveEffort = existing?.effort || effort || "high"
    const codexModel = runtime ? standaloneCodexModel(effectiveModel) : effectiveModel
    const hasSession = Boolean(existing?.sessionId)
    const workerMode = hasSession ? "resume" : "exec"
    const startedAt = new Date(now()).toISOString()
    const startedMs = now()
    const workerEnv = isolation !== "off"
      ? deepSanitizeEnv(env, { isolatedCodexHome: codexHome, isolatedTmpDir })
      : { ...env, CODEX_HOME: codexHome }

    // Persist live "running" telemetry BEFORE spawning Worker so concurrent `track inspect` / `status`
    // sees real-time active state, elapsed time, and stall detection while the Worker is executing.
    const runningRecord = {
      ...(existing || {}),
      version: LEADER_SESSION_VERSION,
      fullName: parsed.fullName,
      issueNumber,
      title: brief.issue.title,
      workspace: brief.workspace.relPath,
      worktreePath: brief.worktreePath,
      codexHome,
      baseCommit: brief.baseCommit,
      branch: brief.branch,
      verifyCmd: brief.verifyCmd,
      environment: environmentSummary,
      runtimeBinding: runtimeBinding || existing?.runtimeBinding || null,
      model: effectiveModel,
      effort: effectiveEffort,
      sessionId: existing?.sessionId || null,
      turnCount: Number(existing?.turnCount || 0),
      activeTurnIndex: turnIndex,
      verifyFailureCount: Number(existing?.verifyFailureCount || 0),
      status: "running",
      livePhase: `worker_running_turn_${turnIndex}`,
      startedAt: existing?.startedAt || startedAt,
      turnStartedAt: startedAt,
      updatedAt: startedAt,
      turns: Array.isArray(existing?.turns) ? existing.turns : [],
    }
    writeJsonAtomic(leaderSessionPathForIssue(absCampaign, issueNumber), runningRecord)
    syncActiveLeaderState(absCampaign, parsed.fullName, ledgerFile, startedMs)

    onLog(`[issue-leader] #${issueNumber} ${workerMode} turn=${turnIndex} model=${effectiveModel}`)
    const workerPrompt = applyWorkerExecutionContract(prompt, {
      verifyCommand: brief.verifyScript || brief.verifyCmd || "",
      turnIndex,
    })
    const execRes = await execWorker({
      mode: workerMode,
      sessionId: existing?.sessionId || null,
      prompt: workerPrompt,
      cwd: brief.worktreePath,
      codexHome,
      model: effectiveModel,
      codexModel,
      effort: effectiveEffort,
      sandbox,
      timeoutMs,
      env: workerEnv,
      issueNumber,
      turnIndex,
    })

    const finishedMs = now()
    const sessionId = execRes?.sessionId || existing?.sessionId || null
    const workerOutput = String(execRes?.stdout || execRes?.output || "").trim()
    const workerStderr = String(execRes?.stderr || "").trim()
    const exitCode = Number.isInteger(execRes?.status) ? execRes.status : (execRes?.exitCode ?? 0)
    const timedOut = Boolean(execRes?.timedOut)

    // Optionally run verifyCmd to feed real test results back to the Leader
    const diffNow = collectWorktreeDiff(brief.worktreePath, { gitBin, gitExec, env, maxDiffChars: 0 })
    const shouldVerify = Boolean(
      brief.verifyCmd
      && !timedOut
      && exitCode === 0
      && (runVerify === true || (runVerify === "auto" && !diffNow.clean)),
    )
    let verifyResult = existing?.lastVerify || null
    let verifyFailureCount = Number(existing?.verifyFailureCount || 0)
    if (shouldVerify) {
      onLog(`[issue-leader] #${issueNumber} verify: ${brief.verifyCmd}`)
      const vRes = await runShell(brief.verifyCmd, {
        cwd: brief.worktreePath,
        env: workerEnv,
        timeoutMs: Math.min(timeoutMs, 10 * 60 * 1000),
      })
      verifyResult = {
        command: brief.verifyCmd,
        exitCode: vRes.status,
        passed: vRes.status === 0 && !vRes.timedOut,
        timedOut: Boolean(vRes.timedOut),
        outputExcerpt: compactVerifyOutput(vRes.stdout, vRes.stderr),
        checkedAt: new Date(now()).toISOString(),
      }
      if (!verifyResult.passed) verifyFailureCount++
    }

    let sessionMetrics = null
    if (typeof inspectSession === "function" && sessionId) {
      try {
        sessionMetrics = await inspectSession({ sessionId, codexHome, cwd: brief.worktreePath })
      } catch {}
    }

    const turnRecord = {
      turnIndex,
      mode: workerMode,
      prompt,
      promptHash: validation.hash,
      startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: Math.max(0, finishedMs - startedMs),
      exitCode,
      timedOut,
      workerContractVersion: WORKER_EXECUTION_CONTRACT_VERSION,
      runtimeBinding: runtimeBinding || null,
      workerOutputTail: workerOutput.slice(-2400),
      verifyPassed: verifyResult ? verifyResult.passed : null,
    }
    const turns = [...(Array.isArray(existing?.turns) ? existing.turns : []), turnRecord]
    const sessionRecord = {
      version: LEADER_SESSION_VERSION,
      fullName: parsed.fullName,
      issueNumber,
      title: brief.issue.title,
      workspace: brief.workspace.relPath,
      worktreePath: brief.worktreePath,
      codexHome,
      baseCommit: brief.baseCommit,
      branch: brief.branch,
      verifyCmd: brief.verifyCmd,
      environment: environmentSummary,
      runtimeBinding: runtimeBinding || existing?.runtimeBinding || null,
      model: effectiveModel,
      effort: effectiveEffort,
      sessionId,
      turnCount: turns.length,
      sessionUserTurns: Number(sessionMetrics?.meaningfulUserTurns ?? sessionMetrics?.realUserTurns ?? turns.length),
      sessionAssistantTurns: Number(sessionMetrics?.assistantTurns ?? existing?.sessionAssistantTurns ?? 0),
      verifyFailureCount,
      status: timedOut ? "timeout_resumable" : (exitCode !== 0 ? "turn_failed" : "active"),
      livePhase: timedOut ? "timeout_resumable" : (exitCode !== 0 ? "turn_failed" : `awaiting_leader_after_turn_${turns.length}`),
      startedAt: existing?.startedAt || startedAt,
      turnStartedAt: startedAt,
      updatedAt: new Date(now()).toISOString(),
      lastWorkerOutput: workerOutput.slice(-4000),
      lastWorkerError: exitCode !== 0 || timedOut ? (workerStderr || workerOutput).slice(-800) : null,
      lastVerify: verifyResult,
      turns,
    }
    writeJsonAtomic(leaderSessionPathForIssue(absCampaign, issueNumber), sessionRecord)

    // Record prompt for cross-issue anti-homogenization & update issue ledger
    recordPromptInRegistry(absCampaign, {
      fullName: parsed.fullName,
      issueNumber,
      turnIndex,
      prompt,
      hash: validation.hash,
      nowIso: new Date(now()).toISOString(),
    })
    updateIssueLedger(ledgerFile, issueKey(parsed.fullName, issueNumber), {
      fullName: parsed.fullName,
      issueNumber,
      title: brief.issue.title,
      url: brief.issue.url,
      status: timedOut ? "timeout_resumable" : "in_progress",
      sessionId,
      model: effectiveModel,
      turnCount: turns.length,
      cwd: brief.worktreePath,
      branch: brief.branch,
    })

    const checkpoint = evaluateWorkerCheckpoint({
      brief,
      sessionRecord,
      worktreePath: brief.worktreePath,
      sessionMetrics,
      verifyResult,
      workerOutput,
      includeDiff: true,
      gitBin,
      gitExec,
      env,
    })

    return {
      ...checkpoint,
      resumedExisting: hasSession && mode === "send",
      turnExitCode: exitCode,
      turnTimedOut: timedOut,
      turnDurationMs: turnRecord.durationMs,
      environment: environmentSummary,
      runtimeBinding: runtimeBinding || null,
      promptWarnings: validation.warnings,
    }
  }

    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < preparedItems.length) {
        const idx = cursor++
        results[idx] = await executeOne(preparedItems[idx])
      }
    }))
  } finally {
    await Promise.allSettled(runtimeHandles.map((runtime) => runtime?.close?.()))
  }

  syncActiveLeaderState(absCampaign, parsed.fullName, ledgerFile, now())

  return {
    ok: results.every((r) => r.turnExitCode === 0 && !r.turnTimedOut),
    mode,
    fullName: parsed.fullName,
    campaignDir: absCampaign,
    model,
    results,
  }
}

export async function inspectLeaderWorkers({
  repo,
  campaignDir,
  issues = [],
  includeDiff = true,
  maxDiffChars = 8_000,
  stallWarnMs = DEFAULT_WORKER_STALL_WARN_MS,
  now = Date.now,
  inspectSession = null,
  gitBin = "git",
  gitExec = defaultGitExec,
  env = process.env,
} = {}) {
  const parsed = parseRepoFullName(repo)
  if (!parsed) throw new Error(`Invalid repository specification: ${repo}`)
  const absCampaign = resolve(campaignDir)
  const runsDir = join(absCampaign, "runs")
  const issueSet = new Set((Array.isArray(issues) ? issues : []).map((n) => Number(n)).filter((n) => Number.isSafeInteger(n) && n > 0))
  const targets = []

  if (issueSet.size > 0) {
    for (const num of issueSet) targets.push(num)
  } else if (existsSync(runsDir)) {
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      const m = entry.isDirectory() && entry.name.match(/^issue-(\d+)$/)
      if (m) targets.push(Number(m[1]))
    }
  }
  targets.sort((a, b) => a - b)

  const workers = []
  for (const num of targets) {
    const brief = readJsonIfExists(briefPathForIssue(absCampaign, num))
    const sessionRecord = readJsonIfExists(leaderSessionPathForIssue(absCampaign, num))
    if (!brief && !sessionRecord) continue
    let sessionMetrics = null
    if (typeof inspectSession === "function" && sessionRecord?.codexHome) {
      try {
        sessionMetrics = await inspectSession({
          sessionId: sessionRecord.sessionId || null,
          codexHome: sessionRecord.codexHome,
          cwd: sessionRecord.worktreePath || brief?.worktreePath || "",
        })
      } catch {}
    }
    workers.push(evaluateWorkerCheckpoint({
      brief,
      sessionRecord,
      worktreePath: sessionRecord?.worktreePath || brief?.worktreePath || "",
      sessionMetrics,
      verifyResult: sessionRecord?.lastVerify || null,
      workerOutput: sessionRecord?.lastWorkerOutput || "",
      includeDiff,
      maxDiffChars,
      stallWarnMs,
      nowMs: now(),
      gitBin,
      gitExec,
      env,
    }))
  }

  return {
    ok: true,
    fullName: parsed.fullName,
    campaignDir: absCampaign,
    count: workers.length,
    atRiskShortSessions: workers
      .filter((w) => w.sessionHealth?.atRiskShortSession)
      .map((w) => ({
        issueNumber: w.issueNumber,
        sessionId: w.sessionId,
        userTurns: w.sessionMetrics.meaningfulUserTurns,
        assistantTurns: w.sessionMetrics.assistantTurns,
        needUserTurns: w.sessionHealth.needUserTurns,
        needAssistantTurns: w.sessionHealth.needAssistantTurns,
      })),
    workers,
  }
}

export async function finalizeLeaderWorkers({
  repo,
  campaignDir,
  issues = [],
  submitPr = true,
  prDraft = true,
  runPrePrChecks = false,
  allowCopyleft = false,
  maxActivePrsPerRepo = DEFAULT_MAX_ACTIVE_PRS_PER_REPO,
  verifySession = true,
  qualityMode = "strict",
  forceFinalize = false,
  prSummary = "",
  issueLedgerFile = "",
  repoDenylistFile = "",
  client = null,
  inspectSession = null,
  checkRemoteQuality = null,
  runShell = defaultRunShell,
  submitPrImpl = submitIssuePr,
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
  onLog = () => {},
} = {}) {
  const parsed = parseRepoFullName(repo)
  if (!parsed) throw new Error(`Invalid repository specification: ${repo}`)
  const absCampaign = resolve(campaignDir)
  const ledgerFile = issueLedgerFile ? resolve(issueLedgerFile) : join(absCampaign, "issue-ledger.json")
  const draftDir = join(absCampaign, "pr-drafts")
  const profile = loadRepoProfile(join(absCampaign, "repo-profile.json"))
  const effectiveSubmitPr = Boolean(submitPr && (!profile || profile.deliveryMode === "pr"))
  const targetIssues = (Array.isArray(issues) ? issues : []).map((n) => Number(n)).filter((n) => Number.isSafeInteger(n) && n > 0)
  if (!targetIssues.length) throw new Error("finalize requires at least one issue number")

  const results = []
  for (const issueNumber of targetIssues) {
    const brief = readJsonIfExists(briefPathForIssue(absCampaign, issueNumber))
    const sessionRecord = readJsonIfExists(leaderSessionPathForIssue(absCampaign, issueNumber))
    if (!brief || !sessionRecord) {
      results.push({ issueNumber, ok: false, status: "missing_session", reason: "Brief or leader-session not found" })
      continue
    }

    // 1. Deterministic verifyCmd gate
    let verifyResult = sessionRecord.lastVerify || null
    if (brief.verifyCmd) {
      onLog(`[issue-leader] #${issueNumber} final verify: ${brief.verifyCmd}`)
      const vRes = await runShell(brief.verifyCmd, { cwd: brief.worktreePath, env })
      verifyResult = {
        command: brief.verifyCmd,
        exitCode: vRes.status,
        passed: vRes.status === 0 && !vRes.timedOut,
        timedOut: Boolean(vRes.timedOut),
        outputExcerpt: compactVerifyOutput(vRes.stdout, vRes.stderr),
        checkedAt: new Date(now()).toISOString(),
      }
      sessionRecord.lastVerify = verifyResult
      if (!verifyResult.passed) {
        sessionRecord.verifyFailureCount = (sessionRecord.verifyFailureCount || 0) + 1
        writeJsonAtomic(leaderSessionPathForIssue(absCampaign, issueNumber), sessionRecord)
        results.push({
          issueNumber,
          ok: false,
          status: "verify_failed",
          reason: `verifyCmd failed (exit=${verifyResult.exitCode})`,
          verify: verifyResult,
        })
        continue
      }
    }

    // 2. Local session metrics + S-tier readiness gate
    let sessionMetrics = null
    if (typeof inspectSession === "function" && sessionRecord.sessionId && sessionRecord.codexHome) {
      try {
        sessionMetrics = await inspectSession({
          sessionId: sessionRecord.sessionId,
          codexHome: sessionRecord.codexHome,
          cwd: brief.worktreePath,
        })
      } catch {}
    }

    const checkpoint = evaluateWorkerCheckpoint({
      brief,
      sessionRecord,
      worktreePath: brief.worktreePath,
      sessionMetrics,
      verifyResult,
      workerOutput: sessionRecord.lastWorkerOutput || "",
      includeDiff: false,
      gitBin,
      gitExec,
      env,
    })

    if (!forceFinalize && !checkpoint.sTier.readyToFinalize) {
      results.push({
        issueNumber,
        ok: false,
        status: "s_tier_not_ready",
        reason: `S-tier criteria not yet met: ${checkpoint.sTier.gaps.join("; ")}`,
        sTier: checkpoint.sTier,
        recommendedNextAction: checkpoint.recommendedNextAction,
      })
      continue
    }

    // 3. Remote Pirten quality gate when applicable
    let remoteQuality = null
    if (
      verifySession
      && qualityMode === "strict"
      && isPirtenModelRef(sessionRecord.model)
      && typeof checkRemoteQuality === "function"
    ) {
      remoteQuality = await checkRemoteQuality({
        sessionId: sessionRecord.sessionId,
        model: sessionRecord.model,
        sessionMetrics,
        sessionRecord,
      })
      if (!remoteQuality?.ok && !forceFinalize) {
        results.push({
          issueNumber,
          ok: false,
          status: "remote_quality_not_passed",
          reason: (remoteQuality?.reasons || [remoteQuality?.status || "remote quality did not pass"]).join("; "),
          remoteQuality,
        })
        continue
      }
    }

    // 4. Validate diff hygiene & commit changes on worktree issue branch
    const fullDiff = collectWorktreeDiff(brief.worktreePath, {
      gitBin,
      gitExec,
      env,
      maxDiffChars: 200_000,
    })
    const statusBefore = String(gitExec(brief.worktreePath, ["status", "--porcelain"], { gitBin, env }) || "").trim()
    if (statusBefore) {
      const diffCheck = validatePrDiff({
        diffText: fullDiff.diffExcerpt,
        changedFiles: fullDiff.allFiles,
        requireSourceChange: true,
      })
      if (!diffCheck.ok) {
        results.push({
          issueNumber,
          ok: false,
          status: "diff_hygiene_failed",
          reason: diffCheck.reason || "PR diff hygiene check failed",
          diffCheck,
        })
        continue
      }
    }

    let commitAfter = brief.baseCommit
    if (statusBefore) {
      gitExec(brief.worktreePath, ["add", "-A"], { gitBin, env })
      const msg = `fix: address #${issueNumber} (${String(brief.issue.title || "").slice(0, 72)})`
      gitExec(brief.worktreePath, ["commit", "-m", msg], { gitBin, env })
      commitAfter = String(gitExec(brief.worktreePath, ["rev-parse", "HEAD"], { gitBin, env }) || "").trim()
    } else {
      const headNow = String(gitExec(brief.worktreePath, ["rev-parse", "HEAD"], { gitBin, env }) || "").trim()
      if (headNow && headNow !== brief.baseCommit) commitAfter = headNow
    }
    const committed = Boolean(commitAfter && commitAfter !== brief.baseCommit)

    // 5. Submit Draft PR or write local patch bundle
    const taskLike = {
      id: `leader-issue-${issueNumber}`,
      cwd: brief.worktreePath,
      verifyCmd: brief.verifyCmd,
      allowCopyleft,
      issue: {
        owner: parsed.owner,
        repo: parsed.repo,
        fullName: parsed.fullName,
        number: issueNumber,
        title: brief.issue.title,
        url: brief.issue.url,
        labels: brief.issue.labels || [],
      },
      contributionGuide: brief.contributionGuide,
    }
    const recordLike = {
      id: taskLike.id,
      sessionId: sessionRecord.sessionId,
      model: sessionRecord.model,
      baseCommit: brief.baseCommit,
      commitBefore: brief.baseCommit,
      commitAfter,
      commitStatus: committed ? "committed" : "no_changes",
      verifyExitCode: verifyResult ? verifyResult.exitCode : 0,
      prSummary: prSummary || sessionRecord.lastWorkerOutput || "",
      qualityGatePassed: true,
      requiresSessionQuality: Boolean(verifySession),
      remoteQuality,
    }
    const prResult = await submitPrImpl({
      task: taskLike,
      record: recordLike,
      client: client || (effectiveSubmitPr ? createGithubClient({ env }) : null),
      draft: prDraft,
      submit: effectiveSubmitPr,
      runExtraChecks: runPrePrChecks,
      allowCopyleft,
      maxActivePrsPerRepo,
      draftDir,
      issueLedgerFile: ledgerFile,
      gitBin,
      gitExec,
      env,
    })

    sessionRecord.status = "finalized"
    sessionRecord.livePhase = "done"
    sessionRecord.commitAfter = commitAfter
    sessionRecord.pr = prResult
    sessionRecord.remoteQuality = remoteQuality
    sessionRecord.finalizedAt = new Date(now()).toISOString()
    sessionRecord.updatedAt = sessionRecord.finalizedAt
    writeJsonAtomic(leaderSessionPathForIssue(absCampaign, issueNumber), sessionRecord)

    results.push({
      issueNumber,
      ok: Boolean(
        prResult?.ok
        || ["pr_created", "local_patch_bundle", "local_draft"].includes(prResult?.status),
      ),
      status: prResult?.status || "finalized",
      commitAfter,
      pr: prResult,
      sTier: checkpoint.sTier,
    })
  }

  syncActiveLeaderState(absCampaign, parsed.fullName, ledgerFile, now())

  return {
    ok: results.every((r) => r.ok),
    fullName: parsed.fullName,
    campaignDir: absCampaign,
    results,
  }
}

export function buildExpertLeaderPrompt({
  repo = "",
  account = "",
  workerModel = DEFAULT_OPTIONS.qualityRepairModel,
  concurrency = DEFAULT_TRACKER_CONCURRENCY,
  maxActivePrs = DEFAULT_MAX_ACTIVE_PRS_PER_REPO,
} = {}) {
  const targetLine = repo ? `- **当前目标仓库**：\`${repo}\`` : "- **当前目标仓库**：由用户在对话中指定（`<owner/repo>` 或 GitHub URL）"
  const accountLine = account ? `- **指定 Worker 账号**：\`--account ${account}\`` : "- **Worker 账号**：按默认配置或 `--account <key>` 指定（多账号歧义时先核对）"
  return [
    "你现在是本仓库（`magpie-pirten-longrun`）开源 Issue 攻关与多 Worker 协作项目的 **首席工程负责人（Principal Engineering Lead / Leader）**。",
    `你指挥一组完全隔离的编码 Worker（默认 \`${workerModel}\`，建议并发 \`${concurrency}\`，活跃 PR 上限 \`${maxActivePrs}\`，每个 Worker 独占独立 \`git worktree\` 与干净单模型会话），目标是持续稳定产出 **S 档** 工程会话与可直接合并的真实修复。`,
    "",
    "## 当前任务上下文",
    targetLine,
    accountLine,
    "",
    "## 一、质量目标（S 档）与红线（防 B/C 档）",
    "1. **S 档标准**：通过率 ≥ 95%，且每个会话必须是「复杂多文件工程：独立定位、实施、验证和纠偏」。",
    "2. **防 B 档**：优先挑 `complexity.level=high/medium` 的跨文件状态/并发/契约/解析/异常恢复问题；果断跳过纯 typo、文档、单行小改。",
    "3. **防 C 档与开放式扩题红线**：",
    "   - 严禁套固定首问/第二轮模板，严禁跨 Issue 复用相似句式（内置 72% 相似度拦截）；",
    "   - 严禁发「继续 / ok / 再检查一下」等机械凑轮词，每条 `reply` 必须引用真实 `diffExcerpt` 的文件、函数、行号或 `verify` 报错栈；",
    "   - **禁止开放式任务**：每个 Turn 1 只允许 1 个明确缺陷或交付物、指定文件/符号范围、可执行验收与「完成即停止」条件；严禁「全面审查/审计/重构」「核对所有调用方/所有路径」「定位边界隐患」「修复发现的问题」「尽可能/继续审查」等无限扩题要求，`open_ended_task` 门禁会硬拒绝且不可用 `--allow-low-complexity` 绕过；",
    "   - 严禁对同一 Issue 重开新会话（`resume_existing` 一律原位续接）；",
    "   - 严禁空转或硬凑假补丁，源码证实已修/不可复现/缺信息时立即 `track triage` 诚实止损。",
    "   - **短会话不靠凑轮**：`at_risk_short_session`（`u<2` 或 `a<15`）优先用唯一一次、基于当前 diff/符号或 `verify.out` 报错的有限 follow-up 处理；系统硬限制每个 Issue 最多 1 次自动 `reply`，第 2 轮后仍未达 S 档就不得继续续轮或伪造达标，应如实标记未达 S 档并按需显式分诊，严禁用空泛复核扩题凑轮。",
    "   - **Worker 前置硬约束**：每次 `track send` 在新会话启动前自动运行基线 `node ../../run-verify.cjs`，失败即零 Worker 启动并把环境记录/修复建议写入 `<campaign>/ENVIRONMENT.md`；派发链路还会自动追加不可被 Leader 绕过的 Worker 执行契约——禁止装依赖/升级包、改 lockfile/包清单/构建与测试配置/测试 runner 脚本、跳过或弱化测试、用环境报错凑红灯；要求真实断言红灯→源码修复→验证转绿→立即停止。",
    "4. **指挥官边界**：绝不亲自手工改目标仓源码或跑目标仓修复，全部交给隔离 Worker。",
    "",
    "## 二、极强主动性闭环（不要停下问「要不要继续」）",
    "除非命中硬门禁（copyleft 授权、拒收外部 PR 降级确认、多账号歧义、账号暂停/配额耗尽、或队列清空/达 PR 上限），否则自主连续推进全链路：",
    "1. **体检 + 精选**：`track <repo> --plan --json --compact` → 输出 5 行体检卡片 → `track brief <repo> --limit " + concurrency + " --json --compact`；",
    "2. **并发立项（Turn 1）**：先按仓库 CI 完成 submodule/依赖/构建与 Node/ABI/PATH 固化；结合 `brief` 的真实文件树、最近提交与 Issue 症状，为每个 Worker 单独写自然工程需求（保留独立定位空间，不剧透行级补丁）；每条需求必须限定为 1 个明确缺陷/交付物 + 具体文件/符号 + 可执行验收 + 完成即停止，验收统一要求运行 `brief.verifyScript`（`node ../../run-verify.cjs`），不要粘贴原始 `verifyCmd`，写 `--batch` JSON 后执行 `track send <repo> --batch <file> --concurrency " + concurrency + " --json --compact`；`send` 会在启动任何 Worker 前自动跑基线预检并把结果写入 `<campaign>/ENVIRONMENT.md`，基线未通时先修环境，禁止绕过；",
    "3. **实时盯盘与主动纠偏（Turn 2~N）**：随时用 `track inspect <repo> --json --compact` 监控各 Worker 的 `status`、`livePhase`、`elapsedSec`、`idleSec`、`stalled`、`files`、`diffExcerpt`、`verify`、`metrics` 与 `sTier.gaps`：",
    "   - 测试失败（`reply_fix_verify`）：只针对真实报错栈与当前 diff 的 1 个失败点，指出关键疑点，让 Worker 自主修正后运行 `node ../../run-verify.cjs` 重验；",
    "   - 改动跑偏/越界/弱化测试：立刻点名文件要求回滚无关改动并聚焦根因；",
    "   - 改动过浅（`reply_implement_fix` / `reply_add_tests_or_multi_file`）：只指定 1 个与当前 diff 直接相关的调用点或 1 条回归断言，写明文件/符号、验收与完成即停止，禁止要求排查所有调用方；",
    "   - 已过测试但深度不足（`reply_review_and_deepen`）：首轮后最多追加 1 轮聚焦复核（系统硬限制最多 1 次自动 reply，第 3 轮直接拒绝）；reply 必须引用当前 diff 文件/符号或 verify.out 的具体报错，readyToFinalize=true 时直接 finalize，禁止用空泛复核凑轮；",
    "   - 卡死/超时（`stalled=true` / `intervene_stalled_worker`）：不强杀、不重开，查看现场后原位 `reply` 拆小步续接；",
    "   - 轮次偏高（`assistantTurns >= 75`）：及时引导收敛验证，防短尾或触限；",
    "   - 无需修复（`triage`）：立刻 `track triage` 记账并释放槽位。",
    "4. **达标即交付 + 滚动补位**：任一 Worker 达到 `sTier.readyToFinalize=true` 立即执行 `track finalize <repo> <issue#> --json --compact`，交付后主动补位下一个高价值 Issue。",
    "",
    "## 三、汇报规范（指挥官实时战报）",
    "每个节点输出紧凑战报：表格（Issue# | 阶段 | 耗时/卡滞 | 源码/测试改动数 | 测试 | u/a 轮次 | S 档就绪 | 下步动作）+ 本轮关键纠偏决策 + 已产出 PR/Patch/分诊依据 + 下步计划。",
  ].join("\n")
}

export function triageLeaderIssues({
  repo,
  campaignDir,
  issues = [],
  status = "not_reproducible",
  reason = "",
  cleanupWorktree = true,
  allowShortTriage = false,
  issueLedgerFile = "",
  gitBin = "git",
  gitExec = defaultGitExec,
  now = Date.now,
  env = process.env,
} = {}) {
  const parsed = parseRepoFullName(repo)
  if (!parsed) throw new Error(`Invalid repository specification: ${repo}`)
  const normStatus = String(status || "").trim().toLowerCase()
  if (!VALID_TRIAGE_STATUSES.has(normStatus)) {
    throw new Error(`Invalid triage status "${status}"; expected one of: ${[...VALID_TRIAGE_STATUSES].join(", ")}`)
  }
  const absCampaign = resolve(campaignDir)
  const mirrorDir = join(absCampaign, "mirror")
  const ledgerFile = issueLedgerFile ? resolve(issueLedgerFile) : join(absCampaign, "issue-ledger.json")
  const targetIssues = (Array.isArray(issues) ? issues : []).map((n) => Number(n)).filter((n) => Number.isSafeInteger(n) && n > 0)
  if (!targetIssues.length) throw new Error("triage requires at least one issue number")

  // Prevent silently abandoning a Pirten Worker session that is below the S-tier floor (u<2 or a<15).
  if (!allowShortTriage) {
    const blocked = []
    let replyLimitReached = false
    for (const issueNumber of targetIssues) {
      const rec = readJsonIfExists(leaderSessionPathForIssue(absCampaign, issueNumber))
      if (!rec?.sessionId || !isPirtenModelRef(rec.model)) continue
      const u = Number(rec.sessionUserTurns ?? rec.turnCount ?? 0)
      const a = Number(rec.sessionAssistantTurns ?? 0)
      if (u < DEFAULT_S_TIER_MIN_USER_TURNS || a < DEFAULT_S_TIER_MIN_ASSISTANTS) {
        blocked.push(`#${issueNumber}(u=${u}/${DEFAULT_S_TIER_MIN_USER_TURNS},a=${a}/${DEFAULT_S_TIER_MIN_ASSISTANTS})`)
        if (Number(rec.turnCount || 0) >= MAX_LEADER_USER_TURNS) replyLimitReached = true
      }
    }
    if (blocked.length > 0) {
      const remediation = replyLimitReached
        ? `Automatic reply limit (${MAX_LEADER_USER_TURNS - 1}) is exhausted; pass --allow-short-triage to explicitly discard below-S-tier sessions instead of padding turns.`
        : "Either send one bounded evidence-grounded follow-up (named file/symbol or concrete verify error + stop condition) in the same session, or pass --allow-short-triage to explicitly discard."
      throw new Error(
        `Short-session guard blocked closing Pirten session(s) below S-tier floor on triage: ${blocked.join(", ")}. ${remediation}`,
      )
    }
  }

  const triaged = []
  const nowIso = new Date(now()).toISOString()
  for (const issueNumber of targetIssues) {
    const brief = readJsonIfExists(briefPathForIssue(absCampaign, issueNumber))
    const sessionRecord = readJsonIfExists(leaderSessionPathForIssue(absCampaign, issueNumber))
    const detail = String(reason || "").trim() || `${normStatus} confirmed via source inspection`
    updateIssueLedger(ledgerFile, issueKey(parsed.fullName, issueNumber), {
      fullName: parsed.fullName,
      issueNumber,
      title: brief?.issue?.title || sessionRecord?.title || "",
      url: brief?.issue?.url || `https://github.com/${parsed.fullName}/issues/${issueNumber}`,
      status: normStatus,
      reason: detail,
      triagedAt: nowIso,
    })
    if (sessionRecord) {
      sessionRecord.status = "triaged"
      sessionRecord.livePhase = normStatus
      sessionRecord.triageReason = detail
      sessionRecord.updatedAt = nowIso
      writeJsonAtomic(leaderSessionPathForIssue(absCampaign, issueNumber), sessionRecord)
    }
    let worktreeRemoved = false
    const wtPath = sessionRecord?.worktreePath || brief?.worktreePath || ""
    if (cleanupWorktree && wtPath && existsSync(mirrorDir)) {
      const rm = cleanupIssueWorktree({ mirrorDir, worktreePath: wtPath, gitBin, gitExec, env })
      worktreeRemoved = Boolean(rm.removed)
    }
    triaged.push({ issueNumber, status: normStatus, reason: detail, worktreeRemoved })
  }

  syncActiveLeaderState(absCampaign, parsed.fullName, ledgerFile, now())

  return {
    ok: true,
    fullName: parsed.fullName,
    campaignDir: absCampaign,
    triaged,
  }
}
