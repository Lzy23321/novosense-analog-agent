import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { definedFields } from './tool-output.ts'
import type { SimulationEnvironment } from './sim-environment.ts'

export function createEnvironmentTool(
  service: SimulationEnvironment,
  instanceIds: (id: string) => string[],
): ToolDefinition {
  return defineTool({
    name: 'sim_environment',
    description:
      '只读查询集群、个人配额及余量。resources 分别列出站点配置和各分区已验证的独立 Spectre 版本，候选取交集。预检 Spectre 或 Maestro 的分区、版本与策略。不会启动实例、提交仿真或修改策略。仅在用户指定现有实例时读取会话。',
    timeoutMs: 60_000,
    isConcurrencySafe: () => false,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'resources', 'refresh', 'preflight'],
        description: '列出快照 list、查余量 resources、刷新本人数据 refresh、实时预检 preflight。',
      },
      queue: { type: 'string', description: '分区原名，默认 auto，显式目标不会被替换。' },
      account: { type: 'string', description: '本人调度账号，默认采用个人偏好或 Linux 账号。' },
      engine: { type: 'string', enum: ['spectre', 'maestro'], description: '预检入口，默认独立 Spectre。' },
      spectre: { type: 'string', description: '预检目标版本，须精确匹配有效证据。仅独立 Spectre 且站点只配置一个版本时可省略。' },
      threads: { type: 'integer', description: '单作业核数，默认 1。' },
      jobs: { type: 'integer', description: 'Maestro 并行作业数，默认 1。' },
      instance_id: { type: 'string', description: '仅 engine=maestro 预检时使用（独立 Spectre 省略）：已有 Virtuoso 实例编号，用于读取其 IC/ISR 版本以核对集群兼容性。' },
      session: { type: 'string', description: '仅 engine=maestro 预检时使用（独立 Spectre 省略）：该 Virtuoso 内已打开的 Maestro 编辑会话名（如 fnxSession0），用于读取其分发模式（LSCS/ICRP）以核对集群策略与能力匹配。' },
      ic: { type: 'string', description: '要求的 IC 版本标签，缺少实例时仅供预估。' },
      isr: { type: 'string', description: '要求的 ISR 补丁标识，缺少实例时仅供预估。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          cluster_id: { type: 'string', required: true },
          account: { type: 'string', required: true },
          host: { type: 'string', required: true },
          revision: { type: 'integer', required: true },
          topology_at: { type: 'string', required: true },
          stale: { type: 'boolean', required: true },
          observed_at: { type: 'string' },
          quota_source: { type: 'string', required: true },
          quota_at: { type: 'string' },
          configured_spectre_versions: { type: 'array', required: true, items: { type: 'string' } },
          default_spectre: { type: 'string' },
          spectre: { type: 'string' },
          selected_queue: { type: 'string' },
          ic: { type: 'string' },
          isr: { type: 'string' },
          control_mode: { type: 'string' },
          storage_scope: { type: 'string' },
          status: { type: 'string', required: true },
          partitions: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                verified_spectre_versions: { type: 'array', items: { type: 'string' } },
                node_count: { type: 'integer', required: true },
                total_cpu: { type: 'integer', required: true },
                max_cpu_per_node: { type: 'integer', required: true },
                idle_cpu: { type: 'integer' },
                max_idle_per_node: { type: 'integer' },
                allowed: { type: 'boolean' },
                cpu_limit: { type: 'integer' },
                cpu_limit_unlimited: { type: 'boolean' },
                cpu_used: { type: 'integer' },
                cpu_remaining: { type: 'integer' },
                state: { type: 'string', required: true },
                reasons: { type: 'array', required: true, items: { type: 'string' } },
                queueing_possible: { type: 'boolean' },
              },
            },
          },
        },
      },
      render(_args, result) {
        return [
          {
            type: 'text',
            text: JSON.stringify({
              ...result,
              partition_count: result.partitions.length,
              partitions: result.partitions.slice(0, 24),
            }),
          },
        ]
      },
    },
    async execute(args, exec) {
      const result = await service.query(args, new Set(instanceIds(exec.agent?.session?.id ?? 'default')), exec.signal)
      return definedFields({ ...result, partitions: result.partitions.map(definedFields) })
    },
  })
}
