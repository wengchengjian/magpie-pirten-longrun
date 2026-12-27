import assert from "node:assert/strict"
import test from "node:test"
import {
  CHECKPOINT_FOOTER, CHECKPOINT_HEADER, countModelTurns, foldResponsesInput, redactResponsesBody,
} from "../src/continuation.mjs"

const message = (role, text) => ({
  type: "message",
  role,
  content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
})

function history(turns, offset = 0) {
  const out = []
  for (let turn = offset; turn < turns + offset; turn++) {
    out.push(message("user", `USER_${turn}_START exact constraint ${turn} USER_${turn}_END`))
    out.push(message("assistant", `ASSISTANT_${turn}_START reply ${turn} ASSISTANT_${turn}_END`))
  }
  return out
}

function assertToolPairs(input) {
  const calls = new Set()
  for (const item of input) {
    if (["function_call", "custom_tool_call", "local_shell_call"].includes(item.type)) calls.add(item.call_id)
    if (["function_call_output", "custom_tool_call_output", "local_shell_call_output"].includes(item.type)) {
      assert.ok(calls.has(item.call_id), `orphan output ${item.call_id}`)
      calls.delete(item.call_id)
    }
  }
  return calls
}

test("90 个模型轮次触发无损检查点并保留最近 14 轮", () => {
  const input = history(100)
  const original = structuredClone(input)
  const folded = foldResponsesInput(input, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  assert.deepEqual(input, original)
  assert.equal(countModelTurns(folded.input), 14)
  assert.equal(folded.input[0].role, "user")
  const checkpoint = folded.input[0].content[0].text
  assert.ok(checkpoint.startsWith(CHECKPOINT_HEADER))
  assert.ok(checkpoint.endsWith(CHECKPOINT_FOOTER))
  const text = JSON.stringify(folded.input)
  for (let turn = 0; turn < 100; turn++) {
    assert.ok(text.includes(`USER_${turn}_START`))
    assert.ok(text.includes(`ASSISTANT_${turn}_START`))
  }
  assert.deepEqual(folded.input.slice(1), input.slice(-28))
})

test("动态 Codex developer 尾部不阻断折叠，混合指令仍作为硬屏障", () => {
  const volatile = [
    message("developer", "<current_time_reminder>now</current_time_reminder>"),
    message("developer", "<command_sessions>none</command_sessions>"),
    message("developer", "<model_switch>refresh</model_switch>"),
    message("developer", "<persistent_mode>on</persistent_mode>"),
    message("developer", "<multi_agent_role>lead</multi_agent_role>"),
    message("developer", "<multi_agent_mode>on</multi_agent_mode>"),
    message("developer", "The previous reasoning budget and deadline no longer apply."),
  ]
  const folded = foldResponsesInput([...history(100), ...volatile], { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  assert.deepEqual(folded.input.slice(-volatile.length), volatile)

  const stable = [
    ...history(20),
    message("developer", "<model_switch>Keep this stable instruction.</model_switch> extra"),
    ...history(100, 20),
  ]
  const kept = foldResponsesInput(stable, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(kept)
  assert.deepEqual(kept.input.slice(0, 21), stable.slice(0, 21))
})

test("尾部稳定 developer 不阻断折叠，历史被归档且 developer 保留在尾部", () => {
  const tail = message("developer", "STABLE TAIL INSTRUCTION keep-me")
  const input = [...history(100), tail]
  const folded = foldResponsesInput(input, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  assert.equal(countModelTurns(folded.input), 14)
  assert.deepEqual(folded.input.at(-1), tail)
  assert.ok(JSON.stringify(folded.input).includes("USER_0_START"))
})

test("连续多条尾部稳定 developer 都保留在原生尾部", () => {
  const tail = [
    message("developer", "STABLE ONE keep"),
    message("developer", "STABLE TWO keep"),
  ]
  const folded = foldResponsesInput([...history(100), ...tail], { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  assert.deepEqual(folded.input.slice(-tail.length), tail)
  assert.equal(countModelTurns(folded.input), 14)
})

test("强制折叠以最近 4 轮为目标且不拆工具调用/结果", () => {
  const input = [message("user", "start")]
  for (let turn = 0; turn < 30; turn++) {
    input.push(
      { type: "reasoning", id: `rs_${turn}`, summary: [], encrypted_content: `enc_${turn}` },
      { type: "function_call", call_id: `call_${turn}`, name: "read", arguments: `{"turn":${turn}}` },
      { type: "function_call_output", call_id: `call_${turn}`, output: `OUTPUT_${turn}` },
    )
  }
  const folded = foldResponsesInput(input, { triggerTurns: 90, maxRetainedTurns: 4, force: true })
  assert.ok(folded)
  const retained = countModelTurns(folded.input)
  assert.ok(retained >= 4 && retained <= 5, `expected 4 target turns with safe boundary, got ${retained}`)
  assert.deepEqual([...assertToolPairs(folded.input)], [])
  const text = JSON.stringify(folded.input)
  assert.ok(text.includes("OUTPUT_0"))
  assert.ok(text.includes("OUTPUT_29"))
})

test("媒体块以 typed attachment 完整保留在检查点中", () => {
  const image = { type: "input_image", image_url: "data:image/png;base64," + "A".repeat(2048), detail: "original" }
  const audio = { type: "input_audio", input_audio: { data: "C".repeat(1024), format: "wav" } }
  const input = history(100)
  input[0].content.push(image, audio)
  const folded = foldResponsesInput(input, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  assert.equal(folded.input[0].content[0].text.includes("A".repeat(2048)), false)
  assert.deepEqual(folded.input[0].content[1], image)
  assert.deepEqual(folded.input[0].content[2], audio)
})

test("additional_tools 与 agent_message 不阻断折叠，旧工具声明保留且子代理消息归档", () => {
  const tools = {
    type: "additional_tools",
    role: "developer",
    tools: [{ type: "function", name: "exec" }],
  }
  const agent = {
    type: "agent_message",
    author: "/root/child",
    recipient: "/root",
    content: [{ type: "input_text", text: "subagent reply" }],
  }
  const input = [tools, ...history(100).slice(0, 20), agent, ...history(100).slice(20)]
  const folded = foldResponsesInput(input, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  assert.deepEqual(folded.input[0], tools)
  assert.equal(JSON.stringify(folded.input).includes("subagent reply"), true)
  assert.equal(countModelTurns(folded.input), 14)
})

test("current_time_reminder 时间变化后仍视为动态上下文，不阻断历史折叠", () => {
  const input = [
    message("developer", "<current_time_reminder>It is 2026-12-27 15:38:07 UTC.</current_time_reminder>"),
    ...history(100),
    message("developer", "<current_time_reminder>It is 2026-12-27 16:03:30 UTC.</current_time_reminder>"),
  ]
  const folded = foldResponsesInput(input, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  assert.match(folded.input.at(-1).content[0].text, /16:03:30/)
  assert.equal(countModelTurns(folded.input), 14)
})

test("出站脱敏不修改原对象，并保留普通连字符词", () => {
  const body = {
    instructions: "Keep task-manager and disk-usage",
    input: [
      message("user", "token sk-proj-TestKey1234567890 and Bearer " + "Z".repeat(28)),
      { type: "function_call", call_id: "c1", name: "run", arguments: JSON.stringify({ key: "sk-SUPERSECRETKEY" }) },
    ],
  }
  const before = structuredClone(body)
  const result = redactResponsesBody(body)
  assert.deepEqual(body, before)
  assert.match(result.body.instructions, /task-manager and disk-usage/)
  const text = JSON.stringify(result.body)
  assert.equal(text.includes("sk-proj-TestKey1234567890"), false)
  assert.equal(text.includes("sk-SUPERSECRETKEY"), false)
  assert.equal(text.includes("Z".repeat(28)), false)
})
