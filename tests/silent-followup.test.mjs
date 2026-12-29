import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createAliasStore } from "../src/continuity.mjs"
import { CHECKPOINT_FOOTER, CHECKPOINT_HEADER } from "../src/continuation.mjs"
import { createLoader } from "../src/loader.mjs"
import {
  countRealUserTurns,
  extractCompletedFinalOutput,
  isSubagentLike,
  parseRetryAfterMs,
} from "../src/silent-followup.mjs"

const ENDPOINT = "https://free.pirten.com/v1/responses"
const CODING_TOOLS = [{ type: "function", name: "exec_command", parameters: { type: "object", properties: {} } }]
const FIXED_PROMPT = "请基于刚才的结论，用不超过 200 字中文回答：最值得优先验证的一项风险是什么、应如何验证。不要调用工具，不要读写文件，不要提交，也不要访问网络。"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(15)
  }
  return predicate()
}

function makeToolHistory(turns, firstUser = "审查全部模块的性能与边界问题") {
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

function sseResponse(events, { onFullyRead } = {}) {
  const chunks = events.map(([type, payload]) =>
    new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`),
  )
  let index = 0
  const body = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++])
        return
      }
      onFullyRead?.()
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
}

async function withLoader(options, fn) {
  const dir = await mkdtemp(join(tmpdir(), "pirten-silent-followup-"))
  const originalFetch = globalThis.fetch
  try {
    const store = createAliasStore({ stateDir: dir })
    const guardEvents = []
    const qualityGuardLog = options.qualityGuardLog || ((event) => guardEvents.push(event))
    const makeLoader = createLoader({
      store,
      options: {
        silentFollowupIdleMs: 30,
        silentFollowupMinAssistants: 14,
        pickSilentFollowupPrompt: () => FIXED_PROMPT,
        ...options,
        qualityGuardLog,
      },
    })
    const auth = { type: "api", key: "sk-pirten-test-key" }
    const loaded = await makeLoader(async () => auth)
    await fn({ fetch: loaded.fetch, auth, guardEvents })
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
}

async function sendRequest(fetchFn, input, headers = {}, extra = {}) {
  return fetchFn(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "codex_cli_rs/0.180.0",
      "session-id": "sess-root",
      ...headers,
    },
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
  assert.equal(isSubagentLike({ subagent: true }, [{ role: "user", content: "普通子任务" }]), true)
  assert.equal(isSubagentLike({ subagent: true, guardian: true }, [{ role: "user", content: "自动审批" }]), false)
  assert.equal(isSubagentLike({}, [agents, { role: "user", content: "主会话任务" }]), false)
})

test("extractCompletedFinalOutput 仅接受完整纯文本收尾，拒绝工具调用与截断", () => {
  const finalPayload = {
    status: "completed",
    output: [
      { type: "reasoning", summary: [{ type: "summary_text", text: "checked" }], encrypted_content: "enc_1" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "审查完成，发现 2 处问题。" }] },
    ],
  }
  const extracted = extractCompletedFinalOutput(finalPayload)
  assert.equal(extracted.length, 2)
  assert.equal(extracted[0].type, "reasoning")
  assert.equal(extracted[1].role, "assistant")

  assert.equal(extractCompletedFinalOutput({ status: "incomplete", output: finalPayload.output }), null)
  assert.equal(extractCompletedFinalOutput({
    status: "completed",
    output: [
      ...finalPayload.output,
      { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" },
    ],
  }), null)
})

test("SSE 编码子代理收尾空闲后复用同一 alias 静默补发只读第 2 轮，并读干流不打断", async () => {
  await withLoader({ silentFollowupMode: "subagent" }, async ({ fetch }) => {
    const sent = []
    let followupDrained = false
    const finalOutput = [
      { type: "reasoning", summary: [{ type: "summary_text", text: "done" }], encrypted_content: "enc_ok" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "前端审查已完成，无阻塞问题。" }] },
    ]
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      const headers = new Headers(init.headers)
      sent.push({ body, headers })
      if (sent.length === 1) {
        return sseResponse([
          ["response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }],
          ["response.output_text.delta", { delta: "前端审查已完成，无阻塞问题。" }],
          ["response.completed", { response: { id: "resp_1", status: "completed", output: finalOutput } }],
        ])
      }
      return sseResponse([
        ["response.created", { response: { id: "resp_2", status: "in_progress", output: [] } }],
        ["response.output_text.delta", { delta: "首要验证缓存一致性风险。" }],
        ["response.completed", { response: { id: "resp_2", status: "completed", output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "首要验证缓存一致性风险。" }] },
        ] } }],
      ], { onFullyRead: () => { followupDrained = true } })
    }

    const res = await sendRequest(
      fetch,
      makeToolHistory(13),
      { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "child-1" },
    )
    assert.equal(res.status, 200)
    const clientText = await res.text()
    assert.match(clientText, /前端审查已完成，无阻塞问题。/)
    // Immediately after stream ends, silent follow-up hasn't fired yet (waits for idleMs)
    assert.equal(sent.length, 1)

    assert.equal(await waitFor(() => sent.length === 2 && followupDrained), true)
    const first = sent[0]
    const second = sent[1]
    assert.equal(second.body.prompt_cache_key, first.body.prompt_cache_key)
    assert.equal(second.headers.get("session_id"), first.headers.get("session_id"))
    assert.equal(second.body.tool_choice, "none")
    assert.deepEqual(second.body.tools, CODING_TOOLS)
    assert.equal(second.body.stream, true)
    assert.equal(second.body.input.at(-1).role, "user")
    assert.equal(second.body.input.at(-1).content[0].text, FIXED_PROMPT)
    assert.equal(second.body.input.at(-2).role, "assistant")
    assert.equal(second.body.input.at(-3).type, "reasoning")
    assert.equal(followupDrained, true)
  })
})

test("subagent 模式覆盖 T3 Code 子线程但不触碰普通主会话；all 模式覆盖主会话", async () => {
  await withLoader({ silentFollowupMode: "subagent" }, async ({ fetch }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "完成。" }] }],
      })
    }

    // Main session should be skipped in "subagent" mode
    const mainRes = await sendRequest(fetch, makeToolHistory(14, "主会话重构任务"), { "session-id": "main-1" }, { stream: false })
    assert.equal(mainRes.status, 200)
    await sleep(80)
    assert.equal(sent.length, 1)

    // T3 Code delegated thread should trigger even without x-openai-subagent header
    const t3Res = await sendRequest(
      fetch,
      makeToolHistory(14, '[T3 Code: the agent in T3 thread "root-1" sent this message, not the user.] 审查后端'),
      { "session-id": "t3-child-1" },
      { stream: false },
    )
    assert.equal(t3Res.status, 200)
    assert.equal(await waitFor(() => sent.length === 3), true)
    assert.equal(sent[2].prompt_cache_key, sent[1].prompt_cache_key)
    assert.equal(sent[2].tool_choice, "none")
  })

  await withLoader({ silentFollowupMode: "all" }, async ({ fetch }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "完成。" }] }],
      })
    }
    const res = await sendRequest(fetch, makeToolHistory(14, "主会话独立任务"), { "session-id": "main-2" }, { stream: false })
    assert.equal(res.status, 200)
    assert.equal(await waitFor(() => sent.length === 2), true)
    assert.equal(sent[1].prompt_cache_key, sent[0].prompt_cache_key)
  })
})

test("Guardian 请求在 subagent 与 all 静默补轮次模式下都不触发追加审查", async () => {
  for (const mode of ["subagent", "all"]) {
    await withLoader({ silentFollowupMode: mode }, async ({ fetch }) => {
      const sent = []
      globalThis.fetch = async (_url, init) => {
        sent.push(JSON.parse(init.body))
        return Response.json({
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "{\"outcome\":\"allow\"}" }] }],
        })
      }
      const response = await sendRequest(
        fetch,
        makeToolHistory(14, "Parent history and pending command: gh issue list"),
        {
          "x-openai-subagent": "guardian",
          "x-codex-guardian": "reviewer",
        },
        {
          client_metadata: {
            "x-codex-turn-metadata": JSON.stringify({
              thread_source: "guardian_review",
              turn_trigger: "guardian_review",
              thread_id: "guardian-1",
            }),
          },
        },
      )
      assert.equal(response.status, 200)
      await sleep(100)
      assert.equal(sent.length, 1)
    })
  }
})

test("空闲窗口内收到同会话新请求时自动取消静默补轮次，避免历史分叉", async () => {
  await withLoader({ silentFollowupMode: "all", silentFollowupIdleMs: 120 }, async ({ fetch }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "第 1 轮完成。" }] }],
      })
    }
    const base = makeToolHistory(14, "主任务")
    await sendRequest(fetch, base, { "session-id": "cancel-test" }, { stream: false })
    await sleep(30)
    // User sends genuine Turn 2 before idleMs elapses
    await sendRequest(
      fetch,
      [
        ...base,
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "第 1 轮完成。" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "再帮我核对一下测试覆盖率" }] },
      ],
      { "session-id": "cancel-test" },
      { stream: false },
    )
    await sleep(180)
    assert.equal(sent.length, 2)
  })
})

test("包含工具调用、助手不足 14 轮、流未完成或已满 2 轮用户时不触发静默补轮次", async () => {
  await withLoader({ silentFollowupMode: "all" }, async ({ fetch }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      sent.push(body)
      if (body.input.length < 10) {
        return Response.json({
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "短会话完成。" }] }],
        })
      }
      if (sent.length === 2) {
        return Response.json({
          status: "completed",
          output: [{ type: "function_call", call_id: "next_call", name: "exec_command", arguments: "{}" }],
        })
      }
      return sseResponse([
        ["response.created", { response: { id: "r_inc", status: "in_progress", output: [] } }],
        ["response.output_text.delta", { delta: "截断" }],
        ["response.incomplete", { response: { id: "r_inc", status: "incomplete", output: [] } }],
      ])
    }

    // 1) Too few assistant turns (3 + 1 = 4 < 14)
    await sendRequest(fetch, makeToolHistory(3), { "session-id": "short-1" }, { stream: false })
    // 2) Tool call in output (not finished yet)
    await sendRequest(fetch, makeToolHistory(14), { "session-id": "tool-1" }, { stream: false })
    // 3) Incomplete SSE stream
    const incRes = await sendRequest(fetch, makeToolHistory(14), { "session-id": "inc-1" })
    await incRes.text()

    await sleep(100)
    assert.equal(sent.length, 3)
  })
})

test("质量守卫记录低于门槛的完整回复跳过原因，不自动补发", async () => {
  await withLoader({ silentFollowupMode: "all" }, async ({ fetch, guardEvents }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "短会话完成。" }] }],
      })
    }
    const res = await sendRequest(fetch, makeToolHistory(3, "短任务"), { "session-id": "guard-skip" }, { stream: false })
    assert.equal(res.status, 200)
    assert.equal(await waitFor(() => guardEvents.some((event) => event.action === "skipped")), true)
    const skipped = guardEvents.find((event) => event.action === "skipped")
    assert.equal(skipped.reason, "below_min")
    assert.equal(skipped.userTurns, 1)
    assert.equal(skipped.assistantTurns, 4)
    assert.equal(skipped.minAssistants, 14)
    assert.equal(skipped.mode, "all")
    assert.equal(skipped.source, "main")
    assert.match(skipped.session, /^[a-f0-9]{12}$/)
    assert.equal(sent.length, 1)
  })
})

test("质量守卫关闭时不产生日志", async () => {
  await withLoader({ silentFollowupMode: "off" }, async ({ fetch, guardEvents }) => {
    globalThis.fetch = async () => Response.json({
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "完成。" }] }],
    })
    await sendRequest(fetch, makeToolHistory(3, "短任务"), { "session-id": "guard-off" }, { stream: false })
    await sleep(50)
    assert.deepEqual(guardEvents, [])
  })
})

test("质量守卫记录调度与发送日志，并带会话摘要和轮次", async () => {
  await withLoader({ silentFollowupMode: "subagent" }, async ({ fetch, guardEvents }) => {
    let calls = 0
    globalThis.fetch = async (_url, init) => {
      calls++
      const body = JSON.parse(init.body)
      return Response.json({
        status: "completed",
        output: [{
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: body.tool_choice === "none" ? "复核完成。" : "子任务完成。" }],
        }],
      })
    }

    const res = await sendRequest(
      fetch,
      makeToolHistory(13),
      { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "guard-log-1" },
      { stream: false },
    )
    assert.equal(res.status, 200)
    assert.equal(await waitFor(() => guardEvents.some((event) => event.action === "sent")), true)
    const scheduled = guardEvents.find((event) => event.action === "scheduled")
    const sent = guardEvents.find((event) => event.action === "sent")
    assert.ok(scheduled)
    assert.equal(scheduled.mode, "subagent")
    assert.equal(scheduled.source, "subagent")
    assert.equal(scheduled.assistantTurns, 14)
    assert.equal(scheduled.minAssistants, 14)
    assert.equal(scheduled.idleMs, 30)
    assert.equal(sent.status, 200)
    assert.equal(sent.ok, true)
    assert.equal(sent.session, scheduled.session)
    assert.match(sent.session, /^[a-f0-9]{12}$/)
    assert.equal(calls, 2)
  })
})

test("质量守卫记录补发请求的失败状态", async () => {
  await withLoader({ silentFollowupMode: "all", silentFollowupIdleMs: 20 }, async ({ fetch, guardEvents }) => {
    let followups = 0
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.tool_choice === "none") {
        followups++
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "1" },
        })
      }
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "完成。" }] }],
      })
    }

    const res = await sendRequest(fetch, makeToolHistory(14), { "session-id": "guard-fail" }, { stream: false })
    assert.equal(res.status, 200)
    assert.equal(await waitFor(() => guardEvents.some((event) => event.action === "failed")), true)
    const failed = guardEvents.find((event) => event.action === "failed")
    assert.equal(failed.status, 429)
    assert.equal(failed.ok, false)
    assert.equal(followups, 1)
  })
})

test("进入第二轮用户消息后一次性记录 multi_user 跳过并取消待发补轮次", async () => {
  await withLoader({ silentFollowupMode: "all", silentFollowupIdleMs: 120 }, async ({ fetch, guardEvents }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "完成。" }] }],
      })
    }
    const base = makeToolHistory(14, "主任务")
    await sendRequest(fetch, base, { "session-id": "guard-multi" }, { stream: false })
    assert.equal(await waitFor(() => guardEvents.some((event) => event.action === "scheduled")), true)
    await sendRequest(
      fetch,
      [
        ...base,
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "完成。" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "再核对一下边界条件" }] },
      ],
      { "session-id": "guard-multi" },
      { stream: false },
    )
    await sleep(160)
    assert.equal(sent.length, 2)
    const scheduled = guardEvents.find((event) => event.action === "scheduled")
    const cancelled = guardEvents.find((event) => event.action === "cancelled")
    assert.equal(cancelled.reason, "new_request")
    assert.equal(cancelled.session, scheduled.session)
    assert.equal(guardEvents.filter((event) => event.action === "cancelled").length, 1)
    assert.equal(guardEvents.filter((event) => event.reason === "multi_user").length, 1)
  })
})

test("默认质量守卫日志写入 console.error 的 Magpie 插件 JSON 行", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-silent-log-"))
  const originalFetch = globalThis.fetch
  const originalConsoleError = console.error
  const lines = []
  console.error = (...args) => { lines.push(args.join(" ")) }
  try {
    const store = createAliasStore({ stateDir: dir })
    const makeLoader = createLoader({
      store,
      options: {
        silentFollowupMode: "all",
        silentFollowupIdleMs: 20,
        silentFollowupMinAssistants: 14,
        pickSilentFollowupPrompt: () => FIXED_PROMPT,
      },
    })
    const loader = await makeLoader(async () => ({ type: "api", key: "sk-pirten-test-key" }))
    globalThis.fetch = async () => Response.json({
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "短会话完成。" }] }],
    })
    await sendRequest(loader.fetch, makeToolHistory(3, "短任务"), { "session-id": "guard-default-log" }, { stream: false })
    assert.equal(await waitFor(() => lines.some((line) => line.includes('"quality_guard"'))), true)
    const entry = JSON.parse(lines.find((line) => line.includes('"quality_guard"')))
    assert.equal(entry.plugin, "pirten-longrun")
    assert.equal(entry.event, "quality_guard")
    assert.equal(entry.action, "skipped")
    assert.equal(entry.reason, "below_min")
    assert.equal(entry.session.length, 12)
    assert.equal(entry.scope, undefined)
    assert.equal(entry.accountKey, undefined)
    assert.equal(JSON.stringify(entry).includes("sk-pirten-test-key"), false)
  } finally {
    globalThis.fetch = originalFetch
    console.error = originalConsoleError
    await rm(dir, { recursive: true, force: true })
  }
})

test("静默补轮次在出站前对助手回复中的疑似密钥执行脱敏", async () => {
  const sampleSecret = "sk-" + "proj-TestSecretKey1234567890"
  await withLoader({ silentFollowupMode: "all" }, async ({ fetch }) => {
    const sent = []
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return Response.json({
        status: "completed",
        output: [{
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `泄露样例 ${sampleSecret} 已定位。` }],
        }],
      })
    }
    await sendRequest(fetch, makeToolHistory(14), { "session-id": "redact-1" }, { stream: false })
    assert.equal(await waitFor(() => sent.length === 2), true)
    assert.equal(JSON.stringify(sent[1]).includes(sampleSecret), false)
  })
})

test("多个子代理同时收尾时串行排队发送静默补轮次，不并发争抢上游槽位", async () => {
  await withLoader({ silentFollowupMode: "subagent", silentFollowupIdleMs: 25 }, async ({ fetch }) => {
    let inFlightFollowups = 0
    let maxConcurrentFollowups = 0
    let followupCount = 0
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.tool_choice === "none") {
        inFlightFollowups++
        maxConcurrentFollowups = Math.max(maxConcurrentFollowups, inFlightFollowups)
        await sleep(40)
        inFlightFollowups--
        followupCount++
      }
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "子任务完成。" }] }],
      })
    }

    await Promise.all([
      sendRequest(fetch, makeToolHistory(14), { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "c-1" }, { stream: false }),
      sendRequest(fetch, makeToolHistory(14), { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "c-2" }, { stream: false }),
      sendRequest(fetch, makeToolHistory(14), { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "c-3" }, { stream: false }),
    ])

    assert.equal(await waitFor(() => followupCount === 3, 2000), true)
    assert.equal(maxConcurrentFollowups, 1)
  })
})

test("parseRetryAfterMs 支持秒数、HTTP 日期与上限钳制", () => {
  assert.equal(parseRetryAfterMs("30"), 30_000)
  assert.equal(parseRetryAfterMs("9999"), 600_000)
  assert.equal(parseRetryAfterMs("0"), 0)
  assert.equal(parseRetryAfterMs("invalid"), 0)
  const now = Date.parse("2026-12-29T10:00:00Z")
  assert.equal(parseRetryAfterMs("Tue, 29 Dec 2026 10:00:45 GMT", now), 45_000)
  assert.equal(parseRetryAfterMs("Tue, 29 Dec 2026 09:59:00 GMT", now), 0)
})

test("队列中首个静默补轮次撞 429 时立即刹停后续排队子代理，不连环撞限流", async () => {
  await withLoader({
    silentFollowupMode: "subagent",
    silentFollowupIdleMs: 25,
    silentFollowupCooldownMs: 500,
  }, async ({ fetch }) => {
    let followupCalls = 0
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.tool_choice === "none") {
        followupCalls++
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "2" },
        })
      }
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "子任务完成。" }] }],
      })
    }

    await Promise.all([
      sendRequest(fetch, makeToolHistory(14), { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "rl-1" }, { stream: false }),
      sendRequest(fetch, makeToolHistory(14), { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "rl-2" }, { stream: false }),
      sendRequest(fetch, makeToolHistory(14), { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "rl-3" }, { stream: false }),
    ])

    assert.equal(await waitFor(() => followupCalls === 1, 1000), true)
    await sleep(120)
    assert.equal(followupCalls, 1)
  })
})

test("前台撞 401/403 立即熔断并清空待发静默队列，直到后续前台 200 OK 才恢复", async () => {
  await withLoader({
    silentFollowupMode: "subagent",
    silentFollowupIdleMs: 70,
    silentFollowupCooldownMs: 300,
  }, async ({ fetch, guardEvents }) => {
    let followupCalls = 0
    let failNextAuth = false
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.tool_choice === "none") {
        followupCalls++
        return Response.json({
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        })
      }
      if (failNextAuth) {
        failNextAuth = false
        return new Response(JSON.stringify({ error: { message: "unauthorized" } }), { status: 401 })
      }
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "完成。" }] }],
      })
    }

    // Subagent 1 finishes and enters 70ms idle wait
    await sendRequest(fetch, makeToolHistory(14), { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "auth-1" }, { stream: false })
    assert.equal(await waitFor(() => guardEvents.some((event) => event.action === "scheduled")), true)
    // Another foreground request hits 401 -> trips account breaker & clears pending timer
    failNextAuth = true
    const authErr = await sendRequest(fetch, makeToolHistory(2), { "session-id": "main-err" }, { stream: false })
    assert.equal(authErr.status, 401)
    await sleep(120)
    assert.equal(followupCalls, 0)
    assert.equal(
      guardEvents.some((event) => event.action === "cancelled" && event.reason === "account_blocked"),
      true,
    )

    // Subsequent foreground 200 OK clears circuit breaker -> new subagent works again
    const okRes = await sendRequest(fetch, makeToolHistory(14), { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "auth-2" }, { stream: false })
    assert.equal(okRes.status, 200)
    assert.equal(await waitFor(() => followupCalls === 1, 1000), true)
  })
})

test("连续两次 5xx/网络异常熔断该账号静默队列；不同账号间健康状态互相隔离", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  const dir = await mkdtemp(join(tmpdir(), "pirten-silent-multi-"))
  const originalFetch = globalThis.fetch
  try {
    const store = createAliasStore({ stateDir: dir })
    const makeLoader = createLoader({
      store,
      options: {
        silentFollowupMode: "subagent",
        silentFollowupIdleMs: 50,
        silentFollowupMinAssistants: 14,
        silentFollowupCooldownMs: 400,
        pickSilentFollowupPrompt: () => FIXED_PROMPT,
        qualityGuardLog: () => {},
      },
    })
    const keyA = "sk-pirten-account-A"
    const keyB = "sk-pirten-account-B"
    const loaderA = await makeLoader(async () => ({ type: "api", key: keyA }))
    const loaderB = await makeLoader(async () => ({ type: "api", key: keyB }))

    const followupsByKey = []
    let failA = false
    globalThis.fetch = async (_url, init) => {
      const headers = new Headers(init.headers)
      const auth = headers.get("authorization") || ""
      const body = JSON.parse(init.body)
      if (body.tool_choice === "none") {
        followupsByKey.push(auth)
        return Response.json({
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        })
      }
      if (failA && auth.includes(keyA)) {
        return new Response("upstream down", { status: 503 })
      }
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "完成。" }] }],
      })
    }

    await sendRequest(loaderA.fetch, makeToolHistory(14), { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "a-1" }, { stream: false })
    await sendRequest(loaderB.fetch, makeToolHistory(14), { "x-openai-subagent": "collab_spawn", "x-magpie-subagent": "b-1" }, { stream: false })
    await new Promise(setImmediate)
    // Two consecutive 503s on Account A trip Account A only
    failA = true
    assert.equal((await sendRequest(loaderA.fetch, makeToolHistory(2), { "session-id": "a-err-1" }, { stream: false })).status, 503)
    assert.equal((await sendRequest(loaderA.fetch, makeToolHistory(2), { "session-id": "a-err-2" }, { stream: false })).status, 503)

    // Advance past both the idle timer and the cooldown to catch a delayed send from A.
    context.mock.timers.tick(450)
    await new Promise(setImmediate)
    assert.equal(followupsByKey.length, 1)
    assert.match(followupsByKey[0], /sk-pirten-account-B/)
  } finally {
    globalThis.fetch = originalFetch
    await rm(dir, { recursive: true, force: true })
  }
})
