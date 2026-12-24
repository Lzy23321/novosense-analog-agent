import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'

export type StopReason = 'cancelled' | 'stalled' | 'timed_out' | 'disposed'

export class Semaphore {
  private active = 0
  private readonly queue: Array<{ resolve: () => void; reject: (err: Error) => void }> = []

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`Invalid semaphore limit: ${limit}`)
  }

  get inUse(): number {
    return this.active
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new Error('Operation cancelled while waiting in queue')
    if (this.active < this.limit) {
      this.active += 1
      return this.makeRelease()
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        },
        reject: (err: Error) => {
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
      }
      const onAbort = () => {
        const idx = this.queue.indexOf(entry)
        if (idx >= 0) this.queue.splice(idx, 1)
        reject(new Error('Operation cancelled while waiting in queue'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.queue.push(entry)
    })
    return this.makeRelease()
  }

  private makeRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.queue.shift()
      if (next) next.resolve()
      else this.active -= 1
    }
  }
}

export function signalProcessGroup(pid: number, sig: NodeJS.Signals | 0): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(-pid, sig)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
      try {
        process.kill(pid, sig)
        return true
      } catch {
        return false
      }
    }
    return false
  }
}

export async function killProcessGroup(pid: number, graceMs = 2000): Promise<void> {
  if (!signalProcessGroup(pid, 'SIGTERM')) return
  const deadline = performance.now() + graceMs
  while (performance.now() < deadline) {
    if (!signalProcessGroup(pid, 0)) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  signalProcessGroup(pid, 'SIGKILL')
}

export class BoundedTail {
  private chunks: Buffer[] = []
  private total = 0

  constructor(private readonly maxBytes = 32_768) {}

  push(chunk: Buffer): void {
    if (chunk.length >= this.maxBytes) {
      this.chunks = [chunk.subarray(chunk.length - this.maxBytes)]
      this.total = this.maxBytes
      return
    }
    this.chunks.push(chunk)
    this.total += chunk.length
    while (this.total > this.maxBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift()!
      this.total -= dropped.length
    }
  }

  toString(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }
}

export interface ManagedProcessOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  maxWallTimeoutMs?: number
  /** Optional full stdout limit for structured protocols. Reject truncated records. */
  stdoutLimit?: number
  stallTimeoutMs?: number
  pollIntervalMs?: number
  graceMs?: number
  /** Invoked lazily only once stdout/stderr has been silent for stallTimeoutMs. Return true to reset stall timer. */
  checkExternalActivity?: () => Promise<boolean>
}

export interface ManagedProcessResult {
  exitCode: number | null
  exitSignal: NodeJS.Signals | null
  stopReason?: StopReason
  stdoutTail: string
  stderrTail: string
  elapsedMs: number
}

export interface ManagedHandle {
  readonly pid: number | undefined
  cancel(reason: StopReason): void
  readonly promise: Promise<ManagedProcessResult>
}

export function spawnManaged(
  cmd: string,
  args: readonly string[],
  opts: ManagedProcessOptions,
): ManagedHandle {
  const startMs = performance.now()
  let lastActivityMs = startMs
  let stopReason: StopReason | undefined
  let stopPromise: Promise<void> | undefined
  let checkingActivity = false
  let activityErrorReported = false

  let stdoutBytes = 0
  const stdoutTail = new BoundedTail(opts.stdoutLimit)
  const stderrTail = new BoundedTail()

  const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.end()

  const stop = (reason: StopReason): void => {
    if (stopReason !== undefined) return
    stopReason = reason
    if (child.pid) {
      stopPromise = killProcessGroup(child.pid, opts.graceMs ?? 2000)
    }
  }

  child.stdout.on('data', (chunk: Buffer) => {
    lastActivityMs = performance.now()
    if (opts.stdoutLimit && (stdoutBytes += chunk.length) > opts.stdoutLimit) {
      stop('cancelled')
      return
    }
    stdoutTail.push(chunk)
  })
  child.stderr.on('data', (chunk: Buffer) => {
    lastActivityMs = performance.now()
    stderrTail.push(chunk)
  })

  const onAbort = () => stop('cancelled')
  if (opts.signal?.aborted) stop('cancelled')
  else opts.signal?.addEventListener('abort', onAbort, { once: true })

  const maxWallMs = opts.maxWallTimeoutMs ?? 0
  const stallMs = opts.stallTimeoutMs ?? 0
  const pollMs = Math.max(25, opts.pollIntervalMs ?? 2000)

  // Single periodic monotonic ticker avoids Node's 32-bit setTimeout overflow on multi-week runs.
  const timer = (maxWallMs > 0 || stallMs > 0)
    ? setInterval(() => {
      if (stopReason !== undefined) return
      const now = performance.now()
      if (maxWallMs > 0 && now - startMs >= maxWallMs) {
        stop('timed_out')
        return
      }
      if (stallMs > 0 && now - lastActivityMs >= stallMs && !checkingActivity) {
        if (!opts.checkExternalActivity) {
          stop('stalled')
          return
        }
        checkingActivity = true
        void opts.checkExternalActivity()
          .then(active => {
            activityErrorReported = false
            if (active) lastActivityMs = performance.now()
            else if (stopReason === undefined && performance.now() - lastActivityMs >= stallMs) {
              stop('stalled')
            }
          })
          .catch(error => {
            // An unreadable activity signal cannot establish a stall. Retry on the next tick.
            if (!activityErrorReported) console.warn('[novosense-sim] External activity check failed:', error)
            activityErrorReported = true
          })
          .finally(() => { checkingActivity = false })
      }
    }, pollMs)
    : undefined
  timer?.unref?.()

  const promise = new Promise<ManagedProcessResult>((resolve, reject) => {
    let settled = false
    const finish = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      if (timer) clearInterval(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      void Promise.resolve(stopPromise).finally(() => {
        resolve({
          exitCode: code,
          exitSignal: sig,
          ...(stopReason ? { stopReason } : {}),
          stdoutTail: stdoutTail.toString(),
          stderrTail: stderrTail.toString(),
          elapsedMs: Math.round(performance.now() - startMs),
        })
      })
    }

    child.once('error', err => {
      if (settled) return
      settled = true
      if (timer) clearInterval(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.once('close', finish)
  })

  return { pid: child.pid, cancel: stop, promise }
}
