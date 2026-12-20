import { hostRouteUrl, hostWebSocketUrl } from './host-route-url.ts'

export interface Connection {
  openWebSocket?(path: string): Pick<WebSocket, 'close' | 'addEventListener'>
  generation?: { subscribe(fn: () => void): () => void; getSnapshot(): unknown }
}

export function eventSocket(connection: Connection | undefined, path: string, receive: (text: string) => void,
  opened?: (reconnected: boolean) => void) {
  let socket: Pick<WebSocket, 'close' | 'addEventListener'> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let probe: AbortController | undefined
  let paused = false
  let stopped = false
  let attempted = false
  let delay = 500

  function retry() {
    if (stopped || paused || timer !== undefined) return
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
    if (stopped || paused || socket || probe || timer !== undefined) return
    const reconnected = attempted
    attempted = true
    try {
      const current = socket = connection?.openWebSocket?.(path) ?? new WebSocket(hostWebSocketUrl(path))
      let ready = false
      current.addEventListener('open', () => {
        if (socket !== current) return
        ready = true
        delay = 500
        opened?.(reconnected)
      })
      current.addEventListener('message', event => {
        if (socket === current && typeof event.data === 'string' && event.data.length <= 8192) receive(event.data)
      })
      // A failed browser handshake emits error followed by close. Only close owns retry.
      current.addEventListener('close', event => {
        if (socket !== current) return
        socket = undefined
        if ([1008, 4001, 4003, 4401, 4403].includes(event.code)) paused = true
        else if (!ready && event.code === 1006) void checkAdmission()
        else retry()
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'SecurityError') paused = true
      else retry()
    }
  }

  function stop() {
    stopped = true
    clearTimeout(timer)
    timer = undefined
    probe?.abort()
    probe = undefined
    const current = socket
    socket = undefined
    current?.close()
  }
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
  connect()
  return () => {
    stop()
    unsubscribe?.()
    globalThis.window?.removeEventListener?.('beforeunload', stop)
    globalThis.window?.removeEventListener?.('pagehide', stop)
    globalThis.window?.removeEventListener?.('pageshow', resume)
    globalThis.window?.removeEventListener?.('focus', resume)
  }
}
