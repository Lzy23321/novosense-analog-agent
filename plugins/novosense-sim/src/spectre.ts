import { createHash, randomBytes } from 'node:crypto'
import { constants, createReadStream, type Stats } from 'node:fs'
import { copyFile, lstat, mkdir, open, readdir, realpath, rename, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { definedFields } from './tool-output.ts'
import { resolveEdaProfile } from './eda-profile.ts'
import { allocateRunDir, buildEdaCommand, buildScrubbedEdaEnv, projectKey, withRunDirectory } from './paths.ts'
import { Semaphore, spawnManaged } from './process.ts'

export type SimMode = 'scratch' | 'experiment'
export type SolverMode = 'spectre' | 'aps' | 'ax' | 'cx' | 'mx'
export type RunStatus = 'running' | 'ok' | 'error' | 'failed' | 'stalled' | 'cancelled' | 'timed_out'
export type PointState = 'ok' | 'unverified' | 'non_converged' | 'measure_invalid' | 'spec_fail' | 'not_run'

export interface ExpectedPoint {
  point_id: string
  params?: Record<string, string | number>
  seed?: number
  spec_criteria?: string
}

interface Dependency {
  path: string
  section?: string
  sha256: string | null
  status: 'ok' | 'missing' | 'unreadable'
}

export interface RunRecord {
  schema_version: 1
  run_id: string
  mode: SimMode
  status: RunStatus
  execution?: 'local' | 'cluster'
  threads?: number
  spectre?: string
  timeout_sec?: number
  stall_timeout_sec?: number
  batch_id?: string
  job_id?: string
  queue?: string
  scheduler_state?: string
  verification_state?: 'unverified'
  queue_ms?: number
  solve_ms?: number
  termination_reason?: string
  host: string
  workspace: string
  experiment_name?: string
  retry_of?: string
  started_at: string
  ended_at?: string
  elapsed_ms?: number
  solver_mode: SolverMode
  output_format: string
  simulator_version: string
  extra_args: string[]
  eda_profile?: string
  eda_env_script?: string
  spectre_args: string[]
  dependencies: Dependency[]
  dependencies_truncated: boolean
  source_netlist?: string
  input_sha256: string
  exit_code: number | null
  paths: {
    heavy_dir: string
    record_dir: string
    input_scs: string
    raw_dir: string
    log_path: string
    run_json: string
  }
  expected_points: ExpectedPoint[]
  verification_note?: string
  point_states: Record<string, PointState>
  error_count: number
  pdk_warning_count: number
  truncated: boolean
  errors: string[]
  pdk_warnings: string[]
}

export interface SpectreRunInput {
  execution?: 'local' | 'cluster'
  threads?: number
  spectre?: string
  queue?: string
  account?: string
  wait?: boolean
  wait_timeout_sec?: number
  mode?: SimMode
  netlist_path?: string
  netlist_content?: string
  experiment_name?: string
  solver_mode?: SolverMode
  output_format?: string
  extra_args?: string[]
  eda_profile?: string
  stall_timeout_sec?: number
  timeout_sec?: number
  retry_of?: string
  expected_points?: ExpectedPoint[]
}

export interface SpectreRunResult {
  ok: boolean
  run_id: string
  mode: SimMode
  status: Exclude<RunStatus, 'running'>
  termination_reason?: string
  exit_code?: number
  elapsed_ms: number
  simulator_version: string
  eda_profile?: string
  heavy_dir: string
  record_dir: string
  raw_dir: string
  log_path: string
  run_json_path: string
  point_states: Record<string, PointState>
  verification_note?: string
  truncated: boolean
  error_count: number
  errors: string[]
  pdk_warning_count: number
  pdk_warnings: string[]
}

export interface LogScanResult {
  simulatorVersion: string
  errors: string[]
  pdkWarnings: string[]
  totalErrorCount: number
  totalPdkWarningCount: number
  nonConverged: boolean
}

const SOLVER_FLAGS: Record<SolverMode, readonly string[]> = {
  spectre: [],
  aps: ['+aps'],
  ax: ['+preset=ax'],
  cx: ['+preset=cx'],
  mx: ['+preset=mx'],
}

const ERROR_RE = /\b(ERROR|FATAL)\s*\([^)]+\)|\b(did not converge|No convergence achieved|prematurely terminated|Analysis .+ was terminated prematurely)\b/i
const CONVERGENCE_RE = /\b(did not converge|No convergence achieved|convergence failure|failed to converge)\b/i
const PDK_WARN_RE = /WARNING\s*\((?:CMI|SFE|SPECTRE)-\d+\).*(?:out of range|bin|clipp|clamp|exceed|lmin|lmax|wmin|wmax|min|max|bound|region)|(?:out of range|model bin|parameter .* clamped|parameter .* clipped|below minimum|above maximum)/i
const VERSION_RE = /\bVersion\s+([0-9][^\s,;]+)/

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  const payload = JSON.stringify(data, null, 2) + '\n'
  await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  await rename(tmpPath, filePath)
}

function validateExtraArgs(args: readonly string[]): void {
  const outputFlag = /^(=l(?:og)?|[+-]l(?:og)?|--log|[+-]r(?:aw)?|--raw|-o|[+-]outdir|--outdir|[+-](?:checkpoint|cp|savestate|ss|pbsr_checkpoint|pcp)|--checkpoint|[+-]ahdllibdir|-ahdlshipdbdir|-ahdllint_log|-checklimitfile|-cl|\+sensdata|[+-]?(?:python|py)|--python|-slave|-uwilib|-clearcache|-cc)(?:[=:]|$)/i
  for (const arg of args) {
    if (arg.includes('\0')) throw new Error('Spectre extra_args cannot contain NUL bytes')
    const match = outputFlag.exec(arg)
    if (match) throw new Error(`Spectre output flag ${match[1]} is blocked in extra_args`)
  }
}

function checkNetlistFile(info: Stats, path: string): void {
  if (!info.isFile()) throw new Error('netlist_path must be a regular file: ' + path)
  if (info.size > 512 * 1024 * 1024) throw new Error('netlist_path exceeds the 512 MiB limit: ' + path)
}

async function hasNonEmptyRawOutput(dir: string): Promise<boolean> {
  try {
    if (!(await lstat(dir)).isDirectory()) return false
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory() && await hasNonEmptyRawOutput(path)) return true
      if (entry.isFile()) {
        const info = await lstat(path)
        if (info.isFile() && info.size > 0) return true
      }
    }
    return false
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

export async function scanSpectreLog(logPath: string, maxItems = 20): Promise<LogScanResult> {
  const errors: string[] = []
  const errorSet = new Set<string>()
  const pdkWarnings: string[] = []
  const warnSet = new Set<string>()
  let simulatorVersion = 'unknown'
  let nonConverged = false
  let totalErrorCount = 0
  let totalPdkWarningCount = 0

  try {
    const info = await lstat(logPath)
    if (!info.isFile() || info.size === 0) {
      return { simulatorVersion, errors, pdkWarnings, nonConverged, totalErrorCount, totalPdkWarningCount }
    }
  } catch {
    return { simulatorVersion, errors, pdkWarnings, nonConverged, totalErrorCount, totalPdkWarningCount }
  }

  const rl = createInterface({ input: createReadStream(logPath, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const rawLine of rl) {
    const line = rawLine.trim()
    if (!line) continue
    if (simulatorVersion === 'unknown' && line.includes('Version')) {
      const m = VERSION_RE.exec(line)
      if (m?.[1]) simulatorVersion = m[1]
    }
    if (CONVERGENCE_RE.test(line)) nonConverged = true
    if (ERROR_RE.test(line)) {
      totalErrorCount++
      if (errors.length >= maxItems) continue
      const normalized = line.slice(0, 320)
      if (!errorSet.has(normalized)) {
        errorSet.add(normalized)
        errors.push(normalized)
      }
    } else if (PDK_WARN_RE.test(line)) {
      totalPdkWarningCount++
      if (pdkWarnings.length >= maxItems) continue
      const normalized = line.slice(0, 320)
      if (!warnSet.has(normalized)) {
        warnSet.add(normalized)
        pdkWarnings.push(normalized)
      }
    }
  }
  return { simulatorVersion, errors, pdkWarnings, nonConverged, totalErrorCount, totalPdkWarningCount }
}

interface TreeActivity {
  logSize: number
  logMtimeMs: number
  rawBytes: number
  rawMtimeMs: number
  rawDirMtimeMs: number
  rawEntries: number
}

const TRANSIENT_SCAN_CODES = new Set(['ENOENT', 'ENOTDIR', 'ESTALE', 'EACCES'])

export async function scanTreeActivity(logPath: string, rawDir: string): Promise<TreeActivity> {
  let logSize = 0
  let logMtimeMs = 0
  try {
    const st = await stat(logPath)
    logSize = st.size
    logMtimeMs = st.mtimeMs
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ESTALE') throw error
  }

  let rawBytes = 0
  let rawMtimeMs = 0
  let rawDirMtimeMs = 0
  let rawEntries = 0
  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      const dirStat = await lstat(dir)
      if (!dirStat.isDirectory()) return
      if (dir === rawDir) rawDirMtimeMs = dirStat.mtimeMs
      entries = await readdir(dir, { withFileTypes: true })
      rawEntries += entries.length
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!code || !TRANSIENT_SCAN_CODES.has(code)) throw error
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      try {
        const st = await lstat(full)
        if (st.mtimeMs > rawMtimeMs) rawMtimeMs = st.mtimeMs
        if (entry.isDirectory()) {
          await walk(full)
        } else {
          rawBytes += st.size
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!code || !TRANSIENT_SCAN_CODES.has(code)) throw error
      }
    }
  }
  await walk(rawDir)
  return { logSize, logMtimeMs, rawBytes, rawMtimeMs, rawDirMtimeMs, rawEntries }
}

function activityChanged(prev: TreeActivity, next: TreeActivity): boolean {
  return (
    prev.logSize !== next.logSize ||
    prev.logMtimeMs !== next.logMtimeMs ||
    prev.rawBytes !== next.rawBytes ||
    prev.rawMtimeMs !== next.rawMtimeMs ||
    prev.rawDirMtimeMs !== next.rawDirMtimeMs ||
    prev.rawEntries !== next.rawEntries
  )
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

const MAX_SCAN_BYTES = 1024 * 1024
const MAX_DEPENDENCIES = 64
const INCLUDE_DIRECTIVE = /^[\t ]*(?:include|ahdl_include)[\t ]+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))(?:[\t ]+section[\t ]*=[\t ]*([^\s/]+))?/gim

async function readScanFile(path: string, prefixOnly: boolean) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || (!prefixOnly && info.size > MAX_SCAN_BYTES)) {
      throw new Error('Dependency is not a regular file within the scan size limit')
    }
    const data = Buffer.alloc(Math.min(info.size, MAX_SCAN_BYTES))
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
      if (bytesRead === 0) throw new Error('File changed during dependency scan')
      offset += bytesRead
    }
    return { data, partial: info.size > data.length }
  } finally {
    await file.close()
  }
}

async function scanDependencies(inputScs: string, sourceDir: string) {
  const heavyDir = dirname(inputScs)
  const root = await readScanFile(inputScs, true)
  let truncated = root.partial
  let source = root.data.toString('utf8')
  if (root.partial) source = source.slice(0, source.lastIndexOf('\n') + 1)
  const queue = [{ source, directory: sourceDir, depth: 0 }]
  const fingerprints = new Map<string, Omit<Dependency, 'section'>>()
  const dependencies: Dependency[] = []
  const recorded = new Set<string>()

  for (const { source, directory, depth } of queue) {
    // Verilog-A and Spectre both allow block comments containing whole directive lines.
    const directives = source.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ').matchAll(INCLUDE_DIRECTIVE)
    for (const match of directives) {
      if (depth === 2) {
        truncated = true
        break
      }
      const target = match[1] ?? match[2] ?? match[3]
      const section = match[4]?.replace(/^["']|["']$/g, '')
      const candidates = new Set([directory, sourceDir, heavyDir].map(base => resolve(base, target)))
      let chosen: Omit<Dependency, 'section'> | undefined
      for (const path of candidates) {
        let fingerprint = fingerprints.get(path)
        if (!fingerprint) {
          if (dependencies.length >= MAX_DEPENDENCIES) return { dependencies, truncated: true }
          try {
            const { data } = await readScanFile(path, false)
            fingerprint = { path, sha256: createHash('sha256').update(data).digest('hex'), status: 'ok' }
            queue.push({ source: data.toString('utf8'), directory: dirname(path), depth: depth + 1 })
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            const missing = code === 'ENOENT' || code === 'ENOTDIR'
            fingerprint = { path, sha256: null, status: missing ? 'missing' : 'unreadable' }
          }
          fingerprints.set(path, fingerprint)
        }
        chosen ??= fingerprint
        if (fingerprint.status !== 'missing') {
          chosen = fingerprint
          break
        }
      }
      const key = JSON.stringify([chosen!.path, section])
      if (!recorded.has(key)) {
        if (dependencies.length >= MAX_DEPENDENCIES) return { dependencies, truncated: true }
        recorded.add(key)
        dependencies.push({ ...chosen!, section })
      }
    }
  }
  return { dependencies, truncated }
}

const DEFAULT_SPECTRE_LIMITS = { maxConcurrent: 8, maxTimeoutSec: 0 }

export function resolveSpectreLimits(env: NodeJS.ProcessEnv = process.env) {
  const concurrency = Number(env.NOVOSENSE_SPECTRE_MAX_CONCURRENCY)
  const ceiling = Number(env.NOVOSENSE_SPECTRE_MAX_TIMEOUT_SEC)
  return {
    maxConcurrent: Number.isSafeInteger(concurrency) && concurrency > 0 ? concurrency : DEFAULT_SPECTRE_LIMITS.maxConcurrent,
    maxTimeoutSec: Number.isFinite(ceiling) && ceiling > 0 ? ceiling : DEFAULT_SPECTRE_LIMITS.maxTimeoutSec,
  }
}

export interface SpectreServiceOptions {
  userSimDir: string
  edaProfile?: string
  edaEnvScript?: string
  maxTimeoutSec?: number
  maxConcurrent?: number
  spectreBin?: string
  defaultStallTimeoutSec?: number
  pollIntervalMs?: number
  graceMs?: number
}

export interface RunContext {
  batchRoots?: readonly string[]
  sessionId: string
  workspaceDir: string
  signal?: AbortSignal
}

interface ActiveRun {
  sessionId: string
  controller: AbortController
  done: Promise<SpectreRunResult>
}

async function writeRecord(record: RunRecord): Promise<void> {
  if (record.mode === 'scratch') return writeJsonAtomic(record.paths.run_json, record)
  await withRunDirectory(record.workspace, ['ai_sim', 'runs'], record.run_id, record.status === 'running',
    dir => writeJsonAtomic(join(dir, 'run.json'), record))
}

// Unpublished input.scs is the only file owned by staging. Keep any unexpected contents.
export async function discardSnapshot(heavyDir: string) {
  try {
    const dir = await open(heavyDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      const pinned = '/proc/self/fd/' + dir.fd
      if (await realpath(pinned) !== heavyDir) throw Error('临时网表目录已移动')
      await unlink(join(pinned, 'input.scs')).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      await rmdir(heavyDir)
    } finally {
      await dir.close()
    }
  } catch (error) {
    console.warn('[novosense-sim] 无法清理未登记网表', heavyDir, error)
  }
}

export async function publishPrepared(record: RunRecord) {
  const marker = join(record.paths.heavy_dir, '.active')
  const file = await open(marker, 'wx', 0o600)
  try {
    try {
      await file.writeFile(`${record.run_id}\n${record.started_at}\n`)
    } finally {
      await file.close()
    }
    // The run record is the last publication step. Do not leave a running
    // record if the activity marker could not be created.
    await writeRecord(record)
  } catch (error) {
    await unlink(marker).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== 'ENOENT') console.warn('[novosense-sim] 无法清理未登记作业标记', marker, cause)
    })
    throw error
  }
}

// The scheduler can report completion before the login node sees the NFS writes.
async function waitForClusterOutput({ log_path, raw_dir }: RunRecord['paths']) {
  for (const waitMs of [0, 100, 250, 500, 1000]) {
    if (waitMs) await delay(waitMs)
    try {
      const log = await lstat(log_path)
      if (log.isFile() && log.size > 0 && await hasNonEmptyRawOutput(raw_dir)) return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ESTALE') throw error
    }
  }
  return false
}

function matchesSpectreVersion(requested: string | undefined, actual: string): boolean {
  const version = /^(\d{2})\.(\d)(?:[.-]|$)/.exec(actual)
  return !!version && requested === 'SPECTRE' + version[1] + version[2]
}

export class SpectreService {
  private readonly semaphore: Semaphore
  private readonly maxTimeoutSec: number
  private readonly activeRuns = new Set<ActiveRun>()
  private readonly spectreBin: string
  private readonly defaultStallTimeoutSec: number
  private readonly pollIntervalMs: number
  private readonly graceMs: number
  private disposed = false

  constructor(private readonly opts: SpectreServiceOptions) {
    this.semaphore = new Semaphore(opts.maxConcurrent ?? DEFAULT_SPECTRE_LIMITS.maxConcurrent)
    this.maxTimeoutSec = opts.maxTimeoutSec ?? DEFAULT_SPECTRE_LIMITS.maxTimeoutSec
    this.spectreBin = opts.spectreBin ?? 'spectre'
    this.defaultStallTimeoutSec = opts.defaultStallTimeoutSec ?? 600
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000
    this.graceMs = opts.graceMs ?? 2000
  }

  async run(input: SpectreRunInput, ctx: RunContext): Promise<SpectreRunResult> {
    if (input.execution === 'cluster') throw new Error('Cluster execution requires the simulation job manager')
    // Track preparation too so cancelling a session during disk I/O prevents spawning.
    return this.trackLocal(this.prepare(input, ctx), ctx)
  }

  async runPrepared(record: RunRecord, ctx: RunContext): Promise<SpectreRunResult> {
    if (record.execution === 'cluster') throw new Error('Cannot run a cluster job locally')
    if (record.status !== 'running') throw new Error('Cannot restart a finished Spectre run')
    return this.trackLocal(Promise.resolve(record), ctx)
  }

  private async trackLocal(prepared: Promise<RunRecord>, ctx: RunContext): Promise<SpectreRunResult> {
    const controller = new AbortController()
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal
    const done = prepared.then(record => this.executeLocal(record, signal))
    const entry = { sessionId: ctx.sessionId, controller, done }
    this.activeRuns.add(entry)
    try {
      return await done
    } finally {
      this.activeRuns.delete(entry)
    }
  }

  async prepare(input: SpectreRunInput, ctx: RunContext): Promise<RunRecord> {
    const record = await this.stage(input, ctx)
    await publishPrepared(record)
    return record
  }

  // Cluster batches validate all frozen decks before publishing any run.json or activity marker.
  async stage(input: SpectreRunInput, ctx: RunContext): Promise<RunRecord> {
    if (this.disposed) throw new Error('novosense-sim plugin is shutting down')
    const execution = input.execution ?? 'local'
    if (execution !== 'local' && execution !== 'cluster') throw new Error('Invalid Spectre execution mode')
    if (execution === 'cluster' && (input.extra_args !== undefined || input.eda_profile !== undefined)) {
      throw new Error('Cluster execution does not support extra_args or eda_profile')
    }
    if (input.threads !== undefined) {
      if (!Number.isSafeInteger(input.threads) || input.threads < 1) throw new Error('threads must be a positive integer')
      if (input.extra_args?.some(arg => /^[+-]+(?:mt|multithread|threads|numthreads)(?:[=:\s]|$)/i.test(arg.trim()))) {
        throw new Error('threads conflicts with +mt or other thread flags in extra_args')
      }
    }
    const hasPath = Boolean(input.netlist_path?.trim())
    const hasContent = typeof input.netlist_content === 'string' && input.netlist_content.length > 0
    if (hasPath === hasContent) {
      throw new Error('Provide exactly one of netlist_path or netlist_content')
    }

    const mode: SimMode = input.mode ?? 'scratch'
    const solverMode: SolverMode = input.solver_mode ?? 'spectre'
    const outputFormat = (input.output_format?.trim() || 'psfascii')
    const stallSec = input.stall_timeout_sec ?? this.defaultStallTimeoutSec
    let maxWallSec = input.timeout_sec ?? 0
    if (stallSec < 0 || !Number.isFinite(stallSec)) throw new Error('stall_timeout_sec must be >= 0')
    if (maxWallSec < 0 || !Number.isFinite(maxWallSec)) throw new Error('timeout_sec must be >= 0')

    if (this.maxTimeoutSec > 0 && (maxWallSec === 0 || maxWallSec > this.maxTimeoutSec)) maxWallSec = this.maxTimeoutSec
    validateExtraArgs(input.extra_args ?? [])
    const expectedPoints = input.expected_points ?? [{ point_id: 'default' }]
    const pointIds = new Set<string>()
    for (const pt of expectedPoints) {
      if (pointIds.has(pt.point_id)) throw new Error(`Duplicate point_id in expected_points: ${pt.point_id}`)
      pointIds.add(pt.point_id)
      if (pt.params && Object.values(pt.params).some(v => typeof v !== 'string' && !Number.isFinite(v))) {
        throw new Error(`Expected string or number parameter values for point ${pt.point_id}`)
      }
    }
    const srcPath = hasPath ? resolve(ctx.workspaceDir, input.netlist_path!) : undefined
    const sourceDir = srcPath && dirname(srcPath)
    // Spectre 26.1 requires -Idir as one argument and splits whitespace in the search path internally.
    const sourceLink = sourceDir && /[^A-Za-z0-9_./-]/.test(sourceDir) ? '.source-dir' : undefined
    if (execution === 'cluster' && sourceLink) throw new Error('Cluster netlist_path cannot require a .source-dir link')
    const checkSource = (info: Stats) => {
      checkNetlistFile(info, srcPath!)
      if (execution === 'cluster' && ctx.batchRoots && info.size > MAX_SCAN_BYTES)
        throw Error('集群网表超出完整扫描范围（1 MiB）')
    }
    if (srcPath) checkSource(await stat(srcPath))
    const edaProfile = execution === 'cluster' ? undefined : resolveEdaProfile({
      profileName: input.eda_profile ?? this.opts.edaProfile,
      explicitScript: this.opts.edaEnvScript,
      workspaceDir: ctx.workspaceDir,
    })
    const heavyParent = mode === 'scratch'
      ? join(this.opts.userSimDir, 'scratch')
      : join(this.opts.userSimDir, projectKey(ctx.workspaceDir))
    if (mode === 'experiment') await mkdir(ctx.workspaceDir, { recursive: true, mode: 0o700 })
    const recordRoot = mode === 'experiment' ? await realpath(ctx.workspaceDir) : undefined
    const { runId, dir: heavyDir } = await allocateRunDir(heavyParent)

    const recordDir = mode === 'scratch'
      ? heavyDir
      : join(ctx.workspaceDir, 'ai_sim', 'runs', runId)
    const inputScs = join(heavyDir, 'input.scs')
    const rawDir = join(heavyDir, 'spectre.raw')
    const logPath = join(heavyDir, 'spectre.out')
    const runJsonPath = join(recordDir, 'run.json')

    let provenance, inputSha
    try {
      if (srcPath) {
        const file = await open(srcPath, constants.O_RDONLY | constants.O_NONBLOCK)
        try {
          checkSource(await file.stat())
          const actual = await realpath('/proc/self/fd/' + file.fd)
          const roots = ctx.batchRoots ?? await Promise.all([realpath(ctx.workspaceDir), realpath(this.opts.userSimDir)])
          if (!roots.some(root => actual.startsWith(root + '/')))
            throw Error('源网表必须位于当前工作区或个人仿真热盘')
          if (ctx.batchRoots && actual !== srcPath)
            throw Error('批次网表路径在准备期间发生变化')
          // Copy the validated inode even if the source path is replaced during setup.
          await copyFile('/proc/self/fd/' + file.fd, inputScs)
        } finally {
          await file.close()
        }
      } else {
        await writeFile(inputScs, input.netlist_content!, 'utf8')
      }
      provenance = await scanDependencies(inputScs, sourceDir || heavyDir)
      inputSha = await sha256File(inputScs)
    } catch (error) {
      await discardSnapshot(heavyDir)
      throw error
    }

    const spectreArgs = [
      ...SOLVER_FLAGS[solverMode],
      ...(input.extra_args ?? []),
      ...(input.threads !== undefined ? ['+mt=' + input.threads] : []),
      ...(sourceDir ? ['-I' + (sourceLink ?? sourceDir)] : []),
      '-format', outputFormat,
      '-raw', rawDir,
      '=log', logPath,
      inputScs,
    ]
    const initialPointStates: Record<string, PointState> = Object.fromEntries(
      expectedPoints.map(pt => [pt.point_id, 'not_run' as const]),
    )

    const startedAt = new Date().toISOString()
    return {
      schema_version: 1,
      run_id: runId,
      mode,
      status: 'running',
      host: hostname(),
      workspace: recordRoot ?? ctx.workspaceDir,
      execution,
      threads: input.threads,
      spectre: input.spectre,
      queue: input.queue,
      timeout_sec: maxWallSec,
      stall_timeout_sec: stallSec,
      ...(input.experiment_name ? { experiment_name: input.experiment_name } : {}),
      ...(input.retry_of ? { retry_of: input.retry_of } : {}),
      started_at: startedAt,
      solver_mode: solverMode,
      output_format: outputFormat,
      simulator_version: 'unknown',
      source_netlist: srcPath,
      input_sha256: inputSha,
      extra_args: [...(input.extra_args ?? [])],
      eda_profile: edaProfile?.name,
      eda_env_script: edaProfile?.scriptPath,
      spectre_args: spectreArgs,
      dependencies: provenance.dependencies,
      dependencies_truncated: provenance.truncated,
      error_count: 0,
      pdk_warning_count: 0,
      truncated: false,
      exit_code: null,
      paths: {
        heavy_dir: heavyDir,
        record_dir: recordDir,
        input_scs: inputScs,
        raw_dir: rawDir,
        log_path: logPath,
        run_json: runJsonPath,
      },
      expected_points: expectedPoints,
      point_states: initialPointStates,
      errors: [],
      pdk_warnings: [],
    }
  }

  async finish(
    record: RunRecord,
    status: Exclude<RunStatus, 'running'>,
    exitCode: number | null,
    elapsedMs: number,
    terminationReason?: string,
    stderrTail?: string,
    beforeCommit?: (final: RunRecord) => Promise<void>,
  ): Promise<SpectreRunResult> {
    const { run_id: runId, mode, expected_points: expectedPoints } = record
    const { heavy_dir: heavyDir, record_dir: recordDir, raw_dir: rawDir, log_path: logPath, run_json: runJsonPath } = record.paths
    const activeMarker = join(heavyDir, '.active')
    const clusterSuccess = record.execution === 'cluster' && status === 'ok'
    const clusterOutput = clusterSuccess && exitCode === 0 ? await waitForClusterOutput(record.paths) : undefined
    const scan = await scanSpectreLog(logPath)
    const errors = [...scan.errors]
    if (status !== 'ok' && errors.length === 0 && stderrTail?.trim()) {
      errors.push(stderrTail.trim().split('\n').slice(-3).join(' | ').slice(0, 320))
    }

    let finalStatus: Exclude<RunStatus, 'running'> =
      status === 'ok' && (errors.length > 0 || scan.nonConverged) ? 'failed' : status
    let finalPointState: PointState = scan.nonConverged ? 'non_converged' : 'not_run'
    let verificationNote: string | undefined
    if (finalStatus === 'ok') {
      if (clusterSuccess && exitCode !== 0) {
        finalStatus = 'failed'
        errors.push('Cluster completion requires a confirmed zero Spectre exit code')
      } else if (clusterSuccess && !matchesSpectreVersion(record.spectre, scan.simulatorVersion)) {
        finalStatus = 'error'
        errors.push(scan.simulatorVersion === 'unknown'
          ? `Missing, empty or unrecognized spectre.out log for ${record.spectre ?? 'cluster run'}`
          : `Spectre version mismatch: expected ${record.spectre ?? 'a configured version'}, found ${scan.simulatorVersion} in spectre.out`)
      } else if (!(clusterOutput ?? await hasNonEmptyRawOutput(rawDir))) {
        finalStatus = 'error'
        errors.push('Spectre exited 0 but produced no non-empty waveform files in spectre.raw')
      } else if (expectedPoints.length > 1) {
        finalPointState = 'unverified'
        verificationNote = 'Spectre exited 0 with non-empty spectre.raw. Confirm each point from its PSF waveforms and measurement results.'
      } else {
        finalPointState = 'ok'
      }
    }
    const pointStates: Record<string, PointState> = Object.fromEntries(
      expectedPoints.map(pt => [pt.point_id, finalPointState]),
    )

    const counts = {
      error_count: scan.totalErrorCount + (errors.length - scan.errors.length),
      pdk_warning_count: scan.totalPdkWarningCount,
      truncated: scan.totalErrorCount > scan.errors.length || scan.totalPdkWarningCount > scan.pdkWarnings.length,
    }
    const finalRecord: RunRecord = {
      ...record,
      ...counts,
      status: finalStatus,
      ...(terminationReason ? { termination_reason: terminationReason } : {}),
      ended_at: new Date().toISOString(),
      elapsed_ms: elapsedMs,
      simulator_version: scan.simulatorVersion,
      exit_code: exitCode,
      point_states: pointStates,
      verification_note: verificationNote,
      verification_state: finalPointState === 'unverified' ? 'unverified' : record.verification_state,
      errors,
      pdk_warnings: scan.pdkWarnings,
    }
    await beforeCommit?.(finalRecord)
    await writeRecord(finalRecord)
    try {
      await unlink(activeMarker)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[novosense-sim] Could not remove activity marker ${activeMarker}:`, error)
      }
    }

    return {
      ok: finalStatus === 'ok',
      run_id: runId,
      mode,
      status: finalStatus,
      ...(terminationReason ? { termination_reason: terminationReason } : {}),
      ...(exitCode === null ? {} : { exit_code: exitCode }),
      elapsed_ms: elapsedMs,
      simulator_version: scan.simulatorVersion,
      ...(record.eda_profile ? { eda_profile: record.eda_profile } : {}),
      heavy_dir: heavyDir,
      record_dir: recordDir,
      raw_dir: rawDir,
      log_path: logPath,
      run_json_path: runJsonPath,
      point_states: pointStates,
      ...(verificationNote ? { verification_note: verificationNote } : {}),
      ...counts,
      errors,
      pdk_warnings: scan.pdkWarnings,
    }
  }

  private async executeLocal(record: RunRecord, signal: AbortSignal): Promise<SpectreRunResult> {
    const { heavy_dir: heavyDir, raw_dir: rawDir, log_path: logPath } = record.paths
    const stallSec = record.stall_timeout_sec ?? this.defaultStallTimeoutSec
    const maxWallSec = record.timeout_sec ?? this.maxTimeoutSec
    const finalize = this.finish.bind(this, record)
    let release: (() => void) | undefined
    let linkedSource: string | undefined
    try {
      release = await this.semaphore.acquire(signal)
      const { cmd, args } = buildEdaCommand(this.spectreBin, record.spectre_args, record.eda_env_script)

      if (record.source_netlist && record.spectre_args.includes('-I.source-dir')) {
        const path = join(heavyDir, '.source-dir')
        await symlink(dirname(record.source_netlist), path, 'dir')
        linkedSource = path
      }
      let prevActivity = await scanTreeActivity(logPath, rawDir)
      if (this.disposed || signal.aborted) {
        return await finalize('cancelled', null, 0, 'Cancelled before Spectre started')
      }
      const handle = spawnManaged(cmd, args, {
        cwd: heavyDir,
        env: buildScrubbedEdaEnv(),
        signal,
        maxWallTimeoutMs: maxWallSec * 1000,
        stallTimeoutMs: stallSec * 1000,
        pollIntervalMs: this.pollIntervalMs,
        graceMs: this.graceMs,
        checkExternalActivity: async () => {
          const next = await scanTreeActivity(logPath, rawDir)
          const changed = activityChanged(prevActivity, next)
          prevActivity = next
          return changed
        },
      })

      const res = await handle.promise
      if (res.stopReason === 'stalled') {
        return await finalize(
          'stalled',
          res.exitCode,
          res.elapsedMs,
          `No log or waveform output observed for ${stallSec}s (use stall_timeout_sec=0 if long silent solve is expected)`,
          res.stderrTail,
        )
      }
      if (res.stopReason === 'timed_out') {
        return await finalize('timed_out', res.exitCode, res.elapsedMs, `Exceeded max wall timeout (${maxWallSec}s)`, res.stderrTail)
      }
      if (res.stopReason === 'cancelled' || res.stopReason === 'disposed') {
        return await finalize('cancelled', res.exitCode, res.elapsedMs, `Terminated (${res.stopReason})`, res.stderrTail)
      }
      const status: Exclude<RunStatus, 'running'> = res.exitCode === 0 ? 'ok' : 'failed'
      const reason = res.exitCode === 0 ? undefined : `Spectre exited with code ${res.exitCode ?? 'null'}`
      return await finalize(status, res.exitCode, res.elapsedMs, reason, res.stderrTail)
    } catch (err) {
      if (signal.aborted) {
        return await finalize('cancelled', null, 0, 'Cancelled')
      }
      return await finalize('failed', null, 0, String(err))
    } finally {
      release?.()
      if (linkedSource) await unlink(linkedSource).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
    }
  }

  cancelSession(sessionId: string): Promise<void> {
    const waiting: Promise<SpectreRunResult>[] = []
    for (const run of this.activeRuns.values()) {
      if (run.sessionId === sessionId) {
        run.controller.abort('cancelled')
        waiting.push(run.done)
      }
    }
    return Promise.allSettled(waiting).then(() => undefined)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const waiting: Promise<SpectreRunResult>[] = []
    for (const run of this.activeRuns.values()) {
      run.controller.abort('disposed')
      waiting.push(run.done)
    }
    await Promise.allSettled(waiting)
  }
}

export function createSpectreTool(
  service: SpectreService,
  getWorkspaceDir: (sessionId: string, session?: { id: string }) => string,
  manager?: { run(input: SpectreRunInput, ctx: RunContext): Promise<any> },
): ToolDefinition {
  return defineTool({
    name: 'spectre_run',
    description:
      '在本机或集群运行独立 Spectre 网表。异步提交返回 run_id 和任务状态，完成后返回波形、日志路径、仿真错误和 PDK 越界警告。优先于直接用 bash 调用 spectre。',
    isConcurrencySafe: () => true,
    parameters: {
      execution: { type: 'string', enum: ['local', 'cluster'], default: 'local', description: '执行位置，默认本机，集群任务不会回退到本机。' },
      threads: { type: 'integer', description: '单作业线程数，正整数。设置后由工具传入 +mt=N，不能再通过 extra_args 指定线程数。' },
      spectre: { type: 'string', description: '集群目标 Spectre 版本标签，例如 SPECTRE261。' },
      queue: { type: 'string', description: '集群分区原名，auto 表示自动选择。' },
      account: { type: 'string', description: '本人的集群调度账号。' },
      wait: { type: 'boolean', description: '是否等待任务完成，false 表示提交后返回 run_id。' },
      wait_timeout_sec: { type: 'number', description: '等待结果的秒数上限，等待超时不会取消任务。' },
      mode: {
        type: 'string',
        enum: ['scratch', 'experiment'] as const,
        default: 'scratch',
        description: 'scratch（默认）只写外置热盘。experiment 将波形和日志写入热盘，将 run.json 写入 <workspace>/ai_sim/runs/<run_id>/。',
      },
      netlist_path: {
        type: 'string',
        description: '工作区或个人仿真热盘内 .scs 网表的绝对路径或相对工作区的路径，与 netlist_content 二选一。',
      },
      netlist_content: {
        type: 'string',
        description: '写入 input.scs 的完整 Spectre 网表文本，与 netlist_path 二选一。',
      },
      experiment_name: {
        type: 'string',
        description: '记录到 run.json 的实验名或模块名。',
      },
      solver_mode: {
        type: 'string',
        enum: ['spectre', 'aps', 'ax', 'cx', 'mx'] as const,
        default: 'spectre',
        description: 'Spectre 求解器精度与加速预设，默认 spectre。',
      },
      output_format: {
        type: 'string',
        default: 'psfascii',
        description: '传给 -format 的波形格式，默认 psfascii，供内置 PSF 解析器读取。',
      },
      extra_args: {
        type: 'array',
        items: { type: 'string' },
        description: '仅本机可用。传给 spectre 的额外命令行参数，禁止覆盖输出路径。',
      },
      eda_profile: {
        type: 'string',
        description: '仅本机可用。指定站点 NOVOSENSE_EDA_PROFILES 中已配置的命名 EDA 环境（如 ic618、ic251），优先于项目 .novalab/eda-profile 与默认环境。',
      },
      stall_timeout_sec: {
        type: 'number',
        default: 600,
        description: 'spectre.out 和 spectre.raw 均无更新时终止仿真的等待秒数，默认 600，设为 0 关闭停滞检测。',
      },
      timeout_sec: {
        type: 'number',
        default: 0,
        description: '仿真总时长上限（秒），默认 0 表示不限时，仍受站点上限约束。',
      },
      retry_of: {
        type: 'string',
        description: '重跑时填入上一次的 run_id。',
      },
      expected_points: {
        type: 'array',
        description: '预期扫参点或工艺角列表，启动 Spectre 前写入 run.json。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            point_id: { type: 'string', required: true, description: '本次运行内唯一的仿真点 ID。' },
            params: { type: 'object', additionalProperties: true, description: '该点的参数值，支持字符串或数值。' },
            seed: { type: 'integer', description: '该点的随机种子。' },
            spec_criteria: { type: 'string', description: '该点的指标与验收条件。' },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean', required: true },
          run_id: { type: 'string', required: true },
          mode: { type: 'string', enum: ['scratch', 'experiment'], required: true },
          status: { type: 'string', required: true },
          execution: { type: 'string', enum: ['local', 'cluster'] },
          job_id: { type: 'string' },
          batch_id: { type: 'string' },
          queue: { type: 'string' },
          scheduler_state: { type: 'string' },
          verification_state: { type: 'string' },
          threads: { type: 'integer' },
          spectre: { type: 'string' },
          queue_ms: { type: 'number' },
          solve_ms: { type: 'number' },
          termination_reason: { type: 'string' },
          exit_code: { type: 'integer' },
          elapsed_ms: { type: 'integer' },
          simulator_version: { type: 'string' },
          eda_profile: { type: 'string' },
          heavy_dir: { type: 'string' },
          record_dir: { type: 'string' },
          raw_dir: { type: 'string' },
          log_path: { type: 'string' },
          run_json_path: { type: 'string' },
          point_states: { type: 'object', additionalProperties: true },
          verification_note: { type: 'string' },
          truncated: { type: 'boolean' },
          error_count: { type: 'integer' },
          errors: { type: 'array', items: { type: 'string' } },
          pdk_warning_count: { type: 'integer' },
          pdk_warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, value) {
        if (!Array.isArray(value.errors) || !Array.isArray(value.pdk_warnings) || !value.point_states) {
          return [{ type: 'text', text: JSON.stringify(value) }]
        }
        const lines = [
          `run_id: ${value.run_id}  mode: ${value.mode}  status: ${value.status}  exit: ${value.exit_code ?? 'null'}  elapsed: ${value.elapsed_ms}ms`,
          `simulator: ${value.simulator_version}${value.eda_profile ? `  eda_profile: ${value.eda_profile}` : ''}`,
          `raw_dir: ${value.raw_dir}`,
          `log_path: ${value.log_path}`,
          `run_json: ${value.run_json_path}`,
        ]
        const points = Object.entries(value.point_states)
        if (points.length) {
          const sample = points.slice(0, 8).map(([id, state]) => `${id.slice(0, 80)}=${state}`)
          lines.push(`points (${points.length}): ${sample.join(', ')}${points.length > sample.length ? ', …' : ''}`)
        }
        if (value.verification_note) lines.push(value.verification_note)
        if (value.termination_reason) lines.push(`termination: ${value.termination_reason}`)
        if (value.errors.length > 0) {
          lines.push(`errors (${value.error_count}):`)
          for (const err of value.errors.slice(0, 8)) lines.push(`  - ${err}`)
        }
        if (value.pdk_warnings.length > 0) {
          lines.push(`pdk_warnings (${value.pdk_warning_count}):`)
          for (const warn of value.pdk_warnings.slice(0, 8)) lines.push(`  - ${warn}`)
        }
        if (value.truncated || value.errors.length > 8 || value.pdk_warnings.length > 8) {
          lines.push('Diagnostic samples truncated. See log_path for the complete log.')
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (Object.hasOwn(args, 'eda_env_script')) throw new Error('EDA environment scripts are configured by the host')
      const sessionId = exec.agent?.session.id ?? 'default'
      const workspaceDir = getWorkspaceDir(sessionId, exec.agent?.session)
      const result = await (manager ?? service).run(args as SpectreRunInput, { sessionId, workspaceDir, signal: exec.signal })
      return definedFields(result)
    },
  })
}
