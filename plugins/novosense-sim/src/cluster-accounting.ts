import { userInfo } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { runScheduler } from './cluster-scheduler.ts'
import { identifier, loadSite } from './cluster-storage.ts'

export interface ClusterRef {
  uid: number
  account: string
  cluster_id: string
  queue: string
  job_tag: string
  job_id?: string
  submitted_at: string
  managed_by: 'novalab'
}

export interface ClusterStatus {
  job_id?: string
  status: 'unknown' | 'queued' | 'running' | 'ok' | 'failed' | 'timed_out' | 'cancelled' | 'cancelling'
  scheduler_state?: string
  exit_code?: number
  queue_ms?: number
  solve_ms?: number
  reason?: string
}

type Site = Awaited<ReturnType<typeof loadSite>>
const unknown = (reason: string): ClusterStatus => ({ status: 'unknown', reason })
const jobId = z
  .string()
  .regex(/^[1-9]\d{0,9}$/)
  .refine((s) => Number(s) < 0xffffffff)
const reference = z.object({
  uid: z.number().int(),
  account: identifier,
  cluster_id: identifier,
  queue: identifier,
  job_tag: z.string().regex(/^ns_[0-9a-f]{16}$/),
  job_id: jobId.optional(),
  submitted_at: z.iso.datetime(),
  managed_by: z.literal('novalab'),
})

// Slurm prints local wall time at second precision. The intent is persisted
// immediately before submission, so only allow a short handoff to qsub.
function localTime(ms: number) {
  const d = new Date(ms)
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
}
function timestamp(value: string) {
  const ms = Date.parse(value)
  return Number.isFinite(ms) && localTime(ms) === value ? ms : NaN
}

interface Row {
  id: string
  tag: string
  user: string
  uid: string
  queue: string
  submit: string
  state: string
  start: string
  end?: string
  exit?: string
  cluster?: string
}

const liveFormat = '%i|%j|%u|%U|%P|%V|%T|%S'
const acctFormat = 'JobID,JobName,User,UID,Partition,Submit,State,Start,End,ExitCode,Cluster'
function rows(source: string, accounting: boolean) {
  const byTag = new Map<string, Row[]>()
  const byId = new Map<string, Row[]>()
  for (const line of source.split(/\r?\n/)) {
    if (!line) continue
    const fields = line.split('|')
    if (fields.length !== (accounting ? 11 : 8)) throw Error('调度输出字段异常')
    const [id, tag, user, uid, queue, submit, state, start, end, exit, cluster] = fields
    const row = { id, tag, user, uid, queue, submit, state, start, end, exit, cluster }
    const tagged = byTag.get(tag) ?? []
    tagged.push(row)
    byTag.set(tag, tagged)
    const numbered = byId.get(id) ?? []
    numbered.push(row)
    byId.set(id, numbered)
  }
  return { byTag, byId }
}

function terminal(row: Row): ClusterStatus {
  const code = /^(\d{1,3}):(\d{1,3})$/.exec(row.exit ?? '')
  if (!code || Number(code[1]) > 255 || Number(code[2]) > 127) return unknown('记账退出码无效')
  const exit_code = Number(code[2]) ? 128 + Number(code[2]) : Number(code[1])
  if (/^CANCELLED(?:\+| by \d+)?$/.test(row.state)) return { status: 'cancelled', exit_code }
  if (row.state === 'TIMEOUT') return { status: 'timed_out', exit_code }
  if (row.state === 'COMPLETED' && exit_code === 0) return { status: 'ok', exit_code }
  if (['FAILED', 'NODE_FAIL', 'BOOT_FAIL', 'OUT_OF_MEMORY', 'DEADLINE'].includes(row.state))
    return { status: 'failed', exit_code }
  return unknown('未核实作业终态或退出码')
}

type Index = ReturnType<typeof rows>
function reconcile(ref: ClusterRef, live: Index, history: Index): ClusterStatus {
  const active = live.byTag.get(ref.job_tag) ?? []
  const recorded = history.byTag.get(ref.job_tag) ?? []
  const row = active[0] ?? recorded[0]
  if (!row) return unknown('未查到作业，可能尚未记账')
  const submit = timestamp(row.submit)
  // The controller may have started a pending allocation before slurmdbd catches up.
  const advancing =
    row.state === 'RUNNING' && recorded[0]?.state === 'PENDING' && ['', 'None', 'Unknown'].includes(recorded[0].start)
  const intent = Math.floor(Date.parse(ref.submitted_at) / 1000) * 1000
  if (
    active.length > 1 ||
    recorded.length > 1 ||
    (live.byId.get(row.id)?.length ?? 0) !== active.length ||
    (history.byId.get(row.id)?.length ?? 0) !== recorded.length ||
    !jobId.safeParse(row.id).success ||
    (ref.job_id !== undefined && ref.job_id !== row.id) ||
    !Number.isFinite(submit) ||
    submit < intent - 30_000 ||
    submit > intent + 120_000 ||
    (recorded.length > 0 && recorded[0].cluster !== ref.cluster_id) ||
    (row.state === 'RUNNING' && recorded.length > 0 && !advancing && recorded[0].start !== row.start) ||
    [...active, ...recorded].some(
      (r) =>
        r.id !== row.id ||
        r.user !== ref.account ||
        r.uid !== String(ref.uid) ||
        r.queue !== ref.queue ||
        r.submit !== row.submit ||
        (r.state !== row.state && !advancing),
    )
  )
    return unknown('作业身份、提交时间或状态冲突')

  // A stale active accounting row cannot authorize a deletion. Only a live
  // single allocation is actionable. Pending start times may be estimates.
  let result: ClusterStatus
  if (!active.length) result = terminal(row)
  else if (row.state === 'PENDING') result = { status: 'queued' }
  else if (row.state === 'RUNNING') result = { status: 'running' }
  else return unknown('调度状态尚未稳定')
  if (result.status === 'unknown') return result
  result.job_id = row.id
  result.scheduler_state = row.state
  const start = timestamp(row.start)
  const end = active.length ? Date.now() : timestamp(row.end ?? '')
  if (result.status === 'queued') result.queue_ms = Math.max(0, end - submit)
  else if (start >= submit) {
    result.queue_ms = start - submit
    if (end >= start) result.solve_ms = end - start
  } else if (result.status === 'cancelled' && end >= submit) result.queue_ms = end - submit
  return result
}

async function inspect(site: Site, refs: ClusterRef[], signal: AbortSignal) {
  const { uid, username } = userInfo()
  const { slurm_bin, cluster_id } = site.config
  const results = new Map<string, ClusterStatus>()
  const valid = new Map<string, ClusterRef>()
  for (const ref of refs) {
    const parsed = reference.safeParse(ref)
    if (results.has(ref.job_tag)) {
      valid.delete(ref.job_tag)
      results.set(ref.job_tag, unknown('重复的作业标记'))
      continue
    }
    results.set(ref.job_tag, unknown('作业不属于当前登录账号或站点，或提交记录无效'))
    if (parsed.success && ref.uid === uid && ref.account === username && ref.cluster_id === cluster_id)
      valid.set(ref.job_tag, parsed.data)
  }
  if (!valid.size) return results
  const control = join(slurm_bin, 'scontrol')
  const acct = join(slurm_bin, 'sacct')
  const queue = join(slurm_bin, 'squeue')
  for (const path of [control, acct, queue]) await site.checkPath(path, true)
  const config = await runScheduler(control, ['show', 'config'], signal)
  const ids = config.split(/\r?\n/).filter((line) => /^\s*ClusterName\b/.test(line))
  if (ids.length !== 1 || /^\s*ClusterName\s*=\s*(\S+)\s*$/.exec(ids[0])?.[1] !== cluster_id)
    throw Error('实际集群标识不匹配')

  // Include past days and duplicate IDs. Query the live queue last, as close
  // to a potential qdel as possible, and check for numeric ID reuse there.
  const first = Math.min(...Array.from(valid.values(), (r) => Date.parse(r.submitted_at)))
  const history = rows(
    await runScheduler(
      acct,
      [
        '-nP',
        '-X',
        '-D',
        '--local',
        '-u',
        username,
        '--name',
        [...valid.keys()].join(','),
        '-S',
        localTime(first - 60_000),
        '-o',
        acctFormat,
      ],
      signal,
    ),
    true,
  )
  const live = rows(await runScheduler(queue, ['-h', '--local', '-u', username, '-o', liveFormat], signal), false)
  for (const ref of valid.values()) results.set(ref.job_tag, reconcile(ref, live, history))
  return results
}

export async function queryCluster(refs: ClusterRef[], signal: AbortSignal): Promise<Map<string, ClusterStatus>> {
  if (!refs.length) return new Map()
  signal.throwIfAborted()
  try {
    return await inspect(await loadSite(), refs, signal)
  } catch {
    signal.throwIfAborted()
    return new Map(refs.map((ref) => [ref.job_tag, unknown('无法核验站点、调度队列或记账信息')]))
  }
}

export async function cancelCluster(ref: ClusterRef, signal: AbortSignal): Promise<ClusterStatus> {
  signal.throwIfAborted()
  try {
    const site = await loadSite()
    const current = (await inspect(site, [ref], signal)).get(ref.job_tag)!
    if (!current.job_id || (current.status !== 'queued' && current.status !== 'running')) return current
    if (!site.config.sge_bin) return unknown('请管理员配置 sge_bin')
    const qdel = join(site.config.sge_bin, 'qdel')
    await site.checkPath(qdel, true)
    let accepted = true
    try {
      await runScheduler(qdel, [current.job_id], signal)
    } catch {
      signal.throwIfAborted()
      accepted = false // Delivery may have succeeded even if the acknowledgement was lost.
    }
    const after = (await queryCluster([{ ...ref, job_id: current.job_id }], signal)).get(ref.job_tag)!
    // Persist the ID verified before qdel even when follow-up accounting lags.
    if (after.status === 'unknown') return { ...after, job_id: current.job_id }
    if (after.status !== 'queued' && after.status !== 'running') return after
    return accepted
      ? { ...after, status: 'cancelling' }
      : { ...unknown('无法确认取消请求，作业仍在队列中'), job_id: current.job_id }
  } catch {
    signal.throwIfAborted()
    return unknown('无法核验站点、作业或取消命令')
  }
}
