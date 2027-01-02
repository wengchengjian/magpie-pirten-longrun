import assert from "node:assert/strict"
import test from "node:test"
import { enforceTokenBudget, estimateTokens, planToolPreviews } from "../src/budget.mjs"
import { CHECKPOINT_FOOTER, CHECKPOINT_HEADER, buildCompactionSummary, countModelTurns, sanitizeCheckpoints } from "../src/continuation.mjs"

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
  assert.deepEqual(result.input[0], input[0])
  assert.deepEqual(result.input.at(-1), input.at(-1))
  assert.ok(result.input[1].content[0].text.startsWith(CHECKPOINT_HEADER))
  assert.ok(result.input[1].content[0].text.endsWith(CHECKPOINT_FOOTER))
  const serialized = JSON.stringify(result.input)
  assert.ok(serialized.includes("RULE: keep src/project-alpha and all constraints"))
  assert.ok(serialized.includes("LATEST: continue the task"))
  assert.ok(serialized.includes("excerpted for context budget"))
  assert.ok(estimateTokens(serialized) + overheadTokens <= 30_000)
  assertPairs(result.input)
})

test("多个较短分段和固定指令共用一份预算", () => {
  const divider = { role: "system", content: "STABLE" }
  const first = { role: "user", content: "START" + "文".repeat(2000) + "END" }
  const latest = { role: "user", content: "x".repeat(9000) }
  const result = enforceTokenBudget([first, divider, latest], { maxTokens: 4000 })
  assert.ok(result.tokens <= 4000)
  assert.match(result.input[0].content, /^START.*END$/s)
  assert.equal(result.input[1], divider)
})

test("稳定 system/developer 前缀不进入预算归档", () => {
  const system = { type: "message", role: "system", content: [{ type: "input_text", text: "STABLE SYSTEM" }] }
  const developer = { type: "message", role: "developer", content: [{ type: "input_text", text: "STABLE DEVELOPER" }] }
  const input = [system, developer, ...heavy(20, 8000)]
  const result = enforceTokenBudget(input, { overheadTokens: 2000, maxTokens: 25_000 })
  assert.equal(result.changed, true)
  assert.deepEqual(result.input.slice(0, 2), [system, developer])
  assert.deepEqual(result.input[2], input[2])
  assert.match(result.input[3].content[0].text, /magpie-pirten-longrun-checkpoint/)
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

test("预算归档递归清理不透明引用字段和 pirten_ref 文本", () => {
  const input = heavy(30, 8000)
  input.splice(1, 0, {
    type: "reasoning",
    summary: [{ type: "summary_text", text: "KEEP_VISIBLE_SUMMARY" }],
    encrypted_content: "pirten_ref:v1:opaque-budget-secret",
    encrypted_function_args: ["opaque-args"],
    installation_id: "opaque-installation",
  })
  const firstCall = input.find((item) => item.type === "function_call")
  firstCall.arguments = JSON.stringify({ path: "src/f1.ts", ref: "pirten_ref:v1:opaque-arg-ref" })
  firstCall.encrypted_function_args = ["opaque-args"]
  const firstOutput = input.find((item) => item.type === "function_call_output")
  firstOutput.output += " pirten_ref:v1:opaque-output-ref"
  const result = enforceTokenBudget(input, { maxTokens: 25_000, maxTailTurns: 4 })
  assert.equal(result.changed, true)
  const text = JSON.stringify(result.input)
  assert.equal(text.includes("pirten_ref:v1:"), false)
  assert.equal(text.includes("encrypted_content"), false)
  assert.equal(text.includes("encrypted_function_args"), false)
  assert.equal(text.includes("opaque-installation"), false)
  assert.equal(text.includes("KEEP_VISIBLE_SUMMARY"), true)
  assert.equal(text.includes("src/f1.ts"), true)
})

test("预算压缩会展开旧检查点并压到预算以内", () => {
  const huge = "x".repeat(8000)
  const records = []
  for (let index = 0; index < 200; index++) {
    records.push(JSON.stringify({
      item: { type: "reasoning", summary: [{ type: "summary_text", text: `SUMMARY_${index}_` + huge }] },
    }))
    records.push(JSON.stringify({
      item: { type: "function_call_output", call_id: `c_${index}`, output: `OUT_${index}_` + huge },
    }))
  }
  const checkpoint = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: CHECKPOINT_HEADER + records.join("\n") + CHECKPOINT_FOOTER }],
  }
  const input = [
    { type: "message", role: "developer", content: [{ type: "input_text", text: "STABLE PREFIX" }] },
    checkpoint,
    { type: "message", role: "user", content: "LATEST continue" },
  ]
  const result = enforceTokenBudget(input, { maxTokens: 30_000, maxTailTurns: 4 })
  assert.equal(result.changed, true)
  assert.ok(result.tokens <= 30_000, `tokens ${result.tokens}`)
  const text = JSON.stringify(result.input)
  assert.equal(text.includes("STABLE PREFIX"), true)
  assert.equal(text.includes("LATEST continue"), true)
  assert.ok(text.length < 200_000)
})

test("预算归档压缩 tool_search_output 并识别重复 developer", () => {
  const repeated = { type: "message", role: "developer", content: [{ type: "input_text", text: "REPEATED NOTICE" }] }
  const input = [
    { type: "message", role: "user", content: "start" },
    { type: "tool_search_call", call_id: "ts_1", arguments: { query: "search" } },
    {
      type: "tool_search_output",
      call_id: "ts_1",
      tools: [{
        type: "namespace",
        name: "mcp__magpie",
        description: "TOOL_SEARCH_DESCRIPTION_" + "z".repeat(10000),
        tools: [{ type: "function", name: "search", parameters: { payload: "TOOL_SEARCH_PARAMETER_" + "y".repeat(10000) } }],
      }],
    },
    repeated,
    ...heavy(30, 8000),
    repeated,
  ]
  const result = enforceTokenBudget(input, { maxTokens: 30_000, maxTailTurns: 4 })
  assert.equal(result.changed, true)
  assert.ok(result.tokens <= 30_000, `tokens ${result.tokens}`)
  const text = JSON.stringify(result.input)
  assert.equal(text.includes("TOOL_SEARCH_DESCRIPTION_"), false)
  assert.equal(text.includes("TOOL_SEARCH_PARAMETER_"), false)
  assert.equal(text.includes("mcp__magpie"), true)
})

test("长归档保留用户任务和最新工具结果，追加四轮后仍在预算内", () => {
  const options = { maxTokens: 50_000, overheadTokens: 15_000 }
  const input = heavy(15, 6000)
  const records = Array.from({ length: 80 }, (_, index) => JSON.stringify({
    item: { role: index === 40 ? "user" : "assistant", content: `任务记录 ${index} ` + "x".repeat(1400) },
  }))
  input.splice(1, 0, {
    role: "user", type: "message",
    content: [{ type: "input_text", text: CHECKPOINT_HEADER + records.join("\n") + CHECKPOINT_FOOTER }],
  })
  const result = enforceTokenBudget(input, options)
  assert.equal(countModelTurns(result.input), 15)
  assert.deepEqual(result.input.slice(-7), input.slice(-7))
  const archive = result.input.find(item => Array.isArray(item.content)).content[0].text
  assert.match(archive, /任务记录 40 /)
  assert.match(archive, /任务记录 79 /)
  assert.match(archive, /omitted_records/)
  const appended = result.input.concat(heavy(19, 6000).slice(-9, -1))
  assertPairs(appended)
  assert.equal(enforceTokenBudget(appended, options).changed, false)

  for (const item of input.slice(-7)) {
    if (item.output) item.output = item.output.repeat(4)
  }
  const tight = enforceTokenBudget(input, options)
  assert.deepEqual(tight.input.slice(-7), input.slice(-7))
  assert.match(tight.input.find(item => Array.isArray(item.content)).content[0].text, /任务记录 79 /)
})

test("预算重写保留检查点来源并给被丢弃的记录留下范围标记", () => {
  const huge = "x".repeat(8000)
  const records = []
  for (let index = 0; index < 80; index++) {
    records.push(JSON.stringify({
      index,
      source: `c1:${index}`,
      item: index % 2 === 0
        ? { type: "message", role: "user", content: `USER_${index}_` + huge }
        : { type: "message", role: "assistant", content: `ASSISTANT_${index}_` + huge },
    }))
  }
  const checkpoint = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: CHECKPOINT_HEADER + records.join("\n") + CHECKPOINT_FOOTER }],
  }
  const input = [checkpoint, { role: "user", content: "LATEST continue" }]
  const result = enforceTokenBudget(input, { maxTokens: 12_000, maxTailTurns: 4 })
  assert.equal(result.changed, true)
  assert.ok(result.tokens <= 12_000, `tokens ${result.tokens}`)
  const text = result.input.find((item) =>
    item?.role === "user" && item.content?.[0]?.text?.startsWith(CHECKPOINT_HEADER)).content[0].text
  assert.match(text, /"source":"c1:/)
  assert.match(text, /"omitted_records":\d+/)
  assert.equal(text.includes("USER_0_"), true)
  assert.equal(text.includes("USER_2_"), false)
  assert.equal(JSON.stringify(result.input).includes("LATEST continue"), true)
})

test("重复预算裁剪累计省略数量，摘要明确告知历史缺失", () => {
  const records = [
    { item: { omitted_records: 123 } },
    { item: { role: "user", content: "ORIGINAL_TASK" } },
    ...Array.from({ length: 100 }, () => ({ item: { role: "assistant", content: "x".repeat(500) } })),
  ]
  const text = CHECKPOINT_HEADER + records.map((record) => JSON.stringify(record)).join("\n") + CHECKPOINT_FOOTER
  const checkpoint = { role: "user", content: [{ type: "input_text", text: text.replaceAll("\n", "\r\n") }] }
  const result = enforceTokenBudget([checkpoint, { role: "user", content: "LATEST" }], { maxTokens: 4_000 })
  const cleaned = sanitizeCheckpoints(result.input)
  const rewritten = cleaned[0].content[0].text
  const count = 223 - (rewritten.match(/"role":"assistant"/g) || []).length
  assert.ok(rewritten.includes('"omitted_records":' + count))
  assert.ok(!rewritten.includes("without summarizing or truncating"))
  assert.ok(buildCompactionSummary(cleaned).includes(count + " archived records omitted"))
  assert.ok(estimateTokens(cleaned) <= 4_000)
})

test("预算裁剪优先保留首条用户任务和最近用户消息", () => {
  const huge = "x".repeat(12000)
  const input = [{ role: "user", content: "FIRST_TASK keep the primary requirement" }]
  for (let index = 0; index < 30; index++) {
    input.push(
      { type: "function_call", call_id: `c_${index}`, name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: `c_${index}`, output: `OUT_${index}_` + huge },
    )
    input.push({ role: "user", content: `USER_${index}_` + huge })
  }
  input.push({ role: "user", content: "LATEST_USER_REQUEST" })
  const result = enforceTokenBudget(input, { maxTokens: 20_000, maxTailTurns: 4 })
  assert.equal(result.changed, true)
  assert.ok(result.tokens <= 20_000, `tokens ${result.tokens}`)
  const text = JSON.stringify(result.input)
  assert.equal(text.includes("FIRST_TASK keep the primary requirement"), true)
  assert.equal(text.includes("LATEST_USER_REQUEST"), true)
  assertPairs(result.input)
})

test("最后一次工具输出超大时保留首末任务、推理与原生配对", () => {
  const input = heavy(1, 1_200_000)
  const reasoning = { type: "reasoning", summary: [], encrypted_content: "recent-reasoning" }
  input.splice(1, 0, reasoning)
  const original = input[3].output + "END_OF_OUTPUT"
  input[3].output = original
  const result = enforceTokenBudget(input)
  assert.ok(result.tokens <= 212_500, `tokens ${result.tokens}`)
  assert.ok(JSON.stringify(result.input).includes(input[0].content))
  assert.equal(result.input.at(-1), input.at(-1))
  assert.equal(result.input.find((item) => item.type === "reasoning"), reasoning)
  assert.equal(result.input.at(-3), input[2])
  assert.match(result.input.at(-2).output, /^OUTPUT_1:.*END_OF_OUTPUT$/s)
  assert.equal(input[3].output, original)
  assertPairs(result.input)
})

test("交错调用仍未返回时将切点前移，原生保留整组调用并缩短大文本块", () => {
  const [first, call, output, latest] = heavy(1, 60_000)
  const input = [
    first, call, { ...call, call_id: "pending" },
    { ...output, output: [{ type: "input_text", text: output.output }] },
    { ...call, call_id: "last" },
    { ...output, call_id: "pending", output: "pending reply" },
    { ...output, call_id: "last", output: "last reply" }, latest,
  ]
  const result = enforceTokenBudget(input, { maxTokens: 4_000, maxTailTurns: 1 })
  assertPairs(result.input)
  assert.equal(result.input.filter((item) => item.type === "function_call").length, 3)
  assert.ok(estimateTokens(result.input) <= 4_000)
  assert.ok(result.input.some((item) => item.output?.[0]?.text?.startsWith("OUTPUT_1:")))
})

test("旧检查点之后只有用户消息时不将已归档推理恢复为原生项", () => {
  const records = [
    { role: "user", content: "FIRST_TASK" },
    { type: "reasoning", summary: [{ type: "summary_text", text: "ARCHIVED " + "x".repeat(40_000) }] },
  ].map((item) => JSON.stringify({ item }))
  const checkpoint = {
    role: "user",
    content: [{ type: "input_text", text: CHECKPOINT_HEADER + records.join("\n") + CHECKPOINT_FOOTER }],
  }
  const latest = { role: "user", content: "LAST_TASK" }
  const result = enforceTokenBudget([checkpoint, latest], { maxTokens: 4_000 })
  assert.equal(result.input.length, 2)
  assert.match(result.input[0].content[0].text, /FIRST_TASK.*ARCHIVED/s)
  assert.equal(result.input.at(-1), latest)
  assert.ok(estimateTokens(result.input) <= 4_000)
})

test("整批工具文本块超出预算时保留输出首尾", () => {
  const input = heavy(1, 1)
  input[2].output = Array.from({ length: 1500 }, (_, index) => ({ type: "input_text", text: "block-" + index }))
  const result = enforceTokenBudget(input, { maxTokens: 4_000 })
  assert.ok(estimateTokens(result.input) <= 4_000)
  assertPairs(result.input)
  assert.match(JSON.stringify(result.input.at(-2).output), /block-0.*block-1499/)
})

test("长文本答复超过预算时先缩短旧答复，保留最近问答的角色与首尾", () => {
  const input = Array.from({ length: 20 }, (_, i) => [
    { role: "user", content: "question " + i },
    { role: "assistant", content: "answer " + i + "x".repeat(40_000) + "end " + i },
  ]).flat()
  const result = enforceTokenBudget(input, { maxTokens: 24_000 })
  assert.ok(result.tokens <= 24_000)
  assert.ok(countModelTurns(result.input) >= 15)
  assert.deepEqual(result.input.slice(-4).filter(item => item.role === "user"), [input.at(-4), input.at(-2)])
  assert.match(result.input.at(-3).content, /^answer 18.*end 18$/s)
  assert.match(result.input.at(-1).content, /^answer 19.*end 19$/s)
})

test("首末任务本身超过预算时保留任务两端", () => {
  const input = heavy(1, 100)
  input[0].content = "FIRST_TASK" + "x".repeat(50_000) + "FIRST_END"
  input.at(-1).content = "LAST_TASK" + "y".repeat(50_000) + "LAST_END"
  const result = enforceTokenBudget(input, { maxTokens: 4_000 })
  assert.ok(estimateTokens(result.input) <= 4_000)
  assertPairs(result.input)
  assert.match(JSON.stringify(result.input), /FIRST_TASK.*FIRST_END.*LAST_TASK.*LAST_END/)
})

test("预算裁剪后的保护范围跟随结果下标，不误摘录跨固定指令工具输出", () => {
  const input = heavy(20, 8000)
  input.push(
    { type: "function_call", call_id: "cross", name: "exec", arguments: "{}" },
    { role: "developer", content: "Fixed instruction between call and result" },
    { type: "function_call_output", call_id: "cross", output: "Script completed\n" + "x".repeat(30000) },
    ...Array.from({ length: 3 }, (_, index) => [
      { role: "user", content: `tail question ${index}` },
      { role: "assistant", content: `tail answer ${index}` },
    ]).flat(),
  )
  const result = enforceTokenBudget(input, { maxTokens: 30_000, maxTailTurns: 4 })
  assert.equal(result.changed, true)
  const outputIndex = result.input.findIndex((item) => item.type === "function_call_output" && item.call_id === "cross")
  assert.ok(outputIndex >= 0)
  assert.ok(result.protectedRanges.some((range) => range.start <= outputIndex && outputIndex < range.end))
  const previews = planToolPreviews(result.input, input, result.protectedRanges)
  assert.equal(previews.some((preview) => preview.index === outputIndex), false)
})

test("预算归档在超过深度上限后仍移除深层不透明引用", () => {
  const input = heavy(30, 8000)
  let nested = { encrypted_content: "pirten_ref:v1:deep-opaque-secret" }
  for (let depth = 0; depth < 12; depth++) nested = { a: nested }
  input.splice(1, 0, { type: "mcp_call", name: "deep", arguments: nested })
  const result = enforceTokenBudget(input, { maxTokens: 25_000, maxTailTurns: 4 })
  assert.equal(result.changed, true)
  const text = JSON.stringify(result.input)
  assert.equal(text.includes("pirten_ref:v1:"), false)
  assert.equal(text.includes("encrypted_content"), false)
})

test("预算归档摘录旧工具输出时不拆分 UTF-16 代理对", () => {
  const input = heavy(30, 8000)
  const firstOutput = input.find((item) => item.type === "function_call_output")
  firstOutput.output = "a" + "😀".repeat(220) + "z".repeat(1000)
  const result = enforceTokenBudget(input, { maxTokens: 25_000, maxTailTurns: 4 })
  const text = result.input[1].content[0].text
  const records = text.slice(CHECKPOINT_HEADER.length, -CHECKPOINT_FOOTER.length).split("\n").map((line) => JSON.parse(line))
  const archived = records.map((record) => record.item)
    .find((item) => item.type === "function_call_output" && item.call_id === firstOutput.call_id)
  assert.ok(archived)
  assert.equal(archived.output.isWellFormed(), true)
  assert.match(archived.output, /^a😀+.*excerpted.*z+$/s)
})

test("预算裁剪原样保留 Codex AGENTS.md 指令消息，不将其揉入检查点", () => {
  const agents = {
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nKeep global constraints.\n</INSTRUCTIONS>" },
      { type: "input_text", text: "<environment_context><cwd>/repo</cwd></environment_context>" },
    ],
  }
  const input = [agents, ...heavy(30, 8000)]
  const result = enforceTokenBudget(input, { maxTokens: 25_000, maxTailTurns: 4 })
  assert.equal(result.changed, true)
  assert.deepEqual(result.input[0], agents)
  assert.deepEqual(result.input[1], input[1])
  assert.ok(result.input[2].content[0].text.startsWith(CHECKPOINT_HEADER))
  assert.equal(result.input[2].content[0].text.includes("Keep global constraints."), false)
  assertPairs(result.input)
})

test("默认 212.5K 预算不提前裁剪 200K 会话，超预算时优先保住最近 15 轮", () => {
  const medium = heavy(20, 30_000)
  const mediumTokens = estimateTokens(medium)
  assert.ok(mediumTokens > 190_000 && mediumTokens < 212_500, `expected 190K-212.5K, got ${mediumTokens}`)
  const untouched = enforceTokenBudget(medium)
  assert.equal(untouched.changed, false)
  assert.equal(untouched.input, medium)

  const huge46 = heavy(46, 48_000)
  const result = enforceTokenBudget(huge46)
  assert.equal(result.changed, true)
  assert.ok(result.tokens <= 212_500, `tokens ${result.tokens}`)
  assert.ok(countModelTurns(result.input) >= 15)
  assertPairs(result.input)
})

