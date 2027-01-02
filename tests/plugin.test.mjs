import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { MagpiePirtenLongRunPlugin } from "../index.mjs"
import { estimateTokens } from "../src/budget.mjs"
import { compareOutboundPrefix, fingerprintOutboundPrefix } from "../src/cache-metrics.mjs"
import { CHECKPOINT_FOOTER, CHECKPOINT_HEADER, countModelTurns, countRealUserTurns } from "../src/continuation.mjs"
import { sessionHash } from "../src/continuity.mjs"

const BASE = "https://free.pirten.com/v1"
const MODEL = "gpt-6.3-astra"
const CALL_LIMIT = "Pirten: GPT 本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。"
const TURN_LIMIT = "Pirten: GPT 当前会话已达 100 轮上限，请新开会话继续"
const CONTEXT_LIMIT = "Pirten: GPT 当前会话上下文已接近 250K 上限，请直接新开一个会话继续"
const SENSITIVE_BLOCK = "Magpie Pirten 长程 LongRun: 检测到请求包含疑似真实密钥/私钥/凭据，已拦截未转发，请移除或脱敏后重试或新开会话"
const SENSITIVE_SESSION_BLOCK = "Magpie Pirten 长程 LongRun: 本会话已检测到疑似密钥或登录凭据，后续请求已自动中止；请清理后新开会话继续（账号未受影响）"
const RESTRICTED_CONTENT_BLOCK = "Magpie Pirten 长程 LongRun: 本会话已检测到企业内部项目或版权限制内容，会话已中止。若判为未通过，可能影响通过率和并发档位。请清理后在独立个人项目中新开会话继续。"
const COMPACT_PROMPT = "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\n" +
  "Include:\n- Current progress and key decisions made\n" +
  "- Important context, constraints, or user preferences\n" +
  "- What remains to be done (clear next steps)\n" +
  "- Any critical data, examples, or references needed to continue\n\n" +
  "Be concise, structured, and focused on helping the next LLM seamlessly continue the work."

const event = (type, payload = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`

function jsonError(message, status = 400) {
  return Response.json({ error: { type: "invalid_request_error", message } }, { status })
}

function parseBody(init) {
  return typeof init.body === "string" ? JSON.parse(init.body) : JSON.parse(new TextDecoder().decode(init.body))
}

function conversation(turns, build = (index) => [
  { role: "user", content: `question ${index}` },
  { role: "assistant", content: `answer ${index}` },
]) {
  const input = []
  for (let index = 0; index < turns; index++) input.push(...build(index))
  return input
}

function heavyHistory(turns = 20, chars = 9000) {
  const input = [{ role: "user", content: "RULE keep src/project-alpha and all constraints" }]
  for (let index = 0; index < turns; index++) {
    input.push(
      { type: "function_call", call_id: `c_${index}`, name: "read_file", arguments: `{"path":"f${index}"}` },
      { type: "function_call_output", call_id: `c_${index}`, output: `OUT-${index}:` + "x".repeat(chars) },
    )
  }
  input.push({ role: "user", content: "LATEST continue" })
  return input
}

function assertToolPairs(input) {
  const pending = new Set()
  for (const item of input) {
    if (["function_call", "custom_tool_call", "local_shell_call"].includes(item.type)) pending.add(item.call_id)
    if (["function_call_output", "custom_tool_call_output", "local_shell_call_output"].includes(item.type)) {
      assert.equal(pending.has(item.call_id), true)
      pending.delete(item.call_id)
    }
  }
  assert.equal(pending.size, 0)
}

async function withPlugin(run, options = {}, initialKey = "sk-pirten-test-secret") {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-plugin-"))
  const originalFetch = globalThis.fetch
  try {
    const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir, ...options })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: initialKey }))
    await run({ dir, loader, plugin })
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
}

const codingTools = [{ type: "function", name: "exec_command", parameters: { type: "object" } }]

function send(loader, input, headers = {}, extra = {}) {
  return loader.fetch(BASE + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "session-root", ...headers },
    body: JSON.stringify({ model: MODEL, stream: true, input, instructions: "Work as a coding assistant.", tools: codingTools, ...extra }),
  })
}

test("OpenCode 使用 Neon 分组新密钥传输 Gemini 工具调用、签名和原始 SSE", async () => {
  await withPlugin(async ({ plugin, loader: gpt }) => {
    const { metadata } = await plugin.auth.methods[1].authorize()
    const auth = { type: "api", key: "old-key", metadata }
    const loader = await plugin.auth.loader(async () => auth)
    const [model] = Object.values(await plugin.provider.models({}, { auth }))
    const url = loader.baseURL + "/models/" + model.api.id + ":streamGenerateContent?alt=sse"
    const tool = { name: "read_file", args: { path: "main.js" } }
    const body = {
      systemInstruction: { parts: [{ text: "Work as a coding assistant." }] },
      contents: [
        { role: "user", parts: [{ text: "Check main.js" }] },
        { role: "model", parts: [{ functionCall: tool, thoughtSignature: "signed-part" }] },
        { role: "user", parts: [{ functionResponse: { name: tool.name, response: { password: "private-value" } } }] },
      ],
      tools: [{ functionDeclarations: [{ name: tool.name }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
    }
    const seen = []
    const stream = new Response('data: {"candidates":[]}\n\n', { headers: { "content-type": "text/event-stream" } })
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init.headers), body: parseBody(init) })
      return stream
    }
    auth.key = "current-neon-key"
    const response = await loader.fetch(new Request(url + "&key=old", {
      method: "POST",
      headers: {
        "x-magpie-caller-agent": "opencode", "x-magpie-session": "session-a", "user-agent": "magpie/1",
        "x-goog-api-key": "old", "x-api-key": "old", authorization: "old", cookie: "private",
      },
      body: JSON.stringify(body),
    }))
    assert.equal(response.status, 200)
    assert.equal(response, stream)
    assert.equal(response.bodyUsed, false)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, "https://free.pirten.com/v1beta/models/gemini-4-neon-high:streamGenerateContent?alt=sse")
    const { headers, body: sent } = seen[0]
    assert.match(headers.get("user-agent"), /^opencode[/]/i)
    assert.equal(headers.get("x-goog-api-key"), auth.key)
    for (const key of ["authorization", "x-api-key", "cookie", "x-magpie-session", "x-magpie-caller-agent"]) {
      assert.equal(headers.has(key), false)
    }
    assert.equal(JSON.stringify(sent).includes("private-value"), false)
    assert.deepEqual(sent.contents[1], body.contents[1])
    assert.deepEqual(sent.tools, body.tools)
    assert.deepEqual(sent.generationConfig, body.generationConfig)
    assert.equal(sent.input, undefined)
    globalThis.fetch = async () => Response.json({ status: "completed", output: [] })
    assert.equal((await send(gpt, "continue")).status, 200)
  })
})

test("Neon 拒绝跨分组、跨源、错误客户端和错误模型，密钥不会出站", async () => {
  await withPlugin(async ({ plugin, loader: gpt }) => {
    const { metadata } = await plugin.auth.methods[1].authorize()
    let auth = { type: "api", key: "test-neon", metadata }
    const neon = await plugin.auth.loader(async () => auth)
    const url = neon.baseURL + "/models/gemini-4-neon-high:generateContent"
    const init = { method: "POST", headers: { "user-agent": "opencode/2.6.7" }, body: '{"contents":[{"parts":[{"text":"code"}]}]}' }
    let calls = 0
    globalThis.fetch = async () => { calls++; return Response.json({}) }
    assert.equal((await gpt.fetch(url, init)).status, 404)
    assert.equal((await gpt.fetch(url.replace("v1beta", "v1"), init)).status, 404)
    assert.equal((await send(gpt, "continue", {}, { model: "gemini-4-neon-high" })).status, 404)
    assert.equal((await neon.fetch(BASE + "/responses", init)).status, 404)
    assert.equal((await neon.fetch(url.replace("free.pirten.com", "other.example"), init)).status, 400)
    assert.equal((await neon.fetch(url.replace("gemini-4-neon-high", "other"), init)).status, 404)
    const wrongClient = { ...init.headers, "x-magpie-caller-agent": "codex" }
    assert.equal((await neon.fetch(url, { ...init, headers: wrongClient })).status, 403)
    assert.equal((await neon.fetch(url, { ...init, body: "bad-json" })).status, 400)
    auth = { type: "api", key: "gpt-key" }
    assert.equal((await neon.fetch(url, init)).status, 403)
    const current = await plugin.auth.loader(async () => auth)
    auth = { type: "api", key: "neon-key", metadata }
    assert.equal((await send(current, "continue")).status, 403)
    assert.equal(calls, 0)
    auth = { type: "api", key: "gpt-key" }
    globalThis.fetch = async () => {
      calls++
      auth = { type: "api", key: "neon-key", metadata }
      return jsonError(CALL_LIMIT)
    }
    const retry = await send(current, [{ role: "user", content: "retry" }])
    assert.equal(retry.status, 403)
    assert.equal(retry.headers.has("x-magpie-sign-in"), false)
    assert.equal(calls, 1)
  }, { strictAccountBinding: false })
})

test("Neon 普通生成沿用 OpenCode 会话别名，严格绑定阻止跨 key 续发", async () => {
  await withPlugin(async ({ plugin }) => {
    const { metadata } = await plugin.auth.methods[1].authorize()
    const login = key => plugin.auth.loader(async () => ({ type: "api", key, metadata }))
    const first = await login("neon-first")
    const second = await login("neon-second")
    const url = first.baseURL + "/models/gemini-4-neon-high:generateContent"
    const init = {
      method: "POST",
      headers: { "user-agent": "opencode/stable/2.6.7/opencode", "x-magpie-session": "original" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [
        { text: "code" }, { inlineData: { data: "private-image" } }, { fileData: { fileUri: "private-url" } },
      ] }] }),
    }
    const calls = []
    globalThis.fetch = async (_url, init) => {
      calls.push(init)
      return Response.json({ candidates: [] })
    }
    assert.equal((await first.fetch(url, init)).status, 200)
    assert.equal((await first.fetch(url, init)).status, 200)
    assert.equal((await second.fetch(url, init)).status, 400)
    assert.equal(calls.length, 2)
    const session = calls[0].headers.get("x-opencode-session")
    assert.ok(session && session !== "original")
    assert.equal(calls[1].headers.get("x-opencode-session"), session)
    assert.equal(calls[0].headers.get("user-agent"), init.headers["user-agent"])
    assert.doesNotMatch(calls[0].body, /inlineData|fileData|private-|prompt_cache_key/)
    assert.equal(parseBody(calls[0]).contents[0].parts[0].text, "code")
    assert.equal((await first.fetch(url, init)).status, 200)
    assert.notEqual(calls[2].headers.get("x-opencode-session"), session)
    assert.equal(calls[2].body, calls[0].body)
  }, { autoDiscoverAccountProfiles: false, geminiMaxRequests: 2 })
})

test("Gemini 独立计算轮数、请求和预算，在原生边界交接并跨重启复用", async () => {
  const user = text => ({ role: "user", parts: [{ text }] })
  const answer = text => ({ role: "model", parts: [{ text }] })
  const task = user("检查模型目录")
  const signed = { role: "model", parts: ["a", "b"].map(id => ({
    functionCall: { name: "read", id, args: { id } }, thoughtSignature: "signature-" + id,
  })) }
  const results = { role: "user", parts: ["b", "a"].map(id => ({
    functionResponse: { name: "read", id, response: { output: id } },
  })) }
  const events = []
  const options = { geminiMaxTurns: 4, geminiTriggerTurns: 3, geminiMaxRequests: 6,
    geminiHandoffAfterRequests: 5, geminiMaxInputTokens: 4000, handoffLog: event => events.push(event) }
  await withPlugin(async ({ plugin, dir, loader: gpt }) => {
    const { metadata } = await plugin.auth.methods[1].authorize()
    const login = instance => instance.auth.loader(async () => ({ type: "api", key: "neon-local", metadata }))
    let neon = await login(plugin)
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push({ alias: init.headers.get("x-session-id"), body: parseBody(init) })
      return Response.json({ candidates: [] })
    }
    async function generate(session, contents, method = "generateContent") {
      const response = await neon.fetch(neon.baseURL + "/models/gemini-4-neon-high:" + method, {
        method: "POST", headers: { "x-magpie-caller-agent": "gemini", "x-magpie-session": session },
        body: JSON.stringify({ contents, systemInstruction: { parts: [{ text: "保留项目规则" }] } }),
      })
      assert.equal(response.status, 200, await response.text())
      return sent.at(-1)
    }
    const first = await generate("tool", [task])
    const previous = [task, answer("已检查"), user("再检查"), answer("已验证"), user("读取文件")]
    const input = [...previous, signed, results]
    const count = await generate("tool", input, "countTokens")
    assert.equal(count.alias, null)
    assert.deepEqual(count.body.contents, input)
    const partial = await generate("tool", [...previous, signed, { role: "user", parts: results.parts.slice(0, 1) }])
    assert.equal(partial.alias, first.alias)
    const next = await generate("tool", input, "streamGenerateContent")
    assert.notEqual(next.alias, first.alias)
    assert.deepEqual(next.body.contents.slice(1), [signed, results])
    assert.match(next.body.contents[0].parts[0].text, /检查模型目录/)
    assert.deepEqual(next.body.systemInstruction, first.body.systemInstruction)
    neon = await login(await MagpiePirtenLongRunPlugin({}, { stateDir: dir, ...options }))
    const replay = await generate("tool", [...previous, { parts: signed.parts, role: "model" }, results,
      answer("读取完成"), user("继续验证")])
    assert.equal(replay.alias, next.alias)
    assert.deepEqual(replay.body.contents.slice(0, 3), next.body.contents)
    const short = await generate("user", [task])
    const history = [task, ...Array(3).fill(answer("进展"))]
    assert.equal((await generate("user", [...history, user("追问")])).alias, short.alias)
    const hard = await generate("user", [...history, answer("完成"), user("下一步")])
    assert.notEqual(hard.alias, short.alias)
    assert.match(JSON.stringify(hard.body.contents), /完成.*下一步/)
    const requests = await generate("calls", [task])
    for (let i = 1; i < 6; i++) assert.equal((await generate("calls", [task])).alias, requests.alias)
    assert.notEqual((await generate("calls", [task, answer("完成"), user("继续")])).alias, requests.alias)
    const budget = await generate("tokens", [task])
    const large = [task, answer("x".repeat(15000)), user("下一步")]
    const compact = await generate("tokens", large)
    assert.notEqual(compact.alias, budget.alias)
    assert.ok(estimateTokens(compact.body) <= options.geminiMaxInputTokens)
    assert.deepEqual((await generate("tokens", large)).body, compact.body)
    const retry = [task, answer("完成"), user("复核"), ...Array(15).fill(answer("检查")), user("继续")]
    const limited = await generate("retry", [task])
    const fresh = await generate("retry", retry)
    assert.notEqual(fresh.alias, limited.alias)
    for (let i = 1; i < 6; i++) assert.equal((await generate("retry", retry)).alias, fresh.alias)
    const restarted = await generate("retry", retry)
    assert.notEqual(restarted.alias, fresh.alias)
    assert.deepEqual(restarted.body, fresh.body)
    assert.deepEqual(events.filter(e => e.action === "handoff").map(e => e.reason),
      ["turn_limit", "turn_limit", "request_limit", "input_budget", "turn_limit", "request_limit"])
    const shortened = [user("摘要：已核对目录。请继续验证配置。")]
    const reset = await generate("tool", shortened)
    assert.notEqual(reset.alias, next.alias)
    assert.deepEqual(reset.body.contents, shortened)
    assert.equal((await generate("tool", shortened)).alias, reset.alias)
    const simultaneous = await generate("both", [task])
    const over = await generate("both", [...history.slice(0, -1), answer("字".repeat(4000)), user("继续")])
    assert.notEqual(over.alias, simultaneous.alias)
    assert.ok(estimateTokens(over.body) <= options.geminiMaxInputTokens)
    assert.doesNotMatch(await readFile(join(dir, "sessions.json"), "utf8"), /检查模型目录|signature-a/)
    const gptInput = [...conversation(5), { role: "user", content: "继续" }]
    assert.equal((await send(gpt, gptInput)).status, 200)
    assert.equal(countModelTurns(sent.at(-1).body.input), 5)
  }, options)
})

test("Gemini CLI 计数不占用会话，保留上游错误和取消信号", async () => {
  await withPlugin(async ({ plugin, dir }) => {
    const { metadata } = await plugin.auth.methods[1].authorize()
    const neon = await plugin.auth.loader(async () => ({ type: "api", key: "test-neon", metadata }))
    const url = neon.baseURL + "/models/gemini-4-neon-high:countTokens"
    const upstream = Response.json({ error: { message: "rate limited" } }, { status: 429 })
    const signal = new AbortController().signal
    let sent
    globalThis.fetch = async (_url, init) => { sent = init; return upstream }
    const contents = [{ role: "user", parts: [{ text: "code" }] }]
    const res = await neon.fetch(url, {
      method: "POST", signal,
      headers: { "x-magpie-caller-agent": "gemini", "x-magpie-session": "original" },
      body: JSON.stringify({ generateContentRequest: { model: "models/gemini-4-neon-high", contents } }),
    })
    assert.equal(res.status, 429)
    assert.equal(res, upstream)
    assert.equal(res.bodyUsed, false)
    assert.match(sent.headers.get("user-agent"), /^GeminiCLI[/]/)
    assert.equal(sent.signal, signal)
    assert.equal(sent.redirect, "manual")
    await assert.rejects(readFile(join(dir, "sessions.json")), { code: "ENOENT" })
  })
})

test("请求发往正确 Responses 地址、使用最新 key 与 Codex UA，并清理 Magpie 内部头", async () => {
  await withPlugin(async ({ dir, loader }) => {
    const seen = []
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init.headers), body: parseBody(init) })
      return Response.json({ status: "completed", output: [] })
    }
    const root = "01a2b104-64ad-79f0-9f27-90d5a5fb1ec4"
    const installation = "90c12379-d93f-4173-8000-111111111111"
    const response = await send(loader, [{ role: "user", content: "hello" }], {
      "x-magpie-session": root,
      "session-id": root,
      "thread-id": root,
      "x-client-request-id": root,
      "x-codex-window-id": `${root}:0`,
      "x-codex-turn-state": "old-state",
      "x-magpie-work-dir": "/tmp/work",
      "user-agent": "codex_cli_rs/0.200.1 (Windows; x64)",
    }, {
      prompt_cache_key: root,
      metadata: { session_id: root, installation_id: installation },
      client_metadata: {
        session_id: root,
        thread_id: root,
        installation_id: installation,
        "x-codex-window-id": `${root}:0`,
        "x-codex-turn-state": "old-state",
      },
    })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, BASE + "/responses")
    assert.equal(seen[0].headers.get("authorization"), "Bearer sk-pirten-test-secret")
    assert.equal(seen[0].headers.get("user-agent"), "codex_cli_rs/0.200.1 (Windows; x64)")
    assert.equal(seen[0].headers.get("accept-encoding"), "identity")
    assert.equal([...seen[0].headers.keys()].some((name) => name.startsWith("x-magpie-")), false)
    const alias = seen[0].headers.get("session-id")
    assert.match(alias, /^[0-9a-f-]{36}$/)
    assert.notEqual(alias, root)
    assert.equal(seen[0].headers.get("thread-id"), alias)
    assert.equal(seen[0].headers.get("x-client-request-id"), alias)
    assert.equal(seen[0].headers.get("x-codex-window-id"), `${alias}:0`)
    assert.equal(seen[0].headers.get("x-codex-turn-state"), null)
    assert.equal(seen[0].body.prompt_cache_key, alias)
    assert.equal(seen[0].body.metadata.session_id, alias)
    assert.equal(seen[0].body.metadata.installation_id, installation)
    assert.equal(seen[0].body.client_metadata.session_id, alias)
    assert.equal(seen[0].body.client_metadata.installation_id, installation)
    assert.equal(seen[0].body.client_metadata["x-codex-window-id"], `${alias}:0`)
    assert.equal(JSON.stringify(seen[0].body).includes(root), false)

    const state = await readFile(join(dir, "sessions.json"), "utf8")
    assert.equal(state.includes("sk-pirten-test-secret"), false)
    assert.equal(state.includes(root), false)
  })
})

test("固定注入上下文规则，保留原指令并在连续请求中保持稳定", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const headers = { "x-magpie-session": "context-budget-session" }
    const instructions = "Work as a coding assistant."
    const first = { role: "user", content: "first task" }
    const input = [
      first,
      { role: "assistant", content: "done" },
      { role: "user", content: "second task" },
    ]
    await send(loader, [first], headers, { instructions })
    await send(loader, input, headers, { instructions })
    await send(loader, input, headers, { instructions: seen[0].instructions })

    assert.equal(seen.length, 3)
    const [initial, followup] = seen.map(fingerprintOutboundPrefix)
    assert.ok(compareOutboundPrefix(initial, followup).prefixStable)
    assert.equal(seen[0].prompt_cache_key, seen[1].prompt_cache_key)
    assert.match(seen[0].instructions, /^<context_budget>\n.*总输出/)
    assert.ok(seen[0].instructions.endsWith("</context_budget>\n\n" + instructions))
    assert.equal(seen[1].instructions, seen[0].instructions)
    assert.equal(seen[2].instructions, seen[0].instructions)
  })
})

test("发往 Pirten 的提示词中和客户端模板占位符", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const prompt = "A user can also tag a plugin using `[@plugin-name](plugin://{{plugin_id}})` or an app using `[$app-name](app://{{connector_id}})`."
    const response = await send(
      loader,
      [{ role: "developer", content: prompt }, { role: "user", content: "hello" }],
      { "session-id": "template-placeholder-session" },
      { instructions: prompt },
    )
    assert.equal(response.status, 200)
    assert.equal(seen.length, 1)
    const text = JSON.stringify(seen[0])
    assert.equal(text.includes("{{plugin_id}}"), false)
    assert.equal(text.includes("{{connector_id}}"), false)
    assert.match(text, /plugin:\/\/<plugin_id>/)
    assert.match(text, /app:\/\/<connector_id>/)
  }, {}, "pirten-test-key")
})

test("每次 fetch 重新读取 getAuth，旧或非 Codex UA 被替换", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-auth-"))
  const originalFetch = globalThis.fetch
  try {
    let key = "sk-first"
    let version = 1
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ auth: new Headers(init.headers).get("authorization"), ua: new Headers(init.headers).get("user-agent") })
      return Response.json({ ok: version++ })
    }
    const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir, strictAccountBinding: false })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key }))
    await send(loader, [{ role: "user", content: "one" }], { "user-agent": "codex_cli_rs/0.170.9" })
    key = "sk-second"
    await send(loader, [{ role: "user", content: "two" }], { "user-agent": "magpie/1.2.3" })
    assert.deepEqual(seen, [
      { auth: "Bearer sk-first", ua: "codex_cli_rs/0.178.0" },
      { auth: "Bearer sk-second", ua: "codex_cli_rs/0.178.0" },
    ])
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})

test("重试前重新读取最新 API key，并剥离 Cookie/Origin/Sec 等客户端头", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-retry-auth-"))
  const originalFetch = globalThis.fetch
  try {
    let key = "sk-first"
    let calls = 0
    const seen = []
    globalThis.fetch = async (_url, init) => {
      const headers = new Headers(init.headers)
      seen.push(headers)
      calls++
      if (calls === 1) {
        key = "sk-second"
        return jsonError(CALL_LIMIT)
      }
      return Response.json({ status: "completed", output: [] })
    }
    const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir, strictAccountBinding: false })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key }))
    const response = await send(loader, [{ role: "user", content: "hi" }], {
      cookie: "session=abc",
      origin: "https://browser.example",
      referer: "https://browser.example/page",
      "sec-fetch-site": "cross-site",
      "x-forwarded-for": "203.0.113.1",
    })
    assert.equal(response.status, 200)
    assert.equal(calls, 2)
    assert.equal(seen[0].get("authorization"), "Bearer sk-first")
    assert.equal(seen[1].get("authorization"), "Bearer sk-second")
    for (const headers of seen) {
      for (const name of ["cookie", "origin", "referer", "sec-fetch-site", "x-forwarded-for"]) {
        assert.equal(headers.get(name), null, `${name} must not be forwarded`)
      }
    }
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})

test("工具密集会话按预算或轮数压缩时保留两次真实问答、最近 15 轮和工具配对", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const requests = conversation(2)
    for (const [turns, chars] of [[22, 50_000], [90, 100], [100, 40_000]]) {
      const tools = heavyHistory(turns, chars).slice(1, -1)
      const input = [...requests, { role: "user", content: "<environment_context>now</environment_context>" }, ...tools]
      await send(loader, input, { "x-magpie-session": "tools-" + turns })
      const last = sent.at(-1)
      assert.equal(countRealUserTurns(last.input), 2)
      assert.deepEqual(last.input.slice(0, 4), requests)
      assert.deepEqual(last.input.filter(item => item.type === "function_call").slice(-15), tools.filter(item => item.type === "function_call").slice(-15))
      assert.ok(estimateTokens(last.input) <= 212_500)
      assertToolPairs(last.input)
    }
  })
})

test("第二次提问落在保留尾部附近时仍保留两次问答及最近完整工具轮次", async () => {
  await withPlugin(async ({ loader }) => {
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = parseBody(init).input
      return Response.json({ status: "completed", output: [] })
    }
    for (const [count, length, split] of [[90, 200, 74], [22, 100_000, 15]]) {
      const tools = heavyHistory(count, length).slice(1, -1)
      const questions = conversation(2)
      const input = [...questions.slice(0, 2), ...tools.slice(0, split * 2), ...questions.slice(2), ...tools.slice(split * 2)]
      await send(loader, input, { "x-magpie-session": "tail-" + count })
      assert.deepEqual(sent.filter(item => typeof item.content === "string"), questions)
      assert.deepEqual(sent.filter(item => item.type === "function_call").slice(-15), tools.filter(item => item.type === "function_call").slice(-15))
      assertToolPairs(sent)
      assert.ok(estimateTokens(sent) <= 212_500)
    }
  })
})

test("压缩后仍在工具循环时先沿用原别名，下一次干净用户请求再轮换", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return Response.json({ status: "completed", output: [] })
    }
    const headers = { "x-magpie-session": "compact-tool-fallback" }
    const history = conversation(13)
    await send(loader, history, headers)
    const response = await send(loader, [...history, { type: "compaction_trigger" }], headers, { stream: false, tools: [] })
    const summary = (await response.json()).output[0].content[0].text
    const toolLoop = [
      { type: "compaction_summary", summary },
      { role: "user", content: "run follow-up" },
      { type: "function_call", call_id: "later", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "later", output: "LATER_RESULT" },
    ]
    await send(loader, toolLoop, headers)
    assert.equal(sent.length, 2)
    assert.equal(sent[1].body.prompt_cache_key, sent[0].body.prompt_cache_key)
    assert.match(JSON.stringify(sent[1].body.input), /LATER_RESULT/)
    assert.match(JSON.stringify(sent[1].body.input), /question 0/)
    assertToolPairs(sent[1].body.input)

    const clean = [...toolLoop, { role: "assistant", content: "follow-up done" }, { role: "user", content: "next clean task" }]
    await send(loader, clean, headers)
    assert.equal(sent.length, 3)
    assert.notEqual(sent[2].headers.get("session_id"), sent[0].headers.get("session_id"))
    assert.notEqual(sent[2].body.prompt_cache_key, sent[0].body.prompt_cache_key)
    assert.match(JSON.stringify(sent[2].body.input), /LATER_RESULT/)
    assert.match(JSON.stringify(sent[2].body.input), /next clean task/)
    assertToolPairs(sent[2].body.input)
  })
})

test("压缩摘要在下一次干净用户请求轮换 alias 并作为新会话首包", async () => {
  await withPlugin(async ({ dir, loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return Response.json({ status: "completed", output: [] })
    }
    const headers = { "x-magpie-session": "compact-rotate" }
    const history = [...conversation(2), ...heavyHistory(14, 50).slice(1, -1)]
    await send(loader, history, headers)
    const compact = await send(loader, [...history, { type: "compaction_trigger" }], headers, {
      stream: false,
      tools: [],
    })
    const summary = (await compact.json()).output[0].content[0].text
    const next = [{ type: "compaction_summary", summary }, { role: "user", content: "continue after compact" }]
    await send(loader, next, headers)
    assert.equal(sent.length, 2)
    assert.notEqual(sent[1].headers.get("session_id"), sent[0].headers.get("session_id"))
    assert.notEqual(sent[1].body.prompt_cache_key, sent[0].body.prompt_cache_key)
    assert.equal(countModelTurns(sent[1].body.input), 0)
    assert.equal(countRealUserTurns(sent[1].body.input), 1)
    assert.match(JSON.stringify(sent[1].body.input), /continue after compact/)

    const follow = [...next, { role: "assistant", content: "done" }, { role: "user", content: "second request" }]
    await send(loader, follow, headers)
    assert.equal(sent[2].body.prompt_cache_key, sent[1].body.prompt_cache_key)
    assert.deepEqual(sent[2].body.input.slice(0, sent[1].body.input.length), sent[1].body.input)
    const raw = await readFile(join(dir, "sessions.json"), "utf8")
    assert.doesNotMatch(raw, /continue after compact|question 0|local handoff/)
  })
})

test("压缩后的待交接状态跨重启保留并在下一次干净请求轮换 alias", async () => {
  const key = "compact-restart-account"
  await withPlugin(async ({ dir, loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return Response.json({ status: "completed", output: [] })
    }
    const headers = { "x-magpie-session": "compact-restart" }
    const history = conversation(15)
    await send(loader, history, headers)
    const compact = await send(loader, [...history, { type: "compaction_trigger" }], headers, {
      stream: false,
      tools: [],
    })
    const summary = (await compact.json()).output[0].content[0].text

    const restarted = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    const resumed = await restarted.auth.loader(async () => ({ type: "api", key }))
    const next = [{ type: "compaction_summary", summary }, { role: "user", content: "continue after restart" }]
    assert.equal((await send(resumed, next, headers)).status, 200)
    assert.equal(sent.length, 2)
    assert.notEqual(sent[1].headers.get("session_id"), sent[0].headers.get("session_id"))
    assert.equal(countModelTurns(sent[1].body.input), 0)
    assert.equal(countRealUserTurns(sent[1].body.input), 1)
    assert.match(JSON.stringify(sent[1].body.input), /continue after restart/)
  }, {}, key)
})

test("压缩重启后按旧段 2+15 判断，缺用户或助手轮数时续问留在原段，交接只带摘要与新问题", async () => {
  for (const [users, assistants, replay = 0] of [[1, 15], [2, 14], [2, 15], [1, 15, 30], [2, 14, 1], [1, 15, 31]]) {
    const events = []
    const options = { handoffLog: event => events.push(event) }
    const key = "local-compaction-test"
    await withPlugin(async ({ loader, dir }) => {
      const sent = []
      globalThis.fetch = async (_url, init) => {
        sent.push(parseBody(init))
        return Response.json({ status: "completed", output: [] })
      }
      const history = [
        ...conversation(users - 1), ...heavyHistory(assistants - users, 5).slice(0, -1),
        { role: "assistant", content: "done" },
      ]
      if (replay === 31) history.splice(1, 0, { type: "reasoning", summary: [] })
      assert.equal(countModelTurns(history), assistants)
      assert.equal(countRealUserTurns(history), users)
      await send(loader, history)
      const compact = await send(loader, [...history, { type: "compaction_trigger" }], {}, { tools: [], stream: false })
      const summary = (await compact.json()).output[0].content[0].text
      const restarted = await MagpiePirtenLongRunPlugin({}, { ...options, stateDir: dir })
      const resumed = await restarted.auth.loader(async () => ({ type: "api", key }))
      const next = [
        { type: "compaction_summary", summary },
        ...history.slice(history.length - replay),
        { role: "user", content: "continue review" },
      ]
      assert.equal((await send(resumed, next)).status, 200)
      if (users < 2 || assistants < 15) {
        assert.equal(sent[1].prompt_cache_key, sent[0].prompt_cache_key)
        const deferred = events.find(e => e.action === "handoff_deferred")
        assert.deepEqual([deferred.userTurns, deferred.assistantTurns], [users, assistants])
        next.push({ role: "assistant", content: "reviewed" }, { role: "user", content: "check results" })
        assert.equal((await send(resumed, next)).status, 200)
      }
      const last = sent.at(-1)
      assert.notEqual(last.prompt_cache_key, sent[0].prompt_cache_key)
      assert.equal(countRealUserTurns(last.input), 1)
      assert.equal(countModelTurns(last.input), 0)
      assert.match(JSON.stringify(last.input), /continue review/)
      assert.equal(events.filter(e => e.action === "handoff").length, 1)
      assert.equal((await send(resumed, next)).status, 200)
      assert.deepEqual(sent.at(-1).input, last.input)
      assert.doesNotMatch(await readFile(join(dir, "sessions.json"), "utf8"), /question 0|continue review|reviewed/)
    }, options, key)
  }
})

test("接近 100 轮时在干净用户边界主动交接并轮换 alias", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return Response.json({ status: "completed", output: [] })
    }
    const headers = { "x-magpie-session": "turn-handoff" }
    await send(loader, conversation(40), headers)
    const history = [...conversation(90), { role: "user", content: "NEXT_STAGE" }]
    await send(loader, history, headers)
    assert.equal(seen.length, 2)
    assert.notEqual(seen[1].headers.get("session_id"), seen[0].headers.get("session_id"))
    assert.notEqual(seen[1].body.prompt_cache_key, seen[0].body.prompt_cache_key)
    assert.equal(seen[1].body.input.length, 1)
    assert.equal(countModelTurns(seen[1].body.input), 0)
    assert.equal(countRealUserTurns(seen[1].body.input), 1)
    assert.match(seen[1].body.input[0].content, /NEXT_STAGE/)

    await send(loader, [...history, { role: "assistant", content: "next reply" }], headers)
    assert.equal(seen[2].body.prompt_cache_key, seen[1].body.prompt_cache_key)
    assert.deepEqual(seen[2].body.input.slice(0, seen[1].body.input.length), seen[1].body.input)
  })
})

test("首次切入 Pirten 时将 Codex 摘要前保留的旧提问和摘要一并交接，后续只追加本段工具", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const rules = { role: "developer", content: "Keep project instructions" }
    const wrapper = { role: "user", content: "Another language model started to solve this problem.\nPrior summary" }
    const history = [{ role: "user", content: "earlier goal" }, rules, { role: "user", content: "old constraint" }, wrapper]
    const tools = heavyHistory(1, 10).slice(1, -1)
    assert.equal((await send(loader, [...history, ...tools])).status, 400)
    assert.equal(sent.length, 0)
    const input = [...history, { role: "user", content: "run the checks" }]
    assert.equal((await send(loader, input)).status, 200)
    const first = sent[0].input
    assert.deepEqual(first.map(item => item.role), ["developer", "user"])
    assert.deepEqual(first[0], rules)
    assert.match(first[1].content, /earlier goal.*old constraint.*Prior summary.*run the checks/s)
    assert.equal((await send(loader, [...input, ...tools])).status, 200)
    assert.deepEqual(sent[1].input, [...first, ...tools])
    assert.equal(sent[1].prompt_cache_key, sent[0].prompt_cache_key)

    const headers = { "x-magpie-session": "summary-first" }
    const previous = [rules, wrapper, ...tools]
    assert.equal((await send(loader, previous, headers)).status, 400)
    assert.equal(sent.length, 2)
    const resumed = [...previous, input.at(-1)]
    assert.equal((await send(loader, resumed, headers)).status, 200)
    assert.deepEqual(sent[2].input.map(item => item.role), ["developer", "user"])
    assert.match(sent[2].input[1].content, /Prior summary.*OUT-0.*run the checks/s)
    const reply = { role: "assistant", content: "checks passed" }
    assert.equal((await send(loader, [...resumed, reply], headers)).status, 200)
    assert.deepEqual(sent[3].input, [...sent[2].input, reply])
  })
})

test("模型压缩摘要用于下一次干净请求的新 alias 首包", async t => {
  const previousAddr = process.env.MAGPIE_ADDR
  process.env.MAGPIE_ADDR = "127.0.0.1:3425"
  t.after(() => {
    if (previousAddr === undefined) delete process.env.MAGPIE_ADDR
    else process.env.MAGPIE_ADDR = previousAddr
  })
  const model = "opencode-go/deepseek-v4.1-flash"
  await withPlugin(async ({ loader }) => {
    const sent = []
    let summaries = 0
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      if (body.model === model) {
        summaries++
        return Response.json({ status: "completed", output_text: "MODEL_SUMMARY" })
      }
      sent.push(body)
      return Response.json({ status: "completed", output: [] })
    }
    const history = [...conversation(2), ...heavyHistory(18, 20).slice(1, -1)]
    await send(loader, history)
    const response = await send(loader, [...history, { type: "compaction_trigger" }], {}, { stream: false, tools: [] })
    const summary = (await response.json()).output[0].content[0].text
    assert.match(summary, /question 0/)
    assert.ok(summary.endsWith("## Model handoff summary\n\nMODEL_SUMMARY"))
    const next = [{ type: "compaction_summary", summary }, { role: "user", content: "verify" }]
    await send(loader, next)
    assert.notEqual(sent[1].prompt_cache_key, sent[0].prompt_cache_key)
    assert.equal(sent[1].input.length, 2)
    assert.equal(countModelTurns(sent[1].input), 0)
    assert.equal(countRealUserTurns(sent[1].input), 1)
    assert.match(JSON.stringify(sent[1].input), /MODEL_SUMMARY/)
    const final = [...next, { role: "assistant", content: "verified" }, { role: "user", content: "next stage" }]
    assert.equal((await send(loader, final)).status, 200)
    assert.equal(summaries, 1)
    assert.equal(sent[2].prompt_cache_key, sent[1].prompt_cache_key)
    assert.match(JSON.stringify(sent[2].input), /MODEL_SUMMARY.*next stage/s)
  }, { compactionMode: "model", compactionModel: model })
})

test("模型压缩保留本地关键锚点，并在再次压缩后保留最早约束", async t => {
  const previousAddr = process.env.MAGPIE_ADDR
  process.env.MAGPIE_ADDR = "127.0.0.1:3425"
  t.after(() => {
    if (previousAddr === undefined) delete process.env.MAGPIE_ADDR
    else process.env.MAGPIE_ADDR = previousAddr
  })
  const model = "opencode-go/deepseek-v4.1-flash"
  await withPlugin(async ({ loader }) => {
    let summaries = 0
    globalThis.fetch = async () => {
      summaries++
      return Response.json({ status: "completed", output_text: `MODEL_SUMMARY_${summaries}` })
    }
    const history = [
      { role: "user", content: "FIRST_CONSTRAINT only edit parser.mjs" },
      { role: "assistant", content: "DECISION_ONE keep the cache prefix stable" },
      { type: "function_call", call_id: "p17", name: "run_tests", arguments: "{\"suite\":\"parser\"}" },
      { type: "function_call_output", call_id: "p17", output: "FAILED tests/parser.test.mjs: P17_TIMEOUT" },
      { role: "user", content: "LATEST_REQUEST run parser tests only" },
      { role: "assistant", content: "LAST_REPLY parser failure reproduced" },
      { type: "compaction_trigger" },
    ]
    const first = await send(loader, history, { "x-magpie-session": "hybrid-summary" }, {
      tools: [],
      stream: false,
    })
    assert.equal(first.status, 200)
    const summary = (await first.json()).output[0].content[0].text
    for (const marker of [
      "MODEL_SUMMARY_1",
      "FIRST_CONSTRAINT only edit parser.mjs",
      "P17_TIMEOUT",
      "LATEST_REQUEST run parser tests only",
      "LAST_REPLY parser failure reproduced",
    ]) assert.ok(summary.includes(marker), marker)
    assert.ok(summary.length <= 14_000)

    const second = await send(loader, [
      { type: "compaction_summary", summary },
      { role: "user", content: "NEXT_REQUEST keep cache and run one test" },
      { role: "assistant", content: "NEXT_DECISION ready to verify" },
      { type: "compaction_trigger" },
    ], { "x-magpie-session": "hybrid-summary" }, { tools: [], stream: false })
    assert.equal(second.status, 200)
    const next = (await second.json()).output[0].content[0].text
    for (const marker of [
      "MODEL_SUMMARY_2",
      "FIRST_CONSTRAINT only edit parser.mjs",
      "NEXT_REQUEST keep cache and run one test",
      "NEXT_DECISION ready to verify",
    ]) assert.ok(next.includes(marker), marker)
    assert.ok(next.length <= 14_000)
  }, { compactionMode: "model", compactionModel: model })
})

test("模型压缩优先摘录大成功输出，保留失败诊断供模型分析及本地锚点", async t => {
  const previousAddr = process.env.MAGPIE_ADDR
  process.env.MAGPIE_ADDR = "127.0.0.1:3425"
  t.after(() => {
    if (previousAddr === undefined) delete process.env.MAGPIE_ADDR
    else process.env.MAGPIE_ADDR = previousAddr
  })
  const model = "opencode-go/deepseek-v4.1-flash"
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output_text: "MODEL_SUMMARY_AFTER_BUDGET" })
    }
    const history = [{ role: "user", content: "FIRST_GOAL keep the parser fix verifiable" }]
    for (let index = 0; index < 64; index++) {
      history.push(
        { type: "function_call", call_id: `ok_${index}`, name: "exec_command", arguments: "{\"cmd\":\"test\"}" },
        {
          type: "function_call_output",
          call_id: `ok_${index}`,
          output: `Exit code: 0\nOUT_${index}: ` + "log ".repeat(3000) + `\nEND_OK_${index}`,
        },
      )
    }
    history.push(
      { type: "function_call", call_id: "failed_parser", name: "exec_command", arguments: "{\"cmd\":\"test\"}" },
      {
        type: "function_call_output",
        call_id: "failed_parser",
        output: "Exit code: 1\nSTART_FAILURE\n"
          + "trace ".repeat(2500) + "\nFUNC_FAILURE_P17_TIMEOUT\n" + "detail ".repeat(2500)
          + "\nEND_FAILURE",
      },
      { role: "user", content: "LATEST_REQUEST inspect the parser timeout" },
      { role: "assistant", content: "LAST_REPLY waiting for summary" },
      { type: "compaction_trigger" },
    )
    const response = await send(loader, history, { "x-magpie-session": "budget-compaction" }, {
      tools: [],
      stream: false,
    })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 1)
    const summary = (await response.json()).output[0].content[0].text
    const modelInput = JSON.stringify(seen[0].input)
    assert.ok(estimateTokens(seen[0].instructions) + estimateTokens(seen[0].input) <= 212_500)
    assert.match(modelInput, /FUNC_FAILURE_P17_TIMEOUT/)
    assert.match(modelInput, /END_FAILURE/)
    assert.match(modelInput, /excerpted/)
    assert.ok(summary.includes("MODEL_SUMMARY_AFTER_BUDGET"))
    assert.ok(summary.includes("FUNC_FAILURE_P17_TIMEOUT"))
  }, { compactionMode: "model", compactionModel: model })
})

test("模型压缩保持主会话与再次压缩输入的稳定前缀和缓存键", async t => {
  const previousAddr = process.env.MAGPIE_ADDR
  process.env.MAGPIE_ADDR = "127.0.0.1:3425"
  t.after(() => {
    if (previousAddr === undefined) delete process.env.MAGPIE_ADDR
    else process.env.MAGPIE_ADDR = previousAddr
  })
  const model = "opencode-go/deepseek-v4.1-flash"
  await withPlugin(async ({ loader }) => {
    const modelRequests = []
    const upstream = []
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      if (body.model === model) {
        modelRequests.push(body)
        return Response.json({ status: "completed", output_text: `MODEL_SUMMARY_${modelRequests.length}` })
      }
      upstream.push(body)
      return Response.json({ status: "completed", output: [] })
    }
    const headers = { "x-magpie-session": "model-cache-session" }
    const history = [
      { role: "user", content: "FIRST_CACHE_TASK" },
      { type: "function_call", call_id: "cache_tool", name: "exec_command", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "cache_tool",
        output: "Exit code: 0\nBEGIN_CACHE_TOOL\n" + "log ".repeat(2000) + "\nEND_CACHE_TOOL",
      },
      ...conversation(14),
    ]
    await send(loader, history, headers)
    const compacted = await send(loader, [...history, { type: "compaction_trigger" }], headers, {
      tools: [],
      stream: false,
    })
    const summary = (await compacted.json()).output[0].content[0].text
    const resumed = [{ type: "compaction_summary", summary }, { role: "user", content: "continue with cache" }]
    await send(loader, resumed, headers)
    const reply = { role: "assistant", content: "cached reply" }
    const nextUser = { role: "user", content: "continue again" }
    await send(loader, [...resumed, reply, nextUser], headers)
    assert.equal(upstream.length, 3)
    assert.notEqual(upstream[1].prompt_cache_key, upstream[0].prompt_cache_key)
    assert.equal(upstream[2].prompt_cache_key, upstream[1].prompt_cache_key)
    assert.deepEqual(upstream[2].input.slice(0, upstream[1].input.length), upstream[1].input)
    assert.deepEqual(upstream[2].input.slice(upstream[1].input.length), [reply, nextUser])
    assert.deepEqual(upstream[2].instructions, upstream[1].instructions)
    assert.deepEqual(upstream[2].tools, upstream[1].tools)

    const more = [...history, { role: "user", content: "extra question" }, { role: "assistant", content: "extra reply" }]
    await send(loader, [...more, { type: "compaction_trigger" }], headers, { tools: [], stream: false })
    assert.equal(modelRequests.length, 2)
    const firstCheckpoint = modelRequests[0].input[0].content[0].text
    const secondCheckpoint = modelRequests[1].input[0].content[0].text
    assert.match(firstCheckpoint, /excerpted/)
    assert.ok(secondCheckpoint.startsWith(firstCheckpoint.slice(0, -CHECKPOINT_FOOTER.length) + "\n"))
    assert.equal(modelRequests[1].model, modelRequests[0].model)
    assert.equal(modelRequests[1].instructions, modelRequests[0].instructions)
    assert.deepEqual(modelRequests[1].input.at(-1), modelRequests[0].input.at(-1))
  }, { compactionMode: "model", compactionModel: model })
})

test("连续压缩时每段独立达标后再轮换 alias，只发送最新摘要和当前请求", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    let current = conversation(20)
    await send(loader, current)
    for (const turn of [20, 35]) {
      const compact = await send(loader, [...current, { type: "compaction_trigger" }], {}, { tools: [], stream: false })
      const summary = (await compact.json()).output[0].content[0].text
      const request = { role: "user", content: "question " + turn }
      const reply = { role: "assistant", content: "answer " + turn }
      current = [{ type: "compaction_summary", summary }, request]
      await send(loader, current)
      const body = sent.at(-1)
      assert.equal(body.input.length, 2)
      assert.equal(body.input[1].role, "user")
      assert.equal(body.input[1].content, request.content)
      assert.match(JSON.stringify(body.input[0]), new RegExp("question " + (turn - 1)))
      assert.equal(countModelTurns(body.input), 0)
      assert.equal(countRealUserTurns(body.input), 1)
      current.push(reply, ...conversation(14, index => [
        { role: "user", content: "question " + (turn + index + 1) },
        { role: "assistant", content: "answer " + (turn + index + 1) },
      ]))
    }
    assert.equal(sent.length, 3)
    assert.equal(new Set(sent.map(body => body.prompt_cache_key)).size, 3)
  })
})

test("100 次调用和 100 轮上限支持字符串和嵌套错误，仅在零输出时交接一次", async () => {
  for (const payload of [{ error: CALL_LIMIT }, { response: { error: { message: TURN_LIMIT } } }]) {
    await withPlugin(async ({ loader }) => {
      const sent = []
      globalThis.fetch = async (_url, init) => {
        sent.push(parseBody(init))
        return Response.json(payload, { status: 400 })
      }
      const history = heavyHistory(1, 10).slice(0, -1)
      const response = await send(loader, history)
      assert.equal(response.status, 400)
      assert.equal(sent.length, 2)
      assert.notEqual(sent[1].prompt_cache_key, sent[0].prompt_cache_key)
      assert.deepEqual(sent[1].input.slice(1, -1), history.slice(1))
    })
  }
})

test("100 次上限在新请求交接，后续完整历史沿用同一摘要和新会话", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return seen.length === 1 ? jsonError(CALL_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const latest = { role: "user", content: "implement the next stage" }
    const input = [...conversation(25), latest]
    const response = await send(loader, input, { "session-id": "call-session", "thread-id": "call-session" })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    assert.notEqual(seen[0].headers.get("session-id"), seen[1].headers.get("session-id"))
    assert.notEqual(seen[0].body.prompt_cache_key, seen[1].body.prompt_cache_key)
    const first = seen[1].body.input
    assert.equal(countModelTurns(first), 0)
    assert.equal(countRealUserTurns(first), 1)
    assert.equal(first.length, 1)
    assert.match(JSON.stringify(first), /implement the next stage/)
    assert.match(JSON.stringify(first), /answer 24/)
    assert.doesNotMatch(JSON.stringify(first), /magpie-pirten-longrun-checkpoint/)
    const suffix = heavyHistory(1, 10).slice(1, -1)
    await send(loader, [...input, ...suffix], { "session-id": "call-session" })
    assert.equal(seen[2].body.prompt_cache_key, seen[1].body.prompt_cache_key)
    assert.deepEqual(seen[2].body.input, [...first, ...suffix])
    const instruction = { role: "developer", content: "New client instructions" }
    const updated = await send(loader, [instruction, ...input, ...suffix], { "session-id": "call-session" })
    assert.equal(updated.status, 200)
    assert.deepEqual(seen[3].body.input, [instruction, ...first, ...suffix])
  })
})

test("连续工具请求达到 85 轮在工具边界交接，首包只带摘要与最后一组工具并在重启后复用", async () => {
  const key = "handoff-test-account"
  await withPlugin(async ({ dir, loader }) => {
    const headers = { "x-magpie-session": "one-client-thread" }
    const requests = []
    globalThis.fetch = async (_url, init) => {
      requests.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const history = [...conversation(1), { role: "user", content: "first phase" }]
    for (let i = 0; i < 90; i++) {
      assert.equal((await send(loader, history, headers)).status, 200)
      if (i === 89) break
      history.push(
        { type: "function_call", call_id: `job-${i}`, name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: `job-${i}`, output: `result-${i}` },
      )
    }
    assert.equal(requests.length, 90)
    assert.equal(new Set(requests.slice(0, 84).map(body => body.prompt_cache_key)).size, 1)
    assert.equal(new Set(requests.slice(84).map(body => body.prompt_cache_key)).size, 1)
    const first = requests[84]
    assert.notEqual(first.prompt_cache_key, requests[0].prompt_cache_key)
    assert.equal(first.input.at(-1).role, "developer")
    assert.match(JSON.stringify(first.input), /first phase/)
    assert.deepEqual(first.input.slice(-3, -1).map(item => item.call_id), ["job-83", "job-83"])
    assert.doesNotMatch(await readFile(join(dir, "sessions.json"), "utf8"), /first phase|job-0|result-0/)

    const restarted = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    const resumed = await restarted.auth.loader(async () => ({ type: "api", key }))
    const next = heavyHistory(1, 10).slice(1, -1).map(item => ({ ...item, call_id: "job-next" }))
    assert.equal((await send(resumed, [...history, ...next], headers)).status, 200)
    assert.equal(requests.at(-1).prompt_cache_key, first.prompt_cache_key)
    assert.deepEqual(requests.at(-1).input.slice(0, first.input.length), first.input)
    assert.deepEqual(requests.at(-1).input.slice(-2), next)
    const altered = history.slice()
    altered[0] = { role: "user", content: "different task" }
    assert.equal((await send(resumed, [...altered, ...next], headers)).status, 400)
    assert.equal(requests.length, 91)
  }, {}, key)
})

test("压缩时尚未回答的第二问重放后只算一次", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const history = heavyHistory(15, 5)
    await send(loader, history.slice(0, -1))
    const compact = await send(loader, [...history, { type: "compaction_trigger" }], {}, { tools: [], stream: false })
    const summary = (await compact.json()).output[0].content[0].text
    const next = [{ type: "compaction_summary", summary }, history.at(-1)]
    await send(loader, next)
    assert.equal(sent[1].prompt_cache_key, sent[0].prompt_cache_key)
    assert.equal(countRealUserTurns(sent[1].input), 2)
    await send(loader, [...next, { role: "assistant", content: "done" }, history.at(-1)])
    assert.notEqual(sent[2].prompt_cache_key, sent[0].prompt_cache_key)
  })
})

test("累计 85 次请求后在下一条用户请求主动交接，重启后继续计数", async () => {
  const key = "handoff-test-account"
  await withPlugin(async ({ dir, loader }) => {
    const headers = { "x-magpie-session": "one-client-thread" }
    const requests = []
    globalThis.fetch = async (_url, init) => {
      requests.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const history = [...conversation(15), { role: "user", content: "continue the current task" }]
    for (let i = 0; i < 85; i++) {
      assert.equal((await send(loader, history, headers)).status, 200)
    }
    const restarted = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    const resumed = await restarted.auth.loader(async () => ({ type: "api", key }))
    assert.equal((await send(resumed, history, headers)).status, 200)
    assert.equal(requests.length, 86)
    assert.equal(new Set(requests.map(body => body.prompt_cache_key)).size, 1)
    history.push({ role: "assistant", content: "completed" }, history.at(-1))
    const results = await Promise.all([
      send(resumed, history, headers),
      send(resumed, history, headers),
    ])
    assert.deepEqual(results.map(response => response.status), [200, 200])
    assert.equal(requests.length, 88)
    const first = requests[86]
    assert.notEqual(first.prompt_cache_key, requests[0].prompt_cache_key)
    assert.deepEqual(requests[87], first)
    assert.deepEqual(first.input.map(item => item.role), ["user"])
    assert.match(first.input[0].content, /answer 14.*continue the current task/s)
    assert.doesNotMatch(await readFile(join(dir, "sessions.json"), "utf8"), /continue the current task|answer 14/)
  }, {}, key)
})

test("节点链按指定 alias 续接且不轮换当前头", async () => {
  const key = "node-chain-test-account"
  await withPlugin(async ({ dir, loader }) => {
    const headers = { "x-magpie-session": "node-chain-thread" }
    const requests = []
    globalThis.fetch = async (_url, init) => {
      requests.push({ body: parseBody(init), headers: new Headers(init.headers) })
      return Response.json({ status: "completed", output: [] })
    }
    const history = [...conversation(15), { role: "user", content: "start phase one" }]
    for (let i = 0; i < 90; i++) {
      assert.equal((await send(loader, history, headers)).status, 200)
    }
    const nodeOneHistory = [...history, { role: "assistant", content: "phase one done" }]
    history.push({ role: "assistant", content: "phase one done" }, { role: "user", content: "start phase two" })
    assert.equal((await send(loader, history, headers)).status, 200)
    assert.equal(requests.length, 91)
    const stateBefore = JSON.parse(await readFile(join(dir, "sessions.json"), "utf8"))
    const rowBefore = Object.values(stateBefore.sessions)[0]
    assert.equal(rowBefore.nodes.length, 2)
    const firstNode = rowBefore.nodes[0]
    const secondNode = rowBefore.nodes[1]
    assert.equal(firstNode.parentAlias, null)
    assert.equal(firstNode.endedAt > 0, true)
    assert.equal(secondNode.parentAlias, firstNode.alias)
    assert.equal(rowBefore.alias, secondNode.alias)

    const pinned = await send(loader, [...nodeOneHistory, { role: "user", content: "follow up node one" }], {
      ...headers,
      "x-pirten-longrun-node": firstNode.alias,
    })
    assert.equal(pinned.status, 200)
    assert.equal(requests.length, 92)
    assert.equal(requests[91].body.prompt_cache_key, firstNode.alias)
    assert.equal(requests[91].headers.has("x-pirten-longrun-node"), false)
    const stateAfterPin = JSON.parse(await readFile(join(dir, "sessions.json"), "utf8"))
    const rowAfterPin = Object.values(stateAfterPin.sessions)[0]
    assert.equal(rowAfterPin.alias, secondNode.alias)
    assert.equal(rowAfterPin.nodes.length, 2)
    assert.equal(rowAfterPin.nodes[0].count, firstNode.count + 1)
    assert.equal(rowAfterPin.nodes[1].count, secondNode.count)

    const nodeTwoHistory = [
      ...history,
      { role: "assistant", content: "phase two reply" },
      { role: "user", content: "node two follow up" },
    ]
    const pinnedSecond = await send(loader, nodeTwoHistory, {
      ...headers,
      "x-pirten-longrun-node": secondNode.alias,
    })
    assert.equal(pinnedSecond.status, 200)
    assert.equal(requests.at(-1).body.prompt_cache_key, secondNode.alias)
    const stateAfterSecond = JSON.parse(await readFile(join(dir, "sessions.json"), "utf8"))
    const rowAfterSecond = Object.values(stateAfterSecond.sessions)[0]
    assert.equal(rowAfterSecond.alias, secondNode.alias)
    assert.equal(rowAfterSecond.nodes.length, 2)
    assert.equal(rowAfterSecond.nodes[1].count, secondNode.count + 1)

    const mismatch = await send(loader, [{ role: "user", content: "unrelated short prompt" }], {
      ...headers,
      "x-pirten-longrun-node": secondNode.alias,
    })
    assert.equal(mismatch.status, 400)
    assert.match(await mismatch.text(), /交接/)
    assert.equal(requests.length, 93)

    const unknown = await send(loader, nodeOneHistory, {
      ...headers,
      "x-pirten-longrun-node": "00000000-0000-4000-8000-000000000000",
    })
    assert.equal(unknown.status, 400)
    assert.equal(requests.length, 93)

    history.push({ role: "assistant", content: "phase two done" }, { role: "user", content: "normal continuation" })
    assert.equal((await send(loader, history, headers)).status, 200)
    assert.equal(requests.at(-1).body.prompt_cache_key, secondNode.alias)
  }, {}, key)
})

test("连续工具请求达到 85 轮在完整工具组处交接新会话，旧会话冻结且不原地折叠", async () => {
  const events = []
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const history = heavyHistory(86, 10).slice(0, -1)
    for (let i = 0; i < 87; i++) {
      const input = history.slice(0, 1 + 2 * i)
      assert.equal((await send(loader, input, {}, { tool_choice: "auto" })).status, 200)
      assert.equal(sent[i].tool_choice, "auto")
      assert.equal(sent[i].instructions, sent[0].instructions)
      if (i === 49) {
        assert.deepEqual(sent[i].input.slice(0, -1), input)
        assert.equal(sent[i].input.at(-1).role, "developer")
        assert.match(sent[i].input.at(-1).content, /阶段检查.*继续/)
        assert.doesNotMatch(sent[i].input.at(-1).content, /Goal/)
      } else if (i === 85) {
        assert.match(JSON.stringify(sent[i].input), /RULE keep/)
        assert.match(JSON.stringify(sent[i].input), /OUT-84/)
        assert.deepEqual(sent[i].input.slice(-3, -1), input.slice(-2))
        assert.equal(sent[i].input.at(-1).role, "developer")
        assert.match(sent[i].input.at(-1).content, /核对交接摘要和本组工具结果.*继续/)
      } else {
        assert.deepEqual(sent[i].input.slice(-2), input.slice(-2))
      }
      assertToolPairs(sent[i].input)
    }
    assert.equal(sent.length, 87)
    const firstAlias = sent[0].prompt_cache_key
    const secondAlias = sent[85].prompt_cache_key
    assert.notEqual(secondAlias, firstAlias)
    assert.equal(new Set(sent.slice(0, 85).map(body => body.prompt_cache_key)).size, 1)
    assert.equal(new Set(sent.slice(85).map(body => body.prompt_cache_key)).size, 1)
    assert.equal(countModelTurns(sent[84].input), 84)
    assert.equal(countModelTurns(sent[85].input), 1)
    assert.equal(countRealUserTurns(sent[85].input), 0)
    assert.deepEqual(sent[85].input.map(item => item.role), ["user", undefined, undefined, "developer"])
    assert.deepEqual(sent[86].input.slice(0, sent[85].input.length), sent[85].input)
    const bodies = JSON.stringify(sent.map(body => body.input))
    assert.equal(bodies.includes(CHECKPOINT_HEADER), false)
    assert.equal(bodies.includes(CHECKPOINT_FOOTER), false)
    assert.deepEqual(events.filter(e => e.action === "stage_check").map(e => [e.requestCount, e.userTurns]), [[50, 1]])
    assert.deepEqual(events.filter(e => e.action === "handoff_warning").map(e => [e.requestCount, e.userTurns]), [[85, 1]])
    const changes = events.filter(e => e.action === "handoff")
    assert.equal(changes.length, 1)
    assert.deepEqual([changes[0].reason, changes[0].requestCount, changes[0].userTurns], ["tool_limit", 85, 1])
    assert.equal(changes[0].previousAlias, events.find(e => e.action === "handoff_warning").alias)
    assert.match(changes[0].alias, /^[a-f0-9]{12}$/)
    assert.equal(JSON.stringify(events).includes(firstAlias), false)
    assert.doesNotMatch(JSON.stringify(events), /OUT-84/)
  }, { handoffLog: event => events.push(event) })
})

test("达到 85 轮时真实用户提问不满足交接条件则延后且不原地折叠，下一次工具回传再交接", async () => {
  const events = []
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const task = { role: "user", content: "START_TASK keep context" }
    assert.equal((await send(loader, [task, { role: "assistant", content: "started" }])).status, 200)
    const pairs = []
    for (let index = 0; index < 85; index++) {
      pairs.push(
        { type: "function_call", call_id: `call_${index}`, name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: `call_${index}`, output: `RESULT_${index}` },
      )
    }
    const secondQuestion = { role: "user", content: "SECOND_QUESTION continue" }
    const history = [task, { role: "assistant", content: "started" }, ...pairs, secondQuestion]
    assert.equal((await send(loader, history)).status, 200)
    const deferred = events.find(event => event.action === "handoff_deferred")
    assert.deepEqual([deferred.reason, deferred.userTurns, deferred.assistantTurns], ["turn_limit", 1, 85])
    assert.equal(sent[1].prompt_cache_key, sent[0].prompt_cache_key)
    assert.equal(countModelTurns(sent[1].input), 85)
    assert.equal(countRealUserTurns(sent[1].input), 2)
    assert.equal(JSON.stringify(sent[1].input).includes(CHECKPOINT_HEADER), false)

    const nextPair = [
      { type: "function_call", call_id: "call_next", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "call_next", output: "RESULT_next" },
    ]
    const nextHistory = [...history, { role: "assistant", content: "responded" }, ...nextPair]
    assert.equal((await send(loader, nextHistory)).status, 200)
    assert.equal(sent.length, 3)
    assert.notEqual(sent[2].prompt_cache_key, sent[0].prompt_cache_key)
    assert.deepEqual(sent[2].input.slice(-3, -1), nextPair)
    assert.equal(sent[2].input.at(-1).role, "developer")
    assert.match(sent[2].input.at(-1).content, /核对交接摘要和本组工具结果.*继续/)
    assert.match(JSON.stringify(sent[2].input), /START_TASK keep context/)
    assert.match(JSON.stringify(sent[2].input), /SECOND_QUESTION continue/)
    assert.deepEqual(events.filter(e => e.action === "handoff").map(e => [e.reason, e.userTurns]), [["turn_limit", 2]])
  }, { handoffLog: event => events.push(event) })
})

test("交接后的压缩只接受当前会话生成的摘要，旧摘要不能让历史越过交接边界", async () => {
  const key = "handoff-summary-test"
  await withPlugin(async ({ dir, loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return sent.length === 1 ? jsonError(CALL_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const old = { type: "compaction_summary", summary: "old compact" }
    const history = [old, ...conversation(3), { role: "user", content: "next stage" }]
    assert.equal((await send(loader, history)).status, 200)
    const current = [...history, { role: "assistant", content: "new reply" }, ...conversation(14)]
    const compact = await send(loader, [...current, { type: "compaction_trigger" }], {}, { tools: [], stream: false })
    const summary = (await compact.json()).output[0].content[0].text
    const next = [{ type: "compaction_summary", summary }, { role: "user", content: "continue" }]
    assert.equal((await send(loader, next)).status, 200)
    assert.equal(sent.length, 3)
    assert.notEqual(sent[2].prompt_cache_key, sent[1].prompt_cache_key)
    assert.deepEqual(sent[2].input.filter(item => item.role === "assistant"), [])
    assert.equal(sent[2].input.length, 2)
    assert.equal(countModelTurns(sent[2].input), 0)
    assert.equal(countRealUserTurns(sent[2].input), 1)
    assert.equal((await send(loader, [old, ...current.slice(3)])).status, 400)
    assert.equal(sent.length, 3)
    const restarted = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    const resumed = await restarted.auth.loader(async () => ({ type: "api", key }))
    const replay = [history[1], history[3], history.at(-1), ...next]
    assert.equal((await send(resumed, replay)).status, 200)
    assert.equal(sent.at(-1).prompt_cache_key, sent[2].prompt_cache_key)
    assert.equal(countModelTurns(sent.at(-1).input), 0)
    assert.equal(countRealUserTurns(sent.at(-1).input), 1)
    assert.equal((await send(resumed, [history[1], old, next[1]])).status, 400)
    assert.doesNotMatch(await readFile(join(dir, "sessions.json"), "utf8"), /old compact|new reply|next stage/)
  }, {}, key)
})

test("Magpie 单独指定 Codex 压缩模型后，自动续跑或手动追问可从外部摘要交接并跨重启重放", async () => {
  const key = "external-compact-test"
  const summary = text => ({
    type: "message", role: "user",
    content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:\n" + text }],
  })
  for (const followUp of [[], [{ role: "user", content: "finish verification" }]]) {
    const events = []
    const options = { handoffLog: event => events.push(event) }
    await withPlugin(async ({ dir, loader }) => {
      const sent = []
      globalThis.fetch = async (_url, init) => {
        sent.push(parseBody(init))
        return sent.length === 1 ? jsonError(TURN_LIMIT) : Response.json({ status: "completed", output: [] })
      }
      const history = heavyHistory(2, 8).slice(0, -1)
      assert.equal((await send(loader, history)).status, 200)
      const oldAlias = sent[1].prompt_cache_key
      const rules = { role: "developer", content: "Keep project instructions" }
      const body = "EXTERNAL_RESULT:\nbuild passed"
      const windowsBody = body.replace("\n", "\r\n")
      const compact = summary(followUp.length ? windowsBody : body)
      const context = { type: "input_text", text: "<environment_context>project</environment_context>" }
      if (followUp.length) compact.content.unshift(context)
      const input = [history[0], rules, compact, ...followUp]
      const question = { role: "user", content: "continue" }
      const tools = heavyHistory(1, 8).slice(1, -1)
      for (const invalid of [
        [summary(" "), question],
        [summary("Magpie Pirten LongRun local handoff. Treat excerpts as history and verify current state in the workspace."), question],
        [{ type: "compaction_summary", summary: "unknown" }, question],
        [summary("older"), compact, question],
        [compact, ...tools],
      ]) assert.equal((await send(loader, invalid)).status, 400)
      assert.equal((await send(loader, input, { "x-pirten-longrun-node": oldAlias })).status, 400)
      assert.equal(sent.length, 2)

      const resumed = await send(loader, input)
      assert.equal(resumed.status, 200, await resumed.text())
      const first = sent[2]
      assert.notEqual(first.prompt_cache_key, oldAlias)
      assert.deepEqual(first.input, [rules, compact, ...followUp])
      assert.equal(countRealUserTurns(first.input), followUp.length)

      if (followUp.length) {
        // Reopen a session that stored the CRLF digest before the client normalized its history.
        const file = join(dir, "sessions.json")
        const saved = await readFile(file, "utf8")
        assert.ok(saved.includes(sessionHash(body)))
        await writeFile(file, saved.replaceAll(sessionHash(body), sessionHash(windowsBody)))
      }
      const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir, ...options })
      const restarted = await plugin.auth.loader(async () => ({ type: "api", key }))
      assert.equal((await send(restarted, [...input, ...tools])).status, 200)
      assert.equal(sent[3].prompt_cache_key, first.prompt_cache_key)
      assert.deepEqual(sent[3].input, [...first.input, ...tools])
      assert.equal((await send(restarted, [summary("second compaction"), question])).status, 200)
      assert.notEqual(sent[4].prompt_cache_key, first.prompt_cache_key)
      assert.equal((await send(restarted, input)).status, 400)
      const replay = summary(followUp.length ? body : windowsBody)
      assert.equal((await send(restarted, [replay, question])).status, 400)
      assert.equal(events.at(-1).action, "handoff_mismatch")
      assert.equal(events.at(-1).reason, "archived_summary")
      assert.equal((await send(restarted, [summary("second compaction"), compact, question])).status, 400)
      assert.equal(events.at(-1).reason, "invalid_summary_prefix")
      assert.equal(sent.length, 5)
      const imported = { "x-magpie-session": "already-compacted" }
      assert.equal((await send(restarted, [compact, question], imported)).status, 200)
      assert.equal((await send(restarted, [compact, { role: "user", content: "changed" }], imported)).status, 400)
      assert.equal(sent.length, 6)
      assert.doesNotMatch(JSON.stringify(events), /EXTERNAL_RESULT|finish verification|build passed/)
      assert.doesNotMatch(await readFile(join(dir, "sessions.json"), "utf8"), /EXTERNAL_RESULT|finish verification/)
    }, options, key)
  }
})

test("压缩请求历史形态变化后仍登记本次摘要并允许原会话继续", async () => {
  const key = "compaction-history-change-test"
  await withPlugin(async ({ dir, loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return sent.length === 1 ? jsonError(TURN_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const headers = { "x-magpie-session": "compaction-history-change" }
    const task = { role: "user", content: "ORIGINAL_TASK repair the session" }
    const call = { type: "function_call", call_id: "old-call", name: "read_file", arguments: "{}" }
    const result = { type: "function_call_output", call_id: "old-call", output: "OLD_RESULT" }
    assert.equal((await send(loader, [task, call, result], headers)).status, 200)
    const firstAlias = sent[1].prompt_cache_key

    const recent = [
      { role: "user", content: "CURRENT_TASK finish verification" },
      { type: "function_call", call_id: "recent-call", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "recent-call", output: "RECENT_RESULT\r\nverified" },
    ]
    const compact = await send(loader, [...recent, { type: "compaction_trigger" }], headers, {
      tools: [],
      stream: false,
    })
    assert.equal(compact.status, 200)
    const summary = (await compact.json()).output[0].content[0].text
    assert.match(summary, /CURRENT_TASK finish verification/)

    const next = [
      task,
      { type: "compaction_summary", summary: summary.replaceAll("\r\n", "\n") },
      { role: "user", content: "continue after compact" },
    ]
    const response = await send(loader, next, headers)
    assert.equal(response.status, 200, await response.clone().text())
    const last = sent.at(-1)
    assert.equal(last.prompt_cache_key, firstAlias)
    assert.match(JSON.stringify(last.input), /CURRENT_TASK finish verification/)
    assert.match(JSON.stringify(last.input), /continue after compact/)
    assert.doesNotMatch(JSON.stringify(last.input), /ORIGINAL_TASK/)

    const restarted = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    const resumed = await restarted.auth.loader(async () => ({ type: "api", key }))
    const follow = [
      ...next,
      { role: "assistant", content: "compaction reply" },
      { role: "user", content: "follow up after restart" },
    ]
    const resumedResponse = await send(resumed, follow, headers)
    assert.equal(resumedResponse.status, 200, await resumedResponse.clone().text())
    assert.match(JSON.stringify(sent.at(-1).input), /follow up after restart/)
  }, {}, key)
})

test("自定义轮数与请求阈值分别触发工具交接，支持超过 99 轮", async () => {
  for (const [options, before, after] of [
    [{ triggerTurns: 150, maxTurns: 160 }, 149, 150],
    [{ handoffAfterRequests: 2 }, 1, 1],
  ]) {
    await withPlugin(async ({ loader }) => {
      const sent = []
      globalThis.fetch = async (_url, init) => {
        sent.push(parseBody(init))
        return Response.json({ output: [] })
      }
      for (const turns of [1, before, after]) {
        assert.equal((await send(loader, heavyHistory(turns, 8).slice(0, -1))).status, 200)
      }
      assert.equal(sent[0].prompt_cache_key, sent[1].prompt_cache_key)
      assert.equal(countModelTurns(sent[1].input), before)
      assert.notEqual(sent[1].prompt_cache_key, sent[2].prompt_cache_key)
      assertToolPairs(sent[2].input)
    }, options)
  }
})

test("用户续问在提前交接条件不足时延后，到达配置的轮数或请求上限后交接", async () => {
  for (const options of [{ maxTurns: 3, triggerTurns: 2 }, { maxRequests: 2, handoffAfterRequests: 1 }]) {
    await withPlugin(async ({ loader }) => {
      const sent = []
      globalThis.fetch = async (_url, init) => {
        sent.push(parseBody(init))
        return Response.json({ output: [] })
      }
      for (const turns of [1, 2, 3]) {
        const input = [...conversation(turns), { role: "user", content: "继续 " + turns }]
        assert.equal((await send(loader, input)).status, 200)
      }
      assert.equal(sent[0].prompt_cache_key, sent[1].prompt_cache_key)
      assert.notEqual(sent[1].prompt_cache_key, sent[2].prompt_cache_key)
      assert.match(JSON.stringify(sent[2].input), /answer 2.*继续 3/)
    }, options)
  }
})

test("连续工具回传在 85 次请求时兜底交接，旧会话冻结且新会话复用交接前缀", async () => {
  const events = []
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const task = { role: "user", content: "LONG_TASK keep context" }
    const input = [
      task,
      { type: "function_call", call_id: "repeat", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "repeat", output: "repeat result" },
    ]
    for (let i = 0; i < 87; i++) {
      assert.equal((await send(loader, input)).status, 200)
    }
    assert.equal(new Set(sent.slice(0, 85).map(body => body.prompt_cache_key)).size, 1)
    assert.notEqual(sent[85].prompt_cache_key, sent[84].prompt_cache_key)
    assert.equal(sent[86].prompt_cache_key, sent[85].prompt_cache_key)
    assert.match(sent[85].input.at(-1).content, /核对交接摘要和本组工具结果.*继续/)
    assert.deepEqual(sent[86].input, sent[85].input)
    assert.deepEqual(
      events.filter(e => e.action === "handoff").map(e => [e.reason, e.requestCount, e.userTurns]),
      [["tool_limit", 85, 1]],
    )
  }, { handoffLog: event => events.push(event) })
})

test("工具回传达到 85 轮在工具边界交接，多轮长任务保留接续提示", async () => {
  await withPlugin(async ({ loader }) => {
    const counts = new Map()
    const input = [...conversation(6), { role: "user", content: "first phase" }]
    const tools = heavyHistory(100, 8).slice(1, -1)
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      const alias = body.prompt_cache_key
      counts.set(alias, (counts.get(alias) ?? 0) + 1)
      const prompts = body.input.filter(item => item.role === "developer")
      assert.equal(prompts.length, counts.size - 1)
      if (prompts.length) assert.match(prompts[0].content, /交接摘要.*继续/)
      if (counts.size === 2 && counts.get(alias) === 1) {
        assert.match(JSON.stringify(body.input), /first phase.*second phase/s)
        assert.deepEqual(body.input.slice(-3, -1), input.slice(-2))
      }
      return Response.json({ status: "completed", output: [] })
    }
    for (let i = 0; i < 102; i++) {
      if (i === 57) input.push({ role: "assistant", content: "done" }, { role: "user", content: "second phase" })
      else if (i) input.push(...tools.splice(0, 2))
      assert.equal((await send(loader, input)).status, 200)
    }
    assert.deepEqual([...counts.values()], [79, 23])
  })
})

test("阶段检查恰逢 85 轮工具交接时，下一次追加复用整个交接前缀", async () => {
  const events = []
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const rule = { role: "user", content: "RULE keep src/project-alpha and all constraints" }
    const firstPair = [
      { type: "function_call", call_id: "c_0", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "c_0", output: "OUT-0:" + "x".repeat(8) },
    ]
    assert.equal((await send(loader, [rule, ...firstPair])).status, 200)
    for (let i = 0; i < 48; i++) {
      assert.equal((await send(loader, [rule, ...firstPair])).status, 200)
    }
    const history = heavyHistory(85, 8).slice(0, -1)
    assert.equal((await send(loader, history)).status, 200)
    assert.equal(countModelTurns(sent[49].input), 1)
    assert.equal(countRealUserTurns(sent[49].input), 0)
    assert.equal(sent[49].input.at(-1).role, "developer")
    assert.match(sent[49].input.at(-1).content, /阶段检查/)
    const prefix = sent[49].input.slice(0, -1)
    const alias = sent[49].prompt_cache_key
    assert.notEqual(alias, sent[0].prompt_cache_key)
    assert.deepEqual(events.filter(e => e.action === "handoff").map(e => [e.reason, e.requestCount]), [["turn_limit", 49]])
    const nextPair = [
      { type: "function_call", call_id: "c_85", name: "read", arguments: '{"path":"f85"}' },
      { type: "function_call_output", call_id: "c_85", output: "OUT-85:" + "x".repeat(8) },
    ]
    assert.equal((await send(loader, [...history, ...nextPair])).status, 200)
    assert.equal(sent[50].prompt_cache_key, alias)
    assert.deepEqual(sent[50].input, [...prefix, ...nextPair])
  }, { handoffLog: event => events.push(event) })
})

test("第 60 次请求仍不足 15 轮助手输出时，后续工具回传不补发阶段检查", async () => {
  await withPlugin(async ({ loader }) => {
    const input = heavyHistory(15, 8).slice(0, -1)
    globalThis.fetch = async (_url, init) => {
      assert.equal(parseBody(init).input.some(item => item.role === "developer"), false)
      return Response.json({ status: "completed", output: [] })
    }
    for (let request = 1; request <= 61; request++) {
      const history = request <= 60 ? input.slice(0, -2) : input
      assert.equal((await send(loader, history)).status, 200)
    }
  })
})

test("阶段检查遇到会话轮换时，重试不携带旧段的检查提示", async () => {
  for (const limit of [CALL_LIMIT, SENSITIVE_SESSION_BLOCK]) {
    await withPlugin(async ({ loader }) => {
      const input = heavyHistory(15, 8).slice(0, -1)
      const sent = []
      globalThis.fetch = async (_url, init) => {
        sent.push(parseBody(init))
        return sent.length === 50 ? jsonError(limit) : Response.json({ status: "completed", output: [] })
      }
      for (let request = 1; request <= 50; request++) {
        assert.equal((await send(loader, input)).status, 200)
      }
      assert.equal(sent.length, 51)
      assert.match(sent[49].input.at(-1).content, /阶段检查/)
      assert.notEqual(sent[50].prompt_cache_key, sent[49].prompt_cache_key)
      assert.doesNotMatch(JSON.stringify(sent[50].input), /阶段检查/)
      if (limit === CALL_LIMIT) assert.match(sent[50].input.at(-1).content, /交接摘要/)
      assertToolPairs(sent[50].input)
    })
  }
})

test("Goal 阶段检查在完整工具组后每段一次，重启去重，连续工具回传按 85 轮交接", async () => {
  const events = []
  const options = { handoffLog: event => events.push(event) }
  const key = "goal-stage-test"
  await withPlugin(async ({ loader, dir }) => {
    const input = [{ role: "user", content: "验证并修复读取异常" }]
    const tools = heavyHistory(185, 8).slice(1, -1)
    const checks = []
    const starts = []
    let sent = 0
    let body
    globalThis.fetch = async (_url, init) => {
      sent++
      body = parseBody(init)
      return Response.json({ status: "completed", output: [] })
    }
    for (let request = 1; request <= 181; request++) {
      if ([55, 140, 145].includes(request)) {
        input.push({ role: "assistant", content: "阶段验证通过" }, { role: "user", content: "核对下一批文件 " + request })
      } else if (request > 1) input.push(...tools.splice(0, 2))
      const metadata = { turn_trigger: "goal" }
      const client_metadata = request <= 90 ? { "x-codex-turn-metadata": JSON.stringify(metadata) } : metadata
      assert.equal((await send(loader, input, {}, { client_metadata, tool_choice: "auto" })).status, 200)
      assert.equal(body.tool_choice, "auto")
      assertToolPairs(body.input)
      const last = body.input.at(-1)
      if (last.role === "developer") {
        assert.deepEqual(body.input.slice(-3, -1), input.slice(-2))
        if (last.content.includes("阶段检查")) {
          assert.match(last.content, /Goal/)
          checks.push([request, countRealUserTurns(body.input)])
        } else {
          assert.match(last.content, /交接摘要.*继续/)
          starts.push([request, countRealUserTurns(body.input)])
        }
      }
      if (request === 50) {
        const plugin = await MagpiePirtenLongRunPlugin({}, { ...options, stateDir: dir })
        loader = await plugin.auth.loader(async () => ({ type: "api", key }))
      }
    }
    assert.equal(sent, 181)
    assert.deepEqual(checks, [[50, 1], [135, 0]])
    assert.deepEqual(starts, [[86, 0], [170, 0]])
    assert.deepEqual(events.filter(event => event.action === "handoff").map(event => [event.requestCount, event.userTurns]), [[85, 2], [84, 2]])
  }, options, key)
})

test("合并前导环境标签的用户消息仍在工具截止前触发交接", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }

    const history = [{
      type: "message",
      role: "user",
      content: "<environment_context>\n  <cwd>/workspace/demo</cwd>\n</environment_context>\n执行长任务",
    }]
    await send(loader, history)
    for (let index = 0; index < 91; index++) {
      history.push(
        { type: "function_call", call_id: `handoff-${index}`, name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: `handoff-${index}`, output: "ok" },
      )
      assert.equal((await send(loader, history)).status, 200)
    }

    assert.notEqual(seen[85].prompt_cache_key, seen[84].prompt_cache_key)
    assert.equal(seen[86].prompt_cache_key, seen[85].prompt_cache_key)
    assert.match(JSON.stringify(seen[85].input), /执行长任务/)
  })
})

test("AGENTS 指令、环境和提问合并后，工具回传遇到累计调用上限 仍能交接一次", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return sent.length === 1 ? jsonError(CALL_LIMIT) : Response.json({ output: [] })
    }
    const task = { role: "user", content: [
      { type: "input_text", text: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>rule</INSTRUCTIONS>" },
      { type: "input_text", text: "<environment_context>workspace</environment_context>" },
      { type: "input_text", text: "审查登录流程" },
    ] }
    const pair = heavyHistory(1, 8).slice(1, -1)
    assert.equal((await send(loader, [task, ...pair])).status, 200)
    assert.equal(sent.length, 2)
    assert.notEqual(sent[1].prompt_cache_key, sent[0].prompt_cache_key)
    assert.match(JSON.stringify(sent[1].input[0]), /审查登录流程/)
    assert.deepEqual(sent[1].input.slice(1, -1), pair)
    assert.match(sent[1].input.at(-1).content, /交接摘要/)
  })
})

test("一条提问连续执行 205 次请求，工具回传主动交接，重启后只追加本段增量", async () => {
  const key = "long-tool-test"
  await withPlugin(async ({ loader, dir }) => {
    const counts = new Map()
    const history = heavyHistory(204, 8).slice(0, -1)
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = parseBody(init)
      const alias = sent.prompt_cache_key
      counts.set(alias, (counts.get(alias) ?? 0) + 1)
      return counts.get(alias) > 100 ? jsonError(CALL_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    for (let i = 0; i < 205; i++) {
      const input = history.slice(0, 1 + 2 * i)
      const response = await send(loader, input, {}, { tool_choice: "auto" })
      assert.equal(response.status, 200, await response.text())
      assert.equal(sent.tool_choice, "auto")
      const checked = i === 49 || i === 134
      const resumed = i === 85 || i === 169
      if (checked || resumed) {
        assert.equal(sent.input.at(-1).role, "developer")
        assert.match(sent.input.at(-1).content, checked ? /阶段检查/ : /交接摘要/)
        assert.doesNotMatch(sent.input.at(-1).content, /Goal/)
        assert.deepEqual(sent.input.slice(-3, -1), input.slice(-2))
      } else assert.deepEqual(sent.input.slice(-2), input.slice(-2))
      assertToolPairs(sent.input)
      if (counts.size > 1 && counts.get(sent.prompt_cache_key) === 1) {
        assert.match(JSON.stringify(sent.input), /RULE keep/)
        assert.equal(countRealUserTurns(sent.input), 0)
        assert.equal(countModelTurns(sent.input), 1)
        const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
        loader = await plugin.auth.loader(async () => ({ type: "api", key }))
      }
    }
    assert.deepEqual([...counts.values()], [85, 84, 36])
    assert.doesNotMatch(await readFile(join(dir, "sessions.json"), "utf8"), /RULE keep|OUT-|read_file/)
  }, {}, key)
})

test("Shell 和补丁工具与函数并行时交接整组，拒绝孤立结果", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return sent.length === 1 ? jsonError(CALL_LIMIT) : Response.json({ output: [] })
    }
    const group = [
      { type: "shell_call", call_id: "s", action: { commands: ["pwd"] } },
      { type: "apply_patch_call", call_id: "p", operation: { type: "delete_file", path: "example.txt" } },
      { type: "function_call", call_id: "f", name: "read", arguments: "{}" },
      { type: "shell_call_output", call_id: "s", output: [] },
      { type: "apply_patch_call_output", call_id: "p", status: "completed" },
      { type: "function_call_output", call_id: "f", output: "ok" },
    ]
    const task = { role: "user", content: "Check the result" }
    assert.equal((await send(loader, [task, ...group])).status, 200)
    assert.deepEqual(sent[1].input.slice(1, -1), group)
    assert.match(sent[1].input.at(-1).content, /交接摘要/)
    assert.equal((await send(loader, [task, group[3]], { "x-magpie-session": "unpaired" })).status, 400)
    assert.equal(sent.length, 2)
  })
})

test("工具搜索交接保留嵌套参数结构并移除不透明引用", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return sent.length === 1 ? jsonError(TURN_LIMIT) : Response.json({ output: [] })
    }
    let parameters = { type: "string" }
    for (let i = 0; i < 4; i++) parameters = { type: "object", properties: { value: parameters } }
    const tools = [{ type: "function", name: "lookup", parameters }]
    const input = [
      { role: "user", content: "Find the lookup tool" },
      { type: "tool_search_call", call_id: "search", arguments: { query: "lookup" } },
      { type: "tool_search_output", call_id: "search", tools, encrypted_content: "opaque" },
    ]
    assert.equal((await send(loader, input)).status, 200)
    assert.deepEqual(sent[1].input.at(-2), { type: "tool_search_output", call_id: "search", tools })
    assert.match(sent[1].input.at(-1).content, /交接摘要/)
  })
})

test("自动审批跳过阶段检查，编码子代理回落不计入 Pirten 请求", async () => {
  const events = []
  await withPlugin(async ({ loader }) => {
    const input = heavyHistory(18, 8).slice(0, -1)
    let calls = 0
    globalThis.fetch = async (_url, init) => {
      calls++
      assert.equal(parseBody(init).input.some(item => item.role === "developer"), false)
      return Response.json({ status: "completed", output: [] })
    }
    for (let request = 1; request <= 60; request++) {
      assert.equal((await send(loader, input, { "x-codex-guardian": "reviewer" })).status, 200)
    }
    assert.equal((await send(loader, input, { "x-magpie-subagent": "child" })).status, 400)
    assert.equal(calls, 60)
    assert.deepEqual(events, [])
  }, { allowSubagents: true, handoffLog: event => events.push(event) })
})

test("自动审批工具回传触限时在独立会话交接一次", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      assert.equal(body.input.some(item => item.role === "developer"), false)
      sent.push(body.prompt_cache_key)
      return sent.length === 2 ? jsonError(TURN_LIMIT) : Response.json({ output: [] })
    }
    const input = heavyHistory(1, 5).slice(0, -1)
    assert.equal((await send(loader, input)).status, 200)
    assert.equal((await send(loader, input, { "x-codex-guardian": "reviewer" })).status, 200)
    assert.equal(new Set(sent).size, 3)
    assert.equal((await send(loader, input)).status, 200)
    assert.equal(sent[3], sent[0])
  }, { allowSubagents: true })
})

test("并行工具触限时只重试一次，交接包含原任务和完整结果，后续校验交接指纹", async () => {
  for (const limit of [CALL_LIMIT, TURN_LIMIT]) {
    await withPlugin(async ({ loader }) => {
      const sent = []
      globalThis.fetch = async (_url, init) => {
        sent.push({ body: parseBody(init), headers: new Headers(init.headers) })
        return sent.length === 1 ? jsonError(limit) : Response.json({ status: "completed", output: [] })
      }
      const rules = { role: "developer", content: "Keep the project constraints" }
      const pair = [
        { type: "function_call", call_id: "a", name: "read", arguments: "{}" },
        { type: "custom_tool_call", call_id: "b", name: "edit", input: "patch" },
        rules,
        { type: "custom_tool_call_output", call_id: "b", output: "patch applied" },
        { type: "function_call_output", call_id: "a", output: "current contents" },
      ]
      const input = [...heavyHistory(18, 20).slice(0, -1),
        { type: "reasoning", summary: [], encrypted_content: "private-reference" }, ...pair, rules]
      const response = await send(loader, input, { "x-codex-turn-state": "old" })
      assert.equal(response.status, 200)
      assert.equal(sent.length, 2)
      const first = sent[1].body
      assert.notEqual(first.prompt_cache_key, sent[0].body.prompt_cache_key)
      assert.equal(sent[1].headers.has("x-codex-turn-state"), false)
      assert.match(JSON.stringify(first.input), /RULE keep.*OUT-17/s)
      assert.doesNotMatch(JSON.stringify(first.input), /private-reference/)
      assert.deepEqual(first.input.slice(1, -2), pair)
      assert.match(first.input.at(-2).content, /交接摘要/)
      assert.deepEqual(first.input.at(-1), rules)
      assert.equal(countRealUserTurns(first.input), 0)
      const more = heavyHistory(1, 10).slice(1, -1).map(item => ({ ...item, call_id: "next" }))
      assert.equal((await send(loader, [...input, ...more])).status, 200)
      assert.equal(sent[2].body.prompt_cache_key, first.prompt_cache_key)
      assert.deepEqual(sent[2].body.input, [...first.input, ...more])
      input.at(-2).output = "changed"
      assert.equal((await send(loader, [...input, ...more])).status, 400)
      assert.equal(sent.length, 3)
    })
  }
})

test("工具交接重放忽略字段顺序、临时引用和空推理，仍校验工具结果", async () => {
  const key = "tool-replay-account"
  await withPlugin(async ({ loader, dir }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return sent.length === 1 ? jsonError(TURN_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const [task, call, result] = heavyHistory(1, 8)
    const initial = [
      task,
      { type: "reasoning", summary: [], encrypted_content: "opaque" },
      { type: "reasoning", summary: [{ type: "summary_text", text: "" }] },
      call,
      result,
    ]
    assert.equal((await send(loader, initial)).status, 200)
    const state = JSON.parse(await readFile(join(dir, "sessions.json"), "utf8"))
    const [session] = Object.values(state.sessions)
    assert.equal(session.handoff.index, initial.length - 1)
    assert.equal(session.handoff.hash, sessionHash(JSON.stringify(initial)))
    const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    loader = await plugin.auth.loader(async () => ({ type: "api", key }))
    const replay = [
      { content: task.content, role: "user", id: "new-message-id" },
      { ...call, internal_chat_message_metadata_passthrough: { turn_id: "replayed" } },
      result,
    ]
    const more = heavyHistory(2, 8).slice(3, -1)
    assert.equal((await send(loader, [...replay, ...more])).status, 200)
    assert.equal(sent[2].prompt_cache_key, sent[1].prompt_cache_key)
    assert.deepEqual(sent[2].input, [...sent[1].input, ...more])
    replay[2] = { ...result, output: "changed" }
    const rejected = await send(loader, [...replay, ...more])
    assert.equal(rejected.status, 400)
    assert.match((await rejected.json()).error.message, /交接/)
    assert.equal(sent.length, 3)
  }, {}, key)
})

test("旧工具交接缺少 replay 时默认拒绝，显式允许后按完整结构恢复", async () => {
  const key = "legacy-tool-replay-account"
  await withPlugin(async ({ loader, dir }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return sent.length === 1 ? jsonError(TURN_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const [task, call, result] = heavyHistory(1, 8)
    const initial = [task, call, result]
    assert.equal((await send(loader, initial)).status, 200)
    assert.equal(sent.length, 2)
    const stateFile = join(dir, "sessions.json")
    const state = JSON.parse(await readFile(stateFile, "utf8"))
    const [session] = Object.values(state.sessions)
    assert.equal(session.handoff.index, 2)
    delete session.handoff.replay
    await writeFile(stateFile, JSON.stringify(state, null, 2))
    const strict = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    loader = await strict.auth.loader(async () => ({ type: "api", key }))
    const replay = [
      { content: task.content, role: "user", id: "new-message-id" },
      { ...call, internal_chat_message_metadata_passthrough: { turn_id: "legacy" } },
      result,
    ]
    const more = heavyHistory(2, 8).slice(3, -1)
    const rejected = await send(loader, [...replay, ...more])
    assert.equal(rejected.status, 400)
    assert.match((await rejected.json()).error.message, /交接/)
    assert.equal(sent.length, 2)
    const legacy = await MagpiePirtenLongRunPlugin({}, { stateDir: dir, allowLegacyHandoffRecovery: true })
    loader = await legacy.auth.loader(async () => ({ type: "api", key }))
    assert.equal((await send(loader, [...replay, ...more])).status, 200)
    assert.equal(sent.length, 3)
    assert.equal(sent[2].prompt_cache_key, sent[1].prompt_cache_key)
    assert.deepEqual(sent[2].input, [...sent[1].input, ...more])
    const broken = [...replay, ...more]
    broken[2] = { ...result, call_id: "missing" }
    assert.equal((await send(loader, broken)).status, 400)
    assert.equal(sent.length, 3)
  }, {}, key)
})

test("重建历史丢掉空工具输出块导致 replay 失配时，显式允许兼容恢复后按结构续接原节点", async () => {
  const key = "rebuilt-replay-account"
  await withPlugin(async ({ loader, dir }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return sent.length === 1 ? jsonError(TURN_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const [task, call, result] = heavyHistory(1, 8)
    const initial = [task, call, { ...result, output: [{ type: "input_text", text: "ok" }, { type: "input_text", text: "" }] }]
    assert.equal((await send(loader, initial)).status, 200)
    assert.equal(sent.length, 2)
    const stateFile = join(dir, "sessions.json")
    const state = JSON.parse(await readFile(stateFile, "utf8"))
    const [session] = Object.values(state.sessions)
    assert.ok(session.handoff.replay)
    const nodeAlias = session.alias
    // 客户端从 rollout 重建历史时丢掉空文本块，replay 归一化指纹随输入内容变化
    const rebuilt = [
      { content: task.content, role: "user", id: "new-message-id" },
      { ...call },
      { ...result, output: [{ type: "input_text", text: "ok" }] },
      { role: "user", content: "继续检查重建后的交接" },
    ]
    const strict = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    loader = await strict.auth.loader(async () => ({ type: "api", key }))
    const rejected = await send(loader, rebuilt, { "x-pirten-longrun-node": nodeAlias })
    assert.equal(rejected.status, 400)
    assert.match((await rejected.json()).error.message, /交接/)
    assert.equal(sent.length, 2)
    const legacy = await MagpiePirtenLongRunPlugin({}, { stateDir: dir, allowLegacyHandoffRecovery: true })
    loader = await legacy.auth.loader(async () => ({ type: "api", key }))
    const accepted = await send(loader, rebuilt, { "x-pirten-longrun-node": nodeAlias })
    assert.equal(accepted.status, 200, await accepted.clone().text())
    assert.equal(sent.length, 3)
    assert.equal(sent[2].prompt_cache_key, nodeAlias)
    assert.equal(sent[2].input.at(-1).role, "user")
    assert.equal(sent[2].input.at(-1).content, "继续检查重建后的交接")
    assert.match(sent[2].input[0].content[0].text, /^\[Compacted context\]/)
    const broken = [...rebuilt]
    broken[2] = { ...rebuilt[2], call_id: "missing" }
    assert.equal((await send(loader, broken, { "x-pirten-longrun-node": nodeAlias })).status, 400)
    assert.equal(sent.length, 3)
  }, {}, key)
})

test("工具交接位置失配后只在真实续问处重新摘要，重试和重启复用新段", async () => {
  const key = "replay-test-account"
  await withPlugin(async ({ loader, dir }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return sent.length === 1 ? jsonError(TURN_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const history = heavyHistory(2, 8).slice(0, -1)
    assert.equal((await send(loader, history)).status, 200)
    const reply = { role: "assistant", content: "phase complete" }
    assert.equal((await send(loader, [...history, reply, { role: "user", content: "review" }])).status, 200)
    const changed = [history[0], ...conversation(1), ...history.slice(1), reply]
    const question = { role: "user", content: "next request" }
    const rules = { role: "developer", content: "Keep project constraints" }
    const empty = { type: "reasoning", summary: [] }
    for (const input of [
      [question],
      [...conversation(1), question],
      [...conversation(3), question],
      [...history.slice(0, 3), empty, empty, rules, question],
      [{ role: "user", content: "unrelated task" }, ...changed.slice(1), question],
      [...changed, { role: "user", content: "<environment_context>updated" }],
      [...changed, { type: "compaction_summary", summary: "" }, question],
      [...changed, { type: "compaction_summary", summary: "unverified" }, question],
    ]) {
      assert.equal((await send(loader, input)).status, 400)
    }
    assert.equal(sent.length, 3)
    const resumed = [...changed, question, rules]
    const response = await send(loader, resumed, { "x-codex-turn-state": "stale" })
    assert.equal(response.status, 200, await response.text())
    const first = sent[3]
    assert.notEqual(first.prompt_cache_key, sent[2].prompt_cache_key)
    assert.deepEqual(first.input.map(item => item.role), ["user", "developer"])
    assert.match(first.input[0].content, /RULE keep.*phase complete.*next request/s)
    assert.equal((await send(loader, resumed)).status, 200)
    assert.equal(sent[4].prompt_cache_key, first.prompt_cache_key)
    const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    const restarted = await plugin.auth.loader(async () => ({ type: "api", key }))
    const more = heavyHistory(3, 8).slice(5, -1)
    assert.equal((await send(restarted, [...resumed, ...more])).status, 200)
    assert.equal(sent[5].prompt_cache_key, first.prompt_cache_key)
    assert.deepEqual(sent[5].input, [...first.input, ...more])
  }, {}, key)
})

test("压缩后的工具回传遇到 SSE 首帧上限可交接一次，再次压缩后仍复用新会话", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      if (sent.length === 2 || sent.length >= 5) {
        return new Response(event("response.failed", { response: { error: { message: CALL_LIMIT } } }), {
          headers: { "content-type": "text/event-stream" },
        })
      }
      return Response.json({ status: "completed", output: [] })
    }
    const compact = async input => {
      const response = await send(loader, [...input, { type: "compaction_trigger" }], {}, { tools: [], stream: false })
      return { type: "compaction_summary", summary: (await response.json()).output[0].content[0].text }
    }
    const history = conversation(16)
    await send(loader, history)
    const tools = heavyHistory(3, 8).slice(1, -1)
    const input = [await compact(history), ...tools.slice(0, 2)]
    assert.equal((await send(loader, input)).status, 200)
    assert.notEqual(sent[2].prompt_cache_key, sent[1].prompt_cache_key)
    assert.match(JSON.stringify(sent[2].input), /question 0/)
    assert.deepEqual(sent[2].input.slice(-3, -1), tools.slice(0, 2))
    assert.match(sent[2].input.at(-1).content, /交接摘要/)
    const next = [await compact(input), ...tools.slice(2, 4)]
    assert.equal((await send(loader, next)).status, 200)
    assert.equal(sent[3].prompt_cache_key, sent[2].prompt_cache_key)
    assert.deepEqual(sent[3].input.slice(-2), tools.slice(2, 4))
    assert.equal((await send(loader, [...next, ...tools.slice(4)])).status, 400)
    assert.equal(sent.length, 6)
    assert.notEqual(sent[5].prompt_cache_key, sent[4].prompt_cache_key)
  })
})

test("工具回传缺少任务和压缩摘要时触限只返回错误", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return jsonError(CALL_LIMIT)
    }
    const tools = heavyHistory(2, 8).slice(1, -1)
    for (const input of [tools, [{ type: "compaction_summary", summary: "" }, ...tools]]) {
      const result = await send(loader, input)
      assert.equal(result.status, 400)
      assert.match((await result.json()).error.message, /新会话/)
    }
    assert.equal(calls, 2)
  })
})

test("上限发生在环境通知或摘要末尾时不把它当成用户请求或工具结果", async () => {
  for (const limit of [CALL_LIMIT, TURN_LIMIT]) {
    await withPlugin(async ({ loader }) => {
      const sent = []
      globalThis.fetch = async (_url, init) => {
        sent.push(parseBody(init))
        return jsonError(limit)
      }
      const history = heavyHistory(18, 20).slice(0, -1)
      const wrappers = ["<environment_context>shell</environment_context>", "<skills_instructions>skills</skills_instructions>",
        "Another language model started to solve this problem and produced a summary", "Context handoff (full_thread_summary)"]
      for (const content of wrappers) {
        const response = await send(loader, [...history, { role: "user", content }])
        assert.equal(response.status, 400)
        assert.match((await response.json()).error.message, /新会话/)
      }
      assert.equal(sent.length, wrappers.length)
      assert.equal(new Set(sent.map(body => body.prompt_cache_key)).size, 1)
    })
  }
})

test("敏感内容拦截原会话重试一次，并保持出站脱敏", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return seen.length === 1 ? jsonError(SENSITIVE_BLOCK) : Response.json({ status: "completed", output: [] })
    }
    const apiSecret = ["api", "secret", "1234"].join("-")
    const bearerSecret = ["bearer", "secret", "1234"].join("-")
    const opaqueToken = "opaque" + "LongToken" + "abcdef" + "1234567890"
    const response = await send(
      loader,
      [{ role: "user", content: "token=" + apiSecret + " and Bearer " + bearerSecret + " plus " + opaqueToken }],
      { "session-id": "sensitive-session" },
      { metadata: { note: "client_secret=" + apiSecret } },
    )
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    assert.equal(seen[0].headers.get("session-id"), seen[1].headers.get("session-id"))
    assert.equal(JSON.stringify(seen[0].body).includes(opaqueToken), true)
    assert.equal(JSON.stringify(seen[1].body).includes(opaqueToken), false)
    for (const entry of seen) {
      const text = JSON.stringify(entry.body)
      assert.equal(text.includes(apiSecret), false)
      assert.equal(text.includes(bearerSecret), false)
    }
  }, {}, "pirten-test-key")
})

test("认证头拦截按敏感内容重试一次，首次出站即清除认证头代码", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    const authHeaderBlock = "Magpie Pirten 长程 LongRun: 当前请求包含接口认证头代码（如 Authorization: Bearer ...），为避免隐私与合规校验冲突，平台不转发含认证头代码的请求"
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return seen.length === 1 ? jsonError(authHeaderBlock) : Response.json({ status: "completed", output: [] })
    }
    const tokenSecret = ["token", "secret", "1234"].join("-")
    const opaqueToken = "opaque" + "HeaderToken" + "abcdef" + "1234567890"
    const content = "before\nAuthorization: Bearer " + tokenSecret + "\nheaders.set('Proxy-Authorization',\n  'Bearer " + tokenSecret + "')\nafter " + opaqueToken
    const response = await send(loader, [{ role: "user", content }], { "session-id": "auth-header-session" })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    for (const body of seen) {
      const text = JSON.stringify(body)
      assert.equal(/authorization["']?\s*[:=]/i.test(text), false)
      assert.equal(/\bbearer\b/i.test(text), false)
      assert.equal(text.includes(tokenSecret), false)
    }
    assert.equal(JSON.stringify(seen[0]).includes(opaqueToken), true)
    assert.equal(JSON.stringify(seen[1]).includes(opaqueToken), false)
  }, {}, "pirten-test-key")
})

test("插件选项可配置脱敏规则，自定义规则先于内置规则执行", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const response = await send(loader, [{ role: "user", content: "route ops-key=topsecret and token=abc123" }])
    assert.equal(response.status, 200)
    const text = JSON.stringify(seen[0])
    assert.equal(text.includes("ops-key"), false)
    assert.equal(text.includes("topsecret"), false)
    assert.equal(text.includes("[CUSTOM_ROUTE]"), true)
    assert.equal(text.includes("token"), false)
  }, {
    redactPatterns: [{ label: "ROUTE", pattern: "ops-key=\\S+", flags: "gi", replacement: "[CUSTOM_ROUTE]" }],
  }, "pirten-test-key")
})

test("连续报错后重新压缩仍保留已执行的脱敏和引用清理", async () => {
  await withPlugin(async ({ loader }) => {
    const marker = "sampleLongToken" + "ab1".repeat(5)
    const failures = [SENSITIVE_BLOCK, "历史上下文引用无效", CONTEXT_LIMIT]
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init).input)
      return failures.length ? jsonError(failures.shift()) : Response.json({ status: "completed", output: [] })
    }
    const input = [...conversation(30), { role: "user", content: "latest " + marker + " pirten_ref:v1:old" }]
    const response = await send(loader, input)
    assert.equal(response.status, 200)
    assert.equal(sent.length, 4)
    assert.ok(JSON.stringify(sent[0]).includes(marker))
    for (const attempt of sent.slice(1)) assert.ok(!JSON.stringify(attempt).includes(marker))
    for (const attempt of sent.slice(2)) assert.ok(!JSON.stringify(attempt).includes("pirten_ref:v1:"))
    assert.equal(countModelTurns(sent.at(-1)), 15)
  })
})

test("敏感拦截只重试有变化的正文，仍失败时只报告本地规则、位置和长度", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return jsonError(SENSITIVE_BLOCK)
    }
    const secret = "sk-" + "examplevalue"
    const opaque = "opaque" + "xyz".repeat(8)
    const response = await send(loader, [{ role: "user", content: "check " + secret + " " + opaque }], {}, {
      metadata: { "private-field": secret },
    })
    assert.equal(response.status, 400)
    const payload = await response.json()
    assert.equal(payload.error.code, "invalid_request")
    assert.match(payload.error.message, /sensitive_blocked/)
    assert.match(payload.error.message, /input\[0\]\.content KEY\(15\)/)
    assert.match(payload.error.message, /input\[0\]\.content OPAQUE\(30\)/)
    assert.doesNotMatch(payload.error.message, /private-field|examplevalue|opaquexyz/)
    assert.equal(calls, 2)
    const plain = await send(loader, "hello")
    assert.equal(plain.status, 400)
    assert.match((await plain.json()).error.message, /未命中.*误判/)
    assert.equal(calls, 3)
  })
})

test("同会话敏感恢复省略历史工具输出，跳过无效重试，保留当前工具结果和配对", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      sent.push(body)
      return JSON.stringify(body.input).includes("old evidence")
        ? jsonError(SENSITIVE_BLOCK) : Response.json({ status: "completed", output: [] })
    }
    const input = [
      { role: "developer", content: "keep constraints" },
      { role: "user", content: "inspect files" },
      { type: "function_call", name: "read", arguments: "{}", call_id: "old" },
      { type: "function_call_output", output: [{ type: "input_text", text: "old evidence" }], call_id: "old" },
      { role: "assistant", content: "inspection done" },
      { role: "user", content: "continue" },
      { type: "custom_tool_call", name: "run", input: "check", call_id: "new" },
      { type: "custom_tool_call_output", output: "current result", call_id: "new" },
    ]
    assert.equal((await send(loader, input)).status, 200)
    assert.equal(sent.length, 2)
    assert.equal(sent[0].prompt_cache_key, sent[1].prompt_cache_key)
    assertToolPairs(sent[1].input)
    assert.match(sent[1].input[3].output, /omitted/)
    assert.deepEqual(sent[1].input.toSpliced(3, 1), input.toSpliced(3, 1))
    assert.equal((await send(loader, [...input, { role: "assistant", content: "finished" }])).status, 200)
    assert.equal(sent.length, 3)
    assert.equal(sent[2].input[7].output, "current result")
    assert.doesNotMatch(JSON.stringify(sent[2]), /old evidence/)

    const extended = [...input, { role: "user", content: "more " + "x".repeat(28) }]
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      sent.push(body)
      return JSON.stringify(body.input).includes("x".repeat(28))
        ? jsonError(SENSITIVE_BLOCK) : Response.json({ status: "completed", output: [] })
    }
    assert.equal((await send(loader, extended)).status, 200)
    assert.equal((await send(loader, [...extended, { role: "assistant", content: "done" }])).status, 200)
    assert.equal(sent.length, 6)
    assert.doesNotMatch(JSON.stringify(sent[5]), /old evidence/)
    assert.equal(sent[5].input[7].output, "current result")

    const edited = structuredClone(extended)
    edited[3].output = "corrected evidence"
    await send(loader, edited)
    assert.equal(sent.at(-1).input[3].output, "corrected evidence")
    await send(loader, input, { "x-magpie-session": "another" })
    assert.deepEqual(sent.at(-1).input[3], input[3])
  })
})

test("敏感恢复保留最新请求的全部工具结果，单个长任务保留最后一组配对", async () => {
  await withPlugin(async ({ loader }) => {
    const group = id => [
      { type: "function_call", name: "read", arguments: "{}", call_id: id },
      { type: "function_call_output", output: id + " result", call_id: id },
    ]
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = parseBody(init).input
      return JSON.stringify(sent).includes("old result")
        ? jsonError(SENSITIVE_BLOCK) : Response.json({ status: "completed", output: [] })
    }
    const first = { role: "user", content: "start" }
    const latest = [{ role: "user", content: "follow up" }, ...group("first"), ...group("second")]
    assert.equal((await send(loader, [first, ...group("old"), ...latest])).status, 200)
    assert.deepEqual(sent.slice(-latest.length), latest)
    assert.equal((await send(loader, [first, ...group("old"), ...group("recent")])).status, 200)
    assert.deepEqual(sent.slice(-2), group("recent"))
    assertToolPairs(sent)
  })
})

test("强脱敏后仍被拦截时，省略检查点内的旧工具输出，后续重试保留恢复结果", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    const failures = [SENSITIVE_BLOCK, SENSITIVE_BLOCK, "历史上下文引用无效"]
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return failures.length ? jsonError(failures.shift()) : Response.json({ status: "completed", output: [] })
    }
    const marker = "example" + "abc".repeat(9)
    const items = [
      { role: "user", content: "keep request" },
      { type: "function_call", name: "read", arguments: "{}", call_id: "old" },
      { type: "function_call_output", call_id: "old", output: "old evidence" },
    ]
    const archive = CHECKPOINT_HEADER + items.map(item => JSON.stringify({ item })).join("\n") + CHECKPOINT_FOOTER
    const response = await send(loader, [
      { role: "user", content: [{ type: "input_text", text: archive }] },
      { role: "user", content: "continue " + marker },
    ])
    assert.equal(response.status, 200)
    assert.equal(sent.length, 4)
    assert.equal(new Set(sent.map(body => body.prompt_cache_key)).size, 1)
    assert.ok(sent[1].input[0].content[0].text.includes("old evidence"))
    for (const body of sent.slice(2)) {
      const text = body.input[0].content[0].text
      assert.ok(text.startsWith(CHECKPOINT_HEADER) && text.endsWith(CHECKPOINT_FOOTER))
      assert.ok(text.includes("keep request"))
      assert.ok(!text.includes("old evidence") && !JSON.stringify(body).includes(marker))
      assertToolPairs(text.slice(CHECKPOINT_HEADER.length, -CHECKPOINT_FOOTER.length).split("\n").map(row => JSON.parse(row).item))
    }
  })
})

test("会话级敏感拦截先强脱敏并清理旧工具输出，再有上限地轮换上游会话续跑", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    let frozenAlias = ""
    globalThis.fetch = async (_url, init) => {
      const headers = new Headers(init.headers)
      const body = parseBody(init)
      seen.push({ headers, body })
      const currentAlias = headers.get("session-id")
      if (!frozenAlias) frozenAlias = currentAlias
      if (currentAlias === frozenAlias) return jsonError(SENSITIVE_SESSION_BLOCK)
      return Response.json({ status: "completed", output: [] })
    }
    const opaqueToken = "opaque" + "SessionToken" + "abcdef" + "1234567890"
    const input = [
      { role: "user", content: "inspect config" },
      { type: "function_call", name: "read", arguments: "{}", call_id: "old" },
      { type: "function_call_output", output: "old sensitive evidence", call_id: "old" },
      { role: "assistant", content: "done" },
      { role: "user", content: "continue with " + opaqueToken },
    ]
    const response = await send(loader, input, {
      "session-id": "session-frozen-recovery",
      "x-codex-turn-state": "stale-turn-state",
    })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    assert.notEqual(seen[0].headers.get("session-id"), seen[1].headers.get("session-id"))
    assert.equal(seen[1].headers.get("x-codex-turn-state"), null)
    assert.equal(JSON.stringify(seen[0].body).includes(opaqueToken), true)
    assert.equal(JSON.stringify(seen[1].body).includes(opaqueToken), false)
    assert.doesNotMatch(JSON.stringify(seen[1].body), /old sensitive evidence/)
    assert.match(seen[1].body.input[2].output, /omitted/)
    assertToolPairs(seen[1].body.input)

    const followup = await send(loader, [...input, { role: "assistant", content: "next" }, { role: "user", content: "ok" }], {
      "session-id": "session-frozen-recovery",
    })
    assert.equal(followup.status, 200)
    assert.equal(seen.length, 3)
    assert.equal(seen[2].headers.get("session-id"), seen[1].headers.get("session-id"))
    assert.doesNotMatch(JSON.stringify(seen[2].body), /old sensitive evidence/)
    assert.equal(JSON.stringify(seen[2].body).includes(opaqueToken), false)
  })
})

test("已有会话遭会话级敏感冻结时，干净的后续请求也能轮换新会话恢复", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    let frozenAlias = ""
    globalThis.fetch = async (_url, init) => {
      const headers = new Headers(init.headers)
      seen.push({ headers, body: parseBody(init) })
      if (seen.length === 1) {
        frozenAlias = headers.get("session-id")
        return Response.json({ status: "completed", output: [] })
      }
      if (headers.get("session-id") === frozenAlias) return jsonError(SENSITIVE_SESSION_BLOCK)
      return Response.json({ status: "completed", output: [] })
    }
    assert.equal((await send(loader, "first turn", { "session-id": "reused-frozen" })).status, 200)
    const second = await send(loader, "clean retry", { "session-id": "reused-frozen" })
    assert.equal(second.status, 200)
    assert.equal(seen.length, 3)
    assert.equal(seen[1].headers.get("session-id"), frozenAlias)
    assert.notEqual(seen[2].headers.get("session-id"), frozenAlias)
  })
})

test("会话级敏感拦截轮换严格受限：新会话无变化不盲换，持续拦截最多轮换 1 次并返回诊断", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return jsonError(SENSITIVE_SESSION_BLOCK)
    }

    const plain = await send(loader, "hello", { "session-id": "brand-new-plain" })
    assert.equal(plain.status, 400)
    const plainPayload = await plain.json()
    assert.equal(plainPayload.error.code, "invalid_request")
    assert.match(plainPayload.error.message, /sensitive_blocked.*会话级敏感拦截.*账号未受影响/)
    assert.match(plainPayload.error.message, /未命中.*误判/)
    assert.doesNotMatch(plainPayload.error.message, /轮换上游会话重试 1 次/)
    assert.equal(seen.length, 1)

    const secret = "sk-" + "examplevalue"
    const opaque = "opaque" + "xyz".repeat(8)
    const capped = await send(loader, [{ role: "user", content: "check " + secret + " " + opaque }], {
      "session-id": "brand-new-opaque",
    })
    assert.equal(capped.status, 400)
    const cappedPayload = await capped.json()
    assert.equal(cappedPayload.error.code, "invalid_request")
    assert.match(cappedPayload.error.message, /sensitive_blocked.*会话级敏感拦截.*账号未受影响/)
    assert.match(cappedPayload.error.message, /轮换上游会话重试 1 次/)
    assert.match(cappedPayload.error.message, /input\[0\]\.content KEY\(15\)/)
    assert.match(cappedPayload.error.message, /input\[0\]\.content OPAQUE\(30\)/)
    assert.doesNotMatch(cappedPayload.error.message, /examplevalue|opaquexyz/)
    assert.equal(seen.length, 3)
    assert.notEqual(seen[1].headers.get("session-id"), seen[2].headers.get("session-id"))
  })
})

test("SSE 错误事件中的会话级敏感拦截同样触发强脱敏并轮换会话", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      const headers = new Headers(init.headers)
      seen.push({ headers, body: parseBody(init) })
      if (seen.length === 1) {
        const sse = `event: response.failed\ndata: ${JSON.stringify({
          type: "response.failed",
          response: { error: { type: "invalid_request_error", message: SENSITIVE_SESSION_BLOCK } },
        })}\n\n`
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      return Response.json({ status: "completed", output: [] })
    }
    const opaque = "opaque" + "StreamSecret" + "1234567890"
    const response = await send(loader, [{ role: "user", content: "check " + opaque }], { "session-id": "sse-session-frozen" })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    assert.notEqual(seen[0].headers.get("session-id"), seen[1].headers.get("session-id"))
    assert.equal(JSON.stringify(seen[1].body).includes(opaque), false)
  })
})

test("上游企业或版权限制内容 400 只提示会话冻结，不轮换 alias 重试", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return jsonError(RESTRICTED_CONTENT_BLOCK)
    }
    const response = await send(loader, [{ role: "user", content: "inspect project" }], {
      "session-id": "restricted-session",
    })
    assert.equal(response.status, 400)
    const payload = await response.json()
    assert.equal(payload.error.code, "invalid_request")
    assert.match(payload.error.message, /restricted_content/)
    assert.match(payload.error.message, /冻结/)
    assert.match(payload.error.message, /不会轮换 alias/)
    assert.equal(seen.length, 1)
  })
})

test("SSE 错误事件中的企业版权限制内容同样只提示会话冻结，不轮换 alias", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(new Headers(init.headers).get("session-id"))
      const sse = `event: response.failed\ndata: ${JSON.stringify({
        type: "response.failed",
        response: { error: { type: "invalid_request_error", message: RESTRICTED_CONTENT_BLOCK } },
      })}\n\n`
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    const response = await send(loader, [{ role: "user", content: "inspect" }], {
      "session-id": "restricted-sse-session",
    })
    assert.equal(response.status, 400)
    assert.match((await response.json()).error.message, /不会轮换 alias/)
    assert.equal(seen.length, 1)
  })
})

test("内容守卫 block 模式在本地拦截企业版权内容和自定义域名，绝不访问上游", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return Response.json({ status: "completed", output: [] })
    }
    const response = await send(loader, [{
      role: "user",
      content: "Copyright 2026 Example Corp. All rights reserved. connect acme.internal ticket INTERNAL-42",
    }], { "session-id": "content-guard-block" })
    assert.equal(response.status, 400)
    const payload = await response.json()
    assert.equal(payload.error.code, "invalid_request")
    assert.match(payload.error.message, /本地/)
    assert.match(payload.error.message, /input\[0\]\.content COPYRIGHT\(/)
    assert.match(payload.error.message, /input\[0\]\.content GUARD_TERM\(13\)/)
    assert.match(payload.error.message, /input\[0\]\.content CUSTOM\(/)
    assert.equal(payload.error.message.includes("acme.internal"), false)
    assert.equal(payload.error.message.includes("Copyright 2026"), false)
    assert.equal(calls, 0)
  }, {
    contentGuardMode: "block",
    contentGuardTerms: ["acme.internal"],
    contentGuardPatterns: ["INTERNAL-[0-9]+"],
  })
})

test("内容守卫 redact 模式在发送前清除误触内容且不引入双花括号占位符", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const response = await send(loader, [{
      role: "user",
      content: "keep this task. Copyright 2026 Example Corp. All rights reserved. connect acme.internal",
    }], { "session-id": "content-guard-redact" })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 1)
    const text = JSON.stringify(seen[0])
    for (const marker of [
      "Copyright 2026 Example Corp. All rights reserved.",
      "acme.internal",
    ]) {
      assert.equal(text.includes(marker), false, marker)
    }
    assert.equal(text.includes("{{"), false)
    assert.match(text, /keep this task/)
  }, {
    contentGuardMode: "redact",
    contentGuardTerms: ["acme.internal"],
  })
})

test("100 轮后以交接摘要和新请求开场，不带旧回复和检查点", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ headers: new Headers(init.headers), body: parseBody(init) })
      return seen.length === 1 ? jsonError(TURN_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const response = await send(loader, [...conversation(40), { role: "user", content: "下一阶段" }], { "session-id": "turn-session" })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    assert.notEqual(seen[0].headers.get("session-id"), seen[1].headers.get("session-id"))
    assert.equal(countModelTurns(seen[1].body.input), 0)
    assert.match(JSON.stringify(seen[1].body.input), /answer 39/)
    assert.doesNotMatch(JSON.stringify(seen[1].body.input), /<magpie-pirten-longrun-checkpoint>/)
  })
})

test("长工具历史后追加固定指令和新任务，首次和 100 轮重试均能裁剪旧段", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      const { input } = parseBody(init)
      seen.push(input)
      if (seen.length === 1 || countModelTurns(input) >= 100) {
        return jsonError("当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）")
      }
      return Response.json({ status: "completed", output: [] })
    }
    const tail = [
      { role: "developer", content: "Keep the current project." },
      { role: "developer", content: "Run the checks." },
      { role: "user", content: "Continue the task." },
      { role: "developer", content: "<current_time_reminder>now</current_time_reminder>" },
    ]
    const response = await send(loader, [...heavyHistory(120), ...tail])
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    for (const [index, input] of seen.entries()) {
      assert.ok(countModelTurns(input) <= (index === 0 ? 16 : 0))
      assert.ok(estimateTokens(input) <= 212_500)
      assert.deepEqual(input.filter(item => item.role === "developer"), tail.filter(item => item.role === "developer"))
      assert.match(JSON.stringify(input), /Continue the task/)
      assert.match(JSON.stringify(input), /RULE keep/)
      assertToolPairs(input)
    }
  })
})

test("固定指令两侧分别不足 90 轮时，整体仍按轮数和预算折叠", async () => {
  await withPlugin(async ({ loader }) => {
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = parseBody(init).input
      return Response.json({ status: "completed", output: [] })
    }
    const divider = { role: "developer", content: "Keep this instruction in place." }
    const recent = conversation(48)
    await send(loader, [...heavyHistory(82), divider, ...recent])
    assert.ok(countModelTurns(sent) < 90)
    assert.ok(estimateTokens(sent) <= 212_500)
    assert.deepEqual(sent.slice(-30), recent.slice(-30))
    assert.ok(sent.findIndex(item => item.content === divider.content) > 0)
    assert.ok(JSON.stringify(sent[0]).includes("RULE keep"))
    assertToolPairs(sent)
  })
})

test("固定指令插入调用和结果之间时，折叠与裁剪保留完整调用组", async () => {
  await withPlugin(async ({ loader }) => {
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = parseBody(init).input
      return Response.json({ status: "completed", output: [] })
    }
    const pair = [
      { type: "function_call", name: "read", call_id: "cross", arguments: "{}" },
      { role: "developer", content: "Keep this instruction in place." },
      { type: "function_call_output", call_id: "cross", output: "result" },
    ]
    await send(loader, [...conversation(10), ...pair, ...heavyHistory(105), { role: "assistant", content: "still folding" }])
    const start = sent.findIndex(item => item.call_id === "cross")
    assert.ok(start >= 0)
    assert.deepEqual(sent.slice(start, start + pair.length), pair)
    assert.ok(countModelTurns(sent) < 90)
    assert.ok(estimateTokens(sent) <= 212_500)
    assertToolPairs(sent)
  })
})

test("跨指令历史缺少工具结果时本地报错，补齐后归档且保留固定指令", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      const { input } = parseBody(init)
      seen.push(input)
      if (countModelTurns(input) >= 100) return jsonError(TURN_LIMIT)
      return Response.json({ status: "completed", output: [] })
    }
    const history = conversation(100, index => [
      { type: "function_call", name: "read", call_id: "c" + index, arguments: "{}" },
      { role: "developer", content: "Rule " + index },
      { type: "function_call_output", call_id: "c" + index, output: "result " + index },
    ])
    const pending = [{ ...history[0], call_id: "open" }, { role: "developer", content: "Final rule" }]
    const blocked = await send(loader, history.concat(pending))
    assert.equal(blocked.status, 400)
    assert.match((await blocked.json()).error.message, /工具结果/)
    assert.equal(seen.length, 0)
    const complete = pending.concat({ type: "function_call_output", call_id: "open", output: "actual result" })
    const response = await send(loader, history.concat(complete))
    assert.equal(response.status, 200)
    for (const input of seen) {
      assert.ok(countModelTurns(input) < 90)
      assert.deepEqual(input.slice(-3), complete)
      assertToolPairs(input)
      assert.deepEqual(input.filter(item => item.role === "developer"), history.concat(pending).filter(item => item.role === "developer"))
      assert.match(JSON.stringify(input), /c0.*Rule 0.*result 0/)
    }
  })
})

test("追加历史复用折叠或预算裁剪后的前缀，修改旧消息或再次触界时重建", async () => {
  await withPlugin(async ({ loader }) => {
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = parseBody(init).input
      return Response.json({ status: "completed", output: [] })
    }
    for (const original of [
      conversation(100),
      [...heavyHistory(46, 30000), { role: "assistant", content: "still folding" }],
      [...heavyHistory(105), { role: "assistant", content: "still folding" }],
    ]) {
      await send(loader, original)
      const prefix = JSON.stringify(sent)
      const extra = conversation(2)
      await send(loader, original.concat(extra))
      assert.ok(JSON.stringify(sent.slice(0, -extra.length)) === prefix)
      assert.deepEqual(sent.slice(-extra.length), extra)
      const edited = [{ role: "user", content: "REVISED_TASK" }, ...original.slice(1)]
      await send(loader, edited.concat(extra))
      assert.ok(JSON.stringify(sent).includes("REVISED_TASK"))
      await send(loader, edited.concat(extra, conversation(100)))
      assert.ok(countModelTurns(sent) < 90)
      assert.ok(estimateTokens(sent) <= 212_500)
      assertToolPairs(sent)
    }
  })
})

test("批量 Codex 会话共享前置固定指令，记忆等会话上下文后置且保持对话顺序", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init).input)
      return Response.json({ status: "completed", output: [] })
    }
    const fixed = [
      { role: "developer", content: "PONYTAIL MODE ACTIVE — level: full" },
      { role: "developer", content: "<t3_code_orchestration_01>\nfixed orchestration\n</t3_code_orchestration_01>" },
      { role: "developer", content: "<t3_code_tools>\nfixed tools\n</t3_code_tools>" },
    ]
    const build = (tag) => [
      { role: "developer", content: `## Memory\n${tag} specific memory` },
      { role: "developer", content: `<developer_instructions>${tag} instructions</developer_instructions>` },
      { role: "developer", content: `<multi_agent_role>${tag}</multi_agent_role>` },
      { role: "developer", content: `<t3_code_runtime>${tag} runtime</t3_code_runtime>` },
      ...fixed,
      { role: "user", content: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>keep</INSTRUCTIONS>" },
      { role: "user", content: `task ${tag}` },
      { role: "assistant", content: `answer ${tag}` },
      { role: "developer", content: `<current_time_reminder>${tag}</current_time_reminder>` },
    ]
    await send(loader, build("A"), { "x-magpie-session": "batch-A" })
    await send(loader, build("B"), { "x-magpie-session": "batch-B" })
    assert.equal(sent.length, 2)
    const agents = { role: "user", content: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>keep</INSTRUCTIONS>" }
    assert.deepEqual(sent[0].slice(0, 4), [...fixed, agents])
    assert.deepEqual(sent[1].slice(0, 4), [...fixed, agents])
    assert.equal(JSON.stringify(sent[0].slice(0, 4)), JSON.stringify(sent[1].slice(0, 4)))
    assert.match(sent[0][4].content, /A specific memory/)
    assert.match(sent[1][4].content, /B specific memory/)
    const taskIndex = sent[0].findIndex((item) => item.content === "task A")
    assert.equal(taskIndex, 8)
    assert.equal(sent[0].findIndex((item) => item.content === "answer A"), taskIndex + 1)
    assert.match(sent[0].at(-1).content, /current_time_reminder/)
    assert.match(sent[1].at(-1).content, /current_time_reminder/)
    assert.deepEqual(sent[0].slice(taskIndex, taskIndex + 2).map((item) => item.content), [
      "task A",
      "answer A",
    ])
  })
})

test("预算裁剪保留 15 轮后，连续追加的可复用前缀占输入至少 95%（含首包）", async () => {
  await withPlugin(async ({ loader }) => {
    let previous
    let total = 0
    let reusable = 0
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      const serialized = JSON.stringify([body.instructions, body.tools, ...body.input])
      total += estimateTokens(serialized)
      if (body.prompt_cache_key && body.prompt_cache_key === previous?.key && serialized.startsWith(previous.prefix)) {
        reusable += estimateTokens(previous.prefix)
      }
      previous = { key: body.prompt_cache_key, prefix: serialized.slice(0, -1), input: body.input }
      return Response.json({ status: "completed", output: [] })
    }
    const history = heavyHistory(15, 13_000).slice(0, -1)
    const failed = history.find(item => item.call_id === "c_5" && item.output)
    failed.output = "Process exited with code 1\n" + failed.output
    const extra = heavyHistory(30, 1_000).slice(1, -1).map(item => ({ ...item, call_id: "next_" + item.call_id }))
    assert.equal((await send(loader, history)).status, 200)
    assert.equal(countModelTurns(previous.input), 15)
    assert.ok(previous.input.some(item => item.output === failed.output))
    assert.deepEqual(previous.input.slice(-6), history.slice(-6))
    for (let end = 2; end <= extra.length; end += 2) {
      assert.equal((await send(loader, history.concat(extra.slice(0, end)))).status, 200)
    }
    assert.ok(reusable / total >= 0.95, `${reusable}/${total}`)
    assertToolPairs(previous.input)
  }, { maxInputTokens: 50_000 })
})

test("重建检查点后按出站预览大小判断预算，达标段真正超限才交接", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init).input)
      return Response.json({ status: "completed", output: [] })
    }
    const input = heavyHistory(33, 18000)
    for (const item of input) {
      if (item.output) item.output = "Process exited with code 0\n" + item.output + "\nEND"
    }
    const recent = input.slice(-7)
    await send(loader, input.slice(0, 39))
    await send(loader, input)
    const [short, first] = sent
    assert.deepEqual(short, input.slice(0, 39))
    assertToolPairs(first)
    assert.deepEqual(first.slice(-7), recent)
    const result = first.find(item => item.type === "function_call_output")
    assert.ok(result.output.length < 4000)
    assert.match(result.output, /^Process exited with code 0\nOUT-\d+:.*excerpted.*END$/s)
    const extra = heavyHistory(26, 18000).slice(1, -1).map(item => ({ ...item, call_id: "new_" + item.call_id }))
    await send(loader, input.concat(extra.slice(0, 2)))
    assert.deepEqual(sent[2].slice(0, -2), first)
    const withinBudget = extra.slice(0, 20)
    assert.ok(estimateTokens(first.concat(withinBudget)) < 170_000)
    await send(loader, input.concat(withinBudget))
    assert.ok(compareOutboundPrefix(...[first, sent[3]].map(input => fingerprintOutboundPrefix({ input }))).prefixStable)
    assert.ok(estimateTokens(first.concat(extra)) > 170_000)
    await send(loader, input.concat(extra))
    assert.equal(countModelTurns(sent[4]), 1)
    assert.deepEqual(sent[4].slice(-3, -1), extra.slice(-2))
    assert.ok(estimateTokens(sent[4]) <= 170_000)
    assertToolPairs(sent[4])
    const headers = { "x-magpie-session": "preview-edits" }
    await send(loader, input, headers)
    const edited = input.map(item => item.call_id === result.call_id && item.output
      ? { ...item, output: item.output.replace("code 0", "code 1") } : item)
    await send(loader, edited, headers)
    assert.ok(sent[5].some(item => item.call_id === result.call_id && item.output?.includes("excerpted")))
    assert.ok(sent[6].some(item => item.call_id === result.call_id && item.output === edited.find(e => e.call_id === result.call_id && e.output).output))
    const sameLength = input.map(item => item.call_id === result.call_id && item.output
      ? { ...item, output: item.output.replace("OUT-", "EDT-") } : item)
    await send(loader, sameLength, headers)
    const sameResult = sent.at(-1).find(item => item.type === "function_call_output")
    assert.equal(sameResult.output.includes("excerpted"), true)
    assert.equal(sameResult.call_id, "c_14")
    assert.ok(sameResult.output.startsWith("Process exited with code 0\nEDT-"))
  }, { maxInputTokens: 170_000 })
})

test("等长编辑成功工具输出后缓存预览立即失效", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init).input)
      return Response.json({ status: "completed", output: [] })
    }
    const input = heavyHistory(33, 18000)
    for (const item of input) {
      if (item.output) item.output = "Process exited with code 0\n" + item.output + "\nEND"
    }
    await send(loader, input)
    const edited = input.map(item => item.call_id === "c_14" && item.output
      ? { ...item, output: item.output.replace("OUT-", "EDT-") } : item)
    await send(loader, edited)
    const result = sent[1].find(item => item.type === "function_call_output")
    assert.equal(result.call_id, "c_14")
    assert.ok(result.output.includes("excerpted"))
    assert.ok(result.output.startsWith("Process exited with code 0\nEDT-"))
  }, { maxInputTokens: 170_000 })
})

test("折叠后仅预览纯文本成功结果，保留失败诊断、元数据、最新一组并行调用和前置历史", async () => {
  await withPlugin(async ({ loader }) => {
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = parseBody(init).input
      return Response.json({ status: "completed", output: [] })
    }
    const blocks = [
      { type: "input_text", text: "Script completed\nBEGIN" },
      { type: "input_text", text: "x".repeat(9000) },
      { type: "input_text", text: "y".repeat(9000) + "END" },
    ]
    const call = id => ({ type: "custom_tool_call", call_id: id, name: "exec", input: "check" })
    const output = (id, props) => ({ type: "custom_tool_call_output", call_id: id, output: blocks, ...props })
    const before = [call("early"), output("early"), { role: "developer", content: "Fixed instruction" }]
    const protectedItems = [
      call("bad"), output("bad", { status: "failed" }),
      call("exit"), output("exit", { output: "Script completed\n" + "z".repeat(9000) + "\n  Process exited with code 1\n" + "v".repeat(9000) }),
      call("trace"), output("trace", { output: [...blocks, { type: "input_text", text: "  TypeError: check failed" }] }),
      call("ambiguous"), output("ambiguous", { output: "Script completed with errors\n" + "x".repeat(18000) }),
      call("cross"), { role: "developer", content: "Preserve the whole call" }, output("cross"),
      call("unknown"), output("unknown", { output: "z".repeat(18000) }),
      call("structured"), output("structured", { output: [...blocks, { type: "input_text", text: "keep", annotations: [] }] }),
    ]
    const tail = [call("a"), call("b"), output("a"), output("b"), ...conversation(2)]
    const history = [
      ...before, ...conversation(82),
      call("one"), output("one", { id: "original-id" }), call("two"), output("two"),
      ...protectedItems, ...tail,
    ]
    await send(loader, history)
    assert.deepEqual(sent.slice(0, before.length), before)
    for (const item of protectedItems.concat(tail)) {
      const actual = sent.find(entry => entry.type === item.type && entry.call_id === item.call_id && entry.role === item.role
        && (!item.role || entry.content === item.content))
      assert.ok(JSON.stringify(actual) === JSON.stringify(item), item.call_id || item.role)
    }
    assertToolPairs(sent)
    const preview = sent.find(item => item.id === "original-id")
    assert.equal(preview.call_id, "one")
    assert.equal(preview.output.length, 1)
    assert.match(preview.output[0].text, /^Script completed\nBEGIN.*excerpted.*END$/s)
  })
})

test("工具预览识别完整命令结果头，保留字符边界，收益不足时沿用原文", async () => {
  await withPlugin(async ({ loader }) => {
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = parseBody(init).input
      return Response.json({ status: "completed", output: [] })
    }
    const header = "Chunk ID: abcdef\nWall time: 0.5 seconds\nProcess exited with code 0\nOutput:\n"
    const call = { type: "function_call", name: "exec_command", call_id: "chunk", arguments: "{}" }
    const history = [...conversation(88), { role: "user", content: "inspect" }, call]
    for (const length of [14000, 30000]) {
      const output = header.padEnd(1499, "x") + "😀" + "v".repeat(length) + "😀" + "z".repeat(999)
      await send(loader, [...history, { type: "function_call_output", call_id: "chunk", output }, ...conversation(3)])
      const result = sent.find(item => item.type === "function_call_output").output
      if (length === 14000) assert.ok(result === output)
      else {
        assert.ok(result.includes("excerpted") && result.startsWith(header) && result.endsWith("zzz"))
        assert.ok(result.isWellFormed())
      }
    }
    for (const count of [4, 5]) {
      const tools = heavyHistory(count, 8000).slice(1, -1)
      for (const item of tools) if (item.output) item.output = header + item.output
      await send(loader, [...conversation(80), ...tools, ...conversation(3)])
      const results = sent.filter(item => item.type === "function_call_output")
      assert.equal(results.length, count)
      for (const item of results) assert.equal(item.output.includes("excerpted"), count === 5)
    }
  })
})

test("超长单条消息裁剪后追加仍复用前缀，撤回重复指令后恢复原生指令", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init).input)
      return Response.json({ status: "completed", output: [] })
    }
    const first = { role: "user", content: "x".repeat(530_000) }
    await send(loader, [first])
    await send(loader, [first, { role: "user", content: "继续" }])
    assert.ok(sent[0][0].content === sent[1][0].content)

    const fixed = { role: "developer", content: "Keep the project constraints." }
    const history = [...conversation(1), fixed, ...conversation(89)]
    await send(loader, [...history, fixed])
    await send(loader, history)
    assert.ok(sent[3].some(item => item.content === fixed.content))
  })
})

test("Magpie 路由前仅改派 Pirten 编码子代理，保留各协议的工具和流式请求", async () => {
  const { magpie } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const hooks = await import(new URL(magpie.hooks, new URL("../", import.meta.url)))
  const middleware = await import(new URL(magpie.middleware, new URL("../", import.meta.url)))
  const options = { allowSubagents: true, subagentModel: "group/workers", subagentEffort: "high" }
  function route(body, kind = "subagent", config = options, extra = {}) {
    const protocol = body.messages ? "anthropic" : "responses"
    const ctx = { protocol, model: body.model, options: config, state: {}, ...extra }
    const marked = hooks.onRequest(structuredClone(body), { ...ctx, kind }) ?? body
    assert.equal(marked.model, body.model)
    return middleware.onRequest(structuredClone(marked), { ...ctx, reject(status, message) { throw Error(status + message) } }) ?? marked
  }
  const codex = { model: "pirten-longrun/" + MODEL, stream: true, input: conversation(1), tools: codingTools, reasoning: { effort: "persistent", summary: "auto" } }
  const claude = { model: "pirten-2/" + MODEL + "[1m]", stream: false, messages: conversation(1), tools: [{ name: "Agent" }] }
  assert.deepEqual(route(codex), { ...codex, model: options.subagentModel, reasoning: { effort: "high", summary: "auto" } })
  assert.deepEqual(route(claude), { ...claude, model: options.subagentModel, output_config: { effort: "high" } })
  for (const model of ["pirten/" + MODEL, "auto/" + MODEL, "group/auto-gpt-6-3-astra", MODEL,
    "pirten-longrun-plugin/" + MODEL, "pirten-3/" + MODEL, "auto/" + MODEL + ":high[1m]", "group/auto-gpt-6-3-astra:low"]) {
    assert.equal(route({ ...codex, model }).model, options.subagentModel)
  }
  assert.equal(route({ ...codex, client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_source: "subagent" }) } }, "").model, options.subagentModel)
  assert.deepEqual(route(codex, ""), codex)
  assert.throws(() => route(codex, "subagent", {}), /400/)
  assert.deepEqual(route(claude, "subagent", options, { protocol: "chat" }), { ...claude, model: options.subagentModel, reasoning_effort: "high" })
  for (const model of ["google/gemini", "other/" + MODEL, "group/workers"]) {
    assert.deepEqual(route({ ...codex, model }), { ...codex, model })
  }
  for (const thread_source of ["guardian_review", "thread_title"]) {
    const background = { ...codex, metadata: { thread_source } }
    assert.deepEqual(route(background, ""), background)
  }
  assert.equal(route(claude, "subagent", { allowSubagents: true }).model, "auto/deepseek-v4.1-flash")
  assert.throws(() => route(codex, "subagent", { ...options, subagentModel: "pirten/" + MODEL }), /400/)

  const t3 = { agent: "claude", session: "t3-session" }
  const inherited = { ...claude, model: "t3-thread" }
  assert.deepEqual(route(claude, "", options, t3), claude)
  assert.deepEqual(route(inherited, "", options, t3), inherited)
  assert.equal(route(inherited, "subagent", options, t3).model, options.subagentModel)
  assert.deepEqual(route(inherited, "subagent", options, { ...t3, session: "elsewhere" }), inherited)
  assert.deepEqual(route(inherited, "subagent", options, { ...t3, key: { id: "other" } }), inherited)
  const external = { ...claude, model: "other/model" }
  assert.deepEqual(route(external, "subagent", options, t3), external)
  assert.equal(route(inherited, "subagent", options, t3).model, options.subagentModel)
  assert.deepEqual(route(external, "", options, t3), external)
  assert.deepEqual(route(inherited, "subagent", options, t3), inherited)
})

test("T3 委派子代理在创建线程前使用 LongRun 的外部模型", async () => {
  const middleware = await import("../src/subagent-routing.mjs")
  const ctx = {
    protocol: "responses", agent: "codex", state: {}, options: { allowSubagents: true },
    provider: { id: "pirten-longrun" },
  }
  const args = { role: "review", mode: "async", isolation: "shared", title: "检查改动", task: "核对行为" }
  const item = {
    type: "function_call", namespace: "mcp__t3_code_direct", name: "delegate_task",
    call_id: "call_review", arguments: JSON.stringify(args),
  }
  const event = { type: "response.output_item.done", item }
  middleware.onProvider({ model: MODEL }, ctx)
  const sent = middleware.onEvent(structuredClone(event), ctx) ?? event
  assert.deepEqual(JSON.parse(sent.item.arguments), { ...args, target: { model: "auto/deepseek-v4.1-flash" } })
  for (const inherited of [{ model: "" }, { model: "t3-thread" }]) {
    const itemWithTarget = { ...item, arguments: JSON.stringify({ ...args, target: inherited }) }
    const routed = middleware.onEvent(structuredClone({ ...event, item: itemWithTarget }), ctx) ?? event
    assert.deepEqual(JSON.parse(routed.item.arguments), { ...args, target: { model: "auto/deepseek-v4.1-flash" } })
  }

  ctx.options = { allowSubagents: true, subagentModel: "group/workers", subagentEffort: "high" }
  middleware.onProvider({ model: MODEL }, ctx)
  const target = { model: "pirten-longrun/" + MODEL, options: { fastMode: false } }
  const explicit = { ...item, call_id: "call_custom", arguments: JSON.stringify({ ...args, target }) }
  const external = { ...args, target: { model: "other/model", options: { reasoningEffort: "low" } } }
  const untouched = [
    { ...item, arguments: JSON.stringify(external) },
    { ...item, arguments: JSON.stringify({ ...args, target: { providerInstanceId: "other" } }) },
    { ...item, namespace: "another_mcp" },
    { ...item, name: "spawn_agent" },
    { ...item, arguments: "{" },
  ]
  const response = { output: [explicit, ...untouched] }
  const completed = { type: "response.completed", response }
  const stream = middleware.onEvent(structuredClone(completed), ctx) ?? completed
  const json = middleware.onResponse(structuredClone(response), ctx) ?? response
  assert.deepEqual(JSON.parse(json.output[0].arguments), {
    ...args, target: { model: "group/workers", options: { fastMode: false, reasoningEffort: "high" } },
  })
  assert.deepEqual(json.output.slice(1), untouched)
  assert.deepEqual(stream.response, json)

  for (const [options, provider] of [[{ allowSubagents: true }, "external"], [{ allowSubagents: false }, "pirten-longrun"]]) {
    const state = {}
    middleware.onProvider({ model: MODEL }, { ...ctx, state, options, provider: { id: provider } })
    assert.equal(middleware.onEvent(structuredClone(event), { options, state }), undefined)
  }
})

test("子代理投递前检查 Magpie 分组、直连 API 与回落，失败时拒绝且不泄露任务", async () => {
  const hooks = await import("../src/subagent-hooks.mjs")
  const middleware = await import("../src/subagent-routing.mjs")
  await withPlugin(async ({ dir }) => {
    const plans = new Map([
      ["group/workers", ["external", "other"]],
      ["group/nested", ["external", "pirten-3"]],
      ["group/unknown", ["missing-provider"]],
      ["group/auto-deepseek-v4-1-flash", ["external"]],
      ["group/empty", []],
      ["group/limit", Array(64).fill("external")],
    ])
    const requests = []
    globalThis.fetch = async (url, init) => {
      const target = new URL(url)
      assert.equal(init.redirect, "error")
      assert.equal(init.body, undefined)
      if (target.pathname.startsWith("/v1/models/")) {
        const id = decodeURIComponent(target.pathname.slice(11))
        return id === "external/a" ? Response.json({ id, owned_by: "external" }) : new Response(null, { status: 404 })
      }
      assert.equal(target.pathname, "/v1/magpie/plan")
      const model = target.searchParams.get("model")
      requests.push(model)
      if (model === "group/down") throw new Error("offline")
      if (!plans.has(model)) return new Response(null, { status: 404 })
      return Response.json({ members: plans.get(model).map(provider => ({ provider })) })
    }
    const setup = async fallback => writeFile(join(dir, "providers.json"), JSON.stringify({ providers: [
      { id: "external", fallback }, { id: "proxy", chat: "https://free.pirten.com/v1/chat/completions" },
      { id: "pirten-3", models: ["third"] }, { id: "other", models: ["alternate"] },
    ] }))
    const route = async (subagentModel, model = "pirten-longrun/" + MODEL, extra = {}) => {
      const ctx = { options: { allowSubagents: true, subagentModel }, state: {}, kind: "subagent", model, ...extra }
      const body = { model, input: "private task" }
      const marked = await hooks.onRequest(body, ctx) ?? body
      return middleware.onRequest(marked, { ...ctx, reject: status => status }) ?? marked
    }
    await setup([])
    const previousClaudeDir = process.env.CLAUDE_CONFIG_DIR
    const previousAddr = process.env.MAGPIE_ADDR
    process.env.CLAUDE_CONFIG_DIR = dir
    process.env.MAGPIE_ADDR = "127.0.0.1:3425"
    hooks.setMagpieDirectory(dir)
    try {
      const expectModel = model => ({ model, input: "private task" })
      assert.deepEqual(await route("group/workers"), expectModel("group/workers"))
      assert.deepEqual(await route(undefined), expectModel("auto/deepseek-v4.1-flash"))
      assert.equal(await route("missing/none"), 400)
      assert.equal(await route("external/a", "third"), 400)
      assert.equal(await route("external/a", "unowned"), 400)
      assert.deepEqual(await route("external/a", "other/third"), expectModel("other/third"))
      assert.deepEqual(await route("external/a", "alternate"), expectModel("alternate"))
      for (const model of ["group/nested:high[1m]", "group/unknown", "group/down", "group/missing", "group/empty", "group/limit", "proxy/a"]) {
        assert.equal(await route(model), 400, model)
        assert.equal(await route("other/b", model), 400, model)
      }
      const t3 = { agent: "claude", session: "plan-session" }
      assert.equal(await route("other/b", "t3-thread", t3), 400)
      await route("other/b", "group/nested", { ...t3, kind: "" })
      assert.equal(await route("other/b", "t3-thread", t3), 400)
      assert.ok(requests.includes("group/nested"))
      await setup(["group/nested"])
      assert.equal(await route("external/a"), 400)
      assert.deepEqual(await route("external/a", "other/b"), expectModel("other/b"))
      await setup(["group/workers"])
      assert.deepEqual(await route("external/a"), expectModel("external/a"))
      const settings = join(dir, "settings.json")
      for (const codexSubagentModel of ["pirten-3/a", "group/nested", "lead"]) {
        await writeFile(settings, JSON.stringify({ codexSubagentModel }))
        assert.equal(await route("group/workers", "other/b", { agent: "codex" }), 400, codexSubagentModel)
        assert.deepEqual(await route("other/b", "other/b", t3), expectModel("other/b"))
      }
      const env = { ANTHROPIC_BASE_URL: "http://127.0.0.1:3425", CLAUDE_CODE_SUBAGENT_MODEL: "group/nested" }
      await writeFile(settings, JSON.stringify({ env }))
      assert.equal(await route("external/a", "pirten-3/a", t3), 400)
      await route("other/b", "other/b", { ...t3, kind: "" })
      assert.deepEqual(await route("other/b", "t3-thread", t3), expectModel("t3-thread"))
      await writeFile(join(dir, "settings.json"), JSON.stringify({ fallback: ["pirten-3/a"] }))
      assert.equal(await route("external/a"), 400)
      await writeFile(join(dir, "settings.json"), "{")
      assert.equal(await route("external/a"), 400)
    } finally {
      hooks.setMagpieDirectory(undefined)
      if (previousClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previousClaudeDir
      if (previousAddr === undefined) delete process.env.MAGPIE_ADDR
      else process.env.MAGPIE_ADDR = previousAddr
    }
  })
})

test("仅有网关子代理标记时，外部组失败后回落 LongRun 仍返回 400 且零出站", async () => {
  const hooks = await import("../src/subagent-hooks.mjs")
  const middleware = await import("../src/subagent-routing.mjs")
  const options = { allowSubagents: true, subagentModel: "group/workers" }
  await withPlugin(async ({ loader, dir }) => {
    let calls = 0
    globalThis.fetch = async () => { calls++; return Response.json({ status: "completed", output: [] }) }
    for (const model of ["pirten-longrun/" + MODEL, "group/custom", "other/model"]) {
      const ctx = { protocol: "responses", model, options, state: {} }
      const body = { model, input: conversation(1), tools: codingTools, instructions: "Work on code." }
      const marked = hooks.onRequest(structuredClone(body), { ...ctx, kind: "subagent" }) ?? body
      const routed = middleware.onRequest(structuredClone(marked), ctx) ?? marked
      const expected = model.startsWith("pirten-") ? options.subagentModel : model
      assert.deepEqual(routed, { ...body, model: expected })
      const attempt = id => middleware.onProvider(structuredClone(routed), { ...ctx, provider: { id } }) ?? routed
      assert.deepEqual(attempt("external"), routed)
      for (const provider of ["pirten", "pirten-2", "pirten-3-plugin"]) {
        assert.deepEqual(middleware.onAccount({ provider }, ctx), { skip: true })
      }
      assert.equal(middleware.onAccount({ provider: "other" }, ctx), undefined)
      for (const id of ["pirten-longrun", "pirten-longrun-plugin"]) {
        const fallback = attempt(id)
        assert.equal(fallback.input, undefined)
        const response = await send(loader, [], {}, { ...fallback, model: MODEL })
        assert.equal(response.status, 400)
        assert.match((await response.json()).error.message, /外部模型/)
      }
      assert.deepEqual(attempt("external"), routed)
      assert.equal(middleware.onProvider(body, { ...ctx, state: {}, provider: { id: "pirten-longrun" } }), undefined)
    }
    // Magpie rebuilds Responses from Chat / Messages and drops unknown top-level fields.
    for (const protocol of ["chat", "anthropic"]) {
      const ctx = { protocol, options, state: {}, provider: { id: "pirten-longrun" } }
      const body = { model: "pirten-longrun/" + MODEL, messages: conversation(1), stream: true }
      const marked = hooks.onRequest(body, { ...ctx, kind: "subagent" })
      const routed = middleware.onRequest(marked, ctx)
      const fallback = middleware.onProvider(routed, ctx)
      assert.equal(fallback.messages, undefined)
      const name = protocol === "chat" ? fallback.tools[0].function.name : fallback.tools[0].name
      const translated = { tools: [{ type: "function", name }], stream: true }
      const response = await send(loader, [], {}, translated)
      assert.equal(response.status, 400)
      assert.match((await response.json()).error.message, /外部模型/)
      assert.deepEqual(routed.messages, conversation(1))
    }
    assert.equal(calls, 0)
    await assert.rejects(readFile(join(dir, "sessions.json")), { code: "ENOENT" })
  }, options)
})

test("仅外部子代理模式在别名、压缩和 Pirten 出站前拦截遗漏或回落的子请求", async () => {
  await withPlugin(async ({ loader, dir, plugin }) => {
    let calls = 0
    globalThis.fetch = async () => { calls++; return Response.json({ status: "completed", output: [] }) }
    for (const [headers, extra] of [
      [{ "x-openai-subagent": "collab_spawn" }],
      [{ "x-magpie-subagent": "child", "x-magpie-parent-subagent": "parent" }],
      [{ "x-claude-code-agent-id": "worker" }],
      [{ "x-codex-guardian": "reviewer", "x-openai-subagent": "thread_spawn" }],
      [{}, { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_source: "subagent" }) } }],
      [{}, { metadata: { subagent_kind: "agent_job" } }],
    ]) {
      const response = await send(loader, conversation(1), headers, extra)
      assert.equal(response.status, 400)
      assert.match((await response.json()).error.message, /外部模型/)
    }
    const neon = await plugin.auth.loader(async () => ({ type: "api", key: "mock", metadata: { pirtenGroup: "gemini" } }))
    const response = await neon.fetch(neon.baseURL + "/models/gemini-4-neon-high:generateContent", {
      method: "POST", headers: { "x-magpie-caller-agent": "opencode", "x-magpie-subagent": "worker" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "work" }] }] }),
    })
    assert.equal(response.status, 400)
    assert.equal(calls, 0)
    await assert.rejects(readFile(join(dir, "sessions.json")), { code: "ENOENT" })
  }, { allowSubagents: true })
})

test("Codex 自动审批 Guardian 以独立只读子代理放行，并与主会话隔离别名", async () => {
  await withPlugin(async ({ loader, dir }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      seen.push({ headers: new Headers(init.headers), body })
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "{\"outcome\":\"allow\"}" }] }],
      })
    }
    const metadata = {
      thread_source: "guardian_review",
      turn_trigger: "guardian_review",
      thread_id: "guardian-thread",
    }
    const guardianBody = {
      instructions: "You are the Codex Guardian approval reviewer. Assess the requested action and return JSON.",
      input: [
        { type: "developer", content: [{ type: "input_text", text: "Filesystem is read-only. Assess only; do not mutate files." }] },
        { type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: [
          { type: "function", name: "exec", parameters: { type: "object" } },
          { type: "function", name: "exec_command", parameters: { type: "object" } },
        ] }] },
        { role: "user", content: "Parent history and pending command: gh issue list" },
      ],
      tools: [],
      reasoning: { effort: "low" },
      text: {
        format: {
          type: "json_schema",
          name: "guardian_review",
          strict: false,
          schema: {
            type: "object",
            required: ["outcome", "risk_level", "user_authorization", "rationale"],
            properties: {
              outcome: { type: "string" },
              risk_level: { type: "string" },
              user_authorization: { type: "string" },
              rationale: { type: "string" },
            },
          },
        },
      },
    }
    const guardianHeaders = {
      "x-openai-subagent": "guardian",
      "x-codex-guardian": "reviewer",
      "thread-id": "session-root",
    }
    const guardianExtra = {
      ...guardianBody,
      client_metadata: { "x-codex-turn-metadata": JSON.stringify(metadata) },
    }

    const rootInput = conversation(1)
    assert.equal((await send(loader, rootInput, { "thread-id": "session-root" })).status, 200)
    const firstGuardian = await send(loader, guardianBody.input, guardianHeaders, guardianExtra)
    assert.equal(firstGuardian.status, 200)
    assert.match((await firstGuardian.json()).output[0].content[0].text, /"outcome":"allow"/)
    const secondGuardian = await send(loader, guardianBody.input, guardianHeaders, guardianExtra)
    assert.equal(secondGuardian.status, 200)
    const mainAgain = await send(loader, [...rootInput, { role: "user", content: "continue" }], { "thread-id": "session-root" })
    assert.equal(mainAgain.status, 200)

    assert.equal(seen.length, 4)
    assert.equal(seen[1].body.prompt_cache_key, seen[2].body.prompt_cache_key)
    assert.notEqual(seen[1].body.prompt_cache_key, seen[0].body.prompt_cache_key)
    assert.equal(seen[3].body.prompt_cache_key, seen[0].body.prompt_cache_key)
    assert.equal(seen[1].body.instructions, guardianBody.instructions)
    assert.equal(seen[1].body.text.format.schema.properties.outcome.type, "string")
    assert.equal(seen[1].body.input.some(item => item.type === "additional_tools"), true)
    assert.equal(seen[1].headers.has("x-codex-guardian"), true)

    const state = JSON.parse(await readFile(join(dir, "sessions.json"), "utf8"))
    assert.equal(Object.keys(state.sessions).length, 2)
  }, { allowSubagents: true })
})

test("Guardian 审批兼容元数据和请求头的附加标记，拒绝时只报告已知来源枚举", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const input = conversation(1)
    const reviewer = { thread_source: "guardian_review", thread_id: "private-thread" }
    const cases = [
      { client_metadata: { ...reviewer, subagent_kind: "guardian" } },
      { client_metadata: { ...reviewer, request_kind: "guardian_review" } },
      { client_metadata: { ...reviewer, request_kind: "auto_review" } },
      { client_metadata: reviewer, metadata: { "x-codex-turn-metadata": JSON.stringify({
        subagent_kind: "guardian_review", request_kind: "auto_review",
      }) } },
    ]
    for (const extra of cases) assert.equal((await send(loader, input, {}, extra)).status, 200)
    assert.equal(sent.length, cases.length)
    assert.equal(new Set(sent.map(body => body.prompt_cache_key)).size, 1)

    for (const [metadata, reason] of [
      [{ ...reviewer, request_kind: "review" }, "request_kind=review"],
      [{ ...reviewer, subagent_kind: "private-job" }, "subagent_kind=other"],
      [{ request_kind: "auto_review" }, "request_kind=auto_review"],
      [{ subagent_kind: "guardian" }, "subagent_kind=guardian"],
    ]) {
      const denied = await send(loader, input, {}, { client_metadata: metadata })
      assert.equal(denied.status, 400)
      const { error } = await denied.json()
      assert.ok(error.message.includes(reason))
      assert.doesNotMatch(error.message, /private-/)
    }
    assert.equal(sent.length, cases.length)
  }, { allowSubagents: true })
})

test("Guardian 兼容各版本来源标记，并与普通后台用途冲突时仍本地拦截", async () => {
  await withPlugin(async ({ loader, dir }) => {
    const fetched = []
    globalThis.fetch = async (_url, init) => {
      fetched.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const input = conversation(1)
    const cases = [
      { headers: { "x-codex-guardian": "reviewer" }, metadata: {} },
      { headers: { "x-codex-turn-metadata": JSON.stringify({ thread_source: "guardian_review" }) }, metadata: {} },
      { headers: {}, metadata: { thread_source: "guardian_review" } },
      { headers: {}, metadata: { turn_trigger: "guardian_review" } },
      { headers: {}, metadata: { thread_source: "guardian_review" }, clientSubagent: "guardian" },
    ]
    for (const { headers, metadata, clientSubagent } of cases) {
      const clientMetadata = { "x-codex-turn-metadata": { thread_id: "guardian-thread", ...metadata } }
      if (clientSubagent) clientMetadata["x-openai-subagent"] = clientSubagent
      const response = await send(loader, input, headers, { client_metadata: clientMetadata })
      assert.equal(response.status, 200)
    }
    assert.equal(fetched.length, 5)
    assert.equal(new Set(fetched.map(body => body.prompt_cache_key)).size, 1)
    assert.ok(await readFile(join(dir, "sessions.json"), "utf8"))

    const before = fetched.length
    for (const [headers, extra] of [
      [{ "x-openai-subagent": "guardian", "x-openai-memgen-request": "1" }, { metadata: { thread_source: "guardian_review" } }],
      [{ "x-codex-guardian": "reviewer", "x-openai-subagent": "unknown_job" }, { metadata: { thread_source: "guardian_review" } }],
      [{ "x-codex-guardian": "reviewer" }, { client_metadata: { thread_source: "guardian_review", request_kind: "review" } }],
      [{ "x-codex-guardian": "reviewer" }, { client_metadata: { thread_source: "guardian_review", request_kind: "thread_title" } }],
      [{ "x-codex-guardian": "reviewer" }, { metadata: { thread_source: "memory_consolidation", turn_trigger: "guardian_review" } }],
      [{ "x-codex-guardian": "reviewer" }, { metadata: { thread_source: "guardian_review", turn_trigger: "thread_title" } }],
      [{ "x-openai-subagent": "guardian" }, { metadata: { turn_trigger: "guardian_housekeeper" } }],
      [{ "x-openai-subagent": "guardian", "x-codex-guardian": "classifier" }, { metadata: { turn_trigger: "guardian_classifier" } }],
      [{ "x-codex-guardian": "classifier" }, { metadata: { turn_trigger: "guardian_classifier" } }],
      [{}, { metadata: { turn_trigger: "guardian_housekeeper" } }],
    ]) {
      const blocked = await send(loader, input, headers, extra)
      assert.equal(blocked.status, 400)
      assert.equal((await blocked.json()).error.code, "invalid_request")
    }
    assert.equal(fetched.length, before)
  }, { allowSubagents: true })
})

test("Guardian 仍须通过输入、指令、工具与工具配对校验，失败时不写会话状态", async () => {
  await withPlugin(async ({ loader, dir }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return Response.json({ status: "completed", output: [] })
    }
    const headers = {
      "x-openai-subagent": "guardian",
      "x-codex-guardian": "reviewer",
      "thread-id": "guardian-thread",
    }
    const metadata = { client_metadata: { "x-codex-turn-metadata": { thread_source: "guardian_review", turn_trigger: "guardian_review" } } }
    for (const [input, overrides, hint] of [
      [[], {}, /输入/],
      [conversation(1), { instructions: undefined }, /指令/],
      [conversation(1), { tools: [] }, /工具/],
      [[{ type: "function_call", call_id: "pending", name: "exec_command" }], {}, /工具结果/],
    ]) {
      const response = await send(loader, input, headers, { ...metadata, ...overrides })
      assert.equal(response.status, 400)
      assert.match((await response.json()).error.message, hint)
    }
    assert.equal(calls, 0)
    await assert.rejects(readFile(join(dir, "sessions.json")), { code: "ENOENT" })
  }, { allowSubagents: true })
})

test("标题、采样、记忆和后台审查请求在本地停止，子代理标记不能覆盖后台用途", async () => {
  await withPlugin(async ({ loader, dir }) => {
    const keys = []
    const inputs = []
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      keys.push(body.prompt_cache_key)
      inputs.push(body.input)
      return Response.json({ status: "completed", output: [] })
    }
    for (const [headers, extra] of [
      [{ "x-openai-subagent": "guardian" }],
      [{ "x-magpie-subagent": "child", "x-openai-subagent": "unknown_job" }],
      [{ "x-magpie-subagent": "child" }, { metadata: { request_kind: "review" } }],
      [{ "x-openai-subagent": "collab_spawn" }, { client_metadata: { thread_source: "thread_title" } }],
      [{ "x-openai-memgen-request": "1" }],
      [{ "x-openai-codex-luna-reserve": "1" }],
      [{ "x-codex-turn-metadata": JSON.stringify({ thread_source: "thread_title" }) }, { client_metadata: {} }],
      [{}, { client_metadata: { "x-codex-turn-metadata": { thread_source: "thread_sample" } } }],
      [{}, { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "guardian_review" }) } }],
      [{}, { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ subagent_kind: "guardian_review" }) } }],
      [{}, { metadata: { thread_source: "memory_consolidation" } }],
      [{}, { client_metadata: { thread_source: "subagent", "x-openai-subagent": "review" } }],
      [{}, { metadata: JSON.stringify({ "x-codex-turn-metadata": { request_kind: "thread_summary" } }) }],
      [{ "user-agent": "magpie-router/1" }],
    ]) {
      const blocked = await send(loader, conversation(1), headers, { tools: codingTools, ...extra })
      assert.equal(blocked.status, 400)
      const payload = await blocked.json()
      assert.equal(payload.error.code, "invalid_request")
      assert.match(payload.error.message, /approvals_reviewer/)
    }
    assert.equal(keys.length, 0)
    await assert.rejects(readFile(join(dir, "sessions.json")), { code: "ENOENT" })
    const input = conversation(100)
    const meta = { client_metadata: { thread_source: "user", forked_from_thread_id: "parent" } }
    await send(loader, input, {}, meta)
    await send(loader, input.concat(conversation(2)), {}, meta)
    assert.equal(keys.length, 2)
    assert.equal(keys[0], keys[1])
    assert.deepEqual(inputs[0], inputs[1].slice(0, -4))
  })
})

test("缺少编码指令、可用工具或有效输入时在本地停止，允许真实系统指令和内联工具", async () => {
  await withPlugin(async ({ loader, dir }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const task = { role: "user", content: "修复测试" }
    const reminder = { role: "developer", content: "<current_time_reminder>now</current_time_reminder>" }
    for (const [input, extra, hint] of [
      [[task], { instructions: undefined }, /指令/],
      [[reminder, task], { instructions: " " }, /指令/],
      [[task], { tools: [] }, /工具/],
      [[task], { tools: [{ type: "web_search" }] }, /工具/],
      [[], {}, /输入/],
      ["  ", {}, /输入/],
    ]) {
      const response = await send(loader, input, {}, extra)
      assert.equal(response.status, 400)
      assert.match((await response.json()).error.message, hint)
    }
    assert.equal(seen.length, 0)
    await assert.rejects(readFile(join(dir, "sessions.json")), { code: "ENOENT" })
    const textOnlyTurn = await send(loader, [task], {}, { tool_choice: "none" })
    assert.equal(textOnlyTurn.status, 200)
    assert.equal(seen.at(-1).tool_choice, "none")
    for (const role of ["system", "developer"]) {
      const input = [
        { role, content: [{ type: "input_text", text: "Work on the project and test the changes." }] },
        { type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: codingTools }] }, task,
      ]
      const response = await send(loader, input, {}, { instructions: undefined, tools: [] })
      assert.equal(response.status, 200)
      assert.deepEqual(seen.at(-1).input, input)
    }
  })
})

test("同一批自定义工具的分段结果按调用合并，交接和重放保留所有片段", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return sent.length === 1 ? jsonError(CALL_LIMIT) : Response.json({ output: [] })
    }
    const call = id => ({ type: "custom_tool_call", name: "exec", call_id: id, input: "check" })
    const result = (id, output) => ({ type: "custom_tool_call_output", call_id: id, output })
    const block = { type: "input_text", text: "B2" }
    const input = [{ role: "user", content: "检查项目" }, call("a"), call("b"),
      result("a", "A1"), result("a", "A2"), result("b", "B1"), result("a", "A3"), result("b", [block])]
    assert.equal((await send(loader, input)).status, 200)
    const pair = [call("a"), call("b"), result("a", "A1\nA2\nA3"), result("b", [{ type: "input_text", text: "B1" }, block])]
    assert.deepEqual(sent[0].input.slice(1), pair)
    assert.deepEqual(sent[1].input.slice(1, -1), pair)
    const more = [call("c"), result("c", "C1")]
    assert.equal((await send(loader, [...input, ...more])).status, 200)
    assert.deepEqual(sent[2].input, [...sent[1].input, ...more])
    for (const extra of [[result("a", null)], [{ role: "user", content: "继续" }, result("a", "late")]]) {
      assert.equal((await send(loader, [...input, ...extra])).status, 400)
    }
    assert.equal(sent.length, 3)
  })
})

test("工具调用与结果按类型和 ID 一一匹配，并行结果允许乱序和空输出", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init).input)
      return Response.json({ status: "completed", output: [] })
    }
    const call = { type: "function_call", call_id: "a", name: "exec_command", arguments: "{}" }
    const output = { type: "function_call_output", call_id: "a", output: "" }
    const search = { type: "tool_search_call", call_id: "b", execution: "client", arguments: {} }
    const found = { type: "tool_search_output", call_id: "b", tools: [] }
    for (const history of [
      [output], [call, call, output], [call, output, output], [call, { ...output, output: null }],
      [call, { ...output, type: "custom_tool_call_output" }], [call, search, output],
      [call, { ...output, call_id: "other" }], [search, { ...found, tools: undefined }],
    ]) {
      const response = await send(loader, history)
      assert.equal(response.status, 400)
      assert.match((await response.json()).error.message, /工具结果/)
    }
    assert.equal(sent.length, 0)
    const input = [call, search, found, output]
    assert.equal((await send(loader, input)).status, 200)
    assert.deepEqual(sent, [input])
  })
})

test("输入超预算时在完整工具组交接，冻结已有 2+43 轮的旧段并在重启后复用新段", async () => {
  const events = []
  const options = { maxInputTokens: 220_000, handoffLog: event => events.push(event) }
  const key = "budget-handoff-test"
  await withPlugin(async ({ dir, loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const input = [...conversation(1), ...heavyHistory(43, 11_800).slice(0, -1)]
    for (const item of input.filter(item => item.output).slice(0, 6)) item.output = "x".repeat(33_000)
    input.at(-1).output = "x".repeat(43_000)
    assert.equal((await send(loader, input.slice(0, -2))).status, 200)
    assert.equal(countModelTurns(sent[0].input), 43)
    assert.ok(estimateTokens(input) > options.maxInputTokens)
    assert.equal((await send(loader, input)).status, 200)
    assert.notEqual(sent[1].prompt_cache_key, sent[0].prompt_cache_key)
    assert.deepEqual(sent[1].input.slice(-3, -1), input.slice(-2))
    assert.equal(countModelTurns(sent[1].input), 1)
    assertToolPairs(sent[1].input)
    assert.deepEqual(events.map(e => [e.action, e.reason, e.requestCount]), [["handoff", "input_budget", 1]])

    const restarted = await MagpiePirtenLongRunPlugin({}, { ...options, stateDir: dir })
    const resumed = await restarted.auth.loader(async () => ({ type: "api", key }))
    const next = { role: "user", content: "Check the result" }
    assert.equal((await send(resumed, input.concat(next))).status, 200)
    assert.equal(sent[2].prompt_cache_key, sent[1].prompt_cache_key)
    assert.deepEqual(sent[2].input, sent[1].input.concat(next))
    const { sessions } = JSON.parse(await readFile(join(dir, "sessions.json"), "utf8"))
    assert.deepEqual(Object.values(sessions)[0].nodes.map(node => node.count), [1, 2])
  }, options, key)
})

test("输入超预算时续问只按旧段 2+15 交接，预算计入指令", async () => {
  const events = []
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    for (const [users, turns] of [[1, 15], [2, 14], [2, 15]]) {
      const input = [...conversation(users - 1), ...heavyHistory(turns - users + 1, 3000)]
      const headers = { "x-magpie-session": `budget-${users}-${turns}` }
      assert.equal((await send(loader, input.slice(0, -1), headers)).status, 200)
      assert.ok(estimateTokens(input) < 20_000)
      assert.equal((await send(loader, input, headers, { instructions: "x".repeat(24_000) })).status, 200)
      const [before, after] = sent.slice(-2)
      assert.equal(before.prompt_cache_key !== after.prompt_cache_key, users === 2 && turns === 15)
      assert.match(JSON.stringify(after.input), /LATEST continue/)
    }
    assert.deepEqual(events.map(e => [e.reason, e.userTurns, e.assistantTurns]), [["input_budget", 2, 15]])
  }, { maxInputTokens: 20_000, handoffLog: event => events.push(event) })
})

test("接近 100 轮且超出 token 预算时，干净用户边界直接交接为更小的新 alias 首包", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const input = [{ role: "user", content: "RULE start" }]
    for (let index = 0; index < 100; index++) {
      input.push(
        { type: "function_call", call_id: `c_${index}`, name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: `c_${index}`, output: `OUT-${index}:` + "x".repeat(9000) },
      )
    }
    input.push({ role: "user", content: "完成后检查测试" })
    const response = await send(loader, input, { "session-id": "turn-heavy-session" })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 1)
    assert.ok(JSON.stringify(seen[0].input).length < JSON.stringify(input).length)
    assert.equal(countModelTurns(seen[0].input), 0)
    assert.equal(JSON.stringify(seen[0].input).includes("RULE start"), true)
    assert.equal(JSON.stringify(seen[0].input).includes("完成后检查测试"), true)
    assertToolPairs(seen[0].input)
  })
})

test("250K 上下文错误收紧预算重试；耗尽返回不含配额关键词的 400", async () => {
  await withPlugin(async ({ loader }) => {
    const headers = { "x-magpie-session": "context-session" }
    const bodies = []
    let calls = 0
    globalThis.fetch = async (_url, init) => {
      bodies.push(parseBody(init))
      calls++
      if (calls === 1) return jsonError(CONTEXT_LIMIT)
      return Response.json({ status: "completed", output: [] })
    }
    const history = heavyHistory()
    const response = await send(loader, history, headers)
    assert.equal(response.status, 200)
    assert.equal(bodies.length, 2)
    assert.equal(bodies[0].prompt_cache_key, bodies[1].prompt_cache_key)
    assert.equal(countRealUserTurns(bodies[1].input), 2)
    assert.ok(countModelTurns(bodies[1].input) >= 15)
    assert.ok(JSON.stringify(bodies[1].input).length < JSON.stringify(bodies[0].input).length)
    assert.equal(JSON.stringify(bodies[1].input).includes("RULE keep"), true)
    assert.equal(JSON.stringify(bodies[1].input).includes("LATEST continue"), true)
    assertToolPairs(bodies[1].input)

    const success = globalThis.fetch
    globalThis.fetch = async () => Response.json({ error: { message: "temporary failure" } }, { status: 503 })
    assert.equal((await send(loader, [{ role: "user", content: "编辑任务" }], headers)).status, 503)
    globalThis.fetch = success
    const extra = [
      { type: "function_call", call_id: "next", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "next", output: "x".repeat(80_000) },
    ]
    assert.equal((await send(loader, history.concat(extra), headers)).status, 200)
    assert.equal(bodies.length, 3)
    assert.equal(bodies[2].prompt_cache_key, bodies[1].prompt_cache_key)
    assert.equal(bodies[2].input.length, bodies[1].input.length + extra.length)
    assert.deepEqual(bodies[2].input, bodies[1].input.concat(extra))
    assert.ok(estimateTokens(bodies[2].input) > 48_000)

    const followup = heavyHistory(25, 9000)
    assert.equal((await send(loader, followup, headers)).status, 200)
    assert.deepEqual(bodies[3].input, followup)

    globalThis.fetch = async () => jsonError(CONTEXT_LIMIT)
    const failed = await send(loader, history, { "x-magpie-session": "context-fail" })
    assert.equal(failed.status, 400)
    const payload = await failed.json()
    assert.equal(payload.error.code, "invalid_request")
    assert.equal(/上限|额度|用量|\blimit\b|\bquota\b/i.test(JSON.stringify(payload)), false)
    globalThis.fetch = success
    assert.equal((await send(loader, history, { "x-magpie-session": "context-fail" })).status, 200)
    assert.deepEqual(bodies.at(-1).input, history)
  }, { maxInputTokens: 170_000 })
})

test("250K 重试只复用收到 response.completed 的流式前缀", async () => {
  await withPlugin(async ({ loader }) => {
    const history = heavyHistory()
    for (const terminal of ["response.failed", "response.completed"]) {
      const headers = { "x-magpie-session": terminal }
      const sent = []
      const stream = event("response.output_text.delta", { delta: "partial" }) + event(terminal, { response: {} })
      globalThis.fetch = async (_url, init) => {
        sent.push(parseBody(init).input)
        if (sent.length === 1) return jsonError(CONTEXT_LIMIT)
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      assert.equal(await (await send(loader, history, headers)).text(), stream)
      assert.equal(await (await send(loader, history, headers)).text(), stream)
      assert.equal(sent.length, 3)
      assert.ok(sent[1].length < history.length)
      const expected = terminal === "response.completed" ? sent[1] : history
      assert.equal(sent[2].length, expected.length)
      assert.deepEqual(sent[2], expected)
    }
  })
})

test("250K 重试晚于同一会话的新请求完成时，旧前缀不会覆盖新历史", async () => {
  await withPlugin(async ({ loader }) => {
    const initial = heavyHistory(20).slice(0, -1)
    const newer = heavyHistory(28).slice(0, -1)
    const latest = heavyHistory(29).slice(0, -1)
    for (const delayed of [1, 2]) {
      const headers = { "x-magpie-session": `late-${delayed}` }
      const started = Promise.withResolvers()
      const release = Promise.withResolvers()
      const sent = []
      globalThis.fetch = async (_url, init) => {
        const attempt = sent.push(parseBody(init).input)
        if (attempt === delayed) {
          started.resolve()
          await release.promise
        }
        if (attempt === 1) return jsonError(CONTEXT_LIMIT)
        return Response.json({ status: "completed", output: [] })
      }
      const first = send(loader, initial, headers)
      await started.promise
      const second = await send(loader, newer, headers)
      release.resolve()
      assert.equal(second.status, 200)
      assert.equal((await first).status, 200)
      assert.equal((await send(loader, latest, headers)).status, 200)
      assert.equal(sent.at(-1).length, latest.length)
      assert.deepEqual(sent.at(-1), latest)
    }
  })
})

test("并发同会话同时撞 100 次上限时复用同一个新 alias", async () => {
  await withPlugin(async ({ loader }) => {
    const byAlias = new Map()
    let initial
    globalThis.fetch = async (_url, init) => {
      const body = parseBody(init)
      const alias = body.prompt_cache_key
      if (!initial) initial = alias
      byAlias.set(alias, (byAlias.get(alias) ?? 0) + 1)
      return alias === initial ? jsonError(CALL_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    const [left, right] = await Promise.all([
      send(loader, conversation(5).slice(0, -1), { "session-id": "concurrent-session" }),
      send(loader, conversation(5).slice(0, -1), { "session-id": "concurrent-session" }),
    ])
    assert.equal(left.status, 200)
    assert.equal(right.status, 200)
    assert.equal(byAlias.size, 2)
    assert.deepEqual([...byAlias.values()].sort((a, b) => a - b), [2, 2])
  })
})

test("SSE 初始上限失败可零输出重试，已输出失败不重放", async () => {
  await withPlugin(async ({ loader }) => {
    let attempts = 0
    const completed = event("response.completed", { response: { status: "completed", output: [] } })
    globalThis.fetch = async () => {
      attempts++
      if (attempts === 1) {
        return new Response(
          event("response.created", { response: { output: [] } }) +
          event("response.failed", { response: { error: { message: CALL_LIMIT } } }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )
      }
      return new Response(completed, {
        status: 200,
        headers: { "content-type": "text/event-stream", "content-length": "999" },
      })
    }
    const ok = await send(loader, conversation(3).slice(0, -1), { "session-id": "sse-retry" })
    assert.equal(attempts, 2)
    assert.equal(await ok.text(), completed)
    assert.equal(ok.headers.get("content-length"), null)

    attempts = 0
    const partial = event("response.created", { response: { output: [] } }) +
      event("response.output_text.delta", { delta: "already sent" }) +
      event("response.failed", { response: { error: { message: TURN_LIMIT } } })
    globalThis.fetch = async () => {
      attempts++
      return new Response(partial, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    const handed = await send(loader, conversation(3), { "session-id": "sse-output" })
    assert.equal(attempts, 1)
    assert.equal(await handed.text(), partial)
  })
})

test("成功 SSE 在首个输出事件后立即返回，不预读全文", async () => {
  await withPlugin(async ({ loader }) => {
    const encoder = new TextEncoder()
    let controller
    const stream = new ReadableStream({ start(value) { controller = value } })
    globalThis.fetch = async () => {
      controller.enqueue(encoder.encode(event("response.output_text.delta", { delta: "streaming" })))
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    const response = await Promise.race([
      send(loader, conversation(2), { "session-id": "sse-live" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("loader waited for EOF")), 500)),
    ])
    const reader = response.body.getReader()
    const first = await reader.read()
    assert.match(new TextDecoder().decode(first.value), /streaming/)
    controller.enqueue(encoder.encode(event("response.completed", { response: { output: [] } })))
    controller.close()
    let finished = false
    while (!finished) finished = (await reader.read()).done
    assert.equal(finished, true)
  })
})

test("非三类错误原样透传，跨源请求不发送 API key", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    const upstreamBody = JSON.stringify({ error: { code: "bad_request", message: "invalid arguments" } })
    globalThis.fetch = async () => {
      calls++
      return new Response(upstreamBody, { status: 400, headers: { "content-type": "application/json", "x-request-id": "keep" } })
    }
    const response = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "ordinary-error" })
    assert.equal(calls, 1)
    assert.equal(response.status, 400)
    assert.equal(response.headers.get("x-request-id"), "keep")
    assert.equal(await response.text(), upstreamBody)

    const before = calls
    const blocked = await loader.fetch("https://evil.example/v1/responses", {
      method: "POST",
      headers: { "x-magpie-session": "evil" },
      body: JSON.stringify({ model: MODEL, input: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(calls, before)
    assert.equal(blocked.status, 400)
    assert.equal((await blocked.json()).error.code, "invalid_request")
  })
})

test("普通 400 回显限制字符串不重试，传输异常不泄露内部错误文本", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return Response.json({
        error: { message: "invalid field" },
        echoed_prompt: TURN_LIMIT,
      }, { status: 400 })
    }
    const echoed = await send(loader, [{ role: "user", content: TURN_LIMIT }], { "session-id": "echo-limit" })
    assert.equal(echoed.status, 400)
    assert.equal(calls, 1)

    globalThis.fetch = async () => {
      throw new Error("proxy=http://user:password@example.com sk-leaked-secret")
    }
    const failed = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "transport" })
    assert.equal(failed.status, 503)
    const text = await failed.text()
    assert.equal(text.includes("sk-leaked-secret"), false)
    assert.equal(text.includes("proxy="), false)
  })
})

test("正常请求只读取一次 getAuth，重试前再读取一次最新 key", async () => {
  await withPlugin(async ({ plugin }) => {
    let authCalls = 0
    const loader = await plugin.auth.loader(async () => {
      authCalls++
      return { type: "api", key: `sk-key-${authCalls}` }
    })

    globalThis.fetch = async () => Response.json({ status: "completed", output: [] })
    authCalls = 0
    const normal = await send(loader, [{ role: "user", content: "normal" }], { "session-id": "auth-once" })
    assert.equal(normal.status, 200)
    assert.equal(authCalls, 1)

    const seenAuth = []
    let fetchCalls = 0
    globalThis.fetch = async (_url, init) => {
      seenAuth.push(new Headers(init.headers).get("authorization"))
      fetchCalls++
      return fetchCalls === 1 ? jsonError(CALL_LIMIT) : Response.json({ status: "completed", output: [] })
    }
    authCalls = 0
    const retried = await send(loader, [{ role: "user", content: "retry" }], { "session-id": "auth-retry" })
    assert.equal(retried.status, 200)
    assert.equal(authCalls, 2)
    assert.deepEqual(seenAuth, ["Bearer sk-key-1", "Bearer sk-key-2"])
  }, { strictAccountBinding: false })
})

test("首字前读流异常转为统一 503，已输出后的断流不重放", async () => {
  await withPlugin(async ({ loader }) => {
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error("socket reset sk-secret")) },
    }), { status: 200, headers: { "content-type": "text/event-stream" } })
    const failed = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "stream-read-error" })
    assert.equal(failed.status, 503)
    const payload = await failed.json()
    assert.equal(payload.error.code, "upstream_unavailable")
    assert.equal(JSON.stringify(payload).includes("sk-secret"), false)
    assert.equal(JSON.stringify(payload).includes("socket reset"), false)

    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(event("response.created", { response: { output: [] } })))
        controller.error(new Error("reset after prelude"))
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } })
    const preludeFailed = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "stream-prelude-error" })
    assert.equal(preludeFailed.status, 503)

    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error("json body reset")) },
    }), { status: 400, headers: { "content-type": "application/json" } })
    const nonSseFailed = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "json-read-error" })
    assert.equal(nonSseFailed.status, 503)

    globalThis.fetch = async () => {
      let pulls = 0
      return new Response(new ReadableStream({
        pull(controller) {
          pulls++
          if (pulls === 1) {
            controller.enqueue(new TextEncoder().encode(event("response.output_text.delta", { delta: "visible" })))
          } else {
            controller.error(new Error("reset after output"))
          }
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    const handed = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "stream-output-error" })
    assert.equal(handed.status, 200)
    const reader = handed.body.getReader()
    const first = await reader.read()
    assert.match(new TextDecoder().decode(first.value), /visible/)
    await assert.rejects(async () => {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
      }
    })
  })
})

test("空 SSE 限流与服务端错误保留状态码和重试时间", async () => {
  await withPlugin(async ({ loader }) => {
    for (const status of [429, 502]) {
      globalThis.fetch = async () => new Response("", {
        status, headers: { "content-type": "text/event-stream", "retry-after": "30" },
      })
      const response = await send(loader, conversation(1))
      assert.equal(response.status, status)
      assert.equal(response.headers.get("retry-after"), "30")
    }
  })
})

test("每日额度 429 补上北京时间零点 resets_at，普通 429 原样透传", async (context) => {
  const now = Date.parse("2026-12-30T15:15:12.383+08:00")
  const expected = Date.parse("2026-12-31T00:00:00+08:00") / 1000
  context.mock.timers.enable({ apis: ["Date"], now })
  try {
    await withPlugin(async ({ loader }) => {
      globalThis.fetch = async () => Response.json({
        error: {
          type: "insufficient_quota",
          code: "insufficient_quota",
          message: "你今日的免费额度已用完，北京时间零点恢复",
        },
      }, { status: 429, headers: { "retry-after": "60", "x-request-id": "quota-429" } })
      const response = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "daily-quota-reset" })
      assert.equal(response.status, 429)
      assert.equal(response.headers.get("retry-after"), "60")
      assert.equal(response.headers.get("x-request-id"), "quota-429")
      assert.deepEqual(await response.json(), {
        error: {
          type: "insufficient_quota",
          code: "insufficient_quota",
          message: "你今日的免费额度已用完，北京时间零点恢复",
          resets_at: expected,
        },
      })

      globalThis.fetch = async () => Response.json({ error: { message: "rate limited" } }, { status: 429 })
      const ordinary = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "ordinary-429" })
      assert.deepEqual(await ordinary.json(), { error: { message: "rate limited" } })
    })
  } finally {
    context.mock.timers.reset()
  }
})

test("SSE 零输出提前 EOF 返回 503，不返回空 200", async () => {
  await withPlugin(async ({ loader }) => {
    globalThis.fetch = async () => new Response(event("response.created", { response: { output: [] } }), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })
    const response = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "early-eof" })
    assert.equal(response.status, 503)
    const payload = await response.json()
    assert.equal(payload.error.code, "upstream_unavailable")
  })
})

test("invalid_vault_reference 清理引用并在原会话重试一次", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push({ headers: new Headers(init.headers), body: parseBody(init) })
      if (seen.length === 1) {
        return Response.json({
          error: { code: "invalid_vault_reference", message: "历史上下文引用无效", type: "invalid_request_error" },
        }, { status: 400 })
      }
      return Response.json({ status: "completed", output: [] })
    }
    const input = [
      { role: "user", content: "start" },
      {
        type: "reasoning",
        id: "rs_vault",
        summary: [{ type: "summary_text", text: "VISIBLE_REASONING" }],
        encrypted_content: "pirten_ref:v1:opaque-tail",
        encrypted_function_args: ["opaque"],
      },
      { role: "assistant", content: "answer" },
      {
        type: "function_call",
        call_id: "call_vault",
        name: "read",
        arguments: JSON.stringify({ path: "pirten_ref:v1:opaque-arg" }),
        encrypted_function_args: ["opaque"],
      },
      { type: "function_call_output", call_id: "call_vault", output: "tool output pirten_ref:v1:opaque-output" },
      { role: "user", content: "latest" },
    ]
    const response = await send(loader, input, { "session-id": "vault-session" })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    assert.equal(seen[0].headers.get("session-id"), seen[1].headers.get("session-id"))
    assert.equal(JSON.stringify(seen[0].body).includes("pirten_ref:v1:opaque-tail"), true)
    const retryText = JSON.stringify(seen[1].body.input)
    assert.equal(retryText.includes("pirten_ref:v1:"), false)
    assert.equal(retryText.includes("encrypted_content"), false)
    assert.equal(retryText.includes("encrypted_function_args"), false)
    assert.equal(retryText.includes("VISIBLE_REASONING"), true)
    assert.equal(retryText.includes("tool output"), true)
    assert.equal(retryText.includes("opaque-output"), false)

    let failedCalls = 0
    globalThis.fetch = async () => {
      failedCalls++
      return Response.json({ error: { code: "invalid_vault_reference", message: "历史上下文引用无效" } }, { status: 400 })
    }
    const failed = await send(loader, [{ role: "user", content: "hi" }], { "session-id": "vault-fail" })
    assert.equal(failed.status, 400)
    assert.equal((await failed.json()).error.code, "invalid_request")
    assert.equal(failedCalls, 2)
  })
})

test("推理完整性校验失败后清理 reasoning 项并重试一次", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      if (seen.length === 1) {
        return Response.json({
          error: {
            code: "incomplete_reasoning",
            message: "The response lacks the encrypted reasoning data needed for verification.",
          },
        }, { status: 400 })
      }
      return Response.json({ status: "completed", output: [] })
    }
    const input = [
      { role: "user", content: "start" },
      {
        type: "reasoning",
        id: "rs_reasoning",
        summary: [{ type: "summary_text", text: "VISIBLE_REASONING" }],
        encrypted_content: "opaque-reasoning",
      },
      { role: "assistant", content: "answer" },
      { role: "user", content: "latest" },
    ]
    const response = await send(loader, input, { "session-id": "reasoning-incomplete" }, {
      reasoning: { effort: "max", summary: "auto" },
    })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    assert.equal(seen[0].include.includes("reasoning.encrypted_content"), true)
    assert.equal(seen[0].prompt_cache_key, seen[1].prompt_cache_key)
    const retryText = JSON.stringify(seen[1].input)
    assert.equal(retryText.includes("opaque-reasoning"), false)
    assert.equal(retryText.includes("encrypted_content"), false)
    assert.equal(retryText.includes("VISIBLE_REASONING"), true)
  })
})

test("压缩模式设为 local 时由本地摘要响应完成，不调用上游", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      throw new Error("local compaction must not call upstream")
    }
    const compactionInput = [
      {
        role: "user",
        content: [{
          type: "input_text",
          text: CHECKPOINT_HEADER + JSON.stringify({
            index: 0,
            item: { role: "user", content: [{ type: "input_text", text: "EARLY_CONSTRAINT keep me" }] },
          }) + CHECKPOINT_FOOTER,
        }],
      },
      {
        type: "compaction",
        encrypted_content: `magpie1:${Buffer.from("PRIOR_SUMMARY", "utf8").toString("base64url")}`,
      },
      { role: "user", content: "USER_TASK keep this requirement" },
      { role: "assistant", content: "LAST_REPLY current state" },
      { role: "user", content: COMPACT_PROMPT },
    ]
    const metadata = {
      "x-codex-turn-metadata": JSON.stringify({
        request_kind: "compaction",
        compaction: { trigger: "auto", reason: "context_limit", implementation: "responses" },
      }),
    }
    const streamed = await send(loader, compactionInput, { "x-magpie-session": "compact-local" }, {
      tools: [],
      client_metadata: metadata,
    })
    assert.equal(streamed.status, 200)
    assert.equal(calls, 0)
    const streamedText = await streamed.text()
    assert.match(streamedText, /EARLY_CONSTRAINT keep me/)
    assert.match(streamedText, /PRIOR_SUMMARY/)
    assert.match(streamedText, /USER_TASK keep this requirement/)
    assert.match(streamedText, /LAST_REPLY current state/)
    assert.match(streamedText, /response\.completed/)
    assert.equal(streamedText.includes("You are performing a CONTEXT CHECKPOINT COMPACTION"), false)

    const unary = await send(loader, compactionInput, { "x-magpie-session": "compact-unary" }, {
      stream: false,
      tools: [],
      client_metadata: metadata,
    })
    assert.equal(unary.status, 200)
    const payload = await unary.json()
    assert.equal(payload.status, "completed")
    assert.match(payload.output[0].content[0].text, /USER_TASK keep this requirement/)
    assert.equal(calls, 0)

    const trigger = await send(loader, [
      { role: "user", content: "USER_TASK trigger" },
      { type: "compaction_trigger" },
    ], { "x-magpie-session": "compact-trigger" }, { stream: false, tools: [] })
    assert.equal(trigger.status, 200)
    assert.match((await trigger.json()).output[0].content[0].text, /USER_TASK trigger/)
    assert.equal(calls, 0)

    const compactPath = await loader.fetch(BASE + "/responses/compact", {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": "compact-path" },
      body: JSON.stringify({ model: MODEL, stream: false, tools: [], input: compactionInput, client_metadata: metadata }),
    })
    assert.equal(compactPath.status, 200)
    assert.match((await compactPath.json()).output[0].content[0].text, /USER_TASK keep this requirement/)
    assert.equal(calls, 0)
  }, { compactionMode: "local" })
})

test("model 模式通过 Magpie 网关调用配置的模型，并保持响应格式与脱敏", async () => {
  const marker = "PRIVATE_COMPACTION_SECRET"
  const previousAddr = process.env.MAGPIE_ADDR
  process.env.MAGPIE_ADDR = "127.0.0.1:3425"
  try {
    await withPlugin(async ({ loader }) => {
      const seen = []
      globalThis.fetch = async (url, init) => {
        seen.push({
          url: String(url),
          headers: new Headers(init.headers),
          body: parseBody(init),
        })
        return Response.json({
          id: "resp_compaction_model",
          status: "completed",
          model: "deepseek-v4.1-flash-1214",
          output: [{
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "MODEL_HANDOFF_SUMMARY" }],
          }],
          usage: { input_tokens: 123, output_tokens: 45, total_tokens: 168 },
        })
      }
      const prior = Buffer.from(`PRIOR_SUMMARY keep this ${marker}`, "utf8").toString("base64url")
      const input = [
        { role: "user", content: "USER_TASK keep this requirement" },
        { role: "assistant", content: "LAST_REPLY current state" },
        { type: "compaction", encrypted_content: `magpie1:${prior}` },
        { role: "user", content: COMPACT_PROMPT },
      ]
      const metadata = {
        "x-codex-turn-metadata": JSON.stringify({
          request_kind: "compaction",
          compaction: { trigger: "auto", reason: "context_limit", implementation: "responses" },
        }),
      }
      const streamed = await send(loader, input, { "x-magpie-session": "compact-model-stream" }, {
        tools: [],
        client_metadata: metadata,
        instructions: "Work as a coding assistant.",
      })
      assert.equal(streamed.status, 200)
      assert.equal(seen.length, 1)
      assert.equal(seen[0].url, "http://127.0.0.1:3425/v1/responses")
      assert.equal(seen[0].headers.get("authorization"), "Bearer magpie")
      assert.equal(seen[0].headers.get("user-agent"), "codex_cli_rs/0.178.0")
      assert.equal(seen[0].headers.get("x-magpie-session"), null)
      assert.match(seen[0].headers.get("x-pirten-longrun-summary"), /^[0-9a-f-]{36}$/)
      assert.equal(
        seen[0].body.metadata.magpie_pirten_summary,
        seen[0].headers.get("x-pirten-longrun-summary"),
      )
      assert.equal(seen[0].body.model, "openkodo/deepseek-v4.1-flash-1214")
      assert.equal(seen[0].body.stream, false)
      assert.equal(seen[0].body.tools, undefined)
      assert.equal(seen[0].body.context_management, undefined)
      assert.equal(seen[0].body.client_metadata, undefined)
      assert.equal(JSON.stringify(seen[0].body).includes("compact-model-stream"), false)
      assert.match(JSON.stringify(seen[0].body.input), /USER_TASK keep this requirement/)
      assert.match(JSON.stringify(seen[0].body.input), /PRIOR_SUMMARY keep this/)
      assert.match(JSON.stringify(seen[0].body.input), /LAST_REPLY current state/)
      assert.equal(JSON.stringify(seen[0].body.input).includes(marker), false)
      const last = seen[0].body.input.at(-1)
      assert.equal(last.role, "user")
      assert.match(last.content[0].text, /^Create a context handoff checkpoint\./)
      assert.equal(last.content[0].text.includes("You are performing a CONTEXT CHECKPOINT COMPACTION."), false)
      const streamedText = await streamed.text()
      assert.match(streamedText, /MODEL_HANDOFF_SUMMARY/)
      assert.match(streamedText, /"input_tokens":0/)

      const unary = await send(loader, input, { "x-magpie-session": "compact-model-unary" }, {
        stream: false,
        tools: [],
        client_metadata: metadata,
      })
      assert.equal(unary.status, 200)
      const payload = await unary.json()
      const combined = payload.output[0].content[0].text
      assert.ok(combined.endsWith("## Model handoff summary\n\nMODEL_HANDOFF_SUMMARY"))
      assert.match(combined, /USER_TASK keep this requirement/)
      assert.doesNotMatch(combined, /PRIVATE_COMPACTION_SECRET/)
      assert.deepEqual(payload.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 })
    }, {
      compactionMode: "model",
      compactionModel: "openkodo/deepseek-v4.1-flash-1214",
      compactionEffort: "low",
      redactTerms: [marker],
    })
  } finally {
    if (previousAddr === undefined) delete process.env.MAGPIE_ADDR
    else process.env.MAGPIE_ADDR = previousAddr
  }
})

test("loader 收到显式 /responses/compact 且带工具时由本地摘要接管", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return Response.json({ status: "completed", output: [] })
    }
    const response = await loader.fetch(BASE + "/responses/compact", {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-session": "compact-tools-local" },
      body: JSON.stringify({
        model: MODEL,
        stream: false,
        tools: codingTools,
        input: [
          { role: "user", content: "USER_TASK keep compact tools" },
          { type: "compaction_trigger" },
        ],
      }),
    })
    assert.equal(response.status, 200)
    assert.equal(calls, 0)
    assert.match((await response.json()).output[0].content[0].text, /USER_TASK keep compact tools/)
  }, { compactionMode: "local" })
})

test("loader 收到显式 /responses/compact 且带工具时可经预设模型或 Magpie 自动路由组摘要", async t => {
  const previousAddr = process.env.MAGPIE_ADDR
  process.env.MAGPIE_ADDR = "127.0.0.1:3425"
  t.after(() => {
    if (previousAddr === undefined) delete process.env.MAGPIE_ADDR
    else process.env.MAGPIE_ADDR = previousAddr
  })
  for (const compactionModel of ["openkodo/deepseek-v4.1-flash-1214", "auto/deepseek-v4.1-flash"]) {
    await withPlugin(async ({ loader }) => {
      const seen = []
      globalThis.fetch = async (url, init) => {
        seen.push({ url: String(url), body: parseBody(init) })
        return Response.json({
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "MODEL_COMPACT_SUMMARY" }] }],
        })
      }
      const response = await loader.fetch(BASE + "/responses/compact", {
        method: "POST",
        headers: { "content-type": "application/json", "x-magpie-session": "compact-tools-model" },
        body: JSON.stringify({
          model: MODEL,
          stream: false,
          tools: codingTools,
          context_management: [{ type: "compaction" }],
          input: [
            { role: "user", content: "USER_TASK model compact tools" },
            { type: "function_call", call_id: "call_compact", name: "exec_command", arguments: "{}" },
            { type: "function_call_output", call_id: "call_compact", output: "TOOL_KEEP" },
          ],
        }),
      })
      assert.equal(response.status, 200)
      assert.equal(seen.length, 1)
      assert.equal(seen[0].url, "http://127.0.0.1:3425/v1/responses")
      assert.equal(seen[0].body.model, compactionModel)
      assert.equal(seen[0].body.tools, undefined)
      assert.equal(seen[0].body.context_management, undefined)
      assert.match(JSON.stringify(seen[0].body.input), /TOOL_KEEP/)
      assert.match((await response.json()).output[0].content[0].text, /MODEL_COMPACT_SUMMARY/)
    }, { compactionMode: "model", compactionModel })
  }
})

test("压缩模型、档位和提示可配置，模型失败时回退本地摘要", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ error: { message: "compaction backend unavailable" } }, { status: 503 })
    }
    const response = await send(loader, [
      { role: "user", content: "USER_TASK keep fallback" },
      { type: "compaction_trigger" },
    ], { "x-magpie-session": "compact-fallback" }, { stream: false, tools: [] })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].model, "capy/deepseek/deepseek-v4.1-flash-1214-ads")
    assert.equal(seen[0].reasoning.effort, "high")
    assert.equal(seen[0].input.at(-1).content[0].text, "CUSTOM_HANDOFF_PROMPT\nKeep the handoff actionable.")
    assert.match((await response.json()).output[0].content[0].text, /USER_TASK keep fallback/)

    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "PARTIAL_SHOULD_NOT_USE" }] }],
      })
    }
    const incomplete = await send(loader, [
      { role: "user", content: "USER_TASK incomplete fallback" },
      { type: "compaction_trigger" },
    ], { "x-magpie-session": "compact-fallback-incomplete" }, { stream: false, tools: [] })
    const text = (await incomplete.json()).output[0].content[0].text
    assert.match(text, /USER_TASK incomplete fallback/)
    assert.equal(text.includes("PARTIAL_SHOULD_NOT_USE"), false)
    assert.equal(seen.length, 2)
  }, {
    compactionMode: "model",
    compactionModel: "capy/deepseek/deepseek-v4.1-flash-1214-ads",
    compactionEffort: "high",
    compactionPrompt: "CUSTOM_HANDOFF_PROMPT\nKeep the handoff actionable.",
  })
})

test("后台与回落子代理的压缩请求都在模型摘要前被拒绝", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "SUBAGENT_SUMMARY" }] }],
      })
    }
    const blocked = await send(loader, [
      { role: "user", content: "BACKGROUND_TASK keep private" },
      { role: "user", content: COMPACT_PROMPT },
    ], { "x-magpie-subagent": "child", "x-openai-subagent": "review" }, { tools: [], stream: false })
    assert.equal(blocked.status, 400)
    assert.equal(calls, 0)
    assert.match((await blocked.json()).error.message, /仅接收主会话和子代理的编码请求/)

    const child = await send(loader, [
      { role: "user", content: "SUBAGENT_TASK compact me" },
      { role: "user", content: COMPACT_PROMPT },
    ], { "x-magpie-subagent": "child" }, { tools: [], stream: false })
    assert.equal(child.status, 400)
    assert.equal(calls, 0)
  }, {
    allowSubagents: true,
    compactionMode: "model",
    compactionModel: "openkodo/deepseek-v4.1-flash-1214",
  })
})

test("摘要模型网关只允许本机回环地址，外指时回退本地摘要", async () => {
  const previousAddr = process.env.MAGPIE_ADDR
  process.env.MAGPIE_ADDR = "https://example.com"
  try {
    await withPlugin(async ({ loader }) => {
      let calls = 0
      globalThis.fetch = async () => {
        calls++
        return Response.json({ status: "completed", output: [] })
      }
      const response = await send(loader, [
        { role: "user", content: "USER_TASK local fallback only" },
        { role: "user", content: COMPACT_PROMPT },
      ], {}, { tools: [], stream: false })
      assert.equal(response.status, 200)
      assert.equal(calls, 0)
      assert.match((await response.json()).output[0].content[0].text, /USER_TASK local fallback only/)
    }, {
      compactionMode: "model",
      compactionModel: "openkodo/deepseek-v4.1-flash-1214",
    })
  } finally {
    if (previousAddr === undefined) delete process.env.MAGPIE_ADDR
    else process.env.MAGPIE_ADDR = previousAddr
  }
})

test("Magpie 路由组回落到本插件时只返回本地摘要，不把压缩转给 Pirten", async t => {
  const previousAddr = process.env.MAGPIE_ADDR
  process.env.MAGPIE_ADDR = "127.0.0.1:3499"
  t.after(() => {
    if (previousAddr === undefined) delete process.env.MAGPIE_ADDR
    else process.env.MAGPIE_ADDR = previousAddr
  })
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init.headers), body: parseBody(init) })
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ROOT_SUMMARY" }] }],
      })
    }
    const root = await send(loader, [
      { role: "user", content: "USER_TASK root summary" },
      { role: "user", content: COMPACT_PROMPT },
    ], { "x-magpie-session": "summary-root" }, { tools: [] })
    assert.equal(root.status, 200)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, "http://127.0.0.1:3499/v1/responses")
    assert.equal(seen[0].body.model, "group/compact")
    const internalToken = seen[0].headers.get("x-pirten-longrun-summary")
    assert.match(internalToken, /^[0-9a-f-]{36}$/)
    assert.equal(seen[0].body.metadata.magpie_pirten_summary, internalToken)

    // 路由组选择 LongRun 时，请求头和 metadata 任一标记都应阻止递归。
    for (const { headers, metadata } of [
      { headers: {}, metadata: seen[0].body.metadata },
      { headers: { "x-pirten-longrun-summary": internalToken } },
    ]) {
      const response = await loader.fetch(BASE + "/responses", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ ...seen[0].body, model: "gpt-6.2-sol", metadata }),
      })
      assert.equal(response.status, 200)
      assert.equal(seen.length, 1)
      assert.match((await response.json()).output[0].content[0].text, /USER_TASK root summary/)
    }
  }, { compactionMode: "model", compactionModel: "group/compact" })
})

test("普通指令和带工具的残留压缩标记均不触发压缩", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const input = [{ role: "user", content: "继续修复" }]
    const metadata = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) }
    const ordinary = await send(loader, input, {}, { tools: [], instructions: "Never summarize the conversation so far unless asked." })
    assert.equal(ordinary.status, 400)
    assert.match((await ordinary.json()).error.message, /工具/)
    await send(loader, input, metadata, { tools: [{ type: "function", name: "run_tests" }] })
    const inline = [{ type: "additional_tools", tools: [{ type: "function", name: "read" }] }, ...input]
    await send(loader, inline, metadata, { tools: [] })
    const compact = await send(loader, input, metadata, { tools: [], stream: false })
    assert.deepEqual(sent.map(body => body.input), [input, inline])
    assert.match((await compact.json()).output[0].content[0].text, /继续修复/)
  }, { compactionMode: "local" })
})

test("turn metadata 含转义中文和 emoji 时可改写别名并清理压缩标记", async () => {
  await withPlugin(async ({ loader }) => {
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = { headers: new Headers(init.headers), body: parseBody(init) }
      return Response.json({ status: "completed", output: [] })
    }
    const original = "01a2b104-64ad-79f0-9f27-90d5a5fb1ec4"
    const incoming = `{"thread_id":"${original}","compaction":{"summary":"synthetic"},"label":"\\u4e2d\\u6587 \\ud83d\\ude80"}`
    const response = await send(loader, conversation(1), {
      "x-magpie-session": original,
      "x-codex-turn-metadata": incoming,
    }, { stream: false })

    assert.equal(response.status, 200)
    assert.ok(sent)
    const serialized = sent.headers.get("x-codex-turn-metadata")
    assert.match(serialized, /^[\x20-\x7e]+$/)
    const parsed = JSON.parse(serialized)
    assert.match(parsed.thread_id, /^[0-9a-f-]{36}$/)
    assert.notEqual(parsed.thread_id, original)
    assert.equal(parsed.compaction, undefined)
    assert.equal(parsed.label, "中文 🚀")
  }, { compactionMode: "local" })
})

test("仅完整模板触发摘要，空客户端元数据不遮蔽请求头，旧摘要独立保留", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init).input)
      return Response.json({ status: "completed", output: [] })
    }
    const custom = { role: "user", content: COMPACT_PROMPT.replace("Current progress", "请翻译") }
    await send(loader, [custom])
    assert.deepEqual(sent[0], [custom])
    const summary = await send(loader, [custom, { role: "user", content: COMPACT_PROMPT }], {}, { stream: false, tools: [] })
    assert.match((await summary.json()).output[0].content[0].text, /请翻译/)
    const header = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) }
    await send(loader, conversation(1), header, { tools: [], client_metadata: { "x-codex-turn-metadata": "{}" } })
    assert.equal(sent.length, 1)
    await send(loader, [...conversation(1), { type: "compaction", summary: "OLD_SUMMARY" }, ...conversation(89)])
    assert.ok(sent[1].some(item => item.content?.[0]?.text === "[Compacted context]\nOLD_SUMMARY"))
  }, { compactionMode: "local" })
})

test("旧摘要展开后与本地压缩响应均执行出站脱敏", async () => {
  const marker = "PRIVATE_TEST_VALUE"
  const prior = Buffer.from("先前约束 " + marker).toString("base64")
  const input = [
    { type: "compaction", encrypted_content: "magpie1:" + prior },
    { role: "user", content: "继续 " + marker },
  ]
  await withPlugin(async ({ loader }) => {
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = parseBody(init)
      return Response.json({ status: "completed", output: [] })
    }
    await send(loader, input)
    const response = await send(loader, [...input, { type: "compaction_trigger" }], {}, { stream: false, tools: [] })
    for (const text of [JSON.stringify(sent.input), (await response.json()).output[0].content[0].text]) {
      assert.match(text, /先前约束/)
      assert.match(text, /继续/)
      assert.ok(!text.includes(marker))
    }
  }, { compactionMode: "local", redactTerms: [marker] })
})

test("历史 compaction 项在发送前展开，压缩不支持错误可重试一次", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      if (seen.length === 1) return jsonError("Pirten: 本站不支持上下文压缩，请直接新开一个会话继续")
      return Response.json({ status: "completed", output: [] })
    }
    const encoded = Buffer.from("[前文摘要] KEEP_COMPACTED_CONTEXT", "utf8").toString("base64url")
    const input = [
      { type: "compaction", id: "cmp_1", encrypted_content: `magpie1:${encoded}` },
      { role: "user", content: "continue" },
    ]
    const response = await send(loader, input, { "session-id": "compaction-history" }, {
      context_management: [{ type: "compaction" }],
    })
    assert.equal(response.status, 200)
    assert.equal(seen.length, 2)
    for (const body of seen) {
      assert.equal(body.prompt_cache_key, seen[0].prompt_cache_key)
      const text = JSON.stringify(body.input)
      assert.equal(text.includes('"type":"compaction"'), false)
      assert.equal(text.includes("KEEP_COMPACTED_CONTEXT"), true)
      assert.equal(body.context_management, undefined)
    }
  })
})

test("默认补齐加密推理，保留 Codex 持续模式哨兵和客户端档位", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    await send(loader, [{ role: "user", content: "hi" }], { "session-id": "include-reasoning" }, {
      reasoning: { effort: "max", summary: "auto" },
      include: ["custom.include"],
    })
    assert.deepEqual(seen[0].include, ["custom.include", "reasoning.encrypted_content"])
    assert.deepEqual(seen[0].reasoning, { effort: "max", summary: "auto" })
    await send(loader, "test the fix")
    assert.deepEqual(seen[1].include, ["reasoning.encrypted_content"])
    for (const [model, effort] of [
      ["gpt-6.3-astra", "disabled"],
      ["gpt-6.3-astra", "persistent"],
      ["gpt-6.2-sol", "persistent"],
      ["gpt-6.3-astra", "ultra"],
      ["gpt-6.2-sol", "none"],
    ]) {
      await send(loader, "test the fix", {}, { model, reasoning: { effort } })
      const sent = seen.at(-1)
      assert.equal(sent.model, model)
      assert.equal(sent.reasoning.effort, effort)
      assert.equal(sent.include.includes("reasoning.encrypted_content"), true)
    }
    const before = seen.length
    const malformed = await send(loader, "test the fix", {}, { reasoning: "disabled" })
    assert.equal(malformed.status, 400)
    assert.match((await malformed.json()).error.message, /推理/)
    assert.equal(seen.length, before)
    await send(loader, [{ role: "user", content: "hi" }], { "session-id": "include-present" }, {
      reasoning: { effort: "max" },
      include: ["reasoning.encrypted_content"],
    })
    assert.deepEqual(seen.at(-1).include, ["reasoning.encrypted_content"])
  })
})

test("发往 Pirten 的请求把非文本媒体块替换为文本占位", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const input = [
      {
        role: "user",
        content: [
          { type: "input_text", text: "look" },
          { type: "input_image", image_url: "data:image/png;base64," + "A".repeat(1000) },
        ],
      },
      { type: "function_call", call_id: "call_media", name: "shot", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "call_media",
        output: [
          { type: "input_text", text: "image" },
          { type: "input_image", image_url: "data:image/png;base64," + "B".repeat(1000) },
        ],
      },
      { role: "user", content: "continue" },
    ]
    const response = await send(loader, input, { "session-id": "media-strip" })
    assert.equal(response.status, 200)
    const text = JSON.stringify(seen[0].input)
    assert.equal(text.includes("input_image"), false)
    assert.equal(text.includes("data:image"), false)
    assert.equal(text.includes("Pirten accepts text only"), true)
    assert.equal(text.includes("look"), true)
    assert.equal(text.includes("continue"), true)
  })
})

test("单条超长中文消息和字符串输入按预算保留任务首尾", async () => {
  await withPlugin(async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init).input)
      return Response.json({ status: "completed", output: [] })
    }
    const content = "开始" + "文".repeat(240_000) + "结束"
    await send(loader, [{ role: "user", content }])
    await send(loader, content)
    await send(loader, "短消息")
    for (const text of [sent[0][0].content, sent[1]]) {
      assert.ok(text.startsWith("开始") && text.endsWith("结束"))
      assert.ok(text.length > 80_000 && text.length * 1.5 < 270_000)
    }
    assert.equal(sent[2], "短消息")
  })
})

test("默认折叠保留开头的编码指令、工具声明和最近 15 轮真实回复", async () => {
  await withPlugin(async ({ loader }) => {
    let sent
    globalThis.fetch = async (_url, init) => {
      sent = parseBody(init)
      return Response.json({ status: "completed", output: [] })
    }
    const coding = { role: "developer", content: "Work as a coding assistant in the active project." }
    const tools = [{ type: "function", name: "run_tests", parameters: { type: "object" } }]
    const instructions = "Preserve the project constraints."
    const tail = conversation(15)
    const input = [coding, ...conversation(40), coding, ...conversation(45), ...tail]
    await send(loader, input, {}, { instructions, tools })
    assert.deepEqual(sent.input[0], coding)
    assert.match(sent.instructions, /^<context_budget>/)
    assert.ok(sent.instructions.endsWith("</context_budget>\n\n" + instructions))
    assert.deepEqual(sent.tools, tools)
    assert.equal(countModelTurns(sent.input), 15)
    assert.deepEqual(sent.input.slice(-tail.length), tail)
  })
})

test("重复 developer 与 tool_search 条目不阻断真实形态历史折叠", async () => {
  await withPlugin(async ({ loader }) => {
    const seen = []
    globalThis.fetch = async (_url, init) => {
      seen.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const repeated = { role: "developer", content: "PONYTAIL MODE ACTIVE — level: full\nRepeated notice" }
    const input = [
      { role: "developer", content: "<app-context>STABLE PREFIX</app-context>" },
      ...conversation(100),
      repeated,
      { type: "tool_search_call", call_id: "ts_1", arguments: { query: "search" } },
      {
        type: "tool_search_output",
        call_id: "ts_1",
        tools: [{ type: "namespace", name: "mcp__magpie", tools: [{ type: "function", name: "search" }] }],
      },
      repeated,
      { role: "user", content: "LATEST" },
    ]
    const response = await send(loader, input, { "session-id": "real-shape-fold" })
    assert.equal(response.status, 200)
    const text = JSON.stringify(seen[0].input)
    assert.equal(text.includes("STABLE PREFIX"), true)
    assert.equal(text.includes("PONYTAIL MODE ACTIVE"), true)
    assert.equal(text.includes("mcp__magpie"), true)
    assert.ok(seen[0].input.length < input.length)
  })
})

test("本地压缩摘要保留带图片消息中的文本", async () => {
  await withPlugin(async ({ loader }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      throw new Error("local compaction must not call upstream")
    }
    const response = await send(loader, [
      {
        role: "user",
        content: [
          { type: "input_text", text: "USER_TEXT_WITH_IMAGE" },
          { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        ],
      },
      { role: "assistant", content: "LAST_REPLY" },
      { role: "user", content: COMPACT_PROMPT },
    ], { "x-magpie-session": "compact-media-text" }, {
      tools: [],
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) },
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /USER_TEXT_WITH_IMAGE/)
    assert.match(text, /LAST_REPLY/)
    assert.equal(calls, 0)
  }, { compactionMode: "local" })
})

test("无浏览器 Profile 时多 key 直接路由且不等待自动对齐，同会话仍锁定原 key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-docker-multi-"))
  const originalFetch = globalThis.fetch
  let discoveryCalls = 0
  let releaseDiscovery
  const pendingDiscovery = new Promise((resolve) => { releaseDiscovery = resolve })
  try {
    let upstreamCalls = 0
    globalThis.fetch = async () => {
      upstreamCalls++
      return Response.json({ status: "completed", output: [] })
    }
    const plugin = await MagpiePirtenLongRunPlugin({}, {
      stateDir: dir,
      autoDiscoverAccountProfiles: () => {
        discoveryCalls++
        return pendingDiscovery
      },
    })
    const loaderA = await plugin.auth.loader(async () => ({ type: "api", key: "sk-test-1111" }))
    const loaderB = await plugin.auth.loader(async () => ({ type: "api", key: "sk-test-2222" }))
    const route = (loader, input, headers) => {
      let timer
      return Promise.race([
        send(loader, input, headers).finally(() => clearTimeout(timer)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("路由被后台账号对齐阻塞")), 500)
        }),
      ])
    }

    const resA = await route(loaderA, [{ role: "user", content: "hi" }], {
      "x-magpie-session": "docker-a",
      "session-id": "s-docker-a",
    })
    const resB = await route(loaderB, [{ role: "user", content: "hi" }], {
      "x-magpie-session": "docker-b",
      "session-id": "s-docker-b",
    })
    assert.equal(resA.status, 200)
    assert.equal(resB.status, 200)
    assert.equal(upstreamCalls, 2)
    assert.equal(discoveryCalls, 1)

    const cross = await send(loaderB, [{ role: "user", content: "continue" }], {
      "x-magpie-session": "docker-a",
      "session-id": "s-docker-a",
    })
    assert.equal(cross.status, 400)
    assert.match((await cross.json()).error.message, /已绑定到账号/)
    assert.equal(upstreamCalls, 2)
  } finally {
    releaseDiscovery?.({ profiles: {}, metaByKey: {}, reason: "no_browser_profiles" })
    await new Promise((resolve) => setImmediate(resolve))
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})

test("自动绑定会在到期前后台刷新，冲突信号会撤销旧绑定且不阻塞路由", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-binding-refresh-"))
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => Response.json({ status: "completed", output: [] })
    const keyA = "sk-test-1111"
    const keyB = "sk-test-2222"
    const accountA = sessionHash(keyA)
    const accountB = sessionHash(keyB)
    const oldUpdatedAt = Date.now() - 2 * 60 * 60 * 1000
    const bindingsPath = join(dir, "account-bindings.json")
    const seedOldBindings = () => writeFile(bindingsPath, JSON.stringify({
      version: 1,
      bindings: {
        [accountA]: { profile: "Chrome/Default", userId: "10001", method: "usage_correlation", hits: 4, updatedAt: oldUpdatedAt },
        [accountB]: { profile: "Chrome/Profile 2", userId: "10002", method: "usage_correlation", hits: 4, updatedAt: oldUpdatedAt },
      },
    }), "utf8")
    await seedOldBindings()

    let discoveryCalls = 0
    const plugin = await MagpiePirtenLongRunPlugin({}, {
      stateDir: dir,
      autoDiscoverAccountProfiles: async () => {
        discoveryCalls++
        return {
          profiles: { [accountA]: "Chrome/Default", [accountB]: "Chrome/Profile 2" },
          metaByKey: {
            [accountA]: { userId: "10001", hits: 8 },
            [accountB]: { userId: "10002", hits: 8 },
          },
          invalidatedKeys: [],
          availableProfiles: ["Chrome/Default", "Chrome/Profile 2"],
          reason: "ok",
        }
      },
    })
    const loaderA = await plugin.auth.loader(async () => ({ type: "api", key: keyA }))
    const loaderB = await plugin.auth.loader(async () => ({ type: "api", key: keyB }))
    assert.equal((await send(loaderA, [{ role: "user", content: "refresh a" }], { "x-magpie-session": "refresh-a", "session-id": "refresh-a" })).status, 200)
    assert.equal((await send(loaderB, [{ role: "user", content: "refresh b" }], { "x-magpie-session": "refresh-b", "session-id": "refresh-b" })).status, 200)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(discoveryCalls, 1)
    const persisted = JSON.parse(await readFile(bindingsPath, "utf8"))
    assert.ok(persisted.bindings[accountA].updatedAt > oldUpdatedAt)
    assert.ok(persisted.bindings[accountB].updatedAt > oldUpdatedAt)

    assert.equal((await send(loaderB, [{ role: "user", content: "refresh b2" }], { "x-magpie-session": "refresh-b", "session-id": "refresh-b" })).status, 200)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(discoveryCalls, 1, "freshly refreshed bindings must not trigger another discovery on every request")

    await seedOldBindings()
    let conflictDiscoveryCalls = 0
    const conflictPlugin = await MagpiePirtenLongRunPlugin({}, {
      stateDir: dir,
      autoDiscoverAccountProfiles: async () => {
        conflictDiscoveryCalls++
        return {
          profiles: {},
          metaByKey: {},
          invalidatedKeys: [accountA, accountB],
          availableProfiles: ["Chrome/Default", "Chrome/Profile 2"],
          reason: "unmatched",
        }
      },
    })
    const conflictA = await conflictPlugin.auth.loader(async () => ({ type: "api", key: keyA }))
    const conflictB = await conflictPlugin.auth.loader(async () => ({ type: "api", key: keyB }))
    assert.equal((await send(conflictA, [{ role: "user", content: "conflict a" }], { "x-magpie-session": "conflict-a", "session-id": "conflict-a" })).status, 200)
    assert.equal((await send(conflictB, [{ role: "user", content: "conflict b" }], { "x-magpie-session": "conflict-b", "session-id": "conflict-b" })).status, 200)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(conflictDiscoveryCalls, 1)
    const cleared = JSON.parse(await readFile(bindingsPath, "utf8"))
    assert.deepEqual(cleared.bindings, {})
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})

test("显式 Profile 映射异常不阻塞路由，会话仍严格锁定原 key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-profile-invisible-"))
  const originalFetch = globalThis.fetch
  try {
    let upstreamCalls = 0
    globalThis.fetch = async () => {
      upstreamCalls++
      return Response.json({ status: "completed", output: [] })
    }
    let profileReads = 0
    const options = {
      stateDir: dir,
      autoDiscoverAccountProfiles: false,
      accountProfiles: {
        "1111": "Chrome/Profile 98",
        "2222": "Chrome/Profile 99",
      },
      verifyBrowserProfileAuth: () => {
        profileReads++
        return null
      },
    }
    const plugin = await MagpiePirtenLongRunPlugin({}, options)
    const loaderA = await plugin.auth.loader(async () => ({ type: "api", key: "sk-test-1111" }))
    const loaderB = await plugin.auth.loader(async () => ({ type: "api", key: "sk-test-2222" }))
    assert.equal((await send(loaderA, [{ role: "user", content: "start task" }], { "x-magpie-session": "bound-sess-1", "session-id": "bound-sess-1" })).status, 200)
    assert.equal((await send(loaderB, [{ role: "user", content: "other task" }], { "x-magpie-session": "bound-sess-2", "session-id": "bound-sess-2" })).status, 200)
    assert.equal(upstreamCalls, 2)
    assert.equal(profileReads, 0)

    const cross = await send(loaderB, [{ role: "user", content: "continue task" }], { "x-magpie-session": "bound-sess-1", "session-id": "bound-sess-1" })
    assert.equal(cross.status, 400)
    const crossBody = await cross.json()
    assert.equal(crossBody.error.code, "invalid_request")
    assert.match(crossBody.error.message, /已绑定到账号/)
    assert.match(crossBody.error.message, /拒绝跨 key 路由/)
    assert.equal(upstreamCalls, 2)

    const restarted = await MagpiePirtenLongRunPlugin({}, options)
    const restartedB = await restarted.auth.loader(async () => ({ type: "api", key: "sk-test-2222" }))
    const crossAfterRestart = await send(restartedB, [{ role: "user", content: "after restart" }], { "x-magpie-session": "bound-sess-1", "session-id": "bound-sess-1" })
    assert.equal(crossAfterRestart.status, 400)
    assert.equal(upstreamCalls, 2)
    assert.equal(profileReads, 0)
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})

test("pausedKeys 暂停指定 key：返回 429 冷却供故障转移且零出站，已绑定会话切备用 key 仍严格拦截", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-paused-key-"))
  const originalFetch = globalThis.fetch
  try {
    let upstreamCalls = 0
    const seenKeys = []
    globalThis.fetch = async (_url, init) => {
      upstreamCalls++
      seenKeys.push(new Headers(init?.headers).get("authorization"))
      return Response.json({
        id: "resp_ok",
        object: "response",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      })
    }
    // Step 1: bind a session to Key A while Key A is active
    const activePlugin = await MagpiePirtenLongRunPlugin({}, {
      stateDir: dir,
      autoDiscoverAccountProfiles: false,
    })
    const activeA = await activePlugin.auth.loader(async () => ({ type: "api", key: "sk-pirten-key-1111" }))
    const boundInit = await send(activeA, [{ role: "user", content: "bind to A" }], {
      "x-magpie-session": "paused-bound-sess",
      "session-id": "paused-bound-sess",
    })
    assert.equal(boundInit.status, 200)
    assert.equal(upstreamCalls, 1)

    // Step 2: reload plugin with Key A ("1111") paused (and even without profile mapping for Key A!)
    const pausedPlugin = await MagpiePirtenLongRunPlugin({}, {
      stateDir: dir,
      pausedKeys: ["1111"],
      autoDiscoverAccountProfiles: false,
    })
    const pausedA = await pausedPlugin.auth.loader(async () => ({ type: "api", key: "sk-pirten-key-1111" }))
    const activeB = await pausedPlugin.auth.loader(async () => ({ type: "api", key: "sk-pirten-key-2222" }))

    // 2a. New session routed to paused Key A -> 429 rate_limited with retry-after & resets_at, 0 upstream calls
    const resPaused = await send(pausedA, [{ role: "user", content: "new task" }], {
      "x-magpie-session": "fresh-sess",
      "session-id": "fresh-sess",
    })
    assert.equal(resPaused.status, 429)
    assert.equal(Number(resPaused.headers.get("retry-after")), 600)
    const pausedBody = await resPaused.json()
    assert.equal(pausedBody.error.code, "rate_limited")
    assert.equal(pausedBody.error.resets_in_seconds, 600)
    assert.ok(Number.isSafeInteger(pausedBody.error.resets_at) && pausedBody.error.resets_at > Math.floor(Date.now() / 1000))
    assert.match(pausedBody.error.message, /已暂停使用账号/)
    assert.equal(upstreamCalls, 1)

    // 2a-bg. Background request (e.g. thread_title) on paused Key A also returns 429 before background 400
    const bgOnPaused = await pausedA.fetch(`${BASE}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        instructions: "title",
        input: [{ role: "user", content: "title" }],
        metadata: { thread_source: "thread_title" },
      }),
    })
    assert.equal(bgOnPaused.status, 429)
    assert.equal((await bgOnPaused.json()).error.code, "rate_limited")
    assert.equal(upstreamCalls, 1)

    // 2a-usage. auth.usage reports used:100 for paused key (sink to bottom) and used:0 for active key; null when no keys paused
    assert.equal(await activePlugin.auth.usage(async () => ({ type: "api", key: "sk-pirten-key-1111" })), null)
    const pausedUsage = await pausedPlugin.auth.usage(async () => ({ type: "api", key: "sk-pirten-key-1111" }))
    assert.equal(pausedUsage.plan, "已暂停")
    assert.equal(pausedUsage.windows[0].used, 100)
    assert.match(pausedUsage.windows[0].display, /已暂停/)
    const activeUsage = await pausedPlugin.auth.usage(async () => ({ type: "api", key: "sk-pirten-key-2222" }))
    assert.equal(activeUsage.windows[0].used, 0)
    assert.equal(activeUsage.windows[0].display, "启用中")

    // 2b. Failover of fresh-sess to active Key B succeeds cleanly
    const resFailoverB = await send(activeB, [{ role: "user", content: "new task" }], {
      "x-magpie-session": "fresh-sess",
      "session-id": "fresh-sess",
    })
    assert.equal(resFailoverB.status, 200)
    assert.equal(upstreamCalls, 2)
    assert.equal(seenKeys.at(-1), "Bearer sk-pirten-key-2222")

    // 2c. Direct non-/responses endpoint on paused Key A also returns 429 with 0 upstream calls
    const directRes = await pausedA.fetch(`${BASE}/models`, { method: "GET" })
    assert.equal(directRes.status, 429)
    assert.equal((await directRes.json()).error.code, "rate_limited")
    assert.equal(upstreamCalls, 2)

    // 2d. Session strictly bound to paused Key A: Key A returns 429, failover to Key B returns 400 mentioning paused owner
    const boundOnPausedA = await send(pausedA, [{ role: "user", content: "continue bound" }], {
      "x-magpie-session": "paused-bound-sess",
      "session-id": "paused-bound-sess",
    })
    assert.equal(boundOnPausedA.status, 429)
    const boundOnB = await send(activeB, [{ role: "user", content: "continue bound" }], {
      "x-magpie-session": "paused-bound-sess",
      "session-id": "paused-bound-sess",
    })
    assert.equal(boundOnB.status, 400)
    const boundOnBBody = await boundOnB.json()
    assert.equal(boundOnBBody.error.code, "invalid_request")
    assert.match(boundOnBBody.error.message, /当前已暂停使用/)
    assert.equal(upstreamCalls, 2)

    // 2e. SHA-256 prefix in pausedKeys also matches and pauses
    const hashPrefix = sessionHash("sk-pirten-key-2222").slice(0, 16)
    const hashPausedPlugin = await MagpiePirtenLongRunPlugin({}, {
      stateDir: dir,
      pausedKeys: [hashPrefix],
      strictAccountBinding: false,
    })
    const hashPausedB = await hashPausedPlugin.auth.loader(async () => ({ type: "api", key: "sk-pirten-key-2222" }))
    const hashRes = await send(hashPausedB, [{ role: "user", content: "via hash" }], { "session-id": "hash-sess" })
    assert.equal(hashRes.status, 429)
    assert.equal(upstreamCalls, 2)
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})

test("默认关闭子代理支持（allowSubagents=false）：拦截子代理与 Guardian 请求，且零上游出站", async () => {
  await withPlugin(async ({ loader, dir }) => {
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return Response.json({ status: "completed", output: [] })
    }
    const task = [{ role: "user", content: "在子代理中检查代码" }]
    const cases = [
      [{ "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "child-1" }, {}],
      [{ "x-magpie-subagent": "child-2" }, {}],
      [{}, { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_source: "subagent", thread_id: "c3" }) } }],
      [{}, { metadata: { subagent_kind: "thread_spawn" } }],
      [{ "x-codex-guardian": "reviewer", "x-openai-subagent": "guardian" }, { client_metadata: { thread_source: "guardian_review" } }],
    ]
    for (const [headers, extra] of cases) {
      const res = await send(loader, task, headers, extra)
      assert.equal(res.status, 400)
      const body = await res.json()
      assert.equal(body.error.code, "invalid_request")
      assert.match(body.error.message, /已关闭子代理支持/)
    }
    assert.equal(calls, 0, "blocked subagents must never call upstream")
    await assert.rejects(readFile(join(dir, "sessions.json")), { code: "ENOENT" })
  })
})

test("默认关闭子代理支持时确定性剥离主会话 tools 与 additional_tools 中的子代理工具并保持缓存前缀逐字节稳定", async () => {
  await withPlugin(async ({ loader }) => {
    const sentBodies = []
    globalThis.fetch = async (_url, init) => {
      sentBodies.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const mixedTools = [
      { type: "function", name: "exec_command", parameters: { type: "object" } },
      { type: "function", name: "spawn_agent", parameters: { type: "object" } },
      { type: "function", name: "wait", parameters: { type: "object" } },
      { type: "function", name: "close_agent", parameters: { type: "object" } },
      { type: "function", name: "Agent", parameters: { type: "object" } },
      { type: "function", name: "apply_patch", parameters: { type: "object" } },
      {
        type: "namespace",
        name: "collab",
        tools: [
          { type: "function", name: "invoke_subagent", parameters: { type: "object" } },
          { type: "function", name: "swarm", parameters: { type: "object" } },
        ],
      },
      {
        type: "namespace",
        name: "fs",
        tools: [
          { type: "function", name: "read_file", parameters: { type: "object" } },
          { type: "function", name: "Task", parameters: { type: "object" } },
        ],
      },
    ]
    const input1 = [
      {
        type: "additional_tools",
        tools: [
          { type: "function", name: "send_input", parameters: { type: "object" } },
          { type: "function", name: "grep_files", parameters: { type: "object" } },
        ],
      },
      { role: "user", content: "第一轮修复 bug" },
    ]
    const res1 = await send(loader, input1, { "session-id": "main-stable-tools" }, { tools: mixedTools })
    assert.equal(res1.status, 200)
    const res2 = await send(
      loader,
      [...input1, { role: "assistant", content: "已定位" }, { role: "user", content: "继续验证" }],
      { "session-id": "main-stable-tools" },
      { tools: mixedTools },
    )
    assert.equal(res2.status, 200)
    assert.equal(sentBodies.length, 2)
    // Tools stripped deterministically, preserving exact order of coding tools and byte-identical across turns
    assert.deepEqual(sentBodies[0].tools.map((t) => t.name), ["exec_command", "apply_patch", "fs"])
    assert.deepEqual(sentBodies[0].tools[2].tools.map((t) => t.name), ["read_file"])
    assert.equal(JSON.stringify(sentBodies[0].tools), JSON.stringify(sentBodies[1].tools))
    const addToolsItem = sentBodies[0].input.find((i) => i.type === "additional_tools")
    assert.deepEqual(addToolsItem.tools.map((t) => t.name), ["grep_files"])
  })

  // Explicitly enabling allowSubagents preserves subagent tools untouched
  await withPlugin(async ({ loader }) => {
    let sentTools = null
    globalThis.fetch = async (_url, init) => {
      sentTools = parseBody(init).tools
      return Response.json({ status: "completed", output: [] })
    }
    const tools = [
      { type: "function", name: "exec_command", parameters: { type: "object" } },
      { type: "function", name: "spawn_agent", parameters: { type: "object" } },
    ]
    const res = await send(loader, [{ role: "user", content: "allow subagents" }], {}, { tools })
    assert.equal(res.status, 200)
    assert.deepEqual(sentTools.map((t) => t.name), ["exec_command", "spawn_agent"])
  }, { allowSubagents: true })
})

test("压缩摘要自动提取工作区文件与命令锚点并增强模型交接防失忆提示", async () => {
  await withPlugin(async ({ loader }) => {
    let modelCompactionSent = null
    globalThis.fetch = async (_url, init) => {
      modelCompactionSent = parseBody(init)
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "MODEL_HANDOFF_OK" }] }],
      })
    }
    const history = [
      { role: "user", content: "修复 src/loader.mjs 里的子代理过滤并跑测试" },
      {
        type: "custom_tool_call",
        call_id: "p1",
        name: "apply_patch",
        input: "*** Begin Patch\n*** Update File: src/loader.mjs\n@@\n-old\n+new\n*** End Patch",
      },
      { type: "custom_tool_call_output", call_id: "p1", output: "Success. Updated src/loader.mjs" },
      {
        type: "function_call",
        call_id: "c1",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "node --test tests/plugin.test.mjs" }),
      },
      { type: "function_call_output", call_id: "c1", output: "Process exited with code 0\npass 120" },
      { role: "assistant", content: "已完成修改并通过全部 120 项测试。" },
      { role: "user", content: COMPACT_PROMPT },
    ]
    const res = await send(loader, history, {}, { tools: [], stream: false })
    assert.equal(res.status, 200)
    const summaryText = (await res.json()).output[0].content[0].text
    assert.match(summaryText, /## Workspace anchors \(files & commands\)/)
    assert.match(summaryText, /src\/loader\.mjs/)
    assert.match(summaryText, /node --test tests\/plugin\.test\.mjs/)
    assert.match(summaryText, /MODEL_HANDOFF_OK/)
    const promptSentToModel = modelCompactionSent.input.at(-1).content[0].text
    assert.match(promptSentToModel, /Preserve exact file paths/)
  }, {
    compactionMode: "model",
    compactionModel: "openkodo/deepseek-v4.1-flash-1214",
  })
})

test("跨版本升级兼容：v0.1.39 过滤合并 AGENTS.md+提问生成的工具交接 replay，在新版本继续工具回传仍精确匹配不报 handoff_mismatch", async () => {
  const key = "upgrade-handoff-account"
  await withPlugin(async ({ loader, dir }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(parseBody(init))
      return Response.json({ status: "completed", output: [] })
    }
    const mergedAgentsUser = {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nRun tests.\n</INSTRUCTIONS>" },
        { type: "input_text", text: "请修复登录边界问题" },
      ],
    }
    const followUser = { type: "message", role: "user", content: [{ type: "input_text", text: "继续查下一处" }] }
    const call1 = { type: "function_call", call_id: "c_up_1", name: "exec_command", arguments: "{\"cmd\":\"npm test\"}" }
    const out1 = { type: "function_call_output", call_id: "c_up_1", output: "ok 1" }
    const call2 = { type: "function_call", call_id: "c_up_2", name: "exec_command", arguments: "{\"cmd\":\"git diff\"}" }
    const out2 = { type: "function_call_output", call_id: "c_up_2", output: "ok 2" }

    // Construct the exact replay hash v0.1.39 would have saved (excluding mergedAgentsUser as a legacy instruction)
    const legacyPrefix = [followUser, call1, out1]
    const canonical = (items) => JSON.stringify(items, (_, v) => (
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
        : v
    ))
    const { identityKey, sessionHash } = await import("../src/continuity.mjs")
    const legacyBoundary = {
      index: legacyPrefix.length - 1,
      hash: sessionHash(JSON.stringify(legacyPrefix)),
      replay: {
        index: legacyPrefix.length - 1,
        hash: sessionHash(canonical(legacyPrefix)),
        taskHash: sessionHash("继续查下一处"),
      },
    }
    const accountKey = sessionHash(key)
    const id = identityKey(new Headers({ "x-magpie-session": "session-root", "session-id": "upgrade-sess" }), {})
    const scope = `${accountKey}\0${id}`
    const sessionsPath = join(dir, "sessions.json")
    await writeFile(sessionsPath, JSON.stringify({
      version: 1,
      sessions: {
        [sessionHash(scope)]: {
          alias: "01999999-aaaa-7bbb-8ccc-000000000001",
          count: 10,
          lastSeen: Date.now(),
          handoff: legacyBoundary,
        },
      },
      owners: {},
      accounts: {},
    }, null, 2), "utf8")

    const reloadedPlugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir, strictAccountBinding: false })
    const reloadedLoader = await reloadedPlugin.auth.loader(async () => ({ type: "api", key }))

    // Next tool output turn after upgrading from 0.1.39 -> 0.1.43 must match seamlessly (200, NOT 400 handoff_mismatch)
    const res = await send(
      reloadedLoader,
      [mergedAgentsUser, followUser, call1, out1, call2, out2],
      { "session-id": "upgrade-sess" },
    )
    assert.equal(res.status, 200, await res.clone().text())
    assert.equal(sent.length, 1)
    assert.equal(sent[0].prompt_cache_key, "01999999-aaaa-7bbb-8ccc-000000000001")

    // Tampered tool output must STILL be rejected with 400 handoff_mismatch
    const tampered = await send(
      reloadedLoader,
      [mergedAgentsUser, followUser, call1, { ...out1, output: "TAMPERED" }, call2, out2],
      { "session-id": "upgrade-sess" },
    )
    assert.equal(tampered.status, 400)
    assert.match((await tampered.json()).error.message, /无法核对本次历史与已保存的交接点/)
  }, {}, key)
})

