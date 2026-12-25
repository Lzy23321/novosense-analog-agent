import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import type { WebSocket } from 'ws'
import { z } from 'zod'
import { STANDALONE_SESSION_ID, type BridgeSurface, type EditorLiveState, type EditorSaveResult, type InstanceInfo, type LocaleCode, type Pairing, type Theme } from '../shared/types.ts'
import type { AgentClient, CanvasRuntime, Relay } from './artifact-locator.ts'
import { abortable, CanvasError, codeOf, isRecord, requireThat } from './errors.ts'

export const secret = () => randomBytes(32).toString('base64url')
export const agentPath = '/api/agent/sessions'
const MAX_QUEUE_WAITERS = 16
const QUEUE_WAIT_TIMEOUT_MS = 15_000
const HANDOFF_DRAIN_TIMEOUT_MS = 5_000
const WRITE_OPERATIONS = new Set(['transact', 'apply-actions', 'apply_actions'])
const DEFINITE_WRITE_REFUSALS = new Set([
  'INVALID_REQUEST', 'CLAIM_REQUIRED', 'TOKEN_INVALID', 'TOKEN_EXPIRED',
  'SESSION_REVOKED', 'SESSION_EXPIRED', 'RATE_LIMITED', 'FORBIDDEN',
  'PERMISSION_DENIED', 'WORKSPACE_NOT_FOUND', 'PROJECT_MISMATCH',
  'PROJECT_BINDING_MISMATCH', 'DOCUMENT_NOT_FOUND', 'STALE_REVISION',
  'STALE_STRUCTURE_REVISION', 'STATE_CHANGED', 'ACTION_COMPILE_FAILED',
  'ACTION_BATCH_NOT_ATOMIC', 'EDIT_PRECONDITION', 'INVALID_TRANSACTION',
  'DOCUMENT_TRANSACTION_REJECTED', 'EDIT_SCHEMA_INVALID', 'EDITOR_OUTDATED',
  'COMMAND_HOST_REQUIRED', 'PROJECT_CONTEXT_REQUIRED', 'PROJECT_COMMIT_UNAVAILABLE',
  'HISTORY_CONTEXT_REQUIRED', 'SEMANTIC_CONTROL_UNAVAILABLE', 'OBJECT_NOT_FOUND',
  'NOT_FOUND', 'CONFLICT', 'DUPLICATE_REQUEST',
])
type WriteSettlement = 'none' | 'committed' | 'refused' | 'settled-uncertain' | 'unresolvable'

export function hasHistoryEdit(payload: Record<string, unknown>): boolean {
  const isHistory = (item: unknown) => isRecord(item) && (item.kind === 'undo' || item.kind === 'redo')
  if (Array.isArray(payload.actions) && payload.actions.some(isHistory)) return true
  if (Array.isArray(payload.edits) && payload.edits.some(isHistory)) return true
  if (Array.isArray(payload.structureEdits)) {
    for (const item of payload.structureEdits) {
      if (isRecord(item) && item.kind === 'transact_document' && Array.isArray(item.edits) && item.edits.some(isHistory)) return true
    }
  }
  return false
}

const STALE_CONFLICT_CODES = new Set(['STALE_REVISION', 'STALE_STRUCTURE_REVISION', 'STATE_CHANGED', 'CANVAS_WRITE_CONFLICT'])

async function classifyWriteSettlement(response: Response): Promise<{ settlement: WriteSettlement; staleConflict: boolean }> {
  if (response.status >= 500) return { settlement: 'unresolvable', staleConflict: false }
  let body: unknown
  try {
    body = await response.clone().json()
  } catch {
    return { settlement: 'unresolvable', staleConflict: false }
  }
  if (!isRecord(body)) return { settlement: 'unresolvable', staleConflict: false }
  if (response.status === 200 && body.operation === 'transact') {
    if (body.ok === true && typeof body.applied === 'boolean') {
      return { settlement: body.applied ? 'committed' : 'refused', staleConflict: false }
    }
    if (body.ok === false && isRecord(body.error) && typeof body.error.code === 'string') {
      if (body.error.code === 'REQUEST_RESULT_UNAVAILABLE') return { settlement: 'settled-uncertain', staleConflict: false }
      return {
        settlement: DEFINITE_WRITE_REFUSALS.has(body.error.code) ? 'refused' : 'settled-uncertain',
        staleConflict: STALE_CONFLICT_CODES.has(body.error.code),
      }
    }
  }
  const error = isRecord(body.error) ? body.error : body
  const code = typeof error.code === 'string' ? error.code : undefined
  if (code === 'REQUEST_RESULT_UNAVAILABLE') return { settlement: 'settled-uncertain', staleConflict: false }
  if (code && DEFINITE_WRITE_REFUSALS.has(code)) {
    return { settlement: 'refused', staleConflict: STALE_CONFLICT_CODES.has(code) }
  }
  return { settlement: 'unresolvable', staleConflict: false }
}

const liveStateSchema = z.strictObject({
  projectTitle: z.string(), filePath: z.string().nullable(), sequence: z.int().nonnegative(),
  dirty: z.boolean(), unsafe: z.boolean(), pendingEdits: z.boolean(), busy: z.boolean(), bound: z.boolean(),
}) satisfies z.ZodType<EditorLiveState>
const saveResultSchema = z.strictObject({
  status: z.enum(['saved', 'conflict', 'failed', 'pending-edits', 'busy', 'cancelled']), dirty: z.boolean(),
  message: z.string().optional(), warning: z.string().optional(), filePath: z.string().nullish(), projectTitle: z.string().nullish(),
}) satisfies z.ZodType<EditorSaveResult>
type Command = 'editor-inspect' | 'editor-save' | 'editor-prepare-close' | 'editor-cancel-close' | 'editor-commit-close'
interface PendingCommand {
  type: Command
  resolve(value: unknown): void
  reject(error: CanvasError): void
  timer: NodeJS.Timeout
}
export interface EditorSession {
  id: string
  generation: number
  editorSecret: string
  claimCode: string
  projectId: string
  sockets: Set<Duplex>
  attached?: () => void
  online: boolean
}
export interface ObservedDocument {
  revision: number
  structureRevision: number
}
export interface CallerBaseline {
  projectId: string
  structureRevision: number
  docs: Map<string, ObservedDocument>
}
export interface OrderedNestedGuard {
  readonly index: number
  readonly documentId: string
  readonly expectedRevision: number
}
export interface ExpectedWriteGuards {
  documentId: string
  expectedRevision: number
  expectedStructureRevision: number
  expectedDocumentRevisions: ReadonlyMap<string, number>
  orderedNestedGuards: readonly OrderedNestedGuard[]
  disallowHistory: boolean
  delegated: boolean
}
export interface Binding {
  client: AgentClient
  name: string | null
  session: EditorSession
  projectId: string
  workspaceId: string
  baselines: Map<string, CallerBaseline>
  callerBaselineEpochs: Map<string, number>
  baselineEpoch: number
  rootBypassAllowed: boolean
  otherWriterTouched: boolean
  baselineBlocked: boolean
}
interface QueueWaiter {
  generation: number
  binding: Binding
  editing: boolean
  signal: AbortSignal
  timer: NodeJS.Timeout
  cleanup(): void
  grant(): void
  reject(error: unknown): void
}
interface Transfer {
  id: string
  phase: NonNullable<InstanceInfo['handoff']>
  target: BridgeSurface
  proof?: string
  timer: NodeJS.Timeout
  done: () => void
  fail: (error: CanvasError) => void
}
interface Lifecycle {
  changed(): void
  focusSidebar(): void
  report(error: unknown): void
  track<Result>(work: Promise<Result>): Promise<Result>
}
export interface ExecuteOptions {
  queue?: boolean
  queueWaitTimeoutMs?: number
  maxWaiters?: number
}

export class EditorInstance {
  readonly id = randomUUID()
  readonly sessions = new Map<string, EditorSession>()
  generation = 0
  control?: WebSocket
  token?: string
  surface: BridgeSurface = 'sidebar'
  theme: Theme = 'light'
  locale: LocaleCode = 'zh'
  readonly defaultLibraryPath: string
  liveState?: EditorLiveState
  closing = false
  private commands = new Map<string, PendingCommand>()
  handoff?: Transfer
  private handoffPending = false
  private idleResolvers: (() => void)[] = []
  pairing: Pairing = 'unpaired'
  binding?: Binding
  private requestId?: string
  private parked?: WebSocket
  private pairingTimer?: NodeJS.Timeout
  private claiming = false
  editing = false
  private active = false
  private waiters: QueueWaiter[] = []
  private signal?: AbortSignal
  private transactions = 0
  private fetchGuardError?: CanvasError
  private activeWriteGuards?: ExpectedWriteGuards
  private writeDispatched = false
  private writePending = false
  private writeSettled: WriteSettlement = 'none'
  private inFlightWrite?: Promise<WriteSettlement>
  private lifetime = new AbortController()

  constructor(readonly sessionId: string, readonly root: string, readonly title: string,
    private runtime: CanvasRuntime, private relay: Relay, private origin: string, private lifecycle: Lifecycle) {
    this.defaultLibraryPath = join(root, '.analog-canvas')
  }

  get busy() {
    return this.active
  }

  get handoffBusy() {
    return Boolean(this.handoff || this.handoffPending)
  }

  get agentActive() {
    return Boolean(
      this.active ||
      this.editing ||
      this.claiming ||
      this.writePending ||
      this.inFlightWrite ||
      this.waiters.length > 0 ||
      this.binding?.baselineBlocked,
    )
  }

  get agentBusy() {
    return this.agentActive || this.pairing === 'pending'
  }

  isAgentReady() {
    return Boolean(
      this.control?.readyState === 1 &&
      this.pairing === 'paired' &&
      this.binding &&
      this.binding.session.online &&
      !this.binding.baselineBlocked &&
      !this.closing &&
      !this.handoffBusy,
    )
  }

  info(): InstanceInfo {
    return {
      editorInstanceId: this.id, sessionId: this.sessionId, title: this.title, surface: this.surface,
      connected: this.control?.readyState === 1, pairing: this.pairing, projectId: this.binding?.projectId,
      workspaceId: this.binding?.workspaceId, handoff: this.handoff?.phase,
      ownerGeneration: this.generation, filePath: this.liveState?.filePath, projectTitle: this.liveState?.projectTitle,
      dirty: this.liveState?.dirty, unsafe: this.liveState?.unsafe, pendingEdits: this.liveState?.pendingEdits,
      busy: this.liveState?.busy, bound: this.liveState?.bound,
    }
  }

  send(type: string, fields: Record<string, unknown> = {}) {
    if (this.control?.readyState === 1) this.control.send(JSON.stringify({ type, ownerGeneration: this.generation, ...fields }))
  }

  setTheme(theme: Theme, locale = this.locale) {
    this.theme = theme
    this.locale = locale
    this.send('theme', { theme, locale })
  }

  get saving() {
    return [...this.commands.values()].some(command => command.type === 'editor-save')
  }

  beginClosing() {
    this.closing = true
    this.rejectWaiters('EDITOR_BUSY', '编辑器正在关闭')
  }

  endClosing() {
    this.closing = false
  }

  snapshotBaseline(binding: Binding, callerSessionId: string): CallerBaseline | undefined {
    const existing = binding.baselines.get(callerSessionId)
    if (!existing) return undefined
    const docs = new Map<string, ObservedDocument>()
    for (const [docId, entry] of existing.docs) docs.set(docId, { ...entry })
    return { projectId: existing.projectId, structureRevision: existing.structureRevision, docs }
  }

  callerBaselineEpoch(binding: Binding, callerSessionId: string): number {
    return binding.callerBaselineEpochs.get(callerSessionId) ?? 0
  }

  disableRootBypass(binding: Binding) {
    if (this.binding !== binding) return
    binding.rootBypassAllowed = false
  }

  invalidateAllBaselines(binding: Binding) {
    binding.baselines.clear()
    binding.callerBaselineEpochs.clear()
    binding.baselineEpoch++
    binding.otherWriterTouched = true
    binding.rootBypassAllowed = false
  }

  recordReadBaseline(binding: Binding, callerSessionId: string, projectId: string, structureRevision: number, documentId: string, revision: number) {
    if (this.binding !== binding || binding.baselineBlocked || binding.projectId !== projectId) return
    if (callerSessionId === this.sessionId) binding.rootBypassAllowed = false
    const existing = binding.baselines.get(callerSessionId)
    const docs = existing && existing.projectId === projectId ? existing.docs : new Map<string, ObservedDocument>()
    docs.set(documentId, { revision, structureRevision })
    binding.baselines.set(callerSessionId, { projectId, structureRevision, docs })
  }

  recordWriteBaseline(
    binding: Binding,
    callerSessionId: string,
    projectId: string,
    structureRevision: number,
    documentId: string,
    revision: number,
  ) {
    if (this.binding !== binding || binding.baselineBlocked || binding.projectId !== projectId) return
    binding.rootBypassAllowed = false
    const existing = binding.baselines.get(callerSessionId)
    const docs = existing && existing.projectId === projectId ? existing.docs : new Map<string, ObservedDocument>()
    docs.set(documentId, { revision, structureRevision })
    binding.baselines.set(callerSessionId, { projectId, structureRevision, docs })
  }

  clearCallerBaseline(binding: Binding, callerSessionId: string) {
    if (this.binding !== binding) return
    binding.baselines.delete(callerSessionId)
    binding.callerBaselineEpochs.set(callerSessionId, (binding.callerBaselineEpochs.get(callerSessionId) ?? 0) + 1)
    if (callerSessionId === this.sessionId) binding.rootBypassAllowed = false
  }

  recordStructuralWriteBaseline(
    binding: Binding,
    callerSessionId: string,
    projectId: string,
    nextStructureRevision: number | undefined,
    documentId: string,
    revision: number | undefined,
    survivingDocIds?: ReadonlySet<string>,
  ) {
    if (this.binding !== binding || binding.baselineBlocked || binding.projectId !== projectId) return
    binding.rootBypassAllowed = false
    if (nextStructureRevision === undefined) {
      binding.baselines.delete(callerSessionId)
      return
    }
    const docs = new Map<string, ObservedDocument>()
    if (revision !== undefined && (!survivingDocIds || survivingDocIds.has(documentId))) {
      docs.set(documentId, { revision, structureRevision: nextStructureRevision })
    }
    binding.baselines.set(callerSessionId, { projectId, structureRevision: nextStructureRevision, docs })
  }

  invalidateDocumentBaseline(binding: Binding, callerSessionId: string, documentId: string) {
    if (this.binding !== binding) return
    const existing = binding.baselines.get(callerSessionId)
    if (!existing) return
    existing.docs.delete(documentId)
    if (existing.docs.size === 0) binding.baselines.delete(callerSessionId)
  }

  private currentWriteSettlement(): WriteSettlement {
    return this.writeSettled
  }

  setWriteGuards(guards?: ExpectedWriteGuards) {
    this.activeWriteGuards = guards
  }

  private rejectCommands(code: string) {
    for (const command of this.commands.values()) command.reject(new CanvasError(code, '编辑器连接已变更，请重试'))
  }

  private rejectWaiters(code: string, message: string, predicate?: (waiter: QueueWaiter) => boolean) {
    const remaining: QueueWaiter[] = []
    for (const waiter of this.waiters) {
      if (predicate && !predicate(waiter)) {
        remaining.push(waiter)
        continue
      }
      waiter.cleanup()
      waiter.reject(new CanvasError(code, message, 409))
    }
    this.waiters = remaining
  }

  private notifyIdle() {
    if (this.active) return
    const pending = this.idleResolvers.splice(0)
    for (const resolve of pending) resolve()
  }

  private waitUntilIdle(signal: AbortSignal) {
    if (!this.active) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = () => {
        const idx = this.idleResolvers.indexOf(done)
        if (idx >= 0) this.idleResolvers.splice(idx, 1)
        reject(signal.reason)
      }
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
      this.idleResolvers.push(done)
    })
  }

  private finishActive() {
    this.signal = undefined
    this.editing = false
    this.activeWriteGuards = undefined
    this.fetchGuardError = undefined
    this.writeDispatched = false
    this.writePending = false
    this.writeSettled = 'none'
    if (this.handoffPending || this.closing) {
      this.active = false
      this.notifyIdle()
      return
    }
    const next = this.waiters.shift()
    if (next) {
      next.cleanup()
      this.active = true
      next.grant()
    } else {
      this.active = false
      this.notifyIdle()
    }
  }

  async requestCommand(
    type: Command,
    payload: { projectName?: string; reason?: 'evict' | 'move' },
    signal: AbortSignal,
    timeoutMs: number,
    options?: { fromAgent?: boolean },
  ) {
    requireThat(!this.handoff && !this.handoffPending, 'HANDOFF_BUSY', '窗口正在交接', 409)
    requireThat(this.control?.readyState === 1, 'EDITOR_DISCONNECTED', '编辑器已断开', 409)
    if (type === 'editor-save') {
      if (options?.fromAgent) {
        requireThat(!this.closing && !this.saving, 'EDITOR_BUSY', '编辑器忙，请稍后重试', 409)
      } else {
        requireThat(!this.closing && !this.saving && !this.editing, 'EDITOR_BUSY', '编辑器忙，请稍后重试', 409)
        this.rejectWaiters('EDITOR_BUSY', '编辑器正在保存，请稍后重试', waiter => waiter.editing)
      }
    }
    const requestId = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        this.commands.delete(requestId)
        signal.removeEventListener('abort', abort)
      }
      const fail = (error: CanvasError) => { cleanup(); reject(error) }
      const abort = () => fail(new CanvasError('EDITOR_COMMAND_CANCELLED', '编辑器请求已取消', 408))
      const timer = setTimeout(() => fail(new CanvasError('EDITOR_COMMAND_TIMEOUT', '编辑器响应超时', 504)), timeoutMs)
      if (signal.aborted) return abort()
      signal.addEventListener('abort', abort, { once: true })
      this.commands.set(requestId, { type, timer, resolve: value => { cleanup(); resolve(value) }, reject: fail })
      try {
        this.send(type, { requestId, ...payload })
      } catch {
        fail(new CanvasError('EDITOR_DISCONNECTED', '编辑器已断开'))
      }
    })
  }

  async inspect(signal: AbortSignal) {
    const state = liveStateSchema.safeParse(await this.requestCommand('editor-inspect', {}, signal, 3000))
    requireThat(state.success, 'INVALID_EDITOR_RESPONSE', '编辑器状态无效', 502)
    if (!this.liveState || state.data.sequence > this.liveState.sequence) this.liveState = state.data
    return this.liveState
  }

  async save(projectName: string | undefined, signal: AbortSignal) {
    const result = saveResultSchema.safeParse(await this.requestCommand('editor-save', { projectName }, signal, 30_000))
    requireThat(result.success, 'INVALID_EDITOR_RESPONSE', '编辑器保存结果无效', 502)
    return result.data
  }

  async saveForAgent(binding: Binding, projectName: string | undefined, signal: AbortSignal) {
    requireThat(this.binding === binding, 'PAIRING_REQUIRED', '画布连接已变更，请重新配对', 409)
    requireThat(
      this.control?.readyState === 1 && binding.session.online && !this.handoff && !this.handoffPending && !this.closing,
      'TAB_NOT_ACTIVE',
      '请先激活已配对的项目标签页',
      409,
    )
    requireThat(!this.saving, 'EDITOR_BUSY', '编辑器正在保存，请稍后重试', 409)
    signal.throwIfAborted()

    const renaming = Boolean(projectName)
    this.writePending = true
    this.writeSettled = 'unresolvable'
    if (renaming) this.writeDispatched = true

    const raw = this.requestCommand('editor-save', { projectName }, this.lifetime.signal, 30_000, { fromAgent: true })
    let tracked!: Promise<WriteSettlement>
    const settled = raw.then(
      value => {
        const parsed = saveResultSchema.safeParse(value)
        const outcome: WriteSettlement = parsed.success && parsed.data.status === 'saved' && !parsed.data.dirty
          ? 'committed'
          : (renaming ? 'settled-uncertain' : 'refused')
        if (this.inFlightWrite === tracked) {
          this.writePending = false
          this.writeSettled = outcome
        }
        if (renaming && this.binding === binding) this.invalidateAllBaselines(binding)
        requireThat(parsed.success, 'INVALID_EDITOR_RESPONSE', '编辑器保存结果无效', 502)
        return parsed.data
      },
      error => {
        if (this.inFlightWrite === tracked) {
          this.writePending = false
          this.writeSettled = 'unresolvable'
        }
        if (renaming && this.binding === binding) this.invalidateAllBaselines(binding)
        throw error
      },
    )
    tracked = settled.then(
      data => (data.status === 'saved' && !data.dirty ? 'committed' : (renaming ? 'settled-uncertain' : 'refused')),
      () => 'unresolvable',
    )
    this.inFlightWrite = tracked
    return abortable(settled, signal)
  }

  accept(socket: WebSocket, proof: string | null) {
    const transfer = this.handoff
    if (this.closing || this.control || (transfer && (transfer.phase !== 'released' || transfer.proof !== proof)) || (!transfer && proof)) {
      socket.send(JSON.stringify({ status: 409, code: 'ALREADY_OPEN_ELSEWHERE' }))
      socket.close(4409, 'ALREADY_OPEN_ELSEWHERE')
      return
    }
    if (transfer) {
      clearTimeout(transfer.timer)
      this.surface = transfer.target
      this.handoff = undefined
      this.parked?.close(1000, 'HANDOFF_COMPLETE')
      this.parked = undefined
    }
    this.revokeAll()
    this.control = socket
    this.token = secret()
    this.generation++
    this.liveState = undefined
    this.send('owner-granted', { instanceToken: this.token, theme: this.theme, locale: this.locale,
      defaultLibraryPath: this.defaultLibraryPath, entrySurface: this.sessionId === STANDALONE_SESSION_ID ? 'main' : 'sidebar' })
    if (this.requestId) this.requestPairing()
    socket.on('message', data => {
      try {
        const message: unknown = JSON.parse(data.toString())
        if (!isRecord(message)) return
        if (this.control === socket && message.ownerGeneration === this.generation) this.handle(message)
      } catch (error) {
        this.lifecycle.report(error)
        socket.close(4400, 'INVALID_MESSAGE')
      }
    })
    socket.once('close', () => {
      if (this.parked === socket) this.parked = undefined
      if (this.control !== socket) return
      this.cancel('HANDOFF_DISCONNECTED')
      this.dropOwner()
      this.lifecycle.changed()
    })
    this.lifecycle.changed()
  }

  private dropOwner() {
    this.rejectCommands('EDITOR_DISCONNECTED')
    this.rejectWaiters('TAB_NOT_ACTIVE', '编辑器已断开')
    this.control = undefined
    this.token = undefined
    this.lifetime.abort()
    this.lifetime = new AbortController()
    this.setPairing('unpaired')
    for (const session of this.sessions.values()) for (const socket of session.sockets) socket.destroy()
  }

  private handle(message: Record<string, unknown>) {
    if (message.type === 'editor-state') {
      const state = liveStateSchema.safeParse(message.state)
      if (state.success && (!this.liveState || state.data.sequence > this.liveState.sequence)) this.liveState = state.data
      return
    }
    if (message.type === 'editor-command-result') {
      const command = typeof message.requestId === 'string' && this.commands.get(message.requestId)
      if (!command) return
      if (message.ok === false || message.error) {
        const error = isRecord(message.error) ? message.error : message
        command.reject(new CanvasError(typeof error.code === 'string' ? error.code : 'EDITOR_COMMAND_FAILED',
          typeof error.message === 'string' ? error.message : '编辑器命令失败'))
      } else command.resolve(message.result ?? message.state)
      return
    }
    if (this.requestId && message.requestId === this.requestId) {
      if (message.type === 'pairing-claim' && !this.claiming) {
        this.claiming = true
        const request = this.requestId
        this.lifecycle.track(this.claim(message)).catch(error => {
          if (this.requestId === request) this.setPairing('failed')
          this.lifecycle.report(error)
        })
      } else if (message.type === 'pairing-denied' || message.type === 'pairing-failed') {
        this.setPairing(message.type === 'pairing-denied' ? 'denied' : 'failed')
      }
    }
    if (message.type === 'return-to-sidebar') this.lifecycle.focusSidebar()
    const transfer = this.handoff
    if (!transfer || transfer.id !== message.requestId) return
    if (message.type === 'handoff-ready' && transfer.phase === 'preparing') {
      transfer.phase = 'ready'
      transfer.done()
    } else if (message.type === 'handoff-complete' && transfer.phase === 'committing') {
      this.parked?.terminate()
      this.parked = this.control
      transfer.phase = 'released'
      this.dropOwner()
      this.revokeAll()
      transfer.done()
    } else if (['handoff-busy', 'handoff-rolled-back', 'handoff-open-failed'].includes(String(message.type))) {
      this.cancel(message.type === 'handoff-busy' ? 'HANDOFF_BUSY' : 'HANDOFF_ROLLED_BACK')
    }
  }

  async prepare(target: BridgeSurface, signal: AbortSignal) {
    requireThat(this.control && !this.handoff && !this.handoffPending && !this.closing && !this.saving && !this.claiming && this.surface !== target, 'HANDOFF_BUSY', '编辑器忙，请稍后重试', 409)
    this.handoffPending = true
    this.rejectCommands('HANDOFF_BUSY')
    this.rejectWaiters('HANDOFF_BUSY', '窗口正在交接')
    try {
      if (this.active) {
        const drainSignal = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(HANDOFF_DRAIN_TIMEOUT_MS)])
        try {
          await this.waitUntilIdle(drainSignal)
        } catch {
          signal.throwIfAborted()
          throw new CanvasError('HANDOFF_BUSY', '编辑器忙，请稍后重试', 409)
        }
      }
      requireThat(this.control && !this.handoff && !this.closing && !this.saving && !this.active && !this.claiming && this.surface !== target, 'HANDOFF_BUSY', '编辑器忙，请稍后重试', 409)
      const id = randomUUID()
      const ready = new Promise<void>((done, fail) => {
        this.handoff = { id, target, phase: 'preparing', done, fail, timer: setTimeout(() => this.cancel('HANDOFF_TIMEOUT'), 29_000) }
        this.handoffPending = false
        this.send('handoff-prepare', { requestId: id })
      })
      try {
        await abortable(ready, signal)
        signal.throwIfAborted()
        requireThat(this.info().handoff === 'ready', 'HANDOFF_CANCELLED')
        return id
      } catch (error) {
        this.cancel('HANDOFF_CANCELLED', id)
        throw error
      }
    } finally {
      this.handoffPending = false
    }
  }

  async commit(requestId: string) {
    const transfer = this.handoff
    requireThat(transfer && transfer.id === requestId && transfer.phase === 'ready', 'TICKET_INVALID', '交接已取消', 410)
    transfer.phase = 'committing'
    transfer.timer.refresh()
    transfer.proof = secret()
    await new Promise<void>((done, fail) => {
      transfer.done = done
      transfer.fail = fail
      this.send('handoff-commit', { requestId, surface: transfer.target })
    })
    return transfer.proof
  }

  cancel(code: string, id?: string) {
    const transfer = this.handoff
    if (!transfer || (id && transfer.id !== id)) return
    this.handoff = undefined
    clearTimeout(transfer.timer)
    this.send(code === 'HANDOFF_OPEN_FAILED' ? 'handoff-open-failed' : 'handoff-cancel', { requestId: transfer.id })
    transfer.fail(new CanvasError(code, '窗口交接未完成，请在原窗口重试'))
    if (transfer.phase === 'released' || (transfer.phase === 'committing' && code !== 'HANDOFF_ROLLED_BACK')) {
      this.parked?.terminate()
      this.control?.terminate()
      this.dropOwner()
      this.surface = 'sidebar'
      this.lifecycle.focusSidebar()
    }
    this.lifecycle.changed()
  }

  requestPairing() {
    if (this.handoff || this.handoffPending || this.binding || this.claiming) return
    this.requestId ??= randomUUID()
    this.pairing = 'pending'
    if (!this.control) return
    clearTimeout(this.pairingTimer)
    this.pairingTimer = setTimeout(() => this.setPairing('unpaired'), 60_000)
    this.send('pairing-pending', { requestId: this.requestId })
  }

  private setPairing(state: Pairing, binding?: Binding) {
    clearTimeout(this.pairingTimer)
    if (this.requestId && state !== 'paired') this.send('pairing-cancelled', { requestId: this.requestId })
    if (this.binding && this.binding !== binding) {
      this.binding.baselines.clear()
      this.binding.baselineBlocked = false
    }
    if (state !== 'paired') this.rejectWaiters('PAIRING_REQUIRED', '画布连接已失效，请重新配对')
    this.requestId = undefined
    this.claiming = false
    this.binding = binding
    this.pairing = state
  }

  private async claim(message: Record<string, unknown>) {
    const { claimCode, workspaceId, projectId, requestId } = message
    requireThat(typeof claimCode === 'string' && typeof workspaceId === 'string' && workspaceId && typeof projectId === 'string' && projectId)
    const session = this.sessions.get(claimCode.split('.')[0])
    requireThat(session && session.claimCode === claimCode && session.projectId === projectId && session.generation === this.generation)
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)])
    const http = new this.runtime.AgentHttpClient({ baseUrl: this.origin, rateLimitRetryAttempts: 0, fetch: (url, init) => {
      const guard: (condition: unknown, code: string, text?: string, status?: number) => asserts condition = (condition, code, text, status = 409) => {
        if (condition) return
        const error = new CanvasError(code, text ?? '请求参数无效', status)
        this.fetchGuardError = error
        throw error
      }
      const active = this.signal ?? signal
      const current = init?.signal ? AbortSignal.any([active, init.signal]) : active
      current.throwIfAborted()
      guard(this.sessions.get(session.id) === session && this.control && !this.handoff &&
        (this.requestId === requestId || this.binding?.session === session), 'PAIRING_REQUIRED', '请先在编辑器中允许助手连接')
      const path = new URL(url).pathname
      guard(path === '/api/agent/claims' || path.startsWith(`${agentPath}/${session.id}/`), 'UNSUPPORTED', '不支持的接口路径', 400)
      let isWrite = false
      let outgoingBody: string | undefined
      if (path.endsWith('/circuit')) {
        guard(typeof init?.body === 'string', 'UNSUPPORTED', '请求体无效', 400)
        const input = JSON.parse(init.body) as Record<string, unknown>
        if (typeof input.operation === 'string' && WRITE_OPERATIONS.has(input.operation)) {
          isWrite = true
          guard(this.editing, 'FORBIDDEN', '只读工具不能修改电路', 403)
          guard(++this.transactions === 1, 'WRITE_REPLAY_BLOCKED', '禁止重复提交编辑事务', 409)
          const expected = this.activeWriteGuards
          if (expected) {
            guard(!(expected.disallowHistory && hasHistoryEdit(input)), 'FORBIDDEN', '多助手或子助手协作模式下禁止使用工程级撤销/重做（undo/redo）', 403)
            guard(
              input.documentId === expected.documentId &&
              typeof input.expectedRevision === 'number' &&
              input.expectedRevision === expected.expectedRevision &&
              typeof input.expectedStructureRevision === 'number' &&
              input.expectedStructureRevision === expected.expectedStructureRevision,
              'CANVAS_WRITE_CONFLICT',
              '画布版本校验不一致，请先调用 canvas_read 读取最新状态后再编辑',
              409,
            )
            const actualNested: { index: number; entry: Record<string, unknown> }[] = []
            if (Array.isArray(input.structureEdits)) {
              for (let index = 0; index < input.structureEdits.length; index++) {
                const entry = input.structureEdits[index]
                if (isRecord(entry) && entry.kind === 'transact_document') {
                  actualNested.push({ index, entry })
                }
              }
            }
            guard(
              actualNested.length === expected.orderedNestedGuards.length,
              'CANVAS_WRITE_CONFLICT',
              '跨文档编辑事务列表不一致，请先调用 canvas_read 读取最新状态后再编辑',
              409,
            )
            for (let k = 0; k < expected.orderedNestedGuards.length; k++) {
              const expectedGuard = expected.orderedNestedGuards[k]
              const actual = actualNested[k]
              guard(
                actual.index === expectedGuard.index &&
                typeof actual.entry.documentId === 'string' &&
                actual.entry.documentId === expectedGuard.documentId &&
                typeof actual.entry.expectedRevision === 'number' &&
                actual.entry.expectedRevision === expectedGuard.expectedRevision,
                'CANVAS_WRITE_CONFLICT',
                '跨文档编辑版本校验不一致，请先调用 canvas_read 读取最新状态后再编辑',
                409,
              )
            }
            if (expected.expectedDocumentRevisions.size > 0) {
              outgoingBody = JSON.stringify({
                ...input,
                expectedDocumentRevisions: Object.fromEntries(expected.expectedDocumentRevisions),
              })
            }
          }
        }
      }
      if (!isWrite) return abortable(this.relay.fetch(url, init), current)
      const lifetime = this.lifetime.signal
      const rawInit: RequestInit = init
        ? {
            ...init,
            ...(outgoingBody !== undefined ? { body: outgoingBody } : {}),
            signal: init.signal ? AbortSignal.any([init.signal, lifetime]) : lifetime,
          }
        : { signal: lifetime }
      this.writeDispatched = true
      this.writePending = true
      this.writeSettled = 'unresolvable'
      const raw = abortable(this.relay.fetch(url, rawInit), lifetime)
      let tracked!: Promise<WriteSettlement>
      const activeBinding = this.binding
      const delegatedWrite = this.activeWriteGuards?.delegated === true
      const classified = raw.then(
        async response => {
          const { settlement, staleConflict } = await classifyWriteSettlement(response)
          if (this.inFlightWrite === tracked) {
            this.writePending = false
            this.writeSettled = settlement
          }
          if (activeBinding && this.binding === activeBinding) {
            if (settlement === 'committed') {
              activeBinding.rootBypassAllowed = false
              if (delegatedWrite) activeBinding.otherWriterTouched = true
            } else if (staleConflict) {
              activeBinding.rootBypassAllowed = false
            }
          }
          return { response, settlement }
        },
        error => {
          if (this.inFlightWrite === tracked) {
            this.writePending = false
            this.writeSettled = 'unresolvable'
          }
          throw error
        },
      )
      tracked = classified.then(item => item.settlement, () => 'unresolvable')
      this.inFlightWrite = tracked
      return abortable(classified.then(item => item.response), current)
    } })
    const client = new this.runtime.AgentSessionClient({ http, networkRetryAttempts: 0, offlineRetryDelaysMs: [], resumeInMemory: false })
    await client.redeem(claimCode)
    session.claimCode = ''
    if (!session.online) await abortable(new Promise<void>(resolve => { session.attached = resolve }), signal)
    const status = await client.status({ refresh: true })
    requireThat(status.sessionId === session.id && status.observation?.editor === 'attached' && status.projectId === projectId)
    const bound = await client.bindWorkspace(workspaceId, projectId)
    requireThat(bound.workspaceId === workspaceId && bound.projectId === projectId && session.online && this.requestId === requestId && !this.handoff && !this.handoffPending)
    this.setPairing('paired', {
      client, projectId, workspaceId, session, name: bound.name,
      baselines: new Map(), callerBaselineEpochs: new Map(), baselineEpoch: 0, rootBypassAllowed: true, otherWriterTouched: false, baselineBlocked: false,
    })
  }

  private acquireSlot(binding: Binding, generation: number, editing: boolean, signal: AbortSignal, options: ExecuteOptions) {
    requireThat(!this.handoff && !this.handoffPending, 'HANDOFF_BUSY', '窗口正在交接', 409)
    if (!this.active) {
      this.active = true
      return Promise.resolve()
    }
    if (options.queue === false) {
      throw new CanvasError('EDITOR_BUSY', '画布正忙，请稍后重试', 409)
    }
    const maxWaiters = options.maxWaiters ?? MAX_QUEUE_WAITERS
    requireThat(this.waiters.length < maxWaiters, 'EDITOR_BUSY', '画布排队请求过多，请稍后重试', 409)
    const waitTimeoutMs = options.queueWaitTimeoutMs ?? QUEUE_WAIT_TIMEOUT_MS
    const lifetimeSignal = this.lifetime.signal
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const remove = () => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
      }
      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        lifetimeSignal.removeEventListener('abort', onDisconnect)
      }
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        remove()
        cleanup()
        reject(error)
      }
      const onAbort = () => fail(signal.reason)
      const onDisconnect = () => fail(new CanvasError('TAB_NOT_ACTIVE', '编辑器已断开', 409))
      const timer = setTimeout(() => fail(new CanvasError('EDITOR_BUSY', '画布排队等待超时，请稍后重试', 409)), waitTimeoutMs)
      const waiter: QueueWaiter = {
        generation, binding, editing, signal, timer, cleanup,
        grant() {
          if (settled) return
          settled = true
          resolve()
        },
        reject(error) {
          if (settled) return
          settled = true
          reject(error)
        },
      }
      if (signal.aborted) return onAbort()
      if (lifetimeSignal.aborted) return onDisconnect()
      signal.addEventListener('abort', onAbort, { once: true })
      lifetimeSignal.addEventListener('abort', onDisconnect, { once: true })
      this.waiters.push(waiter)
    })
  }

  async execute<Result>(
    signal: AbortSignal,
    editing: boolean,
    operation: (binding: Binding, signal: AbortSignal, documents: string[]) => Promise<Result>,
    options: ExecuteOptions = {},
  ) {
    const binding = this.binding
    requireThat(binding, 'PAIRING_REQUIRED', '请先在编辑器中允许助手连接', 409)
    requireThat(this.control && binding.session.online && !this.handoff && !this.handoffPending && !this.closing && !(editing && this.saving), 'TAB_NOT_ACTIVE', '请先激活已配对的项目标签页', 409)
    signal.throwIfAborted()
    const generation = this.generation
    await this.acquireSlot(binding, generation, editing, signal, options)

    let heldByInFlightWrite = false
    try {
      signal.throwIfAborted()
      requireThat(this.binding === binding, 'PAIRING_REQUIRED', '画布连接已变更，请重新配对', 409)
      requireThat(!binding.baselineBlocked, 'EDITOR_BUSY', '上一个编辑事务仍在结算中，请稍后重试', 409)
      requireThat(this.generation === generation && this.control && binding.session.online && !this.handoff && !this.handoffPending, 'TAB_NOT_ACTIVE', '请先激活已配对的项目标签页', 409)
      requireThat(!this.closing && !(editing && this.saving), 'EDITOR_BUSY', '编辑器忙，请稍后重试', 409)

      const current = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(30_000)])
      this.signal = current
      this.transactions = 0
      this.editing = editing
      this.fetchGuardError = undefined
      this.activeWriteGuards = undefined
      this.writeDispatched = false
      this.writePending = false
      this.writeSettled = 'none'
      this.inFlightWrite = undefined

      current.throwIfAborted()
      const status = await binding.client.status({ refresh: true })
      requireThat(status.observation?.editor === 'attached', 'TAB_NOT_ACTIVE', '编辑器已断开', 409)
      requireThat(status.projectId === binding.projectId && status.observation.projectId === binding.projectId, 'PROJECT_BINDING_MISMATCH', '项目已切换，请重新配对', 409)
      current.throwIfAborted()
      const result = await operation(binding, current, status.documentIds)
      current.throwIfAborted()
      const settlement = this.currentWriteSettlement()
      if (this.writeDispatched && settlement !== 'committed' && settlement !== 'refused') {
        this.invalidateAllBaselines(binding)
      }
      return result
    } catch (error) {
      const actual = this.fetchGuardError ?? error
      if ((this.writeDispatched && (this.writePending || this.writeSettled !== 'refused')) || (this.writePending && this.inFlightWrite)) {
        this.invalidateAllBaselines(binding)
        if (this.writePending && this.inFlightWrite) {
          binding.baselineBlocked = true
          heldByInFlightWrite = true
        } else if (this.writeSettled !== 'settled-uncertain' && this.writeSettled !== 'committed' && this.binding === binding) {
          this.revokeAll()
        }
      } else if (this.binding === binding && ['CLAIM_REQUIRED', 'TOKEN_INVALID', 'TOKEN_EXPIRED', 'SESSION_REVOKED', 'SESSION_EXPIRED',
        'WORKSPACE_NOT_FOUND', 'PROJECT_BINDING_MISMATCH'].includes(codeOf(actual))) {
        this.revokeAll()
      }
      throw actual
    } finally {
      if (heldByInFlightWrite && this.inFlightWrite) {
        const pending = this.inFlightWrite
        this.signal = undefined
        this.activeWriteGuards = undefined
        this.fetchGuardError = undefined
        void this.lifecycle.track(pending.then(
          settlement => {
            if (this.inFlightWrite === pending) this.inFlightWrite = undefined
            binding.baselineBlocked = false
            if (settlement === 'unresolvable' && this.binding === binding) this.revokeAll()
            this.finishActive()
          },
          () => {
            if (this.inFlightWrite === pending) this.inFlightWrite = undefined
            binding.baselineBlocked = false
            if (this.binding === binding) this.revokeAll()
            this.finishActive()
          },
        ))
      } else {
        this.inFlightWrite = undefined
        this.finishActive()
      }
    }
  }

  forget(session: EditorSession) {
    this.sessions.delete(session.id)
    if (this.binding?.session === session) this.setPairing('unpaired')
    for (const socket of session.sockets) socket.destroy()
    session.attached?.()
  }

  revokeAll() {
    for (const session of this.sessions.values()) {
      this.forget(session)
      this.lifecycle.track(this.relay.fetch(`${this.origin}${agentPath}/${session.id}`, {
        method: 'DELETE', headers: { 'x-editor-secret': session.editorSecret },
      })).catch(this.lifecycle.report)
    }
  }

  dispose() {
    clearTimeout(this.pairingTimer)
    if (this.handoff) {
      clearTimeout(this.handoff.timer)
      this.handoff.fail(new CanvasError('CANVAS_CLOSED', '画布已关闭'))
      this.handoff = undefined
    }
    this.handoffPending = false
    this.parked?.terminate()
    this.control?.terminate()
    this.dropOwner()
    this.revokeAll()
  }
}
