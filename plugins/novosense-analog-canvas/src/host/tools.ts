import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { defineTool, type ParameterSchemaSpec, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { tools as messages } from '../../locale/zh.json' with { type: 'json' }
import { STANDALONE_SESSION_ID } from '../shared/types.ts'
import type { AgentClient, CanvasRuntime } from './artifact-locator.ts'
import type { CanvasService } from './canvas-service.ts'
import { abortable, CanvasError, codeOf, isRecord, requireThat } from './errors.ts'
import { inside } from './project-store.ts'

export interface ToolRegistry { register(tool: ToolDefinition): () => void }
const reads = ['get_context', 'inspect', 'verify', 'netlist_code'] as const
const writes = ['apply_actions', 'advanced_transact'] as const
const formats = ['eda-source', 'eda-source-v3', 'svg', 'spice', 'spectre'] as const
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
  { name: 'canvas_export', description: '将导出文件原子写入当前工作区。eda-source 使用标量格式 v2，导出向量须显式指定 eda-source-v3。',
    parameters: { ...target, format: { type: 'string', enum: formats, default: 'eda-source', description: '导出格式。' },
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
    throw new CanvasError(codeOf(error), typeof error.message === 'string' ? error.message.slice(0, 400) : '画布操作失败，请检查当前项目')
  }
  return value
}

async function exportFile(runtime: CanvasRuntime, client: AgentClient, root: string, args: Args, documents: string[], signal: AbortSignal) {
  const { format = 'eda-source', outputPath, documentId = documents[0] } = args
  requireThat(typeof outputPath === 'string' && outputPath.length > 0 && !outputPath.includes('\0') && !outputPath.split('/').includes('..') &&
    !outputPath.endsWith('.icproj.json') && !outputPath.split('/').includes('.analog-canvas'), 'OUTPUT_PATH_INVALID')
  const path = resolve(root, outputPath)
  requireThat(path !== root && inside(root, path), 'OUTPUT_PATH_INVALID')
  const parent = await realpath(dirname(path))
  requireThat(inside(root, parent) && !parent.split('/').includes('.analog-canvas'), 'OUTPUT_PATH_INVALID')
  const directory = await open(parent, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const pinned = `/proc/self/fd/${directory.fd}`
    const file = join(pinned, basename(path))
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
    requireThat(await realpath(pinned) === parent, 'OUTPUT_PATH_INVALID')
    signal.throwIfAborted()
    await runtime.writeDurable(file, bytes)
    return { path: join(parent, basename(path)), format, bytes: bytes.length }
  } finally {
    await directory.close()
  }
}

async function invoke(service: CanvasService, name: string, args: Args, sessionId: string, signal: AbortSignal) {
  if (name === 'canvas_status') return service.status(sessionId, signal, false)
  const runtime = await service.runtime()
  signal.throwIfAborted()
  if (name === 'canvas_describe') return describe(runtime, args)
  let editorInstanceId = typeof args.editorInstanceId === 'string' ? args.editorInstanceId : undefined
  if (name === 'canvas_open') {
    requireThat(args.createNew === undefined || typeof args.createNew === 'boolean')
    let instance = await service.open({ sessionId, editorInstanceId, newInstance: args.createNew === true }, true, signal)
    if (instance.pairing === 'pending' && instance.connected) {
      const deadline = Date.now() + 600
      while (Date.now() < deadline && !signal.aborted) {
        const current = (await service.status(sessionId, undefined, false)).instances.find(item => item.editorInstanceId === instance.editorInstanceId)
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
    const { instances } = await service.status(sessionId, undefined, false)
    requireThat(instances.length <= 1, 'INSTANCE_REQUIRED', '请指定编辑器实例')
    editorInstanceId = instances[0]?.editorInstanceId
  }
  requireThat(editorInstanceId, 'PAIRING_REQUIRED', '请先打开画布并授权')
  const { listener, instance } = await service.target({ sessionId, editorInstanceId })
  const edit = name === 'canvas_edit'
  return listener.track(instance.execute(signal, edit, async ({ client }, current, documents) => {
    if (name === 'canvas_export') return exportFile(runtime, client, instance.root, args, documents, current)
    const operation = args.operation
    requireThat(typeof operation === 'string' && (edit ? writes : reads).some(value => value === operation))
    const fields = isRecord(args.input) ? { ...args.input } : {}
    requireThat(!('taskRef' in fields) && !('outputPath' in fields))
    if (operation === 'netlist_code') {
      requireThat(fields.action === undefined || fields.action === 'read')
      fields.action = 'read'
      delete fields.refresh
    } else if (!edit) fields.refresh = true
    return checked(await runtime.executeOperation(operation, fields, { client }))
  }))
}

function toolFailure(error: unknown) {
  let code = codeOf(error)
  if (['PROJECT_CONTEXT_STALE', 'NO_ACTIVE_PROJECT', 'EDITOR_DISCONNECTED', 'EDITOR_OFFLINE'].includes(code)) code = 'TAB_NOT_ACTIVE'
  if (['WORKSPACE_NOT_FOUND', 'PROJECT_MISMATCH'].includes(code)) code = 'PROJECT_BINDING_MISMATCH'
  if (['CLAIM_REQUIRED', 'TOKEN_INVALID', 'TOKEN_EXPIRED', 'SESSION_REVOKED', 'SESSION_EXPIRED'].includes(code)) code = 'PAIRING_REQUIRED'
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
        const sessionId = exec.agent?.session.id
        requireThat(sessionId && sessionId !== STANDALONE_SESSION_ID, 'SESSION_REQUIRED')
        const result = await abortable(invoke(service, declaration.name, args, sessionId, signal), signal)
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
