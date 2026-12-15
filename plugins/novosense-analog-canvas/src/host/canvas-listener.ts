import { readFile, realpath, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import type { CanvasEvent, OpenResult } from '../shared/types.ts'
import type { CanvasRuntime, Relay } from './artifact-locator.ts'
import { CanvasError, codeOf, failure, isRecord, readBody, requireThat, send } from './errors.ts'
import { agentPath, EditorInstance, secret } from './ownership.ts'
import { inside, ProjectStore, projectLimit } from './project-store.ts'

export interface ListenerOptions {
  env?: NodeJS.ProcessEnv
  shutdownGraceMs?: number
  ticketTtlMs?: number
  report(error: unknown): void
  emit(event: CanvasEvent): void
}
interface Ticket { instance: EditorInstance; expiresAt: number; timer: NodeJS.Timeout; requestId?: string }
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.jpg': 'image/jpeg',
  '.json': 'application/json', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
}
const handoffScript = `(() => {
  const proof = new URLSearchParams(location.hash.slice(1)).get('handoff');
  if (!proof) return;
  history.replaceState(null, '', location.pathname + location.search);
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(url, ...args) {
      const endpoint = new URL(url, location.href);
      if (endpoint.host === location.host && endpoint.pathname === '/novosense/control') {
        window.WebSocket = Socket;
        endpoint.searchParams.set('handoff', proof);
        url = endpoint.href;
      }
      super(url, ...args);
    }
  };
})();`

function portRange(env: NodeJS.ProcessEnv) {
  const base = Number(env.NOVOSENSE_CANVAS_PORT_BASE?.trim() || 22000)
  const span = Number(env.NOVOSENSE_CANVAS_PORT_SPAN?.trim() || 4000)
  const first = Number(env.NOVOSENSE_CANVAS_PORT?.trim() || base)
  requireThat([base, span, first].every(Number.isInteger) && base >= 22000 && span >= 1 && base + span <= 26000 &&
    first >= 1024 && first <= 32767, 'PORT_RANGE_INVALID', '请检查画布端口和 22000–25999 内的回退范围')
  const start = first >= base && first < base + span ? first - base : 0
  return new Set([first, ...Array.from({ length: span }, (_, offset) => base + (start + offset) % span)])
}

function endpoint(req: IncomingMessage, origin: string) {
  const raw = req.url ?? ''
  requireThat(req.headers.host === origin.slice(7) && raw.startsWith('/') && !raw.startsWith('//'), 'FORBIDDEN', '请求来源无效', 403)
  let path: string
  try { path = decodeURIComponent(raw.split('?')[0]) } catch (error) {
    if (error instanceof URIError) throw new CanvasError('INVALID_PATH', '路径无效', 400)
    throw error
  }
  requireThat(!path.includes('\\') && !path.includes('\0') && !path.split('/').some(part => part === '..' || part === '.'), 'FORBIDDEN', '路径无效', 403)
  return new URL(raw, origin)
}

export class CanvasListener {
  private server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 })
  private controls = new WebSocketServer({ noServer: true, maxPayload: 16_384 })
  private cookie = ''
  private tickets = new Map<string, Ticket>()
  private idle = new Map<EditorInstance, number>()
  private timer?: NodeJS.Timeout
  private deadline?: number
  private pending = new Set<Promise<unknown>>()
  private closing?: Promise<void>
  private connections = new Set<Duplex>()
  readonly instances = new Map<string, EditorInstance>()
  origin = ''
  private relay!: Relay
  get stopped() { return !!this.closing }
  get stats() { return this.relay.stats() }

  constructor(private runtime: CanvasRuntime, private assets: string, private store: ProjectStore, private options: ListenerOptions) {}

  async start() {
    for (const port of portRange(this.options.env ?? process.env)) {
      try {
        await new Promise<void>((resolve, reject) => {
          const failed = (error: Error) => {
            this.server.off('listening', bound)
            reject(error)
          }
          const bound = () => {
            this.server.off('error', failed)
            resolve()
          }
          this.server.once('error', failed).once('listening', bound).listen(port, '127.0.0.1')
        })
        break
      } catch (error) {
        if (codeOf(error) !== 'EADDRINUSE') throw error
      }
    }
    const address = this.server.address()
    requireThat(address && typeof address !== 'string', 'PORT_EXHAUSTED', '画布端口已全部占用，请释放端口后重试', 503)
    this.origin = `http://127.0.0.1:${address.port}`
    this.cookie = `ns_canvas_${address.port}=${secret()}`
    this.relay = this.runtime.createNodeAgentRelay({
      origin: this.origin, onError: this.options.report,
      onSessionEvent: ({ type, sessionId }) => {
        const instance = this.findSession(sessionId)
        const session = instance?.sessions.get(sessionId)
        if (!instance || !session) return
        if (type === 'editor.online') {
          session.online = true
          session.attached?.()
        } else if (['session.revoked', 'session.expired', 'document.replaced'].includes(type)) instance.forget(session)
        this.changed()
      },
    })
    this.server.on('error', this.options.report)
    this.server.on('connection', socket => {
      this.connections.add(socket)
      socket.once('close', () => this.connections.delete(socket))
    })
    this.server.on('request', (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Referrer-Policy', 'no-referrer')
      this.track(this.request(req, res)).catch(error => failure(res, error, this.options.report))
    })
    this.server.on('upgrade', (req, socket, head) => {
      socket.on('error', this.options.report)
      this.track(this.upgrade(req, socket, head)).catch(error => {
        if (!(error instanceof CanvasError)) this.options.report(error)
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      })
    })
    this.changed()
    return this
  }

  track<Result>(work: Promise<Result>) {
    this.pending.add(work)
    this.changed()
    return work.finally(() => {
      this.pending.delete(work)
      this.changed()
    })
  }

  create(sessionId: string, root: string, title: string) {
    requireThat(!this.stopped, 'CANVAS_CLOSED')
    const instance: EditorInstance = new EditorInstance(sessionId, root, title, this.runtime, this.relay, this.origin, {
      changed: () => this.changed(), report: this.options.report, track: work => this.track(work),
      focusSidebar: () => this.options.emit({ type: 'open', editorInstanceId: instance.id, sessionId, title }),
    })
    this.store.attach(instance.id, root)
    this.instances.set(instance.id, instance)
    this.changed()
    return instance
  }

  ticket(instance: EditorInstance, requestId?: string): OpenResult {
    this.clearTickets(instance)
    const key = secret()
    const ttl = this.options.ticketTtlMs ?? 60_000
    const expiresAt = Date.now() + ttl
    const timer = setTimeout(() => {
      this.tickets.delete(key)
      if (requestId) instance.cancel('TICKET_EXPIRED', requestId)
      this.changed()
    }, ttl)
    this.tickets.set(key, { instance, timer, expiresAt, requestId })
    this.changed()
    return { ...instance.info(), defaultLibraryPath: instance.defaultLibraryPath, url: `${this.origin}/auth/bootstrap?ticket=${key}`, expiresAt }
  }

  private clearTickets(instance: EditorInstance) {
    for (const [key, ticket] of this.tickets) if (ticket.instance === instance) {
      clearTimeout(ticket.timer)
      this.tickets.delete(key)
    }
  }

  private async bootstrap(url: URL, res: ServerResponse) {
    const key = url.searchParams.get('ticket') ?? ''
    const ticket = this.tickets.get(key)
    requireThat(ticket && ticket.expiresAt > Date.now(), 'TICKET_INVALID', '链接已失效，请从工作台重新打开', 410)
    this.tickets.delete(key)
    clearTimeout(ticket.timer)
    const { instance, requestId } = ticket
    const hash = requestId ? '#handoff=' + await instance.commit(requestId) : ''
    res.writeHead(302, {
      'Referrer-Policy': 'origin',
      'Set-Cookie': this.cookie + '; HttpOnly; SameSite=Strict; Path=/',
      Location: '/editor?instance=' + instance.id + hash,
    }).end()
  }

  private authenticated(req: IncomingMessage, get = false) {
    const headers = req.headers
    requireThat(headers.cookie?.split(';').some(value => value.trim() === this.cookie) &&
      (headers.origin === this.origin || (get && headers.origin === undefined)) &&
      (!get || headers['sec-fetch-site'] === undefined || headers['sec-fetch-site'] === 'same-origin'), 'FORBIDDEN', '来源或会话无效', 403)
  }

  private findSession(id: string) {
    for (const instance of this.instances.values()) if (instance.sessions.has(id)) return instance
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = endpoint(req, this.origin)
    this.authenticated(req)
    if (url.pathname === '/novosense/control') {
      const instance = this.instances.get(url.searchParams.get('instance') ?? '')
      requireThat(instance)
      this.controls.handleUpgrade(req, socket, head, control => {
        control.on('error', this.options.report)
        instance.accept(control, url.searchParams.get('handoff'))
      })
      return
    }
    const match = /^\/api\/agent\/sessions\/([\w-]+)\/(?:socket|editor)$/.exec(url.pathname)
    requireThat(match)
    const instance = this.findSession(match[1])
    const session = instance?.sessions.get(match[1])
    requireThat(instance?.control && session && session.generation === instance.generation)
    session.sockets.add(socket)
    socket.once('close', () => {
      session.sockets.delete(socket)
      if (!session.sockets.size) session.online = false
      this.changed()
    })
    req.url = `${agentPath}/${session.id}/editor`
    await this.relay.handleUpgrade(req, socket, head)
  }

  private async request(req: IncomingMessage, res: ServerResponse) {
    const url = endpoint(req, this.origin)
    const path = url.pathname
    const method = req.method
    if (method === 'GET' && path === '/auth/bootstrap') return this.bootstrap(url, res)
    if (!path.startsWith('/api/') && !path.startsWith('/desktop/')) {
      requireThat(method === 'GET', 'NOT_FOUND', '资源不存在', 404)
      return this.staticFile(path, res)
    }
    const project = method === 'POST' && /^\/desktop\/project\/([a-z-]+)$/.exec(path)
    const agent = /^\/api\/agent\/sessions(?:\/([\w-]+)(?:\/(control|status))?)?$/.exec(path)
    const create = method === 'POST' && path === agentPath
    const status = method === 'GET' && agent?.[2] === 'status'
    requireThat(project || create || status || (method === 'POST' && agent?.[2] === 'control') ||
      (method === 'DELETE' && agent?.[1] && !agent[2]), 'FORBIDDEN', '接口不可用', 403)
    this.authenticated(req, status)
    const instance = this.instances.get(String(req.headers['x-canvas-instance-id']))
    const token = req.headers['x-canvas-instance-token']
    requireThat(instance && instance.control && token && instance.token === token, 'INSTANCE_STALE', '请刷新编辑器', 403)
    const live = () => !!instance.control && instance.token === token
    const session = agent?.[1] ? instance.sessions.get(agent[1]) : undefined
    if (agent && !create) requireThat(session && session.generation === instance.generation, 'FORBIDDEN', '无权访问此会话', 403)
    const body = method === 'POST' ? await readBody(req, project ? 2 * projectLimit + 65536 : 65536) : null
    requireThat(live(), 'INSTANCE_STALE', '请刷新编辑器', 403)
    if (project) {
      requireThat(!instance.closing || ['release', 'forget'].includes(project[1]), 'EDITOR_BUSY', '编辑器正在关闭', 409)
      try {
        const recent = req.headers['x-recent-project']
        const result = await this.store.request(instance.id, project[1], body ?? {}, typeof recent === 'string' ? recent : undefined, live)
        send(res, 200, result)
      } catch (error) {
        const conflict = error instanceof this.runtime.FileConflict || codeOf(error) === 'FILE_CONFLICT'
        if (!conflict && !(error instanceof CanvasError)) this.options.report(error)
        send(res, 200, { status: conflict ? 'conflict' : 'failed', message: error instanceof CanvasError ? error.message :
          conflict ? '文件已在编辑器外修改，请另存副本' : '文件操作失败，请检查项目内容和访问权限' })
      }
      return
    }
    if (create) {
      requireThat(typeof body?.projectId === 'string' && !body.browserLaunch)
      requireThat(instance.sessions.size < 8, 'SESSION_LIMIT', '请关闭闲置连接', 409)
    }
    const headers = new Headers({ 'content-type': 'application/json' })
    const editorSecret = req.headers['x-editor-secret']
    if (typeof editorSecret === 'string') headers.set('x-editor-secret', editorSecret)
    if (req.headers.origin) headers.set('origin', req.headers.origin)
    const reply = await this.relay.fetch(this.origin + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
    const payload = Buffer.from(await reply.arrayBuffer())
    if (create && reply.ok) {
      const { session } = JSON.parse(payload.toString())
      requireThat(typeof session.editorSecret === 'string' && typeof session.sessionId === 'string' && typeof body?.projectId === 'string')
      if (!live()) {
        await this.relay.fetch(`${this.origin}${agentPath}/${session.sessionId}`, { method: 'DELETE', headers: { 'x-editor-secret': session.editorSecret } })
        throw new CanvasError('INSTANCE_STALE', '请刷新编辑器', 403)
      }
      instance.sessions.set(session.sessionId, {
        id: session.sessionId, editorSecret: session.editorSecret, claimCode: session.claimCode, projectId: body.projectId,
        generation: instance.generation, sockets: new Set(), online: false,
      })
    }
    res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(payload)
  }

  private async staticFile(path: string, res: ServerResponse) {
    if (path === '/novosense/transfer.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(handoffScript)
      return
    }
    const editor = path === '/editor' || path === '/'
    const file = await realpath(join(this.assets, editor ? 'index.html' : decodeURIComponent(path))).catch(error => {
      if (['ENOENT', 'ENOTDIR'].includes(codeOf(error))) throw new CanvasError('NOT_FOUND', '资源不存在', 404)
      throw error
    })
    requireThat(inside(this.assets, file) && (await stat(file)).isFile(), 'FORBIDDEN', '无权访问此资源', 403)
    const type = extname(file)
    res.setHeader('Content-Type', contentTypes[type] ?? 'application/octet-stream')
    if (type === '.html') {
      res.setHeader('Content-Security-Policy', `connect-src 'self' ${this.origin.replace('http:', 'ws:')}; frame-ancestors http://127.0.0.1:*`)
    }
    if (path.startsWith('/assets/') && type !== '.html') res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    const bytes = await readFile(file)
    res.end(editor ? bytes.toString().replace('<script type="module"', '<script src="/novosense/transfer.js"></script><script type="module"') : bytes)
  }

  private changed() {
    if (this.stopped) return
    clearTimeout(this.timer)
    const now = Date.now()
    const grace = this.options.shutdownGraceMs ?? 8000
    for (const ticket of this.tickets.values()) {
      if (ticket.requestId && ticket.instance.handoff?.id !== ticket.requestId) this.clearTickets(ticket.instance)
    }
    const waiting = new Set([...this.tickets.values()].map(ticket => ticket.instance))
    for (const instance of this.instances.values()) {
      if (instance.control || instance.handoff || waiting.has(instance) || [...instance.sessions.values()].some(session => session.sockets.size)) this.idle.delete(instance)
      else if (!this.idle.has(instance)) this.idle.set(instance, now + grace)
    }
    if (this.pending.size) {
      this.deadline = undefined
      return
    }
    if (this.instances.size !== this.idle.size) this.deadline = undefined
    else this.deadline ??= now + grace
    const next = Math.min(this.deadline ?? Infinity, ...this.idle.values())
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.expire(), Math.max(0, next - now))
  }

  private expire() {
    const now = Date.now()
    if (this.deadline && this.deadline <= now && !this.pending.size && !this.tickets.size && this.idle.size === this.instances.size) {
      this.close().catch(this.options.report)
      return
    }
    for (const [instance, deadline] of this.idle) if (deadline <= now) this.remove(instance)
    this.changed()
  }

  remove(instance: EditorInstance) {
    this.clearTickets(instance)
    this.idle.delete(instance)
    this.instances.delete(instance.id)
    this.store.detach(instance.id)
    instance.dispose()
    this.changed()
  }

  close(): Promise<void> {
    return this.closing ??= Promise.resolve().then(async () => {
      clearTimeout(this.timer)
      const closed = new Promise<void>(resolve => this.server.close(() => resolve()))
      for (const instance of this.instances.values()) this.remove(instance)
      for (const socket of this.controls.clients) socket.terminate()
      this.controls.close()
      for (const socket of this.connections) socket.destroy()
      await Promise.all([closed, this.relay.close(), Promise.allSettled(this.pending)])
    })
  }
}
