import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { allocateRunDir, buildEdaCommand, projectKey, resolveEdaEnvScript } from './paths.ts'
import { Semaphore, spawnManaged, type StopReason } from './process.ts'

export type SimMode = 'scratch' | 'experiment'
export type SolverMode = 'spectre' | 'aps' | 'ax' | 'cx' | 'mx'
export type RunStatus = 'running' | 'ok' | 'failed' | 'stalled' | 'cancelled' | 'timed_out'
export type PointState = 'ok' | 'non_converged' | 'measure_invalid' | 'spec_fail' | 'not_run'

export interface ExpectedPoint {
  point_id: string
  params?: Record<string, string>
  seed?: number
  spec_criteria?: string
}

export interface RunRecord {
  schema_version: 1
  run_id: string
  mode: SimMode
  status: RunStatus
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
  point_states: Record<string, PointState>
  errors: string[]
  pdk_warnings: string[]
}

export interface SpectreRunInput {
  mode?: SimMode
  netlist_path?: string
  netlist_content?: string
  experiment_name?: string
  solver_mode?: SolverMode
  output_format?: string
  extra_args?: string[]
  stall_timeout_sec?: number
  timeout_sec?: number
  retry_of?: string
  expected_points?: ExpectedPoint[]
  eda_env_script?: string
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
  heavy_dir: string
  record_dir: string
  raw_dir: string
  log_path: string
  run_json_path: string
  error_count: number
  errors: string[]
  pdk_warning_count: number
  pdk_warnings: string[]
}

export interface LogScanResult {
  simulatorVersion: string
  errors: string[]
  pdkWarnings: string[]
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
  await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
  await rename(tmpPath, filePath)
}

export async function scanSpectreLog(logPath: string, maxItems = 20): Promise<LogScanResult> {
  const errors: string[] = []
  const errorSet = new Set<string>()
  const pdkWarnings: string[] = []
  const warnSet = new Set<string>()
  let simulatorVersion = 'unknown'
  let nonConverged = false

  try {
    await stat(logPath)
  } catch {
    return { simulatorVersion, errors, pdkWarnings, nonConverged }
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
      const normalized = line.slice(0, 320)
      if (!errorSet.has(normalized)) {
        errorSet.add(normalized)
        if (errors.length < maxItems) errors.push(normalized)
      }
    } else if (PDK_WARN_RE.test(line)) {
      const normalized = line.slice(0, 320)
      if (!warnSet.has(normalized)) {
        warnSet.add(normalized)
        if (pdkWarnings.length < maxItems) pdkWarnings.push(normalized)
      }
    }
  }
  return { simulatorVersion, errors, pdkWarnings, nonConverged }
}

interface TreeActivity {
  logSize: number
  logMtimeMs: number
  rawBytes: number
  rawMtimeMs: number
  rawFiles: number
}

async function scanTreeActivity(logPath: string, rawDir: string): Promise<TreeActivity> {
  let logSize = 0
  let logMtimeMs = 0
  try {
    const st = await stat(logPath)
    logSize = st.size
    logMtimeMs = st.mtimeMs
  } catch {
    // Log not created yet.
  }

  let rawBytes = 0
  let rawMtimeMs = 0
  let rawFiles = 0
  const maxEntries = 500
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4 || rawFiles >= maxEntries) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (rawFiles >= maxEntries) return
      const full = join(dir, entry.name)
      try {
        const st = await stat(full)
        if (st.mtimeMs > rawMtimeMs) rawMtimeMs = st.mtimeMs
        if (entry.isDirectory()) {
          await walk(full, depth + 1)
        } else {
          rawFiles += 1
          rawBytes += st.size
        }
      } catch {
        // File vanished or rotated mid-scan.
      }
    }
  }
  await walk(rawDir, 0)
  return { logSize, logMtimeMs, rawBytes, rawMtimeMs, rawFiles }
}

function activityChanged(prev: TreeActivity, next: TreeActivity): boolean {
  return (
    prev.logSize !== next.logSize ||
    prev.logMtimeMs !== next.logMtimeMs ||
    prev.rawBytes !== next.rawBytes ||
    prev.rawMtimeMs !== next.rawMtimeMs ||
    prev.rawFiles !== next.rawFiles
  )
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

export interface SpectreServiceOptions {
  userSimDir: string
  maxConcurrent?: number
  spectreBin?: string
  defaultStallTimeoutSec?: number
  pollIntervalMs?: number
  graceMs?: number
}

interface ActiveRun {
  sessionId: string
  cancel: (reason: StopReason) => void
  done: Promise<void>
}

export class SpectreService {
  private readonly semaphore: Semaphore
  private readonly activeRuns = new Map<string, ActiveRun>()
  private readonly spectreBin: string
  private readonly defaultStallTimeoutSec: number
  private readonly pollIntervalMs: number
  private readonly graceMs: number
  private disposed = false

  constructor(private readonly opts: SpectreServiceOptions) {
    this.semaphore = new Semaphore(opts.maxConcurrent ?? 10)
    this.spectreBin = opts.spectreBin ?? 'spectre'
    this.defaultStallTimeoutSec = opts.defaultStallTimeoutSec ?? 600
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000
    this.graceMs = opts.graceMs ?? 2000
  }

  async run(
    input: SpectreRunInput,
    ctx: { sessionId: string; workspaceDir: string; signal?: AbortSignal },
  ): Promise<SpectreRunResult> {
    if (this.disposed) throw new Error('novosense-sim plugin is shutting down')
    const hasPath = Boolean(input.netlist_path?.trim())
    const hasContent = typeof input.netlist_content === 'string' && input.netlist_content.length > 0
    if (hasPath === hasContent) {
      throw new Error('Provide exactly one of netlist_path or netlist_content')
    }

    const mode: SimMode = input.mode ?? 'scratch'
    const solverMode: SolverMode = input.solver_mode ?? 'spectre'
    const outputFormat = (input.output_format?.trim() || 'psfascii')
    const stallSec = input.stall_timeout_sec ?? this.defaultStallTimeoutSec
    const maxWallSec = input.timeout_sec ?? 0
    if (stallSec < 0 || !Number.isFinite(stallSec)) throw new Error('stall_timeout_sec must be >= 0')
    if (maxWallSec < 0 || !Number.isFinite(maxWallSec)) throw new Error('timeout_sec must be >= 0')

    const edaEnvScript = resolveEdaEnvScript(input.eda_env_script)
    const heavyParent = mode === 'scratch'
      ? join(this.opts.userSimDir, 'scratch')
      : join(this.opts.userSimDir, projectKey(ctx.workspaceDir))
    const { runId, dir: heavyDir } = await allocateRunDir(heavyParent)

    const recordDir = mode === 'scratch'
      ? heavyDir
      : join(ctx.workspaceDir, 'ai_sim', 'runs', runId)
    if (mode === 'experiment') {
      await mkdir(recordDir, { recursive: true })
    }

    const inputScs = join(heavyDir, 'input.scs')
    const rawDir = join(heavyDir, 'spectre.raw')
    const logPath = join(heavyDir, 'spectre.out')
    const activeMarker = join(heavyDir, '.active')
    const runJsonPath = join(recordDir, 'run.json')

    if (hasPath) {
      const srcPath = isAbsolute(input.netlist_path!) ? input.netlist_path! : resolve(ctx.workspaceDir, input.netlist_path!)
      await copyFile(srcPath, inputScs)
    } else {
      await writeFile(inputScs, input.netlist_content!, 'utf8')
    }

    const inputSha = await sha256File(inputScs)
    const expectedPoints: ExpectedPoint[] = input.expected_points?.length
      ? input.expected_points
      : [{ point_id: 'default' }]
    const initialPointStates: Record<string, PointState> = Object.fromEntries(
      expectedPoints.map(pt => [pt.point_id, 'not_run' as const]),
    )

    const startedAt = new Date().toISOString()
    const baseRecord: RunRecord = {
      schema_version: 1,
      run_id: runId,
      mode,
      status: 'running',
      host: hostname(),
      workspace: ctx.workspaceDir,
      ...(input.experiment_name ? { experiment_name: input.experiment_name } : {}),
      ...(input.retry_of ? { retry_of: input.retry_of } : {}),
      started_at: startedAt,
      solver_mode: solverMode,
      output_format: outputFormat,
      simulator_version: 'unknown',
      input_sha256: inputSha,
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

    await writeFile(activeMarker, `${runId}\n${startedAt}\n`, { encoding: 'utf8', mode: 0o600 })
    await writeJsonAtomic(runJsonPath, baseRecord)

    let release: (() => void) | undefined
    let resolveDone!: () => void
    const done = new Promise<void>(r => { resolveDone = r })
    let sessionCancelled = false

    const finalize = async (
      status: Exclude<RunStatus, 'running'>,
      exitCode: number | null,
      elapsedMs: number,
      terminationReason?: string,
      stderrTail?: string,
    ): Promise<SpectreRunResult> => {
      const scan = await scanSpectreLog(logPath)
      const errors = [...scan.errors]
      if (status !== 'ok' && errors.length === 0 && stderrTail?.trim()) {
        errors.push(stderrTail.trim().split('\n').slice(-3).join(' | ').slice(0, 320))
      }

      const finalStatus: Exclude<RunStatus, 'running'> =
        status === 'ok' && (errors.length > 0 || scan.nonConverged) ? 'failed' : status
      const finalPointState: PointState = finalStatus === 'ok'
        ? 'ok'
        : scan.nonConverged
          ? 'non_converged'
          : 'not_run'
      const pointStates: Record<string, PointState> = Object.fromEntries(
        expectedPoints.map(pt => [pt.point_id, finalPointState]),
      )

      const finalRecord: RunRecord = {
        ...baseRecord,
        status: finalStatus,
        ...(terminationReason ? { termination_reason: terminationReason } : {}),
        ended_at: new Date().toISOString(),
        elapsed_ms: elapsedMs,
        simulator_version: scan.simulatorVersion,
        exit_code: exitCode,
        point_states: pointStates,
        errors,
        pdk_warnings: scan.pdkWarnings,
      }
      await writeJsonAtomic(runJsonPath, finalRecord)
      await unlink(activeMarker).catch(() => undefined)

      return {
        ok: finalStatus === 'ok',
        run_id: runId,
        mode,
        status: finalStatus,
        ...(terminationReason ? { termination_reason: terminationReason } : {}),
        ...(exitCode === null ? {} : { exit_code: exitCode }),
        elapsed_ms: elapsedMs,
        simulator_version: scan.simulatorVersion,
        heavy_dir: heavyDir,
        record_dir: recordDir,
        raw_dir: rawDir,
        log_path: logPath,
        run_json_path: runJsonPath,
        error_count: errors.length,
        errors,
        pdk_warning_count: scan.pdkWarnings.length,
        pdk_warnings: scan.pdkWarnings,
      }
    }

    const queueController = new AbortController()
    const combinedSignal = ctx.signal
      ? AbortSignal.any([ctx.signal, queueController.signal])
      : queueController.signal

    let activeCancel: (reason: StopReason) => void = () => {
      sessionCancelled = true
      queueController.abort()
    }
    this.activeRuns.set(runId, {
      sessionId: ctx.sessionId,
      cancel: reason => activeCancel(reason),
      done,
    })

    try {
      release = await this.semaphore.acquire(combinedSignal)
      if (sessionCancelled || combinedSignal.aborted) {
        return await finalize('cancelled', null, 0, 'Cancelled before Spectre started')
      }

      const spectreArgs = [
        ...SOLVER_FLAGS[solverMode],
        '-format', outputFormat,
        '-raw', rawDir,
        '=log', logPath,
        ...(input.extra_args ?? []),
        inputScs,
      ]
      const { cmd, args } = buildEdaCommand(this.spectreBin, spectreArgs, edaEnvScript)

      let prevActivity = await scanTreeActivity(logPath, rawDir)
      const handle = spawnManaged(cmd, args, {
        cwd: heavyDir,
        signal: combinedSignal,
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
      activeCancel = reason => handle.cancel(reason)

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
      if (sessionCancelled || combinedSignal.aborted) {
        return await finalize('cancelled', null, 0, 'Cancelled')
      }
      return await finalize('failed', null, 0, String(err))
    } finally {
      release?.()
      this.activeRuns.delete(runId)
      resolveDone()
    }
  }

  cancelSession(sessionId: string): Promise<void> {
    const waiting: Promise<void>[] = []
    for (const run of this.activeRuns.values()) {
      if (run.sessionId === sessionId) {
        run.cancel('cancelled')
        waiting.push(run.done)
      }
    }
    return Promise.allSettled(waiting).then(() => undefined)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const waiting: Promise<void>[] = []
    for (const run of this.activeRuns.values()) {
      run.cancel('disposed')
      waiting.push(run.done)
    }
    await Promise.allSettled(waiting)
  }
}

export function createSpectreTool(
  service: SpectreService,
  getWorkspaceDir: (sessionId: string) => string,
): ToolDefinition {
  return defineTool({
    name: 'spectre_run',
    description:
      'Run Cadence Spectre on the host with isolated hot-disk storage, atomic run.json provenance, activity-based stall watchdog, and automatic log error / PDK out-of-range warning scanning. Prefer this over raw bash spectre commands.',
    isConcurrencySafe: () => true,
    parameters: {
      mode: {
        type: 'string',
        enum: ['scratch', 'experiment'] as const,
        default: 'scratch',
        description: 'scratch writes only to external hot disk (zero workspace writes); experiment writes heavy raw/log to hot disk and run.json to <workspace>/ai_sim/runs/<run_id>/.',
      },
      netlist_path: {
        type: 'string',
        description: 'Path to an existing .scs netlist (absolute or relative to workspace). Mutually exclusive with netlist_content.',
      },
      netlist_content: {
        type: 'string',
        description: 'Inline Spectre netlist content to write as input.scs. Mutually exclusive with netlist_path.',
      },
      experiment_name: {
        type: 'string',
        description: 'Optional experiment or block label recorded in run.json.',
      },
      solver_mode: {
        type: 'string',
        enum: ['spectre', 'aps', 'ax', 'cx', 'mx'] as const,
        default: 'spectre',
        description: 'Spectre accuracy/acceleration preset.',
      },
      output_format: {
        type: 'string',
        default: 'psfascii',
        description: 'Waveform format passed to -format. Defaults to psfascii for built-in PSF parsers.',
      },
      extra_args: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional extra CLI arguments passed to spectre.',
      },
      stall_timeout_sec: {
        type: 'number',
        default: 600,
        description: 'Kill the simulation if neither spectre.out nor spectre.raw shows activity for this many seconds. Set 0 to disable stall detection.',
      },
      timeout_sec: {
        type: 'number',
        default: 0,
        description: 'Optional absolute wall-clock ceiling in seconds. Default 0 means unlimited total runtime while simulation stays active.',
      },
      retry_of: {
        type: 'string',
        description: 'Previous run_id when rerunning an experiment.',
      },
      expected_points: {
        type: 'array',
        description: 'Optional expected sweep/corner point list frozen into run.json before Spectre starts.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            point_id: { type: 'string', required: true },
            seed: { type: 'integer' },
            spec_criteria: { type: 'string' },
          },
        },
      },
      eda_env_script: {
        type: 'string',
        description: 'Optional Cadence environment script path override.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          run_id: { type: 'string', required: true },
          mode: { type: 'string', enum: ['scratch', 'experiment'], required: true },
          status: { type: 'string', enum: ['ok', 'failed', 'stalled', 'cancelled', 'timed_out'], required: true },
          termination_reason: { type: 'string' },
          exit_code: { type: 'integer' },
          elapsed_ms: { type: 'integer', required: true },
          simulator_version: { type: 'string', required: true },
          heavy_dir: { type: 'string', required: true },
          record_dir: { type: 'string', required: true },
          raw_dir: { type: 'string', required: true },
          log_path: { type: 'string', required: true },
          run_json_path: { type: 'string', required: true },
          error_count: { type: 'integer', required: true },
          errors: { type: 'array', items: { type: 'string' }, required: true },
          pdk_warning_count: { type: 'integer', required: true },
          pdk_warnings: { type: 'array', items: { type: 'string' }, required: true },
        },
      },
      render(_args, value) {
        const lines = [
          `run_id: ${value.run_id}  mode: ${value.mode}  status: ${value.status}  exit: ${value.exit_code ?? 'null'}  elapsed: ${value.elapsed_ms}ms`,
          `simulator: ${value.simulator_version}`,
          `raw_dir: ${value.raw_dir}`,
          `log_path: ${value.log_path}`,
          `run_json: ${value.run_json_path}`,
        ]
        if (value.termination_reason) lines.push(`termination: ${value.termination_reason}`)
        if (value.errors.length > 0) {
          lines.push(`errors (${value.error_count}):`)
          for (const err of value.errors.slice(0, 8)) lines.push(`  - ${err}`)
        }
        if (value.pdk_warnings.length > 0) {
          lines.push(`pdk_warnings (${value.pdk_warning_count}):`)
          for (const warn of value.pdk_warnings.slice(0, 8)) lines.push(`  - ${warn}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const sessionId = exec.agent?.session.id ?? 'default'
      const workspaceDir = getWorkspaceDir(sessionId)
      return await service.run(args as SpectreRunInput, { sessionId, workspaceDir, signal: exec.signal })
    },
  })
}
