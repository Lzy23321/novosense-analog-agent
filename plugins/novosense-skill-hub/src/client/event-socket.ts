import { ROUTE_PREFIX } from '../shared/constants'
import { hostRouteUrl, hostWebSocketUrl } from './host-route-url.ts'

export interface Connection {
  openWebSocket?(path: string): Pick<WebSocket, 'close' | 'addEventListener'>
  generation?: { subscribe(fn: () => void): () => void; getSnapshot(): unknown }
}

export function panelEvents(connection?: Connection) {
  const path = '/' + ROUTE_PREFIX + '/ws'
  const listeners = new Set<(baseline?: number) => void>()
  let disposed = false
  let lastRevision: number | undefined
  let socket: Pick<WebSocket, 'close' | 'addEventListener'> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let probe: AbortController | undefined
  let paused = false
  let stopped = false
  let attempted = false
  let delay = 500

  function retry() {
    if (!listeners.size || stopped || paused || timer !== undefined) return
    const wait = Math.min(30_000, Math.round(delay * (1 + Math.random() * 0.25)))
    delay = Math.min(30_000, delay * 2)
    timer = setTimeout(() => { timer = undefined; connect() }, wait)
  }

  // Browsers hide the upgrade's HTTP status behind close code 1006.
  async function checkAdmission() {
    const controller = probe = new AbortController()
    try {
      const response = await fetch(hostRouteUrl(path), {
        credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      })
      if (!controller.signal.aborted && [401, 403].includes(response.status)) paused = true
    } catch (error) {
      // A blocked origin cannot heal through retries. Network failures can.
      if (!controller.signal.aborted && error instanceof DOMException && error.name === 'SecurityError') paused = true
    } finally {
      if (probe === controller) { probe = undefined; retry() }
    }
  }

  function connect() {
    if (!listeners.size || stopped || paused || socket || probe || timer !== undefined) return
    const reconnected = attempted
    attempted = true
    try {
      const current = socket = connection?.openWebSocket?.(path) ?? new WebSocket(hostWebSocketUrl(path))
      let ready = false
      current.addEventListener('open', () => {
        if (socket !== current) return
        ready = true
        delay = 500
        lastRevision = undefined
        if (reconnected) listeners.forEach(listener => listener())
      })
      current.addEventListener('message', event => {
        if (socket !== current || typeof event.data !== 'string' || event.data.length > 128) return
        let revision: number
        try { revision = JSON.parse(event.data)?.revision } catch { return }
        if (!Number.isSafeInteger(revision) || revision < 0 || revision === lastRevision) return
        const baseline = lastRevision === undefined
        lastRevision = revision
        if (!baseline) listeners.forEach(listener => listener())
        else if (!reconnected) listeners.forEach(listener => listener(revision))
      })
      // A failed browser handshake emits error followed by close. Only close owns retry.
      current.addEventListener('close', event => {
        if (socket !== current) return
        socket = undefined
        if ([1008, 4001, 4003, 4401, 4403].includes(event.code)) paused = true
        else if (listeners.size && !ready && event.code === 1006) void checkAdmission()
        else retry()
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'SecurityError') paused = true
      else retry()
    }
  }

  function disconnect() {
    clearTimeout(timer)
    timer = undefined
    probe?.abort()
    probe = undefined
    const current = socket
    socket = undefined
    current?.close()
  }
  function stop() { stopped = true; disconnect() }
  function resume() {
    if (!stopped) return
    stopped = false
    connect()
  }
  const generation = connection?.generation
  const unsubscribe = generation?.subscribe(() => {
    if (paused && generation.getSnapshot()) { paused = false; connect() }
  })
  globalThis.window?.addEventListener?.('beforeunload', stop)
  globalThis.window?.addEventListener?.('pagehide', stop)
  globalThis.window?.addEventListener?.('pageshow', resume)
  // A dirty editor can cancel navigation after beforeunload has already fired.
  globalThis.window?.addEventListener?.('focus', resume)
  function subscribe(listener: (baseline?: number) => void) {
    if (disposed) return () => {}
    if (!listeners.size) {
      clearTimeout(timer)
      timer = undefined
    }
    listeners.add(listener)
    connect()
    return () => {
      if (!listeners.delete(listener) || listeners.size) return
      // Reuse the retry timer for the grace period. Hidden panels never reconnect.
      clearTimeout(timer)
      timer = setTimeout(() => {
        disconnect()
        attempted = false
        delay = 500
        paused = false
      }, 1000)
    }
  }
  function dispose() {
    disposed = true
    listeners.clear()
    stop()
    unsubscribe?.()
    globalThis.window?.removeEventListener?.('beforeunload', stop)
    globalThis.window?.removeEventListener?.('pagehide', stop)
    globalThis.window?.removeEventListener?.('pageshow', resume)
    globalThis.window?.removeEventListener?.('focus', resume)
  }
  return { subscribe, dispose }
}
