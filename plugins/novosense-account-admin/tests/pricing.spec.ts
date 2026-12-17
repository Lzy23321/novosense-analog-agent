import { afterEach, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Gateway } from '../src/host/gateway'
import { costCny, parseModels, priceFor, PricingStore } from '../src/host/pricing'
import { foldPriced, initial, projection, sumUsage, UsageSource, type JournalEvent } from '../src/host/usage'
import { overview, readMembers, writeSnapshot } from '../src/host/telemetry'
import { companyCsv, csvCell, period } from '../src/client/Overview'
import { range } from '../src/host/overview'
import { dayMs, dayOf } from '../src/dates'
import type { Pricing, Snapshot } from '../src/types'

const raw = {canonical_id:'deepseek/pro', aliases:['pro'], pricing_input_per_1m:4, pricing_output_per_1m:16,
  pricing_cache_read_per_1m:0.4, pricing_cache_write_per_1m:5, pricing_cache_write_1h_per_1m:null,
  pricing_cache_write_12h_per_1m:10, request_pricing_tiers:[
    {above_input_tokens:500000,input_per_1m:12},
    {above_input_tokens:272000,input_per_1m:8,output_per_1m:24,cache_read_per_1m:1,cache_write_per_1m:10},
  ]}
const now = Date.parse('2026-12-16T16:01:00Z')
const pricing: Pricing = {source:'live', currency:'CNY', syncedAt:new Date(now).toISOString(), models:parseModels([raw])}
const owner = {userId:'one',uid:process.getuid!(),displayName:'Test',bound:true,keyTail:'1234'}
const start = { type:'request/context', time:now, seq:0, data:{model:'novosense-fasthub-chat/deepseek/pro'} }
function step(seq:number,time:number,inputTokens:number): JournalEvent {
  return { type:'assistant/message', time, seq, data:{step:seq,usage:{inputTokens,outputTokens:2,cacheReadTokens:4,cacheWriteTokens:1}} }
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('matches canonical IDs and unambiguous aliases, bills cache once and uses strict per-step thresholds', () => {
  const [m] = pricing.models
  for (const id of ['pro',raw.canonical_id,start.data.model,'adapter/pro']) expect(priceFor([m],id)).toBe(m)
  expect(priceFor([m,{...m,id:'other/pro'}],'pro')).toBeUndefined()
  const parts = {input:271995,output:2,cacheRead:4,cacheWrite:1}
  expect(costCny(m,parts)).toBe((271995*4+2*16+4*0.4+5)/1e6)
  expect(costCny(m,{...parts,input:271996})).toBe((271996*8+2*24+4+10)/1e6)
  expect(costCny(m,{...parts,input:500000})).toBe((500000*12+32+1.6+5)/1e6)
  expect(costCny(undefined,parts)).toBeNull()
  expect(costCny({...m,cacheRead:null},parts)).toBeNull()
  expect(costCny({...m,cacheRead:0},parts)).toBe((271995*4+32+5)/1e6)
})

it('fetches anonymously, coalesces refresh, persists mode 0600 and replays previous prices after offline restart', async () => {
  const dir = await mkdtemp(join(process.cwd(),'.acceptance-'))
  try {
    vi.useFakeTimers({toFake:['Date']})
    vi.setSystemTime(now)
    let input = 4, currency = 'CNY', offline = false
    const fetcher = vi.fn(async (url:string,init:RequestInit) => {
      if (offline) throw new Error('unreachable')
      return Response.json(url.endsWith('/pricing') ? {currency} : [{...raw,pricing_input_per_1m:input,apiKey:'secret'}])
    })
    vi.stubGlobal('fetch',fetcher)
    const gateway = new Gateway('https://example.test')
    const store = new PricingStore(gateway,dir)
    const [a,b] = await Promise.all([store.get(),store.get()])
    expect(a).toBe(b)
    expect(a.source).toBe('live')
    await store.get()
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['https://example.test/api/v1/public/pricing','https://example.test/api/v1/public/models'])
    for (const [,init] of fetcher.mock.calls) expect(init.headers).toBeUndefined()
    vi.setSystemTime(now+1000)
    input = 10
    expect((await store.get(true)).models[0].input).toBe(10)
    vi.setSystemTime(now+601001)
    currency = 'USD'
    expect((await store.get()).source).toBe('cache')
    expect(fetcher).toHaveBeenCalledTimes(6)
    const file = join(dir,'novosense-fasthub-pricing-cache.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readdir(dir)).toEqual(['novosense-fasthub-pricing-cache.json'])
    expect(await readFile(file,'utf8')).not.toContain('secret')
    offline = true
    const restart = new PricingStore(gateway,dir)
    expect(await restart.get()).toMatchObject({source:'cache',models:[{input:10}]})
    expect(restart.at(now)[0].input).toBe(4)
    const source = new UsageSource({listSessions:async () => [{header:{id:'test'}}],
      observeSession:async () => ({events:[start,step(1,now,100),step(2,now+2000,100)],inheritedEventCount:0,[Symbol.dispose](){}})},
      () => undefined,(s,e) => foldPriced(s,e,restart.at(e.time)))
    expect((await source.read(new AbortController().signal)).totalCostCny).toBeCloseTo((1400+2*(32+1.6+5))/1e6,10)
    expect((await new PricingStore(new Gateway('https://other.test'),dir).get()).source).toBe('unavailable')
  } finally { await rm(dir,{recursive:true,force:true}) }
})

it('reverses a revised step without mutating the checkpoint and counts unpriced steps separately', () => {
  expect(projection.stateVersion).toBeGreaterThan(1)
  const fold = (s:ReturnType<typeof initial>,e:JournalEvent) => foldPriced(s,e,pricing.models)
  const a = [start,step(1,now,100)].reduce(fold,initial())
  const b = fold(a,step(1,now,272000))
  expect(a.usage.totalInputTokens).toBe(105)
  expect(b.usage.totalInputTokens).toBe(272005)
  const c = foldPriced(b,step(2,now,100),[])
  expect(projection.stateSchema.parse(c)).toEqual(c)
  const row = {...owner,...sumUsage([c.usage],now)}
  const result = overview([row],now,{}, {...pricing,models:[]})
  const charge = (272000*8+48+4+10)/1e6
  expect(result.kpis).toMatchObject({estimatedCostCny:charge,totalTokens:272114,pricedTokens:272007,
    unpricedTokens:107,hasUnpriced:true,inputTokens:272100,outputTokens:4,cacheReadTokens:8,cacheWriteTokens:2})
  expect(result.dailySeries).toHaveLength(7)
  expect(result.dailySeries.at(-1)?.estimatedCostCny).toBe(charge)
  expect(result.modelBreakdown[0].priced).toBe(false)
  expect(result.members[0].modelDetails[0].estimatedCostCny).toBe(charge)
})

it('keeps 90 Shanghai days on disk, strips nested data and preserves cumulative totals and cost', async () => {
  const dir = await mkdtemp(join(process.cwd(),'.acceptance-'))
  try {
    let s = foldPriced(initial(),start,pricing.models)
    for (let i=0;i<=90;i++) s = foldPriced(s,step(i,now-(90-i)*dayMs,10),pricing.models)
    const row = {...owner,...s.usage,sessionsCount:1}
    Object.assign(row.dailyByModel![dayOf(now)][start.data.model],{apiKey:'secret'})
    await writeSnapshot(dir,row,now)
    const json = await readFile(join(dir,'one.json'),'utf8')
    expect(json).not.toContain('secret')
    const disk:Snapshot = JSON.parse(json)
    expect(Object.keys(disk.dailyByModel!)).toHaveLength(90)
    expect(Object.keys(disk.daily)).toHaveLength(91)
    expect(disk.totalInputTokens).toBe(91*15)
    expect(disk.totalOutputTokens).toBe(91*2)
    expect(disk.models[start.data.model]).toBe(91*17)
    expect(disk.totalCostCny).toBeCloseTo(91*(40+32+1.6+5)/1e6,10)
    expect(disk.dailyByModel![dayOf(now-90*dayMs)]).toBeUndefined()
  } finally { await rm(dir,{recursive:true,force:true}) }
})

it('splits midnight turns, counts distinct sessions and limits the selected period', () => {
  const s = [{...start,type:'turn/start',time:now-120000}, start,step(1,now,100),{...start,type:'turn/end',time:now}]
    .reduce((s,e) => foldPriced(s,e,pricing.models), initial())
  const row = {...owner,...sumUsage([s.usage,s.usage],now)}
  const today = overview([row],now,period('today',now),pricing)
  expect(today.members[0]).toMatchObject({activeMinutes:2,sessionsCount:2,totalTokens:214,mainModel:raw.canonical_id})
  expect(overview([row],now).members[0]).toMatchObject({activeMinutes:4,sessionsCount:2})
  const yesterday = overview([row],now,period('today',now-dayMs),pricing)
  expect(yesterday.members[0]).toMatchObject({activeMinutes:2,sessionsCount:2,totalTokens:0})
  expect(yesterday.members[0].lastActiveAt).toBe('2026-12-16T15:59:59.999Z')
  expect(period('month',now)).toEqual({from:'2026-12-01',to:'2026-12-17'})
  for (const from of ['2026-02-29','2026-1-01','2026-12-18','oops']) expect(() => range({from},now)).toThrow()
})

it('accepts old files and missing costs, avoids daily tiering and exports safe filtered CSV', async () => {
  const dir = await mkdtemp(join(process.cwd(),'.acceptance-'))
  try {
    const day = dayOf(Date.now())
    const old = {...owner,displayName:'  =x,"y"',sessionsCount:1,totalInputTokens:300005,totalOutputTokens:2,
      cacheReadTokens:4,cacheWriteTokens:1,activeMinutes:120,lastActiveAt:new Date().toISOString(),
      models:{pro:300007},daily:{[day]:300007},apiKey:'secret'}
    const another = {...old,userId:'two',dailyByModel:{[day]:{pro:{input:300000,output:2,cacheRead:4,cacheWrite:1,apiKey:'secret'}}}}
    for (const row of [old,another]) await writeSnapshot(dir,row as Snapshot)
    const rows = await readMembers(dir,{...old,userId:'admin'},() => { throw new Error('bad row') },async () => owner.uid)
    const result = overview(rows.slice(1),Date.now(),{from:day,to:day},pricing)
    expect(result.kpis.estimated).toBe(true)
    expect(result.kpis.estimatedCostCny).toBeCloseTo(2*(1200000+32+1.6+5)/1e6,10)
    expect(result.kpis.activeMinutes).toBe(0)
    expect(JSON.stringify(result)).not.toContain('secret')
    const text = companyCsv(result.members,k => k,'en',result)
    expect(text).toContain('"\'  =x,""y"""')
    expect(text).toContain('"300000","2","4","1"')
    expect(text).toContain('"1.2000386"')
    expect(text).toContain(day)
    expect(text).not.toContain('secret')
    for (const v of ['+1','-1','@a','\tbad','\rheader']) expect(csvCell(v)).toMatch(/^"'/)
  } finally { await rm(dir,{recursive:true,force:true}) }
})

it('caps oversized gateway JSON responses, oversized local caches, and stored pricing versions', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.pricing-cap-'))
  try {
    // Oversized HTTP response rejected by Gateway.publicPricing
    const big = new Uint8Array(600 * 1024).fill(32)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(big, { status: 200 })))
    await expect(new Gateway('http://127.0.0.1:18080').publicPricing()).rejects.toMatchObject({ status: 502 })

    // Oversized local cache (> 2 MiB) ignored cleanly
    const cacheFile = join(dir, 'novosense-fasthub-pricing-cache.json')
    await writeFile(cacheFile, ' '.repeat(2 * 1024 * 1024 + 64))
    await chmod(cacheFile, 0o600)
    const warn = vi.fn()
    const store = new PricingStore(new Gateway('http://127.0.0.1:18080'), dir, warn)
    const res = await store.get(true)
    expect(res.source).toBe('unavailable')
    expect(warn).toHaveBeenCalled()

    // Versions bounded to <= 32 across many price updates
    let version = 1
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/pricing')) return new Response(JSON.stringify({ currency: 'CNY' }), { status: 200 })
      return new Response(JSON.stringify([{ ...raw, pricing_input_per_1m: version++ }]), { status: 200 })
    }))
    const bounded = new PricingStore(new Gateway('http://127.0.0.1:18080'), dir)
    for (let i = 0; i < 40; i++) await bounded.get(true)
    const saved = JSON.parse(await readFile(cacheFile, 'utf8'))
    expect(saved.versions.length).toBeLessThanOrEqual(32)
    expect(saved.versions.at(-1).models[0].input).toBe(40)

    // Large multi-version catalog (>2 MiB if untrimmed) trims oldest versions on save and reloads offline
    const makeBigCatalog = (v: number) => Array.from({ length: 1000 }, (_, idx) => ({
      ...raw,
      canonical_id: `org/model-${idx}`,
      aliases: [`m-${idx}`],
      pricing_input_per_1m: v,
    }))
    let bigV = 1
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/pricing')) return new Response(JSON.stringify({ currency: 'CNY' }), { status: 200 })
      return new Response(JSON.stringify(makeBigCatalog(bigV++)), { status: 200 })
    }))
    const bigStore = new PricingStore(new Gateway('http://127.0.0.1:18080'), dir)
    for (let i = 0; i < 16; i++) await bigStore.get(true)
    const fileStat = await stat(cacheFile)
    expect(fileStat.size).toBeLessThanOrEqual(2 * 1024 * 1024)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    const reloaded = await new PricingStore(new Gateway('http://127.0.0.1:18080'), dir).get(true)
    expect(reloaded.source).toBe('cache')
    expect(reloaded.models.length).toBe(1000)
    expect(reloaded.models[0].input).toBe(16)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
