import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as entry from "../index.mjs"
import { MagpiePirtenLongRunPlugin, _internal } from "../index.mjs"

test("入口只导出一个函数", () => {
  const functions = Object.entries(entry).filter(([, value]) => typeof value === "function").map(([name]) => name)
  assert.deepEqual(functions, ["MagpiePirtenLongRunPlugin"])
  assert.equal(typeof _internal, "object")
})

test("config 声明 Responses 和 Gemini 原生模型，按密钥分组提供目录", async () => {
  const plugin = await MagpiePirtenLongRunPlugin({})
  const cfg = { provider: { existing: { name: "keep" } } }
  await plugin.config(cfg)
  assert.deepEqual(cfg.provider.existing, { name: "keep" })
  const provider = cfg.provider[_internal.PROVIDER]
  assert.equal(provider.name, "Magpie Pirten 长程 LongRun")
  assert.equal(provider.npm, "@ai-sdk/openai")
  assert.equal(provider.api, "https://free.pirten.com/v1")
  assert.equal(provider.passthrough, true)
  const { "gemini-4-neon-high": neon, ...gpt } = provider.models
  assert.deepEqual(Object.keys(gpt), ["gpt-6.3-astra", "gpt-6.2-sol"])
  for (const model of Object.values(gpt)) {
    assert.equal(model.api.npm, "@ai-sdk/openai")
    assert.equal(model.provider.npm, "@ai-sdk/openai")
    assert.equal(model.limit.context, 400_000)
    assert.equal(model.limit.input, 400_000)
    assert.equal(model.limit.output, 128_000)
    assert.equal(model.reasoning, true)
    assert.equal(model.tool_call, true)
    assert.equal(model.multiAgentVersion, "v1")
    assert.deepEqual(model.modalities, { input: ["text"], output: ["text"] })
    assert.deepEqual(model.capabilities.input, { text: true, image: false, audio: false, video: false, pdf: false })
  }
  assert.ok(neon, "OpenCode 应可选择 Gemini 4 Neon High")
  assert.deepEqual(neon.api, { id: "gemini-4-neon-high", npm: "@ai-sdk/google", url: "https://free.pirten.com/v1beta" })
  assert.deepEqual(neon.provider, { npm: "@ai-sdk/google", api: neon.api.url })
  assert.deepEqual(neon.limit, { context: 1_000_000, input: 1_000_000, output: 65_536 })
  assert.equal(neon.capabilities.reasoning, true)
  assert.equal(neon.capabilities.toolcall, true)
  assert.equal(neon.capabilities.input.image, false)
  const method = plugin.auth.methods.find(method => method.label.includes("Neon"))
  const login = await method.authorize()
  assert.equal(login.type, "success")
  const auth = { type: "api", key: "test-neon", metadata: login.metadata }
  assert.deepEqual(await plugin.provider.models({}, { auth, local: true }), { "gemini-4-neon-high": neon })
  assert.deepEqual(await plugin.provider.models({}, { auth: { type: "api", key: "test-gpt" } }), gpt)
  assert.equal((await plugin.auth.loader(async () => auth)).baseURL, neon.api.url)
})

test("配置的 GPT 与 Gemini 窗口同时用于静态和按账号模型目录", async () => {
  const plugin = await MagpiePirtenLongRunPlugin({}, { gptContextTokens: 512_000, geminiContextTokens: 900_000 })
  const cfg = {}
  await plugin.config(cfg)
  const { models } = cfg.provider[_internal.PROVIDER]
  const { metadata } = await plugin.auth.methods[1].authorize()
  for (const auth of [{ type: "api", key: "gpt" }, { type: "api", key: "neon", metadata }]) {
    const listed = await plugin.provider.models({}, { auth, local: true })
    for (const model of Object.values(listed)) {
      const expected = auth.metadata ? 900_000 : 512_000
      assert.equal(model.limit.context, expected)
      assert.equal(model.limit.input, expected)
      assert.deepEqual(model.limit, models[model.id].limit)
    }
  }
  models["gpt-6.2-sol"].name = "自定义名称"
  models.extra = { name: "其他模型" }
  const reloaded = await MagpiePirtenLongRunPlugin({}, { gptContextTokens: 96_000 })
  await reloaded.config(cfg)
  const refreshed = cfg.provider[_internal.PROVIDER].models
  assert.deepEqual(refreshed["gpt-6.2-sol"].limit, { context: 96_000, input: 96_000, output: 96_000 })
  assert.equal(refreshed["gpt-6.2-sol"].name, "自定义名称")
  assert.equal(refreshed["gemini-4-neon-high"].limit.context, 1_000_000)
  assert.deepEqual(refreshed.extra, models.extra)
})

test("登录只有 API key，loader 按账号返回 Responses 基址与 fetch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-mount-"))
  try {
    const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    assert.equal(plugin.auth.provider, _internal.PROVIDER)
    assert.equal(plugin.auth.icon, _internal.ICON)
    assert.ok(Number.isInteger(plugin.auth.maxConcurrency) && plugin.auth.maxConcurrency >= 1)
    assert.deepEqual(plugin.auth.methods.map((method) => method.type), ["api", "api"])
    assert.equal(plugin.auth.methods[0].authorize, undefined)
    assert.equal(plugin.auth.methods[0].label, "Pirten API 密钥")
    assert.equal(plugin.auth.methods[0].placeholder, "粘贴 sk-…")
    assert.equal(plugin.provider.id, _internal.PROVIDER)
    assert.equal(plugin.provider.localModels, true)
    const listed = await plugin.provider.models({}, { auth: { type: "api", key: "sk-key" } })
    assert.deepEqual(Object.keys(listed), ["gpt-6.3-astra", "gpt-6.2-sol"])
    for (const model of Object.values(listed)) {
      assert.equal(model.limit.context, 400_000)
      assert.equal(model.limit.input, 400_000)
      assert.equal(model.multiAgentVersion, "v1")
    }

    assert.deepEqual(await plugin.auth.loader(async () => null), {})
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-key" }))
    assert.equal(loader.baseURL, _internal.BASE)
    assert.equal(loader.apiKey, "sk-key")
    assert.equal(typeof loader.fetch, "function")
    assert.equal(await readFile(join(dir, "sessions.json"), "utf8").catch(() => ""), "")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("插件构造时拒绝无效压缩模型和非 Pirten 的补全模型", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-options-"))
  try {
    const plugin = await MagpiePirtenLongRunPlugin({}, {
      stateDir: dir,
      compactionMode: "model",
      compactionModel: "openkodo/deepseek-v4.1-flash-1214",
    })
    assert.equal(plugin.auth.provider, _internal.PROVIDER)
    await assert.rejects(
      () => MagpiePirtenLongRunPlugin({}, { stateDir: dir, compactionModel: "not-a-model" }),
      /Magpie model/,
    )
    await assert.rejects(
      () => MagpiePirtenLongRunPlugin({}, { stateDir: dir, compactionModel: "pirten-longrun/gpt-6.2-sol" }),
      /non-Pirten Magpie model/,
    )
    await assert.rejects(
      () => MagpiePirtenLongRunPlugin({}, { stateDir: dir, qualityRepairModel: "capy/deepseek-v4.1-flash-1214-ads" }),
      /Pirten/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
