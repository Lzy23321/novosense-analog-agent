import { randomBytes, randomUUID } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { WebSocket } from 'ws'
import type { BridgeSurface, InstanceInfo, Pairing, Theme } from '../shared/types.ts'
import type { AgentClient, CanvasRuntime, Relay } from './artifact-locator.ts'
import { abortable, CanvasError, codeOf, isRecord, requireThat } from './errors.ts'

export const secret = () => randomBytes(32).toString('base64url')
export const agentPath = '/api/agent/sessions'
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
interface Binding {
  client: AgentClient
  name: string | null
  session: EditorSession
  projectId: string
  workspaceId: string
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

export class EditorInstance {
  readonly id = randomUUID()
  readonly sessions = new Map<string, EditorSession>()
  generation = 0
  control?: WebSocket
  token?: string
  surface: BridgeSurface = 'sidebar'
  theme: Theme = 'light'
  handoff?: Transfer
  pairing: Pairing = 'unpaired'
  binding?: Binding
  private requestId?: string
  private parked?: WebSocket
  private pairingTimer?: NodeJS.Timeout
  private claiming = false
  private editing = false
  private signal?: AbortSignal
  private transactions = 0
  private lifetime = new AbortController()

  constructor(readonly sessionId: string, readonly root: string, readonly title: string,
    private runtime: CanvasRuntime, private relay: Relay, private origin: string, private lifecycle: Lifecycle) {}

  info(): InstanceInfo {
    return {
      editorInstanceId: this.id, sessionId: this.sessionId, title: this.title, surface: this.surface,
      connected: !!this.control, pairing: this.pairing, projectId: this.binding?.projectId,
      workspaceId: this.binding?.workspaceId, handoff: this.handoff?.phase,
    }
  }

  send(type: string, fields: Record<string, unknown> = {}) {
    if (this.control?.readyState === 1) this.control.send(JSON.stringify({ type, ownerGeneration: this.generation, ...fields }))
  }

  setTheme(theme: Theme) {
    this.theme = theme
    this.send('theme', { theme })
  }

  accept(socket: WebSocket, proof: string | null) {
    const transfer = this.handoff
    if (this.control || (transfer && (transfer.phase !== 'released' || transfer.proof !== proof)) || (!transfer && proof)) {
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
    this.send('owner-granted', { instanceToken: this.token, theme: this.theme })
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
    this.control = undefined
    this.token = undefined
    this.lifetime.abort()
    this.lifetime = new AbortController()
    this.setPairing('unpaired')
    for (const session of this.sessions.values()) for (const socket of session.sockets) socket.destroy()
  }

  private handle(message: Record<string, unknown>) {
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
    requireThat(this.control && !this.handoff && !this.signal && !this.claiming && this.surface !== target, 'HANDOFF_BUSY', '编辑器忙，请稍后重试', 409)
    const id = randomUUID()
    const ready = new Promise<void>((done, fail) => {
      this.handoff = { id, target, phase: 'preparing', done, fail, timer: setTimeout(() => this.cancel('HANDOFF_TIMEOUT'), 29_000) }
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
    if (this.handoff || this.binding || this.claiming) return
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
      const active = this.signal ?? signal
      const current = init?.signal ? AbortSignal.any([active, init.signal]) : active
      current.throwIfAborted()
      requireThat(this.sessions.get(session.id) === session && this.control && !this.handoff &&
        (this.requestId === requestId || this.binding?.session === session), 'PAIRING_REQUIRED')
      const path = new URL(url).pathname
      requireThat(path === '/api/agent/claims' || path.startsWith(`${agentPath}/${session.id}/`), 'UNSUPPORTED')
      if (path.endsWith('/circuit')) {
        requireThat(typeof init?.body === 'string', 'UNSUPPORTED')
        const input = JSON.parse(init.body)
        if (['transact', 'apply-actions', 'apply_actions'].includes(input.operation)) {
          requireThat(this.editing, 'FORBIDDEN', '只读工具不能修改电路', 403)
          requireThat(++this.transactions === 1, 'WRITE_REPLAY_BLOCKED')
        }
      }
      return abortable(this.relay.fetch(url, init), current)
    } })
    const client = new this.runtime.AgentSessionClient({ http, networkRetryAttempts: 0, offlineRetryDelaysMs: [], resumeInMemory: false })
    await client.redeem(claimCode)
    session.claimCode = ''
    if (!session.online) await abortable(new Promise<void>(resolve => { session.attached = resolve }), signal)
    const status = await client.status({ refresh: true })
    requireThat(status.sessionId === session.id && status.observation?.editor === 'attached' && status.projectId === projectId)
    const bound = await client.bindWorkspace(workspaceId, projectId)
    requireThat(bound.workspaceId === workspaceId && bound.projectId === projectId && session.online && this.requestId === requestId && !this.handoff)
    this.setPairing('paired', { client, projectId, workspaceId, session, name: bound.name })
  }

  async execute<Result>(signal: AbortSignal, editing: boolean, operation: (binding: Binding, signal: AbortSignal, documents: string[]) => Promise<Result>) {
    const binding = this.binding
    requireThat(binding, 'PAIRING_REQUIRED', '请先在编辑器中允许助手连接', 409)
    requireThat(this.control && binding.session.online && !this.signal && !this.handoff, 'TAB_NOT_ACTIVE', '请先激活已配对的项目标签页', 409)
    const current = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(30_000)])
    this.signal = current
    this.transactions = 0
    this.editing = editing
    try {
      current.throwIfAborted()
      const status = await binding.client.status({ refresh: true })
      requireThat(status.observation?.editor === 'attached', 'TAB_NOT_ACTIVE', '编辑器已断开', 409)
      requireThat(status.projectId === binding.projectId && status.observation.projectId === binding.projectId, 'PROJECT_BINDING_MISMATCH', '项目已切换，请重新配对', 409)
      current.throwIfAborted()
      const result = await operation(binding, current, status.documentIds)
      current.throwIfAborted()
      return result
    } catch (error) {
      if (this.binding === binding && ['CLAIM_REQUIRED', 'TOKEN_INVALID', 'TOKEN_EXPIRED', 'SESSION_REVOKED', 'SESSION_EXPIRED',
        'WORKSPACE_NOT_FOUND', 'PROJECT_BINDING_MISMATCH'].includes(codeOf(error))) this.revokeAll()
      throw error
    } finally {
      this.signal = undefined
      this.editing = false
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
    this.parked?.terminate()
    this.control?.terminate()
    this.dropOwner()
    this.revokeAll()
  }
}
