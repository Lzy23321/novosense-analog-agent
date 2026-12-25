import { constants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { availableParallelism, userInfo } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { identifier, loadSite } from './cluster-storage.ts'
import type { SimulationEnvironment } from './sim-environment.ts'
import type { VirtuosoVersion } from './virtuoso-guard.ts'

const count = z.number().int().min(1).max(65536)
const name = z.string().regex(/^[\x20-\x7e]{1,256}$/)
export const runInput = z.strictObject({
  instance_id: identifier,
  session: identifier,
  execution: z.enum(['auto', 'current', 'local', 'cluster']).default('auto'),
  workload: z.enum(['interactive', 'compute']).optional(),
  queue: identifier.optional(),
  policy: name.optional(),
  spectre: identifier.optional(),
  max_jobs: count.optional(),
  cpu_per_job: count.optional(),
  threads: count.optional(),
  expected_points: z.number().int().positive().max(10000000).optional(),
  expected_seed: z.number().int().nonnegative().optional(),
  confirm_changes: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  wait: z.boolean().default(false),
  wait_timeout_sec: z.number().min(0).max(86400).default(300),
})
export type RunInput = z.infer<typeof runInput>
export const snapshotSchema = z
  .object({
    design: z.tuple([name, name, name]),
    tests: z.array(name).min(1).max(128),
    corners: z.array(name).max(65536),
    policies: z
      .array(
        z
          .object({
            test: name.nullable(),
            jobType: z.enum(['simulation', 'netlisting']),
            method: name,
            name: z.string(),
            queue: z.string(),
            maxJobs: count,
            cpuPerJob: count,
          })
          .passthrough(),
      )
      .min(2)
      .max(258),
    mode: z.enum(['LSCS', 'ICRP']).optional(),
    use_local_psf_dir: z.boolean().nullish(),
    results_dir: z.string().min(1),
    netlist_dirs: z.array(z.string().min(1)).max(128),
    threads: z.record(name, count.nullable()),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    const keys = new Set(value.policies.map((p) => JSON.stringify([p.test, p.jobType])))
    if (
      keys.size !== value.policies.length ||
      new Set(value.tests).size !== value.tests.length ||
      [null, ...value.tests, ...value.policies.map((p) => p.test)].some((test) =>
        ['simulation', 'netlisting'].some((type) => !keys.has(JSON.stringify([test, type]))),
      )
    )
      ctx.addIssue({ code: 'custom', message: 'Maestro 全局或 Test 策略缺失或重复' })
  })
export type Snapshot = z.infer<typeof snapshotSchema>
export const targetSchema = z.object({
  execution: z.enum(['local', 'cluster']),
  queue: identifier.optional(),
  policy: name.optional(),
  max_jobs: count,
  cpu_per_job: count,
  threads: count.optional(),
})
export type Target = z.infer<typeof targetSchema>
type Site = Awaited<ReturnType<typeof loadSite>>
export type Version = VirtuosoVersion & { mode: string }
export const validEvidence = (r: { verified_at: string; valid_until: string }) =>
  Date.parse(r.verified_at) <= Date.now() && Date.now() < Date.parse(r.valid_until)

export function exactCapability(records: Awaited<ReturnType<Site['capabilities']>>, v: Version) {
  const found = records.filter(
    (r) =>
      validEvidence(r) &&
      r.ic === v.ic &&
      r.mode === v.mode &&
      (!r.version || r.version === v.version) &&
      (!r.install_root || r.install_root === v.installRoot) &&
      (v.isr ? r.isr === v.isr : !!r.version && !!r.install_root),
  )
  if (found.length === 1 && found[0].functions.every((f) => v.functions.includes(f))) return found[0]
}

export function location(input: RunInput, s: Snapshot) {
  const clustered = input.queue || input.policy || input.spectre
  if (input.execution === 'current') {
    if (clustered || input.max_jobs || input.cpu_per_job || input.threads)
      throw Error('current 沿用全部生效参数，不能同时覆盖策略或资源')
    if (s.policies.every((p) => p.method === 'Local')) return 'local'
    if (s.policies.every((p) => p.method === 'LBS')) return 'cluster'
    throw Error('当前策略混用或未验证，请明确目标')
  }
  if (input.execution === 'local' && clustered) throw Error('本机执行不能指定集群参数')
  if (input.execution !== 'auto') return input.execution
  if (clustered || input.workload === 'compute') return 'cluster'
  if (input.workload === 'interactive') return 'local'
  return s.tests.length > 1 ||
    s.corners.length > 1 ||
    (input.expected_points ?? 1) > 1 ||
    input.expected_seed !== undefined ||
    s.policies.some((p) => p.method === 'LBS')
    ? 'cluster'
    : 'local'
}

export function conforms(s: Snapshot, t: Target) {
  return (
    s.policies.every(
      (p) =>
        p.method === (t.execution === 'local' ? 'Local' : 'LBS') &&
        (t.execution === 'local' || (p.queue === t.queue && p.name === t.policy)) &&
        p.maxJobs <= t.max_jobs &&
        p.cpuPerJob === t.cpu_per_job &&
        (p.jobType === 'netlisting' || p.maxJobs === t.max_jobs),
    ) &&
    (t.threads === undefined || s.tests.every((test) => s.threads[test] === t.threads))
  )
}

// ADE may create its leaf on first run. Resolve the existing parent before checking mount coverage.
async function physicalPath(path: string) {
  if (!isAbsolute(path) || resolve(path) !== path || /[\x00-\x1f]/.test(path))
    throw Error('无法确认 Maestro 真实绝对目录')
  let parent = path
  while (true) {
    try {
      const resolved = await realpath(parent)
      if (!(await stat(resolved)).isDirectory()) throw Error('仿真路径不是目录')
      await access(resolved, constants.W_OK | constants.X_OK)
      return join(resolved, relative(parent, path))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || parent === '/') throw e
      if (
        await lstat(parent).catch((err) => {
          if (err.code !== 'ENOENT') throw err
        })
      )
        throw Error('仿真目录链接失效')
      parent = dirname(parent)
    }
  }
}

export async function verifyPaths(s: Snapshot, roots?: string[]) {
  // LSCS creates point directories at launch. The ASI results getter may
  // still describe a previous History, even when it returns a valid path.
  const lscs = roots && s.mode === 'LSCS'
  if (lscs) {
    if (s.use_local_psf_dir === true) throw Error('useLocalPsfDir 已启用，LSCS 集群结果可能仅保存在远端节点')
    if (s.use_local_psf_dir !== false) throw Error('无法核实 adexl.results useLocalPsfDir，未提交 LSCS 集群作业')
  } else if (roots && !s.netlist_dirs.length) throw Error('无法核实集群网表目录')
  const dirs = lscs ? [s.results_dir] : [s.results_dir, ...s.netlist_dirs]
  const paths = await Promise.all([...new Set(dirs)].map(physicalPath))
  if (roots) {
    for (const path of paths) {
      const root = roots.find((r) => r !== '/' && (path === r || path.startsWith(r + '/')))
      if (!root || ['/tmp', '/var/tmp'].some((tmp) => path === tmp || path.startsWith(tmp + '/')))
        throw Error('Maestro 结果或网表目录未获共享路径验证，解析位置 ' + path)
      // Missing ADE leaves are fine, but a missing mount is not a shared parent.
      if (lscs && (await realpath(root)) !== root) throw Error('无法核实 LSCS 共享根 ' + root)
    }
  }
  return paths
}

export async function planRun(
  input: RunInput,
  s: Snapshot,
  v: Version,
  env: SimulationEnvironment,
  signal: AbortSignal,
) {
  const execution = location(input, s)
  if (
    !v.ic ||
    !/^IC(?:23[0-9]|24[0-9]|25[0-9]|26[0-9])$/.test(v.ic) ||
    !['LSCS', 'ICRP'].includes(v.mode) ||
    !v.functions.includes('maeRunSimulation')
  )
    throw Error('Maestro 版本、控制模式或启动接口未验证')
  const current = input.execution === 'current'
  const sim = s.policies.find((p) => !p.test && p.jobType === 'simulation')!
  if (execution === 'local') {
    // Standalone local IC26.1 uses the documented API. Other releases require site evidence.
    if (v.ic !== 'IC261' && !exactCapability(await (await loadSite()).capabilities(), v))
      throw Error('本机 Maestro API 版本未验证')
    const cpu = input.cpu_per_job ?? input.threads ?? (sim.method === 'Local' ? sim.cpuPerJob : 1)
    const jobs = input.max_jobs ?? (sim.method === 'Local' ? sim.maxJobs : 1)
    const target: Target = { execution, max_jobs: jobs, cpu_per_job: cpu, threads: input.threads }
    if (jobs * cpu > availableParallelism() || (input.threads ?? 1) > cpu) throw Error('超过本机可用核数或每作业核数')
    return { target, paths: await verifyPaths(s) }
  }
  const site = await loadSite()
  const cap = exactCapability(await site.capabilities(), v)
  if (!cap || !cap.functions.includes('maeRunSimulation'))
    throw Error('集群 Maestro 版本能力未验证，缺 ISR 时需精确构建串和安装路径')
  const policies = (await site.policies()).filter((p) => p.mode === v.mode && p.method === 'LBS' && validEvidence(p))
  const compat = (await site.compatibility()).filter((c) => c.ic === v.ic && c.isr === cap.isr && validEvidence(c))
  const queue = current ? sim.queue : input.queue
  const view = await env.query({ action: 'refresh', queue, account: userInfo().username }, new Set(), signal)
  if (
    view.stale ||
    view.quota_source !== 'live' ||
    view.revision !== site.snapshot.revision ||
    view.cluster_id !== site.config.cluster_id
  )
    throw Error('集群拓扑、账号或实时配额未核实')
  const choices = []
  for (const p of view.partitions) {
    const cpuLimit = p.cpu_limit ?? (p.cpu_limit_unlimited ? p.total_cpu : undefined)
    if (p.reasons.length || !p.allowed || !cpuLimit || (queue && queue !== 'auto' && p.name !== queue)) continue
    const fp = site.snapshot.partitions.find((x) => x.name === p.name)?.fingerprint
    const evidence = compat.filter(
      (c) => c.partition === p.name && c.fingerprint === fp && (!input.spectre || input.spectre === c.spectre),
    )
    if (new Set(evidence.map((c) => c.spectre)).size !== 1) continue
    const roots = evidence.map((c) => c.shared_root)
    const name = current ? sim.name : input.policy
    const candidates = policies.filter((r) => r.partition === p.name && (!name || r.name === name))
    for (const r of candidates) {
      if (candidates.filter((other) => other.name === r.name).length !== 1) continue
      const cpu = input.cpu_per_job ?? r.cpu_per_job
      const max = Math.min(r.max_jobs, Math.floor(cpuLimit / cpu))
      const jobs = input.max_jobs ?? (current ? sim.maxJobs : Math.min(max, sim.method === 'LBS' ? sim.maxJobs : max))
      if (cpu !== r.cpu_per_job || cpu > p.max_cpu_per_node || !jobs || jobs > max || (input.threads ?? 1) > cpu)
        continue
      const target: Target = {
        execution,
        queue: p.name,
        policy: r.name,
        max_jobs: jobs,
        cpu_per_job: cpu,
        threads: input.threads ?? (current ? undefined : cpu),
      }
      if (current && !conforms(s, target)) continue
      choices.push({
        target,
        roots,
        spectre: evidence[0].spectre,
        cluster_id: view.cluster_id,
        isr: cap.isr,
        observed_at: view.observed_at,
        queueing_possible:
          (p.idle_cpu ?? 0) < jobs * cpu || (p.cpu_remaining ?? 0) < jobs * cpu || (p.max_idle_per_node ?? 0) < cpu,
        idle: p.idle_cpu ?? 0,
      })
    }
  }
  choices.sort(
    (a, b) =>
      Number(a.queueing_possible) - Number(b.queueing_possible) ||
      Number(conforms(s, b.target)) - Number(conforms(s, a.target)) ||
      b.idle - a.idle,
  )
  if (!choices.length) throw Error('无匹配的已验证 LBS 策略，请核对队列、版本、个人权限及核数。未转本机')
  let error: unknown
  for (const choice of choices) {
    try {
      return { ...choice, paths: await verifyPaths(s, choice.roots) }
    } catch (e) {
      error = e
    }
  }
  throw error
}
