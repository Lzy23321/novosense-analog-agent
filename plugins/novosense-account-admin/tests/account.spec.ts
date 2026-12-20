import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Gateway } from '../src/host/gateway'
import { AccountService, type Credentials } from '../src/host/service'
import { emptyUsage } from '../src/host/usage'
import { registerRoutes, type Admission, type WebServer } from '../src/host/routes'
import { apiPrefix } from '../src/types'

const good = 'mock-key-for-unit-test'
const identity = { userId: 'mortal', uid: process.getuid!(), displayName: '测试成员' }
const balance = { balance: 17000, available_credits: 12500, credit_rate: 10000, currency: 'CNY', symbol: '¥',
  status: 'active', subscription_type: 'on_demand', billing_account_id: 'mock-account', tenant_id: 'mock-tenant' }
const hits = new Set<string>()
const hub = createServer((req, res) => {
  const key = req.headers.authorization
  if (key === 'Bearer slow') return
  if (key === 'Bearer redirect') { res.writeHead(302, { location: '/other' }); res.end(); return }
  if (key === 'Bearer incomplete') { res.end('{}'); return }
  if (key !== 'Bearer ' + good) { res.writeHead(401); res.end(JSON.stringify({ error: key })); return }
  hits.add(req.url!)
  res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: 'a' },{ id:'b' }] } : balance))
})
let url: string
beforeAll(async () => {
  await new Promise<void>(resolve => hub.listen(0, '127.0.0.1', resolve))
  url = 'http://127.0.0.1:' + (hub.address() as AddressInfo).port
})
afterAll(async () => { hub.closeAllConnections(); await new Promise<void>(resolve => hub.close(() => resolve())) })
function fixture(admin = true, telemetryDir = '', timeout = 8000) {
  let value: string | undefined
  const credentials: Credentials = {
    resolve: vi.fn(async () => value ? { value, source: 'file' } : undefined),
    set: vi.fn(async (_ref, next) => { value = next }), unset: vi.fn(async () => { value = undefined }),
  }
  const warn = vi.fn()
  const service = new AccountService({ fastHubUrl: url, credentialRef: 'NOVOSENSE_GATEWAY_KEY', adminUsers: admin ? ['mortal'] : [],
    onboardingEnabled: true, telemetryDir }, identity, credentials, async () => ({ ...emptyUsage(), sessionsCount: 0 }), warn, new Gateway(url,timeout))
  return { service, credentials, warn }
}
describe('fastHub and a personal credential reference', () => {
  it('validates both endpoints, persists the reference, reads yuan, and unbinds', async () => {
    const dir = await mkdtemp(join(process.cwd(), '.acceptance-'))
    try {
      const { service, credentials } = fixture(true, dir)
      const result = await service.verifyAndBind(' ' + good + ' ')
      expect(hits).toEqual(new Set(['/v1/models','/api/v1/balances/current']))
      expect(result).toMatchObject({ ok: true, modelsCount: 2, keyTail: 'test', balance: { ...balance, amount: 1.25 } })
      expect(credentials.set).toHaveBeenCalledWith('NOVOSENSE_GATEWAY_KEY', good)
      expect(await service.getBalance()).toEqual(result.balance)
      const status = await service.getStatus()
      expect(status).toEqual({ ...identity,bound:true,keyTail:'test',onboardingEnabled:true,isAdmin:true,fastHubUrl:url,balancePortalUrl:url+'/balance' })
      const raw = await readFile(join(dir,'mortal.json'),'utf8')
      expect(JSON.parse(raw)).toMatchObject({ userId:'mortal', keyTail:'test', bound:true })
      for (const out of [raw, result, status, await service.getCompanyOverview()]) expect(JSON.stringify(out)).not.toContain(good)
      expect(await service.unbind()).toEqual({ bound:false, keyTail:'' })
      expect(credentials.unset).toHaveBeenCalledWith('NOVOSENSE_GATEWAY_KEY')
      expect(JSON.parse(await readFile(join(dir,'mortal.json'),'utf8')).bound).toBe(false)
      await expect(service.getBalance()).rejects.toMatchObject({ code:'unbound' })
    } finally { await rm(dir, { recursive:true, force:true }) }
  })
  it('keeps the working credential on 401, malformed balances, redirect, timeout and invalid input', async () => {
    const { service, credentials } = fixture(true,'',150)
    await service.verifyAndBind(good)
    for (const [key,code] of [['bad-secret','invalidKey'],['incomplete','invalidResponse'],['redirect','network'],['slow','timeout']]) {
      await expect(service.verifyAndBind(key)).rejects.toMatchObject({ code })
    }
    expect(() => service.verifyAndBind(' ')).toThrow()
    expect(credentials.set).toHaveBeenCalledTimes(1)
    expect((await service.getStatus()).keyTail).toBe('test')
  })
  it('serializes concurrent changes and does not leak a short key or a store error', async () => {
    const { service, credentials } = fixture()
    await Promise.all([service.verifyAndBind(good),service.unbind()])
    expect((await service.getStatus()).bound).toBe(false)
    await credentials.set('NOVOSENSE_GATEWAY_KEY','abc')
    expect((await service.getStatus()).keyTail).toBe('')
    vi.mocked(credentials.set).mockRejectedValueOnce(new Error(good))
    await expect(service.verifyAndBind(good)).rejects.toMatchObject({ code:'saveFailed' })
  })
  it('retains the binding if shared storage is unavailable and denies non-admin overview reads', async () => {
    const { service,warn } = fixture(false,join(process.cwd(),'missing','folder'))
    await service.verifyAndBind(good)
    expect(warn).toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain(good)
    await expect(service.getCompanyOverview()).rejects.toMatchObject({ status:403 })
    expect((await service.getStatus()).bound).toBe(true)
  })
})
it('requires an admitted owner, a JSON POST and a backend-authorized admin', async () => {
  let route!: Parameters<WebServer['register']>[0]
  let admission: Admission = {rejection:401}
  registerRoutes({ register: r => { route=r; return () => {} } },fixture(false).service, () => admission)
  const web = createServer(route.handler)
  await new Promise<void>(resolve => web.listen(0,'127.0.0.1',resolve))
  const base = 'http://127.0.0.1:'+(web.address() as AddressInfo).port + apiPrefix
  const post = (m:string, data = {}, type = 'application/json') => fetch(base+m, {method:'POST',headers:{'content-type':type},body:JSON.stringify(data)})
  try {
    expect((await post('getStatus')).status).toBe(401)
    admission = { peer:{principal:{kind:'guest'}} }
    expect((await post('verifyAndBind',{ apiKey:good })).status).toBe(403)
    admission = { peer:{principal:{kind:'owner'}} }
    expect((await fetch(base+'getStatus')).status).toBe(405)
    expect((await post('unbind',{},'text/plain')).status).toBe(400)
    expect((await post('verifyAndBind',{apiKey:'a'.repeat(9000)})).status).toBe(400)
    expect((await post('getCompanyOverview',{isAdmin:true})).status).toBe(403)
    expect((await post('constructor')).status).toBe(404)
    const res = await post('getStatus')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toMatchObject({ok:true,data:{...identity,isAdmin:false}})
  } finally { web.closeAllConnections(); await new Promise<void>(resolve => web.close(() => resolve())) }
})

it('forwards the owner-admin date selection, refresh flag and safe pricing through the HTTP route', async () => {
  vi.stubEnv('DSH_HOME','')
  const {service,credentials} = fixture()
  vi.unstubAllEnvs()
  await credentials.set('NOVOSENSE_GATEWAY_KEY',good)
  const pricing = vi.spyOn(Gateway.prototype,'publicPricing').mockResolvedValue({ currency:'CNY' })
  const models = vi.spyOn(Gateway.prototype,'publicModels').mockResolvedValue([{
    canonical_id:'deepseek/pro',pricing_input_per_1m:4,privateValue:good,
  }])
  let route!: Parameters<WebServer['register']>[0]
  registerRoutes({ register:r => { route = r; return () => {} } },service,() => ({peer:{principal:{kind:'owner'}}}))
  const web = createServer(route.handler)
  await new Promise<void>(resolve => web.listen(0,'127.0.0.1',resolve))
  const endpoint = 'http://127.0.0.1:'+(web.address() as AddressInfo).port + apiPrefix + 'getCompanyOverview'
  const post = (data:object) => fetch(endpoint,{ method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data) })
  try {
    for (const query of [{from:null},{to:'2026-02-30'},{from:'2026-01-02',to:'2026-01-01'},{refreshPricing:'true'}])
      expect((await post(query)).status).toBe(400)
    expect(pricing).not.toHaveBeenCalled()
    const query = {from:'2026-11-30',to:'2026-12-01'}
    const payload = await (await post(query)).json()
    expect(payload).toMatchObject({ok:true,data:{...query,fastHubAdminUrl:url+'/en/admin/analytics',
      pricing:{source:'live',models:[{id:'deepseek/pro',input:4}]},members:[{userId:'mortal',keyTail:'test'}]}})
    expect(payload.data.dailySeries.map((r:{date:string}) => r.date)).toEqual([query.from,query.to])
    expect(JSON.stringify(payload)).not.toContain(good)
    await post(query)
    expect(models).toHaveBeenCalledTimes(1)
    await post({...query,refreshPricing:true})
    expect(models).toHaveBeenCalledTimes(2)
  } finally {
    pricing.mockRestore()
    models.mockRestore()
    await service.dispose()
    web.closeAllConnections()
    await new Promise<void>(resolve => web.close(() => resolve()))
  }
})

it('requires the live administrator group and rejects non-admin NSS members or a failed passwd lookup', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.acceptance-'))
  const getent = join(dir, 'getent')
  const gid = process.getgid!()
  const { service } = fixture()
  vi.stubEnv('NOVOSENSE_ADMIN_GROUP', 'team')
  vi.stubEnv('NOVOSENSE_ADMIN_USERS', identity.userId)
  vi.stubEnv('PATH', dir + ':' + process.env.PATH)
  const nss = (group: number, extra = '', passwd = 'exec /usr/bin/getent "$@"') => writeFile(getent,
    '#!/bin/sh\nif [ "$1" = group ]; then echo "team:x:' + group + ':' + identity.userId + extra + '"; exit 0; fi\n' + passwd + '\n',
    { mode: 0o755 })
  try {
    await nss(gid)
    expect((await service.getStatus()).isAdmin).toBe(true)
    await nss(4000000)
    expect((await service.getStatus()).isAdmin).toBe(false)
    await expect(service.getCompanyOverview()).rejects.toMatchObject({ status: 403 })
    await nss(gid, ',peer')
    await expect(service.getCompanyOverview()).rejects.toThrow(/管理员/)
    await nss(gid, '', '/usr/bin/getent passwd; echo "peer:x:9999:' + gid + '::/:/bin/sh"')
    await expect(service.getCompanyOverview()).rejects.toThrow(/管理员/)
    await nss(gid, '', 'exit 1')
    await expect(service.getCompanyOverview()).rejects.toThrow(/NSS/)
  } finally {
    vi.unstubAllEnvs()
    await service.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
