import { basename } from 'node:path'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { hostname as osHostname } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

export const CDSLCK_MAX_FILE_BYTES = 64 * 1024
export const DEFAULT_CLOCK_SKEW_MARGIN_SEC = 120
export const DEFAULT_CLK_TCK = 100

export type CdslckFormat = 'lock_stake' | 'short' | 'unknown'
export type CdslckStatus = 'alive' | 'stale' | 'remote_host' | 'unknown'

export interface ParsedCdslck {
  readonly format: CdslckFormat
  readonly lockStakeVersion?: string
  readonly host?: string
  readonly user?: string
  readonly pid?: number
  readonly session?: string
  readonly processCreationTimeUtc?: number
  readonly processCreationTimeUtcRaw?: string
  readonly processCreationTimeReadable?: string
  readonly appIdentifier?: string
  readonly osType?: string
  readonly reason?: string
  readonly filePath?: string
  readonly timeEditLocked?: string
  readonly hasHistoricalBlocks: boolean
  readonly ambiguous: boolean
  readonly parseError?: string
}

export type ProcStatOutcome =
  | { readonly kind: 'ok'; readonly state: string; readonly startTicks: number }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'permission_denied' }
  | { readonly kind: 'error'; readonly code?: string; readonly message: string }

export interface ProcReader {
  readProcStat(pid: number): Promise<ProcStatOutcome> | ProcStatOutcome
  readBootTimeSec(): Promise<number | null> | number | null
  getClockTicksPerSec?(): number
}

export interface CdslckInspectOptions {
  readonly allowedRoots?: readonly string[]
  readonly localHostname?: string
  readonly localHostAliases?: readonly string[]
  readonly hostnameProvider?: () => string
  readonly procReader?: ProcReader
  readonly clockSkewMarginSec?: number
  readonly maxFileBytes?: number
  readonly signal?: AbortSignal
}

export interface CdslckLivenessResult {
  readonly status: CdslckStatus
  readonly reason: string
  readonly localHost: string
  readonly procState?: string
  readonly procStartTimeUtc?: number
}

export interface CdslckInspection {
  readonly path: string
  readonly exists: boolean
  readonly status: CdslckStatus
  readonly reason: string
  readonly parsed: ParsedCdslck
  readonly localHost: string
  readonly procState?: string
  readonly procStartTimeUtc?: number
  readonly inode?: { readonly dev: number; readonly ino: number }
}

export interface CdslckScanOptions extends CdslckInspectOptions {
  readonly maxDepth?: number
  readonly maxEntries?: number
  readonly maxLocks?: number
  readonly timeoutMs?: number
  readonly includeLck?: boolean
}

export interface CdslckScanResult {
  readonly rootDir: string
  readonly locks: readonly CdslckInspection[]
  readonly counts: {
    readonly alive: number
    readonly stale: number
    readonly remote_host: number
    readonly unknown: number
  }
  readonly visitedEntries: number
  readonly truncated: boolean
  readonly truncatedReason?: string
}

export interface PathBoundaryResult {
  readonly allowed: boolean
  readonly canonicalPath?: string
  readonly reason?: string
}

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const CDSLCK_ONLY_PATTERN = /\.cdslck(?:\.|$)/i
const CDSLCK_OR_LCK_PATTERN = /\.cdslck(?:\.|$)|\.lck$/i
const SHORT_LOCK_PATTERN = /^([^:\s]{1,255}):([^:\s]{1,255}):(\d{1,10}):([^\r\n]*)$/
const HISTORICAL_COMMENT_PATTERN = /\b(?:previous|history|historical|former|prior|takeover)\b|old\s+.*lock|previous\s+.*owner/i
const SEPARATOR_LINE_PATTERN = /^[-=_*]{3,}$/

const KEY_ALIASES: Readonly<Record<string, string>> = {
  lockstakeversion: 'lockStakeVersion',
  loginname: 'user',
  user: 'user',
  hostname: 'host',
  host: 'host',
  processidentifier: 'pid',
  pid: 'pid',
  processcreationtime_utc: 'processCreationTimeUtc',
  processcreationtime_readable: 'processCreationTimeReadable',
  appidentifier: 'appIdentifier',
  ostype: 'osType',
  reasonforplacingeditlock: 'reason',
  filepathusedtoeditlock: 'filePath',
  timeeditlocked: 'timeEditLocked',
  time: 'timeEditLocked',
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export function isCdslckFilename(name: string, options?: { readonly includeLck?: boolean }): boolean {
  return options?.includeLck ? CDSLCK_OR_LCK_PATTERN.test(name) : CDSLCK_ONLY_PATTERN.test(name)
}

function isSubpath(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel))
}

async function resolveCanonicalAllowingMissingTail(inputPath: string): Promise<string> {
  const abs = resolve(inputPath)
  const missingParts: string[] = []
  let current = abs
  while (true) {
    try {
      const real = await realpath(current)
      return missingParts.length ? join(real, ...missingParts.reverse()) : real
    } catch (error) {
      const code = errorCode(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = dirname(current)
        if (parent === current) {
          return abs
        }
        missingParts.push(current.slice(parent.length).replace(/^\/+/, ''))
        current = parent
        continue
      }
      throw error
    }
  }
}

export async function isPathWithinRoots(
  targetPath: string,
  allowedRoots: readonly string[],
): Promise<PathBoundaryResult> {
  if (!allowedRoots.length) {
    return { allowed: false, reason: 'no_allowed_roots' }
  }
  const canonicalRoots: string[] = []
  for (const root of allowedRoots) {
    try {
      canonicalRoots.push(await realpath(root))
    } catch (error) {
      const code = errorCode(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        canonicalRoots.push(resolve(root))
      } else {
        return { allowed: false, reason: `root_unresolvable:${code ?? 'error'}` }
      }
    }
  }

  let canonicalTarget: string
  try {
    canonicalTarget = await resolveCanonicalAllowingMissingTail(targetPath)
  } catch (error) {
    const code = errorCode(error)
    return { allowed: false, reason: `path_unresolvable:${code ?? 'error'}` }
  }

  // Also check parent directory when target itself is a symlink so a symlink inside root pointing outside is caught.
  try {
    const st = await lstat(resolve(targetPath))
    if (st.isSymbolicLink()) {
      const linkParent = await resolveCanonicalAllowingMissingTail(dirname(resolve(targetPath)))
      const parentAllowed = canonicalRoots.some(root => isSubpath(root, linkParent))
      const targetAllowed = canonicalRoots.some(root => isSubpath(root, canonicalTarget))
      if (!parentAllowed || !targetAllowed) {
        return { allowed: false, canonicalPath: canonicalTarget, reason: 'symlink_escapes_allowed_roots' }
      }
    }
  } catch (error) {
    const code = errorCode(error)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return { allowed: false, canonicalPath: canonicalTarget, reason: `lstat_failed:${code ?? 'error'}` }
    }
  }

  const allowed = canonicalRoots.some(root => isSubpath(root, canonicalTarget))
  return allowed
    ? { allowed: true, canonicalPath: canonicalTarget }
    : { allowed: false, canonicalPath: canonicalTarget, reason: 'outside_allowed_roots' }
}

export function createDefaultProcReader(): ProcReader {
  return {
    async readProcStat(pid: number): Promise<ProcStatOutcome> {
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        return { kind: 'error', message: 'invalid_pid' }
      }
      try {
        const raw = await readFile(`/proc/${pid}/stat`, 'utf8')
        const closeParen = raw.lastIndexOf(')')
        if (closeParen < 0) {
          return { kind: 'error', message: 'malformed_proc_stat' }
        }
        const fields = raw.slice(closeParen + 1).trim().split(/\s+/)
        const state = fields[0]
        const startTicksRaw = fields[19]
        const startTicks = Number(startTicksRaw)
        if (!state || !startTicksRaw || !/^\d+$/.test(startTicksRaw) || !Number.isSafeInteger(startTicks) || startTicks < 0) {
          return { kind: 'error', message: 'malformed_proc_stat_fields' }
        }
        return { kind: 'ok', state, startTicks }
      } catch (error) {
        const code = errorCode(error)
        if (code === 'ENOENT' || code === 'ESRCH') {
          return { kind: 'not_found' }
        }
        if (code === 'EACCES' || code === 'EPERM') {
          return { kind: 'permission_denied' }
        }
        return { kind: 'error', code, message: error instanceof Error ? error.message : String(error) }
      }
    },

    async readBootTimeSec(): Promise<number | null> {
      try {
        const statText = await readFile('/proc/stat', 'utf8')
        const match = /^btime\s+(\d+)\s*$/m.exec(statText)
        if (!match) return null
        const btime = Number(match[1])
        return Number.isSafeInteger(btime) && btime > 0 ? btime : null
      } catch (error) {
        const code = errorCode(error)
        if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') return null
        return null
      }
    },

    getClockTicksPerSec(): number {
      return DEFAULT_CLK_TCK
    },
  }
}

const DEFAULT_PROC_READER = createDefaultProcReader()

function emptyParsed(parseError?: string, ambiguous = false): ParsedCdslck {
  return {
    format: 'unknown',
    hasHistoricalBlocks: false,
    ambiguous,
    ...(parseError ? { parseError } : {}),
  }
}

export function parseCdslckContent(content: string): ParsedCdslck {
  if (content.includes('\0') || content.includes('\uFFFD')) {
    return emptyParsed('binary_or_invalid_utf8', true)
  }

  const lines = content.split(/\r?\n/)
  const nonEmptyLines = lines.map(line => line.trim()).filter(line => line.length > 0)
  if (!nonEmptyLines.length) {
    return emptyParsed('empty_file', false)
  }

  // Detect short lock format by content: hostname:user:pid:session
  const firstNonEmpty = nonEmptyLines[0]!
  const shortMatch = SHORT_LOCK_PATTERN.exec(firstNonEmpty)
  if (shortMatch) {
    const pid = Number(shortMatch[3])
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return emptyParsed('invalid_short_lock_pid', true)
    }
    if (nonEmptyLines.length > 1) {
      return {
        format: 'short',
        host: shortMatch[1],
        user: shortMatch[2],
        pid,
        ...(shortMatch[4]!.trim() ? { session: shortMatch[4]!.trim() } : {}),
        hasHistoricalBlocks: false,
        ambiguous: true,
        parseError: 'trailing_lines_in_short_lock',
      }
    }
    const session = shortMatch[4]!.trim()
    return {
      format: 'short',
      host: shortMatch[1],
      user: shortMatch[2],
      pid,
      ...(session ? { session } : {}),
      hasHistoricalBlocks: false,
      ambiguous: false,
    }
  }

  // Parse Cadence Lock-Stake text format: ONLY the active/current holder block.
  let activeStarted = false
  let sawBlankAfterActive = false
  let hasHistoricalBlocks = false
  let ambiguous = false
  let parseError: string | undefined

  let lockStakeVersion: string | undefined
  let host: string | undefined
  let user: string | undefined
  let pid: number | undefined
  let processCreationTimeUtc: number | undefined
  let processCreationTimeUtcRaw: string | undefined
  let processCreationTimeReadable: string | undefined
  let appIdentifier: string | undefined
  let osType: string | undefined
  let reason: string | undefined
  let filePath: string | undefined
  let timeEditLocked: string | undefined

  const seenKeys = new Set<string>()
  let recognizedCount = 0

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      if (activeStarted) sawBlankAfterActive = true
      continue
    }

    if (trimmed.startsWith('#')) {
      if (activeStarted && (HISTORICAL_COMMENT_PATTERN.test(trimmed) || sawBlankAfterActive)) {
        hasHistoricalBlocks = true
        break
      }
      continue
    }

    if (SEPARATOR_LINE_PATTERN.test(trimmed)) {
      if (activeStarted) {
        hasHistoricalBlocks = true
        break
      }
      continue
    }

    const kvMatch = /^([A-Za-z][A-Za-z0-9_]{0,63})(?:\s*[:=]\s*|\s+)(.*)$/.exec(trimmed)
    if (!kvMatch) {
      // Allow a known non-core key with empty value (e.g. ReasonForPlacingEditLock with no text).
      const emptyKeyMatch = /^([A-Za-z][A-Za-z0-9_]{0,63})\s*[:=]?\s*$/.exec(trimmed)
      if (emptyKeyMatch) {
        const canonicalEmpty = KEY_ALIASES[emptyKeyMatch[1]!.toLowerCase()]
        if (canonicalEmpty === 'reason' || canonicalEmpty === 'appIdentifier' || canonicalEmpty === 'filePath' || canonicalEmpty === 'osType') {
          activeStarted = true
          sawBlankAfterActive = false
          if (seenKeys.has(canonicalEmpty)) {
            ambiguous = true
            parseError ??= `conflicting_duplicate_key:${canonicalEmpty}`
          } else {
            seenKeys.add(canonicalEmpty)
            recognizedCount++
          }
          continue
        }
      }
      if (activeStarted) {
        ambiguous = true
        parseError ??= 'malformed_line_in_active_block'
      }
      continue
    }

    const rawKey = kvMatch[1]!
    const value = kvMatch[2]!.trim()
    const canonicalKey = KEY_ALIASES[rawKey.toLowerCase()]

    // A second LockStakeVersion header after non-version active fields starts a historical block.
    if (canonicalKey === 'lockStakeVersion' && activeStarted && (seenKeys.size > 1 || (seenKeys.size === 1 && !seenKeys.has('lockStakeVersion')))) {
      hasHistoricalBlocks = true
      break
    }

    if (!canonicalKey) {
      // Unknown extension key in Lock-Stake: ignore without corrupting recognized fields.
      continue
    }

    activeStarted = true
    sawBlankAfterActive = false

    if (seenKeys.has(canonicalKey)) {
      ambiguous = true
      parseError ??= `conflicting_duplicate_key:${canonicalKey}`
      continue
    }
    seenKeys.add(canonicalKey)
    recognizedCount++

    switch (canonicalKey) {
      case 'lockStakeVersion':
        lockStakeVersion = value
        break
      case 'host':
        host = value
        break
      case 'user':
        user = value
        break
      case 'pid':
        if (/^\d{1,10}$/.test(value)) {
          const parsedPid = Number(value)
          if (Number.isSafeInteger(parsedPid) && parsedPid > 0) {
            pid = parsedPid
          } else {
            ambiguous = true
            parseError ??= 'invalid_pid'
          }
        } else {
          ambiguous = true
          parseError ??= 'invalid_pid'
        }
        break
      case 'processCreationTimeUtc':
        processCreationTimeUtcRaw = value
        if (/^\d{1,13}$/.test(value)) {
          const parsedUtc = Number(value)
          if (Number.isSafeInteger(parsedUtc) && parsedUtc > 0) {
            processCreationTimeUtc = parsedUtc
          }
        }
        break
      case 'processCreationTimeReadable':
        processCreationTimeReadable = value
        break
      case 'appIdentifier':
        appIdentifier = value
        break
      case 'osType':
        osType = value
        break
      case 'reason':
        reason = value
        break
      case 'filePath':
        filePath = value
        break
      case 'timeEditLocked':
        timeEditLocked = value
        break
    }
  }

  if (recognizedCount === 0) {
    return emptyParsed('unrecognized_format', false)
  }

  return {
    format: 'lock_stake',
    ...(lockStakeVersion !== undefined ? { lockStakeVersion } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(processCreationTimeUtc !== undefined ? { processCreationTimeUtc } : {}),
    ...(processCreationTimeUtcRaw !== undefined ? { processCreationTimeUtcRaw } : {}),
    ...(processCreationTimeReadable !== undefined ? { processCreationTimeReadable } : {}),
    ...(appIdentifier !== undefined ? { appIdentifier } : {}),
    ...(osType !== undefined ? { osType } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
    ...(timeEditLocked !== undefined ? { timeEditLocked } : {}),
    hasHistoricalBlocks,
    ambiguous,
    ...(parseError ? { parseError } : {}),
  }
}

const cachedHostAliases = new Map<string, readonly string[]>()
const GENERIC_LOOPBACK_NAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback'])

function discoverSystemHostAliases(localHost: string): readonly string[] {
  const key = localHost.trim().toLowerCase()
  if (!key) return []
  const cached = cachedHostAliases.get(key)
  if (cached) return cached
  const aliases = new Set<string>()
  const shortLocal = key.includes('.') ? key.slice(0, key.indexOf('.')) : key
  if (!key.includes('.')) {
    aliases.add(`${key}.localdomain`)
  }
  try {
    const content = readFileSync('/etc/hosts', 'utf8')
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim()
      if (!line) continue
      const parts = line.split(/\s+/)
      if (parts.length < 2) continue
      const ip = parts[0]!
      const names = parts.slice(1).map(n => n.trim().toLowerCase()).filter(Boolean)
      const isLoopback = ip.startsWith('127.') || ip === '::1'
      const matchesLine = names.some(name =>
        name === key
        || (isLoopback && name === shortLocal)
        || (isLoopback && name.startsWith(`${shortLocal}.`)),
      )
      if (!matchesLine) continue
      for (const name of names) {
        if (!GENERIC_LOOPBACK_NAMES.has(name) && name !== key) {
          aliases.add(name)
        }
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT') {
      console.warn('[novosense-sim] Failed to read /etc/hosts for local hostname aliases:', error instanceof Error ? error.message : String(error))
    }
  }
  const result = [...aliases]
  cachedHostAliases.set(key, result)
  return result
}

function resolveEffectiveLocalAliases(localHost: string, options: CdslckInspectOptions): readonly string[] {
  const explicit = options.localHostAliases ?? []
  const isCustomHost = options.localHostname !== undefined || options.hostnameProvider !== undefined
  if (isCustomHost) return explicit
  const discovered = discoverSystemHostAliases(localHost)
  return explicit.length ? [...explicit, ...discovered] : discovered
}

function isLocalHostMatch(lockHost: string, localHost: string, aliases?: readonly string[]): boolean {
  const target = lockHost.trim().toLowerCase()
  if (!target) return false
  const local = localHost.trim().toLowerCase()
  if (local && target === local) return true
  if (aliases) {
    for (const alias of aliases) {
      const normalized = alias.trim().toLowerCase()
      if (normalized && target === normalized) return true
    }
  }
  return false
}

export async function verifyCdslckLiveness(
  parsed: ParsedCdslck,
  options: CdslckInspectOptions = {},
): Promise<CdslckLivenessResult> {
  const localHost = (options.localHostname ?? options.hostnameProvider?.() ?? osHostname()).trim()

  if (parsed.format === 'unknown' || parsed.ambiguous) {
    return {
      status: 'unknown',
      reason: parsed.parseError ?? 'malformed_or_ambiguous_lock',
      localHost,
    }
  }

  if (!parsed.host || parsed.pid === undefined) {
    return {
      status: 'unknown',
      reason: 'missing_host_or_pid',
      localHost,
    }
  }

  if (!isLocalHostMatch(parsed.host, localHost, resolveEffectiveLocalAliases(localHost, options))) {
    return {
      status: 'remote_host',
      reason: 'lock_host_mismatch',
      localHost,
    }
  }

  const procReader = options.procReader ?? DEFAULT_PROC_READER
  const proc = await procReader.readProcStat(parsed.pid)

  if (proc.kind === 'not_found') {
    return {
      status: 'stale',
      reason: 'pid_not_found',
      localHost,
      procState: 'not_found',
    }
  }

  if (proc.kind === 'permission_denied') {
    return {
      status: 'unknown',
      reason: 'proc_permission_denied',
      localHost,
      procState: 'permission_denied',
    }
  }

  if (proc.kind === 'error') {
    return {
      status: 'unknown',
      reason: `proc_read_error:${proc.code ?? proc.message}`,
      localHost,
      procState: 'error',
    }
  }

  if (proc.state === 'Z' || proc.state === 'X' || proc.state === 'x') {
    return {
      status: 'stale',
      reason: 'pid_zombie_or_dead',
      localHost,
      procState: proc.state,
    }
  }

  // Local PID is alive and non-zombie. Check ProcessCreationTime_UTC against kernel boot time + start ticks.
  if (parsed.processCreationTimeUtcRaw !== undefined && parsed.processCreationTimeUtc === undefined) {
    return {
      status: 'unknown',
      reason: 'invalid_process_creation_time',
      localHost,
      procState: proc.state,
    }
  }

  const bootTimeSec = await procReader.readBootTimeSec()
  const clkTck = procReader.getClockTicksPerSec?.() ?? DEFAULT_CLK_TCK
  if (bootTimeSec !== null && clkTck > 0) {
    const procStartTimeUtc = bootTimeSec + proc.startTicks / clkTck
    if (parsed.processCreationTimeUtc !== undefined) {
      const margin = options.clockSkewMarginSec ?? DEFAULT_CLOCK_SKEW_MARGIN_SEC
      if (procStartTimeUtc > parsed.processCreationTimeUtc + margin) {
        return {
          status: 'stale',
          reason: 'pid_reused',
          localHost,
          procState: proc.state,
          procStartTimeUtc,
        }
      }
      if (procStartTimeUtc < parsed.processCreationTimeUtc - margin) {
        return {
          status: 'unknown',
          reason: 'unreliable_start_time',
          localHost,
          procState: proc.state,
          procStartTimeUtc,
        }
      }
      return {
        status: 'alive',
        reason: 'pid_alive_confirmed',
        localHost,
        procState: proc.state,
        procStartTimeUtc,
      }
    }
    return {
      status: 'alive',
      reason: 'pid_alive_no_creation_time',
      localHost,
      procState: proc.state,
      procStartTimeUtc,
    }
  }

  return {
    status: 'alive',
    reason: 'pid_alive_btime_unavailable',
    localHost,
    procState: proc.state,
  }
}

export async function inspectCdslckFile(
  filePath: string,
  options: CdslckInspectOptions = {},
): Promise<CdslckInspection> {
  options.signal?.throwIfAborted()
  const localHost = (options.localHostname ?? options.hostnameProvider?.() ?? osHostname()).trim()
  const maxFileBytes = options.maxFileBytes ?? CDSLCK_MAX_FILE_BYTES

  if (options.allowedRoots !== undefined) {
    const boundary = await isPathWithinRoots(filePath, options.allowedRoots)
    if (!boundary.allowed) {
      return {
        path: filePath,
        exists: false,
        status: 'unknown',
        reason: boundary.reason ?? 'outside_allowed_roots',
        parsed: emptyParsed(boundary.reason ?? 'outside_allowed_roots', true),
        localHost,
      }
    }
  }

  try {
    await using handle = await open(filePath, READ_FLAGS)
    const st = await handle.stat()
    if (!st.isFile()) {
      return {
        path: filePath,
        exists: true,
        status: 'unknown',
        reason: 'not_regular_file',
        parsed: emptyParsed('not_regular_file', true),
        localHost,
      }
    }
    if (st.size > maxFileBytes) {
      return {
        path: filePath,
        exists: true,
        status: 'unknown',
        reason: 'file_too_large',
        parsed: emptyParsed('file_too_large', true),
        localHost,
        inode: { dev: st.dev, ino: st.ino },
      }
    }

    const buf = Buffer.alloc(Math.min(st.size + 1, maxFileBytes + 1))
    let totalRead = 0
    while (totalRead < buf.length) {
      options.signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, totalRead)
      if (bytesRead === 0) break
      totalRead += bytesRead
    }
    if (totalRead > maxFileBytes) {
      return {
        path: filePath,
        exists: true,
        status: 'unknown',
        reason: 'file_too_large',
        parsed: emptyParsed('file_too_large', true),
        localHost,
        inode: { dev: st.dev, ino: st.ino },
      }
    }

    const content = buf.toString('utf8', 0, totalRead)
    const parsed = parseCdslckContent(content)
    const liveness = await verifyCdslckLiveness(parsed, options)
    return {
      path: filePath,
      exists: true,
      status: liveness.status,
      reason: liveness.reason,
      parsed,
      localHost: liveness.localHost,
      ...(liveness.procState !== undefined ? { procState: liveness.procState } : {}),
      ...(liveness.procStartTimeUtc !== undefined ? { procStartTimeUtc: liveness.procStartTimeUtc } : {}),
      inode: { dev: st.dev, ino: st.ino },
    }
  } catch (error) {
    if (isAbortError(error)) throw error
    const code = errorCode(error)
    if (code === 'ENOENT') {
      return {
        path: filePath,
        exists: false,
        status: 'unknown',
        reason: 'file_not_found',
        parsed: emptyParsed('file_not_found', false),
        localHost,
      }
    }
    if (code === 'ELOOP') {
      return {
        path: filePath,
        exists: true,
        status: 'unknown',
        reason: 'symlink_forbidden',
        parsed: emptyParsed('symlink_forbidden', true),
        localHost,
      }
    }
    if (code === 'EISDIR' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM' || code === 'ENXIO') {
      return {
        path: filePath,
        exists: true,
        status: 'unknown',
        reason: `open_failed:${code}`,
        parsed: emptyParsed(`open_failed:${code}`, true),
        localHost,
      }
    }
    throw error
  }
}

export async function scanDirectoryCdslcks(
  dirPath: string,
  options: CdslckScanOptions = {},
): Promise<CdslckScanResult> {
  const maxDepth = options.maxDepth ?? 12
  const maxEntries = options.maxEntries ?? 5000
  const maxLocks = options.maxLocks ?? 200
  const timeoutMs = options.timeoutMs ?? 5000
  const includeLck = options.includeLck ?? false

  const counts = { alive: 0, stale: 0, remote_host: 0, unknown: 0 }
  const locks: CdslckInspection[] = []
  let visitedEntries = 0
  let truncated = false
  let truncatedReason: string | undefined

  const deadline = Date.now() + timeoutMs

  if (options.allowedRoots !== undefined) {
    const boundary = await isPathWithinRoots(dirPath, options.allowedRoots)
    if (!boundary.allowed) {
      return {
        rootDir: dirPath,
        locks,
        counts,
        visitedEntries: 0,
        truncated: true,
        truncatedReason: boundary.reason ?? 'outside_allowed_roots',
      }
    }
  }

  // Strip allowedRoots from per-file inspect calls because we traverse via O_NOFOLLOW + /proc/self/fd from an already-validated root.
  const inspectOpts: CdslckInspectOptions = {
    localHostname: options.localHostname,
    localHostAliases: options.localHostAliases,
    hostnameProvider: options.hostnameProvider,
    procReader: options.procReader,
    clockSkewMarginSec: options.clockSkewMarginSec,
    maxFileBytes: options.maxFileBytes,
    signal: options.signal,
  }

  async function walk(openPath: string, displayPath: string, depth: number): Promise<void> {
    options.signal?.throwIfAborted()
    if (Date.now() > deadline) {
      truncated = true
      truncatedReason ??= 'timeout'
      return
    }
    if (depth > maxDepth) {
      truncated = true
      truncatedReason ??= 'max_depth'
      return
    }

    let handle
    try {
      handle = await open(openPath, READ_FLAGS | constants.O_DIRECTORY)
    } catch (error) {
      const code = errorCode(error)
      if (code === 'ENOENT' && depth === 0) {
        return
      }
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        if (depth === 0) {
          truncated = true
          truncatedReason ??= `not_a_directory:${code}`
        }
        return
      }
      if (code === 'EACCES' || code === 'EPERM') {
        truncated = true
        truncatedReason ??= 'unreadable_directory'
        return
      }
      throw error
    }

    await using dir = handle
    const base = `/proc/self/fd/${dir.fd}`
    let entries
    try {
      entries = await readdir(base, { withFileTypes: true })
    } catch (error) {
      const code = errorCode(error)
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') {
        truncated = true
        truncatedReason ??= `readdir_failed:${code}`
        return
      }
      throw error
    }

    for (const entry of entries) {
      options.signal?.throwIfAborted()
      if (Date.now() > deadline) {
        truncated = true
        truncatedReason ??= 'timeout'
        return
      }
      visitedEntries++
      if (visitedEntries > maxEntries) {
        truncated = true
        truncatedReason ??= 'max_entries'
        return
      }
      if (entry.isSymbolicLink()) continue

      const childOpen = join(base, entry.name)
      const childDisplay = join(displayPath, entry.name)

      if (entry.isFile() && isCdslckFilename(entry.name, { includeLck })) {
        if (locks.length >= maxLocks) {
          truncated = true
          truncatedReason ??= 'max_locks'
          return
        }
        const inspected = await inspectCdslckFile(childOpen, inspectOpts)
        const reported: CdslckInspection = { ...inspected, path: childDisplay }
        locks.push(reported)
        counts[reported.status]++
      } else if (entry.isDirectory()) {
        if (depth >= maxDepth) {
          truncated = true
          truncatedReason ??= 'max_depth'
          return
        }
        await walk(childOpen, childDisplay, depth + 1)
        if (truncated) return
      }
    }
  }

  await walk(dirPath, dirPath, 0)

  return {
    rootDir: dirPath,
    locks,
    counts,
    visitedEntries,
    truncated,
    ...(truncatedReason ? { truncatedReason } : {}),
  }
}

export function isPathWithinRootsSync(
  targetPath: string,
  allowedRoots: readonly string[],
): PathBoundaryResult {
  if (!allowedRoots.length) return { allowed: false, reason: 'no_allowed_roots' }
  const resolved = resolve(targetPath)
  let canonicalTarget = resolved
  try {
    canonicalTarget = realpathSync(resolved)
  } catch (err) {
    const code = errorCode(err)
    if (code === 'ENOENT') {
      try {
        const parentCanon = realpathSync(dirname(resolved))
        canonicalTarget = join(parentCanon, basename(resolved))
      } catch (pErr) {
        return { allowed: false, reason: `unresolvable_parent:${errorCode(pErr) ?? 'ERR'}` }
      }
    } else {
      return { allowed: false, reason: `unresolvable_target:${code ?? 'ERR'}` }
    }
  }
  for (const root of allowedRoots) {
    let canonicalRoot: string
    try {
      canonicalRoot = realpathSync(resolve(root))
    } catch {
      canonicalRoot = resolve(root)
    }
    if (canonicalTarget === canonicalRoot || canonicalTarget.startsWith(canonicalRoot.endsWith('/') ? canonicalRoot : `${canonicalRoot}/`)) {
      return { allowed: true, canonicalPath: canonicalTarget }
    }
  }
  return { allowed: false, canonicalPath: canonicalTarget, reason: 'outside_allowed_roots' }
}

function readProcStatSync(pid: number): ProcStatOutcome {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const closeIdx = raw.lastIndexOf(')')
    if (closeIdx < 0) return { kind: 'error', message: 'malformed_proc_stat' }
    const rest = raw.slice(closeIdx + 2).trim().split(/\s+/)
    const state = rest[0] ?? ''
    const startTicks = Number(rest[19])
    if (!state || !Number.isFinite(startTicks)) return { kind: 'error', message: 'malformed_proc_stat_fields' }
    return { kind: 'ok', state, startTicks }
  } catch (err) {
    const code = errorCode(err)
    if (code === 'ENOENT' || code === 'ESRCH') return { kind: 'not_found' }
    if (code === 'EACCES' || code === 'EPERM') return { kind: 'permission_denied' }
    return { kind: 'error', code, message: err instanceof Error ? err.message : String(err) }
  }
}

function readBootTimeSecSync(): number | undefined {
  try {
    const raw = readFileSync('/proc/stat', 'utf8')
    const m = /^btime\s+(\d+)/m.exec(raw)
    if (!m) return undefined
    const v = Number(m[1])
    return Number.isSafeInteger(v) && v > 0 ? v : undefined
  } catch {
    return undefined
  }
}

export function verifyCdslckLivenessSync(
  parsed: ParsedCdslck,
  options: CdslckInspectOptions = {},
): CdslckLivenessResult {
  const localHost = (options.localHostname ?? options.hostnameProvider?.() ?? osHostname()).trim()
  if (parsed.ambiguous || parsed.parseError || parsed.format === 'unknown') {
    return { status: 'unknown', reason: parsed.parseError ?? 'ambiguous_or_unknown_cdslck', localHost }
  }
  const lockHost = parsed.host?.trim()
  const lockPid = parsed.pid
  if (!lockHost || lockPid === undefined || !Number.isSafeInteger(lockPid) || lockPid <= 0) {
    return { status: 'unknown', reason: 'missing_host_or_pid', localHost }
  }
  if (!isLocalHostMatch(lockHost, localHost, resolveEffectiveLocalAliases(localHost, options))) {
    return { status: 'remote_host', reason: `lock_owned_by_remote_host:${lockHost}`, localHost }
  }
  const proc = readProcStatSync(lockPid)
  if (proc.kind === 'not_found') {
    return { status: 'stale', reason: `local_pid_not_found:${lockPid}`, localHost }
  }
  if (proc.kind === 'permission_denied') {
    return { status: 'unknown', reason: `proc_permission_denied:${lockPid}`, localHost }
  }
  if (proc.kind === 'error') {
    return { status: 'unknown', reason: `proc_read_error:${proc.message}`, localHost }
  }
  if (proc.state === 'Z' || proc.state === 'X') {
    return { status: 'stale', reason: `local_pid_zombie:${lockPid}`, localHost, procState: proc.state }
  }
  const btime = readBootTimeSecSync()
  const clkTck = DEFAULT_CLK_TCK
  const margin = options.clockSkewMarginSec ?? DEFAULT_CLOCK_SKEW_MARGIN_SEC
  if (btime !== undefined && parsed.processCreationTimeUtc !== undefined) {
    const procStartUtc = Math.floor(btime + proc.startTicks / clkTck)
    if (procStartUtc - parsed.processCreationTimeUtc > margin) {
      return {
        status: 'stale',
        reason: `local_pid_reused:${lockPid}`,
        localHost,
        procState: proc.state,
        procStartTimeUtc: procStartUtc,
      }
    }
    return {
      status: 'alive',
      reason: `local_pid_alive:${lockPid}`,
      localHost,
      procState: proc.state,
      procStartTimeUtc: procStartUtc,
    }
  }
  return { status: 'alive', reason: `local_pid_alive:${lockPid}`, localHost, procState: proc.state }
}

export function inspectCdslckFileSync(
  filePath: string,
  options: CdslckInspectOptions = {},
): CdslckInspection {
  const localHost = (options.localHostname ?? options.hostnameProvider?.() ?? osHostname()).trim()
  const emptyParsed: ParsedCdslck = { format: 'unknown', hasHistoricalBlocks: false, ambiguous: false }
  if (options.allowedRoots?.length) {
    const boundary = isPathWithinRootsSync(filePath, options.allowedRoots)
    if (!boundary.allowed) {
      return {
        path: filePath,
        exists: false,
        status: 'unknown',
        reason: boundary.reason ?? 'outside_allowed_roots',
        parsed: emptyParsed,
        localHost,
      }
    }
  }
  const maxBytes = options.maxFileBytes ?? CDSLCK_MAX_FILE_BYTES
  let fd: number
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (err) {
    const code = errorCode(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { path: filePath, exists: false, status: 'stale', reason: 'lock_file_absent', parsed: emptyParsed, localHost }
    }
    return { path: filePath, exists: true, status: 'unknown', reason: `lock_open_failed:${code ?? 'ERR'}`, parsed: emptyParsed, localHost }
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) {
      return { path: filePath, exists: true, status: 'unknown', reason: 'lock_not_regular_file', parsed: emptyParsed, localHost }
    }
    if (st.size > maxBytes) {
      return { path: filePath, exists: true, status: 'unknown', reason: `lock_file_too_large:${st.size}`, parsed: emptyParsed, localHost, inode: { dev: st.dev, ino: st.ino } }
    }
    const buf = Buffer.allocUnsafe(Math.min(st.size, maxBytes))
    let total = 0
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null)
      if (n <= 0) break
      total += n
    }
    const parsed = parseCdslckContent(buf.subarray(0, total).toString('utf8'))
    const live = verifyCdslckLivenessSync(parsed, options)
    return {
      path: filePath,
      exists: true,
      status: live.status,
      reason: live.reason,
      parsed,
      localHost: live.localHost,
      procState: live.procState,
      procStartTimeUtc: live.procStartTimeUtc,
      inode: { dev: st.dev, ino: st.ino },
    }
  } finally {
    closeSync(fd)
  }
}

export function scanDirectoryCdslcksSync(
  dirPath: string,
  options: CdslckScanOptions = {},
): CdslckScanResult {
  const maxDepth = options.maxDepth ?? 8
  const maxEntries = options.maxEntries ?? 4096
  const maxLocks = options.maxLocks ?? 256
  const timeoutMs = options.timeoutMs ?? 2000
  const deadline = Date.now() + timeoutMs
  const locks: CdslckInspection[] = []
  const counts = { alive: 0, stale: 0, remote_host: 0, unknown: 0 }
  let visitedEntries = 0
  let truncated = false
  let truncatedReason: string | undefined

  const rootResolved = resolve(dirPath)
  if (options.allowedRoots?.length) {
    const boundary = isPathWithinRootsSync(rootResolved, options.allowedRoots)
    if (!boundary.allowed) {
      return {
        rootDir: rootResolved,
        locks,
        counts,
        visitedEntries: 0,
        truncated: true,
        truncatedReason: boundary.reason ?? 'outside_allowed_roots',
      }
    }
  }

  const innerOpts: CdslckInspectOptions = {
    localHostname: options.localHostname,
    localHostAliases: options.localHostAliases,
    hostnameProvider: options.hostnameProvider,
    clockSkewMarginSec: options.clockSkewMarginSec,
    maxFileBytes: options.maxFileBytes,
  }

  function walk(openPath: string, displayPath: string, depth: number): void {
    if (Date.now() > deadline) { truncated = true; truncatedReason ??= 'timeout'; return }
    let fd: number
    try {
      fd = openSync(openPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
    } catch (err) {
      const code = errorCode(err)
      if (code === 'ENOENT' && depth === 0) return
      if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP' || code === 'ENOTDIR') {
        truncated = true
        truncatedReason ??= `dir_open_failed:${code}`
        return
      }
      truncated = true
      truncatedReason ??= `dir_open_failed:${code ?? 'ERR'}`
      return
    }
    try {
      const base = `/proc/self/fd/${fd}`
      let entries
      try {
        entries = readdirSync(base, { withFileTypes: true })
      } catch (err) {
        truncated = true
        truncatedReason ??= `readdir_failed:${errorCode(err) ?? 'ERR'}`
        return
      }
      for (const entry of entries) {
        if (Date.now() > deadline) { truncated = true; truncatedReason ??= 'timeout'; return }
        visitedEntries += 1
        if (visitedEntries > maxEntries) { truncated = true; truncatedReason ??= 'max_entries'; return }
        if (entry.isSymbolicLink()) continue
        const childOpen = join(base, entry.name)
        const childDisplay = join(displayPath, entry.name)
        if (entry.isFile() && isCdslckFilename(entry.name, { includeLck: options.includeLck })) {
          if (locks.length >= maxLocks) { truncated = true; truncatedReason ??= 'max_locks'; return }
          const inspected = inspectCdslckFileSync(childOpen, innerOpts)
          const item = { ...inspected, path: childDisplay }
          locks.push(item)
          counts[item.status] += 1
        } else if (entry.isDirectory()) {
          if (depth >= maxDepth) {
            truncated = true
            truncatedReason ??= 'max_depth'
            return
          }
          walk(childOpen, childDisplay, depth + 1)
          if (truncated) return
        }
      }
    } finally {
      closeSync(fd)
    }
  }

  walk(rootResolved, rootResolved, 0)
  return { rootDir: rootResolved, locks, counts, visitedEntries, truncated, truncatedReason }
}
