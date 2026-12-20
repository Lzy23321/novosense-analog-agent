import { endpoint, pluginId, protect, validRequest, type RequestData, type Result, type Style } from '../shared'
import { accept, available, matchesUndo, pauseAuto, revert, type Actions, type Input, type Undo } from './composer'

async function request(input: RequestData, signal: AbortSignal): Promise<Result> {
  const response = await fetch(endpoint, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input), signal: AbortSignal.any([signal, AbortSignal.timeout(28000)]),
  })
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}

export type State = { kind: 'idle' | 'loading' | 'paused' | 'invalid' | 'error' | 'timeout' | 'denied' } |
  { kind: 'result'; result: Result } | { kind: 'undo'; undo: Undo }
const storageKey = pluginId + '.auto'
function readAuto() {
  try { return typeof window !== 'undefined' && window.localStorage.getItem(storageKey) === 'on' }
  catch { return false }
}

// A mounted dock owns its session's request, timer and one guarded undo record.
export class Preview {
  state: State = { kind: 'idle' }
  auto = readAuto()
  storageFailed = false
  private deferred = false
  private automatic = false
  style: Style = 'concise'
  composing = false
  private timer?: ReturnType<typeof setTimeout>
  private pending?: AbortController
  private last?: string
  private suppressed?: string

  constructor(readonly sessionId: string, readonly actions: Actions, public input: Input,
    private notify: () => void, private send = request) {}

  private show(state: State) {
    this.state = state
    this.notify()
  }
  cancel() {
    clearTimeout(this.timer)
    this.pending?.abort()
    this.pending = undefined
    this.timer = undefined
    this.deferred = false
  }
  close() {
    this.cancel()
    this.suppressed = this.input.draft
    this.show({ kind: 'idle' })
  }
  update(input: Input) {
    const old = this.input
    this.input = input
    if (input.draftRev === old.draftRev && input.phase === old.phase && input.draft === old.draft) return
    this.cancel()
    if (this.state.kind === 'undo' && matchesUndo(input, this.state.undo)) return
    this.show({ kind: 'idle' })
    if (input.draft !== old.draft) {
      if (input.draft !== this.suppressed) this.suppressed = undefined
      this.schedule()
    }
  }
  composition(active: boolean) {
    this.composing = active
    if (active) {
      const waiting = this.timer !== undefined
      this.cancel()
      this.deferred = waiting
      if (this.state.kind === 'loading') this.show({ kind: 'idle' })
    } else if (this.deferred && this.state.kind === 'idle') this.schedule()
    this.notify()
  }
  setAuto(value: boolean) {
    this.auto = value
    try {
      window.localStorage.setItem(storageKey, value ? 'on' : 'off')
      this.storageFailed = false
    } catch {
      this.storageFailed = true
    }
    if (!value) {
      if (this.state.kind === 'paused' || (this.automatic && this.pending)) this.close()
      else clearTimeout(this.timer)
    }
    this.notify()
  }
  private schedule() {
    const { draft } = this.input
    this.deferred = this.composing
    if (!this.auto || !this.ready() || draft === this.last || draft === this.suppressed) return
    if (pauseAuto(draft)) return this.show({ kind: 'paused' })
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.auto && this.input.draft === draft && !pauseAuto(draft)) void this.start(this.style, false, true)
    }, 1500)
  }
  ready() {
    return available(this.input, this.composing) && this.actions.captureInsertion().draftRev === this.input.draftRev
  }
  async start(style = this.style, retry = false, automatic = false) {
    if (!this.ready() || (this.style === style && !retry && ['loading', 'result'].includes(this.state.kind))) return
    this.cancel()
    this.style = style
    this.automatic = automatic
    const data = { ...protect(this.input.draft), sessionId: this.sessionId, style }
    if (!validRequest(data)) return this.show({ kind: 'invalid' })
    const controller = this.pending = new AbortController()
    this.last = this.input.draft
    this.show({ kind: 'loading' })
    try {
      const result = await this.send(data, controller.signal)
      if (!controller.signal.aborted) this.show(this.ready() ? { kind: 'result', result } : { kind: 'idle' })
    } catch (err) {
      if (controller.signal.aborted) return
      const code = err instanceof Error ? err.message : ''
      this.show({ kind: code === '504' || (err instanceof Error && err.name === 'TimeoutError') ? 'timeout'
        : ['401', '403'].includes(code) ? 'denied' : 'error' })
    } finally {
      if (this.pending === controller) this.pending = undefined
    }
  }
  apply() {
    if (this.state.kind !== 'result' || !this.ready()) return false
    const undo = accept(this.input, this.actions, this.state.result)
    if (!undo) return false
    this.suppressed = undo.applied
    this.show({ kind: 'undo', undo })
    return true
  }
  undo() {
    if (this.state.kind !== 'undo' || !this.ready()) return false
    if (!revert(this.input, this.actions, this.state.undo)) return false
    this.close()
    return true
  }
}
