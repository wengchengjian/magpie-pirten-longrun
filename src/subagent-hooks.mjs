import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { sessionHash } from "./continuity.mjs"
import { CODEX_UA, requestSource } from "./loader.mjs"
import { routingGroupCatalogUrl } from "./routing-groups.mjs"
import { DEFAULT_SUBAGENT_MODEL, isPirtenTarget } from "./subagent-routing.mjs"

// Only the provider entry receives the host's config directory.
let magpieDirectory
export function setMagpieDirectory(directory) {
  magpieDirectory = directory
}

async function readConfig(file, signal, directory = magpieDirectory) {
  try {
    return JSON.parse(await readFile(join(directory, file), { encoding: "utf8", signal }))
  } catch (error) {
    if (error.code === "ENOENT") return {}
    throw error
  }
}

// Magpie applies its own Codex and Claude Code overrides after middleware.
async function hostOverride(ctx, settings, signal) {
  if (ctx.kind !== "subagent") return
  if (ctx.agent === "codex") return settings.codexSubagentModel
  if (ctx.agent !== "claude" || ctx.model === "t3-thread") return
  const claude = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
  for (const dir of [claude, join(magpieDirectory, "claude-launch")]) {
    const { env } = await readConfig("settings.json", signal, dir)
    const model = env?.CLAUDE_CODE_SUBAGENT_MODEL
    if (model?.includes("/") && routingGroupCatalogUrl(env.ANTHROPIC_BASE_URL || "") === routingGroupCatalogUrl()) return model
  }
}

function routeName(ref) {
  return ref.trim().replace(/^(?:magpie|anthropic)\//i, "").replace(/\[1m\]$/i, "")
    .replace(/:(?:none|minimal|low|medium|high|xhigh|max)$/i, "")
}

async function groupIsExternal(route, external, init) {
  const url = new URL("/v1/magpie/plan", routingGroupCatalogUrl())
  // The plan endpoint takes the canonical group ID, not auto/<model>.
  const group = route.startsWith("auto/")
    ? "group/auto-" + route.slice(5).toLowerCase().replace(/[^a-z0-9]+/g, "-")
    : route
  url.searchParams.set("model", group)
  const response = await fetch(url, init)
  if (response.status === 404 && !route.includes("/")) return true // bare model, not a group
  if (!response.ok) return false
  const { members } = await response.json()
  // Magpie truncates at 64 rows without a continuation token.
  return Array.isArray(members) && members.length > 0 && members.length < 64 && members.every(m => external(m.provider))
}

// API-key providers bypass onAccount. Check the host's resolved members before
// dispatch, including nested groups. A direct model can also have fallbacks.
async function externalRoute(model, ctx, reroute) {
  if (!model || model === "t3-thread") return false
  // Leave time to return the rejection marker. Magpie skips a timed-out hook.
  const budget = ctx.options.gatewayTimeoutMs ?? 1000
  const timeout = AbortSignal.timeout(Math.min(800, Math.max(50, budget - 100)))
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout
  const [{ providers = [] }, settings] = await Promise.all([
    readConfig("providers.json", signal), readConfig("settings.json", signal),
  ])
  const byId = new Map(providers.map(p => [p.id, p]))
  const external = id => {
    if (typeof id !== "string" || !id || isPirtenTarget(id)) return false
    const p = byId.get(id)
    if (!p) return false
    return ![p?.chat, p?.responses, p?.anthropic, p?.gemini].some(url =>
      url && /(^|\.)pirten\.com\.?$/i.test(new URL(url).hostname))
  }
  const ref = routeName(model)
  const override = await hostOverride(ctx, settings, signal)
  if (override === "lead") return false // the hook cannot resolve Codex's parent header
  const routes = new Set([ref])
  if (override) routes.add(routeName(override))
  // Magpie follows one level of provider/global fallbacks, never a member's own.
  for (const target of [...routes]) {
    const [id] = target.split("/")
    if (id === "group" || id === "auto") continue
    const owners = target.includes("/") ? [byId.get(id)] : providers.filter(p => p.models?.includes(target))
    for (const owner of owners) {
      if (owner && !external(owner.id)) return false
      for (const next of owner?.fallback ?? []) routes.add(routeName(next))
    }
    for (const next of settings.fallback ?? []) routes.add(routeName(next))
  }
  const init = { signal, redirect: "error", headers: { "user-agent": CODEX_UA } }
  for (const route of routes) {
    if (isPirtenTarget(route)) return false
    const [provider] = route.split("/")
    if (provider === "group" || provider === "auto" || !route.includes("/")) {
      if (!route.includes("/") && !providers.some(p => p.models?.includes(route))) return false
      if (!await groupIsExternal(route, external, init)) return false
      continue
    }
    if (!external(provider)) return false
    if (reroute && route === ref && !byId.get(provider)?.models?.includes(route.slice(provider.length + 1))) {
      const result = await fetch(routingGroupCatalogUrl() + "/" + encodeURIComponent(route), init)
      if (!result.ok || !external((await result.json()).owned_by)) return false
    }
  }
  return true
}

// Magpie resolves t3-thread after middleware. Keep the same session's model,
// bounded like the host's t3Leads.
const threadModels = new Map()

// Only the async hook sees ctx.kind. The following middleware owns model selection.
export function onRequest(body, ctx) {
  const source = requestSource(new Headers(), body)
  if (source.background || source.guardian) return
  const child = ctx.kind === "subagent" || source.subagent
  let model = body.model
  if (ctx.agent === "claude" && ctx.session && body.model) {
    const thread = sessionHash(JSON.stringify([ctx.key?.id, ctx.session]))
    if (!child && body.model !== "t3-thread") {
      threadModels.delete(thread)
      threadModels.set(thread, body.model)
      if (threadModels.size > 512) threadModels.delete(threadModels.keys().next().value)
    }
    if (child && body.model === "t3-thread") model = threadModels.get(thread)
  }
  if (!child) return
  const reroute = isPirtenTarget(model)
  body.__longrun_subagent = reroute && body.model === "t3-thread" ? "inherit" : true
  if (!magpieDirectory || (reroute && ctx.options.allowSubagents !== true)) return body
  const target = reroute ? ctx.options.subagentModel ?? DEFAULT_SUBAGENT_MODEL : model
  return externalRoute(target, ctx, reroute).catch(() => false).then(allowed => {
    if (!allowed) body.__longrun_subagent = "blocked"
    return body
  })
}
