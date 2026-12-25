import { basename, isAbsolute, join } from 'node:path'
import { client as messages } from '../../locale/zh.json' with { type: 'json' }
import { STANDALONE_SESSION_ID, type BridgeSurface, type CanvasEvent, type CanvasRequest, type EditorInfo, type FileConflictOwner, type OpenResult } from '../shared/types.ts'
import { locateArtifacts } from './artifact-locator.ts'
import { CanvasListener, type ListenerOptions } from './canvas-listener.ts'
import { CanvasError, codeOf, isRecord, requireThat } from './errors.ts'
import type { Binding, CallerBaseline, EditorInstance } from './ownership.ts'
import { inside, ProjectStore } from './project-store.ts'

export interface AgentLike {
  readonly id?: string
  readonly session: {
    readonly id: string
    readonly header?: { readonly origin?: string }
  }
}
export interface SubagentsAccess {
  rootOf(caller: AgentLike): AgentLike
}
export interface CallerContext {
  readonly agent: AgentLike
  readonly callerSessionId: string
  readonly ownerSessionId: string
  readonly delegated: boolean
}
export interface EditEntrySnapshot {
  readonly binding: Binding
  readonly baseline?: CallerBaseline
  readonly baselineEpoch: number
  readonly callerEpoch: number
  readonly allowRootBypass: boolean
}
export interface WorkspaceAccess {
  sessions: { get(id: string): { id: string } | undefined }
  workingDirectory: { get(session: { id: string }): string }
  workspaceRegistry?: { list(): readonly { path: string }[] }
  subagents?: SubagentsAccess
}
type Options = Omit<ListenerOptions, 'emit'> & { stateDirectory?: string }

export class CanvasService {
  private artifacts?: ReturnType<typeof locateArtifacts>
  private store?: ProjectStore
  private current?: CanvasListener
  private starting?: Promise<CanvasListener>
  private subscribers = new Set<(event: CanvasEvent) => void>()
  private activeExportPaths = new Set<string>()
  private disposed = false
  constructor(private host: WorkspaceAccess, private options: Options) {}

  private load() {
    return this.artifacts ??= locateArtifacts(this.options.env).catch(error => {
      this.artifacts = undefined
      throw error
    })
  }

  async runtime() { return (await this.load()).runtime }

  resolveCallerContext(agent?: AgentLike): CallerContext {
    const callerSessionId = agent?.session?.id
    requireThat(agent && typeof callerSessionId === 'string' && callerSessionId.length > 0 && callerSessionId !== STANDALONE_SESSION_ID,
      'SESSION_REQUIRED', '请先在工作区会话中操作画布', 403)
    const subagents = this.host.subagents
    if (subagents) {
      let ownerAgent: AgentLike
      try {
        ownerAgent = subagents.rootOf(agent)
      } catch {
        throw new CanvasError('FORBIDDEN', '当前子助手无权访问主会话画布', 403)
      }
      const ownerSessionId = ownerAgent?.session?.id
      requireThat(typeof ownerSessionId === 'string' && ownerSessionId.length > 0 && ownerSessionId !== STANDALONE_SESSION_ID,
        'FORBIDDEN', '当前子助手无权访问主会话画布', 403)
      return {
        agent,
        callerSessionId,
        ownerSessionId,
        delegated: ownerAgent !== agent || ownerSessionId !== callerSessionId,
      }
    }
    requireThat(agent.session.header?.origin !== 'subagent', 'FORBIDDEN', '当前子助手无权访问主会话画布', 403)
    return { agent, callerSessionId, ownerSessionId: callerSessionId, delegated: false }
  }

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

  async workspaceForCaller(caller: CallerContext) {
    const { root: ownerRoot, store } = await this.workspace(caller.ownerSessionId)
    if (!caller.delegated) return { ownerRoot, callerRoot: ownerRoot, store }
    const { root: callerRoot } = await this.workspace(caller.callerSessionId)
    requireThat(inside(ownerRoot, callerRoot), 'FORBIDDEN', '子助手工作目录不在主会话工作区内', 403)
    return { ownerRoot, callerRoot, store }
  }

  reserveExportPath(canonicalPath: string): () => void {
    requireThat(!this.activeExportPaths.has(canonicalPath), 'EXPORT_CONFLICT', '目标导出路径正在被另一个操作写入，请稍后重试或换用不同文件名', 409)
    this.activeExportPaths.add(canonicalPath)
    let released = false
    return () => {
      if (released) return
      released = true
      this.activeExportPaths.delete(canonicalPath)
    }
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
    if (event.sessionId === STANDALONE_SESSION_ID && event.type !== 'closed') return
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
    if (!this.current || !instance.binding?.session.online || !instance.control || instance.handoffBusy || instance.closing || instance.busy) return null
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(450)])
    try {
      const runtime = await this.runtime()
      const context = await this.current.track(instance.execute(deadline, false, ({ client }) =>
        runtime.executeOperation('get_context', { refresh: true }, { client }), { queue: false }))
      if (isRecord(context) && context.projectId === instance.binding?.projectId && typeof context.instanceCount === 'number' &&
          Number.isSafeInteger(context.instanceCount) && context.instanceCount >= 0) return context.instanceCount
    } catch (error) {
      signal.throwIfAborted()
      if (!deadline.aborted && !['TAB_NOT_ACTIVE', 'PAIRING_REQUIRED', 'PROJECT_BINDING_MISMATCH', 'EDITOR_BUSY'].includes(codeOf(error))) this.options.report(error)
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

  captureEditEntrySnapshots(caller: CallerContext): Map<string, EditEntrySnapshot> {
    const snapshots = new Map<string, EditEntrySnapshot>()
    if (!this.current || this.current.stopped) return snapshots
    for (const instance of this.current.instances.values()) {
      if (instance.sessionId !== caller.ownerSessionId || !instance.binding) continue
      const binding = instance.binding
      snapshots.set(instance.id, {
        binding,
        baseline: instance.snapshotBaseline(binding, caller.callerSessionId),
        baselineEpoch: binding.baselineEpoch,
        callerEpoch: instance.callerBaselineEpoch(binding, caller.callerSessionId),
        allowRootBypass: !caller.delegated && binding.rootBypassAllowed && !binding.otherWriterTouched && !binding.baselineBlocked,
      })
    }
    return snapshots
  }

  async target({ sessionId, editorInstanceId }: CanvasRequest<'handoff.start'>) {
    const { root, store } = await this.workspace(sessionId)
    const instance = this.list(sessionId, root).find(item => item.id === editorInstanceId)
    requireThat(instance && this.current, 'INSTANCE_NOT_FOUND', '编辑器不属于此会话或工作区', 404)
    return { listener: this.current, instance, store }
  }

  async inspectDelegatedOpen(caller: CallerContext, editorInstanceId?: string) {
    const { ownerRoot } = await this.workspaceForCaller(caller)
    const instances = this.list(caller.ownerSessionId, ownerRoot)
    if (!editorInstanceId) {
      requireThat(instances.length <= 1, 'INSTANCE_REQUIRED', '请指定编辑器实例')
      requireThat(instances.length === 1, 'PAIRING_REQUIRED', '请先由主会话打开画布并完成配对', 409)
    }
    const instance = instances.find(item => !editorInstanceId || item.id === editorInstanceId)
    requireThat(instance, 'INSTANCE_NOT_FOUND', '编辑器不属于此会话或工作区', 404)
    requireThat(!instance.closing, 'EDITOR_BUSY', '编辑器正在关闭', 409)
    const ready = instance.isAgentReady()
    const info = instance.info()
    return { ...info, ...(ready ? {} : { code: 'PAIRING_REQUIRED' as const }) }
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
      if (error instanceof CanvasError && error.code === 'FILE_CONFLICT' && typeof error.details?.ownerInstanceId === 'string') {
        const holder = listener.instances.get(error.details.ownerInstanceId)
        if (holder) {
          const info = holder.info()
          const fileMeta = store.metadata(holder.id, info.projectId)
          const conflictPath = typeof error.details.filePath === 'string' ? error.details.filePath : null
          const pathMismatch = Boolean(conflictPath && info.filePath && info.filePath !== conflictPath)
          const filePath = conflictPath ?? info.filePath ?? null
          const owner: FileConflictOwner = {
            editorInstanceId: holder.id,
            sessionId: holder.sessionId,
            surface: holder.surface,
            ownerGeneration: holder.generation,
            projectTitle: info.projectTitle ?? fileMeta?.projectTitle ?? holder.binding?.name ?? null,
            filePath,
            dirty: info.dirty,
            unsafe: info.unsafe,
            pendingEdits: info.pendingEdits,
            busy: info.busy,
            pairing: holder.pairing,
            agentBusy: holder.agentBusy || holder.handoffBusy || holder.closing || holder.saving || pathMismatch,
          }
          throw new CanvasError('FILE_CONFLICT', error.message, 409, { owner })
        }
        throw new CanvasError('FILE_CONFLICT', error.message, 409)
      }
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

  private assertExpectedPath(store: ProjectStore, instance: EditorInstance, expectedFilePath: string | null | undefined) {
    if (expectedFilePath === undefined) return
    if (expectedFilePath === null) {
      requireThat(!instance.liveState?.filePath && !store.hasAnyWriter(instance.id), 'INSTANCE_STALE', '画布打开的工程已变更', 409)
      return
    }
    const livePath = instance.liveState?.filePath
    requireThat(
      store.writerOf(expectedFilePath) === instance.id && (livePath === undefined || livePath === expectedFilePath),
      'INSTANCE_STALE',
      '画布打开的工程已变更',
      409,
    )
  }

  async save(input: CanvasRequest<'editor.save'>, signal: AbortSignal) {
    const { listener, instance, store } = await this.target(input)
    requireThat(input.expectedGeneration === undefined || input.expectedGeneration === instance.generation, 'INSTANCE_STALE', '编辑器已重新连接', 409)
    this.assertExpectedPath(store, instance, input.expectedFilePath)
    requireThat(!instance.closing && !instance.handoffBusy && !instance.agentActive, 'EDITOR_BUSY', '编辑器忙，请稍后重试', 409)
    const result = await listener.track(instance.save(input.projectName, signal))
    return { sessionId: input.sessionId, editorInstanceId: instance.id, result }
  }

  async close(input: CanvasRequest<'editor.close'>, signal: AbortSignal) {
    const { sessionId, editorInstanceId, expectedGeneration, expectedFilePath, force, reason, allowPaired } = input
    const { root, store } = await this.workspace(sessionId)
    const listener = this.current
    const instance = listener?.instances.get(editorInstanceId)
    const closed = { sessionId, editorInstanceId, closed: true }
    if (!instance || !listener) return closed
    requireThat(instance.sessionId === sessionId && instance.root === root, 'INSTANCE_NOT_FOUND', '编辑器不属于此会话或工作区', 404)
    const protectedClose = reason === 'evict' || reason === 'move'
    if (protectedClose) {
      requireThat(!force, 'INVALID_REQUEST', '受保护关闭不支持强制模式', 400)
      requireThat(expectedGeneration !== undefined && expectedGeneration === instance.generation, 'INSTANCE_STALE', '编辑器已重新连接', 409)
      requireThat(instance.control?.readyState === 1, 'EDITOR_DISCONNECTED', '编辑器已断开', 409)
      requireThat(!instance.handoffBusy, 'HANDOFF_BUSY', '窗口正在交接', 409)
      requireThat(!instance.closing && !instance.saving && !instance.agentBusy, 'EDITOR_BUSY', '编辑器忙，请稍后重试', 409)
      requireThat(instance.surface !== 'standalone', 'STANDALONE_ACTIVE', '请先返回原窗口', 409)
      if (reason === 'evict' && !allowPaired) {
        requireThat(instance.pairing !== 'paired', 'EDITOR_PAIRED', '画布已配对助手，跳过自动回收', 409)
      }
      this.assertExpectedPath(store, instance, expectedFilePath)
    } else {
      requireThat(expectedGeneration === undefined || expectedGeneration === instance.generation, 'INSTANCE_STALE', '编辑器已重新连接', 409)
      requireThat(!instance.handoffBusy, 'HANDOFF_BUSY', '窗口正在交接', 409)
      requireThat(!instance.closing && !instance.editing && !instance.saving, 'EDITOR_BUSY', '编辑器忙，请稍后重试', 409)
      requireThat(instance.surface !== 'standalone', 'STANDALONE_ACTIVE', '请先返回原窗口', 409)
      this.assertExpectedPath(store, instance, expectedFilePath)
    }
    instance.beginClosing()
    let prepared = false
    try {
      if (!force && instance.control) {
        const state = await listener.track(instance.requestCommand('editor-prepare-close', {}, signal, 5000)) as {
          dirty: boolean; unsafe: boolean; pendingEdits: boolean; busy: boolean; filePath?: string | null; bound?: boolean
        }
        prepared = true
        requireThat(expectedGeneration === undefined || expectedGeneration === instance.generation, 'INSTANCE_STALE', '编辑器已重新连接', 409)
        if (expectedFilePath !== undefined) {
          if (expectedFilePath === null) {
            requireThat(!state.filePath && !state.bound && !store.hasAnyWriter(instance.id), 'INSTANCE_STALE', '画布打开的工程已变更', 409)
          } else {
            requireThat(state.filePath === expectedFilePath && store.writerOf(expectedFilePath) === instance.id, 'INSTANCE_STALE', '画布打开的工程已变更', 409)
          }
        }
        requireThat(!(state.dirty || state.unsafe || state.pendingEdits || state.busy), 'UNSAVED_CHANGES', '工程有未保存的修改或操作尚未完成', 409)
      }
      signal.throwIfAborted()
      if (instance.control) {
        try {
          await listener.track(instance.requestCommand('editor-commit-close', reason ? { reason } : {}, signal, force ? 400 : 3000))
        } catch (error) {
          if (!force && codeOf(error) === 'EDITOR_COMMAND_TIMEOUT') throw error
          if (!['EDITOR_DISCONNECTED', 'EDITOR_COMMAND_TIMEOUT', 'EDITOR_COMMAND_CANCELLED'].includes(codeOf(error))) throw error
        }
      }
      prepared = false
      const closingTitle = instance.liveState?.projectTitle || instance.title
      listener.remove(instance)
      this.emit({ type: 'closed', sessionId: instance.sessionId, editorInstanceId: instance.id, title: closingTitle })
      return closed
    } finally {
      if (prepared && instance.control?.readyState === 1) {
        try {
          await listener.track(instance.requestCommand('editor-cancel-close', {}, AbortSignal.timeout(1000), 1000))
        } catch (error) {
          this.options.report(error)
        }
      }
      instance.endClosing()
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
    this.activeExportPaths.clear()
    if (this.starting) await this.starting
    await this.current?.close()
  }
}
