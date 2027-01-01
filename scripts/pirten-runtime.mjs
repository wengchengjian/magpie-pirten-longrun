#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import {
  DEFAULT_RUNTIME_HOST,
  RUNTIME_VERSION,
  resolvePirtenApiKeyBinding,
  startPirtenRuntimeServer,
} from "../src/runtime.mjs"

function usage() {
  return [
    "Usage:",
    "  node scripts/pirten-runtime.mjs --api-key-file <file> [--host 127.0.0.1] [--port 3430] [--state-dir <dir>] [--options-file <json>] [--json]",
    "  node scripts/pirten-runtime.mjs --client-keys [--host 127.0.0.1] [--port 3430] [--state-dir <dir>] [--options-file <json>] [--json]",
    "",
    "固定 key 模式：启动一个本地 Responses 运行时，客户端使用本地随机 token；上游 Pirten key 只由运行时读取。",
    "客户端 key 模式（--client-keys）：每个请求的 Authorization: Bearer <Pirten key> 就是该 Worker 自己的 key，可在共用运行时上并发跑多 Worker。",
    "也支持 PIRTEN_API_KEY 环境变量作为固定 key。",
  ].join("\n")
}

function parseArgs(argv) {
  const out = {
    help: false,
    json: false,
    clientKeys: false,
    host: DEFAULT_RUNTIME_HOST,
    port: 3430,
    apiKeyFile: "",
    stateDir: "",
    optionsFile: "",
    clientToken: "",
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const next = () => {
      const value = argv[++index]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      return value
    }
    if (arg === "-h" || arg === "--help") out.help = true
    else if (arg === "--json") out.json = true
    else if (arg === "--client-keys") out.clientKeys = true
    else if (arg === "--host") out.host = next()
    else if (arg === "--port") out.port = Number(next())
    else if (arg === "--api-key-file") out.apiKeyFile = resolve(next())
    else if (arg === "--state-dir") out.stateDir = resolve(next())
    else if (arg === "--options-file") out.optionsFile = resolve(next())
    else if (arg === "--client-token") out.clientToken = next()
    else throw new Error(`unknown option: ${arg}`)
  }
  if (!Number.isSafeInteger(out.port) || out.port < 0 || out.port > 65535) {
    throw new Error("--port must be an integer from 0 to 65535")
  }
  return out
}

function readOptions(file) {
  if (!file) return {}
  const parsed = JSON.parse(readFileSync(file, "utf8"))
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.options && typeof parsed.options === "object") {
    return parsed.options
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }
  const options = readOptions(args.optionsFile)
  let binding = null
  if (!args.clientKeys) {
    binding = resolvePirtenApiKeyBinding({
      apiKeyFile: args.apiKeyFile,
      env: process.env,
    }).binding
  }
  const server = await startPirtenRuntimeServer({
    host: args.host,
    port: args.port,
    apiKeyFile: args.apiKeyFile,
    clientToken: args.clientToken,
    allowClientKey: args.clientKeys,
    stateDir: args.stateDir || undefined,
    options,
  })
  const payload = {
    ok: true,
    version: RUNTIME_VERSION,
    url: server.url,
    baseUrl: `${server.url}/v1`,
    mode: server.mode,
    ...(server.mode === "fixed-key" ? { clientToken: server.clientToken } : {}),
    ...(binding ? { binding } : {}),
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else {
    process.stdout.write(`[pirten-runtime] ${payload.url} mode=${payload.mode}\n`)
    if (payload.clientToken) process.stdout.write(`  client auth token: ${payload.clientToken}\n`)
    if (payload.binding) process.stdout.write(`  upstream key: …${payload.binding.keyHint} (${payload.binding.keyFingerprint})\n`)
    process.stdout.write("  press Ctrl+C to stop\n")
  }
  const stop = async () => {
    await server.close()
    process.exit(0)
  }
  process.once("SIGINT", () => { void stop() })
  process.once("SIGTERM", () => { void stop() })
}

main().catch((error) => {
  process.stderr.write(`[pirten-runtime] ${String(error?.message || error).replace(/\s+/g, " ").slice(0, 800)}\n`)
  process.exit(1)
})
