import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { hostname, tmpdir, userInfo } from 'node:os'
import { basename, join } from 'node:path'
import { MaestroJobs } from '../src/maestro-jobs.ts'
import type { Scheduler } from '../src/cluster-scheduler.ts'
import { fingerprint } from '../src/cluster-storage.ts'
import { location, runInput, planRun, verifyPaths, exactCapability, type Snapshot } from '../src/maestro-plan.ts'
import type { Operation } from '../src/maestro-worker.ts'
import type { VirtuosoInstanceRecord } from '../src/virtuoso-registry.ts'
import { SimulationJobs } from '../src/sim-jobs.ts'
import { SimulationEnvironment } from '../src/sim-environment.ts'
import { SpectreService } from '../src/spectre.ts'

let home: string, service: SpectreService, env: SimulationEnvironment, jobs: SimulationJobs, maestro: MaestroJobs
const scheduler = vi.fn<Scheduler>()
const pool = {
  pinMaestro: vi.fn(),
  reclaimMaestro: vi.fn(async () => true),
  unpinMaestro: vi.fn(async () => {}),
  getSessionInstanceIds: () => [input.instance_id],
}
const input = { instance_id: 'managed_xvfb-13-50', session: 's1' }
const v = {
  ic: 'IC261',
  isr: null,
  mode: 'LSCS',
  functions: ['maeRunSimulation', 'maeSetJobPolicy'],
  version: 'IC26.1-64b.42',
  installRoot: '/IC261',
}
const inspect = async () => ({ ...v, editing: true, session: 's1', complete: false, policies: [] })
const registered = (id: string) =>
  ({
    instance_id: id,
    pid: 13,
    start_ticks: 50,
    boot_id: 'boot',
    port: 26001,
    kind: id.startsWith('gui') ? 'gui' : 'managed_xvfb',
  }) as VirtuosoInstanceRecord
let current: Snapshot, states: Record<string, unknown>, calls: Operation[]
const worker = vi.fn(async (action: Operation, _root: string, _binding: unknown, data: Record<string, unknown>) => {
  calls.push(action)
  if (action === 'submit') renameSync(join(_root, 'ready'), join(_root, 'submission-started'))
  const r = states[action]
  if (r instanceof Error) throw r
  if (action === 'snapshot') return current
  if (action === 'submit') {
    const job = readFileSync(index(String(data.run_id)), 'utf8')
    expect(JSON.parse(job).status).toBe('submitting')
    expect(existsSync(marker(String(data.run_id)))).toBe(true)
  }
  return r
})
function setup() {
  jobs = new SimulationJobs(home, service, env)
  maestro = new MaestroJobs(home, pool, env, () => jobs.start(), { worker, inspect, registered, plan: planRun })
  jobs.maestro = maestro
}
const signal = new AbortController().signal
const run = (extra: object = {}) =>
  maestro.run({ ...input, ...extra }, { workspaceDir: home, sessionId: 'a', signal }) as Promise<any>
const manage = (action: string, run_id?: string, params: object = {}) =>
  jobs.manage({ action, run_id, ...params }, signal) as Promise<any>
const index = (id: string) => join(home, 'simulation', 'jobs', id.slice(0, 8), id + '.json')
const marker = (id: string) => join(home, 'simulation', 'active', hostname(), 'maestro-' + id + '.json')
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'maestro-jobs-'))
  vi.stubEnv('DSH_HOME', home)
  env = new SimulationEnvironment(home, scheduler)
  service = new SpectreService({ userSimDir: home })
  current = {
    design: ['lib', 'cell', 'maestro'],
    tests: ['ac'],
    corners: [],
    results_dir: home,
    netlist_dirs: [],
    mode: 'LSCS',
    policies: [null, 'ac'].flatMap((test) =>
      (['simulation', 'netlisting'] as const).map((jobType) => ({
        test,
        jobType,
        method: 'Local',
        name: '',
        queue: '',
        maxJobs: 1,
        cpuPerJob: 1,
      })),
    ),
    threads: { ac: 1 },
  }
  const active = { state: 'running', history: 'Interactive.9' }
  states = {
    submit: active,
    status: active,
    logs: { ...active, log: 'log' },
    cancel: { ...active, state: 'cancelling' },
    restore: { restored: true },
    result: { execution_outcome: 'succeeded', verification_state: 'verified_fail' },
  }
  calls = []
  setup()
})
afterEach(async () => {
  await maestro.dispose()
  await jobs.dispose()
  await service.dispose()
  env.dispose()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  rmSync(home, { recursive: true, force: true })
})

it('chooses by intent and workload, preserves an explicit location and never reinterprets a build as ISR', () => {
  const where = (patch: object) => location(runInput.parse({ ...input, ...patch }), current)
  expect(where({})).toBe('local')
  expect(where({ workload: 'compute' })).toBe('cluster')
  current.corners = ['TT', 'SS']
  expect(where({})).toBe('cluster')
  expect(where({ execution: 'local' })).toBe('local')
  expect(where({ workload: 'interactive', queue: 'q' })).toBe('cluster')
  expect(() => where({ execution: 'local', queue: 'q' })).toThrow()
  expect(() => where({ execution: 'current', threads: 2 })).toThrow()
  const record = {
    ic: 'IC261',
    isr: 'ISR7',
    mode: 'LSCS' as const,
    functions: ['maeRunSimulation'],
    verified_at: '2020-01-01',
    valid_until: '2099-01-01',
  }
  expect(exactCapability([record], v)).toBeUndefined()
  const mapped = { ...record, version: v.version, install_root: v.installRoot }
  expect(exactCapability([mapped], v)?.isr).toBe('ISR7')
  expect(exactCapability([mapped], { ...v, installRoot: '/other' })).toBeUndefined()
  expect(exactCapability([mapped, mapped], v)).toBeUndefined()
})
it('persists the intent before submit, reattaches across restarts and never confuses execution with verification', async () => {
  const { run_id, bridge_run_id } = await run()
  expect(calls).toEqual(['snapshot', 'submit'])
  expect(bridge_run_id).toBe(run_id.toLowerCase())
  expect(statSync(index(run_id)).mode & 0o777).toBe(0o600)
  expect((await manage('logs', run_id)).log).toBe('log')
  await maestro.dispose()
  await jobs.dispose()
  setup()
  expect((await manage('list', undefined, { active_only: true })).total).toBe(1)
  expect(await manage('wait', run_id, { wait_timeout_sec: 0 })).toMatchObject({
    wait_timed_out: true,
    status: 'running',
  })
  states.status = { state: 'completed', history: 'Interactive.9' }
  expect(await manage('result', run_id)).toMatchObject({
    status: 'completed',
    execution_outcome: 'succeeded',
    verification_state: 'verified_fail',
  })
  expect(existsSync(marker(run_id))).toBe(false)
  expect(calls.filter((x) => x === 'submit')).toHaveLength(1)
  expect(pool.unpinMaestro).toHaveBeenCalledWith(run_id)
  expect(
    (await manage('list', undefined, { from_date: run_id.slice(0, 8), engine: 'maestro', workspace: home })).total,
  ).toBe(1)
  expect((await manage('list', undefined, { engine: 'spectre' })).total).toBe(0)
})
it('never promotes a lost reply to a cancellable history and never retries the submission', async () => {
  states.submit = Error('lost')
  const active = states.status
  states.status = states.reconcile = { state: 'unknown' }
  const job = await run()
  expect(job.status).toBe('unknown')
  expect((await manage('cancel', job.run_id)).status).toBe('unknown')
  expect(calls).not.toContain('cancel')
  await expect(run()).rejects.toThrow('待核实')
  states.reconcile = active
  expect((await manage('status', job.run_id)).history).toBe('Interactive.9')
  states.status = { state: 'running', history: 'wrong' }
  expect((await manage('cancel', job.run_id)).status).toBe('unknown')
  expect(calls).not.toContain('cancel')
  states.status = states.reconcile
  expect((await manage('cancel', job.run_id)).status).toBe('cancelling')
  await manage('cancel', job.run_id)
  expect(calls.filter((x) => x === 'cancel')).toHaveLength(1)
  expect(calls.filter((x) => x === 'submit')).toHaveLength(1)
})
it('requests consent for GUI changes only, binds it to the actual snapshot and restores after completion', async () => {
  const opts = { instance_id: 'gui-13-50', threads: 1 }
  current.threads.ac = null
  const preview = await run(opts)
  expect(preview.status).toBe('confirmation_required')
  current.design[1] = 'other'
  const check = await run({ ...opts, confirm_changes: preview.confirm_changes })
  expect(check.status).toBe('confirmation_required')
  expect(calls).toEqual(['snapshot', 'snapshot'])
  states.apply = { ...current, threads: { ac: 1 } }
  const job = await run({ ...opts, confirm_changes: check.confirm_changes })
  expect(job.status).toBe('running')
  expect(calls).not.toContain('restore')
  states.status = { state: 'completed', history: 'Interactive.9' }
  expect((await manage('result', job.run_id)).restoration).toBe('restored')
  expect(calls.slice(-2)).toEqual(['restore', 'result'])
})
it('restores a failed readback and never starts the simulation', async () => {
  current.threads.ac = null
  states.apply = current
  const job = await run({ threads: 1 })
  expect(job).toMatchObject({ status: 'failed', restoration: 'restored' })
  expect(calls).toEqual(['snapshot', 'apply', 'restore'])
})
it('recovers a pre-submit interruption without sending the run', async () => {
  const { run_id } = await run()
  await maestro.dispose()
  await jobs.dispose()
  const file = index(run_id)
  const j = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...j, status: 'preparing', history: undefined, restore_pending: true }))
  calls = []
  setup()
  expect(await manage('status', run_id)).toMatchObject({ status: 'failed', restoration: 'restored' })
  expect(calls).toEqual(['restore'])
})

it('releases a rejected submission and can immediately use the same session', async () => {
  worker
    .mockImplementationOnce(async () => current)
    .mockImplementationOnce(async () => {
      throw Error('blocked before start')
    })
  const job = await run()
  expect(job.status).toBe('failed')
  expect(existsSync(marker(job.run_id))).toBe(false)
  expect((await run()).status).toBe('running')
})
it('reads the local manifest before attempting online reconciliation after receipt loss', async () => {
  states.submit = { state: 'unknown' }
  const job = await run()
  states.status = { state: 'completed', history: 'Interactive.9' }
  states.reconcile = states.result = Error('gone')
  states.offline = { execution_outcome: 'succeeded', verification_state: 'unverified' }
  expect(await manage('result', job.run_id)).toMatchObject({ status: 'completed', execution_outcome: 'succeeded' })
  expect(calls).not.toContain('reconcile')
})
it('retries transient restore failures and releases a dead instance after bounded attempts', async () => {
  current.threads.ac = null
  states.apply = current
  states.restore = { restored: false, retryable: true, reason: 'busy' }
  const job = await run({ threads: 1 })
  expect(job.restore_pending).toBe(true)
  expect(pool.unpinMaestro).not.toHaveBeenCalled()
  states.restore = Error('gone')
  expect((await manage('status', job.run_id)).restore_pending).toBe(true)
  expect((await manage('status', job.run_id)).restore_pending).toBe(false)
  expect(existsSync(marker(job.run_id))).toBe(false)
  expect(pool.unpinMaestro).toHaveBeenCalledWith(job.run_id)
})
it('isolates corrupt history and refuses to ignore an invalid active pointer when submitting', async () => {
  const { run_id } = await run()
  await maestro.dispose()
  await jobs.dispose()
  const bad = run_id.slice(0, -16) + 'a'.repeat(16)
  writeFileSync(marker(bad), '{}', { mode: 0o600 })
  writeFileSync(index(bad), 'bad', { mode: 0o600 })
  setup()
  expect(await manage('list', undefined, { engine: 'maestro' })).toMatchObject({ partial: true, total: 1 })
  await expect(run()).rejects.toThrow(/索引/)
  expect((await manage('status', run_id)).status).toBe('running')
})

it('withdraws an unclaimed launch ticket after a crash and cleans an orphan pointer', async () => {
  const { run_id } = await run()
  await maestro.dispose()
  await jobs.dispose()
  const dir = join(home, 'simulation', 'maestro', run_id.slice(0, 8), run_id)
  const record = JSON.parse(readFileSync(index(run_id), 'utf8'))
  writeFileSync(index(run_id), JSON.stringify({ ...record, status: 'submitting', history: undefined }))
  renameSync(join(dir, 'submission-started'), join(dir, 'ready'))
  const other = run_id.slice(0, -16) + 'b'.repeat(16)
  const pointer = JSON.parse(readFileSync(marker(run_id), 'utf8'))
  writeFileSync(marker(other), JSON.stringify({ ...pointer, run_id: other }), { mode: 0o600 })
  setup()
  calls = []
  expect((await manage('status', run_id)).status).toBe('failed')
  expect(existsSync(marker(other))).toBe(false)
  expect(existsSync(join(dir, 'ready'))).toBe(false)
  expect(calls).toEqual([])
})
it('returns on the wait deadline without aborting delayed observation or cancelling', async () => {
  const { run_id } = await run()
  let release!: (r: unknown) => void
  const delayed = new Promise<unknown>((resolve) => {
    release = resolve
  })
  worker.mockImplementationOnce(async () => delayed)
  try {
    const result = await manage('wait', run_id, { wait_timeout_sec: 0.04 })
    expect(result).toMatchObject({ wait_timed_out: true, status: 'running' })
  } finally {
    release(states.status)
  }
  states.progress = { completed: 1, total: 3 }
  expect((await manage('status', run_id)).progress).toEqual({ completed: 1, total: 3 })
  expect(calls).not.toContain('cancel')
})

it('keeps the cleanup pointer across restarts until detached recovery succeeds', async () => {
  const { run_id } = await run()
  await maestro.dispose()
  await jobs.dispose()
  setup()
  states.status = { state: 'completed', history: 'Interactive.9' }
  pool.reclaimMaestro.mockResolvedValueOnce(false)
  expect(await manage('status', run_id)).toMatchObject({ status: 'completed', reclaim_pending: true })
  expect(existsSync(marker(run_id))).toBe(true)
  await maestro.dispose()
  await jobs.dispose()
  setup()
  expect(await manage('status', run_id)).toMatchObject({ status: 'completed', reclaim_pending: false })
  expect(existsSync(marker(run_id))).toBe(false)
  expect(pool.reclaimMaestro).toHaveBeenCalledTimes(2)
  expect(calls.filter((x) => x === 'submit')).toHaveLength(1)
  expect(calls.filter((x) => x === 'result')).toHaveLength(1)
})

it('checks LSCS cluster storage independently of stale ASI paths and preserves other modes', async () => {
  const root = userInfo().homedir
  const results = join(root, basename(home), 'maestro')
  const snap = { ...current, results_dir: results, use_local_psf_dir: false }
  expect(await verifyPaths(snap, [root])).toEqual([results])
  expect(existsSync(results)).toBe(false)
  snap.netlist_dirs = ['/tmp/Interactive.0/psf/ac/netlist']
  expect(await verifyPaths(snap, [root])).toEqual([results])
  for (const value of [true, null, undefined]) {
    const unsafe = { ...snap, use_local_psf_dir: value }
    await expect(verifyPaths(unsafe, [root])).rejects.toThrow('useLocalPsfDir')
    expect(await verifyPaths(unsafe)).toEqual([results, ...snap.netlist_dirs])
  }
  await expect(verifyPaths({ ...snap, mode: 'ICRP' }, [root])).rejects.toThrow('共享路径')
  await expect(verifyPaths({ ...snap, mode: 'ICRP', netlist_dirs: [] }, [root])).rejects.toThrow('网表目录')
  await expect(verifyPaths({ ...snap, results_dir: '/tmp' }, ['/tmp'])).rejects.toThrow('共享路径')
  await expect(verifyPaths(snap, [results])).rejects.toThrow()
  await expect(verifyPaths(snap, [root + '-other'])).rejects.toThrow('共享路径')
  const link = join(home, 'broken')
  symlinkSync(join(home, 'missing'), link)
  await expect(verifyPaths({ ...snap, results_dir: join(link, 'results') }, [root])).rejects.toThrow('链接失效')
})

it('submits a first LSCS History once only after live access, shared root and policy readback agree', async () => {
  const dir = join(home, 'site')
  mkdirSync(dir, { mode: 0o700 })
  vi.stubEnv('NOVOSENSE_SIMULATION_DIR', dir)
  vi.stubEnv('NOVOSENSE_ADMIN_USERS', '')
  vi.stubEnv('NOVOSENSE_ADMIN_GROUP', '')
  const shared = userInfo().homedir
  const now = new Date().toISOString()
  const nodes = [{ name: 'host1', cpus: 4, memory_mb: 4096, features: 'cpu' }]
  const part = { name: 'q', nodes, fingerprint: fingerprint(nodes) }
  const save = (name: string, data: object) =>
    writeFileSync(join(dir, name + '.json'), JSON.stringify({ ...data, cluster_id: 'test', schema_version: 1 }), { mode: 0o600 })
  save('site-config', { slurm_bin: dir, fsquota: join(dir, 'fsquota') })
  save('cluster-topology', { updated_at: now, source_host: 'host1', revision: 1, partitions: [part] })
  const row = { ...v, isr: 'ISR2', partition: part.name, verified_at: now, valid_until: '2099-01-01T00:00:00Z' }
  save('maestro-capabilities', { records: [{ ...row, install_root: v.installRoot }] })
  save('eda-compatibility', {
    records: [{ ...row, shared_root: shared, fingerprint: part.fingerprint, spectre: 'SPECTRE261' }],
  })
  save('job-policies', { records: [{ ...row, name: 'site', method: 'LBS', max_jobs: 1, cpu_per_job: 1 }] })
  const partition = { name: 'q', allowed: false, cpu_limit: 1 }
  const { uid, username } = userInfo()
  scheduler.mockImplementation(async (program, args) => {
    if (program.endsWith('sinfo')) return 'q|host1|4|4096|cpu|idle|0/4/0/4'
    if (program.endsWith('fsquota'))
      return JSON.stringify({ cluster_id: 'test', uid, account: username, partitions: [partition] })
    if (args[1] === 'config') return 'ClusterName = test'
    return 'PartitionName=q State=UP TotalNodes=1 AllocNodes=ALL AllowAccounts=ALL AllowGroups=ALL AllowQos=ALL'
  })
  const opts = { execution: 'cluster', queue: 'q', policy: 'site' }
  current.results_dir = join(shared, basename(home), 'maestro')
  current.use_local_psf_dir = false
  await expect(run(opts)).rejects.toThrow('个人权限')
  partition.allowed = true
  // A cached denial must not override a fresh permission change at submission.
  current.use_local_psf_dir = true
  await expect(run(opts)).rejects.toThrow('useLocalPsfDir')
  expect(calls).toEqual(['snapshot', 'snapshot'])
  current.use_local_psf_dir = false
  const policies = current.policies.map((p) => ({ ...p, method: 'LBS', queue: 'q', name: 'site' }))
  states.apply = { ...current, policies, use_local_psf_dir: true }
  expect(await run(opts)).toMatchObject({ status: 'failed', restoration: 'restored' })
  expect(calls).not.toContain('submit')
  states.apply = { ...current, policies }
  const out = await run(opts)
  expect(out).toMatchObject({ status: 'running', history: 'Interactive.9', execution: 'cluster' })
  expect(JSON.parse(readFileSync(index(out.run_id), 'utf8')).resolved_results_dir).toBe(current.results_dir)
  expect(calls.filter((x) => x === 'submit')).toHaveLength(1)
  expect(existsSync(current.results_dir)).toBe(false)
})
