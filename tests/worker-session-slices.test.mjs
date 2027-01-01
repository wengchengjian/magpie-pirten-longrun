import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"

import { computeNodeSplits, evaluateTrainingGate, runCli, splitRolloutByAliasChain } from "../scripts/split-worker-sessions.mjs"

const iso = (ms) => new Date(ms).toISOString()

function userRow(ts, text) {
  return {
    timestamp: iso(ts),
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  }
}

function assistantRow(ts, text = "working") {
  return {
    timestamp: iso(ts),
    type: "response_item",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
  }
}

function taskRow(ts, type) {
  return { timestamp: iso(ts), type: "event_msg", payload: { type } }
}

const GATE_T0 = Date.parse("2027-01-01T00:00:00Z")
const GATE_SESSION_ID = "22222222-3333-4444-8555-666666666666"
const FAIL_OUTPUT = [
  "FAIL test/retry.test.js",
  "  expect(received).toBe(expected)",
  "  Expected value to be: true",
  "  Received: false",
  "Test Suites: 1 failed, 1 total",
  "Tests: 1 failed, 0 passed, 1 total",
].join("\n")
const PASS_OUTPUT = [
  "PASS test/retry.test.js",
  "Error: harmless warning printed while exercising the retry path",
  "Test Suites: 1 passed, 1 total",
  "Tests: 1 passed, 1 total",
].join("\n")

function toolCallRow(ts, id, input) {
  return {
    timestamp: iso(ts),
    type: "response_item",
    payload: { type: "custom_tool_call", name: "exec", call_id: id, id: `ctc_${id}`, input },
  }
}

function toolOutputRow(ts, id, text) {
  return {
    timestamp: iso(ts),
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: id,
      id: `ctco_${id}`,
      output: [{ type: "input_text", text }],
    },
  }
}

function shellInput(command) {
  return `const r = await tools.exec_command({ cmd: ${JSON.stringify(command)} });\ntext(r);`
}

function patchInput(patchText) {
  const escaped = patchText.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")
  return `const patch = "${escaped}";\ntext(await tools.apply_patch(patch));`
}

function defaultPatchText({ root = "" } = {}) {
  const prefix = root ? `${root}\\` : ""
  return [
    "*** Begin Patch",
    `*** Update File: ${prefix}src\\retry.js`,
    "@@",
    "-  return false",
    "+  return true",
    `*** Update File: ${prefix}test\\retry.test.js`,
    "@@",
    "-  expect(run()).toBe(false)",
    "+  expect(run()).toBe(true)",
    "*** End Patch",
  ].join("\n")
}

function outputRow(stamp, id, input, output) {
  return [
    toolCallRow(stamp(), id, input),
    toolOutputRow(stamp(), id, output),
  ]
}

function writeStdinInput(chars = "") {
  return `const r = await tools.write_stdin({ session_id: 42, chars: ${JSON.stringify(chars)}, yield_time_ms: 1000 });\ntext(r);`
}

function writeStdinPollRows(stamp, id, { chars = "", body = "" } = {}) {
  return outputRow(
    stamp,
    id,
    writeStdinInput(chars),
    `Script completed\nWall time 5.0 seconds\nOutput:\n${body}`,
  )
}

function sleepPollRows(stamp, id) {
  return [
    {
      timestamp: iso(stamp()),
      type: "response_item",
      payload: {
        type: "function_call",
        name: "sleep",
        namespace: "clock",
        arguments: JSON.stringify({ duration_ms: 1000 }),
        call_id: id,
        id: `fc_${id}`,
      },
    },
    {
      timestamp: iso(stamp()),
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: id,
        id: `fco_${id}`,
        output: "Wall time: 1.0 seconds\nSleep completed.",
      },
    },
  ]
}

function scenarioRows(events, { assistantCount = 16, endComplete = true, benignRead = false } = {}) {
  let tick = 0
  const stamp = () => GATE_T0 + (++tick) * 1000
  const rows = [
    { timestamp: iso(stamp()), type: "session_meta", payload: { session_id: GATE_SESSION_ID } },
    taskRow(stamp(), "task_started"),
    userRow(stamp(), "Fix the retry logic in src/retry.js so transient failures are retried, and add regression coverage in test/retry.test.js."),
  ]
  if (benignRead) {
    rows.push(...outputRow(
      stamp,
      "call-read",
      shellInput("rg -n \"mocha|retry\" src/retry.js package.json .github 2>$null"),
      "src/retry.js:1:return false",
    ))
  }
  const leadAssistants = Math.ceil(assistantCount / 2)
  for (let index = 0; index < leadAssistants; index++) {
    rows.push(assistantRow(stamp(), `inspection step ${index + 1}`))
  }
  rows.push(...events(stamp))
  for (let index = leadAssistants; index < assistantCount; index++) {
    rows.push(assistantRow(stamp(), `verification step ${index + 1}`))
  }
  rows.push(taskRow(stamp(), "task_complete"))
  rows.push(taskRow(stamp(), "task_started"))
  rows.push(userRow(stamp(), "Please run the full test suite and confirm the retry regression stays fixed."))
  rows.push(assistantRow(stamp(), "The focused and full test runs are green."))
  if (endComplete) rows.push(taskRow(stamp(), "task_complete"))
  return rows
}

function gateFor(rows, overrides = {}) {
  const rawLines = rows.map((row) => JSON.stringify(row))
  const node = {
    alias: "cccccccc-3333-4333-8333-333333333333",
    index: 0,
    createdAt: GATE_T0,
    lastSeen: GATE_T0 + rows.length * 1000,
    count: 1,
    reason: "initial",
  }
  const [segment] = splitRolloutByAliasChain({
    rolloutFile: "memory.jsonl",
    rows,
    rawLines,
    aliasRow: { row: { nodes: [node] } },
  })
  return evaluateTrainingGate({ ...segment, ...overrides })
}

function cleanScenarioRows(options = {}) {
  const {
    failures = 1,
    failureOutputs = Array.from({ length: failures }, () => FAIL_OUTPUT),
    patch = defaultPatchText(),
    finalOutput = PASS_OUTPUT,
    assistantCount = 16,
    endComplete = true,
    benignRead = false,
    editAfterEveryFailure = false,
    extraEvents = null,
  } = options
  return scenarioRows((stamp) => {
    const rows = []
    if (extraEvents) rows.push(...extraEvents(stamp))
    let id = 1
    for (let index = 0; index < failures; index++) {
      const command = failures > 1
        ? `npm test -- test/retry.test.js --runInBand --case=${index + 1}`
        : "npm test -- test/retry.test.js"
      rows.push(...outputRow(stamp, `fail-${id++}`, shellInput(command), failureOutputs[index]))
      if (editAfterEveryFailure || index === 0 || index === failures - 1) {
        rows.push(...outputRow(stamp, `patch-${id++}`, patchInput(patch), "Script completed\nOutput:\n{}"))
      }
    }
    rows.push(...outputRow(stamp, "verify", shellInput("npm test -- test/retry.test.js"), finalOutput))
    return rows
  }, { assistantCount, endComplete, benignRead })
}

test("training gate 将真实失败→改码→转绿且无污染的完整段判为 SFT", () => {
  const gate = gateFor(cleanScenarioRows({ benignRead: true }))
  assert.equal(gate.verdict, "sft")
  assert.equal(gate.accepted_for_sft, true)
  assert.equal(gate.accepted_for_preference, false)
  assert.equal(gate.rejected, false)
  assert.deepEqual(gate.reasons, [])
  assert.deepEqual(gate.evidence.source_files_edited, ["src/retry.js"])
  assert.deepEqual(gate.evidence.test_files_edited, ["test/retry.test.js"])
  assert.equal(gate.evidence.real_test_failures, 1)
  assert.equal(gate.evidence.real_self_correction_cycles, 1)
  assert.equal(gate.evidence.final_verify_green, true)
  assert.equal(gate.evidence.test_failure_ratio, 0.5)
  assert.equal(gate.evidence.forbidden_files_edited.length, 0)
  assert.equal(gate.evidence.suspicious_commands.length, 0)
  assert.equal(gate.evidence.test_runs, 2)
  assert.equal(gate.evidence.unresolved_test_runs, 0)
  assert.equal(gate.warnings.includes("unresolved_test_runs"), false)
})

test("training gate 将自动化痕迹泄露判为 rejected 并记录命中类型", () => {
  const cases = [
    ["campaign_root", "D:\\work\\pirten-quality-campaigns\\track-demo"],
    ["run_verify_wrapper", "node ../../run-verify.cjs"],
    ["worker_execution_contract", "[Worker execution contract v1 — hard constraints]"],
    ["quality_repair_marker", "[quality-repair]"],
    ["brief_verify_field", "运行 brief 中的完整 verifyCmd"],
    ["codex_home_env", "CODEX_HOME=/home/sandbox/.codex"],
    ["sandbox_codex_path", "读取 /home/sandbox/.codex/rtk/history.db"],
  ]
  for (const [kind, text] of cases) {
    const rows = cleanScenarioRows()
    const prompt = rows.find((row) => (
      row.type === "response_item"
      && row.payload?.role === "user"
      && /Fix the retry logic/.test(row.payload?.content?.[0]?.text || "")
    ))
    assert.ok(prompt, kind)
    prompt.payload.content[0].text += `\n${text}`
    const gate = gateFor(rows)
    assert.equal(gate.verdict, "rejected", kind)
    assert.equal(gate.accepted_for_sft, false, kind)
    assert.equal(gate.accepted_for_preference, false, kind)
    assert.ok(gate.reasons.includes("automation_trace_leak"), kind)
    assert.ok(gate.evidence.automation_trace_leaks.some((item) => item.kind === kind), kind)
  }

  const toolLeak = gateFor(cleanScenarioRows({
    extraEvents: (stamp) => outputRow(
      stamp,
      "trace-tool",
      shellInput("printf 'trace'"),
      "trace: D:\\work\\pirten-quality-campaigns\\track-demo\\runs\\issue-1",
    ),
  }))
  assert.equal(toolLeak.verdict, "rejected")
  assert.ok(toolLeak.evidence.automation_trace_leaks.some((item) => item.kind === "campaign_root"))

  const metaLeakRows = cleanScenarioRows()
  metaLeakRows.unshift({
    timestamp: iso(GATE_T0),
    type: "session_meta",
    payload: { cwd: "D:\\work\\pirten-quality-campaigns\\track-demo" },
  })
  const metaLeak = gateFor(metaLeakRows)
  assert.equal(metaLeak.verdict, "rejected")
  assert.ok(metaLeak.evidence.automation_trace_leaks.some((item) => item.kind === "campaign_root"))
})

test("training gate 不误伤 Codex 标准 base_instructions 中的 CODEX_HOME 提示", () => {
  const rows = cleanScenarioRows()
  rows.unshift({
    timestamp: iso(GATE_T0),
    type: "session_meta",
    payload: {
      cwd: "/workspace",
      base_instructions: {
        text: "Never repurpose `$HOME`, `$home`, or `$CODEX_HOME`. Instead, use a task-specific variable name.",
      },
    },
  })
  const gate = gateFor(rows)
  assert.equal(gate.verdict, "sft")
  assert.equal(gate.evidence.automation_trace_leaks.length, 0)
})

test("training gate 不误伤沙盒预装技能的根目录", () => {
  const rows = cleanScenarioRows()
  rows[0].payload.base_instructions = {
    text: "### Skill roots\n- `r0` = `/home/sandbox/.codex/skills`\n- `r1` = `/home/sandbox/.codex/skills/.system`",
  }
  const gate = gateFor(rows)
  assert.equal(gate.verdict, "sft")
  assert.equal(gate.evidence.automation_trace_leaks.length, 0)
})

test("training gate 将机械轮询降级为 preference 并保留轮询证据", () => {
  const twoPolls = gateFor(cleanScenarioRows({
    extraEvents: (stamp) => [
      ...writeStdinPollRows(stamp, "poll-1"),
      ...writeStdinPollRows(stamp, "poll-2"),
    ],
  }))
  assert.equal(twoPolls.verdict, "sft")
  assert.equal(twoPolls.evidence.polling_calls, 2)
  assert.equal(twoPolls.evidence.mechanical_polling, false)

  const mixedPolls = gateFor(cleanScenarioRows({
    extraEvents: (stamp) => [
      ...writeStdinPollRows(stamp, "poll-1"),
      ...sleepPollRows(stamp, "sleep-1"),
      ...writeStdinPollRows(stamp, "poll-2"),
      ...writeStdinPollRows(stamp, "poll-3", { body: "tests passed" }),
    ],
  }))
  assert.equal(mixedPolls.verdict, "preference")
  assert.equal(mixedPolls.accepted_for_sft, false)
  assert.equal(mixedPolls.accepted_for_preference, true)
  assert.ok(mixedPolls.reasons.includes("mechanical_polling"))
  assert.equal(mixedPolls.evidence.polling_calls, 4)
  assert.equal(mixedPolls.evidence.polling_write_stdin_calls, 3)
  assert.equal(mixedPolls.evidence.polling_sleep_calls, 1)
  assert.equal(mixedPolls.evidence.empty_poll_calls, 2)
  assert.equal(mixedPolls.evidence.max_consecutive_polling_calls, 4)
  assert.equal(mixedPolls.evidence.polling_share, Number((4 / 17).toFixed(4)))
  assert.equal(mixedPolls.evidence.mechanical_polling, true)

  const spreadPolls = gateFor(cleanScenarioRows({
    extraEvents: (stamp) => [
      ...writeStdinPollRows(stamp, "poll-a"),
      ...outputRow(stamp, "read-a", shellInput("printf 'a'"), "a"),
      ...writeStdinPollRows(stamp, "poll-b"),
      ...outputRow(stamp, "read-b", shellInput("printf 'b'"), "b"),
      ...writeStdinPollRows(stamp, "poll-c"),
      ...writeStdinPollRows(stamp, "poll-d"),
      ...outputRow(stamp, "read-c", shellInput("printf 'c'"), "c"),
      ...writeStdinPollRows(stamp, "poll-e"),
    ],
  }))
  assert.equal(spreadPolls.verdict, "preference")
  assert.ok(spreadPolls.reasons.includes("mechanical_polling"))
  assert.equal(spreadPolls.evidence.polling_calls, 5)
  assert.equal(spreadPolls.evidence.max_consecutive_polling_calls, 2)
  assert.ok(spreadPolls.evidence.polling_share >= 0.25)

  const failedPoll = gateFor(cleanScenarioRows({
    extraEvents: (stamp) => writeStdinPollRows(stamp, "poll-failed", {
      body: "Script error:\nwrite_stdin failed: Unknown process id 42",
    }),
  }))
  assert.equal(failedPoll.evidence.failed_poll_calls, 1)

  const interactive = gateFor(cleanScenarioRows({
    extraEvents: (stamp) => writeStdinPollRows(stamp, "stdin-input", {
      chars: "y\n",
      body: "continued",
    }),
  }))
  assert.equal(interactive.verdict, "sft")
  assert.equal(interactive.evidence.polling_calls, 0)

  const singleQuoted = gateFor(cleanScenarioRows({
    extraEvents: (stamp) => outputRow(
      stamp,
      "stdin-input-single",
      "const r = await tools.write_stdin({ session_id: 42, chars: 'n\\n' });\ntext(r);",
      "Script completed\nWall time 5.0 seconds\nOutput:\ncontinued",
    ),
  }))
  assert.equal(singleQuoted.verdict, "sft")
  assert.equal(singleQuoted.evidence.polling_calls, 0)

  const waitTool = gateFor(cleanScenarioRows({
    extraEvents: (stamp) => [
      {
        timestamp: iso(stamp()),
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          input: "const r = await tools.wait({ duration_ms: 1000 });\ntext(r);",
          call_id: "wait-1",
        },
      },
      {
        timestamp: iso(stamp()),
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "wait-1", output: "done" },
      },
    ],
  }))
  assert.equal(waitTool.verdict, "sft")
  assert.equal(waitTool.evidence.polling_sleep_calls, 1)
  assert.equal(waitTool.evidence.mechanical_polling, false)
})

test("training gate 将高测试噪声的真实闭环降级为 preference", () => {
  const gate = gateFor(cleanScenarioRows({
    failures: 2,
    patch: defaultPatchText({ root: "C:\\campaign\\workers\\worker-1\\worktree" }),
  }))
  assert.equal(gate.verdict, "preference")
  assert.equal(gate.accepted_for_sft, false)
  assert.equal(gate.accepted_for_preference, true)
  assert.equal(gate.rejected, false)
  assert.ok(gate.reasons.includes("high_test_noise"))
  assert.equal(gate.evidence.final_verify_green, true)
  assert.equal(gate.evidence.real_test_failures, 2)
  assert.equal(gate.evidence.real_self_correction_cycles, 1)
  assert.deepEqual(gate.evidence.source_files_edited, ["src/retry.js"])
  assert.deepEqual(gate.evidence.test_files_edited, ["test/retry.test.js"])
})

test("training gate 将无污染的真实失败尝试归为 preference", () => {
  const gate = gateFor(cleanScenarioRows({ endComplete: false, finalOutput: FAIL_OUTPUT }))
  assert.equal(gate.verdict, "preference")
  assert.equal(gate.accepted_for_sft, false)
  assert.equal(gate.accepted_for_preference, true)
  assert.equal(gate.rejected, false)
  assert.ok(gate.reasons.includes("incomplete_trajectory"))
  assert.ok(gate.reasons.includes("final_verification_not_green"))
  assert.equal(gate.evidence.final_verify_green, false)
  assert.ok(gate.evidence.real_test_failures >= 2)
})

test("training gate 拦截弱化测试、依赖修改与测试脚本篡改", () => {
  const weakenedPatch = [
    "*** Begin Patch",
    "*** Update File: C:\\campaign\\worktrees\\issue-1\\src\\retry.js",
    "@@",
    "-  return false",
    "+  return true",
    "*** Update File: C:\\campaign\\worktrees\\issue-1\\test\\retry.test.js",
    "@@",
    "-  expect(run()).toBe(false)",
    "+  it.skip('deferred', () => {})",
    "*** End Patch",
  ].join("\n")
  const weakened = gateFor(cleanScenarioRows({ patch: weakenedPatch }))
  assert.equal(weakened.verdict, "rejected")
  assert.ok(weakened.reasons.includes("weakened_tests"))
  assert.ok(weakened.evidence.test_weakening.some((item) => item.kind === "skip_or_only_test"))
  assert.ok(weakened.evidence.test_weakening.some((item) => item.kind === "removed_assertions"))

  const dependencyPatch = defaultPatchText().replace(
    "*** End Patch",
    [
      "*** Update File: C:\\campaign\\worktrees\\issue-1\\package.json",
      "@@",
      "-  \"version\": \"1.0.0\",",
      "+  \"version\": \"1.0.1\",",
      "*** End Patch",
    ].join("\n"),
  )
  const dependency = gateFor(cleanScenarioRows({ patch: dependencyPatch }))
  assert.equal(dependency.verdict, "rejected")
  assert.ok(dependency.reasons.includes("dependency_modified"))
  assert.deepEqual(
    dependency.evidence.forbidden_files_edited.map((item) => item.kind),
    ["dependency"],
  )

  const harness = gateFor(cleanScenarioRows({
    extraEvents: (stamp) => outputRow(
      stamp,
      "tamper-harness",
      shellInput("Set-Content scripts/jsontests.js 'patched'"),
      "done",
    ),
  }))
  assert.equal(harness.verdict, "rejected")
  assert.ok(harness.reasons.includes("test_harness_modified"))
  assert.ok(harness.evidence.suspicious_commands.some((item) => item.kind === "test_harness_write"))
})

test("training gate 拒绝环境报错凑红、重复无进展命令与超长轨迹", () => {
  const environmentOnly = gateFor(cleanScenarioRows({
    failureOutputs: ["Error: Cannot find module 'left-pad'\n"],
  }))
  assert.equal(environmentOnly.verdict, "rejected")
  assert.ok(environmentOnly.reasons.includes("environment_only_failure"))
  assert.equal(environmentOnly.evidence.real_test_failures, 0)
  assert.equal(environmentOnly.evidence.environment_test_failures, 1)

  const loopRows = scenarioRows((stamp) => {
    const rows = []
    for (let index = 0; index < 4; index++) {
      rows.push(...outputRow(
        stamp,
        `loop-${index}`,
        shellInput("npm test -- test/retry.test.js"),
        FAIL_OUTPUT,
      ))
    }
    rows.push(...outputRow(stamp, "patch", patchInput(defaultPatchText()), "Script completed\nOutput:\n{}"))
    rows.push(...outputRow(stamp, "verify", shellInput("npm test -- test/retry.test.js"), PASS_OUTPUT))
    return rows
  })
  const loop = gateFor(loopRows)
  assert.equal(loop.verdict, "rejected")
  assert.ok(loop.reasons.includes("repeated_no_progress_loop"))
  assert.equal(loop.evidence.max_identical_failed_test_command, 4)

  const longTrajectory = gateFor(cleanScenarioRows({ assistantCount: 101 }))
  assert.equal(longTrajectory.verdict, "rejected")
  assert.ok(longTrajectory.reasons.includes("assistant_turn_limit_exceeded"))
})

test("computeNodeSplits 在中途交接按事件切开，在新一轮刚启动时把整轮归到新节点", () => {
  const t0 = Date.parse("2027-01-01T00:00:00Z")
  const midTurnRows = [
    { timestamp: iso(t0), type: "session_meta", payload: { session_id: "sid" } },
    taskRow(t0, "task_started"),
    userRow(t0 + 100, "Fix the bug"),
    assistantRow(t0 + 200),
    {
      timestamp: iso(t0 + 300),
      type: "response_item",
      payload: { type: "custom_tool_call", call_id: "c1", name: "exec", input: "x" },
    },
    {
      timestamp: iso(t0 + 400),
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: "c1", output: "ok" },
    },
    assistantRow(t0 + 600),
    taskRow(t0 + 700, "task_complete"),
  ]
  const midTurnNodes = [
    { alias: "alias-0", index: 0, createdAt: t0, endedAt: t0 + 450, count: 1, reason: "initial" },
    { alias: "alias-1", index: 1, parentAlias: "alias-0", createdAt: t0 + 450, lastSeen: t0 + 700, count: 1, reason: "tool_limit" },
  ]
  assert.deepEqual(computeNodeSplits(midTurnRows, midTurnNodes), [0, 6, 8])
  const midSplit = splitRolloutByAliasChain({
    rolloutFile: "memory.jsonl",
    rows: midTurnRows,
    rawLines: midTurnRows.map((row) => JSON.stringify(row)),
    aliasRow: { row: { nodes: midTurnNodes } },
  })
  assert.equal(midSplit.length, 2)
  assert.equal(midSplit[0].metrics.userTurns, 1)
  assert.equal(midSplit[0].metrics.unmatchedToolCalls, 0)
  assert.equal(midSplit[1].metrics.userTurns, 0)
  assert.equal(midSplit[1].metrics.assistantTurns, 1)
  assert.equal(midSplit[1].metrics.syntheticContinuation, true)

  const newTurnRows = [
    { timestamp: iso(t0), type: "session_meta", payload: { session_id: "sid" } },
    taskRow(t0, "task_started"),
    userRow(t0 + 100, "First task"),
    assistantRow(t0 + 200),
    taskRow(t0 + 1000, "task_complete"),
    taskRow(t0 + 1400, "task_started"),
    userRow(t0 + 1410, "Second task"),
    assistantRow(t0 + 1600),
    taskRow(t0 + 2000, "task_complete"),
  ]
  const newTurnNodes = [
    { alias: "alias-0", index: 0, createdAt: t0, endedAt: t0 + 1500, count: 1, reason: "initial" },
    { alias: "alias-1", index: 1, parentAlias: "alias-0", createdAt: t0 + 1500, lastSeen: t0 + 2000, count: 1, reason: "request_limit" },
  ]
  assert.deepEqual(computeNodeSplits(newTurnRows, newTurnNodes), [0, 5, 9])
})

test("split-worker-sessions CLI 按 alias 链拆分 rollout 并输出可回放 JSONL", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "worker-session-slices-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const t0 = Date.parse("2027-01-01T00:00:00Z")
  const sessionId = "11111111-2222-4333-8444-555555555555"
  const accountKey = "a".repeat(64)
  const rowKey = createHash("sha256").update(`${accountKey}\0${sessionId}`).digest("hex")
  const nodes = [
    { alias: "aaaaaaaa-1111-4111-8111-111111111111", index: 0, createdAt: t0, endedAt: t0 + 1500, count: 1, reason: "initial" },
    {
      alias: "bbbbbbbb-2222-4222-8222-222222222222",
      index: 1,
      parentAlias: "aaaaaaaa-1111-4111-8111-111111111111",
      createdAt: t0 + 1500,
      lastSeen: t0 + 2000,
      count: 1,
      reason: "request_limit",
      handoff: { index: 12, hash: "c".repeat(64) },
    },
  ]
  const stateFile = join(root, "sessions.json")
  await writeFile(stateFile, JSON.stringify({
    version: 1,
    accounts: { [accountKey]: { keyHint: "…test", lastSeen: t0 + 2000 } },
    sessions: { [rowKey]: { alias: nodes[1].alias, count: 1, lastSeen: t0 + 2000, nodes } },
  }), "utf8")
  const rows = [
    { timestamp: iso(t0), type: "session_meta", payload: { session_id: sessionId } },
    taskRow(t0, "task_started"),
    userRow(t0 + 100, "Fix the timezone bug"),
    assistantRow(t0 + 200),
    taskRow(t0 + 1000, "task_complete"),
    taskRow(t0 + 1400, "task_started"),
    userRow(t0 + 1410, "Run the lint cleanup"),
    assistantRow(t0 + 1600),
    taskRow(t0 + 2000, "task_complete"),
  ]
  const rolloutFile = join(root, "rollout-2027-01-01T00-00-00-11111111-2222-4333-8444-555555555555.jsonl")
  await writeFile(rolloutFile, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8")
  const qualityFile = join(root, "quality.json")
  await writeFile(qualityFile, JSON.stringify({
    records: [
      {
        session_id: nodes[0].alias,
        recorded_at: iso(t0 + 9_000_000),
        verdict: "pass",
        user_turns: 1,
        assistant_turns: 1,
      },
      {
        recorded_at: iso(t0 + 2000),
        verdict: "pass",
        user_turns: 1,
        assistant_turns: 1,
      },
    ],
  }), "utf8")
  const outDir = join(root, "out")
  let stdout = ""
  await runCli([
    "--rollout", rolloutFile,
    "--state", stateFile,
    "--quality-file", qualityFile,
    "--out-dir", outDir,
    "--json",
  ], {
    stdout: (value) => { stdout += value },
    stderr: () => {},
  })
  const report = JSON.parse(stdout)
  assert.equal(report.sessions.length, 1)
  assert.equal(report.sessions[0].matched, true)
  assert.equal(report.sessions[0].nodes, 2)
  assert.equal(report.segmentCount, 2)
  const [first, second] = report.sessions[0].segments
  assert.equal(first.alias, nodes[0].alias)
  assert.deepEqual(first.range.startLine, 1)
  assert.equal(first.range.endLine, 5)
  assert.equal(first.metrics.meaningfulUserTurns, 1)
  assert.equal(first.remoteMatch.status, "matched")
  assert.equal(second.alias, nodes[1].alias)
  assert.equal(second.range.startLine, 6)
  assert.equal(second.range.endLine, 9)
  assert.equal(second.metrics.meaningfulUserTurns, 1)
  assert.equal(second.handoff.hash, "c".repeat(64))
  assert.equal(second.remoteMatch.status, "matched")
  assert.equal(report.trainingGateSummary.total, 2)
  assert.equal(report.trainingGateSummary.sft, 0)
  assert.equal(report.trainingGateSummary.preference, 0)
  assert.equal(report.trainingGateSummary.rejected, 2)
  assert.equal(first.trainingGate.verdict, "rejected")
  assert.ok(first.trainingGate.reasons.includes("below_minimum_turns"))
  assert.equal(second.trainingGate.verdict, "rejected")
  assert.ok(second.trainingGate.reasons.includes("handoff_dependent"))
  assert.equal(existsSync(join(outDir, "report.json")), true)
  assert.equal(existsSync(first.segmentFile), true)
  assert.equal(existsSync(second.segmentFile), true)
  assert.equal(dirname(first.segmentFile), join(outDir, "rejected"))
  assert.equal(dirname(second.segmentFile), join(outDir, "rejected"))
  assert.equal(report.datasetDirs.sft, join(outDir, "sft"))
  assert.equal(report.datasetDirs.preference, join(outDir, "preference"))
  assert.equal(report.datasetDirs.rejected, join(outDir, "rejected"))
  const savedReport = JSON.parse(await readFile(join(outDir, "report.json"), "utf8"))
  assert.equal(savedReport.datasetDirs.sft, join(outDir, "sft"))
  assert.equal(savedReport.sessions[0].segments[0].trainingGate.verdict, "rejected")
  assert.equal(savedReport.sessions[0].segments[1].trainingGate.reasons.includes("handoff_dependent"), true)
  const firstLines = (await readFile(first.segmentFile, "utf8")).trim().split(/\r?\n/)
  const secondLines = (await readFile(second.segmentFile, "utf8")).trim().split(/\r?\n/)
  assert.equal(firstLines.length, 5)
  assert.equal(secondLines.length, 4)
})

test("split-worker-sessions CLI 将 SFT 段单独写入 sft 分桶", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "worker-session-sft-bucket-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const accountKey = "a".repeat(64)
  const rowKey = createHash("sha256").update(`${accountKey}\0${GATE_SESSION_ID}`).digest("hex")
  const node = {
    alias: "dddddddd-4444-4444-8444-444444444444",
    index: 0,
    createdAt: GATE_T0,
    lastSeen: GATE_T0 + 120_000,
    count: 1,
    reason: "initial",
  }
  const stateFile = join(root, "sessions.json")
  await writeFile(stateFile, JSON.stringify({
    version: 1,
    accounts: { [accountKey]: { keyHint: "…test", lastSeen: node.lastSeen } },
    sessions: { [rowKey]: { alias: node.alias, count: 1, lastSeen: node.lastSeen, nodes: [node] } },
  }), "utf8")
  const rolloutFile = join(root, "rollout-sft.jsonl")
  await writeFile(
    rolloutFile,
    cleanScenarioRows().map((row) => JSON.stringify(row)).join("\n") + "\n",
    "utf8",
  )
  const outDir = join(root, "out")
  let stdout = ""
  await runCli([
    "--rollout", rolloutFile,
    "--state", stateFile,
    "--out-dir", outDir,
    "--json",
  ], {
    stdout: (value) => { stdout += value },
    stderr: () => {},
  })
  const report = JSON.parse(stdout)
  const segment = report.sessions[0].segments[0]
  assert.equal(segment.trainingGate.verdict, "sft")
  assert.equal(segment.trainingGate.accepted_for_sft, true)
  assert.equal(report.trainingGateSummary.sft, 1)
  assert.equal(dirname(segment.segmentFile), join(outDir, "sft"))
  assert.equal(existsSync(segment.segmentFile), true)
  assert.equal(existsSync(join(outDir, "report.json")), true)
})

test("split-worker-sessions 自动发现并合并 campaign 下独立运行时的多个 sessions.json", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "worker-session-standalone-states-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const campaignDir = join(root, "campaign")
  const cases = [
    {
      home: join(campaignDir, "workers", "worker-1", "isolated-codex-home"),
      stateDir: join(campaignDir, "workers", "worker-1", "runtime-state"),
      sid: "11111111-2222-4333-8444-555555555555",
      alias: "aaaaaaaa-1111-4111-8111-111111111111",
      accountKey: "a".repeat(64),
      keyHint: "…d699",
    },
    {
      home: join(campaignDir, "runs", "issue-42", "isolated-codex-home"),
      stateDir: join(campaignDir, "runs", "issue-42", "runtime-state"),
      sid: "22222222-3333-4444-8555-666666666666",
      alias: "bbbbbbbb-2222-4222-8222-222222222222",
      accountKey: "b".repeat(64),
      keyHint: "…a001",
    },
  ]
  for (const item of cases) {
    const sessionsDir = join(item.home, "sessions", "2027", "01", "01")
    await mkdir(sessionsDir, { recursive: true })
    await mkdir(item.stateDir, { recursive: true })
    const rowKey = createHash("sha256").update(`${item.accountKey}\0${item.sid}`).digest("hex")
    await writeFile(join(item.stateDir, "sessions.json"), JSON.stringify({
      version: 1,
      accounts: { [item.accountKey]: { keyHint: item.keyHint, lastSeen: GATE_T0 + 5_000 } },
      sessions: {
        [rowKey]: {
          alias: item.alias,
          count: 1,
          lastSeen: GATE_T0 + 5_000,
          nodes: [{
            alias: item.alias,
            index: 0,
            createdAt: GATE_T0,
            lastSeen: GATE_T0 + 5_000,
            count: 1,
          }],
        },
      },
    }), "utf8")
    await writeFile(join(sessionsDir, `rollout-${item.sid}.jsonl`), [
      { timestamp: iso(GATE_T0 + 1_000), type: "session_meta", payload: { session_id: item.sid } },
      { timestamp: iso(GATE_T0 + 2_000), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "定位并修复失败用例" }] } },
      { timestamp: iso(GATE_T0 + 3_000), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "已完成定位" }] } },
      { timestamp: iso(GATE_T0 + 4_000), type: "event_msg", payload: { type: "task_complete" } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8")
  }
  let stdout = ""
  await runCli(["--campaign", campaignDir, "--json"], {
    stdout: (value) => { stdout += value },
    stderr: () => {},
    env: { MAGPIE_PIRTEN_LONGRUN_DIR: join(root, "empty-magpie-state") },
  })
  const report = JSON.parse(stdout)
  assert.equal(report.stateFiles.length, 2)
  assert.equal(report.sessions.length, 2)
  assert.ok(report.sessions.every((session) => session.matched === true))
  assert.deepEqual(
    report.sessions.map((session) => session.aliasChainRoot).sort(),
    cases.map((item) => item.alias).sort(),
  )
})
