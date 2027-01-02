import assert from "node:assert/strict"
import test from "node:test"
import { inspectStream, probeNonStream } from "../src/stream.mjs"

const encoder = new TextEncoder()
const event = (type, payload = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`

test("分块完成帧只上报一次用量，透传的 SSE 字节保持原样", async () => {
  const payload = { usage: { input_tokens: 123 }, output: [{ text: "完成" }] }
  const raw = event("response.output_text.delta", { delta: "开始" }) + event("response.completed", { response: payload })
  const bytes = encoder.encode(raw)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 100))
      controller.enqueue(bytes.slice(100, -9))
      controller.enqueue(bytes.slice(-9))
      controller.close()
    },
  })
  const seen = []
  const result = await inspectStream(new Response(stream, { headers: { "content-type": "text/event-stream" } }), {
    onComplete: value => seen.push(value),
  })
  assert.equal(await result.response.text(), raw)
  assert.deepEqual(seen, [payload])
})

test("初始 SSE 失败帧在零输出时可识别并可取消旧流", async () => {
  let cancelled = false
  const raw = event("response.created", { response: { output: [] } }) +
    event("response.failed", { response: { error: { message: "当前会话已达 100 轮上限" } } })
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(raw)) },
    cancel() { cancelled = true },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const result = await inspectStream(response)
  assert.equal(result.limit, "upstream_turn_limit")
  await result.response.body.cancel()
  assert.equal(cancelled, true)
})

test("空的 output_item/content_part 前置帧不会误判为已输出，失败仍可重试", async () => {
  const raw = event("response.created", { response: { output: [] } }) +
    event("response.output_item.added", { item: { type: "message", content: [] } }) +
    event("response.content_part.added", { part: { type: "output_text", text: "" } }) +
    event("response.reasoning_summary_part.added", { part: { type: "summary_text", text: "" } }) +
    event("response.failed", { response: { error: { message: "当前会话已达 100 轮上限" } } })
  const result = await inspectStream(new Response(raw, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }))
  assert.equal(result.limit, "upstream_turn_limit")
  assert.equal(await result.response.text(), raw)
})

test("非空 output_item 前置帧视为已输出，随后失败不重试", async () => {
  const raw = event("response.output_item.added", {
    item: { type: "message", content: [{ type: "output_text", text: "visible" }] },
  }) + event("response.failed", { response: { error: { message: "当前会话已达 100 轮上限" } } })
  const result = await inspectStream(new Response(raw, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }))
  assert.equal(result.limit, null)
})

test("reasoning 密文前置帧视为已输出，空 reasoning 摘要前置帧不阻断重试", async () => {
  const encrypted = event("response.output_item.added", {
    item: { type: "reasoning", summary: [], encrypted_content: "opaque" },
  }) + event("response.failed", { response: { error: { message: "当前会话已达 100 轮上限" } } })
  assert.equal((await inspectStream(new Response(encrypted, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }))).limit, null)

  const empty = event("response.output_item.added", {
    item: { type: "reasoning", summary: [], encrypted_content: undefined },
  }) + event("response.failed", { response: { error: { message: "当前会话已达 100 轮上限" } } })
  assert.equal((await inspectStream(new Response(empty, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }))).limit, "upstream_turn_limit")
})

test("已产生正文后不重试，SSE 字节与顺序完整透传", async () => {
  const raw = event("response.created", { response: { output: [] } }) +
    event("response.output_text.delta", { delta: "partial" }) +
    event("response.failed", { response: { error: { message: "当前会话已达 100 轮上限" } } })
  const response = new Response(raw, {
    status: 200,
    headers: { "content-type": "text/event-stream", "content-length": String(raw.length), "x-request-id": "keep" },
  })
  const result = await inspectStream(response)
  assert.equal(result.limit, null)
  assert.equal(result.response.headers.get("content-length"), null)
  assert.equal(result.response.headers.get("x-request-id"), "keep")
  assert.equal(await result.response.text(), raw)
})

test("分块 UTF-8、CRLF 与多行 data 解析时不改字节", async () => {
  const raw = "event: response.failed\r\ndata: {\"response\":\r\ndata: {\"error\":{\"message\":\"当前会话上下文已接近 250K 上限，继续😀\"}}}\r\n\r\n"
  const bytes = encoder.encode(raw)
  const response = new Response(new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 5) controller.enqueue(bytes.slice(offset, offset + 5))
      controller.close()
    },
  }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
  const result = await inspectStream(response)
  assert.equal(result.limit, "context_limit")
  assert.ok(await result.response.text() === raw)
})

test("非 SSE 上限错误返回可重试类型，普通错误保留状态与正文", async () => {
  const limited = Response.json({ error: { message: "本会话累计调用已达 100 次上限" } }, { status: 400 })
  assert.equal((await probeNonStream(limited)).limit, "upstream_call_limit")

  const ordinary = Response.json({ error: { code: "bad_request", message: "invalid arguments" } }, {
    status: 400,
    headers: { "x-request-id": "kept" },
  })
  const result = await probeNonStream(ordinary)
  assert.equal(result.limit, null)
  assert.equal(result.response.status, 400)
  assert.equal(result.response.headers.get("x-request-id"), "kept")
  assert.match(result.errorText, /invalid arguments/)
  assert.deepEqual(await result.response.json(), { error: { code: "bad_request", message: "invalid arguments" } })
})

test("非 SSE 已输出工具调用时遇到上限也不重放", async () => {
  const output = [{ type: "function_call", call_id: "a", name: "write", arguments: "{}" }]
  const message = "GPT 本会话累计调用已达 140 次上限"
  for (const body of [
    { output, error: { message } }, { response: { output }, error: { message } },
    { output, error: message }, { response: { output, error: { message } } },
  ]) {
    const result = await probeNonStream(Response.json(body, { status: 400 }))
    assert.equal(result.limit, null)
    assert.deepEqual(await result.response.json(), body)
  }
})

test("非 SSE 错误正文回显限制字符串且不在 error.message 时不重试", async () => {
  const echoed = Response.json({
    error: { message: "invalid field" },
    echoed_prompt: "当前会话已达 100 轮上限，请新开会话继续",
  }, { status: 400 })
  const result = await probeNonStream(echoed)
  assert.equal(result.limit, null)
  assert.equal(result.response.status, 400)

  const server = Response.json({ error: { message: "当前会话已达 100 轮上限" } }, { status: 500 })
  assert.equal((await probeNonStream(server)).limit, null)
})

test("成功流在首个输出事件后立即返回，不等待 EOF", async () => {
  let controller
  const stream = new ReadableStream({ start(value) { controller = value } })
  const response = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  controller.enqueue(encoder.encode(event("response.output_text.delta", { delta: "hi" })))
  const result = await inspectStream(response)
  assert.equal(result.limit, null)
  const reader = result.response.body.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /response.output_text.delta/)
  controller.enqueue(encoder.encode(event("response.completed", { response: { output: [] } })))
  controller.close()
  let finished = false
  while (!finished) finished = (await reader.read()).done
  assert.equal(finished, true)
})

test("超过 64 KiB 的单块前缀仍逐字节透传，不丢尾部", async () => {
  const raw = event("response.created", { response: { output: [] } }) +
    event("ping", { note: "x".repeat(70_000) }) +
    event("response.output_text.delta", { delta: "tail" }) +
    event("response.completed", { response: { output: [] } })
  const bytes = encoder.encode(raw)
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 100))
      controller.enqueue(bytes.slice(100, 70_100))
      controller.enqueue(bytes.slice(70_100))
      controller.close()
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const result = await inspectStream(response)
  assert.equal(result.limit, null)
  assert.equal(await result.response.text(), raw)
})

test("单个网络块自身超过 64 KiB 时逐字节无损透传", async () => {
  const raw = event("response.created", { response: { output: [] } }) +
    event("response.output_text.delta", { delta: "tail-after-big-chunk" }) +
    event("response.completed", { response: { output: [] } })
  const bytes = encoder.encode(raw)
  const padded = new Uint8Array(70 * 1024)
  padded.set(bytes)
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(padded)
      controller.close()
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const result = await inspectStream(response)
  const got = new Uint8Array(await result.response.arrayBuffer())
  assert.deepEqual(got, padded)
})

test("仅收到 response.created 时在短宽限后返回，不等待完整启动超时", async () => {
  let controller
  const stream = new ReadableStream({ start(value) { controller = value } })
  const response = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  controller.enqueue(encoder.encode(event("response.created", { response: { output: [] } })))
  const started = Date.now()
  const result = await inspectStream(response, { startupTimeoutMs: 1500 })
  const elapsed = Date.now() - started
  assert.equal(result.limit, null)
  assert.equal(result.started, false)
  assert.ok(elapsed < 700, `expected short prelude grace, waited ${elapsed}ms`)
  const reader = result.response.body.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /response\.created/)
  controller.enqueue(encoder.encode(event("response.output_text.delta", { delta: "later" })))
  controller.close()
  let rest = ""
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    rest += new TextDecoder().decode(next.value)
  }
  assert.match(rest, /later/)
})

test("初始没有任何事件时保留启动超时上限", async () => {
  const stream = new ReadableStream({ start() {} })
  const response = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const started = Date.now()
  const result = await inspectStream(response, { startupTimeoutMs: 150 })
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 120, `expected startup timeout, waited ${elapsed}ms`)
  assert.equal(result.limit, null)
  await result.response.body.cancel()
})

test("首次有效输出后不再解析后续 SSE 分块", async () => {
  let controller
  const stream = new ReadableStream({ start(value) { controller = value } })
  const response = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  controller.enqueue(encoder.encode(event("response.output_text.delta", { delta: "first" })))
  const originalDecode = TextDecoder.prototype.decode
  let decodes = 0
  TextDecoder.prototype.decode = function (...args) {
    decodes++
    return originalDecode.apply(this, args)
  }
  const chunks = []
  try {
    const result = await inspectStream(response)
    const reader = result.response.body.getReader()
    controller.enqueue(encoder.encode(event("response.output_text.delta", { delta: "second" })))
    controller.enqueue(encoder.encode(event("response.output_text.delta", { delta: "third" })))
    controller.close()
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      chunks.push(next.value)
    }
  } finally {
    TextDecoder.prototype.decode = originalDecode
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))))
  assert.match(text, /first/)
  assert.match(text, /second/)
  assert.match(text, /third/)
  assert.equal(decodes, 1, `expected only the prefix chunk to be decoded, got ${decodes}`)
})

test("零输出即 EOF 标记为截断，完成事件后 EOF 不算截断", async () => {
  const early = new Response(event("response.created", { response: { output: [] } }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
  const earlyResult = await inspectStream(early)
  assert.equal(earlyResult.started, false)
  assert.equal(earlyResult.limit, null)
  assert.equal(earlyResult.truncated, true)

  const completedRaw = event("response.created", { response: { output: [] } }) +
    event("response.completed", { response: { output: [] } })
  const completed = await inspectStream(new Response(completedRaw, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }))
  assert.equal(completed.truncated, false)

  const withOutput = event("response.output_text.delta", { delta: "hi" })
  const outputResult = await inspectStream(new Response(withOutput, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }))
  assert.equal(outputResult.truncated, false)
})

