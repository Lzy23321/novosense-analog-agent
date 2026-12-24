import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { z } from 'zod'
import { inRunRange } from './sim-job-archive.ts'
import { HistoryPage, todayWindow, type Summary } from './sim-job-list.ts'
import { fileStamp } from './spectre-inputs.ts'
import { generateRunId } from './paths.ts'
import { cancelCluster, queryCluster, type ClusterRef, type ClusterStatus } from './cluster-accounting.ts'
import { discardSnapshots, stageClusterBatch } from './cluster-batch.ts'
import { publishPrepared } from './spectre.ts'
import { checkSharedInput, prepareCluster, submitCluster, type ClusterTarget } from './cluster-submit.ts'
import type { RunContext, RunRecord, SpectreRunInput, SpectreRunResult, SpectreService } from './spectre.ts'
import type { SimulationEnvironment } from './sim-environment.ts'
import { batchInput, jobInput, readBatch, singleInput, type Request } from './sim-job-input.ts'
import {
  JobStore,
  inflight,
  paths,
  readBounded,
  readRecord,
  recordDigest,
  terminal,
  type Batch,
  type Header,
  type Job,
} from './sim-job-store.ts'

const now = () => new Date().toISOString()
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 512)
const ref = (j: Job): ClusterRef => {
  if (j.execution !== 'cluster' || !j.cluster_id || !j.account || !j.queue || !j.submitted_at)
    throw Error('缺少集群记录')
  return { ...j, cluster_id: j.cluster_id, account: j.account, queue: j.queue, submitted_at: j.submitted_at }
}
const targetKey = (v: Header | ClusterTarget) => [v.cluster_id, v.account, v.queue].join('/')
type Local = { controller: AbortController; done: Promise<void> }
const warn = (e: unknown) => console.warn('[novosense-sim] 任务状态更新失败', reason(e))

async function checkSnapshot(record: RunRecord) {
  const file = await open(record.paths.input_scs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile() || (await realpath('/proc/self/fd/' + file.fd)) !== record.paths.input_scs)
      throw Error('运行目录或网表路径变更')
    if (record.input_scan) {
      if (fileStamp(await file.stat({ bigint: true })) !== record.input_scan.files[0]?.stamp)
        throw Error('网表快照被修改')
      return
    }
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
    if (hash.digest('hex') !== record.input_sha256) throw Error('网表快照被修改')
  } finally {
    await file.close()
  }
}

type JobInput = z.infer<typeof jobInput>

export class SimulationJobs {
  maestro?: {
    manage(input: JobInput, signal: AbortSignal): Promise<Record<string, unknown> | undefined>
    list(input: JobInput, signal: AbortSignal): Promise<Summary[] | AsyncIterable<Summary | undefined>>
  }
  private readonly store: JobStore
  private readonly local = new Map<string, Local>()
  private readonly closing = new AbortController()
  private initialized?: Promise<void>
  private tail = Promise.resolve()
  private timer?: NodeJS.Timeout
  private lastQuery = 0
  private backoff = 1

  constructor(
    private readonly scratch: string,
    private readonly service: SpectreService,
    private readonly environment: SimulationEnvironment,
    private readonly interval = 3000,
  ) {
    this.store = new JobStore(scratch)
  }

  // A single writer owns both the dispatch window and durable transitions.
  // Never hold it while waiting for a solver to finish.
  private serial<T>(fn: () => Promise<T>) {
    const result = this.tail.then(fn)
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  start() {
    this.closing.signal.throwIfAborted()
    return (this.initialized ??= this.serial(async () => {
      await this.store.start()
      for (const job of this.store.jobs.values()) {
        if (terminal(job)) continue
        if (job.status === 'pending' && job.result_hash) {
          await this.finish(job, 'cancelled', '恢复尚未派发任务的结案')
          continue
        }
        // A missing batch manifest means preparation never committed.
        if (
          (job.status === 'pending' && job.batch_id && !this.store.batches.has(job.batch_id)) ||
          (job.execution === 'local' && inflight(job)) ||
          (!job.batch_id && job.status === 'pending')
        ) {
          job.status = 'interrupted'
          job.reason = '上次 Host 退出，无法确认本机进程或提交意图，禁止自动重跑'
          await this.store.save(job)
        }
      }
      for (const batch of this.store.batches.values()) {
        if (!batch.stopped) continue
        for (const job of this.members(batch)) {
          if (job.status === 'pending') await this.finish(job, 'cancelled', '恢复上次停止派发的批次').catch(warn)
        }
      }
      if (this.hasPending()) await this.tick(true)
      else if ([...this.store.jobs.values()].some((j) => j.execution === 'cluster' && inflight(j)))
        await this.reconcile(true)
    }).catch(async (error) => {
      clearTimeout(this.timer)
      this.timer = undefined
      await this.store.close()
      this.initialized = undefined
      throw error
    }))
  }

  private members(batch: Batch) {
    return batch.runs.map((id) => this.store.jobs.get(id)!)
  }
  private hasPending() {
    return [...this.store.batches.values()].some(
      (b) => !b.stopped && this.members(b).some((j) => j.status === 'pending'),
    )
  }

  private schedule() {
    if (this.timer || this.closing.signal.aborted || !this.hasPending()) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.serial(() => this.tick(false)).catch(warn)
    }, this.interval * this.backoff)
    this.timer.unref()
  }

  async dispose() {
    this.closing.abort()
    clearTimeout(this.timer)
    await this.tail
    const local = [...this.local.values()]
    local.forEach((h) => h.controller.abort())
    await Promise.allSettled(local.map((h) => h.done))
    await this.tail
    await this.store.close()
  }

  private async saveResult(job: Job, result: SpectreRunResult) {
    job.status = result.status
    job.ended_at = now()
    job.exit_code = result.exit_code
    job.reason = (result.termination_reason ?? result.errors[0])?.slice(0, 512)
    if (job.execution === 'local') job.solve_ms ??= result.elapsed_ms
    await this.store.save(job)
  }

  private async finish(job: Job, status: SpectreRunResult['status'], message?: string) {
    try {
      const record = await readRecord(job, false)
      const hash = recordDigest(record)
      // A crash between the two atomic renames can leave an already-final
      // run.json with an in-flight index. Trust only a precommitted digest.
      if (job.result_hash === hash && record.status !== 'running') {
        job.status = record.status
        job.ended_at = record.ended_at
        job.reason = record.termination_reason ?? record.errors[0]
        job.exit_code = record.exit_code ?? undefined
        await this.store.save(job)
        return
      }
      if (hash !== job.record_hash) throw Error('运行单已修改')
      Object.assign(record, {
        batch_id: job.batch_id,
        job_id: job.job_id,
        queue: job.queue,
        scheduler_state: job.scheduler_state,
        queue_ms: job.queue_ms,
        solve_ms: job.solve_ms,
        verification_state: 'unverified',
      })
      const result = await this.service.finish(
        record,
        status,
        job.exit_code ?? null,
        job.solve_ms ?? Date.now() - Date.parse(job.submitted_at ?? job.created_at),
        message,
        undefined,
        async (final) => {
          job.result_hash = recordDigest(final)
          await this.store.save(job)
        },
      )
      await this.saveResult(job, result)
    } catch (error) {
      // An independently confirmed terminal allocation must not keep a slot
      // forever because the engineer moved the workspace or its record.
      job.status = status === 'cancelled' ? 'cancelled' : 'error'
      job.ended_at = now()
      job.reason = '运行单无法结案，' + reason(error)
      await this.store.save(job)
    }
  }

  private async update(job: Job, state: ClusterStatus) {
    if (state.job_id) job.job_id = state.job_id
    job.scheduler_state = state.scheduler_state
    job.queue_ms = state.queue_ms
    job.solve_ms = state.solve_ms
    job.exit_code = state.exit_code
    job.reason = state.reason
    switch (state.status) {
      case 'ok':
      case 'failed':
      case 'timed_out':
      case 'cancelled':
        await this.finish(job, state.status, state.reason)
        return
      default:
        job.status = job.cancel_requested && ['running', 'queued'].includes(state.status) ? 'cancelling' : state.status
        await this.store.save(job)
    }
  }

  private async reconcile(force: boolean) {
    const active = [...this.store.jobs.values()].filter((j) => j.execution === 'cluster' && inflight(j))
    if (!active.length || (!force && Date.now() - this.lastQuery < this.interval)) return
    this.lastQuery = Date.now()
    const grouped = new Map<string | undefined, Job[]>()
    for (const job of active) {
      const group = grouped.get(job.cluster_id) ?? []
      group.push(job)
      grouped.set(job.cluster_id, group)
    }
    for (const group of grouped.values()) {
      let statuses: Map<string, ClusterStatus>
      try {
        statuses = await queryCluster(group.map(ref), this.closing.signal)
      } catch (e) {
        if (this.closing.signal.aborted) return
        statuses = new Map(group.map((job) => [job.job_tag, { status: 'unknown', reason: reason(e) }]))
      }
      for (const job of group) {
        const state = statuses.get(job.job_tag) ?? { status: 'unknown' as const }
        if (
          job.status === state.status &&
          state.job_id === job.job_id &&
          job.scheduler_state === state.scheduler_state &&
          job.reason === state.reason
        )
          continue
        try {
          await this.update(job, state)
        } catch (error) {
          warn(error)
        }
      }
    }
  }

  private async tick(force: boolean) {
    if (this.closing.signal.aborted) return
    try {
      await this.reconcile(force)
      let blocked = false
      for (const batch of this.store.batches.values()) {
        const members = this.members(batch)
        if (batch.stopped || !members.some((j) => j.status === 'pending')) continue
        if (members.filter(inflight).length >= this.window(batch)) continue
        try {
          if (members.some((j) => j.status === 'unknown')) throw Error('有未核实作业，暂停补位')
          const target =
            batch.execution === 'cluster'
              ? await prepareCluster(this.environment, batch, this.closing.signal)
              : undefined
          if (target && (targetKey(target) !== targetKey(batch) || target.spectre !== batch.spectre))
            throw Error('原集群、分区、账号或版本已变更')
          await this.fill(batch, target)
          if (batch.blocked && this.store.batches.has(batch.batch_id)) {
            delete batch.blocked
            await this.store.saveBatch(batch)
          }
        } catch (e) {
          if (this.closing.signal.aborted) return
          blocked = true
          if (batch.blocked !== reason(e) && this.store.batches.has(batch.batch_id)) {
            batch.blocked = reason(e)
            await this.store.saveBatch(batch)
          }
        }
      }
      this.backoff = blocked ? Math.min(this.backoff * 2, 20) : 1
    } finally {
      this.schedule()
    }
  }

  private window(batch: Batch) {
    return Math.min(batch.max_parallel, Math.floor(batch.core_budget / batch.threads))
  }

  private availableSlots(target: ClusterTarget) {
    const active = [...this.store.jobs.values()].filter((j) => inflight(j) && targetKey(j) === targetKey(target))
    const reserved = active.reduce((sum, j) => sum + j.threads, 0)
    const uncharged = active.reduce((sum, j) => sum + (j.status === 'running' ? 0 : j.threads), 0)
    let available = Math.min(target.cpu_limit - reserved, (target.cpu_remaining ?? target.cpu_limit) - uncharged)
    // When only external usage is high, permit one queued task, never a flood.
    if (!active.length) available = Math.max(available, target.threads)
    return Math.floor(available / target.threads)
  }

  private async fill(batch: Batch, target?: ClusterTarget) {
    const members = this.members(batch)
    // Yield between windows so cancel/status can run even for very large batches.
    let slots = Math.min(16, this.window(batch) - members.filter(inflight).length)
    if (target) slots = Math.min(slots, this.availableSlots(target))
    for (const job of members) {
      if (slots <= 0 || this.closing.signal.aborted) return
      if (job.status !== 'pending') continue
      await this.dispatch(job, target)
      if (this.store.jobs.get(job.run_id)?.status === 'unknown') break
      slots--
    }
  }

  private async dispatch(job: Job, target?: ClusterTarget) {
    this.closing.signal.throwIfAborted()
    let record: RunRecord
    try {
      record = await readRecord(job)
      if (!target) await checkSnapshot(record)
    } catch (e) {
      job.status = 'error'
      job.reason = reason(e)
      await this.store.save(job)
      return
    }
    const persistIntent = async () => {
      job.submitted_at = now()
      job.status = target ? 'submitting' : 'running'
      await this.store.save(job)
    }
    if (target) {
      try {
        job.job_id = await submitCluster(target, record, job.job_tag, this.closing.signal, persistIntent)
      } catch (e) {
        // submitCluster throws only before spawning qsub.
        await this.finish(job, 'error', reason(e))
        return
      }
      job.status = job.job_id ? 'queued' : 'unknown'
      if (!job.job_id) job.reason = '提交回执不明，按原标记查账，不自动重投'
      await this.store.save(job)
      return
    }

    await persistIntent()
    const controller = new AbortController()
    const done = this.service
      .runPrepared(
        { ...record, batch_id: job.batch_id, verification_state: 'unverified' },
        {
          workspaceDir: job.workspace,
          sessionId: 'background:' + job.run_id,
          signal: controller.signal,
        },
      )
      .then(
        (result) => this.serial(() => this.saveResult(job, result)),
        (error) =>
          this.serial(async () => {
            job.status = 'error'
            job.reason = reason(error)
            await this.store.save(job)
          }),
      )
      .catch(warn)
      .finally(() => {
        this.local.delete(job.run_id)
        if (job.batch_id && !this.closing.signal.aborted && this.hasPending())
          this.serial(() => this.tick(false)).catch(warn)
      })
    this.local.set(job.run_id, { controller, done })
  }

  run(input: SpectreRunInput, ctx: RunContext) {
    return this.create(singleInput.parse(input), ctx)
  }

  batch(input: unknown, ctx: RunContext) {
    return this.create(batchInput.parse(input), ctx)
  }

  private async create(input: Request, ctx: RunContext) {
    ctx.signal?.throwIfAborted()
    await this.start()
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, this.closing.signal]) : this.closing.signal
    const workspace = await realpath(ctx.workspaceDir)
    const threads = input.threads ?? 1
    const isBatch = 'manifest_path' in input
    if (input.execution === 'local' && (input.spectre || input.queue || input.account))
      throw Error('本机运行不接受集群参数 queue、account 或 spectre')
    if (isBatch && input.core_budget && input.core_budget < threads) throw Error('core_budget 小于单任务线程数')
    const decks = isBatch ? await readBatch(input.manifest_path, workspace, this.scratch, input.execution) : [input]
    let target =
      input.execution === 'cluster'
        ? await prepareCluster(this.environment, { ...input, threads }, signal, isBatch ? this.scratch : undefined)
        : undefined
    const checkedAt = Date.now()
    const batchId = isBatch ? generateRunId() : undefined
    const header: Header = {
      schema_version: 1,
      managed_by: 'novalab',
      uid: userInfo().uid,
      host: hostname(),
      created_at: now(),
      workspace,
      scratch: this.scratch,
      mode: input.mode,
      execution: input.execution,
      threads,
      cluster_id: target?.cluster_id,
      account: target?.account,
      queue: target?.queue,
      spectre: target?.spectre,
    }
    const jobs: Job[] = []
    const batch: Batch | undefined =
      isBatch && batchId
        ? {
            ...header,
            batch_id: batchId,
            runs: [],
            max_parallel: input.max_parallel,
            core_budget: input.core_budget ?? threads * input.max_parallel,
          }
        : undefined
    const rollback = async () => {
      for (const job of jobs) {
        try {
          await this.service.finish(await readRecord(job), 'cancelled', null, 0, '准备中止，未派发')
        } catch (error) {
          warn(error)
        }
      }
    }
    // Freeze every input before making a batch eligible for dispatch.
    const inputs = decks.map((deck) => ({
      ...input,
      ...deck,
      queue: target?.queue,
      spectre: target?.spectre,
      threads: target || isBatch ? threads : input.threads,
    }))
    const roots = target?.inputRoots
    const context: RunContext & { signal: AbortSignal } = {
      ...ctx,
      checkDependency: roots ? (path, actual) => checkSharedInput(path, actual, roots) : undefined,
      workspaceDir: workspace,
      signal,
      batchRoots: isBatch ? [workspace, this.scratch] : undefined,
    }
    const staged = batch && target ? await stageClusterBatch(this.service, inputs, context, target) : undefined
    if (staged?.blocked)
      return { ...staged.blocked, mode: input.mode, manifest_path: isBatch ? input.manifest_path : undefined }
    try {
      for (const [index, request] of inputs.entries()) {
        signal.throwIfAborted()
        const record = staged ? staged.records[index] : await this.service.prepare(request, context)
        jobs.push({
          ...header,
          run_id: record.run_id,
          batch_id: batchId,
          job_tag: 'ns_' + record.run_id.slice(-16),
          status: 'pending',
          record_hash: recordDigest(record),
          retry_of: record.retry_of,
        })
      }
      signal.throwIfAborted()
      if (batch) batch.runs = jobs.map((j) => j.run_id)
    } catch (e) {
      if (staged) await discardSnapshots(staged.records)
      else await rollback()
      throw e
    }

    await this.serial(async () => {
      let published = 0
      try {
        signal.throwIfAborted()
        if (target && Date.now() - checkedAt > 15_000) {
          target = await prepareCluster(this.environment, header, signal)
          if (targetKey(target) !== targetKey(header) || target.spectre !== header.spectre)
            throw Error('准备期间集群目标已变更，未派发')
        }
        if (target && !batch && this.availableSlots(target) < 1) {
          await this.reconcile(false)
          if (this.availableSlots(target) < 1) throw Error('当前账号在途作业已占满可用核数，未提交')
        }
        signal.throwIfAborted()
        if (staged) {
          for (const record of staged.records) {
            signal.throwIfAborted()
            await publishPrepared(record)
            published++
          }
        }
      } catch (error) {
        if (staged) {
          await discardSnapshots(staged.records.slice(published))
          jobs.length = published
        }
        await rollback()
        throw error
      }
      if (batch) {
        // No member may run until the final manifest rename commits the batch.
        try {
          for (const job of jobs) {
            signal.throwIfAborted()
            await this.store.save(job)
          }
          signal.throwIfAborted()
          await this.store.saveBatch(batch)
        } catch (error) {
          for (const job of jobs) {
            await this.finish(job, 'cancelled', '批次登记中止，未派发').catch(warn)
          }
          throw error
        }
        try {
          await this.fill(batch, target)
        } finally {
          this.schedule()
        }
      } else {
        await this.dispatch(jobs[0], target)
      }
    })
    const wait = input.wait ?? (!target && !batch)
    const timedOut = wait && (await this.wait(jobs, input.wait_timeout_sec, signal))
    const value = batch ? this.batchView(batch, jobs, 0, 20) : await this.jobView(jobs[0], true)
    return { ...value, ...(timedOut ? { wait_timed_out: true } : {}) }
  }

  private async wait(jobs: Job[], seconds: number | undefined, signal: AbortSignal) {
    const until = Date.now() + (seconds ?? 300) * 1000
    while (jobs.some((j) => !terminal(j))) {
      signal.throwIfAborted()
      if (Date.now() >= until) return true
      if (jobs.some((j) => j.execution === 'cluster' && inflight(j)) && Date.now() - this.lastQuery >= this.interval) {
        const remaining = until - Date.now()
        if (remaining <= 0) return true
        const limit = new AbortController()
        try {
          await Promise.race([
            this.serial(() => this.reconcile(false)),
            sleep(remaining, undefined, { signal: AbortSignal.any([signal, limit.signal]) }),
          ])
        } finally {
          limit.abort()
        }
      }
      if (jobs.every(terminal)) break
      await sleep(Math.max(0, Math.min(until - Date.now(), Math.min(this.interval, 250))), undefined, { signal })
    }
    // A local callback publishes the status in memory before the atomic writes finish.
    await this.tail
    return false
  }

  private summary(job: Job) {
    const {
      run_id,
      batch_id,
      mode,
      status,
      execution,
      threads,
      queue,
      job_id,
      scheduler_state,
      reason,
      exit_code,
      created_at,
      ended_at,
      retry_of,
      queue_ms,
      solve_ms,
      spectre,
      account,
      cluster_id,
    } = job
    return {
      engine: 'spectre',
      workspace: job.workspace,
      run_id,
      batch_id,
      mode,
      status,
      execution,
      threads,
      queue,
      job_id,
      scheduler_state,
      reason: reason?.slice(0, 512),
      exit_code,
      created_at,
      ended_at,
      retry_of,
      queue_ms,
      solve_ms,
      spectre,
      account,
      cluster_id,
      ok: status === 'ok',
      verification_state: 'unverified',
    }
  }

  private async jobView(job: Job, detail: boolean) {
    const view = { ...this.summary(job), ...paths(job) }
    if (!detail || !terminal(job)) return view
    try {
      const record = await readRecord(job, false)
      if (record.status !== job.status || (job.result_hash && recordDigest(record) !== job.result_hash))
        return { ...view, ok: false, record_state: 'inconsistent' }
      return {
        ...view,
        elapsed_ms: record.elapsed_ms,
        simulator_version: record.simulator_version,
        eda_profile: record.eda_profile,
        termination_reason: record.termination_reason,
        point_states: record.point_states,
        verification_note: record.verification_note,
        error_count: record.error_count,
        errors: record.errors,
        pdk_warning_count: record.pdk_warning_count,
        pdk_warnings: record.pdk_warnings,
        truncated: record.truncated,
      }
    } catch (e) {
      return { ...view, ok: false, record_state: 'unavailable', reason: reason(e) }
    }
  }

  private batchView(batch: Batch, jobs: Job[], offset: number, limit: number) {
    const count = (status: Job['status']) => jobs.filter((j) => j.status === status).length
    const completed = count('ok')
    const failed = jobs.filter((j) => terminal(j) && !['ok', 'cancelled'].includes(j.status)).length
    const done = jobs.every(terminal)
    const status = done
      ? failed
        ? 'failed'
        : count('cancelled')
          ? 'cancelled'
          : 'ok'
      : batch.blocked
        ? 'blocked'
        : count('unknown')
          ? 'unknown'
          : 'running'
    return {
      engine: 'spectre',
      workspace: batch.workspace,
      batch_id: batch.batch_id,
      mode: batch.mode,
      execution: batch.execution,
      queue: batch.queue,
      status,
      ok: status === 'ok',
      reason: batch.blocked,
      total: jobs.length,
      completed,
      failed,
      cancelled: count('cancelled'),
      running: count('running'),
      pending: count('pending'),
      queued: count('queued'),
      unknown: count('unknown'),
      submitting: count('submitting'),
      cancelling: count('cancelling'),
      offset,
      jobs: jobs.slice(offset, offset + limit).map((j) => this.summary(j)),
    }
  }

  private async cancel(jobs: Job[], batch: Batch | undefined, pendingOnly: boolean) {
    if (jobs.every(terminal)) return
    if (batch) {
      batch.stopped = true
      await this.store.saveBatch(batch)
    }
    for (const job of jobs) {
      if (terminal(job)) continue
      if (job.status === 'pending') {
        await this.finish(job, 'cancelled', '用户取消，尚未派发').catch(warn)
      } else if (!pendingOnly) {
        if (job.execution === 'local') {
          const local = this.local.get(job.run_id)
          if (!local) {
            job.status = 'interrupted'
            job.reason = '本机进程不属于当前 Host，未发送终止信号'
            await this.store.save(job)
            continue
          }
          job.status = 'cancelling'
          local.controller.abort()
          await this.store.save(job)
        } else if (!job.cancel_requested) {
          try {
            const status = await cancelCluster(ref(job), this.closing.signal)
            if (status.status === 'cancelling') job.cancel_requested = true
            await this.update(job, status)
          } catch (e) {
            job.reason = '未确认取消，' + reason(e)
            await this.store.save(job)
          }
        }
      }
    }
  }

  private async list(input: JobInput, signal: AbortSignal, sessionZone?: string | null) {
    const { engine, active_only, status_filter, workspace, view } = input
    const today = input.period && todayWindow(input.time_zone, sessionZone)
    const filter = { ...input, ...today?.range, reported: new Set<string>() }
    const page = new HistoryPage(input)
    let skipped = 0
    if (engine !== 'maestro') {
      await this.serial(() => this.reconcile(false))
      const jobs = active_only ? this.store.jobs.values() : this.store.history(filter, signal)
      for await (const job of jobs) {
        signal.throwIfAborted()
        if (!job) {
          skipped++
          continue
        }
        if (
          (active_only && terminal(job)) ||
          (status_filter && job.status !== status_filter) ||
          (workspace && job.workspace !== workspace) ||
          !inRunRange(job.run_id, filter)
        )
          continue
        if (view === 'summary' && job.batch_id) page.addBatchMember(job, job.batch_id)
        else page.addRun(this.summary(job))
      }
    }
    let unavailable: string | undefined
    if (engine !== 'spectre' && this.maestro) {
      try {
        for await (const row of await this.maestro.list(filter, signal)) {
          if (!row) skipped++
          else if (inRunRange(row.run_id, filter)) page.addRun(row)
        }
      } catch (error) {
        if (engine === 'maestro') throw error
        unavailable = reason(error)
      }
    }
    signal.throwIfAborted()
    return {
      ...page.result(),
      ...today?.info,
      ...(skipped ? { skipped, partial: true } : {}),
      ...(unavailable !== undefined ? { partial: true, unavailable_engine: 'maestro', reason: unavailable } : {}),
    }
  }

  async manage(request: unknown, signal: AbortSignal, sessionZone?: string | null) {
    const input = jobInput.parse(request)
    const { action, run_id, batch_id, offset, limit, wait_timeout_sec, pending_only } = input
    signal.throwIfAborted()
    await this.start()
    const active = AbortSignal.any([signal, this.closing.signal])
    if (action === 'list') return this.list(input, active, sessionZone)
    const { batch, jobs } = await this.serial(async () => {
      active.throwIfAborted()
      const single = run_id && (await this.store.readJob(run_id))
      const group = batch_id ? await this.store.readBatch(batch_id, active) : undefined
      const found = group ?? { batch: undefined, jobs: single ? [single] : [] }
      for (const job of found.jobs) {
        if (terminal(job) || this.store.jobs.has(job.run_id)) continue
        // An archive lookup may rediscover an orphan after startup. Only an
        // already dispatched cluster job can be reconciled without a replay.
        if (job.execution !== 'cluster' || !inflight(job)) {
          job.status = 'interrupted'
          job.reason = '缺少活动记录，无法确认本机进程或提交意图，禁止自动重跑'
        }
        await this.store.save(job)
      }
      return found
    })
    if (!jobs.length && run_id && this.maestro) {
      const result = await this.maestro.manage(input, active)
      if (result !== undefined) return result
    }
    if (!jobs.length) throw Error('找不到当前用户和登录机管理的任务')
    if (action === 'cancel')
      await this.serial(async () => {
        active.throwIfAborted()
        await this.cancel(jobs, batch || undefined, !!pending_only)
      })
    else if (action === 'wait') {
      if (await this.wait(jobs, wait_timeout_sec, active)) {
        return { ...(batch ? this.batchView(batch, jobs, offset, limit) : this.summary(jobs[0])), wait_timed_out: true }
      }
    } else if (jobs.some((j) => j.execution === 'cluster' && inflight(j))) {
      await this.serial(() => this.reconcile(false))
    }
    if (batch) return this.batchView(batch, jobs, offset, limit)
    if (action === 'logs') {
      const p = paths(jobs[0])
      const tail = async (file: string) =>
        readBounded(file, 16384, p.heavy_dir, true).catch((e) => {
          if (e.code !== 'ENOENT') throw e
          return ''
        })
      return {
        ...this.summary(jobs[0]),
        log_path: p.log_path,
        log: await tail(p.log_path),
        scheduler_log: await tail(join(p.heavy_dir, 'qsub.log')),
      }
    }
    return this.jobView(jobs[0], action === 'result' || action === 'wait')
  }
}
