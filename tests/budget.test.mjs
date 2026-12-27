import assert from "node:assert/strict"
import test from "node:test"
import { enforceTokenBudget, estimateTokens } from "../src/budget.mjs"
import { CHECKPOINT_FOOTER, CHECKPOINT_HEADER } from "../src/continuation.mjs"

function heavy(turns = 40, chars = 8000) {
  const input = [{ role: "user", content: "RULE: keep src/project-alpha and all constraints" }]
  for (let turn = 1; turn <= turns; turn++) {
    input.push(
      { type: "function_call", call_id: `call_${turn}`, name: "read_file", arguments: JSON.stringify({ path: `src/f${turn}.ts` }) },
      { type: "function_call_output", call_id: `call_${turn}`, output: `OUTPUT_${turn}:` + "x".repeat(chars) },
    )
  }
  input.push({ role: "user", content: "LATEST: continue the task" })
  return input
}

function assertPairs(input) {
  const pending = new Set()
  for (const item of input) {
    if (["function_call", "custom_tool_call", "local_shell_call"].includes(item.type)) pending.add(item.call_id)
    if (["function_call_output", "custom_tool_call_output", "local_shell_call_output"].includes(item.type)) {
      assert.equal(pending.has(item.call_id), true, `orphan output ${item.call_id}`)
      pending.delete(item.call_id)
    }
  }
  assert.equal(pending.size, 0)
}

test("未超预算时返回同一输入对象", () => {
  const input = heavy(2, 100)
  const result = enforceTokenBudget(input, { maxTokens: 100_000 })
  assert.equal(result.changed, false)
  assert.equal(result.input, input)
})

test("超预算时折成有界检查点，保留用户原文与工具配对", () => {
  const input = heavy()
  const overheadTokens = 3000
  const result = enforceTokenBudget(input, { overheadTokens, maxTokens: 30_000 })
  assert.equal(result.changed, true)
  assert.ok(result.input.length < input.length)
  assert.equal(result.input[0].role, "user")
  assert.ok(result.input[0].content[0].text.startsWith(CHECKPOINT_HEADER))
  assert.ok(result.input[0].content[0].text.endsWith(CHECKPOINT_FOOTER))
  const serialized = JSON.stringify(result.input)
  assert.ok(serialized.includes("RULE: keep src/project-alpha and all constraints"))
  assert.ok(serialized.includes("LATEST: continue the task"))
  assert.ok(serialized.includes("excerpted for context budget"))
  assert.ok(estimateTokens(serialized) + overheadTokens <= 30_000)
  assertPairs(result.input)
})

test("稳定 system/developer 前缀不进入预算归档", () => {
  const system = { type: "message", role: "system", content: [{ type: "input_text", text: "STABLE SYSTEM" }] }
  const developer = { type: "message", role: "developer", content: [{ type: "input_text", text: "STABLE DEVELOPER" }] }
  const input = [system, developer, ...heavy(20, 8000)]
  const result = enforceTokenBudget(input, { overheadTokens: 2000, maxTokens: 25_000 })
  assert.equal(result.changed, true)
  assert.deepEqual(result.input.slice(0, 2), [system, developer])
  assert.match(result.input[2].content[0].text, /magpie-pirten-longrun-checkpoint/)
  assert.equal(result.input.slice(2).some((item) => item.role === "system" || item.role === "developer"), false)
})

test("尾部稳定 developer 不进入预算归档，仍保留在原生尾部", () => {
  const stable = { type: "message", role: "developer", content: [{ type: "input_text", text: "STABLE TAIL" }] }
  const input = [...heavy(20, 8000), stable]
  const result = enforceTokenBudget(input, { overheadTokens: 2000, maxTokens: 25_000 })
  assert.equal(result.changed, true)
  assert.deepEqual(result.input.at(-1), stable)
  assert.ok(JSON.stringify(result.input).includes("magpie-pirten-longrun-checkpoint"))
  assert.equal(result.input.slice(0, -1).some((item) => item.role === "developer"), false)
})

test("连续多条尾部稳定 developer 全部保留在原生尾部", () => {
  const stable = [
    { type: "message", role: "developer", content: [{ type: "input_text", text: "STABLE ONE" }] },
    { type: "message", role: "developer", content: [{ type: "input_text", text: "STABLE TWO" }] },
  ]
  const result = enforceTokenBudget([...heavy(20, 8000), ...stable], { overheadTokens: 2000, maxTokens: 25_000 })
  assert.equal(result.changed, true)
  assert.deepEqual(result.input.slice(-stable.length), stable)
})

test("预算归档不复制历史内联图片字节，避免真实长会话压缩后仍超过预算", () => {
  const image = "data:image/png;base64," + "A".repeat(500_000)
  const input = [{ role: "user", content: "keep the task" }]
  for (let turn = 0; turn < 20; turn++) {
    input.push(
      { type: "function_call", call_id: `call_${turn}`, name: "shot", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: `call_${turn}`,
        output: turn < 8
          ? [
              { type: "input_text", text: `shot ${turn}` },
              { type: "input_image", image_url: image, detail: "original" },
            ]
          : [{ type: "input_text", text: `shot ${turn} output text` }],
      },
    )
  }
  input.push({ role: "user", content: "latest request" })
  const result = enforceTokenBudget(input, { maxTokens: 40_000, maxTailTurns: 4 })
  assert.equal(result.changed, true)
  assert.ok(JSON.stringify(result.input).length < 1_000_000)
  assert.match(JSON.stringify(result.input), /older image was omitted/i)
  assertPairs(result.input)
})

