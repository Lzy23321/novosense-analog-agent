import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { defineTool, type ParameterSchemaSpec, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { tools as messages } from '../../locale/zh.json' with { type: 'json' }
import type { AgentClient, BootstrapSnapshot, CanvasRuntime } from './artifact-locator.ts'
import type { AgentLike, CallerContext, CanvasService } from './canvas-service.ts'
import { abortable, CanvasError, codeOf, isRecord, requireThat } from './errors.ts'
import { hasHistoryEdit, type OrderedNestedGuard } from './ownership.ts'
import { inside } from './project-store.ts'

export interface ToolRegistry { register(tool: ToolDefinition): () => void }
const reads = ['get_context', 'inspect', 'verify', 'netlist_code'] as const
const writes = ['apply_actions', 'advanced_transact'] as const
const formats = ['eda-source', 'eda-source-v3', 'svg', 'spice', 'spectre'] as const
const CONFLICT_CODES = new Set(['STATE_CHANGED', 'STALE_REVISION', 'STALE_STRUCTURE_REVISION'])
const CELL_TARGET_COMMANDS = new Set(['delete-cell', 'rename-cell', 'set-top-cell'])
const target = { editorInstanceId: { type: 'string', description: '同时打开多张画布时，必须指定目标实例 ID。' } } as const
const input = { type: 'object', additionalProperties: true, description: '操作参数，格式见 canvas_describe。' } as const
const declarations = [
  { name: 'canvas_status', description: messages.status, parameters: {} },
  { name: 'canvas_open', description: messages.open,
    parameters: { editorInstanceId: { type: 'string', description: messages.existing },
      createNew: { type: 'boolean', default: false, description: messages.createNew } } },
  { name: 'canvas_read', description: '读取已配对工程的最新状态。netlist_code 仅支持读取 SPICE 或 Spectre 网表。',
    parameters: { ...target, operation: { type: 'string', enum: reads, required: true, description: '读取操作名。' }, input } },
  { name: 'canvas_edit', description: '先检查实时状态，再对已配对的当前工程提交一次编辑事务。若提交结果不确定，禁止重复提交。',
    parameters: { ...target, operation: { type: 'string', enum: writes, required: true, description: '编辑操作名。' }, input: { ...input, required: true } } },
  { name: 'canvas_save', description: '为已配对画布设置工程名称（可选）并将当前电路保存到工作区 .analog-canvas 目录或已绑定的 .icproj.json 文件。画完电路并通过校验后，应命名并保存。',
    parameters: { ...target, projectName: { type: 'string', description: '工程名称（如 cmos_inverter、bandgap_v1）。首次保存未命名画布时建议提供清晰名称；已绑定文件时传入会同步更新工程标题。' } } },
  { name: 'canvas_export', description: '将配对画布电路导出并原子写入工作区，支持 svg 矢量图、spectre/spice 网表及结构化交换文件（普通单线用 eda-source v2，含总线/向量如 D<7:0> 须用 eda-source-v3）。',
    parameters: { ...target, format: { type: 'string', enum: formats, default: 'eda-source', description: '导出格式：svg、spectre、spice、eda-source（单线 v2 默认）、eda-source-v3（含总线/向量）。' },
      documentId: { type: 'string', description: '要导出的文档 ID，默认使用首个文档。' },
      outputPath: { type: 'string', required: true, description: '相对于工作区的文件路径。父目录必须已存在，目标文件如已存在将被覆盖。' } } },
  { name: 'canvas_describe', description: '查询本地操作的输入格式或高级编辑契约。用 action 或 field 缩小查询范围，或单独指定 editKind。',
    parameters: {
      tool: { type: 'string', enum: [...reads, ...writes], description: '要查询的操作名，与 editKind 互斥。' },
      action: { type: 'string', description: '筛选 apply_actions 或 inspect 的动作，netlist_code 仅支持 read。' },
      field: { type: 'string', description: '要查询的输入字段路径。' },
      editKind: { type: 'string', description: '要查询契约的高级编辑类型。' },
    } },
] as const satisfies readonly { name: string; description: string; parameters: ParameterSchemaSpec }[]

type Args = Record<string, unknown>

function describe(runtime: CanvasRuntime, { tool, field, action, editKind }: Args) {
  if (typeof editKind === 'string') {
    requireThat(!tool && /^[a-z][a-z_]{0,80}$/.test(editKind) && !/cloud|simulation|gallery|auth/.test(editKind))
    return runtime.editContract(editKind)
  }
  requireThat(typeof tool === 'string' && [...reads, ...writes].some(name => name === tool))
  requireThat(!field || (typeof field === 'string' && /^[a-zA-Z][\w.]{0,99}$/.test(field) && !field.includes('taskRef')))
  requireThat(!action || (typeof action === 'string' && (tool === 'apply_actions' || tool === 'inspect' || (tool === 'netlist_code' && action === 'read'))))
  const contract = runtime.describeToolContract({ tool, field: typeof field === 'string' ? field : undefined,
    operations: tool === 'netlist_code' ? ['read'] : typeof action === 'string' ? [action] : undefined })
  if (isRecord(contract) && isRecord(contract.inputSchema)) {
    if (isRecord(contract.inputSchema.properties)) delete contract.inputSchema.properties.taskRef
    if (!field && !action && JSON.stringify(contract).length > 12_000) {
      return { tool, operations: contract.operations, fields: Object.keys(isRecord(contract.inputSchema.properties) ? contract.inputSchema.properties : {}) }
    }
  }
  return contract
}

function checked(value: unknown) {
  if (isRecord(value) && (value.ok === false || isRecord(value.error))) {
    const error = isRecord(value.error) ? value.error : value
    const rawCode = codeOf(error)
    const code = CONFLICT_CODES.has(rawCode) ? 'CANVAS_WRITE_CONFLICT' : rawCode
    throw new CanvasError(code, typeof error.message === 'string' ? error.message.slice(0, 400) : '画布操作失败，请检查当前项目')
  }
  return value
}

function collectCommandCellTargets(fields: Args): string[] {
  const ids = new Set<string>()
  const inspectCommand = (cmd: unknown) => {
    if (!isRecord(cmd) || typeof cmd.kind !== 'string') return
    if (CELL_TARGET_COMMANDS.has(cmd.kind) && typeof cmd.id === 'string') {
      ids.add(cmd.id)
    } else if (cmd.kind === 'batch' && Array.isArray(cmd.commands)) {
      for (const nested of cmd.commands) inspectCommand(nested)
    }
  }
  if (Array.isArray(fields.actions)) {
    for (const action of fields.actions) inspectCommand(action)
  }
  if (fields.command !== undefined) inspectCommand(fields.command)
  return [...ids]
}

interface ResolvedExportTarget {
  outputPath: string
  parent: string
  name: string
  canonical: string
}

async function resolveExportTarget(ownerRoot: string, callerRoot: string, outputPath: unknown): Promise<ResolvedExportTarget> {
  requireThat(
    typeof outputPath === 'string' &&
    outputPath.length > 0 &&
    !outputPath.includes('\0') &&
    !outputPath.includes('\\') &&
    !outputPath.split('/').includes('..'),
    'OUTPUT_PATH_INVALID',
  )
  const resolved = resolve(callerRoot, outputPath)
  const name = basename(resolved)
  requireThat(
    resolved !== callerRoot &&
    inside(callerRoot, resolved) &&
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.toLowerCase().endsWith('.icproj.json') &&
    !resolved.split('/').includes('.analog-canvas'),
    'OUTPUT_PATH_INVALID',
  )
  const parent = await realpath(dirname(resolved))
  const canonical = join(parent, name)
  requireThat(
    inside(callerRoot, parent) &&
    inside(ownerRoot, parent) &&
    !canonical.split('/').includes('.analog-canvas'),
    'OUTPUT_PATH_INVALID',
  )
  return { outputPath, parent, name, canonical }
}

async function writeExportFile(
  runtime: CanvasRuntime,
  client: AgentClient,
  targetInfo: ResolvedExportTarget,
  args: Args,
  documents: string[],
  signal: AbortSignal,
) {
  const { format = 'eda-source', documentId = documents[0] } = args
  const directory = await open(targetInfo.parent, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const pinned = `/proc/self/fd/${directory.fd}`
    const file = join(pinned, targetInfo.name)
    const previous = await lstat(file).catch(error => {
      if (codeOf(error) !== 'ENOENT') throw error
      return null
    })
    requireThat(!previous || previous.isFile(), 'OUTPUT_PATH_INVALID')
    let bytes: Buffer
    if (format === 'spice' || format === 'spectre') {
      const result = checked(await runtime.executeOperation('netlist_code', { action: 'read', format, documentId }, { client }))
      requireThat(isRecord(result) && isRecord(result.netlist) && result.netlist.status === 'ready' && typeof result.netlist.text === 'string', 'NETLIST_BLOCKED')
      bytes = Buffer.from(result.netlist.text)
    } else {
      requireThat(formats.some(value => value === format) && typeof documentId === 'string')
      const result = checked(await client.fileResource({ apiVersion: runtime.agentAdapter.AGENT_API_VERSION,
        requestId: randomUUID(), operation: 'download', artifact: format, documentId }))
      requireThat(isRecord(result) && isRecord(result.artifact) && result.artifact.encoding === 'base64' && typeof result.artifact.data === 'string', 'EXPORT_INVALID')
      bytes = Buffer.from(result.artifact.data, 'base64')
      requireThat(bytes.length === result.artifact.byteLength && createHash('sha256').update(bytes).digest('hex') === result.artifact.sha256, 'EXPORT_INVALID')
    }
    requireThat(await realpath(pinned) === targetInfo.parent, 'OUTPUT_PATH_INVALID')
    signal.throwIfAborted()
    await runtime.writeDurable(file, bytes)
    return { path: targetInfo.canonical, format, bytes: bytes.length }
  } finally {
    await directory.close()
  }
}

function snapshotsMatchAllDocs(before: BootstrapSnapshot, after: BootstrapSnapshot) {
  if (before.project.documents.length !== after.project.documents.length) return false
  const afterMap = new Map(after.project.documents.map(doc => [doc.id, doc.revision]))
  return before.project.documents.every(doc => afterMap.get(doc.id) === doc.revision)
}

async function verifyLiveAccess(service: CanvasService, agent: AgentLike, expectedOwnerSessionId: string, expectedOwnerRoot: string) {
  const live = service.resolveCallerContext(agent)
  requireThat(live.ownerSessionId === expectedOwnerSessionId, 'FORBIDDEN', '会话归属已变更', 403)
  const ws = await service.workspaceForCaller(live)
  requireThat(ws.ownerRoot === expectedOwnerRoot, 'FORBIDDEN', '工作区已变更', 403)
  return { caller: live, ...ws }
}

async function invoke(service: CanvasService, name: string, args: Args, caller: CallerContext, signal: AbortSignal) {
  const entrySnapshots = name === 'canvas_edit' ? service.captureEditEntrySnapshots(caller) : undefined
  const { ownerRoot, callerRoot } = await service.workspaceForCaller(caller)
  if (name === 'canvas_status') return service.status(caller.ownerSessionId, signal, false)
  const runtime = await service.runtime()
  signal.throwIfAborted()
  if (name === 'canvas_describe') return describe(runtime, args)
  let editorInstanceId = typeof args.editorInstanceId === 'string' ? args.editorInstanceId : undefined
  if (name === 'canvas_open') {
    requireThat(args.createNew === undefined || typeof args.createNew === 'boolean')
    if (caller.delegated) {
      requireThat(args.createNew !== true, 'FORBIDDEN', '子助手不能新建画布，请由主会话打开并配对后传入 editorInstanceId', 403)
      return service.inspectDelegatedOpen(caller, editorInstanceId)
    }
    let instance = await service.open({ sessionId: caller.ownerSessionId, editorInstanceId, newInstance: args.createNew === true }, true, signal)
    if (instance.pairing === 'pending' && instance.connected) {
      const deadline = Date.now() + 600
      while (Date.now() < deadline && !signal.aborted) {
        const current = (await service.status(caller.ownerSessionId, undefined, false)).instances.find(item => item.editorInstanceId === instance.editorInstanceId)
        if (!current || current.pairing !== 'pending') {
          if (current) instance = current
          break
        }
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      signal.throwIfAborted()
    }
    return { ...instance, ...(instance.pairing === 'paired' ? {} : { code: 'PAIRING_REQUIRED' }) }
  }
  if (!editorInstanceId) {
    const { instances } = await service.status(caller.ownerSessionId, undefined, false)
    requireThat(instances.length <= 1, 'INSTANCE_REQUIRED', '请指定编辑器实例')
    editorInstanceId = instances[0]?.editorInstanceId
  }
  requireThat(editorInstanceId, 'PAIRING_REQUIRED', '请先打开画布并授权')
  const { listener, instance } = await service.target({ sessionId: caller.ownerSessionId, editorInstanceId })

  if (name === 'canvas_save') {
    const rawName = args.projectName
    requireThat(rawName === undefined || (typeof rawName === 'string' && rawName.trim().length > 0 && rawName.trim().length <= 200), 'INVALID_REQUEST', '工程名称须为 1–200 字的非空字符串', 400)
    const projectName = typeof rawName === 'string' ? rawName.trim() : undefined
    return listener.track(instance.execute(signal, true, async (binding, current) => {
      await verifyLiveAccess(service, caller.agent, caller.ownerSessionId, ownerRoot)
      const result = await instance.saveForAgent(binding, projectName, current)
      if (result.status !== 'saved' || result.dirty) {
        const code = result.status === 'conflict' ? 'FILE_CONFLICT'
          : result.status === 'pending-edits' ? 'PENDING_EDITS'
          : result.status === 'busy' ? 'EDITOR_BUSY'
          : 'SAVE_FAILED'
        const safeMessage = result.status === 'conflict' ? '工程文件存在外部冲突，请刷新或重新打开后重试'
          : result.status === 'pending-edits' ? '画布存在未提交的界面编辑，请完成后重试'
          : result.status === 'busy' ? '画布正忙，请稍后重试'
          : result.status === 'cancelled' ? '保存已取消'
          : '保存画布失败，请检查画布状态后重试'
        throw new CanvasError(code, safeMessage, 409)
      }
      return {
        status: result.status,
        projectTitle: result.projectTitle ?? null,
        fileName: result.filePath ? basename(result.filePath) : null,
        dirty: result.dirty,
        ...(result.warning ? { warning: '工程已保存，但历史快照写入未完全成功' } : {}),
      }
    }))
  }

  if (name === 'canvas_export') {
    const exportTarget = await resolveExportTarget(ownerRoot, callerRoot, args.outputPath)
    const releaseExport = service.reserveExportPath(exportTarget.canonical)
    try {
      return await listener.track(instance.execute(signal, false, async ({ client }, current, documents) => {
        const live = await verifyLiveAccess(service, caller.agent, caller.ownerSessionId, ownerRoot)
        const rechecked = await resolveExportTarget(live.ownerRoot, live.callerRoot, exportTarget.outputPath)
        requireThat(rechecked.canonical === exportTarget.canonical, 'FORBIDDEN', '导出期间工作目录已变更', 403)
        return writeExportFile(runtime, client, exportTarget, args, documents, current)
      }))
    } finally {
      releaseExport()
    }
  }

  const edit = name === 'canvas_edit'
  const operation = args.operation
  requireThat(typeof operation === 'string' && (edit ? writes : reads).some(value => value === operation))
  const fields = isRecord(args.input) ? { ...args.input } : {}
  requireThat(!('taskRef' in fields) && !('outputPath' in fields))

  if (!edit) {
    if (operation === 'netlist_code') {
      requireThat(fields.action === undefined || fields.action === 'read')
      fields.action = 'read'
      delete fields.refresh
    } else {
      fields.refresh = true
    }
    const isActivityInspect = operation === 'inspect' && isRecord(fields.target) && fields.target.kind === 'activity'
    const explicitNetlistDoc = typeof fields.documentId === 'string'
      ? fields.documentId
      : typeof fields.rootDocumentId === 'string' ? fields.rootDocumentId : undefined
    const requestedDocId = operation === 'netlist_code'
      ? explicitNetlistDoc
      : (typeof fields.documentId === 'string' ? fields.documentId : undefined)

    return listener.track(instance.execute(signal, false, async (binding, current) => {
      await verifyLiveAccess(service, caller.agent, caller.ownerSessionId, ownerRoot)
      if (isActivityInspect) {
        return checked(await runtime.executeOperation(operation, fields, { client: binding.client }))
      }
      const probe = await binding.client.bootstrapSnapshot(requestedDocId)
      current.throwIfAborted()
      // For netlist_code without an explicit document/root, align both bootstrap and netlist to project.topDocumentId.
      const before = operation === 'netlist_code' && !explicitNetlistDoc && probe.document.id !== probe.project.topDocumentId
        ? await binding.client.bootstrapSnapshot(probe.project.topDocumentId)
        : probe
      current.throwIfAborted()
      const readFields: Args = operation === 'netlist_code'
        ? (typeof fields.rootDocumentId === 'string' ? fields : { ...fields, documentId: before.document.id })
        : (typeof fields.documentId === 'string' ? fields : { ...fields, documentId: before.document.id })
      const result = checked(await runtime.executeOperation(operation, readFields, { client: binding.client }))
      current.throwIfAborted()
      const after = await binding.client.bootstrapSnapshot(before.document.id)
      const sameHeader = before.project.id === binding.projectId &&
        after.project.id === binding.projectId &&
        before.project.structureRevision === after.project.structureRevision &&
        before.document.id === after.document.id &&
        before.document.revision === after.document.revision
      const nestedDoc = isRecord(result) && isRecord(result.document) ? result.document : undefined
      const resultMatches = !isRecord(result) || (
        (typeof result.revision !== 'number' || result.revision === before.document.revision) &&
        (typeof result.documentId !== 'string' || result.documentId === before.document.id) &&
        (typeof result.structureRevision !== 'number' || result.structureRevision === before.project.structureRevision) &&
        (!nestedDoc || (
          (typeof nestedDoc.id !== 'string' || nestedDoc.id === before.document.id) &&
          (typeof nestedDoc.revision !== 'number' || nestedDoc.revision === before.document.revision)
        ))
      )
      let netlistCoherent = true
      if (operation === 'netlist_code') {
        const netlist = isRecord(result) && isRecord(result.netlist) ? result.netlist : undefined
        netlistCoherent = Boolean(
          netlist &&
          netlist.status === 'ready' &&
          typeof netlist.text === 'string' &&
          (typeof netlist.documentId !== 'string' || netlist.documentId === before.document.id) &&
          snapshotsMatchAllDocs(before, after),
        )
      }
      if (sameHeader && resultMatches && netlistCoherent) {
        instance.recordReadBaseline(
          binding, caller.callerSessionId, before.project.id,
          before.project.structureRevision, before.document.id, before.document.revision,
        )
      } else {
        instance.disableRootBypass(binding)
      }
      return result
    }))
  }

  // canvas_edit: use the synchronous pre-await snapshot captured before workspace resolution
  // so concurrent calls from the same caller never inherit a newer commit during async admission.
  const entry = entrySnapshots?.get(instance.id)
  requireThat(entry, 'PAIRING_REQUIRED', '请先在编辑器中允许助手连接', 409)
  const enqueuedBinding = entry.binding
  const enqueuedBaseline = entry.baseline
  const enqueuedBaselineEpoch = entry.baselineEpoch
  const enqueuedCallerEpoch = entry.callerEpoch
  const enqueuedAllowRootBypass = entry.allowRootBypass

  return listener.track(instance.execute(signal, true, async (binding, current) => {
    try {
    requireThat(binding === enqueuedBinding, 'PAIRING_REQUIRED', '画布连接已变更，请重新读取后再编辑', 409)
    requireThat(
      binding.baselineEpoch === enqueuedBaselineEpoch &&
      instance.callerBaselineEpoch(binding, caller.callerSessionId) === enqueuedCallerEpoch,
      'BASELINE_REQUIRED',
      '排队期间画布基线已失效，请先调用 canvas_read 重新读取后再编辑',
      409,
    )
    await verifyLiveAccess(service, caller.agent, caller.ownerSessionId, ownerRoot)
    const isDryRun = fields.dryRun === true || fields.dryRunOnly === true
    const containsHistory = hasHistoryEdit(fields)
    const disallowHistory = caller.delegated || binding.otherWriterTouched
    requireThat(!(containsHistory && disallowHistory), 'FORBIDDEN', '多助手或子助手协作模式下禁止使用工程级撤销/重做（undo/redo），请改用显式编辑指令', 403)

    const requestedDocId = typeof fields.documentId === 'string' ? fields.documentId : undefined
    const live = await binding.client.bootstrapSnapshot(requestedDocId)
    current.throwIfAborted()
    requireThat(live.project.id === binding.projectId, 'PROJECT_BINDING_MISMATCH', '项目已切换，请重新配对', 409)

    const targetDocId = live.document.id
    const liveDocRev = live.document.revision
    const liveStructRev = live.project.structureRevision
    const liveDocs = new Map(live.project.documents.map(doc => [doc.id, doc.revision]))
    const rootBypass = enqueuedAllowRootBypass && binding.rootBypassAllowed && !binding.otherWriterTouched && !binding.baselineBlocked

    const assertObservedDocument = (docId: string, missingMessage: string, conflictMessage: string) => {
      if (rootBypass && docId === targetDocId) return
      if (!enqueuedBaseline || enqueuedBaseline.projectId !== live.project.id) {
        throw new CanvasError('BASELINE_REQUIRED', missingMessage, 409)
      }
      const observed = enqueuedBaseline.docs.get(docId)
      if (!observed) throw new CanvasError('BASELINE_REQUIRED', missingMessage, 409)
      const liveRev = liveDocs.get(docId)
      if (liveRev === undefined || observed.revision !== liveRev || observed.structureRevision !== liveStructRev) {
        throw new CanvasError('CANVAS_WRITE_CONFLICT', conflictMessage, 409)
      }
    }

    if (!rootBypass) {
      if (!enqueuedBaseline || enqueuedBaseline.projectId !== live.project.id) {
        if (!caller.delegated && enqueuedAllowRootBypass && !binding.rootBypassAllowed) {
          throw new CanvasError('CANVAS_WRITE_CONFLICT', '画布在排队期间已被修改，请先调用 canvas_read 读取最新状态后再编辑', 409)
        }
        throw new CanvasError('BASELINE_REQUIRED', '编辑前请先调用 canvas_read 读取当前画布状态', 409)
      }
      assertObservedDocument(
        targetDocId,
        `编辑前请先调用 canvas_read 读取文档 ${targetDocId}`,
        '画布内容或结构已发生变化，请先调用 canvas_read 读取最新状态后再编辑',
      )
    }
    if (typeof fields.expectedStructureRevision === 'number' && fields.expectedStructureRevision !== liveStructRev) {
      throw new CanvasError('CANVAS_WRITE_CONFLICT', '工程结构已发生变化，请先调用 canvas_read 读取最新状态后再编辑', 409)
    }

    // Validate cross-document cell commands (delete-cell / rename-cell / set-top-cell) in actions or command payloads
    for (const cellDocId of collectCommandCellTargets(fields)) {
      requireThat(liveDocs.has(cellDocId), 'DOCUMENT_NOT_FOUND', `未找到文档 ${cellDocId}`, 404)
      assertObservedDocument(
        cellDocId,
        `跨文档操作前请先调用 canvas_read 读取文档 ${cellDocId}`,
        `文档 ${cellDocId} 已发生变化，请先调用 canvas_read 重新读取后再操作`,
      )
    }

    const orderedNestedGuards: OrderedNestedGuard[] = []
    const editFields: Args = { ...fields, documentId: targetDocId }
    if (operation === 'advanced_transact' && Array.isArray(editFields.structureEdits)) {
      const candidateDocRevs = new Map<string, number>(liveDocs)
      const addedDocs = new Set<string>()
      const checkedDocs = new Set<string>()
      const normalizedEdits: unknown[] = []
      for (let index = 0; index < editFields.structureEdits.length; index++) {
        const item = editFields.structureEdits[index]
        if (isRecord(item) && item.kind === 'add_document' && isRecord(item.document) && typeof item.document.id === 'string') {
          addedDocs.add(item.document.id)
          candidateDocRevs.set(item.document.id, typeof item.document.revision === 'number' ? item.document.revision : 0)
          normalizedEdits.push(item)
          continue
        }
        if (
          isRecord(item) &&
          (item.kind === 'remove_document' || item.kind === 'rename_document' || item.kind === 'set_top_document') &&
          typeof item.documentId === 'string'
        ) {
          const docId = item.documentId
          requireThat(candidateDocRevs.has(docId), 'DOCUMENT_NOT_FOUND', `未找到文档 ${docId}`, 404)
          if (!addedDocs.has(docId) && !checkedDocs.has(docId)) {
            assertObservedDocument(
              docId,
              `跨文档操作前请先调用 canvas_read 读取文档 ${docId}`,
              `文档 ${docId} 已发生变化，请先调用 canvas_read 重新读取后再操作`,
            )
            checkedDocs.add(docId)
          }
          if (item.kind === 'remove_document') candidateDocRevs.delete(docId)
          normalizedEdits.push(item)
          continue
        }
        if (isRecord(item) && item.kind === 'transact_document' && typeof item.documentId === 'string') {
          const nestedDocId = item.documentId
          const candidateRev = candidateDocRevs.get(nestedDocId)
          requireThat(candidateRev !== undefined, 'DOCUMENT_NOT_FOUND', `未找到文档 ${nestedDocId}`, 404)
          if (!addedDocs.has(nestedDocId) && !checkedDocs.has(nestedDocId)) {
            assertObservedDocument(
              nestedDocId,
              `跨文档编辑前请先调用 canvas_read 读取文档 ${nestedDocId}`,
              `文档 ${nestedDocId} 已发生变化，请先调用 canvas_read 重新读取后再编辑`,
            )
            checkedDocs.add(nestedDocId)
          }
          if (item.expectedRevision !== undefined && item.expectedRevision !== candidateRev) {
            throw new CanvasError('CANVAS_WRITE_CONFLICT', `文档 ${nestedDocId} 版本已过期，请先调用 canvas_read 重新读取后再编辑`, 409)
          }
          orderedNestedGuards.push({ index, documentId: nestedDocId, expectedRevision: candidateRev })
          normalizedEdits.push({ ...item, expectedRevision: candidateRev })
          if (Array.isArray(item.edits) && item.edits.length > 0) {
            candidateDocRevs.set(nestedDocId, candidateRev + 1)
          }
          continue
        }
        normalizedEdits.push(item)
      }
      editFields.structureEdits = normalizedEdits
    }

    // Build authoritative expectedDocumentRevisions for atomic editor-side checking across
    // direct structureEdits AND command-generated structural edits (e.g. delete-cell, rename-cell, replace-cell).
    const expectedDocumentRevisions = new Map<string, number>()
    if (rootBypass) {
      expectedDocumentRevisions.set(targetDocId, liveDocRev)
    } else if (enqueuedBaseline) {
      for (const [docId, observed] of enqueuedBaseline.docs) {
        const liveRev = liveDocs.get(docId)
        if (liveRev !== undefined && observed.revision === liveRev && observed.structureRevision === liveStructRev) {
          expectedDocumentRevisions.set(docId, liveRev)
        }
      }
    }

    instance.setWriteGuards({
      documentId: targetDocId,
      expectedRevision: liveDocRev,
      expectedStructureRevision: liveStructRev,
      expectedDocumentRevisions,
      orderedNestedGuards,
      disallowHistory,
      delegated: caller.delegated,
    })
    const result = checked(await runtime.executeOperation(operation, editFields, { client: binding.client }))

    if (!isDryRun && isRecord(result) && result.applied === true) {
      if (caller.delegated) binding.otherWriterTouched = true
      const receiptDocId = typeof result.documentId === 'string' ? result.documentId : targetDocId
      const receiptRev = typeof result.revision === 'number' ? result.revision : undefined
      const struct = isRecord(result.projectStructure) ? result.projectStructure : undefined
      if (containsHistory && (struct !== undefined || receiptDocId !== targetDocId)) {
        // Project-wide undo/redo may have altered another document: clear caller baseline rather than trusting it.
        instance.clearCallerBaseline(binding, caller.callerSessionId)
      } else if (struct) {
        const nextStructRev = typeof struct.toRevision === 'number' ? struct.toRevision : undefined
        const survivingDocIds = Array.isArray(struct.documentIds)
          ? new Set(struct.documentIds.filter((item): item is string => typeof item === 'string'))
          : undefined
        instance.recordStructuralWriteBaseline(
          binding, caller.callerSessionId, binding.projectId, nextStructRev, receiptDocId, receiptRev, survivingDocIds,
        )
      } else if (receiptRev !== undefined) {
        instance.recordWriteBaseline(
          binding, caller.callerSessionId, binding.projectId, liveStructRev, receiptDocId, receiptRev,
        )
      } else {
        instance.invalidateDocumentBaseline(binding, caller.callerSessionId, receiptDocId)
      }
    }
    return result
    } catch (error) {
      const code = codeOf(error)
      if (code === 'CANVAS_WRITE_CONFLICT' || CONFLICT_CODES.has(code)) {
        instance.disableRootBypass(binding)
      }
      throw error
    }
  }))
}

function toolFailure(error: unknown) {
  let code = codeOf(error)
  if (['PROJECT_CONTEXT_STALE', 'NO_ACTIVE_PROJECT', 'EDITOR_DISCONNECTED', 'EDITOR_OFFLINE'].includes(code)) code = 'TAB_NOT_ACTIVE'
  if (['WORKSPACE_NOT_FOUND', 'PROJECT_MISMATCH'].includes(code)) code = 'PROJECT_BINDING_MISMATCH'
  if (['CLAIM_REQUIRED', 'TOKEN_INVALID', 'TOKEN_EXPIRED', 'SESSION_REVOKED', 'SESSION_EXPIRED'].includes(code)) code = 'PAIRING_REQUIRED'
  if (CONFLICT_CODES.has(code)) code = 'CANVAS_WRITE_CONFLICT'
  return { ok: false, code, message: error instanceof CanvasError ? error.message : '请检查画布连接、项目和操作参数' }
}

export function registerTools(tools: ToolRegistry, service: CanvasService) {
  const disposers = declarations.map(declaration => tools.register(defineTool({
    ...declaration,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        ok: { type: 'boolean', required: true }, code: { type: 'string' }, message: { type: 'string' },
        data: { type: 'json' }, truncated: { type: 'boolean' },
      } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const { signal } = exec
      signal.throwIfAborted()
      try {
        const caller = service.resolveCallerContext(exec.agent as AgentLike | undefined)
        const result = await abortable(invoke(service, declaration.name, args, caller, signal), signal)
        const text = JSON.stringify(result, (key, value) => ['timing', 'taskRef', 'filePath', 'defaultLibraryPath'].includes(key) ? undefined : value)
        if (text.length > 12_000) return { ok: true, data: { preview: text.slice(0, 6000), length: text.length }, truncated: true }
        if (isRecord(result) && result.code === 'PAIRING_REQUIRED') return { ok: false, code: result.code, data: JSON.parse(text) }
        return { ok: true, data: JSON.parse(text) }
      } catch (error) {
        signal.throwIfAborted()
        return toolFailure(error)
      }
    },
  })))
  return () => { for (const dispose of disposers.reverse()) dispose() }
}
