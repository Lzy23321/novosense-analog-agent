import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawnSync, execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { userInfo } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'

const script = join(import.meta.dirname, '..', 'novalab-fsched-lab.py')
const { username, homedir } = userInfo()
const options = {
  encoding: 'utf8',
  timeout: 10000,
  env: { PATH: '/usr/bin:/bin', USER: 'forged', PRIVATE_TEST_VALUE: 'no-copy' },
}
const asyncExec = promisify(execFile)
const read = (file) => readFileSync(file, 'utf8')
async function until(check) {
  const end = Date.now() + 9000
  while (Date.now() < end) {
    const value = check()
    if (value) return value
    await delay(60)
  }
  assert.fail('timed out waiting for mock dispatch')
}

function fixture(t) {
  const profile = 'test-' + randomUUID()
  const prefix = ['--lab', profile]
  const call = (...args) => execFileSync(script, [...prefix, ...args], options).trim()
  const fail = (...args) => {
    const out = spawnSync(script, [...prefix, ...args], options)
    assert.ifError(out.error)
    assert.notEqual(out.status, 0)
    assert.equal(out.stdout, '')
    return out
  }
  const { root, work } = JSON.parse(call('init'))
  assert.equal(root, join('/tmp', 'novalab-' + username, 'fsched-lab', profile))
  assert.equal(work, join(homedir, '.novalab-fsched-lab', profile))
  const jobs = (actor = []) => JSON.parse(call(...actor, 'jobs'))
  const wait = (id, state, actor = []) => until(() => jobs(actor).find((j) => j.id === id && j.state === state))
  const submit = (name, ...args) => ['qsub', '-wd', work, '-q', 'lab32', '-N', name, ...args, 'run.sh']
  const job = (body) => writeFileSync(join(work, 'run.sh'), 'set -eu\n' + body + '\n')
  t.after(async () => {
    // Test profiles are unique. Cancel only their own jobs before removing their state.
    for (const actor of [[], ['--as', 'peer']]) {
      for (const row of jobs(actor))
        if (['PENDING', 'RUNNING'].includes(row.state))
          spawnSync(script, [...prefix, ...actor, 'qdel', String(row.id)], options)
      await until(() => jobs(actor).every((row) => !['PENDING', 'RUNNING'].includes(row.state)))
    }
    rmSync(root, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  })
  return { root, work, call, fail, job, submit, jobs, wait, prefix }
}

test('developer lab only uses private command paths and dynamically publishes membership through cluster-admin', (t) => {
  const { root, work, call } = fixture(t)
  for (const path of [root, work, join(root, 'bin')]) assert.equal(statSync(path).mode & 0o777, 0o700)
  assert.equal(statSync(join(root, 'scheduler.sqlite')).mode & 0o777, 0o600)
  const status = (action) => JSON.parse(call('admin', action))
  const snapshot = () => JSON.parse(read(join(root, 'shared/simulation/cluster-topology.json')))
  assert.equal(status('discover').partitions, 3)
  const first = snapshot().partitions.find((p) => p.name === 'lab32')
  call('resize', 'lab32', '4', '32')
  call('resize', 'future', '1', '48')
  assert.equal(status('discover').revision, 1)
  assert.equal(status('refresh').partitions, 4)
  const next = snapshot().partitions.find((p) => p.name === 'lab32')
  assert.equal(next.nodes.length, 4)
  assert.notEqual(first.fingerprint, next.fingerprint)
  call('resize', 'future', '0', '48')
  call('resize', 'lab32', '1', '32')
  assert.equal(status('refresh').partitions, 3)
  assert.equal(snapshot().partitions.find((p) => p.name === 'lab32').nodes.length, 1)
  const quota = () => JSON.parse(execFileSync(join(root, 'bin/fsquota'), ['-f', 'json'], options))[0]
  assert.equal(quota().account, username)
  assert.equal(quota().partitions.find((q) => q.name === 'lab32').cpu_limit, 60)
  call('quota', 'lab32', '120')
  assert.equal(quota().partitions.find((q) => q.name === 'lab32').cpu_limit, 120)
})

test('offline queues survive client restart, cancellation by ID, wakeup and terminal accounting', async (t) => {
  const { work, call, fail, job, submit, wait } = fixture(t)
  job(
    'test -z "${PRIVATE_TEST_VALUE:-}"\necho "$JOB_ID $NSLOTS $SLURMD_NODENAME"\ngrep Cpus_allowed_list /proc/self/status\nulimit -v',
  )
  call('node', 'lab32-n001', 'down')
  call('node', 'lab32-n002', 'down')
  assert.match(call('sinfo', '-p', 'lab32'), /down\|0\/0\/32\/32/)
  assert.match(call(...submit('cancel-me')), /^Your job 1 /)
  call(...submit('wake', '-pe', 'smp', '8'))
  call('init')
  assert.match(call('qstat', '-xml'), /<JB_name>wake<\/JB_name>.*<state>qw<\/state>/)
  fail('qdel', '0')
  call('qdel', '1')
  assert.equal(call('sacct', '-nP', '-j', '1'), '1|CANCELLED+|143:0')
  call('node', 'lab32-n002', 'up')
  const completed = await wait(2, 'COMPLETED')
  assert.equal(completed.node, 'lab32-n002')
  assert.match(read(join(work, 'wake.log')), /^2 8 lab32-n002\nCpus_allowed_list:\s+\d+\n4194304\n/)
  assert.ok(!existsSync(join(work, 'cancel-me.log')))
  assert.equal(call('squeue', '-h'), '')
  assert.equal(call('sacct', '-nP', '-j', '2'), '2|COMPLETED|0:0')
})

test('independent virtual accounts share a node without overbooking or cross-account cancellation', async (t) => {
  const { work, call, fail, job, submit, prefix, wait } = fixture(t)
  const peer = ['--as', 'peer']
  call('resize', 'lab32', '1', '4')
  call(...peer, 'quota', 'lab32', '4')
  job('while [ ! -e release ]; do sleep .05; done')
  const first = submit('owner', '-pe', 'smp', '4')
  const second = [...peer, ...submit('peer-job', '-pe', 'smp', '4')]
  const [a, b] = await Promise.all([first, second].map((args) => asyncExec(script, [...prefix, ...args], options)))
  const [ownerId, peerId] = [a, b].map((r) => Number(r.stdout.match(/job (\d+)/)[1]))
  assert.notEqual(ownerId, peerId)
  const actors = ownerId < peerId ? [[], peer] : [peer, []]
  await wait(1, 'RUNNING', actors[0])
  await wait(2, 'PENDING', actors[1])
  assert.match(call('sinfo', '-p', 'lab32'), /alloc\|4\/0\/0\/4/)
  fail(...actors[1], 'qdel', '1')
  assert.equal(call(...actors[1], 'sacct', '-nP', '-j', '1'), '')
  call(...actors[0], 'qdel', '1')
  await wait(1, 'CANCELLED+', actors[0])
  await wait(2, 'RUNNING', actors[1])
  writeFileSync(join(work, 'release'), '')
  await wait(2, 'COMPLETED', actors[1])
  assert.match(call('sinfo', '-p', 'lab32'), /idle\|0\/4\/0\/4/)
})

test('lost receipt is reconciled by name without resubmission, failures and wall timeout are distinct', async (t) => {
  const { call, fail, job, submit, jobs, wait } = fixture(t)
  job('exit 42')
  call('lose-next')
  assert.equal(fail(...submit('unique-recovery')).status, 75)
  const failed = await wait(1, 'FAILED')
  assert.equal(failed.name, 'unique-recovery')
  assert.equal(failed.code, 42)
  assert.equal(jobs().length, 1)
  assert.equal(call('sacct', '-j', '1', '-nP', '-o', 'JobID,JobName,State,ExitCode'), '1|unique-recovery|FAILED|42:0')
  job('sleep 20')
  call(...submit('limited', '-l', 'mem_free=1G,h_rt=00:00:01'))
  await wait(2, 'TIMEOUT')
  assert.equal(call('sacct', '-nP', '-j', '2'), '2|TIMEOUT|124:0')
})

test('invalid jobs cannot escape the fixture or bypass the per-account quota', (t) => {
  const { call, fail, job, submit, jobs } = fixture(t)
  job('exit 0')
  assert.equal(fail('qsub', '-terse').status, 134)
  assert.equal(fail('qsub', '-sync', 'y').status, 2)
  call('quota', 'lab32', '2')
  fail(...submit('big', '-pe', 'smp', '3'))
  fail(...submit('unknown', '-q', 'new-queue'))
  fail(...submit('outside', '-wd', '/tmp'))
  fail(...submit('outside-log', '-o', '/tmp/lab.out'))
  fail('--as', 'peer', ...submit('unauthorized'))
  assert.deepEqual(jobs(), [])
})

test('a quota increase releases queued work while the physical two-job limit remains in force', async (t) => {
  const { call, job, submit, jobs, work, wait } = fixture(t)
  job('while [ ! -f release ]; do sleep .05; done')
  call('quota', 'lab96', '60')
  for (const label of ['a', 'b', 'c']) call(...submit(label, '-q', 'lab96', '-pe', 'smp', '40'))
  await wait(1, 'RUNNING')
  assert.deepEqual(
    jobs().map((j) => j.state),
    ['RUNNING', 'PENDING', 'PENDING'],
  )
  const usage = () => JSON.parse(call('fsquota', '-f', 'json'))[0].partitions.find((p) => p.name === 'lab96').cpu_used
  assert.equal(usage(), 40)
  call('quota', 'lab96', '120')
  await wait(2, 'RUNNING')
  assert.equal(usage(), 80)
  assert.equal(jobs()[2].state, 'PENDING')
  writeFileSync(join(work, 'release'), '')
  await until(() => jobs().every((j) => j.state === 'COMPLETED'))
  assert.equal(usage(), 0)
})

test('formatted queue and allocation records agree on identity and local submit time after receipt loss', async (t) => {
  const { work, call, fail, job, submit, wait } = fixture(t)
  const tag = 'ns_0123456789abcdef'
  const queue = ['squeue', '-h', '--local', '-u', username, '-o', '%i|%j|%u|%U|%P|%V|%T|%S']
  const acct = [
    'sacct',
    '-nP',
    '-X',
    '-D',
    '--local',
    '-u',
    username,
    '--name',
    tag,
    '-S',
    '2020-01-01T00:00:00',
    '-o',
    'JobID,JobName,User,UID,Partition,Submit,State,Start,End,ExitCode,Cluster',
  ]
  job('while [ ! -f release ]; do sleep .05; done')
  call('node', 'lab32-n001', 'down')
  call('node', 'lab32-n002', 'down')
  call('lose-next')
  assert.equal(fail(...submit(tag)).status, 75)
  const pending = await wait(1, 'PENDING')
  const second = (seconds) => Math.floor(seconds) * 1000
  const submitted = call(...queue).split('|')[5]
  assert.equal(Date.parse(submitted), second(pending.submitted))
  const identity = [1, tag, username, userInfo().uid, 'lab32', submitted].join('|')
  assert.equal(call(...queue), identity + '|PENDING|Unknown')
  assert.equal(call(...acct), identity + '|PENDING|Unknown|Unknown|0:0|novalab-lab')
  call('init')
  call('node', 'lab32-n002', 'up')
  const running = await wait(1, 'RUNNING')
  const started = call(...queue).split('|')[7]
  assert.equal(Date.parse(started), second(running.started))
  assert.equal(call(...queue), identity + '|RUNNING|' + started)
  writeFileSync(join(work, 'release'), '')
  const done = await wait(1, 'COMPLETED')
  const finished = call(...acct).split('|')[8]
  assert.equal(Date.parse(finished), second(done.finished))
  assert.equal(call(...queue), '')
  assert.equal(call(...acct), [identity, 'COMPLETED', started, finished, '0:0', 'novalab-lab'].join('|'))
  assert.equal(call(...acct.map((v) => (v === tag ? 'other' : v))), '')
  assert.equal(call(...acct.map((v) => (v.startsWith('2020-') ? '2099-01-01T00:00:00' : v))), '')
  fail(...queue.map((v) => (v === username ? 'peer' : v)))
})
