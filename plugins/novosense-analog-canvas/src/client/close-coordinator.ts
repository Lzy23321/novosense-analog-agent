import { STANDALONE_SESSION_ID, type EditorSaveResult } from '../shared/types.ts'
import { ApiError, post } from './api.ts'
import type { CanvasSessionManager, CanvasSessionRecord } from './canvas-session-manager.ts'
import { errorKey, type Message } from './locales.ts'

export interface PromptItem {
  editorInstanceId: string
  sessionId: string
  tabId: string
  projectTitle: string
  filePath: string | null
  defaultLibraryPath: string
  bound: boolean
  error?: Message
  customError?: string
}

export type GuardPrompt =
  | {
    kind: 'leave-main'
    items: PromptItem[]
    projectNames: Record<string, string>
    busy: boolean
  }
  | {
    kind: 'close-tab'
    origin: 'main' | 'sidebar'
    item: PromptItem
    projectName: string
    busy: boolean
  }

export interface ToastItem {
  id: string
  message: Message
  detail?: string
  tone: 'info' | 'warning' | 'error'
}

export interface PickerRequest {
  sessionId: string
}

export interface ExportDialogRequest {
  sessionId: string
  suggestedName: string
  mediaType: string
  bytesBase64: string
  reply: (result: { status: 'saved' | 'cancelled' | 'error'; path?: string; error?: string }) => void
}

export interface ImportDialogRequest {
  sessionId: string
  accept: string[]
  multiple: boolean
  label: string
  reply: (result: { status: 'selected'; files: Array<{ name: string; bytesBase64: string }> } | { status: 'cancelled' } | { status: 'error'; error?: string }) => void
}

export interface OverlayState {
  prompt: GuardPrompt | null
  picker: PickerRequest | null
  exportDialog: ExportDialogRequest | null
  importDialog: ImportDialogRequest | null
  toasts: ToastItem[]
}

export interface CoordinatorHooks {
  removeMainTab(tabId: string): void
  focusMainTab(tabId: string): void
  returnToMainPanel(): void
  reopenSidebarTab(sessionId: string, editorInstanceId: string, title?: string): void
}

function saveResultError(result: EditorSaveResult): { key?: Message; custom?: string } {
  switch (result.status) {
    case 'conflict': return { key: 'saveConflict' }
    case 'pending-edits': return { key: 'savePendingEdits' }
    case 'busy': return { key: 'saveBusy' }
    default: return result.message ? { custom: result.message } : { key: 'saveFailed' }
  }
}

function toPromptItem(record: CanvasSessionRecord): PromptItem {
  return {
    editorInstanceId: record.editorInstanceId,
    sessionId: record.sessionId,
    tabId: record.tabId,
    projectTitle: record.state.projectTitle || '',
    filePath: record.state.filePath,
    defaultLibraryPath: record.defaultLibraryPath || (record.sessionId === STANDALONE_SESSION_ID ? '~/AnalogCanvas/.analog-canvas' : '.analog-canvas'),
    bound: record.state.bound,
  }
}

export class CloseCoordinator {
  private state: OverlayState = { prompt: null, picker: null, exportDialog: null, importDialog: null, toasts: [] }
  private listeners = new Set<() => void>()
  private activeCloses = new Set<string>()
  private pendingCloses: Array<{ editorInstanceId: string; origin: 'main' | 'sidebar' }> = []
  private toastTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private sessions: CanvasSessionManager, private hooks: CoordinatorHooks) {}

  snapshot = () => this.state

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(patch: Partial<OverlayState>) {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  pushToast(message: Message, tone: ToastItem['tone'] = 'info', detail?: string) {
    const id = crypto.randomUUID()
    this.publish({ toasts: [...this.state.toasts, { id, message, detail, tone }].slice(-4) })
    const timer = setTimeout(() => this.dismissToast(id), tone === 'info' ? 4000 : 6000)
    this.toastTimers.set(id, timer)
  }

  dismissToast(id: string) {
    const timer = this.toastTimers.get(id)
    if (timer) clearTimeout(timer)
    this.toastTimers.delete(id)
    if (this.state.toasts.some(item => item.id === id)) {
      this.publish({ toasts: this.state.toasts.filter(item => item.id !== id) })
    }
  }

  openPicker(sessionId: string) {
    this.publish({ picker: { sessionId } })
  }

  closePicker() {
    if (this.state.picker) this.publish({ picker: null })
  }

  openExport(request: ExportDialogRequest) {
    if (this.state.exportDialog) {
      this.state.exportDialog.reply({ status: 'cancelled' })
    }
    this.publish({ exportDialog: request })
  }

  closeExport(result: { status: 'saved' | 'cancelled' | 'error'; path?: string; error?: string } = { status: 'cancelled' }) {
    const current = this.state.exportDialog
    if (!current) return
    this.publish({ exportDialog: null })
    current.reply(result)
  }

  openImport(request: ImportDialogRequest) {
    if (this.state.importDialog) {
      this.state.importDialog.reply({ status: 'cancelled' })
    }
    this.publish({ importDialog: request })
  }

  closeImport(result: { status: 'selected'; files: Array<{ name: string; bytesBase64: string }> } | { status: 'cancelled' } | { status: 'error'; error?: string } = { status: 'cancelled' }) {
    const current = this.state.importDialog
    if (!current) return
    this.publish({ importDialog: null })
    current.reply(result)
  }

  private async inspectLatest(record: CanvasSessionRecord) {
    try {
      const response = await post('editor.inspect', {
        sessionId: record.sessionId,
        editorInstanceId: record.editorInstanceId,
      })
      record.ownerGeneration = response.ownerGeneration
      this.sessions.updateState(record.editorInstanceId, response.state)
      return response.state
    } catch (error) {
      console.warn('novosense-analog-canvas', 'editor.inspect', error)
      return record.state
    }
  }

  private pumpNextClose() {
    if (this.state.prompt || !this.pendingCloses.length) return
    const next = this.pendingCloses.shift()!
    void this.processClose(next.editorInstanceId, next.origin)
  }

  async handleMainPanelLeave() {
    if (this.state.prompt || this.activeCloses.size > 0) return
    const candidates = this.sessions.list(STANDALONE_SESSION_ID).filter(item => !item.detached)
    if (!candidates.length) return
    const dirtyItems: PromptItem[] = []
    for (const record of candidates) {
      const live = await this.inspectLatest(record)
      if (live.dirty || live.unsafe || live.pendingEdits) dirtyItems.push(toPromptItem(record))
    }
    if (!dirtyItems.length || this.state.prompt || this.activeCloses.size > 0) return
    const projectNames: Record<string, string> = {}
    for (const item of dirtyItems) {
      if (!item.bound) projectNames[item.editorInstanceId] = item.projectTitle
    }
    this.publish({ prompt: { kind: 'leave-main', items: dirtyItems, projectNames, busy: false } })
  }

  dismissLeavePrompt() {
    if (this.state.prompt?.kind !== 'leave-main') return
    this.publish({ prompt: null })
    this.pumpNextClose()
  }

  returnToCanvasFromPrompt() {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'leave-main') return
    const first = prompt.items[0]
    this.publish({ prompt: null })
    if (first) this.hooks.focusMainTab(first.tabId)
    this.hooks.returnToMainPanel()
    this.pumpNextClose()
  }

  setPromptProjectName(editorInstanceId: string, name: string) {
    const prompt = this.state.prompt
    if (!prompt) return
    if (prompt.kind === 'close-tab' && prompt.item.editorInstanceId === editorInstanceId) {
      this.publish({ prompt: { ...prompt, projectName: name } })
    } else if (prompt.kind === 'leave-main') {
      this.publish({ prompt: { ...prompt, projectNames: { ...prompt.projectNames, [editorInstanceId]: name } } })
    }
  }

  async saveFromLeavePrompt() {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'leave-main' || prompt.busy) return
    this.publish({ prompt: { ...prompt, busy: true } })
    const remaining: PromptItem[] = []
    let hadWarning = false
    for (const item of prompt.items) {
      const requestedName = !item.bound ? prompt.projectNames[item.editorInstanceId]?.trim() : undefined
      try {
        const { result } = await post('editor.save', {
          sessionId: item.sessionId,
          editorInstanceId: item.editorInstanceId,
          ...(requestedName ? { projectName: requestedName } : {}),
        })
        if (result.status === 'saved' && !result.dirty) {
          const record = this.sessions.get(item.editorInstanceId)
          if (record) {
            this.sessions.updateState(item.editorInstanceId, {
              ...record.state,
              dirty: false,
              unsafe: false,
              filePath: result.filePath ?? record.state.filePath,
              projectTitle: result.projectTitle ?? record.state.projectTitle,
              bound: !!(result.filePath ?? record.state.filePath),
              sequence: record.state.sequence + 1,
            })
          }
          if (result.warning) hadWarning = true
        } else {
          const err = saveResultError(result)
          remaining.push({ ...item, error: err.key, customError: err.custom })
        }
      } catch (error) {
        remaining.push({ ...item, error: errorKey(error, 'saveFailed') })
      }
    }
    if (!remaining.length) {
      this.publish({ prompt: null })
      this.pushToast(hadWarning ? 'savedWithWarning' : 'savedToast', hadWarning ? 'warning' : 'info')
      this.pumpNextClose()
    } else {
      this.publish({ prompt: { ...prompt, items: remaining, busy: false } })
    }
  }

  async requestCloseByTab(sessionId: string, tabId: string, origin: 'main' | 'sidebar', knownInstanceId?: string) {
    const record = (knownInstanceId ? this.sessions.get(knownInstanceId) : undefined) ?? this.sessions.findByTab(sessionId, tabId)
    if (!record) {
      if (origin === 'main') this.hooks.removeMainTab(tabId)
      return
    }
    await this.requestClose(record.editorInstanceId, origin)
  }

  async requestClose(editorInstanceId: string, origin: 'main' | 'sidebar') {
    if (this.activeCloses.has(editorInstanceId)) return
    const record = this.sessions.get(editorInstanceId)
    if (!record) return
    if (record.detached) {
      if (origin === 'main') this.hooks.removeMainTab(record.tabId)
      this.sessions.destroySession(editorInstanceId)
      return
    }
    this.activeCloses.add(editorInstanceId)
    if (this.state.prompt) {
      this.pendingCloses.push({ editorInstanceId, origin })
      return
    }
    await this.processClose(editorInstanceId, origin)
  }

  private async processClose(editorInstanceId: string, origin: 'main' | 'sidebar') {
    const record = this.sessions.get(editorInstanceId)
    if (!record) {
      this.activeCloses.delete(editorInstanceId)
      this.pumpNextClose()
      return
    }
    try {
      const live = await this.inspectLatest(record)
      if (!live.dirty && !live.unsafe && !live.pendingEdits) {
        const closed = await this.finalizeClose(record, origin, false)
        if (closed) this.pumpNextClose()
        return
      }
      if (this.state.prompt) {
        this.pendingCloses.push({ editorInstanceId, origin })
        return
      }
      const item = toPromptItem(record)
      this.publish({
        prompt: {
          kind: 'close-tab',
          origin,
          item,
          projectName: item.projectTitle,
          busy: false,
        },
      })
    } catch (error) {
      this.activeCloses.delete(editorInstanceId)
      this.pushToast(errorKey(error, 'closeFailed'), 'error')
      if (origin === 'sidebar') {
        this.hooks.reopenSidebarTab(record.sessionId, record.editorInstanceId, record.state.projectTitle || undefined)
      }
      this.pumpNextClose()
    }
  }

  private async finalizeClose(record: CanvasSessionRecord, origin: 'main' | 'sidebar', force: boolean): Promise<boolean> {
    try {
      await post('editor.close', {
        sessionId: record.sessionId,
        editorInstanceId: record.editorInstanceId,
        ...(force ? { force: true } : {}),
        ...(record.ownerGeneration !== undefined ? { expectedGeneration: record.ownerGeneration } : {}),
      })
    } catch (error) {
      if (error instanceof ApiError && error.code === 'UNSAVED_CHANGES' && !force) {
        const item = toPromptItem(record)
        this.publish({ prompt: { kind: 'close-tab', origin, item, projectName: item.projectTitle, busy: false } })
        return false
      }
      throw error
    }
    this.sessions.destroySession(record.editorInstanceId)
    if (origin === 'main') this.hooks.removeMainTab(record.tabId)
    this.activeCloses.delete(record.editorInstanceId)
    return true
  }

  async saveAndClosePrompt() {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'close-tab' || prompt.busy) return
    const record = this.sessions.get(prompt.item.editorInstanceId)
    if (!record) {
      this.publish({ prompt: null })
      this.activeCloses.delete(prompt.item.editorInstanceId)
      this.pumpNextClose()
      return
    }
    this.publish({ prompt: { ...prompt, busy: true, item: { ...prompt.item, error: undefined, customError: undefined } } })
    const requestedName = !prompt.item.bound ? prompt.projectName.trim() : undefined
    try {
      const { result } = await post('editor.save', {
        sessionId: record.sessionId,
        editorInstanceId: record.editorInstanceId,
        ...(requestedName ? { projectName: requestedName } : {}),
      })
      if (result.status !== 'saved' || result.dirty) {
        const err = saveResultError(result)
        this.publish({
          prompt: {
            ...prompt,
            busy: false,
            item: { ...prompt.item, error: err.key, customError: err.custom },
          },
        })
        return
      }
      const closed = await this.finalizeClose(record, prompt.origin, false)
      if (!closed) return
      this.publish({ prompt: null })
      this.pushToast(result.warning ? 'savedWithWarning' : 'savedToast', result.warning ? 'warning' : 'info')
      this.pumpNextClose()
    } catch (error) {
      this.publish({
        prompt: {
          ...prompt,
          busy: false,
          item: { ...prompt.item, error: errorKey(error, 'saveFailed') },
        },
      })
    }
  }

  async discardAndClosePrompt() {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'close-tab' || prompt.busy) return
    const record = this.sessions.get(prompt.item.editorInstanceId)
    if (!record) {
      this.publish({ prompt: null })
      this.activeCloses.delete(prompt.item.editorInstanceId)
      this.pumpNextClose()
      return
    }
    this.publish({ prompt: { ...prompt, busy: true } })
    try {
      const closed = await this.finalizeClose(record, prompt.origin, true)
      if (closed) {
        this.publish({ prompt: null })
        this.pumpNextClose()
      }
    } catch (error) {
      this.publish({
        prompt: {
          ...prompt,
          busy: false,
          item: { ...prompt.item, error: errorKey(error, 'closeFailed') },
        },
      })
    }
  }

  continueEditingPrompt() {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'close-tab' || prompt.busy) return
    const { item, origin } = prompt
    this.publish({ prompt: null })
    this.activeCloses.delete(item.editorInstanceId)
    if (origin === 'sidebar') {
      this.hooks.reopenSidebarTab(item.sessionId, item.editorInstanceId, item.projectTitle || undefined)
    } else {
      this.hooks.focusMainTab(item.tabId)
    }
    this.pumpNextClose()
  }

  dispose() {
    for (const timer of this.toastTimers.values()) clearTimeout(timer)
    this.toastTimers.clear()
    this.activeCloses.clear()
    this.pendingCloses = []
    this.listeners.clear()
  }
}
