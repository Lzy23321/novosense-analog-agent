import type { BrowseResult, Root } from '../shared/types.ts'
import { post } from './api.ts'
import type { CanvasClient } from './canvas-client.ts'
import { errorKey, type Message } from './locales.ts'

export interface PickerState {
  roots: Root[]
  listing?: BrowseResult
  pending?: 'list' | 'browse' | 'open'
  error?: Message
}

export class ProjectPicker {
  private state: PickerState = { roots: [] }
  private controller?: AbortController
  private retryAction?: () => Promise<void>

  constructor(private client: Pick<CanvasClient, 'openExternal'>, private sessionId: string,
    private publish: (state: PickerState) => void, private close: () => void) {}

  private update(patch: Partial<PickerState>) {
    this.state = { ...this.state, ...patch }
    this.publish(this.state)
  }

  dispose() {
    this.controller?.abort()
    this.controller = undefined
  }

  private async run(kind: NonNullable<PickerState['pending']>, operation: (signal: AbortSignal) => Promise<void>) {
    if (this.controller) return
    const controller = new AbortController()
    this.controller = controller
    this.update({ pending: kind, error: undefined })
    try {
      await operation(controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) {
        this.retryAction = () => this.run(kind, operation)
        this.update({ error: errorKey(error, kind === 'open' ? 'openFailed' : 'browseFailed') })
      }
    } finally {
      if (this.controller === controller) {
        this.controller = undefined
        this.update({ pending: undefined })
      }
    }
  }

  retry() { return this.retryAction?.() }

  load() {
    return this.run('list', async signal => {
      const { roots } = await post('roots.list', { sessionId: this.sessionId }, signal)
      signal.throwIfAborted()
      this.update({ roots })
      const current = roots.find(root => root.kind === 'current') ?? roots[0]
      if (current) await this.read(current.path, false, signal)
    })
  }

  browse(path: string, remember = false) {
    return this.run('browse', signal => this.read(path, remember, signal))
  }

  private async read(path: string, remember: boolean, signal: AbortSignal) {
    const listing = await post('roots.browse', { sessionId: this.sessionId, path, remember }, signal)
    signal.throwIfAborted()
    const roots = this.state.roots.slice()
    if (remember && !roots.some(root => root.path === listing.path)) roots.push({ path: listing.path, kind: 'custom' })
    this.update({ roots, listing })
  }

  open(path: string) {
    return this.run('open', async signal => {
      await this.client.openExternal(this.sessionId, path)
      if (!signal.aborted) this.close()
    })
  }
}
