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

test("config 声明 Responses provider、Magpie 前缀名称和静态模型", async () => {
  const plugin = await MagpiePirtenLongRunPlugin({})
  const cfg = { provider: { existing: { name: "keep" } } }
  await plugin.config(cfg)
  assert.deepEqual(cfg.provider.existing, { name: "keep" })
  const provider = cfg.provider[_internal.PROVIDER]
  assert.equal(provider.name, "Magpie Pirten 长程 LongRun")
  assert.equal(provider.npm, "@ai-sdk/openai")
  assert.equal(provider.api, "https://free.pirten.com/v1")
  assert.equal(provider.passthrough, true)
  assert.deepEqual(Object.keys(provider.models), ["gpt-6.3-astra", "gpt-6.2-sol"])
  for (const model of Object.values(provider.models)) {
    assert.equal(model.api.npm, "@ai-sdk/openai")
    assert.equal(model.provider.npm, "@ai-sdk/openai")
    assert.equal(model.limit.context, 256_000)
    assert.equal(model.limit.input, 256_000)
    assert.equal(model.limit.output, 128_000)
    assert.equal(model.reasoning, true)
    assert.equal(model.tool_call, true)
    assert.equal(model.multiAgentVersion, "v1")
    assert.deepEqual(model.modalities, { input: ["text"], output: ["text"] })
    assert.deepEqual(model.capabilities.input, { text: true, image: false, audio: false, video: false, pdf: false })
  }
})

test("登录只有 API key，loader 按账号返回 Responses 基址与 fetch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-mount-"))
  try {
    const plugin = await MagpiePirtenLongRunPlugin({}, { stateDir: dir })
    assert.equal(plugin.auth.provider, _internal.PROVIDER)
    assert.equal(plugin.auth.icon, _internal.ICON)
    assert.ok(Number.isInteger(plugin.auth.maxConcurrency) && plugin.auth.maxConcurrency >= 1)
    assert.deepEqual(plugin.auth.methods.map((method) => method.type), ["api"])
    assert.equal(plugin.auth.methods[0].authorize, undefined)
    assert.equal(plugin.auth.methods[0].label, "Pirten API 密钥")
    assert.equal(plugin.auth.methods[0].placeholder, "粘贴 sk-…")
    assert.equal(plugin.provider.id, _internal.PROVIDER)
    assert.equal(plugin.provider.localModels, true)
    const listed = await plugin.provider.models({}, {})
    assert.deepEqual(Object.keys(listed), ["gpt-6.3-astra", "gpt-6.2-sol"])
    for (const model of Object.values(listed)) {
      assert.equal(model.limit.context, 256_000)
      assert.equal(model.limit.input, 256_000)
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
