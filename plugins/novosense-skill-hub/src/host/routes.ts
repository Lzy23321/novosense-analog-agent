import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { MAX_PACKAGE_BYTES, ROUTE_PREFIX } from '../shared/constants'
import type { ApproveRequest, DeletePersonalRequest, ImportRequest, InitializeProjectRequest, ProjectBindingRequest, PublishProjectRequest, RejectRequest, RestorePrevRequest, SetTierRequest, SharedTargetScope, SkillScope, SubmitRequest, ToggleRequest, UnpublishRequest } from '../shared/types'
import { codeIs, HubError, requireValue } from './files'
import type { SkillHub } from './workflow'

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
interface Peer { principal: { kind: string }; signal: AbortSignal }
export interface WebServer {
  registerUpgrade(route: {
    path: string
    handler(req: IncomingMessage, socket: Duplex, head: Buffer, peer?: Peer): void
  }): () => void
  register(route: { kind: 'prefix'; path: string; auth: 'anonymous'; handler: Handler }): () => void
}
export type Admission = { rejection: number } | { peer: { principal: { kind: string }; signal?: AbortSignal } }
const base = '/' + ROUTE_PREFIX
async function readBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  requireValue(req.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json', '请使用 JSON 请求', 415)
  const chunks: Buffer[] = []
  let count = 0
  try {
    requireValue(!(Number(req.headers['content-length']) > limit), '请求数据过大', 413)
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      const buf = Buffer.isBuffer(part) ? part : Buffer.from(part)
      count += buf.length
      requireValue(count <= limit, '请求数据过大', 413)
      chunks.push(buf)
    }
  } catch (err) { req.resume(); throw err }
  let input: unknown
  try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new HubError('JSON 请求格式有误') }
  requireValue(input && typeof input === 'object' && !Array.isArray(input), '请求须为 JSON 对象')
  return input as Record<string, unknown>
}
function failure(e: unknown, warn: (e: unknown) => void): HubError {
  if (e instanceof HubError) return e
  if (codeIs(e, 'ENOENT')) return new HubError('未找到对应的技能或提报', 404)
  if (codeIs(e, 'EACCES', 'EPERM', 'EROFS')) return new HubError('当前 Linux 账号没有目录权限', 403)
  if (codeIs(e, 'ELOOP', 'ENOTDIR')) return new HubError('路径无效或包含符号链接')
  if (codeIs(e, 'EEXIST', 'ENOTEMPTY')) return new HubError('文件已变动，请刷新重试', 409)
  warn(e)
  return new HubError('技能中心暂时无法完成此操作', 500)
}
function send(ws: WebSocket, revision: number) {
  if (ws.readyState !== WebSocket.OPEN) return
  const payload = JSON.stringify({ revision })
  if (Buffer.byteLength(payload) > 8192 || ws.bufferedAmount > 64 * 1024) ws.terminate()
  else ws.send(payload)
}

export function registerRoutes(web: WebServer, hub: SkillHub, admit: (req: IncomingMessage) => Admission, warn: (e: unknown) => void) {
  const actions = new Map<string, (input: unknown) => Promise<unknown>>([
    ['toggle', v => hub.toggle(v as ToggleRequest)], ['submit', v => hub.submit(v as SubmitRequest)],
    ['review/approve', v => hub.approve(v as ApproveRequest)], ['review/reject', v => hub.reject(v as RejectRequest)],
    ['admin/tier', v => hub.setTier(v as SetTierRequest)], ['admin/restore-prev', v => hub.restorePrev(v as RestorePrevRequest)],
    ['export', v => { const { scope, name, cwd } = v as ToggleRequest; return hub.export(scope, name, cwd) }],
    ['admin/initialize-project', v => hub.initializeProject(v as InitializeProjectRequest)],
    ['admin/publish-project', v => hub.publishProject(v as PublishProjectRequest)],
    ['project-binding', v => hub.projectBinding(v as ProjectBindingRequest)],
    ['import', v => hub.import(v as ImportRequest)],
    ['delete', v => hub.deletePersonal(v as DeletePersonalRequest)],
    ['admin/unpublish', v => hub.unpublish(v as UnpublishRequest)],
  ])
  const dispose = web.register({ path: base, kind: 'prefix', auth: 'anonymous', async handler(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    try {
      const admission = admit(req)
      if ('rejection' in admission) throw new HubError('请先登录自己的工作台', admission.rejection)
      requireValue(admission.peer.principal.kind === 'owner' && !admission.peer.signal?.aborted, '请使用自己的工作台登录', 403)
      const url = new URL(req.url || '/', 'http://dsh.internal')
      const endpoint = url.pathname.startsWith(base + '/') ? url.pathname.slice(base.length + 1) : ''
      if (endpoint === 'ws' && req.method === 'GET') { res.writeHead(204).end(); return }
      const q = (key: string) => url.searchParams.get(key) ?? ''
      const cwd = q('cwd') || undefined
      const scope = q('scope') as SkillScope, name = q('name')
      const action = actions.get(endpoint)
      let data
      if (action) {
        requireValue(req.method === 'POST', '此接口需要 POST 请求', 405)
        const body = await readBody(req, endpoint === 'import' ? Math.ceil(MAX_PACKAGE_BYTES / 3) * 4 + 16384 : 16384)
        data = await action(body)
      } else {
        requireValue(['snapshot','detail','file','submission','project-browse'].includes(endpoint), '接口不存在', 404)
        requireValue(req.method === 'GET', '此接口需要 GET 请求', 405)
        switch (endpoint) {
          case 'snapshot': data = await hub.snapshot(cwd, q('sessionId')); break
          case 'project-browse': data = await hub.browseProject(q('path') || undefined, cwd, q('sessionId') || undefined); break
          case 'detail': data = await hub.detail(scope, name, cwd); break
          case 'file': data = await hub.file(scope, name, q('relPath'), cwd); break
          case 'submission': data = await hub.submission(q('targetScope') as SharedTargetScope, q('id'), cwd); break
        }
      }
      res.end(JSON.stringify(data))
    } catch (error) {
      const e = failure(error, warn)
      res.statusCode = e.status
      res.end(JSON.stringify({ error: e.message, code: e.code }))
    }
  } })

  // DSH checks Host, Origin and authentication before dispatching this exact path.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 })
  let disposed = false
  let unregisterUpgrade: () => void
  try {
    unregisterUpgrade = web.registerUpgrade({
      path: base + '/ws',
      handler(req, socket, head, peer) {
        if (peer?.principal.kind !== 'owner' || !peer.signal || peer.signal.aborted) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          return
        }
        if (disposed || wss.clients.size >= 128) {
          socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
          return
        }
        wss.handleUpgrade(req, socket, head, ws => {
          const revoke = () => ws.close(4403, 'Forbidden')
          peer.signal.addEventListener('abort', revoke, { once: true })
          ws.once('close', () => peer.signal.removeEventListener('abort', revoke))
          ws.on('error', warn)
          ws.once('message', () => ws.close(1008, 'Read only'))
          send(ws, hub.revision)
        })
      },
    })
  } catch (error) {
    dispose()
    wss.close()
    throw error
  }
  const broadcast = (revision: number) => {
    for (const ws of wss.clients) send(ws, revision)
  }
  hub.changes.add(broadcast)
  return () => {
    if (disposed) return
    disposed = true
    unregisterUpgrade()
    dispose()
    hub.changes.delete(broadcast)
    for (const ws of wss.clients) ws.terminate()
    wss.close()
  }
}
