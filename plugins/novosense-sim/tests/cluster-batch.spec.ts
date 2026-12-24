import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fingerprint } from '../src/cluster-storage.ts'
import { SimulationEnvironment } from '../src/sim-environment.ts'
import { createBatchTool } from '../src/sim-job-tools.ts'
import { SimulationJobs } from '../src/sim-jobs.ts'
import { SpectreService } from '../src/spectre.ts'
import { invokeTool } from './tool-pipeline.ts'

const { homedir, username, uid } = userInfo()
const nodes = [{ name: 'n1', cpus: 8, memory_mb: 8192, features: 'test' }]
const partition = { name: 'lab', fingerprint: fingerprint(nodes), nodes }
let root: string, workspace: string, scratch: string, shared: string, calls: string
let environment: SimulationEnvironment, service: SpectreService, manager: SimulationJobs
let ctx: { workspaceDir: string; sessionId: string; signal: AbortSignal }

beforeEach(() => {
  root = mkdtempSync(join(homedir, '.batch-input-'))
  workspace = join(root, 'project')
  scratch = join(root, 'scratch')
  shared = join(workspace, 'shared')
  calls = join(root, 'calls')
  const site = join(root, 'simulation')
  const home = join(root, 'private')
  for (const dir of [workspace, scratch, shared, site, home]) mkdirSync(dir, { mode: 0o700 })
  vi.stubEnv('NOVOSENSE_SIMULATION_DIR', site)
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('NOVOSENSE_ADMIN_USERS', '')
  vi.stubEnv('NOVOSENSE_ADMIN_GROUP', '')
  function save(name: string, data: object) {
    writeFileSync(join(site, name + '.json'), JSON.stringify({ schema_version: 1, cluster_id: 'lab', ...data }), { mode: 0o600 })
  }
  const wrapper = join(root, 'wrapper')
  writeFileSync(wrapper, '#!/bin/bash\nexit 1\n', { mode: 0o700 })
  writeFileSync(
    join(root, 'qsub'),
    `#!/bin/bash
echo "$PWD" >> '${calls}'
while [ "$1" != -N ]; do shift; done
echo "Your job 123 (\\"$2\\") has been submitted"
`,
    { mode: 0o700 },
  )
  save('site-config', {
    slurm_bin: root,
    fsquota: join(root, 'fsquota'),
    sge_bin: root,
    spectre_bins: { SPECTRE261: wrapper },
    shared_roots: [shared, '/tmp', '/var/tmp', shared],
  })
  save('cluster-topology', {
    source_host: 'login',
    revision: 1,
    updated_at: new Date().toISOString(),
    partitions: [partition],
  })
  const evidence = {
    partition: 'lab',
    fingerprint: partition.fingerprint,
    spectre: 'SPECTRE261',
    verified_at: '2025-01-01T00:00:00Z',
    valid_until: '2099-01-01T00:00:00Z',
  }
  save('eda-compatibility', {
    records: [
      { ...evidence, shared_root: scratch },
      { ...evidence, shared_root: workspace, spectre: 'SPECTRE251' },
      { ...evidence, shared_root: workspace, valid_until: '2025-01-02T00:00:00Z' },
      { ...evidence, shared_root: workspace, fingerprint: '0'.repeat(64) },
      { ...evidence, shared_root: workspace, ic: 'IC261', isr: 'ISR1' },
    ],
  })
  environment = new SimulationEnvironment(scratch, async (program, args) => {
    if (program.endsWith('/fsquota'))
      return JSON.stringify({
        cluster_id: 'lab',
        uid,
        account: username,
        partitions: [{ name: 'lab', allowed: true, cpu_limit: 6, cpu_used: 0 }],
      })
    if (program.endsWith('/sinfo')) return 'lab|n1|8|8192|test|idle|0/8/0/8'
    if (args[1] === 'config') return 'ClusterName = lab'
    return 'PartitionName=lab State=UP TotalNodes=1 AllocNodes=ALL AllowAccounts=ALL AllowGroups=ALL AllowQos=ALL'
  })
  service = new SpectreService({ userSimDir: scratch })
  manager = new SimulationJobs(scratch, service, environment)
  ctx = { workspaceDir: workspace, sessionId: 'test', signal: AbortSignal.timeout(10_000) }
})

afterEach(async () => {
  await manager.dispose()
  await service.dispose()
  environment.dispose()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function manifest(jobs: object[]) {
  const manifest_path = join(workspace, 'batch.json')
  writeFileSync(manifest_path, JSON.stringify({ jobs }))
  return { manifest_path, execution: 'cluster', mode: 'experiment' }
}

async function expectNoSubmission() {
  expect(existsSync(calls)).toBe(false)
  expect(existsSync(join(workspace, 'ai_sim'))).toBe(false)
  expect(readdirSync(scratch, { recursive: true }).filter((name) => String(name).includes('/'))).toEqual([])
  expect(await manager.manage({ action: 'list' }, ctx.signal)).toMatchObject({ total: 0 })
}

it('groups 30 different decks in an unshared directory before staging or registering them through DSH', async () => {
  const stage = vi.spyOn(service, 'stage')
  const args = manifest(
    Array.from({ length: 30 }, (_, i) => {
      const netlist_path = join(workspace, i + '.scs')
      writeFileSync(netlist_path, 'simulator lang=spectre')
      return { netlist_path }
    }),
  )
  const { value } = await invokeTool(
    createBatchTool(manager, () => workspace),
    args,
  )
  expect(value).toMatchObject({
    status: 'blocked',
    submitted: false,
    dispatched: 0,
    affected: 30,
    total: 30,
    issue_count: 1,
    shared_roots: [scratch, shared],
    queue: 'lab',
    spectre: 'SPECTRE261',
    issues: [{ path: join(workspace, '0.scs'), affected: 30, items: Array.from({ length: 30 }, (_, i) => i + 1) }],
  })
  expect(value).not.toHaveProperty('batch_id')
  expect(stage).not.toHaveBeenCalled()
  await expectNoSubmission()
})

it('identifies missing sources and links outside authorized roots before registration', async () => {
  const link = join(shared, 'external.scs')
  const missing = join(shared, 'absent.scs')
  const outside = join(root, 'outside.scs')
  writeFileSync(outside, 'simulator lang=spectre')
  symlinkSync(outside, link)
  const result = await manager.batch(manifest([
    { netlist_content: 'simulator lang=spectre' },
    { netlist_path: missing },
    { netlist_path: link },
  ]), ctx)
  expect(result).toMatchObject({
    status: 'blocked', dispatched: 0, affected_items: [2, 3],
    issues: [{ path: missing, items: [2] }, { path: link, items: [3], reason: expect.stringContaining('授权目录') }],
  })
  await expectNoSubmission()
})

it('reports a common nested include once, locates a symlink escape and leaves good items unmarked', async () => {
  const outside = join(workspace, 'model.va')
  const link = join(shared, 'link.va')
  const source = join(shared, 'source.scs')
  writeFileSync(outside, '// model')
  symlinkSync(outside, link)
  writeFileSync(source, 'include "model.scs"')
  writeFileSync(join(shared, 'model.scs'), 'ahdl_include "../model.va"')
  const result = await manager.batch(
    manifest([
      { netlist_content: 'simulator lang=spectre' },
      { netlist_path: source },
      { netlist_content: 'include "' + link + '"' },
      { netlist_path: source },
      { netlist_content: 'include "missing.scs"' },
    ]),
    ctx,
  )
  expect(result).toMatchObject({
    status: 'blocked',
    dispatched: 0,
    total: 5,
    affected: 4,
    affected_items: [2, 3, 4, 5],
    issues: [
      { path: outside, source_netlist: source, items: [2, 4] },
      { path: link, resolved_path: outside, items: [3] },
      { path: 'missing.scs', items: [5] },
    ],
  })
  await expectNoSubmission()
})

it('keeps a valid inline deck independent of the source search path and submits both inputs once', async () => {
  const source = join(shared, 'source.scs')
  const model = join(shared, 'model.scs')
  writeFileSync(source, 'include "model.scs"')
  writeFileSync(model, '// shared model')
  const result = await manager.batch(
    manifest([{ netlist_path: source }, { netlist_content: 'include "' + model + '"' }]),
    ctx,
  )
  expect(result).toMatchObject({ total: 2, queued: 2, failed: 0 })
  const scripts = readFileSync(calls, 'utf8')
    .trim()
    .split('\n')
    .map((dir) => readFileSync(join(dir, 'cluster-run.sh'), 'utf8'))
  expect(scripts).toHaveLength(2)
  expect(scripts[0]).toContain('-I' + shared)
  expect(scripts[1]).not.toContain('-I' + shared)
  for (const script of scripts) {
    expect(script).toContain(model)
    expect(script).toContain('sha256sum --check --status')
  }
})

it('rejects untracked directives before committing and cleans up provisional snapshots on cancellation', async () => {
  const args = manifest([{ netlist_content: '.include "external.spi"' }])
  expect(await manager.batch(args, ctx)).toMatchObject({
    dispatched: 0,
    issues: [{ reason: expect.stringContaining('未追踪') }],
  })
  const abort = new AbortController()
  const stage = service.stage.bind(service)
  vi.spyOn(service, 'stage').mockImplementationOnce(async (...args) => {
    const record = await stage(...args)
    abort.abort()
    return record
  })
  await expect(manager.batch(args, { ...ctx, signal: abort.signal })).rejects.toThrow()
  await expectNoSubmission()
})

it('reports only the oversized source and duplicate point entry without publishing the valid deck', async () => {
  const source = join(shared, 'large.scs')
  writeFileSync(source, 'a'.repeat((1 << 20) + 1))
  const result = await manager.batch(
    manifest([
      { netlist_content: 'valid' },
      { netlist_path: source },
      { netlist_content: 'deck', expected_points: [{ point_id: 'tt' }, { point_id: 'tt' }] },
    ]),
    ctx,
  )
  expect(result).toMatchObject({
    affected: 2,
    affected_items: [2, 3],
    dispatched: 0,
    issues: [
      { path: source, reason: expect.stringContaining('1 MiB') },
      { reason: expect.stringContaining('point_id') },
    ],
  })
  await expectNoSubmission()
})

it('checks dependency fingerprints again after staging and before submission', async () => {
  const model = join(shared, 'model.scs')
  writeFileSync(model, '// original')
  const stage = service.stage.bind(service)
  vi.spyOn(service, 'stage').mockImplementation(async (...args) => {
    const record = await stage(...args)
    if (args[0].netlist_content === 'second') writeFileSync(model, '// changed')
    return record
  })
  const result = await manager.batch(
    manifest([{ netlist_content: 'include "' + model + '"' }, { netlist_content: 'second' }]),
    ctx,
  )
  expect(result).toMatchObject({
    status: 'blocked',
    dispatched: 0,
    affected_items: [1],
    issues: [{ path: model, reason: expect.stringContaining('指纹已变更') }],
  })
  await expectNoSubmission()
})
