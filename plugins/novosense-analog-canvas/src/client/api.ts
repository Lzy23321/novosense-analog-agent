import { apiPrefix, STANDALONE_SESSION_ID, standaloneRoute, type CanvasApi, type CanvasRequest, type CanvasResponse, type FileConflictOwner, type OpenResult } from '../shared/types.ts'
import { hostRouteUrl } from './host-route-url.ts'

export type Target = CanvasRequest<'handoff.start'>

export class ApiError extends Error {
  constructor(readonly code: string, message = code, readonly owner?: FileConflictOwner) {
    super(message)
  }
}

function validConflictOwner(value: unknown): value is FileConflictOwner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.editorInstanceId === 'string' && record.editorInstanceId.length > 0 &&
    typeof record.sessionId === 'string' && record.sessionId.length > 0 &&
    (record.surface === 'sidebar' || record.surface === 'standalone') &&
    typeof record.ownerGeneration === 'number' && Number.isSafeInteger(record.ownerGeneration) && record.ownerGeneration >= 0
}

export function bootstrapUrl(result: OpenResult): string {
  if (!result.url) throw new ApiError('MISSING_URL')
  const url = new URL(result.url)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password ||
      url.pathname !== '/auth/bootstrap' || !url.searchParams.get('ticket')) throw new ApiError('INVALID_URL')
  return result.url
}

function validRoots(value: unknown): boolean {
  return Array.isArray(value) && value.every(root => typeof root?.path === 'string' && ['current', 'registered', 'home', 'custom'].includes(root.kind))
}

function validLiveState(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const state = value as Record<string, unknown>
  return typeof state.projectTitle === 'string' &&
    (state.filePath === null || typeof state.filePath === 'string') &&
    typeof state.dirty === 'boolean' &&
    typeof state.unsafe === 'boolean' &&
    typeof state.busy === 'boolean' &&
    typeof state.pendingEdits === 'boolean' &&
    typeof state.bound === 'boolean' &&
    typeof state.sequence === 'number'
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
    const owner = validConflictOwner(envelope.error.owner) ? envelope.error.owner : undefined
    throw new ApiError(envelope.error.code, envelope.error.message, owner)
  }
  if (!response.ok || envelope?.ok !== true || !envelope.data || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) {
    throw new ApiError('INVALID_RESPONSE')
  }
  const data = envelope.data
  const record = data as Record<string, unknown>
  const defaultLib = record.defaultLibrary as Record<string, unknown> | undefined
  const saveResult = record.result as Record<string, unknown> | undefined
  const valid = method === 'roots.list' ? validRoots(record.roots) &&
      (defaultLib === undefined || (typeof defaultLib?.path === 'string' && typeof defaultLib?.exists === 'boolean'))
    : method === 'roots.favorite' || method === 'roots.unfavorite' ? validRoots(record.roots)
    : method === 'roots.browse' ? typeof record.path === 'string' && Array.isArray(record.entries) &&
      record.entries.every(item => typeof item?.name === 'string' && typeof item.path === 'string' && typeof item.directory === 'boolean')
    : method === 'status' ? typeof record.workspaceRoot === 'string' && Array.isArray(record.instances) &&
      (!scope || (Array.isArray(record.editors) && record.editors.every(editor => editor?.sessionId === body.sessionId &&
        typeof editor.editorInstanceId === 'string' && editor.editorInstanceId && ['main', 'tab'].includes(editor.surface))))
    : method === 'editor.inspect' ? record.sessionId === body.sessionId &&
      record.editorInstanceId === (body as Target).editorInstanceId &&
      typeof record.ownerGeneration === 'number' && validLiveState(record.state)
    : method === 'editor.save' ? record.sessionId === body.sessionId &&
      record.editorInstanceId === (body as Target).editorInstanceId &&
      typeof saveResult?.status === 'string' && typeof saveResult?.dirty === 'boolean'
    : method === 'editor.close' ? record.sessionId === body.sessionId &&
      record.editorInstanceId === (body as Target).editorInstanceId &&
      typeof record.closed === 'boolean'
    : method === 'project.export' ? typeof record.path === 'string' && typeof record.bytes === 'number'
    : method === 'project.readImport' ? Array.isArray(record.files) &&
      record.files.every(item => typeof item?.name === 'string' && typeof item.path === 'string' && typeof item.bytesBase64 === 'string')
    : record.sessionId === body.sessionId && typeof record.editorInstanceId === 'string' && record.editorInstanceId &&
      (!('editorInstanceId' in body) || !body.editorInstanceId || record.editorInstanceId === body.editorInstanceId)
  if (!valid) {
    throw new ApiError('INVALID_RESPONSE')
  }
  return data
}
