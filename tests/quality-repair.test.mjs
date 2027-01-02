import assert from "node:assert/strict"
import test from "node:test"
import { spawnSync } from "node:child_process"
import { appendFileSync, chmodSync, existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import {
  accountKeyForRecord,
  buildClaudeResumeArgs,
  buildPrompt,
  buildResumeArgs,
  buildWarmupResumeArgs,
  clearScanCaches,
  dedupeQualityRecords,
  discoverStandaloneRepairContext,
  extractPluginOptions,
  fetchQuality,
  inspectCodexSessionStatus,
  isAutoMatchCandidate,
  isPirtenModelRef,
  loadState,
  matchRecordToRollouts,
  parseArgs,
  planDirectRepair,
  planLocalScans,
  planRepairs,
  qualityRecordKey,
  repairHomeForAccount,
  resolveModel,
  run,
  scanRollouts,
  selectRepairRecords,
  summarizeClaudeRollout,
  summarizeRollout,
  warmupTurnsNeeded,
  withCodexNodeHeader,
} from "../scripts/quality-repair.mjs"
import { sessionHash } from "../src/continuity.mjs"
import { isMeaningfulUser, isRealUser } from "../scripts/quality-slices.mjs"

function jsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n"
}

function repairRows(prompt, count = 13, start = Date.parse("2026-12-31T06:00:00Z")) {
  const message = (role, content) => ({
    timestamp: new Date(start++).toISOString(), type: "response_item", payload: { type: "message", role, content },
  })
  return [
    message("user", prompt),
    ...Array.from({ length: count }, (_, i) => message("assistant", "复核结果 " + i)),
    { timestamp: new Date(start).toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "结论" } },
  ]
}

test("补轮验收要求原提示、助手输出、正常收尾和 2+15；中止、超时、轮次不足均禁止自动重试", async t => {
  for (const kind of ["aborted", "open", "other", "short", "timeout", "blank", "tools", "complete"]) {
    const { dir, file } = await fixture()
    t.after(() => rm(dir, { recursive: true, force: true }))
    const args = ["--codex-home", dir, "--state", join(dir, "state.json"), "--client", "codex"]
    const deps = {
      env: {}, loadPluginOptions: () => ({}), ensureUnarchived: () => "",
      resolveSessionOwner: () => null,
      executeResume: ({ prompt }) => {
        const extra = repairRows(kind === "other" ? "并发新需求" : prompt, kind === "short" ? 1 : 13)
        if (kind === "blank") extra.at(-1).payload.last_agent_message = "   "
        if (kind === "tools") {
          for (const reply of extra.slice(1, -1)) reply.payload.content = "   "
        }
        if (kind === "open" || kind === "aborted") extra.splice(1)
        if (kind === "aborted") extra.push({ type: "event_msg", payload: { type: "turn_aborted" } })
        appendFileSync(file, jsonl(extra))
        return { result: kind === "timeout" ? { error: { code: "ETIMEDOUT" } } : { status: 0 } }
      },
    }
    const invoke = async (...extra) => (await run([...args, ...extra], { stdout() {} }, deps)).summary
    const first = await invoke("--scan-local", "--apply")
    assert.equal(first.results[0]?.status, kind === "complete" ? "applied" : "partial", kind)
    assert.equal(first.confirmed, 0)
    assert.equal((await invoke("--scan-local", "--retry-failed")).wouldApply, 0, kind)
    const session = summarizeRollout(file)
    assert.equal((await invoke("--direct", "--session", session.sessionId, "--retry-failed")).wouldApply, 0, kind)
    if (kind === "complete") {
      const pass = { recorded_at: session.lastActivityAt, user_turns: 2, assistant_turns: 15, verdict: "pass" }
      deps.fetchQuality = () => [pass]
      assert.equal((await invoke("--apply")).confirmed, 0)
      pass.session_id = session.sessionId
      for (const rows of [
        [{ ...pass, verdict: "pending" }], [{ ...pass, retracted: true }],
        [{ ...pass, assistant_turns: 10 }], [{ ...pass, session_id: "other" }],
        [pass, { ...pass, recorded_at: new Date(Date.parse(pass.recorded_at) + 500).toISOString() }],
      ]) {
        deps.fetchQuality = () => rows
        assert.equal((await invoke("--apply")).confirmed, 0)
      }
      deps.fetchQuality = () => [pass]
      assert.equal((await invoke("--apply")).confirmed, 1)
      assert.equal((await invoke("--apply")).confirmed, 0)
    }
  }
})

test("补轮后远端只认同账号、唯一的 pass，跨入口再次扫描跳过已处理会话", async t => {
  const { dir, file } = await fixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const record = { recorded_at: summarizeRollout(file).lastActivityAt, user_turns: 1, assistant_turns: 2,
    account_source: "browser:Chrome/Profile 1", reason_code: "few_user_turns", verdict: "fail" }
  const args = ["--apply", "--all-accounts", "--codex-home", dir, "--state", join(dir, "state.json")]
  const deps = {
    env: {}, loadPluginOptions: () => ({}), accountProfiles: { aaaa: "Chrome/Profile 1", bbbb: "Chrome/Profile 2" },
    fetchQuality: () => [record], resolveSessionOwner: () => ({ key: "aaaa" }),
    executeResume: ({ prompt }) => {
      appendFileSync(file, jsonl(repairRows(prompt)))
      return { result: { status: 0 } }
    },
  }
  const invoke = async (...extra) => (await run([...args, ...extra], { stdout() {} }, deps)).summary
  assert.equal((await invoke()).applied, 1)
  assert.equal((await invoke("--scan-local", "--max-users", "2")).skipped, 1)
  const pass = { ...record, verdict: "pass", user_turns: 2, assistant_turns: 15, recorded_at: summarizeRollout(file).lastActivityAt }
  deps.fetchQuality = () => [pass, { ...pass, retracted: true }]
  assert.equal((await invoke()).confirmed, 0)
  deps.fetchQuality = () => [{ ...pass, account_source: "browser:Chrome/Profile 2" }]
  assert.equal((await invoke()).confirmed, 0)
  deps.fetchQuality = () => [pass]
  const path = join(dir, "state.json")
  const single = async (key, ...extra) => (await run(["--key", key, "--apply", "--state", path, ...extra], { stdout() {} }, deps)).summary
  assert.equal((await single("bbbb")).confirmed, 0)
  const tokenFile = join(dir, "account-a.token")
  const tokenState = join(dir, "token-state.json")
  writeFileSync(tokenState, readFileSync(path))
  const fromToken = key => single(key, "--auth-token-file", tokenFile, "--state", tokenState)
  deps.fetchQuality = () => [{ ...pass, account_source: "file:unbound" }]
  assert.equal((await fromToken("aaaa")).confirmed, 0)
  deps.fetchQuality = () => [{ ...pass, account_source: `file:${tokenFile}` }]
  assert.equal((await fromToken("bbbb")).confirmed, 0)
  assert.equal((await fromToken("aaaa")).confirmed, 1)
  deps.fetchQuality = () => [{ ...pass, account_source: undefined }]
  assert.equal((await single("bbbb")).confirmed, 0)
  assert.equal((await single("aaaa")).confirmed, 1)
  deps.fetchQuality = () => [pass]
  assert.equal((await invoke()).confirmed, 0)
  const state = JSON.parse(readFileSync(path, "utf8"))
  state.records.another = { ...Object.values(state.records)[0], session_id: "another", outcome: "applied",
    finished_at: new Date(Date.parse(pass.recorded_at) + 1500).toISOString() }
  delete state.records.another.confirmed_at
  delete state.records.another.remote_key
  state.records = Object.fromEntries(Object.entries(state.records).reverse())
  writeFileSync(path, JSON.stringify(state))
  assert.equal((await invoke()).confirmed, 0)
})

test("同秒跨账号独立匹配，撤回不波及其他账号，指定会话和远端 ID 必须相符", async t => {
  const { dir, file } = await fixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const summary = summarizeRollout(file)
  const other = { ...summary, sessionId: "other", metaSessionId: "other" }
  const a = { recorded_at: summary.lastActivityAt, user_turns: 1, assistant_turns: 2, reason_code: "few_user_turns", verdict: "fail", account_source: "browser:Chrome/Profile 1" }
  const b = { ...a, account_source: "browser:Chrome/Profile 2" }
  assert.deepEqual(selectRepairRecords([{ ...a, retracted: true }, b]), [b])
  assert.equal(matchRecordToRollouts({ ...a, session_id: other.sessionId }, [summary]).status, "unmatched")
  const { summary: result } = await run(["--all-accounts", "--state", join(dir, "state.json")], { stdout() {} }, {
    env: {}, loadPluginOptions: () => ({}), fetchQuality: () => [a, b], scanRollouts: () => [summary, other],
    accountProfiles: { aaaa: "Chrome/Profile 1", bbbb: "Chrome/Profile 2" },
    resolveSessionOwner: id => ({ key: id === summary.sessionId ? "aaaa" : "bbbb" }),
  })
  assert.equal(result.wouldApply, 2)
  assert.deepEqual(result.results.map(r => r.accountKey).sort(), ["aaaa", "bbbb"])
  const one = planRepairs([a, b], [summary], {
    session: summary.sessionId, accountProfiles: { aaaa: "Chrome/Profile 1", bbbb: "Chrome/Profile 2" }, ownerKey: () => "aaaa",
  })
  assert.deepEqual(one.map(plan => plan.record), [a])
  const wrongProfile = await run(["--browser-profile", "Chrome/Profile 2", "--state", join(dir, "state.json")], { stdout() {} }, {
    env: {}, loadPluginOptions: () => ({}), fetchQuality: () => [{ ...a, account_source: undefined }],
    scanRollouts: () => [summary], accountProfiles: { aaaa: "Chrome/Profile 1", bbbb: "Chrome/Profile 2" },
    resolveSessionOwner: () => ({ key: "aaaa", profile: "Chrome/Profile 1" }),
  })
  assert.equal(wrongProfile.summary.skipped, 1)
  const qualityFile = join(dir, "quality.json")
  writeFileSync(qualityFile, JSON.stringify({ auth: { source: a.account_source }, records: [{ ...a, account_source: undefined }] }))
  const importOffline = () => run(["--quality-file", qualityFile, "--key", "bbbb", "--state", join(dir, "state.json")], { stdout() {} }, {
    env: {}, loadPluginOptions: () => ({}), scanRollouts: () => [summary],
    accountProfiles: { aaaa: "Chrome/Profile 1", bbbb: "Chrome/Profile 2" }, resolveSessionOwner: () => ({ key: "bbbb" }),
  })
  const offline = await importOffline()
  assert.equal(offline.summary.skipped, 1)
  assert.equal(offline.summary.wouldApply, 0)
  writeFileSync(qualityFile, JSON.stringify({ auth: { source: a.account_source }, records: [b] }))
  await assert.rejects(importOffline(), /account source/i)
  const unknownProfile = await run(["--scan-local", "--browser-profile", "unbound", "--state", join(dir, "state.json")], { stdout() {} }, {
    env: {}, loadPluginOptions: () => ({}), scanRollouts: () => [summary], accountProfiles: { aaaa: "Chrome/Profile 1" },
    resolveSessionOwner: () => ({ key: "aaaa" }),
  })
  assert.equal(unknownProfile.summary.skipped, 1)
  const delayed = { ...a, recorded_at: new Date(Date.parse(a.recorded_at) + 1_800_000).toISOString() }
  const [wrong] = planRepairs([delayed], [summary], { exactOnly: true, session: summary.sessionId })
  assert.equal(wrong.status, "unmatched")
  for (const model of ["", "pirten/unknown", "not-pirten/foo"]) {
    assert.equal(planLocalScans([{ ...summary, models: [model], lastModel: model, pirtenModels: [] }]).length, 0)
  }
  const overLimit = { ...summary, assistantTurns: 101, pirtenAssistantTurns: 101 }
  assert.equal(planLocalScans([overLimit]).length, 0)
  assert.equal(planLocalScans([overLimit], { maxAssistants: 120 }).length, 0)
})

test("本地多账号扫描按会话归属派发，429 停止同账号，执行前跳过重新活跃的会话", async t => {
  const { dir, file, rows } = await fixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  await rm(file)
  const ids = ["1", "2", "3", "4"].map(n => rows[0].payload.session_id.slice(0, -1) + n)
  const paths = ids.map(id => file.replace(rows[0].payload.session_id, id))
  for (const [i, id] of ids.entries()) {
    const data = structuredClone(rows)
    data[0].payload.session_id = id
    data.at(-1).timestamp = new Date(Date.parse(data.at(-1).timestamp) - i * 1000).toISOString()
    writeFileSync(paths[i], jsonl(data))
  }
  const calls = []
  const { summary } = await run(["--scan-local", "--all-accounts", "--apply", "--concurrency", "2", "--limit", "4", "--codex-home", dir, "--state", join(dir, "state.json")], { stdout() {} }, {
    env: {}, loadPluginOptions: () => ({}), ensureUnarchived: () => "",
    accountProfiles: { aaaa: "Chrome/Profile 1", bbbb: "Chrome/Profile 2" },
    resolveSessionOwner: id => ({ key: ids.indexOf(id) < 2 ? "aaaa" : "bbbb" }),
    executeResume: ({ summary, accountKey, prompt }) => {
      calls.push(accountKey)
      if (accountKey === "aaaa") return { result: { status: 1, stderr: "HTTP 429 Too Many Requests" } }
      appendFileSync(paths[3], jsonl([repairRows("用户刚提出了新需求")[0]]))
      appendFileSync(summary.file, jsonl(repairRows(prompt)))
      return { result: { status: 0 } }
    },
  })
  assert.deepEqual(calls.sort(), ["aaaa", "bbbb"])
  assert.equal(summary.applied, 1)
  assert.equal(summary.failed, 1)
  assert.equal(summary.deferred, 1)
  assert.equal(summary.skipped, 1)
  assert.equal(summary.results[0].accountGate, "account_rate_limit")
  for (const [gate, result] of [
    ["account_rate_limit", { error: { code: "ETIMEDOUT", message: "timeout" }, stderr: "HTTP 429" }],
    ["account_suspension", { status: 1, stderr: "failed", stdout: "API 调用暂停到 18:00" }],
  ]) {
    const { summary: retry } = await run(["--scan-local", "--apply", "--limit", "4", "--codex-home", dir, "--state", join(dir, gate)], { stdout() {} }, {
      env: {}, loadPluginOptions: () => ({}), resolveSessionOwner: () => ({ key: "aaaa" }),
      executeResume: () => ({ result }),
    })
    assert.equal(retry.results.find(item => item.sessionId === ids[0]).accountGate, gate)
    assert.equal(retry.deferred, 1)
  }
})

test("排队期间原时间戳的消息被改写也跳过；达标的本地轨迹免补", async t => {
  const { dir, file, rows } = await fixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const prefix = "检查".repeat(63)
  rows[2].payload.content = prefix + "甲"
  writeFileSync(file, jsonl(rows))
  const session = summarizeRollout(file)
  const args = ["--apply", "--codex-home", dir, "--state", join(dir, "state.json")]
  const deps = {
    env: {}, loadPluginOptions: () => ({}), scanRollouts: () => [session],
    executeResume: () => { throw new Error("should not run") },
  }
  rows[2].payload.content = prefix + "乙"
  writeFileSync(file, jsonl(rows))
  assert.equal((await run([...args, "--scan-local"], { stdout() {} }, deps)).summary.skipped, 1)
  appendFileSync(file, jsonl(repairRows("核实并发结论")))
  const complete = summarizeRollout(file)
  const record = { recorded_at: complete.lastActivityAt, user_turns: 2, assistant_turns: 14, verdict: "fail", reason_code: "short_trajectory" }
  const res = await run(args, { stdout() {} }, { ...deps, scanRollouts: () => [complete], fetchQuality: () => [record] })
  assert.equal(res.summary.skipped, 1)
})

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-"))
  const sessions = join(dir, "sessions", "2026", "12", "28")
  await mkdir(sessions, { recursive: true })
  const file = join(sessions, "rollout-2026-12-28T16-48-21-01a2bbd6-1da6-7d73-b79a-e13b64a12ae5.jsonl")
  const rows = [
    { timestamp: "2026-12-28T08:48:21.670Z", type: "session_meta", payload: { session_id: "01a2bbd6-1da6-7d73-b79a-e13b64a12ae5", timestamp: "2026-12-28T08:48:21.670Z", cwd: "fixture-project" } },
    { timestamp: "2026-12-28T08:48:22.357Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "[T3 Code: the agent sent this message, not the user.]\nAct as the review sub-agent" }] } },
    { timestamp: "2026-12-28T08:48:23.000Z", type: "response_item", payload: { type: "message", role: "user", content: "检查并发处理" } },
    { timestamp: "2026-12-28T08:48:30.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "first" }] } },
    { timestamp: "2026-12-28T09:00:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "second" }] } },
    { timestamp: "2026-12-28T09:13:54.597Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } },
  ]
  rows[0].payload.model = "pirten/gpt-6.3-astra"
  await writeFile(file, jsonl(rows))
  return { dir, file, rows }
}

test("质量记录按复合键去重，筛选 fail + 可修复低质量原因（few_user_turns / short_trajectory）", () => {
  const rows = [
    { recorded_at: "2026-12-28T09:13:55Z", judged_at: "2026-12-28T11:12:06Z", reason_code: "few_user_turns", verdict: "fail", user_turns: 1, assistant_turns: 22 },
    { recorded_at: "2026-12-28T09:13:55Z", judged_at: "2026-12-28T11:12:06Z", reason_code: "few_user_turns", verdict: "fail", user_turns: 1, assistant_turns: 22 },
    { recorded_at: "2026-12-28T09:21:33Z", judged_at: "2026-12-28T11:18:06Z", reason_code: "short_trajectory", verdict: "fail", user_turns: 1, assistant_turns: 8 },
    { recorded_at: "2026-12-28T09:25:00Z", judged_at: "2026-12-28T11:20:00Z", reason_code: "cyber_policy", verdict: "fail", user_turns: 1, assistant_turns: 12 },
    { recorded_at: "2026-12-28T10:00:00Z", judged_at: "2026-12-28T10:01:00Z", reason_code: "few_user_turns", verdict: "pass", user_turns: 1, assistant_turns: 18 },
  ]
  assert.equal(dedupeQualityRecords(rows).length, 4)
  assert.equal(selectRepairRecords(rows).length, 2)
  assert.deepEqual(selectRepairRecords(rows).map((r) => r.reason_code), ["few_user_turns", "short_trajectory"])
  assert.equal(selectRepairRecords(rows, { recordedAt: "2026-12-28T09:13:55Z" }).length, 1)
  assert.equal(qualityRecordKey(rows[0]), "2026-12-28T09:13:55Z|2026-12-28T11:12:06Z|few_user_turns|1|22")

  const active = { ...rows[0], recorded_at: "2026-12-28T09:30:00Z", retracted: false }
  const updated = [rows[0], { ...rows[0], retracted: true }, active]
  assert.deepEqual(selectRepairRecords(updated), [active])
  assert.deepEqual(selectRepairRecords(updated, { recordedAt: rows[0].recorded_at }), [])
  assert.deepEqual(selectRepairRecords(updated, { recordedAt: active.recorded_at }), [active])
})

test("--include-pending 仅纳入可修复原因的 pending 记录", () => {
  const rows = [
    { recorded_at: "2026-12-28T09:13:55Z", reason_code: "few_user_turns", verdict: "fail", user_turns: 1, assistant_turns: 22 },
    { recorded_at: "2026-12-28T09:20:00Z", reason_code: "short_trajectory", verdict: "pending", user_turns: 2, assistant_turns: 8 },
    { recorded_at: "2026-12-28T09:25:00Z", reason_code: "few_user_turns", verdict: "pending", user_turns: 1, assistant_turns: 20 },
    { recorded_at: "2026-12-28T09:30:00Z", reason_code: "incomplete", verdict: "pending", user_turns: 2, assistant_turns: 12 },
    { recorded_at: "2026-12-28T09:35:00Z", reason_code: "few_user_turns", verdict: "pending", user_turns: 1, assistant_turns: 20, retracted: true },
  ]
  assert.deepEqual(selectRepairRecords(rows).map((row) => row.verdict), ["fail"])
  assert.deepEqual(selectRepairRecords(rows, { includePending: true }).map((row) => `${row.verdict}:${row.reason_code}`), [
    "fail:few_user_turns",
    "pending:short_trajectory",
    "pending:few_user_turns",
  ])
  assert.equal(parseArgs(["--include-pending"]).includePending, true)
})

test("多账号归属与 repair-home 解析按记录账号严格匹配", () => {
  const profiles = { "182b": "Chrome/Profile 3", "3552": "Chrome/Profile 4" }
  assert.equal(accountKeyForRecord({ account_source: "browser:Chrome/Profile 3" }, profiles), "182b")
  assert.equal(accountKeyForRecord({ account_source: "browser:Chrome/Profile 4" }, profiles), "3552")
  assert.equal(accountKeyForRecord({ account_source: "browser:Chrome/Default" }, profiles), "")
  assert.equal(accountKeyForRecord({}, profiles), "")
  const repairRoot = join(tmpdir(), "magpie-pirten-longrun", "repair-homes")
  assert.equal(
    repairHomeForAccount(join(repairRoot, "182b"), "3552"),
    join(repairRoot, "3552"),
  )
  const isolatedHome = join(tmpdir(), "magpie-pirten-longrun", "isolated-codex-home")
  assert.equal(repairHomeForAccount(isolatedHome, "182b"), isolatedHome)
})

test("续审撤回优先：同键副本无论先后都只选中独立失败记录", () => {
  const failure = { recorded_at: "2026-12-28T09:13:55Z", judged_at: "2026-12-28T11:12:06Z", reason_code: "few_user_turns", verdict: "fail", user_turns: 1, assistant_turns: 22 }
  const retracted = { ...failure, retracted: true }
  const independent = { ...failure, recorded_at: "2026-12-28T09:30:00Z" }

  assert.deepEqual(selectRepairRecords([failure, retracted, independent]), [independent])
  assert.deepEqual(selectRepairRecords([retracted, failure, independent]), [independent])
})

test("preflight 跳过工作目录含 Cargo.toml 的 Rust 会话", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-rust-"))
  const sessions = join(dir, "sessions", "2026", "12", "29")
  const rustDir = join(dir, "rust-project")
  const sid = "aaaaaaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee"
  await mkdir(sessions, { recursive: true })
  await mkdir(rustDir, { recursive: true })
  try {
    await writeFile(join(rustDir, "Cargo.toml"), "[package]\\nname = \\\"fixture\\\"\\n")
    await writeFile(join(sessions, "session-" + sid + ".jsonl"), jsonl([
      { timestamp: "2026-12-29T05:00:00.000Z", type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: rustDir } },
      { timestamp: "2026-12-29T05:00:01.000Z", type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: "2026-12-29T05:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "检查 Rust 项目" }] } },
      ...Array.from({ length: 16 }, (_, i) => ({ timestamp: "2026-12-29T05:01:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "reply " + i }] } })),
      { timestamp: "2026-12-29T05:02:00.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } },
    ]))
    const result = await run(["--scan-local", "--session", sid, "--codex-home", dir], { stdout: () => {} }, { loadPluginOptions: () => ({}), env: {} })
    assert.equal(result.summary.selected, 1)
    assert.equal(result.summary.wouldApply, 0)
    assert.match(result.summary.results[0].reason, /Rust project/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("preflight 跳过尾部真实用户消息尚未收尾的活跃会话", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qr-active-session-"))
  const sessions = join(dir, "sessions", "2026", "12", "31")
  const sid = "aaaaaaaa-bbbb-7ccc-8ddd-000000000099"
  await mkdir(sessions, { recursive: true })
  try {
    const file = join(sessions, `rollout-${sid}.jsonl`)
    await writeFile(file, jsonl([
      { timestamp: "2026-12-31T05:00:00.000Z", type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture" } },
      { timestamp: "2026-12-31T05:00:01.000Z", type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: "2026-12-31T05:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "仍在执行的会话" }] } },
      { timestamp: "2026-12-31T05:00:03.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "处理中" }] } },
    ]))
    assert.equal(summarizeRollout(file).taskOpen, true)
    const result = await run(["--direct", "--session", sid, "--codex-home", dir, "--state", join(dir, "state.json")], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
    })
    assert.equal(result.summary.skipped, 1)
    assert.match(result.summary.results[0].reason, /active task/)
    const stale = new Date(Date.now() - 31 * 60 * 1000)
    utimesSync(file, stale, stale)
    const staleResult = await run(["--direct", "--session", sid, "--codex-home", dir, "--state", join(dir, "state.json")], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
    })
    assert.equal(staleResult.summary.skipped, 0)
    assert.equal(staleResult.summary.wouldApply, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("按历史快照匹配 rollout，补录后的新用户轮次不污染历史计数", async () => {
  const { dir, file, rows } = await fixture()
  try {
    const summary = summarizeRollout(file)
    const record = { recorded_at: "2026-12-28T09:13:55Z", user_turns: 1, assistant_turns: 2, reason_code: "few_user_turns", verdict: "fail" }
    assert.equal(matchRecordToRollouts(record, [summary]).status, "matched")
    await writeFile(file, jsonl([
      ...rows,
      { timestamp: "2026-12-28T14:55:13.000Z", type: "event_msg", payload: { type: "task_started" } },
      { timestamp: "2026-12-28T14:55:15.465Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "后续用户轮次" }] } },
      { timestamp: "2026-12-28T14:55:22.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "后续回答" }] } },
      { timestamp: "2026-12-28T14:55:23.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "后续回答" } },
    ]))
    const after = summarizeRollout(file)
    assert.equal(after.events.filter((event) => event.role === "user").length, 2)
    assert.equal(matchRecordToRollouts(record, [after]).status, "matched")
    assert.equal(planLocalScans([after]).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("本地扫描和历史快照按响应计数并过滤系统注入", async () => {
  const { dir, file, rows } = await fixture()
  try {
    const timestamp = "2026-12-28T08:48:28Z"
    rows[2].payload.content = "<environment_context>workspace</environment_context>检查并发处理"
    rows.splice(3, 0,
      { timestamp, type: "response_item", payload: { type: "function_call", id: "c" } },
      { timestamp, type: "token_usage_record", payload: { response_id: "r" } },
      { timestamp, type: "response_item", payload: { type: "function_call_output", call_id: "c", output: "ok" } },
    )
    await writeFile(file, jsonl(rows))
    const summary = summarizeRollout(file)
    assert.equal(summary.firstUser, "检查并发处理")
    assert.equal(summary.realUserTurns, 1)
    assert.equal(summary.rawUserEvents.length, 2)
    assert.equal(summary.assistantTurns, 3)
    assert.equal(summary.orphanToolOutputs, 0)
    assert.equal(summary.unmatchedToolCalls, 0)
    assert.equal(planLocalScans([summary], { minAssistants: 3 }).length, 1)
    const match = matchRecordToRollouts({ recorded_at: "2026-12-28T09:13:55Z", user_turns: 1 }, [summary])
    assert.equal(match.snapshot.assistantTurns, 3)
    rows.splice(3, 3,
      { timestamp, type: "response_item", payload: { type: "tool_search_call", execution: "server", status: "completed" } },
      { timestamp, type: "event_msg", payload: { type: "token_usage_record", response_id: "server-search" } },
    )
    await writeFile(file, jsonl(rows))
    const server = summarizeRollout(file)
    assert.equal(server.assistantTurns, 3)
    assert.deepEqual(server.usageTimes, [Date.parse(timestamp)])
    assert.equal(server.unmatchedToolCalls, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("零候选与多候选不猜测", async () => {
  const { dir, file } = await fixture()
  try {
    const summary = summarizeRollout(file)
    const base = { recorded_at: "2026-12-28T09:13:55Z", user_turns: 1, assistant_turns: 2, reason_code: "few_user_turns", verdict: "fail" }
    assert.equal(matchRecordToRollouts({ ...base, user_turns: 9 }, [summary]).status, "unmatched")
    assert.equal(matchRecordToRollouts(base, [summary, { ...summary, sessionId: "another" }]).status, "ambiguous")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("唯一完成事件可匹配，即使质量页的助手计数口径与本地消息数不同", () => {
  const summary = {
    models: ["pirten/gpt-6.3-astra"],
    sessionId: "01a2bbd6-1b17-7372-8c7c-ed385348d033",
    file: "fixture.jsonl",
    events: [
      { role: "user", text: "审查代码", time: Date.parse("2026-12-28T08:48:21Z") },
      { role: "assistant", text: "done", time: Date.parse("2026-12-28T09:21:32Z") },
    ],
    taskCompletes: [{ time: Date.parse("2026-12-28T09:21:32.681Z") }],
  }
  const record = { recorded_at: "2026-12-28T09:21:33Z", user_turns: 1, assistant_turns: 18, reason_code: "few_user_turns", verdict: "fail" }
  assert.equal(matchRecordToRollouts(record, [summary]).status, "matched")
})

test("唯一事件时间可跨轮次口径失配自动匹配，不依赖手工 --locate", () => {
  const completedAt = Date.parse("2026-12-31T09:21:32.681Z")
  const summary = {
    models: ["pirten-longrun/gpt-6.3-astra"],
    lastModel: "pirten-longrun/gpt-6.3-astra",
    sessionId: "01a2bbd6-1b17-7372-8c7c-ed385348d033",
    file: "fixture.jsonl",
    events: [
      { role: "user", text: "第一轮", time: Date.parse("2026-12-31T08:48:21Z") },
      { role: "user", text: "第一轮补充", time: Date.parse("2026-12-31T08:48:25Z") },
      { role: "user", text: "第一轮再次补充", time: Date.parse("2026-12-31T08:48:30Z") },
      ...Array.from({ length: 30 }, (_, index) => ({
        role: "assistant",
        text: `完成 ${index}`,
        time: Date.parse("2026-12-31T08:49:00Z") + index * 1000,
      })),
    ],
    taskCompletes: [{ time: completedAt }],
    usageTimes: [completedAt],
  }
  const record = {
    recorded_at: "2026-12-31T09:21:33Z",
    user_turns: 1,
    assistant_turns: 7,
    reason_code: "few_user_turns",
    verdict: "fail",
  }
  const completion = matchRecordToRollouts(record, [summary])
  assert.equal(completion.status, "matched")
  assert.equal(completion.matchType, "task_complete")
  assert.equal(completion.deltaMs, 319)

  const usage = matchRecordToRollouts(
    { ...record, assistant_turns: 24 },
    [{ ...summary, taskCompletes: [{ time: completedAt - 60_000 }] }],
  )
  assert.equal(usage.status, "matched")
  assert.equal(usage.matchType, "usage_event")
  assert.equal(usage.deltaMs, 319)

  const ambiguous = matchRecordToRollouts(record, [summary, {
    ...summary,
    sessionId: "01a2bbd6-1b17-7372-8c7c-ed385348d044",
  }])
  assert.equal(ambiguous.status, "ambiguous")
})

test("记录后被中止的继续不算已补，完成的后续轮次才算已补", () => {
  const base = {
    models: ["pirten/gpt-6.3-astra"],
    sessionId: "01a2bb76-dbd0-7f00-8ce3-7803a2342afc",
    file: "fixture.jsonl",
    events: [
      { role: "user", text: "审查代码", time: Date.parse("2026-12-28T07:04:21Z") },
      ...Array.from({ length: 26 }, (_, index) => ({
        role: "assistant",
        text: `done ${index}`,
        time: Date.parse("2026-12-28T07:38:34Z"),
      })),
      { role: "user", text: "继续", time: Date.parse("2026-12-28T07:40:09Z") },
    ],
    taskCompletes: [{ time: Date.parse("2026-12-28T07:39:54.610Z") }],
  }
  const record = { recorded_at: "2026-12-28T07:39:25Z", user_turns: 1, assistant_turns: 26, reason_code: "few_user_turns", verdict: "fail" }
  assert.equal(matchRecordToRollouts(record, [base]).status, "matched")
  const completed = {
    ...base,
    events: [...base.events, { role: "assistant", text: "follow-up done", time: Date.parse("2026-12-28T15:16:08Z") }],
    taskCompletes: [...base.taskCompletes, { time: Date.parse("2026-12-28T15:16:08Z") }],
  }
  assert.equal(matchRecordToRollouts(record, [completed]).status, "already_remediated")
})

test("--session 仍要求有历史匹配证据", () => {
  const summary = {
    sessionId: "01a2bbd6-1da6-7d73-b79a-e13b64a12ae5",
    file: "fixture.jsonl",
    events: [],
    taskCompletes: [],
  }
  const record = {
    recorded_at: "2026-12-28T09:13:55Z",
    judged_at: "2026-12-28T11:12:06Z",
    user_turns: 1,
    assistant_turns: 22,
    reason_code: "few_user_turns",
    verdict: "fail",
  }
  const plans = planRepairs([record], [summary], { session: summary.sessionId, recordedAt: "", matchToleranceMs: 900_000 })
  assert.equal(plans.length, 1)
  assert.equal(plans[0].status, "unmatched")
})

test("指定会话错配：A 已撤回，唯一有效记录的完成时间指向 B", () => {
  const active = { recorded_at: "2026-12-28T09:21:33Z", user_turns: 1, assistant_turns: 1, reason_code: "few_user_turns", verdict: "fail" }
  const retracted = { ...active, recorded_at: "2026-12-28T09:13:55Z", retracted: true }
  const records = [retracted, active]
  const rollouts = records.map((record, index) => {
    const time = Date.parse(record.recorded_at) - 300
    return {
      models: ["pirten/gpt-6.3-astra"],
      sessionId: index === 0 ? "A" : "B",
      events: [{ role: "user", time: time - 1000 }, { role: "assistant", time }],
      taskCompletes: [{ time }],
    }
  })

  const [correct] = planRepairs(records, rollouts, { session: "B" })
  assert.equal(correct.status, "matched")
  assert.equal(correct.summary.sessionId, "B")
  assert.deepEqual(correct.record, active)

  const [wrong] = planRepairs(records, rollouts, { session: "A" })
  assert.equal(wrong.status, "unmatched")
  assert.equal(wrong.summary, null)
  assert.equal(planRepairs([active], rollouts, { session: "A" })[0].status, "unmatched")
  const alsoMatches = { ...rollouts[1], sessionId: "C" }
  const [conflict] = planRepairs([active], [...rollouts, alsoMatches], { session: "A" })
  assert.equal(conflict.status, "unmatched")
  assert.equal(conflict.summary, null)
  assert.equal(planRepairs(records, [rollouts[0]], { session: "A" })[0].status, "unmatched")
  const sameTime = [active, { ...active, assistant_turns: 2 }]
  const nearby = { ...active, recorded_at: new Date(rollouts[0].taskCompletes[0].time + 2000).toISOString() }
  const closeB = { ...rollouts[1], events: rollouts[0].events, taskCompletes: [{ time: Date.parse(nearby.recorded_at) }] }
  assert.equal(planRepairs([retracted, nearby], [rollouts[0], closeB], { session: "A" })[0].status, "unmatched")
  assert.equal(planRepairs([retracted, nearby], [rollouts[0]], { session: "A" })[0].status, "unmatched")
  assert.equal(planRepairs([retracted, nearby], [rollouts[0]], { recordedAt: nearby.recorded_at })[0].status, "unmatched")
  assert.throws(() => planRepairs(sameTime, rollouts, { session: "B", recordedAt: active.recorded_at }), /2 quality records/)
})

test("续跑参数只接受 Pirten 自有模型，并保持非交互和低推理", () => {
  const args = buildResumeArgs({
    provider: "pirten-longrun", model: "gpt-6.2-sol", effort: "low",
    prompt: "短任务", sessionId: "01a2bbd6-1da6-7d73-b79a-e13b64a12ae5",
  })
  assert.deepEqual(args.slice(0, 8), ["exec", "resume", "-m", "pirten-longrun/gpt-6.2-sol", "--effort", "low", "-c", 'approval_policy="never"'])
  assert.ok(args.includes("--skip-git-repo-check"))
  assert.equal(args.at(-1), "短任务")
  assert.equal(resolveModel({ model: "gpt-6.2-sol" }), "pirten-longrun/gpt-6.2-sol")
  assert.equal(resolveModel({ provider: "pirten", model: "gpt-6.3-astra" }), "pirten/gpt-6.3-astra")
  assert.equal(resolveModel({ provider: "pirten-2", model: "gpt-6.2-sol" }), "pirten-2/gpt-6.2-sol")
  for (const [provider, model] of [
    ["openkodo", "deepseek-v4.1-flash-1214"],
    ["capy", "gpt-6.2-sol"],
    ["", "openkodo/deepseek-v4.1-flash-1214"],
    ["pirten-longrun", "unknown-model"],
  ]) {
    assert.throws(() => resolveModel({ provider, model }), /Pirten/)
  }
})

test("续审参数只接受十进制安全正整数，保留条数上限和小数小时", () => {
  const opts = parseArgs(["--limit", String(Number.MAX_SAFE_INTEGER), "--since-hours", "0.5"], undefined, {})
  assert.equal(opts.limit, 10)
  assert.equal(opts.sinceHours, 0.5)

  const flags = [
    "--limit", "--min-users", "--max-users", "--min-assistants", "--max-assistants",
    "--timeout-ms", "--match-tolerance-ms", "--max-input-tokens",
  ]
  for (const flag of flags) {
    for (const value of ["9007199254740992", "1e2", "0x10", "10.0", "+10", " 10 ", "0", "-1", "1.5"]) {
      assert.throws(() => parseArgs([flag, value], undefined, {}), new RegExp(flag), `${flag} ${value}`)
    }
  }
})

test("CLI、环境变量和插件配置的模型优先级正确且只允许 Pirten", () => {
  const defaults = { qualityRepairModel: "pirten/gpt-6.3-astra", qualityRepairEffort: "low" }
  const configured = parseArgs([], defaults, {})
  assert.equal(resolveModel(configured), "pirten/gpt-6.3-astra")
  const env = parseArgs([], defaults, {
    QUALITY_REPAIR_PROVIDER: "pirten-2",
    QUALITY_REPAIR_MODEL: "gpt-6.2-sol",
    QUALITY_REPAIR_EFFORT: "medium",
  })
  assert.equal(resolveModel(env), "pirten-2/gpt-6.2-sol")
  assert.equal(env.effort, "medium")
  const cli = parseArgs(["--provider", "pirten-longrun", "--model", "gpt-6.3-astra"], defaults, {})
  assert.equal(resolveModel(cli), "pirten-longrun/gpt-6.3-astra")
  assert.throws(() => parseArgs(["--model", "openkodo/deepseek-v4.1-flash-1214"], defaults, {}), /Pirten/)
  assert.throws(() => parseArgs([], defaults, { QUALITY_REPAIR_PROVIDER: "capy" }), /Pirten/)
})

test("默认从多条只读短任务随机抽取且不附加自动化前缀，支持自定义池与后缀", () => {
  const defaults = parseArgs([], undefined, {})
  assert.ok(defaults.prompts.length >= 6)
  assert.equal(defaults.promptPrefix, "")
  const pickedFirst = buildPrompt(defaults, () => 0)
  const pickedLast = buildPrompt(defaults, () => 0.99)
  assert.notEqual(pickedFirst, pickedLast)
  assert.ok(!pickedFirst.startsWith("["))
  assert.ok(!pickedLast.startsWith("["))
  assert.equal(isRealUser(pickedFirst), true)
  assert.equal(isMeaningfulUser(pickedFirst), true)

  // 可重复传 --prompt 组成自定义随机池，--prompt-prefix 可自定义或置空关闭
  const multiCli = parseArgs(
    ["--prompt", "短任务A", "--prompt", "短任务B", "--prompt-prefix", "[qr-custom]"],
    undefined,
    {},
  )
  assert.deepEqual(multiCli.prompts, ["短任务A", "短任务B"])
  assert.equal(buildPrompt(multiCli, () => 0), "[qr-custom] 短任务A")
  assert.equal(buildPrompt(multiCli, () => 0.9), "[qr-custom] 短任务B")

  const noPrefix = parseArgs(["--prompt", "单条覆盖", "--prompt-prefix", ""], undefined, {})
  assert.equal(buildPrompt(noPrefix), "单条覆盖")

  // 环境变量支持单条覆盖与前缀覆盖
  const fromEnv = parseArgs([], undefined, {
    QUALITY_REPAIR_PROMPT: "环境变量追问",
    QUALITY_REPAIR_PROMPT_PREFIX: "[qr-env]",
  })
  assert.equal(buildPrompt(fromEnv), "[qr-env] 环境变量追问")

  // 插件配置自定义随机池时生效
  const fromPluginPool = parseArgs([], {
    qualityRepairPrompts: ["插件池一", "插件池二"],
    qualityRepairPromptPrefix: "[qr-plugin]",
  }, {})
  assert.equal(buildPrompt(fromPluginPool, () => 0.75), "[qr-plugin] 插件池二")
})

test("从 Magpie plugins.json 或选项 JSON 中提取本插件配置", () => {
  assert.deepEqual(extractPluginOptions({
    plugins: [
      { spec: "openkodo@latest", options: { qualityRepairModel: "openkodo/should-not-be-used" } },
      {
        spec: "github:wengchengjian/magpie-pirten-longrun",
        options: { qualityRepairModel: "pirten/gpt-6.3-astra" },
      },
    ],
  }), { qualityRepairModel: "pirten/gpt-6.3-astra" })
  assert.deepEqual(extractPluginOptions({
    magpie: { options: { qualityRepairModel: "pirten-2/gpt-6.2-sol" } },
  }), { qualityRepairModel: "pirten-2/gpt-6.2-sol" })
  assert.deepEqual(extractPluginOptions({
    qualityRepairModel: "gpt-6.3-astra",
  }), { qualityRepairModel: "gpt-6.3-astra" })
  assert.deepEqual(extractPluginOptions({
    plugins: [{
      spec: "C:\\renamed-checkout\\local-pirten-plugin",
      options: { qualityRepairEffort: "medium" },
    }],
  }), { qualityRepairEffort: "medium" })
})

test("--help 不解析环境中的无效模型配置", async () => {
  let output = ""
  const result = await run(["--help"], { stdout: (text) => { output += text } }, {
    env: { QUALITY_REPAIR_MODEL: "openkodo/deepseek-v4.1-flash-1214" },
  })
  assert.equal(result.exitCode, 0)
  assert.match(output, /只接受 Pirten 自有模型/)
})

test("状态文件损坏时拒绝读取，避免覆盖原状态", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-state-"))
  const state = join(dir, "state.json")
  try {
    writeFileSync(state, "{broken", "utf8")
    assert.throws(() => loadState(state), /not valid JSON/)
    assert.equal(readFileSync(state, "utf8"), "{broken")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("质量接口网络失败不误报登录失效", async () => {
  await assert.rejects(fetchQuality({ authToken: "token", qualityApi: "https://example.test/quality" }, () => ({
    status: 7,
    httpStatus: 0,
    stdout: "",
    stderr: "proxy connection refused",
  })), /quality API request failed: proxy connection refused/)
})

test("质量接口无可修复记录时不扫描本地会话", async () => {
  let scans = 0
  const record = { recorded_at: "2026-12-28T09:13:55Z", judged_at: "2026-12-28T11:12:06Z", user_turns: 1, assistant_turns: 22, reason_code: "few_user_turns", verdict: "pending" }
  const result = await run(["--limit", "10"], { stdout: () => {} }, {
    scanRollouts: () => {
      scans++
      return []
    },
    fetchQuality: () => [record],
    loadPluginOptions: () => ({}),
    env: {},
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.summary.selected, 0)
  assert.equal(scans, 0)
})

test("指定 Codex 会话按文件名过滤，跳过无关 rollout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-session-"))
  const sessions = join(dir, "sessions", "2026", "12", "29")
  await mkdir(sessions, { recursive: true })
  const sid = "01a2c3ba-78b8-7f62-9918-f0d6d9457953"
  try {
    await writeFile(join(sessions, "unrelated.jsonl"), "{broken")
    await writeFile(join(sessions, `rollout-${sid}.jsonl`), jsonl([
      { timestamp: "2026-12-29T05:35:07.000Z", type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture" } },
      { timestamp: "2026-12-29T05:35:08.000Z", type: "response_item", payload: { type: "message", role: "user", content: "检查" } },
      { timestamp: "2026-12-29T05:35:09.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } },
    ]))
    const found = scanRollouts(dir, { client: "codex", sessionId: sid })
    assert.equal(found.length, 1)
    assert.equal(found[0].sessionId, sid)
    assert.equal(scanRollouts(dir, { client: "codex", sessionId: "00000000-0000-7000-8000-000000000000" }).length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("有远端会话 ID 时按客户端依次查找，找到后停止扫描", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-client-"))
  const file = join(dir, "session.jsonl")
  const sid = "01a2c3ba-78b8-7f62-9918-f0d6d9457953"
  await writeFile(file, "{}\n")
  const scanClients = []
  try {
    const record = { recorded_at: "2026-12-28T09:13:55Z", judged_at: "2026-12-28T11:12:06Z", user_turns: 1, assistant_turns: 3, reason_code: "few_user_turns", verdict: "fail" }
    const summary = {
      client: "claude",
      sessionId: sid,
      file,
      threadSource: "user",
      models: ["pirten-longrun/gpt-6.3-astra"],
      events: [{ role: "user", time: Date.parse("2026-12-28T09:10:00Z") }, { role: "assistant", time: Date.parse("2026-12-28T09:13:54.500Z") }],
      taskCompletes: [{ time: Date.parse("2026-12-28T09:13:54.500Z") }],
    }
    record.session_id = sid
    const result = await run(["--session", sid, "--state", join(dir, "state.json"), "--json"], { stdout: () => {} }, {
      scanRollouts: (_sessionsDir, opts) => {
        scanClients.push(opts.client)
        return opts.client === "claude" ? [summary] : []
      },
      fetchQuality: () => [record],
      loadPluginOptions: () => ({}),
      env: {},
    })
    assert.equal(result.summary.wouldApply, 1)
    assert.deepEqual(scanClients, ["codex", "claude"])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("apply 成功后写入 applied，第二次执行不再调用续跑", async () => {
  const { dir, file, rows } = await fixture()
  const state = join(dir, "state.json")
  const pluginsFile = join(dir, "plugins.json")
  writeFileSync(pluginsFile, JSON.stringify({
    plugins: [
      { spec: "@magpie-community/other@latest", options: { qualityRepairModel: "openkodo/ignored" } },
      {
        spec: "github:wengchengjian/magpie-pirten-longrun",
        options: {
          qualityRepairModel: "pirten/gpt-6.3-astra",
          qualityRepairEffort: "medium",
          qualityRepairPrompt: "插件配置提示",
        },
      },
    ],
  }))
  let calls = 0
  let captured
  try {
    const record = { recorded_at: "2026-12-28T09:13:55Z", judged_at: "2026-12-28T11:12:06Z", user_turns: 1, assistant_turns: 2, reason_code: "few_user_turns", verdict: "fail" }
    const deps = {
      scanRollouts: () => [summarizeRollout(file)],
      fetchQuality: () => [record],
      ensureUnarchived: () => "",
      executeResume: (_match, opts) => {
        calls++
        captured = opts
        appendFileSync(file, jsonl(repairRows(_match.prompt)))
        return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 10 }
      },
    }
    const argv = ["--apply", "--state", state, "--codex-home", dir, "--plugin-options-file", pluginsFile, "--limit", "1"]
    const first = await run(argv, { stdout: () => {} }, deps)
    assert.equal(first.exitCode, 0)
    assert.equal(first.summary.applied, 1)
    assert.equal(first.summary.provider, "pirten")
    assert.equal(first.summary.model, "pirten/gpt-6.3-astra")
    assert.equal(first.summary.effort, "medium")
    assert.equal(captured.prompt, "插件配置提示")
    assert.equal(resolveModel(captured), "pirten/gpt-6.3-astra")
    const second = await run(argv, { stdout: () => {} }, deps)
    assert.equal(second.exitCode, 0)
    assert.equal(second.summary.skipped, 1)
    assert.equal(calls, 1)
    assert.equal(JSON.parse(readFileSync(state, "utf8")).records[qualityRecordKey(record)].outcome, "applied")
    assert.equal(existsSync(`${state}.lock`), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("--include-pending 可修复判定中且可修复的低质量会话，默认干跑仍不选 pending", async () => {
  const { dir, file, rows } = await fixture()
  const state = join(dir, "state.json")
  const record = {
    recorded_at: "2026-12-28T09:13:55Z",
    judged_at: "",
    user_turns: 1,
    assistant_turns: 2,
    reason_code: "few_user_turns",
    verdict: "pending",
  }
  let calls = 0
  const deps = {
    scanRollouts: () => [summarizeRollout(file)],
    fetchQuality: () => [record],
    ensureUnarchived: () => "",
    executeResume: ({ prompt }) => {
      calls++
      appendFileSync(file, jsonl(repairRows(prompt)))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 10 }
    },
  }
  const base = ["--apply", "--state", state, "--codex-home", dir, "--limit", "1"]
  const ignored = await run(base, { stdout: () => {} }, deps)
  assert.equal(ignored.summary.selected, 0)
  const applied = await run([...base, "--include-pending"], { stdout: () => {} }, deps)
  assert.equal(applied.exitCode, 0)
  assert.equal(applied.summary.applied, 1)
  assert.equal(calls, 1)
  const again = await run([...base, "--include-pending"], { stdout: () => {} }, deps)
  assert.equal(again.summary.skipped, 1)
  assert.equal(calls, 1)
})

test("--all-accounts 校验会话归属，并把 repair-home 切换到记录所属账号", async () => {
  const { dir, file, rows } = await fixture()
  const state = join(dir, "state.json")
  const scanHome = join(dir, "repair-homes", "3552")
  await mkdir(scanHome, { recursive: true })
  const record = {
    recorded_at: "2026-12-28T09:13:55Z",
    judged_at: "",
    user_turns: 1,
    assistant_turns: 2,
    reason_code: "few_user_turns",
    verdict: "fail",
    account_source: "browser:Chrome/Profile 3",
  }
  let ownerKey = "3552"
  let calls = 0
  let captured
  const deps = {
    loadPluginOptions: () => ({}),
    env: {},
    accountProfiles: { "182b": "Chrome/Profile 3", "3552": "Chrome/Profile 4" },
    resolveSessionOwner: () => ({ key: ownerKey }),
    scanRollouts: () => [summarizeRollout(file)],
    fetchQuality: () => [record],
    ensureUnarchived: () => "",
    executeResume: (match) => {
      calls++
      captured = match
      appendFileSync(file, jsonl(repairRows(match.prompt)))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 10 }
    },
  }
  const argv = ["--all-accounts", "--apply", "--state", state, "--codex-home", scanHome, "--limit", "1"]
  const mismatch = await run(argv, { stdout: () => {} }, deps)
  assert.equal(mismatch.summary.skipped, 1)
  assert.match(mismatch.summary.results[0].reason, /does not match record account 182b/)
  assert.equal(calls, 0)

  assert.throws(() => parseArgs(["--key", "3552", "--auth-token-file", "a", "--auth-token-file", "b"], undefined, {}), /multiple.*--auth-token-file/)
  const keyArgv = ["--key", "3552", ...argv.slice(1)]
  const wrongKey = await run(keyArgv, { stdout() {} }, deps)
  assert.equal(wrongKey.summary.skipped, 1)
  assert.equal(calls, 0)

  ownerKey = "182b"
  const byKey = await run(["--key", "182b", ...argv.slice(1), "--state", join(dir, "key-state.json")], { stdout() {} }, {
    ...deps,
    env: { PIRTEN_AUTH_TOKEN_FILE: "other-file" },
    fetchQuality: opts => {
      assert.equal(opts.env.PIRTEN_AUTH_TOKEN_FILE, undefined)
      assert.equal(opts.authTokenFile, "")
      return [record]
    },
    executeResume: match => {
      captured = match
      return { result: { status: 1, stderr: "test failure" } }
    },
  })
  assert.equal(byKey.summary.failed, 1)
  assert.equal(captured.codexHome, join(dir, "repair-homes", "182b"))
  const matched = await run(argv, { stdout: () => {} }, deps)
  assert.equal(matched.summary.applied, 1)
  assert.equal(calls, 1)
  assert.equal(captured.accountKey, "182b")
  assert.equal(captured.codexHome, join(dir, "repair-homes", "182b"))
})

test("CLI 超时但用户轮次已写入时标 partial，后续 --retry-failed 不重复补", async () => {
  const { dir, file, rows } = await fixture()
  const state = join(dir, "state.json")
  let calls = 0
  try {
    const record = { recorded_at: "2026-12-28T09:13:55Z", judged_at: "2026-12-28T11:12:06Z", user_turns: 1, assistant_turns: 2, reason_code: "few_user_turns", verdict: "fail" }
    const deps = {
      scanRollouts: () => [summarizeRollout(file)],
      fetchQuality: () => [record],
      ensureUnarchived: () => "",
      loadPluginOptions: () => ({}),
      env: {},
      executeResume: () => {
        calls++
        writeFileSync(file, jsonl([
          ...rows,
          { timestamp: "2026-12-28T14:55:13.000Z", type: "event_msg", payload: { type: "task_started" } },
          { timestamp: "2026-12-28T14:55:15.465Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "短复核" }] } },
        ]))
        return { result: { error: { code: "ETIMEDOUT", message: "timeout" } }, elapsedMs: 10 }
      },
    }
    const argv = ["--apply", "--state", state, "--codex-home", dir, "--limit", "1"]
    const first = await run(argv, { stdout: () => {} }, deps)
    assert.equal(first.exitCode, 1)
    assert.equal(first.summary.partial, 1)
    assert.equal(JSON.parse(readFileSync(state, "utf8")).records[qualityRecordKey(record)].outcome, "partial")
    const second = await run([...argv, "--retry-failed"], { stdout: () => {} }, deps)
    assert.equal(second.summary.skipped, 1)
    assert.equal(calls, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("遗留 running 已写入用户轮次时转 partial，不再次续跑", async () => {
  const { dir, file, rows } = await fixture()
  const state = join(dir, "state.json")
  let calls = 0
  try {
    const record = { recorded_at: "2026-12-28T09:13:55Z", judged_at: "2026-12-28T11:12:06Z", user_turns: 1, assistant_turns: 2, reason_code: "few_user_turns", verdict: "fail" }
    writeFileSync(file, jsonl([
      ...rows,
      { timestamp: "2026-12-28T14:55:15.465Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "遗留用户轮次" }] } },
    ]))
    writeFileSync(state, JSON.stringify({
      version: 1,
      records: {
        [qualityRecordKey(record)]: {
          ...record,
          session_id: "01a2bbd6-1da6-7d73-b79a-e13b64a12ae5",
          outcome: "running",
          updated_at: "2026-12-28T09:14:00Z",
        },
      },
    }))
    const deps = {
      scanRollouts: () => [summarizeRollout(file)],
      fetchQuality: () => [record],
      ensureUnarchived: () => "",
      loadPluginOptions: () => ({}),
      env: {},
      executeResume: () => { calls++; throw new Error("should not run") },
    }
    const result = await run(["--apply", "--retry-failed", "--state", state, "--codex-home", dir], { stdout: () => {} }, deps)
    assert.equal(result.exitCode, 1)
    assert.equal(result.summary.partial, 1)
    assert.equal(calls, 0)
    assert.equal(JSON.parse(readFileSync(state, "utf8")).records[qualityRecordKey(record)].outcome, "partial")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("活跃进程持锁时拒绝第二个 apply 实例", async () => {
  const { dir } = await fixture()
  const state = join(dir, "state.json")
  try {
    writeFileSync(`${state}.lock`, JSON.stringify({ pid: process.pid, token: "someone-else" }))
    await assert.rejects(
      run(["--apply", "--state", state, "--codex-home", dir], { stdout: () => {} }, {
        fetchQuality: () => { throw new Error("must not fetch while locked") },
      }),
      /state lock exists/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("自动匹配排除非 Pirten 模型、子代理、续写页与分叉会话，并支持 --exact-only 与干跑审计视图", async t => {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-audit-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.equal(isPirtenModelRef("pirten-longrun/gpt-6.3-astra"), true)
  assert.equal(isPirtenModelRef("auto/gpt-6.3-astra"), true)
  assert.equal(isPirtenModelRef("group/auto-gpt-6-2-sol"), true)
  assert.equal(isPirtenModelRef("capy/deepseek/deepseek-v4.1-flash-1214"), false)
  assert.equal(isPirtenModelRef("openkodo/deepseek-v4.1-flash-1214"), false)

  const record = {
    recorded_at: "2026-12-28T07:39:25Z",
    judged_at: "2026-12-28T09:35:41Z",
    user_turns: 1,
    assistant_turns: 2,
    reason_code: "few_user_turns",
    verdict: "fail",
  }
  const base = {
    sessionId: "01a2bb76-dbd0-7f00-8ce3-7803a2342afc",
    file: "fixture.jsonl",
    threadSource: "user",
    models: ["pirten-longrun/gpt-6.3-astra"],
    cwd: "F:\\project\\demo",
    firstUser: "审查代码，排查并发竞态",
    events: [
      { role: "user", text: "审查代码，排查并发竞态", time: Date.parse("2026-12-28T07:35:00Z") },
      { role: "assistant", text: "a1", time: Date.parse("2026-12-28T07:38:00Z") },
      { role: "assistant", text: "a2", time: Date.parse("2026-12-28T07:38:34Z") },
    ],
    taskCompletes: [{ time: Date.parse("2026-12-28T07:39:54.610Z") }],
  }

  // 非 Pirten 模型、子代理、分叉会话一律排除；合法分页续写页会按逻辑会话聚合后参与匹配
  assert.equal(isAutoMatchCandidate({ ...base, models: ["capy/deepseek/deepseek-v4.1-flash-1214"] }), false)
  assert.equal(isAutoMatchCandidate({ ...base, models: ["magpie/pirten-longrun/gemini-4-neon-high"] }), false)
  assert.equal(isAutoMatchCandidate({ ...base, threadSource: "subagent" }), false)
  assert.equal(isAutoMatchCandidate({ ...base, threadSource: "guardian_review" }), false)
  assert.equal(isAutoMatchCandidate({ ...base, historyBase: "01a2bb76-0000-0000-0000-000000000000", historyMode: "paginated" }), true)
  assert.equal(isAutoMatchCandidate({ ...base, forkedFrom: "01a2bb76-0000-0000-0000-000000000000" }), false)

  // 非 Pirten 同时间窗候选不会触发误匹配或伪造 ambiguous
  const nonPirten = { ...base, sessionId: "non-pirten-1", models: ["capy/deepseek/deepseek-v4.1-flash-1214"] }
  const subagent = { ...base, sessionId: "subagent-1", threadSource: "subagent" }
  const matched = matchRecordToRollouts(record, [nonPirten, subagent, base])
  assert.equal(matched.status, "matched")
  assert.equal(matched.summary.sessionId, base.sessionId)
  assert.equal(matched.matchType, "window_fallback")
  assert.equal(matched.deltaMs, 51_000)

  // --exact-only 禁用时间窗兜底，只接受 task_complete ±1s
  assert.equal(matchRecordToRollouts(record, [base], { exactOnly: true }).status, "unmatched")
  const exact = matchRecordToRollouts(record, [{
    ...base,
    taskCompletes: [{ time: Date.parse("2026-12-28T07:39:25.400Z") }],
  }], { exactOnly: true })
  assert.equal(exact.status, "matched")
  assert.equal(exact.matchType, "task_complete")
  assert.equal(exact.deltaMs, 400)

  // 默认 3 分钟窗口拦截超过 3 分钟的远时间候选
  assert.equal(parseArgs([], undefined, {}).matchToleranceMs, 180_000)
  const tooOld = {
    ...base,
    events: [
      { role: "user", text: "很久以前的会话", time: Date.parse("2026-12-28T07:20:00Z") },
      { role: "assistant", text: "a1", time: Date.parse("2026-12-28T07:25:00Z") },
      { role: "assistant", text: "a2", time: Date.parse("2026-12-28T07:30:00Z") },
    ],
  }
  assert.equal(matchRecordToRollouts(record, [tooOld]).status, "unmatched")

  // 干跑输出包含匹配方式、模型、cwd 与首句预览
  let outText = ""
  const dry = await run(["--exact-only", "--state", join(dir, "state.json")], { stdout: (chunk) => { outText += chunk } }, {
    loadPluginOptions: () => ({}),
    env: {},
    fetchQuality: () => [record],
    scanRollouts: () => [{
      ...base,
      file: import.meta.filename,
      taskCompletes: [{ time: Date.parse("2026-12-28T07:39:25.300Z") }],
    }],
  })
  assert.equal(dry.exitCode, 0)
  assert.equal(dry.summary.wouldApply, 1)
  assert.match(outText, /match=task_complete\(300ms\)/)
  assert.match(outText, /model=pirten-longrun\/gpt-6\.3-astra/)
  assert.match(outText, /审查代码，排查并发竞态/)
})

test("--scan-local 事前扫描本地单轮 Pirten 主会话并支持 --since-hours，不访问质量接口", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-local-"))
  const state = join(dir, "state.json")
  const sessions = join(dir, "sessions", "2026", "12", "29")
  await mkdir(sessions, { recursive: true })
  const riskId = "11111111-2222-7333-8444-555555555555"
  const safeId = "22222222-3333-7444-8555-666666666666"
  const capyId = "33333333-4444-7555-8666-777777777777"
  const writeRollout = async (id, { model, users, assistants, ts, threadSource = "user" }) => {
    const file = join(sessions, `rollout-2026-12-29T10-00-00-${id}.jsonl`)
    const rows = [
      { timestamp: ts, type: "session_meta", payload: { id, session_id: id, thread_source: threadSource, cwd: "F:\\project\\demo" } },
      { timestamp: ts, type: "turn_context", payload: { model } },
      ...users.map((text) => ({ timestamp: ts, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } })),
      ...Array.from({ length: assistants }, (_, i) => ({ timestamp: ts, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `reply ${i}` }] } })),
      { timestamp: ts, type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } },
    ]
    await writeFile(file, jsonl(rows))
    return file
  }
  try {
    const riskFile = await writeRollout(riskId, { model: "pirten-longrun/gpt-6.3-astra", users: ["分析并发锁问题"], assistants: 16, ts: "2026-12-29T05:30:00.000Z" })
    await writeRollout(safeId, { model: "pirten-longrun/gpt-6.3-astra", users: ["第一轮提问", "第二轮追问"], assistants: 18, ts: "2026-12-29T05:30:00.000Z" })
    await writeRollout(capyId, { model: "capy/deepseek/deepseek-v4.1-flash-1214", users: ["非 Pirten 任务"], assistants: 20, ts: "2026-12-29T05:30:00.000Z" })

    assert.throws(() => parseArgs(["--scan-local", "--direct", "--session", riskId], undefined, {}), /cannot be combined/)
    assert.throws(() => parseArgs(["--direct"], undefined, {}), /requires --session/)
    assert.throws(() => parseArgs(["--scan-local", "--quality-file", "q.json"], undefined, {}), /do not use/)

    const now = () => Date.parse("2026-12-29T06:00:00.000Z")
    let output = ""
    const dry = await run(["--scan-local", "--since-hours", "2", "--codex-home", dir, "--state", state], { stdout: (c) => { output += c } }, {
      loadPluginOptions: () => ({}),
      env: {},
      now,
      fetchQuality: () => { throw new Error("must not call quality API in --scan-local") },
    })
    assert.equal(dry.exitCode, 0)
    assert.equal(dry.summary.source, "local-scan")
    assert.equal(dry.summary.selected, 1)
    assert.equal(dry.summary.wouldApply, 1)
    assert.equal(dry.summary.results[0].sessionId, riskId)
    assert.match(output, /match=local_scan/)
    assert.match(output, /u=1 a=16/)

    // --since-hours 窗口过滤旧会话
    const tooRecent = await run(["--scan-local", "--since-hours", "0.1", "--codex-home", dir, "--state", state], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
      now,
      fetchQuality: () => { throw new Error("must not call quality API") },
    })
    assert.equal(tooRecent.summary.selected, 0)

    // --direct 可脱离质量接口直接补指定单会话（即使原会话已有 2 轮用户）
    let calls = 0
    const direct = await run(["--direct", "--session", safeId, "--apply", "--codex-home", dir, "--state", state], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
      fetchQuality: () => { throw new Error("must not call quality API in --direct") },
      ensureUnarchived: () => "",
      executeResume: (match) => {
        calls++
        appendFileSync(match.summary.file, jsonl(repairRows(match.prompt, 1)))
        return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 12 }
      },
    })
    assert.equal(direct.exitCode, 0)
    assert.equal(direct.summary.source, "direct")
    assert.equal(direct.summary.applied, 1)
    assert.equal(calls, 1)
    assert.equal(planLocalScans([summarizeRollout(riskFile)], { minAssistants: 15 }, now()).length, 1)
    assert.equal(planDirectRepair([], { session: "missing-id" })[0].status, "unmatched")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("支持 Claude 会话扫描与续跑，且会话中途切换模型仍能识别 Pirten 侧单轮风险", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-claude-"))
  const codexHome = join(dir, "codex")
  const claudeHome = join(dir, "claude")
  const codexDir = join(codexHome, "sessions", "2026", "12", "29")
  const claudeProj = join(claudeHome, "projects", "demo-proj")
  const claudeSub = join(claudeProj, "subagents")
  await mkdir(codexDir, { recursive: true })
  await mkdir(claudeSub, { recursive: true })

  const switchedId = "aaaaaaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee"
  const claudePirtenId = "bbbbbbbb-cccc-7ddd-8eee-ffffffffffff"
  const claudeDeepseekId = "cccccccc-dddd-7eee-8fff-111111111111"
  const claudeSubId = "dddddddd-eeee-7fff-8111-222222222222"

  try {
    // 1. Codex 会话：第 1 轮在 Pirten 跑了 16 轮助手，第 2 轮切到 OpenKodo → Pirten 侧仍只有 1 轮用户！
    await writeFile(join(codexDir, `rollout-2026-12-29T10-00-00-${switchedId}.jsonl`), jsonl([
      { timestamp: "2026-12-29T05:00:00.000Z", type: "session_meta", payload: { id: switchedId, session_id: switchedId, thread_source: "user", cwd: "F:\\project\\switched" } },
      { timestamp: "2026-12-29T05:00:01.000Z", type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: "2026-12-29T05:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "重构核心调度器" }] } },
      ...Array.from({ length: 16 }, (_, i) => ({ timestamp: "2026-12-29T05:05:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `pirten ${i}` }] } })),
      { timestamp: "2026-12-29T05:06:00.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } },
      { timestamp: "2026-12-29T05:10:00.000Z", type: "turn_context", payload: { model: "openkodo/deepseek-v4.1-flash-1214" } },
      { timestamp: "2026-12-29T05:10:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "切到 openkodo 顺便写注释" }] } },
      { timestamp: "2026-12-29T05:10:05.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "openkodo reply" }] } },
      { timestamp: "2026-12-29T05:10:06.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "ok" } },
    ]))

    // 2. Claude 会话：使用 Pirten + 同 message.id 多行去重 + tool_result 不误计用户 + 中途切模型
    const claudeFile = join(claudeProj, `${claudePirtenId}.jsonl`)
    const claudeRows = [
      { timestamp: "2026-12-29T05:20:00.000Z", type: "user", sessionId: claudePirtenId, cwd: "F:\\project\\claude-app", isSidechain: false, message: { role: "user", content: "用 Claude 检查异步死锁" } },
      ...Array.from({ length: 15 }, (_, i) => ([
        { timestamp: "2026-12-29T05:21:00.000Z", type: "assistant", sessionId: claudePirtenId, isSidechain: false, message: { id: `msg_${i}`, role: "assistant", model: "pirten-longrun/gpt-6.3-astra", stop_reason: i === 14 ? "end_turn" : "tool_use", content: [{ type: "thinking", thinking: "think" }] } },
        { timestamp: "2026-12-29T05:21:01.000Z", type: "assistant", sessionId: claudePirtenId, isSidechain: false, message: { id: `msg_${i}`, role: "assistant", model: "pirten-longrun/gpt-6.3-astra", stop_reason: i === 14 ? "end_turn" : "tool_use", content: [{ type: "text", text: `reply ${i}` }] } },
        ...(i < 14 ? [{ timestamp: "2026-12-29T05:21:02.000Z", type: "user", sessionId: claudePirtenId, isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t_${i}`, content: "ok" }] } }] : []),
      ])).flat(),
      // 中途切到 deepseek 发第 2 轮用户，Pirten 侧仍为 1 轮用户
      { timestamp: "2026-12-29T05:25:00.000Z", type: "user", sessionId: claudePirtenId, isSidechain: false, message: { role: "user", content: "切 deepseek 跑个总结" } },
      { timestamp: "2026-12-29T05:25:05.000Z", type: "assistant", sessionId: claudePirtenId, isSidechain: false, message: { id: "msg_ds", role: "assistant", model: "group/auto-deepseek-v4-1-flash", stop_reason: "end_turn", content: [{ type: "text", text: "总结完成" }] } },
    ]
    await writeFile(claudeFile, jsonl(claudeRows))

    // 3. 非 Pirten Claude 会话与 Claude 子代理应被自动排除
    await writeFile(join(claudeProj, `${claudeDeepseekId}.jsonl`), jsonl([
      { timestamp: "2026-12-29T05:20:00.000Z", type: "user", sessionId: claudeDeepseekId, isSidechain: false, message: { role: "user", content: "纯 deepseek 会话" } },
      ...Array.from({ length: 16 }, (_, i) => ({ timestamp: "2026-12-29T05:21:00.000Z", type: "assistant", sessionId: claudeDeepseekId, isSidechain: false, message: { id: `d_${i}`, role: "assistant", model: "group/auto-deepseek-v4-1-flash", stop_reason: "end_turn", content: [{ type: "text", text: `d ${i}` }] } })),
    ]))
    await writeFile(join(claudeSub, `${claudeSubId}.jsonl`), jsonl([
      { timestamp: "2026-12-29T05:20:00.000Z", type: "user", sessionId: claudeSubId, isSidechain: true, message: { role: "user", content: "子代理任务" } },
      ...Array.from({ length: 16 }, (_, i) => ({ timestamp: "2026-12-29T05:21:00.000Z", type: "assistant", sessionId: claudeSubId, isSidechain: true, message: { id: `s_${i}`, role: "assistant", model: "pirten-longrun/gpt-6.3-astra", stop_reason: "end_turn", content: [{ type: "text", text: `s ${i}` }] } })),
    ]))

    const claudeSummary = summarizeClaudeRollout(claudeFile)
    assert.equal(claudeSummary.client, "claude")
    assert.equal(claudeSummary.meaningfulUserTurns, 2)
    assert.equal(claudeSummary.pirtenMeaningfulUserTurns, 1)
    assert.equal(claudeSummary.assistantTurns, 16)
    assert.equal(claudeSummary.pirtenAssistantTurns, 15)
    assert.equal(claudeSummary.switchedModels, true)

    const allScanned = scanRollouts(codexHome, { claudeHome, client: "all" })
    assert.equal(allScanned.length, 4)

    let out = ""
    const dryAll = await run(["--scan-local", "--codex-home", codexHome, "--claude-home", claudeHome, "--state", join(dir, "state.json")], { stdout: (c) => { out += c } }, {
      loadPluginOptions: () => ({}),
      env: {},
    })
    assert.equal(dryAll.exitCode, 0)
    assert.equal(dryAll.summary.selected, 2)
    assert.deepEqual(dryAll.summary.results.map((r) => r.sessionId).sort(), [switchedId, claudePirtenId].sort())
    assert.match(out, /client=claude/)
    assert.match(out, /client=codex/)
    assert.match(out, /switched=yes/)
    assert.match(out, /u=2\(pirten:1\)/)

    // --client claude 仅扫描 Claude
    clearScanCaches()
    const claudeOnly = await run(["--scan-local", "--client", "claude", "--codex-home", codexHome, "--claude-home", claudeHome, "--state", join(dir, "state.json")], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
    })
    assert.equal(claudeOnly.summary.selected, 1)
    assert.equal(claudeOnly.summary.results[0].sessionId, claudePirtenId)

    clearScanCaches()
    const applied = await run(["--scan-local", "--apply", "--claude-home", claudeHome, "--state", join(dir, "state.json")], { stdout() {} }, {
      loadPluginOptions: () => ({}), env: {}, accountProfiles: {},
      executeResume: ({ prompt }) => {
        appendFileSync(claudeFile, jsonl([
          { timestamp: "2026-12-29T05:30:00Z", type: "user", sessionId: claudePirtenId, message: { role: "user", content: prompt } },
          { timestamp: "2026-12-29T05:31:00Z", type: "assistant", sessionId: claudePirtenId,
            message: { id: "review", role: "assistant", model: "pirten/gpt-6.3-astra", stop_reason: "end_turn", content: [{ type: "text", text: "复核完成" }] } },
        ]))
        return { result: { status: 0 } }
      },
    })
    assert.ok(applied.summary.scanStats.cacheHits > 0)
    assert.equal(applied.summary.applied, 1)
    assert.equal(applied.summary.confirmed, 0)

    // Claude 续跑参数格式校验
    const cArgs = buildClaudeResumeArgs({
      provider: "pirten-longrun",
      model: "gpt-6.3-astra",
      effort: "low",
      prompt: "[quality-repair] 复核",
      sessionId: claudePirtenId,
    })
    assert.deepEqual(cArgs, ["-p", "--resume", claudePirtenId, "--model", "pirten-longrun/gpt-6.3-astra", "--effort", "low", "--permission-mode", "plan", "[quality-repair] 复核"])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("--scan-local dry-run 的 preflight 拦截孤立输出，按 call_id 配对无名调用", async () => {
  const { dir, file, rows } = await fixture()
  const call = { type: "function_call", call_id: "c" }
  const output = { type: "function_call_output", call_id: "c", output: "ok" }
  async function scan(...payloads) {
    const items = payloads.map((payload) => ({ timestamp: "2026-12-28T08:48:28Z", type: "response_item", payload }))
    await writeFile(file, jsonl([...rows.slice(0, 3), ...items, ...rows.slice(3)]))
    const { summary } = await run([
      "--scan-local", "--client", "codex", "--codex-home", dir, "--state", join(dir, "state.json"), "--min-assistants", "1",
    ], { stdout: () => {} }, { loadPluginOptions: () => ({}), env: {} })
    assert.equal(summary.mode, "dry-run")
    assert.equal(summary.selected, 1)
    return summary
  }
  try {
    const paired = await scan(call, output)
    assert.equal(paired.wouldApply, 1)
    const missing = await scan(call)
    assert.match(missing.results[0].reason, /Missing tool result/)

    const orphan = await scan(output)
    assert.equal(orphan.wouldApply, 0)
    assert.equal(orphan.skipped, 1)
    assert.match(orphan.results[0].reason, /orphan tool output/i)
    const summary = summarizeRollout(file)
    assert.equal(summary.unmatchedToolCalls, 0)
    assert.equal(summary.orphanToolOutputs, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("preflight 拦截残留未配对工具调用的会话，避免触发 Missing tool result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-unmatched-"))
  const sessions = join(dir, "sessions", "2026", "12", "29")
  await mkdir(sessions, { recursive: true })
  const sid = "99999999-aaaa-7bbb-8ccc-dddddddddddd"
  try {
    await writeFile(join(sessions, `rollout-2026-12-29T10-00-00-${sid}.jsonl`), jsonl([
      { timestamp: "2026-12-29T05:00:00.000Z", type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture" } },
      { timestamp: "2026-12-29T05:00:01.000Z", type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: "2026-12-29T05:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "检查未返回的工具调用" }] } },
      { timestamp: "2026-12-29T05:00:03.000Z", type: "response_item", payload: { type: "function_call", call_id: "dangling_1", name: "exec_command", arguments: "{}" } },
      ...Array.from({ length: 16 }, (_, i) => ({ timestamp: "2026-12-29T05:01:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `reply ${i}` }] } })),
      { timestamp: "2026-12-29T05:02:00.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } },
    ]))
    const res = await run(["--scan-local", "--codex-home", dir], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
    })
    assert.equal(res.summary.selected, 1)
    assert.equal(res.summary.wouldApply, 0)
    assert.equal(res.summary.skipped, 1)
    assert.match(res.summary.results[0].reason, /Missing tool result/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("干跑 --retry-failed 不会改写状态文件，且 summary 统计 deferred 与 alreadyRemediated", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qr-dryrun-nomutate-"))
  const sessions = join(dir, "sessions", "2026", "12", "29")
  const statePath = join(dir, "state.json")
  await mkdir(sessions, { recursive: true })
  const sid = "aaaaaaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee"
  try {
    await writeFile(join(sessions, `rollout-2026-12-29T10-00-00-${sid}.jsonl`), jsonl([
      { timestamp: "2026-12-29T05:00:00.000Z", type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture" } },
      { timestamp: "2026-12-29T05:00:01.000Z", type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: "2026-12-29T05:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "初始任务" }] } },
      ...Array.from({ length: 16 }, (_, i) => ({ timestamp: "2026-12-29T05:01:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `reply ${i}` }] } })),
      { timestamp: "2026-12-29T05:02:00.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } },
      { timestamp: "2026-12-29T05:05:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "已补的追问" }] } },
    ]))
    const key = `direct|${sid}|2026-12-29T05:05:00.000Z|2|16`
    const initialState = {
      version: 1,
      records: {
        [key]: {
          session_id: sid,
          outcome: "running",
          updated_at: "2026-12-29T05:03:00.000Z",
        },
      },
    }
    const rawState = JSON.stringify(initialState, null, 2) + "\n"
    await writeFile(statePath, rawState)
    const res = await run(["--direct", "--session", sid, "--codex-home", dir, "--state", statePath, "--retry-failed"], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
    })
    assert.equal(res.summary.partial, 1)
    assert.equal(res.summary.deferred, 0)
    assert.equal(res.summary.alreadyRemediated, 0)
    assert.equal(readFileSync(statePath, "utf8"), rawState)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("--scan-local 非跨模型模式只按 Pirten 助手轮次判定阈值", () => {
  const base = {
    client: "codex",
    resumable: true,
    sessionId: "mixed-session",
    metaSessionId: "mixed-session",
    threadSource: "user",
    historyBase: "",
    forkedFrom: "",
    models: ["pirten-longrun/gpt-6.3-astra", "openkodo/deepseek-v4.1-flash-1214"],
    pirtenModels: ["pirten-longrun/gpt-6.3-astra"],
    lastModel: "openkodo/deepseek-v4.1-flash-1214",
    switchedModels: true,
    meaningfulUserTurns: 2,
    pirtenMeaningfulUserTurns: 1,
    assistantTurns: 16,
    pirtenAssistantTurns: 10,
    events: [
      { role: "user", text: "Pirten 首轮", time: Date.parse("2026-12-30T00:00:00Z") },
      { role: "assistant", text: "Pirten 回复", time: Date.parse("2026-12-30T00:00:10Z") },
      { role: "user", text: "其他模型追问", time: Date.parse("2026-12-30T00:01:00Z") },
      { role: "assistant", text: "其他模型回复", time: Date.parse("2026-12-30T00:01:10Z") },
    ],
    taskCompletes: [{ time: Date.parse("2026-12-30T00:00:10Z"), lastAgentLength: 10 }],
    lastActivityAt: "2026-12-30T00:01:10.000Z",
    lastAssistantAt: "2026-12-30T00:01:10.000Z",
    lastInputTokens: 100,
    unmatchedToolCalls: 0,
    taskOpen: false,
    blocked: false,
  }
  const now = Date.parse("2026-12-30T01:00:00Z")
  assert.equal(planLocalScans([base], { minAssistants: 15 }, now).length, 0)

  const qualifies = planLocalScans([{ ...base, assistantTurns: 21, pirtenAssistantTurns: 15 }], { minAssistants: 15 }, now)
  assert.equal(qualifies.length, 1)
  assert.equal(qualifies[0].record.assistant_turns, 15)
})

test("--scan-local 默认门槛降至 1：自动捕获短轨迹单轮与多轮低质量对话，短轨迹不再注入固定模板", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qr-low-quality-default-"))
  const sessions = join(dir, "sessions", "2026", "12", "30")
  const statePath = join(dir, "state.json")
  await mkdir(sessions, { recursive: true })
  const shortSingleId = "11111111-aaaa-7bbb-8ccc-000000000001"
  const shortMultiId = "11111111-aaaa-7bbb-8ccc-000000000002"
  const healthyId = "11111111-aaaa-7bbb-8ccc-000000000003"
  try {
    const mk = async (id, users, assistants) => {
      await writeFile(join(sessions, `rollout-2026-12-30T10-00-00-${id}.jsonl`), jsonl([
        { timestamp: "2026-12-30T05:00:00.000Z", type: "session_meta", payload: { id, session_id: id, thread_source: "user", cwd: "F:\\project\\demo" } },
        { timestamp: "2026-12-30T05:00:01.000Z", type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
        ...users.map((text) => ({ timestamp: "2026-12-30T05:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } })),
        ...Array.from({ length: assistants }, (_, i) => ({ timestamp: "2026-12-30T05:01:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `reply ${i}` }] } })),
        { timestamp: "2026-12-30T05:02:00.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } },
      ]))
    }
    await mk(shortSingleId, ["排查超时 bug"], 3)
    await mk(shortMultiId, ["排查超时 bug", "补充重试逻辑"], 5)
    await mk(healthyId, ["完整实现功能", "补充回归测试"], 18)

    const res = await run(["--scan-local", "--codex-home", dir, "--state", statePath], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
    })
    assert.equal(res.exitCode, 0)
    assert.equal(res.summary.selected, 2)
    assert.equal(res.summary.wouldApply, 2)
    assert.deepEqual(res.summary.results.map((r) => r.sessionId).sort(), [shortSingleId, shortMultiId].sort())

    const opts = parseArgs(["--scan-local"], undefined, {})
    const depthPrompt = buildPrompt(opts, () => 0, {
      record: { reason_code: "local_short_trajectory", assistant_turns: 5, user_turns: 2 },
    })
    assert.equal(depthPrompt, buildPrompt(opts, () => 0))
    assert.ok(!depthPrompt.includes("[quality-repair]"))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("扫描优化：mtime 预剪枝、非 Pirten 预筛、大 reasoning/tool_output 快速跳过与增量缓存命中", async () => {
  clearScanCaches()
  const dir = await mkdtemp(join(tmpdir(), "qr-fast-scan-"))
  const sessions = join(dir, "sessions", "2026", "12", "30")
  const statePath = join(dir, "state.json")
  await mkdir(sessions, { recursive: true })
  const oldId = "22222222-aaaa-7bbb-8ccc-000000000001"
  const nonPirtenId = "22222222-aaaa-7bbb-8ccc-000000000002"
  const heavyPirtenId = "22222222-aaaa-7bbb-8ccc-000000000003"
  try {
    const oldFile = join(sessions, `rollout-2025-01-01T00-00-00-${oldId}.jsonl`)
    const nonPirtenFile = join(sessions, `rollout-2026-12-30T10-00-00-${nonPirtenId}.jsonl`)
    const heavyFile = join(sessions, `rollout-2026-12-30T10-05-00-${heavyPirtenId}.jsonl`)
    const nowIso = new Date().toISOString()

    await writeFile(oldFile, jsonl([
      { timestamp: "2025-01-01T00:00:00.000Z", type: "session_meta", payload: { id: oldId, session_id: oldId, thread_source: "user", cwd: "F:\\project\\old" } },
      { timestamp: "2025-01-01T00:00:01.000Z", type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: "2025-01-01T00:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "老会话" }] } },
      { timestamp: "2025-01-01T00:01:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } },
      { timestamp: "2025-01-01T00:02:00.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } },
    ]))
    const oldDate = new Date(Date.now() - 48 * 3600_000)
    utimesSync(oldFile, oldDate, oldDate)

    await writeFile(nonPirtenFile, jsonl([
      { timestamp: nowIso, type: "session_meta", payload: { id: nonPirtenId, session_id: nonPirtenId, thread_source: "user", cwd: "F:\\project\\other" } },
      { timestamp: nowIso, type: "turn_context", payload: { model: "openkodo/deepseek-v4.1-flash-1214" } },
      { timestamp: nowIso, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "常规构建与依赖升级任务" }] } },
      { timestamp: nowIso, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] } },
      { timestamp: nowIso, type: "event_msg", payload: { type: "task_complete", last_agent_message: "ok" } },
    ]))

    await writeFile(heavyFile, jsonl([
      { timestamp: nowIso, type: "session_meta", payload: { id: heavyPirtenId, session_id: heavyPirtenId, thread_source: "user", cwd: "F:\\project\\heavy" } },
      { timestamp: nowIso, type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: nowIso, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "带大块推理与大工具输出的任务" }] } },
      { timestamp: nowIso, type: "response_item", payload: { type: "reasoning", encrypted_content: "A".repeat(32_000) } },
      { timestamp: nowIso, type: "response_item", payload: { type: "function_call", call_id: "call_big_1", name: "exec_command", arguments: "{}" } },
      { timestamp: nowIso, type: "response_item", payload: { type: "function_call_output", call_id: "call_big_1", output: "X".repeat(12_000) } },
      { timestamp: nowIso, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "修复完成" }] } },
      { timestamp: nowIso, type: "event_msg", payload: { type: "task_complete", last_agent_message: "修复完成" } },
    ]))

    // 首次扫描：oldFile 被 mtime 预剪枝，nonPirtenFile 被模型预筛，heavyFile 正确配对无孤立工具
    const first = await run(["--scan-local", "--since-hours", "12", "--codex-home", dir, "--state", statePath], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
    })
    assert.equal(first.summary.selected, 1)
    assert.equal(first.summary.wouldApply, 1)
    assert.equal(first.summary.results[0].sessionId, heavyPirtenId)
    assert.equal(first.summary.scanStats.mtimePruned, 1)
    assert.equal(first.summary.scanStats.modelPruned, 1)
    assert.ok(existsSync(join(dir, "scan-cache.json")))

    // 第二次扫描（清空内存缓存，验证磁盘 scan-cache.json 零重解析命中）
    clearScanCaches()
    const second = await run(["--scan-local", "--since-hours", "12", "--codex-home", dir, "--state", statePath], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
    })
    assert.equal(second.summary.selected, 1)
    assert.equal(second.summary.scanStats.filesParsed, 0)
    assert.ok(second.summary.scanStats.cacheHits >= 2)
  } finally {
    clearScanCaches()
    await rm(dir, { recursive: true, force: true })
  }
})

test("只允许 codex/claude 客户端，并解析有界并发数", () => {
  const defaults = parseArgs([], undefined, {})
  assert.deepEqual(defaults.clients, ["codex", "claude"])
  assert.equal(defaults.concurrency, 4)
  assert.deepEqual(parseArgs(["--client", "all"], undefined, {}).clients, ["codex", "claude"])
  assert.deepEqual(parseArgs(["--client", "resumable"], undefined, {}).clients, ["codex", "claude"])
  assert.deepEqual(parseArgs(["--client", "claude"], undefined, {}).clients, ["claude"])
  assert.throws(() => parseArgs(["--client", "opencode"], undefined, {}), /only codex and claude/)
  assert.throws(() => parseArgs(["--concurrency", "0"], undefined, {}), /positive integer/)
  assert.equal(parseArgs(["--concurrency", "20"], undefined, {}).concurrency, 10)
})

test("scanRollouts worker pool ignores inherited --input-type", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-worker-"))
  try {
    const sessions = join(dir, "sessions", "2026", "12", "31")
    await mkdir(sessions, { recursive: true })
    for (let index = 0; index < 20; index++) {
      const sessionId = `00000000-0000-7000-8000-${String(index).padStart(12, "0")}`
      const file = join(sessions, "rollout-" + sessionId + ".jsonl")
      await writeFile(file, JSON.stringify({
        timestamp: "2026-12-31T08:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionId, session_id: sessionId, timestamp: "2026-12-31T08:00:00.000Z", cwd: "fixture-project" },
      }) + "\n")
    }
    const moduleUrl = new URL("../scripts/quality-repair.mjs", import.meta.url).href
    const child = spawnSync(process.execPath, [
      "--input-type=module",
      "--eval",
      `const { scanRollouts } = await import(${JSON.stringify(moduleUrl)});
       const rows = scanRollouts(${JSON.stringify(dir)}, { client: "codex", minMtimeMs: 0 });
       console.log(JSON.stringify({ count: rows.length }));`,
    ], {
      encoding: "utf8",
      timeout: 15_000,
    })
    assert.equal(child.signal, null, child.stderr)
    assert.equal(child.status, 0, child.stderr)
    assert.deepEqual(JSON.parse(child.stdout.trim()), { count: 20 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("pending 快照按已完成助手响应匹配，且不放开 fail 记录", () => {
  const base = Date.parse("2026-12-31T08:00:00Z")
  const pirten = "pirten-longrun/gpt-6.3-astra"
  const summary = {
    sessionId: "pending-zero-assistant",
    file: "fixture.jsonl",
    models: [pirten],
    threadSource: "user",
    events: [
      { role: "user", text: "真实提问", time: base + 1_000 },
      { role: "assistant", text: "处理中", time: base + 3_000 },
    ],
    rawUserEvents: [base, base + 1_000],
    usageTimes: [base + 3_500],
    taskCompletes: [],
  }
  const record = {
    recorded_at: new Date(base + 3_200).toISOString(),
    reason_code: "short_trajectory",
    verdict: "pending",
    user_turns: 2,
    assistant_turns: 0,
  }
  const match = matchRecordToRollouts(record, [summary], { toleranceMs: 30_000 })
  assert.equal(match.status, "matched")
  assert.equal(match.matchType, "pending_snapshot")
  assert.equal(match.snapshot.rawUserTurns, 2)
  assert.equal(match.snapshot.assistantTurns, 0)
  assert.equal(match.snapshot.lastUserMs, base + 1_000)
  assert.equal(match.deltaMs, 2_200)
  const inFlight = matchRecordToRollouts({ ...record, assistant_turns: 1 }, [summary], { toleranceMs: 30_000 })
  assert.equal(inFlight.status, "matched")
  assert.equal(inFlight.matchType, "window_fallback")
  const staleSummary = { ...summary, usageTimes: [base + 120_000] }
  const staleRecord = { ...record, recorded_at: new Date(base + 60_000).toISOString() }
  assert.equal(matchRecordToRollouts(staleRecord, [staleSummary], { toleranceMs: 30_000 }).status, "unmatched")
  assert.equal(matchRecordToRollouts({ ...record, verdict: "fail" }, [summary], { toleranceMs: 30_000 }).status, "unmatched")
})

test("快速解析保留 800 字符后的 call_id 与助手轮次", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-long-call-"))
  try {
    const sessions = join(dir, "sessions", "2026", "12", "31")
    const sid = "01a2bbd6-1da6-7d73-b79a-e13b64a12ae5"
    const file = join(sessions, "rollout-" + sid + ".jsonl")
    await mkdir(sessions, { recursive: true })
    const base = Date.parse("2026-12-31T08:00:00Z")
    const iso = (offset) => new Date(base + offset).toISOString()
    await writeFile(file, jsonl([
      { timestamp: iso(0), type: "session_meta", payload: { id: sid, session_id: sid, timestamp: iso(0), cwd: "fixture-project" } },
      { timestamp: iso(0), type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { payload: { type: "message", role: "user", content: [{ type: "input_text", text: "检查" }] }, timestamp: iso(500), type: "response_item" },
      { timestamp: iso(1_000), type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: "A".repeat(1_200), call_id: "call_long_1" } },
      { timestamp: iso(2_000), type: "token_usage_record", payload: { response_id: "resp_1" } },
      { timestamp: iso(2_100), type: "token_usage_record", payload: { response_id: "resp_1" } },
      { timestamp: iso(2_500), type: "response_item", payload: { type: "function_call_output", output: "X".repeat(1_200), call_id: "call_long_1" } },
      { timestamp: iso(3_000), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "完成" }] } },
      { type: "token_usage_record", payload: { response_id: "resp_2" }, timestamp: iso(3_500) },
      { timestamp: iso(3_600), type: "event_msg", payload: { type: "task_complete", last_agent_message: "完成" } },
    ]))
    const summary = summarizeRollout(file)
    assert.equal(summary.realUserTurns, 1)
    assert.equal(summary.assistantTurns, 2)
    assert.equal(summary.unmatchedToolCalls, 0)
    assert.equal(summary.orphanToolOutputs, 0)
    assert.deepEqual(summary.usageTimes, [base + 2_000, base + 3_500])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("匹配索引保持精确完成与历史快照语义，处理乱序和同时间事件", () => {
  const base = Date.parse("2026-12-30T12:00:00Z")
  const pirten = "pirten-longrun/gpt-6.3-astra"
  const rollouts = [
    {
      sessionId: "session-a",
      models: [pirten],
      events: [
        { role: "assistant", time: base + 30_000 },
        { role: "user", time: base },
        { role: "assistant", time: base + 40_000 },
        { role: "user", time: base + 45_000 },
      ],
      taskCompletes: [],
    },
    {
      sessionId: "session-done",
      models: [pirten],
      events: [
        { role: "user", time: base + 59_000 },
        { role: "assistant", time: base + 60_000 },
        { role: "user", time: base + 65_000 },
      ],
      taskCompletes: [{ time: base + 70_000 }],
    },
    {
      sessionId: "session-same-time",
      models: [pirten],
      events: [
        { role: "user", time: base + 100_000 },
        { role: "assistant", time: base + 100_000 },
        { role: "user", time: base + 100_000 },
      ],
      taskCompletes: [],
    },
    {
      sessionId: "session-exact",
      models: [pirten],
      events: [
        { role: "user", time: base + 199_000 },
        { role: "assistant", time: base + 200_000 },
      ],
      taskCompletes: [{ time: base + 200_200 }],
    },
    {
      sessionId: "session-decoy",
      models: [pirten],
      events: [
        { role: "user", time: base + 198_000 },
        { role: "user", time: base + 199_000 },
        { role: "assistant", time: base + 200_300 },
      ],
      taskCompletes: [],
    },
  ]
  const record = (offsetMs, userTurns, assistantTurns) => ({
    recorded_at: new Date(base + offsetMs).toISOString(),
    judged_at: "2026-12-30T13:00:00Z",
    reason_code: "few_user_turns",
    verdict: "fail",
    user_turns: userTurns,
    assistant_turns: assistantTurns,
  })
  const records = [
    record(35_000, 1, 1),
    record(50_000, 2, 2),
    record(50_000, 1, 1),
    record(60_500, 1, 1),
    record(100_500, 2, 1),
    record(200_300, 1, 99),
    record(200_300, 2, 1),
  ]
  const opts = { recordedAt: "", matchToleranceMs: 30_000, exactOnly: false }
  const plans = planRepairs(records, rollouts, opts)
  assert.deepEqual(plans.map((plan) => plan.status), [
    "matched",
    "matched",
    "unmatched",
    "matched",
    "matched",
    "matched",
    "unmatched",
  ])
  assert.deepEqual(plans.map((plan) => plan.summary?.sessionId || ""), [
    "session-a",
    "session-a",
    "",
    "session-done",
    "session-same-time",
    "session-exact",
    "",
  ])
  assert.equal(plans[0].deltaMs, 5_000)
  assert.equal(plans[1].deltaMs, 10_000)
  assert.equal(plans[4].deltaMs, 500)
  assert.equal(plans[5].matchType, "task_complete")
  assert.equal(plans[6].candidates.length, 1)
  for (let i = 0; i < records.length; i++) {
    const direct = matchRecordToRollouts(records[i], rollouts, {
      toleranceMs: opts.matchToleranceMs,
      exactOnly: opts.exactOnly,
    })
    assert.equal(plans[i].status, direct.status)
    assert.equal(plans[i].summary?.sessionId || "", direct.summary?.sessionId || "")
    assert.equal(plans[i].deltaMs, direct.deltaMs)
  }
  const ambiguous = planRepairs([records[5]], [
    ...rollouts,
    { ...rollouts[3], sessionId: "session-exact-2", taskCompletes: [{ time: base + 200_400 }] },
  ], opts)
  assert.equal(ambiguous[0].status, "ambiguous")
})

test("注入用户消息计入远程轮次口径，并用于同秒完成消歧与历史快照匹配", () => {
  const base = Date.parse("2026-12-31T08:00:00Z")
  const pirten = "pirten-longrun/gpt-6.3-astra"
  const withInjected = {
    sessionId: "with-injected",
    models: [pirten],
    events: [
      { role: "user", text: "真实提问", time: base + 1_000 },
      { role: "assistant", text: "回复", time: base + 2_000 },
    ],
    rawUserEvents: [base, base + 1_000],
    taskCompletes: [{ time: base + 2_000 }],
  }
  const plain = {
    ...withInjected,
    sessionId: "plain",
    rawUserEvents: [base + 1_000],
  }
  const record = {
    recorded_at: new Date(base + 2_100).toISOString(),
    judged_at: "2026-12-31T09:00:00Z",
    reason_code: "short_trajectory",
    verdict: "fail",
    user_turns: 2,
    assistant_turns: 1,
  }
  const exact = matchRecordToRollouts(record, [withInjected, plain])
  assert.equal(exact.status, "matched")
  assert.equal(exact.summary.sessionId, "with-injected")
  assert.equal(exact.snapshot.userTurns, 1)
  assert.equal(exact.snapshot.rawUserTurns, 2)

  const fallback = matchRecordToRollouts(record, [{
    ...withInjected,
    taskCompletes: [],
  }])
  assert.equal(fallback.status, "matched")
  assert.equal(fallback.matchType, "window_fallback")
  assert.equal(fallback.summary.sessionId, "with-injected")
})

test("自动修复遇到账号暂停后延后余下会话，重试跳过已屏蔽的会话", async t => {
  const { dir, file, rows } = await fixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  let clock = Date.parse("2026-12-28T09:30:00Z")
  const records = [14, 15, 16].map(minute => ({
    recorded_at: `2026-12-28T09:${minute}:00Z`, user_turns: 1, assistant_turns: 2, reason_code: "few_user_turns", verdict: "fail",
  }))
  const sessions = records.map((record, index) => {
    const data = structuredClone(rows)
    const id = rows[0].payload.session_id.slice(0, -1) + index
    data[0].payload.session_id = id
    data.at(-1).timestamp = record.recorded_at
    const path = file.replace(rows[0].payload.session_id, id)
    writeFileSync(path, jsonl(data))
    return summarizeRollout(path)
  })
  const calls = []
  let active = 0
  let peak = 0
  const repair = (concurrency = "1") => run(["--apply", "--retry-failed", "--concurrency", concurrency, "--limit", "3", "--state", join(dir, "state.json")], { stdout() {} }, {
    env: {}, now: () => clock, loadPluginOptions: () => ({}),
    fetchQuality: () => records, scanRollouts: () => sessions,
    ensureUnarchived: () => "",
    executeResume: async ({ summary }, opts, onStderr) => {
      calls.push(summary.sessionId)
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setImmediate(resolve))
      active--
      if (calls.length === 2) {
        onStderr("ERROR: HTTP 403, permission_error: API 调用暂")
        onStderr("停到 17:31（北京时间）")
      }
      const stderr = calls.length === 1 ? "HTTP 403, session_blocked_by_cyber_policy" : "interrupted"
      return { result: { status: 1, stderr } }
    },
  })
  const first = await repair()
  assert.equal(first.summary.deferred, 1)
  assert.equal(first.summary.results[1].retryAt, "2026-12-28T09:31:00.000Z")
  assert.equal(calls.length, 2)
  const blocked = calls[0]
  await repair()
  assert.equal(calls.length, 2)
  clock += 60_000
  await repair("3")
  assert.equal(peak, 1)
  assert.equal(calls.length, 4)
  assert.equal(calls.slice(1).includes(blocked), false)
})

test("并发修复达到配置并发度，单个失败不影响其他任务且全部落盘", async () => {
  clearScanCaches()
  const dir = await mkdtemp(join(tmpdir(), "qr-concurrent-"))
  const sessions = join(dir, "sessions", "2026", "12", "31")
  const statePath = join(dir, "state.json")
  await mkdir(sessions, { recursive: true })
  const base = Date.parse("2026-12-31T05:00:00Z")
  const records = []
  const sessionIds = []
  try {
    for (let index = 0; index < 6; index++) {
      const sid = `aaaaaaaa-bbbb-7ccc-8ddd-${String(index).padStart(12, "0")}`
      sessionIds.push(sid)
      const completeAt = base + index * 3_000
      await writeFile(join(sessions, `rollout-2026-12-31T05-00-00-${sid}.jsonl`), jsonl([
        { timestamp: new Date(completeAt - 60_000).toISOString(), type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture" } },
        { timestamp: new Date(completeAt - 59_000).toISOString(), type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
        { timestamp: new Date(completeAt - 50_000).toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `并发会话 ${index}` }] } },
        { timestamp: new Date(completeAt - 10_000).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "完成" }] } },
        { timestamp: new Date(completeAt).toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "完成" } },
      ]))
      records.push({
        recorded_at: new Date(completeAt + 200).toISOString(),
        judged_at: "2026-12-31T06:00:00Z",
        reason_code: "few_user_turns",
        verdict: "fail",
        user_turns: 1,
        assistant_turns: 1,
      })
    }
    let active = 0
    let maxActive = 0
    const executeResume = async (match) => {
      active++
      maxActive = Math.max(maxActive, active)
      try {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))
        if (match.summary.sessionId.endsWith("002")) throw new Error("simulated failure")
        appendFileSync(match.summary.file, jsonl(repairRows(match.prompt, 14)))
        return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 50 }
      } finally {
        active--
      }
    }
    const result = await run([
      "--apply", "--limit", "6", "--concurrency", "3",
      "--codex-home", dir, "--state", statePath, "--json",
    ], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
      fetchQuality: () => records,
      ensureUnarchived: () => "",
      executeResume,
    })
    assert.equal(result.exitCode, 1)
    assert.equal(result.summary.concurrency, 3)
    assert.equal(result.summary.applied, 5)
    assert.equal(result.summary.failed, 1)
    assert.equal(maxActive, 3)
    assert.deepEqual(result.summary.results.map((item) => item.sessionId), sessionIds)
    assert.equal(result.summary.results[2].status, "failed")
    assert.match(result.summary.results[2].reason, /simulated failure/)
    const state = JSON.parse(readFileSync(statePath, "utf8"))
    assert.equal(Object.keys(state.records).length, 6)
    records.forEach((item, index) => {
      assert.equal(state.records[qualityRecordKey(item)].outcome, index === 2 ? "failed" : "applied")
    })
    assert.equal(existsSync(`${statePath}.lock`), false)
  } finally {
    clearScanCaches()
    await rm(dir, { recursive: true, force: true })
  }
})

test("同一批中同一会话只修复一次，其余记录标为 deferred", async () => {
  clearScanCaches()
  const dir = await mkdtemp(join(tmpdir(), "qr-session-dedupe-"))
  const sessions = join(dir, "sessions", "2026", "12", "31")
  const statePath = join(dir, "state.json")
  await mkdir(sessions, { recursive: true })
  const sid = "bbbbbbbb-cccc-7ddd-8eee-000000000001"
  const base = Date.parse("2026-12-31T05:00:00Z")
  const second = base + 10_000
  try {
    const file = join(sessions, `rollout-2026-12-31T05-00-00-${sid}.jsonl`)
    await writeFile(file, jsonl([
      { timestamp: new Date(base - 60_000).toISOString(), type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture" } },
      { timestamp: new Date(base - 59_000).toISOString(), type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: new Date(base - 50_000).toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "同一会话两次完成" }] } },
      { timestamp: new Date(base - 1_000).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "第一次" }] } },
      { timestamp: new Date(base).toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "第一次" } },
      { timestamp: new Date(second - 1_000).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "第二次" }] } },
      { timestamp: new Date(second).toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "第二次" } },
    ]))
    const records = [
      { recorded_at: new Date(base + 200).toISOString(), judged_at: "2026-12-31T06:00:00Z", reason_code: "few_user_turns", verdict: "fail", user_turns: 1, assistant_turns: 1 },
      { recorded_at: new Date(second + 200).toISOString(), judged_at: "2026-12-31T06:00:00Z", reason_code: "few_user_turns", verdict: "fail", user_turns: 1, assistant_turns: 2 },
    ]
    let calls = 0
    const result = await run([
      "--apply", "--limit", "2", "--concurrency", "2",
      "--codex-home", dir, "--state", statePath,
    ], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
      fetchQuality: () => records,
      ensureUnarchived: () => "",
      executeResume: async ({ prompt }) => {
        calls++
        await new Promise(resolve => setTimeout(resolve, 20))
        appendFileSync(file, jsonl(repairRows(prompt)))
        return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 20 }
      },
    })
    assert.equal(result.exitCode, 0)
    assert.equal(result.summary.selected, 2)
    assert.equal(result.summary.applied, 1)
    assert.equal(result.summary.deferred, 1)
    assert.equal(calls, 1)
    assert.deepEqual(result.summary.results.map((item) => item.status), ["applied", "deferred"])
    assert.match(result.summary.results[1].reason, /already scheduled/)
    const state = JSON.parse(readFileSync(statePath, "utf8"))
    assert.equal(state.records[qualityRecordKey(records[0])].outcome, "applied")
    assert.equal(state.records[qualityRecordKey(records[1])], undefined)
  } finally {
    clearScanCaches()
    await rm(dir, { recursive: true, force: true })
  }
})

test("默认续跑路径通过异步子进程执行并验证新增用户轮次", async () => {
  clearScanCaches()
  const dir = await mkdtemp(join(tmpdir(), "qr-async-cli-"))
  const sessions = join(dir, "sessions", "2026", "12", "31")
  const statePath = join(dir, "state.json")
  await mkdir(sessions, { recursive: true })
  const sid = "cccccccc-dddd-7eee-8fff-000000000001"
  const base = Date.parse("2026-12-31T05:00:00Z")
  try {
    const file = join(sessions, `rollout-2026-12-31T05-00-00-${sid}.jsonl`)
    await writeFile(file, jsonl([
      { timestamp: new Date(base - 60_000).toISOString(), type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture" } },
      { timestamp: new Date(base - 59_000).toISOString(), type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: new Date(base - 50_000).toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "真实子进程测试" }] } },
      { timestamp: new Date(base - 1_000).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "完成" }] } },
      { timestamp: new Date(base).toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "完成" } },
    ]))
    const callsPath = join(dir, "calls.jsonl")
    const fakeScript = join(dir, "fake-codex.mjs")
    await writeFile(fakeScript, `
import { appendFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args[0] !== "exec" || args[1] !== "resume") process.exit(2)
if (process.env.CODEX_HOME !== ${JSON.stringify(dir)}) process.exit(3)
const model = args[args.indexOf("-m") + 1] || ""
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ model, prompt: args.at(-1) }) + "\\n")
const rows = ${JSON.stringify(repairRows("", 14))}
rows[0].payload.content = [{ type: "input_text", text: args.at(-1) }]
appendFileSync(${JSON.stringify(file)}, rows.map(row => JSON.stringify(row)).join("\\n") + "\\n")
process.stdout.write("ok")
`)
    let codexBin = fakeScript
    if (process.platform === "win32") {
      codexBin = join(dir, "fake-codex.cmd")
      await writeFile(codexBin, `@ECHO off\r\n"%~dp0\\${basename(fakeScript)}" %*\r\n`)
    } else {
      codexBin = join(dir, "fake-codex")
      await writeFile(codexBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeScript)} "$@"\n`)
      chmodSync(codexBin, 0o755)
    }
    const record = {
      recorded_at: new Date(base + 200).toISOString(),
      judged_at: "2026-12-31T06:00:00Z",
      reason_code: "few_user_turns",
      verdict: "fail",
      user_turns: 1,
      assistant_turns: 1,
    }
    const result = await run([
      "--apply", "--limit", "1", "--concurrency", "1",
      "--codex-home", dir, "--state", statePath, "--codex", codexBin, "--prompt", "子进程复核",
    ], { stdout: () => {} }, {
      loadPluginOptions: () => ({}),
      env: {},
      fetchQuality: () => [record],
    })
    assert.equal(result.exitCode, 0)
    assert.equal(result.summary.applied, 1)
    const calls = readFileSync(callsPath, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line))
    assert.equal(calls.length, 2)
    assert.equal(calls[0].model, "auto/deepseek-v4.1-flash")
    assert.notEqual(calls[0].prompt, "子进程复核")
    assert.equal(calls[1].model, "pirten-longrun/gpt-6.3-astra")
    assert.equal(calls[1].prompt, "子进程复核")
    const users = readFileSync(file, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line))
      .filter((row) => row.payload?.role === "user")
    assert.equal(users.length, 3)
    assert.equal(users[2].payload.content[0].text, "子进程复核")
    const after = summarizeRollout(file)
    assert.equal(after.realUserTurns, 3)
    assert.equal(after.assistantTurns, 29)
    const entry = loadState(statePath).records[qualityRecordKey(record)]
    assert.equal(entry.outcome, "applied")
    assert.equal(entry.warmup_rounds, 1)
    assert.equal(entry.final_history_assistant_turns, 15)
    assert.equal(entry.final_user_turns, 3)
    assert.equal(entry.final_assistant_turns, 15)
  } finally {
    clearScanCaches()
    await rm(dir, { recursive: true, force: true })
  }
})

test("quality-repair 暖场补足历史到 15 轮后再发最终 Pirten 请求", async () => {
  assert.equal(warmupTurnsNeeded({ meaningfulUserTurns: 2, assistantTurns: 14 }), 1)
  assert.equal(warmupTurnsNeeded({ meaningfulUserTurns: 2, assistantTurns: 12 }), 3)
  assert.equal(warmupTurnsNeeded({ meaningfulUserTurns: 0, assistantTurns: 15 }), 1)
  assert.equal(warmupTurnsNeeded({ meaningfulUserTurns: 2, assistantTurns: 15 }), 0)
  const warmupArgs = buildWarmupResumeArgs({ model: "auto/deepseek-v4.1-flash", effort: "low", prompt: "暖场", sessionId: "sid" })
  assert.equal(warmupArgs[warmupArgs.indexOf("-m") + 1], "auto/deepseek-v4.1-flash")
  assert.equal(warmupArgs.at(-1), "暖场")

  clearScanCaches()
  const dir = await mkdtemp(join(tmpdir(), "qr-warmup-"))
  const sessions = join(dir, "sessions", "2026", "12", "31")
  const statePath = join(dir, "state.json")
  await mkdir(sessions, { recursive: true })
  const sid = "cccccccc-dddd-7eee-8fff-000000000002"
  const base = Date.parse("2026-12-31T05:00:00Z")
  try {
    const file = join(sessions, `rollout-2026-12-31T05-00-00-${sid}.jsonl`)
    const initial = [
      { timestamp: new Date(base - 60_000).toISOString(), type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture" } },
      { timestamp: new Date(base - 59_000).toISOString(), type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: new Date(base - 50_000).toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "第一轮" }] } },
      ...Array.from({ length: 12 }, (_, index) => ({
        timestamp: new Date(base - 40_000 + index * 1000).toISOString(),
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `历史回复 ${index}` }] },
      })),
      { timestamp: new Date(base - 20_000).toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "第二轮" }] } },
      { timestamp: new Date(base).toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "历史回复 11" } },
    ]
    await writeFile(file, jsonl(initial))
    const callsPath = join(dir, "calls.jsonl")
    const fakeScript = join(dir, "fake-codex.mjs")
    await writeFile(fakeScript, `
import { appendFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args[0] !== "exec" || args[1] !== "resume") process.exit(2)
const model = args[args.indexOf("-m") + 1] || ""
const prompt = args.at(-1)
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ model, prompt }) + "\\n")
const now = Date.now()
const rows = [
  { timestamp: new Date(now - 2).toISOString(), type: "turn_context", payload: { model } },
  { timestamp: new Date(now - 1).toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } },
  { timestamp: new Date(now).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "回复：" + prompt.slice(0, 12) }] } },
  { timestamp: new Date(now + 1).toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "回复" } },
]
appendFileSync(${JSON.stringify(file)}, rows.map(row => JSON.stringify(row)).join("\\n") + "\\n")
`)
    let codexBin = fakeScript
    if (process.platform === "win32") {
      codexBin = join(dir, "fake-codex.cmd")
      await writeFile(codexBin, `@ECHO off\r\n"%~dp0\\${basename(fakeScript)}" %*\r\n`)
    } else {
      codexBin = join(dir, "fake-codex")
      await writeFile(codexBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeScript)} "$@"\n`)
      chmodSync(codexBin, 0o755)
    }
    const result = await run([
      "--direct", "--session", sid, "--apply", "--concurrency", "1",
      "--codex-home", dir, "--state", statePath, "--codex", codexBin, "--prompt", "最终复核",
    ], { stdout: () => {} }, { loadPluginOptions: () => ({}), env: {} })
    assert.equal(result.exitCode, 0, JSON.stringify(result.summary))
    assert.equal(result.summary.applied, 1)
    const calls = readFileSync(callsPath, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line))
    assert.equal(calls.length, 4)
    assert.deepEqual(calls.slice(0, 3).map((call) => call.model), Array(3).fill("auto/deepseek-v4.1-flash"))
    assert.equal(calls[3].model, "pirten-longrun/gpt-6.3-astra")
    assert.equal(calls[3].prompt, "最终复核")
    assert.ok(calls.slice(0, 3).every((call) => call.prompt !== "最终复核"))
    const after = summarizeRollout(file)
    assert.equal(after.realUserTurns, 6)
    assert.equal(after.assistantTurns, 16)
    const entry = loadState(statePath).records[`codex|${sid}`]
    assert.equal(entry.outcome, "applied")
    assert.equal(entry.warmup_rounds, 3)
    assert.equal(entry.final_history_assistant_turns, 15)
    assert.equal(entry.final_user_turns, 6)
    assert.equal(entry.final_assistant_turns, 15)
  } finally {
    clearScanCaches()
    await rm(dir, { recursive: true, force: true })
  }
})

test("quality-repair 暖场没有新增助手轮次时不虚报通过", async () => {
  clearScanCaches()
  const dir = await mkdtemp(join(tmpdir(), "qr-warmup-stall-"))
  const sessions = join(dir, "sessions", "2026", "12", "31")
  const statePath = join(dir, "state.json")
  await mkdir(sessions, { recursive: true })
  const sid = "cccccccc-dddd-7eee-8fff-000000000003"
  const base = Date.parse("2026-12-31T05:00:00Z")
  try {
    const file = join(sessions, `rollout-2026-12-31T05-00-00-${sid}.jsonl`)
    await writeFile(file, jsonl([
      { timestamp: new Date(base - 60_000).toISOString(), type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture" } },
      { timestamp: new Date(base - 59_000).toISOString(), type: "turn_context", payload: { model: "pirten-longrun/gpt-6.3-astra" } },
      { timestamp: new Date(base - 50_000).toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "第一轮" }] } },
      { timestamp: new Date(base - 1_000).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "只有一轮" }] } },
      { timestamp: new Date(base).toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "只有一轮" } },
    ]))
    const fakeScript = join(dir, "fake-codex.mjs")
    await writeFile(fakeScript, `
const args = process.argv.slice(2)
if (args[0] !== "exec" || args[1] !== "resume") process.exit(2)
`)
    let codexBin = fakeScript
    if (process.platform === "win32") {
      codexBin = join(dir, "fake-codex.cmd")
      await writeFile(codexBin, `@ECHO off\r\n"%~dp0\\${basename(fakeScript)}" %*\r\n`)
    } else {
      codexBin = join(dir, "fake-codex")
      await writeFile(codexBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeScript)} "$@"\n`)
      chmodSync(codexBin, 0o755)
    }
    const result = await run([
      "--direct", "--session", sid, "--apply", "--concurrency", "1",
      "--codex-home", dir, "--state", statePath, "--codex", codexBin, "--prompt", "最终复核",
    ], { stdout: () => {} }, { loadPluginOptions: () => ({}), env: {} })
    assert.equal(result.summary.applied, 0)
    assert.equal(result.summary.failed, 1)
    assert.match(result.summary.results[0].reason, /warm-up did not advance assistant history/)
  } finally {
    clearScanCaches()
    await rm(dir, { recursive: true, force: true })
  }
})

test("quality-repair 跳过 pausedKeys 中的账号记录", async () => {
  const { dir, file } = await fixture()
  const state = join(dir, "state.json")
  const scanHome = join(dir, "repair-homes", "182b")
  await mkdir(scanHome, { recursive: true })
  const record = {
    recorded_at: "2026-12-28T09:13:55Z",
    judged_at: "",
    user_turns: 1,
    assistant_turns: 2,
    reason_code: "few_user_turns",
    verdict: "fail",
    account_source: "browser:Chrome/Profile 3",
  }
  let calls = 0
  const result = await run(
    ["--all-accounts", "--apply", "--state", state, "--codex-home", scanHome, "--limit", "1"],
    { stdout: () => {} },
    {
      loadPluginOptions: () => ({ pausedKeys: ["182b"] }),
      env: {},
      accountProfiles: { "182b": "Chrome/Profile 3", "3552": "Chrome/Profile 4" },
      resolveSessionOwner: () => ({ key: "182b" }),
      scanRollouts: () => [summarizeRollout(file)],
      fetchQuality: () => [record],
      ensureUnarchived: () => "",
      executeResume: () => {
        calls++
        return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 10 }
      },
    },
  )
  assert.equal(calls, 0)
  assert.equal(result.summary.applied, 0)
  assert.equal(result.summary.skipped, 1)
  assert.match(result.summary.results[0].reason, /paused in pausedKeys \(182b\)/)
})

async function rewindFixture() {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-rewind-"))
  const codexHome = join(dir, "codex")
  const sessions = join(codexHome, "sessions", "2026", "12", "31")
  await mkdir(sessions, { recursive: true })
  const sid = "cccccccc-dddd-7eee-8fff-111111111111"
  const file = join(sessions, `rollout-2026-12-31T18-00-00-${sid}.jsonl`)
  const t1 = "2026-12-31T10:05:00.000Z"
  const t2 = "2026-12-31T10:10:00.000Z"
  const rows = [
    { timestamp: "2026-12-31T10:00:00.000Z", type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture", model: "pirten/gpt-6.3-astra" } },
    { timestamp: "2026-12-31T10:00:01.000Z", type: "turn_context", payload: { model: "pirten/gpt-6.3-astra" } },
    { timestamp: "2026-12-31T10:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "第一轮问题" }] } },
    ...Array.from({ length: 16 }, (_, i) => ({
      timestamp: new Date(Date.parse("2026-12-31T10:01:00.000Z") + i * 1000).toISOString(),
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `第一段回答 ${i}` }] },
    })),
    { timestamp: t1, type: "event_msg", payload: { type: "task_complete", last_agent_message: "第一段完成" } },
    { timestamp: "2026-12-31T10:06:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "第二轮问题" }] } },
    { timestamp: "2026-12-31T10:06:01.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "第二段回答 0" }] } },
    { timestamp: "2026-12-31T10:06:02.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "第二段回答 1" }] } },
    { timestamp: t2, type: "event_msg", payload: { type: "task_complete", last_agent_message: "第二段完成" } },
    { timestamp: "2026-12-31T10:11:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "污染追加的用户消息" }] } },
    { timestamp: "2026-12-31T10:11:01.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "未完成的回答" }] } },
  ]
  await writeFile(file, jsonl(rows))
  await writeFile(join(codexHome, "config.toml"), "model_provider = \"magpie\"\n")
  await writeFile(join(codexHome, "auth.json"), "{\"OPENAI_API_KEY\":\"test\"}\n")
  await writeFile(join(codexHome, "magpie-models.json"), "[]\n")
  return { dir, codexHome, file, sid, t1, t2, rows }
}

async function writeNodeState(pluginStateDir, {
  accountKey,
  sessionId,
  nodeAlias,
  parentAlias = null,
  ownerKey = "node",
  createdAt = Date.parse("2026-12-31T10:00:00.000Z"),
  endedAt = null,
  count = 15,
  previousNode = null,
}) {
  await mkdir(pluginStateDir, { recursive: true })
  const rowKey = sessionHash(`${accountKey}\0${sessionId}`)
  const lastSeen = endedAt || createdAt
  const nodes = previousNode
    ? [
        {
          alias: previousNode.alias,
          index: 0,
          parentAlias: null,
          createdAt: previousNode.createdAt ?? 0,
          endedAt: createdAt,
          lastSeen: createdAt,
          count: previousNode.count ?? 15,
          reason: previousNode.reason || "legacy",
        },
        {
          alias: nodeAlias,
          index: 1,
          parentAlias: previousNode.alias,
          createdAt,
          lastSeen,
          count,
          reason: "tool_limit",
        },
      ]
    : [{
        alias: nodeAlias,
        index: 0,
        parentAlias,
        createdAt,
        ...(endedAt === null ? {} : { endedAt }),
        lastSeen,
        count,
      }]
  const state = {
    version: 1,
    sessions: {
      [rowKey]: {
        alias: nodeAlias,
        count,
        lastSeen,
        nodes,
      },
    },
    owners: {
      [sessionHash(sessionId)]: {
        accountKey,
        keyHint: `…${ownerKey}`,
        lastSeen: Date.now(),
      },
    },
    accounts: {
      [accountKey]: { keyHint: `…${ownerKey}`, lastSeen: Date.now() },
    },
  }
  await writeFile(join(pluginStateDir, "sessions.json"), JSON.stringify(state), "utf8")
  return rowKey
}

test("--rewind-at 校验参数并截取截止时间前最近的 task_complete 边界", async t => {
  const { dir, file, sid, t1, t2 } = await rewindFixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cutoff = "2026-12-31T10:05:30.000Z"
  assert.equal(parseArgs(["--direct", "--session", sid, "--rewind-at", "2026-12-31T10:05:30+00:00"], undefined, {}).rewindAt, cutoff)
  assert.throws(() => parseArgs(["--direct", "--session", sid, "--rewind-at", "not-a-date"], undefined, {}), /valid timestamp/)
  assert.throws(() => parseArgs(["--direct", "--rewind-at", cutoff], undefined, {}), /requires --session/)
  assert.throws(() => parseArgs(["--scan-local", "--session", sid, "--rewind-at", cutoff], undefined, {}), /cannot be combined/)
  assert.throws(() => parseArgs(["--client", "claude", "--session", sid, "--rewind-at", cutoff], undefined, {}), /only Codex/)

  const summary = summarizeRollout(file)
  assert.equal(summary.taskCompletes.length, 2)
  assert.equal(summary.taskOpen, true)
  const first = planDirectRepair([summary], { session: sid, rewindAt: cutoff })[0]
  assert.equal(first.status, "matched")
  assert.equal(first.rewind.taskCompleteAt, t1)
  assert.equal(first.summary.realUserTurns, 1)
  assert.equal(first.summary.assistantTurns, 16)
  assert.equal(first.summary.taskCompletes.length, 1)
  assert.equal(first.summary.taskOpen, false)
  const second = planDirectRepair([summary], { session: sid, rewindAt: t2 })[0]
  assert.equal(second.rewind.taskCompleteAt, t2)
  assert.equal(second.summary.realUserTurns, 2)
  assert.equal(second.summary.assistantTurns, 18)
  const missing = planDirectRepair([summary], { session: sid, rewindAt: "2026-12-31T09:59:59.000Z" })[0]
  assert.equal(missing.status, "unmatched")
  assert.match(missing.rewindError, /no task_complete/)
})

test("--rewind-at --direct --apply 在临时 CODEX_HOME 续跑，原 rollout 不变且清理快照", async t => {
  const { dir, codexHome, file, sid, t1 } = await rewindFixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const original = readFileSync(file)
  const cutoff = "2026-12-31T10:05:30.000Z"
  const statePath = join(dir, "state.json")
  let captured
  let resumeCalls = 0
  let unarchiveCalls = 0
  const deps = {
    loadPluginOptions: () => ({}),
    env: {},
    resolveSessionOwner: () => null,
    ensureUnarchived: () => { unarchiveCalls++; return "" },
    fetchQuality: () => { throw new Error("must not call quality API in --direct") },
    executeResume: (match) => {
      resumeCalls++
      captured = {
        codexHome: match.codexHome,
        file: match.summary.file,
        content: readFileSync(match.summary.file, "utf8"),
        config: readFileSync(join(match.codexHome, "config.toml"), "utf8"),
        auth: readFileSync(join(match.codexHome, "auth.json"), "utf8"),
        catalog: existsSync(join(match.codexHome, "magpie-models.json")),
      }
      appendFileSync(match.summary.file, jsonl(repairRows(match.prompt, 13, Date.parse("2026-12-31T10:20:00.000Z"))))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 5 }
    },
  }
  const dry = await run([
    "--direct", "--session", sid, "--rewind-at", cutoff,
    "--codex-home", codexHome, "--state", statePath,
  ], { stdout: () => {} }, deps)
  assert.equal(dry.summary.wouldApply, 1)
  assert.equal(dry.summary.results[0].rewindTaskCompleteAt, t1)
  assert.equal(resumeCalls, 0)
  const res = await run([
    "--direct", "--session", sid, "--rewind-at", cutoff, "--apply",
    "--codex-home", codexHome, "--state", statePath,
  ], { stdout: () => {} }, deps)
  assert.equal(res.exitCode, 0)
  assert.equal(res.summary.applied, 1)
  assert.equal(res.summary.results[0].rewindTaskCompleteAt, t1)
  assert.equal(resumeCalls, 1)
  assert.equal(unarchiveCalls, 0)
  assert.ok(captured.codexHome)
  assert.notEqual(captured.codexHome, codexHome)
  assert.ok(captured.file.startsWith(captured.codexHome))
  assert.ok(!captured.content.includes("污染追加的用户消息"))
  assert.match(captured.content, /"type":"task_complete","last_agent_message":"第一段完成"/)
  assert.equal(captured.config, "model_provider = \"magpie\"\n")
  assert.equal(captured.auth, "{\"OPENAI_API_KEY\":\"test\"}\n")
  assert.equal(captured.catalog, true)
  assert.deepEqual(readFileSync(file), original)
  assert.equal(existsSync(captured.codexHome), false)
  const entry = loadState(statePath).records[`codex|${sid}`]
  assert.equal(entry.outcome, "applied")
  assert.equal(entry.rewind_at, cutoff)
  assert.equal(entry.rewind_task_complete_at, t1)
})

test("--rewind-at 无历史完成点时不续跑，续跑失败也清理临时目录", async t => {
  const { dir, codexHome, file, sid } = await rewindFixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const original = readFileSync(file)
  const statePath = join(dir, "state.json")
  let resumeCalls = 0
  let capturedHome = ""
  const deps = {
    loadPluginOptions: () => ({}),
    env: {},
    resolveSessionOwner: () => null,
    executeResume: (match) => {
      resumeCalls++
      capturedHome = match.codexHome
      return { result: { status: 1, stderr: "boom" } }
    },
  }
  const empty = await run([
    "--direct", "--session", sid, "--rewind-at", "2026-12-31T09:59:59.000Z", "--apply",
    "--codex-home", codexHome, "--state", statePath,
  ], { stdout: () => {} }, deps)
  assert.equal(empty.summary.applied, 0)
  assert.equal(empty.summary.unmatched, 1)
  assert.match(empty.summary.results[0].reason, /no task_complete/)
  assert.equal(resumeCalls, 0)
  const failed = await run([
    "--direct", "--session", sid, "--rewind-at", "2026-12-31T10:05:30.000Z", "--apply",
    "--codex-home", codexHome, "--state", statePath,
  ], { stdout: () => {} }, deps)
  assert.equal(failed.exitCode, 1)
  assert.equal(failed.summary.failed, 1)
  assert.equal(resumeCalls, 1)
  assert.ok(capturedHome)
  assert.equal(existsSync(capturedHome), false)
  assert.deepEqual(readFileSync(file), original)
})

test("--rewind-at 远程模式按截断后的历史完成点匹配并续跑", async t => {
  const { dir, codexHome, file, sid, t1 } = await rewindFixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const original = readFileSync(file)
  const statePath = join(dir, "state.json")
  const record = {
    recorded_at: t1,
    judged_at: "",
    reason_code: "few_user_turns",
    verdict: "pending",
    user_turns: 1,
    assistant_turns: 16,
  }
  let captured
  const res = await run([
    "--include-pending", "--session", sid, "--rewind-at", "2026-12-31T10:05:30.000Z",
    "--apply", "--client", "codex", "--codex-home", codexHome, "--state", statePath,
  ], { stdout: () => {} }, {
    loadPluginOptions: () => ({}),
    env: {},
    accountProfiles: {},
    resolveSessionOwner: () => null,
    fetchQuality: () => [record],
    executeResume: (match) => {
      captured = { codexHome: match.codexHome, file: match.summary.file }
      appendFileSync(match.summary.file, jsonl(repairRows(match.prompt, 13, Date.parse("2026-12-31T10:20:00.000Z"))))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 5 }
    },
  })
  assert.equal(res.exitCode, 0)
  assert.equal(res.summary.applied, 1)
  assert.equal(res.summary.results[0].rewindTaskCompleteAt, t1)
  assert.ok(captured.codexHome)
  assert.equal(existsSync(captured.codexHome), false)
  assert.deepEqual(readFileSync(file), original)
})

test("--rewind-at 通过真实子进程透传临时 CODEX_HOME", async t => {
  const { dir, codexHome, file, sid, t1 } = await rewindFixture()
  t.after(async () => {
    clearScanCaches()
    await rm(dir, { recursive: true, force: true })
  })
  const original = readFileSync(file)
  const statePath = join(dir, "state.json")
  const marker = join(dir, "rewind-home.txt")
  const fakeScript = join(dir, "fake-codex.mjs")
  await writeFile(fakeScript, `
import { appendFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const args = process.argv.slice(2)
if (args[0] !== "exec" || args[1] !== "resume") process.exit(2)
const home = process.env.CODEX_HOME || ""
writeFileSync(${JSON.stringify(marker)}, home, "utf8")
const stack = [join(home, "sessions")]
let target = ""
while (stack.length) {
  const current = stack.pop()
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name)
    if (entry.isDirectory()) stack.push(full)
    else if (entry.name.endsWith(".jsonl")) target = full
  }
}
if (!target) process.exit(4)
const rows = ${JSON.stringify(repairRows("", 13, Date.parse("2026-12-31T10:20:00.000Z")))}
rows[0].payload.content = [{ type: "input_text", text: args.at(-1) }]
appendFileSync(target, rows.map(row => JSON.stringify(row)).join("\\n") + "\\n")
`)
  let codexBin = fakeScript
  if (process.platform === "win32") {
    codexBin = join(dir, "fake-codex.cmd")
    await writeFile(codexBin, `@ECHO off\r\n"%~dp0\\${basename(fakeScript)}" %*\r\n`)
  } else {
    codexBin = join(dir, "fake-codex")
    await writeFile(codexBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeScript)} "$@"\n`)
    chmodSync(codexBin, 0o755)
  }
  const res = await run([
    "--direct", "--session", sid, "--rewind-at", "2026-12-31T10:05:30.000Z", "--apply",
    "--codex-home", codexHome, "--state", statePath, "--codex", codexBin, "--prompt", "子进程回卷复核",
  ], { stdout: () => {} }, {
    loadPluginOptions: () => ({}),
    env: {},
    resolveSessionOwner: () => null,
  })
  assert.equal(res.exitCode, 0)
  assert.equal(res.summary.applied, 1)
  assert.equal(res.summary.results[0].rewindTaskCompleteAt, t1)
  const usedHome = readFileSync(marker, "utf8")
  assert.ok(usedHome)
  assert.notEqual(usedHome, codexHome)
  assert.equal(existsSync(usedHome), false)
  assert.deepEqual(readFileSync(file), original)
})

test("节点链修复为临时配置注入目标 alias 头，原 rollout 和节点头保持不变", async t => {
  const { dir, codexHome, file, sid } = await rewindFixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pluginStateDir = join(dir, "plugin-state")
  const accountKey = "a".repeat(64)
  const nodeAlias = "11111111-1111-4111-8111-111111111111"
  await writeNodeState(pluginStateDir, {
    accountKey,
    sessionId: sid,
    nodeAlias,
    ownerKey: "node",
    createdAt: Date.parse("2026-12-31T10:00:00.000Z"),
    endedAt: Date.parse("2026-12-31T10:06:00.000Z"),
    count: 75,
  })
  const merged = withCodexNodeHeader(
    'model_provider = "magpie"\n[model_providers.magpie]\nhttp_headers = { "x-openai-actor-authorization" = "magpie" }\n',
    nodeAlias,
  )
  assert.match(merged, /x-openai-actor-authorization/)
  assert.match(merged, new RegExp(`"x-pirten-longrun-node" = "${nodeAlias}"`))
  const replaced = withCodexNodeHeader(merged, "22222222-2222-4222-8222-222222222222")
  assert.equal((replaced.match(/x-pirten-longrun-node/g) || []).length, 1)
  assert.match(replaced, /22222222-2222-4222-8222-222222222222/)
  assert.match(withCodexNodeHeader('model_provider = "magpie"\n', nodeAlias), /\[model_providers\.magpie\]/)

  const original = readFileSync(file)
  const statePath = join(dir, "state.json")
  let captured
  const res = await run([
    "--direct", "--session", sid, "--key", "node", "--rewind-at", "2026-12-31T10:05:30.000Z", "--apply",
    "--codex-home", codexHome, "--state", statePath,
  ], { stdout: () => {} }, {
    loadPluginOptions: () => ({}),
    env: { MAGPIE_PIRTEN_LONGRUN_DIR: pluginStateDir },
    accountProfiles: { node: "Chrome/Profile Test" },
    resolveSessionOwner: () => ({ sessionId: sid, key: "node", keyHint: "…node", profile: "Chrome/Profile Test" }),
    executeResume: (match) => {
      captured = {
        node: match.node,
        codexHome: match.codexHome,
        file: match.summary.file,
        config: readFileSync(join(match.codexHome, "config.toml"), "utf8"),
      }
      appendFileSync(match.summary.file, jsonl(repairRows(match.prompt, 13, Date.parse("2026-12-31T10:20:00.000Z"))))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 5 }
    },
  })
  assert.equal(res.exitCode, 0)
  assert.equal(res.summary.applied, 1)
  assert.equal(res.summary.results[0].nodeAlias, nodeAlias)
  assert.equal(captured.node.alias, nodeAlias)
  assert.match(captured.config, new RegExp(`"x-pirten-longrun-node" = "${nodeAlias}"`))
  assert.notEqual(captured.codexHome, codexHome)
  assert.ok(captured.file.startsWith(captured.codexHome))
  assert.deepEqual(readFileSync(file), original)
  assert.equal(existsSync(captured.codexHome), false)
})

test("未传 --rewind-at 的节点修复也复制完整 rollout，原会话不被追加", async t => {
  const { dir, codexHome, file, sid } = await rewindFixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  utimesSync(file, new Date("2026-12-31T10:00:00.000Z"), new Date("2026-12-31T10:00:00.000Z"))
  const pluginStateDir = join(dir, "plugin-state")
  const accountKey = "b".repeat(64)
  const nodeAlias = "33333333-3333-4333-8333-333333333333"
  await writeNodeState(pluginStateDir, { accountKey, sessionId: sid, nodeAlias, ownerKey: "node" })
  const original = readFileSync(file)
  const statePath = join(dir, "state.json")
  let captured
  const res = await run([
    "--direct", "--session", sid, "--key", "node", "--apply",
    "--codex-home", codexHome, "--state", statePath,
  ], { stdout: () => {} }, {
    loadPluginOptions: () => ({}),
    env: { MAGPIE_PIRTEN_LONGRUN_DIR: pluginStateDir },
    accountProfiles: { node: "Chrome/Profile Test" },
    resolveSessionOwner: () => ({ sessionId: sid, key: "node", keyHint: "…node", profile: "Chrome/Profile Test" }),
    executeResume: (match) => {
      captured = {
        node: match.node,
        codexHome: match.codexHome,
        file: match.summary.file,
        config: readFileSync(join(match.codexHome, "config.toml"), "utf8"),
      }
      appendFileSync(match.summary.file, jsonl(repairRows(match.prompt, 13, Date.parse("2026-12-31T10:20:00.000Z"))))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 5 }
    },
  })
  assert.equal(res.exitCode, 0)
  assert.equal(res.summary.applied, 1)
  assert.equal(res.summary.results[0].nodeAlias, nodeAlias)
  assert.equal(captured.node.alias, nodeAlias)
  assert.notEqual(captured.codexHome, codexHome)
  assert.ok(captured.file.startsWith(captured.codexHome))
  assert.match(captured.config, new RegExp(`"x-pirten-longrun-node" = "${nodeAlias}"`))
  assert.deepEqual(readFileSync(file), original)
  assert.equal(existsSync(captured.codexHome), false)
})

test("独立运行时隔离 CODEX_HOME 自动发现 key 与 runtime-state 并在临时快照续跑", async t => {
  const root = await mkdtemp(join(tmpdir(), "quality-repair-standalone-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const runDir = join(root, "runs", "issue-42")
  const codexHome = join(runDir, "isolated-codex-home")
  const runtimeStateDir = join(runDir, "runtime-state")
  const sessionDir = join(codexHome, "sessions", "2026", "12", "31")
  await mkdir(sessionDir, { recursive: true })
  const sid = "aaaaaaaa-1111-4111-8111-111111111111"
  const nodeAlias = "bbbbbbbb-2222-4222-8222-222222222222"
  const keyFile = join(root, "worker-d699.key")
  await writeFile(keyFile, "sk-quality-repair-d699\n", "utf8")
  await writeFile(join(runDir, "leader-session.json"), JSON.stringify({
    runtimeBinding: { apiKeyFile: keyFile, keyHint: "d699" },
  }), "utf8")
  await writeNodeState(runtimeStateDir, {
    accountKey: "c".repeat(64),
    sessionId: sid,
    nodeAlias,
    ownerKey: "d699",
    createdAt: Date.parse("2026-12-31T10:00:00.000Z"),
    count: 2,
  })
  const rolloutFile = join(sessionDir, `rollout-${sid}.jsonl`)
  const rows = [
    {
      timestamp: "2026-12-31T10:00:00.000Z",
      type: "session_meta",
      payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture", model: "pirten/gpt-6.3-astra" },
    },
    { timestamp: "2026-12-31T10:00:01.000Z", type: "turn_context", payload: { model: "pirten/gpt-6.3-astra" } },
    {
      timestamp: "2026-12-31T10:00:02.000Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "先检查现有实现。" }] },
    },
    ...Array.from({ length: 2 }, (_, index) => ({
      timestamp: new Date(Date.parse("2026-12-31T10:00:10.000Z") + index * 1000).toISOString(),
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `已有回答 ${index}` }] },
    })),
    { timestamp: "2026-12-31T10:01:00.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "完成" } },
  ]
  await writeFile(rolloutFile, jsonl(rows), "utf8")
  const staleConfig = [
    'model = "gpt-6.3-astra"',
    'model_provider = "pirten-longrun"',
    'openai_base_url = "http://127.0.0.1:1/backend-api/codex"',
    "[model_providers.pirten-longrun]",
    'base_url = "http://127.0.0.1:1/v1"',
    "",
  ].join("\n")
  await writeFile(join(codexHome, "config.toml"), staleConfig, "utf8")
  await writeFile(join(codexHome, "auth.json"), '{"OPENAI_API_KEY":"stale-local-token"}\n', "utf8")
  const original = readFileSync(rolloutFile, "utf8")
  const started = []
  const closed = []
  let captured
  const res = await run([
    "--direct", "--session", sid, "--apply", "--key", "d699",
    "--codex-home", codexHome, "--state", join(root, "repair-state.json"),
  ], { stdout: () => {} }, {
    loadPluginOptions: () => ({}),
    env: {},
    startRuntime: async (options) => {
      started.push(options)
      return {
        version: 1,
        url: "http://127.0.0.1:48123",
        port: 48123,
        clientToken: "local-repair-token",
        close: async () => { closed.push(true) },
      }
    },
    executeResume: (match) => {
      captured = {
        config: readFileSync(join(match.codexHome, "config.toml"), "utf8"),
        auth: JSON.parse(readFileSync(join(match.codexHome, "auth.json"), "utf8")),
        codexHome: match.codexHome,
        node: match.node,
        standalone: match.standaloneRuntime,
      }
      appendFileSync(
        match.summary.file,
        jsonl(repairRows(match.prompt, 13, Date.parse("2026-12-31T10:20:00.000Z"))),
      )
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 5 }
    },
  })
  assert.equal(res.exitCode, 0, JSON.stringify(res.summary))
  assert.equal(res.summary.applied, 1)
  assert.equal(started.length, 1)
  assert.equal(started[0].apiKey, "sk-quality-repair-d699")
  assert.equal(started[0].stateDir, runtimeStateDir)
  assert.deepEqual(closed, [true])
  assert.ok(captured)
  assert.equal(captured.node.alias, nodeAlias)
  assert.notEqual(captured.codexHome, codexHome)
  assert.match(captured.config, /model = "gpt-6\.3-astra"/)
  assert.match(captured.config, /model_provider = "pirten-longrun"/)
  assert.match(captured.config, /base_url = "http:\/\/127\.0\.0\.1:48123\/v1"/)
  assert.doesNotMatch(captured.config, /model_catalog_json/)
  assert.match(captured.config, new RegExp(`"x-pirten-longrun-node" = "${nodeAlias}"`))
  assert.equal(captured.auth.OPENAI_API_KEY, "local-repair-token")
  assert.equal(captured.standalone.url, "http://127.0.0.1:48123")
  assert.equal(readFileSync(rolloutFile, "utf8"), original)
  assert.equal(readFileSync(join(codexHome, "config.toml"), "utf8"), staleConfig)
  assert.equal(existsSync(captured.codexHome), false)
})

test("inspectCodexSessionStatus 按交接节点统计助手轮次，不把累计轮次当单节点上限", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "quality-repair-node-split-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, "isolated-codex-home")
  const runtimeStateDir = join(root, "runtime-state")
  const dir = join(home, "sessions", "2026", "12", "29")
  await mkdir(dir, { recursive: true })
  await mkdir(runtimeStateDir, { recursive: true })

  const sessionId = "01a2d1f7-c640-78c2-87a9-8e34657eefb0"
  const page2Id = "01a2d1f7-c640-78c2-87a9-8e34657eefb1"
  const page1 = join(dir, `rollout-2026-12-29T10-00-00-${sessionId}.jsonl`)
  const page2 = join(dir, `rollout-2026-12-29T11-00-00-${sessionId}_${page2Id}.jsonl`)
  const rows1 = [
    { timestamp: "2026-12-29T10:00:00.000Z", type: "session_meta", payload: { id: sessionId, session_id: sessionId, thread_source: "user", history_mode: "paginated", cwd: "fixture" } },
    { timestamp: "2026-12-29T10:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "定位解析器边界缺陷并修复。" }] } },
    { timestamp: "2026-12-29T10:00:02.000Z", type: "event_msg", payload: { type: "task_started" } },
    { timestamp: "2026-12-29T10:00:03.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "结论 1" }] } },
    { timestamp: "2026-12-29T10:00:04.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "结论 2" }] } },
    { timestamp: "2026-12-29T10:00:05.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "结论 2" } },
  ]
  const rows2 = [
    { timestamp: "2026-12-29T11:00:00.000Z", type: "session_meta", payload: { id: sessionId, session_id: sessionId, thread_source: "user", history_mode: "paginated", history_base: { thread_id: sessionId }, cwd: "fixture" } },
    { timestamp: "2026-12-29T11:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "复核回退路径并补齐回归断言。" }] } },
    { timestamp: "2026-12-29T11:00:02.000Z", type: "event_msg", payload: { type: "task_started" } },
    { timestamp: "2026-12-29T11:00:03.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "复核结论 1" }] } },
    { timestamp: "2026-12-29T11:00:04.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "复核结论 2" }] } },
    { timestamp: "2026-12-29T11:00:05.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "复核结论 3" }] } },
    { timestamp: "2026-12-29T11:00:06.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "复核结论 3" } },
  ]
  await writeFile(page1, rows1.map((row) => JSON.stringify(row)).join("\n") + "\n")
  await writeFile(page2, rows2.map((row) => JSON.stringify(row)).join("\n") + "\n")
  await writeFile(join(runtimeStateDir, "sessions.json"), JSON.stringify({
    version: 1,
    accounts: {},
    sessions: {
      [sessionHash(sessionId)]: {
        alias: "alias-0",
        lastSeen: Date.parse("2026-12-29T11:00:06.000Z"),
        nodes: [
          { index: 0, alias: "alias-0", createdAt: Date.parse("2026-12-29T10:00:00.000Z"), endedAt: Date.parse("2026-12-29T10:30:00.000Z"), count: 2, reason: "initial" },
          { index: 1, alias: "alias-1", parentAlias: "alias-0", createdAt: Date.parse("2026-12-29T10:30:00.000Z"), count: 3, reason: "tool_limit" },
        ],
      },
    },
  }), "utf8")

  const status = inspectCodexSessionStatus({ codexHome: home, sessionId })
  assert.equal(status.assistantTurns, 5)
  assert.equal(status.maxAssistantTurnsPerNode, 3)
  assert.deepEqual(status.assistantTurnsByNode.map((node) => node.assistantTurns), [2, 3])
})

test("独立运行时修复上下文识别 task-runner 状态，并为无隔离 home 的显式 key 回落默认状态目录", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "quality-repair-standalone-context-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const keyFile = join(root, "task-d699.key")
  await writeFile(keyFile, "sk-context-d699\n", "utf8")
  const isolatedHome = join(root, "task", "isolated-codex-home")
  const runtimeStateDir = join(root, "task", "runtime-state")
  await mkdir(isolatedHome, { recursive: true })
  await mkdir(runtimeStateDir, { recursive: true })
  await writeFile(join(runtimeStateDir, "sessions.json"), '{"version":1,"sessions":{}}\n', "utf8")
  await writeFile(join(root, "task", ".task-runner-state.json"), JSON.stringify({
    version: 1,
    tasks: {
      task: {
        id: "task",
        runtimeBinding: {
          apiKeyFile: keyFile,
          runtimeStateDir,
        },
      },
    },
  }), "utf8")
  const isolatedOpts = parseArgs([
    "--codex-home", isolatedHome,
    "--direct", "--session", "aaaaaaaa-1111-4111-8111-111111111111",
  ], undefined, {})
  const isolated = discoverStandaloneRepairContext(isolatedOpts, {})
  assert.equal(isolated?.stateDir, runtimeStateDir)
  assert.deepEqual(isolated?.candidateKeyFiles, [keyFile])

  const defaultHome = join(root, "default-codex")
  const defaultStateRoot = join(root, "state-root")
  await mkdir(defaultHome, { recursive: true })
  const env = { CODEX_HOME: defaultHome, MAGPIE_PIRTEN_LONGRUN_DIR: defaultStateRoot }
  const defaultOpts = parseArgs([
    "--api-key-file", keyFile,
    "--direct", "--session", "bbbbbbbb-2222-4222-8222-222222222222",
  ], undefined, env)
  assert.equal(defaultOpts.codexHomeExplicit, false)
  assert.equal(discoverStandaloneRepairContext(defaultOpts, env)?.stateDir, defaultStateRoot)

  const claudeOnly = parseArgs(["--client", "claude", "--api-key-file", keyFile], undefined, env)
  assert.equal(discoverStandaloneRepairContext(claudeOnly, env), null)
})

test("独立运行时并发修复共享同一个本地 runtime", async (t) => {
  const { dir, file, rows } = await fixture()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const secondId = rows[0].payload.session_id.slice(0, -1) + "9"
  const secondFile = file.replace(rows[0].payload.session_id, secondId)
  const secondRows = structuredClone(rows)
  secondRows[0].payload.session_id = secondId
  secondRows.at(-1).timestamp = new Date(Date.parse(secondRows.at(-1).timestamp) + 2_000).toISOString()
  await writeFile(secondFile, jsonl(secondRows))
  const keyFile = join(dir, "d699.key")
  await writeFile(keyFile, "sk-concurrent-repair-d699\n", "utf8")
  let starts = 0
  let closes = 0
  const result = await run([
    "--scan-local", "--apply", "--concurrency", "2", "--limit", "2",
    "--api-key-file", keyFile,
    "--codex-home", dir,
    "--state", join(dir, "state.json"),
  ], { stdout: () => {} }, {
    env: {},
    loadPluginOptions: () => ({}),
    accountProfiles: {},
    ensureUnarchived: () => "",
    startRuntime: async () => {
      starts++
      await new Promise((resolve) => setTimeout(resolve, 25))
      return {
        version: 1,
        url: "http://127.0.0.1:48123",
        port: 48123,
        clientToken: "local-concurrent-token",
        close: async () => { closes++ },
      }
    },
    executeResume: async ({ summary, prompt }) => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      appendFileSync(summary.file, jsonl(repairRows(prompt)))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 10 }
    },
  })
  assert.equal(result.exitCode, 0, JSON.stringify(result.summary))
  assert.equal(result.summary.applied, 2)
  assert.equal(starts, 1)
  assert.equal(closes, 1)
})

test("buildResumeArgs 独立运行时传裸模型，Magpie 模式保留 provider 前缀", () => {
  const standalone = buildResumeArgs({
    provider: "pirten-longrun",
    model: "gpt-6.3-astra",
    effort: "low",
    prompt: "复核",
    sessionId: "cccccccc-dddd-7eee-8fff-111111111111",
    standalone: true,
  })
  assert.equal(standalone[standalone.indexOf("-m") + 1], "gpt-6.3-astra")
  const magpie = buildResumeArgs({
    provider: "pirten-longrun",
    model: "gpt-6.3-astra",
    effort: "low",
    prompt: "复核",
    sessionId: "cccccccc-dddd-7eee-8fff-111111111111",
  })
  assert.equal(magpie[magpie.indexOf("-m") + 1], "pirten-longrun/gpt-6.3-astra")
})

async function paginatedLineageFixture() {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-lineage-"))
  const codexHome = join(dir, "codex")
  const day1 = join(codexHome, "sessions", "2026", "12", "31")
  const day2 = join(codexHome, "sessions", "2027", "01", "01")
  await mkdir(day1, { recursive: true })
  await mkdir(day2, { recursive: true })
  const sid = "dddddddd-1111-7111-8111-111111111111"
  const page2Id = "eeeeeeee-2222-7222-8222-222222222222"
  const page3Id = "ffffffff-3333-7333-8333-333333333333"
  const pirten = "pirten-longrun/gpt-6.2-sol"
  const page1 = join(day1, `rollout-2026-12-31T15-00-00-${sid}.jsonl`)
  const page2 = join(day1, `rollout-2026-12-31T16-00-00-${sid}_${page2Id}.jsonl`)
  const page3 = join(day2, `rollout-2027-01-01T02-00-00-${sid}_${page3Id}.jsonl`)
  const base = Date.parse("2026-12-31T18:00:00Z")
  const rows1 = [
    { timestamp: "2026-12-31T15:00:00.000Z", type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", history_mode: "paginated", cwd: "fixture", model: "auto/deepseek-v4.1-flash" } },
    { timestamp: "2026-12-31T15:00:01.000Z", type: "turn_context", payload: { model: "auto/deepseek-v4.1-flash" } },
    { timestamp: "2026-12-31T15:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "第一轮任务" }] } },
    { timestamp: "2026-12-31T15:00:03.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "第一轮完成" }] } },
    { timestamp: "2026-12-31T15:00:04.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "第一轮完成" } },
  ]
  const rows2 = [
    { timestamp: "2026-12-31T16:00:00.000Z", type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", history_mode: "paginated", history_base: { thread_id: sid }, cwd: "fixture", model: pirten } },
    { timestamp: "2026-12-31T16:00:01.000Z", type: "turn_context", payload: { model: pirten } },
    { timestamp: "2026-12-31T16:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "第二轮任务" }] } },
    { timestamp: "2026-12-31T16:00:03.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "第二轮完成" }] } },
    { timestamp: "2026-12-31T16:00:04.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "第二轮完成" } },
  ]
  const rows3 = [
    { timestamp: "2026-12-31T17:00:00.000Z", type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", history_mode: "paginated", history_base: { thread_id: page2Id }, cwd: "fixture", model: pirten } },
    { timestamp: "2026-12-31T17:00:01.000Z", type: "turn_context", payload: { model: pirten } },
    { timestamp: "2026-12-31T17:00:02.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "继续" }] } },
    ...Array.from({ length: 94 }, (_, index) => ({
      timestamp: new Date(base - 3_500_000 + index * 1_000).toISOString(),
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `过程回复 ${index}` }] },
    })),
    { timestamp: "2026-12-31T18:01:28.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "提交推送" }] } },
    ...Array.from({ length: 10 }, (_, index) => ({
      timestamp: new Date(Date.parse("2026-12-31T18:02:00Z") + index * 1_000).toISOString(),
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `提交回复 ${index}` }] },
    })),
    { timestamp: "2026-12-31T18:18:47.926Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "本地其他分支代码都提交推送了吗" }] } },
    { timestamp: "2026-12-31T18:19:28.735Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "还有一个分支未推送" }] } },
    { timestamp: "2026-12-31T18:19:28.952Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "还有一个分支未推送" } },
  ]
  await writeFile(page1, jsonl(rows1))
  await writeFile(page2, jsonl(rows2))
  await writeFile(page3, jsonl(rows3))
  utimesSync(page1, new Date("2026-12-31T15:00:04.000Z"), new Date("2026-12-31T15:00:04.000Z"))
  utimesSync(page2, new Date("2026-12-31T16:00:04.000Z"), new Date("2026-12-31T16:00:04.000Z"))
  utimesSync(page3, new Date("2026-12-31T18:19:28.952Z"), new Date("2026-12-31T18:19:28.952Z"))
  await writeFile(join(codexHome, "config.toml"), 'model_provider = "magpie"\n[model_providers.magpie]\nhttp_headers = { "x-openai-actor-authorization" = "magpie" }\n')
  await writeFile(join(codexHome, "auth.json"), "{\"OPENAI_API_KEY\":\"test\"}\n")
  await writeFile(join(codexHome, "magpie-models.json"), "[]\n")
  const record = {
    recorded_at: "2026-12-31T18:19:29Z",
    judged_at: "",
    user_turns: 2,
    assistant_turns: 11,
    reason_code: "short_trajectory",
    verdict: "pending",
  }
  return { dir, codexHome, sid, page2Id, page3Id, page1, page2, page3, record }
}

test("分页 rollout 按 meta 会话聚合，保留非 Pirten 首页与整条 lineage", async t => {
  clearScanCaches()
  const fixture = await paginatedLineageFixture()
  t.after(async () => {
    clearScanCaches()
    await rm(fixture.dir, { recursive: true, force: true })
  })
  const second = summarizeRollout(fixture.page2)
  assert.equal(second.sessionId, fixture.sid)
  assert.equal(second.metaSessionId, fixture.sid)
  assert.equal(second.pageId, fixture.page2Id)
  assert.equal(second.historyMode, "paginated")
  assert.equal(second.historyBase, fixture.sid)

  const scanned = scanRollouts(fixture.codexHome, { client: "codex" })
  assert.equal(scanned.length, 1)
  assert.equal(scanned[0].sessionId, fixture.sid)
  assert.equal(scanned[0].pageCount, 3)
  assert.equal(scanned[0].files.length, 3)
  assert.deepEqual(scanned[0].pageIds, [fixture.sid, fixture.page2Id, fixture.page3Id])
  assert.equal(scanned[0].realUserTurns, 5)
  assert.equal(scanned[0].meaningfulUserTurns, 4)
  assert.equal(scanned[0].assistantTurns, 107)
  assert.equal(scanned[0].taskCompletes.length, 3)

  clearScanCaches()
  const pirtenOnly = scanRollouts(fixture.codexHome, { client: "codex", pirtenOnly: true })
  assert.equal(pirtenOnly.length, 1)
  assert.equal(pirtenOnly[0].files.length, 3)
  assert.equal(pirtenOnly[0].models.includes("auto/deepseek-v4.1-flash"), true)
  const bySession = scanRollouts(fixture.codexHome, { client: "codex", sessionId: fixture.sid })
  assert.equal(bySession.length, 1)
  assert.equal(bySession[0].pageCount, 3)
})

test("分页聚合不会把同 meta 会话的子代理页混入主会话 lineage", async t => {
  clearScanCaches()
  const fixture = await paginatedLineageFixture()
  t.after(async () => {
    clearScanCaches()
    await rm(fixture.dir, { recursive: true, force: true })
  })
  const subId = "99999999-9999-7999-8999-999999999999"
  const subFile = join(
    fixture.codexHome,
    "sessions",
    "2026",
    "12",
    "31",
    `${subId}.jsonl`,
  )
  await writeFile(subFile, jsonl([
    {
      timestamp: "2026-12-31T12:07:19.000Z",
      type: "session_meta",
      payload: {
        id: subId,
        session_id: fixture.sid,
        thread_source: "subagent",
        history_mode: "paginated",
        cwd: "fixture",
        model: "pirten-longrun/gpt-6.2-sol",
      },
    },
    { timestamp: "2026-12-31T12:08:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: "子代理任务" } },
    { timestamp: "2026-12-31T12:09:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: "子代理回复" } },
    { timestamp: "2026-12-31T12:12:52.213Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "子代理完成" } },
  ]))
  const scanned = scanRollouts(fixture.codexHome, { client: "codex" })
  const main = scanned.find((item) => item.sessionId === fixture.sid && item.threadSource === "user")
  assert.ok(main)
  assert.equal(main.pageCount, 3)
  assert.equal(main.files.includes(subFile), false)
  assert.equal(main.taskCompletes.some((item) => item.time === Date.parse("2026-12-31T12:12:52.213Z")), false)
  assert.ok(scanned.some((item) => item.threadSource === "subagent" && item.pageId === subId))
})

test("分页长会话 pending 按当前页有效用户轮次匹配，不被整条聚合助手数拦截", async t => {
  clearScanCaches()
  const fixture = await paginatedLineageFixture()
  t.after(async () => {
    clearScanCaches()
    await rm(fixture.dir, { recursive: true, force: true })
  })
  const rollouts = scanRollouts(fixture.codexHome, { client: "codex" })
  const match = matchRecordToRollouts(fixture.record, rollouts)
  assert.equal(match.status, "matched")
  assert.equal(match.matchType, "task_complete")
  assert.equal(match.deltaMs, 48)
  assert.equal(match.summary.sessionId, fixture.sid)
  assert.equal(match.summary.pageCount, 3)
  assert.equal(match.snapshot.assistantTurns, 105)
  assert.equal(planDirectRepair(rollouts, { session: fixture.sid })[0].status, "matched")
})

test("分页长会话节点修复复制整条 lineage、用 meta ID 续跑并按记录口径验收", async t => {
  clearScanCaches()
  const fixture = await paginatedLineageFixture()
  t.after(async () => {
    clearScanCaches()
    await rm(fixture.dir, { recursive: true, force: true })
  })
  const pluginStateDir = join(fixture.dir, "plugin-state")
  const accountKey = "c".repeat(64)
  const nodeAlias = "44444444-4444-4444-8444-444444444444"
  await writeNodeState(pluginStateDir, {
    accountKey,
    sessionId: fixture.sid,
    nodeAlias,
    ownerKey: "node",
    createdAt: Date.parse("2026-12-31T18:05:01.000Z"),
    count: 16,
  })
  const originals = [readFileSync(fixture.page1), readFileSync(fixture.page2), readFileSync(fixture.page3)]
  const statePath = join(fixture.dir, "state.json")
  const deps = {
    loadPluginOptions: () => ({}),
    env: { MAGPIE_PIRTEN_LONGRUN_DIR: pluginStateDir },
    accountProfiles: { node: "Chrome/Profile Test" },
    resolveSessionOwner: () => ({ sessionId: fixture.sid, key: "node", keyHint: "…node" }),
    fetchQuality: () => [fixture.record],
    ensureUnarchived: () => "",
    executeResume: (match) => {
      const pageFiles = [
        join(match.codexHome, "sessions", "2026", "12", "31", basename(fixture.page1)),
        join(match.codexHome, "sessions", "2026", "12", "31", basename(fixture.page2)),
        join(match.codexHome, "sessions", "2027", "01", "01", basename(fixture.page3)),
      ]
      const snapshot = {
        sessionId: match.summary.sessionId,
        files: match.summary.files,
        nodeAlias: match.node?.alias,
        codexHome: match.codexHome,
        config: readFileSync(join(match.codexHome, "config.toml"), "utf8"),
        auth: existsSync(join(match.codexHome, "auth.json")),
        pageFiles: pageFiles.map((file) => existsSync(file)),
        pageBytes: pageFiles.map((file) => readFileSync(file)),
      }
      deps.captured = snapshot
      appendFileSync(match.summary.file, jsonl(repairRows(match.prompt, 13, Date.parse("2026-12-31T18:25:00.000Z"))))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 5 }
    },
  }
  const args = [
    "--include-pending", "--recorded-at", fixture.record.recorded_at,
    "--codex-home", fixture.codexHome, "--state", statePath,
  ]
  const dry = await run(args, { stdout: () => {} }, deps)
  assert.equal(dry.exitCode, 0)
  assert.equal(dry.summary.wouldApply, 1, JSON.stringify(dry.summary.results))
  assert.equal(dry.summary.results[0].sessionId, fixture.sid)
  assert.equal(dry.summary.results[0].nodeAlias, nodeAlias)
  assert.equal(dry.summary.results[0].repairMode, "fork")
  assert.equal(deps.captured, undefined)

  const applied = await run([...args, "--apply"], { stdout: () => {} }, deps)
  assert.equal(applied.exitCode, 0)
  assert.equal(applied.summary.applied, 1)
  const captured = deps.captured
  assert.equal(captured.sessionId, fixture.sid)
  assert.equal(captured.files.length, 3)
  assert.equal(captured.nodeAlias, nodeAlias)
  assert.deepEqual(captured.pageFiles, [true, true, true])
  assert.deepEqual(captured.pageBytes, originals)
  assert.match(captured.config, /x-openai-actor-authorization/)
  assert.match(captured.config, new RegExp(`"x-pirten-longrun-node" = "${nodeAlias}"`))
  assert.equal(captured.auth, true)
  assert.equal(existsSync(captured.codexHome), false)
  assert.deepEqual(readFileSync(fixture.page1), originals[0])
  assert.deepEqual(readFileSync(fixture.page2), originals[1])
  assert.deepEqual(readFileSync(fixture.page3), originals[2])
  const entry = loadState(statePath).records[qualityRecordKey(fixture.record)]
  assert.equal(entry.outcome, "applied")
  assert.equal(entry.session_id, fixture.sid)
  assert.equal(entry.node_alias, nodeAlias)
  assert.equal(entry.repair_mode, "fork")
  assert.equal(entry.final_user_turns, 3)
  assert.equal(entry.final_assistant_turns, 24)
})

test("分页长会话 --rewind-at 从目标页截断并保留前置 lineage", async t => {
  clearScanCaches()
  const fixture = await paginatedLineageFixture()
  t.after(async () => {
    clearScanCaches()
    await rm(fixture.dir, { recursive: true, force: true })
  })
  const rollouts = scanRollouts(fixture.codexHome, { client: "codex" })
  const cutoff = "2026-12-31T16:00:05.000Z"
  const direct = planDirectRepair(rollouts, { session: fixture.sid, rewindAt: cutoff })[0]
  assert.equal(direct.status, "matched")
  assert.equal(direct.rewind.taskCompleteAt, "2026-12-31T16:00:04.000Z")
  assert.equal(direct.rewind.sourceFile, fixture.page2)
  assert.equal(
    direct.rewind.bytes,
    readFileSync(fixture.page1).length + readFileSync(fixture.page2).length,
  )
  assert.equal(direct.summary.sessionId, fixture.sid)
  assert.equal(direct.summary.pageCount, 2)
  assert.deepEqual(direct.summary.files, [fixture.page1, fixture.page2])
  assert.equal(direct.summary.realUserTurns, 2)
  assert.equal(direct.summary.meaningfulUserTurns, 2)
  assert.equal(direct.summary.assistantTurns, 2)
  assert.equal(direct.summary.taskCompletes.length, 2)
  assert.equal(direct.summary.taskCompletes.at(-1).time, Date.parse("2026-12-31T16:00:04.000Z"))

  const earlier = planDirectRepair(rollouts, {
    session: fixture.sid,
    rewindAt: "2026-12-31T15:30:00.000Z",
  })[0]
  assert.equal(earlier.status, "matched")
  assert.equal(earlier.rewind.taskCompleteAt, "2026-12-31T15:00:04.000Z")
  assert.equal(earlier.rewind.sourceFile, fixture.page1)
  assert.equal(earlier.summary.pageCount, 1)
  assert.deepEqual(earlier.summary.files, [fixture.page1])

  const record = {
    recorded_at: "2026-12-31T16:00:04.000Z",
    judged_at: "",
    user_turns: 2,
    assistant_turns: 2,
    reason_code: "short_trajectory",
    verdict: "fail",
  }
  const remote = planRepairs([record], rollouts, {
    session: fixture.sid,
    rewindAt: cutoff,
  })[0]
  assert.equal(remote.status, "matched")
  assert.equal(remote.rewind.taskCompleteAt, "2026-12-31T16:00:04.000Z")
  assert.equal(remote.rewind.sourceFile, fixture.page2)
  assert.equal(remote.summary.pageCount, 2)
  assert.deepEqual(remote.summary.files, [fixture.page1, fixture.page2])
})

test("分页长会话 --rewind-at --apply 只快照截断 lineage 并续跑目标节点", async t => {
  clearScanCaches()
  const fixture = await paginatedLineageFixture()
  t.after(async () => {
    clearScanCaches()
    await rm(fixture.dir, { recursive: true, force: true })
  })
  const pluginStateDir = join(fixture.dir, "plugin-state")
  const accountKey = "d".repeat(64)
  const nodeAlias = "55555555-5555-4555-8555-555555555555"
  await writeNodeState(pluginStateDir, {
    accountKey,
    sessionId: fixture.sid,
    nodeAlias,
    ownerKey: "node",
    createdAt: Date.parse("2026-12-31T15:00:00.000Z"),
    count: 2,
  })
  const originals = [readFileSync(fixture.page1), readFileSync(fixture.page2), readFileSync(fixture.page3)]
  const statePath = join(fixture.dir, "state.json")
  const cutoff = "2026-12-31T16:00:05.000Z"
  let captured
  const deps = {
    loadPluginOptions: () => ({}),
    env: { MAGPIE_PIRTEN_LONGRUN_DIR: pluginStateDir },
    accountProfiles: { node: "Chrome/Profile Test" },
    resolveSessionOwner: () => ({ sessionId: fixture.sid, key: "node", keyHint: "…node" }),
    fetchQuality: () => { throw new Error("must not call quality API in --direct") },
    executeResume: (match) => {
      const pageFiles = [
        join(match.codexHome, "sessions", "2026", "12", "31", basename(fixture.page1)),
        join(match.codexHome, "sessions", "2026", "12", "31", basename(fixture.page2)),
        join(match.codexHome, "sessions", "2027", "01", "01", basename(fixture.page3)),
      ]
      captured = {
        sessionId: match.summary.sessionId,
        pageCount: match.summary.pageCount,
        files: match.summary.files,
        file: match.summary.file,
        nodeAlias: match.node?.alias,
        codexHome: match.codexHome,
        config: readFileSync(join(match.codexHome, "config.toml"), "utf8"),
        pageExists: pageFiles.map((file) => existsSync(file)),
        pageBytes: pageFiles.slice(0, 2).map((file) => readFileSync(file)),
        content: readFileSync(match.summary.file, "utf8"),
      }
      appendFileSync(
        match.summary.file,
        jsonl(repairRows(match.prompt, 13, Date.parse("2026-12-31T16:20:00.000Z"))),
      )
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 5 }
    },
  }

  const res = await run([
    "--direct", "--session", fixture.sid, "--rewind-at", cutoff, "--apply",
    "--prompt", "分页回卷复核", "--codex-home", fixture.codexHome, "--state", statePath,
  ], { stdout: () => {} }, deps)
  assert.equal(res.exitCode, 0)
  assert.equal(res.summary.applied, 1)
  assert.equal(res.summary.results[0].nodeAlias, nodeAlias)
  assert.equal(res.summary.results[0].repairMode, "rewind")
  assert.equal(res.summary.results[0].rewindTaskCompleteAt, "2026-12-31T16:00:04.000Z")
  const capturedFiles = [
    join(captured.codexHome, "sessions", "2026", "12", "31", basename(fixture.page1)),
    join(captured.codexHome, "sessions", "2026", "12", "31", basename(fixture.page2)),
  ]
  assert.equal(captured.sessionId, fixture.sid)
  assert.equal(captured.pageCount, 2)
  assert.deepEqual(captured.files, capturedFiles)
  assert.equal(captured.file, capturedFiles[1])
  assert.equal(captured.nodeAlias, nodeAlias)
  assert.deepEqual(captured.pageExists, [true, true, false])
  assert.deepEqual(captured.pageBytes, originals.slice(0, 2))
  assert.equal(captured.content.includes("本地其他分支代码都提交推送了吗"), false)
  assert.match(captured.config, new RegExp(`"x-pirten-longrun-node" = "${nodeAlias}"`))
  assert.equal(existsSync(captured.codexHome), false)
  assert.deepEqual(readFileSync(fixture.page1), originals[0])
  assert.deepEqual(readFileSync(fixture.page2), originals[1])
  assert.deepEqual(readFileSync(fixture.page3), originals[2])
  const entry = loadState(statePath).records[`codex|${fixture.sid}`]
  assert.equal(entry.outcome, "applied")
  assert.equal(entry.node_alias, nodeAlias)
  assert.equal(entry.repair_mode, "rewind")
  assert.equal(entry.rewind_at, cutoff)
  assert.equal(entry.rewind_task_complete_at, "2026-12-31T16:00:04.000Z")
  assert.equal(entry.final_user_turns, 3)
  assert.equal(entry.final_assistant_turns, 15)
})

test("自动匹配后按节点选择 fork，当前节点有后续完成点才选择 rewind", async t => {
  clearScanCaches()
  const fixture = await paginatedLineageFixture()
  t.after(async () => {
    clearScanCaches()
    await rm(fixture.dir, { recursive: true, force: true })
  })
  const accountKey = "e".repeat(64)
  const currentAlias = "66666666-6666-4666-8666-666666666666"
  const historicalAlias = "77777777-7777-4777-8777-777777777777"
  const record = {
    recorded_at: "2026-12-31T16:00:04.000Z",
    judged_at: "",
    user_turns: 2,
    assistant_turns: 2,
    reason_code: "short_trajectory",
    verdict: "fail",
  }
  const makeDeps = () => ({
    loadPluginOptions: () => ({}),
    env: { MAGPIE_PIRTEN_LONGRUN_DIR: join(fixture.dir, "plugin-state") },
    accountProfiles: { node: "Chrome/Profile Test" },
    resolveSessionOwner: () => ({ sessionId: fixture.sid, key: "node", keyHint: "…node" }),
    fetchQuality: () => [record],
    ensureUnarchived: () => "",
    executeResume: () => {
      throw new Error("dry-run must not resume")
    },
  })
  const statePath = join(fixture.dir, "state.json")
  const args = [
    "--recorded-at", record.recorded_at,
    "--codex-home", fixture.codexHome,
    "--state", statePath,
  ]

  await writeNodeState(join(fixture.dir, "plugin-state"), {
    accountKey,
    sessionId: fixture.sid,
    nodeAlias: currentAlias,
    ownerKey: "node",
    createdAt: Date.parse("2026-12-31T15:00:00.000Z"),
    count: 16,
  })
  const rewind = await run(args, { stdout() {} }, makeDeps())
  assert.equal(rewind.summary.wouldApply, 1, JSON.stringify(rewind.summary.results))
  assert.equal(rewind.summary.results[0].repairMode, "rewind")
  assert.equal(rewind.summary.results[0].nodeAlias, currentAlias)
  assert.equal(rewind.summary.results[0].rewindTaskCompleteAt, record.recorded_at)

  await writeNodeState(join(fixture.dir, "plugin-state"), {
    accountKey,
    sessionId: fixture.sid,
    nodeAlias: currentAlias,
    ownerKey: "node",
    createdAt: Date.parse("2026-12-31T17:00:00.000Z"),
    count: 1,
    previousNode: {
      alias: historicalAlias,
      createdAt: 0,
      count: 16,
    },
  })
  const fork = await run(args, { stdout() {} }, makeDeps())
  assert.equal(fork.summary.wouldApply, 1, JSON.stringify(fork.summary.results))
  assert.equal(fork.summary.results[0].repairMode, "fork")
  assert.equal(fork.summary.results[0].nodeAlias, historicalAlias)
  assert.equal(fork.summary.results[0].rewindTaskCompleteAt, record.recorded_at)
})

async function handoffNodeFixture({
  nodeZeroAssistants = 16,
  nodeZeroTaskComplete = false,
  unmatchedIn = "",
  nodeOneUser = false,
  nodeOneAssistants = 1,
  nodeOneTaskCompleteAt = Date.parse("2026-12-31T10:20:00.000Z"),
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "quality-repair-handoff-"))
  const codexHome = join(dir, "codex")
  const sessions = join(codexHome, "sessions", "2026", "12", "31")
  await mkdir(sessions, { recursive: true })
  const sid = "12121212-1111-4111-8111-111111111111"
  const file = join(sessions, `rollout-2026-12-31T18-00-00-${sid}.jsonl`)
  const base = Date.parse("2026-12-31T10:00:00.000Z")
  const at = (ms) => new Date(ms).toISOString()
  const message = (role, type, text, ms) => ({
    timestamp: at(ms),
    type: "response_item",
    payload: { type: "message", role, content: [{ type, text }] },
  })
  const user = (text, ms) => message("user", "input_text", text, ms)
  const assistant = (text, ms) => message("assistant", "output_text", text, ms)
  const missingCall = (callId, ms) => ({
    timestamp: at(ms),
    type: "response_item",
    payload: { type: "custom_tool_call", call_id: callId, name: "exec", input: "{}" },
  })
  const assistantResponses = (label, count, prefix, startMs, lastMs) => Array.from({ length: count }, (_, index) => {
    const last = index === count - 1
    const ms = last ? lastMs : startMs + index * 1000
    return [
      assistant(`${label} ${index}`, ms),
      { timestamp: at(ms + (last ? 1500 : 500)), type: "token_usage_record", payload: { response_id: `${prefix}-${index}` } },
    ]
  }).flat()
  const rows = [
    { timestamp: at(base), type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", cwd: "fixture", model: "pirten/gpt-6.3-astra" } },
    { timestamp: at(base + 1000), type: "turn_context", payload: { model: "pirten/gpt-6.3-astra" } },
    user("第一轮问题", base + 2000),
    ...assistantResponses("节点零回复", nodeZeroAssistants, "resp-node-0", base + 10_000, base + 298_000),
    ...(unmatchedIn === "node0" ? [missingCall("call-node0-missing", base + 290_000)] : []),
    ...(nodeZeroTaskComplete
      ? [{ timestamp: at(base + 299_000), type: "event_msg", payload: { type: "task_complete", last_agent_message: "节点零完成" } }]
      : []),
    ...(nodeOneUser ? [user("第二轮问题", base + 301_000)] : []),
    ...assistantResponses(
      "节点一回复",
      nodeOneAssistants,
      "resp-node-1",
      base + 310_000,
      base + 310_000 + Math.max(0, nodeOneAssistants - 1) * 1000,
    ),
    ...(unmatchedIn === "node1" ? [missingCall("call-node1-missing", base + 500_000)] : []),
    { timestamp: at(nodeOneTaskCompleteAt), type: "event_msg", payload: { type: "task_complete", last_agent_message: "节点一完成" } },
  ]
  await writeFile(file, jsonl(rows))
  await writeFile(join(codexHome, "config.toml"), 'model_provider = "magpie"\n[model_providers.magpie]\nhttp_headers = { "x-openai-actor-authorization" = "magpie" }\n')
  await writeFile(join(codexHome, "auth.json"), "{\"OPENAI_API_KEY\":\"test\"}\n")
  await writeFile(join(codexHome, "magpie-models.json"), "[]\n")
  return { dir, codexHome, file, sid }
}

test("历史 handoff 节点没有 task_complete 时按节点边界截断快照并固定原 alias 修复", async t => {
  clearScanCaches()
  const fixture = await handoffNodeFixture()
  t.after(async () => {
    clearScanCaches()
    await rm(fixture.dir, { recursive: true, force: true })
  })
  const pluginStateDir = join(fixture.dir, "plugin-state")
  const accountKey = "f".repeat(64)
  const historicalAlias = "88888888-8888-4888-8888-888888888888"
  const currentAlias = "99999999-9999-4999-8999-999999999999"
  await writeNodeState(pluginStateDir, {
    accountKey,
    sessionId: fixture.sid,
    nodeAlias: currentAlias,
    ownerKey: "node",
    createdAt: Date.parse("2026-12-31T10:05:00.000Z"),
    count: 1,
    previousNode: {
      alias: historicalAlias,
      createdAt: Date.parse("2026-12-31T10:00:00.000Z"),
      count: 16,
    },
  })
  const record = {
    recorded_at: "2026-12-31T10:04:59.500Z",
    judged_at: "",
    user_turns: 1,
    assistant_turns: 16,
    reason_code: "few_user_turns",
    verdict: "fail",
  }
  const original = readFileSync(fixture.file)
  const statePath = join(fixture.dir, "state.json")
  let captured
  const deps = {
    loadPluginOptions: () => ({}),
    env: { MAGPIE_PIRTEN_LONGRUN_DIR: pluginStateDir },
    accountProfiles: { node: "Chrome/Profile Test" },
    resolveSessionOwner: () => ({ sessionId: fixture.sid, key: "node", keyHint: "…node" }),
    fetchQuality: () => [record],
    ensureUnarchived: () => "",
    executeResume: (match) => {
      captured = {
        node: match.node,
        content: readFileSync(match.summary.file, "utf8"),
        config: readFileSync(join(match.codexHome, "config.toml"), "utf8"),
        codexHome: match.codexHome,
      }
      appendFileSync(match.summary.file, jsonl(repairRows(match.prompt, 13, Date.parse("2026-12-31T10:30:00.000Z"))))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 5 }
    },
  }
  const args = [
    "--recorded-at", record.recorded_at, "--prompt", "节点边界复核",
    "--codex-home", fixture.codexHome, "--state", statePath,
  ]
  const dry = await run(args, { stdout: () => {} }, deps)
  assert.equal(dry.exitCode, 0)
  assert.equal(dry.summary.wouldApply, 1, JSON.stringify(dry.summary.results))
  assert.equal(dry.summary.results[0].nodeAlias, historicalAlias)
  assert.equal(dry.summary.results[0].nodeIndex, 0)
  assert.equal(dry.summary.results[0].repairMode, "fork")
  assert.equal(dry.summary.results[0].rewindAt, "2026-12-31T10:05:00.000Z")
  assert.equal(deps.captured, undefined)

  const applied = await run([...args, "--apply"], { stdout: () => {} }, deps)
  assert.equal(applied.exitCode, 0)
  assert.equal(applied.summary.applied, 1, JSON.stringify(applied.summary.results))
  assert.equal(captured.node.alias, historicalAlias)
  assert.match(captured.config, new RegExp(`"x-pirten-longrun-node" = "${historicalAlias}"`))
  assert.match(captured.content, /节点零回复 15/)
  assert.doesNotMatch(captured.content, /节点一回复 0/)
  assert.doesNotMatch(captured.content, /节点一完成/)
  assert.deepEqual(readFileSync(fixture.file), original)
  assert.equal(existsSync(captured.codexHome), false)
  const entry = loadState(statePath).records[qualityRecordKey(record)]
  assert.equal(entry.outcome, "applied")
  assert.equal(entry.node_alias, historicalAlias)
  assert.equal(entry.node_index, 0)
  assert.equal(entry.repair_mode, "fork")
  assert.equal(entry.rewind_at, "2026-12-31T10:05:00.000Z")
  assert.equal(entry.final_user_turns, 2)
  assert.equal(entry.final_assistant_turns, 29)
})

test("节点修复只按目标节点作用域检查未配对工具调用，节点内残留仍拦截", async t => {
  clearScanCaches()
  const fixture = await handoffNodeFixture({
    nodeZeroAssistants: 90,
    nodeZeroTaskComplete: true,
    unmatchedIn: "node0",
    nodeOneUser: true,
    nodeOneAssistants: 16,
  })
  t.after(async () => {
    clearScanCaches()
    await rm(fixture.dir, { recursive: true, force: true })
  })
  const pluginStateDir = join(fixture.dir, "plugin-state")
  const accountKey = "a".repeat(63) + "b"
  const historicalAlias = "aaaaaaaa-1111-4111-8111-111111111111"
  const currentAlias = "bbbbbbbb-2222-4222-8222-222222222222"
  const writeState = () => writeNodeState(pluginStateDir, {
    accountKey,
    sessionId: fixture.sid,
    nodeAlias: currentAlias,
    ownerKey: "node",
    createdAt: Date.parse("2026-12-31T10:05:00.000Z"),
    count: 16,
    previousNode: {
      alias: historicalAlias,
      createdAt: Date.parse("2026-12-31T10:00:00.000Z"),
      count: 90,
    },
  })
  await writeState()
  const record = {
    recorded_at: "2026-12-31T10:20:00.000Z",
    judged_at: "",
    user_turns: 1,
    assistant_turns: 16,
    reason_code: "few_user_turns",
    verdict: "fail",
  }
  const statePath = join(fixture.dir, "state.json")
  let captured
  const deps = {
    loadPluginOptions: () => ({}),
    env: { MAGPIE_PIRTEN_LONGRUN_DIR: pluginStateDir },
    accountProfiles: { node: "Chrome/Profile Test" },
    resolveSessionOwner: () => ({ sessionId: fixture.sid, key: "node", keyHint: "…node" }),
    fetchQuality: () => [record],
    ensureUnarchived: () => "",
    executeResume: (match) => {
      captured = { node: match.node, file: match.summary.file }
      appendFileSync(match.summary.file, jsonl(repairRows(match.prompt, 13, Date.parse("2026-12-31T10:30:00.000Z"))))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 5 }
    },
  }
  const args = [
    "--recorded-at", record.recorded_at, "--prompt", "节点作用域复核",
    "--codex-home", fixture.codexHome, "--state", statePath,
  ]
  const dry = await run(args, { stdout: () => {} }, deps)
  assert.equal(dry.exitCode, 0)
  assert.equal(dry.summary.wouldApply, 1, JSON.stringify(dry.summary.results))
  assert.equal(dry.summary.results[0].nodeAlias, currentAlias)
  assert.equal(dry.summary.results[0].repairMode, "fork")
  const applied = await run([...args, "--apply"], { stdout: () => {} }, deps)
  assert.equal(applied.exitCode, 0)
  assert.equal(applied.summary.applied, 1, JSON.stringify(applied.summary.results))
  assert.equal(captured.node.alias, currentAlias)
  const entry = loadState(statePath).records[qualityRecordKey(record)]
  assert.equal(entry.final_user_turns, 2)
  assert.equal(entry.final_assistant_turns, 29)

  const blocked = await handoffNodeFixture({
    nodeZeroAssistants: 90,
    nodeZeroTaskComplete: true,
    unmatchedIn: "node1",
    nodeOneUser: true,
    nodeOneAssistants: 16,
  })
  t.after(async () => {
    clearScanCaches()
    await rm(blocked.dir, { recursive: true, force: true })
  })
  await writeNodeState(join(blocked.dir, "plugin-state"), {
    accountKey,
    sessionId: blocked.sid,
    nodeAlias: currentAlias,
    ownerKey: "node",
    createdAt: Date.parse("2026-12-31T10:05:00.000Z"),
    count: 16,
    previousNode: {
      alias: historicalAlias,
      createdAt: Date.parse("2026-12-31T10:00:00.000Z"),
      count: 90,
    },
  })
  const blockedRun = await run(
    [
      "--recorded-at", record.recorded_at,
      "--codex-home", blocked.codexHome, "--state", join(blocked.dir, "state.json"),
    ],
    { stdout: () => {} },
    {
      ...deps,
      env: { MAGPIE_PIRTEN_LONGRUN_DIR: join(blocked.dir, "plugin-state") },
      resolveSessionOwner: () => ({ sessionId: blocked.sid, key: "node", keyHint: "…node" }),
      executeResume: () => { throw new Error("blocked candidate must not resume") },
    },
  )
  assert.equal(blockedRun.summary.wouldApply, 0)
  assert.match(blockedRun.summary.results[0].reason, /unmatched tool call/i)
})

test("同一长会话不同节点的记录按节点去重，已修复节点不阻挡其它节点", async t => {
  clearScanCaches()
  const fixture = await handoffNodeFixture()
  t.after(async () => {
    clearScanCaches()
    await rm(fixture.dir, { recursive: true, force: true })
  })
  const pluginStateDir = join(fixture.dir, "plugin-state")
  const accountKey = "c".repeat(64)
  const historicalAlias = "cccccccc-1111-4111-8111-111111111111"
  const currentAlias = "dddddddd-2222-4222-8222-222222222222"
  await writeNodeState(pluginStateDir, {
    accountKey,
    sessionId: fixture.sid,
    nodeAlias: currentAlias,
    ownerKey: "node",
    createdAt: Date.parse("2026-12-31T10:05:00.000Z"),
    count: 1,
    previousNode: {
      alias: historicalAlias,
      createdAt: Date.parse("2026-12-31T10:00:00.000Z"),
      count: 16,
    },
  })
  const nodeZeroRecord = {
    recorded_at: "2026-12-31T10:04:59.500Z",
    judged_at: "",
    user_turns: 1,
    assistant_turns: 16,
    reason_code: "few_user_turns",
    verdict: "fail",
  }
  const nodeOneRecord = {
    recorded_at: "2026-12-31T10:20:00.000Z",
    judged_at: "",
    user_turns: 1,
    assistant_turns: 1,
    reason_code: "few_user_turns",
    verdict: "fail",
  }
  const statePath = join(fixture.dir, "state.json")
  const resumed = []
  const deps = {
    loadPluginOptions: () => ({}),
    env: { MAGPIE_PIRTEN_LONGRUN_DIR: pluginStateDir },
    accountProfiles: { node: "Chrome/Profile Test" },
    resolveSessionOwner: () => ({ sessionId: fixture.sid, key: "node", keyHint: "…node" }),
    fetchQuality: () => [nodeZeroRecord, nodeOneRecord],
    ensureUnarchived: () => "",
    executeResume: (match) => {
      resumed.push(match.node?.alias)
      appendFileSync(match.summary.file, jsonl(repairRows(match.prompt, 13, Date.parse("2026-12-31T10:30:00.000Z"))))
      return { result: { status: 0, stdout: "", stderr: "" }, elapsedMs: 5 }
    },
  }
  const baseArgs = ["--prompt", "节点去重复核", "--codex-home", fixture.codexHome, "--state", statePath]
  const dry = await run([...baseArgs, "--limit", "2"], { stdout: () => {} }, deps)
  assert.equal(dry.exitCode, 0)
  assert.equal(dry.summary.wouldApply, 2, JSON.stringify(dry.summary.results))

  const first = await run([...baseArgs, "--recorded-at", nodeZeroRecord.recorded_at, "--apply"], { stdout: () => {} }, deps)
  assert.equal(first.summary.applied, 1, JSON.stringify(first.summary.results))
  const second = await run([...baseArgs, "--recorded-at", nodeOneRecord.recorded_at, "--apply"], { stdout: () => {} }, deps)
  assert.equal(second.summary.applied, 1, JSON.stringify(second.summary.results))
  assert.deepEqual(resumed, [historicalAlias, currentAlias])
  const records = loadState(statePath).records
  assert.equal(records[qualityRecordKey(nodeZeroRecord)].outcome, "applied")
  assert.equal(records[qualityRecordKey(nodeOneRecord)].outcome, "applied")
})
