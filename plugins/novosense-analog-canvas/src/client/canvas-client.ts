import { apiPrefix, STANDALONE_SESSION_ID, type CanvasEvent, type OpenResult } from '../shared/types.ts'
import { ApiError, post, type Target } from './api.ts'
import type { ClientContext, Sidebar } from './client-context.ts'
import { hostRouteUrl } from './host-route-url.ts'
import { pluginId } from './locales.ts'

function parseEvent(data: string): CanvasEvent | undefined {
  try {
    const event = JSON.parse(data)
    if ((event?.type === 'open' || event?.type === 'focus') &&
      typeof event.editorInstanceId === 'string' && event.editorInstanceId &&
      typeof event.sessionId === 'string' && event.sessionId && typeof event.title === 'string') {
      return event
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
}

export class CanvasClient {
  private mounted = new Map<string, { target: Target; recover: () => void }>()
  private requested = new Set<string>()
  constructor(readonly ctx: ClientContext, readonly sidebar: Pick<Sidebar, 'openTab' | 'updateTab' | 'isTabEnabled'>) {}

  get theme() { return this.ctx.theme.getTheme().active.colorScheme }

  listen() {
    const controller = new AbortController()
    const { signal } = controller
    const source = new EventSource(hostRouteUrl(`${apiPrefix}/events`))
    source.addEventListener('message', event => {
      const value = parseEvent(event.data)
      if (!value || value.sessionId === STANDALONE_SESSION_ID || this.sidebar.isTabEnabled?.(pluginId) === false) return
      const panel = this.mounted.get(value.editorInstanceId)
      if (panel && panel.target.sessionId !== value.sessionId) return
      if (value.type === 'open' && !panel) this.requested.add(value.editorInstanceId)
      this.reveal(value)
      if (value.type !== 'open' || !panel) return
      void post('status', { sessionId: value.sessionId }, signal).then(({ instances }) => {
        const current = instances.find(item => item.editorInstanceId === value.editorInstanceId && item.sessionId === value.sessionId)
        if (!signal.aborted && this.mounted.get(value.editorInstanceId) === panel && current && !current.handoff &&
            (current.connected === false || current.surface === 'standalone')) panel.recover()
      }).catch(error => {
        if (!signal.aborted) console.warn(pluginId, 'status', error instanceof ApiError ? error.code : 'NETWORK')
      })
    }, { signal })
    const stopTheme = this.listenTheme()
    return () => {
      controller.abort()
      source.close()
      stopTheme()
      this.requested.clear()
    }
  }

  listenTheme() {
    const controller = new AbortController()
    const { signal } = controller
    const unsubscribe = this.ctx.on('theme/change', () => {
      for (const { target } of this.mounted.values()) {
        void post('theme', { ...target, theme: this.theme }, signal).catch(error => {
          if (!signal.aborted) console.warn(pluginId, 'theme', error instanceof ApiError ? error.code : 'NETWORK')
        })
      }
    })
    return () => {
      controller.abort()
      unsubscribe()
      this.mounted.clear()
    }
  }

  watch(target: Target, recover: () => void) {
    const panel = { target, recover }
    this.mounted.set(target.editorInstanceId, panel)
    return () => {
      if (this.mounted.get(target.editorInstanceId) === panel) this.mounted.delete(target.editorInstanceId)
    }
  }

  async open(sessionId: string, editorInstanceId: string | undefined, signal: AbortSignal): Promise<OpenResult> {
    const result = await post('open', {
      sessionId, theme: this.theme, ...(editorInstanceId ? { editorInstanceId } : { newInstance: true }),
    }, signal)
    signal.throwIfAborted()
    const requested = this.requested.delete(result.editorInstanceId)
    if (requested && result.surface === 'standalone' && !result.url && !result.handoff) {
      return post('handoff.return', { sessionId, editorInstanceId: result.editorInstanceId }, signal)
    }
    return result
  }

  create(sessionId: string) {
    this.sidebar.openTab({ type: pluginId, id: crypto.randomUUID() }, { sessionId })
  }

  private reveal({ editorInstanceId, sessionId, title }: Target & { title: string }) {
    this.sidebar.openTab({ type: pluginId, id: `${pluginId}:${editorInstanceId}`, title, meta: { editorInstanceId } }, { sessionId })
  }

  async openExternal(sessionId: string, path: string) {
    if (this.sidebar.isTabEnabled?.(pluginId) === false) throw new ApiError('CANVAS_DISABLED')
    const result = await post('project.openExternal', { sessionId, path, theme: this.theme })
    this.reveal(result)
  }
}
