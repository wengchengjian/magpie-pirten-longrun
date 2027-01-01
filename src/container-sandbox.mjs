import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { freemem, homedir } from "node:os"
import { dirname, join, parse, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveProxyEnv } from "./proxy.mjs"

export const DEFAULT_SANDBOX_IMAGE = "pirten-longrun-sandbox:latest"
export const DEFAULT_DOCKERFILE = fileURLToPath(new URL("../docker/pirten-sandbox.Dockerfile", import.meta.url))
export const CONTAINER_WORKDIR = "/workspace"
export const CONTAINER_CODEX_HOME = "/home/sandbox/.codex"
export const CONTAINER_HOST_CODEX_HOME = "/home/sandbox/.codex-host"
export const CONTAINER_CONTEXT_MODE_DATA_DIR = `${CONTAINER_CODEX_HOME}/context-mode-data`
export const CONTAINER_RTK_DB_PATH = `${CONTAINER_CODEX_HOME}/rtk/history.db`
export const CONTAINER_INTERNAL_NETWORK = "pirten-sandbox-internal"
export const CONTAINER_MODEL_PROXY_PORT = 18765
export const CONTAINER_MODEL_PROXY_SCRIPT = fileURLToPath(new URL("./sandbox-model-proxy.mjs", import.meta.url))
export const ISOLATION_MODES = Object.freeze(["container", "host", "off"])
export const CONTAINER_ENGINES = Object.freeze(["auto", "podman", "docker"])

const DEFAULT_GATEWAY_PORT = 3425
const DEFAULT_MEMORY = "4g"
const DEFAULT_CPUS = "2"
const DEFAULT_PIDS_LIMIT = 256
const WORKSPACE_VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const CONTAINER_HOOKS_FILE = `${CONTAINER_CODEX_HOME}/hooks.json`
const CONTEXT_MODE_HOOK_COMMAND = '"/usr/local/bin/node" "/usr/local/lib/node_modules/context-mode/hook.mjs" --agent codex'
const CONTAINER_CODEX_HOOKS = Object.freeze({
  PreToolUse: [
    { matcher: "Bash", hooks: [{ type: "command", command: "rtk hook codex" }] },
    {
      matcher: "^(Bash|apply_patch|mcp__context_mode__ctx_.*)$",
      hooks: [{ type: "command", command: CONTEXT_MODE_HOOK_COMMAND, timeout: 5 }],
    },
  ],
  PostToolUse: [
    {
      matcher: "^(Bash|apply_patch|mcp__context_mode__ctx_.*)$",
      hooks: [{ type: "command", command: CONTEXT_MODE_HOOK_COMMAND, timeout: 5 }],
    },
  ],
  SessionStart: [
    { hooks: [{ type: "command", command: CONTEXT_MODE_HOOK_COMMAND, timeout: 5 }] },
  ],
  UserPromptSubmit: [
    { hooks: [{ type: "command", command: CONTEXT_MODE_HOOK_COMMAND, timeout: 5 }] },
  ],
})

const CODEX_HOME_FUNCTIONS_SH = `
stage_codex_home() {
  mkdir -p "$CODEX_HOME/sessions"
  for file in config.toml auth.json magpie-models.json; do
    if [ -f "$CODEX_HOST_HOME/$file" ]; then
      cp "$CODEX_HOST_HOME/$file" "$CODEX_HOME/$file"
    fi
  done
  for dir in sessions archived_sessions context-mode-data rtk; do
    if [ -d "$CODEX_HOST_HOME/$dir" ]; then
      mkdir -p "$CODEX_HOME/$dir"
      cp -R "$CODEX_HOST_HOME/$dir/." "$CODEX_HOME/$dir/"
    fi
  done
}
sync_codex_home() {
  for dir in sessions archived_sessions context-mode-data rtk; do
    if [ -d "$CODEX_HOME/$dir" ]; then
      rm -rf "$CODEX_HOST_HOME/$dir"
      mkdir -p "$CODEX_HOST_HOME/$dir"
      cp -R "$CODEX_HOME/$dir/." "$CODEX_HOST_HOME/$dir/"
    fi
  done
}
`

const CODEX_RUN_WRAPPER_SH = `set -eu
${CODEX_HOME_FUNCTIONS_SH}
stage_codex_home
set +e
"$@"
status=$?
sync_codex_home
sync_status=$?
if [ "$status" -ne 0 ]; then exit "$status"; fi
exit "$sync_status"
`

const CODEX_EXEC_WRAPPER_SH = `set -u
${CODEX_HOME_FUNCTIONS_SH}
set +e
"$@"
status=$?
sync_codex_home
sync_status=$?
if [ "$status" -ne 0 ]; then exit "$status"; fi
exit "$sync_status"
`

const CODEX_SESSION_WRAPPER_SH = `set -eu
${CODEX_HOME_FUNCTIONS_SH}
stage_codex_home
trap 'exit 0' TERM INT
while :; do sleep 3600; done
`

const EXACT_SENSITIVE_ENV_KEYS = new Set([
  "CODEX_CI",
  "CODEX_SESSION_ID",
  "CODEX_THREAD_ID",
  "CODEX_TOOL_CALL_ID",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "T3CODE_THREAD_ID",
  "T3CODE_CLI_PATH",
  "T3CODE_DESKTOP_HOST_SCOPE",
  "BROWSER_USE_ACCESS_EXECUTOR_ID",
  "BROWSER_USE_ACCESS_PIPE_PATH",
  "BROWSER_USE_ACCESS_VERIFYING_IDENTITY",
  "SKY_CUA_NATIVE_PIPE",
  "SKY_CUA_NATIVE_PIPE_DIRECTORY",
  "CODEX_WINDOWS_REGISTERED_CORE",
  "CODEX_CLI_PATH",
  "CODEX_MANAGED_BY_PNPM",
  "CODEX_MANAGED_PACKAGE_ROOT",
  "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS",
  "CODEX_VERSION",
  "ELECTRON_RUN_AS_NODE",
  "PIRTEN_AUTH_TOKEN",
  "PIRTEN_AUTH_TOKEN_FILE",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "KUBECONFIG",
])

const SENSITIVE_ENV_PATTERN =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|COOKIE|CREDENTIAL|CLIENT_SECRET|BEARER|PAT)(?:$|_)|^(?:AWS|AZURE|GCP|GOOGLE_CLOUD|OPENAI|ANTHROPIC|GEMINI|CLAUDE|MAGPIE|PIRTEN|SSH|DOCKER|KUBE|HELM|VAULT|STRIPE|TWILIO|SLACK|DISCORD|TELEGRAM|HF|HUGGINGFACE)_/i

const DANGEROUS_WORKSPACE_FILES = [
  ".env",
  ".env.local",
  ".env.production",
  "id_rsa",
  "id_ed25519",
  ".npmrc",
]
const NPMRC_AUTH_RE = /(?:^|\n)\s*(?:(?:\/\/[^\s=]+:)?(?:_authToken|_auth|username|password|email)\s*=)|:\/\/[^/\s:@]+:[^/\s@]+@/i

function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0
}

function isSensitiveNpmrc(filePath) {
  try {
    return NPMRC_AUTH_RE.test(readFileSync(filePath, "utf8"))
  } catch {
    return true
  }
}

export function normalizeIsolationMode(value, fallback = "off") {
  const raw = String(value ?? fallback).trim().toLowerCase()
  if (!ISOLATION_MODES.includes(raw)) {
    throw new Error(`--isolation must be one of ${ISOLATION_MODES.join(", ")}; got "${value}"`)
  }
  return raw
}

export function normalizeContainerEngine(value, fallback = "auto") {
  const raw = String(value ?? fallback).trim().toLowerCase()
  if (!CONTAINER_ENGINES.includes(raw)) {
    throw new Error(`--container-engine must be one of ${CONTAINER_ENGINES.join(", ")}; got "${value}"`)
  }
  return raw
}

export function deepSanitizeEnv(env = process.env, { isolatedCodexHome = "", isolatedTmpDir = "" } = {}) {
  const cleaned = {}
  for (const [key, value] of Object.entries(env || {})) {
    if (value === undefined) continue
    if (EXACT_SENSITIVE_ENV_KEYS.has(key)) continue
    if (SENSITIVE_ENV_PATTERN.test(key)) continue
    cleaned[key] = value
  }
  cleaned.GIT_TERMINAL_PROMPT = "0"
  cleaned.GIT_CONFIG_NOSYSTEM = "1"
  cleaned.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null"
  cleaned.GIT_AUTHOR_NAME = "sandbox"
  cleaned.GIT_AUTHOR_EMAIL = "sandbox@example.com"
  cleaned.GIT_COMMITTER_NAME = "sandbox"
  cleaned.GIT_COMMITTER_EMAIL = "sandbox@example.com"
  if (nonempty(isolatedCodexHome)) cleaned.CODEX_HOME = resolve(isolatedCodexHome)
  if (nonempty(isolatedTmpDir)) {
    const tmpAbs = resolve(isolatedTmpDir)
    cleaned.TMP = tmpAbs
    cleaned.TEMP = tmpAbs
    cleaned.TMPDIR = tmpAbs
  }
  return cleaned
}

export function validateIsolationWorkspace(cwd, { allowSensitiveFiles = false } = {}) {
  const abs = resolve(String(cwd || ""))
  const root = parse(abs).root
  const home = resolve(homedir())
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p)
  const absNorm = norm(abs)
  const rootNorm = norm(root)
  const homeNorm = norm(home)

  if (absNorm === rootNorm) {
    throw new Error(`Refusing to mount filesystem root "${abs}" into an isolated sandbox`)
  }
  if (absNorm === homeNorm) {
    throw new Error(`Refusing to mount user home directory "${abs}" into an isolated sandbox`)
  }
  const forbiddenSegments = [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".codex"),
    join(home, ".config"),
  ].map(norm)
  for (const forbidden of forbiddenSegments) {
    if (absNorm === forbidden || absNorm.startsWith(forbidden + (process.platform === "win32" ? "\\" : "/"))) {
      throw new Error(`Refusing to mount sensitive host directory "${abs}" into an isolated sandbox`)
    }
  }
  if (!allowSensitiveFiles && existsSync(abs)) {
    for (const file of DANGEROUS_WORKSPACE_FILES) {
      const filePath = join(abs, file)
      if (existsSync(filePath) && !(file === ".npmrc" && !isSensitiveNpmrc(filePath))) {
        throw new Error(
          `Refusing to run isolated Pirten task in "${abs}": found potentially sensitive file "${file}". ` +
          `Use a clean public repository directory.`,
        )
      }
    }
  }
  return abs
}

export function resolveGatewayPort(env = process.env) {
  const raw = String(env?.MAGPIE_ADDR || "").trim()
  if (raw) {
    try {
      const target = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`)
      const port = Number(target.port)
      if (Number.isSafeInteger(port) && port > 0 && port <= 65535) return port
    } catch {}
  }
  return DEFAULT_GATEWAY_PORT
}

export function gatewayHostForEngine(engine) {
  return engine === "podman" ? "host.containers.internal" : "host.docker.internal"
}

export function rewriteLoopbackProxyForContainer(proxyUrl, engine) {
  const raw = String(proxyUrl || "").trim()
  if (!raw) return ""
  try {
    const parsed = new URL(raw)
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase()
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
      parsed.hostname = gatewayHostForEngine(engine)
      return parsed.toString().replace(/\/+$/, "")
    }
    return raw
  } catch {
    return raw
  }
}

export function resolveContainerProxyEnv({ engine = "podman", env = process.env, platform = process.platform, systemProxy } = {}) {
  const detected = resolveProxyEnv({ env, platform, ...(systemProxy ? { systemProxy } : {}) })
  const httpProxy = rewriteLoopbackProxyForContainer(detected.httpProxy, engine)
  const httpsProxy = rewriteLoopbackProxyForContainer(detected.httpsProxy || detected.httpProxy, engine)
  const gatewayHost = gatewayHostForEngine(engine)
  const noProxySet = new Set(["localhost", "127.0.0.1", "host.containers.internal", "host.docker.internal", gatewayHost])
  for (const part of String(detected.noProxy || "").split(",")) {
    const cleaned = part.trim()
    if (cleaned) noProxySet.add(cleaned)
  }
  return {
    httpProxy,
    httpsProxy,
    noProxy: [...noProxySet].join(","),
  }
}

function snakeCaseEvent(name) {
  let out = ""
  for (const ch of name) {
    const upper = ch >= "A" && ch <= "Z"
    out += upper ? (out === "" ? "" : "_") + ch.toLowerCase() : ch
  }
  return out
}

function sortObjectKeys(value) {
  if (Array.isArray(value)) return value.map(sortObjectKeys)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortObjectKeys(value[key])]))
}

function hookTrustHash(eventName, group, hook) {
  const timeoutFallback = eventName === "SessionEnd" || eventName === "Interrupt" ? 1 : 600
  const rawTimeout = Number(hook.timeout)
  const timeout = Number.isFinite(rawTimeout) && rawTimeout >= 1
    ? (eventName === "SessionEnd" || eventName === "Interrupt" ? Math.min(3, rawTimeout) : rawTimeout)
    : timeoutFallback
  const identity = {
    event_name: snakeCaseEvent(eventName),
    hooks: [{ ...hook, timeout, async: false }],
  }
  if (group.matcher !== undefined) identity.matcher = group.matcher
  return `sha256:${createHash("sha256").update(JSON.stringify(sortObjectKeys(identity))).digest("hex")}`
}

function containerHookTrustTomlLines() {
  const lines = []
  for (const [eventName, groups] of Object.entries(CONTAINER_CODEX_HOOKS)) {
    groups.forEach((group, groupIndex) => {
      group.hooks.forEach((hook, hookIndex) => {
        const key = `${CONTAINER_HOOKS_FILE}:${snakeCaseEvent(eventName)}:${groupIndex}:${hookIndex}`
        lines.push(`[hooks.state.${JSON.stringify(key)}]`)
        lines.push(`trusted_hash = ${JSON.stringify(hookTrustHash(eventName, group, hook))}`)
        lines.push("")
      })
    })
  }
  return lines
}

export function buildMinimalCodexConfigToml({
  gatewayBaseOrigin,
  sandboxMode = "workspace-write",
  model = "pirten-longrun/gpt-6.3-astra",
  includeModelCatalog = false,
  hostWindows = false,
  containerIsolation = false,
  providerId = "magpie",
} = {}) {
  const isReadOnly = sandboxMode === "read-only"
  // On Windows host (non-container), Codex CLI's unelevated restricted-token sandbox works for
  // read-only tasks, whereas workspace-write fails on git repos ("split writable root sets").
  // Container callers opt into danger-full-access because the outer container supplies isolation.
  const safeSandbox = containerIsolation
    ? "danger-full-access"
    : (isReadOnly ? "read-only" : (hostWindows ? "danger-full-access" : "workspace-write"))
  const origin = String(gatewayBaseOrigin || `http://127.0.0.1:${DEFAULT_GATEWAY_PORT}`).replace(/\/+$/, "")
  const provider = String(providerId || "magpie").trim()
  if (!/^[a-z0-9_-]+$/i.test(provider)) throw new Error(`invalid Codex model provider id: ${providerId}`)
  const lines = [
    `model = ${JSON.stringify(model)}`,
    `model_provider = ${JSON.stringify(provider)}`,
    ...(includeModelCatalog ? ['model_catalog_json = "magpie-models.json"'] : []),
    'approval_policy = "never"',
    `sandbox_mode = ${JSON.stringify(safeSandbox)}`,
    'forced_login_method = "api"',
    'web_search = "disabled"',
    "agents.enabled = false",
    `skills.include_instructions = ${containerIsolation ? "true" : "false"}`,
    `openai_base_url = ${JSON.stringify(`${origin}/backend-api/codex`)}`,
    "",
    `[model_providers.${provider}]`,
    `name = ${JSON.stringify(provider)}`,
    'wire_api = "responses"',
    "requires_openai_auth = true",
    `base_url = ${JSON.stringify(`${origin}/v1`)}`,
    ...(hostWindows && isReadOnly ? ["", "[windows]", 'sandbox = "unelevated"'] : []),
    ...(containerIsolation ? [
      "",
      "[mcp_servers.context-mode]",
      'command = "/usr/local/bin/node"',
      'args = ["/usr/local/lib/node_modules/context-mode/server.mjs", "--agent", "codex"]',
      'env = { CODEX_HOME = "/home/sandbox/.codex" }',
      'default_tools_approval_mode = "approve"',
      'omit_tools_from = ["deferred"]',
      "",
      ...containerHookTrustTomlLines(),
    ] : []),
    "",
  ]
  return lines.join("\n")
}

function readHostMagpieApiKey(hostCodexHome) {
  const authPath = join(hostCodexHome, "auth.json")
  if (!existsSync(authPath)) return "magpie"
  try {
    const parsed = JSON.parse(readFileSync(authPath, "utf8"))
    const key = typeof parsed?.OPENAI_API_KEY === "string" ? parsed.OPENAI_API_KEY.trim() : ""
    return key || "magpie"
  } catch {
    return "magpie"
  }
}

export function readGatewayApiKeyFile(filePath) {
  const rawPath = String(filePath || "").trim()
  if (!rawPath) return ""
  const abs = resolve(rawPath)
  if (!existsSync(abs)) throw new Error(`gateway api key file not found: ${abs}`)
  const key = readFileSync(abs, "utf8").trim()
  if (!key || /\s/.test(key)) {
    throw new Error(`gateway api key file must contain exactly one non-empty key: ${abs}`)
  }
  return key
}

export function normalizeHostSandboxMode(sandbox, { platform = process.platform, isolation = "host" } = {}) {
  return platform === "win32" && isolation !== "off" && sandbox === "workspace-write"
    ? "danger-full-access"
    : sandbox
}

export function prepareIsolatedCodexHome({
  dir,
  gatewayBaseOrigin,
  hostCodexHome = join(homedir(), ".codex"),
  gatewayApiKey = "",
  sandboxMode = "workspace-write",
  model = "pirten-longrun/gpt-6.3-astra",
  hostWindows = false,
  containerIsolation = false,
  providerId = "magpie",
  includeHostModelCatalog = true,
} = {}) {
  const targetDir = resolve(String(dir || ""))
  mkdirSync(join(targetDir, "sessions"), { recursive: true })

  let includeModelCatalog = false
  const hostCatalog = join(hostCodexHome, "magpie-models.json")
  if (includeHostModelCatalog && existsSync(hostCatalog)) {
    try {
      copyFileSync(hostCatalog, join(targetDir, "magpie-models.json"))
      includeModelCatalog = true
    } catch {}
  }

  const configToml = buildMinimalCodexConfigToml({
    gatewayBaseOrigin,
    sandboxMode,
    model,
    includeModelCatalog,
    hostWindows,
    containerIsolation,
    providerId,
  })
  writeFileSync(join(targetDir, "config.toml"), configToml, { encoding: "utf8", mode: 0o600 })

  const authPath = join(targetDir, "auth.json")
  const apiKey = nonempty(gatewayApiKey) ? gatewayApiKey.trim() : readHostMagpieApiKey(hostCodexHome)
  writeFileSync(authPath, JSON.stringify({ OPENAI_API_KEY: apiKey }, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  })

  return {
    codexHome: targetDir,
    sessionsDir: join(targetDir, "sessions"),
    configPath: join(targetDir, "config.toml"),
  }
}

export function toContainerMountPath(hostPath, { platform = process.platform } = {}) {
  const raw = String(hostPath || "")
  if (platform !== "win32") return raw.startsWith("/") ? raw : resolve(raw)
  if (/^[A-Za-z]:[\\/]/.test(raw)) return raw.replace(/\\/g, "/")
  const abs = resolve(raw)
  // Podman / Docker on Windows accept forward-slash drive paths cleanly (e.g. F:/project/repo).
  return abs.replace(/\\/g, "/")
}

export function normalizeWorkspaceMounts(mounts = []) {
  if (!Array.isArray(mounts)) throw new Error("workspaceMounts must be an array")
  const seen = new Set()
  return mounts.map((mount) => {
    const name = String(mount?.name || mount?.source || "").trim()
    if (!WORKSPACE_VOLUME_NAME_RE.test(name)) {
      throw new Error(`invalid workspace volume name: "${name}"`)
    }
    const normalizedTarget = String(mount?.target || "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/\/+/g, "/")
      .replace(/\/$/, "")
    if (
      !normalizedTarget.startsWith(`${CONTAINER_WORKDIR}/`) ||
      normalizedTarget.split("/").includes("..")
    ) {
      throw new Error(`workspace mount target must be inside ${CONTAINER_WORKDIR}: "${mount?.target || ""}"`)
    }
    if (seen.has(normalizedTarget)) {
      throw new Error(`duplicate workspace mount target: ${normalizedTarget}`)
    }
    seen.add(normalizedTarget)
    return { name, target: normalizedTarget, readOnly: mount?.readOnly === true }
  })
}

function disableHostProxyArgs(engine) {
  return engine === "podman" ? ["--http-proxy=false"] : []
}

function buildContainerBaseArgs({
  engine = "podman",
  cwd,
  codexHomeDir,
  readOnly = false,
  network = "",
  injectProxy = true,
  workspaceMounts = [],
  memory = DEFAULT_MEMORY,
  cpus = DEFAULT_CPUS,
  pidsLimit = DEFAULT_PIDS_LIMIT,
  platform = process.platform,
  env = process.env,
  proxyEnv = null,
} = {}) {
  const workspaceMount = toContainerMountPath(cwd, { platform })
  const codexMount = toContainerMountPath(codexHomeDir, { platform })
  const mountMode = readOnly ? "ro" : "rw"
  const extraMounts = normalizeWorkspaceMounts(workspaceMounts)
  const proxy = injectProxy
    ? (proxyEnv || resolveContainerProxyEnv({ engine, env, platform }))
    : { httpProxy: "", httpsProxy: "", noProxy: "" }

  const args = [
    "run",
    "--rm",
    ...disableHostProxyArgs(engine),
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--pids-limit=${Number(pidsLimit) || DEFAULT_PIDS_LIMIT}`,
    `--memory=${memory || DEFAULT_MEMORY}`,
    `--cpus=${cpus || DEFAULT_CPUS}`,
  ]
  if (network) args.push("--network", String(network))
  if (platform === "linux" && process.getuid?.() > 0) {
    // Match the owner of the mounted workspace and private CODEX_HOME files.
    if (engine === "podman") args.push("--userns=keep-id:uid=1000,gid=1000")
    else args.push("--user", `${process.getuid()}:${process.getgid()}`)
  }
  if (engine === "docker" && injectProxy) {
    args.push("--add-host=host.docker.internal:host-gateway")
  }
  args.push(
    "-v", `${workspaceMount}:${CONTAINER_WORKDIR}:${mountMode}`,
    "-v", `${codexMount}:${CONTAINER_HOST_CODEX_HOME}:rw`,
    "-w", CONTAINER_WORKDIR,
    "-e", `CODEX_HOME=${CONTAINER_CODEX_HOME}`,
    "-e", `CODEX_HOST_HOME=${CONTAINER_HOST_CODEX_HOME}`,
    "-e", `CONTEXT_MODE_DATA_DIR=${CONTAINER_CONTEXT_MODE_DATA_DIR}`,
    "-e", `RTK_DB_PATH=${CONTAINER_RTK_DB_PATH}`,
    "-e", "HOME=/home/sandbox",
    "-e", "GIT_TERMINAL_PROMPT=0",
    "-e", "GIT_CONFIG_NOSYSTEM=1",
    "-e", "GIT_AUTHOR_NAME=sandbox",
    "-e", "GIT_AUTHOR_EMAIL=sandbox@example.com",
    "-e", "GIT_COMMITTER_NAME=sandbox",
    "-e", "GIT_COMMITTER_EMAIL=sandbox@example.com",
    "-e", "npm_config_manage_package_manager_versions=false",
  )
  for (const mount of extraMounts) {
    args.push("-v", `${mount.name}:${mount.target}:${mount.readOnly ? "ro" : "rw"}`)
  }
  if (injectProxy) {
    if (proxy.httpProxy) args.push("-e", `HTTP_PROXY=${proxy.httpProxy}`, "-e", `http_proxy=${proxy.httpProxy}`)
    if (proxy.httpsProxy) args.push("-e", `HTTPS_PROXY=${proxy.httpsProxy}`, "-e", `https_proxy=${proxy.httpsProxy}`)
    args.push(
      "-e", `NO_PROXY=${proxy.noProxy}`,
      "-e", `no_proxy=${proxy.noProxy}`,
    )
  }
  return args
}

export function buildContainerRunArgs({
  engine = "podman",
  image = DEFAULT_SANDBOX_IMAGE,
  cwd,
  codexHomeDir,
  codexArgs = [],
  readOnly = false,
  network = "",
  injectProxy = true,
  workspaceMounts = [],
  memory = DEFAULT_MEMORY,
  cpus = DEFAULT_CPUS,
  pidsLimit = DEFAULT_PIDS_LIMIT,
  platform = process.platform,
  env = process.env,
  proxyEnv = null,
} = {}) {
  const args = buildContainerBaseArgs({
    engine,
    cwd,
    codexHomeDir,
    readOnly,
    network,
    injectProxy,
    workspaceMounts,
    memory,
    cpus,
    pidsLimit,
    platform,
    env,
    proxyEnv,
  })
  args.push("--entrypoint", "/bin/sh", image, "-c", CODEX_RUN_WRAPPER_SH, "pirten-codex", "codex", ...codexArgs)
  return args
}

export function buildContainerCommandRunArgs({
  engine = "podman",
  image = DEFAULT_SANDBOX_IMAGE,
  cwd,
  command,
  workspaceMounts = [],
  memory = DEFAULT_MEMORY,
  cpus = DEFAULT_CPUS,
  pidsLimit = DEFAULT_PIDS_LIMIT,
  platform = process.platform,
} = {}) {
  const cmd = String(command || "").trim()
  if (!cmd) throw new Error("container command is required")
  const workspaceMount = toContainerMountPath(cwd, { platform })
  const extraMounts = normalizeWorkspaceMounts(workspaceMounts)
  const args = [
    "run",
    "--rm",
    ...disableHostProxyArgs(engine),
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--pids-limit=${Number(pidsLimit) || DEFAULT_PIDS_LIMIT}`,
    `--memory=${memory || DEFAULT_MEMORY}`,
    `--cpus=${cpus || DEFAULT_CPUS}`,
    "--network",
    "none",
  ]
  if (platform === "linux" && process.getuid?.() > 0) {
    if (engine === "podman") args.push("--userns=keep-id:uid=1000,gid=1000")
    else args.push("--user", `${process.getuid()}:${process.getgid()}`)
  }
  args.push(
    "-v", `${workspaceMount}:${CONTAINER_WORKDIR}:rw`,
  )
  for (const mount of extraMounts) {
    args.push("-v", `${mount.name}:${mount.target}:${mount.readOnly ? "ro" : "rw"}`)
  }
  args.push(
    "-w", CONTAINER_WORKDIR,
    "-e", "HOME=/home/sandbox",
    "-e", "GIT_TERMINAL_PROMPT=0",
    "-e", "GIT_CONFIG_NOSYSTEM=1",
    "-e", "GIT_AUTHOR_NAME=sandbox",
    "-e", "GIT_AUTHOR_EMAIL=sandbox@example.com",
    "-e", "GIT_COMMITTER_NAME=sandbox",
    "-e", "GIT_COMMITTER_EMAIL=sandbox@example.com",
    "-e", "PIP_DISABLE_PIP_VERSION_CHECK=1",
    "-e", "PYTHONDONTWRITEBYTECODE=1",
    "-e", "TERM=dumb",
    "-e", "npm_config_manage_package_manager_versions=false",
    "--entrypoint", "/bin/sh",
    image,
    "-c", cmd,
  )
  return args
}

export function buildContainerModelProxyRunArgs({
  engine = "podman",
  image = DEFAULT_SANDBOX_IMAGE,
  name,
  proxyPort = CONTAINER_MODEL_PROXY_PORT,
  targetHost,
  targetPort,
  scriptPath = CONTAINER_MODEL_PROXY_SCRIPT,
  memory = DEFAULT_MEMORY,
  cpus = DEFAULT_CPUS,
  pidsLimit = DEFAULT_PIDS_LIMIT,
  platform = process.platform,
} = {}) {
  if (!name) throw new Error("model proxy container name is required")
  if (!targetHost) throw new Error("model proxy target host is required")
  if (!Number.isInteger(Number(targetPort)) || Number(targetPort) <= 0) {
    throw new Error(`model proxy target port must be a positive integer; got "${targetPort}"`)
  }
  const scriptMount = toContainerMountPath(scriptPath, { platform })
  const args = [
    "run",
    "-d",
    "--rm",
    ...disableHostProxyArgs(engine),
    "--name", String(name),
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--pids-limit=${Number(pidsLimit) || DEFAULT_PIDS_LIMIT}`,
    `--memory=${memory || DEFAULT_MEMORY}`,
    `--cpus=${cpus || DEFAULT_CPUS}`,
  ]
  if (engine === "docker") args.push("--add-host=host.docker.internal:host-gateway")
  args.push(
    "-v", `${scriptMount}:/opt/model-proxy.mjs:ro`,
    "-e", `MODEL_PROXY_PORT=${Number(proxyPort)}`,
    "-e", `MODEL_PROXY_TARGET_HOST=${String(targetHost)}`,
    "-e", `MODEL_PROXY_TARGET_PORT=${Number(targetPort)}`,
    "--entrypoint", "node",
    image,
    "/opt/model-proxy.mjs",
  )
  return args
}

export function buildContainerSessionStartArgs({
  engine = "podman",
  image = DEFAULT_SANDBOX_IMAGE,
  name,
  cwd,
  codexHomeDir,
  readOnly = false,
  network = "",
  injectProxy = true,
  workspaceMounts = [],
  memory = DEFAULT_MEMORY,
  cpus = DEFAULT_CPUS,
  pidsLimit = DEFAULT_PIDS_LIMIT,
  platform = process.platform,
  env = process.env,
  proxyEnv = null,
} = {}) {
  if (!name) throw new Error("container session name is required")
  const base = buildContainerBaseArgs({
    engine,
    cwd,
    codexHomeDir,
    readOnly,
    network,
    injectProxy,
    workspaceMounts,
    memory,
    cpus,
    pidsLimit,
    platform,
    env,
    proxyEnv,
  })
  // Keep the container alive after staging Codex configuration into its local filesystem.
  return [
    base[0],
    "-d",
    "--name", String(name),
    "--entrypoint", "/bin/sh",
    ...base.slice(1),
    image,
    "-c",
    CODEX_SESSION_WRAPPER_SH,
  ]
}

export function buildContainerExecArgs({
  containerName,
  codexArgs = [],
  bin = "codex",
  workdir = CONTAINER_WORKDIR,
} = {}) {
  if (!containerName) throw new Error("containerName is required")
  return [
    "exec",
    "-w", workdir,
    String(containerName),
    "/bin/sh",
    "-c", CODEX_EXEC_WRAPPER_SH,
    "pirten-codex",
    bin,
    ...codexArgs,
  ]
}

export function buildContainerStopArgs({ containerName } = {}) {
  if (!containerName) throw new Error("containerName is required")
  return ["rm", "-f", String(containerName)]
}

function runQuick(cmd, args, { env = process.env, timeout = 8_000 } = {}) {
  try {
    const res = spawnSync(cmd, args, {
      env,
      encoding: "utf8",
      timeout,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    return {
      ok: res.status === 0,
      status: res.status,
      stdout: String(res.stdout || "").trim(),
      stderr: String(res.stderr || "").trim(),
      missing: res.error?.code === "ENOENT",
    }
  } catch (error) {
    return { ok: false, status: -1, stdout: "", stderr: String(error?.message || error), missing: true }
  }
}

const RUNTIME_DETECT_CACHE = new Map()
const RUNTIME_DETECT_TTL_MS = 30_000

export function clearContainerRuntimeCache() {
  RUNTIME_DETECT_CACHE.clear()
}

export function detectContainerRuntime({
  preferred = "auto",
  provider = "auto",
  image = DEFAULT_SANDBOX_IMAGE,
  env = process.env,
  platform = process.platform,
  runner = runQuick,
  cacheTtlMs = RUNTIME_DETECT_TTL_MS,
} = {}) {
  const mode = normalizeContainerEngine(preferred, "auto")
  const useCache = runner === runQuick && Number(cacheTtlMs) > 0
  const cacheKey = useCache
    ? `${platform}|${mode}|${provider}|${image}|${env?.CONTAINERS_MACHINE_PROVIDER || ""}`
    : ""
  if (useCache) {
    const hit = RUNTIME_DETECT_CACHE.get(cacheKey)
    if (hit && Date.now() - hit.at < cacheTtlMs) return { ...hit.value }
  }
  const checkDocker = () => {
    const ver = runner("docker", ["--version"], { env })
    if (!ver.ok) return { installed: false, ready: false, version: "", imageExists: false, detail: ver.stderr || "docker not installed" }
    const info = runner("docker", ["info", "--format", "{{.ServerVersion}}"], { env })
    if (!info.ok) return { installed: true, ready: false, version: ver.stdout, imageExists: false, detail: info.stderr || "docker daemon not running" }
    const img = runner("docker", ["image", "inspect", image], { env })
    return { installed: true, ready: true, version: ver.stdout, serverVersion: info.stdout, imageExists: img.ok, detail: "" }
  }

  const needWinServiceProbe = platform === "win32" && mode !== "docker" &&
    (!provider || provider === "auto") && !env?.CONTAINERS_MACHINE_PROVIDER
  const hyperv = needWinServiceProbe
    ? runner("powershell.exe", [
        "-NoProfile",
        "-Command",
        "(Get-Service vmms -ErrorAction SilentlyContinue).Status",
      ], { env })
    : { ok: false, stdout: "" }
  const wsl = needWinServiceProbe
    ? runner("powershell.exe", [
        "-NoProfile",
        "-Command",
        "(Get-Service WslService -ErrorAction SilentlyContinue).StartType",
      ], { env })
    : { ok: false, stdout: "" }
  const hypervRunning = /^Running$/i.test(hyperv.stdout)
  const wslDisabled = /^Disabled$/i.test(wsl.stdout)
  const requestedProvider = provider && provider !== "auto"
    ? provider
    : (env?.CONTAINERS_MACHINE_PROVIDER || (platform === "win32" && hypervRunning && wslDisabled ? "hyperv" : ""))
  const podmanEnv = platform === "win32" && requestedProvider
    ? { ...env, CONTAINERS_MACHINE_PROVIDER: requestedProvider }
    : env

  const checkPodman = () => {
    const ver = runner("podman", ["--version"], { env: podmanEnv })
    if (!ver.ok) return { installed: false, ready: false, version: "", imageExists: false, machines: [], detail: ver.stderr || "podman not installed" }
    const infoArgs = platform === "linux" ? ["info"] : ["info", "--format", "{{.Host.RemoteSocket.Exists}}"]
    const info = runner("podman", infoArgs, { env: podmanEnv })
    const machinesRaw = platform === "win32" || platform === "darwin"
      ? runner("podman", ["machine", "list", "--format", "json"], { env: podmanEnv })
      : { ok: true, stdout: "[]" }
    let machines = []
    if (machinesRaw.ok && machinesRaw.stdout) {
      try {
        const parsed = JSON.parse(machinesRaw.stdout)
        if (Array.isArray(parsed)) machines = parsed
      } catch {}
    }
    const runningMachines = machines.filter((m) => m?.Running)
    const matchesProvider = (m) => !requestedProvider ||
      !m?.VMType ||
      String(m.VMType).toLowerCase() === requestedProvider
    const runningMachine = runningMachines.find(matchesProvider)
    const ready = platform === "linux"
      ? info.ok
      : Boolean(runningMachine || (!requestedProvider && info.ok && /^true$/i.test(info.stdout)))
    if (!ready) {
      return {
        installed: true,
        ready: false,
        version: ver.stdout,
        imageExists: false,
        machines,
        provider: requestedProvider,
        detail: platform === "linux" ? info.stderr || "podman info failed"
          : machines.length ? "podman machine exists but is stopped" : "podman machine not initialized",
      }
    }
    const img = runner("podman", ["image", "exists", image], { env: podmanEnv })
    return {
      installed: true,
      ready: true,
      version: ver.stdout,
      imageExists: img.ok,
      machines,
      provider: runningMachine?.VMType || "",
      detail: "",
    }
  }

  const docker = mode === "podman" ? null : checkDocker()
  const podman = mode === "docker" ? null : checkPodman()

  let selected = null
  let selectedInfo = null
  if (mode === "docker") {
    selected = "docker"
    selectedInfo = docker
  } else if (mode === "podman") {
    selected = "podman"
    selectedInfo = podman
  } else if (docker?.ready && docker?.imageExists) {
    selected = "docker"
    selectedInfo = docker
  } else if (podman?.ready && podman?.imageExists) {
    selected = "podman"
    selectedInfo = podman
  } else if (docker?.ready) {
    selected = "docker"
    selectedInfo = docker
  } else if (podman?.ready) {
    selected = "podman"
    selectedInfo = podman
  } else if (podman?.installed) {
    selected = "podman"
    selectedInfo = podman
  } else if (docker?.installed) {
    selected = "docker"
    selectedInfo = docker
  }

  const result = {
    preferred: mode,
    image,
    engine: selected,
    ready: Boolean(selectedInfo?.ready),
    imageExists: Boolean(selectedInfo?.imageExists),
    fullyReady: Boolean(selectedInfo?.ready && selectedInfo?.imageExists),
    docker,
    podman,
    platform,
    hypervRunning,
    wslDisabled,
  }
  if (useCache) RUNTIME_DETECT_CACHE.set(cacheKey, { at: Date.now(), value: result })
  return result
}

export function recommendedVmMemoryMb(freeBytes = freemem()) {
  const freeMb = Math.floor(Number(freeBytes || 0) / (1024 * 1024))
  if (freeMb >= 6144) return 4096
  if (freeMb >= 3072) return 2048
  return 1024
}

export function buildInstallPlan(status, {
  engine = "auto",
  provider = "auto",
  image = DEFAULT_SANDBOX_IMAGE,
  vmMemoryMb = null,
  dockerfile = DEFAULT_DOCKERFILE,
} = {}) {
  const platform = status.platform || process.platform
  const windows = platform === "win32"
  const chosenEngine = engine !== "auto"
    ? engine
    : (status.engine || (status.podman?.installed ? "podman" : "docker"))
  const runtime = status[chosenEngine]
  const podman = chosenEngine === "podman"
  let chosenProvider = "auto"
  if (windows && podman) {
    chosenProvider = provider !== "auto" ? provider
      : runtime?.provider || (status.hypervRunning && status.wslDisabled ? "hyperv" : "wsl")
  }
  const env = chosenProvider === "auto" ? undefined : { CONTAINERS_MACHINE_PROVIDER: chosenProvider }
  const steps = []
  let blocked = ""
  if (!windows && !runtime?.installed) {
    blocked = `请先安装 ${chosenEngine} 并确认当前用户可运行 ${chosenEngine} --version，再重新执行初始化。`
  } else if (!runtime?.installed) {
    steps.push({
      id: `install_${chosenEngine}`,
      title: podman ? "Install Podman CLI via winget" : "Install Docker Desktop via winget",
      requiresAdmin: true,
      command: "winget",
      args: ["install", "--id", podman ? "RedHat.Podman" : "Docker.DockerDesktop", "-e", "--accept-source-agreements", "--accept-package-agreements"],
    })
  } else if (!runtime.ready && (!podman || platform === "linux")) {
    blocked = `请先确认当前用户可运行 ${chosenEngine} info，再重新执行初始化。`
  }

  if (!blocked && podman && !runtime?.ready && (windows || platform === "darwin")) {
    const machine = runtime?.machines?.find(m => !env || !m.VMType || m.VMType.toLowerCase() === chosenProvider)
    if (!machine) {
      const memMb = Number.isSafeInteger(vmMemoryMb) && vmMemoryMb >= 512 ? vmMemoryMb : recommendedVmMemoryMb()
      steps.push({
        id: "podman_machine_init",
        title: `Initialize Podman VM (${chosenProvider} backend, ${memMb}MB RAM, 2 CPUs)`,
        requiresAdmin: chosenProvider === "hyperv",
        env,
        command: "podman",
        args: ["machine", "init", "--cpus", "2", "--memory", String(memMb), "--disk-size", "25"],
      })
    }
    steps.push({
      id: "podman_machine_start",
      title: "Start Podman VM",
      requiresAdmin: chosenProvider === "hyperv",
      env,
      command: "podman",
      args: machine?.Name ? ["machine", "start", machine.Name] : ["machine", "start"],
    })
  }
  if (!blocked && !runtime?.imageExists) {
    steps.push({
      id: "build_sandbox_image",
      title: `Build isolated sandbox image (${image}, minimal Node/Python/Go toolchain)`,
      requiresAdmin: false,
      env,
      command: chosenEngine,
      args: ["build", "-t", image, "-f", dockerfile, dirname(dockerfile)],
    })
  }

  return {
    engine: chosenEngine,
    provider: chosenProvider,
    image,
    dockerfile,
    blocked,
    needsAction: Boolean(blocked) || steps.length > 0,
    requiresAdmin: steps.some((s) => s.requiresAdmin),
    steps,
  }
}
