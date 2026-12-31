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
const FIXED_PROMPT = "请基于刚才的结论，用不超过 200 字中文回答：最值得优先验证的一项风险是什么、应如何验证。不要调用工具，不要读写文件，不要提交，也不要访问网络。"
const DAILY_QUOTA_MESSAGE = "你今日的免费额度已用完，北京时间零点恢复"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(15)
  }
  return predicate()
}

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
    const guardEvents = []
    const loader = await createLoader({
      store,
      options: {
        silentFollowupIdleMs: 50,
        silentFollowupMinAssistants: 14,
        pickSilentFollowupPrompt: () => FIXED_PROMPT,
        qualityGuardLog: (event) => guardEvents.push(event),
        ...options,
      },
    })(async () => ({ type: "api", key: "sk-pirten-test-key" }))
    await run({ loader, guardEvents })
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

test("R1 静默补轮次复用首轮派生 ID，保持 header 与 body 一致", async () => {
  await withLoader({ silentFollowupMode: "all", silentFollowupIdleMs: 30 }, async ({ loader }) => {
    const calls = []
    globalThis.fetch = async (_url, init) => {
      calls.push({ headers: new Headers(init.headers), body: JSON.parse(init.body) })
      return completedJson()
    }
    const original = "01a2b104-64ad-79f0-9f27-90d5a5fb1ec4"
    const parent = "01a2b104-1111-7000-8000-000000000010"
    const turnId = "01a2b104-2222-7000-8000-000000000002"
    const rootTurn = "01a2b104-3333-7000-8000-000000000003"
    const turnMeta = {
      session_id: original,
      thread_id: original,
      parent_thread_id: parent,
      turn_id: turnId,
      root_turn_id: rootTurn,
    }
    const response = await send(loader, makeToolHistory(14), {
      "x-magpie-session": original,
      "session-id": original,
      "thread-id": original,
      "x-codex-parent-thread-id": parent,
      "x-codex-turn-metadata": JSON.stringify(turnMeta),
    }, {
      prompt_cache_key: original,
      client_metadata: {
        session_id: original,
        thread_id: original,
        parent_thread_id: parent,
        turn_id: turnId,
        root_turn_id: rootTurn,
        "x-codex-turn-metadata": JSON.stringify(turnMeta),
      },
    })
    await response.json()
    assert.equal(await waitFor(() => calls.length === 2), true)

    const first = JSON.parse(calls[0].headers.get("x-codex-turn-metadata"))
    const secondHeaders = JSON.parse(calls[1].headers.get("x-codex-turn-metadata"))
    const secondBody = JSON.parse(calls[1].body.client_metadata["x-codex-turn-metadata"])
    assert.deepEqual(secondHeaders, first)
    assert.deepEqual(secondBody, first)
    assert.equal(calls[1].body.client_metadata.parent_thread_id, first.parent_thread_id)
  })
})

test("R2 质量守卫按折叠前轮数判断，99 轮不会触发静默补轮次", async () => {
  await withLoader({ silentFollowupMode: "all", silentFollowupIdleMs: 20 }, async ({ loader }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return completedJson()
    }
    const response = await send(loader, makeToolHistory(99))
    await response.json()
    assert.equal(sent.length, 1)
    assert.ok(countModelTurns(sent[0].input) <= 20, "输入应先被折叠到最近轮次")
    await sleep(250)
    assert.equal(sent.length, 1)
  })
})

test("R3 subagent 模式下未包装的 SSE 前台流计入 busy，结束前不派发补轮次", async () => {
  await withLoader({ allowSubagents: true, silentFollowupMode: "subagent", silentFollowupIdleMs: 120 }, async ({ loader, guardEvents }) => {
    let followups = 0
    let initialRequests = 0
    let mainController
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.tool_choice === "none") {
        followups++
        return completedJson("复核完成。")
      }
      initialRequests++
      if (initialRequests === 2) {
        return new Response(new ReadableStream({
          start(controller) {
            mainController = controller
            controller.enqueue(new TextEncoder().encode(
              'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"working"}\n\n',
            ))
          },
        }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
      }
      return completedJson()
    }

    const child = await send(loader, makeToolHistory(14), {
      "session-id": "child-busy",
      "x-openai-subagent": "collab_spawn",
      "x-magpie-subagent": "child-busy",
    }, { stream: false })
    await child.json()
    assert.equal(await waitFor(() => guardEvents.some((event) => event.action === "scheduled")), true)

    const main = await send(loader, makeToolHistory(1), { "session-id": "main-busy", "x-magpie-session": "main-busy" })
    assert.equal(main.status, 200)
    const mainDrain = main.text()

    assert.equal(await waitFor(() => guardEvents.some((event) => event.action === "deferred" && event.reason === "busy")), true)
    assert.equal(followups, 0)
    mainController.close()
    await mainDrain
    assert.equal(await waitFor(() => followups === 1), true)
  })
})

test("R4 每日额度 429 注入的 Retry-After 写入内部冷却状态（JSON/纯文本/SSE）", async () => {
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
      await withLoader({
        silentFollowupMode: "all",
        silentFollowupCooldownMs: 10_000,
      }, async ({ loader, guardEvents }) => {
        globalThis.fetch = async () => tc.makeResponse()
        const response = await send(loader, makeToolHistory(1), {}, { stream: false })
        await response.text()
        const cooldown = guardEvents.find((event) => event.action === "account_cooldown")
        assert.ok(cooldown, `${tc.name}: 应记录账号冷却`)
        assert.equal(cooldown.waitMs, 600_000, `${tc.name}: 应使用北京时间零点注入的 Retry-After`)
        assert.equal(response.status, 429)
        assert.ok(Number(response.headers.get("retry-after")) > 600)
      })
    }
  } finally {
    Date.now = originalNow
  }
})

test("R5 字符串 metadata/client_metadata 中的过期 compaction 标记会被清理并保持字符串格式", async () => {
  await withLoader({ silentFollowupMode: "off" }, async ({ loader }) => {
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
