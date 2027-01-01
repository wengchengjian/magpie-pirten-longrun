#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import {
  CONTAINER_WORKDIR,
  DEFAULT_SANDBOX_IMAGE,
  detectContainerRuntime,
  normalizeContainerEngine,
  resolveContainerProxyEnv,
  toContainerMountPath,
  validateIsolationWorkspace,
} from "../src/container-sandbox.mjs"

const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000
const DEPS_MARKER = ".pirten-deps.json"

export function parsePrepareDepsArgs(argv = []) {
  const options = {
    repo: "",
    volume: "",
    engine: "auto",
    image: DEFAULT_SANDBOX_IMAGE,
    force: false,
    json: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(`missing value for ${arg}`)
      return argv[++index]
    }
    if (arg === "-h" || arg === "--help") options.help = true
    else if (arg === "--json") options.json = true
    else if (arg === "--force") options.force = true
    else if (arg === "--repo") options.repo = next()
    else if (arg === "--volume") options.volume = next().trim()
    else if (arg === "--engine") options.engine = normalizeContainerEngine(next(), "auto")
    else if (arg === "--image") options.image = next().trim()
    else if (!arg.startsWith("-") && !options.repo) options.repo = arg
    else throw new Error(`unknown option: ${arg}`)
  }
  return options
}

export function detectNodeDependencyPlan(repoDir) {
  const absRepo = resolve(repoDir || "")
  if (!repoDir || !existsSync(absRepo) || !statSync(absRepo).isDirectory()) {
    throw new Error(`repository directory not found: ${absRepo}`)
  }
  const packageFile = join(absRepo, "package.json")
  if (!existsSync(packageFile)) throw new Error(`package.json not found in ${absRepo}`)
  const packageText = readFileSync(packageFile, "utf8")
  const pkg = JSON.parse(packageText)
  const pnpmLock = join(absRepo, "pnpm-lock.yaml")
  const npmLock = join(absRepo, "package-lock.json")
  if (existsSync(pnpmLock)) {
    return {
      repoDir: absRepo,
      packageName: String(pkg?.name || basename(absRepo)),
      packageManager: "pnpm",
      lockfile: "pnpm-lock.yaml",
      lockfilePath: pnpmLock,
      lockfileText: readFileSync(pnpmLock, "utf8"),
      installCommand: "pnpm install --frozen-lockfile --ignore-scripts --config.node-linker=hoisted --store-dir=/tmp/pnpm-store --reporter=append-only",
      packageText,
    }
  }
  if (existsSync(npmLock)) {
    return {
      repoDir: absRepo,
      packageName: String(pkg?.name || basename(absRepo)),
      packageManager: "npm",
      lockfile: "package-lock.json",
      lockfilePath: npmLock,
      lockfileText: readFileSync(npmLock, "utf8"),
      installCommand: "npm ci --ignore-scripts --no-audit --no-fund",
      packageText,
    }
  }
  throw new Error(`supported lockfile not found in ${absRepo} (expected pnpm-lock.yaml or package-lock.json)`)
}

export function dependencyDigest(plan, image = DEFAULT_SANDBOX_IMAGE) {
  return createHash("sha256")
    .update(String(image))
    .update("\0")
    .update(plan.packageText)
    .update("\0")
    .update(plan.lockfileText)
    .digest("hex")
}

export function resolveDependencyVolumeName(plan, image = DEFAULT_SANDBOX_IMAGE) {
  return `pirten-node-modules-${dependencyDigest(plan, image).slice(0, 12)}`
}

function runStep(engine, args, { env, timeoutMs = 120_000 } = {}) {
  return spawnSync(engine, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    env,
  })
}

export function ensureSandboxDeps({
  repoDir,
  volume = "",
  engine = "auto",
  image = DEFAULT_SANDBOX_IMAGE,
  force = false,
  env = process.env,
  detect = detectContainerRuntime,
  runner = runStep,
} = {}) {
  const plan = detectNodeDependencyPlan(repoDir)
  validateIsolationWorkspace(plan.repoDir)
  const resolvedImage = image || DEFAULT_SANDBOX_IMAGE
  const digest = dependencyDigest(plan, resolvedImage)
  const resolvedVolume = volume || `pirten-node-modules-${digest.slice(0, 12)}`
  if (!VOLUME_NAME_RE.test(resolvedVolume)) throw new Error(`invalid volume name: "${resolvedVolume}"`)
  const runtime = detect({
    preferred: engine,
    provider: "auto",
    image: resolvedImage,
    env,
    platform: process.platform,
  })
  if (!runtime.fullyReady) {
    throw new Error(
      `container runtime is not ready (engine=${runtime.engine || engine}, image=${resolvedImage}); `
      + `run "node scripts/setup-sandbox.mjs --check" for diagnostics`,
    )
  }
  const resolvedEngine = runtime.engine
  const disableHostProxyArgs = resolvedEngine === "podman" ? ["--http-proxy=false"] : []
  const proxy = resolveContainerProxyEnv({ engine: resolvedEngine, env, platform: process.platform })
  const proxyArgs = []
  if (proxy.httpProxy) proxyArgs.push("-e", `HTTP_PROXY=${proxy.httpProxy}`, "-e", `http_proxy=${proxy.httpProxy}`)
  if (proxy.httpsProxy) proxyArgs.push("-e", `HTTPS_PROXY=${proxy.httpsProxy}`, "-e", `https_proxy=${proxy.httpsProxy}`)
  if (proxy.noProxy) proxyArgs.push("-e", `NO_PROXY=${proxy.noProxy}`, "-e", `no_proxy=${proxy.noProxy}`)
  const call = (args, timeoutMs) => {
    const res = runner(resolvedEngine, args, { env, timeoutMs })
    if (res?.status !== 0) {
      const detail = String(res?.stderr || res?.stdout || res?.error?.message || `exit ${res?.status ?? "?"}`).trim()
      throw new Error(`${resolvedEngine} ${args.slice(0, 3).join(" ")} failed: ${detail.slice(-1200)}`)
    }
    return res
  }

  const result = {
    ok: true,
    engine: resolvedEngine,
    image: resolvedImage,
    repo: plan.repoDir,
    packageName: plan.packageName,
    packageManager: plan.packageManager,
    lockfile: plan.lockfile,
    volume: resolvedVolume,
    mount: `${CONTAINER_WORKDIR}/node_modules`,
    trackFlag: `--node-modules-volume ${resolvedVolume}`,
    digest,
    reused: false,
  }
  const existed = runner(resolvedEngine, ["volume", "inspect", resolvedVolume], { env, timeoutMs: 30_000 })?.status === 0
  if (existed && !force) {
    const marker = runner(resolvedEngine, [
      "run", "--rm", ...disableHostProxyArgs, "--network", "none",
      "-v", `${resolvedVolume}:/deps:ro`,
      "--entrypoint", "/bin/cat",
      resolvedImage,
      `/deps/${DEPS_MARKER}`,
    ], { env, timeoutMs: 30_000 })
    if (marker?.status === 0 && String(marker.stdout || "").trim() === digest) {
      return { result: { ...result, reused: true }, plan }
    }
    throw new Error(
      `volume "${resolvedVolume}" already exists but dependency marker is missing or stale; `
      + `pass --force to recreate it or choose another --volume`,
    )
  }
  if (existed) call(["volume", "rm", "-f", resolvedVolume], 30_000)

  let created = false
  try {
    call(["volume", "create", resolvedVolume], 30_000)
    created = true
    call([
      "run", "--rm", ...disableHostProxyArgs, "--network", "none", "--user", "0:0",
      "-v", `${resolvedVolume}:/deps`,
      "--entrypoint", "/bin/sh",
      resolvedImage,
      "-c", "chown 1000:1000 /deps",
    ], 60_000)
    const installScript = [
      "set -eu",
      "rm -rf /tmp/app",
      "mkdir -p /tmp/app",
      `cp /source/package.json /source/${plan.lockfile} /tmp/app/`,
      "cd /tmp/app",
      plan.installCommand,
      "test -d /tmp/app/node_modules",
      "cp -R -p /tmp/app/node_modules/. /deps/",
      `printf '%s' '${digest}' > /deps/${DEPS_MARKER}`,
      "test -n \"$(ls -A /deps)\"",
    ].join("\n")
    call([
      "run", "--rm", ...disableHostProxyArgs,
      "-e", "npm_config_manage_package_manager_versions=false",
      ...proxyArgs,
      "-v", `${toContainerMountPath(plan.repoDir)}:/source:ro`,
      "-v", `${resolvedVolume}:/deps:rw`,
      "-w", CONTAINER_WORKDIR,
      "--entrypoint", "/bin/sh",
      resolvedImage,
      "-c", installScript,
    ], INSTALL_TIMEOUT_MS)
  } catch (error) {
    if (created) {
      try { runner(resolvedEngine, ["volume", "rm", "-f", resolvedVolume], { env, timeoutMs: 30_000 }) } catch {}
    }
    throw error
  }
  return { result, plan }
}

export function prepareSandboxDeps(argv = [], {
  env = process.env,
  detect = detectContainerRuntime,
  runner = runStep,
  stdout = (text) => process.stdout.write(text),
} = {}) {
  const options = parsePrepareDepsArgs(argv)
  if (options.help) {
    stdout(`Usage:
  node scripts/prepare-sandbox-deps.mjs <repo-dir> [--volume <name>] [--engine auto|podman|docker] [--image <image>] [--force] [--json]

Installs Node dependencies into a Podman/Docker named volume so containers can execute
node_modules/.bin on filesystems that do not preserve Unix executable bits.
`)
    return { exitCode: 0, result: null }
  }
  if (!options.repo) throw new Error("repository directory is required")
  const { result, plan } = ensureSandboxDeps({
    repoDir: options.repo,
    volume: options.volume,
    engine: options.engine,
    image: options.image,
    force: options.force,
    env,
    detect,
    runner,
  })
  if (options.json) {
    stdout(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    stdout(
      `[prepare-sandbox-deps] ${result.reused ? "reused" : "ready"} volume=${result.volume} mount=${result.mount} manager=${plan.packageManager}\n`
      + `  use with: --node-modules-volume ${result.volume}\n`,
    )
  }
  return { exitCode: 0, result, plan, options }
}

async function main() {
  try {
    const res = prepareSandboxDeps(process.argv.slice(2))
    process.exitCode = res.exitCode
  } catch (error) {
    process.stderr.write(`[prepare-sandbox-deps] ${String(error?.message || error).replace(/\s+/g, " ").slice(0, 1600)}\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
