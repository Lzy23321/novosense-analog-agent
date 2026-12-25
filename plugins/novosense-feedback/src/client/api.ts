import { API_PREFIX } from '../shared/constants.ts'
import type { Methods } from '../shared/types.ts'
import zh from '../../locale/zh.json'
import type { CopyKey } from './locales.ts'

export class RequestError extends Error {
  constructor(readonly code: CopyKey) {
    super(code)
  }
}

export function errorKey(error: unknown): CopyKey {
  return error instanceof RequestError ? error.code : 'errFailed'
}

export function routeUrl(method: string): string {
  const base = new URL(document.baseURI)
  base.search = ''
  base.hash = ''
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  return new URL(API_PREFIX.slice(1) + method, base).toString()
}

export async function callApi<K extends keyof Methods>(
  method: K,
  data: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<Methods[K]> {
  let response: Response
  try {
    response = await fetch(routeUrl(method), {
      method: 'POST',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal,
    })
  } catch (cause) {
    if (signal?.aborted) throw cause
    throw new RequestError('errNetwork')
  }
  let payload: { ok?: boolean; data?: Methods[K]; error?: { code?: string } }
  try {
    payload = await response.json()
  } catch {
    throw new RequestError('errFailed')
  }
  if (!response.ok || !payload.ok || payload.data === undefined) {
    const code = payload.error?.code
    const valid = typeof code === 'string' && code !== 'meta' && Object.hasOwn(zh, code)
    throw new RequestError(valid ? (code as CopyKey) : 'errFailed')
  }
  return payload.data
}

export interface ServerPushEvent {
  type: 'draft' | 'changed'
  draftId?: string
  sessionId?: string
}

export function subscribeEvents(onEvent: (event: ServerPushEvent) => void): () => void {
  if (typeof EventSource === 'undefined') return () => {}
  let closed = false
  let source: EventSource | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let delay = 1000

  const connect = () => {
    if (closed) return
    try {
      const es = new EventSource(routeUrl('events'), { withCredentials: true })
      source = es
      es.onopen = () => { delay = 1000 }
      es.onmessage = event => {
        if (typeof event.data !== 'string' || !event.data) return
        try {
          const parsed: unknown = JSON.parse(event.data)
          if (parsed && typeof parsed === 'object' && 'type' in parsed &&
              (parsed.type === 'draft' || parsed.type === 'changed')) {
            onEvent(parsed as ServerPushEvent)
          }
        } catch (err) {
          console.warn('novosense-feedback: ignored malformed event', err)
        }
      }
      es.onerror = () => {
        es.close()
        if (source === es) source = undefined
        if (!closed && retryTimer === undefined) {
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            connect()
          }, delay)
          delay = Math.min(delay * 2, 30_000)
        }
      }
    } catch (err) {
      console.warn('novosense-feedback: EventSource unavailable', err)
    }
  }

  connect()
  return () => {
    closed = true
    clearTimeout(retryTimer)
    source?.close()
    source = undefined
  }
}
