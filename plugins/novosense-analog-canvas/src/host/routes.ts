import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import { client as messages } from '../../locale/zh.json' with { type: 'json' }
import { type CanvasNotice, apiPrefix, STANDALONE_SESSION_ID, standaloneRoute } from '../shared/types.ts'
import type { CanvasService } from './canvas-service.ts'
import { abortable, CanvasError, failure, readBody, requireThat, send } from './errors.ts'

interface Peer { principal: { kind: string }; signal: AbortSignal }
export interface WebServer {
  registerUpgrade(route: {
    path: string
    handler(req: IncomingMessage, socket: Duplex, head: Buffer, peer?: Peer): void
  }): () => void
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
    case 'editor.save': return service.save(target.extend({
      projectName: z.string().min(1).max(200).optional(),
      expectedGeneration: z.int().nonnegative().optional(),
      expectedFilePath: z.string().min(1).max(4096).nullable().optional(),
    }).parse(input), signal)
    case 'editor.close': return service.close(target.extend({
      force: z.boolean().optional(),
      expectedGeneration: z.int().nonnegative().optional(),
      expectedFilePath: z.string().min(1).max(4096).nullable().optional(),
      reason: z.enum(['evict', 'move']).optional(),
      allowPaired: z.boolean().optional(),
    }).parse(input), signal)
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

function sendNotice(ws: WebSocket, event: CanvasNotice) {
  if (ws.readyState !== WebSocket.OPEN) return
  const payload = JSON.stringify(event)
  if (Buffer.byteLength(payload) > 8192 || ws.bufferedAmount > 64 * 1024) ws.terminate()
  else ws.send(payload)
}

export function registerRoutes(server: WebServer, service: CanvasService, admit: (req: IncomingMessage) => boolean, report: (error: unknown) => void) {
  // Keep one unclaimed intent per editor, including while every page is offline.
  const pending = new Map<string, CanvasNotice>()
  let sequence = 0
  async function status(input: unknown, signal: AbortSignal) {
    const { sessionId, claim } = session.extend({
      claim: z.strictObject({ editorInstanceId: z.uuid(), sequence: z.int().positive(), mounted: z.boolean() }).optional(),
    }).parse(input)
    if (!claim) return service.status(sessionId, signal)
    requireThat(sessionId !== STANDALONE_SESSION_ID, 'FORBIDDEN', messages.accessDenied, 403)
    // Skip expensive live part counts. Check and consume synchronously AFTER the workspace lookup.
    const result = await service.status(sessionId)
    signal.throwIfAborted()
    const event = pending.get(claim.editorInstanceId)
    const instance = result.instances.find(item => item.editorInstanceId === claim.editorInstanceId)
    let claimed = false
    if (event?.sessionId === sessionId && event.sequence === claim.sequence) {
      if (!instance) pending.delete(event.editorInstanceId)
      else if (claim.mounted || !(instance.connected && instance.surface === 'sidebar')) {
        pending.delete(event.editorInstanceId)
        claimed = true
      }
    }
    return { ...result, claimed }
  }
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
        if (method === 'ws' && req.method === 'GET') { res.writeHead(204, { 'Cache-Control': 'no-store' }).end(); return }
        requireThat(req.method === 'POST', 'METHOD_NOT_ALLOWED', '请使用 POST 请求', 405)
        requireThat(req.headers['content-type']?.split(';')[0].trim() === 'application/json', 'INVALID_JSON', '请发送 JSON', 415)
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)])
        const standalone = method.startsWith(standaloneRoute)
        const operation = standalone ? method.slice(standaloneRoute.length) : method
        const input = await abortable(readBody(req, operation === 'project.export' ? 24 * 1024 * 1024 : 65536), signal)
        requireThat(standalone === (input.sessionId === STANDALONE_SESSION_ID), 'FORBIDDEN', messages.accessDenied, 403)
        const data = await abortable<unknown>(operation === 'status' ? status(input, signal) : dispatch(service, operation, input, signal), signal)
        send(res, 200, { ok: true, data })
      } catch (error) {
        failure(res, error instanceof z.ZodError ? new CanvasError('INVALID_REQUEST', '请求参数无效', 400) : error, report)
      }
    },
  })

  // DSH checks Host, Origin and authentication before dispatching this exact path.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 })
  let disposed = false
  let unregisterUpgrade: () => void
  try {
    unregisterUpgrade = server.registerUpgrade({
      path: apiPrefix + '/ws',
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
          ws.on('error', report)
          ws.once('message', () => ws.close(1008, 'Read only'))
          for (const event of pending.values()) sendNotice(ws, event)
        })
      },
    })
  } catch (error) {
    unregister()
    wss.close()
    throw error
  }
  const unsubscribe = service.subscribe(event => {
    if (event.type === 'closed') {
      pending.delete(event.editorInstanceId)
      const notice: CanvasNotice = {
        sessionId: event.sessionId, editorInstanceId: event.editorInstanceId, title: event.title.slice(0, 256),
        type: 'closed', sequence: ++sequence,
      }
      for (const ws of wss.clients) sendNotice(ws, notice)
      return
    }
    const previous = pending.get(event.editorInstanceId)
    const notice: CanvasNotice = {
      sessionId: event.sessionId, editorInstanceId: event.editorInstanceId, title: event.title.slice(0, 256),
      type: previous?.type === 'open' ? 'open' : event.type, sequence: ++sequence,
    }
    pending.delete(event.editorInstanceId)
    if (pending.size >= 128) pending.delete(pending.keys().next().value!)
    pending.set(event.editorInstanceId, notice)
    for (const ws of wss.clients) sendNotice(ws, notice)
  })
  return () => {
    if (disposed) return
    disposed = true
    unregisterUpgrade()
    unregister()
    unsubscribe()
    pending.clear()
    for (const ws of wss.clients) ws.terminate()
    wss.close()
  }
}
