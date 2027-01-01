// Magpie runs this middleware in an ES2019 VM without imports or request headers.
export const DEFAULT_SUBAGENT_MODEL = "auto/deepseek-v4.1-flash"

export function isPirtenTarget(model) {
  return /^(?:magpie\/)?(?:pirten(?:-longrun|-2)?\/|(?:auto\/|group\/auto-)(?:gpt-6[.-]3-astra|gpt-6[.-]2-sol|gemini-4-neon-high)(?:$|\[|#))/i.test(model)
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
  if (body.__longrun_subagent !== true) return
  delete body.__longrun_subagent
  if (ctx.options.allowSubagents !== true || !isPirtenTarget(body.model)) return body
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
