import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { registerRoutes } from '../src/host/routes'
import { endpoint, type Result } from '../src/shared'

const body = JSON.stringify({ sessionId: 's', draft: '分析', refs: [], style: 'concise' })
const ok: Result = { intent: '分析', enhanced_prompt: '请分析', changed: true, missing_specs: [],
  model: 'test', elapsedMs: 1, validation: { ok: true, warnings: [] } }
const owner = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })
const disposers: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose() })

async function fixture(peer: ReturnType<typeof owner> | null = owner(), timeout = 2000,
  run: Parameters<typeof registerRoutes>[1] = async () => ok) {
  const server = createServer()
  const invoke = vi.fn(run)
  const dispose = registerRoutes({
    webServer: {
      register(route) {
        expect(route.path).toBe('/novosense-prompt-polish/api')
        expect(route.auth).toBe('required')
        server.on('request', (req, res) => void route.handler(req, res, peer ?? undefined))
        return () => { server.removeAllListeners('request') }
      },
    },
  }, invoke, timeout)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  disposers.push(async () => {
    dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('missing port')
  const post = (options: RequestInit = {}, path = endpoint) => fetch('http://127.0.0.1:' + addr.port + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body, ...options,
  })
  return { post, invoke, dispose }
}
it('returns one no-store JSON response to the owner', async () => {
  const { post, invoke } = await fixture()
  const res = await post()
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(res.headers.get('content-type')).toContain('application/json')
  expect(await res.json()).toEqual(ok)
  expect(invoke).toHaveBeenCalledOnce()
})
it.each([401, 403])('rejects denied or non-owner admission (%i)', async status => {
  const { post, invoke } = await fixture(status === 401 ? null : { ...owner(), principal: { kind: 'guest' } })
  expect((await post()).status).toBe(status)
  expect(invoke).not.toHaveBeenCalled()
})
it('rejects invalid methods, paths, payloads, forged refs and oversized requests before dispatch', async () => {
  const { post, invoke } = await fixture()
  expect((await post({ method: 'GET', body: undefined })).status).toBe(405)
  expect((await post({}, endpoint + '/bad')).status).toBe(404)
  expect((await post({ headers: {} })).status).toBe(415)
  expect((await post({ body: '{oops' })).status).toBe(400)
  expect((await post({ body: body.replace('分析', '[[REF_0]]') })).status).toBe(400)
  expect((await post({ body: body.replace('分析', 'a'.repeat(8001)) })).status).toBe(400)
  expect((await post({ body: 'x'.repeat(50000) })).status).toBe(413)
  expect(invoke).not.toHaveBeenCalled()
})
it('bounds a provider ignoring the timeout signal', async () => {
  const { post, invoke } = await fixture(owner(), 30, () => new Promise(() => {}))
  expect((await post()).status).toBe(504)
  expect(invoke.mock.calls[0][1].aborted).toBe(true)
})
it.each(['client', 'unload', 'revoked'])('cancels on %s disconnect', async source => {
  const client = new AbortController()
  const peer = new AbortController()
  let started!: (signal: AbortSignal) => void
  const ready = new Promise<AbortSignal>(resolve => { started = resolve })
  const { post, dispose } = await fixture({ ...owner(), signal: peer.signal }, 2000, (_, signal) => {
    started(signal)
    return new Promise(() => {})
  })
  const result = post({ signal: client.signal }).catch(() => undefined)
  const signal = await ready
  const cancelled = once(signal, 'abort')
  if (source === 'client') client.abort()
  if (source === 'unload') dispose()
  if (source === 'revoked') peer.abort()
  await cancelled
  expect(signal.aborted).toBe(true)
  expect((await result)?.status).toBe(source === 'client' ? undefined : 403)
})
it('does not leak provider failures', async () => {
  const { post } = await fixture(owner(), 2000, async () => { throw new Error('draft-data') })
  const res = await post()
  expect(res.status).toBe(502)
  expect(await res.text()).not.toContain('draft-data')
})
