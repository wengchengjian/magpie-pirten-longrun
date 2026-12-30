#!/usr/bin/env node
/**
 * Check and (ONLY after explicit user consent & authorization) install/build
 * the OS-level isolated container sandbox for magpie-pirten-longrun.
 *
 * Usage:
 *   node scripts/setup-sandbox.mjs --check [--json]
 *   node scripts/setup-sandbox.mjs [--engine auto|podman|docker] [--provider auto|hyperv|wsl]
 *   node scripts/setup-sandbox.mjs --authorized [--engine podman] [--provider hyperv]
 */

import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  buildInstallPlan,
  DEFAULT_SANDBOX_IMAGE,
  detectContainerRuntime,
  gatewayHostForEngine,
  normalizeContainerEngine,
  resolveContainerProxyEnv,
  rewriteLoopbackProxyForContainer,
} from "../src/container-sandbox.mjs"
import { proxyEnvFor } from "../src/proxy.mjs"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DOCKERFILE = resolve(SCRIPT_DIR, "..", "docker", "pirten-sandbox.Dockerfile")

export function parseCliArgs(argv = []) {
  const opts = {
    check: false,
    authorized: false,
    json: false,
    engine: "auto",
    provider: "auto",
    image: DEFAULT_SANDBOX_IMAGE,
    dockerfile: DEFAULT_DOCKERFILE,
    codexVersion: "latest",
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`)
      return argv[++i]
    }
    if (arg === "--check") opts.check = true
    else if (arg === "--authorized" || arg === "--yes") opts.authorized = true
    else if (arg === "--json") opts.json = true
    else if (arg === "--engine") opts.engine = normalizeContainerEngine(next(), "auto")
    else if (arg === "--provider") {
      const p = next().trim().toLowerCase()
      if (!["auto", "hyperv", "wsl"].includes(p)) throw new Error(`--provider must be auto, hyperv, or wsl; got "${p}"`)
      opts.provider = p
    } else if (arg === "--image") opts.image = next().trim()
    else if (arg === "--dockerfile") opts.dockerfile = resolve(next())
    else if (arg === "--codex-version") opts.codexVersion = next().trim()
    else if (arg === "-h" || arg === "--help") opts.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return opts
}

function printHelp(stdout) {
  stdout(`Usage:
  node scripts/setup-sandbox.mjs --check [--json]
  node scripts/setup-sandbox.mjs [--engine auto|podman|docker] [--provider auto|hyperv|wsl]
  node scripts/setup-sandbox.mjs --authorized [--engine podman] [--provider hyperv]

Options:
  --check                  Read-only check of container engine, VM, and sandbox image status
  --authorized, --yes      Confirm explicit user consent & authorization to execute installation steps
  --engine <name>          Container engine: auto | podman | docker (default: auto)
  --provider <name>        Podman VM backend on Windows: auto | hyperv | wsl (default: auto)
  --image <name>           Sandbox image tag (default: ${DEFAULT_SANDBOX_IMAGE})
  --dockerfile <path>      Dockerfile path (default: docker/pirten-sandbox.Dockerfile)
  --codex-version <ver>    @openai/codex version to install inside image (default: latest)
  --json                   Output status/plan as JSON
  -h, --help               Show help
`)
}

export { rewriteLoopbackProxyForContainer }

export function enrichBuildStep(step, { engine, codexVersion = "latest", env = process.env } = {}) {
  if (step.id !== "build_sandbox_image") return step
  const args = [...step.args]
  const insertAt = Math.max(1, args.indexOf("-t"))
  const extra = ["--build-arg", `CODEX_VERSION=${codexVersion}`]
  const proxy = resolveContainerProxyEnv({ engine, env })
  if (proxy.httpProxy) extra.push("--build-arg", `HTTP_PROXY=${proxy.httpProxy}`, "--build-arg", `http_proxy=${proxy.httpProxy}`)
  if (proxy.httpsProxy) extra.push("--build-arg", `HTTPS_PROXY=${proxy.httpsProxy}`, "--build-arg", `https_proxy=${proxy.httpsProxy}`)
  extra.push("--build-arg", `NO_PROXY=${proxy.noProxy}`, "--build-arg", `no_proxy=${proxy.noProxy}`)
  args.splice(insertAt, 0, ...extra)
  return { ...step, args }
}

async function promptConsent(question, { stdin = process.stdin, stdout = process.stdout } = {}) {
  if (!stdin?.isTTY) return false
  return new Promise((resolvePromise) => {
    const rl = createInterface({ input: stdin, output: stdout })
    rl.question(question, (answer) => {
      rl.close()
      const clean = String(answer || "").trim().toLowerCase()
      resolvePromise(clean === "y" || clean === "yes")
    })
  })
}

function formatPlan(status, plan) {
  const lines = [
    `[setup-sandbox] engine=${plan.engine} provider=${plan.provider} ready=${status.ready} imageExists=${status.imageExists} fullyReady=${status.fullyReady}`,
  ]
  if (!plan.needsAction) {
    lines.push("隔离容器环境已完全就绪，无需安装或构建。")
    return lines.join("\n") + "\n"
  }
  lines.push("即将执行以下系统/容器安装步骤（需经你明确同意并授权）：")
  plan.steps.forEach((step, idx) => {
    const adminTag = step.requiresAdmin ? " [可能需要管理员/UAC权限]" : ""
    const envPrefix = step.env
      ? Object.entries(step.env).map(([k, v]) => `${k}=${v}`).join(" ") + " "
      : ""
    lines.push(`  ${idx + 1}. ${step.title}${adminTag}`)
    lines.push(`     $ ${envPrefix}${step.command} ${step.args.join(" ")}`)
  })
  return lines.join("\n") + "\n"
}

export async function runSetup(argv = process.argv.slice(2), {
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
  env = process.env,
  detect = detectContainerRuntime,
  confirm = promptConsent,
  spawn = spawnSync,
  execStep = null,
} = {}) {
  const opts = parseCliArgs(argv)
  if (opts.help) {
    printHelp(stdout)
    return { exitCode: 0 }
  }
  const status = detect({ preferred: opts.engine, provider: opts.provider, image: opts.image, env })
  const rawPlan = buildInstallPlan(status, {
    engine: opts.engine,
    provider: opts.provider,
    image: opts.image,
    dockerfile: opts.dockerfile,
  })
  const plan = {
    ...rawPlan,
    steps: rawPlan.steps.map((step) => enrichBuildStep(step, {
      engine: rawPlan.engine,
      codexVersion: opts.codexVersion,
      env,
    })),
  }

  if (opts.check) {
    if (opts.json) stdout(JSON.stringify({ status, plan }, null, 2) + "\n")
    else stdout(formatPlan(status, plan))
    return { exitCode: status.fullyReady ? 0 : 1, status, plan }
  }

  if (!plan.needsAction) {
    if (opts.json) stdout(JSON.stringify({ ok: true, alreadyReady: true, status, plan }, null, 2) + "\n")
    else stdout(formatPlan(status, plan))
    return { exitCode: 0, status, plan }
  }

  if (!opts.json) stdout(formatPlan(status, plan))

  let granted = opts.authorized
  if (!granted) {
    granted = opts.json
      ? await confirm("是否同意并授权执行以上安装与镜像构建步骤？[y/N]: ", { stdout: process.stderr })
      : await confirm("是否同意并授权执行以上安装与镜像构建步骤？[y/N]: ")
  }
  if (!granted) {
    if (opts.json) {
      stdout(JSON.stringify({ ok: false, aborted: true, status, plan }, null, 2) + "\n")
      return { exitCode: 2, status, plan, aborted: true }
    }
    stderr(
      "[setup-sandbox] 未获得用户同意/授权，已中止安装（零系统改动）。" +
      "请在交互终端确认 y，或在征得用户同意后追加 --authorized 重新运行。\n",
    )
    return { exitCode: 2, status, plan, aborted: true }
  }

  const completed = []
  const hostProxyEnv = proxyEnvFor(env)
  const runStep = execStep || ((step, stepEnv) => spawn(step.command, step.args, {
    env: stepEnv,
    stdio: opts.json ? ["inherit", 2, 2] : "inherit",
    windowsHide: false,
  }))
  for (const step of plan.steps) {
    if (!opts.json) stdout(`\n[setup-sandbox] 正在执行: ${step.title}\n`)
    // Hyper-V Resize-VHD fails with 0xC03A001A if the VHDX directory inherits Windows NTFS compression.
    if (process.platform === "win32" && step.id === "podman_machine_init" && step.env?.CONTAINERS_MACHINE_PROVIDER === "hyperv") {
      const hypervDir = join(env.USERPROFILE || homedir(), ".local", "share", "containers", "podman", "machine", "hyperv")
      try {
        mkdirSync(hypervDir, { recursive: true })
        spawnSync("compact.exe", ["/u", "/i", hypervDir], { env: hostProxyEnv, stdio: "ignore", windowsHide: true })
        spawnSync("compact.exe", ["/u", "/s:" + hypervDir, "/i"], { env: hostProxyEnv, stdio: "ignore", windowsHide: true })
      } catch {}
    }
    const stepEnv = { ...hostProxyEnv, ...(step.env || {}) }
    const res = runStep(step, stepEnv)
    if (res.error || res.status !== 0) {
      const msg = res.error ? String(res.error.message || res.error) : `exit code ${res.status}`
      stderr(`[setup-sandbox] 步骤失败 (${step.id}): ${msg}\n`)
      if (step.id === "podman_machine_start" && status.wslDisabled) {
        stderr(
          "[setup-sandbox] 诊断：检测到 Windows 系统服务 WslService 当前为 Disabled。Podman 5.x 启动 Hyper-V VM 前会调用 wsl.exe 检查互斥，" +
          "服务被禁用会导致 wsl.exe 报 0x80070422。\n" +
          "请在管理员 PowerShell 中执行以下命令将 WslService 恢复为 Manual（无需安装任何 WSL 发行版）：\n" +
          "  Set-Service -Name WslService -StartupType Manual\n" +
          "然后重新运行 node scripts/setup-sandbox.mjs --authorized --engine podman --provider hyperv。\n",
        )
      } else if (step.requiresAdmin) {
        stderr(
          "[setup-sandbox] 提示：该步骤需要 Windows 管理员权限（例如 Hyper-V 创建虚拟机）。" +
          "请以管理员身份打开 PowerShell，并在确认授权后重新运行上述命令。\n",
        )
      }
      if (opts.json) {
        stdout(JSON.stringify({ ok: false, aborted: false, failedStep: step.id, completed, status, plan }, null, 2) + "\n")
      }
      return { exitCode: 1, status, plan, failedStep: step.id, completed }
    }
    completed.push(step.id)
  }

  const after = detect({ preferred: plan.engine, provider: plan.provider, image: opts.image, env })
  if (opts.json) {
    stdout(JSON.stringify({ ok: after.fullyReady, completed, status: after }, null, 2) + "\n")
  } else {
    stdout(`\n[setup-sandbox] 完成！engine=${after.engine} ready=${after.ready} imageExists=${after.imageExists}\n`)
  }
  return { exitCode: after.fullyReady ? 0 : 1, status: after, plan, completed }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  runSetup().then(({ exitCode }) => {
    process.exitCode = exitCode
  }).catch((error) => {
    process.stderr.write(`[setup-sandbox] error: ${error?.message || error}\n`)
    process.exitCode = 1
  })
}
