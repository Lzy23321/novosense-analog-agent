import type { IncomingMessage, ServerResponse } from 'node:http'
import { API_PREFIX, MAX_REQUEST_BYTES } from '../shared/constants.ts'
import { FeedbackError } from './errors.ts'
import type { FeedbackEvent, FeedbackService } from './service.ts'

export type Admission = { rejection: number } | { peer: { principal: { kind: string }; signal?: AbortSignal } }

export interface WebServer {
  register(route: {
    kind: 'prefix'
    path: string
    auth: 'anonymous'
    handler(req: IncomingMessage, res: ServerResponse): Promise<void>
  }): () => void
}

const MAX_SSE_CLIENTS = 64
const MAX_SSE_BUFFER_BYTES = 64 * 1024

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = req.headers['content-type']?.split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw new FeedbackError('errBadRequest', '请使用 JSON 请求', 415)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(part) ? part : Buffer.from(part)
    size += buf.length
    if (size > MAX_REQUEST_BYTES) {
      req.resume()
      throw new FeedbackError('errTooLarge', '请求内容过大', 413)
    }
    chunks.push(buf)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    throw new FeedbackError('errBadRequest', '请求 JSON 格式有误', 400, { cause: error })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FeedbackError('errBadRequest', '请求体须为 JSON 对象', 400)
  }
  const record: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parsed)) {
    record[key] = value
  }
  return record
}

export function registerRoutes(
  web: WebServer,
  service: FeedbackService,
  admit: (req: IncomingMessage) => Admission,
  warn?: (msg: string) => void,
): () => void {
  const sseClients = new Map<ServerResponse, () => void>()
  let disposed = false

  const writeSse = (res: ServerResponse, cleanup: () => void, payload: string) => {
    if (res.writableEnded || res.destroyed || (typeof res.writableLength === 'number' && res.writableLength > MAX_SSE_BUFFER_BYTES)) {
      cleanup()
      return
    }
    try {
      res.write(payload)
    } catch {
      cleanup()
    }
  }

  const broadcast = (event: FeedbackEvent) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`
    for (const [res, cleanup] of [...sseClients.entries()]) {
      writeSse(res, cleanup, payload)
    }
  }
  service.listeners.add(broadcast)

  const keepalive = setInterval(() => {
    for (const [res, cleanup] of [...sseClients.entries()]) {
      writeSse(res, cleanup, ': keepalive\n\n')
    }
  }, 25_000)
  keepalive.unref()

  const unregister = web.register({
    kind: 'prefix',
    path: API_PREFIX.slice(0, -1),
    auth: 'anonymous',
    async handler(req, res) {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      try {
        const auth = admit(req)
        if ('rejection' in auth || auth.peer.principal.kind !== 'owner' || auth.peer.signal?.aborted) {
          throw new FeedbackError('errForbidden', '请使用自己的工作台登录', 'rejection' in auth ? auth.rejection : 403)
        }
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const method = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : ''

        if (method === 'events' && req.method === 'GET') {
          if (disposed || sseClients.size >= MAX_SSE_CLIENTS) {
            res.statusCode = 503
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ ok: false, error: { code: 'errFailed', message: '连接数已满' } }))
            return
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive',
          })
          res.write(': connected\n\n')
          let cleaned = false
          const peerSignal = auth.peer.signal
          const cleanup = () => {
            if (cleaned) return
            cleaned = true
            sseClients.delete(res)
            req.off?.('close', cleanup)
            res.off?.('close', cleanup)
            peerSignal?.removeEventListener('abort', cleanup)
            if (!res.writableEnded) res.end()
          }
          sseClients.set(res, cleanup)
          req.once?.('close', cleanup)
          res.once?.('close', cleanup)
          peerSignal?.addEventListener('abort', cleanup, { once: true })
          return
        }

        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        if (req.method !== 'POST') {
          throw new FeedbackError('errBadRequest', '请使用 POST 请求', 405)
        }
        const input = await readJsonBody(req)
        let data: unknown
        switch (method) {
          case 'getStatus':
            data = await service.getStatus()
            break
          case 'submit':
            data = { ticket: await service.submit(input) }
            break
          case 'listMine':
            data = { tickets: await service.listMine() }
            break
          case 'getDiagnostics': {
            const sessionId = typeof input.sessionId === 'string' ? input.sessionId : undefined
            const [snapshot, excerptText] = await Promise.all([
              service.getDiagnostics(),
              service.readSessionExcerpt(sessionId),
            ])
            data = { snapshot, excerptText }
            break
          }
          case 'getPendingDraft': {
            const draftId = typeof input.draftId === 'string' ? input.draftId : undefined
            data = { draft: service.getPendingDraft(draftId) }
            break
          }
          case 'dismissDraft': {
            const draftId = typeof input.draftId === 'string' ? input.draftId : undefined
            service.dismissDraft(draftId)
            data = { ok: true }
            break
          }
          case 'admin/list':
            data = await service.listAdmin(input)
            break
          case 'admin/triage':
            data = { ticket: await service.triage(input) }
            break
          case 'admin/export':
            data = await service.exportSummary(input)
            break
          default:
            throw new FeedbackError('errNotFound', '接口不存在', 404)
        }
        res.end(JSON.stringify({ ok: true, data }))
      } catch (error) {
        if (!res.headersSent) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
        }
        if (!(error instanceof FeedbackError)) {
          warn?.('反馈接口处理异常：' + String(error))
        }
        const err = error instanceof FeedbackError
          ? error
          : new FeedbackError('errFailed', '操作失败，请重试', 500)
        res.statusCode = err.status
        res.end(JSON.stringify({ ok: false, error: { code: err.code, message: err.message } }))
      }
    },
  })

  return () => {
    disposed = true
    clearInterval(keepalive)
    service.listeners.delete(broadcast)
    unregister()
    for (const cleanup of [...sseClients.values()]) {
      cleanup()
    }
    sseClients.clear()
  }
}
