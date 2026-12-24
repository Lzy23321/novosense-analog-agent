import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MaestroStore } from '../src/maestro-store.ts'
import { SimulationEnvironment } from '../src/sim-environment.ts'
import { todayWindow } from '../src/sim-job-list.ts'
import { createJobTool, jobTimeZoneProjection } from '../src/sim-job-tools.ts'
import { SimulationJobs } from '../src/sim-jobs.ts'
import { SpectreService } from '../src/spectre.ts'
import { invokeTool } from './tool-pipeline.ts'

let home: string, jobs: SimulationJobs, service: SpectreService, env: SimulationEnvironment, maestro: MaestroStore
const signal = new AbortController().signal
const today = { period: 'today', time_zone: 'Asia/Shanghai' }
const list = (params: object = {}) => jobs.manage({ action: 'list', ...params }, signal) as Promise<any>
const stamp = (at: string) => at.slice(0, 19).replace(/[-:]/g, '') + 'Z'
const id = (at: string, n = 0) => stamp(at) + '-' + n.toString(16).padStart(16, '0')
function index(run_id: string, content: string) {
  const dir = join(home, 'simulation/jobs', run_id.slice(0, 8))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, run_id + '.json'), content, { mode: 0o600 })
}
function common(created_at: string, run_id: string) {
  return {
    run_id, created_at, schema_version: 1 as const, managed_by: 'novalab' as const, uid: userInfo().uid,
    host: hostname(), scratch: home, workspace: home, execution: 'local' as const,
  }
}
function spectre(at: string, n = 0, batch_id?: string, status = 'ok') {
  const run_id = id(at, n)
  index(run_id, JSON.stringify({
    ...common(at, run_id), engine: 'spectre', mode: 'scratch', threads: 1, status, batch_id,
    record_hash: 'a'.repeat(64), job_tag: 'ns_' + run_id.slice(-16),
  }))
  return run_id
}
async function ade(at: string) {
  const run_id = id(at, 1)
  await maestro.save({
    ...common(at, run_id), engine: 'maestro', instance_id: 'gui-100-1', kind: 'gui', pid: 100, start_ticks: 1,
    boot_id: 'boot', port: 26000, session: 's1', ic: 'IC261', isr: null, version: 'IC26.1', installRoot: '/IC261',
    mode: 'LSCS', bridge_run_id: run_id.toLowerCase(), design: ['lib', 'cell', 'maestro'], tests: ['ac'], corners: [],
    results_dir: home, target: { execution: 'local', max_jobs: 1, cpu_per_job: 1 }, status: 'running',
    history: 'Interactive.1', changed: false, restore_pending: false,
  })
  return run_id
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'ns-job-list-'))
  vi.stubEnv('DSH_HOME', home)
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-22T17:00:00Z'))
  env = new SimulationEnvironment(home)
  service = new SpectreService({ userSimDir: home })
  jobs = new SimulationJobs(home, service, env)
  await jobs.start()
  maestro = new MaestroStore(home)
  await maestro.start()
  jobs.maestro = { list: async (input, signal) => maestro.list(input, signal), manage: async () => undefined }
})
afterEach(async () => {
  await jobs.dispose()
  await service.dispose()
  env.dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

it('uses the DSH turn zone across UTC midnight and excludes both neighboring days before reading indexes', async () => {
  const { init, apply } = jobTimeZoneProjection
  const message = (clientTimeZone: string) => ({ type: 'user/message', data: { source: { kind: 'user', clientTimeZone } } })
  const state = apply(apply(init(), { type: 'turn/start' }), message('Asia/Shanghai'))
  const stateOf = vi.fn(() => state)
  const tool = createJobTool(jobs, { stateOf })
  const session = { id: 'browser' }
  const options = { agent: { session } as never, signal }
  const before = spectre('2026-12-22T15:59:59Z')
  const first = spectre('2026-12-22T16:00:00Z')
  const last = await ade('2026-12-23T15:59:59Z')
  const after = await ade('2026-12-23T16:00:00Z')
  index(id('2026-12-23T16:00:01Z'), '{')
  symlinkSync(home, join(home, 'simulation/jobs/20261224'))
  const result = await invokeTool(tool, { action: 'list', period: 'today', view: 'summary' }, options)
  expect(stateOf).toHaveBeenCalledWith(session)
  expect(result.value).toMatchObject({
    period: 'today', local_date: '2026-12-23', time_zone: 'Asia/Shanghai', time_zone_source: 'session',
    start_utc: '2026-12-22T16:00:00.000Z', end_utc_exclusive: '2026-12-23T16:00:00.000Z',
    total: 2, run_count: 2, single_count: 2, batch_count: 0,
    jobs: [{ engine: 'maestro', run_id: last, history: 'Interactive.1' }, { engine: 'spectre', run_id: first }],
  })
  expect(result.value).not.toHaveProperty('partial')
  expect(await list({ ...today, active_only: true })).toMatchObject({ total: 1, jobs: [{ run_id: last }] })
  const utc = await invokeTool(tool, { action: 'list', period: 'today', time_zone: 'UTC' }, options)
  expect(utc.value).toMatchObject({ time_zone_source: 'explicit', total: 2, jobs: [{ run_id: first }, { run_id: before }] })
  expect(await list({ from_date: '20261223', to_date: '20261223', engine: 'maestro' }))
    .toMatchObject({ total: 2, jobs: [{ run_id: after }, { run_id: last }], partial: true, skipped: 1 })
})

it('uses retry zones only in their open turn and compares canonical IANA names', async () => {
  const { init, apply } = jobTimeZoneProjection
  const message = (kind: string, clientTimeZone: string) => ({ type: 'user/message', data: { source: { kind, clientTimeZone } } })
  const retry = message('retry', 'PRC')
  expect(apply(init(), retry)).toBeNull()
  let state = apply(apply(init(), { type: 'turn/start' }), retry)
  const tool = createJobTool(jobs, { stateOf: () => state })
  const options = { agent: { session: { id: 'retry' } } as never, signal }
  const query = async () => (await invokeTool(tool, { action: 'list', period: 'today' }, options)).value
  const expected = { time_zone_source: 'session', time_zone: 'Asia/Shanghai', local_date: '2026-12-23' }
  expect(await query()).toMatchObject(expected)
  state = apply(state, message('user', 'Asia/Shanghai'))
  expect(apply(state, message('system', 'UTC'))).toBe(state)
  expect(await query()).toMatchObject(expected)
  state = apply(state, { type: 'turn/end' })
  expect(apply(state, retry)).toBeNull()
  state = apply(state, { type: 'turn/start' })
  expect(await query()).toMatchObject({ time_zone_source: 'host', time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone })
  expect(await list({ period: 'today', time_zone: 'Japan' })).toMatchObject({ time_zone_source: 'explicit', time_zone: 'Asia/Tokyo' })
})

it('counts shared unreadable indexes once and isolates a bad UTC day across both engines', async () => {
  const run = spectre('2026-12-23T00:00:00Z')
  const other = await ade('2026-12-23T00:01:00Z')
  index(id('2026-12-23T00:02:00Z'), '{')
  const query = { ...today, view: 'summary' }
  expect(await list(query)).toMatchObject({ partial: true, skipped: 1, total: 2, run_count: 2 })
  symlinkSync(home, join(home, 'simulation/jobs/20261222'))
  expect(await list(query)).toMatchObject({
    partial: true, skipped: 2, total: 2, run_count: 2, jobs: [{ run_id: other }, { run_id: run }],
  })
  for (const engine of ['maestro', 'spectre'])
    expect(await list({ ...query, engine })).toMatchObject({ partial: true, skipped: 2, total: 1 })
})

it('scopes damaged Maestro pointers by run timestamp without clearing the submission guard', async () => {
  const damage = (key: string) =>
    writeFileSync(join(home, 'simulation/active', hostname(), 'maestro-' + key + '.json'), '{', { mode: 0o600 })
  damage(id('2026-12-22T15:59:59Z'))
  damage(id('2026-12-23T16:00:00Z'))
  const run = await ade('2026-12-23T01:00:00Z')
  await maestro.start()
  const query = { ...today, view: 'summary' }
  for (const active_only of [true, false]) {
    const result = await list({ ...query, active_only })
    expect(result).toMatchObject({ total: 1, jobs: [{ run_id: run }] })
    expect(result).not.toHaveProperty('partial')
  }
  expect(maestro.damaged).toBe(2)
  expect(await list()).toMatchObject({ partial: true, skipped: 2 })
  const broken = id('2026-12-22T16:00:00Z')
  damage(broken)
  index(broken, '{')
  await maestro.start()
  expect(maestro.damaged).toBe(3)
  for (const active_only of [true, false])
    expect(await list({ ...query, active_only })).toMatchObject({ partial: true, skipped: 1, total: 1 })
})

it('counts all matching runs before paging one combined timeline of five singles and three batches', async () => {
  const start = '2026-12-22T23:59:59Z'
  const next = '2026-12-23T00:00:00Z'
  const batch = id(start, 500)
  for (let i = 0; i < 100; i++) spectre(i < 50 ? start : next, i, batch, i < 77 ? 'ok' : i === 77 ? 'failed' : 'cancelled')
  for (const time of ['2026-12-22T21:00:00Z', '2026-12-23T01:00:00Z']) {
    for (let i = 0; i < 30; i++) spectre(time, i, id(time, 500), 'failed')
  }
  for (let i = 0; i < 4; i++) spectre('2026-12-22T20:00:00Z', i)
  const single = await ade('2026-12-23T02:00:00Z')
  const query = { ...today, view: 'summary', limit: 2 }
  const counts = { view: 'summary', total: 8, single_count: 5, batch_count: 3, run_count: 165 }
  expect(await list(query)).toMatchObject({
    ...counts, jobs: [{ kind: 'run', run_id: single }, { kind: 'batch', failed: 30 }],
  })
  const second = await list({ ...query, offset: 2 })
  expect(second).toMatchObject({
    ...counts, offset: 2, jobs: [
      { batch_id: batch, total: 100, completed: 77, failed: 1, cancelled: 22, status_counts: { ok: 77, failed: 1, cancelled: 22 } },
      { kind: 'batch', total: 30, failed: 30 },
    ],
  })
  expect(second.jobs[0]).not.toHaveProperty('jobs')
  expect(await list({ ...query, status_filter: 'cancelled' })).toMatchObject({
    total: 1, run_count: 22, jobs: [{ batch_id: batch, total: 22, cancelled: 22 }],
  })
  const detail = await list()
  expect(detail.total).toBe(165)
  expect(detail.jobs).toHaveLength(20)
  expect(detail.jobs[0]).not.toHaveProperty('kind')
  expect(detail).not.toHaveProperty('view')
})

it('keeps a large batch intact beyond streaming truncation, reporting unreadable and unavailable sources', async () => {
  const at = '2026-12-23T00:00:01Z'
  const batch = id(at, 800)
  for (let i = 0; i < 350; i++) spectre(at, i, batch, i % 2 ? 'timed_out' : 'ok')
  spectre('2026-12-23T01:00:00Z')
  index(id(at, 351), '{')
  jobs.maestro!.list = async () => { throw Error('Maestro history unavailable') }
  const query = { ...today, view: 'summary', offset: 1, limit: 1 }
  expect(await list(query)).toMatchObject({
    total: 2, run_count: 351, partial: true, skipped: 1, unavailable_engine: 'maestro',
    jobs: [{ batch_id: batch, total: 350, completed: 175, failed: 175, status_counts: { ok: 175, timed_out: 175 } }],
  })
  await expect(list({ ...query, engine: 'maestro' })).rejects.toThrow('Maestro history unavailable')
})

it('validates list-only options and distinguishes mixed, missing and explicit zones', async () => {
  const { apply } = jobTimeZoneProjection
  const mixed = apply({ zone: 'Asia/Shanghai' }, { type: 'user/message', data: { source: { kind: 'user', clientTimeZone: 'UTC' } } })
  expect(apply(mixed, { type: 'turn/start' })).toEqual({ zone: null })
  expect(await jobs.manage({ action: 'list', ...today }, signal, mixed?.zone)).toMatchObject({ time_zone_source: 'explicit' })
  await expect(jobs.manage({ action: 'list', period: 'today' }, signal, mixed?.zone)).rejects.toThrow(/time_zone/)
  expect(await list({ period: 'today' })).toMatchObject({ time_zone_source: 'host' })
  for (const invalid of [
    { ...today, from_date: '20261220' }, { ...today, to_date: '20261223' }, { time_zone: 'UTC' },
    { period: 'yesterday' }, { ...today, time_zone: 'Bad/Zone' }, { ...today, time_zone: 'CST' }, { ...today, time_zone: '+08:00' },
    { view: 'bad' }, { action: 'status', run_id: id('2026-12-23T00:00:01Z'), view: 'summary' },
  ]) await expect(list(invalid)).rejects.toThrow()
})

it.each([
  ['2026-03-08', '2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'],
  ['2026-11-01', '2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z'],
])('uses independent daylight saving boundaries on %s', (date, start, end) => {
  const { info } = todayWindow('America/New_York', null, Date.parse(date + 'T12:00:00Z'))
  expect(info).toMatchObject({ local_date: date, start_utc: start, end_utc_exclusive: end })
})
