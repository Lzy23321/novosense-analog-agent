import { apiPrefix, STANDALONE_SESSION_ID, standaloneRoute, type CanvasApi, type CanvasRequest, type CanvasResponse, type OpenResult } from '../shared/types.ts'
import { hostRouteUrl } from './host-route-url.ts'

export type Target = CanvasRequest<'handoff.start'>

export class ApiError extends Error {
  constructor(readonly code: string, message = code) {
    super(message)
  }
}

export function bootstrapUrl(result: OpenResult): string {
  if (!result.url) throw new ApiError('MISSING_URL')
  const url = new URL(result.url)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password ||
      url.pathname !== '/auth/bootstrap' || !url.searchParams.get('ticket')) throw new ApiError('INVALID_URL')
  return result.url
}

export async function post<Method extends keyof CanvasApi>(method: Method, body: CanvasRequest<Method>, signal?: AbortSignal): Promise<CanvasApi[Method][1]> {
  const timeout = AbortSignal.timeout(36_000)
  const scope = body.sessionId === STANDALONE_SESSION_ID ? standaloneRoute : ''
  const response = await fetch(hostRouteUrl(`${apiPrefix}/${scope}${method}`), {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout, body: JSON.stringify(body),
  })
  const envelope: CanvasResponse<Method> = await response.json().catch(() => { throw new ApiError('INVALID_RESPONSE') })
  if (envelope?.ok === false && typeof envelope.error?.code === 'string' && typeof envelope.error.message === 'string') {
    throw new ApiError(envelope.error.code, envelope.error.message)
  }
  if (!response.ok || envelope?.ok !== true || !envelope.data || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) {
    throw new ApiError('INVALID_RESPONSE')
  }
  const data = envelope.data
  const valid = method === 'roots.list' ? 'roots' in data && Array.isArray(data.roots) &&
    data.roots.every(root => typeof root?.path === 'string' && ['current', 'registered', 'home', 'custom'].includes(root.kind))
    : method === 'roots.browse' ? 'entries' in data && typeof data.path === 'string' && Array.isArray(data.entries) &&
      data.entries.every(item => typeof item?.name === 'string' && typeof item.path === 'string' && typeof item.directory === 'boolean')
    : method === 'status' ? 'instances' in data && typeof data.workspaceRoot === 'string' && Array.isArray(data.instances) &&
      (!scope || (Array.isArray(data.editors) && data.editors.every(editor => editor?.sessionId === body.sessionId &&
        typeof editor.editorInstanceId === 'string' && editor.editorInstanceId && ['main', 'tab'].includes(editor.surface))))
    : 'sessionId' in data && data.sessionId === body.sessionId && typeof data.editorInstanceId === 'string' && data.editorInstanceId &&
      (!('editorInstanceId' in body) || !body.editorInstanceId || data.editorInstanceId === body.editorInstanceId)
  if (!valid) {
    throw new ApiError('INVALID_RESPONSE')
  }
  return data
}
