export type Dispose = () => void

export interface DraftSnapshot {
  draft: string
  draftRev?: number
  phase?: string
  claim?: { token: string }
  occurrences?: readonly { offset: number; length: number }[]
}

export interface SessionInputHandle {
  state: { getSnapshot(): DraftSnapshot }
  setDraft?(text: string): void
  focus?(): void
}

export interface ScopedSession {
  bail?(ctx: unknown, event: 'slash/input-insert-text', request: { text: string; span: { draftRev: number; start: number; end: number } }): boolean | undefined
  emit?(event: 'slash/input-insert-text', request: { text: string; span: { draftRev: number; start: number; end: number } }): void
}

export interface SessionsService {
  scope(sessionId: string): ScopedSession | undefined
}

export interface ConversationService {
  input: {
    for(scoped: ScopedSession): SessionInputHandle | undefined
  }
}

export interface UiWorkspaceService {
  startSession(workspaceId?: string, options?: { prompt?: string; whenDraftExists?: 'keep' | 'replace' | 'append' }): void
}

export interface CommandUiService {
  register(contribution: {
    name: string
    label?: () => string
    description?: () => string
    available(session: { sessionId: string }): boolean
    ui: { kind: 'action'; run(session: { sessionId: string }): void }
  }): Dispose
}

export interface LocaleService {
  register(ns: string, lang: string, dict: Record<string, string>): Dispose
  bind(ns: string): (key: string) => string
  subscribe(listener: () => void): Dispose
  getSnapshot(): { active: string }
}

export interface SlotsService {
  inject(name: string, register: () => Dispose): Dispose
  register(
    metadata: { name: string; id?: string; key?: string; order?: number; priority?: number; locale?: string; label?: () => string },
    component: (props: Record<string, unknown>) => unknown,
  ): Dispose
}

export interface ClientContext {
  slots: SlotsService
  locale: LocaleService
  get?(name: string): unknown
  provide?(name: string, value: unknown): void
  effect(fn: () => Dispose | void): void
  on(event: string, listener: () => void): Dispose
  inject?(names: readonly string[], fn: (scope: ClientContext) => void): void
}

export function getService<T>(ctx: ClientContext, key: string): T | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get(key) as T | undefined
  }
  return undefined
}
