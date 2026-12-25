import { realpath } from 'node:fs/promises'
import { sep } from 'node:path'
import { z } from 'zod'
import { exactCapability } from './maestro-plan.ts'
import { inspectMaestro } from './maestro-inspect.ts'
import { digest, identifier, loadSite, privateStore, type Personal, type Site } from './cluster-storage.ts'
import { queryLive, queryQuota, runScheduler, type Scheduler } from './cluster-scheduler.ts'

const request = z.strictObject({
  action: z.enum(['list', 'resources', 'refresh', 'preflight']),
  queue: identifier.optional(),
  account: identifier.optional(),
  engine: z.enum(['spectre', 'maestro']).optional(),
  spectre: identifier.optional(),
  threads: z.number().int().min(1).max(65536).optional(),
  jobs: z.number().int().min(1).max(65536).optional(),
  instance_id: z.string().min(1).max(256).optional(),
  session: z.string().min(1).max(256).optional(),
  ic: identifier.optional(),
  isr: identifier.optional(),
})
type Request = z.infer<typeof request>
type SiteData = Awaited<ReturnType<typeof loadSite>>
type Store = Awaited<ReturnType<typeof privateStore>>
type Observation = {
  at: number
  live?: Awaited<ReturnType<typeof queryLive>>
  quota?: Awaited<ReturnType<typeof queryQuota>>
}
const day = 86_400_000
const fresh = (stamp: string, age: number) => Date.parse(stamp) <= Date.now() && Date.now() - Date.parse(stamp) < age
const valid = (e: { verified_at: string; valid_until: string }) =>
  Date.parse(e.verified_at) <= Date.now() && Date.now() < Date.parse(e.valid_until)
const contained = (path: string, root: string) => path === root || path.startsWith(root + sep)

export function resolveStandaloneSpectre(config: Site, requested?: string) {
  if (requested !== undefined) return requested
  const versions = Object.keys(config.spectre_bins ?? {})
  return versions.length === 1 ? versions[0] : undefined
}

export class SimulationEnvironment {
  private readonly closing = new AbortController()
  private readonly recent = new Map<string, Observation>()
  private readonly pending = new Map<string, Promise<Observation>>()
  constructor(
    private readonly scratch: string,
    private readonly run?: Scheduler,
    private readonly inspect: typeof inspectMaestro = inspectMaestro,
  ) {}

  dispose() {
    this.closing.abort()
    this.recent.clear()
  }

  private async observe(site: SiteData, store: Store, queue: string | undefined, force: boolean) {
    const key = digest(JSON.stringify([site.config, site.snapshot.revision, store.key, queue]))
    const cached = this.recent.get(key)
    if (!force && cached && Date.now() - cached.at < 15_000 && cached.at <= Date.now()) return cached
    const ongoing = this.pending.get(key)
    if (ongoing) return ongoing
    const read = async () => {
      // One caller cancelling must not kill another caller's shared query.
      const signal = this.closing.signal
      const at = Date.now()
      const run: Scheduler =
        this.run ??
        (async (path, args, abort) => {
          await site.checkPath(path, true)
          return runScheduler(path, args, abort)
        })
      const [nodes, limits] = await Promise.allSettled([
        queryLive(site.config, store.identity, queue, run, signal),
        queryQuota(site.config, store.identity, run, signal),
      ])
      signal.throwIfAborted()
      const live = nodes.status === 'fulfilled' ? nodes.value : undefined
      const quota = limits.status === 'fulfilled' ? limits.value : undefined
      if (quota && live) {
        const data: Personal = {
          schema_version: 1,
          ...store.identity,
          revision: site.snapshot.revision,
          updated_at: new Date(at).toISOString(),
          partitions: quota.map(({ name, allowed, cpu_limit, unlimited }) => ({ name, allowed, cpu_limit, ...(unlimited ? { unlimited } : {}) })),
        }
        await store.save(data)
      }
      const result = { at, live, quota }
      if (this.recent.size >= 32) this.recent.delete(this.recent.keys().next().value!)
      this.recent.set(key, result)
      return result
    }
    const promise = read().finally(() => this.pending.delete(key))
    this.pending.set(key, promise)
    return promise
  }

  async query(input: Request, allowedManagedIds = new Set<string>(), signal = this.closing.signal) {
    signal.throwIfAborted()
    this.closing.signal.throwIfAborted()
    const args = request.parse(input)
    const { action, threads = 1, jobs = 1, engine = 'spectre' } = args
    const preflight = action === 'preflight'
    const maestro = preflight && engine === 'maestro'
    if (!preflight && (engine === 'maestro' || args.instance_id || args.session || args.ic || args.isr))
      throw Error('资源列表仅展示独立 Spectre 版本，Maestro 实例与版本请用 preflight 查询')
    if (preflight && !maestro && (jobs !== 1 || args.instance_id || args.session || args.ic || args.isr))
      throw Error('独立 Spectre 预检仅接受单作业和 Spectre 参数')
    const site = await loadSite()
    const { config, snapshot } = site
    const queue = args.queue === 'auto' ? undefined : args.queue
    const selected = snapshot.partitions.filter((p) => !queue || p.name === queue)
    const store = await privateStore(site.dir, config.cluster_id, args.account)
    const old = await store.cached()
    const observation =
      action === 'list' || !selected.length ? undefined : await this.observe(site, store, queue, action !== 'resources')
    signal.throwIfAborted()
    const stale = !fresh(snapshot.updated_at, 7 * day)
    const currentQuota = observation?.live && observation.quota
    const quota_source = currentQuota
      ? 'live'
      : !old
        ? 'unknown'
        : old.revision !== snapshot.revision || !fresh(old.updated_at, day) || observation
          ? 'stale'
          : 'cached'
    const quotas = currentQuota ?? old?.partitions
    const configured = Object.keys(config.spectre_bins ?? {}).sort()
    const spectre = preflight ? (maestro ? args.spectre : resolveStandaloneSpectre(config, args.spectre)) : undefined
    const compatibility = action === 'list' ? [] : await site.compatibility()
    const capabilities = maestro ? await site.capabilities() : []
    const policies = maestro ? await site.policies() : []
    const instance =
      maestro && selected.length && args.instance_id
        ? await this.inspect({
            instanceId: args.instance_id,
            session: args.session,
            allowedManagedIds,
            signal,
          })
        : undefined
    const sharedPath = preflight ? await realpath(this.scratch) : ''
    const ic = instance ? (instance.ic ?? undefined) : args.ic
    const matched = instance?.mode ? exactCapability(capabilities, { ...instance, mode: instance.mode }) : undefined
    const isr = instance ? (instance.isr ?? matched?.isr) : args.isr
    const byPartition = new Map<string, typeof compatibility>()
    for (const row of compatibility) {
      if (!valid(row)) continue
      if (maestro) {
        if (!ic || !isr || row.ic !== ic || row.isr !== isr) continue
      } else if (row.ic || row.isr) continue
      const rows = byPartition.get(row.partition) ?? []
      rows.push(row)
      byPartition.set(row.partition, rows)
    }
    const partitions = selected.map((p) => {
      const live = observation?.live?.get(p.name)
      const totalCpu = p.nodes.reduce((n, v) => n + v.cpus, 0)
      const limit = quotas?.find((q) => q.name === p.name)
      const used = currentQuota?.find((q) => q.name === p.name)?.cpu_used
      const unlimited = Boolean(limit?.allowed && limit.unlimited && limit.cpu_limit == null)
      const effectiveLimit = limit?.cpu_limit ?? (unlimited ? totalCpu : undefined)
      const remaining = used === undefined || effectiveLimit == null ? undefined : Math.max(0, effectiveLimit - used)
      const blocked = [...(live?.blocked ?? [])]
      const unknown = [...(live?.unknown ?? [])]
      if (stale) unknown.push('topology_expired')
      if (observation && !live) unknown.push('live_unavailable')
      if (live && p.fingerprint !== live.fingerprint) unknown.push('membership_changed')
      if (observation) {
        if (!currentQuota || limit?.allowed == null) unknown.push('access_unknown')
        else if (!limit.allowed) blocked.push('access_denied')
        if (!currentQuota || effectiveLimit == null) unknown.push('cpu_limit_unknown')
        else if (preflight && threads * jobs > effectiveLimit) blocked.push('cpu_limit_exceeded')
      }
      const physicalMax = p.nodes.reduce((n, v) => Math.max(n, v.cpus), 0)
      const max = Math.min(physicalMax, live?.maxCpu ?? physicalMax)
      const records = (byPartition.get(p.name) ?? []).filter((r) => r.fingerprint === p.fingerprint)
      const verified = !stale && live?.fingerprint === p.fingerprint ? records : []
      if (preflight) {
        if (threads > max) blocked.push('single_node_capacity_exceeded')
        if (!spectre) unknown.push('spectre_version_required')
        // Query-only sites can publish evidence before installing standalone submission wrappers.
        else if (!maestro && config.spectre_bins && !configured.includes(spectre))
          blocked.push('spectre_version_not_configured')
        if (['/tmp', '/var/tmp'].some((root) => contained(sharedPath, root))) blocked.push('local_scratch')
        const evidence = records.filter((r) => r.spectre === spectre)
        if (!evidence.length) unknown.push('combination_unverified')
        else if (!evidence.some((r) => contained(sharedPath, r.shared_root))) unknown.push('shared_path_unverified')
        if (maestro) {
          if (!instance) unknown.push('instance_required')
          else {
            if (!instance.ic || !isr) unknown.push('instance_version_unknown')
            if (
              (args.ic && instance.ic && args.ic !== instance.ic) ||
              (args.isr && isr && args.isr !== isr)
            )
              blocked.push('instance_version_mismatch')
            if (!matched) unknown.push('maestro_api_unverified')
            if (!args.session || !instance.complete || !instance.policies.length) unknown.push('policies_incomplete')
            for (const policy of instance.policies) {
              if (policy.queue !== p.name) {
                blocked.push('session_queue_mismatch')
                break
              }
              if (policy.method !== 'LBS') unknown.push('policy_unverified')
              if (
                policy.cpuPerJob > max ||
                (currentQuota && effectiveLimit != null && policy.maxJobs * policy.cpuPerJob > effectiveLimit)
              )
                blocked.push('policy_capacity_exceeded')
              const matches = policies.filter(
                (r) =>
                  valid(r) &&
                  r.mode === instance.mode &&
                  r.partition === p.name &&
                  r.name === policy.name &&
                  r.method === policy.method,
              )
              if (matches.length !== 1) unknown.push('policy_unverified')
              else if (
                matches[0].max_jobs < policy.maxJobs ||
                matches[0].cpu_per_job !== policy.cpuPerJob ||
                (policy.jobType === 'simulation' && (policy.cpuPerJob !== threads || policy.maxJobs !== jobs))
              )
                blocked.push('policy_resources_mismatch')
            }
          }
        }
      }
      return {
        name: p.name,
        verified_spectre_versions:
          action === 'list' || maestro ? undefined : [...new Set(verified.map((r) => r.spectre))].sort(),
        node_count: p.nodes.length,
        total_cpu: totalCpu,
        max_cpu_per_node: max,
        idle_cpu: live?.idle,
        max_idle_per_node: live?.maxIdle,
        cpu_limit: limit?.cpu_limit ?? undefined,
        cpu_limit_unlimited: unlimited ? true : undefined,
        allowed: limit?.allowed ?? undefined,
        cpu_used: used,
        cpu_remaining: remaining,
        state: !preflight ? 'observed' : blocked.length ? 'blocked' : unknown.length ? 'unverified' : 'ready',
        reasons: [...new Set([...blocked, ...unknown])],
        queueing_possible:
          live &&
          (live.maxIdle < threads ||
            live.idle < threads * jobs ||
            (remaining !== undefined && remaining < threads * jobs)),
      }
    })
    const ready = partitions
      .filter((p) => p.state === 'ready')
      .sort(
        (a, b) =>
          Number(b.name === store.preferred) - Number(a.name === store.preferred) ||
          Number(a.queueing_possible) - Number(b.queueing_possible) ||
          (b.idle_cpu ?? 0) - (a.idle_cpu ?? 0) ||
          a.name.localeCompare(b.name),
      )
    return {
      action,
      cluster_id: config.cluster_id,
      account: store.identity.account,
      host: store.identity.host,
      revision: snapshot.revision,
      topology_at: snapshot.updated_at,
      stale,
      quota_source,
      quota_at: currentQuota ? new Date(observation!.at).toISOString() : old?.updated_at,
      observed_at: observation && new Date(observation.at).toISOString(),
      configured_spectre_versions: configured,
      default_spectre: maestro ? undefined : resolveStandaloneSpectre(config),
      spectre,
      selected_queue: ready[0]?.name,
      ic,
      isr,
      control_mode: instance?.mode ?? undefined,
      storage_scope: preflight ? 'plugin_scratch_only' : undefined,
      status: !selected.length
        ? 'queue_not_in_snapshot'
        : !preflight
          ? 'observed'
          : ready.length
            ? 'ready'
            : 'not_ready',
      partitions,
    }
  }
}
