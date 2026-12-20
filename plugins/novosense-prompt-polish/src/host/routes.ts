import type { IncomingMessage, ServerResponse } from 'node:http'
import { endpoint, validRequest, type RequestData, type Result } from '../shared'

interface Peer { principal: { kind: string }; signal: AbortSignal }
interface WebServer {
  register(route: { path: string; auth: 'required'; kind: 'prefix'
    handler(req: IncomingMessage, res: ServerResponse, peer?: Peer): Promise<void> }): () => void
}
export interface ServerContext {
  webServer: WebServer
}

class Failure extends Error {
  constructor(readonly status: number, code: string) { super(code) }
}

async function readBody(req: IncomingMessage, signal: AbortSignal) {
  const limit = 48 * 1024
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new Failure(415, 'json-required')
  if (Number(req.headers['content-length']) > limit) throw new Failure(413, 'too-large')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    signal.throwIfAborted()
    size += chunk.length
    if (size > limit) throw new Failure(413, 'too-large')
    chunks.push(chunk)
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (validRequest(body)) return body
  } catch {
    throw new Failure(400, 'invalid-json')
  }
  throw new Failure(400, 'invalid-request')
}

export function registerRoutes(ctx: ServerContext, run: (data: RequestData, signal: AbortSignal) => Promise<Result>, timeout = 25000) {
  const lifetime = new AbortController()
  const dispose = ctx.webServer.register({
    kind: 'prefix', auth: 'required', path: endpoint.slice(0, endpoint.lastIndexOf('/')),
    async handler(req, res, peer) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      const abort = new AbortController()
      const disconnect = () => abort.abort(new Failure(499, 'closed'))
      res.once('close', disconnect)
      const timer = setTimeout(() => abort.abort(new Failure(504, 'timeout')), timeout)
      let cleanup = () => {}
      try {
        if (!peer) throw new Failure(401, 'denied')
        if (peer.principal.kind !== 'owner' || peer.signal.aborted) throw new Failure(403, 'denied')
        if (req.method !== 'POST') throw new Failure(405, 'post-required')
        if (new URL(req.url ?? '/', 'http://dsh.internal').pathname !== endpoint) throw new Failure(404, 'unknown-route')
        const signal = AbortSignal.any([abort.signal, lifetime.signal, peer.signal])
        signal.throwIfAborted()
        // Bound even catalog providers that cannot interrupt a pending lookup.
        const cancelled = new Promise<never>((_, reject) => {
          const stop = () => reject(abort.signal.reason ?? new Failure(403, 'revoked'))
          signal.addEventListener('abort', stop, { once: true })
          cleanup = () => signal.removeEventListener('abort', stop)
        })
        const data = await Promise.race([readBody(req, signal), cancelled])
        signal.throwIfAborted()
        const result = await Promise.race([run(data, signal), cancelled])
        if (!res.destroyed) res.end(JSON.stringify(result))
      } catch (error) {
        if (!req.complete) req.resume()
        if (res.destroyed) return
        const failure = error instanceof Failure ? error : new Failure(502, 'unavailable')
        res.statusCode = failure.status
        res.end(JSON.stringify({ error: failure.message }))
      } finally {
        cleanup()
        clearTimeout(timer)
        res.off('close', disconnect)
      }
    },
  })
  return () => { lifetime.abort(); dispose() }
}
