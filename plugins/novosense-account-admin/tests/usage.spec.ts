import { describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { emptyUsage, fold, initial, projection, sumUsage, UsageSource, validUsage, type JournalEvent } from '../src/host/usage'
import { readMembers, overview, writeSnapshot } from '../src/host/telemetry'
import { companyCsv } from '../src/client/Overview'
import type { Snapshot } from '../src/types'

const now = Date.parse('2026-12-01T03:00:00Z')
const event = (type: string, seq: number, data: JournalEvent['data'] = {}): JournalEvent => ({ type, seq, time: now + seq * 60000, data })
const series = [
  event('request/context',0,{model:'deepseek/v4'}), event('turn/start',1),
  event('assistant/attempt',2,{turn:1,step:1,stream:[{type:'chunk',chunk:{type:'usage',usage:{inputTokens:9,outputTokens:4}}}]}),
  event('llm/retry-started',3), event('assistant/message',4,{turn:1,step:1,usage:{inputTokens:8,outputTokens:3}}),
  event('assistant/message',5,{turn:1,step:1,usage:{inputTokens:7,outputTokens:2,cacheReadTokens:3,cacheWriteTokens:1}}),
  event('turn/end',6),
]
function row(id: string): Snapshot {
  return { userId:id,displayName:id,uid:process.getuid!(),bound:true,keyTail:'8123',sessionsCount:1,
    ...series.reduce(fold,initial()).usage }
}
describe('session projections', () => {
  it('counts a retried attempt, replaces a revised settlement, and sums active turn intervals', () => {
    const state = series.reduce(fold,initial())
    expect(state.usage).toEqual({totalInputTokens:20,totalOutputTokens:6,cacheReadTokens:3,cacheWriteTokens:1,
      dailyActivity:{'2026-12-01':{activeMinutes:5,lastActiveAt:new Date(now + 360000).toISOString()}},
      dailyByModel:{'2026-12-01':{'deepseek/v4':{input:16,output:6,cacheRead:3,cacheWrite:1,
        costCny:null,unpriced:true,unpricedTokens:26}}},totalCostCny:0,unpricedTokens:26,
      activeMinutes:5, lastActiveAt:new Date(now + 360000).toISOString(),models:{'deepseek/v4':26},daily:{'2026-12-01':26}})
    expect(projection.stateSchema.parse(state)).toEqual(state)
    expect(fold(state,event('tool/result',7))).toBe(state)
    expect(series.reduce(fold,initial(7)).usage).toEqual(emptyUsage())
    expect(sumUsage([state.usage,emptyUsage()]).sessionsCount).toBe(1)
  })
  it('resumes an interrupted cold scan and refreshes sessions dirtied after they were folded', async () => {
    const controller = new AbortController()
    const timeout = new DOMException('Usage scan timed out', 'TimeoutError')
    const dispose = vi.fn()
    const query = {
      listSessions: async () => ['finished', 'changed', 'interrupted', 'pending'].map(id => ({ header: { id } })),
      observeSession: vi.fn(async (id: string, { signal }: { signal: AbortSignal }) => {
        if (id === 'interrupted' && signal === controller.signal) {
          controller.abort(timeout)
          signal.throwIfAborted()
        }
        return { inheritedEventCount: 0, events: series, [Symbol.dispose]: dispose }
      }),
    }
    const source = new UsageSource(query, () => undefined)
    await expect(source.read(controller.signal)).rejects.toBe(timeout)
    expect(query.observeSession.mock.calls.map(([id]) => id)).toEqual(['finished', 'changed', 'interrupted'])
    expect(dispose).toHaveBeenCalledTimes(2)

    source.mark('changed')
    query.observeSession.mockClear()
    const result = await source.read(new AbortController().signal)
    expect(query.observeSession.mock.calls.map(([id]) => id).sort()).toEqual(['changed', 'interrupted', 'pending'])
    expect(result).toMatchObject({ sessionsCount: 4, totalInputTokens: 80 })
    expect(dispose).toHaveBeenCalledTimes(5)
  })

  it('leases historical sessions once, excludes inherited events and refreshes only the changed session', async () => {
    const dispose = vi.fn()
    const query = { listSessions:vi.fn(async () => [{header:{id:'cold'}},{header:{id:'live'}}]),
      observeSession: vi.fn(async () => ({inheritedEventCount:3, events: series, [Symbol.dispose]:dispose})) }
    const source = new UsageSource(query, id => id === 'live' ? series.reduce(fold,initial()).usage : undefined)
    const signal = new AbortController().signal
    const a = await source.read(signal)
    expect(a.sessionsCount).toBe(2)
    expect(dispose).toHaveBeenCalledTimes(1)
    source.mark('live')
    expect(await source.read(signal)).toEqual(a)
    expect(query.observeSession).toHaveBeenCalledTimes(1)
    expect(query.listSessions).toHaveBeenCalledTimes(1)
  })
})
describe('atomic publication and company aggregation', () => {
  it('publishes complete files concurrently and removes temp files after success or failure', async () => {
    const dir = await mkdtemp(join(process.cwd(),'.acceptance-'))
    try {
      const r = row('one')
      const withExtras = { ...r, message: 'private conversation', apiKey: 'private credential' }
      await writeSnapshot(dir,withExtras,now)
      expect(JSON.parse(await readFile(join(dir,'one.json'),'utf8'))).toEqual(r)
      const writes = Array.from({length:12},(_,n) => writeSnapshot(dir,{...r,sessionsCount:n}))
      const reads = Array.from({length:12},async () => JSON.parse(await readFile(join(dir,'one.json'),'utf8')))
      await Promise.all([...writes,...reads])
      expect(await readdir(dir)).toEqual(['one.json'])
      // Compare with a file created under the same umask and default ACL.
      const probe = join(dir,'permissions')
      await writeFile(probe,'',{mode:0o640})
      expect((await stat(join(dir,'one.json'))).mode).toBe((await stat(probe)).mode)
      await rm(probe)
      await expect(writeSnapshot(dir,{...r,userId:'../one'})).rejects.toThrow()
      await expect(writeSnapshot(dir,{...r,displayName:'x'.repeat(2**22)})).rejects.toThrow()
      expect(await readdir(dir)).toEqual(['one.json'])
    } finally { await rm(dir,{recursive:true,force:true}) }
  })
  it('allows the setgid team to read and honors a restrictive default ACL', async () => {
    const dir = await mkdtemp(join(process.cwd(),'.acceptance-'))
    const file = join(dir,'one.json')
    try {
      await chmod(dir,0o2700)
      execFileSync('setfacl',['-k',dir])
      await writeSnapshot(dir,row('one'))
      expect((await stat(file)).mode & 0o777).toBe(0o640)
      execFileSync('setfacl',['-m','d:u::rw-,d:g::---,d:o::---',dir])
      await writeSnapshot(dir,row('one'))
      expect((await stat(file)).mode & 0o777).toBe(0o600)
    } finally { await rm(dir,{recursive:true,force:true}) }
  })
  it('validates file owners and names, ignores symlinks, whitelists fields, isolates month and escapes CSV', async () => {
    const dir = await mkdtemp(join(process.cwd(),'.acceptance-'))
    const own = row('one')
    try {
      const two = {...row('two'), dailyByModel:undefined, dailyActivity:undefined, bound:false, displayName:'=cmd,"x"', daily:{'2026-11-30':16,'2026-12-01':10}, unexpected:'private'}
      await writeFile(join(dir,'two.json'),JSON.stringify(two))
      await writeFile(join(dir,'impostor.json'),JSON.stringify({...two,userId:'impostor'}))
      await writeFile(join(dir,'broken.json'),'[')
      await symlink(join(dir,'two.json'),join(dir,'link.json'))
      const warn = vi.fn()
      const list = await readMembers(dir,own,warn,async id => id === 'impostor' ? -1 : own.uid)
      expect(warn).toHaveBeenCalledTimes(2)
      const result = overview(list,now,{from:"2026-12-01"})
      expect(result.kpis).toMatchObject({boundMembers:1,totalTokens:36,activeMinutes:5,averageCacheHitRate:.15,
        unpricedTokens:36, estimatedCostCny:null, incomplete:true})
      expect(result.members[1]).toMatchObject({totalTokens:10,activeMinutes:0,activityIncomplete:true,sessionsCount:null})
      expect(result.members.map(m => m.userId)).toEqual(['one','two'])
      expect(result.members[1].keyTail).toBe('')
      expect(result.members[1]).not.toHaveProperty('unexpected')
      expect(companyCsv(result.members,k => k,'en')).toContain('"\'=cmd,""x"""')
      expect(await readMembers('',own,warn)).toEqual([own])
    } finally { await rm(dir,{recursive:true,force:true}) }
  })
  it('rejects corrupted snapshots where dailyByModel exceeds daily or totals or has contradictory unpriced flags', () => {
    const base = row('one')
    expect(validUsage(base)).toBe(true)
    const day = Object.keys(base.daily)[0]
    expect(validUsage({ ...base, daily: { [day]: 1 } })).toBe(false)
    expect(validUsage({ ...base, totalInputTokens: 1 })).toBe(false)
    expect(validUsage({ ...base, totalOutputTokens: 0 })).toBe(false)
    expect(validUsage({ ...base, cacheReadTokens: base.totalInputTokens, cacheWriteTokens: 1 })).toBe(false)
    const badDetail = {
      ...base,
      dailyByModel: { [day]: { 'deepseek/v4': { input: 3, output: 2, cacheRead: 3, cacheWrite: 1, costCny: null, unpriced: false } } },
    }
    expect(validUsage(badDetail)).toBe(false)
    // Cost > totalCostCny rejected
    expect(validUsage({
      ...base,
      totalCostCny: 0,
      dailyByModel: { [day]: { 'deepseek/v4': { input: 3, output: 2, cacheRead: 3, cacheWrite: 1, costCny: 99 } } },
    })).toBe(false)
    // Uncached input > (totalInputTokens - cacheReadTokens - cacheWriteTokens) rejected
    expect(validUsage({
      ...base,
      totalInputTokens: 100,
      totalOutputTokens: 0,
      cacheReadTokens: 99,
      cacheWriteTokens: 0,
      daily: { [day]: 100 },
      dailyByModel: { [day]: { 'deepseek/v4': { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, costCny: 0 } } },
    })).toBe(false)
    // costCny:null with unpricedTokens:0 on non-zero detail rejected
    expect(validUsage({
      ...base,
      dailyByModel: { [day]: { 'deepseek/v4': { input: 3, output: 2, cacheRead: 3, cacheWrite: 1, costCny: null, unpricedTokens: 0 } } },
    })).toBe(false)
  })
})

it('uses inherited SGID for missing getfacl and ENOTSUP only, including the launcher private umask', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.acceptance-'))
  const prog = join(dir, 'getfacl')
  const prev = process.umask(0o077)
  vi.stubEnv('PATH', dir)
  try {
    await chmod(dir, 0o3777)
    await writeSnapshot(dir, row('missing'))
    const out = await stat(join(dir, 'missing.json'))
    expect(out.mode & 0o777).toBe(0o640)
    expect(out.gid).toBe((await stat(dir)).gid)
    await writeFile(prog, '#!/bin/sh\necho "getfacl: $3: Operation not supported" >&2\nexit 1\n', { mode: 0o755 })
    await writeSnapshot(dir, row('unsupported'))
    expect((await stat(join(dir, 'unsupported.json'))).mode & 0o777).toBe(0o640)
    for (const error of ['Permission denied', 'Connection timed out', 'Input/output error']) {
      await writeFile(prog, '#!/bin/sh\necho "getfacl: /tmp/Not supported: ' + error + '" >&2\nexit 1\n')
      await expect(writeSnapshot(dir, row('blocked'))).rejects.toThrow()
    }
    await writeFile(prog, '#!/bin/sh\nexec /usr/bin/sleep 5\n')
    await expect(writeSnapshot(dir, row('timeout'))).rejects.toThrow()
    expect((await readdir(dir)).sort()).toEqual(['getfacl', 'missing.json', 'unsupported.json'])
  } finally {
    process.umask(prev)
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
}, 10000)
