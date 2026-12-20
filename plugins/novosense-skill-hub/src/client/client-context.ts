import type { Connection } from './event-socket.ts'
import type { ComponentType, ReactNode } from 'react'

type Dispose = () => void
export interface SessionScope { sessionId: string; cwd?: string }
export interface LocaleService {
  register(ns: string, lang: string, dictionary: Record<string, string>): Dispose
  getSnapshot(): { active: string }
  subscribe(listener: () => void): Dispose
}
export interface Slots {
  inject(name: string, setup: () => Dispose): Dispose
  register<P extends object>(options: { name: string; id: string; order?: number; label?: () => string }, component: ComponentType<P>): Dispose
}
interface Sidebar {
  registerTab(options: {
    id: string; title: () => string; description?: () => string; icon: (size: number) => ReactNode; order: number; single: boolean
    component(props: { scope: SessionScope; visible: boolean }): ReactNode
  }): Dispose
}
export interface Draft {
  draft: string
  draftRev?: number
  phase?: string
  claim?: { token: string }
  occurrences?: readonly { offset: number; length: number }[]
}
interface Services {
  connection?: Connection
  locale: LocaleService
  slots: Slots
  betterSidebar: Sidebar
  sessions: {
    scope(id: string): ClientContext | undefined
    list?: {
      getSnapshot(): { byId?: Record<string, { cwd?: string } | undefined> }
      subscribe(listener: () => void): Dispose
    }
  }
  conversation: { input: { for(scope: ClientContext): {
    state: { getSnapshot(): Draft }; setDraft?(text: string): void; focus?(): void
  } } }
}
export interface ClientContext extends Partial<Services> {
  get?(name: string): unknown
  effect(setup: () => Dispose, label?: string): unknown
  inject?(deps: string[], callback: (ctx: ClientContext) => void): unknown
  emit?(event: string, data: unknown): void
  bail?(scope: ClientContext, event: string, data: unknown): unknown
}
export function service<K extends keyof Services>(ctx: ClientContext, key: K): Services[K] | undefined {
  let injected: unknown
  try {
    injected = ctx.get?.(key)
  } catch {
    // allow-silent-catch: The host may expose this optional service only through the direct context property below.
  }
  if (injected !== undefined) return injected as Services[K]
  try { return (ctx as Partial<Services>)[key] } catch { return undefined }
}
