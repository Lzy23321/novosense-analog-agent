import type { IncomingMessage, ServerResponse } from 'node:http'
import { apiPrefix } from '../types'
import { AccountError } from './gateway'
import type { AccountService } from './service'

export type Admission = { rejection: number } | { peer: { principal: { kind: string } } }
export interface WebServer {
  register(route: { kind: 'prefix'; path: string; auth: 'anonymous'
    handler(req: IncomingMessage, res: ServerResponse): Promise<void> }): () => void
}
const bad = () => new AccountError('badRequest', '请求格式有误', 400)
async function body(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw bad()
  const buffers: Buffer[] = []
  let size = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length
    if (size > 8192) { req.resume(); throw bad() }
    buffers.push(part)
  }
  try {
    const value = JSON.parse(Buffer.concat(buffers).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad()
    return value as Record<string, unknown>
  } catch { throw bad() }
}
export function registerRoutes(web: WebServer, service: AccountService, admit: (req: IncomingMessage) => Admission) {
  return web.register({ kind: 'prefix', path: apiPrefix.slice(0,-1), auth: 'anonymous',
    async handler(req, res) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      try {
        const auth = admit(req)
        if ('rejection' in auth || auth.peer.principal.kind !== 'owner') {
          throw new AccountError('forbidden', '请使用自己的工作台登录', 'rejection' in auth ? auth.rejection : 403)
        }
        if (req.method !== 'POST') throw new AccountError('badRequest', '请使用 POST 请求', 405)
        const path = new URL(req.url ?? '/', 'http://dsh.internal').pathname
        const method = path.startsWith(apiPrefix) ? path.slice(apiPrefix.length) : ''
        const input = await body(req)
        let data
        switch (method) {
          case 'getStatus': data = await service.getStatus(); break
          case 'verifyAndBind': data = await service.verifyAndBind(input.apiKey); break
          case 'getBalance': data = await service.getBalance(); break
          case 'unbind': data = await service.unbind(); break
          case 'getCompanyOverview': data = await service.getCompanyOverview(input); break
          default: throw new AccountError('notFound', '接口不存在', 404)
        }
        res.end(JSON.stringify({ ok: true, data }))
      } catch (error) {
        const e = error instanceof AccountError ? error : new AccountError('failed', '操作失败，请重试', 500)
        res.statusCode = e.status
        res.end(JSON.stringify({ ok: false, error: { code: e.code, message: e.message } }))
      }
    } })
}
