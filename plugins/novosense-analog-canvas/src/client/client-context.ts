import type { Connection } from './event-socket.ts'
import type { ReactNode } from 'react'
import type { Theme } from '../shared/types.ts'

export interface LocaleService {
  getSnapshot(): { active: string }
  subscribe(listener: () => void): () => void
  register(namespace: string, locale: string, messages: Record<string, string>): () => void
}

export interface Scope { sessionId: string; cwd?: string }
export interface Tab { id: string; title?: string; meta?: { editorInstanceId?: string } }
export interface ViewerProps { scope: Scope; path: string; visible?: boolean; viewerId: string }
interface Viewer {
  id: string
  title: () => string
  exts: string[]
  fetchStrategy: 'fsRead'
  detect?: (path: string) => boolean
  priority: number
  component(props: ViewerProps): ReactNode
}

export interface Sidebar {
  registerTab(descriptor: {
    id: string; order: number; multiple: boolean
    title(): string
    description(): string
    icon(size: number): ReactNode
    dedupeKey(tab: Tab): string | undefined
    onClose?(tab: Tab, scope: Scope): void
    component(props: { scope: Scope; tab: Tab; visible: boolean }): ReactNode
  }): () => void
  openTab(seed: { type: string; id?: string; title?: string; meta?: Tab['meta'] }, scope: Scope): void
  closeTab?(tabId: string, scope?: Scope): void
  updateTab(tabId: string, patch: { meta?: Tab['meta']; title?: string }, sessionId: string): void
  isTabEnabled?(id: string): boolean
  registerFileViewer?(descriptor: Viewer): () => void
  getFileViewers?(): readonly Viewer[]
  isViewerEnabled?(id: string): boolean
  registerFileAction?(descriptor: {
    id: string; label(): string; row: boolean; icon(size: number): ReactNode
    when(row: { isDir: boolean; sessionId?: string; path: string }): boolean
    run(row: { sessionId?: string; path: string; fail(message: string): void }): Promise<void>
  }): () => void
}

export interface LayoutService {
  readonly panelInfo: {
    getSnapshot(): { readonly activePanelId: string | null }
    subscribe(listener: () => void): () => void
  }
  selectPanel(panelId: string | null): void
}

export interface SidebarRightService {
  registerCloseHandler(kind: string, handler: (sessionId: string, tab: { id: string; address?: string }) => void): () => void
  readonly mounted?: {
    getSnapshot(): string | undefined
    subscribe(listener: () => void): () => void
  }
  closeIn?(sessionId: string, tabId: string): void
}

export interface SessionSummaryInfo {
  readonly id: string
  readonly displayTitle?: string
  readonly title?: string
  readonly parentId?: string
  readonly running?: boolean
}

export interface SessionsService {
  readonly list?: {
    getSnapshot(): { readonly byId?: Readonly<Record<string, SessionSummaryInfo | undefined>> }
    subscribe(listener: () => void): () => void
  }
}

export interface UiWorkspaceService {
  openSession?(target: string): void
}

interface Effects {
  effect(setup: () => () => void, label: string): void
}

type CanvasSlot =
  | { name: 'sidebar.panellist'; id: string; order: number; label(): string; locale: string }
  | { name: 'main'; key: string; locale: string }
  | { name: 'shell.overlay'; id: string; locale?: string }

export interface OptionalServices {
  connection: Connection
}

export interface ClientContext extends Effects {
  get?<K extends keyof OptionalServices>(name: K): OptionalServices[K] | undefined
  slots: {
    inject(name: CanvasSlot['name'], setup: () => () => void): void
    register(descriptor: CanvasSlot, component: (props: { size: number }) => ReactNode): () => void
  }
  locale: LocaleService
  theme: { getTheme(): { active: { colorScheme: Theme } } }
  on(event: 'theme/change', listener: () => void): () => void
  inject(services: ['betterSidebar'], setup: (scope: Effects & { betterSidebar: Sidebar }) => void): void
  inject(services: ['layout'], setup: (scope: Effects & { layout: LayoutService }) => void): void
  inject(services: ['sidebarRight'], setup: (scope: Effects & { sidebarRight: SidebarRightService }) => void): void
  inject(services: ['sessions'], setup: (scope: Effects & { sessions: SessionsService }) => void): void
  inject(services: ['uiWorkspace'], setup: (scope: Effects & { uiWorkspace: UiWorkspaceService }) => void): void
}

export function getOptionalService<K extends keyof OptionalServices>(
  ctx: Pick<ClientContext, 'get'> | undefined,
  name: K,
): OptionalServices[K] | undefined {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  return ctx.get(name)
}
