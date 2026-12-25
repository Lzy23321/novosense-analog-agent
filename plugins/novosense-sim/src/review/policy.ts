import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { inspectCdslckFile, inspectCdslckFileSync, isCdslckFilename, scanDirectoryCdslcks, scanDirectoryCdslcksSync } from '../cdslck.ts'
import { formatCdslckConfirmPrompt, isConfirmableCdslckStatusAndReason, type CdslckBlockedTarget } from '../cdslck-command.ts'
import {
  isDraftCellName,
  isDraftPath,
  type BridgeGrantTarget,
  type ExtractedAction,
} from './actions.ts'

export type ReviewMode = 'review-balanced' | 'review-strict'

export const MAX_JUDGE_TARGETS = 8

export interface KnownLibrary {
  readonly name: string
  readonly path: string
  readonly group: 'design' | 'reference'
}

export interface PolicyContext {
  readonly mode: ReviewMode
  readonly workspaceDir?: string
  readonly userSimDir: string
  readonly vbCacheDir: string
  readonly knownLibraries: readonly KnownLibrary[]
  readonly readonlyRoots: readonly string[]
  readonly signal?: AbortSignal
  readonly upstreamCdslckTargets?: readonly CdslckBlockedTarget[]
  readonly upstreamCdslckScanned?: boolean
}

export type PolicyDecision =
  | {
      readonly outcome: 'fast_allow'
      readonly approvedBridgeTargets: readonly BridgeGrantTarget[]
    }
  | {
      readonly outcome: 'hard_deny'
      readonly code: string
      readonly reason: string
    }
  | {
      readonly outcome: 'ask_direct'
      readonly reason: string
      readonly displayReason: { readonly zh: string; readonly en: string }
      readonly approvedBridgeTargets: readonly BridgeGrantTarget[]
      readonly confirmCdslckTargets?: readonly CdslckBlockedTarget[]
      readonly sosConfirmCdslckTargets?: readonly CdslckBlockedTarget[]
    }
  | {
      readonly outcome: 'needs_judge'
      readonly isDestructive: boolean
      readonly summary: string
      readonly targetLabel: string
      readonly approvedBridgeTargets: readonly BridgeGrantTarget[]
    }

const SAFE_TOOLS = new Set([
  'read', 'read_image', 'glob', 'grep', 'ls', 'find_files', 'list_dir',
  'todo_write', 'ask_user', 'view_file', 'search_files',
  'spectre_run', 'spectre_batch', 'sim_job', 'sim_environment',
  'pdk_netlist_gen', 'maestro_run', 'eda_api', 'capture_screenshot',
  'virtuoso_check_connection', 'virtuoso_dismiss_dialog',
  'virtuoso_list_instances', 'virtuoso_check_locks',
  'virtuoso_ensure_session', 'virtuoso_preflight_cellview',
])

const CADENCE_BASENAMES = new Set([
  'data.dm', 'master.tag', 'prop.xx', 'cdsinfo.tag', 'cds.lib', 'maestro.sdb',
])
const CADENCE_BINARY_BASENAMES = new Set(['data.dm', 'master.tag', 'maestro.sdb'])
const CADENCE_EXTENSIONS = new Set(['.oa', '.sdb', '.cdslck'])
const CADENCE_DIR_NAMES = new Set(['.SOS', 'maestro'])
const DEFAULT_READONLY_PREFIXES = ['/eda', '/pdk']

export function isSafeToolName(toolName: string): boolean {
  return SAFE_TOOLS.has(toolName)
}

export function resolveReadonlyRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [...DEFAULT_READONLY_PREFIXES]
  const configured = env.NOVOSENSE_READONLY_PDK_ROOTS ?? ''
  for (const part of configured.split(':')) {
    const trimmed = part.trim()
    if (trimmed && isAbsolute(trimmed)) roots.push(resolve(trimmed))
  }
  const baseDir = env.NOVOSENSE_BASE_DIR?.trim()
  if (baseDir && isAbsolute(baseDir)) roots.push(resolve(baseDir))
  return [...new Set(roots)]
}

function isWithin(targetPath: string, root: string): boolean {
  const normTarget = resolve(targetPath)
  const normRoot = resolve(root)
  return normTarget === normRoot || normTarget.startsWith(normRoot + sep)
}

/**
 * Resolve symlinks component-by-component BEFORE collapsing `..`, matching POSIX kernel path resolution
 * (e.g. `/bin/../share` -> `/usr/share` when `/bin -> /usr/bin`).
 */
export function expandHomePath(rawPath: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/')) return join(homedir(), rawPath.slice(2))
  return rawPath
}

function tryRealpathSync(filePath: string): string | null {
  try {
    return realpathSync(filePath)
  } catch {
    return null
  }
}

export function resolveCanonicalPathSync(rawPath: string, workdir?: string): string {
  const expanded = expandHomePath(rawPath)
  const base = workdir ?? process.cwd()
  const anchor = isAbsolute(expanded)
    ? '/'
    : (tryRealpathSync(base) ?? resolve(base))
  let current = anchor
  for (const seg of expanded.split(/[\\/]+/)) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      current = dirname(tryRealpathSync(current) ?? current)
      continue
    }
    current = current === '/' ? `/${seg}` : `${current}/${seg}`
    const resolved = tryRealpathSync(current)
    if (resolved !== null) current = resolved
  }
  return current
}

async function resolveCanonicalPath(rawPath: string, workdir?: string): Promise<string> {
  const expanded = expandHomePath(rawPath)
  const anchor = isAbsolute(expanded)
    ? '/'
    : await realpath(workdir ?? process.cwd()).catch(() => resolve(workdir ?? process.cwd()))
  let current = anchor
  const parts = expanded.split(/[\\/]+/)
  for (const seg of parts) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      current = await realpath(current).catch(() => current)
      current = dirname(current)
      continue
    }
    current = current === '/' ? `/${seg}` : `${current}/${seg}`
    const resolved = await realpath(current).catch(() => null)
    if (resolved !== null) current = resolved
  }
  return current
}

function isGlobPattern(filePath: string): boolean {
  return /[*$`?[\]]|[?*+@!]\(|\{[^}]*(?:,|\.\.)[^}]*\}/.test(filePath)
}

function staticPrefixBeforeGlob(filePath: string, workdir?: string): string | undefined {
  const expanded = expandHomePath(filePath)
  const parts = expanded.split(/[\\/]+/)
  const prefixParts: string[] = []
  for (const part of parts) {
    if (isGlobPattern(part)) break
    prefixParts.push(part)
  }
  const joined = expanded.startsWith('/') ? '/' + prefixParts.filter(Boolean).join('/') : prefixParts.join('/')
  if (!joined || joined === '.') return workdir
  return isAbsolute(joined) ? joined : (workdir ? `${workdir.replace(/\/$/, '')}/${joined}` : joined)
}

function hasCadenceFilename(filePath: string): boolean {
  const base = basename(filePath)
  if (CADENCE_BASENAMES.has(base)) return true
  if (CADENCE_EXTENSIONS.has(extname(base).toLowerCase())) return true
  if (isCdslckFilename(base)) return true
  return filePath.split(/[\\/]+/).some(seg => CADENCE_DIR_NAMES.has(seg))
}

function isCadenceBinaryFile(filePath: string): boolean {
  const base = basename(filePath)
  const ext = extname(base).toLowerCase()
  return CADENCE_BINARY_BASENAMES.has(base) || ext === '.oa' || ext === '.sdb'
}

function hasDraftMarker(filePath: string): boolean {
  if (isDraftPath(filePath)) return true
  return existsSync(join(filePath, '.novosense-draft.json'))
}

async function directoryContainsCadenceAsset(dirPath: string, signal?: AbortSignal): Promise<'yes' | 'no' | 'uncertain'> {
  const queue: Array<{ dir: string; depth: number }> = [{ dir: dirPath, depth: 0 }]
  let inspected = 0
  let truncated = false
  while (queue.length > 0) {
    signal?.throwIfAborted()
    const current = queue.shift()!
    let items
    try {
      items = await readdir(current.dir, { withFileTypes: true })
    } catch {
      return 'uncertain'
    }
    for (const item of items) {
      inspected++
      if (inspected > 64) {
        truncated = true
        break
      }
      if (CADENCE_BASENAMES.has(item.name)
        || CADENCE_EXTENSIONS.has(extname(item.name).toLowerCase())
        || CADENCE_DIR_NAMES.has(item.name)
        || isCdslckFilename(item.name)) {
        return 'yes'
      }
      if (item.isDirectory() && !item.isSymbolicLink()) {
        if (current.depth < 2) queue.push({ dir: join(current.dir, item.name), depth: current.depth + 1 })
        else truncated = true
      }
    }
    if (truncated) break
  }
  return truncated ? 'uncertain' : 'no'
}

function matchKnownLibrary(filePath: string, libs: readonly KnownLibrary[]): {
  readonly lib: KnownLibrary
  readonly label: string
} | undefined {
  for (const lib of libs) {
    if (!lib.path || !isAbsolute(lib.path)) continue
    if (!isWithin(filePath, lib.path)) continue
    const rel = relative(resolve(lib.path), resolve(filePath))
    const parts = rel ? rel.split(/[\\/]+/).filter(Boolean) : []
    const label = parts.length >= 2
      ? `${lib.name}/${parts[0]}/${parts[1]}`
      : parts.length === 1
        ? `${lib.name}/${parts[0]}`
        : lib.name
    return { lib, label }
  }
  return undefined
}

function expandKnownScratchEnv(rawPath: string, ctx: PolicyContext): string {
  const vbRemote = join(ctx.vbCacheDir, 'ipc-tmp')
  return rawPath
    .replace(/^\$(?:NOVOSENSE_SIM_SCRATCH|\{NOVOSENSE_SIM_SCRATCH\})(?=$|[\/])/, ctx.userSimDir)
    .replace(/^\$(?:VB_CACHE_DIR|\{VB_CACHE_DIR\})(?=$|[\/])/, ctx.vbCacheDir)
    .replace(/^\$(?:VB_REMOTE_SCRATCH_ROOT|\{VB_REMOTE_SCRATCH_ROOT\})(?=$|[\/])/, vbRemote)
}

function shortDisplayPath(absPath: string, workspaceDir?: string): string {
  if (workspaceDir && isWithin(absPath, workspaceDir)) {
    const rel = relative(resolve(workspaceDir), resolve(absPath))
    return rel || '.'
  }
  return absPath
}

interface PathClassification {
  readonly tier: 'scratch' | 'draft' | 'readonly_redline' | 'library_delete_redline' | 'cdslck_redline' | 'cdslck_confirm' | 'cadence_delete' | 'cadence_edit' | 'ordinary'
  readonly label: string
  readonly reason?: string
  readonly cdslckTargets?: readonly CdslckBlockedTarget[]
}

const POSIX_CHAR_CLASSES: Readonly<Record<string, RegExp>> = {
  alnum: /^[A-Za-z0-9]$/,
  alpha: /^[A-Za-z]$/,
  ascii: /^[\x00-\x7F]$/,
  blank: /^[ \t]$/,
  cntrl: /^[\x00-\x1F\x7F]$/,
  digit: /^[0-9]$/,
  graph: /^[\x21-\x7E]$/,
  lower: /^[a-z]$/,
  print: /^[\x20-\x7E]$/,
  punct: /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/,
  space: /^[ \t\n\r\v\f]$/,
  upper: /^[A-Z]$/,
  word: /^[A-Za-z0-9_]$/,
  xdigit: /^[0-9A-Fa-f]$/,
}

function parseBracketClass(pat: string, start: number): {
  readonly nextIndex: number
  readonly negate: boolean
  readonly uncertain: boolean
  readonly test: (ch: string) => boolean
} | null {
  let i = start + 1
  if (i >= pat.length) return null
  const negate = pat[i] === '!' || pat[i] === '^'
  if (negate) i++
  const matchers: Array<(ch: string) => boolean> = []
  let uncertain = false
  let first = true
  while (i < pat.length) {
    if (pat[i] === ']' && !first) {
      return { nextIndex: i + 1, negate, uncertain, test: ch => matchers.some(fn => fn(ch)) }
    }
    first = false
    if (pat[i] === '[' && i + 1 < pat.length && (pat[i + 1] === ':' || pat[i + 1] === '.' || pat[i + 1] === '=')) {
      const delim = pat[i + 1]
      const close = pat.indexOf(`${delim}]`, i + 2)
      if (close > i + 2) {
        const inner = pat.slice(i + 2, close)
        if (delim === ':' && POSIX_CHAR_CLASSES[inner]) {
          const re = POSIX_CHAR_CLASSES[inner]
          matchers.push(ch => re.test(ch))
        } else {
          uncertain = true
        }
        i = close + 2
        continue
      }
      uncertain = true
    }
    let ch = pat[i]
    if (ch === '\\' && i + 1 < pat.length) ch = pat[++i]
    if (i + 2 < pat.length && pat[i + 1] === '-' && pat[i + 2] !== ']') {
      let endCh = pat[i + 2]
      if (endCh === '\\' && i + 3 < pat.length) { endCh = pat[i + 3]; i += 4 }
      else { i += 3 }
      const lo = ch
      const hi = endCh
      matchers.push(c => c >= lo && c <= hi)
    } else {
      const lit = ch
      matchers.push(c => c === lit)
      i++
    }
  }
  return null
}

function expandSimpleBraces(segment: string): readonly string[] | null {
  const open = segment.indexOf('{')
  if (open < 0) return [segment]
  const close = segment.indexOf('}', open + 1)
  if (close < 0) return null
  const body = segment.slice(open + 1, close)
  if (body.includes('{') || !body.includes(',')) return null
  const prefix = segment.slice(0, open)
  const suffix = segment.slice(close + 1)
  if (suffix.includes('{')) return null
  return body.split(',').map(part => prefix + part + suffix)
}

function matchSingleGlobSegment(pat: string, text: string, conservative: boolean): boolean {
  const dynamicIdx = pat.search(/[$`]|[?*+@!]\(/)
  if (dynamicIdx >= 0) {
    if (!conservative) return false
    const litPrefix = pat.slice(0, dynamicIdx)
    return /[*?\[]/.test(litPrefix) ? true : text.startsWith(litPrefix)
  }
  let pi = 0
  let ti = 0
  let starPi = -1
  let starTi = 0
  while (ti < text.length) {
    if (pi < pat.length && pat[pi] === '*') {
      starPi = pi++
      starTi = ti
    } else if (pi < pat.length && pat[pi] === '?') {
      pi++
      ti++
    } else if (pi < pat.length && pat[pi] === '[') {
      const cls = parseBracketClass(pat, pi)
      if (!cls) return conservative
      const matched = cls.uncertain ? conservative : (cls.negate ? !cls.test(text[ti]) : cls.test(text[ti]))
      if (matched) { pi = cls.nextIndex; ti++; continue }
      if (starPi >= 0) { pi = starPi + 1; ti = ++starTi } else return false
    } else if (pi < pat.length && pat[pi] === '\\' && pi + 1 < pat.length && pat[pi + 1] === text[ti]) {
      pi += 2
      ti++
    } else if (pi < pat.length && pat[pi] === text[ti]) {
      pi++
      ti++
    } else if (starPi >= 0) {
      pi = starPi + 1
      ti = ++starTi
    } else {
      return false
    }
  }
  while (pi < pat.length && pat[pi] === '*') pi++
  if (pi < pat.length && conservative && pat[pi] === '[' && !parseBracketClass(pat, pi)) return true
  return pi === pat.length
}

export function matchGlobSegment(pat: string, text: string, conservative = false): boolean {
  if (pat.includes('{')) {
    const expanded = expandSimpleBraces(pat)
    if (!expanded) return conservative
    return expanded.some(branch => matchSingleGlobSegment(branch, text, conservative))
  }
  return matchSingleGlobSegment(pat, text, conservative)
}

function globSegmentsMatchPath(patternSegs: readonly string[], targetSegs: readonly string[], conservative: boolean): boolean {
  const memo = new Map<string, boolean>()
  const step = (pi: number, ti: number): boolean => {
    const key = `${pi}:${ti}`
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    let result = false
    if (pi === patternSegs.length) {
      result = ti === targetSegs.length
    } else if (patternSegs[pi] === '**') {
      result = step(pi + 1, ti) || (ti < targetSegs.length && step(pi, ti + 1))
    } else if (ti < targetSegs.length && matchGlobSegment(patternSegs[pi], targetSegs[ti], conservative)) {
      result = step(pi + 1, ti + 1)
    }
    memo.set(key, result)
    return result
  }
  return step(0, 0)
}

function globMatchesPathOrAncestor(absGlobPattern: string, absTargetPath: string): boolean {
  const patSegs = absGlobPattern.replace(/\/+$/, '').split('/').filter(Boolean)
  const tgtSegs = absTargetPath.replace(/\/+$/, '').split('/').filter(Boolean)
  if (patSegs.length === 0 || tgtSegs.length === 0) return false
  for (let len = 1; len <= tgtSegs.length; len++) {
    if (globSegmentsMatchPath(patSegs, tgtSegs.slice(0, len), true)) return true
  }
  return false
}

function isMissingPathError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return error.code === 'ENOENT' || error.code === 'ENOTDIR'
}

function inspectLockOrErrorSync(filePath: string): {
  readonly alivePath?: string
  readonly scanError?: string
  readonly confirmTarget?: CdslckBlockedTarget
} {
  let inspected
  try {
    inspected = inspectCdslckFileSync(filePath)
  } catch {
    return { scanError: 'inspect_lock_io_error' }
  }
  if (!inspected.exists && (inspected.reason === 'file_not_found' || inspected.reason === 'lock_file_absent')) {
    return {}
  }
  if (inspected.status === 'stale') return {}
  if (inspected.status === 'alive') return { alivePath: inspected.path }
  if (isConfirmableCdslckStatusAndReason(inspected.status, inspected.reason)) {
    return {
      confirmTarget: {
        path: inspected.path,
        status: inspected.status,
        host: inspected.parsed.host,
        pid: inspected.parsed.pid,
        user: inspected.parsed.user,
        reason: inspected.reason,
      },
    }
  }
  return { scanError: inspected.reason ?? 'unreadable_lock' }
}

async function safeInspectCdslckFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly inspected: Awaited<ReturnType<typeof inspectCdslckFile>> } | { readonly ok: false; readonly reason: string }> {
  try {
    return { ok: true, inspected: await inspectCdslckFile(filePath, { signal }) }
  } catch (error) {
    if (signal?.aborted) throw error
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'io_error'
    return { ok: false, reason: `inspect_failed:${code}` }
  }
}

async function safeScanDirectoryCdslcks(
  dirPath: string,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly scan: Awaited<ReturnType<typeof scanDirectoryCdslcks>> } | { readonly ok: false; readonly reason: string }> {
  try {
    return { ok: true, scan: await scanDirectoryCdslcks(dirPath, { signal }) }
  } catch (error) {
    if (signal?.aborted) throw error
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'io_error'
    return { ok: false, reason: `scan_failed:${code}` }
  }
}

export function inspectSosTargetLocksSync(
  rawPath: string,
  workdir: string,
): {
  readonly alivePath?: string
  readonly scanError?: string
  readonly confirmTargets: readonly CdslckBlockedTarget[]
} {
  const expanded = expandHomePath(rawPath)
  const collectScan = (dir: string, out: CdslckBlockedTarget[]): { alivePath?: string; scanError?: string } => {
    let scan
    try {
      scan = scanDirectoryCdslcksSync(dir)
    } catch {
      return { scanError: 'scan_io_error' }
    }
    for (const lock of scan.locks) {
      if (lock.status === 'stale') continue
      if (lock.status === 'alive') return { alivePath: lock.path }
      if (isConfirmableCdslckStatusAndReason(lock.status, lock.reason)) {
        out.push({ path: lock.path, status: lock.status, host: lock.parsed.host, pid: lock.parsed.pid, user: lock.parsed.user, reason: lock.reason })
        continue
      }
      return { scanError: lock.reason ?? 'unreadable_lock' }
    }
    if (scan.truncated) return { scanError: scan.truncatedReason ?? 'scan_limit_exceeded' }
    return {}
  }
  const confirmTargets: CdslckBlockedTarget[] = []
  if (!isGlobPattern(expanded)) {
    const canonical = resolveCanonicalPathSync(expanded, workdir)
    if (isCdslckFilename(basename(canonical))) {
      const checked = inspectLockOrErrorSync(canonical)
      if (checked.alivePath || checked.scanError) return { alivePath: checked.alivePath, scanError: checked.scanError, confirmTargets: [] }
      if (checked.confirmTarget) confirmTargets.push(checked.confirmTarget)
      return { confirmTargets }
    }
    let isDir = false
    try {
      isDir = lstatSync(canonical).isDirectory()
    } catch (error) {
      if (!isMissingPathError(error)) return { scanError: 'lstat_failed', confirmTargets: [] }
    }
    if (isDir) {
      const res = collectScan(canonical, confirmTargets)
      if (res.alivePath || res.scanError) return { ...res, confirmTargets: [] }
    }
    return { confirmTargets }
  }
  const staticBase = staticPrefixBeforeGlob(expanded, workdir)
  if (!staticBase) return { scanError: 'unresolvable_sos_glob', confirmTargets: [] }
  const canonicalDir = resolveCanonicalPathSync(staticBase, workdir)
  const globSuffix = relative(resolve(workdir, staticBase), resolve(workdir, expanded))
  if (globSuffix.includes('/')) {
    const res = collectScan(canonicalDir, confirmTargets)
    if (res.alivePath || res.scanError) return { ...res, confirmTargets: [] }
    return { confirmTargets }
  }
  const globBase = basename(expanded)
  let entries: string[]
  try {
    entries = readdirSync(canonicalDir)
  } catch (error) {
    if (isMissingPathError(error)) return { confirmTargets }
    return { scanError: 'readdir_failed', confirmTargets: [] }
  }
  for (const entry of entries) {
    const entryPath = join(canonicalDir, entry)
    if (isCdslckFilename(entry) && matchGlobSegment(globBase, entry, true)) {
      const checked = inspectLockOrErrorSync(entryPath)
      if (checked.alivePath || checked.scanError) return { alivePath: checked.alivePath, scanError: checked.scanError, confirmTargets: [] }
      if (checked.confirmTarget) confirmTargets.push(checked.confirmTarget)
      continue
    }
    if (!isCdslckFilename(globBase) && matchGlobSegment(globBase, entry, true)) {
      let isDir = false
      try {
        isDir = lstatSync(entryPath).isDirectory()
      } catch (error) {
        if (!isMissingPathError(error)) return { scanError: 'lstat_failed', confirmTargets: [] }
      }
      if (isDir) {
        const res = collectScan(entryPath, confirmTargets)
        if (res.alivePath || res.scanError) return { ...res, confirmTargets: [] }
      }
    }
  }
  return { confirmTargets }
}

function toHardRedlineDecision(res: PathClassification): PolicyDecision | undefined {
  if (res.tier === 'readonly_redline') {
    return {
      outcome: 'hard_deny',
      code: 'NOVOSENSE_READONLY_TARGET_DENIED',
      reason: res.reason ?? `禁止写入或删除只读路径 ${res.label}。`,
    }
  }
  if (res.tier === 'library_delete_redline') {
    return {
      outcome: 'hard_deny',
      code: 'NOVOSENSE_LIBRARY_DELETE_DENIED',
      reason: res.reason ?? `审查模式下禁止删除整个 Virtuoso 设计库 ${res.label}。`,
    }
  }
  if (res.tier === 'cdslck_redline') {
    return {
      outcome: 'hard_deny',
      code: 'CDSLCK_MUTATION_DENIED',
      reason: res.reason ?? `禁止修改或删除活跃锁文件 ${res.label}。`,
    }
  }
  return undefined
}

async function classifyPath(
  rawFilePath: string,
  kind: 'write' | 'truncate' | 'delete' | 'move',
  ctx: PolicyContext,
  options?: { readonly scanLocksLocally?: boolean },
): Promise<PathClassification> {
  const filePath = expandHomePath(expandKnownScratchEnv(rawFilePath, ctx))
  const isGlob = isGlobPattern(filePath)
  const candidate = isGlob ? staticPrefixBeforeGlob(filePath, ctx.workspaceDir) : filePath
  if (!candidate) {
    return { tier: hasCadenceFilename(filePath) ? 'cadence_delete' : 'ordinary', label: filePath }
  }

  const canonical = await resolveCanonicalPath(candidate, ctx.workspaceDir)
  const canonicalSim = await resolveCanonicalPath(ctx.userSimDir, ctx.workspaceDir)
  const canonicalVb = await resolveCanonicalPath(ctx.vbCacheDir, ctx.workspaceDir)

  // 1. Always check read-only PDK/reference redlines FIRST (before scratch/draft), including symlink targets.
  for (const roRoot of ctx.readonlyRoots) {
    const canonicalRo = await resolveCanonicalPath(roRoot, ctx.workspaceDir)
    if (isWithin(canonical, canonicalRo) || isWithin(resolve(candidate), roRoot)) {
      return {
        tier: 'readonly_redline',
        label: canonical,
        reason: `目标路径位于只读 PDK/EDA/底座目录（${roRoot}），禁止修改或删除。`,
      }
    }
  }

  const matchedLib = matchKnownLibrary(canonical, ctx.knownLibraries)
  if (matchedLib?.lib.group === 'reference') {
    return {
      tier: 'readonly_redline',
      label: matchedLib.label,
      reason: `目标属于只读参考库/PDK（${matchedLib.label}），禁止修改或删除。`,
    }
  }

  // 1b. Hard redline: deleting or moving an entire known Virtuoso library root (or an ancestor directory containing one),
  // including glob patterns such as `./2026_5*` or `./*` that match a known library root.
  if (kind === 'delete' || kind === 'move') {
    const baseDir = ctx.workspaceDir ?? process.cwd()
    const resolvedGlob = isGlob ? resolve(baseDir, filePath) : ''
    const resolvedStatic = isGlob ? resolve(baseDir, candidate) : ''
    const globSuffix = isGlob ? relative(resolvedStatic, resolvedGlob) : ''
    const canonicalGlob = isGlob ? (globSuffix ? join(canonical, globSuffix) : canonical) : ''
    for (const lib of ctx.knownLibraries) {
      if (!lib.path || !isAbsolute(lib.path)) continue
      const canonicalLib = await resolveCanonicalPath(lib.path, ctx.workspaceDir)
      const hitsLibraryRoot = isGlob
        ? (globMatchesPathOrAncestor(resolvedGlob, resolve(lib.path))
          || globMatchesPathOrAncestor(canonicalGlob, canonicalLib))
        : isWithin(canonicalLib, canonical)
      if (hitsLibraryRoot) {
        return {
          tier: 'library_delete_redline',
          label: lib.name,
          reason: `已拦截高危操作：禁止通过文件命令删除或移动整个 Virtuoso 设计库「${lib.name}」（${shortDisplayPath(isGlob ? resolvedGlob : canonical, ctx.workspaceDir)}）。`,
        }
      }
    }
  }

  // 2. Check .cdslck BEFORE scratch exemption: alive & unreadable locks are hard-denied; readable remote/unknown locks require user confirmation.
  if (!isGlob && isCdslckFilename(basename(canonical))) {
    const shortLabel = shortDisplayPath(canonical, ctx.workspaceDir)
    const lockRes = await safeInspectCdslckFile(canonical, ctx.signal)
    if (!lockRes.ok) {
      return {
        tier: 'cdslck_redline',
        label: shortLabel,
        reason: `无法读取 .cdslck 锁文件（${shortLabel}，${lockRes.reason}），为防误删活跃锁已拒绝执行。`,
      }
    }
    const inspected = lockRes.inspected
    if (inspected.status === 'stale' || (!inspected.exists && inspected.reason === 'file_not_found')) {
      return { tier: 'ordinary', label: shortLabel }
    }
    if (inspected.status === 'alive') {
      const hostInfo = inspected.parsed.host ? `，Host=${inspected.parsed.host}` : ''
      const pidInfo = inspected.parsed.pid !== undefined ? `，PID=${inspected.parsed.pid}` : ''
      const userInfo = inspected.parsed.user ? `，User=${inspected.parsed.user}` : ''
      return {
        tier: 'cdslck_redline',
        label: shortLabel,
        reason: `拒绝修改或删除活跃 .cdslck 锁文件（${shortLabel}${hostInfo}${pidInfo}${userInfo}）。请先关闭正在编辑该文件的 Virtuoso 进程。`,
      }
    }
    if (isConfirmableCdslckStatusAndReason(inspected.status, inspected.reason)) {
      return {
        tier: 'cdslck_confirm',
        label: shortLabel,
        cdslckTargets: [{
          path: canonical,
          status: inspected.status,
          host: inspected.parsed.host,
          pid: inspected.parsed.pid,
          user: inspected.parsed.user,
          reason: inspected.reason,
        }],
      }
    }
    return {
      tier: 'cdslck_redline',
      label: shortLabel,
      reason: `无法安全核验 .cdslck 锁文件（${shortLabel}，${inspected.reason}），为防误删活跃锁已拒绝执行。`,
    }
  }

  // 3. Scratch & cache directories are always fast-allowed (except read-only & live .cdslck above).
  if (isWithin(canonical, canonicalSim) || isWithin(canonical, canonicalVb)) {
    return { tier: 'scratch', label: canonical }
  }

  if (isGlob) {
    const globBase = basename(filePath)
    const pureCdslckGlob = isCdslckFilename(globBase)
    const mustScanLocally = Boolean(options?.scanLocksLocally)
    if (pureCdslckGlob && !mustScanLocally && ctx.upstreamCdslckScanned) {
      return { tier: 'ordinary', label: shortDisplayPath(canonical, ctx.workspaceDir) + '/' + globBase }
    }
    if (pureCdslckGlob || mustScanLocally) {
      const baseDir = ctx.workspaceDir ?? process.cwd()
      const globSuffix = relative(resolve(baseDir, candidate), resolve(baseDir, filePath))
      if (mustScanLocally && globSuffix.includes('/')) {
        const scanRes = await safeScanDirectoryCdslcks(canonical, ctx.signal)
        if (!scanRes.ok) {
          return {
            tier: 'cdslck_redline',
            label: shortDisplayPath(canonical, ctx.workspaceDir) + '/' + globSuffix,
            reason: `SOS 目标目录锁扫描失败（${scanRes.reason}），为防遗漏活跃 .cdslck 锁文件已拒绝执行。`,
          }
        }
        const scan = scanRes.scan
        const confirmTargets: CdslckBlockedTarget[] = []
        for (const lock of scan.locks) {
          if (lock.status !== 'stale' && !isConfirmableCdslckStatusAndReason(lock.status, lock.reason)) {
            const shortLabel = shortDisplayPath(lock.path, ctx.workspaceDir)
            return {
              tier: 'cdslck_redline',
              label: shortLabel,
              reason: `拒绝在包含活跃或不可读 .cdslck 锁文件（${shortLabel}）的目标上执行 SOS 操作。`,
            }
          }
          if (lock.status === 'remote_host' || lock.status === 'unknown') {
            confirmTargets.push({ path: lock.path, status: lock.status, host: lock.parsed.host, pid: lock.parsed.pid, user: lock.parsed.user, reason: lock.reason })
          }
        }
        if (scan.truncated) {
          return {
            tier: 'cdslck_redline',
            label: shortDisplayPath(canonical, ctx.workspaceDir) + '/' + globSuffix,
            reason: `SOS 目标目录锁扫描被截断（${scan.truncatedReason ?? 'scan_limit_exceeded'}），为防遗漏活跃 .cdslck 锁文件已拒绝执行。`,
          }
        }
        if (confirmTargets.length > 0) {
          return { tier: 'cdslck_confirm', label: shortDisplayPath(canonical, ctx.workspaceDir) + '/' + globSuffix, cdslckTargets: confirmTargets }
        }
      }
      let entries: string[]
      try {
        entries = await readdir(canonical)
      } catch (error) {
        if (mustScanLocally && !isMissingPathError(error)) {
          return {
            tier: 'cdslck_redline',
            label: shortDisplayPath(canonical, ctx.workspaceDir),
            reason: '无法读取 SOS 目标目录以核验 .cdslck 锁文件，为防遗漏活跃锁已拒绝执行。',
          }
        }
        entries = []
      }
      const confirmTargets: CdslckBlockedTarget[] = []
      for (const entry of entries) {
        const entryPath = join(canonical, entry)
        if (isCdslckFilename(entry) && matchGlobSegment(globBase, entry, true)) {
          const shortLabel = shortDisplayPath(entryPath, ctx.workspaceDir)
          const lockRes = await safeInspectCdslckFile(entryPath, ctx.signal)
          if (!lockRes.ok) {
            return {
              tier: 'cdslck_redline',
              label: shortLabel,
              reason: `无法读取 .cdslck 锁文件（${shortLabel}，${lockRes.reason}），为防误删活跃锁已拒绝执行。`,
            }
          }
          const inspected = lockRes.inspected
          if (inspected.status !== 'stale' && !(!inspected.exists && inspected.reason === 'file_not_found') && !isConfirmableCdslckStatusAndReason(inspected.status, inspected.reason)) {
            return {
              tier: 'cdslck_redline',
              label: shortLabel,
              reason: `拒绝修改或删除活跃或不可读 .cdslck 锁文件（${shortLabel}）。请先确认并关闭对应的 Virtuoso 进程。`,
            }
          }
          if (inspected.status === 'remote_host' || inspected.status === 'unknown') {
            confirmTargets.push({ path: inspected.path, status: inspected.status, host: inspected.parsed.host, pid: inspected.parsed.pid, user: inspected.parsed.user, reason: inspected.reason })
          }
          continue
        }
        if (mustScanLocally && !pureCdslckGlob && matchGlobSegment(globBase, entry, true)) {
          let isDir = false
          try {
            isDir = (await lstat(entryPath)).isDirectory()
          } catch (error) {
            if (!isMissingPathError(error)) {
              return {
                tier: 'cdslck_redline',
                label: shortDisplayPath(entryPath, ctx.workspaceDir),
                reason: '无法检查 SOS 目标子目录以核验 .cdslck 锁文件，已拒绝执行。',
              }
            }
          }
          if (isDir) {
            const scanRes = await safeScanDirectoryCdslcks(entryPath, ctx.signal)
            if (!scanRes.ok) {
              return {
                tier: 'cdslck_redline',
                label: shortDisplayPath(entryPath, ctx.workspaceDir),
                reason: `SOS 目标子目录锁扫描失败（${scanRes.reason}），为防遗漏活跃 .cdslck 锁文件已拒绝执行。`,
              }
            }
            const scan = scanRes.scan
            for (const lock of scan.locks) {
              if (lock.status !== 'stale' && !isConfirmableCdslckStatusAndReason(lock.status, lock.reason)) {
                const shortLabel = shortDisplayPath(lock.path, ctx.workspaceDir)
                return {
                  tier: 'cdslck_redline',
                  label: shortLabel,
                  reason: `拒绝在包含活跃或不可读 .cdslck 锁文件（${shortLabel}）的目标上执行 SOS 操作。`,
                }
              }
              if (lock.status === 'remote_host' || lock.status === 'unknown') {
                confirmTargets.push({ path: lock.path, status: lock.status, host: lock.parsed.host, pid: lock.parsed.pid, user: lock.parsed.user, reason: lock.reason })
              }
            }
            if (scan.truncated) {
              return {
                tier: 'cdslck_redline',
                label: shortDisplayPath(entryPath, ctx.workspaceDir),
                reason: `SOS 目标子目录锁扫描被截断（${scan.truncatedReason ?? 'scan_limit_exceeded'}），为防遗漏活跃 .cdslck 锁文件已拒绝执行。`,
              }
            }
          }
        }
      }
      if (confirmTargets.length > 0) {
        return {
          tier: 'cdslck_confirm',
          label: shortDisplayPath(canonical, ctx.workspaceDir) + '/' + globBase,
          cdslckTargets: confirmTargets,
        }
      }
    }

    const shortGlob = shortDisplayPath(canonical, ctx.workspaceDir) + '/*'
    let globHasCadence = Boolean(matchedLib) || hasCadenceFilename(filePath)
    if (!globHasCadence && (kind === 'delete' || kind === 'move')) {
      const st = await lstat(canonical).catch(() => null)
      if (st?.isDirectory()) {
        const probe = await directoryContainsCadenceAsset(canonical, ctx.signal)
        if (probe === 'yes' || probe === 'uncertain') globHasCadence = true
      }
    }
    if (globHasCadence) {
      const destructive = kind === 'delete' || kind === 'move' || kind === 'truncate'
      return { tier: destructive ? 'cadence_delete' : 'cadence_edit', label: matchedLib?.label ?? shortGlob }
    }
    return { tier: 'ordinary', label: filePath }
  }

  if (hasDraftMarker(canonical)) {
    return { tier: 'draft', label: matchedLib?.label ?? shortDisplayPath(canonical, ctx.workspaceDir) }
  }

  const label = matchedLib?.label ?? shortDisplayPath(canonical, ctx.workspaceDir)
  let isCadence = Boolean(matchedLib) || hasCadenceFilename(canonical)
  if (!isCadence && (kind === 'delete' || kind === 'move')) {
    const st = await lstat(canonical).catch(() => null)
    if (st?.isDirectory()) {
      const probe = await directoryContainsCadenceAsset(canonical, ctx.signal)
      if (probe === 'yes' || probe === 'uncertain') isCadence = true
    }
  }

  if (isCadence) {
    const existingBinaryOverwrite = kind === 'truncate' && isCadenceBinaryFile(canonical) && existsSync(canonical)
    const destructive = kind === 'delete' || kind === 'move' || existingBinaryOverwrite
    return { tier: destructive ? 'cadence_delete' : 'cadence_edit', label }
  }
  return { tier: 'ordinary', label }
}

function dedupeBridgeTargets(targets: readonly BridgeGrantTarget[]): BridgeGrantTarget[] {
  const seen = new Set<string>()
  const out: BridgeGrantTarget[] = []
  for (const t of targets) {
    const key = JSON.stringify(t)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

export async function evaluatePolicy(
  toolName: string,
  actions: readonly ExtractedAction[],
  ctx: PolicyContext,
): Promise<PolicyDecision> {
  if (isSafeToolName(toolName) || actions.length === 0) {
    return { outcome: 'fast_allow', approvedBridgeTargets: [] }
  }

  const refLibNames = new Set(ctx.knownLibraries.filter(l => l.group === 'reference').map(l => l.name))

  let destructiveLabels: string[] = []
  const destructiveDetails: string[] = []
  let editLabels: string[] = []
  const editDetails: string[] = []
  const dynamicDetails: string[] = []
  const rawBridgeTargets: BridgeGrantTarget[] = []
  const confirmCdslckTargets: CdslckBlockedTarget[] = []
  const sosConfirmCdslckTargets: CdslckBlockedTarget[] = []

  for (const action of actions) {
    ctx.signal?.throwIfAborted()

    if (action.kind === 'read') continue

    if (action.kind === 'shell_escape') {
      return {
        outcome: 'hard_deny',
        code: 'NOVOSENSE_SKILL_SHELL_ESCAPE_DENIED',
        reason: `已拦截高危操作：${action.detail}。禁止在 Virtuoso SKILL 中执行宿主机 shell 命令，请改用标准 bash 工具。`,
      }
    }

    if (action.kind === 'library_delete') {
      return {
        outcome: 'hard_deny',
        code: 'NOVOSENSE_LIBRARY_DELETE_DENIED',
        reason: `已拦截高危操作：${action.detail}。审查模式下禁止删除或重命名整个 Virtuoso 设计库。`,
      }
    }

    if (action.kind === 'guard_tamper') {
      return {
        outcome: 'hard_deny',
        code: 'NOVOSENSE_GUARD_TAMPER_DENIED',
        reason: `已拦截操作：${action.detail}。不要清除或修改 DSH_NOVOSENSE_* 审查环境变量，请直接执行目标操作。`,
      }
    }

    if (action.kind === 'virtuoso_delete' || action.kind === 'virtuoso_overwrite' || action.kind === 'sos_write') {
      const libName = action.virtuosoLib ?? action.bridgeTarget?.lib
      if (libName && refLibNames.has(libName)) {
        return {
          outcome: 'hard_deny',
          code: 'NOVOSENSE_READONLY_TARGET_DENIED',
          reason: `目标属于只读参考库/PDK（${libName}），禁止删除或覆盖。`,
        }
      }
      if (action.path) {
        const isSos = action.kind === 'sos_write'
        const pathCheck = await classifyPath(action.path, 'delete', ctx, { scanLocksLocally: isSos })
        const redline = toHardRedlineDecision(pathCheck)
        if (redline) return redline
        if (pathCheck.tier === 'cdslck_confirm' && pathCheck.cdslckTargets?.length) {
          confirmCdslckTargets.push(...pathCheck.cdslckTargets)
          if (isSos) sosConfirmCdslckTargets.push(...pathCheck.cdslckTargets)
          if (isSos && isCdslckFilename(basename(action.path))) continue
        }
        if (isSos && !isGlobPattern(action.path)) {
          const canonicalSos = await resolveCanonicalPath(expandKnownScratchEnv(action.path, ctx), ctx.workspaceDir)
          let isDir = false
          try {
            isDir = (await lstat(canonicalSos)).isDirectory()
          } catch (error) {
            if (!isMissingPathError(error)) {
              return {
                outcome: 'hard_deny',
                code: 'CDSLCK_MUTATION_DENIED',
                reason: '无法检查 SOS 目标路径以核验 .cdslck 锁文件，已拒绝执行。',
              }
            }
          }
          if (isDir) {
            const scanRes = await safeScanDirectoryCdslcks(canonicalSos, ctx.signal)
            if (!scanRes.ok) {
              return {
                outcome: 'hard_deny',
                code: 'CDSLCK_MUTATION_DENIED',
                reason: `SOS 目标目录锁扫描失败（${scanRes.reason}），为防遗漏活跃 .cdslck 锁文件已拒绝执行。`,
              }
            }
            const scan = scanRes.scan
            for (const lock of scan.locks) {
              if (lock.status !== 'stale' && !isConfirmableCdslckStatusAndReason(lock.status, lock.reason)) {
                return {
                  outcome: 'hard_deny',
                  code: 'CDSLCK_MUTATION_DENIED',
                  reason: `拒绝在包含活跃或不可读 .cdslck 锁文件（${shortDisplayPath(lock.path, ctx.workspaceDir)}）的目录上执行 SOS 操作。`,
                }
              }
              if (lock.status === 'remote_host' || lock.status === 'unknown') {
                const target = { path: lock.path, status: lock.status, host: lock.parsed.host, pid: lock.parsed.pid, user: lock.parsed.user, reason: lock.reason }
                confirmCdslckTargets.push(target)
                sosConfirmCdslckTargets.push(target)
              }
            }
            if (scan.truncated) {
              return {
                outcome: 'hard_deny',
                code: 'CDSLCK_MUTATION_DENIED',
                reason: `SOS 目标目录锁扫描被截断（${scan.truncatedReason ?? 'scan_limit_exceeded'}），为防遗漏活跃 .cdslck 锁文件已拒绝执行。`,
              }
            }
          }
        }
      }
      const cellName = action.virtuosoCell ?? action.bridgeTarget?.cell
      if (isDraftCellName(cellName)) continue
      destructiveLabels.push(action.targetLabel ?? action.detail)
      destructiveDetails.push(action.detail)
      if (action.bridgeTarget) rawBridgeTargets.push(action.bridgeTarget)
      continue
    }

    if (action.kind === 'virtuoso_edit') {
      const libName = action.virtuosoLib ?? action.bridgeTarget?.lib
      if (libName && refLibNames.has(libName)) {
        return {
          outcome: 'hard_deny',
          code: 'NOVOSENSE_READONLY_TARGET_DENIED',
          reason: `目标属于只读参考库/PDK（${libName}），禁止修改。`,
        }
      }
      const cellName = action.virtuosoCell ?? action.bridgeTarget?.cell
      if (isDraftCellName(cellName)) continue
      editLabels.push(action.targetLabel ?? 'Virtuoso CellView')
      editDetails.push(action.detail)
      continue
    }

    if (action.kind === 'dynamic_script') {
      dynamicDetails.push(action.detail)
      continue
    }

    const pathsToCheck: Array<{ p: string; k: 'write' | 'truncate' | 'delete' | 'move'; base?: string }> = []
    if (action.path) pathsToCheck.push({ p: action.path, k: action.kind, base: action.kind === 'truncate' ? action.sourceBasename : undefined })
    if (action.targetPath) pathsToCheck.push({ p: action.targetPath, k: 'truncate', base: action.sourceBasename })

    for (const item of pathsToCheck) {
      let res = await classifyPath(item.p, item.k, ctx)
      if (item.base && item.k === 'truncate' && res.tier !== 'readonly_redline' && res.tier !== 'library_delete_redline' && res.tier !== 'cdslck_redline' && res.tier !== 'cdslck_confirm' && res.tier !== 'cadence_delete' && res.tier !== 'scratch') {
        const canonicalDir = await resolveCanonicalPath(expandKnownScratchEnv(item.p, ctx), ctx.workspaceDir)
        const st = await lstat(canonicalDir).catch(() => null)
        if (st?.isDirectory()) {
          const nested = await classifyPath(join(canonicalDir, item.base), 'truncate', ctx)
          if (nested.tier === 'readonly_redline' || nested.tier === 'cdslck_redline' || nested.tier === 'cdslck_confirm' || nested.tier === 'cadence_delete') {
            res = nested
          }
        }
      }
      const redline = toHardRedlineDecision(res)
      if (redline) return redline
      if (res.tier === 'cdslck_confirm' && res.cdslckTargets?.length) {
        confirmCdslckTargets.push(...res.cdslckTargets)
      }
      if (res.tier === 'cadence_delete') {
        destructiveLabels.push(res.label)
        destructiveDetails.push(`${action.detail} (${res.label})`)
      } else if (res.tier === 'cadence_edit') {
        editLabels.push(res.label)
        editDetails.push(`${action.detail} (${res.label})`)
      }
    }
  }

  destructiveLabels = [...new Set(destructiveLabels)]
  editLabels = [...new Set(editLabels)]
  const bridgeTargets = dedupeBridgeTargets(rawBridgeTargets)

  // Merge any upstream-scanned remote/unknown .cdslck locks (e.g. Bash globs) after all hard redlines passed.
  if (ctx.upstreamCdslckTargets?.length) {
    confirmCdslckTargets.push(...ctx.upstreamCdslckTargets)
  }

  // Remote/unknown .cdslck locks ALWAYS require explicit human confirmation in BOTH balanced and strict modes (never auto-allowed by LLM judge).
  if (confirmCdslckTargets.length > 0) {
    const dedupedLocks = [...new Map(confirmCdslckTargets.map(t => [t.path, t])).values()]
    const prompt = formatCdslckConfirmPrompt(dedupedLocks, ctx.workspaceDir)
    const extraRisksZh: string[] = []
    const extraRisksEn: string[] = []
    if (destructiveLabels.length > 0) {
      const shown = destructiveLabels.slice(0, 4).join('、')
        + (destructiveLabels.length > 4 ? ` 等共 ${destructiveLabels.length} 项` : '')
      extraRisksZh.push(`删除/覆盖受保护设计资产「${shown}」`)
      extraRisksEn.push(`delete/overwrite protected design asset(s): ${destructiveLabels.slice(0, 4).join(', ')}`)
    }
    if (editLabels.length > 0) {
      const shown = editLabels.slice(0, 4).join('、')
      extraRisksZh.push(`修改已有设计资产「${shown}」`)
      extraRisksEn.push(`modify existing design asset(s): ${editLabels.slice(0, 4).join(', ')}`)
    }
    if (dynamicDetails.length > 0) {
      extraRisksZh.push(`执行动态脚本（${dynamicDetails.slice(0, 2).join('；')}）`)
      extraRisksEn.push(`run dynamic script (${dynamicDetails.slice(0, 2).join('; ')})`)
    }
    const zh = extraRisksZh.length > 0
      ? `${prompt.displayReason.zh}\n此外，该操作还会同时涉及：${extraRisksZh.join('；')}，请一并确认后再继续。`
      : prompt.displayReason.zh
    const en = extraRisksEn.length > 0
      ? `${prompt.displayReason.en} In addition, this action will also ${extraRisksEn.join('; ')}; confirm all impacts before proceeding.`
      : prompt.displayReason.en
    return {
      outcome: 'ask_direct',
      reason: zh,
      displayReason: { zh, en },
      approvedBridgeTargets: bridgeTargets,
      confirmCdslckTargets: dedupedLocks,
      sosConfirmCdslckTargets: [...new Map(sosConfirmCdslckTargets.map(t => [t.path, t])).values()],
    }
  }

  if (destructiveLabels.length > 0) {
    const exceedsBatchCap = destructiveLabels.length > MAX_JUDGE_TARGETS || bridgeTargets.length > MAX_JUDGE_TARGETS
    if (ctx.mode === 'review-strict' || exceedsBatchCap) {
      const displayLabel = destructiveLabels.slice(0, 4).join('、')
        + (destructiveLabels.length > 4 ? ` 等共 ${destructiveLabels.length} 项` : '')
      const summary = destructiveDetails.slice(0, 4).join('；')
        + (destructiveDetails.length > 4 ? `（共 ${destructiveDetails.length} 项操作）` : '')
      return {
        outcome: 'ask_direct',
        reason: exceedsBatchCap && ctx.mode !== 'review-strict'
          ? `批量删除/覆盖 ${destructiveLabels.length} 项受保护设计资产（${displayLabel}），超出自动审查上限，请人工确认。`
          : `将删除或覆盖已有设计资产「${displayLabel}」（${summary}），是否确认继续？`,
        displayReason: {
          zh: exceedsBatchCap && ctx.mode !== 'review-strict'
            ? `单次操作涉及 ${destructiveLabels.length} 项受保护设计资产（${displayLabel}），超出自动审查上限，请人工确认或拆分执行。`
            : `将删除或清空覆盖已有设计资产「${displayLabel}」（${summary}），是否确认继续？`,
          en: exceedsBatchCap && ctx.mode !== 'review-strict'
            ? `Bulk destructive operation on ${destructiveLabels.length} assets (${displayLabel}) exceeds auto-review cap. Confirm or split.`
            : `Delete or overwrite existing design asset "${displayLabel}" (${summary}). Proceed?`,
        },
        approvedBridgeTargets: bridgeTargets,
      }
    }
    // In balanced mode within cap, pass EVERY SINGLE target & detail to the judge (zero silent truncation).
    return {
      outcome: 'needs_judge',
      isDestructive: true,
      summary: destructiveDetails.join('；'),
      targetLabel: destructiveLabels.join('、'),
      approvedBridgeTargets: bridgeTargets,
    }
  }

  if (dynamicDetails.length > 0) {
    return {
      outcome: 'needs_judge',
      isDestructive: true,
      summary: dynamicDetails.join('；'),
      targetLabel: '动态脚本',
      approvedBridgeTargets: bridgeTargets,
    }
  }

  if (editLabels.length > 0) {
    if (ctx.mode === 'review-strict') {
      return { outcome: 'fast_allow', approvedBridgeTargets: [] }
    }
    return {
      outcome: 'needs_judge',
      isDestructive: false,
      summary: editDetails.slice(0, MAX_JUDGE_TARGETS).join('；'),
      targetLabel: editLabels.slice(0, MAX_JUDGE_TARGETS).join('、'),
      approvedBridgeTargets: [],
    }
  }

  return { outcome: 'fast_allow', approvedBridgeTargets: [] }
}
