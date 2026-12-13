import { STANDALONE_SESSION_ID as sessionId } from '../shared/types.ts'
import { post } from './api.ts'
import { CanvasClient } from './canvas-client.ts'
import type { ClientContext, Tab } from './client-context.ts'
import { errorKey, type Message } from './locales.ts'

interface WorkspaceState {
  tabs: Tab[]
  active?: string
  error?: Message
}

export class StandaloneWorkspace {
  readonly client: CanvasClient
  private state: WorkspaceState = { tabs: [] }
  private listeners = new Set<() => void>()
  private pending?: AbortController

  constructor(ctx: ClientContext) {
    this.client = new CanvasClient(ctx, {
      openTab: ({ id = crypto.randomUUID(), title, meta }) => {
        const tabs = this.state.tabs.some(tab => tab.id === id) ? this.state.tabs : [...this.state.tabs, { id, title, meta }]
        this.publish({ tabs, active: id })
      },
      updateTab: (id, patch) => {
        this.publish({ ...this.state, tabs: this.state.tabs.map(tab => tab.id === id ? { ...tab, ...patch } : tab) })
      },
    })
  }

  snapshot = () => this.state

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(state: WorkspaceState) {
    this.state = state
    for (const listener of this.listeners) listener()
  }

  select(id: string) {
    if (this.state.tabs.some(tab => tab.id === id)) this.publish({ ...this.state, active: id })
  }

  async load() {
    this.pending?.abort()
    const controller = new AbortController()
    this.pending = controller
    this.publish({ tabs: [] })
    try {
      const { editors } = await post('status', { sessionId }, controller.signal)
      if (controller.signal.aborted) return
      if (!editors.length) return this.client.create(sessionId)
      const tabs = editors.map(({ editorInstanceId, fileName, projectTitle }) => ({
        id: editorInstanceId, title: projectTitle || fileName || undefined, meta: { editorInstanceId },
      }))
      this.publish({ tabs, active: tabs[0].id })
    } catch (error) {
      if (!controller.signal.aborted) this.publish({ tabs: [], error: errorKey(error, 'loadFailed') })
    }
  }

  mount() {
    const stopTheme = this.client.listenTheme()
    void this.load()
    return () => {
      this.pending?.abort()
      stopTheme()
      this.state = { tabs: [] }
    }
  }
}
