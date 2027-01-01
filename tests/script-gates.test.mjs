import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

const root = join(import.meta.dirname, "..")
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "plugin gates-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function run(cwd, script, ...args) {
  const result = spawnSync(process.execPath, [join(root, "scripts", script), ...args], {
    cwd, env, encoding: "utf8", timeout: 15000,
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}

test("check.mjs 拒绝顶层为 null 的 package.json，保留合规汇总", (t) => {
  const dir = fixture(t)
  copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"))
  writeFileSync(join(dir, "package.json"), "null")

  const result = run(dir, "check.mjs")
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /package\.json.*对象/)
  assert.match(result.stdout, /通过 \d+ · 警告 \d+ · 失败 1\b/)
  assert.equal(result.stderr, "")
})

for (const contents of ['{"name":', "null"]) {
  test(`check-docs.mjs 对无效清单 ${contents} 报环境错误，退出 2`, (t) => {
    const dir = fixture(t)
    writeFileSync(join(dir, "package.json"), contents)

    const result = run(dir, "check-docs.mjs")
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /package\.json/)
    assert.doesNotMatch(result.stderr, /^\s+at /m)
  })
}

test("check-docs.mjs 检出 Git 转义的中文文件名中的断链", (t) => {
  const dir = fixture(t)
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" })
  git("init", "-q")
  git("config", "core.quotePath", "true")
  writeFileSync(join(dir, "package.json"), '{"version":"1.0.0"}')
  const doc = join(dir, "使用说明.md")
  const text = "[安装](./missing.md)\n"
  writeFileSync(doc, text)
  git("add", "-f", "使用说明.md")

  const result = run(dir, "check-docs.mjs")
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /使用说明\.md:1\s+→ \.\/missing\.md/)
  assert.equal(readFileSync(doc, "utf8"), text)
})

for (const [reason, contents] of [["缺失", null], ["解析失败", "{"]]) {
  test(`score.mjs --json 在 package.json ${reason}时准确报告 D3 扣分原因`, (t) => {
    const dir = fixture(t)
    writeFileSync(join(dir, "registry-entry.json"), '{"package":"demo"}')
    if (contents !== null) writeFileSync(join(dir, "package.json"), contents)

    const result = run(dir, "score.mjs", "--json")
    assert.equal(result.status, 1, result.stdout + result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.gate.ok, false)
    const docs = report.rows.find((row) => row.key === "D")
    assert.ok(docs.detail.includes(`D3 0/3：package.json ${reason}`), docs.detail.join("\n"))
  })
}

test("check-maintenance.mjs 用远端 tag 识别 CI 自动打出的当前版本", (t) => {
  const dir = fixture(t)
  const remote = join(dir, "remote.git")
  const work = join(dir, "work")
  const other = join(dir, "other")
  mkdirSync(work)
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, stdio: "pipe" })
  git(dir, "init", "--bare", "-q", remote)
  git(work, "init", "-q", "-b", "main")
  git(work, "config", "user.name", "gate-test")
  git(work, "config", "user.email", "gate-test@example.com")
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "demo", version: "1.0.1" }) + "\n")
  writeFileSync(join(work, "CHANGELOG.md"), "# 更新记录\n\n## 1.0.1 — 2027-01-01\n\n- new\n\n## 1.0.0 — 2026-12-31\n\n- old\n")
  git(work, "add", "-A")
  git(work, "commit", "-q", "-m", "release 1.0.1")
  git(work, "tag", "v1.0.0")
  git(work, "remote", "add", "origin", remote)
  git(work, "push", "-q", "-u", "origin", "main", "v1.0.0")

  git(dir, "clone", "-q", "-b", "main", remote, other)
  git(other, "config", "user.name", "ci")
  git(other, "config", "user.email", "ci@example.com")
  git(other, "tag", "v1.0.1")
  git(other, "push", "-q", "origin", "v1.0.1")
  git(work, "fetch", "-q", "origin", "main")
  assert.equal(execFileSync("git", ["tag", "--list", "v1.0.1"], { cwd: work, env, encoding: "utf8" }).trim(), "")

  const result = run(work, "check-maintenance.mjs")
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /当前版本 1\.0\.1 有 tag（v1\.0\.1）/)
})
