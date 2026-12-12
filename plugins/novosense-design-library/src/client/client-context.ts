import type { ComponentType, ReactNode } from 'react'

/** Minimal session scope shared between BetterSidebar tabs, slots, and host API calls. */
export interface ClientSessionScope {
  readonly sessionId: string
  readonly cwd?: string
}

/** Structural mirror of DSH client locale service (`ctx.locale`). */
export interface ClientLocaleServiceLike {
  getSnapshot(): { readonly active: string }
  subscribe(listener: () => void): () => void
  register?(ns: string, locale: string, dict: Record<string, string>): () => void
}

/** Structural mirror of a session summary entry in `ctx.sessions.list`. */
export interface ClientSessionSummaryLike {
  readonly id: string
  readonly cwd?: string
}

/** Structural mirror of DSH client sessions service (`ctx.sessions`). */
export interface ClientSessionsServiceLike {
  readonly list?: {
    getSnapshot(): {
      readonly byId?: Readonly<Record<string, ClientSessionSummaryLike | undefined>>
    }
    subscribe?(listener: () => void): () => void
  }
  scope?(sessionId: string): ClientContextLike | undefined
}

/** Structural mirror of DSH client workspaces service (`ctx.workspaces`). */
export interface ClientWorkspacesServiceLike {
  readonly list?: {
    getSnapshot(): {
      readonly phase?: string
      readonly state?: string
      readonly items?: readonly {
        readonly path: string
        readonly sessionIds: readonly string[]
      }[]
    }
  }
}

/** Structural mirror of one reference chip span in `InputState.occurrences`. */
export interface DraftOccurrenceLike {
  readonly offset: number
  readonly length: number
}

/** Structural mirror of `InputState` snapshot returned by `conversation.input.for(actx).state.getSnapshot()`. */
export interface InputSnapshotLike {
  readonly draft: string
  readonly draftRev?: number
  readonly phase?: string
  readonly claim?: { readonly token: string }
  readonly occurrences?: readonly DraftOccurrenceLike[]
}

/** Structural mirror of `ReferenceInsert` accepted by `SessionInput.insertReference`. */
export interface ReferenceInsertLike {
  readonly source: string
  readonly ref: string
  readonly label: string
  readonly appearance?: 'session' | 'file' | 'folder'
  readonly clipboardText: string
}

/** Structural mirror of `TokenSpan` accepted by `SessionInput.insertReference`. */
export interface TokenSpanLike {
  readonly draftRev: number
  readonly start: number
  readonly end: number
}

/** Structural mirror of `SessionInput` (`conversation.input.for(actx)`). */
export interface SessionInputLike {
  readonly state: {
    getSnapshot(): InputSnapshotLike
  }
  insertReference?(reference: ReferenceInsertLike, span: TokenSpanLike): boolean
  setDraft?(draft: string): void
  focus?(): void
}

/** Structural mirror of `ctx.conversation`. */
export interface ClientConversationServiceLike {
  readonly input: {
    for(actx: ClientContextLike): SessionInputLike
  }
}

/** Structural mirror of `UserTextRule` for `ctx.uiConversation.userText.register`. */
export interface UserTextRuleLike<TData = unknown> {
  readonly id: string
  readonly order?: number
  match(text: string, from: number): {
    readonly id: string
    readonly start: number
    readonly end: number
    readonly data: TData
  } | undefined
}

/** Structural mirror of `ctx.uiConversation`. */
export interface ClientUiConversationServiceLike {
  readonly userText: {
    register(rule: UserTextRuleLike): () => void
  }
}

/** Structural mirror of `@` trigger candidate row for `ctx.inputTriggers`. */
export interface InputTriggerCandidateLike {
  readonly name: string
  readonly label?: string
  readonly description?: string
  readonly icon?: 'file' | 'folder' | 'session' | ComponentType<{ size?: number }>
  readonly hint?: string
  readonly section?: string
  readonly value?: string
}

/** Structural mirror of `InputTriggerSource` for `ctx.inputTriggers.registerSource`. */
export interface InputTriggerSourceLike {
  readonly trigger: '@' | '/'
  readonly name: string
  readonly order?: number
  readonly showGroupTitle?: boolean
  candidates(
    session: { readonly sessionId: string },
    req: { readonly query: string; readonly signal: AbortSignal },
  ): Promise<readonly InputTriggerCandidateLike[]>
  onPick(pick: { readonly candidate: InputTriggerCandidateLike }): {
    readonly insert: ReferenceInsertLike
  } | undefined
  openReference?(
    session: { readonly sessionId: string },
    reference: { readonly ref: string; readonly appearance?: 'session' | 'file' | 'folder' },
  ): boolean
  readonly codec: {
    clipboardText(ref: string): string
    serialize(ref: string): Promise<string>
  }
}

/** Structural mirror of `ctx.inputTriggers`. */
export interface ClientInputTriggersServiceLike {
  registerSource(source: InputTriggerSourceLike): () => void
}

/** Structural mirror of `ctx.slots`. */
export interface ClientSlotsServiceLike {
  inject(name: string, factory: () => (() => void) | Iterable<() => void>): () => void
  register(options: Record<string, unknown>, component: ComponentType<any>): () => void
}

/** Structural mirror of props passed to a BetterSidebar tab component. */
export interface BetterSidebarTabComponentProps {
  readonly ctx: unknown
  readonly scope: ClientSessionScope
  readonly visible: boolean
}

/** Structural mirror of `TabDescriptor` in `DSH-better-sidebar`. */
export interface BetterSidebarTabDescriptor {
  readonly id: string
  readonly title: string | (() => string)
  readonly description?: string | (() => string)
  readonly icon?: ReactNode | ((size: number) => ReactNode)
  readonly order?: number
  readonly single?: boolean
  readonly component: (props: BetterSidebarTabComponentProps) => ReactNode
}

/** Structural mirror of `ctx.betterSidebar`. */
export interface BetterSidebarServiceLike {
  registerTab(descriptor: BetterSidebarTabDescriptor): () => void
  openTab(
    seed: {
      readonly type: string
      readonly title?: string
      readonly id?: string
      readonly meta?: unknown
      readonly target?: 'right' | 'bottom' | 'side'
      readonly reveal?: boolean
    },
    scope?: ClientSessionScope,
  ): void
  isTabEnabled?(id: string): boolean
}

/** Minimal Cordis client context surface consumed by this plugin (no runtime DSH imports). */
export interface ClientContextLike {
  get?(name: string): unknown
  inject?(deps: readonly string[], callback: (scope: ClientContextLike) => void): unknown
  effect?(fn: () => void | (() => void), label?: string): unknown
  emit?(event: string, payload?: unknown): void
  readonly locale?: ClientLocaleServiceLike
  readonly slots?: ClientSlotsServiceLike
  readonly sessions?: ClientSessionsServiceLike
  readonly workspaces?: ClientWorkspacesServiceLike
  readonly conversation?: ClientConversationServiceLike
  readonly uiConversation?: ClientUiConversationServiceLike
  readonly inputTriggers?: ClientInputTriggersServiceLike
  readonly betterSidebar?: BetterSidebarServiceLike
}

/** Read a Cordis service safely without throwing when optional services are absent. */
export function getService<T>(ctx: ClientContextLike | undefined, name: string): T | undefined {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined) return value as T
    }
  } catch {
    // allow-silent-catch: Cordis can guard uninjected getters. Read the optional service from the context property below.
  }
  const direct = (ctx as Record<string, unknown>)[name]
  return direct as T | undefined
}
