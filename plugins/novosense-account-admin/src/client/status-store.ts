import type { Status } from '../types'
import { errorKey, type Key } from './api'

export interface StatusSnapshot {
  status?: Status
  error?: Key
}

export interface StatusControllerOptions {
  fetchStatus(signal: AbortSignal): Promise<Status>
  onAdminChange(allowed: boolean): void
  retryDelays?: readonly number[]
}

const defaultStartupRetryDelays: readonly number[] = [250, 500, 1000, 1500, 2000]

export function createStatusController(options: StatusControllerOptions) {
  const retryDelays = options.retryDelays ?? defaultStartupRetryDelays
  const listeners = new Set<() => void>()
  let state: StatusSnapshot = {}
  let request: AbortController | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryIndex = 0
  let disposed = false

  function clearRetry() {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
  }

  function notify() {
    listeners.forEach(fn => fn())
  }

  function refresh(fromRetry = false) {
    if (disposed) return
    clearRetry()
    if (!fromRetry) retryIndex = 0
    request?.abort()
    const ctrl = request = new AbortController()
    void options.fetchStatus(ctrl.signal).then(status => {
      if (disposed || ctrl.signal.aborted) return
      retryIndex = 0
      state = { status }
      options.onAdminChange(status.isAdmin)
      notify()
    }).catch(e => {
      if (disposed || ctrl.signal.aborted) return
      const code = errorKey(e)
      if (!state.status && (code === 'forbidden' || code === 'network') && retryIndex < retryDelays.length) {
        const delay = retryDelays[retryIndex++]
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          refresh(true)
        }, delay)
        return
      }
      state = { error: code }
      options.onAdminChange(false)
      notify()
    })
  }

  return {
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    getSnapshot() {
      return state
    },
    refresh() {
      refresh(false)
    },
    dispose() {
      disposed = true
      clearRetry()
      request?.abort()
      options.onAdminChange(false)
      listeners.clear()
    },
  }
}
