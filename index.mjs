import { BASE, ICON, MODELS, PROVIDER, PROVIDER_NAME, SDK, staticModels } from "./src/context.mjs"
import { createAliasStore, sessionHash } from "./src/continuity.mjs"
import { chooseUserAgent, createLoader } from "./src/loader.mjs"
import { matchPausedKey, normalizeOptions } from "./src/options.mjs"
import { createRoutingGroupCatalog } from "./src/routing-groups.mjs"
import { setMagpieDirectory } from "./src/subagent-hooks.mjs"

export const MagpiePirtenLongRunPlugin = async (_ctx = {}, options = {}) => {
  const pluginOptions = normalizeOptions(options)
  const stateDir = typeof options?.stateDir === "string" && options.stateDir.trim() ? options.stateDir : undefined
  const store = createAliasStore({ stateDir })
  const host = _ctx && typeof _ctx === "object" ? _ctx : {}
  const panelDir = host.magpie ? new URL("./panel/", import.meta.url) : (options?.panelDir || "")
  const loader = createLoader({ store, options, panelDir })
  const routingGroups = createRoutingGroupCatalog({ userAgent: chooseUserAgent("") })

  if (host.magpie) {
    setMagpieDirectory(host.directory)
    loader.cacheMetrics?.syncPanel?.()
  }
  if (host.magpie && String(process.env.MAGPIE_ADDR ?? "").trim()) {
    const timer = setTimeout(() => { void routingGroups.refresh() }, 0)
    timer.unref?.()
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const current = cfg.provider[PROVIDER] && typeof cfg.provider[PROVIDER] === "object"
        ? { ...cfg.provider[PROVIDER] }
        : {}
      current.name = PROVIDER_NAME
      current.npm = SDK
      current.api ??= BASE
      current.passthrough = true
      const catalog = staticModels(null, pluginOptions)
      if (!current.models || Object.keys(current.models).length === 0) {
        current.models = catalog
      } else {
        current.models = { ...current.models }
        for (const [id, { limit }] of Object.entries(catalog)) {
          const model = current.models[id]
          if (model) current.models[id] = { ...model, limit: { ...model.limit, ...limit } }
        }
      }
      cfg.provider[PROVIDER] = current
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      methods: [
        {
          type: "api",
          label: "Pirten API 密钥",
          placeholder: "粘贴 sk-…",
        },
        {
          type: "api",
          label: "Pirten Gemini 4 Neon 分组密钥",
          placeholder: "粘贴 Gemini 分组的 sk-…",
          authorize: () => ({ type: "success", metadata: { pirtenGroup: "gemini" } }),
        },
      ],
      async usage(getAuth) {
        if (!pluginOptions.pausedKeys.length) return null
        const auth = typeof getAuth === "function" ? await getAuth() : getAuth
        if (!auth || auth.type !== "api" || typeof auth.key !== "string" || !auth.key.trim()) return null
        const matched = matchPausedKey(auth.key, sessionHash(auth.key), pluginOptions.pausedKeys)
        if (matched) {
          return {
            plan: "已暂停",
            windows: [{
              name: "账号状态",
              used: 100,
              display: `已暂停（pausedKeys: ${matched}）`,
            }],
          }
        }
        return {
          windows: [{
            name: "账号状态",
            used: 0,
            display: "启用中",
          }],
        }
      },
      loader,
    },

    provider: {
      id: PROVIDER,
      localModels: true,
      async models(_input, context) {
        if (host.magpie && !context?.local && String(process.env.MAGPIE_ADDR ?? "").trim()) {
          await routingGroups.refresh()
        }
        return staticModels(context?.auth, pluginOptions)
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  SDK,
  ICON,
  MODELS,
  staticModels,
}
