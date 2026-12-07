import type { Methods } from '../types'
import { apiPrefix } from '../types'
import zh from '../../locale/zh.json'

export type Key = Exclude<keyof typeof zh, 'meta'>
export type Translate = (key: Key) => string
export class RequestError extends Error {
  constructor(readonly code: Key) { super(code) }
}
export function errorKey(error: unknown): Key { return error instanceof RequestError ? error.code : 'failed' }
export async function call<K extends keyof Methods>(method: K, data = {}, signal?: AbortSignal): Promise<Methods[K]> {
  const base = new URL(document.baseURI)
  base.search = ''; base.hash = ''
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  const url = new URL(apiPrefix.slice(1) + method, base)
  let response: Response
  try {
    response = await fetch(url, { method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal })
  } catch { throw new RequestError('network') }
  const payload = await response.json()
  if (!response.ok || !payload.ok) {
    const code = payload.error?.code
    throw new RequestError(typeof code === 'string' && code !== 'meta' && Object.hasOwn(zh, code) ? code as Key : 'failed')
  }
  return payload.data
}
