import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { client as messages } from '../../locale/zh.json' with { type: 'json' }
import { apiPrefix, STANDALONE_SESSION_ID, standaloneRoute } from '../shared/types.ts'
import type { CanvasService } from './canvas-service.ts'
import { abortable, CanvasError, failure, readBody, requireThat, send } from './errors.ts'

export interface WebServer {
  register(route: {
    auth: 'anonymous'; kind: 'prefix'; path: string
    handler(req: IncomingMessage, res: ServerResponse): Promise<void>
  }): () => void
}
const session = z.strictObject({ sessionId: z.string().min(1).max(200) })
const target = session.extend({ editorInstanceId: z.uuid() })
const theme = z.enum(['light', 'dark'])
const locale = z.enum(['zh', 'en']).optional()
const path = z.string().min(1).max(4096)

async function dispatch(service: CanvasService, method: string, input: unknown, signal: AbortSignal) {
  switch (method) {
    case 'open': return service.open(session.extend({
      editorInstanceId: z.uuid().optional(), newInstance: z.boolean().optional(),
      theme: theme.optional(), locale, requestPairing: z.boolean().optional(),
    }).parse(input), false, signal)
    case 'status': return service.status(session.parse(input).sessionId, signal)
    case 'theme': {
      const args = target.extend({ theme, locale }).parse(input)
      const { instance } = await service.target(args)
      instance.setTheme(args.theme, args.locale)
      return instance.info()
    }
    case 'handoff.start': return service.handoff(target.parse(input), 'standalone', signal)
    case 'handoff.return': return service.handoff(target.parse(input), 'sidebar', signal)
    case 'handoff.cancel': {
      const args = target.extend({ requestId: z.uuid(), reason: z.literal('open-failed').optional() }).parse(input)
      const { instance } = await service.target(args)
      instance.cancel(args.reason ? 'HANDOFF_OPEN_FAILED' : 'HANDOFF_CANCELLED', args.requestId)
      return instance.info()
    }
    case 'editor.inspect': return service.inspect(target.parse(input), signal)
    case 'editor.save': return service.save(target.extend({ projectName: z.string().min(1).max(200).optional() }).parse(input), signal)
    case 'editor.close': return service.close(target.extend({ force: z.boolean().optional(), expectedGeneration: z.int().nonnegative().optional() }).parse(input), signal)
    case 'roots.list': return service.roots(session.parse(input).sessionId)
    case 'roots.browse': return service.browse(session.extend({ path, remember: z.boolean().optional(), extensions: z.array(z.string().min(2).max(24)).max(16).optional() }).parse(input))
    case 'roots.favorite':
    case 'roots.unfavorite': return service.favorite(session.extend({ path }).parse(input), method === 'roots.favorite')
    case 'project.openExternal': return service.openExternal(session.extend({ path, theme: theme.optional(), locale }).parse(input))
    case 'project.export': return service.exportFile(session.extend({
      directory: path,
      fileName: z.string().min(1).max(180),
      bytesBase64: z.string().max(24 * 1024 * 1024),
      overwrite: z.boolean().optional(),
    }).parse(input))
    case 'project.readImport': return service.readImport(session.extend({
      paths: z.array(path).min(1).max(20),
    }).parse(input))
    default: throw new CanvasError('NOT_FOUND', '接口不存在', 404)
  }
}

export function registerRoutes(server: WebServer, service: CanvasService, admit: (req: IncomingMessage) => boolean, report: (error: unknown) => void) {
  const streams = new Set<ServerResponse>()
  const unregister = server.register({
    auth: 'anonymous', kind: 'prefix', path: apiPrefix,
    async handler(req, res) {
      const controller = new AbortController()
      res.once('close', () => controller.abort())
      try {
        requireThat(admit(req), 'FORBIDDEN', messages.accessDenied, 403)
        const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
        requireThat(pathname.startsWith(apiPrefix + '/'), 'NOT_FOUND', '接口不存在', 404)
        const method = pathname.slice(apiPrefix.length + 1)
        if (method === 'events' && req.method === 'GET') {
          streams.add(res)
          const off = service.subscribe(event => {
            if (!res.write(`data: ${JSON.stringify(event)}\n\n`)) res.end()
          })
          res.once('close', () => { off(); streams.delete(res) })
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
          res.flushHeaders()
          return
        }
        requireThat(req.method === 'POST', 'METHOD_NOT_ALLOWED', '请使用 POST 请求', 405)
        requireThat(req.headers['content-type']?.split(';')[0].trim() === 'application/json', 'INVALID_JSON', '请发送 JSON', 415)
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)])
        const standalone = method.startsWith(standaloneRoute)
        const operation = standalone ? method.slice(standaloneRoute.length) : method
        const input = await abortable(readBody(req, operation === 'project.export' ? 24 * 1024 * 1024 : 65536), signal)
        requireThat(standalone === (input.sessionId === STANDALONE_SESSION_ID), 'FORBIDDEN', messages.accessDenied, 403)
        const data = await abortable(dispatch(service, operation, input, signal), signal)
        send(res, 200, { ok: true, data })
      } catch (error) {
        failure(res, error instanceof z.ZodError ? new CanvasError('INVALID_REQUEST', '请求参数无效', 400) : error, report)
      }
    },
  })
  return () => {
    unregister()
    for (const stream of streams) stream.end()
    streams.clear()
  }
}
