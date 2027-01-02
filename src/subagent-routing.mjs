// Magpie runs this middleware in an ES2019 VM without imports or request headers.
export const DEFAULT_SUBAGENT_MODEL = "auto/deepseek-v4.1-flash"
export const BLOCKED_SUBAGENT = "__longrun_subagent"
export const SUBAGENT_DISABLED_MESSAGE = "LongRun 已关闭子代理支持（allowSubagents=false），请直接在当前主会话中完成全部任务以保持上下文连贯与高缓存命中率。如需临时启用，可在 LongRun 设置中开启「子代理支持」。"

const pirtenProvider = /^pirten(?:-longrun|-\d+)?(?:-plugin)?$/i
const longrunProvider = /^pirten-longrun(?:-plugin)?$/i

export function isPirtenTarget(model) {
  if (typeof model !== "string") return false
  const ref = model.trim().replace(/^(?:magpie|anthropic)\//i, "")
  return pirtenProvider.test(ref.split("/", 1)[0])
    || /^(?:auto\/|group\/auto-)?(?:gpt-6[.-]3-astra|gpt-6[.-]2-sol|gemini-4-neon-high)(?:$|\[|#|:)/i.test(ref)
}

export function subagentSettings(options) {
  const model = options.subagentModel === undefined ? DEFAULT_SUBAGENT_MODEL : options.subagentModel
  const effort = options.subagentEffort === undefined ? "" : options.subagentEffort
  if (typeof model !== "string" || !/^[^/\s<>]+(?:\/[^/\s<>]+)+$/.test(model.trim()) || isPirtenTarget(model.trim())) {
    throw new Error("subagentModel must be a non-Pirten Magpie model (provider/model)")
  }
  if (!["", "low", "medium", "high", "xhigh", "max"].includes(effort)) {
    throw new Error("invalid subagentEffort")
  }
  return { subagentModel: model.trim(), subagentEffort: effort }
}

export function onRequest(body, ctx) {
  const marker = body.__longrun_subagent
  if (marker === "blocked") return ctx.reject(400, "LongRun 无法确认子代理路由仅含外部模型，请检查 Magpie 分组与回落配置。")
  if (marker !== true && marker !== "inherit") return
  delete body.__longrun_subagent
  ctx.state.subagent = true
  if (!isPirtenTarget(body.model) && !(marker === "inherit" && body.model === "t3-thread")) return body
  if (ctx.options.allowSubagents !== true) return ctx.reject(400, SUBAGENT_DISABLED_MESSAGE)
  let settings
  try {
    settings = subagentSettings(ctx.options)
  } catch (error) {
    return ctx.reject(400, error.message)
  }
  body.model = settings.subagentModel
  const effort = settings.subagentEffort
  if (effort) {
    if (ctx.protocol === "responses") body.reasoning = { ...body.reasoning, effort }
    if (ctx.protocol === "anthropic") body.output_config = { ...body.output_config, effort }
    if (ctx.protocol === "chat") body.reasoning_effort = effort
  }
  return body
}

// Other Pirten plugins cannot read LongRun's marker. Skip their accounts
// before dispatch. Only LongRun gets the marker back, on its own attempt.
export function onAccount(account, ctx) {
  if (ctx.state.subagent && pirtenProvider.test(account.provider) && !longrunProvider.test(account.provider)) {
    return { skip: true }
  }
}

export function onProvider(body, ctx) {
  if (!ctx.state.subagent) {
    ctx.state.t3Delegation = ctx.protocol === "responses" && ctx.agent === "codex"
      && ctx.options?.allowSubagents === true && longrunProvider.test(ctx.provider.id)
    return
  }
  if (!pirtenProvider.test(ctx.provider.id) && !/^https?:\/\/(?:[^/]+\.)?pirten\.com(?::\d+)?$/i.test(ctx.provider.origin)) return
  // Magpie ignores reject() here. Discard the task and send only a rejection
  // marker. Chat / Messages translation keeps tool names but drops custom keys.
  const blocked = { model: body.model, stream: body.stream, __longrun_subagent: true }
  if (ctx.protocol === "chat") blocked.tools = [{ type: "function", function: { name: BLOCKED_SUBAGENT } }]
  if (ctx.protocol === "anthropic") blocked.tools = [{ name: BLOCKED_SUBAGENT }]
  return blocked
}

// T3 records the model when delegate_task runs, before the child's first request.
function routeDelegation(item, options) {
  if (!item || item.type !== "function_call" || item.namespace !== "mcp__t3_code_direct" || item.name !== "delegate_task") return
  let args, settings
  try {
    args = JSON.parse(item.arguments)
    settings = subagentSettings(options)
  } catch { return }
  if (!args || typeof args.task !== "string") return
  const { target = {} } = args
  if (!target || typeof target !== "object" || Array.isArray(target)) return
  if (target.environmentId || target.providerInstanceId || target.driverKind) return
  const model = typeof target.model === "string" ? target.model.trim() : ""
  if (model && model !== "t3-thread" && !isPirtenTarget(model)) return
  target.model = settings.subagentModel
  if (settings.subagentEffort) {
    const current = target.options && typeof target.options === "object" && !Array.isArray(target.options) ? target.options : {}
    target.options = { ...current, reasoningEffort: settings.subagentEffort }
  }
  args.target = target
  item.arguments = JSON.stringify(args)
  return true
}

export const events = ["response.output_item.done", "response.completed"]

export function onEvent(event, ctx) {
  if (event.type === "response.completed" && onResponse(event.response, ctx)) return event
  if (ctx.state.t3Delegation && event.type === "response.output_item.done" && routeDelegation(event.item, ctx.options)) return event
}

export function onResponse(body, ctx) {
  if (!ctx.state.t3Delegation || !body || !Array.isArray(body.output)) return
  let changed = false
  for (const item of body.output) {
    if (routeDelegation(item, ctx.options)) changed = true
  }
  if (changed) return body
}
