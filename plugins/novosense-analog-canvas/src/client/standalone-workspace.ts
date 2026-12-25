import { STANDALONE_SESSION_ID as sessionId } from '../shared/types.ts'
import { post } from './api.ts'
import { CanvasClient } from './canvas-client.ts'
import type { CanvasSessionManager } from './canvas-session-manager.ts'
import type { ClientContext, Tab } from './client-context.ts'
import type { CloseCoordinator } from './close-coordinator.ts'
import { errorKey, type Message } from './locales.ts'

export interface WorkspaceState {
  tabs: Tab[]
  active?: string
  defaultLibraryPath: string
  initialized: boolean
  empty: boolean
  error?: Message
}

export class StandaloneWorkspace {
  readonly client: CanvasClient
  private state: WorkspaceState = {
    tabs: [],
    defaultLibraryPath: '~/AnalogCanvas/.analog-canvas',
    initialized: false,
    empty: false,
  }
  private listeners = new Set<() => void>()
  private pending?: AbortController
  private mountedCount = 0
  private stopTheme?: () => void
  private stopStateSync?: () => void

  constructor(ctx: ClientContext, sessions?: CanvasSessionManager, coordinator?: CloseCoordinator) {
    this.client = new CanvasClient(ctx, {
      openTab: ({ id = crypto.randomUUID(), title, meta }) => {
        const existing = this.state.tabs.find(tab => tab.id === id || (meta?.editorInstanceId && tab.meta?.editorInstanceId === meta.editorInstanceId))
        const targetId = existing?.id ?? id
        const tabs = existing ? this.state.tabs : [...this.state.tabs, { id: targetId, title, meta }]
        this.publish({ ...this.state, tabs, active: targetId, initialized: true, empty: false, error: undefined })
      },
      updateTab: (id, patch) => {
        this.publish({ ...this.state, tabs: this.state.tabs.map(tab => tab.id === id ? { ...tab, ...patch } : tab) })
      },
    }, sessions, coordinator)
    if (sessions) {
      this.stopStateSync = sessions.onStateChange(record => {
        if (record.sessionId !== sessionId) return
        const nextTitle = record.state.projectTitle || undefined
        let changed = false
        const tabs = this.state.tabs.map(tab => {
          if (tab.id !== record.tabId && tab.meta?.editorInstanceId !== record.editorInstanceId) return tab
          if (tab.title === nextTitle) return tab
          changed = true
          return { ...tab, title: nextTitle }
        })
        if (changed) this.publish({ ...this.state, tabs })
      })
    }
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

  findTabByInstance(editorInstanceId: string) {
    return this.state.tabs.find(tab => tab.meta?.editorInstanceId === editorInstanceId)?.id
  }

  removeTab(id: string) {
    const index = this.state.tabs.findIndex(tab => tab.id === id)
    if (index === -1) return
    const tabs = this.state.tabs.filter(tab => tab.id !== id)
    const active = this.state.active === id ? (tabs[Math.min(index, tabs.length - 1)]?.id) : this.state.active
    this.publish({ ...this.state, tabs, active, initialized: true, empty: tabs.length === 0 })
  }

  async load() {
    this.pending?.abort()
    const controller = new AbortController()
    this.pending = controller
    this.publish({ ...this.state, error: undefined })
    try {
      const { editors, defaultLibraryPath } = await post('status', { sessionId }, controller.signal)
      if (controller.signal.aborted) return
      const libraryPath = defaultLibraryPath || this.state.defaultLibraryPath
      if (!editors.length) {
        this.publish({ ...this.state, defaultLibraryPath: libraryPath, initialized: true })
        this.client.create(sessionId)
        return
      }
      const tabs = editors.map(({ editorInstanceId, fileName, projectTitle }) => ({
        id: editorInstanceId, title: projectTitle || fileName || undefined, meta: { editorInstanceId },
      }))
      this.publish({
        tabs,
        active: tabs[0].id,
        defaultLibraryPath: libraryPath,
        initialized: true,
        empty: false,
      })
    } catch (error) {
      if (!controller.signal.aborted) {
        this.publish({ ...this.state, initialized: true, error: errorKey(error, 'loadFailed') })
      }
    }
  }

  mount() {
    this.mountedCount++
    if (!this.stopTheme) this.stopTheme = this.client.listenTheme()
    if (!this.state.initialized && !this.state.tabs.length) {
      void this.load()
    }
    return () => {
      this.mountedCount = Math.max(0, this.mountedCount - 1)
      this.pending?.abort()
    }
  }

  dispose() {
    this.pending?.abort()
    this.stopTheme?.()
    this.stopTheme = undefined
    this.stopStateSync?.()
    this.stopStateSync = undefined
    this.state = {
      tabs: [],
      defaultLibraryPath: '~/AnalogCanvas/.analog-canvas',
      initialized: false,
      empty: false,
    }
  }
}
