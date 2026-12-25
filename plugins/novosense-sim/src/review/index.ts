import { basename } from 'node:path'
import type { PreToolDecision, ToolExecution, ToolGuardDenial } from '@deepseek-ai/dsh-tools'
import { inspectCdslckFileSync, isCdslckFilename } from '../cdslck.ts'
import {
  captureCdslckSnapshots,
  CDSLCK_MUTATION_DENIED_CODE,
  isConfirmableCdslckStatusAndReason,
  matchesConfirmedCdslckSnapshots,
  mergeAskDecisions,
  type CdslckBlockedTarget,
  type ConfirmedCdslckSnapshot,
} from '../cdslck-command.ts'
import { extractToolActions, type BridgeGrantTarget } from './actions.ts'
import {
  judgeReviewAction,
  MAX_JUDGE_PREVIEW_CHARS,
  userIntentProjection,
  type LlmServiceLike,
  type UserIntentState,
} from './judge.ts'
import {
  evaluatePolicy,
  inspectSosTargetLocksSync,
  resolveCanonicalPathSync,
  resolveReadonlyRoots,
  type KnownLibrary,
  type ReviewMode,
} from './policy.ts'

export { extractToolActions, parseApplyPatchHeaders, isDraftCellName, isDraftPath, type BridgeGrantTarget, type ExtractedAction } from './actions.ts'
export { DEFAULT_REVIEW_MODEL, MAX_JUDGE_PREVIEW_CHARS, REVIEW_TIMEOUT_MS, judgeReviewAction, parseModelSpec, userIntentProjection, type JudgeInput, type JudgeVerdict, type LlmServiceLike, type UserIntentState } from './judge.ts'
export { evaluatePolicy, isSafeToolName, MAX_JUDGE_TARGETS, resolveReadonlyRoots, type KnownLibrary, type PolicyContext, type PolicyDecision, type ReviewMode } from './policy.ts'

export const REVIEW_BALANCED_PRESET = 'review-balanced'
export const REVIEW_STRICT_PRESET = 'review-strict'
export const REVIEW_MODE_ENV_KEY = 'DSH_NOVOSENSE_REVIEW_MODE'
export const APPROVED_TARGETS_ENV_KEY = 'DSH_NOVOSENSE_APPROVED_TARGETS'

export interface ReviewSessionLike {
  readonly id: string
  readonly header?: { readonly origin?: string; readonly metadata?: Record<string, unknown> }
  requestHeader?(): { readonly config?: { readonly provider?: string; readonly model?: string } } | undefined
}

export interface ReviewAgentLike {
  readonly id?: string
  readonly session: ReviewSessionLike
}

interface PermissionPresetsLike {
  current(session: ReviewSessionLike): string | undefined
}

interface SubagentsLike {
  rootOf?(agent: ReviewAgentLike): ReviewAgentLike | undefined
}

interface ApprovalServiceLike {
  overrideOf?(session: ReviewSessionLike): string | undefined
}

interface SessionProjectionHandleLike<S> {
  stateOf(session: ReviewSessionLike): S | undefined
}

interface SessionProjectionsLike {
  register(definition: typeof userIntentProjection): Promise<SessionProjectionHandleLike<UserIntentState>> | SessionProjectionHandleLike<UserIntentState>
}

interface ShellEnvLike {
  register(contributor: {
    readonly name: string
    readonly variables?: Readonly<Partial<Record<`DSH_${string}`, { readonly description: string }>>>
    readonly resolve: (exec: ToolExecution) => Readonly<Partial<Record<`DSH_${string}`, string>>>
  }): () => void
}

interface ClvCatalogLike {
  getWorkspaceStatus?(
    target: { readonly sessionId: string; readonly signal?: AbortSignal },
    options?: { readonly discover?: boolean; readonly startIndex?: boolean },
  ): Promise<{
    readonly libraries?: readonly { readonly name: string; readonly path?: string; readonly group?: string }[]
  }>
}

export interface ReviewHookContext {
  get(name: string): unknown
  inject?(deps: readonly string[], callback: (child: { get(name: string): unknown; effect?(fn: () => (() => void) | void): void }) => void): { dispose?(): void } | (() => void) | void
  on(event: string, listener: (...args: any[]) => unknown): () => void
  readonly tools?: {
    guard?: (fn: (exec: Readonly<ToolExecution>) => ToolGuardDenial | undefined) => () => void
  }
  readonly sessionProjections?: SessionProjectionsLike
  readonly logger?: { warn(message: string): void }
}

interface ExecutionGrant {
  readonly mode: 'balanced' | 'strict'
  readonly targets: readonly BridgeGrantTarget[]
}

export interface ReviewGuardOptions {
  readonly userSimDir: string
  readonly vbCacheDir: string
  readonly getWorkspaceDir: (sessionId: string, session?: ReviewSessionLike) => string | undefined
  readonly getUpstreamCdslckConfirmTargets?: (exec: Readonly<ToolExecution>) => readonly CdslckBlockedTarget[] | undefined
  readonly markUpstreamCdslckPromptMerged?: (exec: Readonly<ToolExecution>) => void
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
}

export interface ReviewGuardHandle {
  readonly checkGuard: (exec: Readonly<ToolExecution>) => ToolGuardDenial | undefined
  readonly dispose: () => void
}

function asReviewMode(preset: string | undefined): ReviewMode | null {
  if (preset === REVIEW_BALANCED_PRESET || preset === REVIEW_STRICT_PRESET) return preset
  return null
}

function summarizeActionPreview(exec: ToolExecution): string {
  const args = exec.arguments
  if (args && typeof args === 'object') {
    const rec = args as Record<string, unknown>
    if (exec.name === 'bash' && typeof rec.command === 'string') return rec.command
    if (exec.name === 'apply_patch' && typeof rec.input === 'string') return rec.input
    if (typeof rec.file_path === 'string') return `${exec.name} ${rec.file_path}`
    if (typeof rec.path === 'string') return `${exec.name}(${String(rec.command ?? '')}) ${rec.path}`
  }
  try {
    return JSON.stringify(args)
  } catch {
    return String(args)
  }
}

async function readKnownLibraries(ctx: ReviewHookContext, sessionId: string, signal?: AbortSignal): Promise<KnownLibrary[]> {
  const catalog = ctx.get('clvCatalog') as ClvCatalogLike | undefined
  if (!catalog?.getWorkspaceStatus) return []
  try {
    const status = await catalog.getWorkspaceStatus({ sessionId, signal }, { discover: false, startIndex: false })
    const libs: KnownLibrary[] = []
    for (const item of status?.libraries ?? []) {
      if (!item?.name || !item.path) continue
      libs.push({
        name: item.name,
        path: item.path,
        group: item.group === 'reference' ? 'reference' : 'design',
      })
    }
    return libs
  } catch (error) {
    ctx.logger?.warn(`[novosense-sim/review] clvCatalog.getWorkspaceStatus unavailable, using fingerprint fallback: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

export async function installReviewGuard(ctx: ReviewHookContext, options: ReviewGuardOptions): Promise<ReviewGuardHandle> {
  const env = options.env ?? process.env
  const readonlyRoots = resolveReadonlyRoots(env)

  let intents: SessionProjectionHandleLike<UserIntentState> | undefined
  if (ctx.sessionProjections?.register) {
    try {
      intents = await ctx.sessionProjections.register(userIntentProjection)
    } catch (error) {
      ctx.logger?.warn(`[novosense-sim/review] sessionProjections.register unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const subagentRootMap = new Map<ReviewSessionLike, { readonly rootSession: ReviewSessionLike; readonly inheritedMode: ReviewMode }>()
  const executionGrants = new WeakMap<ToolExecution, ExecutionGrant>()
  const hardDenials = new WeakMap<Readonly<ToolExecution>, ToolGuardDenial>()
  const confirmedCdslckSnapshots = new WeakMap<Readonly<ToolExecution>, readonly ConfirmedCdslckSnapshot[]>()
  const confirmedSosCdslckSnapshots = new WeakMap<Readonly<ToolExecution>, readonly ConfirmedCdslckSnapshot[]>()
  const watchedNonBashTargets = new WeakMap<Readonly<ToolExecution>, readonly { readonly rawPath: string; readonly effectiveWorkdir: string; readonly initialCanonical: string }[]>()
  const watchedSosTargets = new WeakMap<Readonly<ToolExecution>, readonly { readonly rawPath: string; readonly effectiveWorkdir: string }[]>()

  const resolveEffective = (agent: ReviewAgentLike | undefined): {
    readonly mode: ReviewMode | null
    readonly intentSession: ReviewSessionLike | undefined
    readonly isSubagent: boolean
    readonly unknownSubagentRoot: boolean
  } => {
    if (!agent) return { mode: null, intentSession: undefined, isSubagent: false, unknownSubagentRoot: false }
    const presets = ctx.get('permissionPresets') as PermissionPresetsLike | undefined
    const directMode = presets ? asReviewMode(presets.current(agent.session)) : null
    if (directMode) return { mode: directMode, intentSession: agent.session, isSubagent: false, unknownSubagentRoot: false }

    const isDelegated = agent.session.header?.origin === 'subagent'
    const subagents = ctx.get('subagents') as SubagentsLike | undefined
    if (subagents?.rootOf) {
      try {
        const rootAgent = subagents.rootOf(agent)
        if (rootAgent && rootAgent.session !== agent.session) {
          const rootMode = presets ? asReviewMode(presets.current(rootAgent.session)) : null
          if (rootMode) {
            subagentRootMap.set(agent.session, { rootSession: rootAgent.session, inheritedMode: rootMode })
            return { mode: rootMode, intentSession: rootAgent.session, isSubagent: true, unknownSubagentRoot: false }
          }
          // Confirmed root is NOT in a review mode (e.g. danger-full-access) -> leave untouched.
          return { mode: null, intentSession: rootAgent.session, isSubagent: true, unknownSubagentRoot: false }
        }
      } catch (error) {
        ctx.logger?.warn(`[novosense-sim/review] subagent rootOf lookup unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const remembered = subagentRootMap.get(agent.session)
    if (remembered) {
      const liveRootMode = presets ? asReviewMode(presets.current(remembered.rootSession)) : null
      return {
        mode: liveRootMode ?? remembered.inheritedMode,
        intentSession: remembered.rootSession,
        isSubagent: true,
        unknownSubagentRoot: false,
      }
    }

    // Fail closed for an active delegated subagent whose runtime root could not be resolved.
    if (isDelegated) {
      return { mode: REVIEW_STRICT_PRESET, intentSession: undefined, isSubagent: true, unknownSubagentRoot: true }
    }
    return { mode: null, intentSession: agent.session, isSubagent: false, unknownSubagentRoot: false }
  }

  const offAgentDisposed = ctx.on('agent/disposed', ({ agent }: { agent: ReviewAgentLike }) => {
    subagentRootMap.delete(agent.session)
  })

  const envContributor = {
    name: 'novosense-review-guard',
    variables: {
      [REVIEW_MODE_ENV_KEY]: { description: 'Active Novosense simulation review tier (balanced or strict) when a review preset is active.' },
      [APPROVED_TARGETS_ENV_KEY]: { description: 'Exact per-call Virtuoso targets approved for this single execution.' },
    },
    resolve(exec: ToolExecution) {
      const grant = executionGrants.get(exec)
      if (!grant) return {}
      return {
        [REVIEW_MODE_ENV_KEY]: grant.mode,
        ...(grant.targets.length > 0 ? { [APPROVED_TARGETS_ENV_KEY]: JSON.stringify(grant.targets) } : {}),
      }
    },
  }
  let offShellEnv: (() => void) | undefined
  if (typeof ctx.inject === 'function') {
    const scope = ctx.inject(['shellEnv'], child => {
      const envService = child.get('shellEnv') as ShellEnvLike | undefined
      if (!envService) return
      if (typeof child.effect === 'function') {
        child.effect(() => envService.register(envContributor))
      } else {
        offShellEnv = envService.register(envContributor)
      }
    })
    if (typeof scope === 'function') offShellEnv = scope
    else if (scope && typeof scope.dispose === 'function') offShellEnv = () => scope.dispose?.()
  } else {
    const shellEnv = ctx.get('shellEnv') as ShellEnvLike | undefined
    offShellEnv = shellEnv?.register(envContributor)
  }

  const isApprovalDisabled = (session: ReviewSessionLike, isSubagent: boolean): boolean => {
    if (isSubagent) return true
    const approval = ctx.get('approval') as ApprovalServiceLike | undefined
    return approval?.overrideOf?.(session) === 'never'
  }

  const formatAskOrSubagentDeny = (
    agent: ReviewAgentLike,
    isSubagent: boolean,
    reason: string,
    displayReason: { readonly zh: string; readonly en: string },
  ): PreToolDecision => {
    if (isApprovalDisabled(agent.session, isSubagent)) {
      return {
        kind: 'deny',
        info: { name: 'NovosenseReviewDeniedError', code: 'NOVOSENSE_SUBAGENT_CONFIRM_REQUIRED' },
        reason: `当前处于子助手/无交互审批模式，无法自动放行高危操作：${displayReason.zh} 请将目标与原因汇报给主助手，由主助手向工程师发起确认。`,
      }
    }
    return { kind: 'ask', reason, displayReason }
  }

  const offPre = ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
    const agent = exec.agent as ReviewAgentLike | undefined
    const { mode, intentSession, isSubagent, unknownSubagentRoot } = resolveEffective(agent)
    if (!mode || !agent) return next()

    const grantMode: 'balanced' | 'strict' = mode === REVIEW_STRICT_PRESET ? 'strict' : 'balanced'
    // Record active review mode BEFORE calling downstream listeners so downstream `ask`
    // approvals never drop DSH_NOVOSENSE_REVIEW_MODE from shellEnv.
    executionGrants.set(exec, { mode: grantMode, targets: [] })

    const workspaceDir = options.getWorkspaceDir(agent.session.id, agent.session)
    const effectiveWorkdir = workspaceDir ?? process.cwd()
    const actions = extractToolActions(exec.name, exec.arguments, effectiveWorkdir)
    const knownLibraries = actions.length > 0
      ? await readKnownLibraries(ctx, agent.session.id, exec.signal)
      : []

    const upstreamCdslckTargets = options.getUpstreamCdslckConfirmTargets?.(exec)
    if (exec.name !== 'bash' && actions.length > 0) {
      const seen = new Set<string>()
      const targets: Array<{ readonly rawPath: string; readonly effectiveWorkdir: string; readonly initialCanonical: string }> = []
      for (const action of actions) {
        if (action.kind === 'read') continue
        for (const p of [action.path, action.targetPath]) {
          if (!p || seen.has(p)) continue
          seen.add(p)
          targets.push({
            rawPath: p,
            effectiveWorkdir,
            initialCanonical: resolveCanonicalPathSync(p, effectiveWorkdir),
          })
        }
      }
      if (targets.length > 0) watchedNonBashTargets.set(exec, targets)
    }
    const sosTargets = actions
      .filter(a => a.kind === 'sos_write' && typeof a.path === 'string' && a.path.length > 0)
      .map(a => ({ rawPath: a.path!, effectiveWorkdir }))
    if (sosTargets.length > 0) watchedSosTargets.set(exec, sosTargets)

    const decision = await evaluatePolicy(exec.name, actions, {
      mode,
      workspaceDir,
      userSimDir: options.userSimDir,
      vbCacheDir: options.vbCacheDir,
      knownLibraries,
      readonlyRoots,
      signal: exec.signal,
      upstreamCdslckTargets,
      upstreamCdslckScanned: upstreamCdslckTargets !== undefined,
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
      executionGrants.set(exec, { mode: grantMode, targets: decision.approvedBridgeTargets })
      return next()
    }

    // Fail closed when a delegated subagent's root session could not be confirmed:
    // never let a judge silently auto-allow destructive or dynamic scripts.
    if (unknownSubagentRoot) {
      return {
        kind: 'deny',
        info: { name: 'NovosenseReviewDeniedError', code: 'NOVOSENSE_SUBAGENT_ROOT_UNKNOWN' },
        reason: '当前子助手未能确认父会话权限归属，禁止自动放行破坏性或动态删除操作；请汇报给主助手确认。',
      }
    }

    if (decision.outcome === 'ask_direct') {
      const downstream = await next()
      if (downstream.kind === 'deny' || downstream.kind === 'cancel') return downstream
      executionGrants.set(exec, { mode: grantMode, targets: decision.approvedBridgeTargets })
      if (decision.confirmCdslckTargets?.length) {
        confirmedCdslckSnapshots.set(exec, captureCdslckSnapshots(decision.confirmCdslckTargets))
      }
      if (decision.sosConfirmCdslckTargets?.length) {
        confirmedSosCdslckSnapshots.set(exec, captureCdslckSnapshots(decision.sosConfirmCdslckTargets))
      }
      const reviewAsk = formatAskOrSubagentDeny(agent, isSubagent, decision.reason, decision.displayReason)
      if (reviewAsk.kind !== 'ask') return reviewAsk
      if (decision.confirmCdslckTargets?.length && upstreamCdslckTargets?.length) {
        options.markUpstreamCdslckPromptMerged?.(exec)
      }
      if (downstream.kind === 'ask') {
        return mergeAskDecisions(reviewAsk, downstream)
      }
      return reviewAsk
    }

    const rawActionPreview = summarizeActionPreview(exec)
    // Never let the LLM judge silently approve a destructive command whose body is truncated beyond visibility.
    if (decision.isDestructive && rawActionPreview.length > MAX_JUDGE_PREVIEW_CHARS) {
      const downstream = await next()
      if (downstream.kind !== 'allow') return downstream
      executionGrants.set(exec, { mode: grantMode, targets: decision.approvedBridgeTargets })
      return formatAskOrSubagentDeny(
        agent,
        isSubagent,
        `Destructive command exceeds auto-review preview budget (${rawActionPreview.length} chars): ${decision.targetLabel}`,
        {
          zh: `待执行的破坏性命令过长（${rawActionPreview.length} 字符），超出自动审查完整可见范围，请人工确认（目标：${decision.targetLabel}）。`,
          en: `Destructive command (${rawActionPreview.length} chars) exceeds auto-review preview limit. Confirm manually for "${decision.targetLabel}".`,
        },
      )
    }

    const recentUserIntents = intentSession ? (intents?.stateOf(intentSession)?.recent ?? []) : []
    const headerConfig = intentSession?.requestHeader?.()?.config ?? agent.session.requestHeader?.()?.config
    const sessionRoute = headerConfig?.provider && headerConfig?.model
      ? { provider: headerConfig.provider, model: headerConfig.model }
      : undefined

    const verdict = await judgeReviewAction({
      mode,
      toolName: exec.name,
      isDestructive: decision.isDestructive,
      summary: decision.summary,
      targetLabel: decision.targetLabel,
      rawActionPreview,
      grantTargets: decision.approvedBridgeTargets,
      recentUserIntents,
      sessionId: agent.session.id,
      sessionRoute,
      llm: ctx.get('llm') as LlmServiceLike | undefined,
      signal: exec.signal,
      timeoutMs: options.timeoutMs,
      configuredModel: env.NOVOSENSE_REVIEW_MODEL,
      onWarn: msg => ctx.logger?.warn(`[novosense-sim/review] ${msg}`),
    })

    if (verdict.decision === 'cancel') return { kind: 'cancel' }
    if (verdict.decision === 'deny') {
      return {
        kind: 'deny',
        info: { name: 'NovosenseReviewDeniedError', code: 'NOVOSENSE_REVIEW_DENIED' },
        reason: `智能审查已拦截（${decision.targetLabel}）：${verdict.reason}`,
      }
    }

    const downstream = await next()
    if (downstream.kind !== 'allow') return downstream

    executionGrants.set(exec, { mode: grantMode, targets: decision.approvedBridgeTargets })
    if (verdict.decision === 'allow') return downstream

    return formatAskOrSubagentDeny(agent, isSubagent, verdict.reason, {
      zh: verdict.reason,
      en: `Confirm action on "${decision.targetLabel}": ${verdict.reason}`,
    })
  })

  const checkGuard = (exec: Readonly<ToolExecution>): ToolGuardDenial | undefined => {
    const hard = hardDenials.get(exec)
    if (hard) return hard

    const pendingLocks = confirmedCdslckSnapshots.get(exec)
    const pendingByPath = pendingLocks ? new Set(pendingLocks.map(s => s.path)) : undefined
    if (pendingLocks && pendingLocks.length > 0) {
      const liveTargets: CdslckBlockedTarget[] = []
      for (const snap of pendingLocks) {
        let inspected
        try {
          inspected = inspectCdslckFileSync(snap.path)
        } catch {
          return {
            info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
            reason: `无法在执行前复核 .cdslck 锁文件（${snap.path}），已中止本次操作。`,
          }
        }
        if (inspected.status !== 'stale' && !(!inspected.exists && (inspected.reason === 'file_not_found' || inspected.reason === 'lock_file_absent')) && !isConfirmableCdslckStatusAndReason(inspected.status, inspected.reason)) {
          return {
            info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
            reason: `锁文件在等待确认期间已变为活跃或不可读状态（${snap.path}），拒绝修改或删除。`,
          }
        }
        if (inspected.status === 'remote_host' || inspected.status === 'unknown') {
          liveTargets.push({
            path: inspected.path,
            status: inspected.status,
            host: inspected.parsed.host,
            pid: inspected.parsed.pid,
            user: inspected.parsed.user,
            reason: inspected.reason,
          })
        }
      }
      if (liveTargets.length > 0 && !matchesConfirmedCdslckSnapshots(liveTargets, pendingLocks)) {
        return {
          info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
          reason: '远端/未知 .cdslck 锁文件在等待确认期间已发生变化（归属或文件身份改变），已中止本次操作，请重新确认。',
        }
      }
    }

    const nonBashTargets = watchedNonBashTargets.get(exec)
    if (nonBashTargets && nonBashTargets.length > 0) {
      const currentLockTargets: CdslckBlockedTarget[] = []
      for (const target of nonBashTargets) {
        const currentCanonical = resolveCanonicalPathSync(target.rawPath, target.effectiveWorkdir)
        if (pendingByPath?.has(target.initialCanonical) && currentCanonical !== target.initialCanonical) {
          return {
            info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
            reason: `目标路径在等待确认期间发生符号链接改指（${target.rawPath} -> ${currentCanonical}），已中止本次操作，请重新确认。`,
          }
        }
        if (!isCdslckFilename(basename(currentCanonical)) && !isCdslckFilename(basename(target.rawPath))) continue
        let inspected
        try {
          inspected = inspectCdslckFileSync(currentCanonical)
        } catch {
          return {
            info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
            reason: `无法在执行前读取 .cdslck 锁文件（${currentCanonical}），已中止本次操作。`,
          }
        }
        if (inspected.status !== 'stale' && !(!inspected.exists && (inspected.reason === 'file_not_found' || inspected.reason === 'lock_file_absent')) && !isConfirmableCdslckStatusAndReason(inspected.status, inspected.reason)) {
          return {
            info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
            reason: `拒绝修改或删除活跃或不可读 .cdslck 锁文件（${currentCanonical}）。`,
          }
        }
        if (inspected.status === 'remote_host' || inspected.status === 'unknown') {
          currentLockTargets.push({
            path: inspected.path,
            status: inspected.status,
            host: inspected.parsed.host,
            pid: inspected.parsed.pid,
            user: inspected.parsed.user,
            reason: inspected.reason,
          })
        }
      }
      if (currentLockTargets.length > 0 && (!pendingLocks || !matchesConfirmedCdslckSnapshots(currentLockTargets, pendingLocks))) {
        return {
          info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
          reason: '目标 .cdslck 锁文件未经确认或已在等待期间发生变化，已中止本次操作，请重新确认。',
        }
      }
    }

    const sosTargets = watchedSosTargets.get(exec)
    if (sosTargets && sosTargets.length > 0) {
      const sosConfirmTargets: CdslckBlockedTarget[] = []
      for (const target of sosTargets) {
        const scan = inspectSosTargetLocksSync(target.rawPath, target.effectiveWorkdir)
        if (scan.alivePath) {
          return {
            info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
            reason: `拒绝在包含活跃 .cdslck 锁文件（${scan.alivePath}）的目标上执行 SOS 操作。`,
          }
        }
        if (scan.scanError) {
          return {
            info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
            reason: `SOS 目标锁扫描不完整（${scan.scanError}），为防遗漏活跃 .cdslck 锁文件已拒绝执行。`,
          }
        }
        sosConfirmTargets.push(...scan.confirmTargets)
      }
      const expectedSosLocks = confirmedSosCdslckSnapshots.get(exec)
      if (sosConfirmTargets.length > 0 && (!expectedSosLocks || !matchesConfirmedCdslckSnapshots(sosConfirmTargets, expectedSosLocks))) {
        return {
          info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
          reason: 'SOS 目标中的 .cdslck 锁文件未经确认或已在等待期间发生变化，已中止本次操作，请重新确认。',
        }
      }
    }

    return undefined
  }

  return {
    checkGuard,
    dispose() {
      offPre()
      offShellEnv?.()
      offAgentDisposed()
    },
  }
}
