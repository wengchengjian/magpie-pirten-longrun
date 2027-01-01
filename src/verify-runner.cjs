#!/usr/bin/env node

const { spawnSync } = require("node:child_process")
const { existsSync, readFileSync } = require("node:fs")
const { join } = require("node:path")

const campaignDir = __dirname
const currentName = process.cwd().split(/[\\/]/).filter(Boolean).pop() || ""
const inferredIssue = /^issue-(\d+)$/.exec(currentName)?.[1] || ""
const issueNumber = String(process.argv[2] || inferredIssue).replace(/^#/, "")

if (!/^\d+$/.test(issueNumber)) {
  console.error("[verify] run from worktrees/issue-<number> or pass the issue number")
  process.exit(2)
}

const briefPath = join(campaignDir, "runs", `issue-${issueNumber}`, "brief.json")
if (!existsSync(briefPath)) {
  console.error(`[verify] brief not found: ${briefPath}`)
  process.exit(2)
}

let brief
try {
  brief = JSON.parse(readFileSync(briefPath, "utf8"))
} catch (error) {
  console.error(`[verify] cannot read ${briefPath}: ${error.message}`)
  process.exit(2)
}

const command = String(brief?.verifyCmd || "").trim()
if (!command) {
  console.error(`[verify] issue #${issueNumber} has no verifyCmd`)
  process.exit(2)
}

const cwd = brief.worktreePath && existsSync(brief.worktreePath) ? brief.worktreePath : process.cwd()
console.error(`[verify] issue #${issueNumber}: ${command}`)

const result = process.platform === "win32"
  ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
    cwd,
    env: process.env,
    stdio: "inherit",
    windowsHide: true,
    windowsVerbatimArguments: true,
  })
  : spawnSync("/bin/sh", ["-c", command], {
    cwd,
    env: process.env,
    stdio: "inherit",
  })

if (result.error) {
  console.error(`[verify] failed to start: ${result.error.message}`)
  process.exit(1)
}
if (result.signal) {
  console.error(`[verify] terminated by ${result.signal}`)
  process.exit(1)
}
process.exit(Number.isInteger(result.status) ? result.status : 1)
