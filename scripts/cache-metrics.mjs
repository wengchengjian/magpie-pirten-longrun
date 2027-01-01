#!/usr/bin/env node
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import {
  analyzeLocalCacheMetrics,
  formatTokensCompact,
  loadCacheStatsFile,
  summarizeCacheRecords,
} from "../src/cache-metrics.mjs"
import { defaultStateDir } from "../src/continuity.mjs"

const SKIP_DIRS = new Set([".git", "node_modules", ".tmp", "tmp"])

export function discoverCacheStatsDirs(campaignDir) {
  const dirs = []
  const stack = [resolve(campaignDir)]
  while (stack.length) {
    const dir = stack.pop()
    if (basename(dir).toLowerCase() === "runtime-state" && existsSync(join(dir, "cache-stats.json"))) {
      dirs.push(dir)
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
  return dirs.sort()
}

export function mergeCacheStatsFiles(files) {
  const valid = files.filter(Boolean)
  if (!valid.length) return null
  if (valid.length === 1) return valid[0]
  const records = valid
    .flatMap((item) => Array.isArray(item.records) ? item.records : [])
    .sort((a, b) => String(a?.at || "").localeCompare(String(b?.at || "")))
  const updatedAt = valid
    .map((item) => String(item.updatedAt || ""))
    .sort()
    .at(-1) || new Date(0).toISOString()
  return {
    version: 1,
    updatedAt,
    summary: summarizeCacheRecords(records),
    records,
    sources: valid.length,
  }
}

export function parseCacheMetricsCli(argv = []) {
  const options = {
    sinceHours: 168,
    codexHome: process.env.CODEX_HOME || join(homedir(), ".codex"),
    claudeHome: join(homedir(), ".claude"),
    stateDir: defaultStateDir(),
    stateDirs: [],
    campaign: "",
    maxFiles: 1000,
    liveOnly: false,
    json: false,
    compact: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[++i]
    }
    if (arg === "-h" || arg === "--help") options.help = true
    else if (arg === "--since-hours") {
      const n = Number(next())
      if (!Number.isFinite(n) || n < 0) throw new Error("--since-hours must be a non-negative number")
      options.sinceHours = n
    } else if (arg === "--codex-home") options.codexHome = resolve(next())
    else if (arg === "--claude-home") options.claudeHome = resolve(next())
    else if (arg === "--state-dir") {
      const dir = resolve(next())
      options.stateDir = dir
      options.stateDirs.push(dir)
    } else if (arg === "--campaign") options.campaign = resolve(next())
    else if (arg === "--max-files") {
      const n = Number(next())
      if (!Number.isSafeInteger(n) || n < 1) throw new Error("--max-files must be a positive integer")
      options.maxFiles = n
    } else if (arg === "--live") options.liveOnly = true
    else if (arg === "--json") options.json = true
    else if (arg === "--compact") options.compact = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  return options
}

function pctText(value) {
  return value === null || value === undefined ? "n/a" : `${value.toFixed(1)}%`
}

export function formatCacheMetricsReport({ live = null, local = null } = {}) {
  const lines = []
  if (live?.summary) {
    const s = live.summary
    const r50 = s.recent50Continuation || {}
    const ps = s.prefixStability || {}
    lines.push("== 插件运行期缓存埋点（cache-stats.json） ==")
    lines.push(`  更新时间        : ${live.updatedAt || "unknown"}`)
    lines.push(`  总请求 / 续聊   : ${s.totalRequests} / ${s.continuationRequests}`)
    lines.push(`  近 50 次续聊命中: ${pctText(r50.hitRatePct)}（命中 ${formatTokensCompact(r50.cachedTokens)} / 总输入 ${formatTokensCompact(r50.inputTokens)}，样本 ${r50.count ?? 0}）`)
    lines.push(`  全量命中率      : ${pctText(s.overall?.hitRatePct)}（累计命中 ${formatTokensCompact(s.overall?.cachedTokens)} / 总输入 ${formatTokensCompact(s.overall?.inputTokens)}）`)
    lines.push(`  前缀零抖动率    : ${pctText(ps.stablePct)}（指令 ${pctText(ps.instructionsStablePct)} / 工具 ${pctText(ps.toolsStablePct)} / 仅追加 ${pctText(ps.appendOnlyPct)}）`)
    const drifts = Object.entries(ps.driftCauses || {}).map(([k, v]) => `${k}=${v}`).join(", ")
    if (drifts) lines.push(`  前缀漂移归因    : ${drifts}`)
    if (s.cacheDrops?.total > 0) {
      lines.push(`  缓存骤降次数    : ${s.cacheDrops.total}（插件改写=${s.cacheDrops.pluginDrift}，上游/TTL=${s.cacheDrops.upstreamOrTtl}）`)
    }
    lines.push("")
  } else {
    lines.push("== 插件运行期缓存埋点 ==")
    lines.push("  尚无 cache-stats.json（通过新版插件发起对话后自动记录）")
    lines.push("")
  }

  if (local) {
    lines.push(`== 本机历史会话基线（近 ${local.sinceHours === 0 ? "全部" : `${local.sinceHours} 小时`}，扫描 ${local.scannedFiles} 个会话文件） ==`)
    lines.push(`  全部会话        : ${local.total.sessions} 个（${local.total.turns} 轮） | 全量命中 ${pctText(local.total.overall.hitRatePct)} | 续聊(turn>=2)命中 ${pctText(local.total.continuation.hitRatePct)}`)
    lines.push(`  主会话          : ${local.main.sessions} 个（${local.main.turns} 轮） | 全量命中 ${pctText(local.main.overall.hitRatePct)} | 续聊(turn>=2)命中 ${pctText(local.main.continuation.hitRatePct)} | 未缓存输入 ${formatTokensCompact(local.main.overall.uncachedTokens)}`)
    lines.push(`  子代理会话      : ${local.subagent.sessions} 个（占 ${pctText(local.subagentSharePct.sessions)}） | 全量命中 ${pctText(local.subagent.overall.hitRatePct)} | 续聊命中 ${pctText(local.subagent.continuation.hitRatePct)} | 占未缓存输入 ${pctText(local.subagentSharePct.uncachedInputTokens)}（${formatTokensCompact(local.subagent.overall.uncachedTokens)}）`)
    lines.push(`  缓存骤降轮次    : ${local.total.cacheDrops}（主会话 ${local.main.cacheDrops} / 子代理 ${local.subagent.cacheDrops}）`)
    if (local.lowestContinuationSessions?.length) {
      lines.push("  续聊命中率最低会话（Top 5）：")
      for (const s of local.lowestContinuationSessions.slice(0, 5)) {
        lines.push(`    - [${s.client}${s.isSubagent ? ":subagent" : ""}] ${s.sessionId} (${s.model}) turns=${s.turns} contHit=${pctText(s.continuationHitRatePct)} contInput=${formatTokensCompact(s.continuationInputTokens)}`)
      }
    }
  }
  return lines.join("\n") + "\n"
}

export function runCacheMetricsCli(argv = [], { stdout = (s) => process.stdout.write(s) } = {}) {
  const options = parseCacheMetricsCli(argv)
  if (options.help) {
    stdout(`Usage:
  node scripts/cache-metrics.mjs [--since-hours 168] [--live] [--codex-home <dir>] [--claude-home <dir>] [--state-dir <dir>]... [--campaign <dir>] [--json] [--compact]
`)
    return { exitCode: 0 }
  }
  const stateDirs = [...new Set([
    ...options.stateDirs,
    ...(options.campaign ? discoverCacheStatsDirs(options.campaign) : []),
    ...(!options.stateDirs.length && !options.campaign ? [options.stateDir] : []),
  ])]
  const live = mergeCacheStatsFiles(stateDirs.map((dir) => loadCacheStatsFile(dir)))
  if (live) live.stateDirs = stateDirs
  const local = options.liveOnly
    ? null
    : analyzeLocalCacheMetrics({
        sinceHours: options.sinceHours,
        codexHome: options.codexHome,
        claudeHome: options.claudeHome,
        maxFiles: options.maxFiles,
      })

  const payload = options.compact
    ? {
        live: live?.summary
          ? {
              updatedAt: live.updatedAt,
              totalRequests: live.summary.totalRequests,
              recent50ContHitPct: live.summary.recent50Continuation?.hitRatePct ?? null,
              prefixStablePct: live.summary.prefixStability?.stablePct ?? null,
              cachedTokens: live.summary.overall?.cachedTokens ?? 0,
              driftCauses: live.summary.prefixStability?.driftCauses ?? {},
            }
          : null,
        local: local
          ? {
              sinceHours: local.sinceHours,
              sessions: local.total.sessions,
              overallHitPct: local.total.overall.hitRatePct,
              continuationHitPct: local.total.continuation.hitRatePct,
              mainContinuationHitPct: local.main.continuation.hitRatePct,
              subagentSessionSharePct: local.subagentSharePct.sessions,
              subagentUncachedSharePct: local.subagentSharePct.uncachedInputTokens,
              cacheDrops: local.total.cacheDrops,
            }
          : null,
      }
    : { live, local }

  if (options.json) {
    stdout(JSON.stringify(payload, null, options.compact ? 0 : 2) + "\n")
  } else {
    stdout(formatCacheMetricsReport({ live, local }))
  }
  return { exitCode: 0, live, local }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const res = runCacheMetricsCli(process.argv.slice(2))
    process.exitCode = res.exitCode
  } catch (error) {
    process.stderr.write(`[cache-metrics] error: ${error?.message || error}\n`)
    process.exitCode = 1
  }
}
