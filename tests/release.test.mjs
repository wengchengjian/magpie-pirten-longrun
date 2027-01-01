import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import test from "node:test"

const releaseScript = fileURLToPath(new URL("../scripts/release.mjs", import.meta.url))
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

test("release.mjs 接受带点仓库名并离线完成发布预演", async () => {
  const dir = await mkdtemp(join(tmpdir(), "release-parse-repo-"))
  const bare = join(dir, "remote.git")
  const work = join(dir, "work")
  try {
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" })
    await mkdir(work, { recursive: true })
    git(work, "init", "-q", "-b", "main")
    git(work, "config", "user.name", "release-test")
    git(work, "config", "user.email", "release-test@example.com")
    await writeFile(join(work, "package.json"), JSON.stringify({
      name: "demo-plugin",
      version: "0.1.0",
      type: "module",
      files: ["CHANGELOG.md"],
    }, null, 2) + "\n")
    await writeFile(join(work, "CHANGELOG.md"), "# 更新记录\n\n## 0.1.0 — 2026-12-30\n\n- 测试发布预演\n")
    git(work, "add", "-A")
    git(work, "commit", "-q", "-m", "initial")

    const remoteUrl = "https://github.com/owner/foo.bar.git"
    git(work, "remote", "add", "origin", remoteUrl)
    git(work, "config", `url.${pathToFileURL(bare).href}.insteadOf`, remoteUrl)
    git(bare, "symbolic-ref", "HEAD", "refs/heads/main")
    git(work, "push", "-q", "origin", "main")
    git(work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")

    const result = spawnSync(process.execPath, [releaseScript], {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" },
    })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /发布预演 · owner\/foo\.bar · v0\.1\.0/)
    assert.doesNotMatch(result.stdout, /不是 GitHub 仓库/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("release.yml 在合并 main 后自动打 tag 发布，并保留 tag / 手动补发入口", async () => {
  const file = new URL("../.github/workflows/release.yml", import.meta.url)
  const src = (await readFile(file, "utf8")).replace(/\r\n/g, "\n")
  assert.match(src, /^on:\n  push:\n    branches:\n      - main\n    tags:\n      - "v\*"/m)
  assert.match(src, /^  workflow_dispatch:/m)
  assert.match(src, /git tag "\$TAG" "\$GITHUB_SHA"/)
  assert.match(src, /git push origin "refs\/tags\/\$TAG"/)
  assert.match(src, /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/)
})
