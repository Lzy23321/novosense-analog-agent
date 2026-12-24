import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { ResolvedEdaProfile } from './eda-profile.ts'
import { buildEdaCommand, buildScrubbedEdaEnv, removeScratchDirectory, resolvePdkHostDir } from './paths.ts'
import { BoundedTail, killProcessGroup, Semaphore } from './process.ts'
import { checkedSkill } from './skill-source.ts'

const DEFAULT_CDF_ENGINE_IL = fileURLToPath(new URL('../templates/novosense_cdf_engine.il', import.meta.url))
const DEFAULT_HELPER_IL = fileURLToPath(new URL('../templates/pdk-netlist.il', import.meta.url))

export interface OceanPoolOptions {
  userSimDir: string
  pdkHostDir?: string
  /** Shared cap across top-level OCEAN + si processes (default 5). */
  maxEdaProcs?: number
  /** Idle TTL in seconds before OCEAN exits to release 111 license (default 3600; 0 = one-shot). */
  idleTtlSec?: number
  oceanBin?: string
  cdfEngineIlPath?: string
  helperIlPath?: string
  graceMs?: number
}

interface OceanWorker {
  readonly id: string
  readonly key: string
  readonly workerDir: string
  readonly cdsLibPath: string
  readonly scratchLibPath: string
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>
  busy: boolean
  destroyed: boolean
  lastUsedMs: number
  idleTimer?: ReturnType<typeof setTimeout>
  closing?: Promise<void>
  readonly outputTail: BoundedTail
  onLine?: (line: string) => void
  onExit?: (err: Error) => void
  exitPromise: Promise<void>
  releaseSlot: () => void
}

export interface OceanJobContext {
  readonly workerDir: string
  readonly cdsLibPath: string
  readonly scratchLibPath: string
}

async function checkedLoad(path: string, workerDir: string, origin: string, signal: AbortSignal): Promise<string> {
  // Read exactly the file passed to load(), including a possible UTF-8 BOM.
  const file = isAbsolute(path) ? path : join(workerDir, path)
  checkedSkill(file, `${origin} load`, 'string')
  const bytes = await readFile(file, { signal })
  let source: string
  try {
    // Preserve a UTF-8 BOM so checkedSkill can reject it at line 1, column 1.
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    const code = 'SKILL_SOURCE_UNREADABLE'
    throw Object.assign(new Error(`${code}: 无法按 UTF-8 读取 SKILL 文件，请检查编码。 [${origin}]`), { code })
  }
  checkedSkill(source, origin)
  const escaped = file.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')
  return `load("${escaped}")\n`
}

export function resolveIdleTtlSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NOVOSENSE_OCEAN_IDLE_TTL_SEC?.trim()
  if (!raw) return 3600
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return 3600
  return Math.floor(parsed)
}

export class OceanPool {
  readonly pdkHostDir: string
  private startingWorkers = 0
  private readonly oceanSlots: Semaphore
  private readonly maxEdaProcs: number
  private readonly maxWarmWorkers: number
  private readonly idleTtlSec: number
  private readonly oceanBin: string
  private readonly cdfEngineIlPath: string
  private readonly helperIlPath: string
  private readonly graceMs: number
  private readonly edaSlots: Semaphore
  private readonly workers = new Set<OceanWorker>()
  private readonly inFlightBySession = new Map<string, Set<() => void>>()
  private readonly activeJobPromises = new Set<Promise<void>>()
  private disposed = false

  constructor(opts: OceanPoolOptions) {
    this.pdkHostDir = resolvePdkHostDir(opts.userSimDir, opts.pdkHostDir)
    this.maxEdaProcs = opts.maxEdaProcs ?? 5
    this.idleTtlSec = this.maxEdaProcs === 1 ? 0 : opts.idleTtlSec ?? resolveIdleTtlSec()
    this.maxWarmWorkers = Math.max(1, this.maxEdaProcs - 1)
    this.oceanBin = opts.oceanBin ?? 'ocean'
    this.cdfEngineIlPath = opts.cdfEngineIlPath ?? DEFAULT_CDF_ENGINE_IL
    this.helperIlPath = opts.helperIlPath ?? DEFAULT_HELPER_IL
    this.graceMs = opts.graceMs ?? 2000
    this.edaSlots = new Semaphore(this.maxEdaProcs)
    this.oceanSlots = new Semaphore(this.maxWarmWorkers)
  }

  get workerCount(): number {
    return this.workers.size
  }

  get warmWorkerCap(): number {
    return this.maxWarmWorkers
  }

  async acquireSiSlot(signal?: AbortSignal): Promise<() => void> {
    if (this.disposed) throw new Error('OceanPool is shutting down')
    return await this.edaSlots.acquire(signal)
  }

  async runJob<T>(params: {
    sessionId: string
    cdsLibPath: string
    edaEnvScript?: string
    edaProfile?: ResolvedEdaProfile
    timeoutMs: number
    signal?: AbortSignal
    buildJobSkill: (ctx: OceanJobContext, token: string) => Promise<{ jobIlPath: string }>
    afterOcean: (ctx: OceanJobContext, remainingMs: number, signal: AbortSignal) => Promise<T>
  }): Promise<T> {
    if (this.disposed) throw new Error('OceanPool is shutting down')

    let canonicalCds = params.cdsLibPath
    try {
      canonicalCds = realpathSync(params.cdsLibPath)
    } catch {
      // allow-silent-catch: Canonicalization is optional for worker reuse. The overlay can reference the supplied cds.lib path.
    }
    let profileKey: string
    let edaEnvScript: string | undefined
    if (params.edaProfile) {
      profileKey = params.edaProfile.key
      edaEnvScript = params.edaProfile.scriptPath
    } else if (params.edaEnvScript) {
      let canonicalScript = params.edaEnvScript
      try {
        canonicalScript = realpathSync(params.edaEnvScript)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
          console.warn('[novosense-sim] OceanPool script canonicalization failed:', err)
        }
      }
      profileKey = `script:${canonicalScript}`
      edaEnvScript = params.edaEnvScript
    } else {
      profileKey = 'default'
      edaEnvScript = undefined
    }
    const key = JSON.stringify([canonicalCds, profileKey])

    const deadlineMs = performance.now() + params.timeoutMs
    const timeoutSignal = AbortSignal.timeout(Math.ceil(params.timeoutMs))
    const jobController = new AbortController()
    const onParentAbort = () => jobController.abort(params.signal?.reason)
    if (params.signal?.aborted) jobController.abort(params.signal.reason)
    else params.signal?.addEventListener('abort', onParentAbort, { once: true })

    const cancelJob = () => jobController.abort(new Error('Session cancelled'))
    let sessionSet = this.inFlightBySession.get(params.sessionId)
    if (!sessionSet) {
      sessionSet = new Set()
      this.inFlightBySession.set(params.sessionId, sessionSet)
    }
    sessionSet.add(cancelJob)

    let resolveTracked!: () => void
    const tracked = new Promise<void>(r => { resolveTracked = r })
    this.activeJobPromises.add(tracked)

    const jobSignal = AbortSignal.any([jobController.signal, timeoutSignal])
    let releaseOcean: (() => void) | undefined
    let worker: OceanWorker | undefined
    let destroyOnFinally = false

    try {
      releaseOcean = await this.oceanSlots.acquire(jobSignal)
      worker = await this.checkoutWorker(key, canonicalCds, edaEnvScript, deadlineMs, jobSignal)
      const jobCtx: OceanJobContext = {
        workerDir: worker.workerDir,
        cdsLibPath: worker.cdsLibPath,
        scratchLibPath: worker.scratchLibPath,
      }
      const token = randomBytes(8).toString('hex')
      const { jobIlPath } = await params.buildJobSkill(jobCtx, token)

      await this.sendAndAwaitSentinel(
        worker,
        await checkedLoad(jobIlPath, worker.workerDir, 'job.il', jobSignal),
        token,
        deadlineMs,
        jobSignal,
      )

      if (this.idleTtlSec === 0) await this.gracefulCloseWorker(worker, false)
      const remaining = Math.floor(deadlineMs - performance.now())
      if (remaining <= 0) throw new Error('PDK job deadline expired before si netlisting')
      return await params.afterOcean(jobCtx, remaining, jobSignal)
    } catch (err) {
      destroyOnFinally = true
      if (timeoutSignal.aborted) throw new Error('PDK netlisting timed out', { cause: err })
      throw err
    } finally {
      params.signal?.removeEventListener('abort', onParentAbort)
      sessionSet.delete(cancelJob)
      if (sessionSet.size === 0) this.inFlightBySession.delete(params.sessionId)

      if (worker) {
        if (destroyOnFinally || this.idleTtlSec === 0 || this.disposed || jobSignal.aborted) {
          await this.destroyWorker(worker)
        } else {
          this.returnWorkerToIdle(worker)
        }
      }
      releaseOcean?.()
      this.activeJobPromises.delete(tracked)
      resolveTracked()
    }
  }

  private async checkoutWorker(
    key: string,
    sourceCdsLib: string,
    edaEnvScript: string | undefined,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<OceanWorker> {
    for (;;) {
      signal.throwIfAborted()
      for (const w of this.workers) {
        if (!w.busy && !w.destroyed && w.key === key) {
          this.claimIdleWorker(w)
          return w
        }
      }
      // Count reservations as soon as a checkout starts, including cold boots.
      if (this.workers.size + this.startingWorkers < this.maxWarmWorkers) break
      const retiring = this.evictOneIdleWorker() ?? [...this.workers].find(w => w.closing)?.closing
      if (!retiring) throw new Error('OCEAN pool capacity accounting mismatch')
      await retiring
    }

    this.startingWorkers++
    try {
      const releaseSlot = await this.edaSlots.acquire(signal)
      try {
        const worker = await this.spawnWorker(key, sourceCdsLib, edaEnvScript, deadlineMs, signal, releaseSlot)
        this.workers.add(worker)
        return worker
      } catch (err) {
        releaseSlot()
        throw err
      }
    } finally {
      this.startingWorkers--
    }
  }

  private claimIdleWorker(w: OceanWorker): void {
    if (w.idleTimer) {
      clearTimeout(w.idleTimer)
      w.idleTimer = undefined
    }
    w.busy = true
    w.lastUsedMs = performance.now()
  }

  private evictOneIdleWorker(): Promise<void> | undefined {
    const idle = [...this.workers].filter(w => !w.busy && !w.destroyed)
    const oldest = idle.sort((a, b) => a.lastUsedMs - b.lastUsedMs)[0]
    if (!oldest) return undefined
    oldest.busy = true
    oldest.closing = this.gracefulCloseWorker(oldest, true)
    return oldest.closing
  }

  private async spawnWorker(
    key: string,
    sourceCdsLib: string,
    edaEnvScript: string | undefined,
    deadlineMs: number,
    signal: AbortSignal,
    releaseSlot: () => void,
  ): Promise<OceanWorker> {
    const id = `w-${randomBytes(6).toString('hex')}`
    const workerDir = join(this.pdkHostDir, 'workers', id)
    const scratchLibPath = join(workerDir, 'AI_SCRATCH_LIB')
    const cdsLibPath = join(workerDir, 'cds.lib')
    checkedSkill(workerDir, 'OCEAN workerDir', 'string')
    const readyToken = randomBytes(6).toString('hex')
    const bootSkill =
      await checkedLoad(this.cdfEngineIlPath, workerDir, 'novosense_cdf_engine.il', signal) +
      await checkedLoad(this.helperIlPath, workerDir, 'pdk-netlist.il', signal) +
      `printf("__NS_OK__ ${readyToken}\\n")\n` +
      `drain(poport)\n`
    signal.throwIfAborted()
    await mkdir(scratchLibPath, { recursive: true, mode: 0o700 })

    const overlayContent = [
      `SOFTINCLUDE ${sourceCdsLib}`,
      `DEFINE AI_SCRATCH_LIB ${scratchLibPath}`,
      '',
    ].join('\n')
    await writeFile(cdsLibPath, overlayContent, { encoding: 'utf8', mode: 0o600 })

    const { cmd, args } = buildEdaCommand(this.oceanBin, ['-nograph'], edaEnvScript)
    const child = spawn(cmd, args, {
      cwd: workerDir,
      env: buildScrubbedEdaEnv(),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const outputTail = new BoundedTail(16_384)
    let resolveExit!: () => void
    const exitPromise = new Promise<void>(r => { resolveExit = r })

    const worker: OceanWorker = {
      id,
      key,
      workerDir,
      cdsLibPath,
      scratchLibPath,
      child,
      busy: true,
      destroyed: false,
      lastUsedMs: performance.now(),
      outputTail,
      exitPromise,
      releaseSlot,
    }

    let lineBuf = ''
    const consume = (chunk: Buffer) => {
      outputTail.push(chunk)
      lineBuf += chunk.toString('utf8')
      const lines = lineBuf.split(/\r?\n/)
      lineBuf = lines.pop() ?? ''
      for (const line of lines) worker.onLine?.(line)
    }
    child.stdout.on('data', consume)
    child.stderr.on('data', consume)

    child.once('error', err => {
      worker.destroyed = true
      worker.onExit?.(err)
      this.workers.delete(worker)
      worker.releaseSlot()
      resolveExit()
    })
    child.once('close', (code, sig) => {
      worker.destroyed = true
      if (lineBuf) worker.onLine?.(lineBuf)
      worker.onExit?.(new Error(`OCEAN exited unexpectedly (code=${code}, signal=${sig}): ${outputTail.toString().slice(-400)}`))
      this.workers.delete(worker)
      worker.releaseSlot()
      resolveExit()
    })

    try {
      await this.sendAndAwaitSentinel(worker, bootSkill, readyToken, deadlineMs, signal)
      return worker
    } catch (err) {
      await this.destroyWorker(worker)
      throw err
    }
  }

  private sendAndAwaitSentinel(
    worker: OceanWorker,
    command: string,
    token: string,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (worker.destroyed) return Promise.reject(new Error('OCEAN worker already exited'))
    checkedSkill(command, 'OCEAN stdin')
    const okPrefix = `__NS_OK__ ${token}`
    const errPrefix = `__NS_ERR__ ${token}`

    return new Promise<void>((resolve, reject) => {
      const remainingMs = deadlineMs - performance.now()
      if (remainingMs <= 0) {
        reject(new Error('OCEAN job timed out'))
        return
      }
      if (signal.aborted) {
        reject(new Error('OCEAN job cancelled'))
        return
      }

      let settled = false
      const cleanup = () => {
        worker.onLine = undefined
        worker.onExit = undefined
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
      const finishOk = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const finishErr = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }

      const onAbort = () => finishErr(new Error('OCEAN job cancelled'))
      const timer = setTimeout(() => finishErr(new Error(`OCEAN job timed out; tail: ${worker.outputTail.toString().slice(-400)}`)), remainingMs)
      timer.unref?.()
      signal.addEventListener('abort', onAbort, { once: true })

      worker.onLine = line => {
        const trimmed = line.trim()
        if (trimmed === okPrefix || trimmed.endsWith(okPrefix)) {
          finishOk()
        } else if (trimmed.includes(errPrefix)) {
          const idx = trimmed.indexOf(errPrefix)
          const detail = trimmed.slice(idx + errPrefix.length).trim()
          finishErr(new Error(`OCEAN SKILL error: ${detail || worker.outputTail.toString().trim().split(/\r?\n/).slice(-6).join(" | ") || 'unknown error'}`))
        }
      }
      worker.onExit = err => finishErr(err)

      worker.child.stdin.write(command, err => {
        if (err) finishErr(err)
      })
    })
  }

  private returnWorkerToIdle(worker: OceanWorker): void {
    if (worker.destroyed || this.disposed) return
    worker.busy = false
    worker.lastUsedMs = performance.now()
    worker.idleTimer = setTimeout(() => {
      if (!worker.busy && !worker.destroyed) {
        worker.busy = true
        worker.closing = this.gracefulCloseWorker(worker, true)
      }
    }, this.idleTtlSec * 1000)
    worker.idleTimer.unref?.()
  }

  private async gracefulCloseWorker(worker: OceanWorker, removeDir: boolean): Promise<void> {
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer)
      worker.idleTimer = undefined
    }
    if (!worker.destroyed) {
      const exit = checkedSkill('exit()\n', 'OCEAN stdin')
      try {
        worker.child.stdin.write(exit)
        worker.child.stdin.end()
      } catch {
        // allow-silent-catch: OCEAN may have already closed its input. The exit wait and process-group timeout still run.
      }
      const timedOut = await Promise.race([
        worker.exitPromise.then(() => false),
        new Promise<boolean>(r => setTimeout(() => r(true), this.graceMs)),
      ])
      if (timedOut && worker.child.pid && !worker.destroyed) {
        await killProcessGroup(worker.child.pid, 1000)
        await Promise.race([worker.exitPromise, new Promise<void>(r => setTimeout(r, 1000))])
      }
    }
    this.workers.delete(worker)
    if (removeDir) {
      await removeScratchDirectory(worker.workerDir)
    }
  }

  private async destroyWorker(worker: OceanWorker): Promise<void> {
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer)
      worker.idleTimer = undefined
    }
    if (!worker.destroyed && worker.child.pid) {
      await killProcessGroup(worker.child.pid, this.graceMs)
      await Promise.race([worker.exitPromise, new Promise<void>(r => setTimeout(r, 1500))])
    }
    this.workers.delete(worker)
    await removeScratchDirectory(worker.workerDir)
  }

  cancelSession(sessionId: string): void {
    const cancels = this.inFlightBySession.get(sessionId)
    if (!cancels) return
    for (const fn of [...cancels]) fn()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const cancels of this.inFlightBySession.values()) {
      for (const fn of [...cancels]) fn()
    }
    await Promise.allSettled([...this.activeJobPromises])
    await Promise.allSettled([...this.workers].map(w => w.closing ?? this.gracefulCloseWorker(w, true)))
  }
}
