import assert from "node:assert/strict"
import test from "node:test"
import {
  CHECKPOINT_FOOTER, CHECKPOINT_HEADER, COMPACT_PROMPT, alignSharedPrefix, buildCompactionSummary, compactedSummary, countModelTurns, countRealUserTurns, foldResponsesInput,
  hasInstructions, inspectResponsesBody, isAgentsInstruction, isCompactionRequest, isRealUserMessage, isSubagentLike, onProvider, redactResponsesBody, safeFoldCut, sanitizeCheckpoints, stripMediaBlocks,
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
    if (["function_call", "custom_tool_call", "local_shell_call", "tool_search_call"].includes(item.type)) calls.add(item.call_id)
    if (["function_call_output", "custom_tool_call_output", "local_shell_call_output", "tool_search_output"].includes(item.type)) {
      assert.ok(calls.has(item.call_id), `orphan output ${item.call_id}`)
      calls.delete(item.call_id)
    }
  }
  return calls
}

test("countRealUserTurns 与 isSubagentLike 准确区分真实用户与包装/T3子线程", () => {
  const agents = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nrule\n</INSTRUCTIONS>" }],
  }
  const env = { type: "message", role: "user", content: "<environment_context>x</environment_context>" }
  const ckpt = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: `${CHECKPOINT_HEADER}{"item":{"role":"user","content":"old"}}${CHECKPOINT_FOOTER}` }],
  }
  const t3Prompt = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: '[T3 Code: the agent in T3 thread "abc" sent this message, not the user.] 审查前端' }],
  }
  assert.equal(countRealUserTurns([agents, env, ckpt, t3Prompt]), 1)
  assert.equal(countRealUserTurns([agents, t3Prompt, { role: "user", content: "第二轮追问" }]), 2)
  assert.equal(isSubagentLike({}, [agents, t3Prompt]), true)
  const wrapped = env.content + t3Prompt.content[0].text
  assert.equal(isSubagentLike({}, wrapped), true)
  assert.equal(isSubagentLike({}, [{ role: "user", content: wrapped }]), true)
  const finished = { role: "user", content: env.content + "Delegated task finished. Read the result" }
  assert.equal(countRealUserTurns([t3Prompt, finished]), 1)
  assert.equal(isSubagentLike({ subagent: true }, [{ role: "user", content: "普通子任务" }]), true)
  assert.equal(isSubagentLike({ subagent: true, guardian: true }, [{ role: "user", content: "自动审批" }]), false)
  assert.equal(isSubagentLike({}, [agents, { role: "user", content: "主会话任务" }]), false)
})

test("分块的系统标签与压缩提示按原文识别，包装内的附件不计用户轮", () => {
  const text = text => ({ type: "input_text", text })
  const turns = (...content) => {
    const input = [{ role: "user", content }]
    return [countRealUserTurns(input), countRealUserTurns(stripMediaBlocks(input))]
  }
  assert.deepEqual(turns(text("<environment_context>x</environment_"), text("context>请检查")), [1, 1])
  assert.deepEqual(turns(text(COMPACT_PROMPT.slice(0, 8)), text(COMPACT_PROMPT.slice(8))), [0, 0])
  const content = [text("[Compacted context]"), text("交接任务\n下一步")]
  assert.equal(compactedSummary({ role: "user", content }), "交接任务\n下一步")
  const title = text("# AGENTS.md instructions for /repo")
  const instructions = text("<INSTRUCTIONS>rule</INSTRUCTIONS>")
  assert.deepEqual(turns(title, instructions, text("检查文件")), [1, 1])
  assert.deepEqual(turns(title, instructions), [0, 0])
  for (const type of ["input_image", "input_file", "input_audio", "input_video"]) {
    const media = { type, file_id: "upload" }
    assert.deepEqual(turns(media), [1, 1], type)
    assert.deepEqual(turns(text(COMPACT_PROMPT), media), [0, 0], type)
    assert.deepEqual(turns(text("<app-context>"), media, text("</app-context>")), [0, 0], type)
    assert.deepEqual(turns(media, text("[Compacted context]\nold")), [0, 0], type)
  }
})

test("前导成对系统标签与真实用户输入合并时仍识别为真实用户消息", () => {
  const mergedString = {
    type: "message",
    role: "user",
    content: "<environment_context>\n  <cwd>/workspace/demo</cwd>\n</environment_context>\n请审查整个项目的后端和前端代码",
  }
  const mergedBlocks = {
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "<system-reminder data-role=\"user-context\">meta</system-reminder>" },
      { type: "input_text", text: "请检查登录态刷新异常" },
    ],
  }
  const mergedAgents = {
    type: "message",
    role: "user",
    content: "<environment_context><cwd>/workspace/demo</cwd></environment_context>\n# AGENTS.md instructions for /repo\n<INSTRUCTIONS>rule</INSTRUCTIONS>",
  }
  const mergedSummary = {
    type: "message",
    role: "user",
    content: "<environment_context><cwd>/workspace/demo</cwd></environment_context>\n[Compacted context]\nprior work",
  }

  assert.equal(isRealUserMessage(mergedString), true)
  assert.equal(isRealUserMessage(mergedBlocks), true)
  assert.equal(isRealUserMessage(mergedAgents), false)
  assert.equal(isAgentsInstruction(mergedAgents), true)
  const task = { ...mergedAgents, content: mergedAgents.content + "\n<permissions instructions>meta</permissions>\n审查刷新逻辑" }
  assert.equal(isAgentsInstruction(task), false)
  assert.equal(countRealUserTurns([task]), 1)
  assert.equal(isRealUserMessage(mergedSummary), false)
  assert.equal(countRealUserTurns([mergedString, mergedBlocks]), 2)
  assert.equal(countRealUserTurns([{ role: "user", content: "<environment_context>x</environment_context>" }]), 0)
  assert.equal(countRealUserTurns([{ role: "user", content: "<environment_context>未闭合 请检查" }]), 0)
  assert.equal(countRealUserTurns('<environment_context mode="test">未闭合'), 0)
  assert.equal(countRealUserTurns("<system-reminder><system-reminder>x</system-reminder>y</system-reminder>"), 0)
  assert.equal(countRealUserTurns(mergedAgents.content + "\n" + COMPACT_PROMPT), 0)
  const image = { type: "input_image", image_url: "data:image/png;base64,AA==" }
  assert.equal(countRealUserTurns([{ role: "user", content: [image] }]), 1)
  const files = [{ role: "user", content: [{ type: "input_text", text: "# Files mentioned by the user:\n## image.png" }, image] }]
  assert.equal(countRealUserTurns(files), 1)
  assert.equal(countRealUserTurns(stripMediaBlocks(files)), 1)
  const summary = { type: "input_text", text: mergedSummary.content }
  for (const content of [[summary, image], [image, summary]]) {
    const input = [{ role: "user", content }]
    assert.equal(countRealUserTurns(input), 0)
    assert.equal(countRealUserTurns(stripMediaBlocks(input)), 0)
  }
})

test("CRLF 检查点不计用户轮，清理和摘要仍按原始记录读取", () => {
  const record = { item: { role: "user", content: "原始任务", encrypted_content: "opaque" } }
  const text = (CHECKPOINT_HEADER + JSON.stringify(record) + CHECKPOINT_FOOTER).replaceAll("\n", "\r\n")
  const input = [message("user", text)]
  assert.equal(countRealUserTurns(input), 0)
  assert.equal(countRealUserTurns("<app-context>x</app-context>" + text), 0)
  const cleaned = sanitizeCheckpoints(input)[0].content[0].text
  assert.doesNotMatch(cleaned, /encrypted_content/)
  assert.match(cleaned, /原始任务/)
  const summary = buildCompactionSummary(input)
  assert.match(summary, /原始任务/)
  assert.doesNotMatch(summary, /longrun-checkpoint/)
})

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

test("脱敏递归覆盖工具、元数据与调用参数，并保留 Magpie 占位符", () => {
  const open = String.fromCharCode(123)
  const close = String.fromCharCode(125)
  const safe = open + open + "API_KEY" + "_" + "deadbeef" + close + close
  const pgSecret = ["pg", "secret", "1234"].join("-")
  const apiSecret = ["api", "secret", "1234"].join("-")
  const headerSecret = ["header", "secret", "1234"].join("-")
  const clientSecret = ["client", "secret", "1234"].join("-")
  const tokenSecret = ["token", "secret", "1234"].join("-")
  const bearerSecret = ["bearer", "secret", "1234"].join("-")
  const mongoSecret = ["mongo", "secret", "1234"].join("-")
  const curlSecret = ["curl", "secret", "1234"].join("-")
  const idSecret = "sk-" + "idsecret1234"
  const specialSecret = "p@ss!" + "word#123%"
  const basicSecret = "Basic" + "Secret" + "123456"
  const serialized = JSON.stringify({
    authorization: "Bearer " + bearerSecret,
    "proxy-authorization": "Basic " + basicSecret,
    note: "token=" + specialSecret,
    passphrase: specialSecret,
    cookie: "a=b; session=" + clientSecret,
    path: "keep-this-field",
    mode: "keep",
  })
  const body = {
    instructions: "use postgres://app:" + pgSecret + "@db.internal/main",
    tools: [{
      type: "function",
      function: {
        name: "run",
        description: "needs api_key=" + apiSecret,
        parameters: {
          type: "object",
          properties: { note: { type: "string", description: "x-api-key: " + headerSecret } },
        },
      },
    }],
    metadata: {
      note: "client_secret=" + clientSecret,
      api_key: apiSecret,
      authorization: "Bearer " + bearerSecret,
      access_token: tokenSecret,
      client_secret: safe,
      proxy_authorization: "Bearer " + safe,
      passphrase: specialSecret,
    },
    input: [
      message("user", "keep " + safe + " token=" + safe + " token=" + tokenSecret + " and Bearer " + bearerSecret),
      {
        type: "tool_search_call",
        call_id: "ts1",
        name: "search",
        arguments: { query: "mongodb+srv://user:" + mongoSecret + "@cluster.example/db", name: "Bearer " + bearerSecret },
      },
      {
        type: "tool_search_output",
        call_id: "ts1",
        output: [{ type: "custom_tool", name: "gh", output: "ghp_12345678901234567890123456" }],
      },
      {
        type: "mcp_call",
        call_id: "m1",
        name: "fs",
        input: { command: "curl -u user:" + curlSecret + " https://example.com", code: "api_key=" + apiSecret, id: idSecret },
      },
      message("user", serialized),
      message("user", "Cookie: " + tokenSecret + "; theme=light"),
    ],
  }
  const before = structuredClone(body)
  const result = redactResponsesBody(body)
  assert.deepEqual(body, before)
  const text = JSON.stringify(result.body)
  for (const secret of [
    pgSecret, apiSecret, headerSecret, clientSecret, tokenSecret, bearerSecret,
    mongoSecret, "ghp_12345678901234567890123456", curlSecret, idSecret, specialSecret, basicSecret,
  ]) {
    assert.equal(text.includes(secret), false, secret)
  }
  assert.equal(text.includes(safe), true)
  assert.equal(result.body.tools[0].function.name, "run")
  assert.equal(result.body.input[1].call_id, "ts1")
  assert.equal(result.body.metadata.note, "[REDACTED]")
  assert.equal(Object.hasOwn(result.body.metadata, "api_key"), false)
  assert.equal(Object.hasOwn(result.body.metadata, "authorization"), false)
  assert.equal(Object.hasOwn(result.body.metadata, "access_token"), false)
  assert.equal(result.body.metadata.client_secret, safe)
  assert.equal(Object.hasOwn(result.body.metadata, "proxy_authorization"), false)
  assert.equal(Object.hasOwn(result.body.metadata, "passphrase"), false)
  const parsed = JSON.parse(result.body.input[4].content[0].text)
  assert.equal(parsed.path, "keep-this-field")
  assert.equal(parsed.mode, "keep")
  assert.equal(Object.hasOwn(parsed, "authorization"), false)
  assert.equal(Object.hasOwn(parsed, "proxy-authorization"), false)
  assert.equal(parsed.note, "[REDACTED]")
  assert.equal(Object.hasOwn(parsed, "passphrase"), false)
  assert.equal(Object.hasOwn(parsed, "cookie"), false)
  assert.equal(result.body.input[5].content[0].text, "[REDACTED]")
  const stringInput = redactResponsesBody({ input: "Bearer " + bearerSecret, metadata: { token: tokenSecret } })
  assert.equal(stringInput.body.input, "[REDACTED]")
  assert.equal(Object.hasOwn(stringInput.body.metadata, "token"), false)
  assert.equal(/"authorization"\s*:/i.test(text), false)
  assert.equal(/\bbearer\b/i.test(text), false)
})

test("提示词模板变量在中和后出站，同时保留 Magpie 原生占位符", () => {
  const open = String.fromCharCode(123).repeat(2)
  const close = String.fromCharCode(125).repeat(2)
  const native = open + "API_KEY_deadbeef" + close
  const body = {
    instructions: "tag plugin with `[@plugin](plugin://{{plugin_id}})` and app `[$app](app://{{connector_id}})`; keep " + native,
    input: [message("developer", "Use `{{plugin_id}}` or `{{connector_id}}`; keep " + native)],
  }
  const result = redactResponsesBody(body).body
  const text = JSON.stringify(result)
  assert.equal(text.includes("{{plugin_id}}"), false)
  assert.equal(text.includes("{{connector_id}}"), false)
  assert.match(result.instructions, /plugin:\/\/<plugin_id>/)
  assert.match(result.instructions, /app:\/\/<connector_id>/)
  assert.equal(text.includes(native), true)

  const noSecrets = redactResponsesBody(
    { input: [message("user", "keep {{connector_id}}")] },
    { redactSecrets: false },
  ).body
  assert.equal(JSON.stringify(noSecrets).includes("{{connector_id}}"), false)

  const unredacted = redactResponsesBody({
    instructions: "keep {{connector_id}}",
    headers: { authorization: "Bearer test-token", api_key: "test-key" },
    input: [message("user", "keep {{plugin_id}}")],
  }, { redactSecrets: false }).body
  assert.equal(unredacted.instructions, "keep <connector_id>")
  assert.deepEqual(unredacted.headers, { authorization: "Bearer test-token", api_key: "test-key" })
  assert.equal(JSON.stringify(unredacted).includes("{{plugin_id}}"), false)
})

test("内容守卫默认关闭，block 模式报告字段、原因与字符数", () => {
  const body = {
    instructions: "Copyright 2026 Example Corp. All rights reserved.",
    input: [
      message("user", "PROPRIETARY roadmap"),
      message("user", "private-repository checkout"),
      message("user", "connect acme.internal"),
      message("user", "ticket INTERNAL-42"),
    ],
  }
  const options = {
    contentGuardMode: "block",
    contentGuardTerms: ["acme.internal"],
    contentGuardPatterns: ["INTERNAL-[0-9]+"],
  }
  const before = structuredClone(body)
  assert.deepEqual(inspectResponsesBody(body, {}).hits, [])
  assert.deepEqual(inspectResponsesBody({ input: "Explain why Copyright law differs by region." }, options).hits, [])
  const inspected = inspectResponsesBody(body, options)
  assert.equal(inspected.hits.length, 5)
  assert.match(inspected.hits[0], /^instructions COPYRIGHT\(/)
  assert.match(inspected.hits[1], /^input\[0\]\.content\[0\]\.text CONFIDENTIAL\(/)
  assert.match(inspected.hits[2], /^input\[1\]\.content\[0\]\.text PRIVATE_REPO\(/)
  assert.match(inspected.hits[3], /^input\[2\]\.content\[0\]\.text GUARD_TERM\(13\)/)
  assert.match(inspected.hits[4], /^input\[3\]\.content\[0\]\.text CUSTOM\(/)
  assert.deepEqual(body, before)
})

test("内容守卫 redact 模式清除企业版权内容且不生成占位符", () => {
  const body = {
    instructions: "Copyright 2026 Example Corp. All rights reserved.",
    input: [
      message("user", "keep this task; PROPRIETARY roadmap"),
      message("user", "private-repository checkout"),
      message("user", "connect acme.internal with INTERNAL-42"),
    ],
  }
  const options = {
    contentGuardMode: "redact",
    redactSecrets: false,
    contentGuardTerms: ["acme.internal"],
    contentGuardPatterns: ["INTERNAL-[0-9]+"],
  }
  const before = structuredClone(body)
  const result = redactResponsesBody(body, options).body
  assert.deepEqual(body, before)
  const text = JSON.stringify(result)
  for (const marker of [
    "Copyright 2026 Example Corp. All rights reserved.",
    "PROPRIETARY",
    "private-repository",
    "acme.internal",
    "INTERNAL-42",
  ]) {
    assert.equal(text.includes(marker), false, marker)
  }
  assert.equal(text.includes("{{"), false)
  assert.match(result.input[0].content[0].text, /keep this task/)
})

test("onProvider 对字符串 input 也会脱敏并保留折叠能力", () => {
  const secret = ["api", "secret", "1234"].join("-")
  const body = { instructions: "api_key=" + secret, input: "Bearer " + secret, metadata: { token: secret } }
  const result = onProvider(body, { protocol: "responses", provider: { id: "pirten-longrun" }, options: {} })
  assert.equal(result.input, "[REDACTED]")
  assert.equal(result.instructions, "[REDACTED]")
  assert.equal(Object.hasOwn(result.metadata, "token"), false)
})

test("onProvider 将共享固定指令前置并保持已对齐输入原样透传", () => {
  const memory = message("developer", "## Memory\nsession")
  const fixed = message("developer", "<t3_code_tools>fixed</t3_code_tools>")
  const task = message("user", "task")
  const ctx = { protocol: "responses", provider: { id: "pirten-longrun" }, options: {} }
  const result = onProvider({ input: [memory, fixed, task] }, ctx)
  assert.deepEqual(result.input.map((item) => item.content[0].text), [
    "<t3_code_tools>fixed</t3_code_tools>",
    "## Memory\nsession",
    "task",
  ])
  assert.equal(onProvider({ input: [fixed, task] }, ctx), undefined)
})

test("归档检查点清理不透明引用字段并保留可见摘要与近期原生推理", () => {
  const input = history(100)
  input.splice(1, 0, {
    type: "reasoning",
    id: "rs_old",
    summary: [{ type: "summary_text", text: "VISIBLE_OLD_SUMMARY" }],
    encrypted_content: "pirten_ref:v1:opaque-old-secret",
    encrypted_function_args: ["opaque-args"],
    installation_id: "opaque-installation",
  })
  input.splice(input.length - 1, 0, {
    type: "reasoning",
    id: "rs_recent",
    summary: [{ type: "summary_text", text: "VISIBLE_RECENT_SUMMARY" }],
    encrypted_content: "pirten_ref:v1:opaque-recent-secret",
  })
  const folded = foldResponsesInput(input, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  const checkpointText = folded.input[0].content[0].text
  assert.equal(checkpointText.includes("pirten_ref:v1:"), false)
  assert.equal(checkpointText.includes("encrypted_content"), false)
  assert.equal(checkpointText.includes("encrypted_function_args"), false)
  assert.equal(checkpointText.includes("opaque-installation"), false)
  assert.equal(checkpointText.includes("VISIBLE_OLD_SUMMARY"), true)
  assert.equal(JSON.stringify(folded.input.slice(1)).includes("pirten_ref:v1:opaque-recent-secret"), true)
})

test("旧检查点中的不透明引用在清理时被移除并保留可见摘要", () => {
  const leaked = JSON.stringify({
    index: 0,
    item: {
      type: "reasoning",
      summary: [{ type: "summary_text", text: "VISIBLE_OLD_SUMMARY" }],
      encrypted_content: "pirten_ref:v1:leaked-secret",
      installation_id: "opaque-installation",
    },
  })
  const checkpointItem = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: CHECKPOINT_HEADER + leaked + CHECKPOINT_FOOTER }],
  }
  const cleaned = sanitizeCheckpoints([checkpointItem])
  assert.notEqual(cleaned, null)
  const text = cleaned[0].content[0].text
  assert.equal(text.includes("pirten_ref:v1:"), false)
  assert.equal(text.includes("encrypted_content"), false)
  assert.equal(text.includes("opaque-installation"), false)
  assert.equal(text.includes("VISIBLE_OLD_SUMMARY"), true)
})

test("tool_search 调用与结果成对折叠，不阻断 90 轮归档", () => {
  const input = [
    message("user", "start"),
    { type: "tool_search_call", id: "tsc_1", call_id: "ts_1", status: "completed", execution: "client", arguments: { query: "search" } },
    {
      type: "tool_search_output",
      id: "tso_1",
      call_id: "ts_1",
      status: "completed",
      execution: "client",
      tools: [{ type: "namespace", name: "mcp__magpie", tools: [{ type: "function", name: "search" }] }],
    },
    ...history(100),
  ]
  const folded = foldResponsesInput(input, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  assert.equal(countModelTurns(folded.input), 14)
  assert.deepEqual([...assertToolPairs(folded.input)], [])
  const text = JSON.stringify(folded.input)
  assert.equal(text.includes("ts_1"), true)
  assert.equal(text.includes("mcp__magpie"), true)
})

test("重复的稳定 developer 与动态工具提示不阻断历史折叠", () => {
  const stable = message("developer", "<app-context>STABLE PREFIX</app-context>")
  const repeated = message("developer", "PONYTAIL MODE ACTIVE — level: full\nRepeated notice")
  const mixed = message("developer",
    "<command_sessions>none</command_sessions><tools>Added deferred tool namespaces</tools>" +
    "<model_catalog_change>The catalog changed</model_catalog_change>")
  const input = [stable, ...history(100), repeated, mixed, repeated, ...history(5, 100)]
  const folded = foldResponsesInput(input, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  assert.deepEqual(folded.input[0], stable)
  assert.equal(JSON.stringify(folded.input).includes("STABLE PREFIX"), true)
  assert.equal(JSON.stringify(folded.input).includes("PONYTAIL MODE ACTIVE"), true)
  assert.equal(countModelTurns(folded.input), 14)
})

test("再次折叠把旧检查点并入单一检查点并保留记录来源", () => {
  const first = foldResponsesInput(history(100), { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(first)
  const next = first.input.concat(history(100, 100))
  const second = foldResponsesInput(next, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(second)
  const checkpoints = second.input.filter((item) =>
    item?.role === "user" && item.content?.[0]?.text?.startsWith(CHECKPOINT_HEADER))
  assert.equal(checkpoints.length, 1)
  const text = checkpoints[0].content[0].text
  assert.equal((text.match(/<magpie-pirten-longrun-checkpoint>/g) || []).length, 1)
  assert.match(text, /"source":"c1:/)
  assert.match(text, /"source":"c2:/)
  assert.equal(text.includes("USER_0_START"), true)
  assert.equal(text.includes("ASSISTANT_0_START"), true)
  assert.equal(text.includes("USER_185_START"), true)
  assert.equal(text.includes("USER_199_START"), false)
  assert.deepEqual([...assertToolPairs(second.input)], [])
})

test("稳定指令分隔的检查点在再次折叠后保留原位", () => {
  const early = foldResponsesInput(history(100)).input[0]
  const stable = message("developer", "STABLE_INSTRUCTION")
  const folded = foldResponsesInput([early, stable, ...history(100, 100)])
  assert.equal(folded.input[0].content[0].text.includes("USER_0_START"), true)
  assert.deepEqual(folded.input[1], stable)
  assert.match(folded.input[2].content[0].text, /USER_100_START/)
})

test("本地压缩摘要保留旧检查点中的助手结论与工具证据", () => {
  const records = [
    JSON.stringify({
      index: 0,
      source: "c1:0",
      item: message("user", "USER_GOAL ship the fix"),
    }),
    JSON.stringify({
      index: 1,
      source: "c1:1",
      item: message("assistant", "DECISION: keep the Responses adapter because tool pairing is already covered"),
    }),
    JSON.stringify({
      index: 2,
      source: "c1:2",
      item: { type: "function_call", call_id: "call_1", name: "run_tests", arguments: "{\"suite\":\"provider\"}" },
    }),
    JSON.stringify({
      index: 3,
      source: "c1:3",
      item: { type: "function_call_output", call_id: "call_1", output: "FAILED tests/plugin.test.mjs: invalid_vault_reference" },
    }),
  ]
  const summary = buildCompactionSummary([
    {
      role: "user",
      content: [{ type: "input_text", text: CHECKPOINT_HEADER + records.join("\n") + CHECKPOINT_FOOTER }],
    },
    message("user", "USER_LATEST continue"),
    message("assistant", "LAST_REPLY current state"),
  ])
  assert.match(summary, /USER_GOAL ship the fix/)
  assert.match(summary, /DECISION: keep the Responses adapter/)
  assert.match(summary, /run_tests/)
  assert.match(summary, /invalid_vault_reference/)
  assert.match(summary, /LAST_REPLY current state/)
  assert.equal(summary.split("USER_GOAL").length, 2)
})

test("脱敏保留工具参数和结构化输出中的认证字段声明，诊断仅统计命中片段", () => {
  const schema = {
    type: "object", required: ["Authorization"],
    properties: { Authorization: { type: "string" } },
  }
  const line = "Authorization: " + "example-value"
  const body = {
    tools: [{ type: "function", name: "inspect", parameters: schema }],
    text: { format: { type: "json_schema", name: "result", schema } },
    input: [{ type: "function_call_output", call_id: "test", output: "before\n" + line + "\nafter" }],
  }
  const hits = []
  const result = redactResponsesBody(body, {}, hits).body
  assert.deepEqual(result.tools, body.tools)
  assert.deepEqual(result.text, body.text)
  assert.equal(result.input[0].output.includes("example-value"), false)
  assert.deepEqual(hits, ["input[0].output HEADER(" + line.length + ")"])
})

test("本地摘要和普通出站请求都遮盖短敏感词与工具参数中的短凭据", () => {
  const options = { redactTerms: ["sample"], redactPatterns: ["abc[0-9]"] }
  const input = [
    message("user", "sample"),
    { type: "tool_search_call", call_id: "search1", arguments: { token: "test42", query: "lookup" } },
    message("assistant", "abc5"),
  ]
  const body = redactResponsesBody({ input }, options).body
  for (const text of [JSON.stringify(body), buildCompactionSummary(input, options)]) {
    assert.doesNotMatch(text, /sample|test42|abc5/)
    assert.match(text, /lookup/)
  }
})

test("严格出站脱敏覆盖云密钥、OAuth token、私钥与连接串", () => {
  const google = ["ya29.", "A".repeat(36)].join("")
  const slack = ["xoxb-", "1234567890-abcdefghij"].join("")
  const stripe = ["sk_", "live_", "A".repeat(24)].join("")
  const awsSecret = ["AKIA", "1234567890ABCDEF"].join("")
  const privateKey = ["-----BEGIN " + "RSA PRIVATE KEY-----", "A".repeat(64), "-----END " + "RSA PRIVATE KEY-----"].join("\n")
  const pgpKey = ["-----BEGIN " + "PGP PRIVATE KEY BLOCK-----", "A".repeat(64), "-----END " + "PGP PRIVATE KEY BLOCK-----"].join("\n")
  const pgUrl = ["postgresql://dbuser:", "A".repeat(24), "@db.internal/app"].join("")
  const values = { google, slack, stripe, awsSecret, privateKey, pgpKey, pgUrl }
  const body = { input: [message("user", Object.values(values).join("\n")), { type: "function_call_output", call_id: "c1", output: JSON.stringify({ credentials: values }) }] }
  const before = structuredClone(body)
  const result = redactResponsesBody(body)
  assert.deepEqual(body, before)
  const text = JSON.stringify(result.body)
  for (const value of Object.values(values)) assert.equal(text.includes(value), false, value.slice(0, 24))
})

test("严格出站脱敏覆盖个人信息与高熵凭据赋值", () => {
  const email = "alice@example.com"
  const phone = "+86 138 0013 8000"
  const id = "11010519491231002X"
  const highEntropy = "a".repeat(16) + "B".repeat(16) + "9".repeat(16)
  const body = {
    input: [
      message("user", `contact ${email} ${phone} id ${id} access_token=${highEntropy}`),
      { type: "function_call", call_id: "c1", name: "lookup", arguments: JSON.stringify({ accessToken: highEntropy }) },
    ],
  }
  const result = redactResponsesBody(body)
  const text = JSON.stringify(result.body)
  for (const value of [email, phone, id, highEntropy]) assert.equal(text.includes(value), false, value)
})

test("严格脱敏识别常见编码形式中的凭据，且不引入双花括号", () => {
  const secret = ["sk-", "encodedSecret1234567890"].join("")
  const encoded = Buffer.from(`token=${secret}`, "utf8").toString("base64")
  const encodedUrl = encodeURIComponent(`api_key=${secret}`)
  const body = { input: [message("user", `payload=${encoded}\nquery=${encodedUrl}`)] }
  const result = redactResponsesBody(body)
  const text = JSON.stringify(result.body)
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes(encoded), false)
  assert.equal(text.includes(encodedUrl), false)
  assert.equal(text.includes("{{"), false)
})

test("严格脱敏整段清除短值、引号值、请求头名、Bearer 与中文凭据赋值", () => {
  const cases = [
    ["pwd=abc123", /pwd|abc123/i],
    ["secret=abc123", /secret|abc123/i],
    ["token=abc123", /token|abc123/i],
    ["pass: 'abc'", /pass|abc/i],
    ["auth: 'abc'", /auth|abc/i],
    ["login: 'abc'", /login|abc/i],
    ["api_key='abc'", /api_key|abc/i],
    ["apiKey = 'magpie-test'", /apikey|magpie-test/i],
    ["access_token: 'abc'", /access_token|abc/i],
    ["client_secret = 'abc'", /client_secret|abc/i],
    ["private_key: 'abc'", /private_key|abc/i],
    ["session_token = 'abc'", /session_token|abc/i],
    ["x-goog-api-key: 'abc'", /x-goog-api-key|abc/i],
    ["x-auth-token: 'abc'", /x-auth-token|abc/i],
    ["x-api-key: magpie", /x-api-key|magpie/i],
    ["const headers = { 'x-api-key': 'local-value' }", /x-api-key|local-value/i],
    ["headers.set('x-api-key', 'local-value')", /x-api-key|local-value/i],
    ["headers['authorization'] = 'local-value'", /authorization|local-value/i],
    ["Bearer abc", /bearer|abc/i],
    ["口令是 abc123", /口令|abc123/i],
    ["Cookie: sid=abc123; theme=light", /cookie|sid|abc123/i],
    ["credentials: 'include'", /credentials|include/i],
  ]
  for (const [input, forbidden] of cases) {
    const output = redactResponsesBody({ input }).body.input
    assert.equal(forbidden.test(output), false, input + " => " + output)
    assert.equal(output.includes("[REDACTED]"), true, input + " => " + output)
  }

  const sample = redactResponsesBody({
    input: "const h = { 'x-api-key': 'local-value', mode: 'keep' }",
    metadata: { api_key: "short", token: 12345, pass: "x", keep: "ok" },
  }).body
  assert.equal(sample.metadata.keep, "ok")
  for (const key of ["api_key", "token", "pass"]) assert.equal(Object.hasOwn(sample.metadata, key), false)
  assert.equal(sample.input.includes("mode: 'keep'"), true)
  assert.equal(sample.input.includes("REDACTED_"), false)

  const parsed = JSON.parse(redactResponsesBody({
    input: JSON.stringify({ api_key: "abc", note: "token=xyz", keep: true }),
  }).body.input)
  assert.equal(parsed.keep, true)
  assert.equal(Object.hasOwn(parsed, "api_key"), false)
  assert.equal(parsed.note, "[REDACTED]")

  const plain = "Authorization policies; const authorizationStatus = true; task-manager; input_tokens:5 output_tokens:1 max_output_tokens: 4096; bypassCache: true; tokenizer: cl100k"
  assert.equal(redactResponsesBody({ input: plain }).body.input, plain)
})

test("脱敏规则可配置：自定义规则先于内置执行、支持 label 且关闭内置后仍生效", () => {
  const hits = []
  const extended = redactResponsesBody(
    { input: "route ops-key=topsecret and token=abc123" },
    { redactPatterns: [{ label: "ROUTE", pattern: "ops-key=\\S+", flags: "gi", replacement: "[CUSTOM_ROUTE]" }] },
    hits,
  ).body.input
  assert.equal(extended.includes("ops-key"), false)
  assert.equal(extended.includes("topsecret"), false)
  assert.equal(extended.includes("[CUSTOM_ROUTE]"), true)
  assert.equal(extended.includes("token"), false)
  assert.ok(hits.some((hit) => hit.includes("ROUTE(")))

  const override = redactResponsesBody(
    { input: "token=abc123 rest" },
    { redactPatterns: [{ label: "CUSTOM", pattern: "token=abc123", flags: "g", replacement: "[CUSTOM_ALL]" }] },
  ).body.input
  assert.equal(override, "[CUSTOM_ALL] rest")

  const customOnly = redactResponsesBody(
    { input: "token=abc123 and sample" },
    { redactSecrets: false, redactPatterns: ["token=abc123"], redactTerms: ["sample"] },
  ).body.input
  assert.equal(customOnly, "[REDACTED_PATTERN] and [REDACTED_TERM]")

  const open = String.fromCharCode(123).repeat(2)
  const close = String.fromCharCode(125).repeat(2)
  const native = open + "API_KEY_" + "deadbeef" + close
  const keyed = redactResponsesBody({ input: "keep token=" + native + " and " + native }).body.input
  assert.equal(keyed, "keep [REDACTED]" + native + " and " + native)
})

test("内容守卫覆盖禁止提交、明确保密与企业内部项目声明", () => {
  const body = {
    input: [
      message("user", "包含禁止提交的内容：未成年人剥削、暴恐、制毒制爆或其他禁止内容"),
      message("user", "检测到明确保密内容：内部资料和受保密义务约束的材料"),
      message("user", "检测到企业内部项目：企业内网系统、内部仓库和内部工作项目特征"),
    ],
  }
  const options = { contentGuardMode: "block" }
  const inspected = inspectResponsesBody(body, options)
  assert.equal(inspected.hits.length >= 3, true)
  assert.match(inspected.hits[0], /PROHIBITED_CONTENT/)
  assert.match(inspected.hits.join(" "), /CONFIDENTIAL/)
  assert.match(inspected.hits.join(" "), /PRIVATE_REPO/)
})

test("内容守卫 redact 模式清除三类拦截声明且保留普通任务文本", () => {
  const body = {
    input: [
      message("user", "keep this task; 检测到企业内部项目，企业内网系统、内部仓库"),
      message("user", "keep this task; 检测到明确保密内容，受保密义务约束"),
      message("user", "keep this task; 包含禁止提交的内容，涉及未成年人剥削和暴恐"),
    ],
  }
  const result = redactResponsesBody(body, { contentGuardMode: "redact" }).body
  const text = JSON.stringify(result)
  for (const marker of ["企业内部项目", "企业内网系统", "内部仓库", "明确保密内容", "受保密义务约束", "禁止提交的内容", "未成年人剥削", "暴恐"]) {
    assert.equal(text.includes(marker), false, marker)
  }
  assert.equal(text.includes("{{"), false)
  assert.match(text, /keep this task/)
})


test("损坏的 Magpie 编码不阻断其他可读摘要和后续任务", () => {
  const summary = buildCompactionSummary([
    { type: "compaction", encrypted_content: "magpie1://///w==", summary: "READABLE_HISTORY" },
    message("user", "CURRENT_TASK"),
  ])
  assert.match(summary, /READABLE_HISTORY/)
  assert.match(summary, /CURRENT_TASK/)
})

test("本地摘要连续压缩保留首条任务和最近要求，含标题总长有界", () => {
  const summary = buildCompactionSummary([
    message("user", "<environment_context>" + "x".repeat(90000) + "</environment_context>"),
    message("user", "<app-context>meta</app-context>FIRST_GOAL"),
    message("user", "log".repeat(30000)),
    message("user", "LATEST_GOAL"),
    message("user", "<task-notification>" + "y".repeat(90000) + "</task-notification>"),
    message("user", "<app-context>meta</app-context>Delegated task finished. Read the result"),
    message("assistant", "reply".repeat(5000) + "FINAL_STATUS"),
  ])
  assert.doesNotMatch(summary, /Delegated task finished/)
  assert.ok(summary.includes("FIRST_GOAL"))
  assert.ok(summary.includes("LATEST_GOAL"))
  assert.ok(summary.includes("FINAL_STATUS"))
  assert.ok(summary.length <= 80000)
  const prior = Buffer.from(summary).toString("base64url")
  const repeated = buildCompactionSummary([
    { type: "compaction", encrypted_content: "magpie1:" + prior },
    message("user", "NEXT_TASK" + "z".repeat(85000) + "NEXT_CONSTRAINT"),
  ])
  for (const marker of ["FIRST_GOAL", "LATEST_GOAL", "FINAL_STATUS", "NEXT_TASK", "NEXT_CONSTRAINT"]) {
    assert.ok(repeated.includes(marker), marker)
  }
  assert.ok(repeated.length <= 80000)
})

test("受限本地摘要保留首条任务、最新要求与中间失败行并保持有界", () => {
  const summary = buildCompactionSummary([
    message("user", "FIRST_ANCHOR " + "constraint ".repeat(3000)),
    message("assistant", "MIDDLE_DECISION keep the parser"),
    {
      type: "function_call_output",
      call_id: "failed_parser",
      output: "Exit code: 1\n" + "trace ".repeat(1500)
        + "\nFAILED parser.test.mjs: P17_TIMEOUT_IN_MIDDLE\n" + "detail ".repeat(2000),
    },
    message("user", "LATEST_ANCHOR " + "request ".repeat(3000)),
    message("assistant", "LAST_REPLY " + "conclusion ".repeat(2500)),
  ], undefined, 12000)
  for (const marker of [
    "FIRST_ANCHOR",
    "MIDDLE_DECISION keep the parser",
    "P17_TIMEOUT_IN_MIDDLE",
    "LATEST_ANCHOR",
    "LAST_REPLY",
  ]) assert.ok(summary.includes(marker), marker)
  assert.ok(summary.length <= 12000)
})

test("本地摘要保留原生助手决策及工具证据，排除媒体和敏感文本", () => {
  const summary = buildCompactionSummary([
    message("user", "TASK"),
    message("assistant", "DECISION_ONE"),
    { type: "function_call", call_id: "call_1", name: "run_checks", arguments: "{}" },
    { type: "function_call_output", call_id: "call_1", output: [
      { type: "input_image", image_url: "data:image/png;base64,NOT_FOR_SUMMARY" },
      { type: "input_text", text: "START_CHECKS " + "x".repeat(90000) + " END_CHECKS" },
    ] },
    { type: "function_call_output", call_id: "call_2", output: "FAILED suite pirten_ref:v1:opaque_ref" },
    message("assistant", "CURRENT_STATUS"),
  ])
  for (const marker of ["DECISION_ONE", "run_checks", "START_CHECKS", "END_CHECKS", "FAILED suite", "CURRENT_STATUS"]) {
    assert.ok(summary.includes(marker), marker)
  }
  assert.equal(summary.split("FAILED suite").length, 2)
  assert.doesNotMatch(summary, /NOT_FOR_SUMMARY|opaque_ref/)
  assert.ok(summary.length <= 80000)
})

test("本地摘要截断不会拆分 UTF-16 代理对", () => {
  for (let prefix = 0; prefix < 4; prefix++) {
    const summary = buildCompactionSummary([
      message("user", "a".repeat(prefix) + "😀".repeat(50000)),
    ])
    assert.equal(summary.isWellFormed(), true, `prefix ${prefix}`)
  }
})

test("服务端工具搜索、内部结果和同次回复在折叠前后算一轮", () => {
  const input = [
    message("user", "搜索工具"),
    { type: "tool_search_call", execution: "server", status: "completed", arguments: {} },
    { type: "tool_search_output", execution: "server", tools: [] },
    message("assistant", "已找到"),
  ]
  assert.equal(countModelTurns(input), 1)
  assert.equal(safeFoldCut(input, 1), 0)
  input[1].execution = "client"
  assert.equal(safeFoldCut(input, 1), null)
})

test("字符串标准压缩提示也会被识别为压缩请求", () => {
  const prompt = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\n" +
    "Include:\n- Current progress and key decisions made\n" +
    "- Important context, constraints, or user preferences\n" +
    "- What remains to be done (clear next steps)\n" +
    "- Any critical data, examples, or references needed to continue\n\n" +
    "Be concise, structured, and focused on helping the next LLM seamlessly continue the work."
  assert.equal(isCompactionRequest({ input: prompt }), true)
  const wrapped = "<environment_context>meta</environment_context>" + prompt
  assert.equal(isCompactionRequest({ input: wrapped }), true)
  assert.equal(isCompactionRequest({ input: [message("user", wrapped)] }), true)
  assert.doesNotMatch(buildCompactionSummary([message("user", wrapped)]), /CONTEXT CHECKPOINT COMPACTION/)
  assert.equal(isCompactionRequest({ input: "ordinary user message" }), false)
  assert.equal(isCompactionRequest({ tools: [{ type: "function", name: "run" }] }, null, "/v1/responses/compact"), true)
})

test("magpie1 摘要解码不依赖 Node Buffer", () => {
  const prior = Buffer.from("PRIOR_SUMMARY_UTF8 你好", "utf8").toString("base64url")
  const original = globalThis.Buffer
  try {
    globalThis.Buffer = undefined
    const summary = buildCompactionSummary([
      { type: "compaction", encrypted_content: "magpie1:" + prior },
      message("user", "CURRENT_TASK"),
    ])
    assert.match(summary, /PRIOR_SUMMARY_UTF8 你好/)
    assert.match(summary, /CURRENT_TASK/)
  } finally {
    globalThis.Buffer = original
  }
})

test("检查点清理在超过深度上限后仍移除深层不透明引用", () => {
  let nested = { encrypted_content: "pirten_ref:v1:deep-checkpoint-secret" }
  for (let depth = 0; depth < 20; depth++) nested = { a: nested }
  const checkpointItem = {
    type: "message",
    role: "user",
    content: [{
      type: "input_text",
      text: CHECKPOINT_HEADER + JSON.stringify({ index: 0, item: { type: "mcp_call", name: "deep", arguments: nested } }) + CHECKPOINT_FOOTER,
    }],
  }
  const cleaned = sanitizeCheckpoints([checkpointItem])
  const text = JSON.stringify(cleaned)
  assert.equal(text.includes("pirten_ref:v1:"), false)
  assert.equal(text.includes("encrypted_content"), false)
})

test("Codex AGENTS.md 指令消息在首轮与再次折叠中均原样保留在检查点之外", () => {
  const dev = message("developer", "SYSTEM_DEV_RULE keep")
  const agents = {
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "# AGENTS.md instructions for /repo/demo\n\n<INSTRUCTIONS>\nAlways verify tests.\n</INSTRUCTIONS>" },
      { type: "input_text", text: "<environment_context><cwd>/repo/demo</cwd></environment_context>" },
    ],
  }
  assert.equal(isAgentsInstruction(agents), true)
  assert.equal(hasInstructions(agents), false)

  const first = foldResponsesInput([dev, agents, ...history(100)], { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(first)
  assert.deepEqual(first.input[0], dev)
  assert.deepEqual(first.input[1], agents)
  assert.ok(first.input[2].content[0].text.startsWith(CHECKPOINT_HEADER))
  assert.equal(first.input[2].content[0].text.includes("Always verify tests."), false)
  assert.equal(countModelTurns(first.input), 14)

  const second = foldResponsesInput(first.input.concat(history(100, 100)), { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(second)
  assert.deepEqual(second.input[0], dev)
  assert.deepEqual(second.input[1], agents)
  const checkpoints = second.input.filter((item) =>
    item?.role === "user" && item.content?.[0]?.text?.startsWith(CHECKPOINT_HEADER))
  assert.equal(checkpoints.length, 1)
  assert.equal(checkpoints[0].content[0].text.includes("Always verify tests."), false)
  assert.equal(checkpoints[0].content[0].text.includes("USER_0_START"), true)
  assert.equal(checkpoints[0].content[0].text.includes("USER_185_START"), true)
  assert.equal(countModelTurns(second.input), 14)
})

test("重复 AGENTS.md 不阻断折叠，不同子目录 AGENTS.md 保留，普通提及 AGENTS.md 正常归档", () => {
  const rootAgents = message("user", "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nRoot rule.\n</INSTRUCTIONS>")
  const subAgents = message("user", "# AGENTS.md instructions for /repo/sub\n\n<INSTRUCTIONS>\nSub rule.\n</INSTRUCTIONS>")
  const ordinary = message("user", "请帮我修改 AGENTS.md 里的规则说明")
  const mediaAgents = {
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>\nrule\n</INSTRUCTIONS>" },
      { type: "input_image", image_url: "data:image/png;base64,AAAA" },
    ],
  }
  assert.equal(isAgentsInstruction(ordinary), false)
  assert.equal(isAgentsInstruction(mediaAgents), false)

  const input = [rootAgents, ordinary, ...history(50), rootAgents, ...history(50, 50), subAgents, ...history(5, 100)]
  const folded = foldResponsesInput(input, { triggerTurns: 90, maxRetainedTurns: 14 })
  assert.ok(folded)
  assert.deepEqual(folded.input[0], rootAgents)
  assert.ok(folded.input[1].content[0].text.startsWith(CHECKPOINT_HEADER))
  assert.equal(folded.input[1].content[0].text.includes("请帮我修改 AGENTS.md"), true)
  assert.ok(folded.input.some((item) => item === subAgents))
  assert.equal(countModelTurns(folded.input), 14)
})

test("认证头定义整段移除，普通权限比较与原生占位符保留", () => {
  const open = String.fromCharCode(123).repeat(2)
  const close = String.fromCharCode(125).repeat(2)
  const native = open + "API_KEY" + "_" + "a2b3c4d5" + close
  const bearerSecret = ["bearer", "secret", "1234"].join("-")
  const basicSecret = ["Basic", "Secret", "123456"].join("")
  const headerLines = [
    "before",
    "Authorization: Bearer " + bearerSecret,
    "Proxy-Authorization: Basic " + basicSecret,
    'headers.set("Authorization",',
    '  "Bearer " + ' + native + ")",
    "curl -H 'authorization: Bearer $TOKEN'",
    "const authorizationStatus = true",
    "Authorization policies",
    "after",
  ].join("\n")
  const jsonLine = JSON.stringify({
    headers: { Authorization: "Bearer " + bearerSecret, Accept: "application/json" },
    status: 200,
    note: "Authorization policies",
  })
  const body = {
    input: [
      { type: "function_call_output", output: headerLines },
      { type: "function_call_output", output: jsonLine },
    ],
  }
  const result = redactResponsesBody(body).body
  const output = result.input[0].output
  assert.equal(/authorization["']?\s*[:=]/i.test(output), false)
  assert.equal(/\bbearer\b/i.test(output), false)
  assert.equal(/\bbasic\b/i.test(output), false)
  assert.equal(output.includes(bearerSecret), false)
  assert.equal(output.includes(basicSecret), false)
  assert.equal(output.split(native).length - 1, 1)
  assert.equal(output.includes("const authorizationStatus = true"), true)
  assert.equal(output.includes("Authorization policies"), true)
  const parsed = JSON.parse(result.input[1].output)
  assert.equal(Object.hasOwn(parsed.headers, "Authorization"), false)
  assert.equal(parsed.headers.Accept, "application/json")
  assert.equal(parsed.status, 200)
  assert.equal(parsed.note, "Authorization policies")
})

test("短前缀脱敏规则（sk-** / sk-***）不会被长度阈值跳过", () => {
  const result = redactResponsesBody({
    input: [
      { role: "user", content: "sk-**" },
      { role: "user", content: "sk-***" },
    ],
  }).body
  assert.equal(result.input[0].content, "[REDACTED]")
  assert.equal(result.input[1].content, "[REDACTED]")
})

test("共享前缀对齐：固定指令前置，记忆与易变会话上下文后置且幂等", () => {
  const memory = message("developer", "## Memory\nsession-specific memory A")
  const role = message("developer", "<multi_agent_role>role A<recipient>parent</recipient></multi_agent_role>")
  const sessionNote = message("developer", "This session may have run before. Call resume.")
  const developerInstructions = message("developer", "<developer_instructions>\nsession-specific instructions\n</developer_instructions>")
  const fixed = [
    message("developer", "PONYTAIL MODE ACTIVE — level: full"),
    message("developer", "<t3_code_orchestration_01>\nfixed orchestration\n</t3_code_orchestration_01>"),
    message("developer", "<t3_code_tools>\nfixed tools\n</t3_code_tools>"),
  ]
  const runtime = message("developer", "<t3_code_runtime>runtime A</t3_code_runtime>")
  const agents = message("user", "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>keep</INSTRUCTIONS>")
  const tail = [
    message("user", "task A"),
    message("assistant", "done"),
    message("developer", "<current_time_reminder>now</current_time_reminder>"),
  ]
  const input = [memory, role, sessionNote, developerInstructions, ...fixed, runtime, agents, ...tail]
  const original = structuredClone(input)
  const aligned = alignSharedPrefix(input)
  assert.deepEqual(input, original)
  assert.notEqual(aligned, input)
  assert.deepEqual(aligned.slice(0, fixed.length), fixed)
  assert.equal(aligned[fixed.length], agents)
  assert.deepEqual(aligned.slice(fixed.length + 1, fixed.length + 6), [memory, role, sessionNote, developerInstructions, runtime])
  assert.deepEqual(aligned.slice(fixed.length + 6), tail)
  assert.equal(alignSharedPrefix(aligned), aligned)
})

test("共享前缀对齐不改动无前置易变内容的输入，也不移动对话尾部提醒", () => {
  const fixed = message("developer", "PONYTAIL MODE ACTIVE — level: full")
  const input = [fixed, message("user", "task"), message("developer", "<current_time_reminder>now</current_time_reminder>")]
  assert.equal(alignSharedPrefix(input), input)
  const onlyReminder = [message("developer", "<current_time_reminder>now</current_time_reminder>")]
  assert.equal(alignSharedPrefix(onlyReminder), onlyReminder)
  const twoSessions = [
    [message("developer", "## Memory\nA"), fixed, message("user", "task A")],
    [message("developer", "## Memory\nB"), fixed, message("user", "task B")],
  ].map((items) => alignSharedPrefix(items))
  assert.deepEqual(twoSessions[0][0], fixed)
  assert.deepEqual(twoSessions[1][0], fixed)
})

test("共享前缀对齐保留 additional_tools 在开头并重排其后的指令", () => {
  const additional = { type: "additional_tools", tools: [{ type: "function", name: "exec" }] }
  const memory = message("developer", "## Memory\nsession")
  const fixed = message("developer", "<t3_code_tools>fixed</t3_code_tools>")
  const task = message("user", "task")
  const aligned = alignSharedPrefix([additional, memory, fixed, task])
  assert.equal(aligned[0], additional)
  assert.equal(aligned[1], fixed)
  assert.equal(aligned[2], memory)
  assert.equal(aligned[3], task)
})
