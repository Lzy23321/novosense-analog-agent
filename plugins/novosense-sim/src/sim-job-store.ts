import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { userInfo } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { digest, identifier } from './cluster-storage.ts'
import { projectKey } from './paths.ts'
import { RUN_RECORD_BYTES, type RunRecord } from './spectre.ts'
import { JobArchive, directory, archiveId as id, readBounded, type DateRange } from './sim-job-archive.ts'

export { readBounded }

const positive = z.number().int().positive()
const path = z.string().refine((p) => isAbsolute(p) && resolve(p) === p)
const header = {
  schema_version: z.literal(1),
  managed_by: z.literal('novalab'),
  uid: z.number().int(),
  host: z.string(),
  created_at: z.iso.datetime(),
  scratch: path,
  workspace: path,
  execution: z.enum(['local', 'cluster']),
  mode: z.enum(['scratch', 'experiment']),
  threads: positive,
  cluster_id: identifier.optional(),
  account: identifier.optional(),
  queue: identifier.optional(),
  spectre: identifier.optional(),
}
const jobSchema = z.object({
  ...header,
  engine: z.literal('spectre').optional(),
  run_id: id,
  batch_id: id.optional(),
  result_hash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  record_hash: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum([
    'pending',
    'submitting',
    'queued',
    'running',
    'unknown',
    'cancelling',
    'ok',
    'error',
    'failed',
    'cancelled',
    'timed_out',
    'stalled',
    'interrupted',
  ]),
  job_tag: z.string().regex(/^ns_[a-f0-9]{16}$/),
  submitted_at: z.iso.datetime().optional(),
  job_id: z
    .string()
    .regex(/^[1-9]\d*$/)
    .optional(),
  scheduler_state: z.string().optional(),
  exit_code: z.number().int().optional(),
  queue_ms: z.number().nonnegative().optional(),
  solve_ms: z.number().nonnegative().optional(),
  reason: z.string().optional(),
  ended_at: z.iso.datetime().optional(),
  cancel_requested: z.boolean().optional(),
  retry_of: z.string().optional(),
})
const batchSchema = z.object({
  ...header,
  batch_id: id,
  runs: z.array(id).min(1).max(1000),
  max_parallel: positive,
  core_budget: positive,
  stopped: z.boolean().optional(),
  blocked: z.string().optional(),
})
export type Job = z.infer<typeof jobSchema>
export type Batch = z.infer<typeof batchSchema>
export type Header = Omit<Batch, 'batch_id' | 'runs' | 'max_parallel' | 'core_budget'>
export const terminal = (j: Job) =>
  ['ok', 'error', 'failed', 'cancelled', 'timed_out', 'stalled', 'interrupted'].includes(j.status)
export const inflight = (j: Job) => !terminal(j) && j.status !== 'pending'
export const recordDigest = (record: RunRecord) => digest(JSON.stringify(record))

export function paths(job: Job) {
  const heavy_dir = join(job.scratch, job.mode === 'scratch' ? 'scratch' : projectKey(job.workspace), job.run_id)
  const record_dir = job.mode === 'scratch' ? heavy_dir : join(job.workspace, 'ai_sim', 'runs', job.run_id)
  return {
    heavy_dir,
    record_dir,
    run_json_path: join(record_dir, 'run.json'),
    raw_dir: join(heavy_dir, 'spectre.raw'),
    log_path: join(heavy_dir, 'spectre.out'),
  }
}

// Prepared work lives in scratch or the project. Pin the exact record in the private
// index so that recovery never executes arguments from an edited project run.json.
export async function readRecord(job: Job, prepared = true): Promise<RunRecord> {
  const p = paths(job)
  const record: RunRecord = JSON.parse(await readBounded(p.run_json_path, RUN_RECORD_BYTES, p.record_dir))
  if (
    record.execution !== job.execution ||
    record.workspace !== job.workspace ||
    (record.threads ?? 1) !== job.threads ||
    record.spectre !== job.spectre ||
    record.queue !== job.queue ||
    record.run_id !== job.run_id ||
    record.mode !== job.mode ||
    record.paths.heavy_dir !== p.heavy_dir ||
    record.paths.run_json !== p.run_json_path ||
    (prepared && recordDigest(record) !== job.record_hash)
  )
    throw Error('运行单已变更，停止执行')
  return record
}

function checkTarget(item: Header) {
  if (
    item.execution === 'cluster' &&
    (!item.cluster_id || !item.queue || !item.spectre || item.account !== userInfo().username)
  )
    throw Error('集群任务身份或目标缺失')
}

function parseJob(key: string, value: unknown) {
  const job = jobSchema.parse(value)
  checkTarget(job)
  if (
    job.status === 'pending' &&
    (job.job_id ||
      job.submitted_at ||
      job.scheduler_state ||
      job.ended_at ||
      job.cancel_requested ||
      job.exit_code !== undefined)
  )
    throw Error('已经派发的任务不能恢复为待派发')
  if (key !== job.run_id || job.job_tag !== 'ns_' + key.slice(-16)) throw Error('任务编号冲突')
  return job
}

function validateBatch(batch: Batch, jobs: (Job | undefined)[]): asserts jobs is Job[] {
  checkTarget(batch)
  if (new Set(batch.runs).size !== batch.runs.length) throw Error('批次编号冲突')
  const fields = [
    'batch_id',
    'threads',
    'execution',
    'queue',
    'spectre',
    'account',
    'cluster_id',
    'mode',
    'workspace',
    'scratch',
    'host',
    'uid',
  ] as const
  for (const [i, job] of jobs.entries()) {
    if (!job || job.run_id !== batch.runs[i] || fields.some((field) => job[field] !== batch[field]))
      throw Error('批次运行记录缺失或不一致')
  }
}

export class JobStore {
  readonly jobs = new Map<string, Job>()
  readonly batches = new Map<string, Batch>()
  private readonly lock = createServer((socket) => socket.destroy())
  private readonly root: string
  private readonly archive: JobArchive
  constructor(
    readonly scratch: string,
    private readonly home = process.env.DSH_HOME || join(userInfo().homedir, '.novalab/dsh'),
  ) {
    this.root = join(home, 'simulation')
    this.archive = new JobArchive(this.root, scratch)
  }

  async start() {
    this.jobs.clear()
    this.batches.clear()
    if (!isAbsolute(this.home)) throw Error('需要绝对路径 DSH_HOME')
    if (!process.env.DSH_HOME) await mkdir(this.home, { recursive: true, mode: 0o700 })
    await directory(this.home, 'home')
    await directory(this.root)
    // The index is shared over NFS. Only the originating login host dispatches
    // its records, with a kernel-released per-user writer lock on that host.
    await new Promise<void>((ok, fail) => {
      this.lock.once('error', fail)
      this.lock.listen('\0novalab-jobs-' + digest(this.root + ':' + userInfo().uid), () => {
        this.lock.off('error', fail)
        this.lock.unref()
        ok()
      })
    })
    try {
      await this.archive.init()
      await this.archive.discoverLegacy((key, value) => !terminal(parseJob(key, value)))
      const indexed = new Set<string>()
      for await (const key of this.archive.activeIds()) indexed.add(key)
      const batchIds = new Set<string>()
      for (const key of indexed) {
        const job = await this.readJob(key)
        if (!job || terminal(job)) {
          // Interrupted between writing the pointer and the job, or during cleanup.
          // A present file for a different owner must not consume its pointer.
          if (job || !(await this.archive.hasJobFile(key))) await this.archive.unmark(key)
          continue
        }
        this.jobs.set(key, job)
        if (job.batch_id) batchIds.add(job.batch_id)
      }
      for (const key of batchIds) {
        const group = await this.readBatch(key)
        if (!group) continue // Preparation did not commit the manifest.
        for (const job of group.jobs) {
          if (!terminal(job) && !indexed.has(job.run_id)) await this.archive.mark(job.run_id)
          this.jobs.set(job.run_id, job)
        }
        this.batches.set(key, group.batch)
      }
      for (const job of this.jobs.values()) {
        const batch = job.batch_id && this.batches.get(job.batch_id)
        if (batch && !batch.runs.includes(job.run_id)) throw Error('批次不包含活跃任务')
      }
    } catch (error) {
      this.jobs.clear()
      this.batches.clear()
      await this.close()
      throw error
    }
  }

  async readJob(key: string) {
    return this.jobs.get(key) ?? this.archive.load('jobs', key, (data) => parseJob(key, data))
  }

  async readBatch(key: string, signal?: AbortSignal) {
    const batch =
      this.batches.get(key) ??
      (await this.archive.load('batches', key, (value) => {
        const data = batchSchema.parse(value)
        if (data.batch_id !== key) throw Error('批次编号冲突')
        return data
      }))
    if (!batch) return
    const jobs: (Job | undefined)[] = []
    for (const runId of batch.runs) {
      signal?.throwIfAborted()
      jobs.push(await this.readJob(runId))
    }
    validateBatch(batch, jobs)
    return { batch, jobs }
  }

  history(range: DateRange, signal: AbortSignal) {
    return this.archive.history(range, signal, parseJob)
  }

  async save(job: Job) {
    const data = parseJob(job.run_id, { engine: 'spectre', ...job })
    if (!this.archive.owns(data)) throw Error('任务归属不匹配')
    // The intent and its pointer must both exist before qsub or the local
    // solver starts. The reverse order on completion makes stale pointers safe.
    if (!terminal(data) && !this.jobs.has(job.run_id)) await this.archive.mark(job.run_id)
    await this.archive.save('jobs', data.run_id, data)
    this.jobs.set(job.run_id, job)
    if (!terminal(data)) return
    await this.archive.unmark(job.run_id)
    const batch = job.batch_id && this.batches.get(job.batch_id)
    if (!batch) this.jobs.delete(job.run_id)
    else if (batch.runs.every((key) => terminal(this.jobs.get(key)!))) {
      this.batches.delete(batch.batch_id)
      for (const key of batch.runs) this.jobs.delete(key)
    }
  }

  async saveBatch(batch: Batch) {
    const data = batchSchema.parse(batch)
    const jobs = data.runs.map((key) => this.jobs.get(key))
    validateBatch(data, jobs)
    await this.archive.save('batches', data.batch_id, data)
    this.batches.set(batch.batch_id, batch)
  }

  async close() {
    if (this.lock.listening) await new Promise<void>((resolve) => this.lock.close(() => resolve()))
  }
}
