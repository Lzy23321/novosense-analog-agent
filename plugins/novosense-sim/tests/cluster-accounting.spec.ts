import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cancelCluster, queryCluster, type ClusterRef } from '../src/cluster-accounting.ts'
import { fingerprint } from '../src/cluster-storage.ts'

const { uid, username } = userInfo()
const submit = '2026-01-13T23:59:58'
const start = '2026-01-14T00:00:03'
const end = '2026-01-14T00:00:09'
const header = { schema_version: 1, cluster_id: 'example' }
const ref: ClusterRef = {
  managed_by: 'novalab',
  uid,
  account: username,
  cluster_id: header.cluster_id,
  queue: 'lab32',
  job_tag: 'ns_0123456789abcdef',
  submitted_at: new Date(Date.parse(submit) + 900).toISOString(),
}
const signal = new AbortController().signal
const identity = ['123', ref.job_tag, username, uid, ref.queue, submit].join('|')
const running = [identity, 'RUNNING', start].join('|')
const queued = [identity, 'PENDING', 'Unknown'].join('|')
const record = (state: string, exit = '0:0') => [identity, state, start, end, exit, header.cluster_id].join('|')

let root: string
function save(file: string, data: string) {
  writeFileSync(join(root, file), data + '\n', { mode: 0o600 })
}
function executable(name: string, body = 'cat "$0.out"') {
  const path = join(root, name)
  writeFileSync(path, '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\necho "' + name + ' $*" >> calls\n' + body + '\n')
  chmodSync(path, 0o700)
}
function calls() {
  const path = join(root, 'calls')
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []
}
const cancel = (changes: Partial<ClusterRef> = {}) => cancelCluster({ ...ref, ...changes }, signal)
const query = async () => (await queryCluster([ref], signal)).get(ref.job_tag)

beforeEach(() => {
  root = mkdtempSync('/tmp/novalab-accounting-')
  mkdirSync(join(root, 'simulation'), { mode: 0o700 })
  vi.stubEnv('NOVOSENSE_SIMULATION_DIR', join(root, 'simulation'))
  vi.stubEnv('NOVOSENSE_ADMIN_USERS', '')
  vi.stubEnv('NOVOSENSE_ADMIN_GROUP', '')
  vi.stubEnv('USER', 'forged')
  const nodes = [{ name: 'n1', cpus: 1, memory_mb: 128, features: '' }]
  save(
    'simulation/cluster-topology.json',
    JSON.stringify({
      ...header,
      revision: 1,
      source_host: 'host',
      updated_at: new Date().toISOString(),
      partitions: [{ name: ref.queue, nodes, fingerprint: fingerprint(nodes) }],
    }),
  )
  save(
    'simulation/site-config.json',
    JSON.stringify({
      ...header,
      slurm_bin: root,
      sge_bin: root,
      fsquota: join(root, 'fsquota'),
    }),
  )
  for (const name of ['sacct', 'scontrol', 'squeue']) executable(name)
  executable('qdel', 'test "$#" = 1 && test "$1" = 123')
  save('scontrol.out', 'ClusterName = example')
  save('squeue.out', running)
  save('sacct.out', '')
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('merges lost receipts and known IDs with one query per source and ignores predicted starts', async () => {
  const other = { ...ref, job_tag: 'ns_aaaaaaaaaaaaaaaa', job_id: '456' }
  const third = { ...ref, job_tag: 'ns_bbbbbbbbbbbbbbbb' }
  const pending = queued.replace(ref.job_tag, third.job_tag).replace(/^123/, '789').replace('Unknown', end)
  save('squeue.out', [running, pending].join('\n'))
  save('sacct.out', record('COMPLETED').replace(ref.job_tag, other.job_tag).replace(/^123/, '456'))
  const result = await queryCluster([ref, other, third], signal)
  expect(result.get(ref.job_tag)).toMatchObject({ status: 'running', job_id: '123', queue_ms: 5000 })
  expect(result.get(other.job_tag)).toMatchObject({ status: 'ok', exit_code: 0, queue_ms: 5000, solve_ms: 6000 })
  expect(result.get(third.job_tag)).toMatchObject({ status: 'queued', job_id: '789' })
  expect(result.get(third.job_tag)).not.toHaveProperty('solve_ms')
  expect(calls().map((s) => s.split(' ')[0])).toEqual(['scontrol', 'sacct', 'squeue'])
  expect(calls()[1]).toContain([ref.job_tag, other.job_tag, third.job_tag].join(','))
  expect(calls()[1]).toContain('-S 2026-01-13T23:58:58')
})

it('requires consistent allocation-level terminal state and exit code', async () => {
  save('squeue.out', '')
  for (const [state, exit, status, code] of [
    ['FAILED', '42:0', 'failed', 42],
    ['FAILED', '0:9', 'failed', 137],
    ['CANCELLED+', '143:0', 'cancelled', 143],
    ['CANCELLED by 1001', '0:15', 'cancelled', 143],
    ['TIMEOUT', '124:0', 'timed_out', 124],
  ] as const) {
    save('sacct.out', record(state, exit))
    expect(await cancel()).toMatchObject({ status, exit_code: code, scheduler_state: state, job_id: '123' })
  }
  for (const data of [
    '',
    record('RUNNING'),
    record('COMPLETED', '0:9'),
    record('COMPLETED', 'invalid'),
    record('FAILED').replace(/^123/, '123.batch'),
    record('COMPLETED').replace('example', 'foreign'),
  ]) {
    save('sacct.out', data)
    expect(await cancel()).toMatchObject({ status: 'unknown' })
  }
  expect(calls().some((s) => s.startsWith('qdel'))).toBe(false)
})

it('rejects foreign or malformed intents, duplicate tags, stale times and reused IDs before deletion', async () => {
  for (const changes of [
    { uid: uid + 1 },
    { account: 'forged' },
    { cluster_id: 'foreign' },
    { job_id: '123,456' },
    { job_tag: 'ns_123' },
    { submitted_at: submit },
  ])
    expect(await cancel(changes)).toMatchObject({ status: 'unknown' })
  expect((await queryCluster([ref, ref], signal)).get(ref.job_tag)).toMatchObject({ status: 'unknown' })
  expect(calls()).toEqual([])
  for (const changes of [{ job_id: '321' }, { queue: 'other' }, { submitted_at: new Date(0).toISOString() }])
    expect(await cancel(changes)).toMatchObject({ status: 'unknown' })
  for (const source of [
    running + '\n' + running.replace(/^123/, '456'),
    running + '\n' + running.replace(ref.job_tag, 'manual'),
    running.replace('|' + username + '|', '|peer|'),
    running.replace('|' + uid + '|', '|' + (uid + 1) + '|'),
    running.replace(submit, 'Unknown'),
    running.replace(/^123/, '123_1'),
    running + '|extra',
  ]) {
    save('squeue.out', source)
    expect(await cancel()).toMatchObject({ status: 'unknown' })
  }
  expect(calls().some((s) => s.startsWith('qdel'))).toBe(false)
})

it('fails closed on conflicts, missing accounting command, unsafe paths or live cluster mismatch', async () => {
  for (const data of [
    record('COMPLETED'),
    record('RUNNING').replace(/^123/, '456'),
    record('RUNNING').replace(submit, start),
    record('RUNNING').replace(start, end),
    record('RUNNING').replace('example', 'foreign'),
    record('RUNNING') + '\n' + record('RUNNING'),
  ]) {
    save('sacct.out', data)
    expect(await cancel()).toMatchObject({ status: 'unknown' })
  }
  save('sacct.out', '')
  for (const config of ['ClusterName = other', 'ClusterName = example\nClusterName = example']) {
    save('scontrol.out', config)
    expect(await cancel()).toMatchObject({ status: 'unknown' })
  }
  save('scontrol.out', 'ClusterName = example')
  for (const name of ['scontrol', 'squeue', 'sacct', 'qdel']) {
    chmodSync(join(root, name), 0o777)
    expect(await cancel()).toMatchObject({ status: 'unknown' })
    chmodSync(join(root, name), 0o700)
  }
  executable('sacct', 'exit 1')
  expect(await cancel()).toMatchObject({ status: 'unknown' })
  expect(calls().some((s) => s.startsWith('qdel'))).toBe(false)
})

it('sends one exact qdel for a recovered queued job, then reads back the terminal record', async () => {
  save('squeue.out', queued)
  save('sacct.out', queued + '|Unknown|0:0|example')
  save('final', record('CANCELLED+', '143:0').replace(start, 'Unknown'))
  executable('qdel', ': > squeue.out\nmv final sacct.out')
  expect(await cancel()).toMatchObject({ job_id: '123', status: 'cancelled', queue_ms: 11000 })
  expect(calls().filter((s) => s.startsWith('qdel'))).toEqual(['qdel 123'])
  expect(
    calls()
      .slice(-3)
      .map((s) => s.split(' ')[0]),
  ).toEqual(['scontrol', 'sacct', 'squeue'])
})

it('never concludes cancellation from delivery, disappearance or a different ID after recovery', async () => {
  expect(await cancel()).toMatchObject({ status: 'cancelling', job_id: '123' })
  executable('qdel', ': > squeue.out')
  expect(await cancel()).toMatchObject({ status: 'unknown', job_id: '123' })
  save('squeue.out', running)
  save('final', record('CANCELLED+').replace(/^123/, '456'))
  executable('qdel', ': > squeue.out\nmv final sacct.out')
  expect(await cancel()).toMatchObject({ status: 'unknown', job_id: '123' })
})

it('reports a concurrent completion even if qdel fails and honors abort before any command', async () => {
  await expect(cancelCluster(ref, AbortSignal.abort())).rejects.toThrow()
  expect(calls()).toEqual([])
  save('final', record('COMPLETED'))
  executable('qdel', ': > squeue.out\nmv final sacct.out\nexit 1')
  expect(await cancel()).toMatchObject({ status: 'ok', job_id: '123', exit_code: 0 })
})

it('accepts bounded clock skew and a pending accounting record lagging a live start', async () => {
  save('squeue.out', running)
  save('sacct.out', record('PENDING').replace(start, 'Unknown'))
  for (const skew of [1200, -42000]) {
    const shifted = { ...ref, submitted_at: new Date(Date.parse(submit) + skew).toISOString() }
    expect((await queryCluster([shifted], signal)).get(ref.job_tag)).toMatchObject({ status: 'running' })
  }
  save('sacct.out', record('PENDING'))
  expect(await query()).toMatchObject({ status: 'unknown' })
})
