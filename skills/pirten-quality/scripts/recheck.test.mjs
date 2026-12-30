import assert from "node:assert/strict"
import test from "node:test"
import { failureStage, savedVerdict, summarize } from "./recheck.mjs"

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
  assert.equal(savedVerdict({ ...passed, ok: false, status: "fail", verdict: "fail" }, quality), "fail")
  assert.equal(savedVerdict({ ...passed, finishedAt: "2026-12-29T10:06:00Z" }, quality), "stale")
  assert.equal(savedVerdict({ ...passed, sessionId: "other" }, quality), "stale")
  assert.equal(savedVerdict({ ...passed, record: { retracted: true } }, quality), "retracted")
  assert.equal(savedVerdict({ ...passed, status: "skipped", verdict: null }, quality), "missing")
})

test("历史 done、重试和未结算记录不能抬高五分钟达标率或远程通过率", () => {
  const done = {
    status: "done", local: true, remote: "skipped", durationMs: 300000, attempts: 1,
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
  assert.deepEqual(report.within5m, { passed: 1, total: 8, percent: 12.5 })
  assert.equal(summarize([done]).pirten.percent, null)
  assert.equal(summarize([{ ...done, local: false, remote: "pass" }]).within5m.passed, 1)
  assert.equal(summarize([{ ...done, local: false }]).within5m.passed, 0)
  const resumed = { ...done, sessionFinishedAt: "2026-12-29T10:51:00Z" }
  assert.equal(summarize([resumed]).within5m.passed, 0)
  assert.equal(summarize([resumed]).local.passed, 1)
})
