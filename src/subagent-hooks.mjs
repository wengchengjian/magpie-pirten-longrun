import { requestSource } from "./loader.mjs"
import { isPirtenTarget } from "./subagent-routing.mjs"

// Only the async hook sees ctx.kind. The following middleware owns model selection.
export function onRequest(body, ctx) {
  if (ctx.options.allowSubagents !== true || !isPirtenTarget(body.model)) return
  const source = requestSource(new Headers(), body)
  if (source.background || source.guardian) return
  if (ctx.kind === "subagent" || source.subagent) {
    body.__longrun_subagent = true
    return body
  }
}
