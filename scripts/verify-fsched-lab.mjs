// WSL developer acceptance only. Never resolve a scheduler command via PATH.
import assert from 'node:assert/strict'
import { invokeTool } from '../plugins/novosense-sim/tests/tool-pipeline.ts'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { userInfo } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { readPsfAscii, verifyRcAcWaveform } from './lib/eda-verifier.mjs'

const cli = join(import.meta.dirname, 'novalab-fsched-lab.py')
const run = (...args) => execFileSync(cli, args, { encoding: 'utf8', timeout: 20_000 }).trim()
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const { root, work, cluster_id } = JSON.parse(run('init'))
assert.equal(cluster_id, 'novalab-lab')
assert.equal(root, join('/tmp', 'novalab-' + userInfo().username, 'fsched-lab/default'))
assert.equal(work, join(userInfo().homedir, '.novalab-fsched-lab/default'))
const site = join(root, 'shared/simulation')
const bin = join(root, 'bin')
const queue = 'lab32'
const scheduler = (tool, ...args) =>
  execFileSync(join(bin, tool), args, { encoding: 'utf8', timeout: 10000 }).trim()
const dir = mkdtempSync(join(work, 'rc-'))
const report = { cluster_id, dir, status: 'incomplete', started_at: new Date().toISOString() }
const save = () => {
  const tmp = join(dir, '.report.tmp')
  writeFileSync(tmp, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, join(dir, 'report.json'))
}
save()
console.log('Local fsched lab:', dir)
Object.assign(process.env, {
  DSH_HOME: join(root, 'dsh'),
  NOVOSENSE_SIMULATION_DIR: site,
  NOVOSENSE_ADMIN_USERS: userInfo().username,
  NOVOSENSE_ADMIN_GROUP: '',
  NOVOSENSE_SIM_SCRATCH: work,
  VB_CACHE_DIR: join(root, 'vb-cache'),
  VB_REMOTE_SCRATCH_ROOT: join(root, 'ipc-tmp'),
})

// Exercise the built Host with a minimal Cordis context. All changes are process-local.
const { apply } = await import('../plugins/novosense-sim/lib/index.js')
const disposers = []
const tools = new Map()
const noop = () => () => {}
async function startHost() {
  await apply({
    sessionProjections: { register: async () => ({ stateOf: () => null }) },
    provide() {},
    get() {},
    on: noop,
    tools: {
      register(tool) {
        assert.ok(!tools.has(tool.name), 'duplicate registration: ' + tool.name)
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
      guard: noop,
    },
    systemPrompt: { section: noop },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  })
}
async function stopHost() {
  while (disposers.length) await disposers.pop()()
  assert.equal(tools.size, 0, 'Host left tools registered after disposal')
}
async function execute(name, args) {
  const tool = tools.get(name)
  assert.ok(tool, 'missing tool: ' + name + ' (rebuild novosense-sim)')
  const result = await invokeTool(tool, args, {
    signal: AbortSignal.timeout(120_000),
    agent: { session: { id: report.name, workingDirectory: { get: () => dir } } },
  })
  return result.value
}

function configureLab() {
  const wrapper = join(bin, 'spectre261')
  const config = join(site, 'site-config.json')
  const install = (path, text, mode) => {
    const tmp = path + '.' + report.name
    writeFileSync(tmp, text, { flag: 'wx', mode })
    renameSync(tmp, path)
  }
  // The lab worker starts with a minimal environment. Cadence may read unset variables.
  install(
    wrapper,
    `#!/bin/bash
set -e
source /opt/virtuoso-bridge-lite/cadence-env.sh
exec spectre "$@"
`,
    0o700,
  )
  const settings = { ...read(config), sge_bin: bin, spectre_bins: { SPECTRE261: wrapper } }
  install(config, JSON.stringify(settings) + '\n', 0o600)
}

function measureRc(raw) {
  const files = readdirSync(raw).filter((f) => f.endsWith('.ac'))
  assert.equal(files.length, 1)
  const metrics = verifyRcAcWaveform(readPsfAscii(join(raw, files[0])), {
    expectedFcHz: report.expectedFcHz,
    tolerance: 0.005,
  })
  assert.ok(Math.abs(metrics.dcGainDb) < 0.01)
  return metrics
}

// The default lab is reserved for this acceptance run. Count every new submission,
// including retries that accidentally acquired a different name or working directory.
const jobsAfter = (id) => JSON.parse(run('jobs')).filter((job) => job.id > Number(id))
function checkCompleted(job) {
  assert.equal(job.queue, queue)
  assert.equal(job.slots, 1)
  assert.equal(job.state, 'COMPLETED', 'check ' + job.log)
  assert.equal(job.code, 0)
}

try {
  report.name = 'rc-' + dir.split('-').at(-1)
  configureLab()
  await startHost()
  report.discovery = JSON.parse(run('admin', 'discover'))
  const topology = read(join(site, 'cluster-topology.json'))
  const partition = topology.partitions.find((p) => p.name === queue)
  assert.ok(partition, 'restore lab32 in the default lab before running this check')
  report.resources = await execute('sim_environment', { action: 'refresh', queue })
  const target = report.resources.partitions[0]
  assert.equal(target.allowed, true)
  assert.equal(report.resources.quota_source, 'live')
  assert.equal(report.resources.stale, false)
  assert.deepEqual(target.reasons, [])
  assert.ok(target.max_idle_per_node >= 1 && target.cpu_remaining >= 1, 'lab32 has no free slot')
  const deck = `simulator lang=spectre
V1 (in 0) vsource dc=0 mag=1
R1 (in out) resistor r=1k
C1 (out 0) capacitor c=2p
save out
saveOptions options save=selected
ac ac start=1k stop=100G dec=40
`
  writeFileSync(join(dir, 'input.scs'), deck)
  writeFileSync(
    join(dir, 'run.sh'),
    `set -e
source /opt/virtuoso-bridge-lite/cadence-env.sh
echo "lab job $JOB_ID node $SLURMD_NODENAME slots $NSLOTS"
grep Cpus_allowed_list /proc/self/status
ulimit -v
exec spectre input.scs -format psfascii -raw spectre.raw +mt=1
`,
  )
  save()
  report.receipt = scheduler(
    'qsub',
    '-b',
    'y',
    '-V',
    '-wd',
    dir,
    '-q',
    queue,
    '-pe',
    'smp',
    '1',
    '-N',
    report.name,
    '-j',
    'y',
    '-o',
    'spectre.out',
    '-l',
    'mem_free=1G,h_rt=00:01:00',
    '/bin/bash run.sh',
  )
  const id = /^Your job (\d+) /.exec(report.receipt)?.[1]
  assert.ok(id)
  report.id = id
  save()
  await stopHost()
  await startHost()
  const restored = await execute('sim_environment', { action: 'list', queue })
  assert.equal(restored.quota_source, 'cached')
  assert.equal(restored.partitions[0].cpu_limit, target.cpu_limit)
  assert.equal(read(join(dir, 'report.json')).id, id)
  report.restoredQuota = restored.quota_source
  const until = Date.now() + 75_000
  for (;;) {
    const row = scheduler('sacct', '-nP', '-j', id, '-o', 'JobID,State,ExitCode,NodeList').split('|')
    assert.equal(row[0], id)
    report.accounting = { state: row[1], exit: row[2], node: row[3] }
    if (!['RUNNING', 'PENDING'].includes(row[1])) break
    if (Date.now() > until) {
      scheduler('qdel', id)
      throw Error('timed out waiting for lab job')
    }
    await delay(250)
  }
  assert.equal(report.accounting.state, 'COMPLETED', 'check ' + join(dir, 'spectre.out'))
  assert.equal(report.accounting.exit, '0:0')
  assert.equal(scheduler('sacct', '-nP', '-j', id, '-o', 'JobID,JobName'), id + '|' + report.name)
  const log = readFileSync(join(dir, 'spectre.out'), 'utf8')
  assert.match(log, /Cpus_allowed_list:\s+\d+\n4194304\n/)
  report.version = /Version\s+(26\.1[.\d]*)/.exec(log)?.[1]
  assert.ok(report.version, 'expected local Spectre 26.1')
  report.expectedFcHz = 1 / (2 * Math.PI * 1000 * 2e-12)
  report.metrics = measureRc(join(dir, 'spectre.raw'))
  // All virtual nodes in this one partition execute on the same WSL machine.
  // Only write lab evidence for the tested snapshot after checking the waveform.
  const evidence = join(site, 'eda-compatibility.json')
  const record = {
    partition: queue,
    fingerprint: partition.fingerprint,
    shared_root: work,
    spectre: 'SPECTRE261',
    verified_at: new Date().toISOString(),
    valid_until: new Date(Date.now() + 7 * 86400_000).toISOString(),
  }
  const tmp = evidence + '.' + id
  writeFileSync(tmp, JSON.stringify({ schema_version: 1, cluster_id, records: [record] }) + '\n', {
    flag: 'wx',
    mode: 0o600,
  })
  renameSync(tmp, evidence)
  report.preflight = await execute('sim_environment', {
    action: 'preflight',
    engine: 'spectre',
    spectre: 'SPECTRE261',
    queue: 'auto',
    threads: 1,
  })
  assert.equal(report.preflight.selected_queue, queue)
  assert.ok(report.preflight.partitions.filter((p) => p.name !== queue).every((p) => p.state !== 'ready'))
  save()

  const cluster = { execution: 'cluster', spectre: 'SPECTRE261', threads: 1 }
  let lastId = id
  for (const scenario of ['single', 'lostReceipt']) {
    if (scenario === 'lostReceipt') run('lose-next')
    const { run_id } = await execute('spectre_run', {
      ...cluster,
      queue: 'auto',
      wait: false,
      netlist_content: deck,
      mode: 'scratch',
      timeout_sec: 60,
    })
    assert.ok(run_id)
    report[scenario] = { run_id }
    save()
    await stopHost()
    const queued = jobsAfter(lastId)
    assert.equal(queued.length, 1, 'expected exactly one accepted job before recovery')
    await startHost()
    const result = await execute('sim_job', { action: 'wait', run_id, wait_timeout_sec: 75 })
    const { status, job_id, raw_dir, log_path } = result
    Object.assign(report[scenario], { status, job_id, raw_dir, log_path })
    assert.equal(status, 'ok')
    assert.equal(String(job_id), String(queued[0].id))
    const jobs = jobsAfter(lastId)
    assert.equal(jobs.length, 1, 'recovery must not resubmit the job')
    checkCompleted(jobs[0])
    assert.equal(raw_dir, join(jobs[0].cwd, 'spectre.raw'))
    assert.equal(log_path, join(jobs[0].cwd, 'spectre.out'))
    assert.match(readFileSync(log_path, 'utf8'), /Version\s+26\.1\b/)
    report[scenario].metrics = measureRc(raw_dir)
    lastId = job_id
    save()
  }

  const manifest_path = join(dir, 'manifest.json')
  const jobs = [{ netlist_content: deck }, { netlist_content: deck }]
  writeFileSync(manifest_path, JSON.stringify({ jobs }) + '\n', { mode: 0o600 })
  const { batch_id } = await execute('spectre_batch', {
    ...cluster,
    mode: 'experiment',
    manifest_path,
    max_parallel: 1,
    core_budget: 1,
  })
  assert.ok(batch_id)
  report.batch = { batch_id, manifest_path }
  save()
  await stopHost()
  const beforeRestart = jobsAfter(lastId)
  report.batch.submitted_before_restart = beforeRestart.map((job) => job.id)
  assert.ok(beforeRestart.length <= 1, 'batch exceeded its submission budget before restart')
  await startHost()
  const { total, completed } = await execute('sim_job', { action: 'wait', batch_id, wait_timeout_sec: 90 })
  const rows = jobsAfter(lastId)
  Object.assign(report.batch, { total, completed, job_ids: rows.map((job) => job.id) })
  assert.equal(total, 2)
  assert.equal(completed, 2)
  assert.equal(rows.length, 2, 'expected exactly two submissions across Host restart')
  for (const job of rows) checkCompleted(job)
  assert.notEqual(rows[0].cwd, rows[1].cwd)
  assert.ok(rows[0].finished > 0 && rows[0].finished <= rows[1].submitted, 'batch jobs overlapped')
  report.batch.points = rows.map(({ id, submitted, finished, cwd }) => ({
    id,
    submitted,
    finished,
    cwd,
    metrics: measureRc(join(cwd, 'spectre.raw')),
  }))
  report.status = 'PASS'
} catch (error) {
  report.status = 'FAIL'
  report.error = error.message
  throw error
} finally {
  report.finished_at = new Date().toISOString()
  save()
  await stopHost()
  console.log(JSON.stringify(report, null, 2))
}
