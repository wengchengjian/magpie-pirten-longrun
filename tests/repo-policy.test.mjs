import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import {
  CURATED_OPEN_SOURCE_REPOS,
  classifyRepoDenyReason,
  clearRepoDenylist,
  getDeniedRepoEntry,
  isRepoDenied,
  loadRepoDenylist,
  loadReposFromFile,
  normalizePinnedRepoSpec,
  normalizeRepoKeyString,
  parseRepoListInput,
  recordDeniedRepo,
  removeDeniedRepo,
  resolveCuratedPoolCandidates,
  summarizeRepoDenylist,
} from "../src/repo-policy.mjs"
import { isPermissiveSpdxLicense } from "../scripts/task-runner.mjs"

test("内置精选开源仓库池包含 60 个高置信度、非 Rust、宽松许可且跨语言交错的仓库", () => {
  assert.equal(CURATED_OPEN_SOURCE_REPOS.length, 60)
  const keys = new Set()
  const languages = new Set()
  for (const repo of CURATED_OPEN_SOURCE_REPOS) {
    assert.ok(repo.fullName.includes("/"), `invalid fullName: ${repo.fullName}`)
    assert.equal(repo.repoKey, `github:${repo.fullName.toLowerCase()}`)
    assert.ok(!keys.has(repo.repoKey), `duplicate curated repo: ${repo.repoKey}`)
    keys.add(repo.repoKey)
    assert.notEqual(repo.language.toLowerCase(), "rust")
    assert.equal(isPermissiveSpdxLicense(repo.license), true, `non-permissive license for ${repo.fullName}: ${repo.license}`)
    languages.add(repo.language)
  }
  assert.ok(languages.has("Python"))
  assert.ok(languages.has("Go"))
  assert.ok(languages.has("TypeScript") || languages.has("JavaScript"))
  // First 3 entries should interleave JS/TS, Python, Go.
  const top3Langs = new Set(CURATED_OPEN_SOURCE_REPOS.slice(0, 3).map((r) => r.language))
  assert.equal(top3Langs.size, 3)
})

test("仓库规格解析与文件加载支持 owner/repo、URL、github: 前缀、文本与 JSON 文件", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "repo-policy-spec-"))
  context.after(() => rm(root, { recursive: true, force: true }))

  assert.equal(normalizeRepoKeyString("https://github.com/TJ/Commander.js.git"), "github:tj/commander.js")
  assert.equal(normalizeRepoKeyString("remote:github.com/TJ/Commander.js"), "github:tj/commander.js")
  assert.equal(normalizeRepoKeyString("github:Colinhacks/Zod"), "github:colinhacks/zod")
  assert.equal(normalizeRepoKeyString("pallets/click"), "github:pallets/click")

  const pinnedCurated = normalizePinnedRepoSpec("https://github.com/colinhacks/zod")
  assert.equal(pinnedCurated.fullName, "colinhacks/zod")
  assert.equal(pinnedCurated.curated, true)
  assert.equal(pinnedCurated.confidence, "high")
  assert.equal(pinnedCurated.license, "MIT")

  const pinnedCustom = normalizePinnedRepoSpec("my-org/custom-lib")
  assert.equal(pinnedCustom.fullName, "my-org/custom-lib")
  assert.equal(pinnedCustom.curated, false)
  assert.equal(pinnedCustom.confidence, "user-specified")

  const deduped = parseRepoListInput(["colinhacks/zod", "https://github.com/colinhacks/zod.git", "pallets/click"])
  assert.deepEqual(deduped.map((r) => r.fullName), ["colinhacks/zod", "pallets/click"])

  assert.throws(() => parseRepoListInput(["not-a-valid-repo"]), /Invalid repository specification/)

  const txtFile = join(root, "repos.txt")
  await writeFile(txtFile, "# trusted repos\ncolinhacks/zod # schema\n\nhttps://github.com/spf13/cobra.git\n", "utf8")
  const fromTxt = loadReposFromFile(txtFile)
  assert.deepEqual(fromTxt.map((r) => r.fullName), ["colinhacks/zod", "spf13/cobra"])

  const jsonFile = join(root, "repos.json")
  await writeFile(jsonFile, JSON.stringify({ repos: ["pallets/flask", { fullName: "go-chi/chi" }] }), "utf8")
  const fromJson = loadReposFromFile(jsonFile)
  assert.deepEqual(fromJson.map((r) => r.fullName), ["pallets/flask", "go-chi/chi"])
})

test("全局拒绝列表支持原子增删查清空与重复命中累计", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "repo-policy-deny-"))
  context.after(() => rm(root, { recursive: true, force: true }))
  const denylistFile = join(root, "repo-denylist.json")

  assert.equal(loadRepoDenylist(denylistFile).version, 1)
  assert.equal(isRepoDenied(loadRepoDenylist(denylistFile), "acme/bad-repo"), false)

  const e1 = recordDeniedRepo(denylistFile, {
    fullName: "Acme/Bad-Repo",
    category: "safety_policy",
    reason: "session_blocked_by_cyber_policy",
    source: "runtime",
    taskId: "t1",
    accountId: "acc1",
  })
  assert.equal(e1.repoKey, "github:acme/bad-repo")
  assert.equal(e1.hits, 1)

  const e2 = recordDeniedRepo(denylistFile, {
    repoUrl: "https://github.com/acme/bad-repo.git",
    category: "safety_policy",
    reason: "hit again",
    source: "runtime",
  })
  assert.equal(e2.hits, 2)

  const loaded = loadRepoDenylist(denylistFile)
  assert.equal(isRepoDenied(loaded, "acme/bad-repo"), true)
  assert.equal(getDeniedRepoEntry(loaded, "https://github.com/acme/bad-repo.git")?.category, "safety_policy")

  const summary = summarizeRepoDenylist(loaded, denylistFile)
  assert.equal(summary.total, 1)
  assert.equal(summary.byCategory.safety_policy, 1)

  const removed = removeDeniedRepo(denylistFile, "acme/bad-repo")
  assert.equal(removed.removed, true)
  assert.equal(isRepoDenied(loadRepoDenylist(denylistFile), "acme/bad-repo"), false)

  recordDeniedRepo(denylistFile, { fullName: "org/a", category: "authorization", reason: "unapproved" })
  recordDeniedRepo(denylistFile, { fullName: "org/b", category: "license", reason: "restricted copyleft license" })
  const cleared = clearRepoDenylist(denylistFile)
  assert.equal(cleared.cleared, 2)
  assert.equal(Object.keys(loadRepoDenylist(denylistFile).repos).length, 0)
})

test("classifyRepoDenyReason 精准识别安全策略、许可与仓库授权失败，且不误伤账号鉴权或普通失败", () => {
  assert.equal(classifyRepoDenyReason("session_blocked_by_cyber_policy")?.category, "safety_policy")
  assert.equal(classifyRepoDenyReason("本次请求未通过模型安全审核，已退回")?.category, "safety_policy")
  assert.equal(classifyRepoDenyReason("该会话已被安全策略屏蔽")?.category, "safety_policy")
  assert.equal(classifyRepoDenyReason("", { reasonCode: "audit_blocked" })?.category, "safety_policy")

  assert.equal(classifyRepoDenyReason("restricted copyleft license: LICENSE (GPL-3.0)")?.category, "license")
  assert.equal(classifyRepoDenyReason("missing license authorization: no permissive LICENSE")?.category, "license")
  assert.equal(classifyRepoDenyReason("unclear license authorization: LICENSE")?.category, "license")

  assert.equal(classifyRepoDenyReason("该开源仓库未通过授权审核")?.category, "authorization")
  assert.equal(classifyRepoDenyReason("not authorized to process this repository")?.category, "authorization")
  assert.equal(classifyRepoDenyReason("", { reasonCode: "repo_authorization_denied" })?.category, "authorization")

  // Must NOT misclassify account auth, paused keys, Cloudflare, or normal test/network failures!
  assert.equal(classifyRepoDenyReason("Pirten auth_token expired; sign in again"), null)
  assert.equal(classifyRepoDenyReason("HTTP 401 authentication_error: invalid api key"), null)
  assert.equal(classifyRepoDenyReason("account \"182b\" is paused in pausedKeys (182b)"), null)
  assert.equal(classifyRepoDenyReason("Pirten quality API temporarily blocked by Cloudflare (HTTP 403)"), null)
  assert.equal(classifyRepoDenyReason("verifyCmd failed (exit=1): assertion error"), null)
  assert.equal(classifyRepoDenyReason("turn1 timed out after 300000ms"), null)
})

test("resolveCuratedPoolCandidates 支持默认精选池、仅用户指定仓库、合并模式及拒绝列表过滤", () => {
  const denylist = {
    version: 1,
    repos: {
      "github:tj/commander.js": {
        repoKey: "github:tj/commander.js",
        category: "safety_policy",
        reason: "blocked",
      },
      "github:my-org/denied-pinned": {
        repoKey: "github:my-org/denied-pinned",
        category: "authorization",
        reason: "unapproved",
      },
    },
  }

  // 1. Default: built-in curated pool minus denied repo
  const defaultRes = resolveCuratedPoolCandidates({ denylist })
  assert.equal(defaultRes.includeCurated, true)
  assert.equal(defaultRes.candidates.length, CURATED_OPEN_SOURCE_REPOS.length - 1)
  assert.ok(!defaultRes.candidates.some((r) => r.fullName === "tj/commander.js"))
  assert.equal(defaultRes.skipped.filter((s) => s.denied).length, 1)

  // 2. Explicit user repos only (default includeCurated = false when repos provided)
  const pinnedOnly = resolveCuratedPoolCandidates({
    repos: ["my-org/safe-lib", "my-org/denied-pinned"],
    denylist,
  })
  assert.equal(pinnedOnly.includeCurated, false)
  assert.deepEqual(pinnedOnly.candidates.map((r) => r.fullName), ["my-org/safe-lib"])
  assert.equal(pinnedOnly.skipped.length, 1)
  assert.equal(pinnedOnly.skipped[0].denied, true)

  // 3. Explicit user repos + includeCurated = true + language filter
  const mergedGo = resolveCuratedPoolCandidates({
    repos: ["my-org/custom-go"],
    includeCurated: true,
    language: "Go",
    denylist,
  })
  assert.equal(mergedGo.candidates[0].fullName, "my-org/custom-go")
  assert.ok(mergedGo.candidates.length > 10)
  assert.ok(mergedGo.candidates.slice(1).every((r) => r.language === "Go"))
})
