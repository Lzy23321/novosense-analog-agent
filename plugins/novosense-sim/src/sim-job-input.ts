import { realpath } from 'node:fs/promises'
import { resolve, relative, isAbsolute } from 'node:path'
import { z } from 'zod'
import { identifier } from './cluster-storage.ts'
import { readBounded } from './sim-job-store.ts'

const positive = z.number().int().positive().max(65536)
const seconds = z.number().nonnegative().max(2147483)
const common = {
  execution: z.enum(['local', 'cluster']).default('local'),
  mode: z.enum(['scratch', 'experiment']).default('scratch'),
  experiment_name: z.string().max(256).optional(),
  solver_mode: z.enum(['spectre', 'aps', 'ax', 'cx', 'mx']).optional(),
  eda_profile: identifier.optional(),
  output_format: z.string().max(64).optional(),
  timeout_sec: seconds.optional(),
  stall_timeout_sec: seconds.optional(),
  queue: identifier.optional(),
  account: identifier.optional(),
  spectre: identifier.optional(),
  threads: positive.optional(),
  wait: z.boolean().optional(),
  wait_timeout_sec: seconds.optional(),
}
const deck = {
  netlist_path: z.string().trim().min(1).max(4096).optional(),
  netlist_content: z
    .string()
    .min(1)
    .max(8 << 20)
    .optional(),
  retry_of: z.string().min(1).max(128).optional(),
  expected_points: z
    .array(
      z.strictObject({
        point_id: z.string().min(1).max(256),
        params: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
        seed: z.number().int().optional(),
        spec_criteria: z.string().optional(),
      }),
    )
    .max(4096)
    .optional(),
}
const entry = z.strictObject(deck)
const oneSource = (input: z.infer<typeof entry>) => !!input.netlist_path !== !!input.netlist_content
const sources = z.strictObject({ jobs: z.array(entry.refine(oneSource, '每项需要一个网表来源')).min(1).max(1000) })
export const singleInput = z
  .strictObject({ ...common, ...deck, extra_args: z.array(z.string()).optional() })
  .refine(oneSource, 'Provide exactly one of netlist_path or netlist_content')
export const batchInput = z.strictObject({
  ...common,
  manifest_path: z.string().min(1),
  max_parallel: positive.default(8),
  core_budget: positive.optional(),
})
const day = z
  .string()
  .regex(/^\d{8}$/)
  .refine(
    (v) => z.iso.date().safeParse(v.slice(0, 4) + '-' + v.slice(4, 6) + '-' + v.slice(6)).success,
    '需要有效的 UTC 日期 YYYYMMDD',
  )
export const jobInput = z
  .strictObject({
    action: z.enum(['list', 'status', 'logs', 'result', 'wait', 'cancel']),
    run_id: identifier.optional(),
    batch_id: identifier.optional(),
    wait_timeout_sec: seconds.optional(),
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().positive().max(100).default(20),
    pending_only: z.boolean().optional(),
    period: z.literal('today').optional(),
    time_zone: z.string().min(1).max(128).optional(),
    view: z.literal('summary').optional(),
    from_date: day.optional(),
    to_date: day.optional(),
    engine: z.enum(['spectre', 'maestro']).optional(),
    active_only: z.boolean().optional(),
    status_filter: identifier.optional(),
    workspace: z
      .string()
      .max(4096)
      .refine((v) => isAbsolute(v) && !v.includes('\0'), '工作区须为绝对路径')
      .optional(),
  })
  .refine(
    (v) => (v.action === 'list' ? !v.run_id && !v.batch_id : !!v.run_id !== !!v.batch_id),
    'list 无需编号，其他操作需指定一个 run_id 或 batch_id',
  )
  .refine(
    (v) => (!v.pending_only || (v.action === 'cancel' && v.batch_id)) && (v.action !== 'logs' || v.run_id),
    'logs 需要 run_id，pending_only 仅限取消批次',
  )
  .refine(
    (v) =>
      v.action === 'list' ||
      [v.period, v.time_zone, v.view, v.from_date, v.to_date, v.engine, v.active_only, v.status_filter, v.workspace].every(
        (item) => item === undefined,
      ),
    '时间、视图、引擎、活跃状态、任务状态和工作区筛选仅支持 list',
  )
  .refine((v) => !v.period || (!v.from_date && !v.to_date), 'period 与 UTC 日期范围不能同时使用')
  .refine((v) => !v.time_zone || v.period === 'today', 'time_zone 仅用于 period=today')
  .refine((v) => !v.from_date || !v.to_date || v.from_date <= v.to_date, 'from_date 不能晚于 to_date')
export type Request = z.infer<typeof singleInput> | z.infer<typeof batchInput>

export async function batchSource(path: string, roots: readonly string[]) {
  const source = await realpath(path)
  if (!roots.some((dir) => {
    const name = relative(dir, source)
    return name && !isAbsolute(name) && name !== '..' && !name.startsWith('../')
  })) throw Error('批次网表越出授权目录')
  return source
}

export async function readBatch(path: string, workspace: string, scratch: string, execution: 'local' | 'cluster') {
  const roots = [workspace, scratch]
  const file = resolve(workspace, path)
  const root = roots.find((dir) => file.startsWith(dir + '/'))
  if (!root) throw Error('清单须位于当前工作区或个人热盘')
  const manifest = sources.parse(JSON.parse(await readBounded(file, 4 << 20, root)))
  for (const job of manifest.jobs) {
    if (!job.netlist_path) continue
    // For clusters, resolve and authorize each source inside staging so that
    // a missing file is reported alongside the other affected manifest rows.
    const path = resolve(workspace, job.netlist_path)
    job.netlist_path = execution === 'local' ? await batchSource(path, roots) : path
  }
  return manifest.jobs
}
