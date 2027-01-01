import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

import { BASE, RESPONSES_MODELS } from "./context.mjs"
import { createAliasStore } from "./continuity.mjs"
import { errorResponse } from "./http.mjs"
import { CODEX_UA, createLoader } from "./loader.mjs"
import { normalizeOptions } from "./options.mjs"
import { applyNodeProxyFromEnv } from "./proxy.mjs"

export const RUNTIME_VERSION = 1
export const DEFAULT_RUNTIME_HOST = "127.0.0.1"
const DEFAULT_RUNTIME_PORT = 3430
const HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "accept-encoding",
])
const RESPONSE_SKIP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length", "content-encoding",
])
const UPSTREAM_BASE = new URL(BASE)

function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0
}

function validateApiKey(value) {
  const key = String(value ?? "").trim()
  if (!key || /\s/.test(key) || /[\0\r\n]/.test(key)) {
    throw new Error("Pirten API key must be a single non-empty token without whitespace")
  }
  return key
}

export function readPirtenApiKeyFile(filePath) {
  const rawPath = String(filePath || "").trim()
  if (!rawPath) throw new Error("Pirten API key file path is required")
  const abs = resolve(rawPath)
  if (!existsSync(abs)) {
    throw new Error(`worker_account_binding_not_ready: Pirten API key file not found: ${abs}`)
  }
  let raw
  try {
    raw = readFileSync(abs, "utf8")
  } catch (error) {
    throw new Error(`worker_account_binding_not_ready: cannot read Pirten API key file ${abs}: ${error?.message || error}`)
  }
  return validateApiKey(raw)
}

export function inspectPirtenApiKey(apiKey) {
  const key = validateApiKey(apiKey)
  return {
    keyHint: key.slice(-4).toLowerCase(),
    keyFingerprint: createHash("sha256").update(key).digest("hex").slice(0, 12),
  }
}

export function resolvePirtenApiKeyBinding({
  apiKey = "",
  apiKeyFile = "",
  accountId = "",
  profile = "",
  env = process.env,
  now = Date.now,
} = {}) {
  let file = String(apiKeyFile || "").trim()
  let key = String(apiKey || "").trim()
  if (file) {
    file = resolve(file)
    key = readPirtenApiKeyFile(file)
  } else if (!key && nonempty(env?.PIRTEN_API_KEY)) {
    key = validateApiKey(env.PIRTEN_API_KEY)
  }
  if (!key) {
    throw new Error(
      "worker_account_binding_not_ready: standalone runtime requires --api-key-file, account apiKeyFile, or PIRTEN_API_KEY",
    )
  }
  const { keyHint, keyFingerprint } = inspectPirtenApiKey(key)
  const normalizedAccount = String(accountId || "").trim().toLowerCase()
  if (/^[a-z0-9_-]{4}$/.test(normalizedAccount) && keyHint !== normalizedAccount) {
    throw new Error(
      `worker_account_binding_mismatch: key suffix …${keyHint} does not match configured account "${normalizedAccount}"`,
    )
  }
  const exhausted = typeof now === "function" ? now() : now
  return {
    apiKey: key,
    binding: {
      mode: "standalone",
      provider: "pirten",
      apiKeyFile: file,
      keyHint,
      keyFingerprint,
      accountId: normalizedAccount || keyHint,
      ...(nonempty(profile) ? { profile: String(profile).trim() } : {}),
      checkedAt: new Date(exhausted).toISOString(),
    },
  }
}

export function standaloneCodexModel(model = "") {
  return String(model || "").trim().replace(/^(?:pirten-longrun|pirten-2|pirten)\//i, "") || "gpt-6.3-astra"
}

function loopbackOrigin(host, port) {
  const listenHost = String(host || DEFAULT_RUNTIME_HOST).trim()
  const connectHost = ["0.0.0.0", "::", "[::]"].includes(listenHost)
    ? "127.0.0.1"
    : listenHost.includes(":") && !listenHost.startsWith("[")
      ? `[${listenHost}]`
      : listenHost
  return { listenHost, origin: `http://${connectHost}:${port}` }
}

function bearerToken(headers) {
  const raw = headers instanceof Headers ? headers.get("authorization") : headers?.authorization
  const match = /^Bearer\s+(.+)$/i.exec(String(raw || "").trim())
  return match ? match[1].trim() : ""
}

function requestHeaders(req) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers || {})) {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower) || value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, String(item))
    } else {
      headers.set(name, String(value))
    }
  }
  return headers
}

async function readRequestBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > 64 * 1024 * 1024) {
      const error = new Error("request body exceeds 64 MiB")
      error.status = 413
      throw error
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function upstreamUrlFor(pathname, search = "") {
  const decoded = decodeURIComponent(pathname)
  let suffix = ""
  if (decoded === "/responses" || decoded === "/v1/responses" || decoded === "/backend-api/codex/responses") {
    suffix = "/responses"
  } else if (decoded === "/responses/compact" || decoded === "/v1/responses/compact" || decoded === "/backend-api/codex/responses/compact") {
    suffix = "/responses/compact"
  } else if (decoded.startsWith("/v1/")) {
    suffix = decoded.slice("/v1".length)
  } else if (decoded.startsWith("/backend-api/codex/")) {
    suffix = `/v1/${decoded.slice("/backend-api/codex/".length)}`
  } else {
    return ""
  }
  return new URL(`${UPSTREAM_BASE.pathname.replace(/\/+$/, "")}${suffix}${search}`, UPSTREAM_BASE.origin)
}

function isModelsPath(pathname) {
  return ["/models", "/v1/models", "/backend-api/codex/models"].includes(decodeURIComponent(pathname))
}

function modelsPayload() {
  return {
    object: "list",
    data: RESPONSES_MODELS.map(([id]) => ({
      id,
      object: "model",
      created: 0,
      owned_by: "pirten",
    })),
  }
}

function writeJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload))
  res.statusCode = status
  res.setHeader("content-type", "application/json; charset=utf-8")
  res.setHeader("content-length", String(body.length))
  res.end(body)
}

async function writeResponse(res, response) {
  res.statusCode = response.status
  for (const [name, value] of response.headers) {
    if (!RESPONSE_SKIP_HEADERS.has(name.toLowerCase())) res.setHeader(name, value)
  }
  if (!response.body || response.status === 204 || response.status === 304) {
    res.end()
    return
  }
  await pipeline(Readable.fromWeb(response.body), res)
}

export function createPirtenRuntime({
  apiKey = "",
  apiKeyFile = "",
  stateDir,
  options = {},
  summaryEndpoint = null,
  summaryAuthorization = "",
  env = process.env,
  store = null,
} = {}) {
  applyNodeProxyFromEnv({ env })
  const resolved = resolvePirtenApiKeyBinding({ apiKey, apiKeyFile, env })
  const runtimeOptions = normalizeOptions({
    strictAccountBinding: false,
    ...options,
    autoDiscoverAccountProfiles: false,
  })
  const aliasStore = store || createAliasStore({ stateDir: stateDir || undefined })
  const loader = createLoader({
    store: aliasStore,
    options: runtimeOptions,
    summaryEndpoint: summaryEndpoint ?? null,
    summaryAuthorization,
  })
  return {
    store: aliasStore,
    options: runtimeOptions,
    binding: resolved.binding,
    getLoader: () => loader,
  }
}

export async function startPirtenRuntimeServer({
  host = DEFAULT_RUNTIME_HOST,
  port = DEFAULT_RUNTIME_PORT,
  apiKey = "",
  apiKeyFile = "",
  clientToken = "",
  allowClientKey = false,
  stateDir,
  options = {},
  env = process.env,
  summaryEndpoint = null,
  summaryAuthorization = "",
} = {}) {
  applyNodeProxyFromEnv({ env })
  let staticKey = String(apiKey || "").trim()
  let binding = null
  if (!staticKey && nonempty(apiKeyFile)) {
    const resolved = resolvePirtenApiKeyBinding({ apiKeyFile, env })
    staticKey = resolved.apiKey
    binding = resolved.binding
  } else if (!staticKey && !allowClientKey && nonempty(env?.PIRTEN_API_KEY)) {
    staticKey = validateApiKey(env.PIRTEN_API_KEY)
  }
  if (!staticKey && !allowClientKey) {
    throw new Error("standalone runtime requires an API key (apiKey/apiKeyFile/PIRTEN_API_KEY) or allowClientKey=true")
  }
  if (staticKey) {
    staticKey = validateApiKey(staticKey)
    binding = inspectPirtenApiKey(staticKey)
    binding = {
      mode: "standalone",
      provider: "pirten",
      apiKeyFile: apiKeyFile ? resolve(String(apiKeyFile)) : "",
      ...binding,
    }
  }
  const token = staticKey
    ? String(clientToken || ("pirten-local-" + randomBytes(24).toString("base64url")))
    : ""
  const runtimeOptions = normalizeOptions({
    strictAccountBinding: false,
    ...options,
    autoDiscoverAccountProfiles: false,
  })
  const aliasStore = createAliasStore({ stateDir: stateDir || undefined })
  const loaders = new Map()

  const loaderFor = async (requestToken) => {
    const key = staticKey || validateApiKey(requestToken)
    const fingerprint = createHash("sha256").update(key).digest("hex")
    let pending = loaders.get(fingerprint)
    if (!pending) {
      const loader = createLoader({
        store: aliasStore,
        options: runtimeOptions,
        summaryEndpoint: summaryEndpoint ?? null,
        summaryAuthorization,
      })
      pending = loader(async () => ({ type: "api", key }))
      loaders.set(fingerprint, pending)
    }
    return pending
  }

  const server = createServer(async (req, res) => {
    const controller = new AbortController()
    res.on("close", () => {
      if (!res.writableEnded) controller.abort()
    })
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1")
      if (req.method === "GET" && url.pathname === "/health") {
        writeJson(res, 200, {
          ok: true,
          service: "pirten-runtime",
          version: RUNTIME_VERSION,
          mode: staticKey ? "fixed-key" : "client-key",
          ...(binding?.keyHint ? { keyHint: binding.keyHint } : {}),
        })
        return
      }
      if (req.method === "GET" && isModelsPath(url.pathname)) {
        if (staticKey && bearerToken(req.headers) !== token) {
          await writeResponse(res, errorResponse("Invalid local runtime token.", 401, "sign_in_required"))
          return
        }
        writeJson(res, 200, modelsPayload())
        return
      }
      const upstreamUrl = upstreamUrlFor(url.pathname, url.search)
      if (!upstreamUrl) {
        await writeResponse(res, errorResponse("Pirten runtime route not found.", 501, "not_implemented"))
        return
      }
      const incomingBearer = bearerToken(req.headers)
      if (staticKey && incomingBearer !== token) {
        await writeResponse(res, errorResponse("Invalid local runtime token.", 401, "sign_in_required"))
        return
      }
      if (!staticKey && !incomingBearer) {
        await writeResponse(res, errorResponse("Authorization: Bearer <Pirten API key> is required.", 401, "sign_in_required"))
        return
      }
      if (!staticKey) {
        try {
          validateApiKey(incomingBearer)
        } catch {
          await writeResponse(res, errorResponse("Authorization bearer token is invalid.", 401, "sign_in_required"))
          return
        }
      }
      const runtimeLoader = await loaderFor(incomingBearer)
      const headers = requestHeaders(req)
      if (!headers.has("user-agent")) headers.set("user-agent", CODEX_UA)
      if (staticKey) headers.delete("authorization")
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readRequestBody(req)
      const response = await runtimeLoader.fetch(upstreamUrl, {
        method: req.method || "POST",
        headers,
        ...(body ? { body } : {}),
        signal: controller.signal,
      })
      await writeResponse(res, response)
    } catch (error) {
      if (controller.signal.aborted || res.destroyed) return
      if (res.headersSent) {
        res.destroy()
        return
      }
      const status = Number.isInteger(error?.status) ? error.status : 500
      await writeResponse(
        res,
        errorResponse(
          String(error?.message || "standalone runtime error").slice(0, 800),
          status,
          status === 413 ? "invalid_request" : "internal_error",
        ),
      )
    }
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen)
    server.listen(Number(port), host, () => {
      server.off("error", rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  const actualPort = Number(address?.port) || Number(port)
  const { listenHost, origin } = loopbackOrigin(host, actualPort)
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await new Promise((resolveClose) => {
      server.close(() => resolveClose())
      server.closeAllConnections?.()
    })
  }
  return {
    server,
    version: RUNTIME_VERSION,
    host: listenHost,
    port: actualPort,
    url: origin,
    origin,
    clientToken: token,
    mode: staticKey ? "fixed-key" : "client-key",
    apiKeyHint: binding?.keyHint || "",
    apiKeyFingerprint: binding?.keyFingerprint || "",
    close,
  }
}
