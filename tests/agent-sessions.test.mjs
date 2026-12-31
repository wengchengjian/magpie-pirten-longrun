import assert from "node:assert/strict"
import test from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as zlib from "node:zlib"
import { CHECKPOINT_FOOTER, CHECKPOINT_HEADER, COMPACT_PROMPT } from "../src/continuation.mjs"

import {
  decompressZstdFrames,
  normalizeClaudeLikeToCodexRows,
  parseClientList,
  readAntigravityRollout,
  readDshRollout,
  readGeminiSession,
  readOpenCodeDb,
  readPiRollout,
  readWorkBuddyRollout,
  readZCodeDb,
  RESUMABLE_CLIENTS,
  scanOtherAgentNormalized,
  summarizeClaudeLikeRollout,
  SUPPORTED_CLIENTS,
  isCountableUser,
  isMeaningfulUser,
  isRealUser,
} from "../src/agent-sessions.mjs"
import {
  matchRecordToRollouts,
  summarizeRollout,
} from "../scripts/quality-repair.mjs"
import {
  inspectSessionRows,
  parseArgs as parseSliceArgs,
  run as runSlices,
  verifyOutput,
} from "../scripts/quality-slices.mjs"

const require = createRequire(import.meta.url)

function jsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n"
}

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test("合并前导注入块时三种用户分类保持一致", () => {
  const cases = [
    ["<environment_context><cwd>/repo</cwd></environment_context>\n真实请求", true],
    ["<command-name>git status</command-name>\n真实请求", true],
    ["<subagent_notification>代理结果</subagent_notification>\n真实请求", true],
    ["# AGENTS.md instructions for /repo\n<INSTRUCTIONS>规则</INSTRUCTIONS>\n真实请求", true],
    ["# AGENTS.md instructions\n<INSTRUCTIONS>检查 a<b 时的行为</INSTRUCTIONS>\n真实请求", true],
    ["# AGENTS.md 的新规范\n请补齐测试", true],
    ["<environment_context>只有包装</environment_context>", false],
    ["<command-name>git status</command-name>", false],
    ["<command-name>/test</command-name><command-message>test</command-message><command-args>arg</command-args>", false],
    ["<permissions instructions>未闭合", false],
    ["<environment_context mode='test'>未闭合", false],
    ["<system-reminder><system-reminder>x</system-reminder>y</system-reminder>", false],
    ["<skill>x</skill>[Compacted context]\n历史记录", false],
    ["<app-context>meta</app-context>" + COMPACT_PROMPT, false],
    [CHECKPOINT_HEADER + "old" + CHECKPOINT_FOOTER, false],
    [(CHECKPOINT_HEADER + "old" + CHECKPOINT_FOOTER).replaceAll("\n", "\r\n"), false],
    ["<environment_context>meta</environment_context>Delegated task finished. Read the result", false],
    ["<app-context>meta</app-context>[$skill](SKILL.md)", false],
    ["[$skill](SKILL.md)<skill>rule</skill>", false],
    ["# Files pasted by the user:\n## My request:\n<skill>rule</skill>", false],
    ["<skill>x</skill># Files mentioned by the user:\n## a.txt: example", false],
  ]

  for (const [text, expected] of cases) {
    assert.equal(isRealUser(text), expected, text)
    assert.equal(isCountableUser(text), expected, text)
    assert.equal(isMeaningfulUser(text), expected, text)
  }
  const trivial = "<skill>说明</skill>继续"
  assert.equal(isRealUser(trivial), true)
  assert.equal(isMeaningfulUser(trivial), false)
  assert.equal(isMeaningfulUser("<skill>x</skill># Files pasted by the user:\n## My request:\n继续"), false)
})

test("parseClientList 支持 all、resumable、逗号分隔列表并拒绝未知客户端", () => {
  assert.deepEqual(parseClientList("all"), SUPPORTED_CLIENTS)
  assert.deepEqual(parseClientList("resumable"), [...RESUMABLE_CLIENTS])
  assert.deepEqual(parseClientList("codex,opencode,claude,opencode"), ["codex", "opencode", "claude"])
  assert.throws(() => parseClientList("unknown-agent"), /unsupported client/)
})

test("OpenCode v1 与 v2 SQLite 支持扫描与高质量切片校验", async () => {
  let sqlite
  try { sqlite = require("node:sqlite") } catch { return }
  const { dir, cleanup } = makeTempDir("agent-opencode-")
  const dbPath = join(dir, "opencode.db")
  const outDir = join(dir, "slices-out")
  try {
    const db = new sqlite.DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, directory TEXT,
        title TEXT, tokens_input INTEGER, tokens_cache_read INTEGER,
        time_created INTEGER, time_updated INTEGER, time_busy INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, time_updated INTEGER, data TEXT
      );
      CREATE TABLE session_part (
        message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT,
        time_created INTEGER, time_updated INTEGER, data TEXT
      );
      CREATE TABLE session (
        id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT,
        tokens_input INTEGER, tokens_cache_read INTEGER,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT
      );
    `)

    const baseMs = Date.parse("2026-12-28T10:00:00.000Z")
    // v2 主会话：2 轮有意义用户 + 15 轮助手（含 1 组配对工具）
    db.prepare("INSERT INTO session_v2 VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL)").run(
      "ses_v2_main", "fixture-v2", "V2 Main", 12000, 3000, baseMs, baseMs + 60_000,
    )
    const insMsg2 = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)")
    const insPart2 = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    let seq = 1
    insMsg2.run("m_u1", "ses_v2_main", "user", seq++, baseMs + 1000, baseMs + 1000, "{}")
    insPart2.run("m_u1", "ses_v2_main", 0, "text", null, baseMs + 1000, baseMs + 1000, JSON.stringify({ type: "text", text: "<app-context>x</app-" }))
    insPart2.run("m_u1", "ses_v2_main", 1, "text", null, baseMs + 1000, baseMs + 1000, JSON.stringify({ type: "text", text: "context>排查 OpenCode 连接池泄漏" }))
    for (let i = 0; i < 14; i++) {
      const mid = `m_a1_${i}`
      const finish = i === 13 ? "stop" : "tool-calls"
      insMsg2.run(mid, "ses_v2_main", "assistant", seq++, baseMs + 2000 + i * 1000, baseMs + 2500 + i * 1000, JSON.stringify({
        model: { providerID: "magpie", id: "auto/deepseek-v4.1-flash" },
        tokens: { input: 5000 + i * 100, cache: { read: 2000, write: 0 } },
        finish,
        time: { completed: baseMs + 2500 + i * 1000 },
      }))
      insPart2.run(mid, "ses_v2_main", 0, "text", null, baseMs + 2100 + i * 1000, baseMs + 2200 + i * 1000, JSON.stringify({ type: "text", text: `步骤 ${i + 1}` }))
      if (i === 0) {
        insPart2.run(mid, "ses_v2_main", 1, "tool", "call_oc_1", baseMs + 2200, baseMs + 2400, JSON.stringify({
          type: "tool",
          id: "call_oc_1",
          name: "execute",
          state: { status: "completed", input: { cmd: "git status" }, output: "clean" },
        }))
      }
    }
    insMsg2.run("m_u2", "ses_v2_main", "user", seq++, baseMs + 20_000, baseMs + 20_000, JSON.stringify({ text: "验证修复后并发是否稳定" }))
    insMsg2.run("m_a2", "ses_v2_main", "assistant", seq++, baseMs + 21_000, baseMs + 22_000, JSON.stringify({
      model: { providerID: "magpie", id: "auto/deepseek-v4.1-flash" },
      tokens: { input: 7000, cache: { read: 2000, write: 0 } },
      finish: "stop",
      time: { completed: baseMs + 22_000 },
    }))
    insPart2.run("m_a2", "ses_v2_main", 0, "text", null, baseMs + 21_100, baseMs + 22_000, JSON.stringify({ type: "text", text: "并发压测全部通过" }))

    // v2 子代理会话（有 parent_id，应被跳过）
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL)").run(
      "ses_v2_sub", "ses_v2_main", "fixture-v2", "V2 Sub", 1000, 0, baseMs, baseMs + 5000,
    )
    insMsg2.run("ms_u1", "ses_v2_sub", "user", 1, baseMs + 1000, baseMs + 1000, JSON.stringify({ text: "子代理" }))

    // v1 主会话：2 轮有意义用户 + 15 轮助手
    db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, ?, ?)").run(
      "ses_v1_main", "fixture-v1", "V1 Main", 8000, 1000, baseMs - 100_000, baseMs - 50_000,
    )
    const insMsg1 = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)")
    const insPart1 = db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)")
    insMsg1.run("v1_u1", "ses_v1_main", baseMs - 90_000, baseMs - 90_000, JSON.stringify({ role: "user" }))
    insPart1.run("p1_u1", "v1_u1", "ses_v1_main", baseMs - 90_000, baseMs - 90_000, JSON.stringify({ type: "text", text: "<app-context>x</app-" }))
    insPart1.run("p2_u1", "v1_u1", "ses_v1_main", baseMs - 89_999, baseMs - 89_999, JSON.stringify({ type: "text", text: "context>优化构建脚本" }))
    for (let i = 0; i < 14; i++) {
      const mid = `v1_a1_${i}`
      insMsg1.run(mid, "ses_v1_main", baseMs - 89_000 + i * 1000, baseMs - 88_500 + i * 1000, JSON.stringify({
        role: "assistant",
        providerID: "opencode-go",
        modelID: "glm-5.2",
        finish: i === 13 ? "stop" : "tool-calls",
        time: { completed: baseMs - 88_500 + i * 1000 },
      }))
      insPart1.run(`p_${mid}`, mid, "ses_v1_main", baseMs - 89_000 + i * 1000, baseMs - 88_500 + i * 1000, JSON.stringify({ type: "text", text: `v1 回复 ${i + 1}` }))
      if (i === 0) {
        insPart1.run(`pt_${mid}`, mid, "ses_v1_main", baseMs - 88_900, baseMs - 88_700, JSON.stringify({
          type: "tool",
          tool: "read",
          callID: "v1_call_1",
          state: { status: "completed", input: { filePath: "package.json" }, output: "{}" },
        }))
      }
    }
    insMsg1.run("v1_u2", "ses_v1_main", baseMs - 60_000, baseMs - 60_000, JSON.stringify({ role: "user" }))
    insPart1.run("p1_u2", "v1_u2", "ses_v1_main", baseMs - 60_000, baseMs - 60_000, JSON.stringify({ type: "text", text: "补齐回滚步骤" }))
    insMsg1.run("v1_a2", "ses_v1_main", baseMs - 59_000, baseMs - 58_000, JSON.stringify({
      role: "assistant",
      providerID: "opencode-go",
      modelID: "glm-5.2",
      finish: "stop",
      time: { completed: baseMs - 58_000 },
    }))
    insPart1.run("p_v1_a2", "v1_a2", "ses_v1_main", baseMs - 59_000, baseMs - 58_000, JSON.stringify({ type: "text", text: "已补充回滚步骤" }))
    db.close()

    const recs = readOpenCodeDb(dbPath)
    assert.equal(recs.length, 3)

    // quality-slices 可从 OpenCode SQLite 直接切片并通过落盘校验
    const sliced = runSlices(["--opencode-db", dbPath, "--out", outDir, "--apply"], { stdout: () => {} })
    assert.equal(sliced.exitCode, 0)
    assert.equal(sliced.summary.slices, 2)
    assert.equal(sliced.summary.byClient.opencode.slices, 2)
    assert.equal(verifyOutput(outDir).ok, true)
  } finally {
    cleanup()
  }
})

test("多 Agent 统一兼容：Pi、Qoder CN、WorkBuddy、Antigravity 与 Gemini CLI 扫描与切片校验", async () => {
  const { dir, cleanup } = makeTempDir("agent-multi-")
  try {
    const piHome = join(dir, "pi")
    const qoderCnHome = join(dir, "qoder-cn")
    const wbHome = join(dir, "workbuddy")
    const agHome = join(dir, "antigravity")
    const geminiHome = join(dir, "gemini")
    const outDir = join(dir, "slices-out")

    // 1. Pi session
    const piDir = join(piHome, "sessions", "proj-a")
    mkdirSync(piDir, { recursive: true })
    const piId = "11111111-2222-7333-8444-555555555555"
    const piFile = join(piDir, `2026-12-28T10-00-00-000Z_${piId}.jsonl`)
    writeFileSync(piFile, jsonl([
      { type: "session", version: 3, id: piId, timestamp: "2026-12-28T10:00:00.000Z", cwd: "fixture-pi" },
      { type: "model_change", id: "mc1", timestamp: "2026-12-28T10:00:01.000Z", provider: "opencode-go", modelId: "deepseek-v4-pro" },
      { type: "message", timestamp: "2026-12-28T10:00:02.000Z", message: { role: "user", content: [{ type: "text", text: "梳理 Pi 路由模块" }] } },
      {
        type: "message",
        timestamp: "2026-12-28T10:01:00.000Z",
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "deepseek-v4-pro",
          stopReason: "toolUse",
          content: [{ type: "text", text: "读取路由配置" }, { type: "toolCall", id: "pi_c1", name: "read", arguments: { path: "a.ts" } }],
        },
      },
      { type: "message", timestamp: "2026-12-28T10:01:00.500Z", message: { role: "toolResult", toolCallId: "pi_c1", toolName: "read", content: [{ type: "text", text: "ok" }] } },
      ...Array.from({ length: 13 }, (_, i) => ({
        type: "message",
        timestamp: `2026-12-28T10:01:${String(i + 1).padStart(2, "0")}.000Z`,
        message: {
          role: "assistant",
          provider: "opencode-go",
          model: "deepseek-v4-pro",
          stopReason: i === 12 ? "stop" : "toolUse",
          content: [{ type: "text", text: `分析步骤 ${i + 2}` }],
        },
      })),
      { type: "message", timestamp: "2026-12-28T10:05:00.000Z", message: { role: "user", content: [{ type: "text", text: "补齐异常分支说明" }] } },
      { type: "message", timestamp: "2026-12-28T10:05:10.000Z", message: { role: "assistant", provider: "opencode-go", model: "deepseek-v4-pro", stopReason: "stop", content: [{ type: "text", text: "异常分支已核对完毕" }] } },
    ]))
    assert.equal(readPiRollout(piFile).summary.meaningfulUserTurns, 2)

    // 2. Qoder CN (Claude 兼容格式)
    const qDir = join(qoderCnHome, "projects", "demo")
    mkdirSync(qDir, { recursive: true })
    const qId = "22222222-3333-7444-8555-666666666666"
    writeFileSync(join(qDir, `${qId}.jsonl`), jsonl([
      { type: "workspace-directories", sessionId: qId, directories: ["fixture-qoder"] },
      { type: "runtime-config", sessionId: qId, model: "qfmodel", timestamp: Date.parse("2026-12-28T11:00:00.000Z") },
      { type: "user", timestamp: "2026-12-28T11:00:01.000Z", sessionId: qId, isSidechain: false, message: { role: "user", content: [{ type: "text", text: "检查客户端帧同步" }] } },
      ...Array.from({ length: 14 }, (_, i) => ([
        {
          type: "assistant",
          timestamp: `2026-12-28T11:01:${String(i).padStart(2, "0")}.000Z`,
          sessionId: qId,
          isSidechain: false,
          message: {
            id: `q_${i}`,
            role: "assistant",
            model: "qfmodel",
            stop_reason: i === 13 ? "end_turn" : "tool_use",
            content: i === 0
              ? [{ type: "text", text: `qoder 步骤 ${i + 1}` }, { type: "tool_use", id: "q_c1", name: "Read", input: { path: "sync.rs" } }]
              : [{ type: "text", text: `qoder 步骤 ${i + 1}` }],
          },
        },
        ...(i === 0 ? [{
          type: "user",
          timestamp: "2026-12-28T11:01:00.500Z",
          sessionId: qId,
          isSidechain: false,
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "q_c1", content: "ok" }] },
        }] : []),
      ])).flat(),
      { type: "user", timestamp: "2026-12-28T11:05:00.000Z", sessionId: qId, isSidechain: false, message: { role: "user", content: [{ type: "text", text: "验证丢包恢复逻辑" }] } },
      { type: "assistant", timestamp: "2026-12-28T11:05:10.000Z", sessionId: qId, isSidechain: false, message: { id: "q_last", role: "assistant", model: "qfmodel", stop_reason: "end_turn", content: [{ type: "text", text: "丢包重传验证通过" }] } },
    ]))

    // 3. WorkBuddy (含 system-reminder 清理 + task-notification 跳过 + 工具配对)
    const wbDir = join(wbHome, "projects", "demo")
    mkdirSync(wbDir, { recursive: true })
    const wbId = "33333333-4444-7555-8666-777777777777"
    const wbFile = join(wbDir, `${wbId}.jsonl`)
    writeFileSync(wbFile, jsonl([
      { type: "session-meta", sessionId: wbId, timestamp: Date.parse("2026-12-28T12:00:00.000Z") },
      { type: "message", role: "user", sessionId: wbId, cwd: "fixture-wb", timestamp: Date.parse("2026-12-28T12:00:01.000Z"), content: [{ type: "input_text", text: "<system-reminder data-role=\"user-context\">meta</system-reminder>\n分析登录态刷新异常" }] },
      { type: "message", role: "user", sessionId: wbId, timestamp: Date.parse("2026-12-28T12:00:02.000Z"), content: [{ type: "input_text", text: "<task-notification>\n<task-id>t1</task-id>\n</task-notification>" }] },
      { type: "function_call", callId: "wb_c1", name: "PowerShell", arguments: "{}", timestamp: Date.parse("2026-12-28T12:00:03.000Z") },
      { type: "function_call_result", callId: "wb_c1", name: "PowerShell", output: { type: "text", text: "ok" }, timestamp: Date.parse("2026-12-28T12:00:04.000Z") },
      ...Array.from({ length: 14 }, (_, i) => ({
        type: "message",
        role: "assistant",
        timestamp: Date.parse("2026-12-28T12:01:00.000Z") + i * 1000,
        content: [{ type: "output_text", text: `wb 分析 ${i + 1}` }],
      })),
      { type: "acp-terminal-state", stopReason: "end_turn", timestamp: Date.parse("2026-12-28T12:02:00.000Z") },
      { type: "message", role: "user", sessionId: wbId, timestamp: Date.parse("2026-12-28T12:03:00.000Z"), content: [{ type: "input_text", text: "确认过期时钟偏差处理" }] },
      { type: "message", role: "assistant", timestamp: Date.parse("2026-12-28T12:03:10.000Z"), content: [{ type: "output_text", text: "已加上 30 秒偏差缓冲" }] },
      { type: "acp-terminal-state", stopReason: "end_turn", timestamp: Date.parse("2026-12-28T12:03:11.000Z") },
    ]))
    assert.equal(readWorkBuddyRollout(wbFile).summary.meaningfulUserTurns, 2)

    // 4. Antigravity transcript_full.jsonl
    const agId = "44444444-5555-7666-8777-888888888888"
    const agLogs = join(agHome, "brain", agId, ".system_generated", "logs")
    mkdirSync(agLogs, { recursive: true })
    const agFile = join(agLogs, "transcript_full.jsonl")
    writeFileSync(agFile, jsonl([
      { step_index: 0, type: "USER_INPUT", created_at: "2026-12-28T13:00:00.000Z", content: "<USER_REQUEST>\n优化缓存命中率\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>" },
      { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-28T13:00:05.000Z", model: "gemini-4-neon-high", input_tokens: 10000, content: "先查看热点路径", tool_calls: [{ name: "read_file", args: { path: "cache.rs" } }] },
      { step_index: 2, type: "GENERIC", created_at: "2026-12-28T13:00:06.000Z", content: "file content ok" },
      ...Array.from({ length: 13 }, (_, i) => ({
        step_index: 3 + i,
        type: "PLANNER_RESPONSE",
        created_at: `2026-12-28T13:01:${String(i).padStart(2, "0")}.000Z`,
        model: "gemini-4-neon-high",
        input_tokens: 11000 + i * 100,
        content: `优化步骤 ${i + 1}`,
        tool_calls: [],
      })),
      { step_index: 20, type: "USER_INPUT", created_at: "2026-12-28T13:05:00.000Z", content: "<USER_REQUEST>\n给出基准压测结论\n</USER_REQUEST>" },
      { step_index: 21, type: "PLANNER_RESPONSE", created_at: "2026-12-28T13:05:10.000Z", model: "gemini-4-neon-high", input_tokens: 15000, content: "命中率提升至 96%", tool_calls: [] },
    ]))
    assert.equal(readAntigravityRollout(agFile).summary.meaningfulUserTurns, 2)

    // 5. Gemini CLI session-*.json
    const gemChats = join(geminiHome, "tmp", "proj-hash", "chats")
    mkdirSync(gemChats, { recursive: true })
    const gemFile = join(gemChats, "session-2026-12-28-gem1.json")
    writeFileSync(gemFile, JSON.stringify({
      sessionId: "gem-session-1",
      startTime: "2026-12-28T14:00:00.000Z",
      lastUpdated: "2026-12-28T14:05:10.000Z",
      messages: [
        { type: "user", timestamp: "2026-12-28T14:00:00.000Z", content: "检查 SQL 索引选择" },
        ...Array.from({ length: 14 }, (_, i) => ({
          type: "gemini",
          timestamp: `2026-12-28T14:01:${String(i).padStart(2, "0")}.000Z`,
          model: "gemini-2.5-pro",
          content: `索引分析 ${i + 1}`,
          toolCalls: i === 0 ? [{ id: "g_c1", name: "run_shell", args: { cmd: "explain" }, result: "IDX_OK", status: "success" }] : [],
        })),
        { type: "user", timestamp: "2026-12-28T14:05:00.000Z", content: "确认覆盖索引大小" },
        { type: "gemini", timestamp: "2026-12-28T14:05:10.000Z", model: "gemini-2.5-pro", content: "覆盖索引约 12MB" },
      ],
    }))
    assert.equal(readGeminiSession(gemFile).summary.meaningfulUserTurns, 2)

    // quality-slices：5 个 Agent 全部可产出通过严格落盘校验的切片
    const parsedSlice = parseSliceArgs([
      "--pi-home", piHome,
      "--qoder-cn-home", qoderCnHome,
      "--workbuddy-home", wbHome,
      "--antigravity-home", agHome,
      "--gemini-home", geminiHome,
      "--out", outDir,
    ])
    assert.deepEqual(parsedSlice.clients.sort(), ["antigravity", "gemini", "pi", "qoder-cn", "workbuddy"])

    const sliced = runSlices([
      "--pi-home", piHome,
      "--qoder-cn-home", qoderCnHome,
      "--workbuddy-home", wbHome,
      "--antigravity-home", agHome,
      "--gemini-home", geminiHome,
      "--out", outDir,
      "--apply",
    ], { stdout: () => {} })
    assert.equal(sliced.exitCode, 0)
    assert.equal(sliced.summary.slices, 5)
    assert.equal(sliced.summary.byClient.pi.slices, 1)
    assert.equal(sliced.summary.byClient["qoder-cn"].slices, 1)
    assert.equal(sliced.summary.byClient.workbuddy.slices, 1)
    assert.equal(sliced.summary.byClient.antigravity.slices, 1)
    assert.equal(sliced.summary.byClient.gemini.slices, 1)
    assert.equal(verifyOutput(outDir).ok, true)
  } finally {
    cleanup()
  }
})

test("DSH 多帧 zstd 会话与 ZCode SQLite 会话支持扫描、子代理过滤与高质量切片校验", async () => {
  const { dir, cleanup } = makeTempDir("agent-dsh-zcode-")
  const dshHome = join(dir, "dsh")
  const zcodeDb = join(dir, "zcode", "cli", "db", "db.sqlite")
  const outDir = join(dir, "slices-out")
  try {
    // 1. DSH 多帧拼接 .jsonl.zstd（主会话 + 子代理会话 + 版本去重 v4 优于 v0）
    const mainDir = join(dshHome, "sessions", "--fixture--", "session-dsh-main-1")
    const subDir = join(dshHome, "sessions", "--fixture--", "subagent-dsh-1")
    mkdirSync(mainDir, { recursive: true })
    mkdirSync(subDir, { recursive: true })

    const baseMs = Date.parse("2026-12-28T15:00:00.000Z")
    const mainRows = [
      { type: "session", version: 4, id: "session-dsh-main-1", createdAt: baseMs, cwd: "fixture-dsh", delegationDepth: 0 },
      { type: "request/header", seq: 1, time: baseMs + 100, data: { header: { config: { provider: "magpie", model: "auto/deepseek-v4.1-flash" } } } },
      { type: "turn/start", seq: 2, time: baseMs + 200, data: { turn: 1 } },
      { type: "user/message", seq: 3, time: baseMs + 210, data: { source: { kind: "user" }, content: [
        { type: "text", text: "<environment_context>x</environment_" }, { type: "text", text: "context>排查多帧 zstd 读取性能" },
      ] } },
      // 注入的运行时上下文应被忽略
      { type: "user/message", seq: 4, time: baseMs + 215, data: { source: { kind: "runtime" }, content: [{ type: "text", text: "Current runtime context. snapshot" }] } },
      { type: "assistant/message", seq: 5, time: baseMs + 300, data: { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "tool-call", id: "dsh_c1", name: "pwsh" }] } } },
      { type: "tool/call", seq: 6, time: baseMs + 310, data: { turn: 1, step: 1, callId: "dsh_c1", name: "pwsh", arguments: "{\"cmd\":\"ls\"}" } },
      { type: "tool/result", seq: 7, time: baseMs + 320, data: { turn: 1, step: 1, message: { role: "tool", toolCallId: "dsh_c1", content: [{ type: "text", text: "ok" }] } } },
      ...Array.from({ length: 13 }, (_, i) => ({
        type: "assistant/message",
        seq: 10 + i,
        time: baseMs + 1000 + i * 500,
        data: { turn: 1, step: i + 2, message: { role: "assistant", content: [{ type: "text", text: `dsh 步骤 ${i + 2}` }] } },
      })),
      { type: "turn/end", seq: 30, time: baseMs + 9000, data: { turn: 1, reason: { kind: "completed" } } },
      { type: "turn/start", seq: 31, time: baseMs + 10_000, data: { turn: 2 } },
      { type: "user/message", seq: 32, time: baseMs + 10_010, data: { source: { kind: "user" }, content: [{ type: "text", text: "确认流式解压内存峰值" }] } },
      { type: "assistant/message", seq: 33, time: baseMs + 10_500, data: { turn: 2, step: 1, message: { role: "assistant", content: [{ type: "text", text: "峰值稳定在 20MB 以内" }] } } },
      { type: "turn/end", seq: 34, time: baseMs + 10_600, data: { turn: 2, reason: { kind: "completed" } } },
    ]
    const compress = (rows) => {
      if (typeof zlib.zstdCompressSync !== "function") return Buffer.from(jsonl(rows), "utf8")
      // 按多帧拼接模拟真实 dsh 追加写入
      return Buffer.concat(rows.map((row) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(row) + "\n", "utf8"))))
    }
    const ext = typeof zlib.zstdCompressSync === "function" ? ".zstd" : ""
    const v4File = join(mainDir, `session.v4.jsonl${ext}`)
    writeFileSync(v4File, compress(mainRows))
    // 写入旧版占位文件，确认同目录按高版本去重
    writeFileSync(join(mainDir, `session.jsonl${ext}`), compress([mainRows[0]]))
    // 写入子代理会话，确认被跳过
    writeFileSync(join(subDir, `session.v4.jsonl${ext}`), compress([
      { type: "session", version: 4, id: "subagent-dsh-1", createdAt: baseMs, cwd: "fixture-dsh", origin: "subagent", parentSession: "session-dsh-main-1", delegationDepth: 1 },
      ...mainRows.slice(1),
    ]))

    if (typeof zlib.zstdCompressSync === "function") {
      const multiBuf = Buffer.concat([
        zlib.zstdCompressSync(Buffer.from("line1\n")),
        zlib.zstdCompressSync(Buffer.from("line2\n")),
      ])
      assert.equal(decompressZstdFrames(multiBuf), "line1\nline2\n")
      assert.equal(decompressZstdFrames(multiBuf, { maxFrames: 1 }), "line1\n")
    }

    const dshParsed = readDshRollout(v4File)
    assert.equal(dshParsed.summary.client, "dsh")
    assert.equal(dshParsed.summary.meaningfulUserTurns, 2)
    assert.equal(dshParsed.summary.assistantTurns, 15)
    assert.equal(inspectSessionRows(dshParsed.normalized.rows).assistantTurns, 15)

    // 2. ZCode SQLite (session / message / part)
    let hasSqlite = false
    try {
      const sqlite = require("node:sqlite")
      hasSqlite = Boolean(sqlite?.DatabaseSync)
      if (hasSqlite) {
        mkdirSync(join(dir, "zcode", "cli", "db"), { recursive: true })
        const db = new sqlite.DatabaseSync(zcodeDb)
        db.exec(`
          CREATE TABLE session (
            id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT,
            tokens_input INTEGER, tokens_cache_read INTEGER,
            time_created INTEGER, time_updated INTEGER
          );
          CREATE TABLE message (
            id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT
          );
          CREATE TABLE part (
            id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT
          );
        `)
        db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, ?, ?)").run(
          "sess_zcode_1", "fixture-zcode", "ZCode Session", 9000, 1000, baseMs, baseMs + 20_000,
        )
        const insM = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)")
        const insP = db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)")
        insM.run("zm_u1", "sess_zcode_1", baseMs + 100, baseMs + 100, JSON.stringify({ role: "user" }))
        insP.run("zp_u1", "zm_u1", "sess_zcode_1", baseMs + 100, baseMs + 100, JSON.stringify({ type: "text", text: "重构 ZCode 恢复脚本" }))
        for (let i = 0; i < 14; i++) {
          const mid = `zm_a1_${i}`
          insM.run(mid, "sess_zcode_1", baseMs + 500 + i * 500, baseMs + 700 + i * 500, JSON.stringify({
            role: "assistant",
            providerID: "zcode",
            modelID: "deepseek-v4.1-flash",
            finish: i === 13 ? "stop" : "tool-calls",
            time: { completed: baseMs + 700 + i * 500 },
          }))
          insP.run(`zp_${mid}`, mid, "sess_zcode_1", baseMs + 500 + i * 500, baseMs + 700 + i * 500, JSON.stringify({ type: "text", text: `zcode 步骤 ${i + 1}` }))
          if (i === 0) {
            insP.run(`zpt_${mid}`, mid, "sess_zcode_1", baseMs + 550, baseMs + 650, JSON.stringify({
              type: "tool",
              tool: "Edit",
              callID: "zc_call_1",
              state: { status: "completed", input: { file_path: "a.py" }, output: "ok" },
            }))
          }
        }
        insM.run("zm_u2", "sess_zcode_1", baseMs + 15_000, baseMs + 15_000, JSON.stringify({ role: "user" }))
        insP.run("zp_u2", "zm_u2", "sess_zcode_1", baseMs + 15_000, baseMs + 15_000, JSON.stringify({ type: "text", text: "补充幂等校验测试" }))
        insM.run("zm_a2", "sess_zcode_1", baseMs + 16_000, baseMs + 16_500, JSON.stringify({
          role: "assistant",
          providerID: "zcode",
          modelID: "deepseek-v4.1-flash",
          finish: "stop",
          time: { completed: baseMs + 16_500 },
        }))
        insP.run("zp_a2", "zm_a2", "sess_zcode_1", baseMs + 16_000, baseMs + 16_500, JSON.stringify({ type: "text", text: "幂等测试已通过" }))
        db.close()
        assert.equal(readZCodeDb(zcodeDb).length, 1)
      }
    } catch {}

    const expectedCount = hasSqlite ? 2 : 1
    const cliFlags = ["--dsh-home", dshHome, ...(hasSqlite ? ["--zcode-db", zcodeDb] : [])]

    const sliced = runSlices([...cliFlags, "--out", outDir, "--apply"], { stdout: () => {} })
    assert.equal(sliced.exitCode, 0)
    assert.equal(sliced.summary.slices, expectedCount)
    assert.equal(sliced.summary.byClient.dsh.slices, 1)
    if (hasSqlite) assert.equal(sliced.summary.byClient.zcode.slices, 1)
    assert.equal(verifyOutput(outDir).ok, true)
  } finally {
    cleanup()
  }
})

test("多 Agent 中 stop_reason=max_tokens 或 finish=length 的截断回复不会进入切片", () => {
  const { dir, cleanup } = makeTempDir("agent-cut-short-")
  const claudeHome = join(dir, "claude")
  const proj = join(claudeHome, "projects", "demo")
  mkdirSync(proj, { recursive: true })
  const sid = "55555555-6666-7777-8888-999999999999"
  try {
    writeFileSync(join(proj, `${sid}.jsonl`), jsonl([
      { type: "user", timestamp: "2026-12-28T16:00:00.000Z", sessionId: sid, isSidechain: false, message: { role: "user", content: "分析内存泄漏" } },
      { type: "assistant", timestamp: "2026-12-28T16:00:05.000Z", sessionId: sid, isSidechain: false, message: { id: "c0", role: "assistant", model: "claude-sonnet", stop_reason: "tool_use", content: [{ type: "text", text: "读取快照" }, { type: "tool_use", id: "t1", name: "Read", input: { path: "heap.json" } }] } },
      { type: "user", timestamp: "2026-12-28T16:00:06.000Z", sessionId: sid, isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
      ...Array.from({ length: 13 }, (_, i) => ({
        type: "assistant",
        timestamp: `2026-12-28T16:01:${String(i).padStart(2, "0")}.000Z`,
        sessionId: sid,
        isSidechain: false,
        message: { id: `c_${i + 1}`, role: "assistant", model: "claude-sonnet", stop_reason: i === 12 ? "end_turn" : "tool_use", content: [{ type: "text", text: `步骤 ${i + 2}` }] },
      })),
      { type: "user", timestamp: "2026-12-28T16:05:00.000Z", sessionId: sid, isSidechain: false, message: { role: "user", content: "输出完整补丁" } },
      { type: "assistant", timestamp: "2026-12-28T16:05:10.000Z", sessionId: sid, isSidechain: false, message: { id: "c_trunc", role: "assistant", model: "claude-sonnet", stop_reason: "max_tokens", content: [{ type: "text", text: "补丁到一半被截断..." }] } },
    ]))
    const res = runSlices(["--claude-home", claudeHome], { stdout: () => {} })
    assert.equal(res.summary.slices, 0)
  } finally {
    cleanup()
  }
})

test("decompressZstdFrames 解析真实帧边界，载荷含 Zstd 魔数字节也不会截断", () => {
  if (typeof zlib.zstdCompressSync !== "function") return
  const payload = Buffer.concat([
    Buffer.from("A"),
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
    Buffer.from("B"),
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
    Buffer.from("C\n"),
  ])
  // Level 0 / uncompressed-like or compressed frame containing magic bytes
  const frame1 = zlib.zstdCompressSync(payload)
  const frame2 = zlib.zstdCompressSync(Buffer.from("second-frame\n"))
  // Also inject a skippable frame (magic 0x184D2A50, size 4, payload 4 bytes) between frames
  const skippable = Buffer.alloc(12)
  skippable.writeUInt32LE(0x184d2a50, 0)
  skippable.writeUInt32LE(4, 4)
  skippable.write("SKIP", 8, "ascii")
  const combined = Buffer.concat([frame1, skippable, frame2])
  assert.equal(decompressZstdFrames(combined), payload.toString("utf8") + "second-frame\n")
  assert.equal(decompressZstdFrames(combined, { maxFrames: 1 }), payload.toString("utf8"))
})

test("summarizeClaudeLikeRollout 合并同 id 多行流式消息，且工具调用后崩溃不会伪造 task_complete", () => {
  const { dir, cleanup } = makeTempDir("agent-stream-merge-")
  const claudeHome = join(dir, "claude")
  const proj = join(claudeHome, "projects", "c#-app")
  mkdirSync(proj, { recursive: true })
  const sid = "66666666-7777-8888-9999-aaaaaaaaaaaa"
  const file = join(proj, `${sid}.jsonl`)
  try {
    writeFileSync(file, jsonl([
      { type: "user", timestamp: "2026-12-29T10:00:00.000Z", sessionId: sid, isSidechain: false, message: { role: "user", content: "检查流式合并" } },
      { type: "assistant", timestamp: "2026-12-29T10:00:01.000Z", sessionId: sid, isSidechain: false, message: { id: "m1", role: "assistant", model: "pirten-longrun/gpt-6.3-astra", stop_reason: null, content: [{ type: "thinking", thinking: "先看文件" }] } },
      { type: "assistant", timestamp: "2026-12-29T10:00:02.000Z", sessionId: sid, isSidechain: false, message: { id: "m1", role: "assistant", model: "pirten-longrun/gpt-6.3-astra", stop_reason: null, content: [{ type: "text", text: "第一段分析" }] } },
      { type: "assistant", timestamp: "2026-12-29T10:00:03.000Z", sessionId: sid, isSidechain: false, message: { id: "m1", role: "assistant", model: "pirten-longrun/gpt-6.3-astra", stop_reason: "end_turn", content: [{ type: "text", text: "第二段结论" }] } },
      { type: "user", timestamp: "2026-12-29T10:01:00.000Z", sessionId: sid, isSidechain: false, message: { role: "user", content: "执行一次工具然后模拟崩溃" } },
      { type: "assistant", timestamp: "2026-12-29T10:01:01.000Z", sessionId: sid, isSidechain: false, message: { id: "m2", role: "assistant", model: "pirten-longrun/gpt-6.3-astra", stop_reason: "tool_use", content: [{ type: "text", text: "我先运行检查" }, { type: "tool_use", id: "call_1", name: "Bash", input: { command: "echo ok" } }] } },
      { type: "user", timestamp: "2026-12-29T10:01:02.000Z", sessionId: sid, isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "ok" }] } },
    ]))
    const summary = summarizeClaudeLikeRollout(file, "claude")
    assert.equal(summary.assistantTurns, 2)
    const firstAsst = summary.events.find((e) => e.role === "assistant")
    assert.equal(firstAsst.text, "第一段分析\n第二段结论")
    assert.equal(summary.taskCompletes[0].lastAgentLength, "第一段分析\n第二段结论".length)

    // Path containing '#' is preserved cleanly in relativeFile and post-tool crash emits no false task_complete
    const normalized = scanOtherAgentNormalized({ claude: claudeHome }, ["claude"])
    assert.equal(normalized.length, 1)
    assert.ok(normalized[0].relativeFile.includes("c#-app/"))
    const completes = normalized[0].rows.filter((r) => r.type === "event_msg" && r.payload?.type === "task_complete")
    assert.equal(completes.length, 1)
  } finally {
    cleanup()
  }
})

test("Claude 图片、空流片段与纯工具响应在扫描、切片和重新读取时保持一致", () => {
  const { dir, cleanup } = makeTempDir("agent-claude-turns-")
  try {
    const file = join(dir, "claude.jsonl")
    const user = (content, timestamp) => ({ type: "user", timestamp, message: { role: "user", content } })
    const assistant = (id, content) => ({ type: "assistant", message: { role: "assistant", id, content } })
    const image = { type: "image" }
    writeFileSync(file, jsonl([
      user([{ type: "text", text: "<environment_context>meta</environment_context>" }, image], "2026-12-29T10:00:00Z"),
      user([{ type: "text", text: "<system-reminder>x</system-reminder>[Compacted context]\n历史" }, image], "2026-12-29T10:01:00Z"),
      assistant("empty", []),
      assistant("thinking", [{ type: "thinking", thinking: "核对" }]),
      assistant("tools", [{ type: "tool_use", id: "a" }, { type: "tool_use", id: "b" }]),
      user([{ type: "tool_result", tool_use_id: "a" }, { type: "tool_result", tool_use_id: "b" }]),
      assistant("reply", [{ type: "text", text: "完成" }]),
    ]))
    const summary = summarizeClaudeLikeRollout(file)
    assert.equal(summary.firstUser, "[image attachment]")
    assert.equal(summary.events[0].time, Date.parse("2026-12-29T10:00:00Z"))
    assert.equal(summary.realUserTurns, 1)
    assert.equal(summary.assistantTurns, 2)
    const { rows } = normalizeClaudeLikeToCodexRows(file)
    assert.equal(inspectSessionRows(rows).assistantTurns, 2)
    const normalized = join(dir, "normalized.jsonl")
    writeFileSync(normalized, jsonl(rows))
    assert.equal(summarizeRollout(normalized).assistantTurns, 2)
  } finally {
    cleanup()
  }
})

test("DSH 中断轮次清空挂起工具调用，不影响后续正常轮次闭合", () => {
  const { dir, cleanup } = makeTempDir("agent-dsh-abort-")
  const dshDir = join(dir, "sessions", "dsh-sess-1")
  mkdirSync(dshDir, { recursive: true })
  const file = join(dshDir, "session.v4.jsonl")
  try {
    writeFileSync(file, jsonl([
      { type: "session", id: "dsh-sess-1", createdAt: "2026-12-29T10:00:00.000Z", cwd: "/repo" },
      { type: "turn/start", time: "2026-12-29T10:00:01.000Z" },
      { type: "user/message", time: "2026-12-29T10:00:01.000Z", data: { source: { kind: "user" }, content: "中断前任务" } },
      { type: "tool/call", time: "2026-12-29T10:00:02.000Z", data: { callId: "aborted_call", name: "shell", arguments: "{}" } },
      { type: "turn/end", time: "2026-12-29T10:00:03.000Z", data: { reason: { kind: "aborted" } } },
      { type: "turn/start", time: "2026-12-29T10:01:00.000Z" },
      { type: "user/message", time: "2026-12-29T10:01:00.000Z", data: { source: { kind: "user" }, content: "重新执行的正常任务" } },
      { type: "assistant/message", time: "2026-12-29T10:01:02.000Z", data: { message: { content: [{ type: "text", text: "已完成修复。" }] } } },
      { type: "turn/end", time: "2026-12-29T10:01:03.000Z", data: { reason: { kind: "completed" } } },
    ]))
    const parsed = readDshRollout(file)
    assert.equal(parsed.summary.unmatchedToolCalls, 1)
    const completes = parsed.normalized.rows.filter((r) => r.type === "event_msg" && r.payload?.type === "task_complete")
    assert.equal(completes.length, 1)
    assert.equal(completes[0].payload.last_agent_message, "已完成修复。")
  } finally {
    cleanup()
  }
})

test("Antigravity 文本回复只记录一次完成并可按时间唯一匹配", () => {
  const { dir, cleanup } = makeTempDir("agent-antigravity-complete-")
  try {
    const file = join(dir, "transcript_full.jsonl")
    writeFileSync(file, jsonl([
      { step_index: 0, type: "USER_INPUT", created_at: "2026-12-28T13:00:00.000Z", content: "核对缓存" },
      { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-28T13:00:05.000Z", model: "pirten-longrun/gpt-6.3-astra", content: "核对完成", tool_calls: [] },
    ]))
    const parsed = readAntigravityRollout(file)
    assert.equal(parsed.summary.taskCompletes.length, 1)
    assert.equal(parsed.summary.taskCompletes[0].time, Date.parse("2026-12-28T13:00:05.000Z"))
    const match = matchRecordToRollouts({
      recorded_at: "2026-12-28T13:00:05.000Z",
      user_turns: 1,
      assistant_turns: 1,
      verdict: "fail",
      reason_code: "few_user_turns",
    }, [parsed.summary])
    assert.equal(match.status, "matched")
  } finally {
    cleanup()
  }
})

test("Gemini 纯工具响应中的并行调用在会话摘要和切片都只算一轮", () => {
  const { dir, cleanup } = makeTempDir("agent-gemini-tool-")
  try {
    const file = join(dir, "session-gemini-tools.json")
    writeFileSync(file, JSON.stringify({ sessionId: "tools", messages: [
      { type: "user", content: "检查文件" },
      { type: "user", content: "<system-reminder><system-reminder>nested</system-reminder>context</system-reminder>" },
      { type: "gemini", content: "开始处理" },
      { type: "user", content: "<environment_context>meta</environment_context>" },
      { type: "gemini", toolCalls: [{ id: "a", result: "ok" }, { id: "b", result: "ok" }] },
      { type: "gemini", content: "检查完成" },
    ] }))
    const { summary, normalized } = readGeminiSession(file)
    const metrics = inspectSessionRows(normalized.rows)
    assert.equal(summary.realUserTurns, 1)
    assert.equal(metrics.userTurns, 1)
    assert.equal(summary.assistantTurns, 3)
    assert.equal(metrics.assistantTurns, summary.assistantTurns)
    assert.equal(metrics.assistantMessages, 2)
    assert.equal(metrics.toolCalls, 2)
  } finally {
    cleanup()
  }
})

test("Gemini 仅最终无工具调用步骤记录完成，多轮使用助手完成时间", () => {
  const { dir, cleanup } = makeTempDir("agent-gemini-complete-")
  try {
    const singleFile = join(dir, "session-gemini-single.json")
    writeFileSync(singleFile, JSON.stringify({
      sessionId: "gemini-single",
      startTime: "2026-12-28T14:00:00.000Z",
      lastUpdated: "2026-12-28T14:00:05.600Z",
      messages: [
        { type: "user", timestamp: "2026-12-28T14:00:00.000Z", content: "先查工具再给结论" },
        {
          type: "gemini",
          timestamp: "2026-12-28T14:00:05.000Z",
          model: "pirten-longrun/gpt-6.3-astra",
          content: "先调用工具",
          toolCalls: [{ id: "c1", name: "read", args: { path: "a.mjs" }, result: "ok", status: "success" }],
        },
        { type: "gemini", timestamp: "2026-12-28T14:00:05.600Z", model: "pirten-longrun/gpt-6.3-astra", content: "最终结论", toolCalls: [] },
      ],
    }))
    const single = readGeminiSession(singleFile)
    assert.deepEqual(single.summary.taskCompletes.map((item) => item.time), [
      Date.parse("2026-12-28T14:00:05.600Z"),
    ])
    const match = matchRecordToRollouts({
      recorded_at: "2026-12-28T14:00:05.600Z",
      user_turns: 1,
      assistant_turns: 2,
      verdict: "fail",
      reason_code: "few_user_turns",
    }, [single.summary])
    assert.equal(match.status, "matched")

    const file = join(dir, "session-gemini-complete.json")
    writeFileSync(file, JSON.stringify({
      sessionId: "gemini-complete",
      startTime: "2026-12-28T14:00:00.000Z",
      lastUpdated: "2026-12-28T14:05:10.000Z",
      messages: [
        { type: "user", timestamp: "2026-12-28T14:00:00.000Z", content: "先查工具再给结论" },
        {
          type: "gemini",
          timestamp: "2026-12-28T14:00:05.000Z",
          model: "pirten-longrun/gpt-6.3-astra",
          content: "先调用工具",
          toolCalls: [{ id: "c1", name: "read", args: { path: "a.mjs" }, result: "ok", status: "success" }],
        },
        { type: "gemini", timestamp: "2026-12-28T14:00:05.600Z", model: "pirten-longrun/gpt-6.3-astra", content: "最终结论", toolCalls: [] },
        { type: "user", timestamp: "2026-12-28T14:05:00.000Z", content: "补充第二轮" },
        { type: "gemini", timestamp: "2026-12-28T14:05:10.000Z", model: "pirten-longrun/gpt-6.3-astra", content: "第二轮结论", toolCalls: [] },
      ],
    }))
    const parsed = readGeminiSession(file)
    assert.deepEqual(parsed.summary.taskCompletes.map((item) => item.time), [
      Date.parse("2026-12-28T14:00:05.600Z"),
      Date.parse("2026-12-28T14:05:10.000Z"),
    ])
    const completes = parsed.normalized.rows.filter((row) => row.type === "event_msg" && row.payload?.type === "task_complete")
    assert.deepEqual(completes.map((row) => row.timestamp), [
      "2026-12-28T14:00:05.600Z",
      "2026-12-28T14:05:10.000Z",
    ])
  } finally {
    cleanup()
  }
})

test("Claude 注入用户消息不进入 events，真实用户快照仍可唯一匹配", () => {
  const { dir, cleanup } = makeTempDir("agent-claude-injected-")
  try {
    const file = join(dir, "claude-injected.jsonl")
    writeFileSync(file, jsonl([
      { type: "user", timestamp: "2026-12-28T12:00:00.000Z", sessionId: "claude-injected", isSidechain: false, message: { role: "user", content: "检查异步竞态" } },
      {
        type: "assistant",
        timestamp: "2026-12-28T12:00:05.000Z",
        sessionId: "claude-injected",
        isSidechain: false,
        message: {
          id: "m1",
          role: "assistant",
          model: "pirten-longrun/gpt-6.3-astra",
          stop_reason: "tool_use",
          content: [{ type: "text", text: "先读文件" }, { type: "tool_use", id: "t1", name: "Read", input: { path: "a.mjs" } }],
        },
      },
      { type: "user", timestamp: "2026-12-28T12:00:06.000Z", sessionId: "claude-injected", isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
      { type: "user", timestamp: "2026-12-28T12:00:06.500Z", sessionId: "claude-injected", isSidechain: false, message: { role: "user", content: "<system-reminder>x</system-reminder><skills_instructions>injected</skills_instructions>" } },
      {
        type: "assistant",
        timestamp: "2026-12-28T12:00:07.000Z",
        sessionId: "claude-injected",
        isSidechain: false,
        message: { id: "m2", role: "assistant", model: "pirten-longrun/gpt-6.3-astra", stop_reason: "end_turn", content: [{ type: "text", text: "检查完成" }] },
      },
    ]))
    const summary = summarizeClaudeLikeRollout(file)
    assert.equal(summary.realUserTurns, 1)
    assert.equal(summary.events.filter((event) => event.role === "user").length, 1)
    assert.equal(summary.rawUserEvents.length, 2)
    const match = matchRecordToRollouts({
      recorded_at: "2026-12-28T12:00:07.000Z",
      user_turns: 1,
      assistant_turns: 2,
      verdict: "fail",
      reason_code: "few_user_turns",
    }, [summary])
    assert.equal(match.status, "matched")
  } finally {
    cleanup()
  }
})
