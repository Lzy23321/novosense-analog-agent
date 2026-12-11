import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { buildEdaCommand } from './paths.ts'
import { BoundedTail, killProcessGroup, Semaphore } from './process.ts'

const DEFAULT_CDF_ENGINE_IL = fileURLToPath(new URL('../templates/novosense_cdf_engine.il', import.meta.url))
const DEFAULT_HELPER_IL = fileURLToPath(new URL('../templates/pdk-netlist.il', import.meta.url))

export interface OceanPoolOptions {
  userSimDir: string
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

function escapeSkillString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')
}

export function resolveIdleTtlSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NOVOSENSE_OCEAN_IDLE_TTL_SEC?.trim()
  if (!raw) return 3600
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return 3600
  return Math.floor(parsed)
}

export class OceanPool {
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

  constructor(private readonly opts: OceanPoolOptions) {
    this.maxEdaProcs = opts.maxEdaProcs ?? 5
    this.idleTtlSec = opts.idleTtlSec ?? resolveIdleTtlSec()
    this.maxWarmWorkers = this.idleTtlSec > 0 ? Math.max(1, this.maxEdaProcs - 1) : this.maxEdaProcs
    this.oceanBin = opts.oceanBin ?? 'ocean'
    this.cdfEngineIlPath = opts.cdfEngineIlPath ?? DEFAULT_CDF_ENGINE_IL
    this.helperIlPath = opts.helperIlPath ?? DEFAULT_HELPER_IL
    this.graceMs = opts.graceMs ?? 2000
    this.edaSlots = new Semaphore(this.maxEdaProcs)
  }

  get workerCount(): number {
    return this.workers.size
  }

  get warmWorkerCap(): number {
    return this.maxWarmWorkers
  }

  async acquireSiSlot(signal?: AbortSignal): Promise<() => void> {
    if (this.disposed) throw new Error('OceanPool is shutting down')
    if (this.edaSlots.inUse >= this.maxEdaProcs) {
      await this.evictOneIdleWorker()
    }
    return await this.edaSlots.acquire(signal)
  }

  async runJob<T>(params: {
    sessionId: string
    cdsLibPath: string
    edaEnvScript?: string
    timeoutMs: number
    signal?: AbortSignal
    buildJobSkill: (ctx: OceanJobContext, token: string) => Promise<{ jobIlPath: string }>
    afterOcean: (ctx: OceanJobContext, remainingMs: number, signal: AbortSignal) => Promise<T>
  }): Promise<T> {
    if (this.disposed) throw new Error('OceanPool is shutting down')

    let canonicalCds = params.cdsLibPath
    try { canonicalCds = realpathSync(params.cdsLibPath) } catch { /* keep given path */ }
    const key = `${canonicalCds}::${params.edaEnvScript ?? ''}`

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

    const deadlineMs = performance.now() + params.timeoutMs
    let worker: OceanWorker | undefined
    let destroyOnFinally = false

    try {
      worker = await this.checkoutWorker(key, canonicalCds, params.edaEnvScript, deadlineMs, jobController.signal)
      const jobCtx: OceanJobContext = {
        workerDir: worker.workerDir,
        cdsLibPath: worker.cdsLibPath,
        scratchLibPath: worker.scratchLibPath,
      }
      const token = randomBytes(8).toString('hex')
      const { jobIlPath } = await params.buildJobSkill(jobCtx, token)

      await this.sendAndAwaitSentinel(
        worker,
        `load("${escapeSkillString(jobIlPath)}")\n`,
        token,
        deadlineMs,
        jobController.signal,
      )

      if (this.idleTtlSec <= 0) {
        await this.gracefulCloseWorker(worker, false)
        const remaining = Math.max(1000, Math.floor(deadlineMs - performance.now()))
        const result = await params.afterOcean(jobCtx, remaining, jobController.signal)
        await rm(worker.workerDir, { recursive: true, force: true }).catch(() => undefined)
        worker = undefined
        return result
      }

      const remaining = Math.max(1000, Math.floor(deadlineMs - performance.now()))
      return await params.afterOcean(jobCtx, remaining, jobController.signal)
    } catch (err) {
      destroyOnFinally = true
      throw err
    } finally {
      params.signal?.removeEventListener('abort', onParentAbort)
      sessionSet.delete(cancelJob)
      if (sessionSet.size === 0) this.inFlightBySession.delete(params.sessionId)

      if (worker) {
        if (destroyOnFinally || this.disposed || jobController.signal.aborted) {
          await this.destroyWorker(worker)
        } else {
          this.returnWorkerToIdle(worker)
        }
      }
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
    for (const w of this.workers) {
      if (!w.busy && !w.destroyed && w.key === key) {
        this.claimIdleWorker(w)
        return w
      }
    }

    if (this.workers.size >= this.maxWarmWorkers) {
      await this.evictOneIdleWorker(key)
    }

    const remainingForAcquire = deadlineMs - performance.now()
    if (remainingForAcquire <= 0) throw new Error('Timed out waiting for an available OCEAN slot')
    const slotTimeout = new AbortController()
    const waitTimer = setTimeout(() => slotTimeout.abort(new Error('Timed out waiting for an OCEAN slot')), remainingForAcquire)
    waitTimer.unref?.()
    let releaseSlot: () => void
    try {
      releaseSlot = await this.edaSlots.acquire(AbortSignal.any([signal, slotTimeout.signal]))
    } finally {
      clearTimeout(waitTimer)
    }

    for (const w of this.workers) {
      if (!w.busy && !w.destroyed && w.key === key) {
        releaseSlot()
        this.claimIdleWorker(w)
        return w
      }
    }

    try {
      return await this.spawnWorker(key, sourceCdsLib, edaEnvScript, deadlineMs, signal, releaseSlot)
    } catch (err) {
      releaseSlot()
      throw err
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

  private async evictOneIdleWorker(preferNotKey?: string): Promise<boolean> {
    let candidate: OceanWorker | undefined
    for (const w of this.workers) {
      if (w.busy || w.destroyed) continue
      const betterKey = preferNotKey && w.key !== preferNotKey
      const candBetterKey = preferNotKey && candidate && candidate.key !== preferNotKey
      if (
        !candidate ||
        (betterKey && !candBetterKey) ||
        (Boolean(betterKey) === Boolean(candBetterKey) && w.lastUsedMs < candidate.lastUsedMs)
      ) {
        candidate = w
      }
    }
    if (!candidate) return false
    candidate.busy = true
    if (candidate.idleTimer) {
      clearTimeout(candidate.idleTimer)
      candidate.idleTimer = undefined
    }
    await this.gracefulCloseWorker(candidate, true)
    return true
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
    const workerDir = join(this.opts.userSimDir, 'pdk_netlist', 'workers', id)
    const scratchLibPath = join(workerDir, 'AI_SCRATCH_LIB')
    const cdsLibPath = join(workerDir, 'cds.lib')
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

    this.workers.add(worker)
    try {
      const readyToken = randomBytes(6).toString('hex')
      const bootSkill =
        `load("${escapeSkillString(this.cdfEngineIlPath)}")\n` +
        `load("${escapeSkillString(this.helperIlPath)}")\n` +
        `printf("__NS_OK__ ${readyToken}\\n")\n` +
        `drain(poport)\n`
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
        void this.gracefulCloseWorker(worker, true)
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
      try {
        worker.child.stdin.write('exit()\n')
        worker.child.stdin.end()
      } catch {
        // Ignore write error on closing stdin.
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
      await rm(worker.workerDir, { recursive: true, force: true }).catch(() => undefined)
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
    await rm(worker.workerDir, { recursive: true, force: true }).catch(() => undefined)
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
    await Promise.allSettled([...this.workers].map(w => this.gracefulCloseWorker(w, true)))
  }
}
