import { execFile } from 'node:child_process'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { spawnManaged } from './process.ts'
import { fingerprint, identifier, quotaRow, type ClusterNode, type Personal, type Site } from './cluster-storage.ts'

const execFileAsync = promisify(execFile)

export type Identity = Pick<Personal, 'cluster_id' | 'uid' | 'host' | 'account'>
export type Scheduler = (program: string, args: string[], signal: AbortSignal) => Promise<string>
export const runScheduler: Scheduler = async (program, args, signal) => {
  const { username, homedir } = userInfo()
  signal.throwIfAborted()
  const result = await spawnManaged(program, args, {
    cwd: '/',
    maxWallTimeoutMs: 5000,
    pollIntervalMs: 100,
    graceMs: 150,
    signal,
    stdoutLimit: 4 * 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', USER: username, HOME: homedir },
  }).promise
  if (result.exitCode !== 0 || result.stopReason) throw Error('调度查询失败或超时')
  return result.stdoutTail
}

const integer = (s: string) => {
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(Number(s))) throw Error('无效的资源数量')
  return Number(s)
}
interface LiveNode extends ClusterNode {
  idle: number
}
function nodesByPartition(source: string) {
  const result = new Map<string, Map<string, LiveNode>>()
  for (const line of source.trim().split(/\r?\n/)) {
    const [raw, name, cpu, mem, features, state, values, ...rest] = line.split('|').map((s) => s.trim())
    const queue = identifier.parse(raw.replace(/\*$/, ''))
    const cpus = integer(cpu)
    const counts = values.split('/').map(integer)
    if (
      rest.length ||
      !state ||
      !cpus ||
      counts.length !== 4 ||
      counts[3] !== cpus ||
      counts[0] + counts[1] + counts[2] !== cpus
    )
      throw Error('无法核对 sinfo')
    const node = {
      name: identifier.parse(name),
      cpus,
      memory_mb: integer(mem),
      features,
      idle: /^(idle|mix)$/i.test(state) ? counts[1] : 0,
    }
    const nodes = result.get(queue) ?? new Map<string, LiveNode>()
    if (nodes.has(name) && JSON.stringify(nodes.get(name)) !== JSON.stringify(node)) throw Error('节点信息冲突')
    nodes.set(name, node)
    result.set(queue, nodes)
  }
  return result
}

function partitionRules(source: string) {
  const rows = new Map<string, Map<string, string>>()
  for (const line of source.trim().split(/\r?\n/)) {
    const fields = new Map<string, string>()
    for (const part of line.trim().split(/\s+/)) {
      const i = part.indexOf('=')
      if (i < 1) continue
      const key = part.slice(0, i)
      if (fields.has(key)) throw Error('分区属性冲突')
      fields.set(key, part.slice(i + 1))
    }
    const queue = identifier.parse(fields.get('PartitionName'))
    if (rows.has(queue)) throw Error('分区信息重复')
    rows.set(queue, fields)
  }
  return rows
}

async function lookupGroupGid(name: string, signal: AbortSignal): Promise<number | null | undefined> {
  signal.throwIfAborted()
  try {
    const { stdout } = await execFileAsync('/usr/bin/getent', ['--', 'group', name], {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      signal,
    })
    const parts = (stdout.trimEnd().split('\n')[0] ?? '').split(':')
    if (parts.length >= 3 && parts[0] === name && /^\d+$/.test(parts[2])) return Number(parts[2])
    return undefined
  } catch (error) {
    signal.throwIfAborted()
    return (error as { code?: unknown }).code === 2 ? null : undefined
  }
}

async function checkAllowGroups(
  rule: string | undefined,
  myGids: ReadonlySet<number>,
  cache: Map<string, number | null | undefined>,
  signal: AbortSignal,
): Promise<'allow' | 'blocked' | 'unknown'> {
  if (rule === 'ALL') return 'allow'
  if (!rule || !/^[\w.,-]+$/.test(rule)) return 'unknown'
  const names = rule.split(',').filter(Boolean)
  if (!names.length || names.some((n) => !identifier.safeParse(n).success)) return 'unknown'
  let hadError = false
  for (const name of names) {
    let gid: number | null | undefined
    if (cache.has(name)) gid = cache.get(name)
    else {
      gid = await lookupGroupGid(name, signal)
      cache.set(name, gid)
    }
    if (typeof gid === 'number' && myGids.has(gid)) return 'allow'
    if (gid === undefined) hadError = true
  }
  return hadError ? 'unknown' : 'blocked'
}

async function restrictions(
  fields: Map<string, string> | undefined,
  user: Identity,
  size: number,
  myGids: ReadonlySet<number>,
  groupCache: Map<string, number | null | undefined>,
  signal: AbortSignal,
) {
  const blocked: string[] = [],
    unknown: string[] = []
  if (!fields) return { blocked, unknown: ['partition_rules_missing'] }
  if (fields.get('State') !== 'UP') blocked.push('partition_not_up')
  if (Number(fields.get('TotalNodes')) !== size) unknown.push('incomplete_node_list')
  for (const [field, value] of [
    ['AllocNodes', user.host],
    ['AllowAccounts', user.account],
  ]) {
    const rule = fields.get(field)
    if (rule === 'ALL') continue
    if (!rule || !/^[\w.,-]+$/.test(rule)) unknown.push(field)
    else if (!rule.split(',').includes(value)) blocked.push(field)
  }
  const denied = fields.get('DenyAccounts')?.split(',') ?? []
  if (denied.includes(user.account) || denied.includes('ALL')) blocked.push('DenyAccounts')
  const allowGroups = await checkAllowGroups(fields.get('AllowGroups'), myGids, groupCache, signal)
  if (allowGroups === 'blocked') blocked.push('AllowGroups')
  else if (allowGroups === 'unknown') unknown.push('AllowGroups')
  if (fields.get('AllowQos') !== 'ALL') unknown.push('AllowQos')
  if (fields.get('DenyQos') && fields.get('DenyQos') !== '(null)') unknown.push('DenyQos')
  if (fields.get('RootOnly') === 'YES' && user.uid !== 0) blocked.push('root_only')
  const qos = fields.get('QOS')
  if (qos && !['N/A', '(null)'].includes(qos)) unknown.push('partition_qos')
  const cap = fields.get('MaxCPUsPerNode')
  let maxCpu: number | undefined
  if (cap && cap !== 'UNLIMITED') {
    if (/^[1-9][0-9]*$/.test(cap) && Number.isSafeInteger(Number(cap))) maxCpu = Number(cap)
    else unknown.push('partition_cpu_cap_unknown')
  }
  if (fields.get('ReqResv') === 'YES') unknown.push('reservation_required')
  return { blocked, unknown, maxCpu }
}

export async function queryLive(
  site: Site,
  user: Identity,
  queue: string | undefined,
  run: Scheduler,
  signal: AbortSignal,
) {
  const control = join(site.slurm_bin, 'scontrol')
  const [config, source, rules] = await Promise.all([
    run(control, ['show', 'config'], signal),
    run(
      join(site.slurm_bin, 'sinfo'),
      ['-h', '-N', '-o', '%P|%N|%c|%m|%f|%t|%C', ...(queue ? ['-p', queue] : [])],
      signal,
    ),
    run(control, ['show', 'partition', ...(queue ? [queue] : []), '-o'], signal),
  ])
  const ids = [...config.matchAll(/^\s*ClusterName\s*=\s*(\S+)\s*$/gm)]
  if (ids.length !== 1 || ids[0][1] !== site.cluster_id) throw Error('实际集群标识不匹配')
  const acl = partitionRules(rules)
  const myGids = new Set<number>([userInfo().gid, ...(process.getgroups?.() ?? [])])
  const groupCache = new Map<string, number | null | undefined>()
  const entries = [...nodesByPartition(source)]
  const result = new Map<
    string,
    { fingerprint: string; idle: number; maxIdle: number; blocked: string[]; unknown: string[]; maxCpu?: number }
  >()
  for (const [name, nodeMap] of entries) {
    const nodes = [...nodeMap.values()]
    result.set(name, {
      fingerprint: fingerprint(nodes),
      idle: nodes.reduce((n, v) => n + v.idle, 0),
      maxIdle: nodes.reduce((n, v) => Math.max(n, v.idle), 0),
      ...(await restrictions(acl.get(name), user, nodes.length, myGids, groupCache, signal)),
    })
  }
  return result
}

// Supports both the normalized site-adapter schema and native FastOne fsched
// `fsquota -f json` (`qos_associations`) output. Never infer permissions from another user.
const quotaPartition = quotaRow.extend({ cpu_used: z.number().int().nonnegative().optional() })
type QuotaPartition = z.infer<typeof quotaPartition>
const quota = z.object({
  cluster_id: identifier,
  uid: z.number().int(),
  account: identifier,
  partitions: z.array(quotaPartition).nonempty(),
})
const fastoneCpu = z.object({
  available: z.number().int().nonnegative().nullable().optional(),
  limit: z.number().int().nonnegative().nullable(),
  source: z.string().optional(),
  used: z.number().int().nonnegative().nullable().optional(),
})
const fastoneQuota = z.object({
  user: identifier,
  unlimited: z.boolean().optional(),
  qos_associations: z
    .array(
      z.object({
        account: z.string().min(1),
        partition: identifier,
        qos: z.string().optional(),
        resources: z.object({ cpu: fastoneCpu }).passthrough(),
      }),
    )
    .nonempty(),
})

function parseFastoneQuota(data: unknown, user: Identity): QuotaPartition[] | undefined {
  if (Array.isArray(data)) return undefined
  const parsed = fastoneQuota.safeParse(data)
  if (!parsed.success) return undefined
  const raw = parsed.data
  const loginUser = userInfo().username
  if (raw.user !== loginUser || raw.user !== user.account) throw Error('配额身份缺失或冲突')
  const grouped = new Map<string, { limits: number[]; useds: number[]; blockedByZero: boolean }>()
  for (const assoc of raw.qos_associations) {
    const cpu = assoc.resources.cpu
    const entry = grouped.get(assoc.partition) ?? { limits: [], useds: [], blockedByZero: false }
    if (cpu.limit === 0) entry.blockedByZero = true
    else if (cpu.limit !== null) entry.limits.push(cpu.limit)
    if (cpu.used !== null && cpu.used !== undefined) entry.useds.push(cpu.used)
    grouped.set(assoc.partition, entry)
  }
  const partitions: QuotaPartition[] = []
  for (const name of [...grouped.keys()].sort()) {
    const entry = grouped.get(name)!
    const cpu_used = entry.useds.length ? Math.max(...entry.useds) : undefined
    if (entry.blockedByZero) {
      partitions.push({ name, allowed: false, cpu_limit: null, cpu_used })
    } else if (entry.limits.length) {
      partitions.push({ name, allowed: true, cpu_limit: Math.min(...entry.limits), cpu_used })
    } else {
      partitions.push({ name, allowed: true, cpu_limit: null, unlimited: true, cpu_used })
    }
  }
  return partitions
}

export async function queryQuota(site: Site, user: Identity, run: Scheduler, signal: AbortSignal) {
  const data = JSON.parse(await run(site.fsquota, ['-f', 'json'], signal))
  const normalized = z.array(quota).safeParse(Array.isArray(data) ? data : [data])
  if (normalized.success) {
    const matches = normalized.data.filter(
      (r) => r.uid === user.uid && r.cluster_id === site.cluster_id && r.account === user.account,
    )
    if (matches.length !== 1 || new Set(matches[0].partitions.map((p) => p.name)).size !== matches[0].partitions.length)
      throw Error('配额身份缺失或冲突')
    return matches[0].partitions
  }
  const native = parseFastoneQuota(data, user)
  if (native) return native
  throw Error('配额身份缺失或冲突')
}
