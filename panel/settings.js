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

function values() {
  return {
    compactionMode: fields.compactionMode.value,
    compactionModel: fields.compactionModel.value || fields.customModel.value.trim(),
    silentFollowupMode: fields.silentFollowupMode.value,
    silentFollowupIdleMs: Math.round(fields.silentFollowupIdleMs.valueAsNumber * 1000),
    silentFollowupMinAssistants: fields.silentFollowupMinAssistants.valueAsNumber,
    qualityRepairModel: fields.qualityRepairModel.value,
    qualityRepairEffort: fields.qualityRepairEffort.value,
  }
}

function changes(compressionOnly = false) {
  const current = values()
  return Object.fromEntries(Object.entries(current).filter(([key, value]) =>
    (!compressionOnly || compressionFields.includes(fields[key])) && !fields[key].disabled && initial[key] !== value))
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
  save.disabled = saving || Object.keys(changes()).length === 0
  feedback.textContent = save.disabled ? "" : "有未保存的改动，请点击左侧按钮。"
}

function display(options) {
  fields.customModel.value = ""
  for (const key of Object.keys(defaults)) {
    const field = fields[key]
    const value = options[key] ?? defaults[key]
    field.value = String(value).trim()
    if (key === "compactionModel" && !field.value) {
      field.value = ""
      fields.customModel.value = value.trim()
    }
    if (key === "silentFollowupIdleMs") field.value = value / 1000
    if (key === "qualityRepairModel" && !field.value) field.value = "pirten-longrun/" + value.trim()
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
  clearTimeout(saveTimer)
  const patch = changes(compressionOnly)
  if (patch.compactionMode === "model" || patch.compactionModel) {
    patch.compactionMode = "model"
    patch.compactionModel = model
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
    if (Object.entries(patch).some(([key, value]) => saved[key] !== value)) {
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
    save.disabled = false
    status.textContent = "保存失败，请重试。" + error.message
  }
}

magpie.ready.then(() => magpie.options.get()).then(display).catch((error) => {
  feedback.textContent = "读取失败，请重新打开设置。" + error.message
})
