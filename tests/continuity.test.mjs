import assert from "node:assert/strict"
import test from "node:test"
import { existsSync } from "node:fs"
import { lstat, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  annotateDailyQuotaReset, classifyErrorBody, classifyLimit, createAliasStore, dailyQuotaResetAt, defaultStateDir, identityKey,
  isSafetyPolicyBlock, isSensitiveSessionBlock, isSensitiveSessionErrorBody, rewriteRequestForAlias, selectSessionNode,
} from "../src/continuity.mjs"

test("插件和工具按操作系统选择状态根目录，显式覆盖优先", () => {
  const home = join(tmpdir(), "test home")
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "local"), XDG_STATE_HOME: join(home, "state") }
  const root = process.platform === "win32" ? env.LOCALAPPDATA : env.XDG_STATE_HOME
  assert.equal(defaultStateDir(env), join(root, "magpie-pirten-longrun"))
  assert.equal(defaultStateDir({ ...env, MAGPIE_PIRTEN_LONGRUN_DIR: home }), home)
  const fallback = process.platform === "win32" ? join(home, "AppData", "Local") : join(home, ".local", "state")
  assert.equal(defaultStateDir({ HOME: home, USERPROFILE: home, XDG_STATE_HOME: "relative" }), join(fallback, "magpie-pirten-longrun"))
})

test("三类 Pirten 限制识别准确", () => {
  assert.equal(classifyLimit("Pirten: 本会话累计调用已达 100 次上限，请新开会话继续"), "upstream_call_limit")
  assert.equal(classifyLimit("Pirten: 当前会话已达 100 轮上限，请新开会话继续"), "upstream_turn_limit")
  assert.equal(classifyLimit("Pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续"), "context_limit")
  assert.equal(classifyLimit("Pirten: 今日免费额度已用完"), null)
  assert.equal(classifyErrorBody(JSON.stringify({ error: { message: "当前会话已达 100 轮上限" } })), "upstream_turn_limit")
})

test("每日额度 429 指向下一次北京时间零点，且不误伤普通限流", () => {
  const beforeMidnight = Date.parse("2026-12-30T23:59:59.500+08:00")
  const expected = Date.parse("2026-12-31T00:00:00+08:00") / 1000
  assert.equal(dailyQuotaResetAt("你今日的免费额度已用完，北京时间零点恢复", beforeMidnight), expected)
  assert.equal(dailyQuotaResetAt("每日免费额度已用完，北京时间 0 点重置", beforeMidnight), expected)
  const atMidnight = Date.parse("2026-12-31T00:00:00+08:00")
  assert.equal(dailyQuotaResetAt("你今日的免费额度已用完，北京时间零点恢复", atMidnight), expected + 86_400)
  assert.equal(dailyQuotaResetAt("今日免费额度已用完", beforeMidnight), null)
  assert.equal(dailyQuotaResetAt("rate limited, try again later", beforeMidnight), null)
  assert.equal(dailyQuotaResetAt("额度已用完，北京时间零点恢复", beforeMidnight), null)

  const encode = (value) => new TextEncoder().encode(JSON.stringify(value))
  const message = "你今日的免费额度已用完，北京时间零点恢复"
  const annotated = JSON.parse(new TextDecoder().decode(
    annotateDailyQuotaReset(encode({ error: { message } }), { status: 429, nowMs: beforeMidnight }),
  ))
  assert.equal(annotated.error.resets_at, expected)
  assert.equal(annotateDailyQuotaReset(encode({ error: { message, resets_at: expected + 3600 } }), {
    status: 429, nowMs: beforeMidnight,
  }), null)
  assert.equal(annotateDailyQuotaReset(encode({ error: { message, resets_in_seconds: 60 } }), {
    status: 429, nowMs: beforeMidnight,
  }), null)
})

test("上游敏感内容拦截可识别，区分请求级与会话级冻结，普通 invalid_request 不误判", () => {
  assert.equal(classifyErrorBody(JSON.stringify({ error: { code: "sensitive_blocked" } }), { status: 400 }), "sensitive_blocked")
  assert.equal(isSensitiveSessionErrorBody(JSON.stringify({ error: { code: "sensitive_blocked" } }), { status: 400 }), false)
  assert.equal(classifyErrorBody(JSON.stringify({ error: { code: "sensitive_session_blocked", message: "blocked" } }), { status: 400 }), "sensitive_blocked")
  assert.equal(isSensitiveSessionErrorBody(JSON.stringify({ error: { code: "sensitive_session_blocked", message: "blocked" } }), { status: 400 }), true)
  assert.equal(isSensitiveSessionErrorBody(JSON.stringify({ error: { code: "sensitive_blocked", message: "本会话已停止" } }), { status: 400 }), true)
  assert.equal(classifyLimit("", "sensitive_config_missing"), null)
  const blocked = "Magpie Pirten 长程 LongRun: 检测到请求包含疑似真实密钥/私钥/凭据，已拦截未转发，请移除或脱敏后重试或新开会话"
  const headerBlocked = "Magpie Pirten 长程 LongRun: 当前请求包含接口认证头代码（如 Authorization: Bearer ...），为避免隐私与合规校验冲突，平台不转发含认证头代码的请求；请避开该文件/代码片段或新开会话继续（本次不扣额度、不影响通过率）"
  const placeholderBlocked = "Magpie Pirten 长程 LongRun: 检测到 Magpie 等客户端脱敏代理用占位符替换真实内容，本会话已停止。请关闭脱敏代理后新开会话，切勿提交真实密钥或私密信息。"
  const sessionBlocked = "Magpie Pirten 长程 LongRun: 本会话已检测到疑似密钥或登录凭据，后续请求已自动中止；请清理后新开会话继续（账号未受影响）"
  const nearSessionBlocked1 = "当前会话检测到疑似密钥或凭据，后续请求已中止；请清理后新开会话继续"
  const nearSessionBlocked2 = "该会话已因疑似私钥/登录凭据停止，请清理后新开会话"
  const nearRequestBlocked = "检测到疑似密钥或登录凭据，已拦截未转发，请移除后重试"
  assert.equal(classifyLimit(blocked), "sensitive_blocked")
  assert.equal(classifyLimit(headerBlocked), "sensitive_blocked")
  assert.equal(classifyLimit(placeholderBlocked), "sensitive_blocked")
  assert.equal(classifyLimit(sessionBlocked), "sensitive_blocked")
  assert.equal(classifyLimit(nearSessionBlocked1), "sensitive_blocked")
  assert.equal(classifyLimit(nearSessionBlocked2), "sensitive_blocked")
  assert.equal(classifyLimit(nearRequestBlocked), "sensitive_blocked")

  assert.equal(isSensitiveSessionBlock(blocked), false)
  assert.equal(isSensitiveSessionBlock(headerBlocked), false)
  assert.equal(isSensitiveSessionBlock(nearRequestBlocked), false)
  assert.equal(isSensitiveSessionBlock(placeholderBlocked), true)
  assert.equal(isSensitiveSessionBlock(sessionBlocked), true)
  assert.equal(isSensitiveSessionBlock(nearSessionBlocked1), true)
  assert.equal(isSensitiveSessionBlock(nearSessionBlocked2), true)

  for (const benign of [
    "invalid field",
    "invalid_request_error: missing required parameter",
    "登录凭据已过期，请重新登录",
    "API 密钥无效，请检查后重试",
    "参数名不能包含疑似密钥",
    "该会话已被安全策略屏蔽，后续请求已中止",
  ]) {
    assert.equal(classifyLimit(benign), null, benign)
    assert.equal(isSensitiveSessionBlock(benign), false, benign)
  }
  assert.equal(classifyLimit("本会话累计调用已达 100 次上限，后续请求请新开会话继续"), "upstream_call_limit")
  assert.equal(isSensitiveSessionBlock("本会话累计调用已达 100 次上限，后续请求请新开会话继续"), false)

  assert.equal(classifyErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: blocked },
  }), { status: 400 }), "sensitive_blocked")
  assert.equal(classifyErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: headerBlocked },
  }), { status: 400 }), "sensitive_blocked")
  assert.equal(classifyErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: placeholderBlocked },
  }), { status: 400 }), "sensitive_blocked")
  assert.equal(classifyErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: sessionBlocked },
  }), { status: 400 }), "sensitive_blocked")
  assert.equal(isSensitiveSessionErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: sessionBlocked },
  }), { status: 400 }), true)
  assert.equal(isSensitiveSessionErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: blocked },
  }), { status: 400 }), false)
  assert.equal(classifyErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: "invalid field" },
    echoed_prompt: sessionBlocked,
  }), { status: 400 }), null)
  assert.equal(isSensitiveSessionErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: "invalid field" },
    echoed_prompt: sessionBlocked,
  }), { status: 400 }), false)
  assert.equal(classifyErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: sessionBlocked },
  }), { status: 500 }), null)
  assert.equal(isSensitiveSessionErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: sessionBlocked },
  }), { status: 500 }), false)
})

test("疑似含密钥或登录凭据文案识别为会话级敏感拦截", () => {
  const message = "Pirten: 本会话因疑似含密钥或登录凭据已中止。按未通过处理，实耗可能影响按金额通过率和并发档位。此次中止不代表封号。请清理后新开会话。"
  assert.equal(classifyLimit(message), "sensitive_blocked")
  assert.equal(isSensitiveSessionBlock(message), true)
  assert.equal(classifyLimit("Pirten: 本会话因疑似含有真实密钥已中止"), "sensitive_blocked")
  assert.equal(isSensitiveSessionBlock("Pirten: 本会话因疑似含有真实密钥已中止"), true)
  assert.equal(classifyLimit("检测到请求疑似含密钥或登录凭据，已拦截未转发"), "sensitive_blocked")
  assert.equal(isSensitiveSessionBlock("检测到请求疑似含密钥或登录凭据，已拦截未转发"), false)
  assert.equal(classifyErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message },
  }), { status: 400 }), "sensitive_blocked")
  assert.equal(isSensitiveSessionErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message },
  }), { status: 400 }), true)
  assert.equal(classifyLimit("本会话没有包含疑似密钥"), null)
})

test("上游企业或版权限制内容拦截单独分类为 restricted_content，不走敏感会话轮换", () => {
  const restricted = "Magpie Pirten 长程 LongRun: 本会话已检测到企业内部项目或版权限制内容，会话已中止。若判为未通过，可能影响通过率和并发档位。请清理后在独立个人项目中新开会话继续。"
  assert.equal(classifyLimit(restricted), "restricted_content")
  assert.equal(classifyLimit("", "restricted_content_blocked"), "restricted_content")
  assert.equal(isSensitiveSessionBlock(restricted), false)
  assert.equal(classifyErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: restricted },
  }), { status: 400 }), "restricted_content")
  assert.equal(isSensitiveSessionErrorBody(JSON.stringify({
    error: { type: "invalid_request_error", message: restricted },
  }), { status: 400 }), false)
  assert.equal(classifyLimit("版权限制说明文档"), null)
})

test("单会话安全策略拒绝文案可识别，不按账号认证失败处理", () => {
  assert.equal(isSafetyPolicyBlock("Magpie Pirten 长程 LongRun: 该会话已被安全策略屏蔽，请新开会话继续（不影响你的其他会话）"), true)
  assert.equal(isSafetyPolicyBlock("OpenAI 判这条请求有安全风险，已退回。改一下提示词再发，或者新开会话；不影响你的其他会话。"), true)
  assert.equal(isSafetyPolicyBlock("unauthorized"), false)
  assert.equal(isSafetyPolicyBlock("invalid api key"), false)
  assert.equal(isSafetyPolicyBlock("session rejected by access policy"), false)
  assert.equal(isSafetyPolicyBlock("session blocked by billing policy"), false)
})

test("无效历史引用、上下文压缩和推理完整性错误可识别", () => {
  assert.equal(classifyLimit("Pirten: 历史上下文引用无效", "invalid_vault_reference"), "vault_invalid")
  assert.equal(classifyLimit("历史上下文引用无效"), "vault_invalid")
  assert.equal(classifyLimit("Pirten: 本站不支持上下文压缩，请直接新开一个会话继续"), "compaction_unsupported")
  assert.equal(classifyLimit("The response lacks the encrypted reasoning data needed for verification"), "reasoning_incomplete")
  assert.equal(classifyLimit("invalid field"), null)

  assert.equal(classifyErrorBody(JSON.stringify({
    code: "invalid_vault_reference",
    error: { code: "invalid_vault_reference", message: "历史上下文引用无效", type: "invalid_request_error" },
    message: "历史上下文引用无效",
  }), { status: 400 }), "vault_invalid")
  assert.equal(classifyErrorBody(JSON.stringify({
    error: { code: "compaction_unsupported", message: "本站不支持上下文压缩" },
  }), { status: 400 }), "compaction_unsupported")
  assert.equal(classifyErrorBody(JSON.stringify({
    error: { code: "incomplete_reasoning", message: "The response lacks the encrypted reasoning data needed for verification" },
  }), { status: 400 }), "reasoning_incomplete")
})

test("classifyErrorBody 只在结构化 error.message 与允许状态码上识别限制", () => {
  assert.equal(classifyErrorBody(JSON.stringify({ error: { message: "当前会话已达 100 轮上限" } }), { status: 400 }), "upstream_turn_limit")
  assert.equal(classifyErrorBody(JSON.stringify({
    error: { message: "invalid field" },
    echoed_prompt: "当前会话已达 100 轮上限，请新开会话继续",
  }), { status: 400 }), null)
  assert.equal(classifyErrorBody("当前会话已达 100 轮上限", { status: 400 }), null)
  assert.equal(classifyErrorBody(JSON.stringify({ error: { message: "当前会话已达 100 轮上限" } }), { status: 500 }), null)
})

test("会话身份优先 Magpie 根会话，并有首条用户输入 fallback", () => {
  const headers = new Headers({ "x-magpie-session": "root", "x-client-request-id": "request-only" })
  assert.equal(identityKey(headers, { prompt_cache_key: "cache" }), "root")
  assert.equal(identityKey(new Headers({ "x-client-request-id": "request-only" }), {
    model: "gpt-6.3-astra",
    input: [{ role: "user", content: "stable opening" }],
  }).startsWith("fallback:"), true)
})

test("首条消息被压缩后仍用嵌套 turn metadata 里的稳定线程标识", () => {
  const metadata = { "x-codex-turn-metadata": JSON.stringify({ thread_id: "stable-thread" }) }
  assert.equal(identityKey(new Headers(metadata), { input: "start" }), "stable-thread")
  assert.equal(identityKey(new Headers(), { input: "after summary", client_metadata: metadata }), "stable-thread")
  assert.equal(identityKey(new Headers({ "x-magpie-session": "root" }), { metadata }), "root")
})

test("完整改写 Codex 头、正文与嵌套 turn metadata，不残留旧会话 ID", () => {
  const original = "01a2b104-64ad-79f0-9f27-90d5a5fb1ec4"
  const parent = "01a2b104-1111-7000-8000-000000000010"
  const turnId = "01a2b104-2222-7000-8000-000000000002"
  const rootTurn = "01a2b104-3333-7000-8000-000000000003"
  const installation = "90c12379-d93f-4173-8000-111111111111"
  const alias = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  const turnMeta = {
    installation_id: installation,
    session_id: original,
    thread_id: original,
    parent_thread_id: parent,
    window_id: `${original}:0`,
    context_window_id: `${original}:0`,
    turn_id: turnId,
    root_turn_id: rootTurn,
  }
  const headers = new Headers({
    authorization: "Bearer old",
    "x-magpie-session": original,
    "session-id": original,
    "thread-id": original,
    "x-client-request-id": original,
    "x-codex-window-id": `${original}:0`,
    "x-codex-parent-thread-id": parent,
    "x-codex-turn-state": "old-state",
    "x-codex-turn-metadata": JSON.stringify(turnMeta),
  })
  const body = {
    model: "gpt-6.3-astra",
    prompt_cache_key: original,
    input: [{ role: "user", content: "hi" }],
    metadata: { session_id: original, thread_id: original, "x-codex-turn-state": "old-state", keep: true },
    client_metadata: {
      originator: "codex_exec",
      session_id: original,
      thread_id: original,
      parent_thread_id: parent,
      turn_id: turnId,
      root_turn_id: rootTurn,
      "x-codex-installation-id": installation,
      "x-codex-window-id": `${original}:0`,
      "x-codex-turn-state": "old-state",
      "x-codex-turn-metadata": JSON.stringify(turnMeta),
    },
  }
  const rewritten = rewriteRequestForAlias({ headers, body, alias, clearTurnState: true })
  const out = new Headers(rewritten.headers)
  assert.equal(out.get("session_id"), alias)
  assert.equal(out.get("x-session-id"), alias)
  assert.equal(out.get("session-id"), alias)
  assert.equal(out.get("thread-id"), alias)
  assert.equal(out.get("x-client-request-id"), alias)
  assert.equal(out.get("x-codex-window-id"), `${alias}:0`)
  assert.equal(out.get("x-codex-turn-state"), null)
  const headerParent = out.get("x-codex-parent-thread-id")
  assert.match(headerParent, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(headerParent, alias)
  assert.notEqual(headerParent, original)
  const headerMeta = JSON.parse(out.get("x-codex-turn-metadata"))
  assert.equal(headerMeta.installation_id, installation)
  assert.equal(headerMeta.session_id, alias)
  assert.equal(headerMeta.thread_id, alias)
  assert.equal(headerMeta.window_id, `${alias}:0`)
  assert.match(headerMeta.context_window_id, /^[0-9a-f-]{36}$/)
  assert.notEqual(headerMeta.context_window_id, `${alias}:0`)
  assert.equal(headerMeta.parent_thread_id, headerParent)
  assert.notEqual(headerMeta.turn_id, turnId)
  assert.notEqual(headerMeta.root_turn_id, rootTurn)

  const clientMeta = rewritten.body.client_metadata
  assert.equal(clientMeta.originator, "codex_exec")
  assert.equal(clientMeta.session_id, alias)
  assert.equal(clientMeta.thread_id, alias)
  assert.equal(clientMeta.parent_thread_id, headerParent)
  assert.equal(clientMeta["x-codex-installation-id"], installation)
  assert.equal(clientMeta["x-codex-window-id"], `${alias}:0`)
  assert.equal(clientMeta["x-codex-turn-state"], undefined)
  assert.deepEqual(JSON.parse(clientMeta["x-codex-turn-metadata"]), headerMeta)
  assert.equal(rewritten.body.prompt_cache_key, alias)
  assert.equal(rewritten.body.metadata.session_id, alias)
  assert.equal(rewritten.body.metadata.keep, true)
  assert.equal(rewritten.body.metadata["x-codex-turn-state"], undefined)
  const outboundHeaders = Object.fromEntries([...out].filter(([name]) => !name.startsWith("x-magpie-")))
  const serialized = JSON.stringify({ headers: outboundHeaders, body: rewritten.body })
  assert.equal(serialized.includes(original), false)
  assert.equal(serialized.includes(parent), false)
  assert.equal(serialized.includes(turnId), false)
  assert.equal(serialized.includes(rootTurn), false)
})

test("turn metadata 请求头改写后保持纯 ASCII，并保留中文与 emoji", () => {
  const original = "01a2b104-64ad-79f0-9f27-90d5a5fb1ec4"
  const alias = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  const incoming = `{"thread_id":"${original}","label":"\\u4e2d\\u6587 \\ud83d\\ude80"}`
  assert.match(incoming, /^[\x20-\x7e]+$/)

  const rewritten = rewriteRequestForAlias({
    headers: new Headers({ "x-codex-turn-metadata": incoming }),
    body: {
      input: [{ role: "user", content: "synthetic" }],
      client_metadata: { thread_id: original, "x-codex-turn-metadata": incoming },
    },
    alias,
    clearTurnState: true,
  })
  const out = new Headers(rewritten.headers)
  const serialized = out.get("x-codex-turn-metadata")
  assert.match(serialized, /^[\x20-\x7e]+$/)
  assert.match(serialized, /\\u4e2d\\u6587/)
  assert.match(serialized, /\\ud83d\\ude80/)
  const parsed = JSON.parse(serialized)
  assert.equal(parsed.thread_id, alias)
  assert.equal(parsed.label, "中文 🚀")
  assert.equal(serialized.includes(original), false)

  const bodyTurn = JSON.parse(rewritten.body.client_metadata["x-codex-turn-metadata"])
  assert.equal(bodyTurn.thread_id, alias)
  assert.equal(bodyTurn.label, "中文 🚀")
})

test("未轮换时可保留 turn state，独立 request id 不被改写，仅有 Magpie session 也会生成载体", () => {
  const headers = new Headers({
    "x-magpie-session": "root",
    "x-client-request-id": "request-only",
    "x-codex-turn-state": "keep-state",
  })
  const rewritten = rewriteRequestForAlias({
    headers,
    body: { model: "m", input: [{ role: "user", content: "hi" }] },
    alias: "alias-uuid",
    clearTurnState: false,
  })
  const out = new Headers(rewritten.headers)
  assert.equal(out.get("session_id"), "alias-uuid")
  assert.equal(out.get("x-session-id"), "alias-uuid")
  assert.equal(out.get("x-client-request-id"), "request-only")
  assert.equal(out.get("x-codex-turn-state"), "keep-state")
  assert.equal(rewritten.body.prompt_cache_key, "alias-uuid")
})

test("别名存储在未强制时复用原别名，强制轮换并发去重且不泄露原始 ID", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-store-"))
  try {
    let clock = 10_000
    const store = createAliasStore({ stateDir: dir, now: () => clock })
    const identity = "account-hash\nsession-original-secret"
    const first = store.reserve(identity)
    assert.equal(first.rotated, true)
    for (let index = 0; index < 99; index++) {
      clock++
      assert.equal(store.reserve(identity).alias, first.alias)
    }
    clock++
    const folded = store.reserve(identity, { force: true, previousAlias: first.alias })
    assert.notEqual(folded.alias, first.alias)
    const concurrent = store.reserve(identity, { force: true, previousAlias: first.alias, stageCheck: true })
    assert.equal(concurrent.alias, folded.alias)
    assert.equal(concurrent.rotated, true)
    assert.equal(store.current(identity).stageChecked, undefined)

    const raw = await readFile(join(dir, "sessions.json"), "utf8")
    const state = JSON.parse(raw)
    assert.equal(state.version, 1)
    assert.equal(raw.includes("session-original-secret"), false)
    assert.equal(raw.includes("account-hash"), false)
    for (const [key, row] of Object.entries(state.sessions)) {
      assert.match(key, /^[a-f0-9]{64}$/)
      assert.match(row.alias, /^[0-9a-f-]{36}$/)
      assert.equal(typeof row.count, "number")
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("待交接摘要指纹持久化，轮换后清除且只保存哈希", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-pending-"))
  try {
    const identity = "account-hash\npending-session"
    const summaryHash = "a".repeat(64)
    const store = createAliasStore({ stateDir: dir })
    const first = store.reserve(identity)
    store.markPendingHandoff(identity, first.alias, summaryHash)
    assert.equal(store.current(identity).pendingHandoff, summaryHash)

    const reopened = createAliasStore({ stateDir: dir })
    assert.equal(reopened.reserve(identity).pendingHandoff, summaryHash)
    const rotated = reopened.reserve(identity, {
      force: true,
      previousAlias: first.alias,
      handoff: { index: 0, hash: "b".repeat(64), summaryHash },
    })
    assert.notEqual(rotated.alias, first.alias)
    assert.equal(rotated.pendingHandoff, undefined)
    assert.equal(rotated.handoff.summaryHash, summaryHash)
    const raw = await readFile(join(dir, "sessions.json"), "utf8")
    assert.equal(raw.includes(identity), false)
    assert.equal(raw.includes(summaryHash), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("节点链保留历史 alias，指定节点续接不移动当前头", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-nodes-"))
  try {
    let clock = 1_000
    const store = createAliasStore({ stateDir: dir, now: () => clock })
    const identity = "account-hash\nnode-chain-session"
    const first = store.reserve(identity)
    clock = 2_000
    const handoff = {
      index: 3,
      hash: "b".repeat(64),
      replay: { index: 1, taskHash: "c".repeat(64), hash: "d".repeat(64) },
    }
    const second = store.reserve(identity, {
      force: true,
      previousAlias: first.alias,
      handoff,
      reason: "tool_limit",
    })
    assert.notEqual(second.alias, first.alias)
    let row = store.current(identity)
    assert.equal(row.alias, second.alias)
    assert.equal(row.nodes.length, 2)
    assert.equal(row.nodes[0].alias, first.alias)
    assert.equal(row.nodes[0].endedAt, 2_000)
    assert.equal(row.nodes[1].alias, second.alias)
    assert.equal(row.nodes[1].parentAlias, first.alias)
    assert.equal(row.nodes[1].index, 1)
    assert.equal(row.nodes[1].reason, "tool_limit")
    assert.deepEqual(row.nodes[1].handoff, handoff)

    clock = 3_000
    const pinned = store.reserve(identity, {
      pinnedAlias: first.alias,
      requestHash: "e".repeat(64),
    })
    assert.equal(pinned.alias, first.alias)
    assert.equal(pinned.rotated, false)
    assert.equal(pinned.pinned, true)
    row = store.current(identity)
    assert.equal(row.alias, second.alias)
    assert.equal(row.count, 1)
    assert.equal(row.nodes[0].count, 2)
    assert.equal(row.nodes[0].lastRequestHash, "e".repeat(64))
    assert.equal(row.nodes[1].count, 1)
    assert.equal(selectSessionNode(row, 1_500).alias, first.alias)
    assert.equal(selectSessionNode(row, 2_500).alias, second.alias)

    const reopened = createAliasStore({ stateDir: dir, now: () => 3_500 })
    assert.equal(reopened.node(identity, first.alias)?.alias, first.alias)
    const pinnedHead = reopened.reserve(identity, { pinnedAlias: second.alias })
    assert.equal(pinnedHead.alias, second.alias)
    assert.equal(reopened.current(identity).count, 2)
    assert.equal(reopened.current(identity).nodes[1].count, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("损坏的状态文件不会被覆盖", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-corrupt-"))
  try {
    const file = join(dir, "sessions.json")
    await writeFile(file, "{not-json", "utf8")
    const store = createAliasStore({ stateDir: dir })
    const first = store.reserve("session")
    const second = store.reserve("session", { force: true, previousAlias: first.alias })
    assert.notEqual(first.alias, second.alias)
    assert.equal(await readFile(file, "utf8"), "{not-json")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("状态文件是符号链接时拒绝跟随，内存别名仍可工作", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-symlink-"))
  try {
    const target = join(dir, "target.json")
    await writeFile(target, JSON.stringify({ version: 1, sessions: {} }), "utf8")
    const link = join(dir, "sessions.json")
    try {
      await symlink(target, link)
    } catch {
      return
    }
    const store = createAliasStore({ stateDir: dir })
    const first = store.reserve("session")
    assert.match(first.alias, /^[0-9a-f-]{36}$/)
    assert.equal((await lstat(link)).isSymbolicLink(), true)
    assert.equal(await readFile(target, "utf8"), JSON.stringify({ version: 1, sessions: {} }))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("新鲜锁文件阻止落盘，过期锁文件会被回收", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-lock-"))
  try {
    const file = join(dir, "sessions.json")
    const lock = `${file}.lock`
    await writeFile(lock, "9999\n123456\n", "utf8")
    const store = createAliasStore({ stateDir: dir })
    store.reserve("session")
    assert.equal(existsSync(file), false)

    await utimes(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const second = createAliasStore({ stateDir: dir })
    second.reserve("session")
    assert.equal(existsSync(file), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

