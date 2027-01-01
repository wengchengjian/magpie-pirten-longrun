import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { failureStage, normalizeTaskQualityMode, qualityPassed, savedVerdict, summarize } from "./recheck.mjs"

test("按编排阶段汇总失败，保留本地质量不足与进程超时的区别", () => {
  const failed = error => ({ status: "failed", stage: failureStage({ status: "failed", error }) })
  assert.equal(failureStage({ status: "done" }), null)
  const report = summarize([
    failed("turn1 timed out after 120s"),
    failed("turn1 failed (exit=1): output"),
    failed("followUp timed out after 120s"),
    failed("quality continuation 2 timed out after 5s"),
    failed("session quality check failed: assistant turns=12 < 15"),
    failed("remote quality check failed: not found"),
    failed("remote quality check failed: multiple remote quality records near session completion 2026-12-29T18:44:25.770Z; cannot uniquely match"),
    failed("verifyCmd failed (exit=1)"),
    failed("verifyCmd baseline failed (exit=1)"),
    failed("regression already passes before the fix"),
    failed("engineering requires a source fix alongside the regression test"),
    failed("task timed out: quality time budget exhausted"),
  ])
  assert.deepEqual(report.failedByStage, {
    turn1: 2, followUp: 1, continuation: 1, local: 1, remote: 1, remote_ambiguous: 1, verify: 1, budget: 1,
    baseline: 1, regression: 1, engineering: 1,
  })
})

test("Pirten 只采信同会话同一收尾的有效结算，跳过检查不能代替通过", () => {
  const quality = { sessionId: "review", finishedAt: "2026-12-29T10:10:00Z" }
  const passed = { ...quality, applicable: true, ok: true, status: "pass", verdict: "pass" }
  assert.equal(savedVerdict(passed, quality), "pass")
  assert.equal(savedVerdict({ ...passed, record: { verdict: "fail" } }, quality), "unknown")
  assert.equal(savedVerdict({ ...passed, ok: false, status: "fail", verdict: "fail", record: { verdict: "pass" } }, quality), "unknown")
  assert.equal(savedVerdict({ ...passed, verdict: undefined, record: { verdict: "pass" } }, quality), "pass")
  assert.equal(savedVerdict({ ...passed, ok: false, status: "fail", verdict: "fail" }, quality), "fail")
  assert.equal(savedVerdict({ ...passed, finishedAt: "2026-12-29T10:06:00Z" }, quality), "stale")
  assert.equal(savedVerdict({ ...passed, sessionId: "other" }, quality), "stale")
  assert.equal(savedVerdict({ ...passed, record: { retracted: true } }, quality), "retracted")
  assert.equal(savedVerdict({ ...passed, status: "skipped", verdict: null }, quality), "missing")
})

test("历史 done、重试和未结算记录不能抬高五分钟达标率或远程通过率", () => {
  const done = {
    status: "done", local: true, remote: "skipped", durationMs: 300000, attempts: 1,
    qualityMode: "strict",
    finishedAt: "2026-12-29T10:05:00Z", sessionFinishedAt: "2026-12-29T10:04:59Z",
  }
  const report = summarize([
    done,
    { ...done, local: false },
    { ...done, remote: "pass", attempts: 2 },
    { ...done, remote: "fail", status: "failed" },
    { ...done, remote: "pending", status: "failed" },
    { ...done, remote: "missing" },
    { ...done, durationMs: 300001 },
    { status: "failed", local: false, timeout: true },
    { status: "running" },
  ])
  assert.equal(report.running, 1)
  assert.equal(report.timeouts, 1)
  assert.deepEqual(report.local, { passed: 6, total: 8, percent: 75 })
  assert.deepEqual(report.pirten, { passed: 1, total: 2, percent: 50 })
  assert.deepEqual(report.remoteCounts, { skipped: 3, pass: 1, fail: 1, pending: 1, missing: 2 })
  assert.deepEqual(report.within5m, { passed: 0, total: 8, percent: 0 })
  assert.deepEqual(report.quality, { passed: 1, total: 8, percent: 12.5 })
  assert.equal(summarize([done]).pirten.percent, null)
  assert.equal(summarize([{ ...done, local: false, remote: "pass" }]).within5m.passed, 1)
  assert.equal(summarize([{ ...done, local: false }]).within5m.passed, 0)
  const resumed = { ...done, sessionFinishedAt: "2026-12-29T10:51:00Z" }
  assert.equal(summarize([resumed]).within5m.passed, 0)
  assert.equal(summarize([resumed]).local.passed, 1)
})

test("严格模式 skipped 不算质量通过，宽松模式由本地 1.5 倍门槛决定", () => {
  const base = {
    status: "done", local: true, durationMs: 1000, attempts: 1,
    quality: { ok: true, userTurns: 2, meaningfulUserTurns: 2, assistantTurns: 23, toolCalls: 2 },
    finishedAt: "2026-12-29T10:05:00Z", sessionFinishedAt: "2026-12-29T10:04:59Z",
  }
  const strict = summarize([{ ...base, qualityMode: "strict", remote: "skipped" }])
  assert.equal(strict.within5m.passed, 0)
  assert.equal(strict.quality.passed, 0)
  assert.equal(strict.local.passed, 1)
  const lenient = summarize([{ ...base, qualityMode: "lenient", remote: "skipped" }])
  assert.equal(lenient.within5m.passed, 1)
  assert.equal(lenient.quality.passed, 1)
  const lenientFailed = summarize([{ ...base, qualityMode: "lenient", local: false, remote: "skipped" }])
  assert.equal(lenientFailed.within5m.passed, 0)
  assert.equal(lenientFailed.quality.passed, 0)
})

test("任务模式默认严格，宽松任务用保存的计数按 1.5 倍门槛重算", () => {
  assert.equal(normalizeTaskQualityMode(undefined), "strict")
  assert.equal(normalizeTaskQualityMode("lenient"), "lenient")
  assert.throws(() => normalizeTaskQualityMode("loose"), /quality mode/i)
  const strict = { status: "done", local: true, remote: "pass", qualityMode: "strict" }
  assert.equal(qualityPassed(strict), true)
  assert.equal(qualityPassed({ ...strict, remote: "skipped" }), false)
  assert.equal(qualityPassed({ ...strict, remote: "skipped", qualityMode: "lenient", quality: { ok: true, userTurns: 3, meaningfulUserTurns: 3, assistantTurns: 23, toolCalls: 2 } }), true)

  const lenientTask = {
    status: "done",
    local: true,
    remote: "skipped",
    qualityMode: "lenient",
    followUpPrompt: "复核",
    quality: {
      ok: true,
      userTurns: 3,
      meaningfulUserTurns: 3,
      assistantTurns: 23,
      toolCalls: 2,
      thresholds: {
        minUsers: 3,
        minMeaningfulUsers: 3,
        minAssistants: 23,
        maxAssistants: 100,
        minToolCalls: 2,
      },
    },
  }
  assert.equal(qualityPassed(lenientTask, { followUpPrompt: "复核" }), true)
  assert.equal(qualityPassed({ ...lenientTask, quality: { ...lenientTask.quality, assistantTurns: 22 } }, { followUpPrompt: "复核" }), false)
})

test("recheck --session 未传任务对象时仍可按严格模式检查", async () => {
  const home = await mkdtemp(join(tmpdir(), "recheck-session-"))
  const sessionId = "01a2c0d0-cccc-7b50-bc49-7a5d9227f823"
  const dir = join(home, "sessions", "2026", "12", "30")
  const root = join(dirname(fileURLToPath(import.meta.url)), "../../..")
  try {
    await mkdir(dir, { recursive: true })
    let second = 1
    let ordinal = 0
    const stamp = () => `2026-12-30T10:00:${String(second++).padStart(2, "0")}.000Z`
    const rows = [{ timestamp: stamp(), ordinal: ordinal++, type: "session_meta", payload: { id: sessionId, thread_source: "user" } }]
    for (let turn = 0; turn < 2; turn++) {
      rows.push({ timestamp: stamp(), ordinal: ordinal++, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `第 ${turn + 1} 轮源码审查请求` }] } })
      rows.push({ timestamp: stamp(), ordinal: ordinal++, type: "event_msg", payload: { type: "task_started" } })
      if (turn === 0) {
        rows.push({ timestamp: stamp(), ordinal: ordinal++, type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" } })
        rows.push({ timestamp: stamp(), ordinal: ordinal++, type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "ok" } })
      }
      const count = turn === 0 ? 1 : 14
      for (let index = 0; index < count; index++) {
        rows.push({ timestamp: stamp(), ordinal: ordinal++, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `证据 ${index + 1}` }] } })
      }
      rows.push({ timestamp: stamp(), ordinal: ordinal++, type: "event_msg", payload: { type: "task_complete" } })
    }
    await writeFile(join(dir, [sessionId, ".jsonl"].join("")), rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8")
    const result = spawnSync(process.execPath, ["skills/oss-autopilot/scripts/recheck.mjs", "--session", sessionId], {
      cwd: root,
      env: { ...process.env, CODEX_HOME: home },
      encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.equal(JSON.parse(result.stdout).ok, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
