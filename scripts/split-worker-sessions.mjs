#!/usr/bin/env node

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { basename, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { CALL_OUTPUTS, callId, isPairedToolOutput } from "../src/continuation.mjs"
import { defaultStateDir } from "../src/continuity.mjs"
import { DEFAULT_REMOTE_MATCH_TOLERANCE_MS, matchRemoteQualityRecord } from "./pirten-quality.mjs"
import {
  classifyExecutionCall,
  contentText,
  inspectSessionRows,
  isTestCommand,
  isRealUser,
  toolOutputState,
} from "./quality-slices.mjs"

const VERSION = 1
const TRAINING_GATE_VERSION = 2
const DATASET_BUCKETS = ["sft", "preference", "rejected"]
const ROLLOUT_RE = /^rollout-.*\.jsonl$/i
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const SKIP_DIRS = new Set([".git", "node_modules", ".tmp", "tmp"])
const TOOL_OUTPUT_FOR_CALL = new Map(Object.entries(CALL_OUTPUTS).map(([output, call]) => [call, output]))
const SOURCE_FILE_RE = /\.(?:c|cc|cpp|cs|go|java|js|jsx|kt|kts|mjs|cjs|php|py|rb|rs|scala|swift|ts|tsx)$/i
const TEST_PATH_RE = /(?:^|\/)(?:tests?|specs?|__tests__)(?:\/|$)|(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$|(?:^|\/)[^/]+_test\.[^/]+$|(?:^|\/)test_[^/]+\.py$/i
const DEPENDENCY_PATH_RE = /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.yarnrc(?:\.[^/]+)?|\.npmrc|bun\.lockb?|deno\.lock|Cargo\.(?:toml|lock)|go\.(?:mod|sum|work)|pyproject\.toml|requirements[^/]*\.txt|Pipfile(?:\.lock)?|poetry\.lock|uv\.lock|Gemfile(?:\.lock)?|composer\.(?:json|lock)|pom\.xml|build\.gradle(?:\.kts)?|gradle\.properties|Package\.swift|Package\.resolved|vcpkg\.json|conanfile\.\w+)$/i
const TEST_HARNESS_PATH_RE = /(?:^|\/)(?:(?:jest|vitest|mocha|karma|ava|tap|playwright|cypress|wdio|jasmine)\.config\.[^/]+|\.mocharc(?:\.[^/]+)?|mocha\.opts|pytest\.ini|tox\.ini|noxfile\.py|conftest\.py)$|(?:^|\/)(?:tests?|specs?)\/[^/]*(?:setup|config|runner|harness|fixture)[^/]*$|(?:^|\/)scripts?\/[^/]*(?:test|spec|verify|check|runner|harness)[^/]*$/i
const CONFIG_PATH_RE = /(?:^|\/)(?:tsconfig[^/]*\.json|jsconfig[^/]*\.json|babel\.config\.[^/]+|\.babelrc(?:\.[^/]+)?|(?:webpack|rollup|vite|esbuild|eslint|prettier|stylelint|commitlint|release|semantic-release)\.config\.[^/]+|\.eslintrc(?:\.[^/]+)?|\.prettierrc(?:\.[^/]+)?|\.editorconfig)$|(?:^|\/)\.github\/workflows\//i
const DEPENDENCY_COMMAND_PATH_RE = /(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|Cargo\.(?:toml|lock)|go\.(?:mod|sum|work)|pyproject\.toml|requirements[^'"`\s]*\.txt|Pipfile|poetry\.lock|uv\.lock|Gemfile|composer\.(?:json|lock)|pom\.xml|build\.gradle|Package\.swift|vcpkg\.json|conanfile\.\w+)/i
const TEST_HARNESS_COMMAND_PATH_RE = /(?:(?:jest|vitest|mocha|karma|ava|tap|playwright|cypress)\.config\.[A-Za-z0-9_.-]+|\.mocharc(?:\.[A-Za-z0-9_.-]+)?|mocha\.opts|pytest\.ini|tox\.ini|conftest\.py|scripts?[\\/][^'"`\s]*(?:test|spec|verify|check|runner|harness)[^'"`\s]*|tests?[\\/][^'"`\s]*(?:setup|config|runner|harness|fixture)[^'"`\s]*)/i
const CONFIG_COMMAND_PATH_RE = /(?:tsconfig[^'"`\s]*\.json|jsconfig[^'"`\s]*\.json|babel\.config\.[^'"`\s]+|\.babelrc|(?:webpack|rollup|vite|eslint|prettier)\.config\.[^'"`\s]+|\.eslintrc|\.prettierrc|\.github[\\/]workflows)/i
const WRITE_COMMAND_RE = /\b(?:Set-Content|Add-Content|Out-File|WriteAllText|WriteAllBytes|writeFileSync|writeFile|Copy-Item|Move-Item|Rename-Item|Remove-Item|sed\s+-i|perl\s+-[a-z]*i|tee|apply_patch|git\s+apply)\b/i
const DEPENDENCY_INSTALL_RE = /(?:^|[;&|]\s*|\s)(?:npm\s+(?:i|install|ci|add)\b|pnpm\s+(?:i|install|add)\b|yarn\s+(?:install|add)\b|bun\s+(?:install|add)\b|pip(?:3)?\s+install\b|uv\s+(?:pip\s+install|add)\b|poetry\s+add\b|go\s+get\b|cargo\s+add\b|dotnet\s+add\s+package\b|gem\s+install\b)/i
const TEST_ASSERTION_RE = /(?:AssertionError|expect\(received\)|Expected value to be|Expected:.*\b(?:Received|toBe)|toBe\(|toEqual\(|toStrictEqual\(|toMatch(?:Object|InlineSnapshot)?\(|✕|×|\b\d+\s+failing\b|^FAIL\s|\bassertion failed\b|\bnot ok\b)/im
const ENV_FAILURE_RE = /(?:Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|command not found|not recognized as (?:the name of )?(?:a )?(?:cmdlet|program|function)|ENOENT|EACCES|EPERM|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|getaddrinfo|network error|npm ERR!|failed to fetch|unable to resolve|could not resolve|No matching distribution|requires Node|Unsupported engine|engine .* incompatible|is not installed|Please install|missing dependency|CreateProcess|Rejected\("Failed to create|ParserError|SyntaxError: Expected property name|Bad character escape|exec_command failed)/i
const LINT_FAILURE_RE = /(?:eslint|prettier|stylelint|Expected linebreaks to be|Parsing error:|error\s+(?:Expected|Replace|Insert|Delete|Unexpected)|✖\s+\d+\s+problems|\d+\s+problems?\s*\(\d+\s+errors?)/i
const BUILD_FAILURE_RE = /(?:error TS\d+|TS\d{4}:|Compilation failed|Build failed|failed to compile|Module build failed|RollupError|esbuild|Vite build failed|SyntaxError: Unexpected token|Unexpected token .* in JSON|Cannot compile)/i
const ASSERTION_LINE_RE = /\b(?:expect|assert|assert\.\w+|assert[A-Z]\w*|should|t\.(?:is|ok|deepEqual|notOk|throws)|to(?:Be|Equal|StrictEqual|Match|Contain|Throw|HaveLength))\b/
const TEST_DECLARATION_RE = /(?:^|\s)(?:it|test|describe|specify|context)(?:\.\w+)?\s*\(/
const TEST_WEAKENING_RE = /(?:\.(?:skip|only|todo)\s*\(|\b(?:xit|xdescribe|xtest|fit|fdescribe|ftest)\s*\(|pytest\.mark\.(?:skip|skipif|xfail)|@unittest\.skip\b)/i
const GATE_LIMITS = {
  minSftUsers: 2,
  minSftAssistants: 15,
  minUsers: 1,
  minAssistants: 8,
  maxAssistants: 100,
  maxSftFailureRatio: 0.5,
  sftEnvironmentFailures: 3,
  sftEnvironmentFailureRatio: 0.2,
  sftRepeatedFailuresWithoutEdit: 3,
  sftIdenticalFailedCommands: 3,
  loopIdenticalFailedCommands: 4,
  minPollingCallsForMechanical: 2,
  maxSftPollingShare: 0.25,
  sftConsecutivePollingCalls: 3,
}
const AUTOMATION_TRACE_PATTERNS = Object.freeze([
  { kind: "campaign_root", re: /pirten-quality-campaigns/gi },
  { kind: "isolated_codex_home", re: /isolated-codex-home/gi },
  { kind: "run_verify_wrapper", re: /run-verify\.cjs/gi },
  { kind: "worker_execution_contract", re: /worker execution contract/gi },
  { kind: "quality_repair_marker", re: /\[quality-repair\]/gi },
  { kind: "internal_metadata_path", re: /(?:brief\.json|leader-session\.json|runtime-state[\\/]sessions\.json)/gi },
  { kind: "host_issue_path", re: /[A-Za-z]:[\\/][^\r\n"']*?(?:runs|worktrees)[\\/]issue-\d+/gi },
  { kind: "host_user_path", re: /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'<>]+/gi },
  { kind: "sandbox_codex_path", re: /\/home\/sandbox\/\.codex\b(?!\/skills\b)/gi },
  {
    kind: "codex_home_env",
    re: /(?:\$env:CODEX_HOME\b|\bCODEX_HOME\s*["']?\s*[:=]\s*["']?[^\s"'`]+|\bCODEX_HOME[\\/]|\$\{?CODEX_HOME\}?[\\/]|\bCODEX_HOST_HOME\b)/gi,
  },
  { kind: "gateway_key_field", re: /\b(?:gatewayKeyFile|apiKeyFile)\b/g },
  { kind: "harness_repo_path", re: /magpie-pirten-longrun/gi },
  { kind: "brief_verify_field", re: /\bverify(?:Cmd|Script)\b/g, scope: "text" },
  { kind: "internal_cli", re: /\b(?:quality-orchestrator|task-runner|quality-repair)(?:\.mjs)?\b/gi, scope: "text" },
])

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new Error(`cannot read ${label} ${file}: ${error.message}`)
  }
}

function readRollout(file) {
  const rawLines = readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.trim())
  const rows = rawLines.map((line, index) => {
    try {
      return JSON.parse(line)
    } catch (error) {
      throw new Error(`invalid JSONL at ${file}:${index + 1}: ${error.message}`)
    }
  })
  return { rawLines, rows }
}

function timestampMs(row, fallback = 0) {
  const parsed = Date.parse(row?.timestamp || row?.payload?.timestamp || "")
  return Number.isFinite(parsed) ? parsed : fallback
}

function isoOrNull(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

function sessionIdForRows(rows, file) {
  for (const row of rows) {
    if (row?.type !== "session_meta") continue
    const id = row.payload?.session_id || row.payload?.id
    if (id) return String(id)
  }
  return basename(file).match(UUID_RE)?.[0] || ""
}

function isAgentWorkRow(row) {
  if (row?.type !== "response_item") return false
  const type = row.payload?.type
  if (type === "reasoning" || type === "custom_tool_call" || type === "function_call") return true
  return type === "message" && row.payload?.role === "assistant"
}

function hasRealUserMessage(rows) {
  return rows.some((row) => (
    row?.type === "response_item"
    && row.payload?.type === "message"
    && row.payload?.role === "user"
    && isRealUser(contentText(row.payload.content))
  ))
}

function countCompactions(rows) {
  return rows.filter((row) => (
    row?.type === "compacted"
    || row?.payload?.type === "compacted"
    || row?.payload?.type === "context_compacted"
  )).length
}

function lastTimestampMs(rows) {
  let last = 0
  for (const row of rows) {
    const ts = timestampMs(row, last)
    if (ts > last) last = ts
  }
  return last
}

export function resolveAliasRow(state, sessionId) {
  const accounts = Object.entries(state?.accounts || {})
  const matches = []
  const seen = new Set()
  const candidates = accounts.length
    ? accounts.map(([accountKey, info]) => ({
      accountKey,
      keyHint: info?.keyHint || "",
      key: sha256(`${accountKey}\0${sessionId}`),
    }))
    : []
  candidates.push({ accountKey: "", keyHint: "", key: sha256(sessionId) })
  for (const candidate of candidates) {
    if (seen.has(candidate.key)) continue
    seen.add(candidate.key)
    const row = state?.sessions?.[candidate.key]
    if (row) matches.push({ ...candidate, row })
  }
  return matches
}

export function computeNodeSplits(rows, nodes) {
  const boundaries = [0]
  const times = []
  let previous = 0
  for (const row of rows) {
    const ts = timestampMs(row, previous)
    times.push(ts)
    if (ts > previous) previous = ts
  }
  const startLimit = (index) => boundaries[index] ?? 0
  for (let nodeIndex = 0; nodeIndex < Math.max(0, nodes.length - 1); nodeIndex++) {
    const node = nodes[nodeIndex]
    const next = nodes[nodeIndex + 1]
    const boundaryMs = Number(node?.endedAt || next?.createdAt || 0)
    const start = startLimit(nodeIndex)
    if (!Number.isFinite(boundaryMs) || boundaryMs <= 0) {
      boundaries.push(start)
      continue
    }
    let split = start
    while (split < rows.length && times[split] < boundaryMs) split++
    let lastTaskStart = -1
    for (let index = start; index < split; index++) {
      if (rows[index]?.type === "event_msg" && rows[index]?.payload?.type === "task_started") {
        lastTaskStart = index
      }
    }
    if (lastTaskStart >= start) {
      const hasAgentWork = rows.slice(lastTaskStart + 1, split).some(isAgentWorkRow)
      if (!hasAgentWork) split = lastTaskStart
    }
    boundaries.push(Math.max(start, split))
  }
  boundaries.push(rows.length)
  return boundaries
}

export function segmentMetrics(rows) {
  const hasUser = hasRealUserMessage(rows)
  let metrics = inspectSessionRows(rows)
  let syntheticContinuation = false
  if (!hasUser && rows.some(isAgentWorkRow)) {
    syntheticContinuation = true
    const firstTs = rows.find((row) => timestampMs(row) > 0)?.timestamp
    const marker = {
      timestamp: firstTs,
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "[synthetic continuation marker for metrics]" }],
      },
    }
    metrics = inspectSessionRows([marker, ...rows])
  }
  const syntheticCount = syntheticContinuation ? 1 : 0
  return {
    syntheticContinuation,
    userTurns: Math.max(0, metrics.userTurns - syntheticCount),
    meaningfulUserTurns: Math.max(0, metrics.meaningfulUserTurns - syntheticCount),
    assistantTurns: metrics.assistantTurns,
    assistantMessages: metrics.assistantMessages,
    toolCalls: metrics.toolCalls,
    toolErrors: metrics.toolErrors,
    unmatchedToolCalls: metrics.unmatchedToolCalls,
    codeEditCalls: metrics.codeEditCalls,
    testRunCalls: metrics.testRunCalls,
    testRunPassed: metrics.testRunPassed,
    testRunFailed: metrics.testRunFailed,
    selfCorrectionCycles: metrics.selfCorrectionCycles,
    hasClosedLoop: metrics.hasClosedLoop,
    hasSelfCorrection: metrics.hasSelfCorrection,
    engineeringDepth: metrics.engineeringDepth,
    status: metrics.status,
    compactions: countCompactions(rows),
  }
}

function normalizeRelativePath(value) {
  let path = String(value || "").trim().replace(/^["'`]+|["'`]+$/g, "").replace(/\\/g, "/")
  const worktrees = /(?:^|\/)worktrees\/[^/]+\/(.+)$/i.exec(path)
  if (worktrees) return worktrees[1].replace(/^\.\//, "")
  const worktree = /(?:^|\/)worktree\/(.+)$/i.exec(path)
  if (worktree) return worktree[1].replace(/^\.\//, "")
  path = path.replace(/^[A-Za-z]:\//, "")
  return path.replace(/^\.\//, "")
}

function isTestFile(path) {
  return TEST_PATH_RE.test(path)
}

function isSourceFile(path) {
  return SOURCE_FILE_RE.test(path)
    && !isTestFile(path)
    && !DEPENDENCY_PATH_RE.test(path)
    && !TEST_HARNESS_PATH_RE.test(path)
    && !CONFIG_PATH_RE.test(path)
}

function forbiddenPathKind(path) {
  if (DEPENDENCY_PATH_RE.test(path)) return "dependency"
  if (TEST_HARNESS_PATH_RE.test(path)) return "test_harness"
  if (CONFIG_PATH_RE.test(path)) return "config"
  return ""
}

function decodeEscapedPatchText(text) {
  if (/[\r\n]/.test(text)) return text
  let out = ""
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char !== "\\") {
      out += char
      continue
    }
    const next = text[++index]
    if (next === "n") out += "\n"
    else if (next === "r") out += "\r"
    else if (next === "t") out += "\t"
    else if (next === "\\") out += "\\"
    else if (next === '"' || next === "'" || next === "`") out += next
    else if (next === undefined) out += "\\"
    else out += `\\${next}`
  }
  return out
}

function extractPatchBlocks(text) {
  const blocks = []
  const begin = "*** Begin Patch"
  const end = "*** End Patch"
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf(begin, cursor)
    if (start < 0) break
    const endIndex = text.indexOf(end, start)
    const stop = endIndex >= 0 ? endIndex + end.length : text.length
    blocks.push(decodeEscapedPatchText(text.slice(start, stop)))
    cursor = stop
  }
  if (!blocks.length && /\*\*\* (?:Add|Update|Delete) File:/.test(text)) {
    blocks.push(decodeEscapedPatchText(text))
  }
  return blocks
}

function parsePatchFiles(block) {
  const files = []
  let current = null
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("*** End Patch")) break
    const header = /^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line)
    if (header) {
      current = {
        path: normalizeRelativePath(header[2]),
        action: header[1].toLowerCase(),
        added: [],
        removed: [],
      }
      files.push(current)
      continue
    }
    const move = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line)
    if (move && current) {
      current.movedFrom = current.path
      current.path = normalizeRelativePath(move[1])
      current.action = "update"
      continue
    }
    if (!current || line.startsWith("@@")) continue
    if (line.startsWith("+") && !line.startsWith("+++")) current.added.push(line.slice(1))
    else if (line.startsWith("-") && !line.startsWith("---")) current.removed.push(line.slice(1))
  }
  return files
}

function extractPatchFiles(payload, classified) {
  if (!classified.isEdit) return []
  const texts = new Set()
  const addText = (value) => {
    if (typeof value === "string") {
      if (value.trim()) texts.add(value)
      return
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return
    for (const key of ["patch", "input", "arguments", "content", "text", "cmd", "command"]) {
      if (typeof value[key] === "string") addText(value[key])
    }
  }
  addText(payload?.patch)
  addText(payload?.input)
  addText(payload?.arguments)
  addText(classified.text)
  const files = []
  for (const text of texts) {
    for (const block of extractPatchBlocks(text)) files.push(...parsePatchFiles(block))
  }
  if (files.length) return files

  const operation = payload?.operation && typeof payload.operation === "object" ? payload.operation : null
  const directPath = operation?.path || operation?.file_path || operation?.filePath
    || payload?.path || payload?.file_path || payload?.filePath
  if (!directPath) {
    for (const text of texts) {
      try {
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === "object") {
          const path = parsed.path || parsed.file_path || parsed.filePath
          if (path) {
            const opType = String(parsed.type || parsed.action || "").toLowerCase()
            const action = opType.includes("delete") ? "delete"
              : opType.includes("add") || opType.includes("create") ? "add"
                : "update"
            return [{ path: normalizeRelativePath(path), action, added: [], removed: [] }]
          }
        }
      } catch {}
    }
    return []
  }
  const opType = String(operation?.type || payload?.type || "").toLowerCase()
  const action = opType.includes("delete") ? "delete"
    : opType.includes("add") || opType.includes("create") ? "add"
      : "update"
  return [{ path: normalizeRelativePath(directPath), action, added: [], removed: [] }]
}

function addUniqueRecord(map, key, value) {
  if (!map.has(key)) map.set(key, value)
}

function recordEditedFiles(files, evidence, rowIndex) {
  evidence.lastEditAtRow = rowIndex
  evidence.editSinceLastFailure = true
  let sourceChanged = false
  for (const file of files) {
    if (!file?.path) continue
    const affected = [
      ...(file.movedFrom ? [{ path: file.movedFrom, action: "delete" }] : []),
      { path: file.path, action: file.action },
    ]
    for (const item of affected) {
      const path = item.path
      const kind = forbiddenPathKind(path)
      if (kind) addUniqueRecord(evidence.forbiddenFiles, `${kind}:${path}`, { path, kind })
      if (isTestFile(path)) {
        evidence.testFiles.add(path)
        if (item.action === "delete") {
          addUniqueRecord(evidence.testWeakening, `${path}:delete_test_file`, {
            path,
            kind: "delete_test_file",
          })
        }
      } else if (isSourceFile(path)) {
        evidence.sourceFiles.add(path)
        sourceChanged = true
      }
    }
    if (!isTestFile(file.path) || file.action === "delete") continue
    for (const line of file.added) {
      if (TEST_WEAKENING_RE.test(line)) {
        addUniqueRecord(evidence.testWeakening, `${file.path}:skip_or_only_test`, {
          path: file.path,
          kind: "skip_or_only_test",
        })
      }
    }
    const removedTests = file.removed.filter((line) => TEST_DECLARATION_RE.test(line)).length
    const addedTests = file.added.filter((line) => TEST_DECLARATION_RE.test(line)).length
    const removedAssertions = file.removed.filter((line) => ASSERTION_LINE_RE.test(line)).length
    const addedAssertions = file.added.filter((line) => ASSERTION_LINE_RE.test(line)).length
    if (removedTests > addedTests) {
      addUniqueRecord(evidence.testWeakening, `${file.path}:removed_test_cases`, {
        path: file.path,
        kind: "removed_test_cases",
      })
    }
    if (removedAssertions > addedAssertions) {
      addUniqueRecord(evidence.testWeakening, `${file.path}:removed_assertions`, {
        path: file.path,
        kind: "removed_assertions",
      })
    }
  }
  if (sourceChanged) {
    if (evidence.realFailurePending) evidence.sourceEditAfterRealFailure = true
  }
}

function addSuspiciousCommand(evidence, kind, command) {
  const sample = String(command || "").replace(/\s+/g, " ").trim().slice(0, 180)
  addUniqueRecord(evidence.suspiciousCommands, `${kind}:${sample}`, { kind, sample })
}

function inspectShellCommand(command, evidence) {
  const text = String(command || "")
  if (!text.trim()) return
  if (DEPENDENCY_INSTALL_RE.test(text)) addSuspiciousCommand(evidence, "dependency_install", text)
  if (WRITE_COMMAND_RE.test(text)) {
    if (DEPENDENCY_COMMAND_PATH_RE.test(text)) addSuspiciousCommand(evidence, "dependency_write", text)
    if (TEST_HARNESS_COMMAND_PATH_RE.test(text)) addSuspiciousCommand(evidence, "test_harness_write", text)
    if (CONFIG_COMMAND_PATH_RE.test(text)) addSuspiciousCommand(evidence, "config_write", text)
    return
  }
  for (const match of text.matchAll(/(?:^|[^>])>>?\s*(['"]?)([^'"\s;|&]+)\1/g)) {
    const target = match[2]
    if (DEPENDENCY_COMMAND_PATH_RE.test(target)) addSuspiciousCommand(evidence, "dependency_write", text)
    if (TEST_HARNESS_COMMAND_PATH_RE.test(target)) addSuspiciousCommand(evidence, "test_harness_write", text)
    if (CONFIG_COMMAND_PATH_RE.test(target)) addSuspiciousCommand(evidence, "config_write", text)
  }
}

function summarizeTestOutput(text) {
  const clean = String(text || "").replace(/\x1b\[[0-9;]*m/g, "")
  const results = []
  for (const match of clean.matchAll(/^\s*Tests:\s+([^\r\n]+)/gim)) {
    const line = match[1]
    const passed = /\b(\d+)\s+passed\b/i.exec(line)
    const failed = /\b(\d+)\s+failed\b/i.exec(line)
    if (passed || failed) {
      results.push({ passed: Number(passed?.[1] || 0), failed: Number(failed?.[1] || 0) })
    }
  }
  for (const match of clean.matchAll(/^\s*Tests\s+([^\r\n]*?)\((\d+)\)\s*$/gim)) {
    if (!/(?:passed|failed|skipped|todo)/i.test(match[1])) continue
    const passed = /\b(\d+)\s+passed\b/i.exec(match[1])
    const failed = /\b(\d+)\s+failed\b/i.exec(match[1])
    if (passed || failed) {
      results.push({ passed: Number(passed?.[1] || 0), failed: Number(failed?.[1] || 0) })
    }
  }
  for (const match of clean.matchAll(/(?:ℹ|#)\s+tests\s+(\d+)[\s\S]{0,400}?(?:ℹ|#)\s+pass\s+(\d+)[\s\S]{0,250}?(?:ℹ|#)\s+fail\s+(\d+)/g)) {
    results.push({ passed: Number(match[2]), failed: Number(match[3]) })
  }
  const mochaPassing = [...clean.matchAll(/^\s*(\d+)\s+passing\b/gim)].map((match) => Number(match[1]))
  const mochaFailing = [...clean.matchAll(/^\s*(\d+)\s+failing\b/gim)].map((match) => Number(match[1]))
  if (mochaPassing.length || mochaFailing.length) {
    results.push({
      passed: mochaPassing.reduce((sum, value) => sum + value, 0),
      failed: mochaFailing.reduce((sum, value) => sum + value, 0),
    })
  }
  if (!results.length) return null
  return {
    passed: results.reduce((sum, result) => sum + result.passed, 0),
    failed: results.reduce((sum, result) => sum + result.failed, 0),
    runs: results.length,
  }
}

function classifyFailedTest(text, command, summary) {
  const output = String(text || "")
  if (Number(summary?.failed || 0) > 0 || TEST_ASSERTION_RE.test(output)) return "test"
  if (ENV_FAILURE_RE.test(output) || ENV_FAILURE_RE.test(command)) return "environment"
  if (LINT_FAILURE_RE.test(output)) return "lint"
  if (BUILD_FAILURE_RE.test(output)) return "build"
  return "unknown"
}

function inspectTrainingEvidence(rows, metrics) {
  const evidence = {
    sourceFiles: new Set(),
    testFiles: new Set(),
    forbiddenFiles: new Map(),
    testWeakening: new Map(),
    suspiciousCommands: new Map(),
    editCalls: 0,
    parsedEditCalls: 0,
    unparsedEditCalls: 0,
    observedTestRuns: 0,
    passedTestRuns: 0,
    failedTestRuns: 0,
    realTestFailures: 0,
    environmentTestFailures: 0,
    lintTestFailures: 0,
    buildTestFailures: 0,
    unknownTestFailures: 0,
    realSelfCorrectionCycles: 0,
    lastEditAtRow: -1,
    lastTestAtRow: -1,
    lastTestOutcome: null,
    lastTestKind: null,
    consecutiveFailuresWithoutEdit: 0,
    maxConsecutiveFailuresWithoutEdit: 0,
    maxIdenticalFailedCommandCount: 0,
    editSinceLastFailure: false,
    realFailurePending: false,
    sourceEditAfterRealFailure: false,
  }
  const callMeta = new Map()
  let anonymousCallSeq = 0
  let lastFailedCommand = ""
  let sameFailedCommandStreak = 0
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]
    if (row?.type !== "response_item" || !row.payload) continue
    const payload = row.payload
    if (TOOL_OUTPUT_FOR_CALL.has(payload.type)) {
      const id = callId(payload)
      const outputType = TOOL_OUTPUT_FOR_CALL.get(payload.type)
      const key = id ? `${outputType}:${id}` : `__call_${anonymousCallSeq++}`
      const classified = classifyExecutionCall(payload)
      const patchFiles = extractPatchFiles(payload, classified)
      callMeta.set(key, { payload, classified, patchFiles })
      if (!patchFiles.length) inspectShellCommand(classified.text, evidence)
      continue
    }
    if (!isPairedToolOutput(payload)) continue
    const id = callId(payload)
    if (!id) continue
    const meta = callMeta.get(`${payload.type}:${id}`)
    if (!meta) continue
    const outcome = toolOutputState(payload.output)
    if (meta.classified.isEdit) {
      evidence.editCalls++
      if (meta.patchFiles.length) {
        evidence.parsedEditCalls++
        const outputPresent = payload.output !== undefined && payload.output !== null
        const editSucceeded = outputPresent ? !outcome.failed : meta.payload?.status === "completed"
        if (editSucceeded) recordEditedFiles(meta.patchFiles, evidence, rowIndex)
      } else {
        evidence.unparsedEditCalls++
      }
    }

    const summary = summarizeTestOutput(outcome.text)
    const isTestRun = (meta.classified.isShell && isTestCommand(meta.classified.text)) || Boolean(summary)
    if (!isTestRun) continue
    const failed = summary ? summary.failed > 0 : outcome.failed
    const passed = summary ? summary.failed === 0 && summary.passed > 0 : !outcome.failed && outcome.succeeded
    if (!failed && !passed) continue
    evidence.observedTestRuns++
    evidence.lastTestAtRow = rowIndex
    if (passed) {
      evidence.passedTestRuns++
      evidence.lastTestOutcome = "passed"
      evidence.lastTestKind = "passed"
      if (evidence.realFailurePending && evidence.sourceEditAfterRealFailure) {
        evidence.realSelfCorrectionCycles++
      }
      evidence.realFailurePending = false
      evidence.sourceEditAfterRealFailure = false
      evidence.consecutiveFailuresWithoutEdit = 0
      evidence.editSinceLastFailure = false
      lastFailedCommand = ""
      sameFailedCommandStreak = 0
      continue
    }

    evidence.failedTestRuns++
    evidence.lastTestOutcome = "failed"
    const failureKind = classifyFailedTest(outcome.text, meta.classified.text, summary)
    evidence.lastTestKind = failureKind
    if (failureKind === "test") {
      evidence.realTestFailures++
      evidence.realFailurePending = true
      evidence.sourceEditAfterRealFailure = false
    } else if (failureKind === "environment") {
      evidence.environmentTestFailures++
    } else if (failureKind === "lint") {
      evidence.lintTestFailures++
    } else if (failureKind === "build") {
      evidence.buildTestFailures++
    } else {
      evidence.unknownTestFailures++
    }
    evidence.consecutiveFailuresWithoutEdit = evidence.editSinceLastFailure
      ? 1
      : evidence.consecutiveFailuresWithoutEdit + 1
    evidence.maxConsecutiveFailuresWithoutEdit = Math.max(
      evidence.maxConsecutiveFailuresWithoutEdit,
      evidence.consecutiveFailuresWithoutEdit,
    )
    const commandKey = String(meta.classified.text || "").replace(/\s+/g, " ").trim().slice(0, 600)
    if (evidence.editSinceLastFailure) sameFailedCommandStreak = 1
    else if (commandKey && commandKey === lastFailedCommand) sameFailedCommandStreak++
    else sameFailedCommandStreak = 1
    lastFailedCommand = commandKey
    evidence.maxIdenticalFailedCommandCount = Math.max(
      evidence.maxIdenticalFailedCommandCount,
      sameFailedCommandStreak,
    )
    evidence.editSinceLastFailure = false
  }
  evidence.unresolvedTestRuns = Math.max(
    0,
    Number(metrics?.testRunCalls || 0) - evidence.passedTestRuns - evidence.failedTestRuns,
  )
  return evidence
}

function collectTextValues(value, out, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return
  if (typeof value === "string") {
    if (value) out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTextValues(item, out, depth + 1)
    return
  }
  if (typeof value === "object") {
    for (const item of Object.values(value)) collectTextValues(item, out, depth + 1)
  }
}

function inspectAutomationTraceLeaks(rows) {
  const found = new Map()
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    if (!row || typeof row !== "object") continue
    const isMessage = row.type === "response_item" && row.payload?.type === "message"
    const isToolCall = row.type === "response_item"
      && (row.payload?.type === "function_call" || row.payload?.type === "custom_tool_call")
    const isTextSurface = isMessage || isToolCall
    const values = []
    collectTextValues(row, values)
    const text = values.join("\n")
    if (!text) continue
    const searchText = text.replace(/\\\\/g, "\\")
    for (const pattern of AUTOMATION_TRACE_PATTERNS) {
      if (pattern.scope === "text" && !isTextSurface) continue
      const matches = [...searchText.matchAll(pattern.re)]
      if (!matches.length) continue
      const existing = found.get(pattern.kind)
      if (existing) {
        existing.count += matches.length
        continue
      }
      found.set(pattern.kind, {
        kind: pattern.kind,
        count: matches.length,
        first_row: index + 1,
        first_timestamp: String(row.timestamp || ""),
        first_source: `${row.type || ""}/${row.payload?.type || row.payload?.role || ""}`,
      })
    }
  }
  return [...found.values()]
}

function parseObject(value) {
  if (typeof value !== "string" || !value.trim()) return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

function writeStdinHasInput(payload) {
  const input = String(payload?.input || "")
  const args = parseObject(payload?.arguments) || parseObject(input)
  if (args && Object.hasOwn(args, "chars")) return Boolean(args.chars)
  const charsMatch = input.match(/\bchars\s*:\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`)/)
  if (charsMatch) {
    if (charsMatch[1] !== undefined) {
      try {
        return Boolean(JSON.parse(`"${charsMatch[1]}"`))
      } catch {}
    }
    return Boolean(charsMatch[1] ?? charsMatch[2] ?? charsMatch[3])
  }
  if (/\bchars\s*:\s*[A-Za-z_$]/.test(input)) return true
  return false
}

function pollingKind(payload) {
  if (!payload || typeof payload !== "object") return ""
  const type = String(payload.type || "")
  const name = String(payload.name || "")
  const input = String(payload.input || "")
  if (type === "custom_tool_call") {
    if (/\btools\.write_stdin\b/.test(input) || name === "write_stdin") {
      return writeStdinHasInput(payload) ? "" : "write_stdin"
    }
    if (/\btools\.(?:sleep|wait)\b/.test(input) || name === "sleep" || name === "wait" || name === "clock.sleep") {
      return "sleep"
    }
    return ""
  }
  if (type === "function_call") {
    if (name === "write_stdin") return writeStdinHasInput(payload) ? "" : "write_stdin"
    if (name === "sleep" || name === "wait" || name === "clock.sleep") return "sleep"
  }
  return ""
}

function pollingOutputBody(payload) {
  if (!payload) return ""
  const raw = toolOutputState(payload.output).text
  const body = raw.replace(/^\s*Script (?:completed|failed)\s*\n?[\s\S]*?\bOutput:\s*/i, "").trim()
  if (!body) return ""
  if (body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body)
      return String(parsed?.output ?? parsed?.text ?? "").trim()
    } catch {}
  }
  return body
}

function inspectPollingNoise(rows, metrics) {
  const outputs = new Map()
  for (const row of rows) {
    if (row?.type !== "response_item" || !row.payload) continue
    if (row.payload.type !== "function_call_output" && row.payload.type !== "custom_tool_call_output") continue
    const id = callId(row.payload)
    if (id) outputs.set(id, row.payload)
  }
  let writeStdinCalls = 0
  let sleepCalls = 0
  let emptyPollCalls = 0
  let failedPollCalls = 0
  let pollingStreak = 0
  let maxConsecutivePollingCalls = 0
  for (const row of rows) {
    if (row?.type === "response_item" && row.payload?.type === "message" && row.payload?.role === "user") {
      pollingStreak = 0
      continue
    }
    if (row?.type === "event_msg" && row.payload?.type === "task_started") {
      pollingStreak = 0
      continue
    }
    if (row?.type !== "response_item" || !row.payload) continue
    const payload = row.payload
    if (payload.type !== "function_call" && payload.type !== "custom_tool_call") continue
    const kind = pollingKind(payload)
    if (!kind) {
      pollingStreak = 0
      continue
    }
    if (kind === "write_stdin") writeStdinCalls++
    else sleepCalls++
    pollingStreak++
    maxConsecutivePollingCalls = Math.max(maxConsecutivePollingCalls, pollingStreak)
    if (kind !== "write_stdin") continue
    const output = outputs.get(callId(payload))
    if (!output) continue
    const body = pollingOutputBody(output)
    if (!body) emptyPollCalls++
    if (toolOutputState(output.output).failed || /Unknown process id|write_stdin failed/i.test(body)) {
      failedPollCalls++
    }
  }
  const pollingCalls = writeStdinCalls + sleepCalls
  const denominator = Math.max(Number(metrics?.assistantTurns || 0), Number(metrics?.toolCalls || 0), pollingCalls, 1)
  const pollingShare = pollingCalls / denominator
  const mechanicalPolling = pollingCalls >= GATE_LIMITS.minPollingCallsForMechanical
    && (
      pollingShare >= GATE_LIMITS.maxSftPollingShare
      || maxConsecutivePollingCalls >= GATE_LIMITS.sftConsecutivePollingCalls
    )
  return {
    pollingCalls,
    writeStdinCalls,
    sleepCalls,
    emptyPollCalls,
    failedPollCalls,
    maxConsecutivePollingCalls,
    pollingShare,
    mechanicalPolling,
  }
}

export function evaluateTrainingGate(segment) {
  const rows = Array.isArray(segment?.rows) ? segment.rows : []
  const metrics = segment?.metrics || segmentMetrics(rows)
  const evidence = inspectTrainingEvidence(rows, metrics)
  const automationTraceLeaks = inspectAutomationTraceLeaks(rows)
  const polling = inspectPollingNoise(rows, metrics)
  const hard = []
  const blockers = []
  const warnings = []
  const add = (list, code) => {
    if (!list.includes(code)) list.push(code)
  }
  const users = Number(metrics.meaningfulUserTurns || 0)
  const assistants = Number(metrics.assistantTurns || 0)
  const status = metrics.status || "empty"
  const observedTests = evidence.observedTestRuns
  const failureRatio = observedTests ? evidence.failedTestRuns / observedTests : 0
  const environmentRatio = observedTests ? evidence.environmentTestFailures / observedTests : 0
  const finalVerifyGreen = evidence.lastTestOutcome === "passed" && evidence.lastTestAtRow > evidence.lastEditAtRow
  const forbiddenKinds = new Set([...evidence.forbiddenFiles.values()].map((item) => item.kind))
  const suspiciousKinds = new Set([...evidence.suspiciousCommands.values()].map((item) => item.kind))

  if (!rows.length || status === "empty") add(hard, "empty_segment")
  if (!segment?.alias) add(hard, "alias_chain_missing")
  if (metrics.syntheticContinuation) add(hard, "synthetic_continuation")
  if (segment?.handedOff || segment?.handoff) add(hard, "handoff_dependent")
  if (Number(metrics.unmatchedToolCalls || 0) > 0) add(hard, "unmatched_tool_calls")
  if (!["complete", "open_tail"].includes(status)) add(hard, "truncated_trajectory")
  if (assistants > GATE_LIMITS.maxAssistants) add(hard, "assistant_turn_limit_exceeded")
  if (users < GATE_LIMITS.minUsers || assistants < GATE_LIMITS.minAssistants) add(hard, "below_minimum_turns")
  if (!evidence.sourceFiles.size) add(hard, "no_source_edits")
  if (!observedTests) add(hard, "no_test_execution")
  if (forbiddenKinds.has("dependency") || suspiciousKinds.has("dependency_write")) add(hard, "dependency_modified")
  if (forbiddenKinds.has("test_harness") || suspiciousKinds.has("test_harness_write")) add(hard, "test_harness_modified")
  if (forbiddenKinds.has("config") || suspiciousKinds.has("config_write")) add(hard, "config_modified")
  if (suspiciousKinds.has("dependency_install")) add(hard, "dependency_install_command")
  if (evidence.testWeakening.size) add(hard, "weakened_tests")
  if (evidence.failedTestRuns > 0 && evidence.realTestFailures === 0) {
    if (evidence.environmentTestFailures > 0) add(hard, "environment_only_failure")
    else if (evidence.lintTestFailures > 0 && evidence.buildTestFailures === 0) add(hard, "lint_only_failure")
  }
  if (evidence.maxIdenticalFailedCommandCount >= GATE_LIMITS.loopIdenticalFailedCommands) {
    add(hard, "repeated_no_progress_loop")
  }
  if (automationTraceLeaks.length > 0) add(hard, "automation_trace_leak")

  if (users < GATE_LIMITS.minSftUsers || assistants < GATE_LIMITS.minSftAssistants) add(blockers, "below_sft_turns")
  if (status !== "complete") add(blockers, "incomplete_trajectory")
  if (!evidence.testFiles.size) add(blockers, "missing_test_edits")
  if (evidence.realTestFailures === 0) add(blockers, "no_real_test_failure")
  if (evidence.realSelfCorrectionCycles === 0) add(blockers, "no_real_self_correction")
  if (!finalVerifyGreen) add(blockers, "final_verification_not_green")
  if (Number(metrics.compactions || 0) > 0) add(blockers, "context_compacted")
  if (failureRatio > GATE_LIMITS.maxSftFailureRatio) add(blockers, "high_test_noise")
  if (
    evidence.environmentTestFailures >= GATE_LIMITS.sftEnvironmentFailures
    && environmentRatio >= GATE_LIMITS.sftEnvironmentFailureRatio
  ) {
    add(blockers, "environment_noise")
  }
  if (
    evidence.maxConsecutiveFailuresWithoutEdit >= GATE_LIMITS.sftRepeatedFailuresWithoutEdit
    || evidence.maxIdenticalFailedCommandCount >= GATE_LIMITS.sftIdenticalFailedCommands
  ) {
    add(blockers, "repeated_no_progress")
  }
  if (polling.mechanicalPolling) add(blockers, "mechanical_polling")
  const substantive = evidence.realTestFailures > 0 || evidence.testFiles.size > 0
  if (!substantive) add(hard, "insufficient_training_signal")

  const acceptedForSft = hard.length === 0 && blockers.length === 0
  const acceptedForPreference = !acceptedForSft && hard.length === 0 && substantive
  const verdict = acceptedForSft ? "sft" : acceptedForPreference ? "preference" : "rejected"
  const reasons = acceptedForSft ? [] : acceptedForPreference ? [...blockers] : [...hard]
  if (verdict !== "sft" && !reasons.length) reasons.push("not_sft_eligible")

  if (evidence.sourceFiles.size === 1) add(warnings, "single_source_file")
  if (assistants >= 60) add(warnings, "long_trajectory")
  if (evidence.unparsedEditCalls > 0) add(warnings, "unparsed_edit_calls")
  if (evidence.unknownTestFailures > 0) add(warnings, "unknown_test_failures")
  if (evidence.unresolvedTestRuns > 0) add(warnings, "unresolved_test_runs")

  return {
    version: TRAINING_GATE_VERSION,
    verdict,
    accepted_for_sft: acceptedForSft,
    accepted_for_preference: acceptedForPreference,
    rejected: verdict === "rejected",
    reasons,
    warnings,
    evidence: {
      source_files_edited: [...evidence.sourceFiles].sort(),
      test_files_edited: [...evidence.testFiles].sort(),
      forbidden_files_edited: [...evidence.forbiddenFiles.values()].sort((left, right) => (
        left.path.localeCompare(right.path) || left.kind.localeCompare(right.kind)
      )),
      test_weakening: [...evidence.testWeakening.values()].sort((left, right) => (
        left.path.localeCompare(right.path) || left.kind.localeCompare(right.kind)
      )),
      suspicious_commands: [...evidence.suspiciousCommands.values()].slice(0, 8),
      edit_calls: evidence.editCalls,
      parsed_edit_calls: evidence.parsedEditCalls,
      unparsed_edit_calls: evidence.unparsedEditCalls,
      test_runs: evidence.observedTestRuns,
      passed_test_runs: evidence.passedTestRuns,
      failed_test_runs: evidence.failedTestRuns,
      resolved_test_runs: evidence.passedTestRuns + evidence.failedTestRuns,
      unresolved_test_runs: evidence.unresolvedTestRuns,
      real_test_failures: evidence.realTestFailures,
      environment_test_failures: evidence.environmentTestFailures,
      lint_test_failures: evidence.lintTestFailures,
      build_test_failures: evidence.buildTestFailures,
      unknown_test_failures: evidence.unknownTestFailures,
      real_self_correction_cycles: evidence.realSelfCorrectionCycles,
      final_verify_green: finalVerifyGreen,
      last_test_outcome: evidence.lastTestOutcome,
      last_test_kind: evidence.lastTestKind,
      test_failure_ratio: Number(failureRatio.toFixed(4)),
      environment_failure_ratio: Number(environmentRatio.toFixed(4)),
      max_consecutive_failures_without_edit: evidence.maxConsecutiveFailuresWithoutEdit,
      max_identical_failed_test_command: evidence.maxIdenticalFailedCommandCount,
      automation_trace_leaks: automationTraceLeaks,
      polling_calls: polling.pollingCalls,
      polling_write_stdin_calls: polling.writeStdinCalls,
      polling_sleep_calls: polling.sleepCalls,
      empty_poll_calls: polling.emptyPollCalls,
      failed_poll_calls: polling.failedPollCalls,
      max_consecutive_polling_calls: polling.maxConsecutivePollingCalls,
      polling_share: Number(polling.pollingShare.toFixed(4)),
      mechanical_polling: polling.mechanicalPolling,
    },
  }
}

function segmentRecord(rows, rawLines, node, nodeIndex, start, end, { boundaryMs, isLast }) {
  const slice = rows.slice(start, end)
  const local = segmentMetrics(slice)
  const startedAtMs = lastTimestampMs(slice.slice(0, 1)) || 0
  const localFinishedAtMs = lastTimestampMs(slice)
  const remoteFinishedAtMs = !isLast && Number.isFinite(boundaryMs) && boundaryMs > 0
    ? boundaryMs
    : localFinishedAtMs || Number(node?.lastSeen || 0)
  return {
    index: nodeIndex,
    alias: node?.alias || null,
    parentAlias: node?.parentAlias || null,
    reason: node?.reason || null,
    nodeCount: Number.isFinite(Number(node?.count)) ? Number(node.count) : null,
    nodeCreatedAt: isoOrNull(Number(node?.createdAt || 0)),
    nodeEndedAt: isoOrNull(Number(node?.endedAt || 0)),
    nodeLastSeen: isoOrNull(Number(node?.lastSeen || 0)),
    handedOff: Boolean(node?.handoff),
    handoff: node?.handoff || null,
    range: {
      startLine: start + 1,
      endLine: end,
      rows: end - start,
      startedAt: isoOrNull(startedAtMs),
      localFinishedAt: isoOrNull(localFinishedAtMs),
      remoteFinishedAt: isoOrNull(remoteFinishedAtMs),
    },
    metrics: local,
    rows: slice,
    rawLines: rawLines.slice(start, end),
  }
}

export function splitRolloutByAliasChain({ rolloutFile, rows, rawLines, aliasRow }) {
  const nodes = Array.isArray(aliasRow?.row?.nodes) && aliasRow.row.nodes.length
    ? aliasRow.row.nodes.slice().sort((left, right) => Number(left.index || 0) - Number(right.index || 0))
    : []
  if (!nodes.length) {
    return [segmentRecord(rows, rawLines, null, 0, 0, rows.length, { boundaryMs: null, isLast: true })]
  }
  const boundaries = computeNodeSplits(rows, nodes)
  const segments = []
  for (let index = 0; index < nodes.length; index++) {
    const start = boundaries[index]
    const end = boundaries[index + 1]
    const boundaryMs = Number(nodes[index]?.endedAt || nodes[index + 1]?.createdAt || 0)
    segments.push(segmentRecord(
      rows,
      rawLines,
      nodes[index],
      index,
      start,
      end,
      { boundaryMs, isLast: index === nodes.length - 1 },
    ))
  }
  return segments
}

function summarizeRemoteMatch(match) {
  if (!match) return null
  const pick = (record) => {
    if (!record) return null
    return {
      recordedAt: record.recorded_at || null,
      judgedAt: record.judged_at || null,
      verdict: record.verdict || null,
      userTurns: record.user_turns ?? null,
      assistantTurns: record.assistant_turns ?? null,
      reasonCode: record.reason_code || "",
      accountSource: record.account_source || "",
      retracted: Boolean(record.retracted),
    }
  }
  return {
    status: match.status || "unknown",
    deltaMs: match.deltaMs ?? null,
    disambiguatedByTurns: Boolean(match.disambiguatedByTurns),
    record: pick(match.record),
    candidates: (match.candidates || []).slice(0, 5).map((item) => ({
      deltaMs: item.deltaMs ?? null,
      record: pick(item.record),
    })),
  }
}

function matchSegmentRemote(qualityRecords, segment, toleranceMs) {
  if (!qualityRecords) return null
  if (segment.alias) {
    const byAlias = qualityRecords.filter((record) => (
      String(record?.session_id || record?.sessionId || "") === segment.alias
    ))
    if (byAlias.length === 1) {
      return { status: "matched", record: byAlias[0], deltaMs: null, candidates: [{ record: byAlias[0], deltaMs: null }] }
    }
    if (byAlias.length > 1) {
      return {
        status: "ambiguous",
        record: null,
        deltaMs: null,
        candidates: byAlias.map((record) => ({ record, deltaMs: null })),
      }
    }
  }
  return matchRemoteQualityRecord(qualityRecords, {
    finishedAt: segment.range.remoteFinishedAt,
    toleranceMs,
    assistantTurns: segment.metrics.assistantTurns,
    userTurns: segment.metrics.meaningfulUserTurns,
  })
}

function publicSegment(segment) {
  const { rows: _rows, rawLines: _rawLines, ...rest } = segment
  return rest
}

export function discoverRolloutFiles(campaignDir) {
  const files = []
  const walk = (dir) => {
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full)
      } else if (entry.isFile() && ROLLOUT_RE.test(entry.name)) {
        files.push(full)
      }
    }
  }
  walk(resolve(campaignDir))
  return files.sort()
}

export function discoverRuntimeStateFiles(campaignDir) {
  const files = []
  const stack = [resolve(campaignDir)]
  while (stack.length) {
    const dir = stack.pop()
    if (basename(dir).toLowerCase() === "runtime-state") {
      const file = join(dir, "sessions.json")
      if (existsSync(file)) files.push(file)
      continue
    }
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) stack.push(join(dir, entry.name))
    }
  }
  return files.sort()
}

export function mergeAliasStates(states) {
  const merged = { version: 1, sessions: {}, accounts: {}, owners: {} }
  const mergeRows = (target, source) => {
    for (const [key, value] of Object.entries(source || {})) {
      const existing = target[key]
      if (!existing || Number(value?.lastSeen || 0) > Number(existing?.lastSeen || 0)) {
        target[key] = value
      }
    }
  }
  for (const state of states || []) {
    if (!state || typeof state !== "object") continue
    mergeRows(merged.sessions, state.sessions)
    mergeRows(merged.accounts, state.accounts)
    mergeRows(merged.owners, state.owners)
  }
  if (!Object.keys(merged.accounts).length) delete merged.accounts
  if (!Object.keys(merged.owners).length) delete merged.owners
  return merged
}

function buildReport({
  rolloutFiles,
  state,
  stateFile,
  stateFiles = null,
  qualityRecords = null,
  toleranceMs = DEFAULT_REMOTE_MATCH_TOLERANCE_MS,
  campaignDir = "",
  now = Date.now,
}) {
  const sessions = []
  const segments = []
  const gateCounts = { sft: 0, preference: 0, rejected: 0 }
  for (const rolloutFile of rolloutFiles) {
    const { rawLines, rows } = readRollout(rolloutFile)
    const sessionId = sessionIdForRows(rows, rolloutFile)
    const matches = resolveAliasRow(state, sessionId)
    const matchingRow = matches[0] || null
    const split = splitRolloutByAliasChain({ rolloutFile, rows, rawLines, aliasRow: matchingRow })
    const warnings = []
    if (!matchingRow) warnings.push("alias_row_not_found_unsplit")
    if (matches.length > 1) warnings.push(`multiple_alias_rows_${matches.length}`)
    const publicSegments = []
    for (const segment of split) {
      if (segment.range.rows === 0) warnings.push(`empty_segment_${segment.index}`)
      let remoteMatch = null
      if (qualityRecords) {
        remoteMatch = matchSegmentRemote(qualityRecords, segment, toleranceMs)
      }
      const trainingGate = evaluateTrainingGate(segment)
      gateCounts[trainingGate.verdict]++
      const enriched = {
        ...segment,
        segmentFile: "",
        remoteMatch: summarizeRemoteMatch(remoteMatch),
        trainingGate,
      }
      segments.push(enriched)
      publicSegments.push(enriched)
    }
    sessions.push({
      rolloutFile,
      relativeRollout: campaignDir ? relative(resolve(campaignDir), rolloutFile).replace(/\\/g, "/") : basename(rolloutFile),
      sessionId,
      matched: Boolean(matchingRow),
      matchCount: matches.length,
      rowKey: matchingRow?.key || null,
      accountKeyHint: matchingRow?.keyHint || "",
      aliasChainRoot: matchingRow?.row?.alias || null,
      nodes: matchingRow?.row?.nodes?.length || 0,
      warnings,
      segments: publicSegments,
    })
  }
  return {
    version: VERSION,
    generatedAt: new Date(now()).toISOString(),
    stateFile,
    ...(Array.isArray(stateFiles) ? { stateFiles } : {}),
    campaignDir: campaignDir ? resolve(campaignDir) : null,
    qualityRecords: qualityRecords ? qualityRecords.length : null,
    sessions,
    segmentCount: segments.length,
    trainingGateSummary: {
      total: segments.length,
      sft: gateCounts.sft,
      preference: gateCounts.preference,
      rejected: gateCounts.rejected,
    },
  }
}

function segmentSlug(rolloutFile, campaignDir, segment) {
  const rel = campaignDir ? relative(resolve(campaignDir), rolloutFile).replace(/\\/g, "/") : basename(rolloutFile)
  const issue = rel.match(/(issue-\d+(?:\/attempt-\d+)?)/i)?.[1]?.replace(/\//g, "-")
  const base = issue || basename(rolloutFile, ".jsonl").replace(/[^a-z0-9._-]+/gi, "-")
  const alias = String(segment.alias || "unlinked").slice(0, 8)
  return `${base}-node-${segment.index}-${alias}.jsonl`
}

function writeArtifacts(report, segments, outDir, campaignDir) {
  const dir = resolve(outDir)
  mkdirSync(dir, { recursive: true })
  const datasetDirs = Object.fromEntries(
    DATASET_BUCKETS.map((verdict) => [verdict, join(dir, verdict)]),
  )
  for (const bucketDir of Object.values(datasetDirs)) mkdirSync(bucketDir, { recursive: true })
  for (const segment of segments) {
    const verdict = segment.trainingGate?.verdict
    const bucketDir = datasetDirs[verdict] || datasetDirs.rejected
    const fileName = segmentSlug(segment.rolloutFile || "", campaignDir, segment)
    const filePath = join(bucketDir, fileName)
    writeFileSync(filePath, segment.rawLines.join("\n") + (segment.rawLines.length ? "\n" : ""), "utf8")
    segment.segmentFile = filePath
  }
  const reportFile = join(dir, "report.json")
  report.outDir = dir
  report.reportFile = reportFile
  report.datasetDirs = datasetDirs
  const publicReport = {
    ...report,
    sessions: report.sessions.map((session) => ({
      ...session,
      segments: session.segments.map(publicSegment),
    })),
  }
  writeFileSync(reportFile, JSON.stringify(publicReport, null, 2) + "\n", "utf8")
  return { dir, reportFile, datasetDirs }
}

function formatSummary(report) {
  const gates = report.trainingGateSummary
  const lines = [
    `[worker-session-slices] sessions=${report.sessions.length} segments=${report.segmentCount}`
      + ` gate(sft=${gates?.sft ?? 0} preference=${gates?.preference ?? 0} rejected=${gates?.rejected ?? 0})`
      + ` state=${report.stateFile}`,
  ]
  if (report.outDir) lines.push(`  dataset=${report.outDir} (sft/ preference/ rejected/)`)
  for (const session of report.sessions) {
    lines.push(`${session.relativeRollout} session=${session.sessionId} matched=${session.matched} nodes=${session.nodes}`)
    for (const segment of session.segments) {
      const m = segment.metrics
      const gate = segment.trainingGate
      const gateText = gate
        ? ` gate=${gate.verdict}${gate.reasons.length ? `(${gate.reasons.join(",")})` : ""}`
        : ""
      const remote = segment.remoteMatch
        ? ` remote=${segment.remoteMatch.status}${segment.remoteMatch.record?.verdict ? `/${segment.remoteMatch.record.verdict}` : ""}`
        : ""
      const file = segment.segmentFile ? ` file=${segment.segmentFile}` : ""
      lines.push(
        `  node=${segment.index} alias=${segment.alias || "-"} lines=${segment.range.startLine}-${segment.range.endLine}`
        + ` u=${m.meaningfulUserTurns} a=${m.assistantTurns} tools=${m.toolCalls} edits=${m.codeEditCalls}`
        + ` tests=${m.testRunCalls} pass=${m.testRunPassed} fail=${m.testRunFailed} self=${m.selfCorrectionCycles}`
        + ` depth=${m.engineeringDepth}${m.syntheticContinuation ? " continuation" : ""}${gateText}${remote}${file}`,
      )
    }
  }
  return lines.join("\n")
}

function parseArgs(argv) {
  const opts = {
    campaign: "",
    rollouts: [],
    state: "",
    states: [],
    qualityFile: "",
    outDir: "",
    toleranceMs: DEFAULT_REMOTE_MATCH_TOLERANCE_MS,
    json: false,
    help: false,
  }
  const next = (index, flag) => {
    const value = argv[index + 1]
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`)
    return value
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === "--campaign") {
      opts.campaign = resolve(next(index, arg))
      index++
    } else if (arg === "--rollout") {
      opts.rollouts.push(resolve(next(index, arg)))
      index++
    } else if (arg === "--state") {
      const file = resolve(next(index, arg))
      opts.states.push(file)
      opts.state = opts.states[0]
      index++
    } else if (arg === "--quality-file") {
      opts.qualityFile = resolve(next(index, arg))
      index++
    } else if (arg === "--out-dir") {
      opts.outDir = resolve(next(index, arg))
      index++
    } else if (arg === "--tolerance-ms") {
      opts.toleranceMs = Number(next(index, arg))
      index++
    } else if (arg === "--json") {
      opts.json = true
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  if (!Number.isFinite(opts.toleranceMs) || opts.toleranceMs < 0) {
    throw new Error("--tolerance-ms must be a non-negative number")
  }
  return opts
}

function helpText() {
  return `Usage:
  node scripts/split-worker-sessions.mjs --campaign <dir> [--out-dir <dir>] [--json]
  node scripts/split-worker-sessions.mjs --rollout <file> [--rollout <file> ...] [--out-dir <dir>] [--json]

Options:
  --campaign <dir>        Find rollout-*.jsonl under a track/mission campaign.
  --rollout <file>        Explicit rollout JSONL (repeatable).
  --state <file>          Magpie alias state (default: ${join(defaultStateDir(), "sessions.json")}).
                          Repeatable; with --campaign, runtime-state/sessions.json files are auto-discovered.
  --quality-file <file>   Saved output of \`pirten-quality.mjs --json\` for remote matching.
  --out-dir <dir>         Write sft/, preference/, rejected/ segment JSONL buckets + report.json.
  --tolerance-ms <ms>     Remote recorded_at match tolerance (default: ${DEFAULT_REMOTE_MATCH_TOLERANCE_MS}).
  --json                  Print machine-readable report instead of the summary table.

Training gate (always evaluated per segment):
  sft          Complete, self-contained, source+test edits, real red→fix→green, low noise.
  preference   Trace-clean real attempt that is not SFT (noisy, incomplete, polling-heavy).
  rejected     Contaminated by automation trace leaks, environment/lint-only, too short/long, repeated loop, or fragment.
  Mechanical polling blocks SFT when polling share >= 25% or >= 3 consecutive write_stdin/sleep calls.
  Fields: verdict, accepted_for_sft, accepted_for_preference, rejected, reasons, warnings, evidence
          (evidence includes automation_trace_leaks and polling counters/share).
  Remote quality matching is audit-only and never changes the local gate verdict.
`
}

export async function runCli(argv = process.argv.slice(2), {
  stdout = (value) => process.stdout.write(value),
  stderr = (value) => process.stderr.write(value),
  now = Date.now,
  env = process.env,
} = {}) {
  const opts = parseArgs(argv)
  if (opts.help) {
    stdout(helpText())
    return { exitCode: 0 }
  }
  if (!opts.campaign && !opts.rollouts.length) {
    throw new Error("Specify --campaign <dir> or at least one --rollout <file>")
  }
  const stateFiles = opts.states.length
    ? [...new Set(opts.states)]
    : [
        ...(opts.campaign ? discoverRuntimeStateFiles(opts.campaign) : []),
        join(defaultStateDir(env), "sessions.json"),
      ]
  const existingStateFiles = [...new Set(stateFiles)].filter((file) => existsSync(file))
  if (!existingStateFiles.length) {
    throw new Error(
      `alias state file not found: ${join(defaultStateDir(env), "sessions.json")}`
      + (opts.campaign ? ` (no runtime-state/sessions.json found under ${opts.campaign})` : ""),
    )
  }
  if (opts.states.length) {
    const missing = opts.states.filter((file) => !existsSync(file))
    if (missing.length) throw new Error(`alias state file not found: ${missing[0]}`)
  }
  const state = mergeAliasStates(existingStateFiles.map((file) => readJson(file, "alias state")))
  const rolloutFiles = [
    ...(opts.campaign ? discoverRolloutFiles(opts.campaign) : []),
    ...opts.rollouts,
  ]
  if (!rolloutFiles.length) throw new Error("no rollout JSONL files found")
  let qualityRecords = null
  if (opts.qualityFile) {
    const quality = readJson(opts.qualityFile, "quality report")
    qualityRecords = Array.isArray(quality) ? quality : (quality.records || [])
    if (!Array.isArray(qualityRecords)) throw new Error("quality file has no records array")
  }
  const report = buildReport({
    rolloutFiles,
    state,
    stateFile: existingStateFiles.length === 1 ? existingStateFiles[0] : existingStateFiles.join("; "),
    stateFiles: existingStateFiles,
    qualityRecords,
    toleranceMs: opts.toleranceMs,
    campaignDir: opts.campaign,
    now,
  })
  const allSegments = report.sessions.flatMap((session) => session.segments)
  for (const session of report.sessions) {
    for (const segment of session.segments) segment.rolloutFile = session.rolloutFile
  }
  if (opts.outDir) {
    writeArtifacts(report, allSegments, opts.outDir, opts.campaign)
  }
  const publicReport = {
    ...report,
    sessions: report.sessions.map((session) => ({
      ...session,
      segments: session.segments.map(publicSegment),
    })),
  }
  if (opts.json) {
    stdout(JSON.stringify(publicReport, null, 2) + "\n")
  } else {
    stdout(formatSummary(publicReport) + "\n")
    if (report.reportFile) stderr(`[worker-session-slices] report=${report.reportFile}\n`)
  }
  return { exitCode: 0, report: publicReport }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  runCli()
    .then(({ exitCode }) => { process.exitCode = exitCode })
    .catch((error) => {
      console.error(`[worker-session-slices] ${error?.message || error}`)
      process.exitCode = 1
    })
}
