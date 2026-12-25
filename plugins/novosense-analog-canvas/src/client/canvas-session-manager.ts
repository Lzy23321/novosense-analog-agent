import { STANDALONE_SESSION_ID, type EditorLiveState } from '../shared/types.ts'
import { listenEditorBridge, postBridgeReply } from './editor-bridge.ts'

export type EntrySurface = 'main' | 'sidebar'

export interface CanvasSessionRecord {
  editorInstanceId: string
  sessionId: string
  tabId: string
  entrySurface: EntrySurface
  url?: string
  defaultLibraryPath?: string
  detached: boolean
  ownerGeneration?: number
  createdAt: number
  lastActiveAt: number
  state: EditorLiveState
  iframe: HTMLIFrameElement | null
  stopBridge?: () => void
}

export interface ExportBridgeRequest {
  requestId: string
  suggestedName: string
  mediaType: string
  bytesBase64: string
  reply: (result: { status: 'saved' | 'cancelled' | 'error'; path?: string; error?: string }) => void
}

export interface ImportBridgeRequest {
  requestId: string
  accept: string[]
  multiple: boolean
  label: string
  reply: (result: { status: 'selected'; files: Array<{ name: string; bytesBase64: string }> } | { status: 'cancelled' } | { status: 'error'; error?: string }) => void
}

export interface AttachCallbacks {
  onReturn: () => void
  onOpenProject: () => void
  onNewCanvas: () => void
  onExportFile?: (request: ExportBridgeRequest) => void
  onImportFile?: (request: ImportBridgeRequest) => void
}

const initialState = (title = ''): EditorLiveState => ({
  projectTitle: title,
  filePath: null,
  dirty: false,
  unsafe: false,
  busy: false,
  pendingEdits: false,
  bound: false,
  sequence: 0,
})

function safeMove(target: HTMLElement, node: HTMLElement): boolean {
  if (node.parentElement === target) return true
  if (!node.isConnected) {
    target.appendChild(node)
    return true
  }
  const moveBefore = (target as HTMLElement & { moveBefore?(child: Node, before: Node | null): void }).moveBefore
  if (typeof moveBefore === 'function' && target.isConnected && node.ownerDocument === target.ownerDocument) {
    try {
      moveBefore.call(target, node, null)
      return true
    } catch (error) {
      console.warn('novosense-analog-canvas', 'moveBefore', error)
    }
  }
  // Never cross-parent appendChild a connected iframe: that reloads the consumed one-time bootstrap URL.
  return false
}

export class CanvasSessionManager {
  private sessions = new Map<string, CanvasSessionRecord>()
  private tabIndex = new Map<string, string>()
  private listeners = new Set<() => void>()
  private stateListeners = new Set<(record: CanvasSessionRecord) => void>()
  private parkContainer: HTMLElement | null = null
  private version = 0

  snapshot = () => this.version

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  onStateChange(listener: (record: CanvasSessionRecord) => void) {
    this.stateListeners.add(listener)
    return () => { this.stateListeners.delete(listener) }
  }

  private emit() {
    this.version++
    for (const listener of this.listeners) listener()
  }

  private tabKey(sessionId: string, tabId: string) {
    return `${sessionId}::${tabId}`
  }

  setParkContainer(element: HTMLElement | null) {
    this.parkContainer = element
    if (!element) return
    for (const session of this.sessions.values()) {
      if (session.iframe && !session.iframe.isConnected) {
        element.appendChild(session.iframe)
      }
    }
  }

  get(editorInstanceId: string) {
    return this.sessions.get(editorInstanceId)
  }

  findByTab(sessionId: string, tabId: string) {
    const id = this.tabIndex.get(this.tabKey(sessionId, tabId))
    return id ? this.sessions.get(id) : undefined
  }

  list(sessionId?: string) {
    const all = [...this.sessions.values()]
    return sessionId ? all.filter(item => item.sessionId === sessionId) : all
  }

  dirtySessions(sessionId?: string) {
    return this.list(sessionId).filter(item => !item.detached && (item.state.dirty || item.state.unsafe || item.state.pendingEdits))
  }

  hasAnyDirty() {
    return this.dirtySessions().length > 0
  }

  touch(editorInstanceId: string, now = Date.now()) {
    const record = this.sessions.get(editorInstanceId)
    if (!record) return
    record.lastActiveAt = now
  }

  touchSession(sessionId: string, now = Date.now()) {
    for (const record of this.sessions.values()) {
      if (record.sessionId === sessionId) record.lastActiveAt = now
    }
  }

  backgroundDirtySessions(excludeSessions: ReadonlySet<string>) {
    return this.list().filter(item =>
      !excludeSessions.has(item.sessionId) &&
      !item.detached &&
      (item.state.dirty || item.state.unsafe || item.state.pendingEdits),
    )
  }

  register(input: {
    editorInstanceId: string
    sessionId: string
    tabId: string
    url?: string
    defaultLibraryPath?: string
    detached?: boolean
    title?: string
    filePath?: string | null
    dirty?: boolean
    ownerGeneration?: number
  }): CanvasSessionRecord {
    const now = Date.now()
    const existing = this.sessions.get(input.editorInstanceId)
    const entrySurface: EntrySurface = input.sessionId === STANDALONE_SESSION_ID ? 'main' : 'sidebar'
    if (existing) {
      existing.lastActiveAt = now
      if (existing.tabId !== input.tabId) {
        this.tabIndex.delete(this.tabKey(existing.sessionId, existing.tabId))
        existing.tabId = input.tabId
      }
      if (input.url !== undefined) existing.url = input.url
      if (input.defaultLibraryPath !== undefined) existing.defaultLibraryPath = input.defaultLibraryPath
      if (input.detached !== undefined) existing.detached = input.detached
      if (input.ownerGeneration !== undefined) existing.ownerGeneration = input.ownerGeneration
      if (input.title && !existing.state.projectTitle) existing.state = { ...existing.state, projectTitle: input.title }
      if (input.filePath !== undefined && existing.state.sequence === 0) {
        existing.state = { ...existing.state, filePath: input.filePath, bound: !!input.filePath }
      }
      if (input.dirty !== undefined && existing.state.sequence === 0) {
        existing.state = { ...existing.state, dirty: input.dirty }
      }
      this.tabIndex.set(this.tabKey(existing.sessionId, existing.tabId), existing.editorInstanceId)
      this.emit()
      return existing
    }
    const record: CanvasSessionRecord = {
      editorInstanceId: input.editorInstanceId,
      sessionId: input.sessionId,
      tabId: input.tabId,
      entrySurface,
      url: input.url,
      defaultLibraryPath: input.defaultLibraryPath,
      detached: input.detached ?? false,
      ownerGeneration: input.ownerGeneration,
      createdAt: now,
      lastActiveAt: now,
      state: {
        ...initialState(input.title ?? ''),
        filePath: input.filePath ?? null,
        bound: !!input.filePath,
        dirty: input.dirty ?? false,
      },
      iframe: null,
    }
    this.sessions.set(input.editorInstanceId, record)
    this.tabIndex.set(this.tabKey(record.sessionId, record.tabId), record.editorInstanceId)
    this.emit()
    return record
  }

  updateState(editorInstanceId: string, state: EditorLiveState) {
    const record = this.sessions.get(editorInstanceId)
    if (!record) return
    if (state.sequence < record.state.sequence && state.sequence !== 0) return
    record.state = state
    for (const listener of this.stateListeners) listener(record)
    this.emit()
  }

  setDetached(editorInstanceId: string, detached: boolean, url?: string) {
    const record = this.sessions.get(editorInstanceId)
    if (!record) return
    record.detached = detached
    if (url !== undefined) record.url = url
    this.emit()
  }

  attachFrame(editorInstanceId: string, hostEl: HTMLElement, url: string, title: string, callbacks: AttachCallbacks) {
    const record = this.sessions.get(editorInstanceId)
    if (!record) return null
    let frame = record.iframe
    const needFresh = !frame || frame.dataset.canvasUrl !== url
    if (needFresh) {
      record.stopBridge?.()
      frame?.remove()
      frame = hostEl.ownerDocument.createElement('iframe')
      frame.className = 'ns-canvas-frame'
      frame.title = title
      frame.referrerPolicy = 'origin'
      frame.dataset.canvasUrl = url
      frame.dataset.instanceId = editorInstanceId
      frame.src = url
      record.iframe = frame
      record.url = url
      hostEl.appendChild(frame)
    } else if (frame) {
      frame.title = title
      frame.hidden = false
      safeMove(hostEl, frame)
    }
    record.stopBridge?.()
    if (frame?.contentWindow) {
      const sourceWindow = frame.contentWindow
      record.stopBridge = listenEditorBridge(sourceWindow, url, editorInstanceId, message => {
        if (message.type === 'return-to-sidebar') callbacks.onReturn()
        else if (message.type === 'open-project') callbacks.onOpenProject()
        else if (message.type === 'new-canvas') callbacks.onNewCanvas()
        else if (message.type === 'export-file') {
          const reply = (result: { status: 'saved' | 'cancelled' | 'error'; path?: string; error?: string }) => {
            postBridgeReply(sourceWindow, url, editorInstanceId, { type: 'export-file-result', requestId: message.requestId, ...result })
          }
          if (callbacks.onExportFile) {
            callbacks.onExportFile({
              requestId: message.requestId,
              suggestedName: message.suggestedName,
              mediaType: message.mediaType,
              bytesBase64: message.bytesBase64,
              reply,
            })
          } else {
            reply({ status: 'cancelled' })
          }
        }
        else if (message.type === 'import-file') {
          const reply: ImportBridgeRequest['reply'] = result => {
            postBridgeReply(sourceWindow, url, editorInstanceId, { type: 'import-file-result', requestId: message.requestId, ...result })
          }
          if (callbacks.onImportFile) {
            callbacks.onImportFile({
              requestId: message.requestId,
              accept: message.accept,
              multiple: message.multiple,
              label: message.label,
              reply,
            })
          } else {
            reply({ status: 'cancelled' })
          }
        }
        else if (message.type === 'state') {
          if (message.ownerGeneration !== undefined) record.ownerGeneration = message.ownerGeneration
          this.updateState(editorInstanceId, message.state)
        }
      })
    }
    return frame
  }

  parkFrame(editorInstanceId: string, currentHostEl: HTMLElement | null) {
    const record = this.sessions.get(editorInstanceId)
    if (!record?.iframe) return
    if (currentHostEl && record.iframe.parentElement !== currentHostEl) return
    if (this.parkContainer && this.parkContainer.isConnected) {
      safeMove(this.parkContainer, record.iframe)
    }
  }

  destroySession(editorInstanceId: string) {
    const record = this.sessions.get(editorInstanceId)
    if (!record) return
    record.stopBridge?.()
    record.iframe?.remove()
    record.iframe = null
    this.tabIndex.delete(this.tabKey(record.sessionId, record.tabId))
    this.sessions.delete(editorInstanceId)
    this.emit()
  }

  dispose() {
    for (const id of [...this.sessions.keys()]) this.destroySession(id)
    this.parkContainer = null
    this.listeners.clear()
    this.stateListeners.clear()
  }

  listenBeforeUnload() {
    if (typeof window === 'undefined') return () => {}
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!this.hasAnyDirty()) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }
}
