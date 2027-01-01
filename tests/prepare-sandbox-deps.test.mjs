import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import {
  dependencyDigest,
  detectNodeDependencyPlan,
  ensureSandboxDeps,
  parsePrepareDepsArgs,
  prepareSandboxDeps,
  resolveDependencyVolumeName,
} from "../scripts/prepare-sandbox-deps.mjs"

test("依赖准备脚本识别 pnpm/npm 锁文件并生成稳定卷名", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "prepare-deps-plan-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const pnpmRepo = join(root, "pnpm-app")
  const npmRepo = join(root, "npm-app")
  await import("node:fs/promises").then(async (fs) => {
    await fs.mkdir(pnpmRepo, { recursive: true })
    await fs.mkdir(npmRepo, { recursive: true })
    await writeFile(join(pnpmRepo, "package.json"), JSON.stringify({ name: "pnpm-app", packageManager: "pnpm@10.33.2" }))
    await writeFile(join(pnpmRepo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
    await writeFile(join(npmRepo, "package.json"), JSON.stringify({ name: "npm-app" }))
    await writeFile(join(npmRepo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }))
  })

  const pnpmPlan = detectNodeDependencyPlan(pnpmRepo)
  assert.equal(pnpmPlan.packageManager, "pnpm")
  assert.match(pnpmPlan.installCommand, /--frozen-lockfile/)
  assert.match(pnpmPlan.installCommand, /--ignore-scripts/)
  assert.match(pnpmPlan.installCommand, /--config\.node-linker=hoisted/)
  const npmPlan = detectNodeDependencyPlan(npmRepo)
  assert.equal(npmPlan.packageManager, "npm")
  assert.match(npmPlan.installCommand, /npm ci --ignore-scripts/)
  const volume = resolveDependencyVolumeName(pnpmPlan, "pirten-longrun-sandbox:latest")
  assert.match(volume, /^pirten-node-modules-[a-f0-9]{12}$/)
  assert.equal(volume, resolveDependencyVolumeName(pnpmPlan, "pirten-longrun-sandbox:latest"))

  assert.equal(parsePrepareDepsArgs(["--repo", pnpmRepo, "--engine", "podman"]).engine, "podman")
})

test("依赖准备脚本在命名卷内安装，失败时清理半成品卷", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "prepare-deps-run-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, "app")
  await import("node:fs/promises").then(async (fs) => {
    await fs.mkdir(repo, { recursive: true })
    await writeFile(join(repo, "package.json"), JSON.stringify({ name: "app", packageManager: "pnpm@10.33.2" }))
    await writeFile(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
  })

  const calls = []
  const runner = (engine, args, opts) => {
    calls.push({ engine, args, timeoutMs: opts.timeoutMs })
    if (args[0] === "volume" && args[1] === "inspect") return { status: 1, stdout: "", stderr: "" }
    return { status: 0, stdout: "", stderr: "" }
  }
  const res = prepareSandboxDeps([repo, "--volume", "deps-test", "--json"], {
    env: {},
    detect: () => ({ ready: true, fullyReady: true, engine: "podman" }),
    runner,
    stdout: () => {},
  })
  assert.equal(res.exitCode, 0)
  assert.equal(res.result.volume, "deps-test")
  assert.equal(res.result.mount, "/workspace/node_modules")
  const install = calls.find(({ args }) => args.some((arg) => String(arg).endsWith(":/source:ro")))
  assert.ok(install)
  assert.ok(install.args.includes("deps-test:/deps:rw"))
  assert.ok(install.args.includes("npm_config_manage_package_manager_versions=false"))
  const installScript = install.args.at(-1)
  assert.match(installScript, /pnpm install --frozen-lockfile --ignore-scripts/)
  assert.match(installScript, /cp -R -p \/tmp\/app\/node_modules\/\. \/deps\//)

  assert.throws(
    () => prepareSandboxDeps([repo, "--volume", "deps-test"], {
      env: {},
      detect: () => ({ ready: true, fullyReady: true, engine: "podman" }),
      runner: (engine, args, opts) => {
        if (args[0] === "volume" && args[1] === "inspect") return { status: 0, stdout: "[]", stderr: "" }
        return runner(engine, args, opts)
      },
      stdout: () => {},
    }),
    /already exists/,
  )

  const failedCalls = []
  assert.throws(
    () => prepareSandboxDeps([repo, "--volume", "deps-fail"], {
      env: {},
      detect: () => ({ ready: true, fullyReady: true, engine: "podman" }),
      runner: (engine, args, opts) => {
        failedCalls.push(args)
        if (args[0] === "volume" && args[1] === "inspect") return { status: 1, stdout: "", stderr: "" }
        if (args.some((arg) => String(arg).endsWith(":/source:ro"))) {
          return { status: 1, stdout: "", stderr: "install failed" }
        }
        return { status: 0, stdout: "", stderr: "", timeoutMs: opts.timeoutMs }
      },
      stdout: () => {},
    }),
    /install failed/,
  )
  assert.ok(failedCalls.some((args) => args[0] === "volume" && args[1] === "rm" && args.includes("deps-fail")))
})

test("依赖卷标记匹配时直接复用，不重复安装", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "prepare-deps-reuse-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, "app")
  await import("node:fs/promises").then(async (fs) => {
    await fs.mkdir(repo, { recursive: true })
    await writeFile(join(repo, "package.json"), JSON.stringify({ name: "app" }))
    await writeFile(join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }))
  })
  const plan = detectNodeDependencyPlan(repo)
  const digest = dependencyDigest(plan, "pirten-longrun-sandbox:latest")
  const calls = []
  const { result } = ensureSandboxDeps({
    repoDir: repo,
    volume: "deps-reuse",
    env: {},
    detect: () => ({ ready: true, fullyReady: true, engine: "podman" }),
    runner: (engine, args) => {
      calls.push(args)
      if (args[0] === "volume" && args[1] === "inspect") return { status: 0, stdout: "", stderr: "" }
      if (args[0] === "run" && args.includes("/deps/.pirten-deps.json")) {
        return { status: 0, stdout: digest, stderr: "" }
      }
      return { status: 1, stdout: "", stderr: "must not reinstall" }
    },
  })
  assert.equal(result.reused, true)
  assert.equal(result.volume, "deps-reuse")
  assert.equal(calls.some((args) => args[0] === "volume" && args[1] === "create"), false)
  assert.equal(calls.some((args) => args.some((arg) => String(arg).endsWith(":/source:ro"))), false)
})
