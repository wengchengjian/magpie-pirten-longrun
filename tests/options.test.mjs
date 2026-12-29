import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"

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
})

test("package.json 的 magpie.options 与代码默认值一致", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.deepEqual(pkg.magpie.options, DEFAULT_OPTIONS)
})
