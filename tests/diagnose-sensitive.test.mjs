import assert from "node:assert/strict"
import test from "node:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { diagnoseSensitiveSession } from "../scripts/diagnose-sensitive.mjs"
import { sessionHash } from "../src/continuity.mjs"

function jsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n"
}

async function sensitiveFixture() {
  const dir = await mkdtemp(join(tmpdir(), "diagnose-sensitive-"))
  const codexHome = join(dir, "codex")
  const dayDir = join(codexHome, "sessions", "2027", "01", "02")
  const magpieData = join(dir, "magpie")
  const routingDir = join(magpieData, "routing")
  const stateDir = join(dir, "state")
  const t3LogDir = join(dir, "t3")
  await Promise.all([mkdir(dayDir, { recursive: true }), mkdir(routingDir, { recursive: true }), mkdir(stateDir, { recursive: true }), mkdir(t3LogDir, { recursive: true })])

  const sid = "11111111-1111-7111-8111-111111111111"
  const threadId = "22222222-2222-4222-8222-222222222222"
  const accountKey = "a".repeat(64)
  const alias0 = "00000000-0000-4000-8000-000000000001"
  const alias1 = "00000000-0000-4000-8000-000000000002"
  const model = "gpt-6.3-astra"
  const rollFile = join(dayDir, `rollout-2027-01-02T13-09-31-${sid}.jsonl`)
  const user = (timestamp, text) => ({
    timestamp, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  })
  const assistant = (timestamp, text) => ({
    timestamp, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
  })
  const event = (timestamp, type, extra = {}) => ({
    timestamp, type: "event_msg", payload: { type, ...extra },
  })
  const rows = [
    { timestamp: "2027-01-02T13:09:30.000Z", type: "session_meta", payload: { id: sid, session_id: sid, thread_source: "user", history_mode: "paginated", cwd: "fixture", model } },
    { timestamp: "2027-01-02T13:09:30.100Z", type: "turn_context", payload: { model } },
    event("2027-01-02T13:09:31.000Z", "task_started"),
    user("2027-01-02T13:09:32.000Z", "排查路由问题"),
    assistant("2027-01-02T13:09:50.000Z", "先看日志"),
    event("2027-01-02T13:10:05.000Z", "task_complete", { last_agent_message: "先看日志" }),
    event("2027-01-02T13:10:20.000Z", "task_started"),
    user("2027-01-02T13:10:21.000Z", "继续"),
    {
      timestamp: "2027-01-02T13:10:30.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call_earlier",
        output: [{ type: "input_text", text: "const headers={'authorization':'Bearer earlier-local'};" }],
      },
    },
    assistant("2027-01-02T13:10:50.000Z", "继续检查"),
    event("2027-01-02T13:11:00.000Z", "task_complete", { last_agent_message: "继续检查" }),
    event("2027-01-02T13:11:40.000Z", "task_started"),
    user("2027-01-02T13:11:41.000Z", "能修复吗"),
    event("2027-01-02T13:12:04.000Z", "item_completed"),
    {
      timestamp: "2027-01-02T13:12:05.000Z",
      type: "response_item",
      payload: { type: "reasoning", summary: [{ type: "summary_text", text: "**Testing in-memory function**" }], encrypted_content: "ref" },
    },
    {
      timestamp: "2027-01-02T13:12:06.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "call_trigger",
        name: "exec",
        input: "const mock=listen();const headers={'content-type':'application/json','authorization':'Bearer local-test','session_id':'local-test'};\nconst upstream=http.createServer((req,res)=>{const line=req.headers['x-mock-data-only']?'':'event: x';res.end(line)});\nrun()",
      },
    },
    {
      timestamp: "2027-01-02T13:12:07.000Z",
      type: "token_usage_record",
      payload: { thread_id: sid, session_id: sid, response_id: "resp_trigger", model, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
    },
    {
      timestamp: "2027-01-02T13:12:08.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call_trigger",
        output: [{ type: "input_text", text: "{\"error\":{\"message\":\"model gpt-6.3-astra is disabled: settings.json can't be read\"}}" }],
      },
    },
    {
      timestamp: "2027-01-02T13:12:08.100Z",
      type: "response_item",
      payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "<current_time_reminder>It is 2027-01-02 13:12:08 UTC.</current_time_reminder>" }] },
    },
    event("2027-01-02T13:12:11.500Z", "task_complete", {
      last_agent_message: null,
      error: {
        message: JSON.stringify({
          error: {
            code: "invalid_request_error",
            message: "Pirten: 本会话因疑似含密钥或登录凭据已中止。按未通过处理，实耗可能影响按金额通过率和并发档位。此次中止不代表封号。请清理后新开会话。 (HTTP 400, invalid_request_error)",
            type: "invalid_request_error",
          },
        }),
      },
    }),
    event("2027-01-02T13:20:00.000Z", "task_started"),
    user("2027-01-02T13:20:01.000Z", "继续"),
    assistant("2027-01-02T13:20:10.000Z", "已完成"),
    event("2027-01-02T13:20:11.000Z", "task_complete", { last_agent_message: "已完成" }),
  ]
  await writeFile(rollFile, jsonl(rows))
  await writeFile(join(routingDir, "2027-01-02.jsonl"), jsonl([
    { time: "2027-01-02T13:12:00.000Z", session: sid, provider: "pirten-longrun", model: "gpt-6.3-astra", status: 200, ms: 1000, err: "" },
    { time: "2027-01-02T13:12:08.500Z", session: sid, provider: "pirten-longrun", model: "gpt-6.3-astra", status: 400, ms: 3000, err: "Pirten: 本会话因疑似含密钥或登录凭据已中止。请清理后新开会话。" },
  ]))
  const nodes = [
    { alias: alias0, index: 0, parentAlias: null, createdAt: Date.parse("2027-01-02T13:09:00.000Z"), endedAt: Date.parse("2027-01-02T13:11:30.000Z"), lastSeen: Date.parse("2027-01-02T13:11:20.000Z"), count: 3, reason: "initial" },
    { alias: alias1, index: 1, parentAlias: alias0, createdAt: Date.parse("2027-01-02T13:11:30.000Z"), lastSeen: Date.parse("2027-01-02T13:20:12.000Z"), count: 2, reason: "handoff" },
  ]
  await writeFile(join(stateDir, "sessions.json"), JSON.stringify({
    version: 1,
    sessions: {
      [sessionHash(`${accountKey}\0${sid}`)]: { alias: alias1, count: 2, lastSeen: Date.parse("2027-01-02T13:20:12.000Z"), nodes },
    },
    accounts: { [accountKey]: { keyHint: "…d699", lastSeen: Date.parse("2027-01-02T13:20:12.000Z") } },
    owners: { [sessionHash(sid)]: { accountKey, keyHint: "…d699", lastSeen: Date.parse("2027-01-02T13:20:12.000Z") } },
  }))
  await writeFile(join(magpieData, "plugins.json"), JSON.stringify({
    plugins: [{
      spec: "F:\\project\\magpie-pirten-longrun",
      options: { redactSecrets: true, contentGuardMode: "redact", contentGuardTerms: [], contentGuardPatterns: [], redactTerms: [], redactPatterns: [] },
    }],
  }))
  await writeFile(join(t3LogDir, `events.${threadId}.log`), `[2027-01-02T13:09:31.526Z] NTIVE: ${JSON.stringify({ provider: "codex", payload: { result: { thread: { id: sid } } } })}\n`)
  return { dir, codexHome, magpieData, stateDir, t3LogDir, sid, threadId, alias0, alias1, rollFile }
}

test("敏感中止诊断定位触发节点、alias 节点与可回退的 task_complete 边界", async (t) => {
  const fixture = await sensitiveFixture()
  t.after(() => rm(fixture.dir, { recursive: true, force: true }))
  const result = diagnoseSensitiveSession({
    session: fixture.sid,
    codexHome: fixture.codexHome,
    magpieData: fixture.magpieData,
    stateDir: fixture.stateDir,
    t3LogDir: fixture.t3LogDir,
  })
  assert.equal(result.found, true)
  assert.equal(result.sessionId, fixture.sid)
  assert.equal(result.inputId, fixture.sid)
  assert.equal(result.failure.kind, "sensitive_blocked")
  assert.equal(result.failure.sessionLevel, true)
  assert.equal(result.failure.requestAt, "2027-01-02T13:12:08.500Z")
  assert.equal(result.failure.errorAt, "2027-01-02T13:12:11.500Z")
  assert.equal(result.failure.provider, "pirten-longrun")
  assert.equal(result.failure.model, "gpt-6.3-astra")
  assert.equal(result.failure.status, 400)
  assert.equal(result.baseline.previousSuccessAt, "2027-01-02T13:12:00.000Z")
  assert.equal(result.node.alias, fixture.alias1)
  assert.equal(result.node.index, 1)
  assert.equal(result.node.current, true)
  assert.equal(result.node.keyHint, "d699")
  assert.equal(result.trigger.primary.type, "custom_tool_call")
  assert.equal(result.trigger.primary.name, "exec")
  assert.equal(result.trigger.primary.redacted, true)
  assert.ok(result.trigger.primary.hits.some((hit) => hit.includes("HEADER")))
  assert.ok(result.trigger.primary.contextTerms.includes("headers"))
  assert.ok(!result.trigger.primary.credentialTerms.includes("authorization"))
  assert.ok(result.trigger.items.some((item) => item.type === "custom_tool_call_output"))
  assert.equal(result.history.credentialCount, 2)
  assert.equal(result.repair.rewindAt, "2027-01-02T13:11:00.000Z")
  assert.equal(result.repair.repairMode, "rewind")
  assert.ok(result.repair.candidates.some((item) => item.at === "2027-01-02T13:10:05.000Z"))
  assert.match(result.repair.applyCommand, /--rewind-at 2027-01-02T13:11:00\.000Z/)
  assert.match(result.repair.applyCommand, /--key d699/)
  assert.ok(!JSON.stringify(result).includes("Bearer local-test"))
  assert.ok(!JSON.stringify(result).includes("Bearer earlier-local"))
})

test("传入 T3 线程 ID 时解析到对应 Codex 会话，缺少 Magpie 日志时从 rollout 推断触发增量", async (t) => {
  const fixture = await sensitiveFixture()
  t.after(() => rm(fixture.dir, { recursive: true, force: true }))
  const result = diagnoseSensitiveSession({
    session: fixture.threadId,
    codexHome: fixture.codexHome,
    magpieData: "",
    stateDir: fixture.stateDir,
    t3LogDir: fixture.t3LogDir,
  })
  assert.equal(result.found, true)
  assert.equal(result.inputId, fixture.threadId)
  assert.equal(result.sessionId, fixture.sid)
  assert.equal(result.failure.source, "rollout")
  assert.equal(result.baseline.source, "rollout")
  assert.equal(result.trigger.primary.type, "custom_tool_call")
  assert.equal(result.repair.rewindAt, "2027-01-02T13:11:00.000Z")
})
