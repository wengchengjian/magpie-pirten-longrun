// 共享上下文 —— 框里所有小插头都读这一份
//
// ⚠ 改这里，不要改各个 hook 文件里的常量。
//   针脚模块只关心「怎么填这一个针脚」，厂商信息全在这儿。

/** 厂商 id：agent 用 `<id>/<model>` 命名，改完全世界都要跟着改 */
export const PROVIDER = "pirten-longrun"

/** 卡片上显示的供应商名：必须 <中文> <English>，英文照抄厂商官方品牌写法 */
export const PROVIDER_NAME = "Magpie Pirten 长程 LongRun"

/** 上游 API 基址 */
export const BASE = "https://free.pirten.com/v1"
export const NEON_BASE = new URL("/v1beta", BASE).href
export const NEON_ID = "gemini-4-neon-high"

export function isNeonAuth(auth) {
  return auth?.metadata?.pirtenGroup === "gemini"
}

/**
 * 决定 API 形状，别乱选：
 *   @ai-sdk/anthropic         → Anthropic Messages  /messages
 *   @ai-sdk/openai            → OpenAI Responses    /responses
 *   @ai-sdk/google            → Gemini              /models/<id>:streamGenerateContent
 *   @ai-sdk/openai-compatible → Chat completions    /chat/completions
 */
export const SDK = "@ai-sdk/openai"

/** api_key 只活几分钟/几小时时，提前多久换 */
export const REFRESH_LEAD_MS = 5 * 60_000

/**
 * 图标 —— **两处必须一致**，缺一份就有地方显示灰方块：
 *   auth.icon（本文件导出，hooks/methods 用）→ 供应商列表那一行、用量概览的卡
 *   package.json 的 magpie.icon            → 插件列表那一行、插件详情页左上角
 * 见 HOOKS.md「插件自己的图标」。
 */
export const ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48cmVjdCB3aWR0aD0iMTI4IiBoZWlnaHQ9IjEyOCIgcng9IjI4IiBmaWxsPSIjMTcyNTU0Ii8+PGcgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjOTNjNWZkIiBzdHJva2Utd2lkdGg9IjEwIiBzdHJva2UtbGluZWNhcD0icm91bmQiPjxwYXRoIGQ9Ik0zMCA0NWg1OGExOCAxOCAwIDAgMSAwIDM2SDQwYTE3IDE3IDAgMCAwIDAgMzRoNTgiLz48cGF0aCBkPSJNNzQgMzBsMTYgMTUtMTYgMTUiLz48L2c+PC9zdmc+"

// ── 模型表 ────────────────────────────────────────────────────────────
//
export const GPT_CONTEXT = 250_000
export const GEMINI_CONTEXT = 1_000_000
export const DEFAULT_INPUT_BUDGET = GPT_CONTEXT * 0.85

/** [id, 显示名, 上下文窗口, 最大输出, reasoning 档位] */
export const RESPONSES_MODELS = [
  ["gpt-6.3-astra", "GPT-6.3 Astra", GPT_CONTEXT, 128_000, ["low", "medium", "high", "xhigh", "max", "persistent"]],
  ["gpt-6.2-sol", "GPT-6.2 Sol", GPT_CONTEXT, 128_000, ["low", "medium", "high", "xhigh", "max"]],
]

export const MODELS = [
  ...RESPONSES_MODELS,
  [NEON_ID, "Gemini 4 Neon High", GEMINI_CONTEXT, 65_536, []],
]

/** 未登录时展示完整目录，登录后只列当前密钥分组。 */
export function staticModels(auth, options = {}) {
  const out = {}
  for (const [id, name, defaultContext, output, efforts] of MODELS) {
    const neon = id === NEON_ID
    if (auth && neon !== isNeonAuth(auth)) continue
    const context = (neon ? options.geminiContextTokens : options.gptContextTokens) ?? defaultContext
    const url = neon ? NEON_BASE : BASE
    const npm = neon ? "@ai-sdk/google" : SDK
    out[id] = {
      id,
      name,
      api: { id, url, npm },
      provider: { npm, api: url },
      status: "active",
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context, input: context, output: Math.min(context, output) },
      reasoning: true,
      attachment: false,
      tool_call: true,
      ...(!neon && { multiAgentVersion: "v1" }),
      // config 钩子的静态模型走 modalities；capabilities.input 是 provider.models 路径的字段。
      // 两个都写，避免「只写 capabilities 而 config 路径读不到模态」。
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        temperature: true,
        reasoning: true,
        toolcall: true,
        attachment: false,
        // HOOKS 十一之三：五个模态键必须显式写布尔（省略 image ≠ text）
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true },
      },
      ...(efforts?.length ? { variants: Object.fromEntries(efforts.map((e) => [e, {}])) } : {}),
    }
  }
  return out
}

/** 框里所有小插头拿到的同一份上下文 */
export const ctx = { PROVIDER, PROVIDER_NAME, BASE, SDK, ICON, REFRESH_LEAD_MS, MODELS, staticModels }
