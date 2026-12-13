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
    component(props: { scope: Scope; tab: Tab; visible: boolean }): ReactNode
  }): () => void
  openTab(seed: { type: string; id?: string; title?: string; meta?: Tab['meta'] }, scope: Scope): void
  updateTab(tabId: string, patch: { meta: Tab['meta']; title?: string }, sessionId: string): void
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

interface Effects {
  effect(setup: () => () => void, label: string): void
}

type CanvasSlot =
  | { name: 'sidebar.panellist'; id: string; order: number; label(): string; locale: string }
  | { name: 'main'; key: string; locale: string }

export interface ClientContext extends Effects {
  slots: {
    inject(name: CanvasSlot['name'], setup: () => () => void): void
    register(descriptor: CanvasSlot, component: (props: { size: number }) => ReactNode): () => void
  }
  locale: LocaleService
  theme: { getTheme(): { active: { colorScheme: Theme } } }
  on(event: 'theme/change', listener: () => void): () => void
  inject(services: ['betterSidebar'], setup: (scope: Effects & { betterSidebar: Sidebar }) => void): void
}
