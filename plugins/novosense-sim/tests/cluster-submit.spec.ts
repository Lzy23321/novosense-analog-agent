import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fingerprint } from '../src/cluster-storage.ts'
import { prepareCluster, submitCluster } from '../src/cluster-submit.ts'
import { SimulationEnvironment } from '../src/sim-environment.ts'
import { SpectreService } from '../src/spectre.ts'

const { username, uid, homedir } = userInfo()
const nodes = [{ name: 'n1', cpus: 8, memory_mb: 8192, features: 'test' }]
const partition = { name: 'lab', fingerprint: fingerprint(nodes), nodes }
const tag = 'ns_0123456789abcdef'
const receipt = `Your job 12345 ("${tag}") has been submitted`
const version = 'SPECTRE261'
let signal: AbortSignal
let root: string, shared: string, models: string, qsub: string, wrapper: string
let environment: SimulationEnvironment, service: SpectreService

function save(name: string, data: object) {
  writeFileSync(
    join(root, 'simulation', name + '.json'),
    JSON.stringify({ schema_version: 1, cluster_id: 'lab', ...data }),
    { mode: 0o600 },
  )
}

function config(overrides: object = {}) {
  save('site-config', {
    slurm_bin: root,
    fsquota: join(root, 'fsquota'),
    sge_bin: root,
    spectre_bins: { [version]: wrapper },
    shared_roots: [models],
    ...overrides,
  })
}

function installQsub(body: string) {
  writeFileSync(
    qsub,
    `#!/bin/bash
set -eu
echo called >> calls
printf '%s\\n' "$@" > args
env > exported
${body}
`,
    { mode: 0o700 },
  )
}

beforeEach(() => {
  signal = AbortSignal.timeout(5_000)
  root = mkdtempSync(join(homedir, '.cluster-submit-'))
  shared = join(root, "scratch '$(touch injected)")
  models = join(root, 'models')
  wrapper = join(root, "spectre 'wrapper")
  qsub = join(root, 'qsub')
  for (const dir of [shared, models, join(root, 'simulation'), join(root, 'private')]) mkdirSync(dir, { mode: 0o700 })
  vi.stubEnv('NOVOSENSE_SIMULATION_DIR', join(root, 'simulation'))
  vi.stubEnv('DSH_HOME', join(root, 'private'))
  vi.stubEnv('NOVOSENSE_ADMIN_USERS', '')
  vi.stubEnv('NOVOSENSE_ADMIN_GROUP', '')
  vi.stubEnv('NOVOSENSE_GATEWAY_KEY', 'never-forward')
  vi.stubEnv('UNRELATED', 'never-forward')
  vi.stubEnv('BASH_ENV', join(root, 'external.sh'))
  writeFileSync(join(root, 'external.sh'), 'touch injected\n')
  writeFileSync(wrapper, '#!/bin/bash\nprintf "%s\\n" "$@" > spectre.argv\n', { mode: 0o700 })
  installQsub(`/bin/bash ./cluster-run.sh >qsub.log 2>&1\necho '${receipt}'`)
  config()
  save('cluster-topology', {
    source_host: 'login',
    revision: 1,
    updated_at: new Date().toISOString(),
    partitions: [partition],
  })
  save('eda-compatibility', {
    records: [
      {
        partition: 'lab',
        fingerprint: partition.fingerprint,
        shared_root: shared,
        spectre: version,
        verified_at: '2025-01-01T00:00:00Z',
        valid_until: '2099-01-01T00:00:00Z',
      },
    ],
  })
  environment = new SimulationEnvironment(shared, async (program, args) => {
    if (program.endsWith('/fsquota'))
      return JSON.stringify({
        cluster_id: 'lab',
        uid,
        account: username,
        partitions: [{ name: 'lab', allowed: true, cpu_limit: 6, cpu_used: 4 }],
      })
    if (program.endsWith('/sinfo')) return 'lab|n1|8|8192|test|idle|0/8/0/8'
    if (args[1] === 'config') return 'ClusterName = lab'
    return 'PartitionName=lab State=UP TotalNodes=1 AllocNodes=ALL AllowAccounts=ALL AllowGroups=ALL AllowQos=ALL'
  })
  service = new SpectreService({ userSimDir: shared })
})

afterEach(async () => {
  environment.dispose()
  await service.dispose()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function prepare(threads = 1, deck = 'simulator lang=spectre', timeout_sec = 0) {
  const target = await prepareCluster(environment, { threads }, signal)
  const record = await service.prepare(
    {
      execution: 'cluster',
      netlist_content: deck,
      solver_mode: 'aps',
      threads,
      timeout_sec,
      spectre: target.spectre,
      queue: target.queue,
    },
    { sessionId: 'test', workspaceDir: root, signal },
  )
  const file = (name: string) => join(record.paths.heavy_dir, name)
  const read = (name: string) => readFileSync(file(name), 'utf8')
  return { target, record, read, file, submit: () => submitCluster(target, record, tag, signal, async () => {}) }
}

it('uses one live preflight, a private script and only the site wrapper with matching SMP slots', async () => {
  const query = vi.spyOn(environment, 'query')
  const model = join(models, "model 'tt.scs")
  writeFileSync(model, '// model')
  const { target, record, submit, read, file } = await prepare(4, `include "${model}"`, 3723)
  expect(query).toHaveBeenCalledTimes(1)
  expect(target).toMatchObject({
    cluster_id: 'lab',
    account: username,
    queue: 'lab',
    cpu_limit: 6,
    cpu_remaining: 2,
    threads: 4,
    spectre: version,
  })
  expect(await submit()).toBe('12345')
  expect(read('args').trim().split('\n')).toEqual([
    '-b',
    'y',
    '-V',
    '-wd',
    record.paths.heavy_dir,
    '-q',
    'lab',
    '-pe',
    'smp',
    '4',
    '-l',
    'h_rt=01:02:03',
    '-N',
    tag,
    '-j',
    'y',
    '-o',
    file('qsub.log'),
    '/bin/bash ./cluster-run.sh',
  ])
  expect(read('spectre.argv').trim().split('\n')).toEqual(record.spectre_args)
  expect(record.spectre_args.filter((a) => a.startsWith('+mt'))).toEqual(['+mt=4'])
  expect(read('exported')).not.toMatch(/never-forward|BASH_ENV|DSH_HOME/)
  expect(existsSync(file('injected'))).toBe(false)
  expect(query).toHaveBeenCalledTimes(1)
})

it('omits the parallel environment and leaves zero timeout to the scheduler', async () => {
  const { submit, read, record, file } = await prepare()
  expect(await submit()).toBe('12345')
  expect(read('args').trim().split('\n')).toEqual([
    '-b',
    'y',
    '-V',
    '-wd',
    record.paths.heavy_dir,
    '-q',
    'lab',
    '-N',
    tag,
    '-j',
    'y',
    '-o',
    file('qsub.log'),
    '/bin/bash ./cluster-run.sh',
  ])
  expect(read('spectre.argv')).toContain('+mt=1\n')
})

it('matches nested relative includes to the frozen dependency list and preserves the source search path', async () => {
  const source = join(models, 'source.scs')
  writeFileSync(source, 'include "model.scs" section=tt')
  chmodSync(source, 0o664)
  writeFileSync(join(models, 'model.scs'), 'ahdl_include "lib.va"')
  writeFileSync(join(models, 'lib.va'), '// private model')
  const target = await prepareCluster(environment, { threads: 1 }, signal)
  const record = await service.prepare(
    {
      execution: 'cluster',
      netlist_path: source,
      threads: 1,
      spectre: target.spectre,
    },
    { sessionId: 'test', workspaceDir: root, signal },
  )
  expect(record.dependencies).toHaveLength(2)
  expect(statSync(source).mode & 0o777).toBe(0o664)
  expect(statSync(record.paths.input_scs).mode & 0o777).toBe(0o600)
  expect(await submitCluster(target, record, tag, signal, async () => {})).toBe('12345')
  expect(readFileSync(join(record.paths.heavy_dir, 'spectre.argv'), 'utf8')).toContain('-I' + models)
})

it('requires the current Linux identity, a unique default version, live capacity and trusted binaries', async () => {
  const check = (extra = {}) => prepareCluster(environment, { threads: 1, ...extra }, signal)
  await expect(check({ account: username + 'other' })).rejects.toThrow('Linux')
  await expect(check({ threads: 7 })).rejects.toThrow('cpu_limit_exceeded')
  await expect(check({ queue: 'not-lab' })).rejects.toThrow('queue_not_in_snapshot')
  config({ spectre_bins: { SPECTRE231: wrapper, SPECTRE261: wrapper } })
  await expect(check()).rejects.toThrow('指定')
  await expect(check({ spectre: version })).resolves.toMatchObject({ spectre: version })
  await expect(check({ spectre: 'SPECTRE251' })).rejects.toThrow('spectre_bins')
  config({ spectre_bins: { SPECTRE261: 'bash run.sh' } })
  await expect(check()).rejects.toThrow('数据格式')
  config()
  chmodSync(wrapper, 0o777)
  await expect(check()).rejects.toThrow('权限')
  chmodSync(wrapper, 0o700)
  chmodSync(qsub, 0o600)
  await expect(check()).rejects.toThrow('站点路径')
})

it('blocks altered decks, unknown or truncated dependencies and changes to solver arguments before qsub', async () => {
  const model = join(models, 'model.scs')
  writeFileSync(model, '// original')
  const { record, submit, file } = await prepare(1, `include "${model}"`)
  record.spectre_args.unshift('+mt=8')
  await expect(submit()).rejects.toThrow('+mt')
  record.spectre_args.shift()
  record.eda_env_script = '/tmp/other.sh'
  await expect(submit()).rejects.toThrow('运行单')
  delete record.eda_env_script
  record.dependencies_truncated = true
  await expect(submit()).rejects.toThrow('截断')
  record.dependencies_truncated = false
  const deps = record.dependencies
  record.dependencies = []
  await expect(submit()).rejects.toThrow('未追踪')
  record.dependencies = deps
  writeFileSync(model, '// changed')
  await expect(submit()).rejects.toThrow('文件属性已变更')
  writeFileSync(record.paths.input_scs, '// changed')
  await expect(submit()).rejects.toThrow('input.scs')
  expect(existsSync(file('calls'))).toBe(false)
  await expect((await prepare(1, 'include "missing.scs"')).submit()).rejects.toThrow('依赖文件不存在')
  await expect((await prepare(1, '.include "other.spi"')).submit()).rejects.toThrow('未追踪')
})

it('validates real paths even when a local directory is configured or reached through a symlink', async () => {
  const outside = join(root, 'models-other.scs')
  const link = join(models, 'alias.scs')
  writeFileSync(outside, '// model')
  symlinkSync(outside, link)
  await expect((await prepare(1, `include "${link}"`)).submit()).rejects.toThrow('软链接')
  const local = mkdtempSync('/tmp/cluster-submit-')
  try {
    config({ shared_roots: [local] })
    const path = join(local, 'params.scs')
    writeFileSync(path, '// model')
    await expect((await prepare(1, `include "${path}"`)).submit()).rejects.toThrow('共享路径')
  } finally {
    rmSync(local, { recursive: true, force: true })
  }
})

it('does not allow supplementary dependency roots to substitute for verified scratch', async () => {
  const { submit, file } = await prepare()
  save('eda-compatibility', { records: [] })
  await expect(submit()).rejects.toThrow('共享路径')
  expect(existsSync(file('calls'))).toBe(false)
})

it('refuses to replace an injected script and rechecks program trust at submission', async () => {
  const { submit, file } = await prepare()
  chmodSync(wrapper, 0o777)
  await expect(submit()).rejects.toThrow('权限')
  chmodSync(wrapper, 0o700)
  symlinkSync(wrapper, file('cluster-run.sh'))
  await expect(submit()).rejects.toThrow('EEXIST')
  expect(existsSync(file('calls'))).toBe(false)
})

it('rechecks file attributes on the node when files change while queued', async () => {
  installQsub(`echo changed >> input.scs
if /bin/bash ./cluster-run.sh >qsub.log 2>&1; then exit 1; fi
echo '${receipt}'`)
  const { submit, file } = await prepare()
  expect(await submit()).toBe('12345')
  expect(existsSync(file('spectre.argv'))).toBe(false)
  expect(readFileSync(file('qsub.log'), 'utf8')).toContain(file('input.scs'))
})

it.each([
  'exit 75',
  `echo '${receipt}'\nexit 1`,
  `echo '${receipt.replace(tag, 'wrong_name')}'`,
  `echo '${receipt.replace('12345', '0')}'`,
  `echo '${receipt.replace('12345', '4294967295')}'`,
  `echo '${receipt}'\necho '${receipt}'`,
  `echo warning >&2\necho '${receipt}'`,
  `printf '%5000s' x\necho '${receipt}'`,
])('treats an ambiguous submission as unknown without retrying (%s)', async (body) => {
  installQsub(body)
  const { submit, read } = await prepare()
  expect(await submit()).toBeUndefined()
  expect(read('calls')).toBe('called\n')
})

it('distinguishes pre-spawn cancellation and errors after the call to spawn', async () => {
  const { target, record, submit, file } = await prepare()
  await expect(submitCluster(target, record, tag, AbortSignal.abort(), async () => {})).rejects.toThrow()
  expect(existsSync(file('cluster-run.sh'))).toBe(false)
  writeFileSync(qsub, '#!/nonexistent-interpreter\n')
  expect(await submit()).toBeUndefined()
})

it('accepts a streamed PEX include and >64 distinct dependencies, but rejects changed files after queueing', async () => {
  const model = join(models, 'pex.scs')
  const refs = Array.from({ length: 68 }, (_, i) => {
    writeFileSync(join(models, i + '.scs'), i === 67 ? 'include "0.scs"' : 'include "' + (i + 1) + '.scs"')
    return 'include "' + i + '.scs"'
  })
  writeFileSync(model, '//'.padEnd((1 << 20) - 4) + '\n' + refs.join('\n'))
  const deck = 'include "' + model + '"'
  const { record, submit, read } = await prepare(1, deck)
  expect(record.dependencies).toHaveLength(69)
  expect(await submit()).toBe('12345')
  expect(read('cluster-run.sh')).not.toContain('sha256sum')
  installQsub('echo changed >> "' + model + '"\nif /bin/bash ./cluster-run.sh >qsub.log 2>&1; then exit 1; fi\necho ' + "'" + receipt + "'")
  const next = await prepare(1, deck)
  expect(await next.submit()).toBe('12345')
  expect(existsSync(next.file('spectre.argv'))).toBe(false)
  expect(next.read('qsub.log')).toContain(model)
})

it.each([0o700, 0o750, 0o755, 0o770, 0o777])('distinguishes read access from directory write access (%i)', async mode => {
  const { record, submit, file } = await prepare()
  chmodSync(record.paths.heavy_dir, mode)
  if (mode & 0o022) {
    await expect(submit()).rejects.toThrow('写')
    expect(existsSync(file('calls'))).toBe(false)
  } else {
    expect(await submit()).toBe('12345')
    expect(existsSync(file('spectre.argv'))).toBe(true)
  }
})

it('stops before the solver when another user gains write access while queued', async () => {
  installQsub("chmod 775 .\nif /bin/bash ./cluster-run.sh >qsub.log 2>&1; then exit 1; fi\necho '" + receipt + "'")
  const { submit, file, read } = await prepare()
  expect(await submit()).toBe('12345')
  expect(existsSync(file('spectre.argv'))).toBe(false)
  expect(read('qsub.log')).toContain('directory')
})

it('submits via Cadence-style symlinked spectre binary preserving argv0 and supports unlimited FastOne partitions', async () => {
  const realDir = join(root, 'tools.lnx86', 'bin')
  const shareDir = join(root, 'share', 'bin')
  mkdirSync(realDir, { recursive: true, mode: 0o755 })
  mkdirSync(shareDir, { recursive: true, mode: 0o755 })
  const cdnWrapper = join(shareDir, 'cdnWrapper')
  writeFileSync(cdnWrapper, '#!/bin/bash\nprintf "%s\\n" "$0" "$@" > spectre.argv\n', { mode: 0o755 })
  symlinkSync('tools.lnx86', join(root, 'tools'))
  symlinkSync('../../share/bin/cdnWrapper', join(realDir, 'spectre'))
  const linkedSpectre = join(root, 'tools', 'bin', 'spectre')
  config({ spectre_bins: { [version]: linkedSpectre } })
  environment.dispose()
  environment = new SimulationEnvironment(shared, async (program, args) => {
    if (program.endsWith('/fsquota'))
      return JSON.stringify({
        user: username,
        unlimited: false,
        qos_associations: [
          { account: '_fsched_all', partition: 'lab', resources: { cpu: { available: null, limit: null, used: 0 } } },
        ],
      })
    if (program.endsWith('/sinfo')) return 'lab|n1|8|8192|test|idle|0/8/0/8'
    if (args[1] === 'config') return 'ClusterName = lab'
    return 'PartitionName=lab State=UP TotalNodes=1 AllocNodes=ALL AllowAccounts=ALL AllowGroups=ALL AllowQos=ALL'
  })
  const { target, submit, read } = await prepare(2)
  expect(target).toMatchObject({ queue: 'lab', cpu_limit: 8, cpu_remaining: 8, threads: 2 })
  expect(await submit()).toBe('12345')
  const argv = read('spectre.argv').trim().split('\n')
  expect(argv[0]).toBe(linkedSpectre)
  expect(argv).toContain('+mt=2')
  // Making the symlink's real target world-writable still blocks submission.
  chmodSync(cdnWrapper, 0o777)
  await expect(prepareCluster(environment, { threads: 1 }, signal)).rejects.toThrow('权限')
  chmodSync(cdnWrapper, 0o755)
  // Relative symlink `link/../bin/prog` resolves via real target of `link`, catching writable real parent.
  const evilRoot = join(root, 'evil-parent')
  const evilSub = join(evilRoot, 'sub')
  const evilBin = join(evilRoot, 'bin')
  mkdirSync(evilSub, { recursive: true, mode: 0o755 })
  mkdirSync(evilBin, { recursive: true, mode: 0o755 })
  writeFileSync(join(evilBin, 'spectre'), '#!/bin/bash\nexit 0\n', { mode: 0o755 })
  symlinkSync(evilSub, join(root, 'dirlink'))
  symlinkSync('dirlink/../bin/spectre', join(root, 'tricky-spectre'))
  config({ spectre_bins: { [version]: join(root, 'tricky-spectre') } })
  chmodSync(evilRoot, 0o777)
  await expect(prepareCluster(environment, { threads: 1 }, signal)).rejects.toThrow('权限')
  chmodSync(evilRoot, 0o755)
})

it('recovers old pending records only when their original SHA-256 values still match', async () => {
  const model = join(models, 'old.scs')
  writeFileSync(model, '// tt')
  const deck = 'include "' + model + '"'
  const first = await prepare(1, deck)
  delete first.record.input_scan
  expect(await first.submit()).toBe('12345')
  const second = await prepare(1, deck)
  delete second.record.input_scan
  writeFileSync(model, '// ff')
  await expect(second.submit()).rejects.toThrow('旧运行单')
  expect(existsSync(second.file('calls'))).toBe(false)
})

it('blocks a new higher-priority include in the run directory before or after submission', async () => {
  const source = join(models, 'source.scs')
  writeFileSync(source, 'include "model.scs"')
  writeFileSync(join(models, 'model.scs'), '// model')
  const target = await prepareCluster(environment, { threads: 1 }, signal)
  const stage = () => service.prepare(
    { execution: 'cluster', netlist_path: source, threads: 1, spectre: target.spectre },
    { sessionId: 'test', workspaceDir: root, signal },
  )
  const first = await stage()
  writeFileSync(join(first.paths.heavy_dir, 'model.scs'), '// different')
  await expect(submitCluster(target, first, tag, signal, async () => {})).rejects.toThrow('model.scs')
  const second = await stage()
  installQsub("touch model.scs\nif /bin/bash ./cluster-run.sh >qsub.log 2>&1; then exit 1; fi\necho '" + receipt + "'")
  expect(await submitCluster(target, second, tag, signal, async () => {})).toBe('12345')
  expect(readFileSync(join(second.paths.heavy_dir, 'qsub.log'), 'utf8')).toContain('model.scs')
  expect(existsSync(join(second.paths.heavy_dir, 'spectre.argv'))).toBe(false)
})

it('protects the parent directory and old writable snapshots from replacement', async () => {
  const { record, submit, file } = await prepare()
  chmodSync(join(record.paths.heavy_dir, '..'), 0o775)
  await expect(submit()).rejects.toThrow('父目录')
  chmodSync(join(record.paths.heavy_dir, '..'), 0o755)
  delete record.input_scan
  chmodSync(record.paths.input_scs, 0o664)
  await expect(submit()).rejects.toThrow('快照')
  expect(existsSync(file('calls'))).toBe(false)
})
