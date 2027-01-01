import { spawnSync } from "node:child_process"
import * as nodeHttp from "node:http"

export const DEFAULT_NO_PROXY = "localhost,127.0.0.1,::1"

const isObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))
const WINDOWS_PROXY_TTL_MS = 60_000

export function normalizeProxyUrl(raw) {
  const value = String(raw || "").trim()
  if (!value) return ""
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`
}

function readWindowsSystemProxy() {
  if (process.platform !== "win32") return null
  const result = spawnSync("powershell.exe", [
    "-NoProfile",
    "-Command",
    "$p = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue; " +
      "if ($null -eq $p) { exit 0 }; " +
      "[pscustomobject]@{ ProxyEnable = [int]$p.ProxyEnable; ProxyServer = [string]$p.ProxyServer; ProxyOverride = [string]$p.ProxyOverride } | ConvertTo-Json -Compress",
  ], {
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  })
  if (result.status !== 0 || !String(result.stdout || "").trim()) return null
  try {
    const parsed = JSON.parse(String(result.stdout || "").trim())
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function createCachedProxyReader(reader, { ttlMs = WINDOWS_PROXY_TTL_MS, now = Date.now } = {}) {
  let loaded = false
  let loadedAt = 0
  let value = null
  return () => {
    const current = now()
    if (!loaded || current - loadedAt >= ttlMs) {
      loaded = true
      loadedAt = current
      value = reader()
    }
    return value
  }
}

const readCachedWindowsSystemProxy = createCachedProxyReader(readWindowsSystemProxy)

export function resolveProxyEnv({
  env = process.env,
  platform = process.platform,
  systemProxy = readCachedWindowsSystemProxy,
} = {}) {
  const read = (name) => String(env[name] || env[name.toLowerCase()] || "").trim()
  let httpProxy = read("HTTP_PROXY")
  let httpsProxy = read("HTTPS_PROXY")
  const allProxy = read("ALL_PROXY")
  if (!httpProxy) httpProxy = allProxy
  if (!httpsProxy) httpsProxy = allProxy
  let noProxy = read("NO_PROXY")
  if (!httpProxy && !httpsProxy && platform === "win32" && typeof systemProxy === "function") {
    const proxy = systemProxy()
    if (proxy && Number(proxy.ProxyEnable) === 1) {
      const raw = String(proxy.ProxyServer || "").trim()
      if (raw.includes("=")) {
        const map = new Map(raw.split(";").map((part) => {
          const at = part.indexOf("=")
          return at > 0 ? [part.slice(0, at).trim().toLowerCase(), normalizeProxyUrl(part.slice(at + 1))] : ["", ""]
        }))
        httpProxy = map.get("http") || ""
        httpsProxy = map.get("https") || map.get("http") || ""
      } else if (raw) {
        httpProxy = normalizeProxyUrl(raw)
        httpsProxy = httpProxy
      }
      if (!noProxy && proxy.ProxyOverride) {
        noProxy = String(proxy.ProxyOverride)
          .split(";")
          .map((item) => item.trim().replace(/^<local>$/i, "localhost"))
          .filter(Boolean)
          .join(",")
      }
    }
  }
  noProxy = noProxy || DEFAULT_NO_PROXY
  return { httpProxy, httpsProxy, allProxy, noProxy }
}

export function proxyEnvFor(env = process.env) {
  const proxy = resolveProxyEnv({ env, platform: process.platform })
  const hasExplicitNoProxy = Boolean(String(env.NO_PROXY || env.no_proxy || "").trim())
  return {
    ...env,
    ...(proxy.httpProxy ? { HTTP_PROXY: proxy.httpProxy, http_proxy: proxy.httpProxy } : {}),
    ...(proxy.httpsProxy ? { HTTPS_PROXY: proxy.httpsProxy, https_proxy: proxy.httpsProxy } : {}),
    ...(proxy.allProxy ? { ALL_PROXY: proxy.allProxy, all_proxy: proxy.allProxy } : {}),
    ...(!hasExplicitNoProxy && (proxy.httpProxy || proxy.httpsProxy) ? { NO_PROXY: proxy.noProxy, no_proxy: proxy.noProxy } : {}),
  }
}

export function applyNodeProxyFromEnv({
  env = process.env,
  platform = process.platform,
  systemProxy,
  setGlobalProxy = nodeHttp.setGlobalProxyFromEnv,
} = {}) {
  const proxy = resolveProxyEnv({ env, platform, systemProxy })
  if (!proxy.httpProxy && !proxy.httpsProxy) return false
  if (typeof setGlobalProxy !== "function") return false
  const values = {
    ...(proxy.httpProxy ? { HTTP_PROXY: proxy.httpProxy } : {}),
    ...(proxy.httpsProxy ? { HTTPS_PROXY: proxy.httpsProxy } : {}),
    ...(proxy.allProxy ? { ALL_PROXY: proxy.allProxy } : {}),
    ...(proxy.noProxy ? { NO_PROXY: proxy.noProxy } : {}),
  }
  const saved = new Map()
  try {
    for (const [key, value] of Object.entries(values)) {
      saved.set(key, process.env[key])
      process.env[key] = value
    }
    setGlobalProxy()
    return true
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}
