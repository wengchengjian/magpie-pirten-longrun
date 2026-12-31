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
  clearScanCaches,
  dedupeQualityRecords,
  DEFAULT_SHORT_TRAJECTORY_PROMPTS,
  extractPluginOptions,
  fetchQuality,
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
} from "../scripts/quality-repair.mjs"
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

test("默认从多条只读短任务随机抽取并附带 grep 前缀，支持自定义池与关闭前缀", () => {
  const defaults = parseArgs([], undefined, {})
  assert.ok(defaults.prompts.length >= 6)
  assert.equal(defaults.promptPrefix, "[quality-repair]")
  const pickedFirst = buildPrompt(defaults, () => 0)
  const pickedLast = buildPrompt(defaults, () => 0.99)
  assert.notEqual(pickedFirst, pickedLast)
  assert.ok(pickedFirst.startsWith("[quality-repair] "))
  assert.ok(pickedLast.startsWith("[quality-repair] "))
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

  // 非 Pirten 模型、子代理、续写页、分叉会话一律排除
  assert.equal(isAutoMatchCandidate({ ...base, models: ["capy/deepseek/deepseek-v4.1-flash-1214"] }), false)
  assert.equal(isAutoMatchCandidate({ ...base, models: ["magpie/pirten-longrun/gemini-4-neon-high"] }), false)
  assert.equal(isAutoMatchCandidate({ ...base, threadSource: "subagent" }), false)
  assert.equal(isAutoMatchCandidate({ ...base, threadSource: "guardian_review" }), false)
  assert.equal(isAutoMatchCandidate({ ...base, historyBase: "01a2bb76-0000-0000-0000-000000000000" }), false)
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

test("--scan-local 默认门槛降至 1：自动捕获短轨迹单轮与多轮低质量对话，短轨迹选用深度追问提示", async () => {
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

    // 短轨迹自动选用深度追问提示池
    const opts = parseArgs(["--scan-local"], undefined, {})
    const depthPrompt = buildPrompt(opts, () => 0, {
      record: { reason_code: "local_short_trajectory", assistant_turns: 5, user_turns: 2 },
    })
    assert.ok(depthPrompt.includes(DEFAULT_SHORT_TRAJECTORY_PROMPTS[0]))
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
    const fakeScript = join(dir, "fake-codex.mjs")
    await writeFile(fakeScript, `
import { appendFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args[0] !== "exec" || args[1] !== "resume") process.exit(2)
if (process.env.CODEX_HOME !== ${JSON.stringify(dir)}) process.exit(3)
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
    const users = readFileSync(file, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line))
      .filter((row) => row.payload?.role === "user")
    assert.equal(users.length, 2)
    assert.equal(users[1].payload.content[0].text, "[quality-repair] 子进程复核")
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
