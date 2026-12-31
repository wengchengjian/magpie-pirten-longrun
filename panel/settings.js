const settings = document.querySelector("fieldset")
const fields = settings.elements
const save = document.querySelector("footer button")
const feedback = document.querySelector("output")
const compressionStatus = document.querySelector("#compressionStatus")
const routingSettings = document.querySelector("#routingSettings")
const routingChoices = document.querySelector("#routingChoices")
const routingCatalogStatus = document.querySelector("#routingCatalogStatus")
const routingRefresh = document.querySelector("#routingRefresh")
const repairSummary = document.querySelector("#repairSummary")
const bindingSummary = document.querySelector("#bindingSummary")
const bindingSettings = document.querySelector("#bindingSettings")
const pauseSummary = document.querySelector("#pauseSummary")
const pauseSettings = document.querySelector("#pauseSettings")
const pausedKeyChoices = document.querySelector("#pausedKeyChoices")
const cacheHitRate = document.querySelector("#cacheHitRate")
const cachePrefixStable = document.querySelector("#cachePrefixStable")
const cacheSavedTokens = document.querySelector("#cacheSavedTokens")
const cacheMetricsDetail = document.querySelector("#cacheMetricsDetail")
const cacheRefresh = document.querySelector("#cacheRefresh")
const compressionFields = [fields.compactionMode, fields.compactionModel, fields.customModel, fields.routingModel]
const modelReference = /^[^/\s]+(?:\/[^/\s]+)+$/
const routingReference = /^(?:group\/[^/\s]+|auto\/[^/\s]+(?:\/[^/\s]+)*)$/
const routingGroupOption = "routing-group"
const unsafeRoutingLabel = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g
const unsafeRoutingId = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff<>]/g
const defaults = values()
let initial
let nextSaveAt = 0
let saveTimer
let saving = false
let confirmedRoutingModel = ""
let pastedRoutingChoices = new Map()
let routingCatalogReloadScheduled = false

function parseProfilesText(raw) {
  const text = String(raw || "").trim()
  if (!text) return {}
  let entries
  if (text.startsWith("{")) {
    let parsed
    try { parsed = JSON.parse(text) } catch { throw new Error("accountProfiles JSON 格式无效。") }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("accountProfiles 必须是 JSON 对象或每行 key=Profile 格式。")
    }
    entries = Object.entries(parsed)
  } else {
    entries = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      const sep = trimmed.includes("=") ? "=" : trimmed.indexOf(":")
      const idx = typeof sep === "string" ? trimmed.indexOf(sep) : sep
      if (idx <= 0) throw new Error(`映射行格式无效：「${trimmed}」，应为 末4位=Chrome/Profile N`)
      entries.push([trimmed.slice(0, idx), trimmed.slice(idx + 1)])
    }
  }
  const out = {}
  const used = new Map()
  for (const [rawKey, rawProfile] of entries) {
    const key = String(rawKey ?? "").trim().replace(/^api\s*key\s*/i, "").replace(/^(?:\u2026|\.{2,})/, "").trim().toLowerCase()
    const profile = String(rawProfile ?? "").trim().replace(/^browser:/i, "").trim()
    if (!key || /^sk-/i.test(key) || !/^[a-z0-9_-]{4,64}$/.test(key)) {
      throw new Error(`无效的 key 标识「${rawKey}」：请只填末 4 位字符，切勿填写完整 sk- 密钥。`)
    }
    if (!profile || /[\r\n]/.test(profile)) {
      throw new Error(`账号 ${key} 的浏览器 Profile 不能为空。`)
    }
    const normProfile = profile.toLowerCase()
    if (used.has(normProfile) && used.get(normProfile) !== key) {
      throw new Error(`账号 ${used.get(normProfile)} 与 ${key} 重复绑定到了同一个 Profile「${profile}」。`)
    }
    used.set(normProfile, key)
    out[key] = profile
  }
  return out
}

function formatProfilesText(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return ""
  return Object.entries(map).map(([k, v]) => `${k}=${v}`).join("\n")
}

function parsePausedKeysText(raw) {
  const text = String(raw || "").trim()
  if (!text) return []
  const out = []
  const seen = new Set()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    for (const part of trimmed.split(/[,;，、]+/)) {
      const token = part.trim()
      if (!token) continue
      const key = token.replace(/^api\s*key\s*/i, "").replace(/^(?:\u2026|\.{2,})/, "").trim().toLowerCase()
      if (!key || /^sk-/i.test(key) || !/^[a-z0-9_-]{4,64}$/.test(key)) {
        throw new Error(`无效的 key 标识「${token}」：请只填末 4 位字符或 SHA-256 前缀，切勿填写完整 sk- 密钥。`)
      }
      if (seen.has(key)) continue
      seen.add(key)
      out.push(key)
    }
  }
  return out
}

function formatPausedKeysText(list) {
  if (!Array.isArray(list)) return ""
  return list.map(item => String(item ?? "").trim()).filter(Boolean).join("\n")
}

function renderPausedKeyChoices() {
  if (!pausedKeyChoices || !fields.pausedKeys || typeof document.createElement !== "function") return
  let profileMap = {}
  if (fields.accountProfiles) {
    try { profileMap = parseProfilesText(fields.accountProfiles.value) } catch { profileMap = {} }
  }
  let paused = []
  try { paused = parsePausedKeysText(fields.pausedKeys.value) } catch { paused = [] }
  const pausedSet = new Set(paused)
  const keys = new Map()
  for (const [key, profile] of Object.entries(profileMap)) keys.set(key, profile)
  for (const key of paused) {
    if (!keys.has(key)) keys.set(key, "")
  }
  if (!keys.size) {
    pausedKeyChoices.replaceChildren?.()
    pausedKeyChoices.hidden = true
    return
  }
  const nodes = []
  for (const [key, profile] of keys) {
    const label = document.createElement("label")
    const box = document.createElement("input")
    const code = document.createElement("code")
    if (!label || typeof label.append !== "function" || !box || !box.dataset || !code) return
    label.className = "key-toggle"
    box.type = "checkbox"
    box.checked = pausedSet.has(key)
    box.dataset.pausedKey = key
    code.textContent = key
    label.append(box, code)
    if (profile) {
      const hint = document.createElement("small")
      if (hint) {
        hint.textContent = profile
        label.append(hint)
      }
    }
    nodes.push(label)
  }
  if (typeof pausedKeyChoices.replaceChildren !== "function") return
  pausedKeyChoices.replaceChildren(...nodes)
  pausedKeyChoices.hidden = false
}

function togglePausedKey(key, shouldPause) {
  if (!fields.pausedKeys) return
  let current
  try {
    current = parsePausedKeysText(fields.pausedKeys.value)
  } catch {
    return
  }
  const next = shouldPause
    ? (current.includes(key) ? current : [...current, key])
    : current.filter(item => item !== key)
  fields.pausedKeys.value = formatPausedKeysText(next)
  update()
}

function sameValue(a, b) {
  if (a === b) return true
  if (a && b && typeof a === "object" && typeof b === "object") {
    return JSON.stringify(a) === JSON.stringify(b)
  }
  return false
}

function values() {
  const selected = fields.compactionModel.value
  const out = {
    compactionMode: fields.compactionMode.value,
    compactionModel: selected === routingGroupOption ? fields.routingModel.value.trim()
      : selected || fields.customModel.value.trim(),
    silentFollowupMode: fields.silentFollowupMode.value,
    silentFollowupIdleMs: Math.round(fields.silentFollowupIdleMs.valueAsNumber * 1000),
    silentFollowupMinAssistants: fields.silentFollowupMinAssistants.valueAsNumber,
    qualityRepairModel: fields.qualityRepairModel.value,
    qualityRepairEffort: fields.qualityRepairEffort.value,
  }
  if (fields.strictAccountBinding) {
    out.strictAccountBinding = fields.strictAccountBinding.value !== "false"
  }
  if (fields.allowSubagents) {
    out.allowSubagents = fields.allowSubagents.value === "true"
  }
  if (fields.accountProfiles) {
    try {
      out.accountProfiles = parseProfilesText(fields.accountProfiles.value)
    } catch {
      out.accountProfiles = fields.accountProfiles.value
    }
  }
  if (fields.pausedKeys) {
    try {
      out.pausedKeys = parsePausedKeysText(fields.pausedKeys.value)
    } catch {
      out.pausedKeys = fields.pausedKeys.value
    }
  }
  return out
}

function changes(compressionOnly = false) {
  const current = values()
  return Object.fromEntries(Object.entries(current).filter(([key, value]) =>
    (!compressionOnly || compressionFields.includes(fields[key])) && !fields[key].disabled && !sameValue(initial[key], value)))
}

function update() {
  fields.compactionModel.disabled = fields.compactionMode.value === "local"
  fields.customModel.hidden = Boolean(fields.compactionModel.value)
  fields.customModel.disabled = fields.compactionModel.disabled || fields.customModel.hidden
  routingSettings.hidden = fields.compactionModel.disabled || fields.compactionModel.value !== routingGroupOption
  fields.routingModel.disabled = routingSettings.hidden
  fields.routingChoice.disabled = fields.routingModel.disabled || routingChoices.hidden
  if (routingRefresh) routingRefresh.disabled = fields.routingModel.disabled
  const guardOff = fields.silentFollowupMode.value === "off"
  fields.silentFollowupIdleMs.disabled = guardOff
  fields.silentFollowupMinAssistants.disabled = guardOff
  const sol = fields.qualityRepairModel.value.endsWith("/gpt-6.2-sol")
  fields.qualityRepairEffort.querySelector('[value="persistent"]').disabled = sol
  if (sol && fields.qualityRepairEffort.value === "persistent") fields.qualityRepairEffort.value = "low"
  const model = fields.qualityRepairModel.selectedOptions[0]
  repairSummary.textContent = model ? model.text + " · " + fields.qualityRepairEffort.value : "请选择模型"
  if (fields.accountProfiles && fields.strictAccountBinding) {
    fields.accountProfiles.disabled = false
    bindingSummary.textContent = fields.strictAccountBinding.value === "true" ? "严格绑定已开启" : "严格绑定已关闭"
  }
  if (fields.pausedKeys && pauseSummary) {
    try {
      const paused = parsePausedKeysText(fields.pausedKeys.value)
      pauseSummary.textContent = paused.length === 0
        ? "全部启用"
        : paused.length <= 3
          ? `已暂停 ${paused.length} 个：${paused.join(", ")}`
          : `已暂停 ${paused.length} 个`
    } catch {
      pauseSummary.textContent = "格式待修正"
    }
    renderPausedKeyChoices()
  }
  save.disabled = saving || Object.keys(changes()).length === 0
  feedback.textContent = save.disabled ? "" : "有未保存的改动"
}

function display(options) {
  fields.customModel.value = ""
  fields.routingModel.value = ""
  resetRoutingChoices()
  for (const key of Object.keys(defaults)) {
    const field = fields[key]
    if (!field) continue
    const rawValue = options[key] ?? defaults[key]
    if (key === "accountProfiles") {
      field.value = formatProfilesText(rawValue)
      continue
    }
    if (key === "pausedKeys") {
      field.value = formatPausedKeysText(rawValue)
      continue
    }
    if (key === "strictAccountBinding") {
      field.value = rawValue === false ? "false" : "true"
      continue
    }
    if (key === "allowSubagents") {
      field.value = rawValue === true ? "true" : "false"
      continue
    }
    const value = String(rawValue).trim()
    field.value = value
    if (key === "compactionModel" && isSafeRoutingReference(value)) {
      field.value = routingGroupOption
      fields.routingModel.value = value
    } else if (key === "compactionModel" && !field.value) {
      field.value = ""
      fields.customModel.value = value
    }
    if (key === "silentFollowupIdleMs") field.value = Number(value) / 1000
    if (key === "qualityRepairModel" && !field.value) field.value = "pirten-longrun/" + value
  }
  showRoutingCatalog()
  showCacheStats()
  scheduleRoutingCatalogReload()
  confirmedRoutingModel = fields.routingModel.value
  initial = values()
  settings.disabled = false
  update()
}

settings.addEventListener("input", event => {
  if (event.target === fields.routingModel) editRoutingModel()
  else update()
})
settings.addEventListener("change", event => {
  if (event.target?.dataset?.pausedKey) {
    togglePausedKey(event.target.dataset.pausedKey, Boolean(event.target.checked))
    return
  }
  if (event.target === fields.routingModel) return
  if (event.target === fields.routingChoice) {
    if (!fields.routingChoice.value) return
    fields.routingModel.value = fields.routingChoice.value
    confirmedRoutingModel = fields.routingChoice.value
  }
  update()
  if (compressionFields.includes(event.target) || event.target === fields.routingChoice) {
    scheduleCompression(event.target === fields.compactionMode)
  }
})
save.addEventListener("click", () => persist(false))

function editRoutingModel() {
  clearTimeout(saveTimer)
  fields.routingChoice.value = ""
  compressionStatus.textContent = "离开输入框后自动保存路由组。"
  update()
}

fields.routingModel.addEventListener("blur", () => {
  if (fields.routingModel.disabled) return
  const ref = fields.routingModel.value.trim()
  if (ref === confirmedRoutingModel && !Object.keys(changes(true)).length) return
  confirmedRoutingModel = ref
  scheduleCompression()
})

function resetRoutingChoices() {
  pastedRoutingChoices = new Map()
  fields.routingChoice.replaceChildren()
  fields.routingChoice.value = ""
  routingChoices.hidden = true
}

function routingChoiceLabel(name, id) {
  const label = String(name ?? "").replace(unsafeRoutingLabel, "").trim().slice(0, 200)
  return label && label !== id ? label + " (" + id + ")" : id
}

function isSafeRoutingReference(value) {
  const ref = String(value ?? "").trim()
  return routingReference.test(ref) && ref.replace(unsafeRoutingId, "") === ref
}

function routingToken(value) {
  const token = String(value ?? "").trim()
    .replace(/^[`"'([{<]+/, "")
    .replace(/[`"')\]}>.,;]+$/, "")
  return isSafeRoutingReference(token) ? token : ""
}

function routingCatalogGroups() {
  const catalog = globalThis.__LONGRUN_ROUTING_GROUPS__
  if (!catalog || catalog.version !== 1 || !Array.isArray(catalog.groups)) return new Map()
  const groups = new Map()
  for (const entry of catalog.groups) {
    const id = routingToken(entry?.id)
    if (!id) continue
    groups.set(id, routingChoiceLabel(entry?.name, id))
  }
  return groups
}

function showRoutingCatalog() {
  const catalog = routingCatalogGroups()
  const groups = new Map([...catalog, ...pastedRoutingChoices])
  if (groups.size > 0) {
    const selected = fields.routingModel.value.trim()
    fields.routingChoice.replaceChildren(new Option("请选择路由组…", ""))
    for (const [id, label] of groups) fields.routingChoice.add(new Option(label, id))
    fields.routingChoice.value = groups.has(selected) ? selected : ""
    routingChoices.hidden = false
  } else {
    fields.routingChoice.replaceChildren()
    fields.routingChoice.value = ""
    routingChoices.hidden = true
  }
  fields.routingChoice.disabled = fields.routingModel.disabled || routingChoices.hidden
  if (!routingCatalogStatus) return
  if (catalog.size > 0) {
    routingCatalogStatus.textContent = pastedRoutingChoices.size > 0
      ? `已自动读取 ${catalog.size} 个路由组，并合并了粘贴内容。`
      : `已自动读取 ${catalog.size} 个路由组。`
  } else if (pastedRoutingChoices.size > 0) {
    routingCatalogStatus.textContent = "当前列表来自粘贴内容。"
  } else {
    routingCatalogStatus.textContent = "尚未读取到路由组；打开一次 Magpie 模型列表后点“刷新路由组列表”。"
  }
}

function reloadRoutingCatalog() {
  if (typeof document.createElement !== "function" || !document.head) return
  if (routingCatalogStatus) routingCatalogStatus.textContent = "正在重新读取路由组列表…"
  const script = document.createElement("script")
  script.src = "routing-groups.js?t=" + Date.now()
  script.onload = () => {
    script.remove()
    showRoutingCatalog()
  }
  script.onerror = () => {
    script.remove()
    if (!routingCatalogStatus) return
    const count = routingCatalogGroups().size
    routingCatalogStatus.textContent = count > 0
      ? `已自动读取 ${count} 个路由组。`
      : "尚未读取到路由组，请打开一次 Magpie 模型列表后再刷新。"
  }
  document.head.append(script)
}

function scheduleRoutingCatalogReload() {
  if (routingCatalogReloadScheduled || routingCatalogGroups().size > 0) return
  if (typeof document.createElement !== "function" || !document.head) return
  routingCatalogReloadScheduled = true
  setTimeout(reloadRoutingCatalog, 800)
}

function addModelCatalog(catalog, groups) {
  const entries = Array.isArray(catalog) ? catalog
    : Array.isArray(catalog?.data) ? catalog.data
      : []
  for (const model of entries) {
    const id = routingToken(model?.id)
    if (!id) continue
    const name = model?.display_name ?? model?.name
    groups.set(id, routingChoiceLabel(name, id))
  }
}

function routingIdInTextLine(line) {
  const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trim()
  if (!clean) return ""
  const withoutBullet = clean.replace(/^[-*]\s+/, "")
  const first = withoutBullet.match(/^\S+/)?.[0]
  const direct = routingToken(first)
  if (direct) return direct
  for (const column of withoutBullet.split(/\s{2,}|\t/)) {
    const id = routingToken(column)
    if (id) return id
  }
  return ""
}

function pastedRoutingGroups(text) {
  const groups = new Map()
  if (text.startsWith("{") || text.startsWith("[")) {
    let catalog
    try { catalog = JSON.parse(text) } catch { return groups }
    if (catalog?.magpie === "routing-group" && catalog.version === 1) {
      const id = catalog.group?.id
      if (typeof id === "string" && /^[^/\s]+$/.test(id)) {
        const ref = "group/" + id
        if (isSafeRoutingReference(ref)) groups.set(ref, routingChoiceLabel(catalog.group?.name, ref))
      }
      return groups
    }
    addModelCatalog(catalog, groups)
  } else {
    // magpie models puts the ID in its first column. magpie groups puts it in
    // its second column, before the member list; its notes have no column break.
    for (const line of text.split(/\r?\n/)) {
      const id = routingIdInTextLine(line)
      if (id) groups.set(id, id)
    }
  }
  return groups
}

fields.routingModel.addEventListener("paste", event => {
  const raw = event.clipboardData?.getData("text/plain") ?? ""
  const text = raw.replace(/\x1b\[[0-9;]*m/g, "").trim()
  if (!text) return
  if (isSafeRoutingReference(text)) {
    event.preventDefault()
    fields.routingModel.value = text
    editRoutingModel()
    return
  }
  if (!text.startsWith("{") && !text.startsWith("[") && !/\s/.test(text)) return
  event.preventDefault()
  fields.routingModel.value = confirmedRoutingModel
  pastedRoutingChoices = pastedRoutingGroups(text)
  showRoutingCatalog()
  if (pastedRoutingChoices.size === 0 && routingCatalogGroups().size === 0) {
    fields.routingChoice.replaceChildren(new Option("请选择路由组…", ""))
    routingChoices.hidden = true
  }
  update()
  compressionStatus.textContent = pastedRoutingChoices.size > 0
    ? "请选择要用于模型交接摘要的路由组。"
    : "粘贴的内容里没有可用的路由组 ID。"
})

function formatCompactTokens(tokens) {
  const n = Number(tokens)
  if (!Number.isFinite(n) || n <= 0) return "0"
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + "M"
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K"
  return String(Math.floor(n))
}

function showCacheStats() {
  if (!cacheHitRate && !cacheMetricsDetail) return
  const payload = globalThis.__LONGRUN_CACHE_STATS__
  const summary = payload?.version === 1 && payload?.summary ? payload.summary : null
  if (!summary || !summary.totalRequests) {
    if (cacheHitRate) cacheHitRate.textContent = "--"
    if (cachePrefixStable) cachePrefixStable.textContent = "--"
    if (cacheSavedTokens) cacheSavedTokens.textContent = "0"
    if (cacheMetricsDetail) {
      cacheMetricsDetail.textContent = "尚无续聊缓存统计；发起对话后自动记录，或运行 npm run cache-metrics 查看历史基线。"
    }
    return
  }
  const r50 = summary.recent50Continuation || {}
  const ps = summary.prefixStability || {}
  const overall = summary.overall || {}
  const hitVal = r50.hitRatePct ?? overall.hitRatePct
  if (cacheHitRate) cacheHitRate.textContent = hitVal === null || hitVal === undefined ? "--" : `${Number(hitVal).toFixed(1)}%`
  if (cachePrefixStable) cachePrefixStable.textContent = ps.stablePct === null || ps.stablePct === undefined ? "--" : `${Number(ps.stablePct).toFixed(1)}%`
  if (cacheSavedTokens) cacheSavedTokens.textContent = formatCompactTokens(overall.cachedTokens)
  if (cacheMetricsDetail) {
    const parts = [
      `总请求 ${summary.totalRequests}（续聊 ${summary.continuationRequests}）`,
      overall.hitRatePct !== null && overall.hitRatePct !== undefined ? `全量命中 ${Number(overall.hitRatePct).toFixed(1)}%` : null,
      summary.cacheDrops?.total ? `骤降 ${summary.cacheDrops.total} 次` : null,
    ].filter(Boolean)
    const drifts = Object.entries(ps.driftCauses || {}).map(([k, v]) => `${k}×${v}`).join("、")
    if (drifts) parts.push(`漂移：${drifts}`)
    cacheMetricsDetail.textContent = parts.join(" · ")
  }
}

function reloadCacheStats() {
  if (typeof document.createElement !== "function" || !document.head) {
    showCacheStats()
    return
  }
  if (cacheMetricsDetail) cacheMetricsDetail.textContent = "正在刷新缓存统计…"
  const script = document.createElement("script")
  script.src = "cache-stats.js?t=" + Date.now()
  script.onload = () => {
    script.remove()
    showCacheStats()
  }
  script.onerror = () => {
    script.remove()
    showCacheStats()
  }
  document.head.append(script)
}

routingRefresh?.addEventListener("click", () => reloadRoutingCatalog())
cacheRefresh?.addEventListener("click", () => reloadCacheStats())

function scheduleCompression(modeChanged = false) {
  clearTimeout(saveTimer)
  if (saving) return
  if (!fields.routingModel.disabled && fields.routingModel.value.trim() !== confirmedRoutingModel) return
  if (!fields.routingModel.disabled && !fields.routingModel.value.trim()) {
    compressionStatus.textContent = "请填写或选择路由组 ID。"
    return
  }
  if (!fields.customModel.disabled && !fields.customModel.value.trim()) {
    compressionStatus.textContent = "请输入自定义模型，离开输入框后自动保存。"
    return
  }
  if (!Object.keys(changes(true)).length) {
    compressionStatus.textContent = "自动保存"
    return
  }
  compressionStatus.textContent = "正在保存交接设置…"
  const delay = Math.max(nextSaveAt - Date.now(), modeChanged && fields.compactionMode.value === "model" ? 600 : 0)
  if (delay > 0) saveTimer = setTimeout(() => persist(true), delay)
  else persist(true)
}

async function writeOptions(patch) {
  const latest = await magpie.options.get()
  await magpie.options.set({ ...latest, ...patch })
}

async function persist(compressionOnly) {
  if (compressionOnly && !fields.routingModel.disabled && fields.routingModel.value.trim() !== confirmedRoutingModel) return
  const status = compressionOnly ? compressionStatus : feedback
  for (const field of compressionOnly ? compressionFields : fields) {
    if (!field.reportValidity()) {
      status.textContent = field.validationMessage
      return
    }
  }
  const model = values().compactionModel
  const routingInputActive = !fields.routingModel.disabled
  const routingModel = /^(?:group|auto)\//.test(model)
  if ((routingInputActive || routingModel) && !isSafeRoutingReference(model)) {
    status.textContent = "请填写完整的 Magpie 路由组 ID（group/… 或 auto/…）。"
    const target = routingInputActive ? fields.routingModel : fields.customModel
    if (!compressionOnly) target.focus()
    return
  }
  if (!fields.customModel.disabled && (!modelReference.test(model)
    || /^(pirten|pirten-2|pirten-longrun)\//.test(model))) {
    status.textContent = "请填写非 Pirten 的交接模型，格式为 供应商 ID/模型 ID。"
    fields.customModel.focus()
    return
  }
  if (!compressionOnly && fields.accountProfiles) {
    try {
      parseProfilesText(fields.accountProfiles.value)
    } catch (error) {
      status.textContent = error.message
      bindingSettings.open = true
      fields.accountProfiles.focus?.()
      return
    }
  }
  if (!compressionOnly && fields.pausedKeys) {
    try {
      parsePausedKeysText(fields.pausedKeys.value)
    } catch (error) {
      status.textContent = error.message
      if (pauseSettings) pauseSettings.open = true
      fields.pausedKeys.focus?.()
      return
    }
  }
  clearTimeout(saveTimer)
  const patch = changes(compressionOnly)
  if (patch.compactionMode === "model" || patch.compactionModel) {
    patch.compactionMode = "model"
    patch.compactionModel = model
  }
  if (!Object.keys(patch).length) {
    update()
    return
  }
  saving = true
  settings.disabled = !compressionOnly
  save.disabled = true
  status.textContent = "正在保存…"
  try {
    const delay = nextSaveAt - Date.now()
    if (!compressionOnly && delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    try {
      await writeOptions(patch)
    } catch (error) {
      if (error.message !== "a page sets its options once a second at most") throw error
      await new Promise(resolve => setTimeout(resolve, 1000))
      await writeOptions(patch)
    }
    nextSaveAt = Date.now() + 1000
    const saved = await magpie.options.get()
    if (Object.entries(patch).some(([key, value]) => !sameValue(saved[key], value))) {
      throw new Error("Magpie 回读的设置与本次修改不一致。")
    }
    saving = false
    if (compressionOnly) {
      Object.assign(initial, patch)
      update()
    } else {
      display(saved)
      feedback.textContent = "已保存"
    }
    if (patch.compactionMode && (fields.routingModel.disabled || fields.routingModel.value.trim() === confirmedRoutingModel)) {
      compressionStatus.textContent = "交接设置已保存。"
    }
    if (Object.keys(changes(true)).length) scheduleCompression()
  } catch (error) {
    saving = false
    settings.disabled = false
    update()
    status.textContent = "保存失败，请重试。" + error.message
  }
}

magpie.ready.then(() => magpie.options.get()).then(display).catch((error) => {
  feedback.textContent = "读取失败，请重新打开设置。" + error.message
})
