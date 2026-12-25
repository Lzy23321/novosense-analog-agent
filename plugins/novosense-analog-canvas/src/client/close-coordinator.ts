import { STANDALONE_SESSION_ID, type EditorSaveResult, type FileConflictOwner } from '../shared/types.ts'
import { ApiError, post } from './api.ts'
import {
  BackgroundPresence,
  DIRTY_BACKGROUND_PROMPT_THRESHOLD,
  MAX_BACKGROUND_CANVASES,
  STUCK_LOADING_TIMEOUT_MS,
  type PeerCandidate,
} from './background-presence.ts'
import type { CanvasSessionManager, CanvasSessionRecord } from './canvas-session-manager.ts'
import { errorKey, type Message } from './locales.ts'

export { DIRTY_BACKGROUND_PROMPT_THRESHOLD, MAX_BACKGROUND_CANVASES, STUCK_LOADING_TIMEOUT_MS }

const EXPECTED_EVICT_REFUSALS = new Set([
  'UNSAVED_CHANGES', 'EDITOR_BUSY', 'HANDOFF_BUSY', 'INSTANCE_STALE',
  'EDITOR_DISCONNECTED', 'STANDALONE_ACTIVE', 'EDITOR_PAIRED', 'INSTANCE_NOT_FOUND',
])

export interface PromptItem {
  editorInstanceId: string
  sessionId: string
  tabId: string
  ownerGeneration?: number
  projectTitle: string
  filePath: string | null
  defaultLibraryPath: string
  bound: boolean
  sourceLabel?: string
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
    kind: 'background-dirty'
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
  | {
    kind: 'conflict-move'
    owner: FileConflictOwner
    targetSessionId: string
    path: string
    filePath: string | null
    sourceLabel?: string
    sourceKind: 'main' | 'session'
    inCurrentPage: boolean
    dirty: boolean
    bound: boolean
    paired: boolean
    agentBusy: boolean
    standaloneActive: boolean
    projectTitle: string
    projectName: string
    defaultLibraryPath: string
    canNavigateSource: boolean
    busy: boolean
    error?: Message
    customError?: string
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
  closeSidebarTab?(sessionId: string, tabId: string): void
  navigateToSession?(sessionId: string): void
  describeSession?(sessionId: string): string | undefined
  isSessionRunning?(sessionId: string): boolean
  getForegroundSessionId?(): string | null
  findMainTabByInstance?(editorInstanceId: string): string | undefined
}

export interface ConflictOpenRequest {
  targetSessionId: string
  path: string
  owner: FileConflictOwner
  revealLocal(sessionId: string, editorInstanceId: string, title: string): void
  retryOpen(): Promise<void>
}

function saveResultError(result: EditorSaveResult): { key?: Message; custom?: string } {
  switch (result.status) {
    case 'conflict': return { key: 'saveConflict' }
    case 'pending-edits': return { key: 'savePendingEdits' }
    case 'busy': return { key: 'saveBusy' }
    default: return result.message ? { custom: result.message } : { key: 'saveFailed' }
  }
}

function toPromptItem(record: CanvasSessionRecord, sourceLabel?: string, ownerGeneration?: number): PromptItem {
  const gen = ownerGeneration ?? record.ownerGeneration
  return {
    editorInstanceId: record.editorInstanceId,
    sessionId: record.sessionId,
    tabId: record.tabId,
    ...(gen !== undefined ? { ownerGeneration: gen } : {}),
    projectTitle: record.state.projectTitle || '',
    filePath: record.state.filePath,
    defaultLibraryPath: record.defaultLibraryPath || (record.sessionId === STANDALONE_SESSION_ID ? '~/AnalogCanvas/.analog-canvas' : '.analog-canvas'),
    bound: record.state.bound,
    ...(sourceLabel ? { sourceLabel } : {}),
  }
}

function defaultTitleFromPath(path: string): string {
  const base = path.split('/').filter(Boolean).at(-1) || path
  return base.endsWith('.icproj.json') ? base.slice(0, -'.icproj.json'.length) : base
}

export class CloseCoordinator {
  private state: OverlayState = { prompt: null, picker: null, exportDialog: null, importDialog: null, toasts: [] }
  private listeners = new Set<() => void>()
  private activeCloses = new Set<string>()
  private evicting = new Set<string>()
  private pendingCloses: Array<{ editorInstanceId: string; origin: 'main' | 'sidebar' }> = []
  private toastTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private conflictRetry?: () => Promise<void>
  private presence: BackgroundPresence
  private reconcileQueued = false
  private reconciling = false
  private reconcileAgain = false
  private dirtyCheckQueued = false
  private checkingDirty = false
  private lastDismissedDirtyCount = 0
  private disposed = false

  private hasActiveModal(ignorePicker = false): boolean {
    return Boolean(this.state.prompt || (!ignorePicker && this.state.picker) || this.state.exportDialog || this.state.importDialog)
  }

  constructor(private sessions: CanvasSessionManager, private hooks: CoordinatorHooks) {
    this.presence = new BackgroundPresence({
      onPeersChanged: () => this.scheduleReconcile(),
      onRemoteClosed: (sessionId, editorInstanceId) => this.handleRemoteClosed(sessionId, editorInstanceId),
      getSnapshot: () => {
        const localFg = this.hooks.getForegroundSessionId?.() ?? null
        const foregroundSet = this.presence.liveForegroundSessions(localFg)
        return { foregroundSessionId: localFg, candidates: this.localEvictableCandidates(foregroundSet) }
      },
    })
  }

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
    } else if (prompt.kind === 'conflict-move' && prompt.owner.editorInstanceId === editorInstanceId) {
      this.publish({ prompt: { ...prompt, projectName: name } })
    } else if (prompt.kind === 'leave-main' || prompt.kind === 'background-dirty') {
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
    if (this.activeCloses.has(editorInstanceId) || this.evicting.has(editorInstanceId)) return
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
    this.presence.broadcastClosed(record.sessionId, record.editorInstanceId)
    this.presence.publish()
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

  private isCleanEvictable(record: CanvasSessionRecord, foregroundSet: ReadonlySet<string>): boolean {
    if (foregroundSet.has(record.sessionId)) return false
    if (record.detached) return false
    if (this.activeCloses.has(record.editorInstanceId) || this.evicting.has(record.editorInstanceId)) return false
    if (record.ownerGeneration === undefined) return false
    if (record.state.sequence <= 0) return false
    if (record.state.dirty || record.state.unsafe || record.state.pendingEdits || record.state.busy) return false
    if (this.hooks.isSessionRunning?.(record.sessionId)) return false
    return true
  }

  private localEvictableCandidates(foregroundSet: ReadonlySet<string>): PeerCandidate[] {
    const list: PeerCandidate[] = []
    for (const record of this.sessions.list()) {
      if (this.isCleanEvictable(record, foregroundSet)) {
        list.push({ editorInstanceId: record.editorInstanceId, sessionId: record.sessionId, lastActiveAt: record.lastActiveAt })
      }
    }
    return list
  }

  private removeClosedLocally(record: CanvasSessionRecord, broadcast = true) {
    // Destroy session record BEFORE removing UI tab so close handlers become clean no-ops.
    const { editorInstanceId, sessionId, tabId } = record
    this.sessions.destroySession(editorInstanceId)
    this.activeCloses.delete(editorInstanceId)
    if (sessionId === STANDALONE_SESSION_ID) {
      const resolvedTabId = this.hooks.findMainTabByInstance?.(editorInstanceId) ?? tabId
      this.hooks.removeMainTab(resolvedTabId)
    } else {
      this.hooks.closeSidebarTab?.(sessionId, tabId)
    }
    if (broadcast) this.presence.broadcastClosed(sessionId, editorInstanceId)
  }

  handleRemoteClosed(sessionId: string, editorInstanceId: string) {
    if (this.disposed) return
    const record = this.sessions.get(editorInstanceId)
    if (record) {
      this.removeClosedLocally(record, false)
    } else if (sessionId === STANDALONE_SESSION_ID) {
      const tabId = this.hooks.findMainTabByInstance?.(editorInstanceId)
      if (tabId) this.hooks.removeMainTab(tabId)
    }
    const prompt = this.state.prompt
    if (prompt?.kind === 'close-tab' && prompt.item.editorInstanceId === editorInstanceId) {
      this.publish({ prompt: null })
      this.pumpNextClose()
    } else if ((prompt?.kind === 'leave-main' || prompt?.kind === 'background-dirty') &&
        prompt.items.some(item => item.editorInstanceId === editorInstanceId)) {
      const remaining = prompt.items.filter(item => item.editorInstanceId !== editorInstanceId)
      this.publish({ prompt: remaining.length ? { ...prompt, items: remaining } : null })
      if (!remaining.length) this.pumpNextClose()
    } else if (prompt?.kind === 'conflict-move' && prompt.owner.editorInstanceId === editorInstanceId && !prompt.busy) {
      this.conflictRetry = undefined
      this.publish({ prompt: null })
      this.pumpNextClose()
    }
    this.presence.publish()
  }

  notifyForegroundChange(nextForeground: string | null, previousForeground?: string | null) {
    if (this.disposed) return
    if (nextForeground) this.sessions.touchSession(nextForeground)
    this.presence.publish()
    this.scheduleReconcile()
    if (nextForeground !== previousForeground) {
      this.scheduleDirtyCheck()
    }
  }

  onSessionStateChange(record: CanvasSessionRecord) {
    if (this.disposed) return
    if (record.sessionId === (this.hooks.getForegroundSessionId?.() ?? null)) {
      this.sessions.touch(record.editorInstanceId)
    }
    this.presence.publish()
    this.scheduleReconcile()
    this.scheduleDirtyCheck()
  }

  onSessionsListChange() {
    if (this.disposed) return
    this.presence.publish()
    this.scheduleReconcile()
    this.scheduleDirtyCheck()
  }

  scheduleReconcile() {
    if (this.disposed || this.reconcileQueued) return
    this.reconcileQueued = true
    queueMicrotask(() => {
      this.reconcileQueued = false
      if (!this.disposed) void this.reconcileBackground()
    })
  }

  private scheduleDirtyCheck() {
    if (this.disposed || this.dirtyCheckQueued) return
    this.dirtyCheckQueued = true
    queueMicrotask(() => {
      this.dirtyCheckQueued = false
      if (!this.disposed) void this.checkBackgroundDirtyPrompt()
    })
  }

  private isZombieCandidate(record: CanvasSessionRecord, foregroundSet: ReadonlySet<string>, now: number): boolean {
    if (foregroundSet.has(record.sessionId)) return false
    if (record.detached) return false
    if (this.activeCloses.has(record.editorInstanceId) || this.evicting.has(record.editorInstanceId)) return false
    if (this.hooks.isSessionRunning?.(record.sessionId)) return false
    if (record.state.sequence !== 0) return false
    if (record.state.dirty || record.state.unsafe || record.state.pendingEdits || record.state.busy) return false
    return now - record.createdAt >= STUCK_LOADING_TIMEOUT_MS
  }

  async reconcileBackground(now = Date.now()) {
    if (this.disposed) return
    if (this.reconciling) {
      this.reconcileAgain = true
      return
    }
    this.reconciling = true
    try {
      do {
        this.reconcileAgain = false
        if (this.disposed || this.hasActiveModal()) break
        const foregroundSet = this.presence.liveForegroundSessions(this.hooks.getForegroundSessionId?.() ?? null, now)

        const zombies = this.sessions.list().filter(record => this.isZombieCandidate(record, foregroundSet, now))
        for (const zombie of zombies) {
          if (this.disposed || this.hasActiveModal()) break
          await this.cleanupStuckZombie(zombie)
        }

        const liveFg = this.presence.liveForegroundSessions(this.hooks.getForegroundSessionId?.() ?? null, Date.now())
        const localCandidates = this.localEvictableCandidates(liveFg)
        const overflow = this.presence.overflowCandidates(localCandidates, liveFg, MAX_BACKGROUND_CANVASES)
        let evictedAny = false
        for (const item of overflow) {
          if (this.disposed || this.hasActiveModal()) break
          const record = this.sessions.get(item.editorInstanceId)
          if (!record) continue
          const freshFg = this.presence.liveForegroundSessions(this.hooks.getForegroundSessionId?.() ?? null, Date.now())
          if (!this.isCleanEvictable(record, freshFg)) continue
          if (await this.evictRecord(record)) evictedAny = true
        }
        if (evictedAny) this.presence.publish()
      } while (this.reconcileAgain && !this.disposed && !this.hasActiveModal())
    } finally {
      this.reconciling = false
    }
  }

  private async cleanupStuckZombie(record: CanvasSessionRecord) {
    if (this.evicting.has(record.editorInstanceId)) return
    this.evicting.add(record.editorInstanceId)
    try {
      const { instances } = await post('status', { sessionId: record.sessionId })
      const liveFg = this.presence.liveForegroundSessions(this.hooks.getForegroundSessionId?.() ?? null, Date.now())
      const currentRecord = this.sessions.get(record.editorInstanceId)
      if (!currentRecord || liveFg.has(currentRecord.sessionId) || currentRecord.detached ||
          this.hooks.isSessionRunning?.(currentRecord.sessionId) ||
          currentRecord.state.sequence > 0 || currentRecord.state.dirty || currentRecord.state.unsafe ||
          currentRecord.state.pendingEdits || currentRecord.state.busy) return
      const hostInstance = instances.find(item => item.editorInstanceId === record.editorInstanceId)
      // Only remove locally if Host confirms the instance no longer exists at all (not transiently disconnected or in handoff).
      if (hostInstance) return
      this.removeClosedLocally(currentRecord, false)
    } catch (error) {
      console.warn('novosense-analog-canvas', 'zombie.check', error)
    } finally {
      this.evicting.delete(record.editorInstanceId)
    }
  }

  private async evictRecord(record: CanvasSessionRecord): Promise<boolean> {
    const id = record.editorInstanceId
    if (this.evicting.has(id) || this.activeCloses.has(id)) return false
    this.evicting.add(id)
    try {
      await post('editor.close', {
        sessionId: record.sessionId,
        editorInstanceId: id,
        expectedGeneration: record.ownerGeneration,
        expectedFilePath: record.state.filePath,
        reason: 'evict',
        allowPaired: true,
      })
      const stillLocal = this.sessions.get(id)
      if (stillLocal) this.removeClosedLocally(stillLocal, true)
      return true
    } catch (error) {
      if (error instanceof ApiError && EXPECTED_EVICT_REFUSALS.has(error.code)) {
        return false
      }
      console.warn('novosense-analog-canvas', 'evict', error)
      return false
    } finally {
      this.evicting.delete(id)
    }
  }

  async checkBackgroundDirtyPrompt() {
    if (this.disposed || this.checkingDirty || this.hasActiveModal() || this.activeCloses.size > 0) return
    this.checkingDirty = true
    try {
      const foregroundSet = this.presence.liveForegroundSessions(this.hooks.getForegroundSessionId?.() ?? null)
      const candidates = this.sessions.backgroundDirtySessions(foregroundSet)
        .filter(record => !this.hooks.isSessionRunning?.(record.sessionId))
      if (candidates.length < DIRTY_BACKGROUND_PROMPT_THRESHOLD) {
        this.lastDismissedDirtyCount = 0
        return
      }
      if (candidates.length <= this.lastDismissedDirtyCount) return
      const dirtyItems: PromptItem[] = []
      for (const record of candidates) {
        const live = await this.inspectLatest(record)
        const current = this.sessions.get(record.editorInstanceId)
        const freshFg = this.presence.liveForegroundSessions(this.hooks.getForegroundSessionId?.() ?? null)
        if (!current || current.detached || current.ownerGeneration === undefined) continue
        if (freshFg.has(current.sessionId) || this.hooks.isSessionRunning?.(current.sessionId)) continue
        if (live.dirty || live.unsafe || live.pendingEdits) {
          dirtyItems.push(toPromptItem(current, this.hooks.describeSession?.(current.sessionId), current.ownerGeneration))
        }
      }
      if (this.disposed || this.hasActiveModal() || this.activeCloses.size > 0) return
      if (dirtyItems.length < DIRTY_BACKGROUND_PROMPT_THRESHOLD) {
        this.lastDismissedDirtyCount = 0
        return
      }
      if (dirtyItems.length <= this.lastDismissedDirtyCount) return
      const projectNames: Record<string, string> = {}
      for (const item of dirtyItems) {
        if (!item.bound) projectNames[item.editorInstanceId] = item.projectTitle
      }
      this.publish({ prompt: { kind: 'background-dirty', items: dirtyItems, projectNames, busy: false } })
    } finally {
      this.checkingDirty = false
    }
  }

  dismissBackgroundDirtyPrompt() {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'background-dirty' || prompt.busy) return
    this.lastDismissedDirtyCount = prompt.items.length
    this.publish({ prompt: null })
    this.pumpNextClose()
  }

  inspectBackgroundDirtyItem(item: PromptItem) {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'background-dirty' || prompt.busy) return
    this.publish({ prompt: null })
    this.focusCanvasLocation(item.sessionId, item.editorInstanceId, item.tabId, item.projectTitle || undefined)
    this.pumpNextClose()
  }

  async saveAndCloseBackgroundDirty() {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'background-dirty' || prompt.busy) return
    this.publish({ prompt: { ...prompt, busy: true } })
    const remaining: PromptItem[] = []
    let hadWarning = false
    for (const item of prompt.items) {
      const record = this.sessions.get(item.editorInstanceId)
      if (!record) continue
      const fgBefore = this.presence.liveForegroundSessions(this.hooks.getForegroundSessionId?.() ?? null)
      if (
        item.ownerGeneration === undefined ||
        record.ownerGeneration !== item.ownerGeneration ||
        record.state.filePath !== item.filePath ||
        record.detached ||
        fgBefore.has(record.sessionId) ||
        this.hooks.isSessionRunning?.(record.sessionId) ||
        this.activeCloses.has(record.editorInstanceId)
      ) {
        remaining.push({ ...item, error: 'busy' })
        continue
      }
      const requestedName = !item.bound ? prompt.projectNames[item.editorInstanceId]?.trim() : undefined
      try {
        const { result } = await post('editor.save', {
          sessionId: item.sessionId,
          editorInstanceId: item.editorInstanceId,
          expectedGeneration: item.ownerGeneration,
          expectedFilePath: item.filePath,
          ...(requestedName ? { projectName: requestedName } : {}),
        })
        if (result.status !== 'saved' || result.dirty) {
          const err = saveResultError(result)
          remaining.push({ ...item, error: err.key, customError: err.custom })
          continue
        }
        if (result.warning) hadWarning = true
        const currentBeforeClose = this.sessions.get(item.editorInstanceId)
        if (!currentBeforeClose) continue
        const fgBeforeClose = this.presence.liveForegroundSessions(this.hooks.getForegroundSessionId?.() ?? null)
        if (
          currentBeforeClose.ownerGeneration !== item.ownerGeneration ||
          currentBeforeClose.detached ||
          fgBeforeClose.has(currentBeforeClose.sessionId) ||
          this.hooks.isSessionRunning?.(currentBeforeClose.sessionId)
        ) {
          remaining.push({ ...item, error: 'busy' })
          continue
        }
        await post('editor.close', {
          sessionId: item.sessionId,
          editorInstanceId: item.editorInstanceId,
          expectedGeneration: item.ownerGeneration,
          expectedFilePath: result.filePath ?? item.filePath,
          reason: 'evict',
          allowPaired: true,
        })
        const stillLocal = this.sessions.get(item.editorInstanceId)
        if (stillLocal) this.removeClosedLocally(stillLocal, true)
      } catch (error) {
        remaining.push({ ...item, error: errorKey(error, 'saveFailed') })
      }
    }
    this.presence.publish()
    if (!remaining.length) {
      this.lastDismissedDirtyCount = 0
      this.publish({ prompt: null })
      this.pushToast(hadWarning ? 'savedWithWarning' : 'backgroundSavedAndClosedToast', hadWarning ? 'warning' : 'info')
      this.pumpNextClose()
    } else {
      this.publish({ prompt: { ...prompt, items: remaining, busy: false } })
    }
  }

  private focusCanvasLocation(sessionId: string, editorInstanceId: string, tabId?: string, title?: string) {
    if (sessionId === STANDALONE_SESSION_ID) {
      const resolved = tabId ?? this.hooks.findMainTabByInstance?.(editorInstanceId)
      if (resolved) this.hooks.focusMainTab(resolved)
      this.hooks.returnToMainPanel()
      return
    }
    this.hooks.navigateToSession?.(sessionId)
    this.hooks.reopenSidebarTab(sessionId, editorInstanceId, title)
  }

  async handleOpenConflict(request: ConflictOpenRequest): Promise<boolean> {
    const { targetSessionId, path, owner, revealLocal, retryOpen } = request
    const localRecord = this.sessions.get(owner.editorInstanceId)
    const generationMatches = localRecord !== undefined &&
      (localRecord.ownerGeneration === undefined || localRecord.ownerGeneration === owner.ownerGeneration)

    if (owner.sessionId === targetSessionId && localRecord && generationMatches) {
      revealLocal(owner.sessionId, owner.editorInstanceId, owner.projectTitle || localRecord.state.projectTitle || defaultTitleFromPath(path))
      return true
    }

    if (this.hasActiveModal(true)) {
      this.pushToast('alreadyOpen', 'warning')
      return true
    }

    const pinnedGeneration = owner.ownerGeneration
    const pinnedFilePath = owner.filePath ?? path
    let projectTitle = owner.projectTitle || localRecord?.state.projectTitle || defaultTitleFromPath(path)
    let dirty = Boolean(owner.dirty || owner.unsafe || owner.pendingEdits)
    let bound = pinnedFilePath !== null
    let agentBusy = Boolean(owner.agentBusy)
    const standaloneActive = owner.surface === 'standalone'

    if (!standaloneActive && !agentBusy) {
      try {
        const inspected = await post('editor.inspect', {
          sessionId: owner.sessionId,
          editorInstanceId: owner.editorInstanceId,
        })
        if (
          inspected.ownerGeneration !== pinnedGeneration ||
          (inspected.state.filePath !== null && inspected.state.filePath !== pinnedFilePath) ||
          (!inspected.state.bound && owner.filePath !== null)
        ) {
          this.pushToast('busy', 'warning')
          return true
        }
        projectTitle = inspected.state.projectTitle || projectTitle
        dirty = inspected.state.dirty || inspected.state.unsafe || inspected.state.pendingEdits
        bound = inspected.state.bound
        if (inspected.state.busy) agentBusy = true
        if (localRecord && (localRecord.ownerGeneration === undefined || localRecord.ownerGeneration === pinnedGeneration)) {
          localRecord.ownerGeneration = pinnedGeneration
          this.sessions.updateState(localRecord.editorInstanceId, inspected.state)
        }
      } catch (error) {
        if (error instanceof ApiError && ['EDITOR_BUSY', 'HANDOFF_BUSY'].includes(error.code)) {
          agentBusy = true
        } else {
          console.warn('novosense-analog-canvas', 'conflict.inspect', error)
        }
      }
    }

    if (this.disposed || this.hasActiveModal(true)) {
      if (!this.disposed) this.pushToast('alreadyOpen', 'warning')
      return true
    }

    const inCurrentPage = localRecord !== undefined &&
      (localRecord.ownerGeneration === undefined || localRecord.ownerGeneration === pinnedGeneration)
    const sourceKind: 'main' | 'session' = owner.sessionId === STANDALONE_SESSION_ID ? 'main' : 'session'
    const sourceLabel = this.hooks.describeSession?.(owner.sessionId)
    const canNavigateSource = inCurrentPage && (sourceKind === 'main' || typeof this.hooks.navigateToSession === 'function')
    const defaultLibraryPath = localRecord?.defaultLibraryPath ||
      (owner.sessionId === STANDALONE_SESSION_ID ? '~/AnalogCanvas/.analog-canvas' : '.analog-canvas')

    this.conflictRetry = retryOpen
    this.publish({
      picker: null,
      prompt: {
        kind: 'conflict-move',
        owner: { ...owner, ownerGeneration: pinnedGeneration, filePath: pinnedFilePath, projectTitle, dirty },
        targetSessionId,
        path,
        filePath: pinnedFilePath,
        sourceLabel,
        sourceKind,
        inCurrentPage,
        dirty,
        bound,
        paired: owner.pairing === 'paired',
        agentBusy,
        standaloneActive,
        projectTitle,
        projectName: projectTitle,
        defaultLibraryPath,
        canNavigateSource,
        busy: false,
      },
    })
    return true
  }

  dismissConflictPrompt() {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'conflict-move' || prompt.busy) return
    this.conflictRetry = undefined
    this.publish({ prompt: null })
    this.pumpNextClose()
  }

  jumpToConflictSource() {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'conflict-move' || prompt.busy) return
    const { owner, projectTitle } = prompt
    const localRecord = this.sessions.get(owner.editorInstanceId)
    this.conflictRetry = undefined
    this.publish({ prompt: null })
    this.focusCanvasLocation(owner.sessionId, owner.editorInstanceId, localRecord?.tabId, projectTitle || undefined)
    this.pumpNextClose()
  }

  async confirmConflictMove() {
    const prompt = this.state.prompt
    if (prompt?.kind !== 'conflict-move' || prompt.busy || prompt.agentBusy || prompt.standaloneActive) return
    const retryOpen = this.conflictRetry
    this.publish({ prompt: { ...prompt, busy: true, error: undefined, customError: undefined } })

    const { owner } = prompt
    let savedDuringMove = false
    let expectedFilePath: string | null = prompt.filePath ?? prompt.path
    try {
      if (prompt.dirty) {
        const requestedName = !prompt.bound ? prompt.projectName.trim() : undefined
        const { result } = await post('editor.save', {
          sessionId: owner.sessionId,
          editorInstanceId: owner.editorInstanceId,
          expectedGeneration: owner.ownerGeneration,
          expectedFilePath,
          ...(requestedName ? { projectName: requestedName } : {}),
        })
        if (result.status !== 'saved' || result.dirty) {
          const err = saveResultError(result)
          this.publish({ prompt: { ...prompt, busy: false, error: err.key, customError: err.custom } })
          return
        }
        savedDuringMove = true
        expectedFilePath = result.filePath ?? expectedFilePath
      }

      await post('editor.close', {
        sessionId: owner.sessionId,
        editorInstanceId: owner.editorInstanceId,
        expectedGeneration: owner.ownerGeneration,
        expectedFilePath,
        reason: 'move',
      })
    } catch (error) {
      if (error instanceof ApiError && error.code === 'UNSAVED_CHANGES' && !prompt.dirty) {
        this.publish({ prompt: { ...prompt, dirty: true, busy: false, error: undefined, customError: undefined } })
        return
      }
      this.publish({ prompt: { ...prompt, busy: false, error: errorKey(error, prompt.dirty ? 'saveFailed' : 'closeFailed') } })
      return
    }

    const localRecord = this.sessions.get(owner.editorInstanceId)
    if (localRecord) {
      this.removeClosedLocally(localRecord, true)
    } else {
      this.presence.broadcastClosed(owner.sessionId, owner.editorInstanceId)
    }
    this.presence.publish()

    this.conflictRetry = undefined
    this.publish({ prompt: null })
    if (savedDuringMove) this.pushToast('savedToast', 'info')
    if (retryOpen) {
      try {
        await retryOpen()
      } catch {
        this.pushToast('reopenAfterMoveFailed', 'error')
      }
    }
    this.pumpNextClose()
  }

  dispose() {
    this.disposed = true
    this.presence.dispose()
    this.conflictRetry = undefined
    for (const timer of this.toastTimers.values()) clearTimeout(timer)
    this.toastTimers.clear()
    this.activeCloses.clear()
    this.evicting.clear()
    this.pendingCloses = []
    this.listeners.clear()
  }
}
