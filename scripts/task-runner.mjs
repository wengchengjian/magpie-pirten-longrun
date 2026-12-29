#!/usr/bin/env node
// Local multi-repo Codex batch task runner.
// Runs user-authored tasks from a JSON manifest in-place across local repositories,
// with per-repo mutual exclusion, resumable state, optional verification commands,
// rate-limit backoff, and Markdown diff reporting.

import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { DEFAULT_OPTIONS } from "../src/options.mjs"

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_COOLDOWN_MS = 60_000
const MAX_COOLDOWN_MS = 300_000
const DEFAULT_MAX_RETRIES = 2
const MAX_CONCURRENCY = 8
const SKIP_SCAN_DIRS = new Set([
  ".git", "node_modules", "target", "dist", "build", "out", ".next", ".nuxt",
  ".venv", "venv", "__pycache__", "vendor", ".cache", ".turbo", ".parcel-cache",
])
const PRESETS = Object.freeze(["audit", "tests", "hygiene"])
const SESSION_ID_RE = /session id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
const RATE_LIMIT_RE = /\b429\b|too many requests|rate[- ]?limit|503\s+service|502\s+bad gateway|upstream_unavailable/i
const AUTH_ERROR_RE = /\b401\b|\b403\b|unauthorized|sign_in_required|invalid api key|forbidden/i

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const isObject = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v))

function normalizeCwdKey(dir) {
  const abs = resolve(dir)
  return process.platform === "win32" ? abs.toLowerCase() : abs
}

export function resolveWindowsCmdShim(cmdPath) {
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

export function resolveExecutable(bin) {
  if (process.platform !== "win32") return { bin, prefixArgs: [], shell: false, nodePath: "" }
  const raw = String(bin || "").trim()
  if (!raw) return { bin: raw, prefixArgs: [], shell: false, nodePath: "" }
  const candidates = []
  if (/[\\/]/.test(raw) || /\.(?:exe|cmd|bat|com)$/i.test(raw)) {
    candidates.push(raw)
    if (!/\.[a-z0-9]+$/i.test(raw)) candidates.push(`${raw}.exe`, `${raw}.cmd`, `${raw}.bat`)
  } else {
    const found = spawnSync("where.exe", [raw], { encoding: "utf8", timeout: 5_000 })
    if (found.status === 0 && found.stdout) {
      candidates.push(...found.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
    }
  }
  const exe = candidates.find((p) => /\.exe$/i.test(p) && existsSync(p))
  if (exe) return { bin: exe, prefixArgs: [], shell: false, nodePath: "" }
  const cmd = candidates.find((p) => /\.(?:cmd|bat)$/i.test(p) && existsSync(p))
  if (cmd) {
    const shim = resolveWindowsCmdShim(cmd)
    if (shim) return { bin: shim.bin, prefixArgs: shim.prefixArgs, shell: false, nodePath: shim.nodePath }
    return { bin: cmd, prefixArgs: [], shell: true, nodePath: "" }
  }
  return { bin: raw, prefixArgs: [], shell: false, nodePath: "" }
}

export function runProcessAsync(bin, args, { cwd, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise) => {
    const resolved = resolveExecutable(bin)
    const childEnv = resolved.nodePath
      ? { ...env, NODE_PATH: resolved.nodePath }
      : env
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolvePromise(result)
    }

    let child
    try {
      child = spawn(resolved.bin, [...resolved.prefixArgs, ...args], {
        cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        ...(resolved.shell ? { shell: true } : {}),
      })
    } catch (error) {
      finish({ status: null, stdout: "", stderr: String(error?.message || error), error, timedOut: false })
      return
    }

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          try { child.kill("SIGTERM") } catch {}
          setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 5_000).unref?.()
        }, timeoutMs)
      : null
    timer?.unref?.()

    child.stdout?.on("data", (chunk) => { stdout += chunk.toString("utf8") })
    child.stderr?.on("data", (chunk) => { stderr += chunk.toString("utf8") })
    child.on("error", (error) => finish({ status: null, stdout, stderr: `${stderr}\n${error.message}`.trim(), error, timedOut }))
    child.on("close", (code) => finish({ status: code, stdout, stderr, error: null, timedOut }))
  })
}

export function runShellCommandAsync(command, { cwd, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const isWin = process.platform === "win32"
  const bin = isWin ? (process.env.ComSpec || "cmd.exe") : "/bin/sh"
  const args = isWin ? ["/d", "/s", "/c", command] : ["-lc", command]
  return runProcessAsync(bin, args, { cwd, env, timeoutMs })
}

export function parseSessionId(output) {
  const match = String(output || "").match(SESSION_ID_RE)
  return match ? match[1] : null
}

export function classifyFailure(result) {
  if (result.timedOut) return "timeout"
  const combined = `${result.stdout || ""}\n${result.stderr || ""}`
  if (AUTH_ERROR_RE.test(combined)) return "auth_error"
  if (RATE_LIMIT_RE.test(combined)) return "rate_limit"
  return "error"
}

export function buildCodexExecArgs({ prompt, model, effort, sandbox, extraArgs = [] }) {
  const args = ["exec", "--skip-git-repo-check"]
  if (model) args.push("-m", model)
  if (effort) args.push("--effort", effort)
  if (sandbox) args.push("--sandbox", sandbox)
  if (Array.isArray(extraArgs) && extraArgs.length) args.push(...extraArgs)
  args.push(prompt)
  return args
}

export function buildCodexResumeArgs({ sessionId, prompt, model, effort, extraArgs = [] }) {
  const args = ["exec", "resume", sessionId, "--skip-git-repo-check"]
  if (model) args.push("-m", model)
  if (effort) args.push("--effort", effort)
  if (Array.isArray(extraArgs) && extraArgs.length) args.push(...extraArgs)
  args.push(prompt)
  return args
}

export function parseManifest(raw, { manifestDir = process.cwd(), cliDefaults = {} } = {}) {
  if (!isObject(raw)) throw new Error("Task manifest must be a JSON object")
  const defaults = isObject(raw.defaults) ? raw.defaults : {}
  const list = Array.isArray(raw.tasks) ? raw.tasks : null
  if (!list || list.length === 0) throw new Error("Task manifest must contain a non-empty 'tasks' array")

  const seenIds = new Set()
  const tasks = []
  for (let i = 0; i < list.length; i++) {
    const entry = list[i]
    if (!isObject(entry)) throw new Error(`tasks[${i}] must be an object`)
    const id = String(entry.id ?? "").trim()
    if (!id) throw new Error(`tasks[${i}].id must be a non-empty string`)
    if (seenIds.has(id)) throw new Error(`Duplicate task id "${id}"`)
    seenIds.add(id)

    const rawCwd = String(entry.cwd ?? defaults.cwd ?? "").trim()
    if (!rawCwd) throw new Error(`Task "${id}" must specify a 'cwd' directory`)
    const cwd = resolve(manifestDir, rawCwd)

    const prompt = String(entry.prompt ?? "").trim()
    if (!prompt) throw new Error(`Task "${id}" must specify a non-empty 'prompt'`)

    const followUpPrompt = entry.followUpPrompt !== undefined
      ? String(entry.followUpPrompt).trim()
      : (defaults.followUpPrompt !== undefined ? String(defaults.followUpPrompt).trim() : "")

    const verifyCmd = entry.verifyCmd !== undefined
      ? String(entry.verifyCmd).trim()
      : (defaults.verifyCmd !== undefined ? String(defaults.verifyCmd).trim() : "")

    const model = String(entry.model ?? cliDefaults.model ?? defaults.model ?? DEFAULT_OPTIONS.qualityRepairModel).trim()
    const effort = String(entry.effort ?? cliDefaults.effort ?? defaults.effort ?? "high").trim()
    const sandbox = String(entry.sandbox ?? cliDefaults.sandbox ?? defaults.sandbox ?? "").trim()
    const timeoutMs = Number(entry.timeoutMs ?? cliDefaults.timeoutMs ?? defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000) {
      throw new Error(`Task "${id}" has invalid timeoutMs: ${timeoutMs}`)
    }

    tasks.push({
      id,
      cwd,
      prompt,
      followUpPrompt: followUpPrompt || null,
      verifyCmd: verifyCmd || null,
      model,
      effort,
      sandbox: sandbox || null,
      timeoutMs,
    })
  }
  return { defaults, tasks }
}

export function loadState(stateFile) {
  if (!existsSync(stateFile)) return { version: 1, tasks: {} }
  const parsed = JSON.parse(readFileSync(stateFile, "utf8"))
  if (!isObject(parsed) || !isObject(parsed.tasks)) {
    throw new Error(`Invalid state file: ${stateFile}`)
  }
  return parsed
}

export function saveStateAtomic(stateFile, state) {
  mkdirSync(dirname(stateFile), { recursive: true })
  const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8")
  renameSync(tmp, stateFile)
}

function captureGitDiffStat(cwd) {
  const result = spawnSync("git", ["-C", cwd, "diff", "--stat"], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "ignore"],
  })
  if (result.status !== 0) return ""
  return String(result.stdout || "").trim()
}

function isRepoClean(cwd) {
  const result = spawnSync("git", ["-C", cwd, "status", "--porcelain"], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "ignore"],
  })
  return result.status === 0 && !String(result.stdout || "").trim()
}

export function detectProjectStack(repoDir) {
  const pkgPath = join(repoDir, "package.json")
  if (existsSync(pkgPath)) {
    let verifyCmd = null
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
      const testScript = typeof pkg?.scripts?.test === "string" ? pkg.scripts.test.trim() : ""
      if (testScript && !/no test specified/i.test(testScript)) {
        verifyCmd = existsSync(join(repoDir, "pnpm-lock.yaml"))
          ? "pnpm test"
          : existsSync(join(repoDir, "bun.lock")) || existsSync(join(repoDir, "bun.lockb"))
            ? "bun test"
            : "npm test"
      }
    } catch {}
    return { stack: "node", verifyCmd }
  }
  if (existsSync(join(repoDir, "Cargo.toml"))) {
    return { stack: "rust", verifyCmd: "cargo test" }
  }
  if (existsSync(join(repoDir, "go.mod"))) {
    return { stack: "go", verifyCmd: "go test ./..." }
  }
  if (existsSync(join(repoDir, "pyproject.toml")) || existsSync(join(repoDir, "pytest.ini"))) {
    return { stack: "python", verifyCmd: "pytest" }
  }
  return { stack: "generic", verifyCmd: null }
}

export function discoverLocalRepos(rootDir, {
  maxDepth = 2,
  exclude = [],
  cleanOnly = false,
  cleanChecker = isRepoClean,
} = {}) {
  const absRoot = resolve(rootDir)
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new Error(`scan-repos directory does not exist: ${absRoot}`)
  }
  const needles = exclude.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)
  const matchesExclude = (dir) => {
    if (!needles.length) return false
    const rel = (relative(absRoot, dir) || basename(dir)).toLowerCase()
    const base = basename(dir).toLowerCase()
    return needles.some((n) => rel.includes(n) || base.includes(n))
  }

  const found = []
  const walk = (dir, depth) => {
    if (existsSync(join(dir, ".git"))) {
      if (matchesExclude(dir)) return
      if (cleanOnly && !cleanChecker(dir)) return
      const detected = detectProjectStack(dir)
      found.push({
        name: basename(dir),
        cwd: dir,
        stack: detected.stack,
        verifyCmd: detected.verifyCmd,
      })
      return
    }
    if (depth >= maxDepth) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (SKIP_SCAN_DIRS.has(entry.name)) continue
      walk(join(dir, entry.name), depth + 1)
    }
  }
  walk(absRoot, 0)
  return found
}

function slugifyTaskId(raw) {
  return String(raw || "repo")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "repo"
}

export function buildPresetTasks(repos, { preset = "audit", cliDefaults = {} } = {}) {
  if (!PRESETS.includes(preset)) {
    throw new Error(`Unknown preset "${preset}"; expected one of: ${PRESETS.join(", ")}`)
  }
  const usedIds = new Set()
  const model = String(cliDefaults.model ?? DEFAULT_OPTIONS.qualityRepairModel).trim()
  const effort = String(cliDefaults.effort ?? "high").trim()
  const timeoutMs = Number(cliDefaults.timeoutMs ?? DEFAULT_TIMEOUT_MS)

  return repos.map((repo) => {
    const baseId = `${slugifyTaskId(repo.name)}-${preset}`
    let id = baseId
    let suffix = 2
    while (usedIds.has(id)) id = `${baseId}-${suffix++}`
    usedIds.add(id)

    const verifyHint = repo.verifyCmd ? `，并运行 \`${repo.verifyCmd}\` 确认全部通过` : ""
    if (preset === "audit") {
      return {
        id,
        cwd: repo.cwd,
        prompt: `只读审查当前 ${repo.stack} 仓库（${repo.name}）的核心源码、配置与测试：定位真实的功能/并发/错误处理/性能隐患，按严重程度列出文件路径、行号与复现条件。不要修改文件，不要提交。`,
        followUpPrompt: "基于刚才的审查结论，请收敛出最值得优先修复的 2 项问题，给出最小改动方案、对应验收测试思路与回归风险。不要修改文件。",
        verifyCmd: null,
        model,
        effort,
        sandbox: cliDefaults.sandbox || "read-only",
        timeoutMs,
      }
    }
    if (preset === "tests") {
      return {
        id,
        cwd: repo.cwd,
        prompt: `检查当前 ${repo.stack} 仓库（${repo.name}）核心模块的测试覆盖薄弱点，挑选 1 个高价值模块补齐边界与异常路径单元测试${verifyHint}。保持改动聚焦，不改无关代码。`,
        followUpPrompt: `请对照当前 \`git diff\` 复核刚才新增的测试：确认断言真实有效、未引入脆弱依赖，并补充说明仍需关注的边界风险${verifyHint}。`,
        verifyCmd: repo.verifyCmd || null,
        model,
        effort,
        sandbox: cliDefaults.sandbox || null,
        timeoutMs,
      }
    }
    return {
      id,
      cwd: repo.cwd,
      prompt: `排查当前 ${repo.stack} 仓库（${repo.name}）中的构建/类型/lint 警告、未处理异常路径或资源泄漏隐患，实施最小化安全修复${verifyHint}。不要做无关大重构。`,
      followUpPrompt: `请复核当前 \`git diff\`，确认没有改变对外行为或引入回归风险，并列出最小回退步骤${verifyHint}。`,
      verifyCmd: repo.verifyCmd || null,
      model,
      effort,
      sandbox: cliDefaults.sandbox || null,
      timeoutMs,
    }
  })
}

export function renderMarkdownReport({ manifestPath, state, tasks, startedAt, finishedAt }) {
  const lines = [
    "# Codex Multi-Repo Task Runner Report",
    "",
    `- Manifest: \`${manifestPath}\``,
    `- Started: ${startedAt}`,
    `- Finished: ${finishedAt}`,
    "",
    "| Task ID | Status | Repo (`cwd`) | Session ID | Verify | Duration |",
    "| :--- | :--- | :--- | :--- | :--- | ---: |",
  ]
  for (const task of tasks) {
    const rec = state.tasks[task.id] || { status: "pending" }
    const session = rec.sessionId ? `\`${rec.sessionId}\`` : "—"
    const verify = rec.verifyExitCode === undefined || rec.verifyExitCode === null
      ? "—"
      : rec.verifyExitCode === 0 ? "PASS" : `FAIL (${rec.verifyExitCode})`
    const dur = Number.isFinite(rec.durationMs) ? `${(rec.durationMs / 1000).toFixed(1)}s` : "—"
    lines.push(`| \`${task.id}\` | ${rec.status} | \`${task.cwd}\` | ${session} | ${verify} | ${dur} |`)
  }
  lines.push("")
  for (const task of tasks) {
    const rec = state.tasks[task.id]
    if (!rec) continue
    lines.push(`## ${task.id} (${rec.status})`)
    if (rec.sessionId) {
      lines.push(`- Resume in Codex: \`codex resume ${rec.sessionId}\``)
    }
    if (rec.error) {
      lines.push(`- Error: ${rec.error}`)
    }
    if (rec.gitDiffStat) {
      lines.push("", "```text", rec.gitDiffStat, "```")
    }
    lines.push("")
  }
  return lines.join("\n")
}

export function createSampleManifest() {
  return {
    defaults: {
      model: DEFAULT_OPTIONS.qualityRepairModel,
      effort: "high",
      timeoutMs: DEFAULT_TIMEOUT_MS,
    },
    tasks: [
      {
        id: "repo-a-unit-tests",
        cwd: "D:\\workspace\\my-repo-a",
        prompt: "检查当前仓库核心模块的边界条件，补齐缺失的单元测试并运行测试确认通过。",
        followUpPrompt: "请复核刚才新增的测试与代码改动，总结最值得关注的回归风险；如发现问题直接修复并重跑测试。",
        verifyCmd: "npm test",
      },
      {
        id: "repo-b-refactor",
        cwd: "D:\\workspace\\my-repo-b",
        prompt: "排查并修复构建或类型检查中的告警，保持行为不变并运行全量验证。",
        verifyCmd: "npm test",
      },
    ],
  }
}

export async function runTasks({
  manifestPath,
  tasks,
  stateFile,
  reportFile,
  apply = false,
  concurrency = 1,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryFailed = false,
  onlyIds = null,
  codexBin = "codex",
  execRunner = runProcessAsync,
  shellRunner = runShellCommandAsync,
  diffReader = captureGitDiffStat,
  onLog = () => {},
} = {}) {
  const startedAt = new Date().toISOString()
  const state = stateFile ? loadState(stateFile) : { version: 1, tasks: {} }
  const persist = () => {
    if (stateFile) saveStateAtomic(stateFile, state)
  }

  const selected = tasks.filter((t) => !onlyIds || onlyIds.has(t.id))
  const planned = []
  const skipped = []

  for (const task of selected) {
    const prev = state.tasks[task.id]
    const dirExists = existsSync(task.cwd) && statSync(task.cwd).isDirectory()
    if (!dirExists) {
      skipped.push({ id: task.id, reason: `cwd does not exist: ${task.cwd}` })
      continue
    }
    if (prev?.status === "done") {
      skipped.push({ id: task.id, reason: "already done" })
      continue
    }
    if (prev?.status === "failed" && !retryFailed) {
      skipped.push({ id: task.id, reason: "previously failed (pass --retry-failed to re-run)" })
      continue
    }
    planned.push(task)
  }

  if (!apply) {
    return {
      mode: "dry-run",
      startedAt,
      finishedAt: new Date().toISOString(),
      total: selected.length,
      wouldRun: planned.map((t) => ({
        id: t.id,
        cwd: t.cwd,
        model: t.model,
        effort: t.effort,
        hasFollowUp: Boolean(t.followUpPrompt),
        hasVerify: Boolean(t.verifyCmd),
      })),
      skipped,
      done: 0,
      failed: 0,
      abortedAuth: false,
    }
  }

  const maxWorkers = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(concurrency) || 1))
  const repoLocks = new Map()
  let cooldownUntil = 0
  let rateLimitStreak = 0
  let authAborted = false
  let doneCount = 0
  let failedCount = 0

  const withRepoLock = async (cwd, fn) => {
    const key = normalizeCwdKey(cwd)
    const prev = repoLocks.get(key) || Promise.resolve()
    let release
    const gate = new Promise((r) => { release = r })
    repoLocks.set(key, prev.then(() => gate))
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  const waitCooldownIfNeeded = async () => {
    const wait = cooldownUntil - Date.now()
    if (wait > 0) {
      onLog(`[task-runner] rate-limit cooldown: waiting ${Math.ceil(wait / 1000)}s`)
      await sleep(wait)
    }
  }

  const runCodexWithBackoff = async (args, { cwd, timeoutMs, taskId, stage }) => {
    let attempt = 0
    for (;;) {
      if (authAborted) {
        return { status: 1, stdout: "", stderr: "Aborted due to upstream authentication error (401/403)", aborted: true }
      }
      await waitCooldownIfNeeded()
      attempt++
      onLog(`[task-runner] ${taskId} (${stage}, attempt ${attempt}) -> ${cwd}`)
      const result = await execRunner(codexBin, args, { cwd, timeoutMs })
      if (result.status === 0) {
        rateLimitStreak = 0
        return result
      }
      const kind = classifyFailure(result)
      if (kind === "auth_error") {
        authAborted = true
        onLog(`[task-runner] ${taskId} hit auth error (401/403); halting remaining tasks`)
        return result
      }
      if (kind === "rate_limit" && attempt <= maxRetries) {
        rateLimitStreak = Math.min(4, rateLimitStreak + 1)
        const waitMs = Math.min(MAX_COOLDOWN_MS, cooldownMs * (2 ** (rateLimitStreak - 1)))
        cooldownUntil = Math.max(cooldownUntil, Date.now() + waitMs)
        onLog(`[task-runner] ${taskId} hit 429/rate-limit; backing off ${Math.ceil(waitMs / 1000)}s`)
        continue
      }
      return result
    }
  }

  const executeOne = async (task) => withRepoLock(task.cwd, async () => {
    if (authAborted) {
      skipped.push({ id: task.id, reason: "halted after upstream auth error" })
      return
    }
    const startMs = Date.now()
    const prev = state.tasks[task.id] || {}
    const record = {
      ...prev,
      id: task.id,
      cwd: task.cwd,
      model: task.model,
      status: "running",
      startedAt: new Date(startMs).toISOString(),
      attempts: (prev.attempts || 0) + 1,
      error: null,
    }
    state.tasks[task.id] = record
    persist()

    try {
      let sessionId = prev.sessionId || null
      // Stage 1: run fresh codex exec unless Stage 1 already succeeded on an earlier interrupted run
      if (prev.stage !== "turn1_done" || !sessionId) {
        const execArgs = buildCodexExecArgs({
          prompt: task.prompt,
          model: task.model,
          effort: task.effort,
          sandbox: task.sandbox,
        })
        const res1 = await runCodexWithBackoff(execArgs, {
          cwd: task.cwd,
          timeoutMs: task.timeoutMs,
          taskId: task.id,
          stage: "turn1",
        })
        sessionId = parseSessionId(`${res1.stdout}\n${res1.stderr}`) || sessionId
        record.sessionId = sessionId
        if (res1.status !== 0) {
          throw new Error(`turn1 failed (exit=${res1.status}): ${(res1.stderr || res1.stdout || "unknown error").trim().slice(-300)}`)
        }
        record.stage = "turn1_done"
        persist()
      }

      // Stage 2 (optional, user-authored followUpPrompt): resume same session for review/verification
      if (task.followUpPrompt) {
        if (!sessionId) {
          throw new Error("turn1 succeeded but no Codex session id was parsed for followUpPrompt")
        }
        const resumeArgs = buildCodexResumeArgs({
          sessionId,
          prompt: task.followUpPrompt,
          model: task.model,
          effort: task.effort,
        })
        const res2 = await runCodexWithBackoff(resumeArgs, {
          cwd: task.cwd,
          timeoutMs: task.timeoutMs,
          taskId: task.id,
          stage: "followUp",
        })
        if (res2.status !== 0) {
          throw new Error(`followUp failed (exit=${res2.status}): ${(res2.stderr || res2.stdout || "unknown error").trim().slice(-300)}`)
        }
        record.stage = "followup_done"
        persist()
      }

      // Optional verification command
      if (task.verifyCmd) {
        onLog(`[task-runner] ${task.id} verifying: ${task.verifyCmd}`)
        const vRes = await shellRunner(task.verifyCmd, { cwd: task.cwd, timeoutMs: task.timeoutMs })
        record.verifyExitCode = vRes.status
        if (vRes.status !== 0) {
          throw new Error(`verifyCmd failed (exit=${vRes.status}): ${(vRes.stderr || vRes.stdout || "").trim().slice(-300)}`)
        }
      }

      record.gitDiffStat = diffReader(task.cwd)
      record.status = "done"
      record.finishedAt = new Date().toISOString()
      record.durationMs = Date.now() - startMs
      doneCount++
      persist()
      onLog(`[task-runner] ${task.id} DONE (${(record.durationMs / 1000).toFixed(1)}s, session=${sessionId || "unknown"})`)
    } catch (error) {
      record.status = "failed"
      record.error = String(error?.message || error)
      record.finishedAt = new Date().toISOString()
      record.durationMs = Date.now() - startMs
      record.gitDiffStat = diffReader(task.cwd)
      failedCount++
      persist()
      onLog(`[task-runner] ${task.id} FAILED: ${record.error}`)
    }
  })

  let cursor = 0
  const workers = Array.from({ length: Math.min(maxWorkers, planned.length) }, async () => {
    while (cursor < planned.length) {
      const idx = cursor++
      await executeOne(planned[idx])
    }
  })
  await Promise.all(workers)

  const finishedAt = new Date().toISOString()
  if (reportFile) {
    mkdirSync(dirname(reportFile), { recursive: true })
    writeFileSync(reportFile, renderMarkdownReport({ manifestPath: manifestPath || "", state, tasks: selected, startedAt, finishedAt }), "utf8")
  }

  return {
    mode: "apply",
    startedAt,
    finishedAt,
    total: selected.length,
    done: doneCount,
    failed: failedCount,
    skipped,
    abortedAuth: authAborted,
    stateFile: stateFile || null,
    reportFile: reportFile || null,
  }
}

export function parseCliArgs(argv) {
  const opts = {
    tasks: null,
    scanRepos: null,
    preset: "audit",
    exclude: [],
    cleanOnly: false,
    maxDepth: 2,
    limit: null,
    out: null,
    initSample: null,
    state: null,
    report: null,
    apply: false,
    concurrency: 1,
    model: null,
    effort: null,
    sandbox: null,
    timeoutMs: null,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    maxRetries: DEFAULT_MAX_RETRIES,
    retryFailed: false,
    only: null,
    codex: process.env.CODEX_BIN || "codex",
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[++i]
    }
    if (arg === "-h" || arg === "--help") opts.help = true
    else if (arg === "--tasks") opts.tasks = next()
    else if (arg === "--scan-repos") opts.scanRepos = next()
    else if (arg === "--preset") opts.preset = next().trim()
    else if (arg === "--exclude") opts.exclude.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    else if (arg === "--clean-only") opts.cleanOnly = true
    else if (arg === "--max-depth") opts.maxDepth = Number(next())
    else if (arg === "--limit") opts.limit = Number(next())
    else if (arg === "--out") opts.out = next()
    else if (arg === "--init-sample") opts.initSample = next()
    else if (arg === "--state") opts.state = next()
    else if (arg === "--report") opts.report = next()
    else if (arg === "--apply") opts.apply = true
    else if (arg === "--concurrency") opts.concurrency = Number(next())
    else if (arg === "--model") opts.model = next()
    else if (arg === "--effort") opts.effort = next()
    else if (arg === "--sandbox") opts.sandbox = next()
    else if (arg === "--timeout-ms") opts.timeoutMs = Number(next())
    else if (arg === "--cooldown-ms") opts.cooldownMs = Number(next())
    else if (arg === "--max-retries") opts.maxRetries = Number(next())
    else if (arg === "--retry-failed") opts.retryFailed = true
    else if (arg === "--only") opts.only = new Set(next().split(",").map((s) => s.trim()).filter(Boolean))
    else if (arg === "--codex") opts.codex = next()
    else if (arg === "--json") opts.json = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  return opts
}

function printHelp() {
  console.log(`Usage:
  node scripts/task-runner.mjs --init-sample tasks.json
  node scripts/task-runner.mjs --tasks tasks.json [--apply] [--concurrency 2]
  node scripts/task-runner.mjs --scan-repos <rootDir> [--preset audit|tests|hygiene] [--exclude a,b] [--out tasks.json]
  node scripts/task-runner.mjs --scan-repos <rootDir> [--preset audit|tests|hygiene] [--apply] [--concurrency 2]

Options:
  --tasks <file>        Path to JSON task manifest
  --scan-repos <dir>    Auto-discover local git repos under <dir> and build preset tasks
  --preset <name>       Preset for --scan-repos: audit (read-only) | tests | hygiene (default: audit)
  --exclude <a,b>       Skip repos whose name or relative path contains any term (repeatable)
  --clean-only          With --scan-repos, skip repos with uncommitted git changes
  --max-depth <N>       Max directory depth for --scan-repos (default: 2)
  --limit <N>           Cap number of discovered tasks
  --out <file>          Write auto-generated manifest from --scan-repos to <file> and exit
  --init-sample <file>  Write a starter tasks.json template and exit
  --apply               Execute tasks (default is dry-run)
  --concurrency <N>     Max parallel tasks across distinct repos (default: 1, max: 8)
  --model <ref>         Override default Codex model (default: ${DEFAULT_OPTIONS.qualityRepairModel})
  --effort <level>      Override default reasoning effort (default: high)
  --sandbox <mode>      Optional Codex sandbox mode (read-only | workspace-write | danger-full-access)
  --timeout-ms <ms>     Per-stage timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
  --cooldown-ms <ms>    Initial backoff on 429/rate-limit (default: ${DEFAULT_COOLDOWN_MS})
  --max-retries <N>     Retries on 429/rate-limit (default: ${DEFAULT_MAX_RETRIES})
  --retry-failed        Re-run previously failed tasks in state file
  --only <id1,id2>      Run only matching task IDs
  --state <file>        Checkpoint state file path (default: <baseDir>/.task-runner-state.json)
  --report <file>       Markdown report output path (default: <baseDir>/task-runner-report.md)
  --codex <bin>         Codex CLI binary path (default: codex)
  --json                Output JSON summary
`)
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }
  if (opts.initSample) {
    const outPath = resolve(opts.initSample)
    if (existsSync(outPath)) {
      throw new Error(`Refusing to overwrite existing file: ${outPath}`)
    }
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(createSampleManifest(), null, 2) + "\n", "utf8")
    console.log(`Sample manifest written to ${outPath}`)
    return
  }
  if (!opts.tasks && !opts.scanRepos) {
    printHelp()
    process.exitCode = 1
    return
  }
  const cliDefaults = {
    model: opts.model ?? undefined,
    effort: opts.effort ?? undefined,
    sandbox: opts.sandbox ?? undefined,
    timeoutMs: opts.timeoutMs ?? undefined,
  }
  let tasks = []
  let manifestPath = ""
  let baseDir = process.cwd()

  if (opts.scanRepos) {
    const scanRoot = resolve(opts.scanRepos)
    baseDir = scanRoot
    manifestPath = `scan:${scanRoot} (preset=${opts.preset})`
    const repos = discoverLocalRepos(scanRoot, {
      maxDepth: Number.isSafeInteger(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : 2,
      exclude: opts.exclude,
      cleanOnly: opts.cleanOnly,
    })
    tasks = buildPresetTasks(repos, { preset: opts.preset, cliDefaults })
    if (Number.isSafeInteger(opts.limit) && opts.limit > 0) {
      tasks = tasks.slice(0, opts.limit)
    }
    if (opts.out) {
      const outPath = resolve(opts.out)
      mkdirSync(dirname(outPath), { recursive: true })
      const generated = {
        defaults: {
          model: cliDefaults.model ?? DEFAULT_OPTIONS.qualityRepairModel,
          effort: cliDefaults.effort ?? "high",
          timeoutMs: cliDefaults.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        },
        tasks: tasks.map(({ id, cwd, prompt, followUpPrompt, verifyCmd, sandbox }) => ({
          id,
          cwd,
          prompt,
          ...(followUpPrompt ? { followUpPrompt } : {}),
          ...(verifyCmd ? { verifyCmd } : {}),
          ...(sandbox ? { sandbox } : {}),
        })),
      }
      writeFileSync(outPath, JSON.stringify(generated, null, 2) + "\n", "utf8")
      console.log(`Generated ${tasks.length} ${opts.preset} task(s) from ${scanRoot} -> ${outPath}`)
      return
    }
  } else {
    manifestPath = resolve(opts.tasks)
    baseDir = dirname(manifestPath)
    const raw = JSON.parse(readFileSync(manifestPath, "utf8"))
    tasks = parseManifest(raw, { manifestDir: baseDir, cliDefaults }).tasks
  }

  const stateFile = resolve(opts.state || join(baseDir, ".task-runner-state.json"))
  const reportFile = resolve(opts.report || join(baseDir, "task-runner-report.md"))
  const summary = await runTasks({
    manifestPath,
    tasks,
    stateFile,
    reportFile,
    apply: opts.apply,
    concurrency: opts.concurrency,
    cooldownMs: opts.cooldownMs,
    maxRetries: opts.maxRetries,
    retryFailed: opts.retryFailed,
    onlyIds: opts.only,
    codexBin: opts.codex,
    onLog: (line) => { if (!opts.json) console.error(line) },
  })
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.mode === "dry-run") {
    console.log(`[task-runner] mode=dry-run total=${summary.total} wouldRun=${summary.wouldRun.length} skipped=${summary.skipped.length}`)
    for (const t of summary.wouldRun) {
      console.log(`  + ${t.id} | cwd=${t.cwd} | model=${t.model} (${t.effort}) | followUp=${t.hasFollowUp} | verify=${t.hasVerify}`)
    }
    for (const s of summary.skipped) {
      console.log(`  - ${s.id} | skipped: ${s.reason}`)
    }
  } else {
    console.log(`[task-runner] mode=apply total=${summary.total} done=${summary.done} failed=${summary.failed} skipped=${summary.skipped.length} abortedAuth=${summary.abortedAuth}`)
    if (summary.reportFile) console.log(`[task-runner] report: ${summary.reportFile}`)
  }
  if (summary.failed > 0 || summary.abortedAuth) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[task-runner] error: ${error?.message || error}`)
    process.exit(1)
  })
}
