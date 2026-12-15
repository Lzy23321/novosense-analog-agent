import type { BrowseResult, DefaultLibraryInfo, Root } from '../shared/types.ts'
import { post } from './api.ts'
import type { CanvasClient } from './canvas-client.ts'
import { errorKey, type Message } from './locales.ts'

export interface PickerState {
  roots: Root[]
  defaultLibrary?: DefaultLibraryInfo
  listing?: BrowseResult
  pending?: 'list' | 'browse' | 'open' | 'favorite'
  error?: Message
}

export class ProjectPicker {
  private state: PickerState = { roots: [] }
  private controller?: AbortController
  private retryAction?: () => Promise<void>

  constructor(private client: Pick<CanvasClient, 'openExternal'>, private sessionId: string,
    private publish: (state: PickerState) => void, private close: () => void,
    private options?: { extensions?: string[]; preferWorkspaceRoot?: boolean }) {}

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
        const fallback = kind === 'open' ? 'openFailed' : kind === 'favorite' ? 'favoriteFailed' : 'browseFailed'
        this.update({ error: errorKey(error, fallback) })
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
      const { roots, defaultLibrary } = await post('roots.list', { sessionId: this.sessionId }, signal)
      signal.throwIfAborted()
      this.update({ roots, defaultLibrary })
      const workspacePath = (roots.find(root => root.kind === 'current') ?? roots[0])?.path
      const initialPath = this.options?.preferWorkspaceRoot
        ? (workspacePath ?? defaultLibrary?.path)
        : (defaultLibrary?.exists ? defaultLibrary.path : workspacePath)
      if (initialPath) await this.read(initialPath, false, signal)
    })
  }

  browse(path: string, remember = false) {
    return this.run('browse', signal => this.read(path, remember, signal))
  }

  favorite(path: string) {
    return this.run('favorite', async signal => {
      const { roots } = await post('roots.favorite', { sessionId: this.sessionId, path }, signal)
      signal.throwIfAborted()
      const listing = this.state.listing && this.state.listing.path === path
        ? { ...this.state.listing, favorited: true }
        : this.state.listing
      this.update({ roots, listing })
    })
  }

  unfavorite(path: string) {
    return this.run('favorite', async signal => {
      const { roots } = await post('roots.unfavorite', { sessionId: this.sessionId, path }, signal)
      signal.throwIfAborted()
      const listing = this.state.listing && this.state.listing.path === path
        ? { ...this.state.listing, favorited: false }
        : this.state.listing
      this.update({ roots, listing })
    })
  }

  private async read(path: string, remember: boolean, signal: AbortSignal) {
    const listing = await post('roots.browse', {
      sessionId: this.sessionId,
      path,
      remember,
      ...(this.options?.extensions?.length ? { extensions: this.options.extensions } : {}),
    }, signal)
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
