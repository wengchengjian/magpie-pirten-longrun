import assert from "node:assert/strict"
import test from "node:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  conversationItems,
  findSessionRollouts,
  parseArgs,
  run,
  trimRolloutEntries,
} from "../scripts/quality-trim.mjs"

const SESSION = "01a2bb8f-50ef-7cb0-96a2-c66d651e9d8d"

test("裁剪会话与其他工具共用 CODEX_HOME，显式目录优先", () => {
  const env = { CODEX_HOME: join(tmpdir(), "custom codex") }
  assert.equal(parseArgs(["--session", SESSION], env).codexHome, env.CODEX_HOME)
  assert.equal(parseArgs(["--session", SESSION, "--codex-home", tmpdir()], env).codexHome, tmpdir())
})

function response(payload, timestamp = "2026-12-30T20:00:00.000Z") {
  return { timestamp, type: "response_item", payload }
}

function user(text) {
  return response({ type: "message", role: "user", content: [{ type: "input_text", text }] })
}

function call(id) {
  return response({ type: "custom_tool_call", call_id: id, name: "exec", input: "{}" })
}

function output(id) {
  return response({ type: "custom_tool_call_output", call_id: id, output: "ok" })
}

function complete(rows, text = "done") {
  return [
    ...rows,
    response({ type: "message", role: "assistant", content: [{ type: "output_text", text }] }, "2026-12-30T20:00:10.000Z"),
    { timestamp: "2026-12-30T20:00:11.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: text } },
  ]
}

function entries(rows) {
  return rows.map((row, line) => ({ line: line + 1, raw: JSON.stringify(row), row }))
}

test("裁剪会移除 T3 委派通知并裁掉末尾无助手响应的失败轮", () => {
  const rows = [
    { timestamp: "2026-12-30T19:00:00.000Z", type: "session_meta", payload: { session_id: SESSION } },
    ...complete([
      user("开始"),
      call("c1"),
      output("c1"),
      user("<environment_context>meta</environment_context>Delegated task finished. Read the result"),
      response({ type: "reasoning", summary: [{ type: "summary_text", text: "继续" }] }),
      call("c2"),
      output("c2"),
    ]),
    { timestamp: "2026-12-30T20:01:00.000Z", type: "event_msg", payload: { type: "task_started" } },
    user("失败的一轮"),
    { timestamp: "2026-12-30T20:01:01.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "" } },
  ]
  const result = trimRolloutEntries(entries(rows), { handoffIndex: 5 })
  assert.equal(result.removedDelegated, 1)
  assert.equal(result.truncatedLines, 3)
  assert.equal(result.entries.at(-1).row.payload.type, "task_complete")
  const items = conversationItems(result.entries.map((entry) => entry.row))
  assert.equal(items.length, 7)
  assert.equal(items[5].type, "custom_tool_call_output")
})

test("纯环境块不会触发尾部裁剪，合并的 AGENTS 和真实提问仍能识别", () => {
  const rows = complete([user("开始")])
  const env = "<environment_context>workspace</environment_context>"
  assert.equal(trimRolloutEntries(entries([...rows, user(env)])).truncatedLines, 0)
  const task = "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>rule</INSTRUCTIONS>\n" + env + "检查结果"
  assert.equal(trimRolloutEntries(entries([...rows, user(task)])).truncatedLines, 1)
})

test("handoff 下标不是配对工具结果时拒绝输出", () => {
  const rows = [
    { type: "session_meta", payload: { session_id: SESSION } },
    ...complete([user("开始"), call("c1"), output("c1")]),
  ]
  assert.throws(() => trimRolloutEntries(entries(rows), { handoffIndex: 0 }), /not a paired tool output/)
})

test("裁剪会移除末尾未配对的工具调用及其后续记录", () => {
  const rows = [
    { timestamp: "2026-12-30T19:00:00.000Z", type: "session_meta", payload: { session_id: SESSION } },
    ...complete([user("开始"), call("c1"), output("c1"), response({ type: "message", role: "assistant", content: [{ type: "output_text", text: "阶段完成" }] })]),
    call("c2"),
    { timestamp: "2026-12-30T20:00:12.000Z", type: "token_usage_record", payload: { response_id: "resp_1" } },
  ]
  const result = trimRolloutEntries(entries(rows))
  assert.equal(result.truncatedLines, 2)
  assert.equal(result.entries.at(-1).row.payload.type, "task_complete")
  const items = conversationItems(result.entries.map((entry) => entry.row))
  assert.equal(items.at(-1).type, "message")
  assert.doesNotThrow(() => trimRolloutEntries(entries(rows)))
})

test("多个同 session_id rollout 时选择最大的主历史文件", () => {
  const home = mkdtempSync(join(tmpdir(), "quality-trim-home-"))
  try {
    const dir = join(home, "sessions", "2026", "12", "31")
    mkdirSync(dir, { recursive: true })
    const main = join(dir, `rollout-2026-12-31T04-00-00-${SESSION}.jsonl`)
    const continued = join(dir, `rollout-2026-12-31T04-25-00-${SESSION}_${SESSION}.jsonl`)
    writeFileSync(main, JSON.stringify({ type: "session_meta", payload: { session_id: SESSION } }) + "\n" + JSON.stringify(user("主历史")) + "\n")
    writeFileSync(continued, JSON.stringify({ type: "session_meta", payload: { session_id: SESSION } }) + "\n")
    const found = findSessionRollouts(home, SESSION)
    assert.equal(found[0].file, main)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("--home-out 生成只含目标的隔离 CODEX_HOME 并保留原文件", () => {
  const home = mkdtempSync(join(tmpdir(), "quality-trim-cli-"))
  try {
    const sourceDir = join(home, "source", "sessions", "2026", "12", "31")
    mkdirSync(sourceDir, { recursive: true })
    const source = join(sourceDir, `rollout-2026-12-31T04-00-00-${SESSION}.jsonl`)
    const rows = [
      { timestamp: "2026-12-30T19:00:00.000Z", type: "session_meta", payload: { session_id: SESSION, timestamp: "2026-12-30T19:00:00.000Z" } },
      ...complete([user("开始"), call("c1"), output("c1")]),
    ]
    writeFileSync(source, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    const template = join(home, "template")
    mkdirSync(template)
    writeFileSync(join(template, "config.toml"), "model = \"x\"\n")
    writeFileSync(join(template, "auth.json"), "{}")
    const targetHome = join(home, "trimmed")
    let stdoutText = ""
    const result = run([
      "--session", SESSION,
      "--codex-home", join(home, "source"),
      "--home-out", targetHome,
      "--template-home", template,
      "--handoff-index", "2",
      "--apply",
      "--json",
    ], { stdout: (text) => { stdoutText += text } })
    assert.equal(result.exitCode, 0)
    assert.match(stdoutText, /"removedDelegated": 0/)
    assert.match(stdoutText, /"handoff"/)
    const trimmed = readFileSync(result.output.output, "utf8")
    assert.match(trimmed, /"role":"assistant"/)
    assert.equal(readFileSync(source, "utf8"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    assert.equal(readFileSync(join(targetHome, "config.toml"), "utf8"), "model = \"x\"\n")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("参数校验拒绝冲突输出和缺少模板的隔离目录", () => {
  assert.throws(() => parseArgs(["--session", SESSION, "--out", "a.jsonl", "--home-out", "home"]), /cannot be combined/)
  assert.throws(() => parseArgs(["--session", SESSION, "--home-out", "home", "--apply"]), /requires --template-home/)
})
