import { BASE, ICON, MODELS, PROVIDER, PROVIDER_NAME, SDK, staticModels } from "./src/context.mjs"
import { createAliasStore } from "./src/continuity.mjs"
import { createLoader } from "./src/loader.mjs"

export const MagpiePirtenLongRunPlugin = async (_ctx = {}, options = {}) => {
  const stateDir = typeof options?.stateDir === "string" && options.stateDir.trim() ? options.stateDir : undefined
  const store = createAliasStore({
    ...(stateDir ? { stateDir } : {}),
    ...(Number.isSafeInteger(options?.rotateEvery) ? { rotateEvery: options.rotateEvery } : {}),
  })
  const loader = createLoader({ store, options })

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
      if (!current.models || Object.keys(current.models).length === 0) current.models = staticModels()
      cfg.provider[PROVIDER] = current
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      methods: [
        {
          type: "api",
          label: "Pirten API key",
          placeholder: "sk-…",
        },
      ],
      loader,
    },

    provider: {
      id: PROVIDER,
      localModels: true,
      async models() {
        return staticModels()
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
