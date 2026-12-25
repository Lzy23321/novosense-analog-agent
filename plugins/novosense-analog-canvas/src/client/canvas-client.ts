import { apiPrefix, STANDALONE_SESSION_ID, type CanvasNotice, type OpenResult } from '../shared/types.ts'
import { ApiError, post, type Target } from './api.ts'
import type { CanvasSessionManager } from './canvas-session-manager.ts'
import type { ClientContext, Sidebar } from './client-context.ts'
import type { CloseCoordinator, ExportDialogRequest, ImportDialogRequest } from './close-coordinator.ts'
import { eventSocket, type Connection } from './event-socket.ts'
import { localeCode, pluginId } from './locales.ts'

function parseEvent(data: string): CanvasNotice | undefined {
  try {
    const event = JSON.parse(data)
    if ((event?.type === 'open' || event?.type === 'focus' || event?.type === 'closed') &&
      Number.isSafeInteger(event.sequence) && event.sequence > 0 &&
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
  constructor(
    readonly ctx: ClientContext,
    readonly sidebar: Pick<Sidebar, 'openTab' | 'updateTab' | 'isTabEnabled'>,
    readonly sessions?: CanvasSessionManager,
    readonly coordinator?: CloseCoordinator,
    private readonly connection?: Connection,
  ) {}

  get theme() { return this.ctx.theme.getTheme().active.colorScheme }
  get locale() { return localeCode(this.ctx.locale) }

  listen() {
    const controller = new AbortController()
    const { signal } = controller
    const deferred = new Map<string, CanvasNotice>()
    let sequence = 0
    const reconcile = async (value: CanvasNotice) => {
      const { sessionId, editorInstanceId, sequence } = value
      const panel = this.mounted.get(editorInstanceId)
      if (panel && panel.target.sessionId !== sessionId) return
      if (!panel && globalThis.document?.hidden) {
        if (deferred.size >= 128) deferred.delete(deferred.keys().next().value!)
        deferred.set(editorInstanceId, value)
        return
      }
      try {
        const { instances, claimed } = await post('status', {
          sessionId, claim: { editorInstanceId, sequence, mounted: !!panel },
        }, signal)
        const current = instances.find(item => item.editorInstanceId === editorInstanceId && item.sessionId === sessionId)
        if (signal.aborted || claimed !== true || !current) return
        if (value.type === 'open' && !panel) this.requested.add(editorInstanceId)
        this.reveal(value)
        if (value.type === 'open' && panel && this.mounted.get(editorInstanceId) === panel && !current.handoff &&
            (current.connected === false || current.surface === 'standalone')) panel.recover()
      } catch (error) {
        if (!signal.aborted) console.warn(pluginId, 'status', error instanceof ApiError ? error.code : 'NETWORK')
      }
    }
    const flush = () => {
      if (document.hidden) return
      for (const value of deferred.values()) void reconcile(value)
      deferred.clear()
    }
    let stopSocket: (() => void) | undefined
    let stopTheme: (() => void) | undefined
    const stop = () => {
      controller.abort()
      stopSocket?.()
      stopSocket = undefined
      deferred.clear()
      stopTheme?.()
      stopTheme = undefined
      this.requested.clear()
    }
    try {
      globalThis.document?.addEventListener?.('visibilitychange', flush, { signal })
      stopSocket = eventSocket(this.connection, apiPrefix + '/ws', text => {
        const value = parseEvent(text)
        if (!value || value.sequence <= sequence) return
        sequence = value.sequence
        if (value.type === 'closed') {
          this.coordinator?.handleRemoteClosed(value.sessionId, value.editorInstanceId)
          return
        }
        if (value.sessionId === STANDALONE_SESSION_ID || this.sidebar.isTabEnabled?.(pluginId) === false) return
        void reconcile(value)
      }, () => {
        // A fresh Host can restart numbering. It replays unclaimed events in sequence order.
        sequence = 0
        deferred.clear()
      })
      stopTheme = this.listenTheme()
    } catch (error) {
      stop()
      throw error
    }
    return stop
  }

  listenTheme() {
    const controller = new AbortController()
    const { signal } = controller
    const syncAll = () => {
      for (const { target } of this.mounted.values()) {
        void post('theme', { ...target, theme: this.theme, locale: this.locale }, signal).catch(error => {
          if (!signal.aborted) console.warn(pluginId, 'theme', error instanceof ApiError ? error.code : 'NETWORK')
        })
      }
    }
    let unsubscribeTheme: (() => void) | undefined
    let unsubscribeLocale: (() => void) | undefined
    try {
      unsubscribeTheme = this.ctx.on('theme/change', syncAll)
      unsubscribeLocale = this.ctx.locale.subscribe(syncAll)
    } catch (error) {
      controller.abort()
      unsubscribeTheme?.()
      unsubscribeLocale?.()
      throw error
    }
    return () => {
      controller.abort()
      unsubscribeTheme?.()
      unsubscribeLocale?.()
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
      sessionId, theme: this.theme, locale: this.locale, ...(editorInstanceId ? { editorInstanceId } : { newInstance: true }),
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

  openProjectPicker(sessionId: string) {
    this.coordinator?.openPicker(sessionId)
  }

  openExportPicker(request: ExportDialogRequest) {
    if (this.coordinator) this.coordinator.openExport(request)
    else request.reply({ status: 'cancelled' })
  }

  async exportFile(sessionId: string, directory: string, fileName: string, bytesBase64: string, overwrite = false) {
    return post('project.export', { sessionId, directory, fileName, bytesBase64, overwrite })
  }

  openImportPicker(request: ImportDialogRequest) {
    if (this.coordinator) this.coordinator.openImport(request)
    else request.reply({ status: 'cancelled' })
  }

  async readImport(sessionId: string, paths: string[]) {
    return post('project.readImport', { sessionId, paths })
  }

  private reveal({ editorInstanceId, sessionId, title }: Target & { title: string }) {
    this.sidebar.openTab({ type: pluginId, id: `${pluginId}:${editorInstanceId}`, title, meta: { editorInstanceId } }, { sessionId })
  }

  async openExternal(sessionId: string, path: string) {
    if (this.sidebar.isTabEnabled?.(pluginId) === false) throw new ApiError('CANVAS_DISABLED')
    try {
      const result = await post('project.openExternal', { sessionId, path, theme: this.theme, locale: this.locale })
      this.reveal(result)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'FILE_CONFLICT' && error.owner && this.coordinator) {
        const handled = await this.coordinator.handleOpenConflict({
          targetSessionId: sessionId,
          path,
          owner: error.owner,
          revealLocal: (ownerSessionId, editorInstanceId, title) => {
            this.reveal({ sessionId: ownerSessionId, editorInstanceId, title })
          },
          retryOpen: async () => {
            const reopened = await post('project.openExternal', { sessionId, path, theme: this.theme, locale: this.locale })
            this.reveal(reopened)
          },
        })
        if (handled) return
      }
      throw error
    }
  }
}
