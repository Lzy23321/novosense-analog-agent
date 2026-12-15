import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const ALLOWED_CONCURRENCY = new Set([1, 2, 4])

export function normalizeConcurrency(raw) {
  if (raw === undefined || raw === null || raw === '') return 1
  const n = Number(raw)
  if (!Number.isInteger(n) || !ALLOWED_CONCURRENCY.has(n)) {
    throw Object.assign(new Error('并发度仅支持 1（串行）、2 或 4'), { status: 400 })
  }
  return n
}

export function classifyResourceClass(evalCase, effectiveFixture = null) {
  const fType = String(effectiveFixture ?? evalCase?.fixture?.type ?? 'empty')
  if (fType.startsWith('live_xvfb_') || fType === 'virtuoso_live') return 'virtuoso_gui'
  if (fType.startsWith('pdk_spectre')) return 'spectre_heavy'
  return 'light'
}

function sleepWithAbort(ms, signal) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('ABORTED'), { code: 'ABORTED' }))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error('ABORTED'), { code: 'ABORTED' }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function tryAcquireFlockOnce(lockPath) {
  return new Promise((resolve, reject) => {
    // Kernel advisory exclusive lock via flock(1). Holding process blocks on stdin EOF;
    // when released OR if parent crashes (even SIGKILL), kernel closes pipe -> flock exits -> lock released atomically!
    // Lock file is NEVER unlinked, eliminating stale-unlink and inode-replacement races completely.
    const child = spawn('flock', ['-n', '-E', '11', lockPath, 'sh', '-c', 'printf OK; read _'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let settled = false
    let buf = ''

    const release = () => {
      if (child.killed) return
      try { child.stdin.end() } catch (err) { console.warn('[eval-scheduler] flock stdin end:', err?.code || err?.message) }
      const killer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch (err) { if (err?.code !== 'ESRCH') console.warn('[eval-scheduler] flock kill:', err?.code) }
      }, 250)
      killer.unref?.()
      child.once('exit', () => clearTimeout(killer))
    }

    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8')
      if (!settled && buf.includes('OK')) {
        settled = true
        resolve(release)
      }
    })
    child.on('error', err => {
      if (!settled) {
        settled = true
        reject(err)
      }
    })
    child.on('exit', code => {
      if (!settled) {
        settled = true
        if (code === 11) resolve(null) // Busy: currently held by another live process
        else reject(new Error(`flock exited unexpectedly (code=${code})`))
      }
    })
  })
}

/**
 * Acquires a per-user kernel advisory flock for heavy/exclusive resources (virtuoso_gui, spectre_heavy).
 * Zero unlink races, zero PID-reuse bugs, automatic kernel release on process crash.
 */
export async function acquireCrossRunnerLock(resourceClass, { signal, lockDir = os.tmpdir(), pollMs = 200 } = {}) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  const lockPath = path.join(lockDir, `ns-eval-flock-u${uid}-${resourceClass}.lock`)
  // Ensure lock file exists with 0600 permissions without truncating or unlinking
  const fd = fs.openSync(lockPath, 'a', 0o600)
  fs.closeSync(fd)

  while (true) {
    if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' })
    const release = await tryAcquireFlockOnce(lockPath)
    if (release) {
      // Re-check abort immediately after acquiring lock so we never leak a lock on simultaneous cancel
      if (signal?.aborted) {
        release()
        throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' })
      }
      return release
    }
    await sleepWithAbort(pollMs, signal)
  }
}

/**
 * Resource-safe parallel scheduler for Eval Studio runs:
 * - Concurrency in {1, 2, 4}
 * - Per-resource-class caps (virtuoso_gui: 1, spectre_heavy: 1) + kernel flock across processes
 * - Same (caseId, model, variant) repeats never overlap concurrently
 * - Prefers interleaving different models to avoid single-provider RPM bursts
 * - Preserves deterministic plan order in returned results array
 * - On fatal error, cancels sibling lock-waiters immediately so nothing hangs
 */
export async function runScheduledPlan({
  items,
  concurrency = 1,
  resourceCaps = { virtuoso_gui: 1, spectre_heavy: 1 },
  useCrossRunnerLock = true,
  lockDir = os.tmpdir(),
  signal,
  executeItem,
  onItemComplete,
}) {
  const maxConc = normalizeConcurrency(concurrency)
  const pending = items.map((item, planIndex) => ({
    ...item,
    planIndex,
    jobId: item.jobId ?? `job-${planIndex + 1}`,
    resourceClass: item.resourceClass ?? 'light',
    groupKey: `${item.caseId}::${item.model}::${String(item.variant ?? 'with_skill').replaceAll('-', '_')}`,
  }))

  // Internal abort controller cascades external signal OR first fatal error to all waiting lock acquisitions
  const innerAc = new AbortController()
  const onOuterAbort = () => innerAc.abort()
  if (signal?.aborted) innerAc.abort()
  signal?.addEventListener('abort', onOuterAbort, { once: true })

  const activeResourceCounts = new Map()
  const activeGroupKeys = new Set()
  const activeModelCounts = new Map()
  let activeCount = 0
  const resultsByIndex = new Map()

  const canLaunch = entry => {
    if (activeGroupKeys.has(entry.groupKey)) return false
    const cap = resourceCaps[entry.resourceClass]
    if (cap !== undefined && (activeResourceCounts.get(entry.resourceClass) ?? 0) >= cap) return false
    return true
  }

  const pickNextIndex = () => {
    let bestIdx = -1
    let bestScore = Infinity
    for (let i = 0; i < pending.length; i += 1) {
      const entry = pending[i]
      if (!canLaunch(entry)) continue
      const modelLoad = activeModelCounts.get(entry.model) ?? 0
      const score = modelLoad * 10000 + entry.planIndex
      if (score < bestScore) {
        bestScore = score
        bestIdx = i
      }
    }
    return bestIdx
  }

  try {
    await new Promise((resolve, reject) => {
      let failed = null

      const finishIfDone = () => {
        if (failed) {
          if (activeCount === 0) reject(failed)
          return
        }
        if (innerAc.signal.aborted && activeCount === 0) {
          resolve()
          return
        }
        if (pending.length === 0 && activeCount === 0) {
          resolve()
        }
      }

      const pump = () => {
        if (failed || innerAc.signal.aborted) {
          finishIfDone()
          return
        }
        while (activeCount < maxConc && pending.length > 0) {
          const idx = pickNextIndex()
          if (idx === -1) break
          const [entry] = pending.splice(idx, 1)
          activeCount += 1
          activeGroupKeys.add(entry.groupKey)
          activeResourceCounts.set(entry.resourceClass, (activeResourceCounts.get(entry.resourceClass) ?? 0) + 1)
          activeModelCounts.set(entry.model, (activeModelCounts.get(entry.model) ?? 0) + 1)

          ;(async () => {
            let releaseLock = null
            const waitStart = Date.now()
            try {
              if (useCrossRunnerLock && entry.resourceClass !== 'light') {
                releaseLock = await acquireCrossRunnerLock(entry.resourceClass, { signal: innerAc.signal, lockDir })
              }
              const queueWaitSec = Number(((Date.now() - waitStart) / 1000).toFixed(2))
              const result = await executeItem(entry, { queueWaitSec })
              resultsByIndex.set(entry.planIndex, result)
              if (typeof onItemComplete === 'function') {
                await onItemComplete(result, entry)
              }
            } catch (err) {
              if (err?.code === 'ABORTED' && (signal?.aborted || failed)) {
                // Expected cooperative cancellation
              } else if (!failed) {
                failed = err
                innerAc.abort()
              }
            } finally {
              try { releaseLock?.() } catch (e) { console.warn('[eval-scheduler] releaseLock:', e?.message) }
              activeGroupKeys.delete(entry.groupKey)
              activeResourceCounts.set(entry.resourceClass, Math.max(0, (activeResourceCounts.get(entry.resourceClass) ?? 1) - 1))
              activeModelCounts.set(entry.model, Math.max(0, (activeModelCounts.get(entry.model) ?? 1) - 1))
              activeCount -= 1
              pump()
            }
          })()
        }
        finishIfDone()
      }

      pump()
    })
  } finally {
    signal?.removeEventListener('abort', onOuterAbort)
  }

  return [...resultsByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, res]) => res)
}
