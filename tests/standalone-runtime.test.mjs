import assert from "node:assert/strict"
import http from "node:http"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import {
  resolvePirtenApiKeyBinding,
  standaloneCodexModel,
  startPirtenRuntimeServer,
} from "../src/runtime.mjs"
import { applyNodeProxyFromEnv } from "../src/proxy.mjs"

function requestLocal(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolveRequest, rejectRequest) => {
    const target = new URL(url)
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
    }, (res) => {
      const chunks = []
      res.on("data", (chunk) => chunks.push(chunk))
      res.on("end", () => resolveRequest({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }))
    })
    req.on("error", rejectRequest)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function responsesBody(model = "gpt-6.3-astra", text = "hello") {
  return JSON.stringify({
    model,
    instructions: "You are a coding agent.",
    input: [{ role: "user", content: text }],
    tools: [{ type: "function", name: "exec_command", parameters: { type: "object" } }],
    stream: false,
  })
}

test("resolvePirtenApiKeyBinding 每轮重读 key 文件并校验账号后缀", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-binding-"))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const keyFile = join(dir, "worker.key")
  await writeFile(keyFile, "sk-round-one-d699\n", "utf8")

  const first = resolvePirtenApiKeyBinding({ apiKeyFile: keyFile, accountId: "d699" })
  assert.equal(first.binding.keyHint, "d699")
  assert.equal(first.binding.apiKeyFile, keyFile)
  assert.match(first.binding.keyFingerprint, /^[0-9a-f]{12}$/)
  assert.equal("apiKey" in first.binding, false)

  await writeFile(keyFile, "sk-round-two-a001\n", "utf8")
  assert.throws(
    () => resolvePirtenApiKeyBinding({ apiKeyFile: keyFile, accountId: "d699" }),
    /worker_account_binding_mismatch/,
  )
  const second = resolvePirtenApiKeyBinding({ apiKeyFile: keyFile, accountId: "a001" })
  assert.equal(second.binding.keyHint, "a001")
  assert.notEqual(second.binding.keyFingerprint, first.binding.keyFingerprint)
  assert.throws(
    () => resolvePirtenApiKeyBinding({ apiKeyFile: join(dir, "missing.key") }),
    /worker_account_binding_not_ready/,
  )
})

test("独立运行时固定 key 模式：本地 token 鉴权、模型目录、Responses 转发与状态落盘", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-runtime-fixed-"))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const keyFile = join(dir, "d699.key")
  await writeFile(keyFile, "sk-test-runtime-d699\n", "utf8")
  const originalFetch = globalThis.fetch
  const upstream = []
  globalThis.fetch = async (url, init) => {
    upstream.push({
      url: String(url),
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body || "{}")),
    })
    return Response.json({ status: "completed", output: [] })
  }
  const server = await startPirtenRuntimeServer({
    port: 0,
    apiKeyFile: keyFile,
    clientToken: "local-runtime-token",
    stateDir: dir,
  })
  context.after(async () => {
    await server.close()
    globalThis.fetch = originalFetch
  })

  assert.equal(server.mode, "fixed-key")
  assert.equal(server.apiKeyHint, "d699")
  const health = await requestLocal(`${server.url}/health`)
  assert.equal(health.status, 200)
  const healthJson = JSON.parse(health.body)
  assert.equal(healthJson.ok, true)
  assert.equal("keyHint" in healthJson, false)
  assert.equal("mode" in healthJson, false)
  const denied = await requestLocal(`${server.url}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong-token" },
    body: responsesBody(),
  })
  assert.equal(denied.status, 401)
  assert.equal(upstream.length, 0)

  const models = await requestLocal(`${server.url}/v1/models`, {
    headers: { authorization: "Bearer local-runtime-token" },
  })
  assert.equal(models.status, 200)
  const modelIds = JSON.parse(models.body).data.map((model) => model.id)
  assert.ok(modelIds.includes("gpt-6.3-astra"))
  assert.equal(modelIds.includes("gemini-4-neon-high"), false)

  const ok = await requestLocal(`${server.url}/v1/responses`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer local-runtime-token",
      session_id: "11111111-2222-4333-8444-555555555555",
    },
    body: responsesBody("gpt-6.3-astra", "standalone runtime request"),
  })
  assert.equal(ok.status, 200)
  assert.equal(upstream.length, 1)
  assert.equal(upstream[0].url, "https://free.pirten.com/v1/responses")
  assert.equal(upstream[0].authorization, "Bearer sk-test-runtime-d699")
  assert.equal(upstream[0].body.model, "gpt-6.3-astra")
  assert.match(upstream[0].body.prompt_cache_key, /^[0-9a-f-]{36}$/)
  assert.ok(JSON.parse(await readFile(join(dir, "sessions.json"), "utf8")).sessions)
})

test("独立运行时客户端 key 模式：不同 Worker 用各自 Authorization key，互不串号", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-runtime-client-keys-"))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const originalFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (_url, init) => {
    seen.push({
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body || "{}")),
    })
    return Response.json({ status: "completed", output: [] })
  }
  const server = await startPirtenRuntimeServer({
    port: 0,
    allowClientKey: true,
    stateDir: dir,
  })
  context.after(async () => {
    await server.close()
    globalThis.fetch = originalFetch
  })

  for (const key of ["sk-worker-one-d699", "sk-worker-two-a001"]) {
    const res = await requestLocal(`${server.url}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        session_id: "22222222-3333-4444-8555-666666666666",
      },
      body: responsesBody("gpt-6.3-astra", `request for ${key}`),
    })
    assert.equal(res.status, 200)
  }
  assert.deepEqual(seen.map((item) => item.authorization), [
    "Bearer sk-worker-one-d699",
    "Bearer sk-worker-two-a001",
  ])
  assert.notEqual(seen[0].body.prompt_cache_key, seen[1].body.prompt_cache_key)

  const missing = await requestLocal(`${server.url}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: responsesBody(),
  })
  assert.equal(missing.status, 401)
  assert.equal(seen.length, 2)

  const malformed = await requestLocal(`${server.url}/v1/responses`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer invalid key with spaces",
    },
    body: responsesBody(),
  })
  assert.equal(malformed.status, 401)
  assert.equal(seen.length, 2)
})

test("独立运行时将上游 SSE 原样流式透传给本地客户端", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-runtime-sse-"))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"response.created","response":{"id":"r1"}}\n\n'))
        controller.enqueue(encoder.encode('data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n'))
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const server = await startPirtenRuntimeServer({
    port: 0,
    apiKey: ["sk", "test", "sse", "token"].join("-"),
    clientToken: "sse-token",
    stateDir: dir,
  })
  context.after(async () => {
    await server.close()
    globalThis.fetch = originalFetch
  })

  const res = await requestLocal(`${server.url}/v1/responses`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer sse-token",
      session_id: "33333333-4444-4555-8666-777777777777",
    },
    body: responsesBody(),
  })
  assert.equal(res.status, 200)
  assert.match(String(res.headers["content-type"]), /text\/event-stream/)
  assert.match(res.body, /response\.completed/)
})

test("standaloneCodexModel 去掉 provider 前缀以复用 Codex 内置 Astra 模型目录", () => {
  assert.equal(standaloneCodexModel("pirten-longrun/gpt-6.3-astra"), "gpt-6.3-astra")
  assert.equal(standaloneCodexModel("gpt-6.2-sol"), "gpt-6.2-sol")
  assert.equal(standaloneCodexModel(""), "gpt-6.3-astra")
})

test("applyNodeProxyFromEnv 为 Node fetch 注入系统代理且不污染调用环境", () => {
  const original = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    NO_PROXY: process.env.NO_PROXY,
  }
  let seen = null
  const applied = applyNodeProxyFromEnv({
    env: { PATH: process.env.PATH || "" },
    platform: "win32",
    systemProxy: () => ({ ProxyEnable: 1, ProxyServer: "127.0.0.1:7897" }),
    setGlobalProxy: () => {
      seen = {
        HTTP_PROXY: process.env.HTTP_PROXY,
        HTTPS_PROXY: process.env.HTTPS_PROXY,
        NO_PROXY: process.env.NO_PROXY,
      }
    },
  })
  assert.equal(applied, true)
  assert.equal(seen.HTTP_PROXY, "http://127.0.0.1:7897")
  assert.equal(seen.HTTPS_PROXY, "http://127.0.0.1:7897")
  assert.match(seen.NO_PROXY, /127\.0\.0\.1/)
  for (const [key, value] of Object.entries(original)) {
    assert.equal(process.env[key], value)
  }
})
