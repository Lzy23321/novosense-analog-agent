import { createHash, randomBytes } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { access, lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  inspectCdslckFile,
  isCdslckFilename,
  type CdslckInspectOptions,
  type CdslckStatus,
} from './cdslck.ts'
import { spawnManaged } from './process.ts'
import {
  findCdsLibNear, listRegisteredVirtuosoInstances, selectVirtuosoInstance, type VirtuosoInstanceRecord,
} from './virtuoso-registry.ts'

export interface CellView {
  lib: string
  cell: string
  view: string
}

export interface CellViewPreflightInput extends CellView {
  cdsLibPath: string
  draftLib?: string
  draftCell?: string
  instanceId?: string
}

const lockStatuses = ['alive', 'stale', 'remote_host', 'unknown'] as const

export interface CellViewLockInfo {
  path: string
  status: CdslckStatus
  host?: string
  pid?: number
  user?: string
  time?: string
  process_creation_time_utc?: number
  reason?: string
}

const guiStates = ['closed', 'open_readonly', 'open_edit', 'open_unsaved', 'unknown_busy'] as const
export type GuiState = typeof guiStates[number]

export interface PreflightDeps {
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  allowedManagedIds?: ReadonlySet<string>
  probeGui?: (instance: VirtuosoInstanceRecord, target: CellView, signal: AbortSignal) => Promise<GuiState | 'ciw_busy'>
  cdslckOptions?: CdslckInspectOptions
}

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

function checkName(name: string): string {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.$+-]{0,254}$/.test(name) || name.includes('..')) {
    throw new Error('Invalid Virtuoso library, cell or view name')
  }
  return name
}

function originalOf(input: CellViewPreflightInput): CellView {
  if (input.draftLib !== undefined) checkName(input.draftLib)
  if (input.draftCell !== undefined) checkName(input.draftCell)
  return { lib: checkName(input.lib), cell: checkName(input.cell), view: checkName(input.view) }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function tokens(line: string): string[] {
  const words: string[] = []
  const token = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|[^\s"'#]+/y
  let offset = 0
  while (offset < line.length) {
    if (/\s/.test(line[offset])) {
      offset++
      continue
    }
    if (line[offset] === '#' || line.startsWith('--', offset)) break
    token.lastIndex = offset
    const match = token.exec(line)
    if (!match) throw new Error('Unclosed quote in cds.lib')
    words.push((match[1] ?? match[2] ?? match[0]).replace(/\\(['"\\])/g, '$1'))
    offset = token.lastIndex
  }
  return words
}

function expandPath(file: string, path: string, env: NodeJS.ProcessEnv): string | undefined {
  let missing = false
  const expanded = path.replace(/\$\{([a-zA-Z_]\w*)\}|\$([a-zA-Z_]\w*)/g, (_, braced, plain) => {
    const name = braced ?? plain
    if (Object.hasOwn(env, name) && env[name] && !/^(?:DSH_|.*(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD|GATEWAY_KEY))/i.test(name)) {
      return env[name]
    }
    missing = true
    return ''
  })
  return missing ? undefined : resolve(dirname(file), expanded)
}

export async function resolveLibraryDirFromCdsLib(
  cdsLibPath: string, lib: string, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal,
): Promise<string> {
  checkName(lib)
  const visited = new Set<string>()
  let directory: string | undefined
  async function visit(path: string, depth: number, soft = false): Promise<void> {
    signal?.throwIfAborted()
    let file: string
    try {
      file = await realpath(path)
    } catch (error) {
      if (soft && hasCode(error, 'ENOENT')) return
      throw error
    }
    if (visited.has(file)) return
    if (depth > 16 || visited.size >= 512) throw new Error('cds.lib include limit exceeded')
    visited.add(file)
    await using handle = await open(file, readFlags)
    const info = await handle.stat()
    if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error('Invalid or oversized cds.lib')
    const contents = await handle.readFile({ encoding: 'utf8', signal })
    for (const line of contents.split(/\r?\n/)) {
      const [directive, name, value, extra] = tokens(line)
      const kind = directive?.toUpperCase()
      if (kind === 'INCLUDE' || kind === 'SOFTINCLUDE') {
        if (!name || value !== undefined) throw new Error(`Invalid ${kind} in cds.lib`)
        const include = expandPath(file, name, env)
        if (include) await visit(include, depth + 1, kind === 'SOFTINCLUDE')
        else if (kind === 'INCLUDE') throw new Error('Unresolved INCLUDE variable in cds.lib')
      } else if (name === lib && (kind === 'DEFINE' || kind === 'SOFTDEFINE')) {
        if (!value || extra !== undefined) throw new Error(`Invalid DEFINE for ${lib}`)
        directory = expandPath(file, value, env)
      } else if (name === lib && kind === 'UNDEFINE') {
        directory = undefined
      }
    }
  }
  await visit(cdsLibPath, 0)
  if (!directory) throw new Error(`Cannot resolve library ${lib} in cds.lib`)
  return directory
}

async function readLock(file: string, displayPath: string, options: CdslckInspectOptions): Promise<CellViewLockInfo> {
  const inspected = await inspectCdslckFile(file, options)
  const { parsed } = inspected
  return {
    path: displayPath,
    status: inspected.status,
    ...(parsed.host !== undefined ? { host: parsed.host } : {}),
    ...(parsed.user !== undefined ? { user: parsed.user } : {}),
    ...(parsed.pid !== undefined ? { pid: parsed.pid } : {}),
    ...(parsed.timeEditLocked !== undefined ? { time: parsed.timeEditLocked } : {}),
    ...(parsed.processCreationTimeUtc !== undefined ? { process_creation_time_utc: parsed.processCreationTimeUtc } : {}),
    ...(inspected.reason ? { reason: inspected.reason } : {}),
  }
}

async function checkDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new Error(`Not a real directory (symlinks forbidden): ${path}`)
}

function normalizeScanOptions(signalOrOptions?: AbortSignal | CdslckInspectOptions): CdslckInspectOptions {
  if (!signalOrOptions) return {}
  if (signalOrOptions instanceof AbortSignal) return { signal: signalOrOptions }
  return signalOrOptions
}

export async function scanCellViewLocks(
  viewDir: string,
  signalOrOptions?: AbortSignal | CdslckInspectOptions,
): Promise<CellViewLockInfo[]> {
  const inspectOptions = normalizeScanOptions(signalOrOptions)
  const signal = inspectOptions.signal
  const locks: CellViewLockInfo[] = []
  async function scan(path: string, displayPath: string, recursive: boolean) {
    await using directory = await open(path, readFlags | constants.O_DIRECTORY)
    const base = `/proc/self/fd/${directory.fd}`
    for (const entry of await readdir(base, { withFileTypes: true })) {
      signal?.throwIfAborted()
      const child = join(base, entry.name)
      if (entry.isFile() && isCdslckFilename(entry.name, { includeLck: true })) {
        locks.push(await readLock(child, join(displayPath, entry.name), inspectOptions))
      } else if (recursive && entry.isDirectory()) {
        await scan(child, join(displayPath, entry.name), true)
      }
    }
  }
  await checkDirectory(dirname(viewDir))
  await scan(dirname(viewDir), dirname(viewDir), false)
  await scan(viewDir, viewDir, true)
  return locks
}

const probeScript = `
import sys, time
from virtuoso_bridge import VirtuosoClient
host, port, pid, skill = sys.argv[1:]
client = VirtuosoClient.local(host=host, port=int(port), timeout=2)
caps = client._ensure_daemon_capabilities(time.monotonic() + 2)
if caps.get('virtuoso_pid') != int(pid):
    raise RuntimeError('Bridge PID mismatch')
result = client.execute_skill(skill, timeout=2, retry_connect=False)
print(result.output.strip().strip('"') if result.ok else 'unknown_busy')
`

async function probeBridge(instance: VirtuosoInstanceRecord, target: CellView, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<GuiState> {
  const { lib, cell, view } = target
  const skill = `let((state) state="closed"
    foreach(cv dbGetOpenCellViews()
      when(cv~>libName=="${lib}" && cv~>cellName=="${cell}" && cv~>viewName=="${view}"
        cond((cv~>modifiedButNotSaved state="open_unsaved")
             ((state!="open_unsaved" && (cv~>mode=="a" || cv~>mode=="w")) state="open_edit")
             ((state=="closed") state="open_readonly")))) state)`
  const child: NodeJS.ProcessEnv = { ...env, RB_IDENTITY_PATH: instance.identity_path, RB_VIRTUOSO_PID: String(instance.pid) }
  delete child.LD_LIBRARY_PATH
  delete child.LD_PRELOAD
  const python = env.NOVOSENSE_BASE_DIR ? join(env.NOVOSENSE_BASE_DIR, 'runtime/python/bin/python3') : 'python3.11'
  const result = await spawnManaged(python, ['-P', '-c', probeScript, instance.host, String(instance.port), String(instance.pid), skill], {
    cwd: process.cwd(), env: child, signal, maxWallTimeoutMs: 5000, graceMs: 300, pollIntervalMs: 100,
  }).promise
  if (result.stopReason || result.exitCode !== 0) return 'unknown_busy'
  return guiStates.find(state => state === result.stdoutTail.trim()) ?? 'unknown_busy'
}

async function probeExplicitInstance(
  instance: VirtuosoInstanceRecord,
  target: CellView,
  deps: PreflightDeps,
): Promise<GuiState> {
  const { env = process.env, signal, probeGui } = deps
  signal?.throwIfAborted()
  let state: GuiState | 'ciw_busy'
  try {
    if (probeGui) {
      const deadline = AbortSignal.timeout(5000)
      const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
      state = await Promise.race([
        probeGui(instance, target, stop),
        new Promise<'ciw_busy'>(resolveBusy => stop.addEventListener('abort', () => resolveBusy('ciw_busy'), { once: true })),
      ])
    } else {
      state = await probeBridge(instance, target, env, signal)
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    state = 'unknown_busy'
  }
  signal?.throwIfAborted()
  if (state === 'ciw_busy' || !guiStates.includes(state)) return 'unknown_busy'
  return state
}

export async function queryGuiCellViewState(input: CellViewPreflightInput, deps: PreflightDeps = {}): Promise<GuiState> {
  const target = originalOf(input)
  const { env = process.env, signal } = deps
  signal?.throwIfAborted()

  const registered = listRegisteredVirtuosoInstances({ env, pruneStale: false })

  // Helper: detect if any desktop GUI (optionally excluding one instance) could edit the same cds.lib/workspace.
  const hasOtherPotentialSameProjectGui = (excludeId?: string): boolean => {
    const others = registered.filter(record => record.kind === 'gui' && record.instance_id !== excludeId)
    if (!others.length) return false
    const byCds = selectVirtuosoInstance(others, { cdsLibPath: input.cdsLibPath })
    if (byCds.matchReason === 'cds_lib_path') return true
    const unlabeled = others.filter(record => !record.cds_lib_path)
    if (unlabeled.length) {
      const byWs = selectVirtuosoInstance(unlabeled, { workspaceDir: dirname(input.cdsLibPath) })
      if (byWs.matchReason === 'cwd' || byWs.matchReason === 'workspace') return true
    }
    return false
  }

  // Only probe a GUI via SKILL when an explicit instanceId target was requested.
  if (input.instanceId !== undefined) {
    const selection = selectVirtuosoInstance(registered, { instanceId: input.instanceId })
    if (selection.status !== 'matched' || !selection.instance) {
      return 'unknown_busy'
    }
    const inst = selection.instance
    // Enforce session lease ownership before executing SKILL on any managed_xvfb worker.
    if (inst.kind === 'managed_xvfb' && deps.allowedManagedIds !== undefined && !deps.allowedManagedIds.has(inst.instance_id)) {
      return 'unknown_busy'
    }
    // Verify the explicit instance matches the requested cds.lib (do not trust an unrelated project's 'closed').
    if (!inst.cds_lib_path || selectVirtuosoInstance([inst], { cdsLibPath: input.cdsLibPath }).matchReason !== 'cds_lib_path') {
      return 'unknown_busy'
    }
    const probed = await probeExplicitInstance(inst, target, deps)
    if (probed !== 'closed') return probed
    // Even if the explicit instance says closed, stay conservative if another desktop GUI on the same project exists.
    if (hasOtherPotentialSameProjectGui(inst.instance_id)) {
      return 'unknown_busy'
    }
    return 'closed'
  }

  // Default path: read-only registry metadata only — NEVER proactively execute SKILL on unsolicited user desktop GUIs.
  const desktopGuis = registered.filter(record => record.kind === 'gui')
  if (!desktopGuis.length) return 'closed'

  const byCdsLib = selectVirtuosoInstance(desktopGuis, { cdsLibPath: input.cdsLibPath })
  if (byCdsLib.matchReason === 'cds_lib_path') {
    return 'unknown_busy'
  }

  // Conservatively treat desktop GUIs with missing cds_lib_path in the same workspace as unverified rather than closed.
  const unlabeledGuis = desktopGuis.filter(record => !record.cds_lib_path)
  if (unlabeledGuis.length) {
    const byWorkspace = selectVirtuosoInstance(unlabeledGuis, { workspaceDir: dirname(input.cdsLibPath) })
    if (byWorkspace.matchReason === 'cwd' || byWorkspace.matchReason === 'workspace') {
      return 'unknown_busy'
    }
  }

  return 'closed'
}

async function oaHash(viewDir: string, signal?: AbortSignal): Promise<string | undefined> {
  await using directory = await open(viewDir, readFlags | constants.O_DIRECTORY)
  const base = `/proc/self/fd/${directory.fd}`
  const files = (await readdir(base, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.oa') && !isCdslckFilename(entry.name, { includeLck: true }))
    .map(entry => entry.name).sort()
  if (!files.length) return undefined
  const view = basename(viewDir)
  const primary = view === 'schematic' ? 'sch.oa' : `${view}.oa`
  const selected = ['schematic', 'symbol', 'layout'].includes(view) && files.includes(primary) ? [primary] : files
  const hash = createHash('sha256')
  for (const name of selected) {
    await using handle = await open(join(base, name), readFlags)
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('Expected a regular OA file')
    if (selected.length > 1) hash.update(`${name}\0${info.size}\0`)
    for await (const chunk of handle.createReadStream({ signal })) hash.update(chunk)
    const current = await lstat(join(base, name))
    if (current.dev !== info.dev || current.ino !== info.ino || current.ctimeMs !== info.ctimeMs) return undefined
  }
  return hash.digest('hex')
}

export async function verifyOriginalUnchanged(sourceViewDir: string, expectedSha256: string, signal?: AbortSignal): Promise<boolean> {
  try {
    return /^[0-9a-f]{64}$/.test(expectedSha256) && await oaHash(sourceViewDir, signal) === expectedSha256
  } catch (error) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR') || hasCode(error, 'ELOOP')) return false
    throw error
  }
}

async function copyRegularFile(source: string, destination: string, signal?: AbortSignal): Promise<void> {
  await using handle = await open(source, readFlags)
  if (!(await handle.stat()).isFile()) throw new Error('Expected a regular CellView file')
  await pipeline(handle.createReadStream(), createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal })
}

async function copyView(source: string, destination: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  await using directory = await open(source, readFlags | constants.O_DIRECTORY)
  const base = `/proc/self/fd/${directory.fd}`
  await mkdir(destination, { mode: 0o700 })
  for (const entry of await readdir(base, { withFileTypes: true })) {
    signal?.throwIfAborted()
    if (isCdslckFilename(entry.name, { includeLck: true }) || entry.isSymbolicLink()) continue
    const from = join(base, entry.name)
    const to = join(destination, entry.name)
    if (entry.isDirectory()) await copyView(from, to, signal)
    else if (entry.isFile()) await copyRegularFile(from, to, signal)
  }
}

async function resolveSource(input: CellViewPreflightInput, deps: PreflightDeps) {
  const original = originalOf(input)
  const libDir = await resolveLibraryDirFromCdsLib(input.cdsLibPath, original.lib, deps.env, deps.signal)
  const cellDir = join(libDir, original.cell)
  const viewDir = join(cellDir, original.view)
  await checkDirectory(cellDir)
  await checkDirectory(viewDir)
  return { original, libDir, cellDir, viewDir }
}

export async function forkSideBySideCellView(input: CellViewPreflightInput, reasons: readonly string[], deps: PreflightDeps = {}) {
  return forkResolved(input, reasons, await resolveSource(input, deps), deps)
}

async function forkResolved(
  input: CellViewPreflightInput, reasons: readonly string[], resolved: Awaited<ReturnType<typeof resolveSource>>, deps: PreflightDeps,
) {
  const { original, libDir, cellDir, viewDir: source } = resolved
  const { signal, env } = deps
  const { lib, cell, view } = original
  const draftLib = input.draftLib ?? lib
  const draftLibDir = draftLib === lib ? libDir : await resolveLibraryDirFromCdsLib(input.cdsLibPath, draftLib, env, signal)
  await checkDirectory(draftLibDir)
  const canonicalCell = await realpath(cellDir)
  const canonicalLib = await realpath(draftLibDir)
  if (canonicalLib === canonicalCell || canonicalLib.startsWith(`${canonicalCell}/`) || /^\/(eda|opt\/virtuoso-bridge-lite)(\/|$)/.test(canonicalLib)) {
    throw new Error('Unsafe draft library directory')
  }
  await using library = await open(canonicalLib, readFlags | constants.O_DIRECTORY)
  const parent = `/proc/self/fd/${library.fd}`
  if (await realpath(parent) !== canonicalLib) throw new Error('Draft library changed during preflight')
  await access(parent, constants.W_OK | constants.X_OK)
  for (let attempt = 0; attempt < 5; attempt++) {
    signal?.throwIfAborted()
    const name = checkName(input.draftCell ?? `${cell}__ai_draft_${randomBytes(3).toString('hex')}`)
    const draft = { lib: draftLib, cell: name, view }
    const path = join(parent, name)
    try {
      await mkdir(path, { mode: 0o700 })
    } catch (error) {
      if (!input.draftCell && hasCode(error, 'EEXIST')) continue
      throw error
    }
    await using directory = await open(path, readFlags | constants.O_DIRECTORY)
    const pinned = `/proc/self/fd/${directory.fd}`
    const owned = await directory.stat()
    async function stillOwned() {
      const current = await lstat(path)
      return current.dev === owned.dev && current.ino === owned.ino
    }
    try {
      const destination = join(pinned, view)
      await copyView(source, destination, signal)
      const metadata = join(cellDir, 'data.dm')
      const info = await lstat(metadata).catch(error => {
        if (hasCode(error, 'ENOENT')) return undefined
        throw error
      })
      if (info?.isFile()) await copyRegularFile(metadata, join(pinned, 'data.dm'), signal)
      const sourceOaSha256 = await oaHash(destination, signal)
      if (!sourceOaSha256 || !await verifyOriginalUnchanged(source, sourceOaSha256, signal)) {
        throw new Error('OA file missing or changed during draft copy; retry preflight')
      }
      const record = { original, draft, source_oa_sha256: sourceOaSha256, created_at: new Date().toISOString(), reasons }
      await writeFile(join(pinned, '.novosense-draft.json'), JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600, signal })
      if (!await stillOwned()) throw new Error('Draft cell replaced during preflight')
      return { target: draft, draft_dir: join(canonicalLib, name), source_oa_sha256: sourceOaSha256 }
    } catch (error) {
      if (await stillOwned()) await rm(path, { recursive: true, force: true })
      throw error
    }
  }
  throw new Error('Unable to allocate a unique draft cell after five attempts')
}

export interface CellViewPreflightResult {
  conflict: boolean
  action: 'direct' | 'draft_fork'
  conflict_reasons: string[]
  original: CellView
  target: CellView
  draft_dir?: string
  source_oa_sha256?: string
  lock_files: readonly CellViewLockInfo[]
  gui_state: GuiState
  engineer_notice?: string
}

function summarizeLockReasons(locks: readonly CellViewLockInfo[]): string[] {
  if (!locks.length) return []
  const reasons: string[] = []
  if (locks.some(lock => lock.status === 'alive')) reasons.push('检测到活动 Cadence 锁文件')
  if (locks.some(lock => lock.status === 'remote_host')) reasons.push('检测到远程主机 Cadence 锁文件')
  if (locks.some(lock => lock.status === 'unknown')) reasons.push('检测到无法确认状态的 Cadence 锁文件')
  if (locks.some(lock => lock.status === 'stale')) reasons.push('检测到遗留 Cadence 锁文件')
  return reasons
}

function summarizeGuiReason(gui: GuiState, explicitInstance: boolean): string {
  switch (gui) {
    case 'closed': return ''
    case 'open_readonly': return '工程师已只读打开'
    case 'open_edit': return '工程师正在编辑'
    case 'open_unsaved': return '工程师有未保存的修改'
    case 'unknown_busy':
      return explicitInstance
        ? 'GUI 繁忙或无法确认编辑状态'
        : '检测到同工程桌面 Virtuoso GUI（默认不主动探测），无法确认编辑状态'
  }
}

export async function preflightCellViewMutation(input: CellViewPreflightInput, deps: PreflightDeps = {}): Promise<CellViewPreflightResult> {
  const timeout = AbortSignal.timeout(60_000)
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout
  const bounded = { ...deps, signal }
  const resolved = await resolveSource(input, bounded)
  const { original, viewDir } = resolved
  const gui = await queryGuiCellViewState(input, bounded)
  const locks = await scanCellViewLocks(viewDir, { ...deps.cdslckOptions, signal })
  signal.throwIfAborted()
  const reasons = [
    ...summarizeLockReasons(locks),
    summarizeGuiReason(gui, input.instanceId !== undefined),
  ].filter(Boolean)
  const common = { original, conflict_reasons: reasons, lock_files: locks, gui_state: gui }
  if (!reasons.length) return { ...common, conflict: false, action: 'direct', target: original }
  const fork = await forkResolved(input, reasons, resolved, bounded)
  const { lib, cell, view } = fork.target
  return {
    ...common, ...fork, conflict: true, action: 'draft_fork',
    engineer_notice: `${reasons.join('，')}。已从磁盘保存版本创建草稿 ${lib}/${cell}/${view}，未改动原图。请在草稿验证完成后确认是否合并回原图。`,
  }
}

const cellViewFields = {
  lib: { type: 'string', required: true, description: '设计库名。' },
  cell: { type: 'string', required: true, description: '单元名。' },
  view: { type: 'string', required: true, description: '视图名。' },
} as const
const cellViewSchema = { type: 'object', required: true, additionalProperties: false, properties: cellViewFields } as const

export function createVirtuosoPreflightTool(options: {
  getWorkspaceDir: (sessionId: string, session?: { id: string }) => string | undefined
  getSessionInstanceIds?: (sessionId: string) => readonly string[]
}): ToolDefinition {
  return defineTool({
    name: 'virtuoso_preflight_cellview',
    description: '修改已有 CellView 前检查磁盘锁与只读注册表元数据（默认不主动向用户桌面 GUI 注入 SKILL；仅显式传入 instance_id 时探测指定实例）。只编辑和验证返回的 target。若为 draft_fork，向工程师转达 engineer_notice，确认后再合并。',
    timeoutMs: 60_000,
    isConcurrencySafe: () => false,
    parameters: {
      ...cellViewFields,
      cds_lib_path: { type: 'string', description: 'cds.lib 路径，默认使用离会话工作区最近的 cds.lib。' },
      draft_lib: { type: 'string', description: '发生冲突时存放草稿的可写库，默认使用原库。' },
      draft_cell: { type: 'string', description: '草稿的新 Cell 名，须未被占用，默认 <cell>__ai_draft_<shortId>。' },
      instance_id: { type: 'string', description: '可选：仅当用户明确要求检查某个已打开的 Virtuoso 实例时传入；未传入时默认不主动探测桌面 GUI。' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          conflict: { type: 'boolean', required: true }, action: { type: 'string', required: true, enum: ['direct', 'draft_fork'] },
          original: cellViewSchema, target: cellViewSchema,
          conflict_reasons: { type: 'array', required: true, items: { type: 'string' } },
          gui_state: { type: 'string', required: true, enum: guiStates },
          lock_files: {
            type: 'array', required: true, items: {
              type: 'object', additionalProperties: false, properties: {
                path: { type: 'string', required: true },
                status: { type: 'string', required: true, enum: lockStatuses },
                host: { type: 'string' },
                user: { type: 'string' },
                pid: { type: 'integer' },
                time: { type: 'string' },
                process_creation_time_utc: { type: 'integer' },
                reason: { type: 'string' },
              },
            },
          },
          draft_dir: { type: 'string' }, source_oa_sha256: { type: 'string' }, engineer_notice: { type: 'string' },
        },
      },
      render(_args, result) {
        return [{ type: 'text', text: JSON.stringify({ ...result, lock_files: result.lock_files.slice(0, 8) }) }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const session = exec.agent?.session
      const workspace = options.getWorkspaceDir(session?.id ?? 'default', session)
      const cdsLibPath = args.cds_lib_path ? resolve(workspace ?? process.cwd(), args.cds_lib_path) : workspace && findCdsLibNear(workspace)
      if (!cdsLibPath) throw new Error('未找到当前工程的 cds.lib，请显式提供 cds_lib_path。')
      const allowedManagedIds = options.getSessionInstanceIds
        ? new Set(options.getSessionInstanceIds(session?.id ?? 'default'))
        : undefined
      const result = await preflightCellViewMutation({
        lib: args.lib, cell: args.cell, view: args.view, cdsLibPath,
        draftLib: args.draft_lib, draftCell: args.draft_cell, instanceId: args.instance_id,
      }, { signal: exec.signal, allowedManagedIds })
      return { ...result, lock_files: [...result.lock_files] }
    },
  })
}
