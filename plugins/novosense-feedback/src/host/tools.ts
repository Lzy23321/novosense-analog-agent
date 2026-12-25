import { defineTool, type ParameterSchemaSpec, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { AI_QUADRANTS, BUG_CATEGORIES } from '../shared/constants.ts'
import type { AiQuadrant, BugCategory } from '../shared/types.ts'
import type { FeedbackService } from './service.ts'

export interface ToolRegistry {
  register(tool: ToolDefinition): () => void
}

const COLLECT_PARAMS = {} as const satisfies ParameterSchemaSpec

const PREPARE_PARAMS = {
  title: {
    type: 'string',
    required: true,
    description: '一句话概括根因与异常现象。',
  },
  category: {
    type: 'string',
    enum: BUG_CATEGORIES,
    required: true,
    description: '问题分类：tool_error、eda_sim、ai_reasoning、skill_prompt、ui_ux、performance 或 other。',
  },
  quadrant: {
    type: 'string',
    enum: AI_QUADRANTS,
    required: true,
    description: '第一性原理归因四象限：base_bug、skill_prompt、env_config 或 external_eda。',
  },
  summary: {
    type: 'string',
    required: true,
    description: '用户现象与复现上下文摘要。',
  },
  conclusion: {
    type: 'string',
    required: true,
    description: '第一性原理根因分析结论。',
  },
  evidence: {
    type: 'array',
    items: { type: 'string' },
    description: '核实过的关键证据链条目列表。',
  },
  suggested_fix: {
    type: 'string',
    description: '建议的修复或规避方向。',
  },
} as const satisfies ParameterSchemaSpec

const TOOL_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      message: { type: 'string' },
      data: { type: 'json' },
    },
  },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
} as const

function sessionIdOf(toolCtx: unknown): string | undefined {
  if (!toolCtx || typeof toolCtx !== 'object') return undefined
  if ('agent' in toolCtx && toolCtx.agent && typeof toolCtx.agent === 'object' && 'session' in toolCtx.agent) {
    const session = toolCtx.agent.session
    if (session && typeof session === 'object' && 'id' in session && typeof session.id === 'string') {
      return session.id
    }
  }
  if ('session' in toolCtx && toolCtx.session && typeof toolCtx.session === 'object' && 'id' in toolCtx.session) {
    return typeof toolCtx.session.id === 'string' ? toolCtx.session.id : undefined
  }
  if ('sessionId' in toolCtx && typeof toolCtx.sessionId === 'string') {
    return toolCtx.sessionId
  }
  return undefined
}

function isOneOf<const T extends readonly string[]>(list: T, value: unknown): value is T[number] {
  return typeof value === 'string' && list.includes(value)
}

export function registerFeedbackTools(registry: ToolRegistry, service: FeedbackService): () => void {
  const collectTool = defineTool({
    name: 'feedback_collect_diagnostics',
    description: '只读采集当前 NovaLab/DSH 版本、操作系统、已加载插件清单及最近运行日志尾部，用于 BUG 根因排查。',
    parameters: COLLECT_PARAMS,
    output: TOOL_OUTPUT,
    async execute(_args, exec) {
      exec.signal?.throwIfAborted()
      const snapshot = await service.getDiagnostics()
      return {
        ok: true,
        data: JSON.parse(JSON.stringify(snapshot)),
      }
    },
  })

  const prepareTool = defineTool({
    name: 'feedback_prepare_report',
    description: '根据第一性原理分析结果生成 BUG 报告草稿并在前端弹出确认框供工程师核对提交。本工具不会直接写入共享反馈目录。',
    parameters: PREPARE_PARAMS,
    output: TOOL_OUTPUT,
    async execute(args, exec) {
      exec.signal?.throwIfAborted()
      const category: BugCategory = isOneOf(BUG_CATEGORIES, args.category) ? args.category : 'other'
      const quadrant: AiQuadrant = isOneOf(AI_QUADRANTS, args.quadrant) ? args.quadrant : 'env_config'
      const evidence = Array.isArray(args.evidence)
        ? args.evidence.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 12)
        : []
      const draft = await service.prepareDraft({
        sessionId: sessionIdOf(exec),
        title: typeof args.title === 'string' ? args.title : '',
        category,
        quadrant,
        summary: typeof args.summary === 'string' ? args.summary : '',
        conclusion: typeof args.conclusion === 'string' ? args.conclusion : '',
        evidence,
        suggestedFix: typeof args.suggested_fix === 'string' ? args.suggested_fix : '',
      })
      return {
        ok: true,
        message: '已生成 BUG 报告草稿并在界面弹出确认提交框，等待工程师核对后手动点击「确认提交」。',
        data: { draftId: draft.draftId, writtenToInbox: false },
      }
    },
  })

  const offCollect = registry.register(collectTool)
  const offPrepare = registry.register(prepareTool)
  return () => {
    offPrepare()
    offCollect()
  }
}
