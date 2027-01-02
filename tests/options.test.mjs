import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { runInNewContext } from "node:vm"

import {
  DEFAULT_OPTIONS,
  DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX,
  DEFAULT_QUALITY_REPAIR_PROMPTS,
  formatQualityRepairPrompt,
  isAccountKeyPaused,
  matchPausedKey,
  normalizeOptions,
  parsePirtenModel,
} from "../src/options.mjs"

test("默认压缩为本地模式，质量补全仅使用 Pirten 模型", () => {
  assert.equal(DEFAULT_OPTIONS.compactionMode, "local")
  assert.equal(DEFAULT_OPTIONS.compactionModel, "openkodo/deepseek-v4.1-flash-1214")
  assert.equal(DEFAULT_OPTIONS.compactionEffort, "")
  assert.equal(DEFAULT_OPTIONS.maxInputTokens, 212_500)
  assert.equal(DEFAULT_OPTIONS.qualityRepairModel, "pirten-longrun/gpt-6.3-astra")
  assert.equal(DEFAULT_OPTIONS.compactionPrompt, DEFAULT_OPTIONS.compactionPrompt.trim())
  assert.equal(DEFAULT_OPTIONS.qualityRepairPrompt, DEFAULT_OPTIONS.qualityRepairPrompt.trim())
  assert.equal(DEFAULT_OPTIONS.qualityRepairPromptPrefix, DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX)
  assert.equal(DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX, "")
  assert.equal(DEFAULT_OPTIONS.contentGuardMode, "redact")
  assert.deepEqual(DEFAULT_OPTIONS.contentGuardTerms, [])
  assert.deepEqual(DEFAULT_OPTIONS.contentGuardPatterns, [])
  assert.equal(DEFAULT_OPTIONS.redactSecrets, true)
  assert.deepEqual(DEFAULT_OPTIONS.redactTerms, [])
  assert.deepEqual(DEFAULT_OPTIONS.redactPatterns, [])
  assert.ok(DEFAULT_QUALITY_REPAIR_PROMPTS.length >= 6)
  assert.equal(new Set(DEFAULT_QUALITY_REPAIR_PROMPTS).size, DEFAULT_QUALITY_REPAIR_PROMPTS.length)
  assert.equal(DEFAULT_OPTIONS.qualityRepairPrompt, DEFAULT_QUALITY_REPAIR_PROMPTS[0])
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
  assert.equal(formatQualityRepairPrompt("只读检查一"), "只读检查一")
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
    "pirten-longrun/gemini-4-neon-high",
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
  assert.throws(() => normalizeOptions({ redactTerms: "secret" }), /redactTerms/)
  assert.throws(() => normalizeOptions({ redactPatterns: "token" }), /redactPatterns/)
  assert.throws(() => normalizeOptions({ redactPatterns: [{ flags: "g" }] }), /redactPatterns/)
  const redaction = normalizeOptions({
    redactSecrets: false,
    redactTerms: ["internal"],
    redactPatterns: [{ label: "ROUTE", pattern: "ops-key=\\S+", flags: "gi", replacement: "[CUSTOM]" }],
  })
  assert.equal(redaction.redactSecrets, false)
  assert.deepEqual(redaction.redactTerms, ["internal"])
  assert.deepEqual(redaction.redactPatterns, [
    { label: "ROUTE", pattern: "ops-key=\\S+", flags: "gi", replacement: "[CUSTOM]" },
  ])
  assert.equal(normalizeOptions({ contentGuardMode: "block" }).contentGuardMode, "block")
  assert.deepEqual(normalizeOptions({
    contentGuardMode: "redact",
    contentGuardTerms: ["acme.internal"],
    contentGuardPatterns: ["INTERNAL-[0-9]+"],
  }).contentGuardTerms, ["acme.internal"])
  assert.throws(() => normalizeOptions({ contentGuardMode: "allow" }), /contentGuardMode/)
  assert.throws(() => normalizeOptions({ contentGuardTerms: "acme.internal" }), /contentGuardTerms/)
  assert.throws(() => normalizeOptions({ contentGuardPatterns: "INTERNAL" }), /contentGuardPatterns/)
  assert.equal(normalizeOptions().strictAccountBinding, true)
  assert.equal(normalizeOptions().allowSubagents, false)
  assert.equal(normalizeOptions({ allowSubagents: true }).allowSubagents, true)
  assert.equal(normalizeOptions().subagentModel, "auto/deepseek-v4.1-flash")
  assert.equal(normalizeOptions({ subagentModel: " group/workers " }).subagentModel, "group/workers")
  for (const subagentModel of ["", "deepseek", "pirten/a", "PIRTEN-2/b", "pirten-longrun/c", "auto/gpt-6.3-astra", "group/auto-gpt-6-2-sol",
    "pirten-3-plugin/a", "pirten-longrun-plugin/a", "magpie/pirten-3/a", "anthropic/pirten-2/a", "auto/gpt-6.3-astra:high[1m]", "group/auto-gpt-6-2-sol:low"]) {
    assert.throws(() => normalizeOptions({ subagentModel }), /subagentModel/)
  }
  assert.throws(() => normalizeOptions({ subagentEffort: "invalid" }), /subagentEffort/)
  assert.equal(normalizeOptions().allowLegacyHandoffRecovery, false)
  assert.deepEqual(normalizeOptions().accountProfiles, {})
  assert.deepEqual(normalizeOptions().pausedKeys, [])
  assert.throws(() => normalizeOptions({ allowSubagents: "false" }), /allowSubagents/)
  assert.throws(() => normalizeOptions({ strictAccountBinding: "true" }), /strictAccountBinding/)
  assert.throws(() => normalizeOptions({ allowLegacyHandoffRecovery: "true" }), /allowLegacyHandoffRecovery/)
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
  assert.deepEqual(
    normalizeOptions({ pausedKeys: ["API key …182B", "…3552", "182b"] }).pausedKeys,
    ["182b", "3552"],
  )
  assert.throws(() => normalizeOptions({ pausedKeys: "182b" }), /pausedKeys must be an array/)
  assert.throws(() => normalizeOptions({ pausedKeys: [182] }), /pausedKeys\[0\] must be a string/)
  assert.throws(() => normalizeOptions({ pausedKeys: ["sk-realkey1234"] }), /never a full sk-/)
  assert.throws(() => normalizeOptions({ pausedKeys: ["12"] }), /4-64/)
  assert.equal(matchPausedKey("sk-pirten-test-182B", "abcdef1234567890", ["182b"]), "182b")
  assert.equal(matchPausedKey("sk-pirten-test-9999", "abcdef1234567890", ["abcdef123456"]), "abcdef123456")
  assert.equal(matchPausedKey("sk-pirten-test-9999", "fedcba0987654321", ["182b"]), null)
  assert.equal(isAccountKeyPaused("…182B", ["182b"]), "182b")
  assert.equal(isAccountKeyPaused("3552", ["182b"]), null)
})

test("窗口、会话上限和交接阈值为整数，提前交接必须早于上限", () => {
  const defaults = normalizeOptions()
  assert.deepEqual([defaults.gptContextTokens, defaults.maxTurns, defaults.maxRequests,
    defaults.triggerTurns, defaults.handoffAfterRequests], [250000, 100, 100, 85, 85])
  assert.deepEqual([defaults.geminiContextTokens, defaults.geminiMaxTurns, defaults.geminiMaxRequests,
    defaults.geminiTriggerTurns, defaults.geminiHandoffAfterRequests, defaults.geminiMaxInputTokens],
    [1000000, 140, 140, 130, 130, 850000])
  for (const options of [
    { gptContextTokens: 0 }, { geminiContextTokens: 1.5 }, { maxInputTokens: 250_001, gptContextTokens: 250_000 },
    { maxTurns: 2 }, { maxRequests: "100" }, { triggerTurns: 100, maxTurns: 100 },
    { handoffAfterRequests: 100, maxRequests: 100 }, { triggerTurns: 120.5 },
    { geminiMaxTurns: 2 }, { geminiMaxRequests: 1 }, { geminiTriggerTurns: 140, geminiMaxTurns: 140 },
    { geminiHandoffAfterRequests: 140, geminiMaxRequests: 140 },
    { geminiMaxInputTokens: 1000001, geminiContextTokens: 1000000 },
  ]) assert.throws(() => normalizeOptions(options), new RegExp(Object.keys(options)[0]))
  const small = normalizeOptions({ gptContextTokens: 128_000, maxTurns: 60, maxRequests: 70,
    geminiContextTokens: 500_000, geminiMaxTurns: 90, geminiMaxRequests: 110 })
  assert.equal(small.maxInputTokens, 128_000)
  assert.equal(small.triggerTurns, 59)
  assert.equal(small.handoffAfterRequests, 69)
  assert.equal(small.geminiMaxInputTokens, 500_000)
  assert.equal(small.geminiTriggerTurns, 89)
  assert.equal(small.geminiHandoffAfterRequests, 109)
})

test("package.json 的 magpie.options 与代码默认值一致", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.deepEqual(pkg.magpie.options, DEFAULT_OPTIONS)
})

test("LongRun 供应商面板随插件打包，选项默认值和可选模型符合运行时约束", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const panel = pkg.magpie.panels?.find(({ slot }) => slot === "provider")
  assert.ok(panel, "缺少供应商设置面板")
  assert.ok(pkg.files.some((entry) => entry === panel.file || entry === "panel"))
  const html = await readFile(new URL(`../${panel.file}`, import.meta.url), "utf8")
  assert.ok(html.includes('src="_magpie/bridge.js"'))
  assert.ok(html.includes('name="allowSubagents"'))
  assert.ok(html.includes('name="subagentModel"'))
  assert.ok(html.includes('name="subagentEffort"'))
  assert.ok(html.includes('name="strictAccountBinding"'))
  assert.ok(!html.includes("accountProfiles"))
  assert.ok(!html.includes("Chrome/Profile"))
  assert.ok(html.includes('id="cacheHitRate"'))
  assert.ok(!html.includes("silentFollowup"))
  for (const key of ["compactionMode", "compactionModel", "qualityRepairModel", "qualityRepairEffort"]) {
    const list = html.split(`<select name="${key}">`)[1]?.split("</select>")[0]
    assert.ok(list, key)
    const values = [...list.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1])
    assert.equal(values[0], DEFAULT_OPTIONS[key])
    if (key === "compactionModel") {
      assert.ok(values.length > 1)
      assert.ok(list.includes('<option value="">'))
      assert.ok(values.includes("routing-group"))
      assert.ok(html.includes('name="routingModel"'))
      assert.ok(html.includes('name="routingChoice"'))
      assert.match(html, /组内包含 Pirten provider/)
    }
    for (const value of values) {
      if (key === "compactionModel" && value === "routing-group") continue
      normalizeOptions({ [key]: value })
    }
  }
})

async function mountSettings(options, catalog, { withKeyToggles = false } = {}) {
  const source = await readFile(new URL("../panel/settings.js", import.meta.url), "utf8")
  const html = await readFile(new URL("../panel/index.html", import.meta.url), "utf8")
  const fields = []
  for (const [, name, value] of html.matchAll(/<input type="number" name="(\w+)" value="(\d+)"/g)) {
    assert.equal(Number(value), DEFAULT_OPTIONS[name])
    fields[name] = { name, value, type: "number", reportValidity: () => true, focus() {} }
    fields.push(fields[name])
  }
  for (const name of ["compactionMode", "compactionModel", "customModel", "routingModel", "routingChoice",
    "allowSubagents", "subagentModel", "subagentEffort", "qualityRepairModel", "qualityRepairEffort", "strictAccountBinding", "pausedKeys"]) {
    const value = name === "pausedKeys" ? "" : DEFAULT_OPTIONS[name] ?? ""
    fields[name] = Object.assign(new EventTarget(), {
      name, value: String(value), reportValidity: () => true, focus() {},
    })
    fields.push(fields[name])
  }
  fields.qualityRepairModel.selectedOptions = [{ text: "LongRun / GPT-6.3 Astra" }]
  fields.qualityRepairEffort.querySelector = () => ({})
  fields.routingChoice.replaceChildren = (...items) => { fields.routingChoice.options = items }
  fields.routingChoice.add = option => fields.routingChoice.options.push(option)
  class Option {
    constructor(text, value) { this.text = text; this.value = value }
  }
  const panel = Object.assign(new EventTarget(), { elements: fields })
  const button = new EventTarget()
  const refreshButton = Object.assign(new EventTarget(), { disabled: false })
  const output = {}
  const status = {}
  const repairSummary = {}
  const bindingSummary = {}
  const bindingSettings = { open: false }
  const pauseSummary = {}
  const pauseSettings = { open: false }
  const pausedKeyChoices = {
    hidden: true,
    children: [],
    replaceChildren(...items) { this.children = items },
  }
  const catalogStatus = {}
  const elements = { fieldset: panel, button, "footer button": button, output, "#compressionStatus": status,
    "#repairSummary": repairSummary, "#bindingSummary": bindingSummary, "#bindingSettings": bindingSettings,
    "#pauseSummary": pauseSummary, "#pauseSettings": pauseSettings, "#pausedKeyChoices": pausedKeyChoices,
    "#routingSettings": { hidden: true }, "#routingChoices": { hidden: true },
    "#routingCatalogStatus": catalogStatus, "#routingRefresh": refreshButton }
  const document = { querySelector: selector => elements[selector] }
  const scripts = []
  if (catalog || withKeyToggles) {
    document.createElement = (tag) => ({
      tag,
      dataset: {},
      children: [],
      append(...nodes) { this.children.push(...nodes) },
      remove() {},
    })
    document.head = { append: script => scripts.push(script) }
  }
  const waits = []
  const setTimeout = (resume, delay) => { waits.push(delay); return setImmediate(resume) }
  await runInNewContext(source, {
    document, Option, magpie: { ready: Promise.resolve(), options }, setTimeout, clearTimeout: clearImmediate, Date: { now: () => 100 },
    __LONGRUN_ROUTING_GROUPS__: catalog,
  })
  function edit(name, value, eventType) {
    fields[name].value = value
    const event = new Event(eventType)
    Object.defineProperty(event, "target", { value: fields[name] })
    panel.dispatchEvent(event)
  }
  function paste(text) {
    const event = new Event("paste", { cancelable: true })
    event.clipboardData = { getData: () => text }
    return fields.routingModel.dispatchEvent(event)
  }
  return { fields, button, refreshButton, panel, output, status, catalogStatus, waits, paste,
    repairSummary, bindingSummary, bindingSettings, pauseSummary, pauseSettings, pausedKeyChoices, scripts,
    routingChoices: elements["#routingChoices"],
    change: (name, value) => edit(name, value, "change"),
    input: (name, value) => edit(name, value, "input"),
    blur: name => fields[name].dispatchEvent(new Event("blur")),
  }
}

test("面板校验窗口和交接阈值，保存数字后重开回显且保留其他选项", async () => {
  let stored = { strictAccountBinding: false }
  const options = {
    get: async () => ({ ...stored }),
    set: async next => { normalizeOptions(next); stored = { ...next } },
  }
  const editor = await mountSettings(options)
  const limits = { gptContextTokens: 500000, geminiContextTokens: 800000, maxInputTokens: 380000,
    maxTurns: 160, maxRequests: 180, triggerTurns: 125, handoffAfterRequests: 145,
    geminiMaxInputTokens: 700000, geminiMaxTurns: 105, geminiMaxRequests: 110,
    geminiTriggerTurns: 88, geminiHandoffAfterRequests: 94 }
  for (const [key, value] of Object.entries(limits)) editor.input(key, String(value))
  for (const [key, value] of [["maxInputTokens", "500001"], ["triggerTurns", "160"], ["handoffAfterRequests", "180"],
    ["geminiMaxInputTokens", "800001"], ["geminiTriggerTurns", "105"], ["geminiHandoffAfterRequests", "110"]]) {
    editor.input(key, value)
    editor.button.dispatchEvent(new Event("click"))
    await new Promise(setImmediate)
    assert.match(editor.output.textContent, /上限|窗口/)
    assert.deepEqual(stored, { strictAccountBinding: false })
    editor.input(key, String(limits[key]))
  }
  editor.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.deepEqual(stored, { ...limits, strictAccountBinding: false })
  const reopened = await mountSettings(options)
  for (const [key, value] of Object.entries(limits)) assert.equal(reopened.fields[key].value, String(value))
  stored = { gptContextTokens: 96000, maxTurns: 60, maxRequests: 70 }
  const small = await mountSettings(options)
  assert.equal(small.fields.maxInputTokens.value, "96000")
  assert.equal(small.fields.triggerTurns.value, "59")
  assert.equal(small.fields.handoffAfterRequests.value, "69")
  assert.equal(small.button.disabled, true)
  small.input("maxInputTokens", "80000")
  stored.gptContextTokens = 64000
  small.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.match(small.output.textContent, /输入预算不能超过 GPT 窗口/)
  assert.equal(stored.maxInputTokens, undefined)

  stored = { maxInputTokens: 320000, triggerTurns: 120, handoffAfterRequests: 115 }
  const partial = await mountSettings(options)
  const effective = normalizeOptions(stored)
  for (const key of Object.keys(stored)) {
    assert.equal(effective[key], DEFAULT_OPTIONS[key])
    assert.equal(partial.fields[key].value, String(effective[key]))
  }
  partial.input("maxInputTokens", "320000")
  partial.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.match(partial.output.textContent, /输入预算不能超过 GPT 窗口/)
  partial.input("maxInputTokens", "220000")
  partial.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.equal(stored.maxInputTokens, 220000)
})

test("开启仅外部子代理后校验、保存并回读目标模型与推理强度", async () => {
  let stored = { strictAccountBinding: false }
  const options = {
    get: async () => ({ ...stored }),
    set: async values => { normalizeOptions(values); stored = { ...values } },
  }
  const editor = await mountSettings(options)
  assert.equal(editor.fields.subagentModel.disabled, true)
  editor.change("allowSubagents", "true")
  assert.equal(editor.fields.subagentModel.disabled, false)
  for (const model of ["pirten-longrun/gpt-6.3-astra", "pirten-3-plugin/a", "anthropic/pirten-2/a", "auto/gpt-6.3-astra:high[1m]"]) {
    editor.input("subagentModel", model)
    editor.button.dispatchEvent(new Event("click"))
    await new Promise(setImmediate)
    assert.match(editor.output.textContent, /非 Pirten/)
    assert.equal(stored.allowSubagents, undefined)
  }
  editor.input("subagentModel", " group/workers ")
  editor.change("subagentEffort", "high")
  editor.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.deepEqual(stored, { strictAccountBinding: false, allowSubagents: true, subagentModel: "group/workers", subagentEffort: "high" })
  const reopened = await mountSettings(options)
  assert.equal(reopened.fields.subagentModel.value, "group/workers")
  assert.equal(reopened.fields.subagentEffort.value, "high")
  reopened.change("allowSubagents", "false")
  assert.equal(reopened.fields.subagentEffort.disabled, true)
})

test("多账号设置只暴露会话锁定语义，不显示 Profile 映射", async () => {
  const editor = await mountSettings({ get: async () => ({ strictAccountBinding: false }) })
  assert.match(editor.repairSummary.textContent, /GPT-6.3 Astra.*low/)
  assert.match(editor.bindingSummary.textContent, /允许切换/)
  assert.equal(editor.fields.accountProfiles, undefined)
  editor.change("qualityRepairEffort", "persistent")
  assert.match(editor.repairSummary.textContent, /persistent/)
  editor.fields.qualityRepairModel.selectedOptions = [{ text: "LongRun / GPT-6.2 Sol" }]
  editor.change("qualityRepairModel", "pirten-longrun/gpt-6.2-sol")
  assert.match(editor.repairSummary.textContent, /GPT-6.2 Sol.*low/)
  editor.change("strictAccountBinding", "true")
  assert.match(editor.bindingSummary.textContent, /固定账号/)
})

test("路由组列表只提取完整引用，选定后才自动保存，重开和切换本地压缩保留该组", async () => {
  let stored = { maxInputTokens: 150000 }
  const options = {
    get: async () => ({ ...stored }),
    set: async next => { normalizeOptions(next); stored = { ...next } },
  }
  const editor = await mountSettings(options)
  editor.change("compactionMode", "model")
  editor.change("compactionModel", "routing-group")
  assert.equal(editor.fields.routingModel.disabled, false)
  assert.equal(editor.fields.customModel.disabled, true)
  const listing = [
    "  摘要  \x1b[32mgroup/Summary\x1b[0m  usage · stays session  openkodo/flash · group/child",
    "  This note mentions group/unrelated",
    "  Found GPT  auto/gpt-6-astra  free  provider/a → provider/b",
    "- group/list",
    "  auto/vendor/flash  Flash",
    "  openkodo/flash",
    "  group/Summary",
  ].join("\r\n")
  assert.equal(editor.paste(listing), false)
  assert.equal(editor.routingChoices.hidden, false)
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value),
    ["", "group/Summary", "auto/gpt-6-astra", "group/list", "auto/vendor/flash"])
  await new Promise(setImmediate)
  assert.deepEqual(stored, { maxInputTokens: 150000 })
  editor.change("routingChoice", "auto/vendor/flash")
  await new Promise(setImmediate)
  assert.deepEqual(stored, { compactionMode: "model", compactionModel: "auto/vendor/flash", maxInputTokens: 150000 })
  editor.change("qualityRepairEffort", "high")
  editor.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.equal(editor.routingChoices.hidden, true)
  assert.equal(editor.fields.routingChoice.value, "")
  assert.deepEqual(editor.fields.routingChoice.options, [])
  const reopened = await mountSettings(options)
  assert.equal(reopened.fields.compactionModel.value, "routing-group")
  assert.equal(reopened.fields.routingModel.value, "auto/vendor/flash")
  reopened.change("compactionMode", "local")
  await new Promise(setImmediate)
  assert.equal(stored.compactionMode, "local")
  assert.equal(stored.compactionModel, "auto/vendor/flash")
  assert.equal(reopened.fields.routingModel.disabled, true)
})

test("面板自动读取宿主导出的路由组目录并可直接选择", async () => {
  let stored = {}
  const options = {
    get: async () => ({ ...stored }),
    set: async next => { normalizeOptions(next); stored = { ...next } },
  }
  const catalog = {
    version: 1,
    updatedAt: "2026-12-30T00:00:00.000Z",
    groups: [
      { id: "group/fast", name: "Fast" },
      { id: "auto/flash", name: "Flash" },
      { id: "provider/not-a-group", name: "Ignore" },
      { id: "group/<svg/onload=alert(1)>", name: "Ignore" },
    ],
  }
  const editor = await mountSettings(options, catalog)
  assert.equal(editor.routingChoices.hidden, false)
  assert.deepEqual(editor.fields.routingChoice.options.map(option => option.value),
    ["", "group/fast", "auto/flash"])
  assert.equal(editor.fields.routingChoice.options[1].text, "Fast (group/fast)")
  assert.match(editor.catalogStatus.textContent, /已自动读取 2 个路由组/)
  assert.equal(editor.refreshButton.disabled, true)

  editor.change("compactionMode", "model")
  editor.change("compactionModel", "routing-group")
  assert.equal(editor.fields.routingModel.disabled, false)
  assert.equal(editor.refreshButton.disabled, false)
  editor.change("routingChoice", "group/fast")
  await new Promise(setImmediate)
  assert.deepEqual(stored, { compactionMode: "model", compactionModel: "group/fast" })

  const reopened = await mountSettings(options, catalog)
  assert.equal(reopened.fields.compactionMode.value, "model")
  assert.equal(reopened.fields.compactionModel.value, "routing-group")
  assert.equal(reopened.fields.routingModel.value, "group/fast")
  assert.equal(reopened.fields.routingChoice.value, "group/fast")
})

test("路由组目录初始为空时，刷新后可立即选择并自动保存", async () => {
  const catalog = { version: 1, groups: [] }
  let stored = { compactionMode: "model", compactionModel: "group/previous" }
  const editor = await mountSettings({
    get: async () => ({ ...stored }),
    set: async next => { stored = { ...next } },
  }, catalog)
  assert.equal(editor.fields.routingChoice.disabled, true)
  editor.refreshButton.dispatchEvent(new Event("click"))
  const script = editor.scripts.at(-1)
  assert.match(script.src, /^routing-groups\.js\?t=/)
  catalog.groups.push({ id: "group/fast", name: "Fast" })
  script.onload()
  assert.equal(editor.fields.routingChoice.disabled, false)
  assert.equal(stored.compactionModel, "group/previous")
  editor.change("routingChoice", "group/fast")
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/fast")
})

test("路由组兼容旧配置、Magpie 分享文本和模型目录，拒绝无效引用", async () => {
  let stored = { compactionMode: "model", compactionModel: "group/old" }
  const editor = await mountSettings({
    get: async () => ({ ...stored }),
    set: async next => { stored = { ...next } },
  })
  assert.equal(editor.fields.routingModel.value, "group/old")
  editor.paste(JSON.stringify([null, { id: "provider/group/a" }, { id: "auto/" },
    { id: "group/fast", display_name: "摘要\u202e伪造" }, { id: "auto/flash", name: "Fast" },
    { id: "auto/bidi\u202eevil" }, { id: "group/<svg/onload=alert(1)>" }]))
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value), ["", "group/fast", "auto/flash"])
  assert.equal(editor.fields.routingChoice.options[1].text, "摘要伪造 (group/fast)")
  assert.equal(editor.fields.routingChoice.options[2].text, "Fast (auto/flash)")
  editor.paste(JSON.stringify({ data: [{ id: "group/object", display_name: "对象目录" }] }))
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value), ["", "group/object"])
  assert.equal(editor.fields.routingChoice.options[1].text, "对象目录 (group/object)")
  editor.paste("group/single Single-space model list")
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value), ["", "group/single"])
  editor.paste("{bad json")
  assert.equal(editor.fields.routingChoice.disabled, true)
  assert.equal(editor.fields.routingModel.value, "group/old")
  editor.paste(JSON.stringify({ magpie: "routing-group", version: 1, group: { id: "summary", members: ["provider/a"] } }))
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value), ["", "group/summary"])
  for (const invalid of ["group/", "group/a/b", "auto//bad", "group/a b", "pirten/gpt-6.2-sol", "other/model",
    "group/a\u0000b", "auto/a\u202eb", "group/a\u200bb", "auto/<svg/onload=alert(1)>"]) {
    editor.input("routingModel", invalid)
    editor.blur("routingModel")
    assert.match(editor.status.textContent, /完整的 Magpie 路由组/)
  }
  editor.paste(JSON.stringify({ magpie: "routing-group", version: 1,
    group: { id: "unsafe\u202egroup", members: ["provider/a"] } }))
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value), [""])
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/old")
  editor.input("routingModel", " group/Summary ")
  editor.blur("routingModel")
  await new Promise(setImmediate)
  assert.deepEqual(stored, { compactionMode: "model", compactionModel: "group/Summary" })
  editor.change("routingChoice", "group/summary")
  editor.input("routingModel", "group/unfinished")
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/Summary")
  editor.paste("group/catalog\nprovider/model")
  assert.equal(editor.fields.routingModel.value, "group/summary")
  editor.blur("routingModel")
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/summary")
  assert.equal(editor.paste("\x1b[32mgroup/Fast\x1b[0m"), false)
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/summary")
  editor.blur("routingModel")
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/Fast")
  assert.equal(editor.paste("group/replacement"), false)
  assert.equal(editor.fields.routingModel.value, "group/replacement")
  editor.blur("routingModel")
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/replacement")
})

test("自定义模型入口也拒绝不安全的 Magpie 路由组引用", async () => {
  let stored = { compactionMode: "local", compactionModel: "openkodo/flash", maxInputTokens: 150000 }
  let writes = 0
  const editor = await mountSettings({
    get: async () => ({ ...stored }),
    set: async next => { writes++; normalizeOptions(next); stored = { ...next } },
  })
  editor.change("compactionMode", "model")
  editor.change("compactionModel", "")
  editor.change("customModel", "auto/<svg/onload=alert(1)>")
  await new Promise(setImmediate)
  assert.equal(writes, 0)
  assert.deepEqual(stored, { compactionMode: "local", compactionModel: "openkodo/flash", maxInputTokens: 150000 })
  assert.match(editor.status.textContent, /完整的 Magpie 路由组/)

  editor.change("qualityRepairEffort", "high")
  editor.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.equal(writes, 0)
  assert.deepEqual(stored, { compactionMode: "local", compactionModel: "openkodo/flash", maxInputTokens: 150000 })
  assert.match(editor.output.textContent, /完整的 Magpie 路由组/)
})

test("压缩下拉框自动保存，重开仍选中 OpenCode Go，保留其他选项和待保存的质量修复设置", async () => {
  let stored = { maxInputTokens: 200000, qualityRepairEffort: "medium" }
  const writes = []
  const options = {
    get: async () => ({ ...stored }),
    set: async next => { stored = { ...next }; writes.push(stored) },
  }
  const editor = await mountSettings(options)
  editor.change("qualityRepairEffort", "high")
  editor.input("triggerTurns", "95")
  editor.change("compactionMode", "model")
  editor.change("compactionModel", "opencode-go/deepseek-v4.1-flash")
  await new Promise(setImmediate)
  assert.deepEqual(writes, [{
    maxInputTokens: 200000, qualityRepairEffort: "medium",
    compactionMode: "model", compactionModel: "opencode-go/deepseek-v4.1-flash",
  }])
  assert.match(editor.status.textContent, /已保存/)
  assert.equal(editor.fields.qualityRepairEffort.value, "high")
  assert.equal(editor.fields.triggerTurns.value, "95")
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
  let stored = { qualityRepairEffort: "medium" }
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
    qualityRepairEffort: "medium", maxInputTokens: 123456,
    compactionMode: "model", compactionModel: DEFAULT_OPTIONS.compactionModel,
  })
  assert.equal(button.disabled, true)
  assert.match(output.textContent, /已保存/)
  assert.deepEqual(waits, [1000])
})

test("面板支持勾选开关与手动编辑暂停 key，保存前拒绝完整 sk- 密钥", async () => {
  let stored = {
    accountProfiles: { d124: "Chrome/Default", "182b": "Chrome/Profile 3" },
    pausedKeys: [],
  }
  const options = {
    get: async () => ({ ...stored }),
    set: async next => { normalizeOptions(next); stored = { ...next } },
  }
  const editor = await mountSettings(options, null, { withKeyToggles: true })
  assert.equal(editor.pauseSummary.textContent, "全部启用")
  assert.equal(editor.pausedKeyChoices.hidden, false)
  assert.equal(editor.pausedKeyChoices.children.length, 2)

  // Toggle checkbox for 182b -> adds 182b to pausedKeys and enables Save
  const box182b = editor.pausedKeyChoices.children[1].children[0]
  assert.equal(box182b.dataset.pausedKey, "182b")
  assert.equal(box182b.checked, false)
  box182b.checked = true
  const toggleEvent = new Event("change")
  Object.defineProperty(toggleEvent, "target", { value: box182b })
  editor.panel.dispatchEvent(toggleEvent)
  assert.equal(editor.fields.pausedKeys.value, "182b")
  assert.match(editor.pauseSummary.textContent, /已暂停 1 个：182b/)
  assert.equal(editor.button.disabled, false)

  // Save and verify persisted pausedKeys
  editor.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.deepEqual([...stored.pausedKeys], ["182b"])
  assert.match(editor.output.textContent, /已保存/)

  // Invalid full sk- key is rejected and expands #pauseSettings
  editor.input("pausedKeys", "sk-secret1234")
  editor.button.dispatchEvent(new Event("click"))
  assert.equal(editor.pauseSettings.open, true)
  assert.match(editor.output.textContent, /切勿填写完整 sk- 密钥/)
  assert.deepEqual([...stored.pausedKeys], ["182b"])

  // Manual comma-separated edit normalizes & saves cleanly
  editor.input("pausedKeys", "API key …182B, d124")
  editor.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.deepEqual([...stored.pausedKeys], ["182b", "d124"])
})
