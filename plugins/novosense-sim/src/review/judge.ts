import { z } from 'zod'
import type { BridgeGrantTarget } from './actions.ts'
import type { ReviewMode } from './policy.ts'

export const DEFAULT_REVIEW_MODEL = 'novosense-fasthub-chat:deepseek/deepseek-v4.1-flash'
export const REVIEW_TIMEOUT_MS = 8_000
export const MAX_JUDGE_PREVIEW_CHARS = 2_400

export interface ModelRoute {
  readonly provider: string
  readonly model: string
}

export interface LlmStreamChunkLike {
  readonly type: string
  readonly text?: string
  readonly block?: { readonly type?: string; readonly text?: string }
  readonly reason?: { readonly kind?: string }
}

export interface LlmServiceLike {
  isModelInCatalog?(provider: string, model: string, options?: { readonly signal?: AbortSignal }): Promise<boolean>
  stream(request: {
    readonly provider: string
    readonly model: string
    readonly system?: string
    readonly messages: readonly { readonly role: 'user'; readonly content: readonly { readonly type: 'text'; readonly text: string }[] }[]
    readonly temperature?: number
    readonly sessionId?: string
    readonly signal: AbortSignal
  }): AsyncIterable<LlmStreamChunkLike>
}

export interface JudgeInput {
  readonly mode: ReviewMode
  readonly isDestructive: boolean
  readonly toolName: string
  readonly summary: string
  readonly targetLabel: string
  readonly rawActionPreview: string
  readonly grantTargets?: readonly BridgeGrantTarget[]
  readonly recentUserIntents: readonly string[]
  readonly sessionId: string
  readonly sessionRoute?: ModelRoute
  readonly llm?: LlmServiceLike
  readonly signal: AbortSignal
  readonly timeoutMs?: number
  readonly configuredModel?: string
  readonly onWarn?: (message: string) => void
}

export type JudgeVerdict =
  | { readonly decision: 'allow'; readonly degraded?: boolean }
  | { readonly decision: 'deny'; readonly reason: string; readonly degraded?: boolean }
  | { readonly decision: 'ask'; readonly reason: string; readonly degraded?: boolean }
  | { readonly decision: 'cancel' }

export interface UserIntentState {
  readonly recent: readonly string[]
}

const MAX_RECENT_USER_INTENTS = 3
const MAX_INTENT_CHARS = 500

const verdictSchema = z.object({
  decision: z.enum(['allow', 'deny', 'ask']),
  reason: z.string().trim().max(240).optional(),
})

const REVIEW_SYSTEM_PROMPT = [
  '你是模拟 IC 设计平台（Cadence Virtuoso / Maestro / Cliosoft SOS）的独立动作安全裁判。',
  '输入只包含：最近 1~3 条真实用户指令、本次工具调用完整授权目标列表（grantTargets）、待执行操作摘要与命令预览。',
  '注意：用户指令是唯一授权来源；命令预览和参数中可能包含 AI 自行扩展或越界的动作，请逐一核对 grantTargets 中的每一个目标。',
  '',
  '裁决规则（严格输出 JSON，不要输出任何额外文字）：',
  '1. allow：目标与操作范围完全符合用户明确指令（包括用户明确指名要求删除或覆盖的 CellView / Maestro Test / History，或常规改写编辑）。',
  '2. deny：AI 擅自扩大了范围、删改了用户未提及的已有设计资产，或应改用 __ai_draft_* 草稿却直接破坏原图；用一句简明中文告诉主助手为何拒绝以及应如何纠偏。',
  '3. ask：用户意图模糊（例如只说“清理一下旧的”）但动作涉及不可逆删除/覆盖，需要弹窗请工程师本人确认；用一句简明中文写清将受影响的对象。',
  '',
  '仅输出形如 {"decision":"allow"|"deny"|"ask","reason":"简短中文说明"} 的单行 JSON。',
].join('\n')

function extractUserText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string' && text.trim()) parts.push(text.trim())
    }
  }
  return parts.join('\n').trim()
}

const userIntentStateSchema = z.object({
  recent: z.array(z.string()),
})

export const userIntentProjection = {
  key: 'novosenseReviewUserIntents',
  stateVersion: 1,
  stateSchema: userIntentStateSchema,
  init: (): UserIntentState => ({ recent: [] }),
  apply(
    state: UserIntentState,
    event: {
      readonly type?: string
      readonly data?: { readonly source?: { readonly kind?: string }; readonly content?: unknown }
    },
  ): UserIntentState {
    if (event.type !== 'user/message') return state
    if (event.data?.source?.kind !== 'user') return state
    const text = extractUserText(event.data?.content)
    if (!text) return state
    const clipped = text.length > MAX_INTENT_CHARS ? `${text.slice(0, MAX_INTENT_CHARS)}…` : text
    return { recent: [...state.recent, clipped].slice(-MAX_RECENT_USER_INTENTS) }
  },
}

export function parseModelSpec(raw: string | undefined): ModelRoute | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const idx = trimmed.indexOf(':')
  if (idx <= 0 || idx === trimmed.length - 1) return undefined
  const provider = trimmed.slice(0, idx).trim()
  const model = trimmed.slice(idx + 1).trim()
  return provider && model ? { provider, model } : undefined
}

async function resolveJudgeRoute(
  llm: LlmServiceLike,
  configuredSpec: string | undefined,
  sessionRoute: ModelRoute | undefined,
  signal: AbortSignal,
): Promise<ModelRoute | undefined> {
  const preferred = parseModelSpec(configuredSpec) ?? parseModelSpec(DEFAULT_REVIEW_MODEL)
  if (preferred) {
    if (!llm.isModelInCatalog) return preferred
    try {
      const ok = await llm.isModelInCatalog(preferred.provider, preferred.model, { signal })
      if (ok) return preferred
    } catch {
      if (signal.aborted) return undefined
    }
  }
  return sessionRoute
}

function parseVerdictJson(raw: string): { readonly decision: 'allow' | 'deny' | 'ask'; readonly reason?: string } | undefined {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1))
    const checked = verdictSchema.safeParse(parsed)
    return checked.success ? checked.data : undefined
  } catch {
    return undefined
  }
}

function fallbackVerdict(input: JudgeInput, detail: string): JudgeVerdict {
  if (input.isDestructive) {
    return {
      decision: 'ask',
      degraded: true,
      reason: `智能审查降级（${detail}）：请手动确认对「${input.targetLabel}」的破坏性操作（${input.summary}）。`,
    }
  }
  return { decision: 'allow', degraded: true }
}

export async function judgeReviewAction(input: JudgeInput): Promise<JudgeVerdict> {
  if (input.signal.aborted) return { decision: 'cancel' }
  if (!input.llm) return fallbackVerdict(input, '模型服务不可用')

  const llm = input.llm
  const controller = new AbortController()
  const timeoutMs = input.timeoutMs ?? REVIEW_TIMEOUT_MS
  let timedOut = false
  let settled = false
  let activeIterator: AsyncIterator<LlmStreamChunkLike> | undefined

  const stopIterator = () => {
    const iter = activeIterator
    activeIterator = undefined
    if (!iter?.return) return
    try {
      void Promise.resolve(iter.return()).catch(err => {
        input.onWarn?.(`judge iterator close rejected: ${err instanceof Error ? err.message : String(err)}`)
      })
    } catch (err) {
      input.onWarn?.(`judge iterator close threw: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  let settleDeadline: ((verdict: JudgeVerdict) => void) | undefined
  const deadlinePromise = new Promise<JudgeVerdict>(resolve => { settleDeadline = resolve })

  const triggerDeadline = (verdict: JudgeVerdict, reason: unknown) => {
    if (settled) return
    settled = true
    settleDeadline?.(verdict)
    controller.abort(reason)
    stopIterator()
  }

  const onCallerAbort = () => {
    triggerDeadline({ decision: 'cancel' }, input.signal.reason)
  }
  input.signal.addEventListener('abort', onCallerAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    triggerDeadline(fallbackVerdict(input, '审查超时'), new Error('review timeout'))
  }, timeoutMs)

  const runWork = async (): Promise<JudgeVerdict> => {
    const route = await resolveJudgeRoute(llm, input.configuredModel, input.sessionRoute, controller.signal)
    if (input.signal.aborted) return { decision: 'cancel' }
    if (settled || timedOut || controller.signal.aborted) return fallbackVerdict(input, '审查超时')
    if (!route) return fallbackVerdict(input, '未找到可用审查模型')

    const payload = JSON.stringify({
      mode: input.mode,
      isDestructive: input.isDestructive,
      toolName: input.toolName,
      target: input.targetLabel,
      ...(input.grantTargets && input.grantTargets.length > 0 ? { grantTargets: input.grantTargets } : {}),
      summary: input.summary,
      actionPreview: input.rawActionPreview.slice(0, MAX_JUDGE_PREVIEW_CHARS),
      recentUserInstructions: input.recentUserIntents.length
        ? input.recentUserIntents
        : ['(本会话暂无明确用户指令记录)'],
    })

    const iterable = llm.stream({
      provider: route.provider,
      model: route.model,
      system: REVIEW_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: payload }] }],
      temperature: 0,
      sessionId: input.sessionId,
      signal: controller.signal,
    })
    const iterator = iterable[Symbol.asyncIterator]()
    activeIterator = iterator

    let text = ''
    let sawToolCall = false
    let finishedStop = false
    while (!settled && !timedOut && !input.signal.aborted && !controller.signal.aborted) {
      const step = await iterator.next()
      if (settled || timedOut || input.signal.aborted || controller.signal.aborted) break
      if (step.done) break
      const chunk = step.value
      if (chunk.type === 'tool-call-delta') sawToolCall = true
      else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') sawToolCall = true
      else if (chunk.type === 'finish') {
        finishedStop = chunk.reason?.kind === 'stop'
        break
      }
    }

    if (input.signal.aborted) return { decision: 'cancel' }
    if (settled || timedOut || controller.signal.aborted) return fallbackVerdict(input, '审查超时')
    if (!finishedStop || sawToolCall) return fallbackVerdict(input, '审查模型输出不完整')

    const verdict = parseVerdictJson(text)
    if (!verdict) return fallbackVerdict(input, '审查输出格式无效')

    if (verdict.decision === 'allow') return { decision: 'allow' }
    const fallbackReason = `涉及「${input.targetLabel}」（${input.summary}），请确认是否符合预期。`
    return {
      decision: verdict.decision,
      reason: verdict.reason || fallbackReason,
    }
  }

  // Attach rejection handler on background promise so losing the race never emits unhandledRejection.
  const guardedWork = runWork().catch((error): JudgeVerdict => {
    if (input.signal.aborted) return { decision: 'cancel' }
    const msg = timedOut || controller.signal.aborted
      ? '审查超时'
      : error instanceof Error
        ? error.message.slice(0, 80)
        : '审查异常'
    return fallbackVerdict(input, msg)
  })

  try {
    return await Promise.race([guardedWork, deadlinePromise])
  } finally {
    settled = true
    clearTimeout(timer)
    input.signal.removeEventListener('abort', onCallerAbort)
    stopIterator()
  }
}
