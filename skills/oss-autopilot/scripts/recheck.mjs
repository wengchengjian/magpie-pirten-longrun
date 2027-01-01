import { readFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

function rate(passed, total) {
  return { passed, total, percent: total ? Number((100 * passed / total).toFixed(1)) : null }
}

export function normalizeTaskQualityMode(value) {
  const mode = String(value ?? "").trim().toLowerCase() || "strict"
  if (!["strict", "lenient"].includes(mode)) {
    throw new Error(`invalid quality mode: ${value}`)
  }
  return mode
}

const threshold = (value, fallback) => {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback
}

export function qualityPassed(row, task = {}) {
  const mode = normalizeTaskQualityMode(row?.qualityMode ?? task.qualityMode)
  if (mode === "strict") {
    return row?.status === "done" && row?.remote === "pass"
  }
  if (row?.status !== "done" || row?.local !== true) return false
  if (row?.quality && row.quality.ok === false) return false
  const quality = task.quality || row.quality
  if (!quality || typeof quality !== "object") return false
  const saved = task.qualityThresholds || quality.thresholds || {}
  const followUp = Boolean(task.followUpPrompt ?? saved.expectFollowUp)
  const defaults = {
    minUsers: followUp ? 3 : 2,
    minMeaningfulUsers: followUp ? 3 : 2,
    minAssistants: 23,
    maxAssistants: 100,
    minToolCalls: 2,
  }
  const minUsers = threshold(saved.minUsers, defaults.minUsers)
  const minMeaningfulUsers = threshold(saved.minMeaningfulUsers, defaults.minMeaningfulUsers)
  const minAssistants = threshold(saved.minAssistants, defaults.minAssistants)
  const maxAssistants = threshold(saved.maxAssistants, defaults.maxAssistants)
  const minToolCalls = threshold(saved.minToolCalls, defaults.minToolCalls)
  return (quality.userTurns ?? 0) >= minUsers &&
    (quality.meaningfulUserTurns ?? 0) >= minMeaningfulUsers &&
    (quality.assistantTurns ?? 0) >= minAssistants &&
    (quality.assistantTurns ?? 0) <= maxAssistants &&
    (quality.toolCalls ?? 0) >= minToolCalls
}

export function failureStage({ status, error }) {
  if (status !== "failed") return null
  const message = String(error || "")
  if (message.startsWith("turn1 ")) return "turn1"
  if (message.startsWith("followUp ")) return "followUp"
  if (message.startsWith("quality continuation ")) return "continuation"
  if (/^(verifyCmd )?baseline /.test(message)) return "baseline"
  if (/^(verifyCmd )?regression /.test(message)) return "regression"
  if (message.startsWith("engineering ")) return "engineering"
  if (message.startsWith("verifyCmd ")) return "verify"
  if (message.startsWith("session quality ")) return "local"
  if (message.startsWith("remote quality ") && /multiple remote quality records|cannot uniquely match/i.test(message)) {
    return "remote_ambiguous"
  }
  if (message.startsWith("remote quality ")) return "remote"
  if (message.startsWith("task timed out")) return "budget"
  return "other"
}

export function summarize(rows) {
  const finished = rows.filter(row => row.status === "done" || row.status === "failed")
  const failedByStage = {}
  for (const { stage } of finished) {
    if (stage) failedByStage[stage] = (failedByStage[stage] || 0) + 1
  }
  const judged = finished.filter(row => row.remote === "pass" || row.remote === "fail")
  const remoteCounts = {}
  for (const row of finished) {
    const key = typeof row.remote === "string" && row.remote ? row.remote : "missing"
    remoteCounts[key] = (remoteCounts[key] || 0) + 1
  }
  const passed = finished.filter(row => qualityPassed(row))
  const onTime = finished.filter(row =>
    qualityPassed(row) &&
    row.attempts === 1 && Number.isFinite(row.durationMs) && row.durationMs >= 0 && row.durationMs <= 300_000 &&
    Date.parse(row.sessionFinishedAt) <= Date.parse(row.finishedAt)
  )
  return {
    running: rows.filter(row => row.status === "running").length,
    timeouts: finished.filter(row => row.timeout).length,
    retried: finished.filter(row => row.attempts > 1).length,
    failedByStage,
    local: rate(finished.filter(row => row.local).length, finished.length),
    pirten: rate(judged.filter(row => row.remote === "pass").length, judged.length),
    quality: rate(passed.length, finished.length),
    remoteCounts,
    within5m: rate(onTime.length, finished.length),
  }
}

export function savedVerdict(remote, quality) {
  if (!remote || remote.applicable !== true || remote.status === "skipped") return "missing"
  if (remote.sessionId !== quality.sessionId || !quality.finishedAt || remote.finishedAt !== quality.finishedAt) return "stale"
  if (remote.record?.retracted) return "retracted"
  if (remote.status !== "pass" && remote.status !== "fail") return remote.status || "unknown"
  const verdict = remote.verdict ?? remote.record?.verdict
  if (remote.record?.verdict != null && remote.record.verdict !== verdict) return "unknown"
  if (verdict !== remote.status || remote.ok !== (remote.status === "pass")) return "unknown"
  return remote.status
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, target, extra] = process.argv.slice(2)
  if (!["--state", "--session"].includes(mode) || !target || extra) {
    throw new Error("用法：node recheck.mjs --state <state.json> 或 --session <Codex 会话 ID>")
  }
  if (JSON.parse(readFileSync("package.json", "utf8")).name !== "magpie-pirten-longrun") {
    throw new Error("请从 magpie-pirten-longrun 项目根目录运行")
  }
  const { inspectTaskSession, loadState } = await import(pathToFileURL(resolve("scripts/task-runner.mjs")))
  const inspect = (sessionId, task = {}, qualityMode) => inspectTaskSession(sessionId, {
    codexHome: task?.quality?.codexHome,
    expectFollowUp: true,
    qualityMode,
    qualityThresholds: task?.qualityThresholds || task?.quality?.thresholds,
  })
  if (mode === "--session") {
    const result = inspect(target)
    console.log(JSON.stringify(result, null, 2))
    if (!result.ok) process.exitCode = 1
  } else {
    const { isPirtenModelRef } = await import(pathToFileURL(resolve("src/agent-sessions.mjs")))
    const state = loadState(realpathSync(target))
    const rows = Object.values(state.tasks).map(task => {
      const { id, sessionId, model, status, attempts, durationMs } = task
      if (status === "running") return { id, status, sessionId, model }
      const qualityMode = normalizeTaskQualityMode(task.qualityMode)
      const quality = inspect(sessionId, task, qualityMode)
      const remote = qualityMode === "lenient"
        ? "skipped"
        : !model ? "unknown" : isPirtenModelRef(model) ? savedVerdict(task.remoteQuality, quality) : "skipped"
      const qualityMetrics = {
        ok: quality.ok,
        userTurns: quality.userTurns,
        meaningfulUserTurns: quality.meaningfulUserTurns,
        assistantTurns: quality.assistantTurns,
        toolCalls: quality.toolCalls,
        thresholds: quality.thresholds,
      }
      return {
        id, sessionId, model, status, attempts, durationMs, qualityMode,
        quality: qualityMetrics,
        finishedAt: task.finishedAt, sessionFinishedAt: quality.finishedAt,
        stage: failureStage(task),
        baseline: task.baselineExitCode, regression: task.regressionExitCode, verified: task.verifyExitCode,
        timeout: /timed out|timeout/i.test(task.error || ""),
        continuations: task.qualityContinuations?.length ?? null,
        local: quality.ok, remote, reasons: quality.reasons,
        users: quality.userTurns, meaningful: quality.meaningfulUserTurns,
        assistants: quality.assistantTurns, tools: quality.toolCalls,
        failedShellCalls: quality.failedShellCalls,
      }
    })
    console.log(JSON.stringify({ ...summarize(rows), rows }, null, 2))
  }
}
