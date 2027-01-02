import { DEFAULT_INPUT_BUDGET, GEMINI_CONTEXT, GPT_CONTEXT, PROVIDER, RESPONSES_MODELS } from "./context.mjs"
import { COMPACT_PROMPT } from "./continuation.mjs"
import { DEFAULT_SUBAGENT_MODEL, subagentSettings } from "./subagent-routing.mjs"

export const PIR_PROVIDER_IDS = Object.freeze([PROVIDER, "pirten", "pirten-2"])
export const DEFAULT_COMPACTION_PROMPT = COMPACT_PROMPT
export const DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX = ""
export const DEFAULT_QUALITY_REPAIR_PROMPTS = Object.freeze([
  "请基于刚才的结论，用不超过 200 字中文回答：最值得优先验证的一项风险是什么、应如何验证。不要调用工具，不要读写文件，不要提交，也不要访问网络。",
  "请基于刚才的改动或结论，用不超过 200 字中文列出 2 个最容易遗漏的边界条件及对应检查点。不要调用工具，不要读写文件，不要提交，也不要访问网络。",
  "请基于当前上下文，用不超过 200 字中文说明：如果本次方案出现异常或回归，影响范围最大的是哪一部分、最小回退步骤是什么。不要调用工具，不要读写文件，不要提交，也不要访问网络。",
  "请基于刚才的分析，用不超过 200 字中文总结：还有哪项前提假设尚未被实测证明，下一步最省成本的验证方式是什么。不要调用工具，不要读写文件，不要提交，也不要访问网络。",
  "请基于当前进展，用不超过 200 字中文给出 2 条最关键的验收标准，用于确认刚才的处理确实生效且没有引入副作用。不要调用工具，不要读写文件，不要提交，也不要访问网络。",
  "请基于刚才的排查结果，用不超过 200 字中文指出：并发、重试或异常路径上最可能潜藏的一处隐患是什么、为什么。不要调用工具，不要读写文件，不要提交，也不要访问网络。",
])
export const DEFAULT_QUALITY_REPAIR_PROMPT = DEFAULT_QUALITY_REPAIR_PROMPTS[0]

const MODEL_META = new Map(
  RESPONSES_MODELS.map(([id, _name, _context, output, efforts]) => [id, { output, efforts }]),
)
const MODEL_IDS = [...MODEL_META.keys()]

export const DEFAULT_OPTIONS = Object.freeze({
  compactionMode: "local",
  compactionModel: "openkodo/deepseek-v4.1-flash-1214",
  compactionEffort: "",
  compactionPrompt: DEFAULT_COMPACTION_PROMPT,
  gptContextTokens: GPT_CONTEXT,
  maxInputTokens: DEFAULT_INPUT_BUDGET,
  maxTurns: 100,
  maxRequests: 100,
  triggerTurns: 85,
  handoffAfterRequests: 85,
  geminiContextTokens: GEMINI_CONTEXT,
  geminiMaxInputTokens: GEMINI_CONTEXT * 0.85,
  geminiMaxTurns: 140,
  geminiMaxRequests: 140,
  geminiTriggerTurns: 130,
  geminiHandoffAfterRequests: 130,
  qualityRepairModel: `${PROVIDER}/gpt-6.3-astra`,
  qualityRepairEffort: "low",
  qualityRepairPrompt: DEFAULT_QUALITY_REPAIR_PROMPT,
  qualityRepairPrompts: DEFAULT_QUALITY_REPAIR_PROMPTS,
  qualityRepairPromptPrefix: DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX,
  qualityRepairTimeoutMs: 120_000,
  contentGuardMode: "redact",
  contentGuardTerms: Object.freeze([]),
  contentGuardPatterns: Object.freeze([]),
  redactSecrets: true,
  redactTerms: Object.freeze([]),
  redactPatterns: Object.freeze([]),
  strictAccountBinding: true,
  allowSubagents: false,
  subagentModel: DEFAULT_SUBAGENT_MODEL,
  subagentEffort: "",
  allowLegacyHandoffRecovery: false,
  accountProfiles: Object.freeze({}),
  pausedKeys: Object.freeze([]),
})

export function keyDisplayHint(apiKey) {
  const raw = String(apiKey ?? "").trim()
  if (!raw) return "unknown"
  return raw.length >= 4 ? `…${raw.slice(-4)}` : `…${raw}`
}

export function normalizeAccountKeyId(value, field = "accountProfiles") {
  let raw = String(value ?? "").trim()
  raw = raw.replace(/^api\s*key\s*/i, "").replace(/^(?:\u2026|\.{2,})/, "").trim()
  if (!raw) throw new Error(`${field} key must not be empty`)
  if (/^sk-/i.test(raw)) {
    throw new Error(`${field} must use the key suffix (e.g. last 4 chars) or SHA-256 prefix, never a full sk- API key`)
  }
  if (!/^[a-z0-9_-]{4,64}$/i.test(raw)) {
    throw new Error(`${field} key "${value}" must be 4-64 alphanumeric characters (e.g. last 4 chars of API key)`)
  }
  return raw.toLowerCase()
}

export function normalizeBrowserProfileName(value, field = "accountProfiles") {
  if (typeof value !== "string" || /[\r\n]/.test(value)) {
    throw new Error(`${field} profile must be a single-line string`)
  }
  const cleaned = value.trim().replace(/^browser:/i, "").trim()
  if (!cleaned) throw new Error(`${field} profile must not be empty`)
  return cleaned
}

export function canonicalProfileCompareKey(profile) {
  return String(profile || "").trim().replace(/^browser:/i, "").trim().toLowerCase()
}

export function normalizeAccountProfiles(raw, field = "accountProfiles") {
  if (raw === undefined) return {}
  if (!object(raw)) {
    throw new Error(`${field} must be an object mapping key suffixes (e.g. "182b") to browser profiles (e.g. "Chrome/Profile 3")`)
  }
  const out = {}
  const usedProfiles = new Map()
  for (const [rawKey, rawProfile] of Object.entries(raw)) {
    const key = normalizeAccountKeyId(rawKey, field)
    const profile = normalizeBrowserProfileName(rawProfile, `${field}.${rawKey}`)
    const canonical = canonicalProfileCompareKey(profile)
    const existingKey = usedProfiles.get(canonical)
    if (existingKey && existingKey !== key) {
      throw new Error(`${field} maps both "${existingKey}" and "${key}" to the same browser profile "${profile}"; each key must map 1-to-1 to a distinct profile`)
    }
    usedProfiles.set(canonical, key)
    out[key] = profile
  }
  return out
}

export function normalizePausedKeys(raw, field = "pausedKeys") {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    throw new Error(`${field} must be an array of key suffixes (e.g. ["182b"]) or SHA-256 prefixes`)
  }
  const out = []
  const seen = new Set()
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index]
    if (typeof item !== "string") {
      throw new Error(`${field}[${index}] must be a string`)
    }
    const id = normalizeAccountKeyId(item, field)
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export function matchPausedKey(apiKey, keyHash, pausedKeys = []) {
  const rawKey = String(apiKey ?? "").trim().toLowerCase()
  const hashLower = String(keyHash ?? "").trim().toLowerCase()
  if (!Array.isArray(pausedKeys) || !pausedKeys.length) return null
  for (const id of pausedKeys) {
    const norm = String(id || "").trim().toLowerCase()
    if (!norm) continue
    const suffixMatch = rawKey.length >= norm.length && rawKey.endsWith(norm)
    const hashMatch = norm.length >= 12 && /^[a-f0-9]+$/.test(norm) && hashLower.startsWith(norm)
    if (suffixMatch || hashMatch) return norm
  }
  return null
}

export function isAccountKeyPaused(accountId, pausedKeys = [], keyHash = "") {
  if (!Array.isArray(pausedKeys) || !pausedKeys.length) return null
  const idLower = String(accountId ?? "").trim().replace(/^api\s*key\s*/i, "").replace(/^(?:\u2026|\.{2,})/, "").trim().toLowerCase()
  const hashLower = String(keyHash ?? "").trim().toLowerCase()
  for (const raw of pausedKeys) {
    const norm = String(raw || "").trim().toLowerCase()
    if (!norm) continue
    if (idLower && (idLower === norm || idLower.endsWith(norm) || norm.endsWith(idLower))) return norm
    if (hashLower && norm.length >= 12 && /^[a-f0-9]+$/.test(norm) && hashLower.startsWith(norm)) return norm
  }
  return null
}

export function matchAccountProfile(apiKey, keyHash, accountProfiles = {}) {
  const rawKey = String(apiKey ?? "").trim().toLowerCase()
  const hashLower = String(keyHash ?? "").trim().toLowerCase()
  const matches = []
  for (const [id, profile] of Object.entries(accountProfiles || {})) {
    const norm = String(id || "").trim().toLowerCase()
    if (!norm) continue
    const suffixMatch = rawKey.length >= norm.length && rawKey.endsWith(norm)
    const hashMatch = norm.length >= 12 && /^[a-f0-9]+$/.test(norm) && hashLower.startsWith(norm)
    if (suffixMatch || hashMatch) {
      matches.push({ id: norm, profile, score: hashMatch ? 1000 + norm.length : norm.length })
    }
  }
  if (!matches.length) return null
  const distinctProfiles = new Set(matches.map((item) => canonicalProfileCompareKey(item.profile)))
  if (distinctProfiles.size > 1) {
    return { conflict: true, matches }
  }
  matches.sort((a, b) => b.score - a.score)
  return { conflict: false, id: matches[0].id, profile: matches[0].profile }
}

function object(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function positiveInteger(value, field, fallback, low, high) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < low || value > high) {
    throw new Error(`${field} must be an integer from ${low} to ${high}`)
  }
  return value
}

export function normalizePromptPrefix(value, fallback = DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX, field = "qualityRepairPromptPrefix") {
  const raw = value === undefined ? fallback : value
  if (typeof raw !== "string" || /[\r\n]/.test(raw)) {
    throw new Error(`${field} must be a single-line string`)
  }
  return raw.trim()
}

export function normalizePromptList(value, fallback = DEFAULT_QUALITY_REPAIR_PROMPTS, field = "qualityRepairPrompts") {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${field} must be a non-empty array of strings`)
  }
  const out = []
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`${field} must contain only non-empty strings`)
    }
    out.push(item.trim())
  }
  return out
}

export function formatQualityRepairPrompt(prompt, prefix = DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX) {
  const body = String(prompt ?? "").trim()
  if (!body) throw new Error("prompt must not be empty")
  const tag = normalizePromptPrefix(prefix, "", "promptPrefix")
  if (!tag || body.startsWith(tag)) return body
  return `${tag} ${body}`
}

export function parsePirtenModel(value, { field = "model", fallbackProvider = PROVIDER } = {}) {
  const raw = String(value ?? "").trim()
  if (!raw) throw new Error(`${field} must name a Pirten model`)
  const slash = raw.indexOf("/")
  const providerId = slash < 0 ? String(fallbackProvider ?? "").trim() : raw.slice(0, slash).trim()
  const modelId = slash < 0 ? raw : raw.slice(slash + 1).trim()
  if (!PIR_PROVIDER_IDS.includes(providerId)) {
    throw new Error(`${field} must use a Pirten provider (${PIR_PROVIDER_IDS.join(", ")}); got "${raw}"`)
  }
  const meta = MODEL_META.get(modelId)
  if (!meta) {
    throw new Error(`${field} must use a Pirten model (${MODEL_IDS.join(", ")}); got "${raw}"`)
  }
  return {
    providerId,
    modelId,
    ref: `${providerId}/${modelId}`,
    efforts: meta.efforts.slice(),
    output: meta.output,
  }
}

export function parseMagpieModel(value, { field = "model" } = {}) {
  const ref = String(value ?? "").trim()
  if (!ref || !ref.includes("/") || /\s/.test(ref) || ref.startsWith("/") || ref.endsWith("/")
    || ref.split("/").some((part) => !part)) {
    throw new Error(`${field} must be a Magpie model reference "<provider>/<model>"`)
  }
  const separator = ref.indexOf("/")
  return { providerId: ref.slice(0, separator), modelId: ref.slice(separator + 1), ref }
}

export function parseCompactionModel(value, { field = "compactionModel" } = {}) {
  const model = parseMagpieModel(value, { field })
  if (PIR_PROVIDER_IDS.includes(model.providerId)) {
    throw new Error(`${field} must be a non-Pirten Magpie model; got "${model.ref}"`)
  }
  return model
}

export function normalizePirtenEffort(value, modelRef, field = "effort") {
  const model = parsePirtenModel(modelRef, { field: `${field} model` })
  const effort = String(value ?? "").trim()
  if (!effort) throw new Error(`${field} must not be empty`)
  if (!model.efforts.includes(effort)) {
    throw new Error(`${field} must be one of ${model.efforts.join(", ")} for ${model.ref}`)
  }
  return effort
}

export function normalizeOptions(raw = {}) {
  const source = object(raw) ? raw : {}
  function limit(key, min, cap, gap = 0) {
    const max = cap ? (source[cap] ?? DEFAULT_OPTIONS[cap]) - gap : Number.MAX_SAFE_INTEGER
    const value = source[key]
    // A saved threshold can outgrow an inherited cap when the provider lowers its limits.
    if (cap && source[cap] === undefined && Number.isSafeInteger(value) && value > max) return DEFAULT_OPTIONS[key]
    return positiveInteger(value, key, Math.min(DEFAULT_OPTIONS[key], max), min, max)
  }
  const compactionMode = source.compactionMode === undefined
    ? DEFAULT_OPTIONS.compactionMode
    : String(source.compactionMode).trim()
  if (compactionMode !== "model" && compactionMode !== "local") {
    throw new Error('compactionMode must be "model" or "local"')
  }
  const compactionModel = parseCompactionModel(
    source.compactionModel ?? DEFAULT_OPTIONS.compactionModel,
    { field: "compactionModel" },
  )
  const qualityRepairModel = parsePirtenModel(
    source.qualityRepairModel ?? DEFAULT_OPTIONS.qualityRepairModel,
    { field: "qualityRepairModel" },
  )
  const compactionPrompt = source.compactionPrompt ?? DEFAULT_OPTIONS.compactionPrompt
  if (typeof compactionPrompt !== "string" || !compactionPrompt.trim()) {
    throw new Error("compactionPrompt must be a non-empty string")
  }
  const qualityRepairPrompts = normalizePromptList(
    source.qualityRepairPrompts,
    DEFAULT_OPTIONS.qualityRepairPrompts,
  )
  const qualityRepairPrompt = source.qualityRepairPrompt
    ?? (source.qualityRepairPrompts !== undefined ? qualityRepairPrompts[0] : DEFAULT_OPTIONS.qualityRepairPrompt)
  if (typeof qualityRepairPrompt !== "string" || !qualityRepairPrompt.trim()) {
    throw new Error("qualityRepairPrompt must be a non-empty string")
  }
  const qualityRepairPromptPrefix = normalizePromptPrefix(
    source.qualityRepairPromptPrefix,
    DEFAULT_OPTIONS.qualityRepairPromptPrefix,
  )
  const compactionEffort = source.compactionEffort ?? DEFAULT_OPTIONS.compactionEffort
  if (typeof compactionEffort !== "string" || /\s/.test(compactionEffort.trim())) {
    throw new Error("compactionEffort must be a string without whitespace, or empty to omit")
  }
  const redactSecrets = source.redactSecrets === undefined
    ? DEFAULT_OPTIONS.redactSecrets
    : source.redactSecrets
  if (typeof redactSecrets !== "boolean") {
    throw new Error("redactSecrets must be a boolean")
  }
  const redactTerms = source.redactTerms ?? DEFAULT_OPTIONS.redactTerms
  if (!Array.isArray(redactTerms) || redactTerms.some((item) => typeof item !== "string")) {
    throw new Error("redactTerms must be an array of strings")
  }
  const redactPatterns = source.redactPatterns ?? DEFAULT_OPTIONS.redactPatterns
  if (!Array.isArray(redactPatterns) || redactPatterns.some((item) =>
    typeof item !== "string" && !(object(item) && typeof item.pattern === "string"))) {
    throw new Error("redactPatterns must be an array of regex strings or pattern objects")
  }
  const contentGuardMode = source.contentGuardMode === undefined
    ? DEFAULT_OPTIONS.contentGuardMode
    : String(source.contentGuardMode).trim()
  if (contentGuardMode !== "off" && contentGuardMode !== "block" && contentGuardMode !== "redact") {
    throw new Error('contentGuardMode must be "off", "block", or "redact"')
  }
  const contentGuardTerms = source.contentGuardTerms ?? DEFAULT_OPTIONS.contentGuardTerms
  if (!Array.isArray(contentGuardTerms) || contentGuardTerms.some((item) => typeof item !== "string")) {
    throw new Error("contentGuardTerms must be an array of strings")
  }
  const contentGuardPatterns = source.contentGuardPatterns ?? DEFAULT_OPTIONS.contentGuardPatterns
  if (!Array.isArray(contentGuardPatterns) || contentGuardPatterns.some((item) =>
    typeof item !== "string" && !(object(item) && typeof item.pattern === "string"))) {
    throw new Error("contentGuardPatterns must be an array of regex strings or pattern objects")
  }
  if (source.strictAccountBinding !== undefined && typeof source.strictAccountBinding !== "boolean") {
    throw new Error("strictAccountBinding must be a boolean")
  }
  const strictAccountBinding = source.strictAccountBinding ?? DEFAULT_OPTIONS.strictAccountBinding
  if (source.allowSubagents !== undefined && typeof source.allowSubagents !== "boolean") {
    throw new Error("allowSubagents must be a boolean")
  }
  const allowSubagents = source.allowSubagents ?? DEFAULT_OPTIONS.allowSubagents
  if (source.allowLegacyHandoffRecovery !== undefined && typeof source.allowLegacyHandoffRecovery !== "boolean") {
    throw new Error("allowLegacyHandoffRecovery must be a boolean")
  }
  const allowLegacyHandoffRecovery = source.allowLegacyHandoffRecovery ?? DEFAULT_OPTIONS.allowLegacyHandoffRecovery
  const accountProfiles = normalizeAccountProfiles(source.accountProfiles, "accountProfiles")
  const pausedKeys = normalizePausedKeys(source.pausedKeys, "pausedKeys")
  return {
    ...source,
    compactionMode,
    compactionModel: compactionModel.ref,
    compactionEffort: compactionEffort.trim(),
    compactionPrompt,
    gptContextTokens: limit("gptContextTokens", 4000),
    maxInputTokens: limit("maxInputTokens", 4000, "gptContextTokens"),
    maxTurns: limit("maxTurns", 3),
    maxRequests: limit("maxRequests", 2),
    triggerTurns: limit("triggerTurns", 2, "maxTurns", 1),
    handoffAfterRequests: limit("handoffAfterRequests", 1, "maxRequests", 1),
    geminiContextTokens: limit("geminiContextTokens", 1),
    geminiMaxInputTokens: limit("geminiMaxInputTokens", 1, "geminiContextTokens"),
    geminiMaxTurns: limit("geminiMaxTurns", 3),
    geminiMaxRequests: limit("geminiMaxRequests", 2),
    geminiTriggerTurns: limit("geminiTriggerTurns", 2, "geminiMaxTurns", 1),
    geminiHandoffAfterRequests: limit("geminiHandoffAfterRequests", 1, "geminiMaxRequests", 1),
    qualityRepairModel: qualityRepairModel.ref,
    qualityRepairEffort: normalizePirtenEffort(
      source.qualityRepairEffort ?? DEFAULT_OPTIONS.qualityRepairEffort,
      qualityRepairModel.ref,
      "qualityRepairEffort",
    ),
    qualityRepairPrompt,
    qualityRepairPrompts,
    qualityRepairPromptPrefix,
    qualityRepairTimeoutMs: positiveInteger(
      source.qualityRepairTimeoutMs,
      "qualityRepairTimeoutMs",
      DEFAULT_OPTIONS.qualityRepairTimeoutMs,
      1_000,
      3_600_000,
    ),
    contentGuardMode,
    contentGuardTerms: [...contentGuardTerms],
    contentGuardPatterns: [...contentGuardPatterns],
    redactSecrets,
    redactTerms: [...redactTerms],
    redactPatterns: [...redactPatterns],
    strictAccountBinding,
    allowSubagents,
    ...subagentSettings(source),
    allowLegacyHandoffRecovery,
    accountProfiles,
    pausedKeys,
  }
}
