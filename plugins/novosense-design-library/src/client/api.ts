import type {
  CellsPageResult,
  SearchResult,
  ViewsResult,
  WorkspaceStatusResult,
} from '../shared/types.ts'
import {
  getService,
  type ClientContextLike,
  type ClientSessionScope,
  type ClientSessionsServiceLike,
  type ClientWorkspacesServiceLike,
} from './client-context.ts'
import { hostRouteUrl } from './host-route-url.ts'

const API_PREFIX = 'novosense-design-library/api/'

/** Wire-level error returned by the Design Library host HTTP routes. */
export class DesignLibraryApiError extends Error {
  readonly code: string
  readonly status?: number

  constructor(code: string, message: string, status?: number) {
    super(message)
    this.name = 'DesignLibraryApiError'
    this.code = code
    this.status = status
  }
}

interface ApiSuccess<T> {
  readonly ok: true
  readonly data: T
}

interface ApiFailure {
  readonly ok: false
  readonly error: {
    readonly code?: string
    readonly message?: string
  }
}

type ApiEnvelope<T> = ApiSuccess<T> | ApiFailure

/**
 * Resolve `{ sessionId, cwd }` from an explicit cwd, the client sessions snapshot,
 * or the workspace membership list.
 */
export function resolveSessionScope(
  ctx: ClientContextLike | undefined,
  sessionId: string,
  explicitCwd?: string,
): ClientSessionScope {
  if (explicitCwd !== undefined && explicitCwd !== '') {
    return { sessionId, cwd: explicitCwd }
  }
  try {
    const sessions = getService<ClientSessionsServiceLike>(ctx, 'sessions')
    const cwd = sessions?.list?.getSnapshot()?.byId?.[sessionId]?.cwd
    if (typeof cwd === 'string' && cwd !== '') {
      return { sessionId, cwd }
    }
  } catch {
    // allow-silent-catch: If the session snapshot is unavailable, the workspace list can still supply the session's cwd.
  }
  try {
    const workspaces = getService<ClientWorkspacesServiceLike>(ctx, 'workspaces')
    const snapshot = workspaces?.list?.getSnapshot()
    const match = snapshot?.items?.find(item => item.sessionIds.includes(sessionId))
    if (match?.path) {
      return { sessionId, cwd: match.path }
    }
  } catch {
    // allow-silent-catch: With neither snapshot available, the host resolves the workspace from the session ID.
  }
  return { sessionId }
}

async function postApi<T>(
  method: string,
  scope: ClientSessionScope,
  params?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const url = hostRouteUrl(`${API_PREFIX}${method}`).href
  const payload: Record<string, unknown> = {
    sessionId: scope.sessionId,
    ...(scope.cwd !== undefined && scope.cwd !== '' ? { cwd: scope.cwd } : {}),
    ...params,
  }

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new DesignLibraryApiError(
      'network_error',
      error instanceof Error ? error.message : 'Network request failed',
    )
  }

  let parsed: ApiEnvelope<T> | undefined
  try {
    parsed = (await response.json()) as ApiEnvelope<T>
  } catch {
    throw new DesignLibraryApiError(
      'invalid_response',
      `HTTP ${response.status}`,
      response.status,
    )
  }

  if (!parsed || typeof parsed !== 'object' || !('ok' in parsed)) {
    throw new DesignLibraryApiError('invalid_response', `HTTP ${response.status}`, response.status)
  }

  if (!parsed.ok) {
    throw new DesignLibraryApiError(
      parsed.error?.code ?? 'request_failed',
      parsed.error?.message ?? `HTTP ${response.status}`,
      response.status,
    )
  }

  return parsed.data
}

export interface UpdatePrefsInput {
  readonly envOverrides?: Record<string, string>
  readonly pinnedLibraries?: string[]
  readonly showInvisible?: boolean
}

export interface ListCellsInput {
  readonly library: string
  readonly query?: string
  readonly offset?: number
  readonly limit?: number
}

export interface ListViewsInput {
  readonly library: string
  readonly cell: string
}

export interface SearchCatalogInput {
  readonly query: string
  readonly scopeLibrary?: string
  readonly includeInvisible?: boolean
  readonly limit?: number
}

export const designLibraryApi = {
  workspaceStatus(scope: ClientSessionScope, signal?: AbortSignal): Promise<WorkspaceStatusResult> {
    return postApi<WorkspaceStatusResult>('workspace.status', scope, undefined, signal)
  },

  workspaceScan(scope: ClientSessionScope, signal?: AbortSignal): Promise<WorkspaceStatusResult> {
    return postApi<WorkspaceStatusResult>('workspace.scan', scope, undefined, signal)
  },

  workspaceBind(scope: ClientSessionScope, cdsLibPath: string, signal?: AbortSignal): Promise<WorkspaceStatusResult> {
    return postApi<WorkspaceStatusResult>('workspace.bind', scope, { cdsLibPath }, signal)
  },

  workspaceUnbind(scope: ClientSessionScope, signal?: AbortSignal): Promise<WorkspaceStatusResult> {
    return postApi<WorkspaceStatusResult>('workspace.unbind', scope, undefined, signal)
  },

  workspaceUpdatePrefs(
    scope: ClientSessionScope,
    prefs: UpdatePrefsInput,
    signal?: AbortSignal,
  ): Promise<WorkspaceStatusResult> {
    return postApi<WorkspaceStatusResult>('workspace.updatePrefs', scope, { ...prefs }, signal)
  },

  catalogRefresh(scope: ClientSessionScope, signal?: AbortSignal): Promise<WorkspaceStatusResult> {
    return postApi<WorkspaceStatusResult>('catalog.refresh', scope, undefined, signal)
  },

  catalogCells(
    scope: ClientSessionScope,
    input: ListCellsInput,
    signal?: AbortSignal,
  ): Promise<CellsPageResult> {
    return postApi<CellsPageResult>('catalog.cells', scope, { ...input }, signal)
  },

  catalogViews(
    scope: ClientSessionScope,
    input: ListViewsInput,
    signal?: AbortSignal,
  ): Promise<ViewsResult> {
    return postApi<ViewsResult>('catalog.views', scope, { ...input }, signal)
  },

  catalogSearch(
    scope: ClientSessionScope,
    input: SearchCatalogInput,
    signal?: AbortSignal,
  ): Promise<SearchResult> {
    return postApi<SearchResult>('catalog.search', scope, { ...input }, signal)
  },
}
