import { userInfo } from 'node:os'
import { MaestroJobs } from './maestro-jobs.ts'
import { createMaestroTool } from './maestro-tool.ts'
import { SimulationJobs } from './sim-jobs.ts'
import { createEdaApiTool } from './eda-api.ts'
import { createBatchTool, createJobTool, jobTimeZoneProjection, type JobTimeZoneHandle } from './sim-job-tools.ts'
import { SimulationEnvironment } from './sim-environment.ts'
import { createEnvironmentTool } from './sim-environment-tool.ts'
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createVirtuosoPreflightTool } from './cellview-preflight.ts'
import { OceanPool } from './ocean-pool.ts'
import { createVirtuosoEnsureSessionTool, VirtuosoPool } from './virtuoso-pool.ts'
import { projectKey, resolveUserSimDir } from './paths.ts'
import { createPdkNetlistTool, PdkNetlistService, type ClvCatalogLike } from './pdk-netlist.ts'
import { createScreenshotTool } from './screenshot.ts'
import { createSpectreTool, resolveSpectreLimits, SpectreService } from './spectre.ts'
import {
  installReviewGuard,
  type ReviewHookContext,
} from './review/index.ts'
import {
  type BashApprovalHookContext,
  createVirtuosoCheckLocksTool,
  createVirtuosoCheckTool,
  createVirtuosoDismissDialogTool,
  createVirtuosoListInstancesTool,
  detectDirectVirtuosoCommand,
  dismissVirtuosoDialog,
  formatVirtuosoProbeMessage,
  installVirtuosoBashApprovalHook,
  probeVirtuosoConnection,
  resolveBridgePortFromEnv,
  resolveLocalSetupIlPath,
  VIRTUOSO_CHECK_META_KIND,
} from './virtuoso-guard.ts'

export const name = 'novosense-sim'
export const provide = ['novosenseSim']
export const inject = ['tools', 'systemPrompt', 'sandboxPolicy', 'workingDirectory', 'sessionProjections']

interface SessionLike {
  readonly id: string
  readonly workingDirectory?: { get(): string }
}

interface AgentLike {
  readonly session: SessionLike
}

type HostContext = Context & BashApprovalHookContext & ReviewHookContext & {
  sessionProjections: {
    register(projection: typeof jobTimeZoneProjection): Promise<JobTimeZoneHandle>
    register<S>(projection: { key: string; stateVersion: number; stateSchema: unknown; init(): S; apply(state: S, event: { type: string; data?: Record<string, unknown> }): S }): Promise<{ stateOf(session: SessionLike): S }>
  }
  tools: { register(tool: ToolDefinition): () => void }
  systemPrompt: {
    section(section: {
      name: string
      order: number
      interpolate: false
      text(): string
    }): () => void
  }
  sandboxPolicy: {
    registerWritableRoot(session: SessionLike, directory: string): () => void
  }
  workingDirectory: {
    get(session: SessionLike): string
  }
  on(event: 'agent/created', listener: (payload: { agent: AgentLike }) => void): () => void
  on(event: 'agent/disposed', listener: (payload: { agent: AgentLike }) => void): () => void
  on(event: 'session/event', listener: (session: SessionLike, event: { type: string }) => void, options: { global: true }): () => void
  on(event: 'session/disposed', listener: (session: SessionLike) => void, options: { global: true }): () => void
}

export interface NovosenseSimService {
  readonly userSimDir: string
  readonly vbCacheDir: string
  readonly spectre: SpectreService
  readonly jobs: SimulationJobs
  readonly oceanPool: OceanPool
  readonly pdkNetlist: PdkNetlistService
  readonly virtuosoPool: VirtuosoPool
  readonly environment: SimulationEnvironment
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    novosenseSim: NovosenseSimService
  }
}

export async function apply(context: Context): Promise<void> {
  const ctx = context as HostContext
  const timeZones = await ctx.sessionProjections.register(jobTimeZoneProjection)
  const userSimDir = resolveUserSimDir()
  const vbCacheDir = process.env.VB_CACHE_DIR?.trim() || join(userSimDir, 'vb-cache')
  mkdirSync(vbCacheDir, { recursive: true, mode: 0o700 })
  if (!process.env.VB_CACHE_DIR?.trim()) {
    process.env.VB_CACHE_DIR = vbCacheDir
  }
  const vbIpcTmpDir = join(vbCacheDir, 'ipc-tmp')
  mkdirSync(vbIpcTmpDir, { recursive: true, mode: 0o700 })
  if (!process.env.VB_REMOTE_SCRATCH_ROOT?.trim()) {
    process.env.VB_REMOTE_SCRATCH_ROOT = vbIpcTmpDir
  }

  const spectre = new SpectreService({ userSimDir, ...resolveSpectreLimits() })
  const oceanPool = new OceanPool({ userSimDir })
  const pdkNetlist = new PdkNetlistService({ userSimDir, oceanPool })
  const virtuosoPool = new VirtuosoPool()
  const environment = new SimulationEnvironment(userSimDir)

  const jobs = new SimulationJobs(userSimDir, spectre, environment)
  const maestro = new MaestroJobs(userSimDir, virtuosoPool, environment, () => jobs.start())
  jobs.maestro = maestro
  const service: NovosenseSimService = { jobs, userSimDir, vbCacheDir, spectre, oceanPool, pdkNetlist, virtuosoPool, environment }
  ctx.provide('novosenseSim', service)

  const grants = new WeakMap<SessionLike, () => void>()
  const sessionsById = new Map<string, SessionLike>()
  const pendingCleanups = new Set<Promise<void>>()

  const tryGetWorkspaceDir = (sessionId: string, live?: SessionLike): string | undefined => {
    const direct = live?.workingDirectory?.get()
    if (direct && isAbsolute(direct)) return direct
    const session = sessionsById.get(sessionId) ?? live
    if (!session) return undefined
    const workspace = ctx.workingDirectory.get(session)
    return workspace && isAbsolute(workspace) ? workspace : undefined
  }

  const getWorkspaceDir = (sessionId: string, live?: SessionLike): string => {
    try {
      const workspace = tryGetWorkspaceDir(sessionId, live)
      if (workspace) return workspace
    } catch (cause) {
      throw new Error('Could not resolve workspace for session ' + sessionId, { cause })
    }
    throw new Error('No workspace directory available for session ' + sessionId)
  }

  let reviewGuard: Awaited<ReturnType<typeof installReviewGuard>> | undefined
  const bashApprovalHook = installVirtuosoBashApprovalHook(ctx, {
    getWorkspaceDir: tryGetWorkspaceDir,
    extraGuard: exec => reviewGuard?.checkGuard(exec),
  })
  reviewGuard = await installReviewGuard(ctx, {
    userSimDir,
    vbCacheDir,
    getWorkspaceDir: tryGetWorkspaceDir,
    getUpstreamCdslckConfirmTargets: exec => bashApprovalHook.getPendingCdslckConfirmTargets(exec),
    markUpstreamCdslckPromptMerged: exec => bashApprovalHook.markCdslckPromptMerged(exec),
  })

  const grantSession = (session: SessionLike): void => {
    sessionsById.set(session.id, session)
    if (process.platform === 'win32' || grants.has(session)) return
    const roots = [join(userSimDir, 'scratch'), vbCacheDir]
    try {
      roots.push(join(userSimDir, projectKey(getWorkspaceDir(session.id, session))))
    } catch (err) {
      ctx.logger.warn(`${name}: could not resolve workspace for simulation access: ${String(err)}`)
    }
    const revokers: Array<() => void> = []
    for (const root of roots) {
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 })
        if (!lstatSync(root).isDirectory()) throw new Error('Expected a real directory')
        revokers.push(ctx.sandboxPolicy.registerWritableRoot(session, root))
      } catch (err) {
        ctx.logger.warn(`${name}: could not register writable sim directory ${root}: ${String(err)}`)
      }
    }
    grants.set(session, () => { for (const revoke of revokers) revoke() })
  }

  const releaseTurn = (session: SessionLike): void => {
    const cleanup = virtuosoPool.releaseSession(session.id)
      .catch(error => console.error('[novosense-sim] Virtuoso lease cleanup:', error))
      .finally(() => pendingCleanups.delete(cleanup))
    pendingCleanups.add(cleanup)
  }
  // DSH emits turn/end in finally, including aborted turns. Also clear an orphan at the next turn.
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end' || event.type === 'turn/start') releaseTurn(session)
  }, { global: true })
  ctx.on('session/disposed', releaseTurn, { global: true })

  const revokeSession = (session: SessionLike): void => {
    grants.get(session)?.()
    grants.delete(session)
    sessionsById.delete(session.id)
    releaseTurn(session)
    oceanPool.cancelSession(session.id)
    const cleanup = spectre.cancelSession(session.id).finally(() => pendingCleanups.delete(cleanup))
    pendingCleanups.add(cleanup)
  }

  ctx.on('agent/created', ({ agent }) => grantSession(agent.session))
  ctx.on('agent/disposed', ({ agent }) => revokeSession(agent.session))

  const sessions = ctx.get('sessions') as { list?(): SessionLike[]; values?(): Iterable<SessionLike> } | undefined
  const liveSessions = sessions?.list?.() ?? sessions?.values?.() ?? []
  for (const session of liveSessions) grantSession(session)

  ctx.effect(() => ctx.tools.register(createSpectreTool(spectre, getWorkspaceDir, jobs)))
  ctx.effect(() => ctx.tools.register(createPdkNetlistTool(pdkNetlist, (sessionId, session) => ({
    workspaceDir: getWorkspaceDir(sessionId, session),
    clvCatalog: ctx.get('clvCatalog') as ClvCatalogLike | undefined,
  }))))
  const getSessionInstanceIds = (sessionId: string) => virtuosoPool.getSessionInstanceIds(sessionId)
  ctx.effect(() => ctx.tools.register(createVirtuosoCheckTool({
    getWorkspaceDir,
    getSessionInstanceIds,
    resolveLaunchDir: async (sessionId, signal, session) => {
      const workspaceDir = getWorkspaceDir(sessionId, session)
      const clvCatalog = ctx.get('clvCatalog') as ClvCatalogLike | undefined
      try {
        const cdsLibPath = await pdkNetlist.resolveCdsLib(undefined, { sessionId, workspaceDir, clvCatalog, signal })
        return dirname(cdsLibPath)
      } catch {
        return workspaceDir
      }
    },
  })))
  ctx.effect(() => ctx.tools.register(createVirtuosoDismissDialogTool({ getWorkspaceDir, getSessionInstanceIds })))
  ctx.effect(() => ctx.tools.register(createVirtuosoListInstancesTool({ getWorkspaceDir })))
  ctx.effect(() => ctx.tools.register(createVirtuosoCheckLocksTool({ getWorkspaceDir })))
  ctx.effect(() => ctx.tools.register(createVirtuosoEnsureSessionTool({
    pool: virtuosoPool,
    getWorkspaceDir,
    resolveBoundCdsLib: async (sessionId, signal) => {
      const clvCatalog = ctx.get('clvCatalog') as ClvCatalogLike | undefined
      if (!clvCatalog) return undefined
      const status = await clvCatalog.getWorkspaceStatus({ sessionId, signal }, { discover: false, startIndex: false }) as { binding?: { cdsLibPath?: string }; warnings?: Array<{ code?: string }> }
      if (status.warnings?.some(w => w.code === 'unreadable')) return undefined
      return status.binding?.cdsLibPath
    },
  })))
  ctx.effect(() => ctx.tools.register(createVirtuosoPreflightTool({ getWorkspaceDir, getSessionInstanceIds })))
  ctx.effect(() => ctx.tools.register(createScreenshotTool(ctx, {
    userSimDir,
    getWorkspaceDir,
    getSessionInstanceIds: sessionId => virtuosoPool.getSessionInstanceIds(sessionId),
  })))

  ctx.effect(() => ctx.tools.register(createEnvironmentTool(environment, getSessionInstanceIds)))

  ctx.effect(() => ctx.tools.register(createBatchTool(jobs, getWorkspaceDir)))
  ctx.effect(() => ctx.tools.register(createJobTool(jobs, timeZones)))
  ctx.effect(() => ctx.tools.register(createMaestroTool(maestro, getWorkspaceDir)))
  ctx.effect(() => ctx.tools.register(createEdaApiTool(getSessionInstanceIds)))
  ctx.effect(() => ctx.systemPrompt.section({
    name,
    order: 126,
    interpolate: false,
    text: () => {
      const disabledSkills = new Set((process.env.NOVOSENSE_DISABLED_SKILLS ?? '').split(',').map(s => s.trim()).filter(Boolean))
      const hideSpectreSkillHint = process.env.NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS === '1' || disabledSkills.has('ns-spectre-run')
      const hideVirtuosoSkillHint = process.env.NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS === '1' || disabledSkills.has('ns-virtuoso-gui')
      return [
        `## 仿真运行环境（novosense-sim）`,
        `- 仅查集群、个人配额或评估仿真可行性时使用 sim_environment，不启动 Virtuoso 或投递作业。`,
        ...(hideSpectreSkillHint ? [] : [`- 编写独立 Spectre 网表或调用 \`spectre_run\` 前先加载 \`ns-spectre-run\` 技能。独立批量仿真使用 spectre_batch，进度和取消使用 sim_job。探索性仿真用单点 \`scratch\` 模式，不往工作区写入临时文件。`]),
        `- ${hideVirtuosoSkillHint ? '' : '操作 Maestro 或调用 `maestro_run` 前先加载 `ns-virtuoso-gui` 技能。'}已打开的 Maestro 编辑会话使用 maestro_run，未指定执行位置时按仿真规模自行选择，本机调试或集群分发均用 sim_job 跟踪。不得对同一批点再调用 qsub，回执待核实只查原 run_id。`,
        `- 需要实例化工艺 PDK 器件（MOS、BJT、电阻、电容、二极管、电感等）时，先调用 \`pdk_netlist_gen\` 触发完整 CDF 回调、检查参数钳位并导出真实 Spectre 网表行。凭记忆手写简化实例行容易漏掉 \`as/ad/ps/pd\`、分段、寄生参数或工艺最小尺寸钳位。`,
        `- 在 \`workspace-write\`、\`read-only\` 等受限沙盒模式下，启用 \`bwrap\` 后端时 \`bash\` 运行在独立 PID 命名空间内（\`workspace-write\` 为 \`--unshare-pid\` + 独立 \`--tmpfs /tmp\`，\`read-only\` 为 \`--unshare-pid\` + 只读根 \`/tmp\`；若回退为 Landlock 后端则不隔离 PID），此时 \`ps\`/\`pgrep\` 看不到宿主机 Virtuoso 进程，严禁用 \`ps\` 判断宿主机 Virtuoso 存活或 \`.cdslck\` 是否陈旧。「智能审查·流畅」（\`review-balanced\`）、「智能审查·严格」（\`review-strict\`）、「自动审查」（\`auto-review\`）和「完全权限」（\`full-access\`）模式不经过 \`bwrap\`。`,
        `- 所有权限模式下，跨命令传递或与宿主机 Virtuoso 共享的文件一律放在当前工作区或 \`$VB_REMOTE_SCRATCH_ROOT\`（\`${vbIpcTmpDir}\`），切勿依赖 \`/tmp\`。查 Bridge 实例一律用 \`virtuoso_list_instances\` / \`virtuoso_check_connection\`，查 \`.cdslck\` 归属一律用 \`virtuoso_check_locks\`，排查宿主机弹窗一律使用 \`virtuoso_check_connection\`。`,
        `- 外置可写热盘为 \`${userSimDir}\`。已配置 \`VB_CACHE_DIR\` 和 \`VB_REMOTE_SCRATCH_ROOT\`。默认 \`python3\` 含 \`numpy\`、\`matplotlib\`、\`Pillow\`、\`virtuoso_bridge\`。`,
        `- 仅当用户明确指名/要求操作用户已打开的桌面 Cadence Virtuoso GUI（原理图、符号、版图、Maestro、SOS）时，首次操作前调用一次 \`virtuoso_check_connection\`；用户未明确要求操作桌面 GUI 时绝不主动探测、打扰或附着桌面 GUI。同一实例后续正常时无需重复检查。Bridge 断开时严禁用 \`virtuoso -nograph\` 绕过。`,
        `- 默认走静默托管 Xvfb：无论桌面 GUI 未打开、状态未知（即使桌面已打开未挂 Bridge 的 Virtuoso）还是用户明确允许后台执行，一律直接调用一次 \`virtuoso_ensure_session\` 在独立 Xvfb 中启动或复用托管实例（绝不打扰或附着用户桌面 GUI）。本轮沿用返回的 \`instance_id\` 和端口，轮次结束后按空闲 TTL 与活跃仿真保护机制回收；多版本 Virtuoso / Cadence 环境可通过 \`eda_profile\` 切换。禁用或启动失败时说明原因和下一步，不要重试或自行启动。`,
        `- 存在多个 Virtuoso 实例且无法判断应连接哪一个时，调用 \`virtuoso_list_instances\` 列出候选项请用户选择 \`instance_id\`，后续操作沿用同一 ID。`,
        `- CIW 超时或报 \`IPC lane is busy\` 时，调用 \`virtuoso_check_connection\` 在宿主机读取阻塞的 X11 弹窗和对应的 \`CDS.log\`。确认弹窗后用 \`virtuoso_dismiss_dialog(window_id, expected_title, action, instance_id)\` 精准关窗，修复根因后继续。`,
        `- 编辑已有 CellView 前先调用 \`virtuoso_preflight_cellview\`。若已锁定或已在用户界面打开，只编辑自动创建的并排草稿，合并回原件前请工程师确认。`,
        `- 需要目视检查 Analog Canvas 导出的 SVG、Virtuoso 原理图或版图、ViVA 波形或桌面窗口时，直接调用 \`capture_screenshot\`，不要在 \`bash\` 中自行拼装 \`rsvg-convert\`、\`firefox\`、\`scrot\` 等截图命令。`,
      ].join('\n')
    },
  }))

  ctx.effect(() => {
    if (existsSync(join(process.env.DSH_HOME || join(userInfo().homedir, '.novalab/dsh'), 'simulation/jobs')))
      void maestro.start().catch(error => console.warn('[novosense-sim] 无法恢复任务', error))
    return async () => {
      reviewGuard?.dispose()
      bashApprovalHook.dispose()
      await maestro.dispose()
      await jobs.dispose()
      environment.dispose()
      for (const session of sessionsById.values()) grants.get(session)?.()
      sessionsById.clear()
      await Promise.allSettled([
        spectre.dispose(),
        oceanPool.dispose(),
        virtuosoPool.dispose(),
        ...pendingCleanups,
      ])
    }
  })
}

export { resolveUserSimDir, projectKey, generateRunId, allocateRunDir, resolveEdaEnvScript, buildEdaCommand } from './paths.ts'
export { Semaphore, killProcessGroup, spawnManaged } from './process.ts'
export { SpectreService, scanSpectreLog, writeJsonAtomic } from './spectre.ts'
export { OceanPool, resolveIdleTtlSec } from './ocean-pool.ts'
export { PdkNetlistService, parseSpiceNumber, detectClampedParams, extractInstanceLines } from './pdk-netlist.ts'
export {
  createVirtuosoCheckLocksTool,
  createVirtuosoCheckTool,
  createVirtuosoDismissDialogTool,
  createVirtuosoListInstancesTool,
  detectDirectVirtuosoCommand,
  dismissVirtuosoDialog,
  formatVirtuosoProbeMessage,
  installVirtuosoBashApprovalHook,
  probeVirtuosoConnection,
  resolveBridgePortFromEnv,
  resolveLocalSetupIlPath,
  VIRTUOSO_CHECK_META_KIND,
} from './virtuoso-guard.ts'
export {
  findCdsLibNear,
  listRegisteredVirtuosoInstances,
  readCurrentBootId,
  readProcStartTicks,
  resolveVirtuosoRegistryDir,
  selectVirtuosoInstance,
} from './virtuoso-registry.ts'
export {
  createVirtuosoEnsureSessionTool,
  DEFAULT_IDLE_TTL_SEC,
  hasActiveSimulationChild,
  inspectSimulationChildren,
  probeWorkerActivity,
  resolveVirtualDisplayServer,
  VirtuosoPool,
} from './virtuoso-pool.ts'
export {
  createVirtuosoPreflightTool,
  forkSideBySideCellView,
  preflightCellViewMutation,
  queryGuiCellViewState,
  resolveLibraryDirFromCdsLib,
  scanCellViewLocks,
  verifyOriginalUnchanged,
} from './cellview-preflight.ts'

export {
  installReviewGuard,
  extractToolActions,
  evaluatePolicy,
  judgeReviewAction,
  userIntentProjection,
  REVIEW_BALANCED_PRESET,
  REVIEW_STRICT_PRESET,
  REVIEW_MODE_ENV_KEY,
  APPROVED_TARGETS_ENV_KEY,
} from './review/index.ts'
