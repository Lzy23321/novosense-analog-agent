import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { invokeTool } from './tool-pipeline.ts'
import { createSpectreTool, SpectreService } from '../src/spectre.ts'
import { SimulationEnvironment } from '../src/sim-environment.ts'
import { SimulationJobs } from '../src/sim-jobs.ts'
import * as submit from '../src/cluster-submit.ts'
import * as account from '../src/cluster-accounting.ts'

let root: string,
  workspaceDir: string,
  scratch: string,
  manifest_path: string,
  service: SpectreService,
  manager: SimulationJobs
const signal = new AbortController().signal
const ctx = () => ({ workspaceDir, sessionId: 'one', signal })
const newManager = () => new SimulationJobs(scratch, service, new SimulationEnvironment(scratch), 35)
const manage = (arg: unknown) => manager.manage(arg, signal) as Promise<any>
const index = (id: string, kind = 'jobs') => join(root, 'simulation', kind, id.slice(0, 8), id + '.json')
const activeDir = () => join(root, 'simulation/active', hostname())
const marker = (id: string) => join(activeDir(), 'spectre-' + id + '.json')
function manifest(size: number, body = 'simulator lang=spectre') {
  writeFileSync(
    manifest_path,
    JSON.stringify({ jobs: Array.from({ length: size }, () => ({ netlist_content: body })) }),
  )
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ns-job-'))
  workspaceDir = join(root, 'ws')
  manifest_path = join(workspaceDir, 'manifest.json')
  scratch = join(root, 'hot')
  for (const dir of [workspaceDir, scratch]) mkdirSync(dir, { mode: 0o700 })
  const spectreBin = join(root, 'sim.sh')
  const edaEnvScript = join(root, 'env.sh')
  writeFileSync(edaEnvScript, 'true')
  writeFileSync(
    spectreBin,
    '#!/bin/bash\nset -eu\necho "Version 26.1" > spectre.out\nif grep -q slow input.scs; then sleep 5; else sleep 0.08; fi\nmkdir spectre.raw\necho ac >spectre.raw/test.ac\n',
    { mode: 0o700 },
  )
  vi.stubEnv('DSH_HOME', root)
  service = new SpectreService({ userSimDir: scratch, spectreBin, edaEnvScript, graceMs: 15, pollIntervalMs: 20 })
  manager = newManager()
})
afterEach(async () => {
  await manager.dispose()
  await service.dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})
it.each([false, true])('returns a lossless managed Spectre result through DSH with wait=%s', async wait => {
  const tool = createSpectreTool(service, () => workspaceDir, manager)
  const result = await invokeTool(tool, { netlist_content: 'test', wait })
  expect(result.value).toMatchObject({ mode: 'scratch', execution: 'local', run_id: expect.any(String) })
  expect(result.value).not.toHaveProperty('queue')
  if (wait) expect(result.value).toMatchObject({ status: 'ok', exit_code: 0, error_count: 0 })
})

it('keeps default runs local and synchronous and retains private history after restart', async () => {
  const preflight = vi.spyOn(submit, 'prepareCluster')
  const result: any = await manager.run({ netlist_content: 'test' }, ctx())
  expect(result).toMatchObject({ status: 'ok', ok: true, verification_state: 'unverified', mode: 'scratch' })
  expect(readdirSync(workspaceDir)).toEqual([])
  const file = index(result.run_id)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readFileSync(file, 'utf8')).not.toContain('netlist_content')
  await manager.dispose()
  manager = newManager()
  expect(await manage({ action: 'logs', run_id: result.run_id })).toMatchObject({ log: 'Version 26.1\n' })
  expect(await manage({ action: 'result', run_id: result.run_id })).toMatchObject({
    status: 'ok',
    raw_dir: result.raw_dir,
  })
  expect(preflight).not.toHaveBeenCalled()
})
it('keeps single Spectre source files inside the workspace or scratch even through links', async () => {
  const outside = join(root, 'other.scs')
  writeFileSync(outside, 'private')
  symlinkSync(outside, join(workspaceDir, 'link.scs'))
  const { submitJob } = mockCluster()
  for (const execution of ['local', 'cluster'] as const) {
    for (const netlist_path of [outside, 'link.scs']) {
      await expect(manager.run({ execution, netlist_path }, ctx())).rejects.toThrow('当前工作区')
    }
  }
  expect(submitJob).not.toHaveBeenCalled()
  expect(await manage({ action: 'list' })).toMatchObject({ total: 0 })
  expect(readdirSync(join(scratch, 'scratch'))).toEqual([])
  writeFileSync(join(scratch, 'inside.scs'), 'valid')
  expect(await manager.run({ netlist_path: join(scratch, 'inside.scs') }, ctx())).toMatchObject({ status: 'ok' })
})

it('separates detached lifetime, wait expiry, and cancellation of one process', async () => {
  const caller = new AbortController()
  const { run_id } = (await manager.run(
    { wait: false, netlist_content: 'slow' },
    { ...ctx(), signal: caller.signal },
  )) as any
  caller.abort()
  await service.cancelSession('one')
  expect(await manage({ action: 'wait', run_id, wait_timeout_sec: 0 })).toMatchObject({
    wait_timed_out: true,
    status: 'running',
  })
  expect(await manage({ action: 'cancel', run_id })).toMatchObject({ status: 'cancelling' })
  expect(await manage({ action: 'wait', run_id, wait_timeout_sec: 3 })).toMatchObject({ status: 'cancelled' })
  await expect(manage({ action: 'cancel', run_id: '../x' })).rejects.toThrow()
  await expect(manage({ action: 'cancel', run_id, batch_id: 'abc' })).rejects.toThrow()
})
it('limits parallelism by the kernel budget and preserves the frozen manifest and input files', async () => {
  manifest(6)
  const spy = vi.spyOn(service, 'runPrepared')
  const result: any = await manager.batch(
    { manifest_path, mode: 'experiment', max_parallel: 5, threads: 2, core_budget: 4 },
    ctx(),
  )
  expect(result).toMatchObject({ pending: 4, running: 2 })
  manifest(2, 'slow')
  const run_id = result.jobs[5].run_id
  const { heavy_dir } = await manage({ action: 'status', run_id })
  writeFileSync(join(heavy_dir, 'input.scs'), 'changed')
  const end = await manage({ action: 'wait', batch_id: result.batch_id, wait_timeout_sec: 4 })
  expect(end).toMatchObject({ total: 6, completed: 5, failed: 1, status: 'failed' })
  expect(spy).toHaveBeenCalledTimes(5)
  expect(readdirSync(join(workspaceDir, 'ai_sim/runs'))).toHaveLength(6)
  expect((await manage({ action: 'status', batch_id: result.batch_id, limit: 2, offset: 4 })).jobs).toHaveLength(2)
})
it('cancels only undispatched batch items and retains an independent live run', async () => {
  manifest(5, 'slow')
  const { batch_id, jobs }: any = await manager.batch({ manifest_path, max_parallel: 1 }, ctx())
  expect(await manage({ action: 'cancel', batch_id, pending_only: true })).toMatchObject({ cancelled: 4, running: 1 })
  await manage({ action: 'cancel', run_id: jobs[0].run_id })
  expect(await manage({ action: 'wait', batch_id, wait_timeout_sec: 3 })).toMatchObject({ cancelled: 5 })
})
it('rejects links, invalid entries, out-of-bounds manifests and unmanageable budgets before execution', async () => {
  const spy = vi.spyOn(service, 'runPrepared')
  const outside = join(root, 'other')
  writeFileSync(outside, '{}')
  symlinkSync(outside, manifest_path)
  await expect(manager.batch({ manifest_path }, ctx())).rejects.toThrow()
  await expect(manager.batch({ manifest_path: outside }, ctx())).rejects.toThrow()
  const other = join(workspaceDir, 'other')
  for (const bad of [
    { netlist_content: 'deck', eda_env_script: '/tmp/no' },
    { netlist_path: outside },
    { netlist_content: 'deck', threads: 128 },
  ]) {
    writeFileSync(other, JSON.stringify({ jobs: [{ netlist_content: 'x' }, bad] }))
    await expect(manager.batch({ manifest_path: other }, ctx())).rejects.toThrow()
  }
  await expect(manager.batch({ manifest_path, threads: 8, core_budget: 2 }, ctx())).rejects.toThrow()
  expect(spy).not.toHaveBeenCalled()
})
it('refuses a second writer while this host owns the index and rejects linked task metadata', async () => {
  mockCluster()
  const result: any = await manager.run({ netlist_content: 'test', execution: 'cluster', threads: 2 }, ctx())
  const other = newManager()
  await expect(other.start()).rejects.toThrow()
  await manager.dispose()
  await other.start()
  await other.dispose()
  const path = index(result.run_id)
  rmSync(path)
  symlinkSync(join(root, 'outside'), path)
  manager = newManager()
  await expect(manager.start()).rejects.toThrow()
})

function mockCluster() {
  const preflight = vi.spyOn(submit, 'prepareCluster').mockResolvedValue({
    cluster_id: 'lab',
    queue: 'q',
    account: userInfo().username,
    threads: 2,
    cpu_limit: 8,
    cpu_remaining: 8,
    spectre: 'SPECTRE261',
    siteKey: 'demo',
  })
  const submitJob = vi.spyOn(submit, 'submitCluster').mockImplementation(async (_t, _r, _tag, _signal, save) => {
    await save()
    return '123'
  })
  const query = vi
    .spyOn(account, 'queryCluster')
    .mockImplementation(async (refs) => new Map(refs.map((r) => [r.job_tag, { status: 'queued', job_id: r.job_id }])))
  return { preflight, submitJob, query }
}
it('does not publish workspace records when a slow batch loses its preflight target', async () => {
  const { preflight, submitJob } = mockCluster()
  const stage = service.stage.bind(service)
  vi.spyOn(service, 'stage').mockImplementationOnce(async (...args) => {
    const record = await stage(...args)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000)
    preflight.mockRejectedValue(new Error('target expired'))
    return record
  })
  manifest(2)
  await expect(manager.batch({ manifest_path, execution: 'cluster', mode: 'experiment', threads: 2 }, ctx()))
    .rejects.toThrow('target expired')
  expect(submitJob).not.toHaveBeenCalled()
  expect(existsSync(join(workspaceDir, 'ai_sim'))).toBe(false)
  expect(await manage({ action: 'list' })).toMatchObject({ total: 0 })
})

it('does not publish a running record if the activity marker is unavailable', async () => {
  const { submitJob } = mockCluster()
  const stage = service.stage.bind(service)
  vi.spyOn(service, 'stage').mockImplementationOnce(async (...args) => {
    const record = await stage(...args)
    mkdirSync(join(record.paths.heavy_dir, '.active'))
    return record
  })
  manifest(1)
  await expect(manager.batch({ manifest_path, execution: 'cluster', mode: 'experiment', threads: 2 }, ctx()))
    .rejects.toThrow()
  expect(submitJob).not.toHaveBeenCalled()
  expect(existsSync(join(workspaceDir, 'ai_sim'))).toBe(false)
  expect(await manage({ action: 'list' })).toMatchObject({ total: 0 })
})

it('shares outstanding quota across batches and pauses on missing receipt; restart queries before refilling', async () => {
  manifest(7)
  const { preflight, submitJob, query } = mockCluster()
  submitJob.mockImplementationOnce(async (_t, _r, _tag, _signal, save) => {
    await save()
    return undefined
  })
  query.mockResolvedValue(new Map())
  const first: any = await manager.batch({ execution: 'cluster', threads: 2, manifest_path }, ctx())
  expect(first).toMatchObject({ pending: 6, unknown: 1 })
  await manager.dispose()
  manager = newManager()
  await manager.start()
  expect(query).toHaveBeenCalled()
  expect(submitJob).toHaveBeenCalledTimes(1)
  preflight.mockRejectedValue(new Error('topology changed'))
  query.mockImplementation(async (refs) => new Map(refs.map((r) => [r.job_tag, { status: 'queued', job_id: '321' }])))
  await vi.waitFor(async () =>
    expect(await manage({ action: 'status', batch_id: first.batch_id })).toMatchObject({
      status: 'blocked',
      reason: 'topology changed',
    }),
  )
  expect(submitJob).toHaveBeenCalledTimes(1)
})
it('counts queued jobs across sessions and validates one live slot before extending a batch', async () => {
  manifest(6)
  const { submitJob } = mockCluster()
  const args = { execution: 'cluster', threads: 2, manifest_path, max_parallel: 3 }
  const [a, b]: any[] = await Promise.all([
    manager.batch(args, ctx()),
    manager.batch(args, { ...ctx(), sessionId: 'other' }),
  ])
  expect(a.queued + b.queued).toBe(4)
  expect(submitJob).toHaveBeenCalledTimes(4)
  await manager.dispose()
  expect(submitJob).toHaveBeenCalledTimes(4)
})
it('dispatches 100 independent jobs once, tracks each identity, and reports only measured execution outcomes', async () => {
  manifest(100)
  const { submitJob, query, preflight } = mockCluster()
  preflight.mockResolvedValue({
    cluster_id: 'lab',
    queue: 'q',
    account: userInfo().username,
    threads: 4,
    cpu_limit: 60,
    cpu_remaining: 60,
    spectre: 'SPECTRE261',
    siteKey: 'demo',
  })
  const submitted = new Set<string>()
  let peak = 0
  submitJob.mockImplementation(async (_target, record, tag, _signal, save) => {
    await save()
    submitted.add(tag)
    writeFileSync(record.paths.log_path, 'Version 26.1\n')
    mkdirSync(record.paths.raw_dir)
    writeFileSync(join(record.paths.raw_dir, 'test.ac'), 'wave')
    return String(submitted.size)
  })
  query.mockImplementation(async (refs) => {
    peak = Math.max(peak, refs.length)
    return new Map(
      refs.map((r) => [r.job_tag, { status: 'ok', job_id: r.job_id, exit_code: 0, scheduler_state: 'COMPLETED' }]),
    )
  })
  const result: any = await manager.batch(
    {
      execution: 'cluster',
      threads: 4,
      core_budget: 32,
      max_parallel: 12,
      manifest_path,
      wait: true,
      wait_timeout_sec: 12,
    },
    ctx(),
  )
  expect(result).toMatchObject({ total: 100, completed: 100, failed: 0, pending: 0 })
  expect(result.jobs).toHaveLength(20)
  expect(result.jobs[0].verification_state).toBe('unverified')
  expect(peak).toEqual(8)
  expect(submitted.size).toEqual(100)
  expect(submitJob).toHaveBeenCalledTimes(100)
}, 15000)

it('deducts other simultaneous single submissions before qsub and rolls back rejected preparations', async () => {
  const { submitJob } = mockCluster()
  const attempts = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      manager.run(
        {
          netlist_content: 'sim',
          execution: 'cluster',
          threads: 2,
        },
        ctx(),
      ),
    ),
  )
  expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(4)
  expect(submitJob).toHaveBeenCalledTimes(4)
  const dirs = readdirSync(join(scratch, 'scratch'))
  expect(dirs.filter((dir) => readdirSync(join(scratch, 'scratch', dir)).includes('.active'))).toHaveLength(4)
})
it('isolates a missing record and recovers interrupted terminal commits without another submission', async () => {
  const { query, submitJob } = mockCluster()
  const input = { netlist_content: 'deck', execution: 'cluster' as const, threads: 2, mode: 'experiment' as const }
  const first: any = await manager.run(input, ctx())
  const second: any = await manager.run(input, ctx())
  rmSync(first.run_json_path)
  query.mockImplementation(
    async (refs) =>
      new Map(
        refs.map((r) => [r.job_tag, { job_id: r.job_id, status: 'failed', exit_code: 42, scheduler_state: 'FAILED' }]),
      ),
  )
  const result = await manage({ action: 'wait', run_id: second.run_id, wait_timeout_sec: 2 })
  expect(result).toMatchObject({ status: 'failed', exit_code: 42 })
  expect(await manage({ action: 'status', run_id: first.run_id })).toMatchObject({ status: 'error' })
  await manager.dispose()
  const file = index(second.run_id)
  const job = JSON.parse(readFileSync(file, 'utf8'))
  expect(job.result_hash).toMatch(/^[a-f0-9]{64}$/)
  writeFileSync(file, JSON.stringify({ ...job, status: 'queued', ended_at: undefined }))
  manager = newManager()
  await manager.start()
  expect(await manage({ action: 'result', run_id: second.run_id })).toMatchObject({ status: 'failed', exit_code: 42 })
  expect(submitJob).toHaveBeenCalledTimes(2)
})
it('stops pending jobs even if one of the pending records was lost', async () => {
  manifest(4, 'slow')
  const { batch_id, jobs }: any = await manager.batch({ manifest_path, max_parallel: 1 }, ctx())
  const slot = await manage({ action: 'status', run_id: jobs[1].run_id })
  rmSync(slot.run_json_path)
  await manage({ action: 'cancel', batch_id })
  expect(await manage({ action: 'wait', batch_id, wait_timeout_sec: 3 })).toMatchObject({
    status: 'cancelled',
    cancelled: 4,
  })
})

function readIndex(file: string) {
  return JSON.parse(readFileSync(file, 'utf8'))
}
function writeIndex(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
}

it('commits active pointers before dispatch and only clears the finished members', async () => {
  manifest(3)
  const { submitJob, query } = mockCluster()
  const intents: string[] = []
  submitJob.mockImplementation(async (_t, record, _tag, _signal, save) => {
    await save()
    const job = readIndex(index(record.run_id))
    expect(job).toMatchObject({ status: 'submitting', engine: 'spectre' })
    expect(readIndex(index(job.batch_id, 'batches')).runs).toContain(record.run_id)
    expect(readIndex(marker(record.run_id))).toMatchObject({ run_id: record.run_id, scratch })
    intents.push(record.run_id)
    return String(intents.length)
  })
  const { batch_id, jobs }: any = await manager.batch(
    { execution: 'cluster', threads: 2, manifest_path, max_parallel: 1 },
    ctx(),
  )
  expect(intents).toEqual([jobs[0].run_id])
  expect(statSync(activeDir()).mode & 0o777).toBe(0o700)
  for (const job of jobs) expect(statSync(marker(job.run_id)).mode & 0o777).toBe(0o600)
  expect(statSync(index(batch_id, 'batches')).mode & 0o777).toBe(0o600)
  await manager.dispose()
  // One remaining pointer is sufficient to recover the entire committed window.
  rmSync(marker(jobs[1].run_id))
  rmSync(marker(jobs[2].run_id))
  query.mockImplementation(
    async (refs) =>
      new Map(
        refs.map((r) => [
          r.job_tag,
          {
            status: r.job_id === '1' ? 'failed' : 'queued',
            job_id: r.job_id,
          },
        ]),
      ),
  )
  manager = newManager()
  await manager.start()
  expect(intents).toEqual([jobs[0].run_id, jobs[1].run_id])
  expect(existsSync(marker(jobs[0].run_id))).toBe(false)
  for (const job of jobs.slice(1)) expect(existsSync(marker(job.run_id))).toBe(true)
  expect(await manage({ action: 'list', active_only: true })).toMatchObject({ total: 2 })
  expect(await manage({ action: 'list', active_only: true, status_filter: 'pending' })).toMatchObject({ total: 1 })
  query.mockImplementation(
    async (refs) => new Map(refs.map((r) => [r.job_tag, { status: 'failed', job_id: r.job_id }])),
  )
  expect(await manage({ action: 'wait', batch_id, wait_timeout_sec: 3 })).toMatchObject({ failed: 3 })
  expect(intents).toEqual(jobs.map((j: { run_id: string }) => j.run_id))
  expect(readdirSync(activeDir())).toEqual([])
  expect(await manage({ action: 'list', active_only: true })).toMatchObject({ total: 0 })
  expect(await manage({ action: 'list', status_filter: 'failed' })).toMatchObject({ total: 3 })
})

it('closes orphaned local runs and reconciles dispatched batch members without replay', async () => {
  const { submitJob, query } = mockCluster()
  const local: any = await manager.run({ netlist_content: 'deck' }, ctx())
  manifest(1)
  const batch: any = await manager.batch({ execution: 'cluster', threads: 2, manifest_path }, ctx())
  const { run_id } = batch.jobs[0]
  await manager.dispose()
  const file = index(local.run_id)
  writeIndex(file, { ...readIndex(file), status: 'running' })
  rmSync(marker(run_id))
  manager = newManager()
  await manager.start()
  expect(await manage({ action: 'status', run_id: local.run_id })).toMatchObject({ status: 'interrupted' })
  expect(existsSync(marker(local.run_id))).toBe(false)
  query.mockImplementation(async refs => new Map(refs.map(r => [r.job_tag, { status: 'failed', job_id: r.job_id }])))
  expect(await manage({ action: 'wait', batch_id: batch.batch_id, wait_timeout_sec: 2 })).toMatchObject({ failed: 1 })
  expect(submitJob).toHaveBeenCalledTimes(1)
  expect(await manage({ action: 'list', active_only: true })).toMatchObject({ total: 0 })
})

it('migrates legacy active batches without replay, and leaves unrelated history in place until lookup', async () => {
  const { submitJob, query } = mockCluster()
  const past: any = await manager.run({ netlist_content: 'deck' }, ctx())
  manifest(2)
  const { batch_id, jobs }: any = await manager.batch(
    { execution: 'cluster', threads: 2, manifest_path, max_parallel: 1 },
    ctx(),
  )
  await manager.dispose()
  const legacy = (key: string, kind = 'jobs') => join(root, 'simulation', kind, key + '.json')
  for (const job of [past, ...jobs]) {
    const file = index(job.run_id)
    writeIndex(file, { ...readIndex(file), engine: undefined })
    renameSync(file, legacy(job.run_id))
    rmSync(marker(job.run_id), { force: true })
  }
  renameSync(index(batch_id, 'batches'), legacy(batch_id, 'batches'))
  manager = newManager()
  await manager.start()
  expect(query).toHaveBeenCalled()
  expect(submitJob).toHaveBeenCalledTimes(1)
  expect(await manage({ action: 'status', batch_id })).toMatchObject({ pending: 1, queued: 1 })
  expect(existsSync(index(batch_id, 'batches'))).toBe(true)
  expect(existsSync(legacy(batch_id, 'batches'))).toBe(false)
  for (const job of jobs) {
    expect(existsSync(marker(job.run_id))).toBe(true)
    expect(existsSync(index(job.run_id))).toBe(true)
    expect(existsSync(legacy(job.run_id))).toBe(false)
  }
  expect(await manage({ action: 'list' })).toMatchObject({ total: 3 })
  expect(existsSync(legacy(past.run_id))).toBe(true)
  expect(await manage({ action: 'result', run_id: past.run_id })).toMatchObject({ status: 'ok' })
  expect(existsSync(index(past.run_id))).toBe(true)
  expect(existsSync(legacy(past.run_id))).toBe(false)
  await manager.dispose()
  manager = newManager()
  await manager.start()
  expect(submitJob).toHaveBeenCalledTimes(1)
})

it('ignores another scratch, login host or UID without consuming their pointers', async () => {
  const { submitJob, query } = mockCluster()
  const job: any = await manager.run({ execution: 'cluster', threads: 2, netlist_content: 'deck' }, ctx())
  await manager.dispose()
  const file = index(job.run_id)
  const original = readIndex(file)
  const pointer = readIndex(marker(job.run_id))
  for (const other of [{ scratch: root }, { host: 'other.example' }, { uid: userInfo().uid + 1 }]) {
    writeIndex(file, { ...original, ...other })
    writeIndex(marker(job.run_id), { ...pointer, ...other })
    manager = newManager()
    await manager.start()
    expect(await manage({ action: 'list' })).toMatchObject({ total: 0 })
    await expect(manage({ action: 'cancel', run_id: job.run_id })).rejects.toThrow(/找不到/)
    await manager.dispose()
    expect(readIndex(marker(job.run_id))).toEqual({ ...pointer, ...other })
  }
  writeIndex(marker(job.run_id), pointer)
  manager = newManager()
  await manager.start()
  expect(readIndex(marker(job.run_id))).toEqual(pointer)
  expect(query).not.toHaveBeenCalled()
  expect(submitJob).toHaveBeenCalledTimes(1)
})

it('keeps broken history out of startup and validates archived batch membership even outside a requested page', async () => {
  manifest(2)
  const { batch_id, jobs }: any = await manager.batch({ manifest_path, wait: true }, ctx())
  await manager.dispose()
  const file = index(jobs[1].run_id)
  const original = readIndex(file)
  writeIndex(file, { ...original, workspace: root })
  manager = newManager()
  await manager.start()
  await expect(manage({ action: 'status', batch_id, limit: 1 })).rejects.toThrow(/批次运行记录/)
  writeIndex(file, original)
  expect(await manage({ action: 'status', batch_id, limit: 1 })).toMatchObject({ total: 2, completed: 2 })
  rmSync(file)
  symlinkSync(index(jobs[0].run_id), file)
  await manager.dispose()
  manager = newManager()
  await manager.start()
  expect(await manage({ action: 'list', active_only: true })).toMatchObject({ total: 0 })
  expect(await manage({ action: 'list' })).toMatchObject({ total: 1, skipped: 1 })
  await expect(manage({ action: 'result', run_id: jobs[1].run_id })).rejects.toThrow()
  await expect(manage({ action: 'status', batch_id })).rejects.toThrow()
})

it('uses the UTC ID date, restricts directory reads and validates list-only filters', async () => {
  const job: any = await manager.run({ netlist_content: 'deck' }, ctx())
  const old = '20000229T100000Z-8888888888888888'
  const dir = join(root, 'simulation/jobs', '20000229')
  mkdirSync(dir, { mode: 0o700 })
  writeIndex(index(old), { ...readIndex(index(job.run_id)), run_id: old, job_tag: 'ns_' + old.slice(-16) })
  symlinkSync(dir, join(root, 'simulation/jobs', '19990101'))
  await manager.dispose()
  manager = newManager()
  await manager.start()
  const range = {
    action: 'list',
    engine: 'spectre',
    from_date: '20000229',
    to_date: '20000229',
    workspace: workspaceDir,
    status_filter: 'ok',
  }
  expect(await manage(range)).toMatchObject({
    total: 1,
    jobs: [{ engine: 'spectre', run_id: old, workspace: workspaceDir }],
  })
  expect(await manage({ ...range, workspace: root })).toMatchObject({ total: 0 })
  expect(await manage({ ...range, status_filter: 'pending' })).toMatchObject({ total: 0 })
  expect(await manage({ action: 'status', run_id: old })).toMatchObject({ status: 'ok' })
  await expect(manage({ action: 'list', from_date: '19990101', to_date: '19990101' })).rejects.toThrow(/目录权限/)
  for (const invalid of [
    { from_date: '20260229' },
    { to_date: '2026-03-01' },
    { from_date: '20000301', to_date: '20000229' },
    { workspace: 'relative' },
    { engine: 'other' },
    { limit: 101 },
    { action: 'status', run_id: old, active_only: false },
  ])
    await expect(manage({ action: 'list', ...invalid })).rejects.toThrow()
})

it('routes Maestro jobs without applying the Spectre schema and paginates one combined timeline', async () => {
  const job: any = await manager.run({ netlist_content: 'deck' }, ctx())
  await manager.dispose()
  const run_id = job.run_id.slice(0, -16) + 'abababababababab'
  const row = { engine: 'maestro', run_id, status: 'running', created_at: '2099-01-01T00:00:00.000Z' }
  const file = join(activeDir(), 'maestro-' + run_id + '.json')
  writeIndex(file, { engine: 'maestro', run_id })
  writeIndex(index(run_id), {
    ...row,
    host: hostname(),
    uid: userInfo().uid,
    scratch,
    workspace: workspaceDir,
    schema_version: 1,
    managed_by: 'novalab',
    execution: 'local',
    result: { data: 'x'.repeat(300000) },
  })
  manager = newManager()
  const list = vi.fn().mockResolvedValue([row])
  const lookup = vi.fn().mockResolvedValue(row)
  manager.maestro = { list, manage: lookup }
  await manager.start()
  expect(await manage({ action: 'status', run_id: job.run_id })).toMatchObject({ engine: 'spectre' })
  expect(lookup).not.toHaveBeenCalled()
  expect(await manage({ action: 'status', run_id })).toEqual(row)
  expect(await manage({ action: 'list', limit: 1 })).toMatchObject({ total: 2, jobs: [row] })
  expect(await manage({ action: 'list', limit: 1, offset: 1 })).toMatchObject({
    total: 2,
    jobs: [{ run_id: job.run_id }],
  })
  expect(await manage({ action: 'list', engine: 'maestro', active_only: true })).toMatchObject({
    total: 1,
    jobs: [row],
  })
  expect(list).toHaveBeenLastCalledWith(
    expect.objectContaining({ engine: 'maestro', active_only: true }),
    expect.any(AbortSignal),
  )
  expect(await manage({ action: 'list', engine: 'spectre' })).toMatchObject({
    total: 1,
    jobs: [{ run_id: job.run_id }],
  })
  list.mockRejectedValue(new Error('Maestro history unavailable'))
  expect(await manage({ action: 'list' })).toMatchObject({
    total: 1,
    partial: true,
    unavailable_engine: 'maestro',
    jobs: [{ run_id: job.run_id }],
  })
  await expect(manage({ action: 'list', engine: 'maestro' })).rejects.toThrow(/history unavailable/)
  lookup.mockResolvedValueOnce(undefined)
  await expect(manage({ action: 'result', run_id })).rejects.toThrow(/找不到/)
  expect(existsSync(file)).toBe(true)
})

it('cleans pointers left on either side of the atomic job commit and never replays a cancelled run', async () => {
  const { run_id }: any = await manager.run({ netlist_content: 'slow', wait: false }, ctx())
  const pointer = readIndex(marker(run_id))
  await manage({ action: 'cancel', run_id })
  expect(await manage({ action: 'wait', run_id, wait_timeout_sec: 3 })).toMatchObject({ status: 'cancelled' })
  await manager.dispose()
  expect(existsSync(marker(run_id))).toBe(false)
  writeIndex(marker(run_id), pointer)
  const missing = '20001231T235959Z-0000000000000001'
  writeIndex(marker(missing), { ...pointer, run_id: missing })
  const run = vi.spyOn(service, 'runPrepared')
  manager = newManager()
  await manager.start()
  expect(readdirSync(activeDir())).toEqual([])
  expect(await manage({ action: 'status', run_id })).toMatchObject({ status: 'cancelled' })
  expect(run).not.toHaveBeenCalled()
})

it('never dispatches orphaned pending jobs and still accounts for a previously submitted job', async () => {
  manifest(3)
  const { submitJob, query } = mockCluster()
  const { batch_id, jobs }: any = await manager.batch(
    { execution: 'cluster', threads: 2, max_parallel: 1, manifest_path },
    ctx(),
  )
  await manager.dispose()
  rmSync(index(batch_id, 'batches'))
  manager = newManager()
  await manager.start()
  expect(query).toHaveBeenCalled()
  expect(await manage({ action: 'list', active_only: true })).toMatchObject({
    total: 1,
    jobs: [{ run_id: jobs[0].run_id, status: 'queued' }],
  })
  expect(await manage({ action: 'list', status_filter: 'interrupted' })).toMatchObject({ total: 2 })
  expect(submitJob).toHaveBeenCalledTimes(1)
})

it('refuses to redispatch a pending index containing a previous submission receipt', async () => {
  manifest(2)
  const { submitJob } = mockCluster()
  const { jobs }: any = await manager.batch({ execution: 'cluster', threads: 2, max_parallel: 1, manifest_path }, ctx())
  await manager.dispose()
  const file = index(jobs[0].run_id)
  writeIndex(file, { ...readIndex(file), status: 'pending' })
  manager = newManager()
  await expect(manager.start()).rejects.toThrow(/已经派发/)
  expect(submitJob).toHaveBeenCalledTimes(1)
})

it('shows a node input failure in sim_job logs even before Spectre writes a log', async () => {
  mockCluster()
  const { run_id }: any = await manager.run({ netlist_content: 'deck', execution: 'cluster', threads: 2 }, ctx())
  const message = 'Spectre input unavailable or changed: /shared/model.scs\n'
  writeFileSync(join(scratch, 'scratch', run_id, 'qsub.log'), message)
  expect(await manage({ action: 'logs', run_id })).toMatchObject({ log: '', scheduler_log: message })
})
