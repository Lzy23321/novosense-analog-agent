import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { WebSocket } from 'ws'
import { locateArtifacts } from '../src/host/artifact-locator.ts'
import { CanvasService } from '../src/host/canvas-service.ts'
import { ProjectStore, projectLimit } from '../src/host/project-store.ts'
import { registerTools } from '../src/host/tools.ts'
import { registerRoutes } from '../src/host/routes.ts'
import { apiPrefix, STANDALONE_SESSION_ID } from '../src/shared/types.ts'
import { apply } from '../src/index.ts'

const { runtime, assets } = await locateArtifacts()
const sessionId = 'dsh-test'
const workspaceId = 'active-tab'
const signal = AbortSignal.timeout(120_000)
const exec = { signal, agent: { session: { id: sessionId } } }
const bytes = (name, id = 'p1') => Buffer.from(runtime.serializeProject(runtime.model.createEmptyProject(id, name)))
const errors = []
const report = error => errors.push(error)
let root, other, sandbox, stateDirectory, baseDirectory, service, options, host, tools, unregister

beforeEach(async () => {
  sandbox = await mkdtemp(join(import.meta.dirname, '.canvas-'))
  ;[root, other, stateDirectory, baseDirectory] = ['one', 'two', 'private', 'base'].map(dir => join(sandbox, dir))
  await Promise.all([root, other, baseDirectory].map(dir => mkdir(dir)))
  host = {
    sessions: { get: id => ({ id }) }, workingDirectory: { get: () => root },
    workspaceRegistry: { list: () => [{ path: root }, { path: other }] },
  }
  options = { report, stateDirectory, env: { NOVOSENSE_BASE_DIR: baseDirectory }, shutdownGraceMs: 800 }
  service = new CanvasService(host, options)
  tools = new Map()
  unregister = registerTools({ register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } }, service)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  unregister()
  await service.dispose()
  await rm(sandbox, { recursive: true, force: true })
  expect(errors.splice(0)).toEqual([])
})

const call = (name, args = {}) => tools.get('canvas_' + name).execute(args, exec)
const bootstrap = url => fetch(url, { redirect: 'manual', signal })
const message = async socket => JSON.parse((await once(socket, 'message', { signal }))[0])
const control = (origin, cookie, id, proof = '') => new WebSocket(`${origin.replace('http:', 'ws:')}/novosense/control?instance=${id}${proof}`, { origin, headers: { cookie } })

async function connect(opened) {
  const { editorInstanceId, url } = opened ?? await service.open({ sessionId })
  const response = await bootstrap(url)
  expect(response.status).toBe(302)
  expect(response.headers.get('referrer-policy')).toBe('origin')
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect((await bootstrap(url)).status).toBe(410)
  const location = new URL(response.headers.get('location'), url)
  const origin = location.origin
  const setCookie = response.headers.get('set-cookie')
  expect(setCookie).toMatch(/ns_canvas_\d+=.+; HttpOnly; SameSite=Strict; Path=\//)
  const cookie = setCookie.split(';')[0]
  const socket = control(origin, cookie, editorInstanceId, location.hash.replace('#', '&'))
  const owner = await message(socket)
  expect(owner.type).toBe('owner-granted')
  const headers = { origin, cookie, 'x-canvas-instance-id': editorInstanceId, 'x-canvas-instance-token': owner.instanceToken, 'content-type': 'application/json' }
  const target = { sessionId: opened?.sessionId ?? sessionId, editorInstanceId }
  const send = (type, fields) => socket.send(JSON.stringify({ type, ownerGeneration: owner.ownerGeneration, ...fields }))
  const post = (path, body, extras) => fetch(origin + path, { method: 'POST', headers: { ...headers, ...extras }, body: JSON.stringify(body), signal })
  const { listener, instance } = await service.target(target)
  return { target, owner, instance, listener, origin, cookie, socket, headers, send, post }
}

async function agent(page, project = runtime.model.createEmptyProject('p1', 'Real editor')) {
  const response = await page.post('/api/agent/sessions', {
    projectSessionId: 'copy1', projectId: project.id, documentIds: project.documents.map(doc => doc.id),
    scopes: runtime.agentAdapter.AgentSessionScopeSchema.options,
  })
  const created = await response.json()
  expect(created.ok, JSON.stringify(created)).toBe(true)
  return created.session
}

function editorSocket(page, session, route = 'socket') {
  return new WebSocket(`${page.origin.replace('http:', 'ws:')}/api/agent/sessions/${session.sessionId}/${route}`,
    ['icm-agent-session', session.editorSecret], { origin: page.origin, headers: { cookie: page.cookie } })
}

test('native six-tool declarations stay under the 4-char/token budget', () => {
  expect(process.version).toBe('v26.13.1')
  expect(tools.size).toBe(6)
  const declarations = [...tools.values()].map(item => projectToolSchema(item, true))
  for (const { description, parameters } of declarations) {
    expect(description).toMatch(/\p{Script=Han}/u)
    for (const field of Object.values(parameters.properties)) {
      expect(field.description).toMatch(/\p{Script=Han}/u)
    }
  }
  expect(tools.get('canvas_read').description).toMatch(/netlist_code.*SPICE.*Spectre/)
  expect(tools.get('canvas_export').description).toMatch(/eda-source.*v2.*eda-source-v3/)
  const characters = JSON.stringify(declarations).length
  const tokens = Math.ceil(characters / 4)
  console.log({ characters, tokens })
  expect(tokens).toBeLessThan(3500)
})

test('candidate collision wraps in range and exhaustion is structured', async () => {
  const blocker = createServer()
  blocker.listen(25193, '127.0.0.1')
  await once(blocker, 'listening')
  try {
    options.env.NOVOSENSE_CANVAS_PORT = '25193'
    options.env.NOVOSENSE_CANVAS_PORT_BASE = '25193'
    options.env.NOVOSENSE_CANVAS_PORT_SPAN = '1'
    await expect(service.open({ sessionId })).rejects.toMatchObject({ code: 'PORT_EXHAUSTED' })
    options.env.NOVOSENSE_CANVAS_PORT_BASE = '25192'
    options.env.NOVOSENSE_CANVAS_PORT_SPAN = '2'
    expect((await connect()).origin).toBe('http://127.0.0.1:25192')
  } finally { await new Promise(resolve => blocker.close(resolve)) }
})

test.each(['', '  '])('blank Canvas port %j falls back to the configured band', async value => {
  options.env.NOVOSENSE_CANVAS_PORT = value
  options.env.NOVOSENSE_CANVAS_PORT_BASE = '24618'
  options.env.NOVOSENSE_CANVAS_PORT_SPAN = '1'
  expect((await connect()).origin).toBe('http://127.0.0.1:24618')
})

function installPlugin(admit, server) {
  vi.stubEnv('DSH_HOME', stateDirectory)
  const cleanup = []
  const registered = new Set()
  const ctx = {
    ...host, logger: { warn: report }, connection: { admit },
    get: key => host[key], effect: setup => cleanup.push(setup()), inject: (_services, register) => register(ctx),
    provide: (name, value) => { ctx[name] = value }, tools: { register: tool => { registered.add(tool.name); return () => registered.delete(tool.name) } },
    webServer: { registerUpgrade: route => {
      registered.add(route.path)
      return () => registered.delete(route.path)
    }, register: route => {
      registered.add(route.path)
      server?.on('request', route.handler)
      return () => { registered.delete(route.path); server?.off('request', route.handler) }
    } },
  }
  apply(ctx)
  return { registered, ctx, cleanup }
}

test('Cordis HTTP routes require an explicit owner verdict without any rejection', async () => {
  const server = createServer()
  const owner = { peer: { principal: { kind: 'owner' } } }
  let verdict
  const { cleanup } = installPlugin(() => verdict, server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const request = () => fetch(`http://127.0.0.1:${server.address().port}${apiPrefix}/status`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }), signal,
  })
  try {
    for (verdict of [undefined, null, {}, { rejection: 'unauthenticated' }, { peer: { principal: { kind: 'guest' } } },
      { ...owner, rejection: undefined }]) {
      const response = await request()
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } })
    }
    verdict = owner
    const response = await request()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, data: { workspaceRoot: root, instances: [] } })
  } finally {
    for (const dispose of cleanup.reverse()) await dispose()
    await new Promise(resolve => server.close(resolve))
  }
})

test('standalone routes require the owner and reject session substitution in either direction', async () => {
  vi.stubEnv('HOME', sandbox)
  const server = createServer()
  let kind = 'guest'
  const { cleanup } = installPlugin(() => ({ peer: { principal: { kind } } }), server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const request = (method, id) => fetch(`http://127.0.0.1:${server.address().port}${apiPrefix}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: id }), signal,
  })
  try {
    expect((await request('standalone/status', STANDALONE_SESSION_ID)).status).toBe(403)
    kind = 'owner'
    expect((await request('status', STANDALONE_SESSION_ID)).status).toBe(403)
    expect((await request('standalone/status', sessionId)).status).toBe(403)
    expect((await request('standalone/open', sessionId)).status).toBe(403)
    const result = await request('standalone/status', STANDALONE_SESSION_ID)
    expect(await result.json()).toMatchObject({ ok: true, data: { workspaceRoot: join(sandbox, 'AnalogCanvas'), editors: [] } })
  } finally {
    for (const dispose of cleanup.reverse()) await dispose()
    await new Promise(resolve => server.close(resolve))
  }
})

test('standalone starts without a chat, saves and reads a private project, and isolates chat tools', async () => {
  vi.stubEnv('HOME', sandbox)
  const scope = { sessionId: STANDALONE_SESSION_ID }
  const home = join(sandbox, 'AnalogCanvas')
  host.sessions.get = vi.fn(id => id === sessionId ? { id } : undefined)
  const page = await connect(await service.open(scope))
  expect(host.sessions.get).not.toHaveBeenCalled()
  expect((await stat(home)).mode & 0o777).toBe(0o700)
  expect((await service.status(scope.sessionId)).editors).toMatchObject([
    { surface: 'main', fileName: null, projectTitle: null, partCount: null, pairing: 'unpaired' },
  ])
  const text = bytes('Local canvas').toString()
  const saved = await (await page.post('/desktop/project/save', { text })).json()
  expect(saved.status).toBe('saved')
  expect(saved.file.path.startsWith(join(home, '.analog-canvas') + '/')).toBe(true)
  const opened = await (await page.post('/desktop/project/open', { id: saved.file.id })).json()
  expect(opened.text).toBe(text)
  expect((await service.status(scope.sessionId)).editors[0]).toMatchObject({
    fileName: saved.file.name, projectTitle: 'Local canvas', partCount: 0, surface: 'main',
  })
  expect((await call('status')).data.editors).toEqual([])
  expect(await call('open', { editorInstanceId: page.instance.id })).toMatchObject({ code: 'INSTANCE_NOT_FOUND' })
  await expect(service.open({ ...scope, requestPairing: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  const forged = { signal, agent: { session: { id: scope.sessionId } } }
  for (const [name, args] of [['canvas_status', {}], ['canvas_open', {}], ['canvas_read', { operation: 'get_context' }],
    ['canvas_edit', transaction], ['canvas_export', { outputPath: 'forbidden.svg' }]]) {
    expect(await tools.get(name).execute(args, forged)).toMatchObject({ ok: false, code: 'SESSION_REQUIRED' })
  }
})

test('standalone picker grants only private and registered roots, even through symlinks', async () => {
  vi.stubEnv('HOME', sandbox)
  const scope = { sessionId: STANDALONE_SESSION_ID }
  const home = join(sandbox, 'AnalogCanvas')
  await symlink(other, home)
  await expect(service.status(scope.sessionId)).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' })
  await rm(home)
  expect((await service.roots(scope.sessionId)).roots.map(item => item.path)).toEqual([home, root, other])
  const external = join(other, 'bandgap_core.icproj.json')
  await writeFile(external, bytes('Bandgap core'))
  const entries = (await service.browse({ ...scope, path: other })).entries
  expect(entries).toMatchObject([{ name: 'bandgap_core.icproj.json' }])
  const page = await connect(await service.openExternal({ ...scope, path: external }))
  const launch = await (await page.post('/desktop/project/next-launch', {})).json()
  expect((await (await page.post('/desktop/project/open', { id: launch.id })).json()).file.path).toBe(external)
  const outside = join(sandbox, 'outside.icproj.json')
  const link = join(home, 'link.icproj.json')
  await writeFile(outside, bytes('Out of bounds'))
  await symlink(outside, link)
  for (const path of [outside, link, `${home}/../outside.icproj.json`]) {
    await expect(service.openExternal({ ...scope, path })).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' })
  }
  for (const path of [sandbox, stateDirectory, baseDirectory, '/etc']) {
    await expect(service.browse({ ...scope, path })).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' })
  }
  expect((await service.status(scope.sessionId)).editors).toHaveLength(1)
})

test('status names files and createNew selects a fresh blank instance even with several editors', async () => {
  const path = join(other, 'bandgap_core.icproj.json')
  await writeFile(path, bytes('Bandgap core'))
  const first = await service.openExternal({ sessionId, path })
  const events = []
  const stop = service.subscribe(event => events.push(event))
  const second = await call('open', { createNew: true })
  expect(second).toMatchObject({ code: 'PAIRING_REQUIRED', data: { pairing: 'pending' } })
  expect(await call('open')).toMatchObject({ code: 'INSTANCE_REQUIRED' })
  const third = await call('open', { createNew: true })
  expect(new Set([first.editorInstanceId, second.data.editorInstanceId, third.data.editorInstanceId]).size).toBe(3)
  expect(events.map(event => [event.type, event.editorInstanceId])).toEqual([
    ['open', second.data.editorInstanceId], ['open', third.data.editorInstanceId],
  ])
  stop()
  const status = await call('status')
  expect(status.data.editors).toMatchObject([
    { fileName: 'bandgap_core.icproj.json', projectTitle: 'Bandgap core', surface: 'sidebar', partCount: 0 },
    { fileName: null, projectTitle: null, surface: 'sidebar', partCount: null },
    { fileName: null, projectTitle: null, surface: 'sidebar', partCount: null },
  ])
  expect(JSON.stringify(status)).not.toContain(path)
  expect(await call('open', { createNew: true, editorInstanceId: first.editorInstanceId })).toMatchObject({ code: 'INVALID_REQUEST' })
  expect((await service.status('other-chat')).editors).toEqual([])
  await expect(service.target({ sessionId: 'other-chat', editorInstanceId: first.editorInstanceId })).rejects.toMatchObject({ code: 'INSTANCE_NOT_FOUND' })
})

test('Cordis unload unregisters routes, tools and live resources without waiting for the 8s deadline', async () => {
  const { registered, ctx, cleanup } = installPlugin(() => ({ peer: { principal: { kind: 'owner' } } }))
  expect(registered.size).toBe(8)
  const opened = await ctx.analogCanvas.open({ sessionId })
  const result = await bootstrap(opened.url)
  const socket = control(new URL(opened.url).origin, result.headers.get('set-cookie').split(';')[0], opened.editorInstanceId)
  await message(socket)
  const closed = once(socket, 'close')
  for (const dispose of cleanup.reverse()) await dispose()
  await closed
  expect(registered.size).toBe(0)
  await expect(bootstrap(opened.url)).rejects.toThrow()
}, 2500)

test('owner is exclusive, F5 invalidates the old token, editor socket and agent session', async () => {
  const page = await connect()
  const duplicate = control(page.origin, page.cookie, page.target.editorInstanceId)
  const rejected = once(duplicate, 'close')
  expect(await message(duplicate)).toEqual({ status: 409, code: 'ALREADY_OPEN_ELSEWHERE' })
  expect((await rejected)[0]).toBe(4409)
  const session = await agent(page)
  const socket = editorSocket(page, session, 'editor')
  await once(socket, 'open')
  const gone = once(socket, 'close')
  const headers = { ...page.headers, 'x-editor-secret': session.editorSecret }
  delete headers.origin
  const url = `${page.origin}/api/agent/sessions/${session.sessionId}/status`
  expect((await fetch(url, { headers })).status).toBe(200)
  expect((await fetch(url, { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
  const base = `/api/agent/sessions/${session.sessionId}/`
  for (const path of ['/api/agent/claims', '/api/agent/connectors/resume', base + 'circuit', base + 'projects', base + 'files']) {
    expect((await page.post(path, {})).status).toBe(403)
  }
  page.socket.close()
  await Promise.all([once(page.socket, 'close'), gone])
  const refreshed = control(page.origin, page.cookie, page.target.editorInstanceId)
  const grant = await message(refreshed)
  expect(grant.ownerGeneration).toBe(page.owner.ownerGeneration + 1)
  expect(grant.instanceToken).not.toBe(page.owner.instanceToken)
  expect((await page.post('/desktop/project/recent', {})).status).toBe(403)
  expect((await fetch(url, { headers: { ...headers, 'x-canvas-instance-token': grant.instanceToken } })).status).toBe(403)
  await vi.waitFor(() => expect(page.listener.stats.sessions).toBe(0))
})

test('serves offline HTML and immutable assets, rejects traversal and wrong origins', async () => {
  const page = await connect()
  const html = await fetch(page.origin + '/editor')
  expect(html.headers.get('cache-control')).toBe('no-store')
  expect(html.headers.get('referrer-policy')).toBe('no-referrer')
  const policy = `connect-src 'self' ${page.origin.replace('http:', 'ws:')}; frame-ancestors http://127.0.0.1:*`
  expect(html.headers.get('content-security-policy')).toBe(policy)
  expect((await fetch(page.origin + '/index.html')).headers.get('content-security-policy')).toBe(policy)
  const script = (await html.text()).match(/src="\.\/assets\/([^"]+)"/)[1]
  const asset = await fetch(page.origin + '/assets/' + script)
  expect(asset.headers.get('cache-control')).toContain('immutable')
  expect(asset.headers.get('referrer-policy')).toBe('no-referrer')
  expect((await fetch(page.origin + '/%2e%2e%2fruntime%2findex.mjs')).status).toBe(403)
  expect((await page.post('/desktop/project/recent', {}, { origin: 'https://example.invalid' })).status).toBe(403)
  const forged = control(page.origin, 'wrong=1', page.target.editorInstanceId)
  await expect(new Promise((resolve, reject) => { forged.once('error', reject); forged.once('open', resolve) })).rejects.toThrow('403')
  const second = await connect(await service.open({ sessionId, newInstance: true }))
  expect(second.cookie).toEqual(page.cookie)
  expect((await page.post('/desktop/project/recent', {}, { 'x-canvas-instance-id': second.target.editorInstanceId })).status).toBe(403)
  expect((await service.status('different-session')).instances).toEqual([])
})

test.each(['handoff-busy', 'handoff-rolled-back', 'cancel', 'expiry', 'handoff-open-failed'])('handoff rollback: %s', async reason => {
  options.ticketTtlMs = reason === 'expiry' ? 150 : 1000
  const page = await connect()
  const pending = service.handoff(page.target, 'standalone', signal)
  const prepared = await message(page.socket)
  expect(prepared.type).toBe('handoff-prepare')
  const requestId = prepared.requestId
  if (reason === 'handoff-busy' || reason === 'handoff-rolled-back') {
    page.send(reason, { requestId })
    await expect(pending).rejects.toMatchObject({ code: reason.replaceAll('-', '_').toUpperCase() })
  } else {
    page.send('handoff-ready', { requestId })
    const result = await pending
    const cancelled = message(page.socket)
    if (reason !== 'expiry') page.instance.cancel(reason === 'cancel' ? 'HANDOFF_CANCELLED' : 'HANDOFF_OPEN_FAILED', requestId)
    expect((await cancelled).type).toBe(reason === 'handoff-open-failed' ? reason : 'handoff-cancel')
    expect((await bootstrap(result.url)).status).toBe(410)
  }
  expect(page.instance.info()).toMatchObject({ connected: true, surface: 'sidebar', handoff: undefined })
  expect((await page.post('/desktop/project/recent', {})).status).toBe(200)
})

test('handoff commits only after the new window opens and pins the target across a duplicate race', async () => {
  const page = await connect()
  const pending = service.handoff(page.target, 'standalone', signal)
  const { requestId } = await message(page.socket)
  page.send('handoff-ready', { requestId })
  const ticket = await pending
  const response = bootstrap(ticket.url)
  expect(await message(page.socket)).toMatchObject({ type: 'handoff-commit', surface: 'standalone', requestId })
  page.send('handoff-complete', { requestId })
  const redirect = await response
  expect(redirect.status).toBe(302)
  const stolen = control(page.origin, page.cookie, page.target.editorInstanceId)
  expect((await message(stolen)).status).toBe(409)
  expect(page.socket.readyState).toBe(WebSocket.OPEN)
  const parkedClosed = once(page.socket, 'close')
  const hash = new URL(redirect.headers.get('location'), page.origin).hash
  const next = control(page.origin, page.cookie, page.target.editorInstanceId, hash.replace('#', '&'))
  expect((await message(next)).ownerGeneration).toBe(2)
  expect((await parkedClosed)[0]).toBe(1000)
  expect(page.instance.info().surface).toBe('standalone')
  expect((await call('status')).data.editors[0].surface).toBe('tab')
  const received = new Promise(resolve => service.subscribe(resolve))
  next.send(JSON.stringify({ type: 'return-to-sidebar', ownerGeneration: 2 }))
  expect((await received).editorInstanceId).toBe(page.target.editorInstanceId)
})

test('sidebar → standalone → sidebar closes both parked sockets only after takeover', async () => {
  let page = await connect()
  for (const surface of ['standalone', 'sidebar']) {
    const pending = service.handoff(page.target, surface, signal)
    const { requestId, type } = await message(page.socket)
    expect(type).toBe('handoff-prepare')
    page.send('handoff-ready', { requestId })
    const ticket = await pending
    const next = connect(ticket)
    expect(await message(page.socket)).toMatchObject({ type: 'handoff-commit', requestId, surface })
    const closed = once(page.socket, 'close')
    page.send('handoff-complete', { requestId })
    const previous = page
    page = await next
    expect((await closed)[0]).toBe(1000)
    expect(page.instance.parked).toBeUndefined()
    expect(page.target).toEqual(previous.target)
    expect(page.owner.ownerGeneration).toBe(previous.owner.ownerGeneration + 1)
    expect(page.instance.info()).toMatchObject({ surface, connected: true, handoff: undefined })
    expect((await previous.post('/desktop/project/recent', {})).status).toBe(403)
    expect((await page.post('/desktop/project/recent', {})).status).toBe(200)
  }
})

test('a closed browser tab reopens on the main surface without emitting a chat event', async () => {
  vi.stubEnv('HOME', sandbox)
  const events = vi.fn()
  const stop = service.subscribe(events)
  const page = await connect(await service.open({ sessionId: STANDALONE_SESSION_ID }))
  const pending = service.handoff(page.target, 'standalone', signal)
  const { requestId } = await message(page.socket)
  page.send('handoff-ready', { requestId })
  const next = connect(await pending)
  expect(await message(page.socket)).toMatchObject({ type: 'handoff-commit', requestId, surface: 'standalone' })
  page.send('handoff-complete', { requestId })
  const tab = await next
  await expect(service.close(tab.target, signal)).rejects.toMatchObject({ code: 'STANDALONE_ACTIVE' })
  await expect(service.close({ ...tab.target, force: true }, signal)).rejects.toMatchObject({ code: 'STANDALONE_ACTIVE' })
  const surface = async () => (await service.status(STANDALONE_SESSION_ID)).editors[0].surface
  expect(await surface()).toBe('tab')
  tab.send('return-to-sidebar', {})
  tab.socket.close()
  await once(tab.socket, 'close')
  await vi.waitFor(() => expect(tab.instance.info().connected).toBe(false))
  const restored = await connect(await service.open(page.target))
  expect(restored.target).toEqual(page.target)
  expect(await surface()).toBe('main')
  expect(events).not.toHaveBeenCalled()
  stop()
})

test('commit gives takeover its own 29 seconds even after slow preparation', async () => {
  const page = await connect()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const ready = page.instance.prepare('standalone', signal)
    const { requestId } = await message(page.socket)
    vi.advanceTimersByTime(28_000)
    page.send('handoff-ready', { requestId })
    const proof = page.instance.commit(await ready)
    expect((await message(page.socket)).type).toBe('handoff-commit')
    page.send('handoff-complete', { requestId })
    expect(await proof).toBeTruthy()
    vi.advanceTimersByTime(28_999)
    expect(page.instance.info().handoff).toBe('released')
    vi.advanceTimersByTime(1)
    expect(page.instance.info()).toMatchObject({ handoff: undefined, connected: false, surface: 'sidebar' })
  } finally { vi.useRealTimers() }
})

test('one grace deadline revokes disconnected sessions, cancels on F5, and unload closes immediately', async () => {
  options.shutdownGraceMs = 250
  const page = await connect()
  const session = await agent(page)
  const editor = editorSocket(page, session)
  await once(editor, 'open')
  page.socket.close()
  await once(page.socket, 'close')
  await delay(80)
  const refreshed = control(page.origin, page.cookie, page.target.editorInstanceId)
  await message(refreshed)
  await delay(270)
  expect(page.listener.stopped).toBe(false)
  const started = Date.now()
  refreshed.close()
  await vi.waitFor(() => expect(page.listener.stopped).toBe(true), { interval: 10, timeout: 440 })
  expect(Date.now() - started).toBeLessThan(480)
  const live = await connect()
  await agent(live)
  const closed = once(live.socket, 'close')
  await service.dispose()
  await closed
  expect(live.listener.stats).toMatchObject({ sockets: 0, sessions: 0, timers: 0, pending: 0 })
  await expect(fetch(live.origin + '/editor')).rejects.toThrow()
})

test('DSH rejects unauthenticated requests, broadcasts only safe metadata, and resolves current plus custom roots', async () => {
  const server = createServer()
  let owner = new AbortController()
  const unregisterRoutes = registerRoutes({ registerUpgrade(route) {
    expect(route.path).toBe(apiPrefix + '/ws')
    expect(route).not.toHaveProperty('auth')
    server.on('upgrade', (req, socket, head) => {
      const kind = req.headers.cookie
      route.handler(req, socket, head, kind ? { principal: { kind }, signal: owner.signal } : undefined)
    })
    return () => server.removeAllListeners('upgrade')
  }, register(route) {
    server.on('request', route.handler)
    return () => server.off('request', route.handler)
  } }, service, req => req.headers.cookie === 'admitted', report)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const prefix = `http://127.0.0.1:${server.address().port}${apiPrefix}/`
  const headers = { cookie: 'admitted', 'content-type': 'application/json' }
  const post = async (name, fields) => (await fetch(prefix + name, { method: 'POST', headers, body: JSON.stringify({ sessionId, ...fields }) })).json()
  try {
    expect((await fetch(prefix + 'events')).status).toBe(403)
    expect((await fetch(prefix + 'events', { headers })).status).toBe(405)
    const dial = cookie => new WebSocket(prefix + 'ws', { headers: cookie ? { cookie } : {} })
    for (const kind of [undefined, 'guest']) {
      const [error] = await once(dial(kind), 'error')
      expect(error.message).toContain('403')
    }
    const first = dial('owner')
    await once(first, 'open')
    const pending = message(first)
    const result = await call('open')
    const event = await pending
    expect(event).toEqual({ type: 'open', editorInstanceId: result.data.editorInstanceId, sessionId, title: 'Analog Canvas', sequence: 1 })
    const revoked = once(first, 'close')
    owner.abort()
    expect((await revoked)[0]).toBe(4403)
    const [error] = await once(dial('owner'), 'error')
    expect(error.message).toContain('403')
    const claim = { editorInstanceId: event.editorInstanceId, sequence: event.sequence, mounted: false }
    expect((await post('status', { claim: { ...claim, sequence: 2 } })).data.claimed).toBe(false)
    const results = await Promise.all([post('status', { claim }), post('status', { claim })])
    expect(results.filter(item => item.data.claimed)).toHaveLength(1)
    const opened = await post('open', { editorInstanceId: event.editorInstanceId })
    expect(opened.data.url).toContain('/auth/bootstrap')
    expect((await post('roots.browse', { path: sandbox, remember: true })).data.entries.map(entry => entry.name)).not.toContain('base')
    expect((await post('roots.list')).data.roots.map(item => item.kind)).toEqual(['current', 'registered', 'home', 'custom'])
    // A new event emitted without a connected page is replayed, even for an unseen session.
    owner = new AbortController()
    const next = await call('open', { createNew: true })
    const clients = [dial('owner'), dial('owner')]
    const replayed = await Promise.all(clients.map(message))
    expect(replayed).toEqual([0, 1].map(() => ({
      type: 'open', sessionId, title: 'Analog Canvas', editorInstanceId: next.data.editorInstanceId, sequence: 2,
    })))
    const closed = Promise.all(clients.map(ws => once(ws, 'close')))
    unregisterRoutes()
    await closed
  } finally {
    unregisterRoutes()
    server.closeAllConnections()
    server.close()
  }
})

async function hostApi(context) {
  const server = createServer()
  const dispose = registerRoutes({ registerUpgrade: () => () => {}, register(route) {
    server.on('request', route.handler)
    return () => server.off('request', route.handler)
  } }, service, () => true, report)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.onTestFinished(async () => {
    dispose()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  return async (name, fields = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${apiPrefix}/${name}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, ...fields }), signal,
    })
    return { status: response.status, ...await response.json() }
  }
}

const state = { projectTitle: '放大器', filePath: null, dirty: false, unsafe: false, busy: false, pendingEdits: false, bound: false, sequence: 1 }

test('a live sidebar can only be focused by a page that already mounted its editor', async context => {
  const post = await hostApi(context)
  const page = await connect()
  const { editorInstanceId } = page.target
  await call('open', { editorInstanceId })
  const claim = { editorInstanceId, sequence: 1, mounted: false }
  expect((await post('status', { claim })).data.claimed).toBe(false)
  expect((await post('status', { claim: { ...claim, mounted: true } })).data.claimed).toBe(true)
  expect((await post('status', { claim: { ...claim, mounted: true } })).data.claimed).toBe(false)
})

test('owner language, monotonic live state, correlated inspect and native editor save through HTTP', async context => {
  const post = await hostApi(context)
  const defaultLibraryPath = join(root, '.analog-canvas')
  const opened = await post('open', { locale: 'en' })
  expect(opened.data.defaultLibraryPath).toBe(defaultLibraryPath)
  const page = await connect(opened.data)
  const { target, socket, send, owner } = page
  expect(owner).toMatchObject({ locale: 'en', entrySurface: 'sidebar', defaultLibraryPath })
  const theme = message(socket)
  expect((await post('theme', { ...target, theme: 'dark', locale: 'zh' })).ok).toBe(true)
  expect(await theme).toMatchObject({ type: 'theme', locale: 'zh', theme: 'dark' })
  send('editor-state', { state: { ...state, dirty: true } })
  send('editor-state', { state })
  send('editor-state', { state: { ...state, sequence: 2, dirty: 'yes' } })
  send('editor-state', { state: { ...state, sequence: 3 }, ownerGeneration: 0 })
  const inspect = post('editor.inspect', target)
  const request = await message(socket)
  expect(request).toMatchObject({ type: 'editor-inspect', ownerGeneration: owner.ownerGeneration })
  expect(page.instance.info().dirty).toBe(true)
  send('editor-command-result', { requestId: randomUUID(), ok: false })
  send('editor-command-result', { requestId: request.requestId, ownerGeneration: 0, ok: false })
  const inspected = { ...state, sequence: 2, dirty: true }
  send('editor-command-result', { requestId: request.requestId, ok: true, result: inspected })
  expect((await inspect).data).toEqual({ ...target, ownerGeneration: owner.ownerGeneration, state: inspected })
  for (const projectName of ['', 'a'.repeat(201), 42]) expect((await post('editor.save', { ...target, projectName })).status).toBe(400)
  const saving = post('editor.save', { ...target, projectName: '稳压器' })
  const save = await message(socket)
  expect(save).toMatchObject({ type: 'editor-save', projectName: '稳压器' })
  expect((await post('editor.close', { ...target, force: true })).error.code).toBe('EDITOR_BUSY')
  const text = bytes(save.projectName).toString()
  const saved = await (await page.post('/desktop/project/save', { text, creationKey: randomUUID() })).json()
  expect(saved.status).toBe('saved')
  const result = { status: 'saved', dirty: false, filePath: saved.file.path, projectTitle: save.projectName }
  send('editor-state', { state: { ...state, sequence: 3, bound: true, filePath: saved.file.path, projectTitle: save.projectName } })
  send('editor-command-result', { requestId: save.requestId, result, ok: true })
  expect((await saving).data).toEqual({ ...target, result })
  expect(await readFile(saved.file.path, 'utf8')).toBe(text)
  const info = { ...target, ownerGeneration: owner.ownerGeneration, dirty: false, bound: true, filePath: saved.file.path, projectTitle: save.projectName }
  expect((await post('status')).data).toMatchObject({ defaultLibraryPath, instances: [info], editors: [info] })
  expect(JSON.stringify(await call('status'))).not.toContain(saved.file.path)
})

test('clean close immediately releases the external write grant and repeating close is safe', async context => {
  const post = await hostApi(context)
  const path = join(other, 'external.icproj.json')
  await writeFile(path, bytes('External'))
  const opened = await post('project.openExternal', { path, locale: 'en' })
  expect(opened.data.defaultLibraryPath).toBe(join(root, '.analog-canvas'))
  const { socket, send, target, owner } = await connect(opened.data)
  expect(owner.locale).toBe('en')
  expect((await post('project.openExternal', { path })).error.code).toBe('FILE_CONFLICT')
  const args = { ...target, expectedGeneration: owner.ownerGeneration }
  const closing = post('editor.close', args)
  const inspect = await message(socket)
  expect(inspect.type).toBe('editor-prepare-close')
  send('editor-command-result', { requestId: inspect.requestId, result: state, ok: true })
  const commit = await message(socket)
  expect(commit.type).toBe('editor-commit-close')
  const disconnected = once(socket, 'close')
  send('editor-command-result', { requestId: commit.requestId, result: { closed: true }, ok: true })
  expect((await closing).data).toEqual({ ...target, closed: true })
  expect((await post('project.openExternal', { path })).ok).toBe(true)
  expect((await post('editor.close', args)).data).toEqual({ ...target, closed: true })
  await disconnected
})

test.each(['dirty', 'unsafe', 'pendingEdits', 'busy'])('close refuses %s until explicitly discarded', async flag => {
  const { target, socket, send, instance } = await connect()
  const closing = service.close(target, signal)
  const request = await message(socket)
  expect(request.type).toBe('editor-prepare-close')
  const cancel = message(socket)
  send('editor-command-result', { requestId: request.requestId, result: { ...state, [flag]: true }, ok: true })
  const cancelled = await cancel
  expect(cancelled.type).toBe('editor-cancel-close')
  send('editor-command-result', { requestId: cancelled.requestId, result: { ...state, [flag]: true }, ok: true })
  await expect(closing).rejects.toMatchObject({ code: 'UNSAVED_CHANGES' })
  expect(instance.info().connected).toBe(true)
  const forced = service.close({ ...target, force: true }, signal)
  const commit = await message(socket)
  expect(commit.type).toBe('editor-commit-close')
  send('editor-command-result', { requestId: commit.requestId, ok: true, result: { closed: true } })
  await expect(forced).resolves.toEqual({ ...target, closed: true })
})

test('control timeout, abort, takeover and disconnect settle pending commands without falling back to cached state', async () => {
  const { target, socket, instance, send } = await connect()
  send('editor-state', { state })
  await expect(instance.requestCommand('editor-inspect', {}, signal, 20)).rejects.toMatchObject({ code: 'EDITOR_COMMAND_TIMEOUT' })
  const controller = new AbortController()
  const aborted = service.inspect(target, controller.signal)
  await message(socket)
  controller.abort()
  await expect(aborted).rejects.toMatchObject({ code: 'EDITOR_COMMAND_CANCELLED' })
  const inspecting = service.inspect(target, signal)
  await message(socket)
  const failure = expect(inspecting).rejects.toMatchObject({ code: 'HANDOFF_BUSY' })
  const transfer = service.handoff(target, 'standalone', signal)
  const prepare = await message(socket)
  await failure
  await expect(service.close({ ...target, force: true }, signal)).rejects.toMatchObject({ code: 'HANDOFF_BUSY' })
  send('handoff-ready', { requestId: prepare.requestId })
  await transfer
  const cancel = message(socket)
  instance.cancel('HANDOFF_CANCELLED')
  await cancel
  const waiting = service.inspect(target, signal)
  await message(socket)
  socket.terminate()
  await expect(waiting).rejects.toMatchObject({ code: 'EDITOR_DISCONNECTED' })
  await expect(service.inspect(target, signal)).rejects.toMatchObject({ code: 'EDITOR_DISCONNECTED' })
  expect(instance.commands.size).toBe(0)
  const refreshed = await connect(await service.open(target))
  await expect(service.close({ ...target, expectedGeneration: refreshed.owner.ownerGeneration - 1, force: true }, signal)).rejects.toMatchObject({ code: 'INSTANCE_STALE' })
  expect(refreshed.instance.info().connected).toBe(true)
})

test('roots list does not create the library; browse projects tolerates damaged entries and hides metadata', async context => {
  const post = await hostApi(context)
  const path = join(root, '.analog-canvas')
  expect((await post('roots.list')).data.defaultLibrary).toEqual({ path, exists: false })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await mkdir(path)
  for (const name of ['.history', '.recycle', '.creations', '.creation.json', '.project-meta.json', '.pending-create', 'valid', 'broken', 'linked']) await mkdir(join(path, name))
  await writeFile(join(path, 'valid/project.icproj.json'), bytes('放大器'))
  await writeFile(join(path, 'broken/project.icproj.json'), '{')
  await symlink(join(path, 'valid/project.icproj.json'), join(path, 'linked/project.icproj.json'))
  expect((await post('roots.list')).data.defaultLibrary).toEqual({ path, exists: true })
  expect((await post('roots.browse', { path: root })).data).toMatchObject({ canFavorite: false, entries: [{ name: '.analog-canvas' }] })
  const listing = (await post('roots.browse', { path })).data
  expect(listing.canFavorite).toBe(false)
  expect(listing.entries.map(item => item.name).sort()).toEqual(['broken', 'linked', 'valid'])
  expect(listing.entries.filter(item => item.projectPath)).toMatchObject([{ name: 'valid', projectPath: join(path, 'valid/project.icproj.json'), projectName: '放大器' }])
})

test('favorites are workspace scoped, removable when missing, and never delete files or release locks', async context => {
  const post = await hostApi(context)
  const path = join(root, 'custom')
  const project = join(path, 'project.icproj.json')
  await mkdir(path)
  await writeFile(project, bytes('Favorite'))
  expect((await post('roots.browse', { path })).data).toMatchObject({ canFavorite: true, favorited: false })
  expect((await post('roots.favorite', { path })).data.roots).toContainEqual({ path, kind: 'custom' })
  expect((await post('roots.browse', { path })).data.favorited).toBe(true)
  host.workingDirectory.get = () => other
  expect((await post('roots.browse', { path })).data.favorited).toBe(false)
  host.workingDirectory.get = () => root
  expect((await post('project.openExternal', { path: project })).ok).toBe(true)
  expect((await post('roots.unfavorite', { path })).data.roots).not.toContainEqual({ path, kind: 'custom' })
  expect((await post('project.openExternal', { path: project })).error.code).toBe('FILE_CONFLICT')
  expect(await readFile(project)).toEqual(bytes('Favorite'))
  const retired = join(root, 'retired')
  await mkdir(retired)
  await post('roots.favorite', { path: retired })
  await rm(retired, { recursive: true })
  expect((await post('roots.unfavorite', { path: retired })).ok).toBe(true)
  await mkdir(retired)
  expect((await post('roots.browse', { path: retired })).data.favorited).toBe(false)
  for (const method of ['favorite', 'unfavorite']) {
    expect((await post(`standalone/roots.${method}`, { sessionId: STANDALONE_SESSION_ID, path })).status).toBe(403)
  }
})

test('four writers per workspace, acknowledged baselines, queued history cleanup and external conflicts', async () => {
  const store = new ProjectStore(runtime, { stateDirectory, baseDirectory })
  const saved = await Promise.all([root, other].flatMap(directory => Array.from({ length: 4 }, async (_, index) => {
    const id = randomUUID()
    store.attach(id, directory)
    const result = await store.request(id, 'save', { creationKey: randomUUID(), text: bytes(`Project ${index}`).toString() })
    expect(result.file.path.startsWith(join(directory, '.analog-canvas') + '/')).toBe(true)
    return { id, ...result }
  })))
  expect(new Set(saved.map(item => item.file.path)).size).toBe(8)
  expect(await readdir(stateDirectory)).toHaveLength(2)
  const { id, file } = saved[0]
  const first = await readFile(file.path)
  const alias = join(other, 'alias.icproj.json')
  await symlink(file.path, alias)
  await expect(store.queueExternal(saved[4].id, alias)).rejects.toMatchObject({ code: 'FILE_CONFLICT' })
  await expect(store.request(saved[1].id, 'save', { binding: file, text: bytes('wrong').toString() })).rejects.toMatchObject({ code: 'FILE_CONFLICT' })
  const [one, two] = await Promise.allSettled(['Before', 'After'].map(name => store.request(id, 'save', { binding: file, text: bytes(name).toString() })))
  expect(one.status).toBe('fulfilled')
  expect(two.reason.code).toBe('FILE_CONFLICT')
  const history = await store.request(id, 'history', { id: file.id })
  expect(history.versions[0].text).toBe(first.toString())
  expect(await readdir(join(dirname(file.path), '.history'))).toContain('manifest.json')
  const external = bytes('External')
  await writeFile(file.path, external)
  await expect(store.request(id, 'save', { binding: one.value.file, text: bytes('Overwrite').toString() })).rejects.toBeInstanceOf(runtime.FileConflict)
  expect(await readFile(file.path)).toEqual(external)
  await store.request(id, 'release', { id: file.id })
  await store.queueExternal(saved[4].id, alias)
  const launch = await store.request(saved[4].id, 'next-launch', {})
  const opened = await store.request(saved[4].id, 'open', {}, launch.id)
  expect(opened.file.path).toBe(file.path)
  expect(opened.text).toBe(external.toString())
  await store.request(saved[4].id, 'save', { binding: opened.file, text: bytes('Cross-workspace save').toString() })
  const versions = await runtime.projectHistory(join(dirname(file.path), '.history'), file.path).list()
  expect(versions[0].text).toEqual(external.toString())
})

test('library queue recovers interrupted creation, refuses a stale restore and restores an acknowledged version', async () => {
  const store = new ProjectStore(runtime, { stateDirectory, baseDirectory })
  const state = join(stateDirectory, createHash('sha256').update(root).digest('hex'))
  const library = runtime.createProjectLibrary({ stateDirectory: state, defaultRoot: join(root, '.analog-canvas') })
  const path = await library.allocate()
  const history = runtime.projectHistory(await library.historyDirectory(path), path)
  const baseline = bytes('Recovered')
  await history.prepare(null, baseline)
  store.attach('first', root)
  store.attach('second', root)
  const [listing] = await Promise.all(['first', 'second'].map(id => store.request(id, 'library', {})))
  expect(await readFile(path)).toEqual(baseline)
  const id = listing.projects[0].id
  const opened = await store.request('first', 'open', {}, id)
  await store.request('first', 'save', { binding: opened.file, text: bytes('Updated').toString() })
  const view = await store.request('second', 'history', { id })
  const action = { id, action: 'restore-version', version: view.versions[0].id, expectedText: view.currentText }
  await expect(store.request('second', 'library-action', action)).rejects.toMatchObject({ code: 'FILE_CONFLICT' })
  await store.request('first', 'release', { id: opened.file.id })
  await expect(store.request('second', 'library-action', { ...action, expectedText: '' })).rejects.toMatchObject({ code: 'FILE_CONFLICT' })
  await store.request('second', 'library-action', action)
  expect(await readFile(path)).toEqual(baseline)
})

test('production project roots allow the project tree but not other home or admin directories', async () => {
  const homeRoot = join(sandbox, 'home')
  const nasHomeRoot = join(sandbox, 'nashome')
  const project = join(homeRoot, 'project/sensor/AMP/user/ns503')
  const admin = join(homeRoot, '.cshrc')
  const colleague = join(homeRoot, 'ns504')
  for (const path of [project, admin, colleague, nasHomeRoot]) await mkdir(path, { recursive: true })
  await symlink(colleague, join(nasHomeRoot, 'ns504'))
  await symlink(colleague, join(project, 'escape'))
  const store = new ProjectStore(runtime, { stateDirectory, homeRoot, nasHomeRoot })
  expect(await store.workspace(project)).toBe(project)
  expect(await store.browse(project, project)).toMatchObject({ path: project })
  for (const path of [homeRoot, nasHomeRoot, colleague, join(nasHomeRoot, 'ns504'), join(homeRoot, 'project-old'),
    admin, join(admin, 'nsname.list'), join(homeRoot, '.modules'), join(project, 'escape')]) {
    await expect(store.browse(project, path)).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' })
  }
  await expect(service.browse({ sessionId, path: '/nashome/another-user' })).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' })
})

test('symlinked HOME permits personal projects and canonical library storage, never browsing private state', async () => {
  const homeRoot = join(sandbox, 'home')
  const nasHomeRoot = join(sandbox, 'nashome')
  const home = join(homeRoot, 'ns503')
  const alias = join(nasHomeRoot, 'ns503')
  await mkdir(home, { recursive: true })
  await mkdir(nasHomeRoot)
  await symlink(home, alias)
  vi.stubEnv('HOME', alias)
  vi.stubEnv('DSH_HOME', join(alias, '.dsh'))
  const store = new ProjectStore(runtime, { homeRoot, nasHomeRoot })
  expect(await store.workspace(alias)).toBe(home)
  expect(await store.workspace(home)).toBe(home)
  const { roots } = await store.roots(home, [])
  const personal = roots.find(item => item.kind === 'home')
  expect(personal.path).toBe(join(alias, 'AnalogCanvas'))
  expect((await store.browse(home, personal.path, true)).path).toBe(join(home, 'AnalogCanvas'))
  const state = join(home, '.dsh/novosense-analog-canvas')
  const [workspace] = await readdir(state)
  expect(await readdir(join(state, workspace))).toContain('roots.json')
  await symlink(state, join(home, 'private-link'))
  for (const path of [state, join(state, workspace), join(alias, '.dsh/novosense-analog-canvas'), join(home, 'private-link')]) {
    await expect(store.browse(home, path)).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' })
  }
})

test('human external file grants reject system paths, other homes, symlink escapes, size and missing write access', async () => {
  const external = join(other, 'ok.icproj.json')
  const baseFile = join(baseDirectory, 'installed.icproj.json')
  const alias = join(root, 'escape.icproj.json')
  await writeFile(external, bytes('User'))
  await writeFile(baseFile, bytes('Installed'))
  await symlink(baseFile, alias)
  for (const path of [baseFile, alias, '/etc/example.icproj.json', '/sys/x.icproj.json', '/proc/x.icproj.json', '/root/x.icproj.json', '/home/colleague1/x.icproj.json']) {
    await expect(service.openExternal({ sessionId, path })).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' })
  }
  await expect(service.openExternal({ sessionId, path: join(other, 'ignored.json') })).rejects.toMatchObject({ code: 'INVALID_FILE' })
  await chmod(other, 0o555)
  try {
    await expect(service.openExternal({ sessionId, path: external })).rejects.toMatchObject({ code: 'READ_ONLY', message: '当前目录无写入权限，请先将文件复制到当前工作区后再编辑' })
  } finally { await chmod(other, 0o700) }
  await truncate(external, projectLimit + 1)
  await expect(service.openExternal({ sessionId, path: external })).rejects.toMatchObject({ code: 'TOO_LARGE' })
  await writeFile(external, bytes('Allowed'))
  const page = await connect(await service.openExternal({ sessionId, path: external }))
  const request = async (route, body = {}, headers) => (await page.post('/desktop/project/' + route, body, headers)).json()
  const { id } = await request('next-launch')
  const opened = await request('open', {}, { 'x-recent-project': id })
  expect(opened.file.path).toBe(external)
  const result = await request('save', { binding: opened.file, text: bytes('Update').toString() })
  expect(result.status).toBe('saved')
  expect(runtime.parseProject((await readFile(external)).toString()).name).toBe('Update')
  expect(await readdir(join(stateDirectory, (await readdir(stateDirectory))[0]))).toContain('external-history.json')
})

async function pair(project, route = 'socket') {
  const page = await connect()
  const pending = message(page.socket)
  expect(await call('open')).toMatchObject({ ok: false, code: 'PAIRING_REQUIRED' })
  const request = await pending
  expect(request.type).toBe('pairing-pending')
  const session = await agent(page, project)
  const resolver = new runtime.InMemorySymbolResolver(runtime.builtInSymbols)
  const circuit = runtime.agentAdapter.createAgentCircuitService({
    agentId: 'canvas-test', resolver,
    permissions: { snapshot: true, render: true, sourceSpans: false, edit: { geometry: true, connectivity: true, presentation: true } },
    store: {
      getDocument: id => project.documents.find(doc => doc.id === id) ?? project.documents[0], getProject: () => project,
      commitDocument: next => { project.documents = project.documents.map(doc => doc.id === next.id ? next : doc) },
    },
  })
  const calls = []
  page.send('pairing-claim', { requestId: request.requestId, claimCode: session.claimCode, workspaceId, projectId: project.id })
  await delay(15)
  expect(page.instance.info().pairing).toBe('pending')
  const editor = editorSocket(page, session, route)
  editor.on('message', raw => {
    const frame = JSON.parse(raw)
    if (!frame.kind.endsWith('-request')) return
    calls.push({ kind: frame.kind, operation: frame.payload.operation, workspaceId: frame.workspaceId })
    const { apiVersion, requestId, operation, artifact, documentId, format } = frame.payload
    let payload = { apiVersion, requestId, operation, ok: true }
    if (operation === 'workspace') {
      payload.result = { action: 'list', activeWorkspaceId: workspaceId, projects: [{
        workspaceId, projectId: project.id, name: project.name, cloudProjectId: null, dirty: false, structureRevision: project.structureRevision,
        cells: project.documents.map(doc => ({ documentId: doc.id, name: doc.name, revision: doc.revision })),
      }] }
    } else if (operation === 'download') {
      const exported = runtime.exportEdaSourceFile(project, documentId, artifact)
      const content = Buffer.from(exported.file.text)
      payload.artifact = { name: exported.file.name, mediaType: exported.file.mediaType, encoding: 'base64', data: content.toString('base64'),
        byteLength: content.length, sha256: createHash('sha256').update(content).digest('hex') }
    } else if (operation === 'read-netlist') {
      payload.structureRevision = project.structureRevision
      payload.cells = []
      payload.netlist = { format, text: 'transport-' + format, diagnostics: [], status: 'ready' }
    } else payload = circuit.handle(frame.payload)
    editor.send(JSON.stringify({
      protocolVersion: runtime.agentAdapter.AGENT_SESSION_PROTOCOL_VERSION, sessionId: session.sessionId, messageId: randomUUID(),
      requestId: frame.requestId, sentAt: new Date().toISOString(), kind: frame.kind.replace('-request', '-response'), payload,
    }))
  })
  await once(editor, 'open')
  await vi.waitFor(() => expect(page.instance.info().pairing).toBe('paired'), { timeout: 3000 })
  return { ...page, editor, session, calls }
}

const edit = {
  kind: 'add_instance', instance: { id: 'R1', reference: 'R1', symbolId: 'resistor',
    placement: { position: { x: 200, y: 120 }, rotation: 0, mirror: 'none' } },
}
const transaction = { operation: 'advanced_transact', input: { edits: [edit] } }

test('a slow live count does not stall status or invalidate the paired editor', async () => {
  const page = await pair(runtime.model.createEmptyProject('p1', 'Slow editor'))
  const original = page.listener.relay.fetch
  const waiting = Promise.withResolvers()
  page.listener.relay.fetch = (url, init) => url.endsWith('/circuit') ? waiting.promise : original(url, init)
  try {
    const status = await call('status')
    expect(status.data.editors[0]).toMatchObject({ pairing: 'paired', projectTitle: 'Slow editor', partCount: null })
  } finally {
    page.listener.relay.fetch = original
    waiting.resolve(Response.json({ ok: false }))
  }
  expect((await call('status')).data.editors[0].partCount).toBe(0)
}, 3500)

test('even force-close refuses an active Agent write transaction', async () => {
  const page = await pair(runtime.model.createEmptyProject('p1', 'Editing'))
  await page.instance.execute(signal, true, async () => {
    await expect(service.close({ ...page.target, force: true }, signal)).rejects.toMatchObject({ code: 'EDITOR_BUSY' })
  })
  expect(page.instance.info().connected).toBe(true)
})

test('read-only bindings block all circuit write spellings before relay dispatch', async () => {
  const project = runtime.model.createEmptyProject('p1', 'Read only')
  const { instance, listener, session, origin } = await pair(project)
  const relay = vi.spyOn(listener.relay, 'fetch')
  for (const operation of ['transact', 'apply-actions', 'apply_actions']) {
    await expect(instance.execute(signal, false, async ({ client }) => client.http.fetchImpl(
      `${origin}/api/agent/sessions/${session.sessionId}/circuit`, { method: 'POST', body: JSON.stringify({ operation }) },
    ))).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 })
  }
  expect(relay.mock.calls.some(([url]) => url.endsWith('/circuit'))).toBe(false)
  expect(project.documents[0].revision).toBe(0)
})

test('real claim waits for editor, binds workspace, refreshes twice and applies exactly one edit-engine transaction', async () => {
  expect(await call('edit', transaction)).toMatchObject({ code: 'PAIRING_REQUIRED' })
  const project = runtime.model.createEmptyProject('p1', 'Real editor')
  const page = await pair(project)
  const status = await call('status')
  expect(status.data.instances[0]).toMatchObject({ pairing: 'paired', workspaceId, projectId: 'p1' })
  expect(status.data.editors[0]).toMatchObject({ fileName: null, projectTitle: 'Real editor', surface: 'sidebar', partCount: 0 })
  expect(page.calls[0].operation).toBe('workspace')
  const read = () => call('read', { operation: 'get_context', input: { refresh: false } })
  expect(await read()).toMatchObject({ ok: true, data: { revision: 0 } })
  const count = page.calls.length
  expect(await read()).toMatchObject({ ok: true, data: { revision: 0 } })
  expect(page.calls.length).toBeGreaterThan(count)
  const direct = runtime.executeTransaction(project.documents[0], {
    transactionId: 'direct', documentId: project.documents[0].id, expectedRevision: 0,
    actor: { kind: 'human', id: 'test' }, edits: [edit],
  }, { symbolResolver: new runtime.InMemorySymbolResolver(runtime.builtInSymbols) })
  expect(direct.ok).toBe(true)
  expect(await call('edit', transaction)).toMatchObject({ ok: true, data: { applied: true } })
  expect(project.documents[0].instances).toEqual(direct.document.instances)
  expect((await call('status')).data.editors[0].partCount).toBe(1)
  expect(await read()).toMatchObject({ data: { revision: 1, instanceCount: 1 } })
  expect(page.calls.slice(1).every(entry => entry.workspaceId === workspaceId)).toBe(true)
  expect(page.calls.filter(entry => entry.operation === 'transact')).toHaveLength(1)
  expect(await call('read', { operation: 'inspect', input: { target: { kind: 'document' } } })).toMatchObject({ ok: true })
  expect(await call('read', { operation: 'verify' })).toMatchObject({ ok: true })
  expect(await call('read', { operation: 'netlist_code', input: { action: 'replace' } })).toMatchObject({ ok: false })
  await expect(tools.get('canvas_edit').execute(transaction, { ...exec, signal: AbortSignal.abort() })).rejects.toThrow()
  page.editor.close()
  await once(page.editor, 'close')
  await vi.waitFor(async () => expect((await call('read', { operation: 'verify' })).code).toBe('TAB_NOT_ACTIVE'))
})

test.each(['credential', 'network', 'rate-limit', 'offline'])('rejected transaction is never repeated and no connector resume is sent: %s', async reason => {
  const project = runtime.model.createEmptyProject('p1', 'No replay')
  const { listener } = await pair(project)
  const original = listener.relay.fetch
  let writes = 0
  let resumes = 0
  listener.relay.fetch = (url, init) => {
    if (url.endsWith('/resume')) resumes++
    if (url.endsWith('/circuit') && JSON.parse(init.body).operation === 'transact') {
      writes++
      if (reason === 'network') return Promise.reject(new TypeError('Interrupted'))
      if (reason === 'rate-limit') return Promise.resolve(Response.json({ ok: false, error: { code: 'RATE_LIMITED', message: 'busy' } }, { status: 429 }))
      if (reason === 'offline') return Promise.resolve(Response.json({ ok: false, error: { code: 'EDITOR_OFFLINE', message: 'offline' } }, { status: 503 }))
      init = { ...init, headers: { ...init.headers, authorization: 'Bearer invalid' } }
    }
    return original(url, init)
  }
  const result = await call('edit', transaction)
  expect(result.ok).toBe(false)
  if (reason === 'credential') {
    expect(result.code).toBe('PAIRING_REQUIRED')
    expect((await call('status')).data.instances[0].pairing).toBe('unpaired')
  }
  if (reason === 'offline') expect(result.code).toBe('TAB_NOT_ACTIVE')
  expect({ writes, resumes, revision: project.documents[0].revision }).toEqual({ writes: 1, resumes: 0, revision: 0 })
})

test('project identity change aborts before dispatch and human rejection clears pairing', async () => {
  const page = await pair(runtime.model.createEmptyProject('p1', 'Guard changes'))
  const original = page.listener.relay.fetch
  page.listener.relay.fetch = async (url, init) => {
    const reply = await original(url, init)
    return url.endsWith('/status') ? Response.json({ ...await reply.json(), projectId: 'switched' }) : reply
  }
  expect(await call('edit', transaction)).toMatchObject({ code: 'PROJECT_BINDING_MISMATCH' })
  expect(page.calls.map(item => item.operation)).toEqual(['workspace'])
  const pending = message(page.socket)
  await call('open')
  page.send('pairing-denied', { requestId: (await pending).requestId })
  await vi.waitFor(() => expect(page.instance.info().pairing).toBe('denied'))
  expect(await call('edit', transaction)).toMatchObject({ code: 'PAIRING_REQUIRED' })
})

test('File Resource exports actual v2/v3 bytes, rejects workspace escapes, and restricts netlist to reads', async () => {
  const project = runtime.parseProject(await readFile(resolve(import.meta.dirname, '../../../upstream/analog-canvas/fixtures/eda-source/eda-source-v2-golden.icproj.json'), 'utf8'))
  const { calls } = await pair(project, 'editor')
  const documentId = 'document-ota-5t'
  const external = join(other, 'escaped')
  await symlink(other, join(root, 'escape'))
  await symlink(external, join(root, 'link'))
  for (const outputPath of ['../two/escaped', 'escape/escaped', 'link', external, '.analog-canvas/project.icproj.json']) {
    expect(await call('export', { outputPath, documentId })).toMatchObject({ ok: false, code: 'OUTPUT_PATH_INVALID' })
  }
  for (const format of ['eda-source', 'eda-source-v3']) {
    const outputPath = `${format}.json`
    const result = await call('export', { outputPath, documentId, ...(format.endsWith('v3') ? { format } : {}) })
    expect(result).toMatchObject({ ok: true, data: { path: join(root, outputPath), format } })
    const text = await readFile(join(root, outputPath), 'utf8')
    expect(text).toBe(runtime.exportEdaSourceFile(project, documentId, format).file.text)
    expect(JSON.parse(text).schema).toBe(`analog-canvas-eda-source-${format.endsWith('v3') ? 'v3' : 'v2'}`)
  }
  for (const format of ['spice', 'spectre']) {
    expect(await call('export', { outputPath: format, documentId, format })).toMatchObject({ ok: true })
    expect(await readFile(join(root, format), 'utf8')).toBe('transport-' + format)
  }
  expect(calls.map(item => item.operation)).toEqual(['workspace', 'download', 'download', 'read-netlist', 'read-netlist'])
})

test('contracts expose local reads, actions and edit kinds without disabled operations', async () => {
  for (const tool of ['get_context', 'inspect', 'verify', 'netlist_code', 'apply_actions', 'advanced_transact']) {
    const result = await call('describe', { tool })
    expect(result).toMatchObject({ ok: true })
    expect(JSON.stringify(result)).not.toMatch(/gallery|simulation|cloud|connectors|open_canvas|taskRef|"replace"/)
  }
  expect(await call('describe', { editKind: 'add_instance' })).toMatchObject({ ok: true })
  for (const tool of ['connect', 'simulation', 'gallery', 'cloud', 'auth']) {
    await expect(call('describe', { tool })).rejects.toThrow()
  }
}, 10_000)

test('project.export writes atomically into allowed directories, guards conflicts and rejects unsafe paths', async () => {
  const payload = Buffer.from('<svg>demo</svg>', 'utf8').toString('base64')
  const first = await service.exportFile({ sessionId, directory: root, fileName: 'bandgap.svg', bytesBase64: payload })
  expect(first).toEqual({ path: join(root, 'bandgap.svg'), bytes: 15 })
  expect(await readFile(join(root, 'bandgap.svg'), 'utf8')).toBe('<svg>demo</svg>')

  await expect(service.exportFile({ sessionId, directory: root, fileName: 'bandgap.svg', bytesBase64: payload }))
    .rejects.toMatchObject({ code: 'FILE_EXISTS', status: 409 })

  const nextPayload = Buffer.from('<svg>updated</svg>', 'utf8').toString('base64')
  const overwritten = await service.exportFile({ sessionId, directory: root, fileName: 'bandgap.svg', bytesBase64: nextPayload, overwrite: true })
  expect(overwritten).toEqual({ path: join(root, 'bandgap.svg'), bytes: 18 })
  expect(await readFile(join(root, 'bandgap.svg'), 'utf8')).toBe('<svg>updated</svg>')

  await expect(service.exportFile({ sessionId, directory: root, fileName: '../escape.svg', bytesBase64: payload }))
    .rejects.toMatchObject({ code: 'INVALID_FILE', status: 400 })

  await symlink(join(other, 'secret.svg'), join(root, 'linked.svg'))
  await expect(service.exportFile({ sessionId, directory: root, fileName: 'linked.svg', bytesBase64: payload, overwrite: true }))
    .rejects.toMatchObject({ code: 'PATH_FORBIDDEN', status: 403 })
})

test('roots.browse extensions and project.readImport filter allowed files and reject escapes', async () => {
  await writeFile(join(root, 'inv.scs'), 'M0 out in 0 0 nch\n')
  await writeFile(join(root, 'notes.txt'), 'ignore me\n')
  const listing = await service.browse({ sessionId, path: root, extensions: ['.scs', '.spi'] })
  expect(listing.entries.some(e => e.name === 'inv.scs' && !e.directory)).toBe(true)
  expect(listing.entries.some(e => e.name === 'notes.txt')).toBe(false)

  const read = await service.readImport({ sessionId, paths: [join(root, 'inv.scs')] })
  expect(read.files).toHaveLength(1)
  expect(read.files[0].name).toBe('inv.scs')
  expect(Buffer.from(read.files[0].bytesBase64, 'base64').toString('utf8')).toContain('M0 out in')

  await expect(service.readImport({ sessionId, paths: [join(root, 'notes.txt')] }))
    .rejects.toMatchObject({ code: 'INVALID_FILE', status: 400 })
})
