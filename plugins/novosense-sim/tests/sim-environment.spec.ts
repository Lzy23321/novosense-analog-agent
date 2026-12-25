import { invokeTool } from './tool-pipeline.ts'
import { planRun, runInput, snapshotSchema } from '../src/maestro-plan.ts'
import { prepareCluster } from '../src/cluster-submit.ts'
import { runScheduler } from '../src/cluster-scheduler.ts'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, symlinkSync, chmodSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SimulationEnvironment } from '../src/sim-environment.ts'
import { fingerprint, privateStore } from '../src/cluster-storage.ts'
import { createEnvironmentTool } from '../src/sim-environment-tool.ts'

let base: string, dir: string, service: SimulationEnvironment
const { uid, username } = userInfo()
const header = { schema_version: 1, cluster_id: 'example' }
const nodes = [{ name: 'new01', cpus: 32, memory_mb: 32000, features: 'cpu' }]
const part = { name: 'custom', nodes, fingerprint: fingerprint(nodes) }
const record = {
  partition: part.name,
  fingerprint: part.fingerprint,
  spectre: 'SPECTRE231',
  verified_at: '2020-01-01T00:00:00Z',
  valid_until: '2099-01-01T00:00:00Z',
}
const pre = { action: 'preflight', spectre: 'SPECTRE231', threads: 4 } as const
const rule = 'PartitionName=custom State=UP TotalNodes=1 AllocNodes=ALL AllowAccounts=ALL AllowGroups=ALL AllowQos=ALL'
const account = {
  cluster_id: 'example',
  uid,
  account: username,
  partitions: [{ name: 'custom', allowed: true, cpu_limit: 8, cpu_used: 5 }],
}
const info = 'custom*|new01|32|32000|cpu|mix|12/20/0/32'
let output: Record<string, string>
const run = vi.fn(async (program: string, args: string[]) => {
  const key = program.endsWith('scontrol') ? args[1] : program.split('/').pop()!
  if (!(key in output)) throw Error('unavailable')
  return output[key]
})
const inspect = vi.fn(async () => ({
  ic: 'IC251',
  isr: 'ISR2',
  version: 'IC25.1 ISR2',
  installRoot: '/apps/IC251',
  functions: ['maeGetJobControlMode'],
  session: 'm1',
  editing: true,
  mode: 'LSCS',
  complete: true,
  policies: [
    {
      test: null,
      jobType: 'simulation' as const,
      name: 'site',
      queue: 'custom',
      method: 'LBS',
      maxJobs: 1,
      cpuPerJob: 4,
    },
  ],
}))
function save(name: string, data: object) {
  writeFileSync(join(dir, name + '.json'), JSON.stringify({ ...header, ...data }), { mode: 0o644 })
}
function configureSpectre(...versions: string[]) {
  save('site-config', {
    slurm_bin: base,
    fsquota: join(base, 'fsquota'),
    sge_bin: base,
    spectre_bins: Object.fromEntries(versions.map(version => [version, join(base, version)])),
  })
}
function topology(date = Date.now()) {
  save('cluster-topology', {
    updated_at: new Date(date).toISOString(),
    revision: 1,
    source_host: hostname(),
    partitions: [part],
  })
}
beforeEach(() => {
  base = mkdtempSync(join(userInfo().homedir, '.cluster-test-'))
  dir = join(base, 'simulation')
  mkdirSync(dir, { mode: 0o700 })
  mkdirSync(join(base, 'private'), { mode: 0o700 })
  for (const [key, value] of Object.entries({
    NOVOSENSE_SIMULATION_DIR: dir,
    DSH_HOME: join(base, 'private'),
    NOVOSENSE_ADMIN_USERS: '',
    NOVOSENSE_ADMIN_GROUP: '',
  }))
    vi.stubEnv(key, value)
  save('site-config', { slurm_bin: base, fsquota: join(base, 'fsquota') })
  topology()
  save('eda-compatibility', { records: [{ ...record, shared_root: base }] })
  output = { config: 'ClusterName = example', sinfo: info, partition: rule, fsquota: JSON.stringify(account) }
  service = new SimulationEnvironment(base, run, inspect)
})
afterEach(() => {
  service.dispose()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  vi.useRealTimers()
  rmSync(base, { force: true, recursive: true })
})

it.each(['resources', 'preflight', 'refresh', 'list'])('passes bare %s through the DSH output pipeline', async action => {
  const result = await invokeTool(createEnvironmentTool(service, () => []), { action })
  expect(result.value).toMatchObject({ action, partitions: [{ name: 'custom' }] })
  expect(result.value).not.toHaveProperty('selected_queue')
  expect(result.content[0]).toMatchObject({ type: 'text' })
  if (action === 'list') expect(result.value).not.toHaveProperty('observed_at')
  if (action === 'resources') expect(result.value).toMatchObject({ partitions: [{ cpu_remaining: 3, queueing_possible: false }] })
})

it('reports configured versions and current standalone evidence separately in one DSH resource query', async () => {
  configureSpectre('SPECTRE261', record.spectre)
  const row = { ...record, shared_root: base }
  save('eda-compatibility', {
    records: [
      row, { ...row, shared_root: dir },
      { ...row, spectre: 'SPECTRE261', ic: 'IC261', isr: 'ISR1' },
      { ...row, spectre: 'SPECTRE251', ic: 'IC251' },
      { ...row, spectre: 'SPECTRE241', isr: 'ISR1' },
      { ...row, spectre: 'SPECTRE211', valid_until: '2021-01-01T00:00:00Z' },
      { ...row, spectre: 'SPECTRE221', verified_at: '2098-01-01T00:00:00Z' },
      { ...row, spectre: 'SPECTRE201', partition: 'other' },
      { ...row, spectre: 'SPECTRE191', fingerprint: '0'.repeat(64) },
    ],
  })
  output.fsquota = JSON.stringify({
    ...account,
    partitions: [{ ...account.partitions[0], allowed: false, cpu_used: 8 }],
  })
  const tool = createEnvironmentTool(service, () => [])
  const { value, content } = await invokeTool(tool, { action: 'resources' })
  expect(value).toMatchObject({
    configured_spectre_versions: [record.spectre, 'SPECTRE261'],
    observed_at: expect.any(String), quota_at: expect.any(String), quota_source: 'live',
    partitions: [{
      name: part.name, verified_spectre_versions: [record.spectre], allowed: false, cpu_remaining: 0,
      reasons: ['access_denied'], state: 'observed',
    }],
  })
  expect(value).not.toHaveProperty('default_spectre')
  const message = content[0]
  if (message.type !== 'text') throw Error('expected the rendered resource summary')
  const { partition_count, ...rendered } = JSON.parse(message.text)
  expect(partition_count).toBe(1)
  expect(rendered).toEqual(value)
  expect(JSON.stringify(value)).not.toContain(base)
  expect(run).toHaveBeenCalledTimes(4)
  expect(inspect).not.toHaveBeenCalled()
  await expect(service.query({ action: 'resources', engine: 'maestro', ic: 'IC251' })).rejects.toThrow('preflight')
  // Revocation and permission changes apply even when the live observation is cached.
  save('eda-compatibility', { records: [] })
  expect((await service.query({ action: 'resources' })).partitions[0].verified_spectre_versions).toEqual([])
  chmodSync(join(dir, 'eda-compatibility.json'), 0o666)
  await expect(service.query({ action: 'resources' })).rejects.toThrow('权限')
  expect(run).toHaveBeenCalledTimes(4)
})

it('defaults only standalone preflight to the same single site version as submission', async () => {
  configureSpectre(record.spectre)
  for (const name of ['qsub', record.spectre]) writeFileSync(join(base, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  const tool = createEnvironmentTool(service, () => [])
  const target = await prepareCluster(service, { threads: 1 }, AbortSignal.timeout(5000))
  expect(target.spectre).toBe(record.spectre)
  expect((await invokeTool(tool, { action: 'resources' })).value).toMatchObject({
    configured_spectre_versions: [target.spectre], default_spectre: target.spectre,
  })
  expect((await invokeTool(tool, { action: 'preflight' })).value).toMatchObject({
    spectre: target.spectre, selected_queue: target.queue, status: 'ready',
  })
  const maestro = await invokeTool(tool, { action: 'preflight', engine: 'maestro' })
  expect(maestro.value).not.toHaveProperty('spectre')
  expect(maestro.value).not.toHaveProperty('default_spectre')
  expect(maestro.value).toMatchObject({ partitions: [{ reasons: expect.arrayContaining(['spectre_version_required']) }] })
  const row = { ...record, shared_root: dir }
  save('eda-compatibility', { records: [row] })
  expect((await service.query({ action: 'preflight' })).partitions[0].reasons).toContain('shared_path_unverified')
  save('eda-compatibility', { records: [{ ...row, shared_root: base, ic: 'IC251', isr: 'ISR2' }] })
  expect((await service.query({ action: 'preflight' })).partitions[0].reasons).toContain('combination_unverified')
})

it('does not infer a default from evidence or substitute an explicit version', async () => {
  for (const versions of [[], [record.spectre, 'SPECTRE261']]) {
    configureSpectre(...versions)
    const result = await service.query({ action: 'preflight' })
    expect(result.spectre).toBeUndefined()
    expect(result.selected_queue).toBeUndefined()
    expect(result.partitions[0].reasons).toContain('spectre_version_required')
    await expect(prepareCluster(service, { threads: 1 }, AbortSignal.timeout(5000))).rejects.toThrow('明确指定')
  }
  expect((await service.query(pre)).status).toBe('ready')
  const other = await service.query({ ...pre, spectre: 'SPECTRE261' })
  expect(other).toMatchObject({ spectre: 'SPECTRE261', status: 'not_ready' })
  expect(other.partitions[0].reasons).toContain('combination_unverified')
  configureSpectre('SPECTRE261')
  const unsupported = await service.query(pre)
  expect(unsupported).toMatchObject({ spectre: record.spectre, status: 'not_ready' })
  expect(unsupported.partitions[0].reasons).toContain('spectre_version_not_configured')
  expect(await service.query({ action: 'preflight' })).toMatchObject({ spectre: 'SPECTRE261', status: 'not_ready' })
})

it('withholds standalone version evidence on stale topology, live drift or an unverifiable cluster', async () => {
  configureSpectre(record.spectre)
  const refresh = async () => (await service.query({ action: 'refresh' })).partitions[0]
  topology(Date.now() - 7 * 86400000)
  expect(await refresh()).toMatchObject({ verified_spectre_versions: [], reasons: ['topology_expired'] })
  topology()
  output.sinfo = info.replace('new01', 'new02')
  expect(await refresh()).toMatchObject({ verified_spectre_versions: [], reasons: ['membership_changed'] })
  output.config = 'ClusterName = unexpected'
  expect(await refresh()).toMatchObject({ verified_spectre_versions: [], reasons: expect.arrayContaining(['live_unavailable']) })
})

it('list does no scheduler/CIW work, observations coalesce for 15s, explicit refresh bypasses', async () => {
  const resource = { action: 'resources' } as const
  vi.useFakeTimers({ toFake: ['Date'] })
  expect((await service.query({ action: 'list' })).partitions[0].total_cpu).toBe(32)
  expect(run).not.toHaveBeenCalled()
  const [first, second] = await Promise.all([service.query(resource), service.query(resource)])
  expect(first).toEqual(second)
  expect(first.partitions[0]).toMatchObject({ cpu_limit: 8, idle_cpu: 20, cpu_remaining: 3 })
  await service.query(resource)
  expect(run).toHaveBeenCalledTimes(4)
  vi.advanceTimersByTime(15001)
  expect(run).toHaveBeenCalledTimes(4)
  await service.query(resource)
  await service.query({ action: 'refresh' })
  expect(run).toHaveBeenCalledTimes(12)
  expect(inspect).not.toHaveBeenCalled()
})

it('persists scoped ceilings without transient usage, refuses unrecognized schemas', async () => {
  await service.query({ action: 'refresh' })
  const store = await privateStore(dir, 'example')
  const path = join(base, 'private', 'simulation', store.key, 'user-resources.json')
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(readFileSync(path, 'utf8')).not.toContain('cpu_used')
  expect((await service.query({ action: 'list' })).quota_source).toBe('cached')
  expect((await service.query({ action: 'list', account: 'other' })).quota_source).toBe('unknown')
  expect((await service.query({ ...pre, account: 'other' })).status).toBe('not_ready')
  writeFileSync(path, '{"schema_version":2}')
  await expect(service.query({ action: 'refresh' })).rejects.toThrow('版本')
  expect(readFileSync(path, 'utf8')).toContain(':2')
})

it('allows queuing, respects explicit names and denies personal or per-node overcommit', async () => {
  output.sinfo = info.replace('mix|12/20', 'alloc|32/0')
  expect(await service.query(pre)).toMatchObject({
    selected_queue: 'custom',
    partitions: [{ state: 'ready', queueing_possible: true }],
  })
  expect((await service.query({ ...pre, queue: 'different' })).status).toBe('queue_not_in_snapshot')
  const large = await service.query({ ...pre, queue: 'custom', threads: 33 })
  expect(large.partitions[0].reasons).toEqual(
    expect.arrayContaining(['cpu_limit_exceeded', 'single_node_capacity_exceeded']),
  )
  expect(large.selected_queue).toBeUndefined()
  expect(run.mock.calls.find((c) => c[1].includes('-p'))?.[1]).toContain('custom')
  expect(inspect).not.toHaveBeenCalled()
})

it('does not use expired evidence, changed membership or an invalid live identity', async () => {
  topology(Date.now() - 7 * 86400000)
  expect((await service.query(pre)).partitions[0].reasons).toContain('topology_expired')
  topology()
  output.sinfo += '\n' + info.replace('new01', 'new02')
  expect((await service.query(pre)).partitions[0].reasons).toContain('membership_changed')
  output.sinfo = info
  output.partition = rule.replace('AllocNodes=ALL', 'AllocNodes=otherhost')
  expect((await service.query(pre)).partitions[0].state).toBe('blocked')
  output.config = 'ClusterName = another'
  const stale = await service.query(pre)
  expect(stale).toMatchObject({ quota_source: 'stale', status: 'not_ready' })
  expect(stale.partitions[0].idle_cpu).toBeUndefined()
})

it('never interprets unrecognized or ambiguous quota output as permission', async () => {
  for (const value of [
    {},
    [account, account],
    { ...account, uid: uid + 1 },
    { ...account, partitions: [{ name: 'custom', allowed: null, cpu_limit: null }] },
  ]) {
    output.fsquota = JSON.stringify(value)
    const result = await service.query(pre)
    expect(result.selected_queue).toBeUndefined()
    expect(result.partitions[0].reasons).toContain('access_unknown')
  }
  delete output.fsquota
  expect((await service.query(pre)).partitions[0].idle_cpu).toBe(20)
})

it('checks real scratch, site files and private links', async () => {
  const local = new SimulationEnvironment('/var/tmp', run, inspect)
  expect((await local.query(pre)).partitions[0].reasons).toContain('local_scratch')
  local.dispose()
  chmodSync(join(dir, 'site-config.json'), 0o666)
  await expect(service.query(pre)).rejects.toThrow('权限')
  chmodSync(join(dir, 'site-config.json'), 0o644)
  symlinkSync(join(dir, 'site-config.json'), join(base, 'private', 'simulation', 'user-preferences.json'))
  await expect(service.query(pre)).rejects.toThrow()
})

it('uses exact IC/ISR, explicit existing session and approved job policies only', async () => {
  const args = { ...pre, engine: 'maestro' as const, ic: 'IC251', isr: 'ISR2' }
  expect((await service.query(args)).partitions[0].reasons).toContain('instance_required')
  expect(inspect).not.toHaveBeenCalled()
  const combo = { ...record, ic: args.ic, isr: args.isr, shared_root: base, mode: 'LSCS' }
  save('eda-compatibility', { records: [combo] })
  save('maestro-capabilities', { records: [{ ...combo, functions: ['maeGetJobControlMode'] }] })
  save('job-policies', { records: [{ ...combo, name: 'site', method: 'LBS', max_jobs: 2, cpu_per_job: 4 }] })
  const actual = { ...args, instance_id: 'managed', session: 'm1' }
  expect((await service.query(actual, new Set(['managed']))).selected_queue).toBe('custom')
  expect(inspect).toHaveBeenCalledWith(
    expect.objectContaining({ allowedManagedIds: new Set(['managed']), session: 'm1' }),
  )
  expect((await service.query({ ...actual, isr: 'ISR3' })).status).toBe('not_ready')
  expect((await service.query({ ...actual, threads: 2 })).partitions[0].reasons).toContain('policy_resources_mismatch')
  expect((await service.query({ ...actual, jobs: 2 })).partitions[0].reasons).toContain('policy_resources_mismatch')
  const current = await inspect()
  inspect.mockResolvedValueOnce({ ...current, policies: [{ ...current.policies[0], method: 'Command' }] })
  expect((await service.query(actual)).partitions[0].reasons).toContain('policy_unverified')
  inspect.mockResolvedValueOnce({ ...current, policies: [{ ...current.policies[0], maxJobs: 4 }] })
  expect((await service.query(actual)).partitions[0].reasons).toContain('policy_capacity_exceeded')
  save('maestro-capabilities', { records: [] })
  expect((await service.query(actual)).partitions[0].reasons).toContain('maestro_api_unverified')
})

it('executes the registered tool against real fixed-argument mock programs and blocks linked programs', async () => {
  const script = (name: string, body: string) =>
    writeFileSync(join(base, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 })
  script('sinfo', "echo '" + info + "'")
  script('scontrol', 'if [ "$2" = config ]; then echo "ClusterName = example"; else echo "' + rule + '"; fi')
  script('fsquota', "echo '" + JSON.stringify(account) + "'")
  rmSync(join(dir, 'cluster-topology.json'))
  const admin = fileURLToPath(new URL('../../../scripts/cluster-admin.py', import.meta.url))
  const published = execFileSync('python3.11', ['-I', admin, 'discover'], { encoding: 'utf8' })
  expect(JSON.parse(published)).toMatchObject({ status: 'updated', revision: 1 })
  const live = new SimulationEnvironment(base)
  const tool = createEnvironmentTool(live, () => [])
  const response = await invokeTool(tool, pre)
  expect(response.value).toMatchObject({ status: 'ready', selected_queue: 'custom' })
  expect((await live.query(pre)).status).toBe('ready')
  // Safe software symlink chain works; writable symlink target or broken link fails closed.
  const realQuota = join(base, 'fsquota-real')
  writeFileSync(realQuota, readFileSync(join(base, 'fsquota')), { mode: 0o755 })
  rmSync(join(base, 'fsquota'))
  symlinkSync(realQuota, join(base, 'fsquota'))
  expect((await live.query(pre)).status).toBe('ready')
  chmodSync(realQuota, 0o777)
  expect((await live.query(pre)).status).toBe('not_ready')
  chmodSync(realQuota, 0o755)
  rmSync(join(base, 'fsquota'))
  symlinkSync(join(base, 'fsquota'), join(base, 'fsquota'))
  expect((await live.query(pre)).status).toBe('not_ready')
  live.dispose()
})

it('natively parses FastOne qos_associations with multi-assoc aggregation and unlimited partitions', async () => {
  const rockyNodes = [{ name: 'r01', cpus: 256, memory_mb: 891289, features: '(null)' }]
  const rocky = { name: 'rocky8', nodes: rockyNodes, fingerprint: fingerprint(rockyNodes) }
  const analogNodes = [{ name: 'a01', cpus: 96, memory_mb: 891289, features: '(null)' }]
  const analog = { name: 'analog01', nodes: analogNodes, fingerprint: fingerprint(analogNodes) }
  save('cluster-topology', {
    updated_at: new Date().toISOString(),
    revision: 2,
    source_host: hostname(),
    partitions: [analog, rocky],
  })
  save('eda-compatibility', {
    records: [
      { ...record, partition: 'analog01', fingerprint: analog.fingerprint, shared_root: base },
      { ...record, partition: 'rocky8', fingerprint: rocky.fingerprint, shared_root: base },
    ],
  })
  output.sinfo = 'analog01|a01|96|891289|(null)|mix|10/86/0/96\nrocky8|r01|256|891289|(null)|idle|0/256/0/256'
  output.partition = [
    'PartitionName=analog01 State=UP TotalNodes=1 AllocNodes=ALL AllowAccounts=ALL AllowGroups=ALL AllowQos=ALL',
    `PartitionName=rocky8 State=UP TotalNodes=1 AllocNodes=${hostname()},other-login AllowAccounts=ALL AllowGroups=ALL AllowQos=ALL`,
  ].join('\n')
  output.fsquota = JSON.stringify({
    user: username,
    unlimited: false,
    qos_associations: [
      {
        account: '_fsched_all',
        partition: 'analog01',
        qos: 'example-_fsched_all-analog01',
        resources: { cpu: { available: null, limit: null, source: '(no limit)', used: 0 } },
      },
      {
        account: 'analog',
        partition: 'analog01',
        qos: 'core120',
        resources: { cpu: { available: 100, limit: 120, source: 'QoS(PU)', used: 20 } },
      },
      {
        account: '_fsched_all',
        partition: 'rocky8',
        qos: 'example-_fsched_all-rocky8',
        resources: { cpu: { available: null, limit: null, source: '(no limit)', used: 4 } },
      },
    ],
  })
  // Verify DSH output schema pipeline accepts cpu_limit_unlimited on rocky8.
  const toolRes = await invokeTool(createEnvironmentTool(service, () => []), pre)
  const res = toolRes.value as Awaited<ReturnType<SimulationEnvironment['query']>>
  expect(res.status).toBe('ready')
  expect(res.partitions).toMatchObject([
    { name: 'analog01', state: 'ready', allowed: true, cpu_limit: 120, cpu_used: 20, cpu_remaining: 100 },
    {
      name: 'rocky8',
      state: 'ready',
      allowed: true,
      cpu_limit_unlimited: true,
      cpu_used: 4,
      cpu_remaining: 252,
    },
  ])
  expect(res.partitions[1]).not.toHaveProperty('cpu_limit')

  // Top-level unlimited: true must not override explicit zero or positive per-partition caps.
  output.fsquota = JSON.stringify({
    user: username,
    unlimited: true,
    qos_associations: [
      { account: 'analog', partition: 'analog01', resources: { cpu: { available: 0, limit: 0, used: 0 } } },
      { account: 'analog', partition: 'rocky8', resources: { cpu: { available: 16, limit: 16, used: 0 } } },
    ],
  })
  const capped = await service.query(pre)
  expect(capped.partitions).toMatchObject([
    { name: 'analog01', state: 'blocked', allowed: false },
    { name: 'rocky8', state: 'ready', allowed: true, cpu_limit: 16 },
  ])
  expect(capped.partitions[0].reasons).toContain('access_denied')

  // Native fsquota always requires current Linux username even if another account was requested.
  output.fsquota = JSON.stringify({
    user: username + '_other',
    unlimited: false,
    qos_associations: [
      { account: 'a', partition: 'rocky8', resources: { cpu: { available: null, limit: null, used: 0 } } },
    ],
  })
  expect((await service.query({ ...pre, queue: 'rocky8', account: username + '_other' })).status).toBe('not_ready')

  // Zero limit denies access; wrong user or empty associations fail closed.
  output.fsquota = JSON.stringify({
    user: username,
    unlimited: false,
    qos_associations: [
      { account: 'analog', partition: 'analog01', resources: { cpu: { available: 0, limit: 0, used: 0 } } },
    ],
  })
  const denied = await service.query({ ...pre, queue: 'analog01' })
  expect(denied.partitions[0]).toMatchObject({ state: 'blocked', allowed: false })
  expect(denied.partitions[0].reasons).toContain('access_denied')

  for (const bad of [
    { user: username + '_other', unlimited: false, qos_associations: [{ account: 'a', partition: 'rocky8', resources: { cpu: { limit: null, used: 0 } } }] },
    { user: username, unlimited: false, qos_associations: [] },
  ]) {
    output.fsquota = JSON.stringify(bad)
    const fail = await service.query({ ...pre, queue: 'rocky8' })
    expect(fail.status).toBe('not_ready')
    expect(fail.partitions[0].reasons).toContain('access_unknown')
  }
})

it('verifies AllowGroups against the current Linux process groups', async () => {
  const myGroup = execFileSync('/usr/bin/id', ['-gn'], { encoding: 'utf8' }).trim()
  output.partition = rule.replace('AllowGroups=ALL', `AllowGroups=nonexistent_group_xyz,${myGroup}`)
  expect(await service.query(pre)).toMatchObject({ status: 'ready', selected_queue: 'custom' })

  output.partition = rule.replace('AllowGroups=ALL', 'AllowGroups=nonexistent_group_xyz')
  const blocked = await service.query(pre)
  expect(blocked.status).toBe('not_ready')
  expect(blocked.partitions[0]).toMatchObject({ state: 'blocked', reasons: ['AllowGroups'] })

  output.partition = rule.replace('AllowGroups=ALL', 'AllowGroups=bad*expr')
  const unknown = await service.query(pre)
  expect(unknown.status).toBe('not_ready')
  expect(unknown.partitions[0]).toMatchObject({ state: 'unverified', reasons: ['AllowGroups'] })
})

it('plans Maestro LBS on an unlimited FastOne partition capped by total_cpu', async () => {
  const v = {
    ic: 'IC251', isr: 'ISR8', version: 'IC25.1-64b.ISR8.24', installRoot: '/apps/Cadence/IC251',
    functions: ['maeRunSimulation'], mode: 'LSCS',
  }
  const combo = { ...record, ic: v.ic, isr: v.isr, shared_root: base, mode: v.mode }
  save('eda-compatibility', { records: [combo] })
  save('maestro-capabilities', { records: [{ ...combo, functions: v.functions }] })
  save('job-policies', { records: [{ ...combo, name: 'novosns', method: 'LBS', max_jobs: 8, cpu_per_job: 4 }] })
  output.fsquota = JSON.stringify({
    user: username,
    unlimited: false,
    qos_associations: [
      { account: '_fsched_all', partition: 'custom', resources: { cpu: { available: null, limit: null, used: 0 } } },
    ],
  })
  const snap = snapshotSchema.parse({
    design: ['lib', 'cell', 'maestro'], tests: ['AC'], corners: ['tt', 'ss'], results_dir: base,
    netlist_dirs: [base], threads: { AC: null },
    policies: [null, 'AC'].flatMap(test => ['simulation', 'netlisting'].map(jobType =>
      ({ test, jobType, method: 'Local', name: '', queue: '', maxJobs: 1, cpuPerJob: 1 }))),
  })
  const planned = await planRun(
    runInput.parse({ instance_id: 'gui', session: 's1' }),
    snap,
    v,
    service,
    new AbortController().signal,
  )
  expect(planned).toMatchObject({
    target: { execution: 'cluster', queue: 'custom', policy: 'novosns', cpu_per_job: 4, max_jobs: 8 },
  })
})

it('automatic selection respects a private preference only among fully verified partitions', async () => {
  const other = { ...part, name: 'secondary' }
  save('cluster-topology', {
    updated_at: new Date().toISOString(),
    revision: 2,
    source_host: hostname(),
    partitions: [part, other],
  })
  output.sinfo += '\n' + info.replace('custom*', other.name)
  output.partition += '\n' + rule.replace('custom', other.name)
  output.fsquota = JSON.stringify({
    ...account,
    partitions: [...account.partitions, { ...account.partitions[0], name: other.name }],
  })
  await service.query({ action: 'list' })
  writeFileSync(
    join(base, 'private/simulation/user-preferences.json'),
    JSON.stringify({ ...header, preferred_queue: other.name }),
    { mode: 0o600 },
  )
  expect((await service.query(pre)).selected_queue).toBe(part.name)
  expect((await service.query({ action: 'resources' })).partitions).toMatchObject([
    { name: part.name, verified_spectre_versions: [record.spectre] },
    { name: other.name, verified_spectre_versions: [] },
  ])
  expect((await service.query({ ...pre, queue: other.name })).selected_queue).toBeUndefined()
  const allow = { ...record, shared_root: base }
  save('eda-compatibility', { records: [allow, { ...allow, partition: other.name }] })
  expect((await service.query(pre)).selected_queue).toBe(other.name)
  output.partition = output.partition.replace('PartitionName=secondary State=UP', 'PartitionName=secondary State=DOWN')
  expect((await service.query(pre)).selected_queue).toBe(part.name)
})

it('applies per-partition CPU caps, privileged queues and unknown QoS conservatively', async () => {
  for (const [field, reason] of [
    ['MaxCPUsPerNode=2', 'single_node_capacity_exceeded'],
    ['MaxCPUsPerNode=unknown', 'partition_cpu_cap_unknown'],
    ['QOS=limited', 'partition_qos'],
    ...(uid ? [['RootOnly=YES', 'root_only']] : []),
  ]) {
    output.partition = rule + ' ' + field
    const result = await service.query(pre)
    expect(result.partitions[0].reasons).toContain(reason)
    expect(result.selected_queue).toBeUndefined()
  }
})

it('terminates the scheduler process group on cancellation and rejects oversized output', async () => {
  const abort = new AbortController()
  const hung = runScheduler('/usr/bin/bash', ['-c', 'sleep 20 & wait'], abort.signal)
  setTimeout(() => abort.abort(), 80)
  await expect(hung).rejects.toThrow()
  await expect(
    runScheduler('/usr/bin/head', ['-c', '4194305', '/dev/zero'], new AbortController().signal),
  ).rejects.toThrow()
}, 3000)

it('plans Maestro LBS with exact build evidence and live quota, rejecting path and capacity mismatches', async () => {
  const v = {
    ic: 'IC261', isr: null, version: 'IC26.1-64b.42', installRoot: '/apps/IC261',
    functions: ['maeRunSimulation'], mode: 'LSCS',
  }
  const combo = { ...record, ic: v.ic, isr: 'ISR2', shared_root: base, mode: v.mode }
  save('eda-compatibility', { records: [combo] })
  save('maestro-capabilities', {
    records: [{ ...combo, functions: v.functions, version: v.version, install_root: v.installRoot }],
  })
  save('job-policies', { records: [{ ...combo, name: 'site', method: 'LBS', max_jobs: 3, cpu_per_job: 4 }] })
  const snap = snapshotSchema.parse({
    design: ['lib', 'cell', 'maestro'], tests: ['AC'], corners: ['tt', 'ss'], results_dir: base,
    netlist_dirs: [base], threads: { AC: null },
    policies: [null, 'AC'].flatMap(test => ['simulation', 'netlisting'].map(jobType =>
      ({ test, jobType, method: 'Local', name: '', queue: '', maxJobs: 1, cpuPerJob: 1 }))),
  })
  const plan = (extra = {}) => planRun(runInput.parse({ instance_id: 'gui', session: 's1', ...extra }),
    snap, v, service, new AbortController().signal)
  expect(await plan()).toMatchObject({
    target: { execution: 'cluster', queue: 'custom', policy: 'site', cpu_per_job: 4, threads: 4, max_jobs: 2 },
    isr: 'ISR2', queueing_possible: true,
  })
  await expect(plan({ queue: 'other' })).rejects.toThrow()
  await expect(plan({ max_jobs: 3 })).rejects.toThrow()
  await expect(plan({ threads: 5 })).rejects.toThrow()
  snap.policies[0].method = 'LBS'
  await expect(plan({ execution: 'current' })).rejects.toThrow('混用')
  snap.netlist_dirs = ['/tmp']
  await expect(plan()).rejects.toThrow('共享路径')
  v.installRoot = '/other'
  await expect(plan()).rejects.toThrow('版本能力')
})
