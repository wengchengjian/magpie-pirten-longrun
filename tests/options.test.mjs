import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { runInNewContext } from "node:vm"

import {
  DEFAULT_OPTIONS,
  DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX,
  DEFAULT_QUALITY_REPAIR_PROMPTS,
  formatQualityRepairPrompt,
  normalizeOptions,
  parsePirtenModel,
} from "../src/options.mjs"

test("默认压缩为本地模式，质量补全仅使用 Pirten 模型", () => {
  assert.equal(DEFAULT_OPTIONS.compactionMode, "local")
  assert.equal(DEFAULT_OPTIONS.compactionModel, "openkodo/deepseek-v4.1-flash-1214")
  assert.equal(DEFAULT_OPTIONS.compactionEffort, "")
  assert.equal(DEFAULT_OPTIONS.maxInputTokens, 200_000)
  assert.equal(DEFAULT_OPTIONS.qualityRepairModel, "pirten-longrun/gpt-6.3-astra")
  assert.equal(DEFAULT_OPTIONS.compactionPrompt, DEFAULT_OPTIONS.compactionPrompt.trim())
  assert.equal(DEFAULT_OPTIONS.qualityRepairPrompt, DEFAULT_OPTIONS.qualityRepairPrompt.trim())
  assert.equal(DEFAULT_OPTIONS.qualityRepairPromptPrefix, DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX)
  assert.equal(DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX, "[quality-repair]")
  assert.equal(DEFAULT_OPTIONS.silentFollowupMode, "off")
  assert.equal(DEFAULT_OPTIONS.silentFollowupIdleMs, 45_000)
  assert.equal(DEFAULT_OPTIONS.silentFollowupMinAssistants, 14)
  assert.ok(DEFAULT_QUALITY_REPAIR_PROMPTS.length >= 6)
  assert.equal(new Set(DEFAULT_QUALITY_REPAIR_PROMPTS).size, DEFAULT_QUALITY_REPAIR_PROMPTS.length)
  assert.equal(DEFAULT_OPTIONS.qualityRepairPrompt, DEFAULT_QUALITY_REPAIR_PROMPTS[0])
})

test("静默补轮次选项校验与归一化", () => {
  const sub = normalizeOptions({
    silentFollowupMode: "subagent",
    silentFollowupIdleMs: 30_000,
    silentFollowupMinAssistants: 15,
  })
  assert.equal(sub.silentFollowupMode, "subagent")
  assert.equal(sub.silentFollowupIdleMs, 30_000)
  assert.equal(sub.silentFollowupMinAssistants, 15)
  assert.equal(normalizeOptions({ silentFollowupMode: "all" }).silentFollowupMode, "all")
  assert.throws(() => normalizeOptions({ silentFollowupMode: "auto" }), /silentFollowupMode/)
  assert.throws(() => normalizeOptions({ silentFollowupIdleMs: 5 }), /silentFollowupIdleMs/)
  assert.throws(() => normalizeOptions({ silentFollowupMinAssistants: 0 }), /silentFollowupMinAssistants/)
  assert.throws(() => normalizeOptions({ silentFollowupMinAssistants: 99 }), /silentFollowupMinAssistants/)
})

test("质量补全指令池与 grep 前缀归一化校验", () => {
  const custom = normalizeOptions({
    qualityRepairPrompts: [" 只读检查一 ", "只读检查二"],
    qualityRepairPromptPrefix: " [qr-tag] ",
  })
  assert.deepEqual(custom.qualityRepairPrompts, ["只读检查一", "只读检查二"])
  assert.equal(custom.qualityRepairPrompt, "只读检查一")
  assert.equal(custom.qualityRepairPromptPrefix, "[qr-tag]")
  assert.equal(normalizeOptions({ qualityRepairPromptPrefix: "" }).qualityRepairPromptPrefix, "")
  assert.equal(formatQualityRepairPrompt("只读检查一", "[quality-repair]"), "[quality-repair] 只读检查一")
  assert.equal(formatQualityRepairPrompt("[quality-repair] 已带前缀", "[quality-repair]"), "[quality-repair] 已带前缀")
  assert.equal(formatQualityRepairPrompt("无前缀", ""), "无前缀")
  assert.throws(() => normalizeOptions({ qualityRepairPrompts: [] }), /non-empty array/)
  assert.throws(() => normalizeOptions({ qualityRepairPrompts: ["  "] }), /non-empty strings/)
  assert.throws(() => normalizeOptions({ qualityRepairPromptPrefix: "a\nb" }), /single-line/)
})

test("插件选项归一化模型并保留其他运行参数", () => {
  const normalized = normalizeOptions({
    compactionMode: "model",
    compactionModel: "openkodo/deepseek-v4.1-flash-1214",
    compactionEffort: "xhigh",
    qualityRepairModel: "gpt-6.2-sol",
    qualityRepairEffort: "high",
    redactTerms: ["SECRET_TERM"],
  })
  assert.equal(normalized.compactionModel, "openkodo/deepseek-v4.1-flash-1214")
  assert.equal(normalized.qualityRepairModel, "pirten-longrun/gpt-6.2-sol")
  assert.equal(normalized.compactionMode, "model")
  assert.equal(normalized.compactionEffort, "xhigh")
  assert.equal(normalized.qualityRepairEffort, "high")
  assert.deepEqual(normalized.redactTerms, ["SECRET_TERM"])
})

test("压缩模型接受非 Pirten 的 Magpie provider/model，质量补全模型仍只允许 Pirten", () => {
  const compact = normalizeOptions({
    compactionMode: "model",
    compactionModel: "capy/deepseek/deepseek-v4.1-flash-1214-ads",
  })
  assert.equal(compact.compactionModel, "capy/deepseek/deepseek-v4.1-flash-1214-ads")
  assert.equal(normalizeOptions({ compactionModel: "group/auto-lite" }).compactionModel, "group/auto-lite")
  for (const model of ["not-a-model", "openkodo/", "/gpt-6.2-sol", "bad model/x"]) {
    assert.throws(() => normalizeOptions({ compactionModel: model }), /Magpie model/)
  }
  for (const model of ["pirten-longrun/gpt-6.2-sol", "pirten/gpt-6.3-astra", "pirten-2/gpt-6.2-sol"]) {
    assert.throws(() => normalizeOptions({ compactionModel: model }), /non-Pirten Magpie model/)
  }
  for (const model of [
    "openkodo/deepseek-v4.1-flash-1214",
    "capy/zai/glm-5.3-flash-ads",
    "pirten-longrun/unknown-model",
    "",
  ]) {
    assert.throws(() => parsePirtenModel(model), /Pirten/)
  }
  assert.throws(() => normalizeOptions({ qualityRepairModel: "capy/deepseek-v4.1-flash-1214-ads" }), /Pirten/)
  assert.throws(() => normalizeOptions({ compactionEffort: "very high" }), /compactionEffort/)
  assert.throws(() => normalizeOptions({
    qualityRepairModel: "pirten-longrun/gpt-6.2-sol",
    qualityRepairEffort: "persistent",
  }), /qualityRepairEffort/)
  assert.throws(() => normalizeOptions({ compactionMode: "remote" }), /compactionMode/)
  assert.throws(() => normalizeOptions({ redactSecrets: "false" }), /redactSecrets/)
  assert.equal(normalizeOptions({ redactSecrets: false }).redactSecrets, false)
  assert.equal(normalizeOptions().strictAccountBinding, true)
  assert.deepEqual(normalizeOptions().accountProfiles, {})
  assert.throws(() => normalizeOptions({ strictAccountBinding: "true" }), /strictAccountBinding/)
  assert.deepEqual(
    normalizeOptions({
      accountProfiles: {
        "API key …182B": "browser:Chrome/Profile 3",
        "d124": "Chrome/Default",
      },
    }).accountProfiles,
    { "182b": "Chrome/Profile 3", d124: "Chrome/Default" },
  )
  assert.throws(() => normalizeOptions({ accountProfiles: { "sk-realkey1234": "Chrome/Default" } }), /never a full sk-/)
  assert.throws(() => normalizeOptions({ accountProfiles: { "182b": "Chrome/Profile 3", "3552": "chrome/profile 3" } }), /1-to-1/)
})

test("package.json 的 magpie.options 与代码默认值一致", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.deepEqual(pkg.magpie.options, DEFAULT_OPTIONS)
})

test("LongRun 供应商面板随插件打包，选项默认值和可选模型符合运行时约束", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const panel = pkg.magpie.panels?.find(({ slot }) => slot === "provider")
  assert.ok(panel, "缺少供应商设置面板")
  assert.ok(pkg.files.includes(panel.file.split("/")[0]))
  const html = await readFile(new URL(`../${panel.file}`, import.meta.url), "utf8")
  assert.ok(html.includes('src="_magpie/bridge.js"'))
  for (const key of ["compactionMode", "compactionModel", "silentFollowupMode", "qualityRepairModel", "qualityRepairEffort"]) {
    const list = html.split(`<select name="${key}">`)[1]?.split("</select>")[0]
    assert.ok(list, key)
    const values = [...list.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1])
    assert.equal(values[0], DEFAULT_OPTIONS[key])
    if (key === "compactionModel") {
      assert.ok(values.length > 1)
      assert.ok(list.includes('<option value="">'))
    }
    for (const value of values) normalizeOptions({ [key]: value })
  }
})

async function mountSettings(options) {
  const source = await readFile(new URL("../panel/settings.js", import.meta.url), "utf8")
  const fields = []
  for (const name of ["compactionMode", "compactionModel", "customModel", "silentFollowupMode",
    "silentFollowupIdleMs", "silentFollowupMinAssistants", "qualityRepairModel", "qualityRepairEffort",
    "strictAccountBinding", "accountProfiles"]) {
    const value = name === "silentFollowupIdleMs"
      ? 45
      : name === "strictAccountBinding"
        ? "true"
        : name === "accountProfiles"
          ? ""
          : DEFAULT_OPTIONS[name] ?? ""
    fields[name] = { name, value: String(value), valueAsNumber: Number(value), reportValidity: () => true }
    fields.push(fields[name])
  }
  fields.qualityRepairEffort.querySelector = () => ({})
  const panel = Object.assign(new EventTarget(), { elements: fields })
  const button = new EventTarget()
  const output = {}
  const status = {}
  const document = { querySelector: selector => ({ fieldset: panel, button, output, "#compressionStatus": status })[selector] }
  const waits = []
  const setTimeout = (resume, delay) => { waits.push(delay); return setImmediate(resume) }
  await runInNewContext(source, {
    document, magpie: { ready: Promise.resolve(), options }, setTimeout, clearTimeout: clearImmediate, Date: { now: () => 100 },
  })
  function change(name, value) {
    fields[name].value = value
    const event = new Event("change")
    Object.defineProperty(event, "target", { value: fields[name] })
    panel.dispatchEvent(event)
  }
  return { fields, button, panel, output, status, waits, change }
}

test("压缩下拉框自动保存，重开仍选中 OpenCode Go，保留其他选项和待保存的守卫编辑", async () => {
  let stored = { maxInputTokens: 200000, silentFollowupMode: "subagent" }
  const writes = []
  const options = {
    get: async () => ({ ...stored }),
    set: async next => { stored = { ...next }; writes.push(stored) },
  }
  const editor = await mountSettings(options)
  editor.change("silentFollowupMode", "off")
  editor.change("compactionMode", "model")
  editor.change("compactionModel", "opencode-go/deepseek-v4.1-flash")
  await new Promise(setImmediate)
  assert.deepEqual(writes, [{
    maxInputTokens: 200000, silentFollowupMode: "subagent",
    compactionMode: "model", compactionModel: "opencode-go/deepseek-v4.1-flash",
  }])
  assert.match(editor.status.textContent, /已保存/)
  assert.equal(editor.fields.silentFollowupMode.value, "off")
  assert.equal(editor.button.disabled, false)
  const reopened = await mountSettings(options)
  assert.equal(reopened.fields.compactionMode.value, "model")
  assert.equal(reopened.fields.compactionModel.value, "opencode-go/deepseek-v4.1-flash")
  reopened.change("compactionMode", "local")
  await new Promise(setImmediate)
  assert.equal(stored.compactionMode, "local")
  assert.equal(stored.compactionModel, "opencode-go/deepseek-v4.1-flash")
})

test("面板重开后命中 Magpie 限频，会重新合并配置并重试一次", async () => {
  let stored = { compactionMode: "model" }
  let attempts = 0
  const editor = await mountSettings({
    get: async () => ({ ...stored }),
    set: async next => {
      attempts++
      if (attempts === 1) {
        stored.maxInputTokens = 150000
        throw new Error("a page sets its options once a second at most")
      }
      stored = { ...next }
    },
  })
  editor.change("compactionModel", "opencode-go/deepseek-v4.1-flash")
  await new Promise(setImmediate)
  await new Promise(setImmediate)
  assert.equal(attempts, 2)
  assert.deepEqual(editor.waits, [1000])
  assert.deepEqual(stored, {
    compactionMode: "model", compactionModel: "opencode-go/deepseek-v4.1-flash", maxInputTokens: 150000,
  })
  assert.match(editor.status.textContent, /已保存/)
})

test("手动保存压缩方式和默认模型，并检查 Magpie 回读结果", async () => {
  let stored = { silentFollowupMode: "subagent" }
  const options = { get: async () => ({ ...stored }), set: async next => next }
  const { fields, panel, button, output, waits } = await mountSettings(options)
  fields.compactionMode.value = "model"
  panel.dispatchEvent(new Event("change"))
  assert.equal(button.disabled, false)
  assert.equal(fields.compactionModel.disabled, false)
  button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.match(output.textContent, /保存失败/)
  assert.equal(button.disabled, false)
  stored.maxInputTokens = 123456
  options.set = async next => { stored = { ...next }; return stored }
  button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.deepEqual(stored, {
    silentFollowupMode: "subagent", maxInputTokens: 123456,
    compactionMode: "model", compactionModel: DEFAULT_OPTIONS.compactionModel,
  })
  assert.equal(button.disabled, true)
  assert.match(output.textContent, /已保存/)
  assert.deepEqual(waits, [1000])
})
