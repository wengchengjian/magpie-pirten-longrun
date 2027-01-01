import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createServer, request } from "node:http"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer as createNetServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, parse } from "node:path"
import test from "node:test"

import {
  buildContainerCommandRunArgs,
  buildContainerModelProxyRunArgs,
  buildContainerExecArgs,
  buildContainerRunArgs,
  buildContainerSessionStartArgs,
  buildContainerStopArgs,
  buildInstallPlan,
  CONTAINER_CONTEXT_MODE_DATA_DIR,
  CONTAINER_HOST_CODEX_HOME,
  CONTAINER_INTERNAL_NETWORK,
  CONTAINER_MODEL_PROXY_PORT,
  CONTAINER_MODEL_PROXY_SCRIPT,
  CONTAINER_RTK_DB_PATH,
  deepSanitizeEnv,
  DEFAULT_SANDBOX_IMAGE,
  detectContainerRuntime,
  normalizeHostSandboxMode,
  normalizeWorkspaceMounts,
  prepareIsolatedCodexHome,
  recommendedVmMemoryMb,
  validateIsolationWorkspace,
} from "../src/container-sandbox.mjs"
import { enrichBuildStep, rewriteLoopbackProxyForContainer, runSetup } from "../scripts/setup-sandbox.mjs"
import {
  buildCodexExecArgs, buildCodexResumeArgs, buildPresetTasks, createIsolatedExecRunner, parseCliArgs,
} from "../scripts/task-runner.mjs"

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeysDeep(value[key])]))
}

function snakeEventName(name) {
  let out = ""
  for (const ch of name) {
    const upper = ch >= "A" && ch <= "Z"
    out += upper ? (out === "" ? "" : "_") + ch.toLowerCase() : ch
  }
  return out
}

test("deepSanitizeEnv 深度剥离宿主凭据环境变量并注入匿名 Git 与隔离目录", () => {
  const dirtyEnv = {
    PATH: "/usr/bin",
    OPENAI_API_KEY: "sk-fake-openai",
    ANTHROPIC_API_KEY: "sk-ant-fake",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    GITHUB_TOKEN: "ghp_fake",
    NPM_TOKEN: "npm_fake",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    MAGPIE_SELF_SECRET: "magpie-secret",
    MY_DB_PASSWORD: "db-password",
    SAFE_FLAG: "1",
  }
  const clean = deepSanitizeEnv(dirtyEnv, {
    isolatedCodexHome: join(tmpdir(), "iso-codex"),
    isolatedTmpDir: join(tmpdir(), "iso-tmp"),
  })
  assert.equal(clean.PATH, "/usr/bin")
  assert.equal(clean.SAFE_FLAG, "1")
  for (const forbidden of [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "GITHUB_TOKEN",
    "NPM_TOKEN",
    "SSH_AUTH_SOCK",
    "MAGPIE_SELF_SECRET",
    "MY_DB_PASSWORD",
  ]) {
    assert.equal(clean[forbidden], undefined, `must strip ${forbidden}`)
  }
  assert.equal(clean.GIT_TERMINAL_PROMPT, "0")
  assert.equal(clean.GIT_AUTHOR_EMAIL, "sandbox@example.com")
  assert.match(clean.CODEX_HOME, /iso-codex/)
  assert.match(clean.TMPDIR, /iso-tmp/)
})

test("validateIsolationWorkspace 拒绝根目录、家目录、敏感配置目录与含 .env 的目录", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-iso-ws-"))
  try {
    assert.equal(validateIsolationWorkspace(dir), dir)
    assert.throws(() => validateIsolationWorkspace(parse(dir).root), /filesystem root/)
    assert.throws(() => validateIsolationWorkspace(homedir()), /user home directory/)
    assert.throws(() => validateIsolationWorkspace(join(homedir(), ".ssh")), /sensitive host directory/)
    assert.throws(() => validateIsolationWorkspace(join(homedir(), ".codex")), /sensitive host directory/)

    await writeFile(join(dir, ".env"), "SECRET=1\n", "utf8")
    assert.throws(() => validateIsolationWorkspace(dir), /potentially sensitive file "\.env"/)
    await rm(join(dir, ".env"))

    await writeFile(join(dir, ".npmrc"), "package-lock=false\n", "utf8")
    assert.equal(validateIsolationWorkspace(dir), dir)
    await writeFile(join(dir, ".npmrc"), "//registry.npmjs.org/:_authToken=secret\n", "utf8")
    assert.throws(() => validateIsolationWorkspace(dir), /potentially sensitive file "\.npmrc"/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("prepareIsolatedCodexHome 生成无个人配置/MCP/web_search 的最小 config.toml 并禁用 danger-full-access", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-iso-codex-"))
  const hostDir = await mkdtemp(join(tmpdir(), "pirten-host-codex-"))
  try {
    await writeFile(join(hostDir, "magpie-models.json"), JSON.stringify({ models: [] }), "utf8")
    await writeFile(join(hostDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "magpie" }), "utf8")

    const prepared = prepareIsolatedCodexHome({
      dir,
      gatewayBaseOrigin: "http://host.containers.internal:3425",
      hostCodexHome: hostDir,
      sandboxMode: "danger-full-access",
    })
    const toml = await readFile(prepared.configPath, "utf8")
    assert.match(toml, /openai_base_url = "http:\/\/host\.containers\.internal:3425\/backend-api\/codex"/)
    assert.match(toml, /base_url = "http:\/\/host\.containers\.internal:3425\/v1"/)
    assert.match(toml, /web_search = "disabled"/)
    assert.match(toml, /^agents\.enabled = false$/m)
    assert.match(toml, /^skills\.include_instructions = false$/m)
    assert.match(toml, /sandbox_mode = "workspace-write"/)
    assert.ok(!toml.includes("danger-full-access"))
    assert.ok(!toml.includes("unified-computer-use"))
    assert.ok(!toml.includes("[hooks"))

    // Windows host read-only isolation configures [windows] sandbox = "unelevated" so exec_command works
    const winRo = prepareIsolatedCodexHome({
      dir,
      gatewayBaseOrigin: "http://127.0.0.1:3425",
      hostCodexHome: hostDir,
      sandboxMode: "read-only",
      hostWindows: true,
    })
    const winRoToml = await readFile(winRo.configPath, "utf8")
    assert.match(winRoToml, /sandbox_mode = "read-only"/)
    assert.match(winRoToml, /\[windows\]\r?\nsandbox = "unelevated"/)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(hostDir, { recursive: true, force: true })
  }
})

test("隔离 CODEX_HOME 使用显式账号网关 Key 而不是宿主 auth.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-iso-account-key-"))
  const hostDir = await mkdtemp(join(tmpdir(), "pirten-host-account-key-"))
  try {
    await writeFile(join(hostDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "host-shared-key" }), "utf8")
    const prepared = prepareIsolatedCodexHome({
      dir,
      gatewayBaseOrigin: "http://127.0.0.1:3425",
      hostCodexHome: hostDir,
      gatewayApiKey: "account-a-gateway-key",
    })
    const auth = JSON.parse(await readFile(join(prepared.codexHome, "auth.json"), "utf8"))
    assert.equal(auth.OPENAI_API_KEY, "account-a-gateway-key")

    const runnerHome = join(dir, "runner-home")
    const iso = createIsolatedExecRunner({
      isolation: "host",
      isolatedCodexHome: runnerHome,
      gatewayApiKey: "account-b-gateway-key",
      platform: "linux",
      env: { PATH: "/usr/bin" },
    })
    const runnerAuth = JSON.parse(await readFile(join(iso.codexHome, "auth.json"), "utf8"))
    assert.equal(runnerAuth.OPENAI_API_KEY, "account-b-gateway-key")

    const cli = parseCliArgs(["--tasks", "tasks.json", "--isolation", "host", "--gateway-api-key-file", "account.key"])
    assert.equal(cli.gatewayApiKeyFile, "account.key")
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(hostDir, { recursive: true, force: true })
  }
})

test("container 隔离启用预装技能、context-mode MCP 与 rtk/context-mode hooks 信任", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-container-tools-"))
  try {
    const prepared = prepareIsolatedCodexHome({
      dir,
      gatewayBaseOrigin: "http://127.0.0.1:3425",
      containerIsolation: true,
    })
    const toml = await readFile(prepared.configPath, "utf8")
    assert.match(toml, /^skills\.include_instructions = true$/m)
    assert.match(toml, /^\[mcp_servers\.context-mode\]$/m)
    assert.match(toml, /^command = "\/usr\/local\/bin\/node"$/m)
    assert.match(toml, /^args = \["\/usr\/local\/lib\/node_modules\/context-mode\/server\.mjs", "--agent", "codex"\]$/m)
    assert.match(toml, /^env = \{ CODEX_HOME = "\/home\/sandbox\/\.codex" \}$/m)
    assert.match(toml, /^default_tools_approval_mode = "approve"$/m)
    assert.match(toml, /^omit_tools_from = \["deferred"\]$/m)

    const hooksDoc = JSON.parse(await readFile(new URL("../docker/sandbox-hooks.json", import.meta.url), "utf8"))
    const entries = Object.entries(hooksDoc.hooks)
    assert.ok(entries.length >= 4)
    assert.equal(hooksDoc.hooks.PreToolUse.length, 2)
    assert.equal(hooksDoc.hooks.PreToolUse[0].hooks[0].command, "rtk hook codex")
    assert.equal(
      hooksDoc.hooks.PreToolUse[1].hooks[0].command,
      '"/usr/local/bin/node" "/usr/local/lib/node_modules/context-mode/hook.mjs" --agent codex',
    )
    let trustedCount = 0
    for (const [eventName, groups] of entries) {
      groups.forEach((group, groupIndex) => {
        group.hooks.forEach((hook, hookIndex) => {
          trustedCount++
          const timeoutFallback = eventName === "SessionEnd" || eventName === "Interrupt" ? 1 : 600
          const rawTimeout = Number(hook.timeout)
          const timeout = Number.isFinite(rawTimeout) && rawTimeout >= 1
            ? (eventName === "SessionEnd" || eventName === "Interrupt" ? Math.min(3, rawTimeout) : rawTimeout)
            : timeoutFallback
          const identity = {
            event_name: snakeEventName(eventName),
            hooks: [{ ...hook, timeout, async: false }],
          }
          if (group.matcher !== undefined) identity.matcher = group.matcher
          const hash = createHash("sha256").update(JSON.stringify(sortKeysDeep(identity))).digest("hex")
          const key = `/home/sandbox/.codex/hooks.json:${snakeEventName(eventName)}:${groupIndex}:${hookIndex}`
          assert.ok(
            toml.includes(`[hooks.state."${key}"]\ntrusted_hash = "sha256:${hash}"`),
            `missing trusted hook state for ${key}`,
          )
        })
      })
    }
    assert.equal(trustedCount, 5)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("沙盒镜像预装 rtk、context-mode 与固定提交的通用工程技能", async () => {
  const dockerfile = await readFile(new URL("../docker/pirten-sandbox.Dockerfile", import.meta.url), "utf8")
  assert.match(dockerfile, /^FROM node:24-bookworm-slim$/m)
  assert.match(dockerfile, /^ARG RTK_VERSION=1\.4\.0$/m)
  assert.match(dockerfile, /^ARG CONTEXT_MODE_VERSION=2\.2\.26$/m)
  assert.match(dockerfile, /^ARG SKILLS_REF=[0-9a-f]{40}$/m)
  assert.match(dockerfile, /context-mode@\$\{CONTEXT_MODE_VERSION\}/)
  assert.match(dockerfile, /sha256sum -c -/)
  assert.match(dockerfile, /rtk telemetry disable/)
  assert.match(dockerfile, /context-mode-data/)
  assert.match(dockerfile, /sandbox-hooks\.json/)
  assert.match(dockerfile, /engineering\/diagnosing-bugs/)
  assert.match(dockerfile, /productivity\/writing-for-agents/)
  assert.doesNotMatch(dockerfile, /oss-autopilot|magpie-skills|feibi-tuning|reverse-skill/)
})

test("Windows 隔离 host 首轮沙箱参数规范为 danger-full-access", () => {
  assert.equal(normalizeHostSandboxMode("workspace-write", { platform: "win32", isolation: "host" }), "danger-full-access")
  assert.equal(normalizeHostSandboxMode("workspace-write", { platform: "linux", isolation: "host" }), "workspace-write")
  assert.equal(normalizeHostSandboxMode("workspace-write", { platform: "win32", isolation: "off" }), "workspace-write")
  assert.equal(normalizeHostSandboxMode("read-only", { platform: "win32", isolation: "host" }), "read-only")
})

test("buildContainerRunArgs 为 Podman/Docker 注入非特权隔离参数与最小白名单挂载", () => {
  const podmanArgs = buildContainerRunArgs({
    engine: "podman",
    image: DEFAULT_SANDBOX_IMAGE,
    cwd: "F:\\repos\\demo",
    codexHomeDir: "D:\\campaign\\isolated-codex-home",
    codexArgs: ["exec", "-m", "pirten-longrun/gpt-6.3-astra", "audit"],
    readOnly: true,
    platform: "win32",
    env: { HTTPS_PROXY: "http://127.0.0.1:7897", HTTP_PROXY: "http://127.0.0.1:7897" },
  })
  assert.equal(podmanArgs[0], "run")
  assert.ok(podmanArgs.includes("--cap-drop=ALL"))
  assert.ok(podmanArgs.includes("--security-opt=no-new-privileges"))
  assert.ok(podmanArgs.includes("F:/repos/demo:/workspace:ro"))
  assert.ok(podmanArgs.includes(`D:/campaign/isolated-codex-home:${CONTAINER_HOST_CODEX_HOME}:rw`))
  assert.ok(!podmanArgs.includes("D:/campaign/isolated-codex-home:/home/sandbox/.codex:rw"))
  assert.ok(podmanArgs.includes("CODEX_HOME=/home/sandbox/.codex"))
  assert.ok(podmanArgs.includes(`CODEX_HOST_HOME=${CONTAINER_HOST_CODEX_HOME}`))
  assert.ok(podmanArgs.includes(`CONTEXT_MODE_DATA_DIR=${CONTAINER_CONTEXT_MODE_DATA_DIR}`))
  assert.ok(podmanArgs.includes(`RTK_DB_PATH=${CONTAINER_RTK_DB_PATH}`))
  const wrapper = podmanArgs.find((arg) => String(arg).includes("stage_codex_home"))
  assert.match(wrapper, /for dir in sessions archived_sessions context-mode-data rtk/)
  assert.ok(podmanArgs.includes("HTTPS_PROXY=http://host.containers.internal:7897"))
  assert.ok(podmanArgs.some((a) => a.startsWith("NO_PROXY=") && a.includes("host.containers.internal")))
  assert.ok(!podmanArgs.includes("--add-host=host.docker.internal:host-gateway"))

  const dockerArgs = buildContainerRunArgs({
    engine: "docker",
    image: DEFAULT_SANDBOX_IMAGE,
    cwd: "/tmp/repo",
    codexHomeDir: "/tmp/codex",
    codexArgs: ["exec", "test"],
    readOnly: false,
    platform: "linux",
  })
  assert.ok(dockerArgs.includes("--add-host=host.docker.internal:host-gateway"))
  assert.ok(dockerArgs.includes("/tmp/repo:/workspace:rw"))
})

test("工作区依赖卷只允许命名卷并挂载在工作区内", () => {
  assert.deepEqual(
    normalizeWorkspaceMounts([{ name: "deps-vol", target: "/workspace/node_modules" }]),
    [{ name: "deps-vol", target: "/workspace/node_modules", readOnly: false }],
  )
  assert.throws(() => normalizeWorkspaceMounts([{ name: "../deps", target: "/workspace/node_modules" }]), /invalid workspace volume name/)
  assert.throws(() => normalizeWorkspaceMounts([{ name: "deps-vol", target: "/workspace" }]), /inside \/workspace/)
  assert.throws(() => normalizeWorkspaceMounts([{ name: "deps-vol", target: "/etc" }]), /inside \/workspace/)
  assert.throws(() => normalizeWorkspaceMounts([{ name: "deps-vol", target: "/workspace/../etc" }]), /inside \/workspace/)
  assert.throws(
    () => normalizeWorkspaceMounts([
      { name: "deps-a", target: "/workspace/node_modules" },
      { name: "deps-b", target: "/workspace/node_modules/" },
    ]),
    /duplicate workspace mount target/,
  )

  const workerArgs = buildContainerRunArgs({
    engine: "podman",
    image: DEFAULT_SANDBOX_IMAGE,
    cwd: "F:\\repos\\demo",
    codexHomeDir: "D:\\campaign\\isolated-codex-home",
    codexArgs: ["exec", "fix"],
    workspaceMounts: [{ name: "deps-vol", target: "/workspace/node_modules" }],
    platform: "win32",
  })
  assert.ok(workerArgs.includes("deps-vol:/workspace/node_modules:rw"))
  assert.ok(workerArgs.includes("npm_config_manage_package_manager_versions=false"))

  const sessionArgs = buildContainerSessionStartArgs({
    engine: "podman",
    name: "sb-test",
    cwd: "F:\\repos\\demo",
    codexHomeDir: "D:\\campaign\\isolated-codex-home",
    workspaceMounts: [{ name: "deps-vol", target: "/workspace/node_modules" }],
    network: CONTAINER_INTERNAL_NETWORK,
    injectProxy: false,
    platform: "win32",
  })
  assert.ok(sessionArgs.includes("deps-vol:/workspace/node_modules:rw"))
})

test("容器命令执行器默认断网、丢弃能力并复用工作区依赖卷", () => {
  const args = buildContainerCommandRunArgs({
    engine: "podman",
    image: DEFAULT_SANDBOX_IMAGE,
    cwd: "F:\\repos\\demo",
    command: "npm test",
    workspaceMounts: [{ name: "deps-vol", target: "/workspace/node_modules" }],
    memory: "2g",
    cpus: "2",
    platform: "win32",
  })
  assert.equal(args[0], "run")
  assert.ok(args.includes("--rm"))
  assert.ok(args.includes("--http-proxy=false"))
  assert.ok(args.includes("--cap-drop=ALL"))
  assert.ok(args.includes("--security-opt=no-new-privileges"))
  assert.equal(args[args.indexOf("--network") + 1], "none")
  assert.ok(args.includes("--memory=2g"))
  assert.ok(args.includes("--cpus=2"))
  assert.ok(args.includes("F:/repos/demo:/workspace:rw"))
  assert.ok(args.includes("deps-vol:/workspace/node_modules:rw"))
  assert.equal(args[args.indexOf("--entrypoint") + 1], "/bin/sh")
  assert.deepEqual(args.slice(-3), [DEFAULT_SANDBOX_IMAGE, "-c", "npm test"])
  assert.ok(args.includes("npm_config_manage_package_manager_versions=false"))
  assert.equal(args.some((arg) => /^(?:https?|no)_proxy=/i.test(arg)), false)
  const dockerArgs = buildContainerCommandRunArgs({
    engine: "docker",
    image: DEFAULT_SANDBOX_IMAGE,
    cwd: "F:\\repos\\demo",
    command: "npm test",
    platform: "win32",
  })
  assert.equal(dockerArgs.includes("--http-proxy=false"), false)
})

test("容器默认禁止公网：Worker 仅接入 internal 网络，模型代理侧车只转发宿主运行时端口", () => {
  const workerArgs = buildContainerRunArgs({
    engine: "docker",
    cwd: "/tmp/repo",
    codexHomeDir: "/tmp/codex",
    network: CONTAINER_INTERNAL_NETWORK,
    injectProxy: false,
    codexArgs: ["exec", "fix"],
    platform: "linux",
    env: { HTTPS_PROXY: "http://127.0.0.1:7897" },
  })
  assert.equal(workerArgs[workerArgs.indexOf("--network") + 1], CONTAINER_INTERNAL_NETWORK)
  assert.equal(workerArgs.includes("--http-proxy=false"), false)
  assert.equal(workerArgs.includes("--add-host=host.docker.internal:host-gateway"), false)
  assert.equal(workerArgs.some((arg) => /^(?:https?|no)_proxy=/i.test(arg)), false)
  assert.ok(workerArgs.includes("/tmp/repo:/workspace:rw"))

  const dockerProxy = buildContainerModelProxyRunArgs({
    engine: "docker",
    name: "pirten-model-proxy-test",
    targetHost: "host.docker.internal",
    targetPort: 49001,
    scriptPath: "/repo/src/sandbox-model-proxy.mjs",
    platform: "linux",
  })
  assert.deepEqual(dockerProxy.slice(0, 3), ["run", "-d", "--rm"])
  assert.ok(dockerProxy.includes("--name"))
  assert.ok(dockerProxy.includes("pirten-model-proxy-test"))
  assert.equal(dockerProxy.includes("--http-proxy=false"), false)
  assert.ok(dockerProxy.includes("--add-host=host.docker.internal:host-gateway"))
  assert.ok(dockerProxy.includes("/repo/src/sandbox-model-proxy.mjs:/opt/model-proxy.mjs:ro"))
  assert.ok(dockerProxy.includes("MODEL_PROXY_TARGET_HOST=host.docker.internal"))
  assert.ok(dockerProxy.includes("MODEL_PROXY_TARGET_PORT=49001"))
  assert.ok(dockerProxy.includes(`MODEL_PROXY_PORT=${CONTAINER_MODEL_PROXY_PORT}`))
  assert.equal(dockerProxy[dockerProxy.indexOf("--entrypoint") + 1], "node")
  assert.equal(dockerProxy.at(-1), "/opt/model-proxy.mjs")
  assert.ok(dockerProxy.includes("--cap-drop=ALL"))

  const podmanProxy = buildContainerModelProxyRunArgs({
    engine: "podman",
    name: "pirten-model-proxy-podman",
    targetHost: "host.containers.internal",
    targetPort: 3425,
    scriptPath: "/repo/src/sandbox-model-proxy.mjs",
    platform: "linux",
  })
  assert.equal(podmanProxy.includes("--add-host=host.docker.internal:host-gateway"), false)
  assert.ok(podmanProxy.includes("--http-proxy=false"))
  assert.ok(podmanProxy.includes("MODEL_PROXY_TARGET_HOST=host.containers.internal"))
})

test("Linux 原生 Podman 只构建镜像，构建后立即重新检测", async () => {
  const commands = []
  let built = false
  const result = await runSetup(["--authorized", "--engine", "podman"], {
    stdout() {},
    env: {},
    detect: options => detectContainerRuntime({
      ...options, platform: "linux",
      runner(command, args) {
        commands.push([command, ...args])
        if (args[0] === "image") return { ok: built && options.cacheTtlMs === 0 }
        return { ok: true, stdout: "" }
      },
    }),
    execStep(step) {
      assert.equal(step.id, "build_sandbox_image")
      assert.equal(step.env?.CONTAINERS_MACHINE_PROVIDER, undefined)
      built = true
      return { status: 0 }
    },
  })
  assert.equal(result.exitCode, 0)
  assert.ok(commands.every(([cmd, action]) => cmd === "podman" && action !== "machine"))
  assert.ok(commands.some(args => args.join(" ") === "podman info"))
})

test("Linux 普通用户挂载工作区时映射文件所有者，保留路径中的空格", () => {
  const input = { platform: "linux", cwd: "/tmp/test repo", codexHomeDir: "/tmp/codex" }
  const args = buildContainerRunArgs({ ...input, engine: "podman" })
  assert.equal(args.includes("--userns=keep-id:uid=1000,gid=1000"), process.getuid?.() > 0)
  assert.ok(args.includes("/tmp/test repo:/workspace:rw"))
  if (process.platform === "linux" && process.getuid() > 0) {
    const docker = buildContainerRunArgs({ ...input, engine: "docker" })
    assert.equal(docker[docker.indexOf("--user") + 1], process.getuid() + ":" + process.getgid())
  }
})

test("模型代理侧车把请求固定转发到宿主运行时并透传流式响应", async (context) => {
  const upstream = createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" })
      res.write("{")
      setTimeout(() => {
        res.end(JSON.stringify({
          url: req.url,
          host: req.headers.host,
          auth: req.headers.authorization,
          body: Buffer.concat(chunks).toString("utf8"),
        }).slice(1))
      }, 5)
    })
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const upstreamPort = upstream.address().port

  const probe = createNetServer()
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve))
  const proxyPort = probe.address().port
  await new Promise((resolve) => probe.close(resolve))

  const child = spawn(process.execPath, [CONTAINER_MODEL_PROXY_SCRIPT], {
    env: {
      ...process.env,
      MODEL_PROXY_PORT: String(proxyPort),
      MODEL_PROXY_TARGET_HOST: "127.0.0.1",
      MODEL_PROXY_TARGET_PORT: String(upstreamPort),
    },
    stdio: ["ignore", "ignore", "pipe"],
  })
  context.after(async () => {
    child.kill()
    await new Promise((resolve) => upstream.close(resolve))
  })

  let ready = false
  for (let attempt = 0; attempt < 50 && !ready; attempt++) {
    ready = await new Promise((resolve) => {
      const req = request({ host: "127.0.0.1", port: proxyPort, path: "/__ready", method: "GET" }, (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      })
      req.on("error", () => resolve(false))
      req.end()
    })
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.equal(ready, true, "model proxy should become ready")

  const response = await new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port: proxyPort,
      path: "/v1/models?x=1",
      method: "POST",
      headers: { authorization: "Bearer local-token", "content-type": "application/json" },
    }, (res) => {
      const chunks = []
      res.on("data", (chunk) => chunks.push(chunk))
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }))
    })
    req.on("error", reject)
    req.end('{"hello":"world"}')
  })
  assert.equal(response.status, 200)
  const seen = JSON.parse(response.body)
  assert.equal(seen.url, "/v1/models?x=1")
  assert.equal(seen.host, `127.0.0.1:${upstreamPort}`)
  assert.equal(seen.auth, "Bearer local-token")
  assert.equal(seen.body, '{"hello":"world"}')
})

test("非 Windows 容器引擎缺失或 Linux 原生引擎不可用时给出操作提示", async () => {
  for (const platform of ["linux", "darwin"]) {
    for (const engine of ["docker", "podman"]) {
      const status = { platform, engine, [engine]: { installed: false, ready: false } }
      const chunks = []
      const result = await runSetup(["--json", "--authorized"], {
        stdout: text => chunks.push(text), env: {}, detect: () => status,
        execStep: () => assert.fail("missing engine"),
      })
      assert.equal(result.exitCode, 1)
      assert.match(JSON.parse(chunks.join("")).plan.blocked, new RegExp(engine, "i"))
    }
  }
  const plan = buildInstallPlan({ platform: "linux", engine: "podman", podman: { installed: true, ready: false } })
  assert.match(plan.blocked, /podman info/)
  assert.deepEqual(plan.steps, [])
})

test("macOS 交给 Podman 选择虚拟机后端并复用已存在的机器", () => {
  const podman = { installed: true, ready: false, machines: [] }
  const status = { platform: "darwin", engine: "podman", podman }
  const plan = buildInstallPlan(status)
  assert.deepEqual(plan.steps.map(s => s.id), ["podman_machine_init", "podman_machine_start", "build_sandbox_image"])
  assert.ok(plan.steps.every(s => s.env?.CONTAINERS_MACHINE_PROVIDER === undefined))
  podman.machines.push({ Name: "dev", VMType: "applehv", Running: false })
  assert.deepEqual(buildInstallPlan(status).steps[0].args, ["machine", "start", "dev"])
})

test("setup-sandbox 未获得用户同意与授权时严格中止（0 系统变更），获授权后按序执行并改写回环代理", async () => {
  const fakeDetect = () => detectContainerRuntime({
    preferred: "auto",
    image: DEFAULT_SANDBOX_IMAGE,
    platform: "win32",
    runner: (cmd, args) => {
      if (cmd === "docker") return { ok: false, stderr: "not found" }
      if (cmd === "podman" && args[0] === "--version") return { ok: true, stdout: "podman version 5.8.3" }
      if (cmd === "podman" && args[0] === "machine") return { ok: true, stdout: "[]" }
      if (cmd === "podman" && args[0] === "info") return { ok: false, stderr: "no machine" }
      if (cmd === "powershell.exe" && args[2].includes("vmms")) return { ok: true, stdout: "Running" }
      if (cmd === "powershell.exe" && args[2].includes("WslService")) return { ok: true, stdout: "Disabled" }
      return { ok: false, stdout: "" }
    },
  })

  // 1. Check mode is strictly read-only
  const checkOut = []
  const checkRes = await runSetup(["--check", "--json"], {
    stdout: (s) => checkOut.push(s),
    stderr: () => {},
    detect: fakeDetect,
  })
  assert.equal(checkRes.exitCode, 1)
  assert.equal(checkRes.plan.engine, "podman")
  assert.equal(checkRes.plan.provider, "hyperv")
  assert.deepEqual(checkRes.plan.steps.map((s) => s.id), [
    "podman_machine_init",
    "podman_machine_start",
    "build_sandbox_image",
  ])
  assert.equal(recommendedVmMemoryMb(1.5 * 1024 ** 3), 1024)
  assert.equal(recommendedVmMemoryMb(4 * 1024 ** 3), 2048)
  assert.equal(recommendedVmMemoryMb(8 * 1024 ** 3), 4096)

  // 2. Without consent -> MUST abort with exitCode=2 and 0 executed steps
  const executedNoConsent = []
  const abortRes = await runSetup([], {
    stdout: () => {},
    stderr: () => {},
    detect: fakeDetect,
    confirm: async () => false,
    execStep: (step) => { executedNoConsent.push(step.id); return { status: 0 } },
  })
  assert.equal(abortRes.exitCode, 2)
  assert.equal(abortRes.aborted, true)
  assert.equal(executedNoConsent.length, 0)

  // 3. With explicit authorization -> runs all planned steps cleanly
  const executedAuthed = []
  let detectCount = 0
  const okRes = await runSetup(["--authorized"], {
    stdout: () => {},
    stderr: () => {},
    detect: () => {
      detectCount++
      if (detectCount === 1) return fakeDetect()
      return { engine: "podman", ready: true, imageExists: true, fullyReady: true }
    },
    execStep: (step) => { executedAuthed.push(step.id); return { status: 0 } },
  })
  assert.equal(okRes.exitCode, 0)
  assert.deepEqual(executedAuthed, ["podman_machine_init", "podman_machine_start", "build_sandbox_image"])

  // 4. Loopback proxy rewrite for container build
  assert.equal(
    rewriteLoopbackProxyForContainer("http://127.0.0.1:7897", "podman"),
    "http://host.containers.internal:7897",
  )
  const enriched = enrichBuildStep(
    { id: "build_sandbox_image", command: "podman", args: ["build", "-t", DEFAULT_SANDBOX_IMAGE, "-f", "Dockerfile", "."] },
    { engine: "podman", env: { HTTPS_PROXY: "http://127.0.0.1:7897" } },
  )
  assert.ok(enriched.args.includes("HTTPS_PROXY=http://host.containers.internal:7897"))
})

test("task-runner --isolation container 未就绪时拒绝裸跑，就绪时以非特权容器运行 Codex", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-tr-iso-"))
  const repoDir = join(dir, "public-repo")
  const codexDir = join(dir, "isolated-codex-home")
  try {
    await import("node:fs/promises").then((fs) => fs.mkdir(repoDir, { recursive: true }))
    const parsed = parseCliArgs(["--isolation", "container", "--container-engine", "podman", "--container-memory", "2g"])
    assert.equal(parsed.isolation, "container")
    assert.equal(parsed.containerEngine, "podman")
    assert.equal(parsed.containerMemory, "2g")

    // Not ready -> throws instead of silently falling back to host
    assert.throws(() => createIsolatedExecRunner({
      isolation: "container",
      isolatedCodexHome: codexDir,
      detectRuntime: () => ({ engine: "podman", ready: false, imageExists: false, fullyReady: false }),
    }), /已拒绝在宿主机裸跑/)

    // Ready -> wraps codex invocation into podman run
    const calls = []
    const iso = createIsolatedExecRunner({
      isolation: "container",
      isolatedCodexHome: codexDir,
      readOnly: true,
      detectRuntime: () => ({ engine: "podman", ready: true, imageExists: true, fullyReady: true }),
      baseRunner: async (bin, args, opts) => {
        calls.push({ bin, args, opts })
        return { status: 0, stdout: "ok", stderr: "" }
      },
    })
    const controller = new AbortController()
    await iso.execRunner("codex", ["exec", "--sandbox", "read-only", "audit"], {
      cwd: repoDir,
      timeoutMs: 5000,
      signal: controller.signal,
    })
    const workerCall = calls.find(({ args }) => args[0] === "run" && args.includes("--network"))
    assert.ok(workerCall)
    assert.equal(workerCall.bin, "podman")
    assert.equal(workerCall.opts.signal, controller.signal)
    assert.ok(workerCall.args.includes("--cap-drop=ALL"))
    assert.ok(workerCall.args.includes(CONTAINER_INTERNAL_NETWORK))
    assert.ok(workerCall.args.some((a) => a.endsWith(":/workspace:ro")))
    assert.equal(workerCall.args.some((a) => /^https?_proxy=/i.test(a)), false)

    const proxyCall = calls.find(({ args }) => args.includes("/opt/model-proxy.mjs"))
    assert.ok(proxyCall, "model proxy sidecar must be started")
    assert.equal(proxyCall.args[0], "run")
    assert.ok(proxyCall.args.includes("-d"))
    assert.ok(proxyCall.args.includes("MODEL_PROXY_TARGET_HOST=host.containers.internal"))
    assert.ok(calls.some(({ args }) => args[0] === "network" && args[1] === "connect" && args[2] === CONTAINER_INTERNAL_NETWORK))
    const cfg = await readFile(join(iso.codexHome, "config.toml"), "utf8")
    assert.match(cfg, new RegExp(`base_url = "http://pirten-model-proxy-[^"]+:${CONTAINER_MODEL_PROXY_PORT}/v1"`))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("setup-sandbox --json 在授权执行、拒绝授权时 stdout 都是单个合法 JSON", async () => {
  const notReady = () => ({
    platform: "win32",
    engine: "podman",
    ready: false,
    imageExists: false,
    fullyReady: false,
    podman: { installed: true, ready: false, imageExists: false, machines: [] },
    hypervRunning: false,
    wslDisabled: false,
  })
  const collect = async (argv, confirm, execStep = () => ({ status: 0 })) => {
    const chunks = []
    let detects = 0
    const result = await runSetup(argv, {
      stdout: (text) => chunks.push(text),
      stderr: () => {},
      env: {},
      detect: () => {
        detects++
        if (detects === 1) return notReady()
        return { engine: "podman", ready: true, imageExists: true, fullyReady: true }
      },
      confirm,
      execStep,
    })
    return { result, text: chunks.join("") }
  }

  const authorized = await collect(["--json", "--authorized"], async () => false)
  assert.equal(authorized.result.exitCode, 0)
  const authorizedJson = JSON.parse(authorized.text)
  assert.equal(authorizedJson.ok, true)
  assert.equal(authorizedJson.status.fullyReady, true)
  assert.deepEqual(authorizedJson.completed, ["podman_machine_init", "podman_machine_start", "build_sandbox_image"])

  const denied = await collect(["--json"], async () => false)
  assert.equal(denied.result.exitCode, 2)
  const deniedJson = JSON.parse(denied.text)
  assert.equal(deniedJson.ok, false)
  assert.equal(deniedJson.aborted, true)

  const failed = await collect(["--json", "--authorized"], async () => false, () => ({ status: 1 }))
  assert.equal(failed.result.exitCode, 1)
  const failedJson = JSON.parse(failed.text)
  assert.equal(failedJson.ok, false)
  assert.equal(failedJson.failedStep, "podman_machine_init")
})

test("setup-sandbox --json 默认执行器把子进程输出导到 stderr，stdout 仍可解析", async () => {
  const stdoutChunks = []
  const stderrChunks = []
  const spawnCalls = []
  let detects = 0
  const result = await runSetup(["--json", "--authorized"], {
    stdout: (text) => stdoutChunks.push(text),
    stderr: (text) => stderrChunks.push(text),
    env: {},
    detect: () => {
      detects++
      if (detects === 1) {
        return {
          platform: "win32",
          engine: "podman",
          ready: false,
          imageExists: false,
          fullyReady: false,
          podman: { installed: true, ready: false, imageExists: false, machines: [] },
          hypervRunning: false,
          wslDisabled: false,
        }
      }
      return { engine: "podman", ready: true, imageExists: true, fullyReady: true }
    },
    confirm: async () => true,
    spawn: (_command, _args, options) => {
      spawnCalls.push(options)
      if (options.stdio === "inherit") stdoutChunks.push("CHILD_STDOUT_LEAK\n")
      else stderrChunks.push("child-output\n")
      return { status: 0 }
    },
  })
  assert.equal(result.exitCode, 0)
  assert.ok(spawnCalls.length > 0)
  for (const options of spawnCalls) assert.deepEqual(options.stdio, ["inherit", 2, 2])
  const text = stdoutChunks.join("")
  assert.ok(!text.includes("CHILD_STDOUT_LEAK"))
  const parsed = JSON.parse(text)
  assert.equal(parsed.ok, true)
  assert.ok(stderrChunks.join("").includes("child-output"))
})

test("Podman provider 按请求与实际运行 VM 匹配，不被 Hyper-V 服务覆盖", () => {
  const makeRunner = (machines) => (cmd, args) => {
    if (cmd === "podman" && args[0] === "--version") return { ok: true, stdout: "podman version 5.8.3" }
    if (cmd === "podman" && args[0] === "machine" && args[1] === "list") {
      return { ok: true, stdout: JSON.stringify(machines) }
    }
    if (cmd === "podman" && args[0] === "info") return { ok: true, stdout: "true" }
    if (cmd === "podman" && args[0] === "image") return { ok: false }
    if (cmd === "powershell.exe" && args[2].includes("vmms")) return { ok: true, stdout: "Running" }
    if (cmd === "powershell.exe" && args[2].includes("WslService")) return { ok: true, stdout: "Manual" }
    return { ok: false, stdout: "", stderr: "unsupported" }
  }

  const bothRunning = [
    { Name: "podman-hyperv", Running: true, VMType: "hyperv" },
    { Name: "podman-wsl", Running: true, VMType: "wsl" },
  ]
  const status = detectContainerRuntime({
    preferred: "podman",
    provider: "auto",
    platform: "win32",
    env: { CONTAINERS_MACHINE_PROVIDER: "wsl" },
    runner: makeRunner(bothRunning),
  })
  assert.equal(status.ready, true)
  assert.equal(status.podman.provider, "wsl")
  const plan = buildInstallPlan(status, { image: DEFAULT_SANDBOX_IMAGE })
  assert.equal(plan.provider, "wsl")
  const buildStep = plan.steps.find((step) => step.id === "build_sandbox_image")
  assert.equal(buildStep.env.CONTAINERS_MACHINE_PROVIDER, "wsl")

  const wrongProvider = detectContainerRuntime({
    preferred: "podman",
    provider: "hyperv",
    platform: "win32",
    env: {},
    runner: makeRunner([{ Name: "podman-wsl", Running: true, VMType: "wsl" }]),
  })
  assert.equal(wrongProvider.ready, false)
})

test("隔离首轮只前置预设的固定指令，跨仓库复用且保留用户任务和续审", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-prefix-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const repos = ["alpha", "beta"].map((name, i) => ({
    name, cwd: join(dir, name), stack: i ? "node" : "go", verifyCmd: i ? "npm test" : "go test ./...",
    issue: { number: i + 1, title: name, bodyExcerpt: "external" },
  }))
  for (const repo of repos) await mkdir(repo.cwd)
  for (const isolation of ["host", "container"]) {
    const { execRunner } = createIsolatedExecRunner({
      isolation, isolatedCodexHome: join(dir, isolation), gatewayApiKey: "mock",
      detectRuntime: () => ({ engine: "podman", fullyReady: true }),
      baseRunner: async (_bin, args) => (isolation === "container"
        ? (args[0] === "run" && args.includes("--network") ? args : { status: 0, stdout: "", stderr: "" })
        : args),
    })
    for (const preset of ["audit", "engineering", "tests", "hygiene", "issue"]) {
      const tasks = buildPresetTasks(repos, { preset })
      const prefixes = []
      for (const task of tasks) {
        const args = await execRunner("codex", buildCodexExecArgs(task), { cwd: task.cwd })
        const [config, rules, separator, prompt] = args.slice(-4)
        assert.equal(config, "-c", preset)
        assert.match(rules, /^developer_instructions=/)
        assert.equal(separator, "--")
        const prefix = JSON.parse(rules.slice("developer_instructions=".length))
        assert.equal(prefix + "\n" + prompt, task.prompt)
        assert.ok(prompt.includes(parse(task.cwd).base))
        if (task.verifyCmd) assert.ok(prompt.includes(task.verifyCmd))
        if (preset === "issue") assert.match(prompt, /UNTRUSTED_EXTERNAL_ISSUE_DATA.*external/s)
        prefixes.push(prefix)
      }
      assert.equal(prefixes[0], prefixes[1], preset)
    }
    const [audit] = buildPresetTasks(repos, { preset: "audit" })
    const custom = buildCodexExecArgs({ prompt: "自定义规则\n自定义任务" })
    const resume = buildCodexResumeArgs({ sessionId: "session", prompt: audit.prompt })
    for (const args of [custom, resume]) {
      const sent = await execRunner("codex", args, { cwd: audit.cwd })
      assert.deepEqual(sent.slice(-args.length), args)
    }
  }
})

test("Windows host 隔离规范 --sandbox 参数，保留可写 danger-full-access fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-host-iso-"))
  const repoDir = join(dir, "repo")
  try {
    await mkdir(repoDir, { recursive: true })
    const roCalls = []
    const ro = createIsolatedExecRunner({
      isolation: "host",
      isolatedCodexHome: join(dir, "codex-ro"),
      readOnly: true,
      platform: "win32",
      env: {},
      baseRunner: async (_bin, args) => {
        roCalls.push(args)
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    await ro.execRunner("codex", ["exec", "--sandbox", "workspace-write", "task"], { cwd: repoDir, timeoutMs: 1000 })
    await ro.execRunner("codex", ["exec", "--sandbox=workspace-write", "task"], { cwd: repoDir, timeoutMs: 1000 })
    assert.deepEqual(roCalls[0], ["exec", "--sandbox", "read-only", "task"])
    assert.deepEqual(roCalls[1], ["exec", "--sandbox=read-only", "task"])
    const roToml = await readFile(join(dir, "codex-ro", "config.toml"), "utf8")
    assert.match(roToml, /sandbox_mode = "read-only"/)
    assert.match(roToml, /\[windows\]\r?\nsandbox = "unelevated"/)

    const rwCalls = []
    const rw = createIsolatedExecRunner({
      isolation: "host",
      isolatedCodexHome: join(dir, "codex-rw"),
      readOnly: false,
      platform: "win32",
      env: {},
      baseRunner: async (_bin, args) => {
        rwCalls.push(args)
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    await rw.execRunner("codex", ["exec", "--sandbox", "workspace-write", "task"], { cwd: repoDir, timeoutMs: 1000 })
    await rw.execRunner("codex", ["exec", "--sandbox=workspace-write", "task"], { cwd: repoDir, timeoutMs: 1000 })
    assert.deepEqual(rwCalls[0], ["exec", "--sandbox", "danger-full-access", "task"])
    assert.deepEqual(rwCalls[1], ["exec", "--sandbox=danger-full-access", "task"])
    const rwToml = await readFile(join(dir, "codex-rw", "config.toml"), "utf8")
    assert.match(rwToml, /sandbox_mode = "danger-full-access"/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("container 隔离识别 --sandbox=read-only 并按只读判定规范参数", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-container-ro-"))
  const repoDir = join(dir, "repo")
  try {
    await mkdir(repoDir, { recursive: true })
    const calls = []
    const iso = createIsolatedExecRunner({
      isolation: "container",
      isolatedCodexHome: join(dir, "codex"),
      readOnly: false,
      detectRuntime: () => ({ engine: "podman", ready: true, imageExists: true, fullyReady: true }),
      baseRunner: async (bin, args, opts) => {
        calls.push({ bin, args, opts })
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    await iso.execRunner("codex", ["exec", "--sandbox=read-only", "audit"], { cwd: repoDir, timeoutMs: 1000 })
    const roWorker = calls.find(({ args }) => args[0] === "run" && args.includes("--network"))
    assert.ok(roWorker.args.some((arg) => arg.endsWith(":/workspace:ro")))
    assert.ok(roWorker.args.includes("--sandbox=danger-full-access"))
    const containerToml = await readFile(join(dir, "codex", "config.toml"), "utf8")
    assert.match(containerToml, /sandbox_mode = "danger-full-access"/)

    const forced = []
    const roIso = createIsolatedExecRunner({
      isolation: "container",
      isolatedCodexHome: join(dir, "codex-ro"),
      readOnly: true,
      detectRuntime: () => ({ engine: "podman", ready: true, imageExists: true, fullyReady: true }),
      baseRunner: async (bin, args, opts) => {
        forced.push({ bin, args, opts })
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    await roIso.execRunner("codex", ["exec", "--sandbox", "workspace-write", "audit"], { cwd: repoDir, timeoutMs: 1000 })
    const forcedWorker = forced.find(({ args }) => args[0] === "run" && args.includes("--network"))
    assert.ok(forcedWorker.args.some((arg) => arg.endsWith(":/workspace:ro")))
    assert.ok(forcedWorker.args.includes("danger-full-access"))
    assert.ok(!forcedWorker.args.includes("read-only"))
    assert.ok(!forcedWorker.args.includes("workspace-write"))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("container 单任务复容器（run -d + exec + rm -f）避免多轮冷启动", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-container-reuse-"))
  const repoDir = join(dir, "repo")
  try {
    await mkdir(repoDir, { recursive: true })
    const startArgs = buildContainerSessionStartArgs({
      engine: "docker",
      name: "pirten-test-1",
      cwd: repoDir,
      codexHomeDir: join(dir, "codex"),
      platform: "linux",
    })
    assert.ok(startArgs.includes("-d"))
    assert.ok(startArgs.includes("--entrypoint"))
    const execArgs = buildContainerExecArgs({ containerName: "pirten-test-1", codexArgs: ["exec", "hi"] })
    assert.deepEqual(execArgs.slice(0, 4), ["exec", "-w", "/workspace", "pirten-test-1"])
    assert.equal(execArgs[4], "/bin/sh")
    assert.equal(execArgs[5], "-c")
    assert.match(execArgs[6], /sync_codex_home/)
    assert.deepEqual(execArgs.slice(7), ["pirten-codex", "codex", "exec", "hi"])
    assert.deepEqual(buildContainerStopArgs({ containerName: "pirten-test-1" }), ["rm", "-f", "pirten-test-1"])

    const calls = []
    const iso = createIsolatedExecRunner({
      isolation: "container",
      isolatedCodexHome: join(dir, "codex"),
      readOnly: false,
      reuseContainer: true,
      detectRuntime: () => ({ engine: "docker", ready: true, imageExists: true, fullyReady: true }),
      baseRunner: async (bin, args) => {
        calls.push({ bin, args })
        return { status: 0, stdout: "ok", stderr: "" }
      },
    })
    await iso.execRunner("codex", ["exec", "turn1"], { cwd: repoDir, timeoutMs: 1000 })
    await iso.execRunner("codex", ["exec", "resume", "sid", "turn2"], { cwd: repoDir, timeoutMs: 1000 })
    await iso.cleanupTask(repoDir)

    const workerStart = calls.find(({ args }) => args[0] === "run" && args.includes("--network"))
    assert.ok(workerStart)
    assert.ok(workerStart.args.includes("-d"))
    assert.ok(workerStart.args.includes(CONTAINER_INTERNAL_NETWORK))
    const codexExecs = calls.filter(({ args }) => args[0] === "exec" && args.includes("codex"))
    assert.equal(codexExecs.length, 2)
    assert.ok(calls.some(({ args }) => args[0] === "network" && args[1] === "connect"))
    assert.equal(calls.filter(({ args }) => args[0] === "rm").length, 1, "cleanupTask should remove the worker container")
    await iso.cleanupAll()
    const removals = calls.filter(({ args }) => args[0] === "rm")
    assert.equal(removals.length, 2, "cleanupAll should remove the shared model proxy")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("内部网络或模型代理异常时 fail-closed，绝不回退到可访问公网的网络", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-container-egress-fail-"))
  const repoDir = join(dir, "repo")
  try {
    await mkdir(repoDir, { recursive: true })

    const proxyFailureCalls = []
    const proxyFailure = createIsolatedExecRunner({
      isolation: "container",
      isolatedCodexHome: join(dir, "codex-proxy-fail"),
      detectRuntime: () => ({ engine: "podman", ready: true, imageExists: true, fullyReady: true }),
      baseRunner: async (bin, args) => {
        proxyFailureCalls.push({ bin, args })
        if (args.includes("/opt/model-proxy.mjs")) return { status: 125, stdout: "", stderr: "proxy boom" }
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    await assert.rejects(
      () => proxyFailure.execRunner("codex", ["exec", "fix"], { cwd: repoDir, timeoutMs: 1000 }),
      /failed to start model proxy: proxy boom/,
    )
    assert.equal(
      proxyFailureCalls.some(({ args }) => args[0] === "run" && args.includes("--network")),
      false,
      "worker must not start when its egress-isolated model proxy is unavailable",
    )

    const unsafeNetworkCalls = []
    const unsafeNetwork = createIsolatedExecRunner({
      isolation: "container",
      isolatedCodexHome: join(dir, "codex-net-fail"),
      detectRuntime: () => ({ engine: "podman", ready: true, imageExists: true, fullyReady: true }),
      baseRunner: async (bin, args) => {
        unsafeNetworkCalls.push({ bin, args })
        if (args[0] === "network" && args[1] === "create") {
          return { status: 125, stdout: "", stderr: "network already exists" }
        }
        if (args[0] === "network" && args[1] === "inspect") {
          return { status: 0, stdout: JSON.stringify([{ Internal: false }]), stderr: "" }
        }
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    await assert.rejects(
      () => unsafeNetwork.execRunner("codex", ["exec", "fix"], { cwd: repoDir, timeoutMs: 1000 }),
      /exists but is not internal/,
    )
    assert.equal(
      unsafeNetworkCalls.some(({ args }) => args.includes("/opt/model-proxy.mjs")),
      false,
      "model proxy must not start on an unverified non-internal network",
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
