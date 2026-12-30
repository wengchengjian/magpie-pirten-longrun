import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const script = fileURLToPath(new URL("../scripts/privacy-scan.mjs", import.meta.url))
const fakeToken = "ghp_" + "Q".repeat(36)

test("privacy-scan 扫描 Dockerfile 与无后缀 hook，输出命中但掩码 token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "privacy-scan-"))
  try {
    await mkdir(join(dir, "scripts", "hooks"), { recursive: true })
    await writeFile(join(dir, "Dockerfile"), `ENV TOKEN=${fakeToken}\n`)
    await writeFile(join(dir, "scripts", "hooks", "pre-commit"), `token ${fakeToken}\n`)

    const result = spawnSync(process.execPath, [script, dir], { encoding: "utf8" })
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /Dockerfile:1\s+\[GitHub token\]/)
    assert.match(result.stdout, /scripts\/hooks\/pre-commit:1\s+\[GitHub token\]/)
    assert.ok(!result.stdout.includes(fakeToken))
    assert.ok(!result.stderr.includes(fakeToken))
    assert.match(result.stdout, /ghp_…QQQQ/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
