import { HUB_ERROR_CODES, MAX_PACKAGE_BYTES, ROUTE_PREFIX } from '../shared/constants'
import type {
  ApproveRequest, CorporateTier, DeletePersonalRequest, ExportResponse, ImportRequest, ProjectBindingRequest, ProjectBrowseResponse, PublishProjectRequest, RejectRequest, RestorePrevRequest,
  SetTierRequest, SharedTargetScope, SkillDetail, SkillHubSnapshot, SkillScope, SubmissionDetail,
  SubmissionSummary, SubmitRequest, ToggleRequest, UnpublishRequest,
} from '../shared/types'
import type { SessionScope } from './client-context'
import type { Key } from './locales'
import { hostRouteUrl } from './host-route-url'

type SkillKey = { scope: SkillScope; name: string }
interface ResourceFile { relPath: string; content: string; charCount: number; truncated: boolean }
interface Mutation { ok: true; revision: number }
export class RequestError extends Error {
  constructor(readonly key: Key) { super(key) }
}
function route(endpoint: string, params: Record<string, string | undefined> = {}, base?: string) {
  const url = hostRouteUrl(ROUTE_PREFIX + '/' + endpoint, base)
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') url.searchParams.set(key, value)
  return url
}
async function json<T>(url: URL, init: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin', ...init })
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null)
    if (body && typeof body === 'object' && 'code' in body) {
      const code = HUB_ERROR_CODES.find(value => value === body.code)
      if (code) throw new RequestError(code)
    }
    const key = ({ 401: 'denied', 403: 'denied', 404: 'notFound', 409: 'conflict', 400: 'invalid', 413: 'badFile', 422: 'invalid' } as Record<number, Key>)[res.status]
    throw new RequestError(key ?? (init.method === 'POST' ? 'saveError' : 'loadError'))
  }
  return await res.json() as T
}
export function createApi(session: SessionScope) {
  const get = <T,>(path: string, params: Record<string, string | undefined>, signal?: AbortSignal) =>
    json<T>(route(path, { cwd: session.cwd, ...params }), { signal })
  const post = <T,>(path: string, data: object, scoped = true) => json<T>(route(path), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(scoped ? { cwd: session.cwd, ...data } : data),
  })
  return {
    snapshot: (signal?: AbortSignal) => get<SkillHubSnapshot>('snapshot', { sessionId: session.sessionId }, signal),
    detail: (skill: SkillKey, signal?: AbortSignal) => get<SkillDetail>('detail', { scope: skill.scope, name: skill.name }, signal),
    file: (skill: SkillKey, relPath: string, signal?: AbortSignal) => get<ResourceFile>('file', { scope: skill.scope, name: skill.name, relPath }, signal),
    submission: (id: string, targetScope: SharedTargetScope, signal?: AbortSignal) =>
      get<SubmissionDetail>('submission', { id, targetScope }, signal),
    publishProject: (data: PublishProjectRequest) => post<Mutation & { publishedName: string; version: string }>('admin/publish-project', data),
    browseProject: (path?: string, signal?: AbortSignal) => get<ProjectBrowseResponse>('project-browse', { path: path || undefined, sessionId: session.sessionId }, signal),
    projectBinding: (data: ProjectBindingRequest) => post<Mutation & { path?: string; warning?: string }>('project-binding', { sessionId: session.sessionId, ...data }),
    toggle: (data: ToggleRequest) => post<Mutation & { enabled: boolean }>('toggle', data),
    submit: (data: SubmitRequest) => post<Mutation & { submission: SubmissionSummary }>('submit', data),
    approve: (data: ApproveRequest) => post<Mutation & { publishedName: string; version: string }>('review/approve', data),
    reject: (data: RejectRequest) => post<Mutation>('review/reject', data),
    tier: (data: SetTierRequest) => post<Mutation & { tier: CorporateTier; name: string }>('admin/tier', data, false),
    restore: (data: RestorePrevRequest) => post<Mutation & { name: string }>('admin/restore-prev', data),
    deletePersonal: (data: DeletePersonalRequest) => post<Mutation>('delete', { sessionId: session.sessionId, ...data }),
    unpublish: (data: UnpublishRequest) => post<Mutation>('admin/unpublish', data),
    export: (skill: SkillKey) => post<ExportResponse>('export', { scope: skill.scope, name: skill.name }),
    import: (data: ImportRequest) => post<Mutation & Pick<ImportRequest, 'target'> & { name: string }>('import', data),
  }
}
export type HubApi = ReturnType<typeof createApi>

export function subscribeEvents(onChange: () => void, base?: string): () => void {
  let stream: EventSource | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let delay = 1000
  let closed = false
  let lastRevision: number | undefined
  function reconnect() {
    stream?.close()
    stream = undefined
    if (closed || timer !== undefined) return
    timer = setTimeout(() => { timer = undefined; connect() }, delay)
    delay = Math.min(delay * 2, 30000)
  }
  function connect() {
    if (closed) return
    try {
      const source = new EventSource(route('events', {}, base))
      stream = source
      source.onopen = () => {
        if (stream !== source) return
        // A reconnect may follow a host restart or changes missed while disconnected.
        onChange()
      }
      source.addEventListener('change', event => {
        if (stream !== source) return
        delay = 1000
        let revision: number | undefined
        try {
          revision = JSON.parse((event as MessageEvent<string>).data).revision
        } catch {
          // allow-silent-catch: A change event without a readable revision still triggers a full refresh below.
        }
        if (revision !== undefined && revision === lastRevision) return
        lastRevision = revision
        onChange()
      })
      source.onerror = () => { if (stream === source) reconnect() }
    } catch { reconnect() }
  }
  const stop = () => { closed = true; stream?.close(); stream = undefined; clearTimeout(timer) }
  const onUnload = () => stop()
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', onUnload)
    window.addEventListener('beforeunload', onUnload)
  }
  connect()
  return () => {
    stop()
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', onUnload)
      window.removeEventListener('beforeunload', onUnload)
    }
  }
}

export async function downloadSkill(api: HubApi, skill: SkillKey) {
  const { filename, base64 } = await api.export(skill)
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/gzip' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  try { anchor.click() } finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
}
export function validPackage(file: File) {
  return /\.tgz$/i.test(file.name) && file.size > 0 && file.size <= MAX_PACKAGE_BYTES
}
export function readPackage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!validPackage(file)) { reject(new RequestError('badFile')); return }
    const reader = new FileReader()
    reader.onerror = reader.onabort = () => reject(new RequestError('loadError'))
    reader.onload = () => {
      const result = reader.result
      const payload = typeof result === 'string' && /^data:[^,]*;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(result)?.[1]
      if (payload && payload.length % 4 === 0) {
        resolve(payload)
        return
      }
      reject(new RequestError('loadError'))
    }
    reader.readAsDataURL(file)
  })
}
