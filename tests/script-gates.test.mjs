import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
