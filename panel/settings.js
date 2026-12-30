const settings = document.querySelector("fieldset")
const fields = settings.elements
const save = document.querySelector("button")
const feedback = document.querySelector("output")
const compressionStatus = document.querySelector("#compressionStatus")
const compressionFields = [fields.compactionMode, fields.compactionModel, fields.customModel]
const defaults = values()
let initial
let nextSaveAt = 0
let saveTimer
let saving = false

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

function sameValue(a, b) {
  if (a === b) return true
  if (a && b && typeof a === "object" && typeof b === "object") {
    return JSON.stringify(a) === JSON.stringify(b)
  }
  return false
}

function values() {
  const out = {
    compactionMode: fields.compactionMode.value,
    compactionModel: fields.compactionModel.value || fields.customModel.value.trim(),
    silentFollowupMode: fields.silentFollowupMode.value,
    silentFollowupIdleMs: Math.round(fields.silentFollowupIdleMs.valueAsNumber * 1000),
    silentFollowupMinAssistants: fields.silentFollowupMinAssistants.valueAsNumber,
    qualityRepairModel: fields.qualityRepairModel.value,
    qualityRepairEffort: fields.qualityRepairEffort.value,
  }
  if (fields.strictAccountBinding) {
    out.strictAccountBinding = fields.strictAccountBinding.value !== "false"
  }
  if (fields.accountProfiles) {
    try {
      out.accountProfiles = parseProfilesText(fields.accountProfiles.value)
    } catch {
      out.accountProfiles = fields.accountProfiles.value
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
  const guardOff = fields.silentFollowupMode.value === "off"
  fields.silentFollowupIdleMs.disabled = guardOff
  fields.silentFollowupMinAssistants.disabled = guardOff
  const sol = fields.qualityRepairModel.value.endsWith("/gpt-6.2-sol")
  fields.qualityRepairEffort.querySelector('[value="persistent"]').disabled = sol
  if (sol && fields.qualityRepairEffort.value === "persistent") fields.qualityRepairEffort.value = "low"
  if (fields.accountProfiles && fields.strictAccountBinding) {
    fields.accountProfiles.disabled = false
  }
  save.disabled = saving || Object.keys(changes()).length === 0
  feedback.textContent = save.disabled ? "" : "有未保存的改动，请点击左侧按钮。"
}

function display(options) {
  fields.customModel.value = ""
  for (const key of Object.keys(defaults)) {
    const field = fields[key]
    if (!field) continue
    const value = options[key] ?? defaults[key]
    if (key === "accountProfiles") {
      field.value = formatProfilesText(value)
      continue
    }
    if (key === "strictAccountBinding") {
      field.value = value === false ? "false" : "true"
      continue
    }
    const text = String(value).trim()
    field.value = text
    if (key === "compactionModel" && !field.value) {
      field.value = ""
      fields.customModel.value = text
    }
    if (key === "silentFollowupIdleMs") field.value = Number(value) / 1000
    if (key === "qualityRepairModel" && !field.value) field.value = "pirten-longrun/" + text
  }
  initial = values()
  settings.disabled = false
  update()
}

settings.addEventListener("input", update)
settings.addEventListener("change", event => {
  update()
  if (compressionFields.includes(event.target)) scheduleCompression(event.target === fields.compactionMode)
})
save.addEventListener("click", () => persist(false))

function scheduleCompression(modeChanged = false) {
  clearTimeout(saveTimer)
  if (saving) return
  if (!fields.customModel.disabled && !fields.customModel.value.trim()) {
    compressionStatus.textContent = "请输入自定义模型，离开输入框后自动保存。"
    return
  }
  if (!Object.keys(changes(true)).length) {
    compressionStatus.textContent = "压缩设置自动保存。"
    return
  }
  compressionStatus.textContent = "正在保存压缩设置…"
  const delay = Math.max(nextSaveAt - Date.now(), modeChanged && fields.compactionMode.value === "model" ? 600 : 0)
  if (delay > 0) saveTimer = setTimeout(() => persist(true), delay)
  else persist(true)
}

async function writeOptions(patch) {
  const latest = await magpie.options.get()
  await magpie.options.set({ ...latest, ...patch })
}

async function persist(compressionOnly) {
  const status = compressionOnly ? compressionStatus : feedback
  for (const field of compressionOnly ? compressionFields : fields) {
    if (!field.reportValidity()) {
      status.textContent = field.validationMessage
      return
    }
  }
  const model = values().compactionModel
  if (!fields.customModel.disabled && (!/^[^/\s]+(?:\/[^/\s]+)+$/.test(model)
    || /^(pirten|pirten-2|pirten-longrun)\//.test(model))) {
    status.textContent = "请填写非 Pirten 的压缩模型，格式为 供应商 ID/模型 ID。"
    fields.customModel.focus()
    return
  }
  if (!compressionOnly && fields.accountProfiles) {
    try {
      parseProfilesText(fields.accountProfiles.value)
    } catch (error) {
      status.textContent = error.message
      fields.accountProfiles.focus?.()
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
    if (patch.compactionMode) compressionStatus.textContent = "压缩设置已保存。"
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
