import { basename, isAbsolute, join } from 'node:path'
import { client as messages } from '../../locale/zh.json' with { type: 'json' }
import { STANDALONE_SESSION_ID, type BridgeSurface, type CanvasEvent, type CanvasRequest, type EditorInfo, type OpenResult } from '../shared/types.ts'
import { locateArtifacts } from './artifact-locator.ts'
import { CanvasListener, type ListenerOptions } from './canvas-listener.ts'
import { codeOf, isRecord, requireThat } from './errors.ts'
import type { EditorInstance } from './ownership.ts'
import { ProjectStore } from './project-store.ts'

export interface WorkspaceAccess {
  sessions: { get(id: string): { id: string } | undefined }
  workingDirectory: { get(session: { id: string }): string }
  workspaceRegistry?: { list(): readonly { path: string }[] }
}
type Options = Omit<ListenerOptions, 'emit'> & { stateDirectory?: string }

export class CanvasService {
  private artifacts?: ReturnType<typeof locateArtifacts>
  private store?: ProjectStore
  private current?: CanvasListener
  private starting?: Promise<CanvasListener>
  private subscribers = new Set<(event: CanvasEvent) => void>()
  private disposed = false
  constructor(private host: WorkspaceAccess, private options: Options) {}

  private load() {
    return this.artifacts ??= locateArtifacts(this.options.env).catch(error => {
      this.artifacts = undefined
      throw error
    })
  }

  async runtime() { return (await this.load()).runtime }

  async workspace(sessionId: string) {
    let path: string | undefined
    if (sessionId !== STANDALONE_SESSION_ID) {
      const session = this.host.sessions.get(sessionId)
      requireThat(session && session.id === sessionId, 'SESSION_NOT_FOUND', '请先打开会话', 404)
      path = this.host.workingDirectory.get(session)
      requireThat(path && isAbsolute(path), 'WORKSPACE_REQUIRED', '请先选择工作区')
    }
    const runtime = await this.runtime()
    const store = this.store ??= new ProjectStore(runtime, { stateDirectory: this.options.stateDirectory, baseDirectory: this.options.env?.NOVOSENSE_BASE_DIR })
    return { root: path ? await store.workspace(path) : await store.standaloneWorkspace(), store }
  }

  private registered() {
    return this.host.workspaceRegistry?.list().map(item => item.path) ?? []
  }

  async roots(sessionId: string) {
    const { store, root } = await this.workspace(sessionId)
    return store.roots(root, this.registered(), sessionId === STANDALONE_SESSION_ID)
  }

  private async allowedRoots(sessionId: string, store: ProjectStore, root: string) {
    if (sessionId === STANDALONE_SESSION_ID) return (await store.roots(root, this.registered(), true)).roots
  }

  async browse({ sessionId, path, remember, extensions }: CanvasRequest<'roots.browse'>) {
    const { store, root } = await this.workspace(sessionId)
    return store.browse(root, path, remember, await this.allowedRoots(sessionId, store, root), this.registered(), extensions)
  }

  async favorite({ sessionId, path }: CanvasRequest<'roots.favorite'>, enabled: boolean) {
    requireThat(sessionId !== STANDALONE_SESSION_ID, 'FORBIDDEN', messages.accessDenied, 403)
    const { store, root } = await this.workspace(sessionId)
    return store.favorite(root, path, enabled, this.registered())
  }

  private emit = (event: CanvasEvent) => {
    if (event.sessionId === STANDALONE_SESSION_ID) return
    for (const subscriber of this.subscribers) subscriber(event)
  }

  subscribe(subscriber: (event: CanvasEvent) => void) {
    this.subscribers.add(subscriber)
    return () => this.subscribers.delete(subscriber)
  }

  private async start(store: ProjectStore) {
    const { assets, runtime } = await this.load()
    requireThat(!this.disposed, 'CANVAS_CLOSED')
    if (this.current && !this.current.stopped) return this.current
    return this.starting ??= new CanvasListener(runtime, assets, store, { ...this.options, emit: this.emit }).start()
      .then(listener => this.current = listener).finally(() => { this.starting = undefined })
  }

  private list(sessionId: string, root: string) {
    if (!this.current || this.current.stopped) return []
    return [...this.current.instances.values()].filter(item => item.sessionId === sessionId && item.root === root)
  }

  private async liveCount(instance: EditorInstance, signal: AbortSignal) {
    if (!this.current || !instance.binding?.session.online || !instance.control || instance.handoff) return null
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(450)])
    try {
      const runtime = await this.runtime()
      const context = await this.current.track(instance.execute(deadline, false, ({ client }) =>
        runtime.executeOperation('get_context', { refresh: true }, { client })))
      if (isRecord(context) && context.projectId === instance.binding?.projectId && typeof context.instanceCount === 'number' &&
          Number.isSafeInteger(context.instanceCount) && context.instanceCount >= 0) return context.instanceCount
    } catch (error) {
      signal.throwIfAborted()
      if (!deadline.aborted && !['TAB_NOT_ACTIVE', 'PAIRING_REQUIRED', 'PROJECT_BINDING_MISMATCH'].includes(codeOf(error))) this.options.report(error)
    }
    return null
  }

  async status(sessionId: string, refresh?: AbortSignal, exposePaths = true) {
    const { root, store } = await this.workspace(sessionId)
    const list = this.list(sessionId, root)
    const counts = refresh && await Promise.all(list.map(instance => this.liveCount(instance, refresh)))
    const instances = list.map(instance => {
      const info = instance.info()
      const file = store.metadata(instance.id, info.projectId)
      return { ...info, filePath: info.filePath === undefined ? file?.filePath : info.filePath, projectTitle: info.projectTitle ?? file?.projectTitle }
    })
    const editors = instances.map((info, index): EditorInfo => {
      const file = store.metadata(info.editorInstanceId, info.projectId)
      return {
        ...info, surface: info.surface === 'standalone' ? 'tab' : sessionId === STANDALONE_SESSION_ID ? 'main' : 'sidebar',
        fileName: info.filePath ? basename(info.filePath) : null, projectTitle: info.projectTitle ?? list[index].binding?.name ?? null,
        partCount: counts?.[index] ?? file?.partCount ?? null,
      }
    })
    if (!exposePaths) {
      for (const info of [...instances, ...editors]) delete info.filePath
    }
    return { workspaceRoot: root, defaultLibraryPath: exposePaths ? join(root, '.analog-canvas') : undefined, instances, editors }
  }

  async target({ sessionId, editorInstanceId }: CanvasRequest<'handoff.start'>) {
    const { root } = await this.workspace(sessionId)
    const instance = this.list(sessionId, root).find(item => item.id === editorInstanceId)
    requireThat(instance && this.current, 'INSTANCE_NOT_FOUND', '编辑器不属于此会话或工作区', 404)
    return { listener: this.current, instance }
  }

  async open(input: CanvasRequest<'open'>, fromTool = false, signal?: AbortSignal): Promise<OpenResult> {
    const { sessionId, editorInstanceId, theme, locale, newInstance, requestPairing } = input
    requireThat(sessionId !== STANDALONE_SESSION_ID || (!fromTool && !requestPairing), 'FORBIDDEN', messages.accessDenied, 403)
    requireThat(!newInstance || !editorInstanceId)
    const { root, store } = await this.workspace(sessionId)
    signal?.throwIfAborted()
    const listener = await this.start(store)
    signal?.throwIfAborted()
    const instances = this.list(sessionId, root)
    requireThat(!fromTool || newInstance || editorInstanceId || instances.length <= 1, 'INSTANCE_REQUIRED', '请指定编辑器实例')
    const previous = !newInstance && instances.find(item => !editorInstanceId || item.id === editorInstanceId)
    requireThat(!editorInstanceId || previous, 'INSTANCE_NOT_FOUND', '编辑器不属于此会话或工作区', 404)
    const instance = previous || listener.create(sessionId, root, 'Analog Canvas')
    requireThat(!instance.closing, 'EDITOR_BUSY', '编辑器正在关闭', 409)
    if (theme || locale) instance.setTheme(theme ?? instance.theme, locale)
    if (requestPairing || fromTool) instance.requestPairing()
    if (fromTool) this.emit({ type: previous ? 'focus' : 'open', sessionId, editorInstanceId: instance.id, title: instance.title })
    if (instance.control || instance.handoff || (fromTool && previous)) return { ...instance.info(), defaultLibraryPath: instance.defaultLibraryPath }
    instance.surface = 'sidebar'
    const ticket = listener.ticket(instance)
    return fromTool ? instance.info() : ticket
  }

  async openExternal({ sessionId, path, theme, locale }: CanvasRequest<'project.openExternal'>) {
    const { root, store } = await this.workspace(sessionId)
    const allowed = await this.allowedRoots(sessionId, store, root)
    const listener = await this.start(store)
    const instance = listener.create(sessionId, root, basename(path))
    try {
      await listener.track(store.queueExternal(instance.id, path, allowed))
      if (theme || locale) instance.setTheme(theme ?? instance.theme, locale)
      return listener.ticket(instance)
    } catch (error) {
      listener.remove(instance)
      throw error
    }
  }

  async exportFile({ sessionId, directory, fileName, bytesBase64, overwrite }: CanvasRequest<'project.export'>) {
    const { root, store } = await this.workspace(sessionId)
    const allowed = await this.allowedRoots(sessionId, store, root)
    return store.exportFile(directory, fileName, bytesBase64, !!overwrite, allowed)
  }

  async readImport({ sessionId, paths }: CanvasRequest<'project.readImport'>) {
    const { root, store } = await this.workspace(sessionId)
    const allowed = await this.allowedRoots(sessionId, store, root)
    return store.readImportFiles(paths, allowed)
  }

  async inspect(input: CanvasRequest<'editor.inspect'>, signal: AbortSignal) {
    const { listener, instance } = await this.target(input)
    requireThat(!instance.closing, 'EDITOR_BUSY', '编辑器正在关闭', 409)
    const ownerGeneration = instance.generation
    const state = await listener.track(instance.inspect(signal))
    return { sessionId: input.sessionId, editorInstanceId: instance.id, ownerGeneration, state }
  }

  async save(input: CanvasRequest<'editor.save'>, signal: AbortSignal) {
    const { listener, instance } = await this.target(input)
    const result = await listener.track(instance.save(input.projectName, signal))
    return { sessionId: input.sessionId, editorInstanceId: instance.id, result }
  }

  async close(input: CanvasRequest<'editor.close'>, signal: AbortSignal) {
    const { sessionId, editorInstanceId, expectedGeneration, force } = input
    const { root } = await this.workspace(sessionId)
    const listener = this.current
    const instance = listener?.instances.get(editorInstanceId)
    const closed = { sessionId, editorInstanceId, closed: true }
    if (!instance || !listener) return closed
    requireThat(instance.sessionId === sessionId && instance.root === root, 'INSTANCE_NOT_FOUND', '编辑器不属于此会话或工作区', 404)
    requireThat(expectedGeneration === undefined || expectedGeneration === instance.generation, 'INSTANCE_STALE', '编辑器已重新连接', 409)
    requireThat(!instance.handoff, 'HANDOFF_BUSY', '窗口正在交接', 409)
    requireThat(!instance.closing && !instance.editing && !instance.saving, 'EDITOR_BUSY', '编辑器忙，请稍后重试', 409)
    requireThat(instance.surface !== 'standalone', 'STANDALONE_ACTIVE', '请先返回原窗口', 409)
    instance.closing = true
    let prepared = false
    try {
      if (!force && instance.control) {
        const state = await listener.track(instance.requestCommand('editor-prepare-close', {}, signal, 5000)) as {
          dirty: boolean; unsafe: boolean; pendingEdits: boolean; busy: boolean
        }
        prepared = true
        requireThat(!(state.dirty || state.unsafe || state.pendingEdits || state.busy), 'UNSAVED_CHANGES', '工程有未保存的修改或操作尚未完成', 409)
      }
      signal.throwIfAborted()
      if (instance.control) {
        try {
          await listener.track(instance.requestCommand('editor-commit-close', {}, signal, force ? 400 : 3000))
        } catch (error) {
          if (!force && codeOf(error) === 'EDITOR_COMMAND_TIMEOUT') throw error
          if (!['EDITOR_DISCONNECTED', 'EDITOR_COMMAND_TIMEOUT', 'EDITOR_COMMAND_CANCELLED'].includes(codeOf(error))) throw error
        }
      }
      prepared = false
      listener.remove(instance)
      return closed
    } finally {
      if (prepared && instance.control?.readyState === 1) {
        try {
          await listener.track(instance.requestCommand('editor-cancel-close', {}, AbortSignal.timeout(1000), 1000))
        } catch (error) {
          this.options.report(error)
        }
      }
      instance.closing = false
    }
  }

  async handoff(input: CanvasRequest<'handoff.start'>, surface: BridgeSurface, signal: AbortSignal) {
    const { listener, instance } = await this.target(input)
    requireThat(!instance.closing, 'EDITOR_BUSY', '编辑器正在关闭', 409)
    if (!instance.control && surface === 'sidebar' && !instance.handoff) {
      instance.surface = 'sidebar'
      return listener.ticket(instance)
    }
    const requestId = await listener.track(instance.prepare(surface, signal))
    return { ...listener.ticket(instance, requestId), requestId }
  }

  async dispose() {
    this.disposed = true
    this.subscribers.clear()
    if (this.starting) await this.starting
    await this.current?.close()
  }
}
