import type { ClvRef, WorkspaceStatusResult } from '../shared/types.ts'
import { resolveSessionScope } from './api.ts'
import {
  getService,
  type BetterSidebarServiceLike,
  type ClientContextLike,
} from './client-context.ts'

/** Tab id registered into `DSH-better-sidebar`. */
export const LIBRARY_TAB_ID = 'novosense:library-manager'

export type NavigationIntent =
  | { readonly kind: 'reveal'; readonly sessionId: string; readonly ref: ClvRef; readonly nonce: number }
  | { readonly kind: 'search'; readonly sessionId: string; readonly query: string; readonly nonce: number }
  | { readonly kind: 'open'; readonly sessionId: string; readonly nonce: number }

type NavigationListener = (intent: NavigationIntent) => void
type StatusListener = (sessionId: string, status: WorkspaceStatusResult) => void

let nextNonce = 1
const pendingBySession = new Map<string, NavigationIntent>()
const navListeners = new Set<NavigationListener>()
const statusListeners = new Set<StatusListener>()

function openSidebarTab(ctx: ClientContextLike | undefined, sessionId: string, cwd?: string): boolean {
  const sidebar = getService<BetterSidebarServiceLike>(ctx, 'betterSidebar')
  if (!sidebar || typeof sidebar.openTab !== 'function') return false
  try {
    if (typeof sidebar.isTabEnabled === 'function' && !sidebar.isTabEnabled(LIBRARY_TAB_ID)) {
      return false
    }
    sidebar.openTab({ type: LIBRARY_TAB_ID, reveal: true }, resolveSessionScope(ctx, sessionId, cwd))
    return true
  } catch (error) {
    console.warn('[novosense-design-library] failed to open sidebar tab:', error)
    return false
  }
}

function dispatchNavigation(
  ctx: ClientContextLike | undefined,
  intent: NavigationIntent,
  cwd?: string,
): boolean {
  pendingBySession.set(intent.sessionId, intent)
  const opened = openSidebarTab(ctx, intent.sessionId, cwd)
  for (const listener of navListeners) {
    try {
      listener(intent)
    } catch (error) {
      console.error('[novosense-design-library] navigation listener failed:', error)
    }
  }
  return opened || navListeners.size > 0
}

/** Open/activate the Design Library panel and reveal/expand/highlight a specific CLV target. */
export function requestRevealClv(
  ctx: ClientContextLike | undefined,
  sessionId: string,
  ref: ClvRef,
  cwd?: string,
): boolean {
  return dispatchNavigation(ctx, { kind: 'reveal', sessionId, ref, nonce: nextNonce++ }, cwd)
}

/** Open/activate the Design Library panel and populate its search bar. */
export function requestSearchClv(
  ctx: ClientContextLike | undefined,
  sessionId: string,
  query: string,
  cwd?: string,
): boolean {
  return dispatchNavigation(ctx, { kind: 'search', sessionId, query, nonce: nextNonce++ }, cwd)
}

/** Open/activate the Design Library panel without altering its current view. */
export function requestOpenLibraryPanel(
  ctx: ClientContextLike | undefined,
  sessionId: string,
  cwd?: string,
): boolean {
  return dispatchNavigation(ctx, { kind: 'open', sessionId, nonce: nextNonce++ }, cwd)
}

/** Consume and clear any queued navigation intent for `sessionId` (used on panel mount). */
export function consumePendingNavigation(sessionId: string): NavigationIntent | undefined {
  const pending = pendingBySession.get(sessionId)
  if (pending) pendingBySession.delete(sessionId)
  return pending
}

/** Subscribe to live navigation intents (returns unsubscribe). */
export function subscribeNavigation(listener: NavigationListener): () => void {
  navListeners.add(listener)
  return () => {
    navListeners.delete(listener)
  }
}

/** Broadcast an updated workspace status across panels/popovers in the same session. */
export function notifyWorkspaceStatus(sessionId: string, status: WorkspaceStatusResult): void {
  for (const listener of statusListeners) {
    try {
      listener(sessionId, status)
    } catch (error) {
      console.error('[novosense-design-library] status listener failed:', error)
    }
  }
}

/** Subscribe to cross-surface workspace status updates (e.g. QuickPicker bind -> LibraryPanel). */
export function subscribeWorkspaceStatus(listener: StatusListener): () => void {
  statusListeners.add(listener)
  return () => {
    statusListeners.delete(listener)
  }
}

/** Test helper to clear bus state between isolated unit tests. */
export function resetNavigationBus(): void {
  pendingBySession.clear()
  navListeners.clear()
  statusListeners.clear()
}
