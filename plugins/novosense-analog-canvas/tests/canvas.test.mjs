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
  options = { report, stateDirectory, env: { NOVOSENSE_BASE_DIR: baseDirectory, ...(process.env.NOVOSENSE_ANALOG_CANVAS_DIST ? { NOVOSENSE_ANALOG_CANVAS_DIST: process.env.NOVOSENSE_ANALOG_CANVAS_DIST } : {}) }, shutdownGraceMs: 800 }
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

test('native seven-tool declarations stay under the 4-char/token budget', () => {
  expect(process.version).toBe('v26.13.1')
  expect(tools.size).toBe(7)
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
  expect(registered.size).toBe(9)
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

// ---------------------------------------------------------------------------
// Subagent ownership, multi-canvas parallelism, FIFO queueing, optimistic
// baselines, decoupled write settlement, and export conflict tests
// ---------------------------------------------------------------------------

function createSubagentHarness(initialRoot) {
  const sessionsMap = new Map([[sessionId, { id: sessionId }]])
  const cwds = new Map([[sessionId, initialRoot]])
  const rootAgent = { id: 'agent-root', session: { id: sessionId, header: { origin: 'user' } } }
  const liveAgents = new Map([[rootAgent.id, rootAgent]])
  const owners = new Map([[rootAgent.id, rootAgent]])

  function registerSession(id, dir, { origin = 'user', managedBy = null, alive = true } = {}) {
    const sess = { id, header: { origin } }
    sessionsMap.set(id, sess)
    cwds.set(id, dir)
    const ag = { id: `agent-${id}`, session: sess }
    if (alive) liveAgents.set(ag.id, ag)
    if (managedBy) owners.set(ag.id, managedBy)
    return ag
  }

  host.sessions = { get: id => sessionsMap.get(id) }
  host.workingDirectory = { get: sess => cwds.get(sess.id) }
  host.subagents = {
    rootOf(caller) {
      if (!caller || liveAgents.get(caller.id) !== caller) throw new Error('UNAUTHORIZED')
      const owner = owners.get(caller.id)
      if (owner) {
        if (liveAgents.get(owner.id) !== owner) throw new Error('UNAUTHORIZED')
        return owner
      }
      if (caller.session.header?.origin === 'subagent') throw new Error('UNAUTHORIZED')
      return caller
    },
  }
  const execFor = (ag, customSignal = signal) => ({ signal: customSignal, agent: ag })
  const callAs = (ag, name, args = {}, customSignal = signal) => tools.get('canvas_' + name).execute(args, execFor(ag, customSignal))
  return { rootAgent, sessionsMap, cwds, liveAgents, owners, registerSession, execFor, callAs }
}

async function pairInstance(project, { route = 'socket', opened, hostCallbacks } = {}) {
  const page = await connect(opened)
  const pending = message(page.socket)
  if (!opened) {
    expect(await call('open', { editorInstanceId: page.target.editorInstanceId })).toMatchObject({ ok: false, code: 'PAIRING_REQUIRED' })
  } else {
    page.instance.requestPairing()
  }
  const request = await pending
  expect(request.type).toBe('pairing-pending')
  const session = await agent(page, project)
  const resolver = new runtime.InMemorySymbolResolver(runtime.builtInSymbols)
  const circuit = runtime.agentAdapter.createAgentCircuitService({
    agentId: 'canvas-subagent-test',
    permissions: { snapshot: true, render: true, sourceSpans: false, semanticControl: false,
      edit: { geometry: true, connectivity: true, presentation: true } },
    ...(hostCallbacks
      ? { host: hostCallbacks(project, resolver) }
      : {
          resolver,
          store: {
            getDocument: id => project.documents.find(doc => doc.id === id) ?? project.documents[0],
            getProject: () => project,
            commitDocument: next => { project.documents = project.documents.map(doc => doc.id === next.id ? next : doc) },
            commitProject: next => {
              project.structureRevision = next.structureRevision
              project.documents = next.documents
              project.topDocumentId = next.topDocumentId
            },
          },
        }),
  })
  const calls = []
  page.send('pairing-claim', { requestId: request.requestId, claimCode: session.claimCode, workspaceId, projectId: project.id })
  const editor = editorSocket(page, session, route)
  editor.on('message', raw => {
    const frame = JSON.parse(raw)
    if (!frame.kind.endsWith('-request')) return
    calls.push({ kind: frame.kind, operation: frame.payload.operation, payload: frame.payload })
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
      payload.netlist = { format: format ?? 'spice', text: 'transport-' + (format ?? 'spice'), diagnostics: [], status: 'ready' }
    } else {
      payload = circuit.handle(frame.payload)
    }
    editor.send(JSON.stringify({
      protocolVersion: runtime.agentAdapter.AGENT_SESSION_PROTOCOL_VERSION,
      sessionId: session.sessionId, messageId: randomUUID(), requestId: frame.requestId,
      sentAt: new Date().toISOString(), kind: frame.kind.replace('-request', '-response'), payload,
    }))
  })
  await once(editor, 'open')
  await vi.waitFor(() => expect(page.instance.info().pairing).toBe('paired'))
  return { ...page, session, editor, calls, project, resolver }
}

const makeEdit = (id, x = 200, y = 120) => ({
  kind: 'add_instance', instance: { id, reference: id, symbolId: 'resistor',
    placement: { position: { x, y }, rotation: 0, mirror: 'none' } },
})

test('subagent ownership uses subagents.rootOf(), supports cold-restored descendants, and rejects sidechat/forks/forged/dead/standalone', async () => {
  const h = createSubagentHarness(root)
  const subDir = join(root, 'sub-work')
  await mkdir(subDir)
  const child = h.registerSession('sub-1', subDir, { origin: 'subagent', managedBy: h.rootAgent })
  const grandchild = h.registerSession('sub-grand', root, { origin: 'subagent', managedBy: h.rootAgent })
  const sidechat = h.registerSession('sidechat-1', root, { origin: 'subagent', managedBy: null })
  const fork = h.registerSession('fork-1', root, { origin: 'user', managedBy: null })
  const forged = { id: 'agent-forged', session: { id: 'sub-1', header: { origin: 'subagent' } } }
  const standalone = { id: 'agent-standalone', session: { id: STANDALONE_SESSION_ID, header: { origin: 'user' } } }

  const project = runtime.model.createEmptyProject('p-own', 'Owner Canvas')
  const opened = await service.open({ sessionId })
  const page = await pairInstance(project, { opened })
  const id = page.target.editorInstanceId

  expect(await h.callAs(child, 'status')).toMatchObject({ ok: true, data: { instances: [{ editorInstanceId: id, pairing: 'paired' }] } })
  expect(await h.callAs(child, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true, data: { revision: 0 } })
  expect(await h.callAs(grandchild, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true, data: { revision: 0 } })

  expect(await h.callAs(sidechat, 'status')).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  expect(await h.callAs(sidechat, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  expect(await h.callAs(forged, 'status')).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  expect(await h.callAs(standalone, 'status')).toMatchObject({ ok: false, code: 'SESSION_REQUIRED' })

  expect(await h.callAs(fork, 'status')).toMatchObject({ ok: true, data: { instances: [] } })
  expect(await h.callAs(fork, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: false, code: 'INSTANCE_NOT_FOUND' })

  h.liveAgents.delete(h.rootAgent.id)
  expect(await h.callAs(child, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: false, code: 'FORBIDDEN' })

  h.liveAgents.set(h.rootAgent.id, h.rootAgent)
  host.subagents = undefined
  expect(await h.callAs(child, 'status')).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  expect(await h.callAs(h.rootAgent, 'status')).toMatchObject({ ok: true })
})

test('delegated canvas_open is strictly read-only, never emits focus/open or requests pairing, and forbids createNew', async () => {
  const h = createSubagentHarness(root)
  const child = h.registerSession('sub-open', root, { origin: 'subagent', managedBy: h.rootAgent })
  const events = []
  const unsub = service.subscribe(event => events.push(event))
  try {
    expect(await h.callAs(child, 'open')).toMatchObject({ ok: false, code: 'PAIRING_REQUIRED' })
    expect(await h.callAs(child, 'open', { createNew: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(events).toEqual([])

    const opened = await service.open({ sessionId })
    const page = await connect(opened)
    const id = page.target.editorInstanceId
    const sockMessages = []
    page.socket.on('message', raw => sockMessages.push(JSON.parse(raw)))
    expect(await h.callAs(child, 'open', { editorInstanceId: id })).toMatchObject({ ok: false, code: 'PAIRING_REQUIRED' })
    await delay(20)
    expect(events).toEqual([])
    expect(sockMessages.some(m => m.type === 'pairing-pending')).toBe(false)

    const pending = message(page.socket)
    page.instance.requestPairing()
    const req = await pending
    const project = runtime.model.createEmptyProject('p-del', 'Delegated')
    const session = await agent(page, project)
    page.send('pairing-claim', { requestId: req.requestId, claimCode: session.claimCode, workspaceId, projectId: project.id })
    const editor = editorSocket(page, session)
    editor.on('message', raw => {
      const frame = JSON.parse(raw)
      if (!frame.kind.endsWith('-request')) return
      const { apiVersion, requestId, operation } = frame.payload
      let payload = { apiVersion, requestId, operation, ok: true }
      if (operation === 'workspace') {
        payload.result = { action: 'list', activeWorkspaceId: workspaceId, projects: [{
          workspaceId, projectId: project.id, name: project.name, cloudProjectId: null, dirty: false, structureRevision: 0,
          cells: project.documents.map(doc => ({ documentId: doc.id, name: doc.name, revision: doc.revision })),
        }] }
      }
      editor.send(JSON.stringify({
        protocolVersion: runtime.agentAdapter.AGENT_SESSION_PROTOCOL_VERSION,
        sessionId: session.sessionId, messageId: randomUUID(), requestId: frame.requestId,
        sentAt: new Date().toISOString(), kind: frame.kind.replace('-request', '-response'), payload,
      }))
    })
    await once(editor, 'open')
    await vi.waitFor(() => expect(page.instance.info().pairing).toBe('paired'))
    events.length = 0
    sockMessages.length = 0

    expect(await h.callAs(child, 'open', { editorInstanceId: id })).toMatchObject({ ok: true, data: { editorInstanceId: id, pairing: 'paired' } })
    expect(events).toEqual([])
    expect(sockMessages).toEqual([])

    await service.open({ sessionId, newInstance: true })
    expect(await h.callAs(child, 'open')).toMatchObject({ ok: false, code: 'INSTANCE_REQUIRED' })
  } finally {
    unsub()
  }
})

test('subagent export resolves inside callerRoot, enforces workspace containment, rejects normalized protected paths, and locks concurrent writes', async () => {
  const h = createSubagentHarness(root)
  const subDir = join(root, 'sub-exp')
  const siblingPrefix = `${root}-sibling`
  await Promise.all([mkdir(subDir), mkdir(siblingPrefix)])
  const child = h.registerSession('sub-exp-1', subDir, { origin: 'subagent', managedBy: h.rootAgent })
  const child2 = h.registerSession('sub-exp-2', subDir, { origin: 'subagent', managedBy: h.rootAgent })
  const escapedSibling = h.registerSession('sub-esc', siblingPrefix, { origin: 'subagent', managedBy: h.rootAgent })

  const project = runtime.model.createEmptyProject('p-exp', 'Export Test')
  const opened = await service.open({ sessionId })
  const page = await pairInstance(project, { opened })
  const id = page.target.editorInstanceId
  const docId = project.documents[0].id

  expect(await h.callAs(escapedSibling, 'export', { editorInstanceId: id, format: 'spice', outputPath: 'a.sp', documentId: docId }))
    .toMatchObject({ ok: false, code: 'FORBIDDEN' })

  expect(await h.callAs(child, 'export', { editorInstanceId: id, format: 'spice', outputPath: 'net.sp', documentId: docId }))
    .toMatchObject({ ok: true, data: { path: join(subDir, 'net.sp') } })
  expect(await readFile(join(subDir, 'net.sp'), 'utf8')).toBe('transport-spice')

  expect(await h.callAs(child, 'export', { editorInstanceId: id, format: 'spectre', outputPath: 'net.sp', documentId: docId }))
    .toMatchObject({ ok: true, data: { path: join(subDir, 'net.sp') } })
  expect(await readFile(join(subDir, 'net.sp'), 'utf8')).toBe('transport-spectre')

  for (const badPath of ['../root.sp', 'foo.ICPROJ.JSON', './sub/../bar.icproj.json', '.analog-canvas/a.sp']) {
    expect(await h.callAs(child, 'export', { editorInstanceId: id, format: 'spice', outputPath: badPath, documentId: docId }))
      .toMatchObject({ ok: false, code: 'OUTPUT_PATH_INVALID' })
  }

  const gate = Promise.withResolvers()
  const originalFetch = page.listener.relay.fetch
  let blockedFirst = false
  page.listener.relay.fetch = async (url, init) => {
    if (!blockedFirst && url.endsWith('/projects') && init?.body?.includes('read-netlist')) {
      blockedFirst = true
      await gate.promise
    }
    return originalFetch(url, init)
  }
  try {
    const first = h.callAs(child, 'export', { editorInstanceId: id, format: 'spice', outputPath: 'shared.sp', documentId: docId })
    await vi.waitFor(() => expect(blockedFirst).toBe(true))
    const second = await h.callAs(child2, 'export', { editorInstanceId: id, format: 'spice', outputPath: './shared.sp', documentId: docId })
    expect(second).toMatchObject({ ok: false, code: 'EXPORT_CONFLICT' })
    gate.resolve()
    expect(await first).toMatchObject({ ok: true, data: { path: join(subDir, 'shared.sp') } })
  } finally {
    page.listener.relay.fetch = originalFetch
  }

  const holdGate = Promise.withResolvers()
  let held = false
  page.listener.relay.fetch = async (url, init) => {
    if (!held && url.endsWith('/circuit')) {
      held = true
      await holdGate.promise
    }
    return originalFetch(url, init)
  }
  try {
    const holder = h.callAs(h.rootAgent, 'read', { editorInstanceId: id, operation: 'get_context' })
    await vi.waitFor(() => expect(held).toBe(true))
    const queuedExport = h.callAs(child, 'export', { editorInstanceId: id, format: 'spice', outputPath: 'after-cwd.sp', documentId: docId })
    await delay(15)
    h.cwds.set('sub-exp-1', other)
    holdGate.resolve()
    await holder
    expect(await queuedExport).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  } finally {
    page.listener.relay.fetch = originalFetch
  }
})

test('two canvases execute in true parallel while same canvas serializes via FIFO without liveCount blocking', async () => {
  const h = createSubagentHarness(root)
  const subA = h.registerSession('sub-a', root, { origin: 'subagent', managedBy: h.rootAgent })
  const subB = h.registerSession('sub-b', root, { origin: 'subagent', managedBy: h.rootAgent })

  const projA = runtime.model.createEmptyProject('p-par-a', 'Canvas A')
  const projB = runtime.model.createEmptyProject('p-par-b', 'Canvas B')
  const pageA = await pairInstance(projA, { opened: await service.open({ sessionId, newInstance: true }) })
  const pageB = await pairInstance(projB, { opened: await service.open({ sessionId, newInstance: true }) })
  const idA = pageA.target.editorInstanceId
  const idB = pageB.target.editorInstanceId

  const gateA = Promise.withResolvers()
  const originalFetch = pageA.listener.relay.fetch
  let aBlocked = false
  pageA.listener.relay.fetch = async (url, init) => {
    if (!aBlocked && url.includes(pageA.session.sessionId) && url.endsWith('/circuit')) {
      aBlocked = true
      await gateA.promise
    }
    return originalFetch(url, init)
  }
  try {
    const readA1 = h.callAs(subA, 'read', { editorInstanceId: idA, operation: 'get_context' })
    await vi.waitFor(() => expect(aBlocked).toBe(true))

    expect(await h.callAs(subB, 'read', { editorInstanceId: idB, operation: 'get_context' })).toMatchObject({ ok: true, data: { projectId: 'p-par-b' } })

    const st = await h.callAs(h.rootAgent, 'status')
    expect(st.ok).toBe(true)
    const edA = st.data.editors.find(e => e.editorInstanceId === idA)
    const edB = st.data.editors.find(e => e.editorInstanceId === idB)
    expect(edA.partCount).toBeNull()
    expect(edB.partCount).toBe(0)

    const readA2 = h.callAs(subB, 'read', { editorInstanceId: idA, operation: 'get_context' })
    const ac = new AbortController()
    const readA3 = h.callAs(h.rootAgent, 'read', { editorInstanceId: idA, operation: 'get_context' }, ac.signal)
    await delay(10)
    ac.abort(new Error('caller cancelled'))
    await expect(readA3).rejects.toThrow('caller cancelled')

    gateA.resolve()
    expect(await readA1).toMatchObject({ ok: true, data: { projectId: 'p-par-a' } })
    expect(await readA2).toMatchObject({ ok: true, data: { projectId: 'p-par-a' } })
  } finally {
    pageA.listener.relay.fetch = originalFetch
  }
})

test('optimistic baselines block unread/stale/concurrent writes, enforce sticky root baseline after subagent, and protect multi-doc structureEdits', async () => {
  const h = createSubagentHarness(root)
  const sub1 = h.registerSession('sub-w1', root, { origin: 'subagent', managedBy: h.rootAgent })
  const sub2 = h.registerSession('sub-w2', root, { origin: 'subagent', managedBy: h.rootAgent })

  const project = runtime.model.createEmptyProject('p-opt', 'Optimistic')
  const docA = project.documents[0].id
  const docB = 'doc-sheet-b'
  const secondDoc = runtime.model.createEmptyDocument(docB, 'Sheet B')
  project.documents = [...project.documents, secondDoc]
  const page = await pairInstance(project, { opened: await service.open({ sessionId }) })
  const id = page.target.editorInstanceId

  expect(await h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('R1')] } }))
    .toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
  expect(await h.callAs(sub1, 'status')).toMatchObject({ ok: true })
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'inspect', input: { target: { kind: 'activity' } } }))
    .toMatchObject({ ok: true })
  expect(await h.callAs(sub1, 'export', { editorInstanceId: id, format: 'spice', outputPath: 's1.sp', documentId: docA }))
    .toMatchObject({ ok: true })
  expect(await h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('R1')] } }))
    .toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })

  expect(await h.callAs(h.rootAgent, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { dryRun: true, edits: [makeEdit('R0')] } }))
    .toMatchObject({ ok: true, data: { applied: false } })
  expect(page.instance.binding.baselines.has(sessionId)).toBe(false)
  expect(await h.callAs(h.rootAgent, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('R0', 100, 100)] } }))
    .toMatchObject({ ok: true, data: { applied: true, revision: 1 } })

  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
    .toMatchObject({ ok: true, data: { revision: 1 } })
  expect(await h.callAs(sub2, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
    .toMatchObject({ ok: true, data: { revision: 1 } })

  const [r1, r2] = await Promise.all([
    h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('R1', 200, 120)] } }),
    h.callAs(sub2, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('R2', 300, 120)] } }),
  ])
  expect([r1.ok, r2.ok].sort()).toEqual([false, true])
  const failedRace = r1.ok ? r2 : r1
  expect(failedRace.code).toBe('CANVAS_WRITE_CONFLICT')
  expect(project.documents[0].revision).toBe(2)

  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
    .toMatchObject({ ok: true, data: { revision: 2 } })
  const [s1a, s1b] = await Promise.all([
    h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('R3', 400, 120)] } }),
    h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('R4', 500, 120)] } }),
  ])
  expect(s1a).toMatchObject({ ok: true, data: { applied: true, revision: 3 } })
  expect(s1b).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })

  expect(await h.callAs(h.rootAgent, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('R5', 600, 120)] } }))
    .toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
  page.instance.binding.baselines.delete(sessionId)
  expect(await h.callAs(h.rootAgent, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('R5', 600, 120)] } }))
    .toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })

  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docB } }))
    .toMatchObject({ ok: true, data: { revision: 0 } })
  const humanOnB = runtime.executeTransaction(project.documents[1], {
    transactionId: 'human-docb', documentId: docB, expectedRevision: 0, actor: { kind: 'human', id: 'human' }, edits: [makeEdit('RB1', 120, 120)],
  }, { symbolResolver: page.resolver })
  expect(humanOnB.ok).toBe(true)
  project.documents = [project.documents[0], humanOnB.document]
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
    .toMatchObject({ ok: true, data: { revision: 3 } })
  expect(await h.callAs(sub1, 'edit', {
    editorInstanceId: id, operation: 'advanced_transact',
    input: { documentId: docA, structureEdits: [{ kind: 'transact_document', documentId: docB, edits: [makeEdit('RB2', 220, 120)] }] },
  })).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
  expect(await h.callAs(sub2, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
    .toMatchObject({ ok: true, data: { revision: 3 } })
  expect(await h.callAs(sub2, 'edit', {
    editorInstanceId: id, operation: 'advanced_transact',
    input: { documentId: docA, structureEdits: [{ kind: 'transact_document', documentId: docB, edits: [makeEdit('RB2', 220, 120)] }] },
  })).toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
})

test('human edit between preflight and editor execution returns CANVAS_WRITE_CONFLICT, and mid-read human edit does not advance baseline', async () => {
  const h = createSubagentHarness(root)
  const sub1 = h.registerSession('sub-human', root, { origin: 'subagent', managedBy: h.rootAgent })
  const project = runtime.model.createEmptyProject('p-hum', 'Human Race')
  const docId = project.documents[0].id
  const page = await pairInstance(project, { opened: await service.open({ sessionId }) })
  const id = page.target.editorInstanceId

  const originalFetch = page.listener.relay.fetch
  let injectedDuringRead = false
  page.listener.relay.fetch = async (url, init) => {
    const res = await originalFetch(url, init)
    if (!injectedDuringRead && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"projection":"state"')) {
      injectedDuringRead = true
      const human = runtime.executeTransaction(project.documents[0], {
        transactionId: 'human-mid-read', documentId: docId, expectedRevision: 0, actor: { kind: 'human', id: 'human' }, edits: [makeEdit('RH0', 100, 100)],
      }, { symbolResolver: page.resolver })
      expect(human.ok).toBe(true)
      project.documents = [human.document]
    }
    return res
  }
  try {
    expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true, data: { revision: 0 } })
    expect(injectedDuringRead).toBe(true)
    expect(await h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('R1', 200, 120)] } }))
      .toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
  } finally {
    page.listener.relay.fetch = originalFetch
  }

  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true, data: { revision: 1 } })
  let injectedBeforeTransact = false
  page.listener.relay.fetch = async (url, init) => {
    if (!injectedBeforeTransact && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"operation":"transact"')) {
      injectedBeforeTransact = true
      const human = runtime.executeTransaction(project.documents[0], {
        transactionId: 'human-race-tx', documentId: docId, expectedRevision: 1, actor: { kind: 'human', id: 'human' }, edits: [makeEdit('RH1', 150, 120)],
      }, { symbolResolver: page.resolver })
      expect(human.ok).toBe(true)
      project.documents = [human.document]
    }
    return originalFetch(url, init)
  }
  try {
    expect(await h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('R1', 200, 120)] } }))
      .toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
    expect(injectedBeforeTransact).toBe(true)
    expect(project.documents[0].revision).toBe(2)
  } finally {
    page.listener.relay.fetch = originalFetch
  }
})

test('cancelled write keeps FIFO write-busy until settlement, clears baselines, and unresolvable timeout revokes binding', async () => {
  const h = createSubagentHarness(root)
  const sub1 = h.registerSession('sub-c1', root, { origin: 'subagent', managedBy: h.rootAgent })
  const sub2 = h.registerSession('sub-c2', root, { origin: 'subagent', managedBy: h.rootAgent })
  const project = runtime.model.createEmptyProject('p-cancel', 'Cancel Write')
  const page = await pairInstance(project, { opened: await service.open({ sessionId }) })
  const id = page.target.editorInstanceId

  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true, data: { revision: 0 } })
  expect(await h.callAs(sub2, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true, data: { revision: 0 } })

  const commitGate = Promise.withResolvers()
  const originalFetch = page.listener.relay.fetch
  let writeIntercepted = false
  page.listener.relay.fetch = async (url, init) => {
    if (!writeIntercepted && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"operation":"transact"')) {
      writeIntercepted = true
      await commitGate.promise
    }
    return originalFetch(url, init)
  }
  try {
    const ac = new AbortController()
    const abortedWrite = h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('RC1')] } }, ac.signal)
    await vi.waitFor(() => expect(writeIntercepted).toBe(true))

    let sub2Settled = false
    const queuedRead = h.callAs(sub2, 'read', { editorInstanceId: id, operation: 'get_context' }).then(res => { sub2Settled = true; return res })
    await delay(15)

    ac.abort(new Error('sub1 aborted'))
    await expect(abortedWrite).rejects.toThrow('sub1 aborted')

    await delay(30)
    expect(sub2Settled).toBe(false)
    expect(page.instance.busy).toBe(true)
    expect(page.instance.editing).toBe(true)
    expect(page.instance.binding.baselines.size).toBe(0)
    expect(page.instance.binding.otherWriterTouched).toBe(true)
    await expect(service.close({ ...page.target, force: true }, signal)).rejects.toMatchObject({ code: 'EDITOR_BUSY' })

    commitGate.resolve()
    const readRes = await queuedRead
    expect(readRes).toMatchObject({ ok: true, data: { revision: 1 } })
    expect(page.instance.busy).toBe(false)
    expect(await h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('RC2', 300, 120)] } }))
      .toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
  } finally {
    page.listener.relay.fetch = originalFetch
  }

  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true, data: { revision: 1 } })
  const timeoutGate = Promise.withResolvers()
  let timeoutIntercepted = false
  page.listener.relay.fetch = async (url, init) => {
    if (!timeoutIntercepted && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"operation":"transact"')) {
      timeoutIntercepted = true
      await timeoutGate.promise
      return Response.json({ ok: false, error: { code: 'RELAY_TIMEOUT', message: 'timeout' } }, { status: 504 })
    }
    return originalFetch(url, init)
  }
  try {
    const ac = new AbortController()
    const abortedWrite = h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('RC3', 400, 120)] } }, ac.signal)
    await vi.waitFor(() => expect(timeoutIntercepted).toBe(true))
    ac.abort(new Error('sub1 timeout abort'))
    await expect(abortedWrite).rejects.toThrow('sub1 timeout abort')
    expect(page.instance.info().pairing).toBe('paired')
    timeoutGate.resolve()
    await vi.waitFor(() => expect(page.instance.info().pairing).toBe('unpaired'))
    expect(page.instance.busy).toBe(false)
  } finally {
    page.listener.relay.fetch = originalFetch
  }
})

test('lifecycle transitions (revokeAll, disconnect, queue overflow) reject queued waiters cleanly', async () => {
  const h = createSubagentHarness(root)
  const sub1 = h.registerSession('sub-lc1', root, { origin: 'subagent', managedBy: h.rootAgent })
  const project = runtime.model.createEmptyProject('p-lc', 'Lifecycle Drain')
  const page = await pairInstance(project, { opened: await service.open({ sessionId }) })
  const id = page.target.editorInstanceId

  const gate = Promise.withResolvers()
  const originalFetch = page.listener.relay.fetch
  let blocked = false
  page.listener.relay.fetch = async (url, init) => {
    if (!blocked && url.endsWith('/circuit')) {
      blocked = true
      await gate.promise
    }
    return originalFetch(url, init)
  }
  try {
    const active = h.callAs(h.rootAgent, 'read', { editorInstanceId: id, operation: 'get_context' })
    await vi.waitFor(() => expect(blocked).toBe(true))
    const queued = h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })
    const extras = Array.from({ length: 15 }, () => h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' }))
    // Wait until all 16 waiters have reached the FIFO queue before testing the 17th overflow
    await vi.waitFor(() => expect(page.instance.waiters.length).toBe(16))
    const overflow = await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })
    expect(overflow).toMatchObject({ ok: false, code: 'EDITOR_BUSY' })

    page.instance.revokeAll()
    expect(await queued).toMatchObject({ ok: false, code: 'PAIRING_REQUIRED' })
    const drained = await Promise.all(extras)
    expect(drained.every(item => item.ok === false && item.code === 'PAIRING_REQUIRED')).toBe(true)
    gate.resolve()
    await active
  } finally {
    page.listener.relay.fetch = originalFetch
  }
})

test('end-to-end apply_actions readSnapshot human race returns CANVAS_WRITE_CONFLICT and close/disconnect drains queued waiters', async () => {
  const h = createSubagentHarness(root)
  const sub1 = h.registerSession('sub-act1', root, { origin: 'subagent', managedBy: h.rootAgent })
  const project = runtime.model.createEmptyProject('p-act', 'Actions Race')
  const docId = project.documents[0].id
  const seed = runtime.executeTransaction(project.documents[0], {
    transactionId: 'seed-act', documentId: docId, expectedRevision: 0, actor: { kind: 'human', id: 'seed' }, edits: [makeEdit('R1', 200, 120)],
  }, { symbolResolver: new runtime.InMemorySymbolResolver(runtime.builtInSymbols) })
  expect(seed.ok).toBe(true)
  project.documents = [seed.document]

  const page = await pairInstance(project, {
    opened: await service.open({ sessionId }),
    hostCallbacks: (proj, resolver) => ({
      getDocument: id => proj.documents.find(doc => doc.id === id),
      getProject: () => proj,
      getResolver: () => resolver,
      dispatchTransaction(tx) {
        const { expectedStructureRevision: _s, ...docTx } = tx
        const doc = proj.documents.find(d => d.id === tx.documentId)
        const res = runtime.executeTransaction(doc, docTx, { symbolResolver: resolver })
        if (res.ok && res.applied && !tx.dryRun) {
          proj.documents = proj.documents.map(d => (d.id === doc.id ? res.document : d))
        }
        return res
      },
      planAuthoringCommand(_docId, command) {
        if (command.kind === 'set-properties') {
          return { edits: [{ kind: 'move_instance', instanceId: command.instanceId, position: command.placement.position }] }
        }
        throw new Error(`Unexpected command ${command.kind}`)
      },
      atomically(run, shouldCommit) {
        const snap = proj.documents
        const out = run()
        if (!shouldCommit(out)) proj.documents = snap
        return out
      },
    }),
  })
  const id = page.target.editorInstanceId

  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true, data: { revision: 1 } })

  // Inject human edit after Host preflight before editor handles apply_actions (plan.readSnapshot=true path)
  const originalFetch = page.listener.relay.fetch
  let injected = false
  page.listener.relay.fetch = async (url, init) => {
    if (!injected && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"operation":"transact"')) {
      injected = true
      const human = runtime.executeTransaction(project.documents[0], {
        transactionId: 'human-before-actions', documentId: docId, expectedRevision: 1, actor: { kind: 'human', id: 'human' }, edits: [makeEdit('R2', 320, 120)],
      }, { symbolResolver: page.resolver })
      expect(human.ok).toBe(true)
      project.documents = [human.document]
    }
    return originalFetch(url, init)
  }
  try {
    expect(await h.callAs(sub1, 'edit', {
      editorInstanceId: id, operation: 'apply_actions',
      input: { actions: [{ kind: 'move', target: { kind: 'instance', reference: 'R1' }, position: { x: 240, y: 120 } }] },
    })).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
    expect(injected).toBe(true)
    expect(project.documents[0].revision).toBe(2)
  } finally {
    page.listener.relay.fetch = originalFetch
  }

  // Re-read at rev=2 -> apply_actions succeeds cleanly
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true, data: { revision: 2 } })
  expect(await h.callAs(sub1, 'edit', {
    editorInstanceId: id, operation: 'apply_actions',
    input: { actions: [{ kind: 'move', target: { kind: 'instance', reference: 'R1' }, position: { x: 260, y: 120 } }] },
  })).toMatchObject({ ok: true, data: { applied: true, revision: 3 } })

  // Control socket disconnect drains queued waiters immediately with TAB_NOT_ACTIVE
  const gate = Promise.withResolvers()
  let blocked = false
  page.listener.relay.fetch = async (url, init) => {
    if (!blocked && url.endsWith('/circuit')) {
      blocked = true
      await gate.promise
    }
    return originalFetch(url, init)
  }
  try {
    const active = h.callAs(h.rootAgent, 'read', { editorInstanceId: id, operation: 'get_context' })
    await vi.waitFor(() => expect(blocked).toBe(true))
    const queued = h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })
    await vi.waitFor(() => expect(page.instance.waiters.length).toBe(1))
    page.socket.close()
    expect(await queued).toMatchObject({ ok: false, code: 'TAB_NOT_ACTIVE' })
    gate.resolve()
    await active
  } finally {
    page.listener.relay.fetch = originalFetch
  }
})

test('cross-doc deletion, undo/redo fencing, repeated nested transact_document, nested STALE_REVISION, and multi-doc baseline merge', async () => {
  const h = createSubagentHarness(root)
  const sub1 = h.registerSession('sub-p1fix', root, { origin: 'subagent', managedBy: h.rootAgent })

  const project = runtime.model.createEmptyProject('p-p1fix', 'P1 Fixes')
  const docA = project.documents[0].id
  const docB = 'doc-p1-b'
  project.documents = [...project.documents, runtime.model.createEmptyDocument(docB, 'Sheet B')]
  const page = await pairInstance(project, { opened: await service.open({ sessionId }) })
  const id = page.target.editorInstanceId

  // 1. Subagent reads docA only -> cross-doc remove_document(docB) and delete-cell(docB) blocked with BASELINE_REQUIRED
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
    .toMatchObject({ ok: true, data: { revision: 0 } })
  expect(await h.callAs(sub1, 'edit', {
    editorInstanceId: id, operation: 'advanced_transact',
    input: { documentId: docA, structureEdits: [{ kind: 'remove_document', documentId: docB }] },
  })).toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
  expect(await h.callAs(sub1, 'edit', {
    editorInstanceId: id, operation: 'apply_actions',
    input: { documentId: docA, actions: [{ kind: 'delete-cell', id: docB }] },
  })).toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })

  // 2. Delegated undo/redo is strictly FORBIDDEN via both edits and actions
  expect(await h.callAs(sub1, 'edit', {
    editorInstanceId: id, operation: 'advanced_transact',
    input: { documentId: docA, edits: [{ kind: 'undo' }] },
  })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  expect(await h.callAs(sub1, 'edit', {
    editorInstanceId: id, operation: 'apply_actions',
    input: { documentId: docA, actions: [{ kind: 'redo' }] },
  })).toMatchObject({ ok: false, code: 'FORBIDDEN' })

  // 3. Repeated nested transact_document on docB (omitted revisions auto-pinned 0, 1; explicit 2, 3 also valid)
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docB } }))
    .toMatchObject({ ok: true, data: { revision: 0 } })
  expect(await h.callAs(sub1, 'edit', {
    editorInstanceId: id, operation: 'advanced_transact',
    input: {
      documentId: docA,
      structureEdits: [
        { kind: 'transact_document', documentId: docB, edits: [makeEdit('RB1', 100, 100)] },
        { kind: 'transact_document', documentId: docB, edits: [makeEdit('RB2', 200, 100)] },
      ],
    },
  })).toMatchObject({ ok: true, data: { applied: true } })
  expect(project.documents[1].revision).toBe(2)

  // Re-read docA & docB -> explicit sequential revisions 2 and 3 work too
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } })).toMatchObject({ ok: true })
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docB } })).toMatchObject({ ok: true, data: { revision: 2 } })
  expect(await h.callAs(sub1, 'edit', {
    editorInstanceId: id, operation: 'advanced_transact',
    input: {
      documentId: docA,
      structureEdits: [
        { kind: 'transact_document', documentId: docB, expectedRevision: 2, edits: [makeEdit('RB3', 300, 100)] },
        { kind: 'transact_document', documentId: docB, expectedRevision: 3, edits: [makeEdit('RB4', 400, 100)] },
      ],
    },
  })).toMatchObject({ ok: true, data: { applied: true } })
  expect(project.documents[1].revision).toBe(4)

  // Once subagent has committed, root owner is ALSO forbidden from project-wide undo/redo
  expect(await h.callAs(h.rootAgent, 'edit', {
    editorInstanceId: id, operation: 'advanced_transact',
    input: { documentId: docA, edits: [{ kind: 'undo' }] },
  })).toMatchObject({ ok: false, code: 'FORBIDDEN' })

  // 4. P2-1: Queued writes by same caller to docA and docB both succeed without rolling back docA's recorded baseline
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } })).toMatchObject({ ok: true })
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docB } })).toMatchObject({ ok: true, data: { revision: 4 } })
  const [wa, wb] = await Promise.all([
    h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('RA1', 100, 100)] } }),
    h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docB, edits: [makeEdit('RB5', 500, 100)] } }),
  ])
  expect(wa).toMatchObject({ ok: true, data: { applied: true, revision: 1 } })
  expect(wb).toMatchObject({ ok: true, data: { applied: true, revision: 5 } })
  expect(page.instance.binding.baselines.get('sub-p1fix').docs.get(docA).revision).toBe(1)
  expect(page.instance.binding.baselines.get('sub-p1fix').docs.get(docB).revision).toBe(5)

  // 5. Human edits docB AFTER Host preflight BEFORE remove_document(docB) executes -> CANVAS_WRITE_CONFLICT (not deleted!)
  const originalFetch = page.listener.relay.fetch
  let raced = false
  page.listener.relay.fetch = async (url, init) => {
    if (!raced && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"remove_document"')) {
      raced = true
      const human = runtime.executeTransaction(project.documents[1], {
        transactionId: 'human-before-remove', documentId: docB, expectedRevision: 5, actor: { kind: 'human', id: 'human' }, edits: [makeEdit('RBH', 600, 100)],
      }, { symbolResolver: page.resolver })
      expect(human.ok).toBe(true)
      project.documents = [project.documents[0], human.document]
    }
    return originalFetch(url, init)
  }
  try {
    expect(await h.callAs(sub1, 'edit', {
      editorInstanceId: id, operation: 'advanced_transact',
      input: { documentId: docA, structureEdits: [{ kind: 'remove_document', documentId: docB }] },
    })).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
    expect(raced).toBe(true)
    expect(project.documents).toHaveLength(2)
  } finally {
    page.listener.relay.fetch = originalFetch
  }
})

test('REQUEST_RESULT_UNAVAILABLE invalidates baselines & bypass, blocked/mismatched netlist never advances baseline, and handoff drains FIFO without starvation', async () => {
  const h = createSubagentHarness(root)
  const sub1 = h.registerSession('sub-p1b', root, { origin: 'subagent', managedBy: h.rootAgent })
  const project = runtime.model.createEmptyProject('p-p1b', 'P1 Settlement & Handoff')
  const docA = project.documents[0].id
  const page = await pairInstance(project, { opened: await service.open({ sessionId }) })
  const id = page.target.editorInstanceId

  // 1. P1-5: Blocked netlist_code read or mismatched netlist.documentId MUST NOT establish baseline
  const originalFetch = page.listener.relay.fetch
  let netlistMode = 'blocked'
  page.listener.relay.fetch = async (url, init) => {
    if (url.endsWith('/projects') && typeof init?.body === 'string' && init.body.includes('"read-netlist"')) {
      const body = JSON.parse(init.body)
      return Response.json({
        apiVersion: body.apiVersion, requestId: body.requestId, operation: 'read-netlist', ok: true,
        structureRevision: project.structureRevision, cells: [],
        netlist: netlistMode === 'blocked'
          ? { documentId: docA, format: 'spice', status: 'blocked', text: null, diagnostics: [] }
          : { documentId: 'wrong-doc', format: 'spice', status: 'ready', text: '* netlist', diagnostics: [] },
      })
    }
    return originalFetch(url, init)
  }
  try {
    expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'netlist_code', input: { format: 'spice' } })).toMatchObject({ ok: true })
    expect(await h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('RN1')] } }))
      .toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
    netlistMode = 'mismatch'
    expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'netlist_code', input: { format: 'spice' } })).toMatchObject({ ok: true })
    expect(await h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('RN1')] } }))
      .toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
  } finally {
    page.listener.relay.fetch = originalFetch
  }

  // 2. P1-4: HTTP 409 REQUEST_RESULT_UNAVAILABLE clears all baselines and permanently disables root bypass on this binding
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true })
  page.listener.relay.fetch = async (url, init) => {
    if (url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"operation":"transact"')) {
      return Response.json({ ok: false, error: { code: 'REQUEST_RESULT_UNAVAILABLE', message: 'receipt too large' } }, { status: 409 })
    }
    return originalFetch(url, init)
  }
  try {
    expect(await h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('RU1')] } }))
      .toMatchObject({ ok: false, code: 'REQUEST_RESULT_UNAVAILABLE' })
    expect(page.instance.binding.baselines.size).toBe(0)
    expect(page.instance.binding.otherWriterTouched).toBe(true)
    // Root owner had never read yet, but bypass is now disabled because an uncertain commit occurred
    expect(await h.callAs(h.rootAgent, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('RU2')] } }))
      .toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
  } finally {
    page.listener.relay.fetch = originalFetch
  }

  // 3. P1-6: Handoff sets pending barrier, immediately drains FIFO waiters, rejects new admissions, and starts once active op finishes
  const gate = Promise.withResolvers()
  let blocked = false
  page.listener.relay.fetch = async (url, init) => {
    if (!blocked && url.endsWith('/circuit')) {
      blocked = true
      await gate.promise
    }
    return originalFetch(url, init)
  }
  try {
    const active = h.callAs(h.rootAgent, 'read', { editorInstanceId: id, operation: 'get_context' })
    await vi.waitFor(() => expect(blocked).toBe(true))
    const w1 = h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })
    const w2 = h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })
    await vi.waitFor(() => expect(page.instance.waiters.length).toBe(2))

    const prepareMsg = message(page.socket)
    const handoffPromise = service.handoff(page.target, 'standalone', signal)
    // Queued waiters drain immediately with HANDOFF_BUSY
    expect(await w1).toMatchObject({ ok: false, code: 'HANDOFF_BUSY' })
    expect(await w2).toMatchObject({ ok: false, code: 'HANDOFF_BUSY' })
    // New traffic arriving while handoff is draining is immediately blocked
    expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: false })

    // Releasing the single active op immediately unblocks handoff-prepare without starvation
    gate.resolve()
    await active
    const prep = await prepareMsg
    expect(prep.type).toBe('handoff-prepare')
    page.send('handoff-ready', { requestId: prep.requestId })
    const ticket = await handoffPromise
    expect(ticket.requestId).toBe(prep.requestId)
  } finally {
    page.listener.relay.fetch = originalFetch
  }
})

test('R2 invariants: baselineEpoch blocks queued writes after uncertain write, root undo never regains bypass, post-commit throw records delegated writer, and delegated open rejects handoffPending', async () => {
  const h = createSubagentHarness(root)
  const sub1 = h.registerSession('sub-r2', root, { origin: 'subagent', managedBy: h.rootAgent })
  const project = runtime.model.createEmptyProject('p-r2', 'R2 Invariants')
  const docA = project.documents[0].id
  const docB = 'doc-r2-b'
  project.documents = [...project.documents, runtime.model.createEmptyDocument(docB, 'Sheet B')]
  const page = await pairInstance(project, { opened: await service.open({ sessionId }) })
  const id = page.target.editorInstanceId

  // 1. R2 P1-2: Root reads docA (disables rootBypassAllowed), performs cross-doc undo clearing its baseline -> MUST NOT regain bypass!
  expect(await h.callAs(h.rootAgent, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
    .toMatchObject({ ok: true, data: { revision: 0 } })
  expect(page.instance.binding.rootBypassAllowed).toBe(false)
  const origExec = runtime.executeOperation
  const spyExec = vi.spyOn(runtime, 'executeOperation').mockImplementation(async (op, fields, sessionArg) => {
    if (op === 'advanced_transact' && Array.isArray(fields?.edits) && fields.edits.some(e => e.kind === 'undo')) {
      return { ok: true, applied: true, documentId: docB, revision: 1 }
    }
    return origExec.call(runtime, op, fields, sessionArg)
  })
  try {
    expect(await h.callAs(h.rootAgent, 'edit', {
      editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [{ kind: 'undo' }] },
    })).toMatchObject({ ok: true, data: { applied: true, documentId: docB } })
    expect(page.instance.binding.baselines.has(sessionId)).toBe(false)
    expect(page.instance.binding.rootBypassAllowed).toBe(false)
    // Subsequent root edit without reading docB MUST fail with BASELINE_REQUIRED
    expect(await h.callAs(h.rootAgent, 'edit', {
      editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docB, edits: [makeEdit('RU_BLOCK')] },
    })).toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
  } finally {
    spyExec.mockRestore()
  }

  // 2. R2 P1-3: Delegated commit succeeds on wire (applied:true) then client post-processing throws -> otherWriterTouched STILL flips true & baselines invalidate!
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
    .toMatchObject({ ok: true, data: { revision: 0 } })
  const origFetch = page.listener.relay.fetch
  const spyPostThrow = vi.spyOn(runtime, 'executeOperation').mockImplementation(async (op, fields, sessionArg) => {
    const res = await origExec.call(runtime, op, fields, sessionArg)
    if (op === 'advanced_transact' && Array.isArray(fields?.edits) && fields.edits.some(e => e.instance?.id === 'R_POST_THROW')) {
      throw new Error('simulated post-commit client processing error')
    }
    return res
  })
  try {
    expect(page.instance.binding.otherWriterTouched).toBe(false)
    const res = await h.callAs(sub1, 'edit', {
      editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('R_POST_THROW', 120, 120)] },
    })
    expect(res.ok).toBe(false)
    expect(project.documents[0].revision).toBe(1)
    expect(page.instance.binding.otherWriterTouched).toBe(true)
    expect(page.instance.binding.baselines.size).toBe(0)
    // Root owner is now forbidden from undo because delegated commit was recorded on the wire!
    expect(await h.callAs(h.rootAgent, 'edit', {
      editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [{ kind: 'undo' }] },
    })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
  } finally {
    spyPostThrow.mockRestore()
  }

  // 3. R2 P1-1: Queued write to docB enqueued BEFORE docA's uncertain REQUEST_RESULT_UNAVAILABLE MUST be rejected via baselineEpoch!
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
    .toMatchObject({ ok: true, data: { revision: 1 } })
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docB } }))
    .toMatchObject({ ok: true, data: { revision: 0 } })
  const gateA = Promise.withResolvers()
  let interceptedA = false
  page.listener.relay.fetch = async (url, init) => {
    if (!interceptedA && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"operation":"transact"')) {
      interceptedA = true
      await gateA.promise
      return Response.json({ ok: false, error: { code: 'REQUEST_RESULT_UNAVAILABLE', message: 'oversized receipt' } }, { status: 409 })
    }
    return origFetch(url, init)
  }
  try {
    const writeA = h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('RA_UNC', 200, 120)] } })
    await vi.waitFor(() => expect(interceptedA).toBe(true))
    const queuedWriteB = h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docB, edits: [makeEdit('RB_QUEUED', 200, 120)] } })
    await vi.waitFor(() => expect(page.instance.waiters.length).toBe(1))
    gateA.resolve()
    expect(await writeA).toMatchObject({ ok: false, code: 'REQUEST_RESULT_UNAVAILABLE' })
    expect(await queuedWriteB).toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
    expect(project.documents[1].revision).toBe(0)
  } finally {
    page.listener.relay.fetch = origFetch
  }

  // 4. R2 P2-5: Delegated canvas_open returns PAIRING_REQUIRED while handoffPending is true
  const readGate = Promise.withResolvers()
  let readBlocked = false
  page.listener.relay.fetch = async (url, init) => {
    if (!readBlocked && url.endsWith('/circuit')) {
      readBlocked = true
      await readGate.promise
    }
    return origFetch(url, init)
  }
  try {
    const activeRead = h.callAs(h.rootAgent, 'read', { editorInstanceId: id, operation: 'get_context' })
    await vi.waitFor(() => expect(readBlocked).toBe(true))
    const prepMsg = message(page.socket)
    const handoffPromise = service.handoff(page.target, 'standalone', signal)
    await vi.waitFor(() => expect(page.instance.handoffBusy).toBe(true))
    expect(await h.callAs(sub1, 'open', { editorInstanceId: id })).toMatchObject({ ok: false, code: 'PAIRING_REQUIRED' })
    readGate.resolve()
    await activeRead
    const prep = await prepMsg
    page.send('handoff-ready', { requestId: prep.requestId })
    await handoffPromise
  } finally {
    page.listener.relay.fetch = origFetch
  }
})

test('R3 invariants: stale root read disables bypass, initial root bypass forbids unread cross-doc edits, and queued root write fails after cross-doc undo', async () => {
  // 1. R3 P1-1: Stale initial root read (human edits mid-read) disables rootBypassAllowed -> next root edit gets BASELINE_REQUIRED
  {
    const h = createSubagentHarness(root)
    const project = runtime.model.createEmptyProject('p-r3-1', 'Stale Root Read')
    const docA = project.documents[0].id
    const page = await pairInstance(project, { opened: await service.open({ sessionId, newInstance: true }) })
    const id = page.target.editorInstanceId
    const origFetch = page.listener.relay.fetch
    let injected = false
    page.listener.relay.fetch = async (url, init) => {
      const res = await origFetch(url, init)
      if (!injected && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"projection":"state"')) {
        injected = true
        const human = runtime.executeTransaction(project.documents[0], {
          transactionId: 'human-r3-root-read', documentId: docA, expectedRevision: 0, actor: { kind: 'human', id: 'human' }, edits: [makeEdit('RR0', 100, 100)],
        }, { symbolResolver: page.resolver })
        expect(human.ok).toBe(true)
        project.documents = [human.document]
      }
      return res
    }
    try {
      expect(await h.callAs(h.rootAgent, 'read', { editorInstanceId: id, operation: 'get_context' })).toMatchObject({ ok: true, data: { revision: 0 } })
      expect(injected).toBe(true)
      expect(page.instance.binding.rootBypassAllowed).toBe(false)
      expect(await h.callAs(h.rootAgent, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('RR1', 200, 100)] } }))
        .toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
    } finally {
      page.listener.relay.fetch = origFetch
    }
  }

  // 2. R3 P1-2: Initial root bypass is single-document only and forbids removing/editing unread docB
  {
    const h = createSubagentHarness(root)
    const project = runtime.model.createEmptyProject('p-r3-2', 'Single Doc Bypass')
    const docA = project.documents[0].id
    const docB = 'doc-r3-unread-b'
    project.documents = [...project.documents, runtime.model.createEmptyDocument(docB, 'Unread B')]
    const page = await pairInstance(project, { opened: await service.open({ sessionId, newInstance: true }) })
    const id = page.target.editorInstanceId
    expect(page.instance.binding.rootBypassAllowed).toBe(true)
    expect(await h.callAs(h.rootAgent, 'edit', {
      editorInstanceId: id, operation: 'advanced_transact',
      input: { documentId: docA, structureEdits: [{ kind: 'remove_document', documentId: docB }] },
    })).toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
    expect(await h.callAs(h.rootAgent, 'edit', {
      editorInstanceId: id, operation: 'apply_actions',
      input: { documentId: docA, actions: [{ kind: 'delete-cell', id: docB }] },
    })).toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
    expect(project.documents).toHaveLength(2)
  }

  // 3. R3 P2-1: Queued root write behind cross-doc undo is rejected on dequeue via per-caller baseline epoch
  {
    const h = createSubagentHarness(root)
    const project = runtime.model.createEmptyProject('p-r3-3', 'Queued Undo')
    const docA = project.documents[0].id
    const docB = 'doc-r3-undo-b'
    project.documents = [...project.documents, runtime.model.createEmptyDocument(docB, 'Undo B')]
    const page = await pairInstance(project, { opened: await service.open({ sessionId, newInstance: true }) })
    const id = page.target.editorInstanceId
    expect(await h.callAs(h.rootAgent, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
      .toMatchObject({ ok: true, data: { revision: 0 } })
    const undoGate = Promise.withResolvers()
    let undoEntered = false
    const origExec = runtime.executeOperation
    const spyExec = vi.spyOn(runtime, 'executeOperation').mockImplementation(async (op, fields, sessionArg) => {
      if (op === 'advanced_transact' && Array.isArray(fields?.edits) && fields.edits.some(e => e.kind === 'undo')) {
        undoEntered = true
        await undoGate.promise
        return { ok: true, applied: true, documentId: docB, revision: 1 }
      }
      return origExec.call(runtime, op, fields, sessionArg)
    })
    try {
      const undoCall = h.callAs(h.rootAgent, 'edit', {
        editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [{ kind: 'undo' }] },
      })
      await vi.waitFor(() => expect(undoEntered).toBe(true))
      const queuedWriteA = h.callAs(h.rootAgent, 'edit', {
        editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('RQ_AFTER_UNDO', 120, 120)] },
      })
      await vi.waitFor(() => expect(page.instance.waiters.length).toBe(1))
      undoGate.resolve()
      expect(await undoCall).toMatchObject({ ok: true, data: { applied: true, documentId: docB } })
      expect(await queuedWriteA).toMatchObject({ ok: false, code: 'BASELINE_REQUIRED' })
      expect(project.documents[0].revision).toBe(0)
    } finally {
      spyExec.mockRestore()
    }
  }
})

test('R4 invariants: root write conflict disables bypass for queued edits, and concurrent edit delayed during workspace resolution never inherits newer commit', async () => {
  // 1. R4 P1: Two queued root edits on a fresh binding; human edit causes first to return CANVAS_WRITE_CONFLICT -> second MUST also fail (not bypass against new rev!)
  {
    const h = createSubagentHarness(root)
    const project = runtime.model.createEmptyProject('p-r4-1', 'Root Conflict Bypass')
    const docA = project.documents[0].id
    const page = await pairInstance(project, { opened: await service.open({ sessionId, newInstance: true }) })
    const id = page.target.editorInstanceId
    const origFetch = page.listener.relay.fetch
    const firstGate = Promise.withResolvers()
    let intercepted = false
    page.listener.relay.fetch = async (url, init) => {
      if (!intercepted && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"operation":"transact"')) {
        intercepted = true
        await firstGate.promise
        const human = runtime.executeTransaction(project.documents[0], {
          transactionId: 'human-r4-conflict', documentId: docA, expectedRevision: 0, actor: { kind: 'human', id: 'human' }, edits: [makeEdit('RH4', 100, 100)],
        }, { symbolResolver: page.resolver })
        expect(human.ok).toBe(true)
        project.documents = [human.document]
      }
      return origFetch(url, init)
    }
    try {
      const edit1 = h.callAs(h.rootAgent, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('RE1', 200, 100)] } })
      await vi.waitFor(() => expect(intercepted).toBe(true))
      const edit2 = h.callAs(h.rootAgent, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { edits: [makeEdit('RE2', 300, 100)] } })
      await vi.waitFor(() => expect(page.instance.waiters.length).toBe(1))
      firstGate.resolve()
      expect(await edit1).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
      expect(await edit2).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
      expect(page.instance.binding.rootBypassAllowed).toBe(false)
      expect(project.documents[0].revision).toBe(1)
    } finally {
      page.listener.relay.fetch = origFetch
    }
  }

  // 2. R4 P2: Second concurrent edit delayed during workspace resolution MUST still keep rev=0 pre-await baseline and fail with CANVAS_WRITE_CONFLICT
  {
    const h = createSubagentHarness(root)
    const sub1 = h.registerSession('sub-r4-delay', root, { origin: 'subagent', managedBy: h.rootAgent })
    const project = runtime.model.createEmptyProject('p-r4-2', 'Pre-Await Snapshot')
    const docA = project.documents[0].id
    const page = await pairInstance(project, { opened: await service.open({ sessionId, newInstance: true }) })
    const id = page.target.editorInstanceId

    expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } }))
      .toMatchObject({ ok: true, data: { revision: 0 } })

    const origWorkspaceForCaller = service.workspaceForCaller.bind(service)
    const delayGate = Promise.withResolvers()
    let workspaceCalls = 0
    let delayedEntered = false
    const spyWs = vi.spyOn(service, 'workspaceForCaller').mockImplementation(async callerArg => {
      const callNum = ++workspaceCalls
      if (callNum === 2) {
        delayedEntered = true
        await delayGate.promise
      }
      return origWorkspaceForCaller(callerArg)
    })
    try {
      const p1 = h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('RD1', 100, 100)] } })
      const p2 = h.callAs(sub1, 'edit', { editorInstanceId: id, operation: 'advanced_transact', input: { documentId: docA, edits: [makeEdit('RD2', 200, 100)] } })
      await vi.waitFor(() => expect(delayedEntered).toBe(true))
      // Let edit 1 completely finish and advance rev 0 -> 1 while edit 2 is STILL paused in workspaceForCaller
      expect(await p1).toMatchObject({ ok: true, data: { applied: true, revision: 1 } })
      delayGate.resolve()
      expect(await p2).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
      expect(project.documents[0].revision).toBe(1)
    } finally {
      spyWs.mockRestore()
    }
  }
})

test('R5 invariant: preflight nested conflict on initial root write disables bypass for queued writes', async () => {
  const h = createSubagentHarness(root)
  const project = runtime.model.createEmptyProject('p-r5-preflight', 'Root Preflight Conflict')
  const docA = project.documents[0].id
  const page = await pairInstance(project, { opened: await service.open({ sessionId, newInstance: true }) })
  const id = page.target.editorInstanceId

  // Human advances docA 0 -> 1 before edit1 runs preflight
  const human = runtime.executeTransaction(project.documents[0], {
    transactionId: 'human-r5', documentId: docA, expectedRevision: 0, actor: { kind: 'human', id: 'human' }, edits: [makeEdit('RH5', 100, 100)],
  }, { symbolResolver: page.resolver })
  expect(human.ok).toBe(true)
  project.documents = [human.document]

  // Hold edit1 inside bootstrapSnapshot so edit2 queues while rootBypassAllowed is still true
  const origFetch = page.listener.relay.fetch
  const snapGate = Promise.withResolvers()
  let heldSnap = false
  page.listener.relay.fetch = async (url, init) => {
    if (!heldSnap && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"projection":"bootstrap"')) {
      heldSnap = true
      await snapGate.promise
    }
    return origFetch(url, init)
  }
  try {
    const edit1 = h.callAs(h.rootAgent, 'edit', {
      editorInstanceId: id, operation: 'advanced_transact',
      input: {
        documentId: docA,
        structureEdits: [{ kind: 'transact_document', documentId: docA, expectedRevision: 0, edits: [makeEdit('R5_1', 200, 100)] }],
      },
    })
    await vi.waitFor(() => expect(heldSnap).toBe(true))
    const edit2 = h.callAs(h.rootAgent, 'edit', {
      editorInstanceId: id, operation: 'advanced_transact',
      input: { documentId: docA, edits: [makeEdit('R5_2', 300, 100)] },
    })
    await vi.waitFor(() => expect(page.instance.waiters.length).toBe(1))
    snapGate.resolve()

    expect(await edit1).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
    expect(await edit2).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
    expect(page.instance.binding.rootBypassAllowed).toBe(false)
    expect(project.documents[0].revision).toBe(1)
  } finally {
    page.listener.relay.fetch = origFetch
  }
})

test('R6 invariant: subagent preflight conflict disables root bypass for queued root edit', async () => {
  const h = createSubagentHarness(root)
  const sub1 = h.registerSession('sub-r6', root, { origin: 'subagent', managedBy: h.rootAgent })
  const project = runtime.model.createEmptyProject('p-r6-sub-conflict', 'Subagent Conflict Blocks Root Bypass')
  const docA = project.documents[0].id
  const page = await pairInstance(project, { opened: await service.open({ sessionId, newInstance: true }) })
  const id = page.target.editorInstanceId

  // Subagent establishes baseline at rev 0 (root has not read yet, so rootBypassAllowed stays true)
  expect(await h.callAs(sub1, 'read', { editorInstanceId: id, operation: 'get_context', input: { documentId: docA } })).toMatchObject({ ok: true })
  expect(page.instance.binding.rootBypassAllowed).toBe(true)

  // Human advances docA 0 -> 1
  const human = runtime.executeTransaction(project.documents[0], {
    transactionId: 'human-r6', documentId: docA, expectedRevision: 0, actor: { kind: 'human', id: 'human' }, edits: [makeEdit('RH6', 100, 100)],
  }, { symbolResolver: page.resolver })
  expect(human.ok).toBe(true)
  project.documents = [human.document]

  // Hold subagent edit inside bootstrapSnapshot so root edit queues while rootBypassAllowed is still true
  const origFetch = page.listener.relay.fetch
  const snapGate = Promise.withResolvers()
  let heldSnap = false
  page.listener.relay.fetch = async (url, init) => {
    if (!heldSnap && url.endsWith('/circuit') && typeof init?.body === 'string' && init.body.includes('"projection":"bootstrap"')) {
      heldSnap = true
      await snapGate.promise
    }
    return origFetch(url, init)
  }
  try {
    const subEdit = h.callAs(sub1, 'edit', {
      editorInstanceId: id, operation: 'advanced_transact',
      input: { documentId: docA, edits: [makeEdit('RS6', 200, 100)] },
    })
    await vi.waitFor(() => expect(heldSnap).toBe(true))
    const rootEdit = h.callAs(h.rootAgent, 'edit', {
      editorInstanceId: id, operation: 'advanced_transact',
      input: { documentId: docA, edits: [makeEdit('RR6', 300, 100)] },
    })
    await vi.waitFor(() => expect(page.instance.waiters.length).toBe(1))
    snapGate.resolve()

    expect(await subEdit).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
    expect(await rootEdit).toMatchObject({ ok: false, code: 'CANVAS_WRITE_CONFLICT' })
    expect(page.instance.binding.rootBypassAllowed).toBe(false)
    expect(project.documents[0].revision).toBe(1)
  } finally {
    page.listener.relay.fetch = origFetch
  }
})

test('openExternal FILE_CONFLICT includes owner metadata, guarded close enforces safety redlines, and close broadcasts closed notice without pending replay', async context => {
  const server = createServer()
  let upgradeHandler
  const dispose = registerRoutes({
    registerUpgrade(route) {
      upgradeHandler = route.handler
      return () => { upgradeHandler = undefined }
    },
    register(route) {
      server.on('request', route.handler)
      return () => server.off('request', route.handler)
    },
  }, service, () => true, report)
  const peer = new AbortController()
  server.on('upgrade', (req, socket, head) => {
    upgradeHandler?.(req, socket, head, { principal: { kind: 'owner' }, signal: peer.signal })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const post = async (method, body = {}) => {
    const response = await fetch(`${origin}/novosense-analog-canvas/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, ...body }),
    })
    return { status: response.status, ...(await response.json()) }
  }
  context.onTestFinished(async () => {
    peer.abort()
    dispose()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  const path = join(other, 'shared-conflict.icproj.json')
  await writeFile(path, bytes('SharedConflict'))
  const opened = await post('project.openExternal', { path })
  const { socket, send, target, owner } = await connect(opened.data)
  const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/novosense-analog-canvas/api/ws`)
  await once(ws, 'open')

  // Conflict returns structured owner info without leaking internal ownerInstanceId
  const conflictRes = await post('project.openExternal', { sessionId: 'other-chat', path })
  expect(conflictRes.status).toBe(409)
  expect(conflictRes.error.code).toBe('FILE_CONFLICT')
  expect(conflictRes.error.ownerInstanceId).toBeUndefined()
  expect(conflictRes.error.owner).toMatchObject({
    editorInstanceId: target.editorInstanceId,
    sessionId: target.sessionId,
    surface: 'sidebar',
    ownerGeneration: owner.ownerGeneration,
    filePath: path,
    agentBusy: false,
  })

  // Guarded close rejects force: true, missing/stale generation, wrong expectedFilePath
  expect((await post('editor.close', { ...target, reason: 'evict', force: true, expectedGeneration: owner.ownerGeneration })).status).toBe(400)
  expect((await post('editor.close', { ...target, reason: 'evict' })).error.code).toBe('INSTANCE_STALE')
  expect((await post('editor.close', { ...target, reason: 'evict', expectedGeneration: owner.ownerGeneration + 9 })).error.code).toBe('INSTANCE_STALE')
  expect((await post('editor.close', { ...target, reason: 'move', expectedGeneration: owner.ownerGeneration, expectedFilePath: join(other, 'wrong.icproj.json') })).error.code).toBe('INSTANCE_STALE')

  // Guarded evict rejects paired editor unless allowPaired: true is passed
  const instance = service.current.instances.get(target.editorInstanceId)
  instance.pairing = 'paired'
  expect((await post('editor.close', { ...target, reason: 'evict', expectedGeneration: owner.ownerGeneration, expectedFilePath: path })).error.code).toBe('EDITOR_PAIRED')

  // Guarded move succeeds, forwards reason:'move' to editor-commit-close, and broadcasts closed notice
  const closedNotice = message(ws)
  const moving = post('editor.close', { ...target, reason: 'move', expectedGeneration: owner.ownerGeneration, expectedFilePath: path })
  const prepare = await message(socket)
  expect(prepare.type).toBe('editor-prepare-close')
  send('editor-command-result', { requestId: prepare.requestId, result: { ...state, bound: true, filePath: path }, ok: true })
  const commit = await message(socket)
  expect(commit).toMatchObject({ type: 'editor-commit-close', reason: 'move' })
  send('editor-command-result', { requestId: commit.requestId, result: { closed: true }, ok: true })
  expect((await moving).data).toEqual({ ...target, closed: true })
  expect(await closedNotice).toMatchObject({ type: 'closed', sessionId: target.sessionId, editorInstanceId: target.editorInstanceId })

  // New WS client does not receive closed event as pending replay
  const ws2 = new WebSocket(`${origin.replace('http:', 'ws:')}/novosense-analog-canvas/api/ws`)
  await once(ws2, 'open')
  const replayed = []
  ws2.on('message', data => replayed.push(JSON.parse(data.toString())))
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(replayed.some(item => item.type === 'closed')).toBe(false)
  ws.close()
  ws2.close()
})

test('guarded editor.save validates generation/path and canvas_save names and saves paired canvas without leaking raw path', async () => {
  const project = runtime.model.createEmptyProject('proj-save', 'Untitled', 'main')
  const page = await pair(project)
  const { target, owner, socket, send } = page

  // HTTP editor.save rejects stale generation and wrong expectedFilePath
  await expect(service.save({ ...target, expectedGeneration: owner.ownerGeneration + 1 }, signal)).rejects.toMatchObject({ code: 'INSTANCE_STALE' })
  await expect(service.save({ ...target, expectedFilePath: '/nonexistent/a.icproj.json' }, signal)).rejects.toMatchObject({ code: 'INSTANCE_STALE' })

  // Invalid projectName rejected cleanly
  expect(await call('save', { editorInstanceId: target.editorInstanceId, projectName: '   ' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' })

  // Valid canvas_save sends editor-save with projectName and returns safe summary without raw filePath
  const saving = call('save', { editorInstanceId: target.editorInstanceId, projectName: 'bandgap_v1' })
  const saveReq = await message(socket)
  expect(saveReq).toMatchObject({ type: 'editor-save', projectName: 'bandgap_v1' })
  const savedFilePath = join(root, '.analog-canvas', 'bandgap_v1', 'project.icproj.json')
  send('editor-command-result', {
    requestId: saveReq.requestId, ok: true,
    result: { status: 'saved', dirty: false, filePath: savedFilePath, projectTitle: 'bandgap_v1' },
  })
  const outcome = await saving
  expect(outcome).toEqual({
    ok: true,
    data: { status: 'saved', projectTitle: 'bandgap_v1', fileName: 'project.icproj.json', dirty: false },
  })
  expect(JSON.stringify(outcome)).not.toContain(savedFilePath)

  // Raw path inside editor warning or failure message is sanitized and never leaked
  const failSaving = call('save', { editorInstanceId: target.editorInstanceId, projectName: 'renamed_fail' })
  const failReq = await message(socket)
  send('editor-command-result', {
    requestId: failReq.requestId, ok: true,
    result: { status: 'failed', dirty: true, message: `EACCES: ${savedFilePath}` },
  })
  const failedOutcome = await failSaving
  expect(failedOutcome).toMatchObject({ ok: false, code: 'SAVE_FAILED' })
  expect(JSON.stringify(failedOutcome)).not.toContain(savedFilePath)

  // canvas_save keeps queued FIFO canvas_edit waiters alive instead of rejecting them with EDITOR_BUSY
  const firstSave = call('save', { editorInstanceId: target.editorInstanceId })
  const firstSaveReq = await message(socket)
  const queuedRead = call('read', { editorInstanceId: target.editorInstanceId, operation: 'get_context' })
  send('editor-command-result', {
    requestId: firstSaveReq.requestId, ok: true,
    result: { status: 'saved', dirty: false, filePath: savedFilePath, projectTitle: 'bandgap_v1', warning: `History write failed at ${savedFilePath}` },
  })
  const savedAgain = await firstSave
  expect(savedAgain.ok).toBe(true)
  expect(savedAgain.data.warning).toBeTruthy()
  expect(JSON.stringify(savedAgain)).not.toContain(savedFilePath)
  const queuedOutcome = await queuedRead
  expect(queuedOutcome.ok).toBe(true)

  // Aborting canvas_save keeps FIFO blocked until the in-flight editor-save actually settles
  const cancelController = new AbortController()
  const abortedSave = service.target({ sessionId, editorInstanceId: target.editorInstanceId }).then(({ instance }) =>
    instance.execute(cancelController.signal, true, (binding, current) => instance.saveForAgent(binding, 'cancel_test', current)),
  )
  const abortedReq = await message(socket)
  cancelController.abort(new Error('caller cancelled'))
  await expect(abortedSave).rejects.toThrow('caller cancelled')
  const inst = service.current.instances.get(target.editorInstanceId)
  expect(inst.saving).toBe(true)
  expect(inst.binding.baselineBlocked).toBe(true)
  send('editor-command-result', {
    requestId: abortedReq.requestId, ok: true,
    result: { status: 'saved', dirty: false, filePath: savedFilePath, projectTitle: 'cancel_test' },
  })
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(inst.saving).toBe(false)
  expect(inst.binding.baselineBlocked).toBe(false)
})

test('guarded move close aborts if editor-prepare-close reports drifted filePath', async () => {
  const pathA = join(other, 'drift-a.icproj.json')
  const pathB = join(other, 'drift-b.icproj.json')
  await writeFile(pathA, bytes('DriftA'))
  await writeFile(pathB, bytes('DriftB'))
  const opened = await service.openExternal({ sessionId, path: pathA })
  const { socket, send, target, owner } = await connect(opened)
  const closing = service.close({
    ...target,
    reason: 'move',
    expectedGeneration: owner.ownerGeneration,
    expectedFilePath: pathA,
  }, signal)
  const prepare = await message(socket)
  expect(prepare.type).toBe('editor-prepare-close')
  const cancel = message(socket)
  send('editor-command-result', {
    requestId: prepare.requestId, ok: true,
    result: { ...state, bound: true, filePath: pathB },
  })
  const cancelled = await cancel
  expect(cancelled.type).toBe('editor-cancel-close')
  send('editor-command-result', { requestId: cancelled.requestId, ok: true, result: { ...state, bound: true, filePath: pathB } })
  await expect(closing).rejects.toMatchObject({ code: 'INSTANCE_STALE' })
  expect(service.current.instances.has(target.editorInstanceId)).toBe(true)
})
