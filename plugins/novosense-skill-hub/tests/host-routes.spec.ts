import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { ROUTE_PREFIX } from '../src/shared/constants'
import { SkillHub } from '../src/host/workflow'
import { registerRoutes, type Admission } from '../src/host/routes'
import { registerProviders, type SkillRegistry } from '../src/host/provider'

let root: string, hub: SkillHub, cleanups: (() => void | Promise<void>)[]
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nsh-routes-'))
  hub = new SkillHub({ sharedSkillsDir: join(root, 'company'), dshHome: join(root, 'home'), pollIntervalMs: 1000 })
  cleanups = []
})
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  await rm(root, { recursive: true, force: true })
})
async function server(admit: (req: IncomingMessage) => Admission) {
  let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
  const http = createServer((req,res) => handler ? void handler(req,res) : res.end())
  const unregister = registerRoutes({ registerUpgrade(route) {
    expect(route.path).toBe('/' + ROUTE_PREFIX + '/ws')
    expect(route).not.toHaveProperty('auth')
    http.on('upgrade', (req, socket, head) => {
      const verdict = admit(req)
      route.handler(req, socket, head, 'peer' in verdict ? {
        principal: verdict.peer.principal, signal: verdict.peer.signal ?? new AbortController().signal,
      } : undefined)
    })
    return () => { http.removeAllListeners('upgrade') }
  }, register(route) {
    expect(route.path).toBe('/' + ROUTE_PREFIX)
    handler = route.handler
    return () => { handler = undefined }
  } }, hub, admit, err => { throw err })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  cleanups.push(async () => { unregister(); http.closeAllConnections(); await new Promise<void>(resolve => http.close(() => resolve())) })
  const address = http.address()
  if (!address || typeof address === 'string') throw Error()
  return { unregister, url: 'http://127.0.0.1:' + address.port + '/' + ROUTE_PREFIX + '/' }
}
it('全部 HTTP 读写端点均先调用原生鉴权', async () => {
  const admit = vi.fn(() => ({ rejection: 401 }))
  const { url } = await server(admit)
  const routes = ['snapshot','detail','file','submission','ws','toggle','submit','review/approve','review/reject','admin/tier','admin/restore-prev','delete','admin/unpublish','export','import','project-binding','admin/publish-project','admin/initialize-project']
  for (const path of routes) {
    const res = await fetch(url + path, { method: routes.indexOf(path) < 5 ? 'GET' : 'POST' })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: expect.any(String) })
  }
  expect(admit).toHaveBeenCalledTimes(routes.length)
})
it('返回客户端约定的 JSON 结构，检查访客、错误方法、参数与请求体大小', async () => {
  const { url } = await server(req => ({ peer: { principal: { kind: req.headers['x-test-guest'] ? 'guest' : 'owner' } } }))
  expect((await fetch(url + 'snapshot', { headers: { 'x-test-guest': '1' } })).status).toBe(403)
  const snapshot = await (await fetch(url + 'snapshot?cwd=' + encodeURIComponent(root))).json()
  expect(snapshot).toMatchObject({ revision: 0, context: { cwd: root }, identity: { username: userInfo().username } })
  expect((await fetch(url + 'detail?scope=corporate&name=ns-index')).status).toBe(200)
  expect((await fetch(url + 'file?scope=corporate&name=ns-index&relPath=SKILL.md')).status).toBe(200)
  expect((await fetch(url + 'file?scope=corporate&name=ns-index&relPath=../file')).status).toBe(400)
  expect((await fetch(url + 'snapshot', { method: 'POST' })).status).toBe(405)
  expect((await fetch(url + 'missing')).status).toBe(404)
  const post = (path: string, body: string) => fetch(url + path, { method:'POST', headers: { 'Content-Type':'application/json' }, body })
  expect((await post('toggle','broken')).status).toBe(400)
  expect((await post('toggle','[]')).status).toBe(400)
  expect((await post('toggle','x'.repeat(20000))).status).toBe(413)
  const res = await post('toggle', JSON.stringify({ scope:'corporate',name:'ns-skill-creator-lite',enabled:false,cwd:root }))
  expect(await res.json()).toEqual({ ok:true,enabled:false,revision:1 })
})
it('同名导入返回明确业务码，私有删除和共享下线分别检查权限', async () => {
  const { url } = await server(() => ({ peer: { principal: { kind: 'owner' } } }))
  const post = (path: string, body: object) => fetch(url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, cwd: root }),
  })
  const path = join(root, 'home/skills/sample')
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'SKILL.md'), '---\nname: sample\ndescription: 示例\n---\n正文')
  const data = { ...await hub.export('global-personal', 'sample', root), target: 'workspace-personal' }
  expect((await post('import', data)).status).toBe(200)
  const duplicate = await post('import', data)
  expect(duplicate.status).toBe(409)
  expect(await duplicate.json()).toEqual({ error: '目标位置已存在同名技能，未覆盖原内容', code: 'alreadyExists' })
  expect((await post('delete', { scope: data.target, name: 'sample' })).status).toBe(200)
  for (const scope of ['corporate', 'project']) {
    expect((await post('delete', { scope, name: 'sample' })).status).toBe(403)
  }
  const shared = { scope: 'corporate', name: 'ns-sample' }
  vi.stubEnv('NOVOSENSE_ADMIN_USERS', '')
  expect((await post('admin/unpublish', shared)).status).toBe(403)
  vi.stubEnv('NOVOSENSE_ADMIN_USERS', userInfo().username)
  const protectedEntry = await post('admin/unpublish', { ...shared, name: 'ns-index' })
  expect(protectedEntry.status).toBe(403)
  expect(await protectedEntry.json()).toMatchObject({ code: 'protectedSkill', error: expect.stringContaining('内置入口') })
  const live = join(root, 'company/current/ns-sample')
  await mkdir(live, { recursive: true })
  await writeFile(join(live, 'SKILL.md'), '---\nname: ns-sample\ndescription: 示例\n---\n正文')
  expect(await (await post('admin/unpublish', shared)).json()).toEqual({ ok: true, name: 'ns-sample', revision: 3 })
})
it('项目绑定限原生 owner POST，返回可本地化的校验错误并通知变更', async () => {
  const { url } = await server(req => ({ peer: { principal: { kind: req.headers['x-test-guest'] ? 'guest' : 'owner' } } }))
  const post = (path: string, guest = false) => fetch(url + 'project-binding', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(guest ? { 'x-test-guest': '1' } : {}) },
    body: JSON.stringify({ action: 'set', path, cwd: root }),
  })
  expect((await fetch(url + 'project-binding')).status).toBe(405)
  const skills = join(root, 'skills')
  await mkdir(skills)
  expect((await post(skills, true)).status).toBe(403)
  expect(await (await post('/tmp')).json()).toMatchObject({ code: 'projectConflict' })
  expect(await (await post(skills)).json()).toEqual({ ok: true, path: skills, revision: 1 })
})
it('WS 使用 DSH 默认认证，仅允许有效 owner，拒绝缺失、访客和过期身份', async () => {
  let verdict: Admission = { rejection: 401 }
  const { url } = await server(() => verdict)
  for (const next of [verdict, { peer: { principal: { kind: 'guest' } } },
    { peer: { principal: { kind: 'owner' }, signal: AbortSignal.abort() } }]) {
    verdict = next
    const socket = new WebSocket(url + 'ws')
    const [error] = await once(socket, 'error')
    expect(error.message).toContain('403')
  }
})
it('WS 只发送版本号，身份撤销与卸载关闭现存连接并释放订阅', async () => {
  let identity = new AbortController()
  const { url, unregister } = await server(() => ({ peer: { principal: { kind: 'owner' }, signal: identity.signal } }))
  expect((await fetch(url + 'events')).status).toBe(404)
  expect((await fetch(url + 'ws')).status).toBe(204)
  const first = new WebSocket(url + 'ws')
  const next = async (ws: WebSocket) => JSON.parse(String((await once(ws, 'message'))[0]))
  expect(await next(first)).toEqual({ revision: 0 })
  const change = next(first)
  hub.notify()
  expect(await change).toEqual({ revision: 1 })
  const revoked = once(first, 'close')
  identity.abort()
  expect((await revoked)[0]).toBe(4403)
  identity = new AbortController()
  const clients = [new WebSocket(url + 'ws'), new WebSocket(url + 'ws')]
  expect(await Promise.all(clients.map(next))).toEqual([{ revision: 1 }, { revision: 1 }])
  const closed = Promise.all(clients.map(ws => once(ws, 'close')))
  unregister()
  await closed
  expect(hub.changes.size).toBe(0)
})
it('Provider 分层、按需调用策略、个人过滤、清单变更与卸载', async () => {
  const project = join(root,'project','skills'), cwd = join(root,'project/user/alice')
  const corp = join(root,'company','current')
  async function skill(base: string, name: string, tier: string) {
    await mkdir(join(base,name),{recursive:true})
    await writeFile(join(base,name,'SKILL.md'), '---\nname: ' + name + '\ndescription: 示范\nmetadata: {tier: ' + tier + '}\n---\n详细步骤')
  }
  await skill(corp,'ns-demo','catalog'); await skill(project,'demo','direct')
  type Factory = Parameters<SkillRegistry['registerProvider']>[0]
  const registered = new Map<string, ReturnType<Factory>>()
  const invalidate = vi.fn(), intervals = vi.spyOn(global, 'setInterval')
  const dispose = registerProviders({ registerProvider(factory) {
    const ctrl = new AbortController()
    const provider = factory({ signal:ctrl.signal, invalidate })
    registered.set(provider.name,provider)
    return () => { ctrl.abort(); registered.delete(provider.name) }
  } }, hub, e => { throw e })
  cleanups.push(() => { dispose(); intervals.mockRestore() })
  const corpProvider = registered.get('novosense-skill-hub-corporate')!
  const projectProvider = registered.get('novosense-skill-hub-project')!
  expect(await projectProvider.list({ cwd:root })).toEqual([])
  expect(intervals).not.toHaveBeenCalled()
  expect((await projectProvider.list({ cwd }))[0]).toMatchObject({ name:'demo', rank:50, invocation:{modelInvocable:true,userInvocable:true} })
  const list = await corpProvider.list({ cwd })
  const demo = list.find(s => s.name === 'ns-demo')!
  expect(demo.invocation).toEqual({ modelInvocable:false,userInvocable:true })
  expect((await corpProvider.get(demo, { cwd }))?.content).toBe('详细步骤')
  const index = list.find(s => s.name === 'ns-index')!
  expect((await corpProvider.get(index, { cwd }))?.content).toContain(join(corp, 'ns-demo/SKILL.md'))
  await writeFile(join(root,'company/registry.json'),'[]')
  await vi.waitFor(() => expect(invalidate).toHaveBeenCalled(), { timeout:2500, interval:100 })
  await hub.toggle({ scope:'corporate',name:'ns-demo',enabled:false,cwd })
  expect(await corpProvider.get(demo, { cwd })).toBeUndefined()
  expect((await corpProvider.get(index, { cwd }))?.content).not.toContain('/ns-demo')
  dispose()
  expect(hub.invalidators.size).toBe(0)
  expect(registered.size).toBe(0)
})

it('仅打开面板也能监听，默认每 60 秒检查实际目录及回执，卸载释放定时器', async () => {
  vi.stubEnv('NOVOSENSE_PROJECT_SKILLS_DIR', '')
  const company = join(root, 'company'), project = join(root, 'project')
  const live = join(company, 'current/ns-demo'), shared = join(project, 'env/novalab/skills/demo')
  for (const path of [live, join(project, 'env'), join(project, 'user')]) await mkdir(path, { recursive: true })
  await writeFile(join(project, 'env/project.lib'), '')
  hub = new SkillHub({ sharedSkillsDir: company, dshHome: join(root, 'home') })
  await hub.projectBinding({ action: 'set', path: project, cwd: root })
  const invalidate = vi.fn()
  const timers = new Map<() => Promise<void>, number>()
  const interval = vi.spyOn(global, 'setInterval').mockImplementation(((fn: () => Promise<void>, delay: number) => {
    timers.set(fn, delay)
    return { unref() {} }
  }) as typeof setInterval)
  const dispose = registerProviders({ registerProvider(factory) {
    const ctrl = new AbortController()
    factory({ signal: ctrl.signal, invalidate })
    return () => ctrl.abort()
  } }, hub, e => { throw e })
  cleanups.push(() => { dispose(); interval.mockRestore() })
  await hub.snapshot(root)
  await hub.snapshot(root)
  expect([...timers.values()]).toEqual([60000, 60000])
  const poll = async () => {
    for (const run of timers.keys()) await run()
  }
  await poll()
  expect(invalidate).not.toHaveBeenCalled()
  await mkdir(shared, { recursive: true })
  await poll()
  expect(invalidate).toHaveBeenCalledOnce()
  invalidate.mockClear()
  await rm(live, { recursive: true })
  await rm(shared, { recursive: true })
  await poll()
  expect(invalidate).toHaveBeenCalledTimes(2)
  await mkdir(join(company, '.reviews'))
  await poll()
  expect(invalidate).toHaveBeenCalledTimes(3)
  await poll()
  expect(invalidate).toHaveBeenCalledTimes(3)
  const queue = join(project, 'env/novalab/skills-submissions')
  await mkdir(queue)
  await poll()
  expect(invalidate).toHaveBeenCalledTimes(4)
  await writeFile(join(queue, 'member.submission.json'), '{}')
  await mkdir(join(root, 'skills-submissions'))
  await poll()
  expect(invalidate).toHaveBeenCalledTimes(6)
  dispose()
  expect(hub.observers.size).toBe(0)
  await mkdir(live)
  await poll()
  expect(invalidate).toHaveBeenCalledTimes(6)
})
