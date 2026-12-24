import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { MaestroJobs } from './maestro-jobs.ts'

export function createMaestroTool(
  service: MaestroJobs,
  workspace: (id: string, session?: { id: string }) => string,
): ToolDefinition {
  return defineTool({
    name: 'maestro_run',
    description:
      '在已绑定的 Maestro 编辑会话运行全部已启用测试和仿真点。用户未指定位置时自主选择。修改桌面 GUI 前展示差异并获用户确认。返回 run_id，用 sim_job 跟踪，状态不明禁止重复提交。',
    isConcurrencySafe: () => false,
    timeoutMs: 600000,
    parameters: {
      instance_id: {
        type: 'string',
        required: true,
        description: '明确的本机 Virtuoso 实例编号，托管实例须持有当前会话租约。',
      },
      session: { type: 'string', required: true, description: '已有 Maestro 编辑会话名称。' },
      execution: {
        type: 'string',
        enum: ['auto', 'current', 'local', 'cluster'],
        description: '默认 auto 自主判断。current 保持当前，local 本机，cluster 集群。',
      },
      workload: {
        type: 'string',
        enum: ['interactive', 'compute'],
        description: '可选，仅 execution=auto 且未传显式集群参数（queue/policy/spectre）时生效：短小调试传 interactive 选本机，重计算传 compute 选集群；显式集群参数优先于 workload；省略时按 Test/Corner/点数自动判断。',
      },
      queue: { type: 'string', description: '集群分区原名，默认动态选择。' },
      policy: { type: 'string', description: '已验证的集群策略名，默认按可用资源选择。' },
      spectre: { type: 'string', description: '计算节点 Spectre 版本，匹配唯一时可省略。' },
      max_jobs: { type: 'integer', description: '本次策略的最大并行作业数。' },
      cpu_per_job: { type: 'integer', description: '单作业申请核数。' },
      threads: { type: 'integer', description: '每个 Test 的 Spectre 求解线程数，不能超过申请核数。' },
      expected_points: { type: 'integer', description: '每个 Test 的预期设计点数，用于验收和 auto 选址，不设置扫描。' },
      expected_seed: { type: 'integer', description: '需核对的 Monte Carlo 种子，参与 auto 选址，不改变当前设置。' },
      confirm_changes: {
        type: 'string',
        description: '用户同意本次 GUI 变更后原样回传上次预览的摘要，配置变化需重新确认。',
      },
      wait: { type: 'boolean', description: '是否等待完成，默认后台运行。' },
      wait_timeout_sec: { type: 'number', description: '等待秒数，默认 300，到期保留原任务。' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      const sessionId = session?.id ?? 'default'
      return JSON.parse(
        JSON.stringify(
          await service.run(args, { sessionId, signal: exec.signal, workspaceDir: workspace(sessionId, session) }),
        ),
      )
    },
  })
}
