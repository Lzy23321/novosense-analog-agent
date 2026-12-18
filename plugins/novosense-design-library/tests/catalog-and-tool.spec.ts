import { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.ts'
import { bindingDomainSpec, createBindingStore } from '../src/host/binding-store.ts'
import type { CatalogSession } from '../src/host/catalog-service.ts'
import { apiPrefix, type WebServer } from '../src/host/routes.ts'
import type { BindingRecord } from '../src/shared/types.ts'

let fixture: string
let alpha: string
let beta: string
const cleanup: Array<() => Promise<unknown>> = []
beforeEach(async () => {
  fixture = await mkdtemp('/tmp/novosense-catalog-')
  alpha = join(fixture, 'alpha')
  beta = join(fixture, 'beta')
  for (const [name, root] of [['alpha', alpha], ['beta', beta]]) {
    await mkdir(join(root, name, 'Cell/schematic'), { recursive: true })
    await writeFile(join(root, name, 'Cell/schematic/sch.oa'), 'view')
    await writeFile(join(root, 'cds.lib'), 'DEFINE ' + name + ' ' + name + '\n')
  }
})
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  await rm(fixture, { recursive: true, force: true })
})

interface Section { name: string; text: string }
interface PromptAssembly { sections: Section[] }
interface PromptContext { session?: CatalogSession; signal?: AbortSignal }

async function setup() {
  const ctx = new Context()
  const startSession = { id: 'session-alpha', header: { cwd: alpha } }
  const coldSession = { id: 'session-beta', header: { cwd: beta } }
  const bindings = new Map<string, BindingRecord>()
  const close = vi.fn(async () => {})
  const open = vi.fn(async (spec: typeof bindingDomainSpec) => {
    expect(spec.name).toMatch(/^[a-z][a-z0-9_]*$/)
    return {
      close,
      table: () => ({
        get: (id: string) => bindings.get(id),
        put: async (id: string, value: BindingRecord) => {
          expect(id).toMatch(/^[a-zA-Z0-9_-]+$/)
          bindings.set(id, value)
        },
        delete: async (id: string) => bindings.delete(id),
      }),
    }
  })
  const workingDirectory = vi.fn(() => alpha)
  const sessionStat = vi.fn(async (id: string) => id === coldSession.id ? coldSession : undefined)
  let route: Parameters<WebServer['register']>[0] | undefined
  let tool: ToolDefinition | undefined
  let section: { name: string; text: (ctx: PromptContext) => string } | undefined
  const admission = vi.fn((req: IncomingMessage) => {
    if (req.headers.host !== 'localhost:4567' || req.headers.origin !== 'http://localhost:4567') return { rejection: 403 }
    if (req.headers.cookie !== 'session=valid') return { rejection: 401 }
    return { peer: 'browser' }
  })

  ctx.provide('sessions', { get: (id: string) => id === startSession.id ? startSession : undefined })
  ctx.provide('workingDirectory', { get: workingDirectory })
  ctx.provide('sessionPersistence', { stat: sessionStat })
  ctx.provide('workspaceRegistry', {
    list: () => [{ id: 'workspace-alpha', path: alpha, sessionIds: [startSession.id] }],
    resolveByPath: async (path: string) => path === beta ? { id: 'workspace-beta', path: beta } : undefined,
  })
  ctx.provide('storageDomain', { open })
  ctx.provide('webServer', { register(value: typeof route) { route = value; return () => { route = undefined } } })
  ctx.provide('tools', { register(value: ToolDefinition) { tool = value; return () => { tool = undefined } } })
  ctx.provide('systemPrompt', { section(value: typeof section) { section = value; return () => { section = undefined } } })
  ctx.provide('connection', { admit: admission })
  ctx.provide('connection.authentication', {})
  const fiber = ctx.plugin(plugin)
  cleanup.push(() => fiber.dispose())
  await fiber
  await vi.waitFor(() => expect(route).toBeDefined())
  expect(ctx.get('clvCatalog')).toBeDefined()

  const server = createServer((req, res) => {
    if (route) void route.handler(req, res)
    else res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(async () => { server.close(); await once(server, 'close') })
  const port = (server.address() as { port: number }).port

  // Node's fetch may normalize Host. The fence checks what reaches the server.
  const call = async (method: string, payload: unknown, init: { headers?: Record<string, string>; method?: 'POST' | 'GET' } = {}) => {
    const { request } = await import('node:http')
    const result = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const client = request({
        hostname: '127.0.0.1', port, path: apiPrefix + '/' + method, method: init.method ?? 'POST',
        headers: { host: 'localhost:4567', origin: 'http://localhost:4567', cookie: 'session=valid', ...init.headers },
      }, res => {
        let reply = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { reply += chunk })
        res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(reply) }))
      })
      client.on('error', reject)
      client.end(init.method === 'GET' ? undefined : JSON.stringify(payload))
    })
    return result
  }

  const prompt = async (session: CatalogSession) => {
    const assemble = ctx.waterfall as unknown as (
      event: string, initial: PromptAssembly, context: PromptContext, next: () => Promise<PromptAssembly>
    ) => Promise<PromptAssembly>
    const initial = { sections: [{ name: section!.name, text: section!.text({ session }) }] }
    return (await assemble.call(ctx, 'system-prompt/assemble', initial, { session }, async () => initial)).sections[0].text
  }
  const execute = (args: unknown, session = startSession, signal = new AbortController().signal) =>
    tool!.execute(args, { agent: { session }, signal } as unknown as ToolRunContext)

  return { ctx, fiber, call, execute, prompt, tool: () => tool, close, open, bindings, admission, sessionStat,
    startSession, coldSession, getRoute: () => route }
}

describe('DSH host plugin', () => {
  it('registers a fenced route, and shares the binding with the read-only tool and prompt section', async () => {
    const host = await setup()
    expect(host.getRoute()).toMatchObject({ auth: 'anonymous', kind: 'prefix', path: apiPrefix })
    expect(await host.prompt(host.coldSession)).toBe('')
    const id = { sessionId: host.startSession.id }
    const coldId = { sessionId: host.coldSession.id }

    for (const headers of <Record<string, string>[]>[{ host: 'foreign.test' }, { origin: 'http://foreign.test' }, { cookie: '' }]) {
      expect((await host.call('workspace.status', id, { headers })).status).toBe(403)
    }
    expect(host.admission).toHaveBeenCalledTimes(3)
    expect((await host.call('workspace.status', id, { method: 'GET' })).status).toBe(405)
    expect((await host.call('constructor', id)).status).toBe(404)
    expect((await host.call('workspace.status', { sessionId: 'unknown', cwd: beta })).status).toBe(404)
    expect((await host.call('workspace.scan', id)).body.data.candidates).toEqual([{ path: join(alpha, 'cds.lib'), relativePath: 'cds.lib' }])
    await symlink(join(beta, 'cds.lib'), join(alpha, 'escape.lib'))
    expect((await host.call('workspace.bind', { ...id, cdsLibPath: 'escape.lib' })).status).toBe(400)
    expect((await host.call('workspace.bind', { ...id, cdsLibPath: 'cds.lib', cwd: beta })).body.data).toMatchObject({
      state: 'bound', workspaceId: 'workspace-alpha', workspaceRoot: alpha,
    })
    expect(host.open).toHaveBeenCalledTimes(1)
    expect(await host.execute({ action: 'status' })).toMatchObject({ state: 'bound', designLibraries: 1 })
    const summary = await host.prompt(host.startSession)
    expect(summary).toBe(`当前工作区已绑定 Virtuoso cds.lib：${JSON.stringify(join(alpha, 'cds.lib'))}` +
      '（1 个设计库，0 个参考库；设计库："alpha"）。请使用 virtuoso_design_library 解析本工作区中的 @clv[lib/cell/view] 引用。')
    expect(host.tool()!.description).toContain('解析 CLV 引用')
    expect(host.tool()!.parameters).toMatchObject({ properties: {
      library: { description: expect.stringContaining('list_cells 和 list_views 必填') },
      include_invisible: { description: expect.stringContaining('cds.lib 中标记为 Invisible 的库') },
    } })
    expect((await host.call('workspace.status', { ...coldId, cwd: alpha })).body.data.state).toBe('unbound')
    expect(host.sessionStat).toHaveBeenCalledWith(host.coldSession.id, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(await host.execute({ action: 'status' }, host.coldSession)).toEqual({ state: 'unbound' })

    const result = await host.execute({ action: 'list_cells', library: 'alpha', limit: 1 })
    expect(result).toMatchObject({ total: 1, items: [{ kind: 'cell', label: 'alpha/Cell' }] })
    expect(host.tool()!.output.render({}, result as never)).toEqual([expect.objectContaining({ text: expect.stringContaining('alpha/Cell') })])
    await expect(host.execute({ action: 'list_views', library: 'alpha', cell: 'Cell' })).resolves.toMatchObject({
      items: [{ label: 'alpha/Cell/schematic' }],
    })
    await expect(host.execute({ action: 'list_cells', library: 'alpha' }, host.coldSession)).rejects.toThrow('no bound cds.lib')
    await expect(host.execute({ action: 'unbind' })).rejects.toThrow()
    await expect(host.execute({ action: 'search', limit: 101 })).rejects.toThrow()
    await expect(host.execute({ action: 'status' }, host.startSession, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(host.bindings.size).toBe(1)

    await Promise.all([
      host.call('workspace.updatePrefs', { ...id, pinnedLibraries: ['alpha'] }),
      host.call('workspace.updatePrefs', { ...id, showInvisible: true }),
    ])
    expect((await host.call('catalog.refresh', id)).body.data.binding).toMatchObject({ pinnedLibraries: ['alpha'], showInvisible: true })
    expect((await host.call('catalog.cells', { ...id, library: 'alpha' })).body.data.cells).toHaveLength(1)
    expect((await host.call('catalog.views', { ...id, library: 'alpha', cell: 'Cell' })).body.data.views).toHaveLength(1)
    expect((await host.call('catalog.search', { ...id, query: 'alpha', kind: 'library' })).body.data.items).toHaveLength(1)
    expect((await host.call('workspace.unbind', id)).body.data.state).toBe('unbound')
    expect(await host.prompt(host.startSession)).toBe('')
    expect(host.bindings.size).toBe(0)
    const unregistered = { id: 'session-scratch', header: { cwd: fixture } }
    host.sessionStat.mockImplementation(async id => id === unregistered.id ? unregistered : undefined)
    await writeFile(join(fixture, 'cds.lib'), 'DEFINE temporary alpha/alpha')
    const temporary = await host.call('workspace.bind', { sessionId: unregistered.id, cdsLibPath: 'cds.lib' })
    expect(temporary.body.data.workspaceId).toMatch(/^path_[a-f0-9]{64}$/)
    expect(host.bindings.has(temporary.body.data.workspaceId)).toBe(true)

    await host.fiber.dispose()
    expect(host.getRoute()).toBeUndefined()
    expect(host.tool()).toBeUndefined()
    expect(host.ctx.get('clvCatalog')).toBeUndefined()
    expect(host.close).toHaveBeenCalledTimes(1)
  })

  it('reuses the bound catalog for 45 seconds and reparses immediately on manual refresh', async () => {
    const host = await setup()
    const id = { sessionId: host.startSession.id }
    const path = join(alpha, 'cds.lib')
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    try {
      expect((await host.call('workspace.bind', { ...id, cdsLibPath: path })).body.data.libraries[0].name).toBe('alpha')
      await writeFile(path, 'DEFINE renamed alpha')
      now.mockReturnValue(now() + 44_999)
      expect((await host.call('workspace.status', id)).body.data.libraries[0].name).toBe('alpha')
      now.mockReturnValue(now() + 2)
      expect((await host.call('workspace.status', id)).body.data).toMatchObject({
        libraries: [{ name: 'renamed' }], indexStatus: { indexing: true },
      })
      await writeFile(path, 'DEFINE manual alpha')
      expect((await host.call('catalog.refresh', id)).body.data.libraries[0].name).toBe('manual')
    } finally {
      now.mockRestore()
    }
  })

  it('returns unresolved host variables literally in library listings and search', async () => {
    vi.stubEnv('MY_SECRET_TOKEN', 'private-test-value')
    try {
      const host = await setup()
      await writeFile(join(alpha, 'cds.lib'), 'DEFINE unresolved "$MY_SECRET_TOKEN/lib"')
      const binding = await host.call('workspace.bind', { sessionId: host.startSession.id, cdsLibPath: 'cds.lib' })
      expect(binding.body.data.libraries[0].available).toBe(false)
      for (const action of ['list_libraries', 'search']) {
        const result = await host.execute({ action, query: 'unresolved' })
        expect(result).toMatchObject({ items: [{ path: join(alpha, '$MY_SECRET_TOKEN/lib') }] })
        expect(JSON.stringify(host.tool()!.output.render({}, result as never))).not.toContain('private-test-value')
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('persists independent JSON records when the storage domain is absent', async () => {
    const profile = join(fixture, 'profile')
    const record: BindingRecord = { workspaceId: 'a', workspaceRoot: alpha, cdsLibPath: join(alpha, 'cds.lib'),
      envOverrides: {}, pinnedLibraries: [], showInvisible: false, updatedAt: 1 }
    await createBindingStore(undefined, profile).put(record)
    const reopened = createBindingStore(undefined, profile)
    expect(await reopened.get('a')).toEqual(record)
    expect(await reopened.get('b')).toBeUndefined()
    await reopened.delete('a')
    expect(await reopened.get('a')).toBeUndefined()
  })
})
