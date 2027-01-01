import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createAliasStore } from "../src/continuity.mjs"
import { countModelTurns } from "../src/continuation.mjs"
import { createLoader } from "../src/loader.mjs"

const ENDPOINT = "https://free.pirten.com/v1/responses"
const CODING_TOOLS = [{ type: "function", name: "exec_command", parameters: { type: "object", properties: {} } }]
const DAILY_QUOTA_MESSAGE = "你今日的免费额度已用完，北京时间零点恢复"

function makeToolHistory(turns, firstUser = "审查核心运行时") {
  const items = [
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nRun tests.\n</INSTRUCTIONS>" },
        { type: "input_text", text: "<environment_context><cwd>/repo</cwd></environment_context>" },
      ],
    },
    { type: "message", role: "user", content: [{ type: "input_text", text: firstUser }] },
  ]
  for (let i = 0; i < turns; i++) {
    items.push(
      { type: "function_call", call_id: `call_${i}`, name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: `call_${i}`, output: `ok ${i}` },
    )
  }
  return items
}

async function withLoader(options, run) {
  const dir = await mkdtemp(join(tmpdir(), "pirten-runtime-review-"))
  const originalFetch = globalThis.fetch
  try {
    const store = createAliasStore({ stateDir: dir })
    const loader = await createLoader({ store, options })(async () => ({ type: "api", key: "sk-pirten-test-key" }))
    await run({ loader })
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
}

function send(loader, input, headers = {}, extra = {}) {
  return loader.fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-session": "session-root", ...headers },
    body: JSON.stringify({
      model: "gpt-6.3-astra",
      instructions: "You are a coding assistant.",
      tools: CODING_TOOLS,
      reasoning: { effort: "high" },
      stream: true,
      input,
      ...extra,
    }),
  })
}

const completedJson = (text = "完成。") => Response.json({
  status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
})

test("主会话收尾后只转发客户端请求，回落的子代理零出站", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await withLoader({ allowSubagents: true }, async ({ loader }) => {
    let calls = 0
    const reply = await completedJson().json()
    const sse = "event: response.completed\ndata: " + JSON.stringify({ type: "response.completed", response: reply }) + "\n\n"
    globalThis.fetch = async (_url, init) => {
      calls++
      return JSON.parse(init.body).stream
        ? new Response(sse, { headers: { "content-type": "text/event-stream" } })
        : Response.json(reply)
    }
    const main = await send(loader, makeToolHistory(14), {}, { stream: false })
    assert.deepEqual(await main.json(), reply)
    const child = await send(loader, makeToolHistory(14), { "x-magpie-subagent": "child", "session-id": "child" })
    assert.equal(child.status, 400)
    const streamed = await send(loader, makeToolHistory(14), { "session-id": "streamed" })
    assert.equal(await streamed.text(), sse)
    await new Promise(setImmediate)
    t.mock.timers.tick(60_000)
    await new Promise(setImmediate)
    assert.equal(calls, 2)
  })
})

test("长输入只转发折叠后的最近轮次", async () => {
  await withLoader({}, async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return completedJson()
    }
    const response = await send(loader, makeToolHistory(99))
    await response.json()
    assert.equal(sent.length, 1)
    assert.ok(countModelTurns(sent[0].input) <= 20, "输入应先被折叠到最近轮次")
  })
})

test("每日额度 429 返回到北京时间零点的 Retry-After（JSON/纯文本/SSE）", async () => {
  const originalNow = Date.now
  Date.now = () => Date.parse("2026-12-30T10:00:00+08:00")
  try {
    const cases = [
      {
        name: "JSON",
        makeResponse: () => Response.json({ error: { message: DAILY_QUOTA_MESSAGE } }, { status: 429 }),
      },
      {
        name: "plain text",
        makeResponse: () => new Response(DAILY_QUOTA_MESSAGE, {
          status: 429,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      },
      {
        name: "SSE",
        makeResponse: () => new Response(
          `event: error\ndata: ${JSON.stringify({ type: "error", error: { message: DAILY_QUOTA_MESSAGE } })}\n\n`,
          { status: 429, headers: { "content-type": "text/event-stream; charset=utf-8" } },
        ),
      },
    ]
    for (const tc of cases) {
      await withLoader({}, async ({ loader }) => {
        globalThis.fetch = async () => tc.makeResponse()
        const response = await send(loader, makeToolHistory(1), {}, { stream: false })
        await response.text()
        assert.equal(response.status, 429)
        assert.equal(Number(response.headers.get("retry-after")), 14 * 3600, tc.name)
      })
    }
  } finally {
    Date.now = originalNow
  }
})

test("字符串 metadata/client_metadata 中的过期 compaction 标记会被清理并保持字符串格式", async () => {
  await withLoader({}, async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return completedJson()
    }
    const expiry = JSON.stringify({ request_kind: "compaction", compaction: { trigger: "auto" }, keep: "yes" })
    const response = await send(loader, makeToolHistory(1), {}, {
      client_metadata: JSON.stringify({ originator: "codex_exec", "x-codex-turn-metadata": expiry }),
      metadata: JSON.stringify({ trace: "keep", "x-codex-turn-metadata": expiry }),
    })
    await response.json()
    assert.equal(sent.length, 1)
    for (const key of ["client_metadata", "metadata"]) {
      assert.equal(typeof sent[0][key], "string", `${key} 应保持字符串格式`)
      const outer = JSON.parse(sent[0][key])
      const inner = JSON.parse(outer["x-codex-turn-metadata"])
      assert.equal(inner.request_kind, undefined)
      assert.equal(inner.compaction, undefined)
    }
    assert.equal(JSON.parse(sent[0].client_metadata).originator, "codex_exec")
    assert.equal(JSON.parse(sent[0].metadata).trace, "keep")
  })
})
