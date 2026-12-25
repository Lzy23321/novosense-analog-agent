import { resolve } from 'node:path'
import type { PreToolDecision, ToolExecution, ToolGuardDenial } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_REVIEW_MODEL,
  MAX_JUDGE_PREVIEW_CHARS,
  REVIEW_TIMEOUT_MS,
  judgeReviewAction,
  parseModelSpec,
  sessionContextProjection,
  type JudgeInput,
  type JudgeVerdict,
  type LlmServiceLike,
  type LlmStreamChunkLike,
  type SessionContextState,
} from './judge.ts'
import {
  STANDARD_PRESET,
  evaluateStandardPolicy,
  isCadenceBinaryPath,
  isSafeScratchSubpath,
  parseApplyPatchHeaders,
  type ApplyPatchEntry,
  type PolicyContext,
  type PolicyDecision,
} from './policy.ts'

export {
  DEFAULT_REVIEW_MODEL,
  MAX_JUDGE_PREVIEW_CHARS,
  REVIEW_TIMEOUT_MS,
  STANDARD_PRESET,
  evaluateStandardPolicy,
  isCadenceBinaryPath,
  isSafeScratchSubpath,
  judgeReviewAction,
  parseApplyPatchHeaders,
  parseModelSpec,
  sessionContextProjection,
  type ApplyPatchEntry,
  type JudgeInput,
  type JudgeVerdict,
  type LlmServiceLike,
  type LlmStreamChunkLike,
  type PolicyContext,
  type PolicyDecision,
  type SessionContextState,
}

export interface ReviewSessionLike {
  readonly id: string
  readonly header?: { readonly origin?: string }
  requestHeader?(): { readonly config?: { readonly provider?: string; readonly model?: string } } | undefined
}

export interface ReviewAgentLike {
  readonly session: ReviewSessionLike
}

interface PermissionPresetsLike {
  current(session: ReviewSessionLike): string
}

interface SubagentsLike {
  rootOf?(agent: ReviewAgentLike): ReviewAgentLike | undefined
}

interface ApprovalServiceLike {
  overrideOf?(session: ReviewSessionLike): string | undefined
}

interface SessionProjectionHandleLike<S> {
  stateOf(session: ReviewSessionLike): S
}

export interface ReviewHookContext {
  get(name: string): unknown
  logger?: { warn(message: string): void }
  sessionProjections?: {
    register<S>(projection: {
      key: string
      stateVersion: number
      stateSchema: unknown
      init(): S
      apply(state: S, event: never): S
    }): Promise<SessionProjectionHandleLike<S>>
  }
  on(
    event: 'tools/pre-execute',
    listener: (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>,
  ): () => void
  on(
    event: 'agent/disposed',
    listener: (payload: { agent: ReviewAgentLike }) => void,
  ): () => void
}

export interface ReviewGuardOptions {
  readonly userSimDir: string
  readonly vbCacheDir: string
  readonly getWorkspaceDir: (sessionId: string, session?: ReviewSessionLike) => string | undefined
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
}

export interface ReviewGuardHandle {
  checkGuard(exec: Readonly<ToolExecution>): ToolGuardDenial | undefined
  dispose(): void
}

function summarizeActionPreview(exec: ToolExecution): string {
  const args = (exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}) as Record<string, unknown>
  if (exec.name === 'bash' && typeof args.command === 'string') return args.command
  if (exec.name === 'apply_patch') {
    const patch = (typeof args.input === 'string' && args.input) || (typeof args.patch === 'string' && args.patch) || ''
    return patch
  }
  try {
    return JSON.stringify(args)
  } catch {
    return String(exec.arguments)
  }
}

function mergeAsk(
  first: Extract<PreToolDecision, { kind: 'ask' }>,
  second: Extract<PreToolDecision, { kind: 'ask' }>,
): Extract<PreToolDecision, { kind: 'ask' }> {
  const zh = [first.displayReason?.zh ?? first.reason, second.displayReason?.zh ?? second.reason].filter(Boolean).join('\n')
  const en = [first.displayReason?.en ?? first.reason, second.displayReason?.en ?? second.reason].filter(Boolean).join('\n')
  return {
    kind: 'ask',
    reason: [first.reason, second.reason].filter(Boolean).join(' ; '),
    displayReason: { zh, en },
  }
}

export async function installReviewGuard(ctx: ReviewHookContext, options: ReviewGuardOptions): Promise<ReviewGuardHandle> {
  const env = options.env ?? process.env

  let sessionCtx: SessionProjectionHandleLike<SessionContextState> | undefined
  if (ctx.sessionProjections?.register) {
    try {
      sessionCtx = await ctx.sessionProjections.register(sessionContextProjection as never)
    } catch (error) {
      ctx.logger?.warn(`[novosense-sim/review] sessionProjections.register unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const subagentRootMap = new Map<ReviewSessionLike, ReviewSessionLike>()
  const hardDenials = new WeakMap<Readonly<ToolExecution>, ToolGuardDenial>()

  const resolveEffective = (agent: ReviewAgentLike | undefined): {
    readonly active: boolean
    readonly rootSession: ReviewSessionLike | undefined
    readonly isSubagent: boolean
    readonly unknownSubagentRoot: boolean
  } => {
    if (!agent) return { active: false, rootSession: undefined, isSubagent: false, unknownSubagentRoot: false }
    const presets = ctx.get('permissionPresets') as PermissionPresetsLike | undefined
    // Strictly distinguish `standard` from DSH native `auto` (both share danger-full-access + ask).
    if (presets?.current(agent.session) === STANDARD_PRESET) {
      return { active: true, rootSession: agent.session, isSubagent: false, unknownSubagentRoot: false }
    }

    const isDelegated = agent.session.header?.origin === 'subagent'
    const subagents = ctx.get('subagents') as SubagentsLike | undefined
    if (subagents?.rootOf) {
      try {
        const rootAgent = subagents.rootOf(agent)
        if (rootAgent && rootAgent.session !== agent.session) {
          const rootPreset = presets?.current(rootAgent.session)
          if (rootPreset === STANDARD_PRESET) {
            subagentRootMap.set(agent.session, rootAgent.session)
            return { active: true, rootSession: rootAgent.session, isSubagent: true, unknownSubagentRoot: false }
          }
          return { active: false, rootSession: rootAgent.session, isSubagent: true, unknownSubagentRoot: false }
        }
      } catch (error) {
        ctx.logger?.warn(`[novosense-sim/review] subagent rootOf lookup unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const remembered = subagentRootMap.get(agent.session)
    if (remembered) {
      const livePreset = presets?.current(remembered)
      return {
        active: livePreset === STANDARD_PRESET,
        rootSession: remembered,
        isSubagent: true,
        unknownSubagentRoot: false,
      }
    }

    if (isDelegated) {
      return { active: true, rootSession: undefined, isSubagent: true, unknownSubagentRoot: true }
    }
    return { active: false, rootSession: agent.session, isSubagent: false, unknownSubagentRoot: false }
  }

  const offAgentDisposed = ctx.on('agent/disposed', ({ agent }) => {
    subagentRootMap.delete(agent.session)
  })

  const isApprovalDisabled = (session: ReviewSessionLike, isSubagent: boolean): boolean => {
    if (isSubagent) return true
    const approval = ctx.get('approval') as ApprovalServiceLike | undefined
    return approval?.overrideOf?.(session) === 'never'
  }

  const formatAskOrDeny = (
    agent: ReviewAgentLike,
    isSubagent: boolean,
    reason: string,
    displayReason: { readonly zh: string; readonly en: string },
  ): PreToolDecision => {
    if (isApprovalDisabled(agent.session, isSubagent)) {
      return {
        kind: 'deny',
        info: { name: 'NovosenseReviewDeniedError', code: 'NOVOSENSE_CONFIRM_REQUIRED' },
        reason: `当前处于子助手或非交互审批模式，无法自动放行高危操作：${displayReason.zh} 请汇报给主助手由工程师确认。`,
      }
    }
    return { kind: 'ask', reason, displayReason }
  }

  const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent as ReviewAgentLike | undefined
    const { active, rootSession, isSubagent, unknownSubagentRoot } = resolveEffective(agent)
    if (!active || !agent) return next()

    const workspaceDir = options.getWorkspaceDir(agent.session.id, agent.session)
    const decision = evaluateStandardPolicy(exec.name, exec.arguments, {
      workspaceDir,
      userSimDir: options.userSimDir,
      vbCacheDir: options.vbCacheDir,
    })

    if (decision.outcome === 'hard_deny') {
      const denial: ToolGuardDenial = {
        info: { name: 'NovosenseRedlineError', code: decision.code },
        reason: decision.reason,
      }
      hardDenials.set(exec, denial)
      return { kind: 'deny', info: denial.info, reason: denial.reason }
    }

    if (decision.outcome === 'fast_allow') {
      return next()
    }

    if (unknownSubagentRoot) {
      return {
        kind: 'deny',
        info: { name: 'NovosenseReviewDeniedError', code: 'NOVOSENSE_SUBAGENT_ROOT_UNKNOWN' },
        reason: '当前子助手未能确认父会话权限归属，禁止自动放行删除或破坏性操作；请汇报给主助手确认。',
      }
    }

    if (decision.outcome === 'ask_direct') {
      const downstream = await next()
      if (downstream.kind === 'deny' || downstream.kind === 'cancel') return downstream
      const ask = formatAskOrDeny(agent, isSubagent, decision.reason, decision.displayReason)
      if (ask.kind !== 'ask') return ask
      return downstream.kind === 'ask' ? mergeAsk(ask, downstream) : ask
    }

    // decision.outcome === 'needs_judge'
    const rawActionPreview = summarizeActionPreview(exec)
    if (rawActionPreview.length > MAX_JUDGE_PREVIEW_CHARS) {
      const downstream = await next()
      if (downstream.kind === 'deny' || downstream.kind === 'cancel') return downstream
      const ask = formatAskOrDeny(
        agent,
        isSubagent,
        `Destructive command exceeds preview budget (${rawActionPreview.length} chars): ${decision.targetLabel}`,
        {
          zh: `待执行的删除/破坏命令过长（${rawActionPreview.length} 字符），超出自动裁判完整可见范围，请人工确认（目标：${decision.targetLabel}）。`,
          en: `Destructive command (${rawActionPreview.length} chars) exceeds review preview limit. Confirm manually for "${decision.targetLabel}".`,
        },
      )
      if (ask.kind !== 'ask') return ask
      return downstream.kind === 'ask' ? mergeAsk(ask, downstream) : ask
    }

    const rootState = rootSession ? sessionCtx?.stateOf(rootSession) : undefined
    const selfState = rootSession && rootSession !== agent.session ? sessionCtx?.stateOf(agent.session) : undefined
    const recentUserIntents = rootState?.recent ?? []
    const recentArtifacts = [
      ...(rootState?.artifacts ?? []),
      ...(selfState?.artifacts ?? []),
    ].slice(-25)

    const headerConfig = rootSession?.requestHeader?.()?.config ?? agent.session.requestHeader?.()?.config
    const sessionRoute = headerConfig?.provider && headerConfig?.model
      ? { provider: headerConfig.provider, model: headerConfig.model }
      : undefined

    const rawBashWorkdir = exec.name === 'bash'
      && exec.arguments
      && typeof exec.arguments === 'object'
      && typeof (exec.arguments as { workdir?: unknown }).workdir === 'string'
      ? (exec.arguments as { workdir: string }).workdir.trim()
      : ''
    const effectiveWorkdir = rawBashWorkdir
      ? resolve(workspaceDir ?? process.cwd(), rawBashWorkdir)
      : workspaceDir

    const verdict = await judgeReviewAction({
      toolName: exec.name,
      workspaceDir: effectiveWorkdir,
      summary: decision.summary,
      targetLabel: decision.targetLabel,
      rawActionPreview,
      recentUserIntents,
      recentArtifacts,
      sessionId: agent.session.id,
      sessionRoute,
      llm: ctx.get('llm') as LlmServiceLike | undefined,
      signal: exec.signal,
      timeoutMs: options.timeoutMs,
      configuredModel: env.NOVOSENSE_REVIEW_MODEL,
      onWarn: msg => ctx.logger?.warn(`[novosense-sim/review] ${msg}`),
    })

    if (verdict.decision === 'cancel') return { kind: 'cancel' }
    if (verdict.decision === 'allow') return next()

    const downstream = await next()
    if (downstream.kind === 'deny' || downstream.kind === 'cancel') return downstream
    const ask = formatAskOrDeny(agent, isSubagent, verdict.reason, {
      zh: verdict.reason,
      en: `Confirm action on "${decision.targetLabel}": ${verdict.reason}`,
    })
    if (ask.kind !== 'ask') return ask
    return downstream.kind === 'ask' ? mergeAsk(ask, downstream) : ask
  })

  const checkGuard = (exec: Readonly<ToolExecution>): ToolGuardDenial | undefined => {
    return hardDenials.get(exec)
  }

  return {
    checkGuard,
    dispose() {
      offPre()
      offAgentDisposed()
    },
  }
}
