import { rename, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hostname, userInfo } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { digest } from './cluster-storage.ts'
import { generateRunId } from './paths.ts'
import { inspectMaestro } from './maestro-inspect.ts'
import { conforms, planRun, runInput, snapshotSchema, verifyPaths, type RunInput } from './maestro-plan.ts'
import { bindingSchema, brief, finished, MaestroStore, type Filter, type MaestroJob } from './maestro-store.ts'
import { InstanceGone, callWorker, registered, type Operation } from './maestro-worker.ts'
import type { SimulationEnvironment } from './sim-environment.ts'
import type { VirtuosoPool } from './virtuoso-pool.ts'
import type { jobInput } from './sim-job-input.ts'

const receipt = z.object({
  state: z.enum(['running', 'unknown', 'completed', 'failed', 'cancelling']),
  history: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine((s) => s !== 'nil' && s !== 't')
    .nullish(),
  reason: z.string().max(512).optional(),
  log: z.string().max(16384).optional(),
})
const counts = z.object({ completed: z.number().int().nonnegative(), total: z.number().int().nonnegative() })
const outcome = z
  .object({
    execution_outcome: z.enum(['succeeded', 'failed', 'unknown', 'cancelled']),
    verification_state: z.enum(['unverified', 'verified_pass', 'verified_fail', 'measure_invalid']),
  })
  .passthrough()
const reason = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 512)
const warn = (e: unknown) => console.warn('[novosense-sim] Maestro', reason(e))
const defaults = { inspect: inspectMaestro, worker: callWorker, registered, plan: planRun }
type Context = { workspaceDir: string; sessionId: string; signal: AbortSignal }
type Request = z.infer<typeof jobInput> & Filter

export class MaestroJobs {
  private readonly store: MaestroStore
  private readonly closing = new AbortController()
  private initialized?: Promise<void>
  private readonly reclaimBackoff = new Map<string, { until: number; ms: number }>()
  private timer?: NodeJS.Timeout
  private tail = Promise.resolve()
  constructor(
    scratch: string,
    private readonly pool: Pick<VirtuosoPool, 'getSessionInstanceIds' | 'pinMaestro' | 'unpinMaestro'> &
      Partial<Pick<VirtuosoPool, 'reclaimMaestro'>>,
    private readonly env: SimulationEnvironment,
    private readonly startWriter: () => Promise<void>,
    private readonly api = defaults,
  ) {
    this.store = new MaestroStore(scratch)
  }
  private serial<T>(fn: () => Promise<T>) {
    const result = this.tail.then(() => {
      this.closing.signal.throwIfAborted()
      return fn()
    })
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
  start() {
    this.closing.signal.throwIfAborted()
    return (this.initialized ??= this.serial(async () => {
      await this.startWriter()
      await this.store.start()
      this.schedule()
    }).catch((e) => {
      this.initialized = undefined
      throw e
    }))
  }
  private schedule() {
    if (this.timer || this.closing.signal.aborted || !this.store.active.size) return
    // Read only Bridge markers. Lost receipts are checked explicitly on reattachment.
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.serial(async () => {
        for (const j of this.store.active.values()) {
          if (this.closing.signal.aborted) break
          if (j.reclaim_pending && (this.reclaimBackoff.get(j.run_id)?.until ?? 0) > Date.now()) continue
          await this.refresh(j, 'status', this.closing.signal).catch(warn)
        }
      })
        .catch(warn)
        .finally(() => this.schedule())
    }, 15000)
    this.timer.unref()
  }
  async dispose() {
    this.closing.abort()
    clearTimeout(this.timer)
    await this.tail
  }

  async run(raw: unknown, ctx: Context) {
    const args = runInput.parse(raw)
    const signal = AbortSignal.any([ctx.signal, this.closing.signal])
    await this.start()
    const response = await this.serial(() => this.launch(args, { ...ctx, signal }))
    if (!args.wait || !('run_id' in response) || !response.run_id) return response
    return this.wait(response.run_id, args.wait_timeout_sec, signal)
  }
  private async launch(input: RunInput, ctx: Context) {
    const { signal, sessionId, workspaceDir } = ctx
    signal.throwIfAborted()
    const { instance_id, session } = input
    if (this.store.damaged) throw Error('Maestro 活跃索引异常，请核对后重新加载')
    const instance = this.api.registered(instance_id)
    const run_id = generateRunId()
    const managed = instance.kind === 'managed_xvfb'
    let root: string | undefined,
      saved = false
    if (managed) this.pool.pinMaestro(sessionId, instance_id, run_id)
    try {
      const v = await this.api.inspect({
        instanceId: instance_id,
        session,
        allowedManagedIds: new Set(this.pool.getSessionInstanceIds(sessionId)),
        signal,
      })
      if (!v.editing || !v.mode || !v.ic || v.session !== session) throw Error('请绑定可编辑且版本明确的 Maestro 会话')
      const binding = bindingSchema.parse({ ...instance, ...v, session })
      root = await this.store.work(run_id, true)
      const ids = { run_id, bridge_run_id: run_id.toLowerCase() }
      const before = snapshotSchema.parse(await this.api.worker('snapshot', root, binding, ids, signal))
      if (before.mode !== v.mode) throw Error('Maestro 控制模式发生变化')
      const plan = await this.api.plan(input, before, { ...v, mode: v.mode }, this.env, signal)
      const { target } = plan
      const changed = !conforms(before, target)
      if (input.execution === 'current' && changed) throw Error('current 无法完整复用当前策略，未修改设置')
      if (changed && !v.functions.includes('maeSetJobPolicy')) throw Error('实例不支持调整策略')
      for (const other of this.store.active.values()) {
        if (
          other.instance_id === instance_id &&
          other.session === session &&
          (other.changed || changed || !other.history || other.status === 'unknown')
        )
          throw Error('同一会话仍有临时策略或待核实作业，请先检查 ' + other.run_id)
      }
      const confirmation = digest(JSON.stringify([binding, before, target, workspaceDir]))
      if (!managed && changed && input.confirm_changes !== confirmation) {
        return {
          status: 'confirmation_required',
          submitted: false,
          confirm_changes: confirmation,
          design: before.design,
          message: '修改用户 GUI 可能留下未保存标记。请展示差异并获用户同意后回传确认值。不会保存设计。',
          policies: before.policies.slice(0, 16),
          policy_count: before.policies.length,
          threads: before.threads,
          target,
        }
      }
      const j: MaestroJob = {
        ...binding,
        ...ids,
        engine: 'maestro',
        schema_version: 1,
        managed_by: 'novalab',
        uid: userInfo().uid,
        host: hostname(),
        scratch: this.store.scratch,
        workspace: workspaceDir,
        created_at: new Date().toISOString(),
        execution: target.execution,
        target,
        design: before.design,
        tests: before.tests,
        corners: before.corners,
        results_dir: before.results_dir,
        resolved_results_dir: target.execution === 'cluster' && v.mode === 'LSCS' ? plan.paths[0] : undefined,
        expected_points: input.expected_points,
        expected_seed: input.expected_seed,
        changed,
        restore_pending: changed,
        status: 'preparing',
        ...('cluster_id' in plan
          ? {
              cluster_id: plan.cluster_id,
              spectre: plan.spectre,
              isr: plan.isr,
              queueing_possible: plan.queueing_possible,
            }
          : {}),
      }
      signal.throwIfAborted()
      await this.store.save(j)
      saved = true
      try {
        const actual = changed
          ? snapshotSchema.parse(await this.api.worker('apply', root, binding, { ...j, before }, signal))
          : before
        j.policy_applied = changed
        if (
          !conforms(actual, target) ||
          actual.mode !== j.mode ||
          !isDeepStrictEqual(actual.design, j.design) ||
          !isDeepStrictEqual(actual.tests, j.tests) ||
          !isDeepStrictEqual(actual.corners, j.corners) ||
          !isDeepStrictEqual(plan.paths, await verifyPaths(actual, 'roots' in plan ? plan.roots : undefined))
        )
          throw Error('策略回读、设计或仿真路径与预检不符')
        if (
          target.execution === 'cluster' &&
          actual.tests.some((t) => !actual.threads[t] || actual.threads[t]! > target.cpu_per_job)
        )
          throw Error('无法确认求解器线程未超过每作业申请核数')
        if ('observed_at' in plan && (!plan.observed_at || Date.now() - Date.parse(plan.observed_at) > 15000)) {
          const latest = await this.api.plan(
            {
              ...input,
              execution: 'cluster',
              queue: target.queue,
              policy: target.policy,
              max_jobs: target.max_jobs,
              cpu_per_job: target.cpu_per_job,
              threads: target.threads,
              spectre: j.spectre,
            },
            actual,
            { ...v, mode: v.mode },
            this.env,
            signal,
          )
          if (
            !('cluster_id' in latest) ||
            !isDeepStrictEqual(latest.target, target) ||
            !isDeepStrictEqual(latest.paths, plan.paths) ||
            latest.cluster_id !== j.cluster_id ||
            latest.isr !== j.isr
          )
            throw Error('集群目标发生变化')
        }
        await writeFile(join(root, 'ready'), run_id, { flag: 'wx', mode: 0o600 })
        j.status = 'submitting'
        await this.store.save(j)
        signal.throwIfAborted()
        const reply = receipt.parse(await this.api.worker('submit', root, binding, { ...j, before: actual }, signal))
        this.accept(j, reply)
      } catch (e) {
        j.status = j.status === 'submitting' && !(await this.withdraw(root)) ? 'unknown' : 'failed'
        j.reason = reason(e)
      }
      await this.commit(j)
      return this.view(j)
    } finally {
      if (!saved) {
        if (root) await rmdir(root).catch(warn)
        if (managed) await this.pool.unpinMaestro(run_id)
      }
      this.schedule()
    }
  }
  // A successful rename prevents even a delayed worker from entering jobs.submit.
  private async withdraw(root: string) {
    try {
      await rename(join(root, 'ready'), join(root, 'withdrawn'))
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') warn(e)
      return false
    }
  }
  private view(j: MaestroJob, detail = false) {
    return {
      ...brief(j),
      bridge_run_id: j.bridge_run_id,
      target: j.target,
      ic: j.ic,
      isr: j.isr,
      spectre: j.spectre,
      results_dir: j.results_dir,
      restore_pending: j.restore_pending,
      ...(detail ? { result: j.result } : {}),
    }
  }
  private accept(j: MaestroJob, r: z.infer<typeof receipt>) {
    if (j.history && r.history !== j.history) throw Error('回执与原 History 不一致')
    if (r.history) j.history = r.history
    if (j.history && r.state === 'failed') throw Error('已绑定 History 但收到未提交回执')
    j.status =
      !j.history && r.state !== 'failed'
        ? 'unknown'
        : j.status === 'cancelling' && r.state === 'running'
          ? 'cancelling'
          : r.state
    j.reason = r.reason ?? (j.status === 'unknown' ? '回执或执行状态待核实，禁止重投' : undefined)
  }
  private async call(j: MaestroJob, op: Operation, signal: AbortSignal) {
    return this.api.worker(
      op,
      await this.store.work(j.run_id),
      bindingSchema.parse(j),
      { ...j, result: undefined },
      signal,
    )
  }
  private async commit(j: MaestroJob, action = 'submit', signal = this.closing.signal) {
    // Once the callback is confirmed, restore before the potentially slow Detail
    // export. The read-only export is bound to the original History, not the setup.
    const retryResult = action === 'result' || j.restore_pending
    if (finished(j)) {
      j.ended_at ??= new Date().toISOString()
      if (j.restore_pending) {
        j.restore_attempts = (j.restore_attempts ?? 0) + 1
        try {
          const result = z
            .object({ restored: z.boolean(), reason: z.string().optional(), retryable: z.boolean().optional() })
            .parse(await this.call(j, 'restore', this.closing.signal))
          j.restoration = result.restored ? 'restored' : (result.reason ?? '设置已变化，保留用户修改')
          j.restore_pending = !result.restored && result.retryable === true
        } catch (e) {
          j.restoration = reason(e)
          if (e instanceof InstanceGone) j.restore_pending = false
        }
        if (j.restore_pending && j.restore_attempts >= 3) {
          j.restore_pending = false
          j.restoration = '恢复设置未成功，请手工核对。' + j.restoration
        }
      }
    }
    if (
      j.status === 'completed' &&
      j.history &&
      (!j.result || (retryResult && (j.result.execution_outcome === 'unknown' || j.result.source === 'history_psf')))
    ) {
      try {
        const data = await this.call(j, 'result', signal).catch(async (e) => {
          signal.throwIfAborted()
          const local = await this.call(j, 'offline', signal)
          if (!local) throw e
          return local
        })
        j.result = outcome.parse(data)
        if (j.result.execution_outcome === 'cancelled') j.status = 'cancelled'
      } catch (e) {
        j.result = { execution_outcome: 'unknown', verification_state: 'unverified', reason: reason(e) }
      }
    }
    const release = this.store.active.has(j.run_id) && finished(j) && !j.restore_pending && j.kind === 'managed_xvfb'
    if (release) {
      // The final run owns recovery until the live pool or a verified detached
      // process has acknowledged cleanup. Persist before dropping the pin.
      const others = [...this.store.active.values()].some(
        (x) => x.run_id !== j.run_id && x.instance_id === j.instance_id && (!finished(x) || x.restore_pending),
      )
      j.reclaim_pending = !others && !!this.pool.reclaimMaestro
    }
    await this.store.save(j)
    if (!release) return
    await this.pool.unpinMaestro(j.run_id)
    if (!j.reclaim_pending) return
    const done =
      !this.store.damaged && (await this.pool.reclaimMaestro?.(j.instance_id, j.boot_id, j.run_id).catch(warn))
    if (done) {
      this.reclaimBackoff.delete(j.run_id)
      await this.store.save({ ...j, reclaim_pending: false })
      j.reclaim_pending = false
    } else {
      const ms = Math.min(300_000, (this.reclaimBackoff.get(j.run_id)?.ms ?? 7500) * 2)
      this.reclaimBackoff.set(j.run_id, { until: Date.now() + ms, ms })
    }
  }
  private async refresh(j: MaestroJob, action: string, signal: AbortSignal) {
    if (
      j.status === 'preparing' ||
      (j.status === 'submitting' && (await this.withdraw(await this.store.work(j.run_id))))
    ) {
      j.status = 'failed'
      j.reason = '准备过程中断，未发送启动请求'
    }
    if (!finished(j)) {
      const previous = JSON.stringify(j)
      try {
        this.accept(j, receipt.parse(await this.call(j, 'status', signal)))
        if (!j.history && !finished(j) && action !== 'status')
          this.accept(j, receipt.parse(await this.call(j, 'reconcile', signal)))
        if (action === 'cancel' && !finished(j) && j.status !== 'cancelling') {
          if (!j.history || j.status !== 'running') throw Error('未核实唯一运行中的 History，未发送停止请求')
          this.accept(j, receipt.parse(await this.call(j, 'cancel', signal)))
        }
      } catch (e) {
        signal.throwIfAborted()
        j.status = 'unknown'
        j.reason = reason(e)
      }
      if (!finished(j) && previous === JSON.stringify(j)) return
    }
    await this.commit(j, action, signal)
  }
  private async find(id: string) {
    return this.store.active.get(id) ?? this.store.read(id)
  }
  async list(input: Filter, signal: AbortSignal) {
    await this.start()
    return this.store.list(input, signal)
  }
  async manage(input: Request, signal: AbortSignal) {
    await this.start()
    signal = AbortSignal.any([signal, this.closing.signal])
    const { run_id, action } = input
    if (!run_id) return
    if (action === 'wait') return this.wait(run_id, input.wait_timeout_sec ?? 300, signal)
    return this.serial(async () => {
      const j = await this.find(run_id)
      if (!j) return
      if (action === 'logs') return { ...this.view(j), log: receipt.parse(await this.call(j, 'logs', signal)).log }
      if (!finished(j) || j.restore_pending || j.reclaim_pending || action === 'result')
        await this.refresh(j, action === 'status' ? 'query' : action, signal)
      if (action === 'status' && j.history && j.status === 'running') {
        try {
          const progress = counts.parse(await this.call(j, 'progress', signal))
          return { ...this.view(j), progress }
        } catch {
          signal.throwIfAborted()
          return { ...this.view(j), progress_unavailable: true }
        }
      }
      return this.view(j, action === 'result')
    })
  }
  private async wait(id: string, seconds: number, signal: AbortSignal) {
    const until = Date.now() + seconds * 1000
    const first = await this.find(id)
    if (!first || finished(first)) return first && this.view(first, true)
    let latest = this.view(first)
    const stop = new AbortController()
    const deadline = sleep(Math.max(0, until - Date.now()), undefined, {
      signal: AbortSignal.any([signal, stop.signal]),
    }).then(() => ({ ...latest, wait_timed_out: true }))
    const poll = async () => {
      while (Date.now() < until) {
        signal.throwIfAborted()
        const job = await this.serial(async () => {
          const j = await this.find(id)
          if (j && !finished(j) && !signal.aborted && Date.now() < until)
            await this.refresh(j, 'wait', this.closing.signal)
          return j
        })
        if (!job || finished(job)) return job && this.view(job, true)
        latest = this.view(job)
        await sleep(Math.max(0, Math.min(3000, until - Date.now())), undefined, { signal })
      }
      return { ...latest, wait_timed_out: true }
    }
    try {
      return await Promise.race([poll(), deadline])
    } finally {
      stop.abort()
    }
  }
}
