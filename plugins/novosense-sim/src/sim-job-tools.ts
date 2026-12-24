import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { describeEdaProfile } from './eda-profile.ts'
import { jobCalendar } from './sim-job-list.ts'
import type { SimulationJobs } from './sim-jobs.ts'

const jsonResult = (result: unknown) => JSON.parse(JSON.stringify(result))

const output = {
  schema: { type: 'object', additionalProperties: true, properties: {} } as const,
  render(_args: unknown, value: unknown) {
    return [{ type: 'text' as const, text: JSON.stringify(value) }]
  },
}

export function createBatchTool(service: SimulationJobs, workspace: (id: string, session?: { id: string }) => string) {
  return defineTool({
    name: 'spectre_batch',
    description:
      '按清单派发一批独立 Spectre 仿真。每项有独立运行编号。默认本机后台运行，大批量在站点已配集群时可选 cluster。回执不明时请查询原批次，禁止直接重投。',
    isConcurrencySafe: () => false,
    parameters: {
      manifest_path: {
        type: 'string',
        required: true,
        description:
          '工作区或本人热盘内 JSON 清单文件路径，格式为 {"jobs":[{"netlist_path":"..."}]}（每项二选一填 netlist_path 或 netlist_content，可选 expected_points、retry_of），上限 1000 项、4 MiB。',
      },
      mode: { type: 'string', enum: ['scratch', 'experiment'], description: '默认 scratch，正式实验用 experiment。' },
      execution: { type: 'string', enum: ['local', 'cluster'], description: '执行位置：默认 local（本机），大批量在站点已配集群时可选 cluster。' },
      max_parallel: { type: 'integer', description: '在途作业数上限，默认 8，排队和待核实作业占位。' },
      core_budget: { type: 'integer', description: '整批使用的核数上限，默认每项线程数乘以并发数。' },
      threads: { type: 'integer', description: '每项核数，默认 1。' },
      queue: { type: 'string', description: '精确分区名，默认 auto。' },
      account: { type: 'string', description: '集群调度账号，仅支持本人的 Linux 账号。' },
      spectre: { type: 'string', description: '仅集群可用：目标 Spectre 版本标签（见 sim_environment resources）。站点只配了 1 个版本时可省略，多个版本时必填。' },
      wait: { type: 'boolean', description: '是否等整批结束，默认 false。' },
      wait_timeout_sec: { type: 'number', description: '等待秒数上限，默认 300，超时仅返回进度。' },
      timeout_sec: { type: 'number', description: '单项运行秒数上限，0 遵循站点限制。' },
      stall_timeout_sec: { type: 'number', description: '本机无输出停滞秒数，0 关闭。' },
      experiment_name: { type: 'string', description: '实验名称。' },
      solver_mode: { type: 'string', enum: ['spectre', 'aps', 'ax', 'cx', 'mx'], description: '求解器模式。' },
      output_format: { type: 'string', description: '波形格式，默认 psfascii。' },
      eda_profile: { type: 'string', description: '仅本机可用，集群请省略（集群改用 spectre 参数选版本）。' + describeEdaProfile() },
    },
    output,
    async execute(args, exec) {
      const session = exec.agent?.session
      const sessionId = session?.id ?? 'default'
      return jsonResult(
        await service.batch(args, { sessionId, workspaceDir: workspace(sessionId, session), signal: exec.signal }),
      )
    },
  })
}

// Null outside a turn. Within a turn, null means no report and '' requires an explicit zone.
const turnZone = z.object({ zone: z.string().nullable() }).nullable()
type TurnZone = z.infer<typeof turnZone>
export interface JobTimeZoneHandle {
  stateOf(session: { id: string }): TurnZone
}

export const jobTimeZoneProjection = {
  key: 'novosenseSimTimeZone',
  stateVersion: 2,
  stateSchema: turnZone,
  init: (): TurnZone => null,
  apply(state: TurnZone, event: { type: string; data?: { source?: { kind: string; clientTimeZone?: string } } }): TurnZone {
    if (event.type === 'turn/start') return { zone: null }
    if (event.type === 'turn/end') return null
    if (!state || event.type !== 'user/message' || state.zone === '') return state
    const source = event.data?.source
    if ((source?.kind !== 'user' && source?.kind !== 'retry') || !source.clientTimeZone) return state
    const zone = jobCalendar(source.clientTimeZone)?.resolvedOptions().timeZone ?? ''
    if (zone === state.zone) return state
    return { zone: state.zone === null ? zone : '' }
  },
}

export function createJobTool(service: SimulationJobs, zones?: JobTimeZoneHandle) {
  return defineTool({
    name: 'sim_job',
    description:
      '查询、等待、读取日志/结果或取消本人由 NovaLab 创建的本机/集群 Spectre 与 Maestro 仿真任务（按 run_id 操作单项，按 batch_id 查询/等待/取消整批）。取消前须明确目标与数量，仅按用户指示取消指定运行或整个批次；等待超时不会取消作业。',
    isConcurrencySafe: () => false,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'status', 'wait', 'logs', 'result', 'cancel'],
        description: '列出、查询、等待、读单项日志、读结果或精确取消。',
      },
      run_id: { type: 'string', description: '单个运行编号，和 batch_id 二选一。list 不填。' },
      batch_id: { type: 'string', description: '批次编号。查看批内某项日志时，先用 status(batch_id) 获取对应子项的 run_id，再调 logs(run_id)。' },
      wait_timeout_sec: { type: 'number', description: '等待超时秒数，默认 300。' },
      pending_only: { type: 'boolean', description: '取消批次时仅停止尚未派发的任务。' },
      period: {
        type: 'string',
        enum: ['today'],
        description: '仅 list，按运行编号筛选会话时区的今天，返回 UTC 起止时刻（含起不含止）。不可同时指定 from_date、to_date。',
      },
      time_zone: {
        type: 'string',
        description: '仅 period=today，指定 UTC 或 IANA 时区，如 Asia/Shanghai。默认用本轮浏览器时区，缺失时用登录机时区。',
      },
      view: {
        type: 'string',
        enum: ['summary'],
        description: '仅 list，默认逐项。summary 将匹配的 Spectre 运行按 batch_id 归组后分页，单项和 Maestro 各占一行。批次状态计数仅含匹配项，整批详情用 status。',
      },
      from_date: { type: 'string', description: '仅 list，按编号的 UTC 日期筛选，含起始日 YYYYMMDD。' },
      to_date: { type: 'string', description: '仅 list，含结束日 YYYYMMDD。' },
      engine: { type: 'string', enum: ['spectre', 'maestro'], description: '仅 list，筛选仿真引擎，默认两者。' },
      active_only: { type: 'boolean', description: '仅 list，设为 true 时只列出待派发、在途和待核实等活跃任务。' },
      status_filter: { type: 'string', description: '仅 list，精确匹配任务状态，如 pending、running 或 unknown。' },
      workspace: { type: 'string', description: '仅 list，精确匹配工作区绝对路径。' },
      offset: { type: 'integer', description: '分页偏移，默认 0。' },
      limit: { type: 'integer', description: '分页大小，默认 20，最大 100。' },
    },
    output,
    async execute(args, exec) {
      const session = exec.agent?.session
      const zone = args.period === 'today' && !args.time_zone && session ? zones?.stateOf(session)?.zone : undefined
      return jsonResult(await service.manage(args, exec.signal, zone))
    },
  })
}
