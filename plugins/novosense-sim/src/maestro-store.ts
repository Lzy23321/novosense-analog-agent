import { mkdir, readdir, unlink } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { identifier } from './cluster-storage.ts'
import { archiveId as runId, directory, firstSkipped, inRange, inRunRange, readBounded, type DateRange } from './sim-job-archive.ts'
import { writeJsonAtomic } from './spectre.ts'
import { targetSchema } from './maestro-plan.ts'

const label = z.string().min(1).max(256)
export const bindingSchema = z.object({
  instance_id: identifier,
  kind: z.enum(['gui', 'managed_xvfb']),
  pid: z.number().int().positive(),
  start_ticks: z.number().int().nonnegative(),
  boot_id: label,
  port: z.number().int().min(1024).max(65535),
  session: identifier,
  ic: identifier,
  isr: identifier.nullable(),
  version: label,
  installRoot: z.string().min(1),
  mode: z.enum(['LSCS', 'ICRP']),
})
export type Binding = z.infer<typeof bindingSchema>
const record = z
  .object({
    ...bindingSchema.shape,
    schema_version: z.literal(1),
    engine: z.literal('maestro'),
    managed_by: z.literal('novalab'),
    uid: z.number().int(),
    host: label,
    scratch: z.string(),
    workspace: z.string(),
    run_id: runId,
    bridge_run_id: z.string(),
    created_at: z.iso.datetime(),
    ended_at: z.iso.datetime().optional(),
    execution: z.enum(['local', 'cluster']),
    target: targetSchema,
    cluster_id: identifier.optional(),
    spectre: identifier.optional(),
    design: z.tuple([label, label, label]),
    tests: z.array(label).nonempty(),
    corners: z.array(label),
    results_dir: z.string(),
    resolved_results_dir: z.string().min(1).optional(),
    expected_points: z.number().int().positive().optional(),
    expected_seed: z.number().int().nonnegative().optional(),
    status: z.enum(['preparing', 'submitting', 'running', 'unknown', 'cancelling', 'completed', 'failed', 'cancelled']),
    history: label.optional(),
    reason: z.string().optional(),
    changed: z.boolean(),
    restore_pending: z.boolean(),
    reclaim_pending: z.boolean().optional(),
    policy_applied: z.boolean().optional(),
    restore_attempts: z.number().int().nonnegative().optional(),
    restoration: z.string().optional(),
    queueing_possible: z.boolean().optional(),
    result: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    (j) =>
      j.run_id.toLowerCase() === j.bridge_run_id &&
      j.execution === j.target.execution &&
      j.instance_id === j.kind + '-' + j.pid + '-' + j.start_ticks,
  )
export type MaestroJob = z.infer<typeof record>
export function finished(j: MaestroJob) {
  return ['completed', 'failed', 'cancelled'].includes(j.status)
}
export function brief(j: MaestroJob) {
  const {
    run_id,
    created_at,
    ended_at,
    status,
    execution,
    engine,
    workspace,
    design,
    history,
    instance_id,
    session,
    reason,
    restoration,
    queueing_possible,
  } = j
  return {
    engine,
    run_id,
    created_at,
    ended_at,
    status,
    execution,
    workspace,
    design,
    history,
    instance_id,
    session,
    reason,
    restoration,
    reclaim_pending: j.reclaim_pending,
    queue: j.target.queue,
    queueing_possible,
    execution_outcome: j.result?.execution_outcome ?? (status === 'failed' ? 'failed' : 'unknown'),
    verification_state: j.result?.verification_state ?? 'unverified',
  }
}
const markerSchema = z.object({
  schema_version: z.literal(1),
  engine: z.literal('maestro'),
  run_id: runId,
  uid: z.number().int(),
  host: label,
  scratch: z.string(),
})
async function dir(path: string, create = true) {
  await directory(path, create ? 'create' : 'read')
  return path
}
function missing(e: unknown) {
  if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
}
export type Filter = DateRange & {
  active_only?: boolean
  workspace?: string
  status_filter?: string
  engine?: string
}

export class MaestroStore {
  readonly active = new Map<string, MaestroJob>()
  readonly root = join(process.env.DSH_HOME || join(userInfo().homedir, '.novalab/dsh'), 'simulation')
  private readonly index = join(this.root, 'active', identifier.parse(hostname()))
  constructor(readonly scratch: string) {}
  private marker(id: string) {
    return join(this.index, 'maestro-' + runId.parse(id) + '.json')
  }
  private readonly damagedIds = new Set<string>()
  get damaged() {
    return this.damagedIds.size
  }
  async start() {
    this.active.clear()
    this.damagedIds.clear()
    await dir(this.root, false)
    for (const sub of ['jobs', 'active', 'maestro']) await dir(join(this.root, sub))
    await dir(this.index)
    for (const file of await readdir(this.index)) {
      if (!file.startsWith('maestro-') || !file.endsWith('.json')) continue
      try {
        const id = runId.parse(file.slice(8, -5))
        const pointer = markerSchema.parse(
          JSON.parse(await readBounded(this.marker(id), 4096, this.index, false, true)),
        )
        if (pointer.run_id !== id || pointer.uid !== userInfo().uid || pointer.host !== hostname())
          throw Error('活跃任务归属不符')
        if (pointer.scratch !== this.scratch) continue
        const job = await this.read(id, true)
        if (!job || (finished(job) && !job.restore_pending && !job.reclaim_pending))
          await unlink(this.marker(id)).catch(missing)
        else this.active.set(id, job)
      } catch {
        this.damagedIds.add(file.slice(8, -5))
        console.warn('[novosense-sim] Maestro 活跃索引损坏，已隔离', file)
      }
    }
  }
  async work(id: string, create = false) {
    const date = await dir(join(this.root, 'maestro', runId.parse(id).slice(0, 8)), create)
    const path = join(date, id)
    if (create) await mkdir(path, { mode: 0o700 })
    return dir(path, false)
  }
  async save(j: MaestroJob) {
    const data = record.parse(j)
    const path = await dir(join(this.root, 'jobs', j.run_id.slice(0, 8)))
    const live = !finished(j) || j.restore_pending || j.reclaim_pending
    // Publish the pointer before the first intent. A missing target here cannot have been dispatched.
    await dir(this.index, false)
    if (live && !this.active.has(j.run_id)) await writeJsonAtomic(this.marker(j.run_id), markerSchema.parse(data))
    if (Buffer.byteLength(JSON.stringify(data, null, 2)) >= 2 << 20) throw Error('Maestro 任务摘要过大')
    await writeJsonAtomic(join(path, j.run_id + '.json'), data)
    if (live) this.active.set(j.run_id, j)
    else {
      this.active.delete(j.run_id)
      await unlink(this.marker(j.run_id)).catch(missing)
    }
  }
  async read(id: string, strict = false): Promise<MaestroJob | undefined> {
    if (!runId.safeParse(id).success) return
    const base = join(this.root, 'jobs', id.slice(0, 8))
    try {
      await dir(base, false)
      const j = JSON.parse(await readBounded(join(base, id + '.json'), 2 << 20, base, false, true))
      if (j?.engine !== 'maestro' || j.uid !== userInfo().uid || j.host !== hostname() || j.scratch !== this.scratch) {
        if (strict) throw Error('Maestro 活跃指针与记录不匹配')
        return
      }
      if (j.run_id !== id) throw Error('Maestro 运行编号冲突')
      return record.parse(j)
    } catch (e) {
      missing(e)
    }
  }
  async *list(filter: Filter, signal: AbortSignal) {
    if (filter.engine === 'spectre') return
    const matches = (j: MaestroJob) =>
      (!filter.workspace || j.workspace === filter.workspace) &&
      (!filter.status_filter || j.status === filter.status_filter) &&
      inRunRange(j.run_id, filter)
    // Admission considers all damaged pointers. Only report those in the requested window here.
    for (const id of this.damagedIds) {
      if (inRunRange(id, filter) && firstSkipped(filter, id)) yield undefined
    }
    if (filter.active_only) {
      for (const j of this.active.values()) if (matches(j)) yield brief(j)
      return
    }
    const parent = join(this.root, 'jobs')
    await directory(parent, 'read')
    for (const day of await readdir(parent)) {
      signal.throwIfAborted()
      if (!/^\d{8}$/.test(day) || !inRange(day, filter)) continue
      let files: string[]
      try {
        files = await readdir(await dir(join(parent, day), false))
      } catch {
        if (firstSkipped(filter, day)) yield undefined
        continue
      }
      for (const file of files) {
        signal.throwIfAborted()
        if (!file.startsWith(day) || !file.endsWith('.json') || !inRunRange(file, filter)) continue
        try {
          const job = await this.read(file.slice(0, -5))
          if (job && matches(job)) yield brief(job)
        } catch {
          if (firstSkipped(filter, file.slice(0, -5))) yield undefined
        }
      }
    }
  }
}
