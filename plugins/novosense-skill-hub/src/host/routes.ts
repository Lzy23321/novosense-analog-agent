import type { IncomingMessage, ServerResponse } from 'node:http'
import { MAX_PACKAGE_BYTES, ROUTE_PREFIX } from '../shared/constants'
import type { ApproveRequest, DeletePersonalRequest, ImportRequest, ProjectBindingRequest, PublishProjectRequest, RejectRequest, RestorePrevRequest, SetTierRequest, SharedTargetScope, SkillScope, SubmitRequest, ToggleRequest, UnpublishRequest } from '../shared/types'
import { codeIs, HubError, requireValue } from './files'
import type { SkillHub } from './workflow'

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
export interface WebServer { register(route: { kind: 'prefix'; path: string; auth: 'anonymous'; handler: Handler }): () => void }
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
export function registerRoutes(web: WebServer, hub: SkillHub, admit: (req: IncomingMessage) => Admission, warn: (e: unknown) => void) {
  const streams = new Set<() => void>()
  const actions = new Map<string, (input: unknown) => Promise<unknown>>([
    ['toggle', v => hub.toggle(v as ToggleRequest)], ['submit', v => hub.submit(v as SubmitRequest)],
    ['review/approve', v => hub.approve(v as ApproveRequest)], ['review/reject', v => hub.reject(v as RejectRequest)],
    ['admin/tier', v => hub.setTier(v as SetTierRequest)], ['admin/restore-prev', v => hub.restorePrev(v as RestorePrevRequest)],
    ['export', v => { const { scope, name, cwd } = v as ToggleRequest; return hub.export(scope, name, cwd) }],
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
        requireValue(['snapshot','detail','file','submission','project-browse','events'].includes(endpoint), '接口不存在', 404)
        requireValue(req.method === 'GET', '此接口需要 GET 请求', 405)
        switch (endpoint) {
          case 'snapshot': data = await hub.snapshot(cwd, q('sessionId')); break
          case 'project-browse': data = await hub.browseProject(q('path') || undefined, cwd, q('sessionId') || undefined); break
          case 'detail': data = await hub.detail(scope, name, cwd); break
          case 'file': data = await hub.file(scope, name, q('relPath'), cwd); break
          case 'submission': data = await hub.submission(q('targetScope') as SharedTargetScope, q('id'), cwd); break
          case 'events': {
            requireValue(streams.size < 128, '已打开的实时连接过多', 429)
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' })
            const send = (revision: number) => {
              if (!res.write('event: change\ndata: ' + JSON.stringify({ revision }) + '\n\n')) close()
            }
            const close = () => {
              streams.delete(close)
              hub.changes.delete(send)
              res.off('close', close)
              admission.peer.signal?.removeEventListener('abort', close)
              res.end()
            }
            res.once('close', close)
            admission.peer.signal?.addEventListener('abort', close, { once: true })
            hub.changes.add(send)
            streams.add(close)
            send(hub.revision)
            return
          }
        }
      }
      res.end(JSON.stringify(data))
    } catch (error) {
      const e = failure(error, warn)
      res.statusCode = e.status
      res.end(JSON.stringify({ error: e.message, code: e.code }))
    }
  } })
  return () => { dispose(); for (const close of streams) close() }
}

