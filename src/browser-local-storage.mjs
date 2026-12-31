import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import * as zlib from "node:zlib"

const TABLE_MAGIC = Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb])
const LOG_BLOCK_SIZE = 32768
const MAX_SNAPPY_OUTPUT = 64 * 1024 * 1024

export function browserRoots({
  platform = process.platform,
  env = process.env,
  home = (platform === "win32" ? env.USERPROFILE : env.HOME) || homedir(),
} = {}) {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || join(home, "AppData", "Local")
    return [
      { browser: "Chrome", root: join(local, "Google", "Chrome", "User Data") },
      { browser: "Edge", root: join(local, "Microsoft", "Edge", "User Data") },
      { browser: "Brave", root: join(local, "BraveSoftware", "Brave-Browser", "User Data") },
      { browser: "Chromium", root: join(local, "Chromium", "User Data") },
      { browser: "Vivaldi", root: join(local, "Vivaldi", "User Data") },
    ]
  }
  if (platform === "darwin") {
    return [
      { browser: "Chrome", root: join(home, "Library", "Application Support", "Google", "Chrome") },
      { browser: "Edge", root: join(home, "Library", "Application Support", "Microsoft Edge") },
      { browser: "Brave", root: join(home, "Library", "Application Support", "BraveSoftware", "Brave-Browser") },
      { browser: "Chromium", root: join(home, "Library", "Application Support", "Chromium") },
      { browser: "Vivaldi", root: join(home, "Library", "Application Support", "Vivaldi") },
    ]
  }
  const config = isAbsolute(env.XDG_CONFIG_HOME || "") ? env.XDG_CONFIG_HOME : join(home, ".config")
  return [
    { browser: "Chrome", root: join(config, "google-chrome") },
    { browser: "Edge", root: join(config, "microsoft-edge") },
    { browser: "Brave", root: join(config, "BraveSoftware", "Brave-Browser") },
    { browser: "Chromium", root: join(config, "chromium") },
    { browser: "Vivaldi", root: join(config, "vivaldi") },
  ]
}

export function buildBrowserUserAgent({ browser = "Chrome", version = "159", platform = process.platform } = {}) {
  const major = /^(\d+)/.exec(String(version || "").trim())?.[1]
  if (!major) return ""
  const osPart = platform === "win32"
    ? "Windows NT 10.0; Win64; x64"
    : platform === "darwin"
      ? "Macintosh; Intel Mac OS X 10_15_7"
      : "X11; Linux x86_64"
  const base = `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
  return String(browser).toLowerCase() === "edge" ? `${base} Edg/${major}.0.0.0` : base
}

function readVarint(buffer, offset, maxBytes = 10) {
  let value = 0
  let shift = 0
  let position = offset
  for (let index = 0; index < maxBytes && position < buffer.length; index++) {
    const byte = buffer[position++]
    value += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return [value, position]
    shift += 7
  }
  throw new Error("invalid LevelDB varint")
}

function copyMatch(output, outputOffset, length, distance) {
  if (distance <= 0 || distance > outputOffset) throw new Error("invalid Snappy copy distance")
  for (let index = 0; index < length; index++) {
    output[outputOffset + index] = output[outputOffset - distance + index]
  }
}

export function snappyDecompress(input) {
  const [outputLength, start] = readVarint(input, 0, 5)
  if (!Number.isSafeInteger(outputLength) || outputLength < 0 || outputLength > MAX_SNAPPY_OUTPUT) {
    throw new Error("invalid Snappy output length")
  }
  const output = Buffer.allocUnsafe(outputLength)
  let inputOffset = start
  let outputOffset = 0
  while (inputOffset < input.length && outputOffset < outputLength) {
    const tag = input[inputOffset++]
    const type = tag & 0x03
    if (type === 0) {
      let length = tag >>> 2
      if (length < 60) {
        length += 1
      } else {
        const extraBytes = length - 59
        if (inputOffset + extraBytes > input.length) throw new Error("truncated Snappy literal length")
        let encodedLength = 0
        for (let index = 0; index < extraBytes; index++) {
          encodedLength += input[inputOffset++] * 2 ** (index * 8)
        }
        length = encodedLength + 1
      }
      if (inputOffset + length > input.length || outputOffset + length > outputLength) {
        throw new Error("truncated Snappy literal")
      }
      input.copy(output, outputOffset, inputOffset, inputOffset + length)
      inputOffset += length
      outputOffset += length
      continue
    }
    let length = 0
    let distance = 0
    if (type === 1) {
      length = 4 + ((tag >>> 2) & 0x07)
      if (inputOffset >= input.length) throw new Error("truncated Snappy copy")
      distance = ((tag & 0xe0) << 3) | input[inputOffset++]
    } else if (type === 2) {
      length = 1 + (tag >>> 2)
      if (inputOffset + 2 > input.length) throw new Error("truncated Snappy copy")
      distance = input[inputOffset] | (input[inputOffset + 1] << 8)
      inputOffset += 2
    } else {
      length = 1 + (tag >>> 2)
      if (inputOffset + 4 > input.length) throw new Error("truncated Snappy copy")
      distance = input.readUInt32LE(inputOffset)
      inputOffset += 4
    }
    if (outputOffset + length > outputLength) throw new Error("Snappy copy overflow")
    copyMatch(output, outputOffset, length, distance)
    outputOffset += length
  }
  if (outputOffset !== outputLength) throw new Error(`Snappy length mismatch: ${outputOffset} != ${outputLength}`)
  return output
}

function decompressBlock(content, compression) {
  if (compression === 0) return content
  if (compression === 1) return snappyDecompress(content)
  if ((compression === 2 || compression === 4) && typeof zlib.zstdDecompressSync === "function") {
    return zlib.zstdDecompressSync(content)
  }
  throw new Error(`unsupported LevelDB block compression=${compression}`)
}

function parseBlockEntries(block) {
  if (block.length < 4) throw new Error("truncated LevelDB block")
  const restartCount = block.readUInt32LE(block.length - 4)
  const entriesEnd = block.length - 4 - restartCount * 4
  if (restartCount < 0 || entriesEnd < 0) throw new Error("invalid LevelDB restart table")
  const entries = []
  let position = 0
  let previousKey = Buffer.alloc(0)
  while (position < entriesEnd) {
    const [shared, afterShared] = readVarint(block, position)
    const [nonShared, afterNonShared] = readVarint(block, afterShared)
    const [valueLength, afterValueLength] = readVarint(block, afterNonShared)
    position = afterValueLength
    if (shared > previousKey.length) throw new Error("invalid LevelDB shared prefix")
    if (position + nonShared + valueLength > entriesEnd) throw new Error("truncated LevelDB entry")
    const key = Buffer.concat([
      previousKey.subarray(0, shared),
      block.subarray(position, position + nonShared),
    ])
    position += nonShared
    const value = block.subarray(position, position + valueLength)
    position += valueLength
    entries.push({ key, value })
    previousKey = key
  }
  return entries
}

function readBlock(buffer, offset, size) {
  const trailerOffset = offset + size
  if (offset < 0 || size < 0 || trailerOffset + 5 > buffer.length) throw new Error("invalid LevelDB block handle")
  const content = buffer.subarray(offset, trailerOffset)
  const compression = buffer[trailerOffset]
  return decompressBlock(content, compression)
}

export function readTableEntries(buffer, { targetKeys = null } = {}) {
  if (buffer.length < 48 || !buffer.subarray(buffer.length - 8).equals(TABLE_MAGIC)) {
    throw new Error("invalid LevelDB table")
  }
  const footerStart = buffer.length - 48
  const [, afterMetaOffset] = readVarint(buffer, footerStart)
  const [, afterMetaSize] = readVarint(buffer, afterMetaOffset)
  const [indexOffset, afterIndexOffset] = readVarint(buffer, afterMetaSize)
  const [indexSize] = readVarint(buffer, afterIndexOffset)
  const indexEntries = parseBlockEntries(readBlock(buffer, indexOffset, indexSize))
  let minTarget = null
  let maxTarget = null
  if (Array.isArray(targetKeys) && targetKeys.length > 0) {
    const sorted = [...targetKeys].sort(Buffer.compare)
    minTarget = sorted[0]
    maxTarget = sorted[sorted.length - 1]
  }
  const entries = []
  for (const indexEntry of indexEntries) {
    const sepUserKey = indexEntry.key.length >= 8 ? indexEntry.key.subarray(0, indexEntry.key.length - 8) : null
    if (minTarget && sepUserKey && Buffer.compare(sepUserKey, minTarget) < 0) continue
    const [blockOffset, afterBlockOffset] = readVarint(indexEntry.value, 0)
    const [blockSize] = readVarint(indexEntry.value, afterBlockOffset)
    const dataEntries = parseBlockEntries(readBlock(buffer, blockOffset, blockSize))
    for (const entry of dataEntries) {
      if (entry.key.length < 8) continue
      const userKey = entry.key.subarray(0, entry.key.length - 8)
      if (targetKeys && !targetKeys.some((target) => userKey.equals(target))) continue
      const tag = entry.key.readBigUInt64LE(entry.key.length - 8)
      entries.push({
        key: userKey,
        value: entry.value,
        seq: Number(tag >> 8n),
        type: Number(tag & 0xffn),
      })
    }
    if (maxTarget && sepUserKey && Buffer.compare(sepUserKey, maxTarget) > 0) break
  }
  return entries
}

function parseWriteBatch(batch) {
  if (batch.length < 12) return []
  const sequence = Number(batch.readBigUInt64LE(0))
  const count = batch.readUInt32LE(8)
  const entries = []
  let position = 12
  for (let index = 0; index < count && position < batch.length; index++) {
    const tag = batch[position++]
    if (position >= batch.length) break
    let keyLength
    let afterKeyLength
    try {
      ;[keyLength, afterKeyLength] = readVarint(batch, position, 5)
    } catch {
      break
    }
    position = afterKeyLength
    if (position + keyLength > batch.length) break
    const key = batch.subarray(position, position + keyLength)
    position += keyLength
    if (tag === 0) {
      entries.push({ key, value: Buffer.alloc(0), seq: sequence + index, type: 0 })
      continue
    }
    if (tag !== 1) break
    if (position >= batch.length) break
    let valueLength
    let afterValueLength
    try {
      ;[valueLength, afterValueLength] = readVarint(batch, position, 5)
    } catch {
      break
    }
    position = afterValueLength
    if (position + valueLength > batch.length) break
    const value = batch.subarray(position, position + valueLength)
    position += valueLength
    entries.push({ key, value, seq: sequence + index, type: 1 })
  }
  return entries
}

export function readLogEntries(buffer) {
  const entries = []
  let position = 0
  let pending = []
  const emit = (batch) => {
    try {
      entries.push(...parseWriteBatch(batch))
    } catch {}
  }
  while (position < buffer.length) {
    const offsetInBlock = position % LOG_BLOCK_SIZE
    const remaining = LOG_BLOCK_SIZE - offsetInBlock
    if (remaining < 7) {
      position += remaining
      continue
    }
    if (position + 7 > buffer.length) break
    const length = buffer.readUInt16LE(position + 4)
    const type = buffer[position + 6]
    if (type === 0 && length === 0) {
      position += remaining
      pending = []
      continue
    }
    if (length > remaining - 7 || position + 7 + length > buffer.length) {
      position += remaining
      pending = []
      continue
    }
    const payload = buffer.subarray(position + 7, position + 7 + length)
    position += 7 + length
    if (type === 1) {
      pending = []
      emit(payload)
    } else if (type === 2) {
      pending = [payload]
    } else if (type === 3) {
      if (pending.length) pending.push(payload)
    } else if (type === 4) {
      if (pending.length) {
        pending.push(payload)
        emit(Buffer.concat(pending))
      }
      pending = []
    } else {
      pending = []
    }
  }
  return entries
}

function decodeLocalStorageValue(value) {
  if (value.length >= 1 && value[0] === 0x01) return value.subarray(1).toString("latin1")
  if (value.length >= 1 && value[0] === 0x00) return value.subarray(1).toString("utf16le")
  return value.toString("utf8")
}

function parseJwtClaims(token) {
  const parts = String(token || "").split(".")
  if (parts.length < 2) return { iat: 0, exp: 0, userId: "" }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    const rawUserId = payload?.user_id ?? payload?.userId ?? payload?.uid ?? payload?.sub
    const userId = rawUserId !== undefined && rawUserId !== null && String(rawUserId).trim()
      ? String(rawUserId).trim()
      : ""
    return {
      iat: Number(payload?.iat) || 0,
      exp: Number(payload?.exp) || 0,
      userId,
    }
  } catch {
    return { iat: 0, exp: 0, userId: "" }
  }
}

function readBrowserVersion(root) {
  const lastVersion = join(root, "Last Version")
  if (existsSync(lastVersion)) {
    try {
      const value = readFileSync(lastVersion, "utf8").trim()
      if (/^\d+\.\d+/.test(value)) return value
    } catch {}
  }
  const applicationDir = join(dirname(root), "Application")
  if (existsSync(applicationDir)) {
    try {
      const versions = readdirSync(applicationDir)
        .filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name))
        .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))
      if (versions.length) return versions[0]
    } catch {}
  }
  return ""
}

function profileRoots(root) {
  if (!existsSync(root)) return []
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => name === "Default" || /^Profile \d+$/.test(name))
  } catch {
    return []
  }
}

function latestLocalStorageValue(leveldbDir, targets) {
  if (!existsSync(leveldbDir)) return null
  let files = []
  try {
    files = readdirSync(leveldbDir)
      .filter((name) => name.endsWith(".ldb") || name.endsWith(".log"))
      .map((name) => ({ name, file: join(leveldbDir, name) }))
  } catch {
    return null
  }
  let latest = null
  for (const { file } of files) {
    let buffer
    try {
      buffer = readFileSync(file)
    } catch {
      continue
    }
    let entries
    try {
      entries = file.endsWith(".ldb") ? readTableEntries(buffer, { targetKeys: targets }) : readLogEntries(buffer)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!targets.some((target) => entry.key.equals(target))) continue
      if (!latest || entry.seq >= latest.seq) {
        latest = { ...entry, file }
      }
    }
  }
  return latest
}

function matchesBrowserProfile(browser, profile, filter) {
  const target = String(filter || "").trim().toLowerCase()
  if (!target) return true
  const profileLower = String(profile || "").toLowerCase()
  const qualified = `${String(browser || "").toLowerCase()}/${profileLower}`
  const prefixed = `browser:${qualified}`
  return target === profileLower || target === qualified || target === prefixed
}

export function readAllBrowserAuthTokens({
  origin = "https://free.pirten.com",
  key = "auth_token",
  roots = null,
  platform = process.platform,
  env = process.env,
  now = Date.now(),
  browserProfile = "",
} = {}) {
  const targets = [
    Buffer.from(`_${origin}\x00\x01${key}`, "utf8"),
    Buffer.from(`_${origin}\x00${key}`, "utf8"),
  ]
  const candidates = []
  for (const { browser, root } of roots || browserRoots({ platform, env })) {
    if (!existsSync(root)) continue
    const version = readBrowserVersion(root)
    const userAgent = buildBrowserUserAgent({ browser, version, platform })
    for (const profile of profileRoots(root)) {
      if (!matchesBrowserProfile(browser, profile, browserProfile)) continue
      const leveldbDir = join(root, profile, "Local Storage", "leveldb")
      const latest = latestLocalStorageValue(leveldbDir, targets)
      if (!latest || latest.type !== 1 || !latest.value?.length) continue
      const token = decodeLocalStorageValue(latest.value).trim()
      if (!token) continue
      const claims = parseJwtClaims(token)
      const expired = Boolean(claims.exp && claims.exp * 1000 <= now)
      candidates.push({
        token,
        browser,
        profile,
        version,
        userAgent,
        source: `browser:${browser}/${profile}`,
        iat: claims.iat,
        exp: claims.exp,
        userId: claims.userId || null,
        expired,
        expiresAt: claims.exp ? new Date(claims.exp * 1000).toISOString() : null,
        file: latest.file,
        seq: latest.seq,
      })
    }
  }
  if (!candidates.length) return []
  candidates.sort((left, right) =>
    Number(left.expired) - Number(right.expired)
    || (right.iat - left.iat)
    || (right.seq - left.seq),
  )
  const deduped = []
  const seenTokens = new Set()
  for (const candidate of candidates) {
    if (seenTokens.has(candidate.token)) continue
    seenTokens.add(candidate.token)
    deduped.push(candidate)
  }
  return deduped
}

export function readBrowserAuthToken(options = {}) {
  return readAllBrowserAuthTokens(options)[0] ?? null
}

export function detectBrowserUserAgent({
  roots = null,
  platform = process.platform,
  env = process.env,
} = {}) {
  for (const { browser, root } of roots || browserRoots({ platform, env })) {
    if (!existsSync(root)) continue
    const version = readBrowserVersion(root)
    const userAgent = buildBrowserUserAgent({ browser, version, platform })
    if (userAgent) return { browser, version, userAgent }
  }
  return null
}
