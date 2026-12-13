import { lstatSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { createVirtuosoPreflightTool } from './cellview-preflight.ts'
import { OceanPool } from './ocean-pool.ts'
import { createVirtuosoEnsureSessionTool, VirtuosoPool } from './virtuoso-pool.ts'
import { projectKey, resolveUserSimDir } from './paths.ts'
import { createPdkNetlistTool, PdkNetlistService, type ClvCatalogLike } from './pdk-netlist.ts'
import { createSpectreTool, resolveSpectreLimits, SpectreService } from './spectre.ts'
import {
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
export const inject = ['tools', 'systemPrompt', 'sandboxPolicy', 'workingDirectory']

interface SessionLike {
  readonly id: string
  readonly workingDirectory?: { get(): string }
}

interface AgentLike {
  readonly session: SessionLike
}

type HostContext = Context & {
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
  on(
    event: 'tools/pre-execute',
    listener: (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>,
  ): () => void
}

export interface NovosenseSimService {
  readonly userSimDir: string
  readonly vbCacheDir: string
  readonly spectre: SpectreService
  readonly oceanPool: OceanPool
  readonly pdkNetlist: PdkNetlistService
  readonly virtuosoPool: VirtuosoPool
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    novosenseSim: NovosenseSimService
  }
}

export function apply(context: Context): void {
  const ctx = context as HostContext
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

  const service: NovosenseSimService = { userSimDir, vbCacheDir, spectre, oceanPool, pdkNetlist, virtuosoPool }
  ctx.provide('novosenseSim', service)

  const grants = new WeakMap<SessionLike, () => void>()
  const sessionsById = new Map<string, SessionLike>()
  const pendingCleanups = new Set<Promise<void>>()
  const bashApprovalHook = installVirtuosoBashApprovalHook(ctx)

  const getWorkspaceDir = (sessionId: string, live?: SessionLike): string => {
    try {
      const direct = live?.workingDirectory?.get()
      if (direct && isAbsolute(direct)) return direct
      const session = sessionsById.get(sessionId) ?? live
      if (session) {
        const workspace = ctx.workingDirectory.get(session)
        if (workspace && isAbsolute(workspace)) return workspace
      }
    } catch (cause) {
      throw new Error('Could not resolve workspace for session ' + sessionId, { cause })
    }
    throw new Error('No workspace directory available for session ' + sessionId)
  }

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

  const revokeSession = (session: SessionLike): void => {
    grants.get(session)?.()
    grants.delete(session)
    sessionsById.delete(session.id)
    oceanPool.cancelSession(session.id)
    const cleanup = spectre.cancelSession(session.id).finally(() => pendingCleanups.delete(cleanup))
    pendingCleanups.add(cleanup)
  }

  ctx.on('agent/created', ({ agent }) => grantSession(agent.session))
  ctx.on('agent/disposed', ({ agent }) => revokeSession(agent.session))

  const sessions = ctx.get('sessions') as { list?(): SessionLike[]; values?(): Iterable<SessionLike> } | undefined
  const liveSessions = sessions?.list?.() ?? sessions?.values?.() ?? []
  for (const session of liveSessions) grantSession(session)

  ctx.effect(() => ctx.tools.register(createSpectreTool(spectre, getWorkspaceDir)))
  ctx.effect(() => ctx.tools.register(createPdkNetlistTool(pdkNetlist, (sessionId, session) => ({
    workspaceDir: getWorkspaceDir(sessionId, session),
    clvCatalog: ctx.get('clvCatalog') as ClvCatalogLike | undefined,
  }))))
  ctx.effect(() => ctx.tools.register(createVirtuosoCheckTool({
    getWorkspaceDir,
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
  ctx.effect(() => ctx.tools.register(createVirtuosoDismissDialogTool({ getWorkspaceDir })))
  ctx.effect(() => ctx.tools.register(createVirtuosoListInstancesTool({ getWorkspaceDir })))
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
  ctx.effect(() => ctx.tools.register(createVirtuosoPreflightTool({ getWorkspaceDir })))

  ctx.effect(() => ctx.systemPrompt.section({
    name,
    order: 126,
    interpolate: false,
    text: () => {
      const disabledSkills = new Set((process.env.NOVOSENSE_DISABLED_SKILLS ?? '').split(',').map(s => s.trim()).filter(Boolean))
      const hideSpectreSkillHint = process.env.NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS === '1' || disabledSkills.has('ns-spectre-run')
      return [
      `## Simulation Runtime (novosense-sim)`,
      ...(hideSpectreSkillHint ? [] : [`- Before writing netlists or running Spectre, load skill \`ns-spectre-run\` (keeps exploratory runs in single-point \`scratch\` mode without cluttering the workspace).`]),
      `- For PDK transistors, call \`pdk_netlist_gen\` first to obtain CDF-computed \`as/ad/ps/pd\` and clamp checks instead of hand-writing bare MOS \`w/l\` lines.`,
      `- Before the first live Cadence Virtuoso GUI operation (schematic/symbol/layout/Maestro/SOS), call \`virtuoso_check_connection\` once; while subsequent GUI operations on the same instance succeed, do not re-check on every step. Never bypass a disconnected Bridge with raw \`virtuoso -nograph\`.`,
      `- Sandbox vs. Host boundary: \`bash\` runs inside an isolated \`bwrap\` sandbox with a per-command ephemeral \`/tmp\` (\`--tmpfs /tmp\`) and isolated \`/proc\` (\`--unshare-pid\`, so host Virtuoso PIDs are NOT visible to \`ps\` or \`virtuoso-bridge inspect-dialogs\`).`,
      `- Shared file exchange with host Virtuoso: store cross-command files or files written by raw SKILL (\`execute_skill\`) in the current workspace or \`$VB_REMOTE_SCRATCH_ROOT\` (\`${vbIpcTmpDir}\`), never in \`/tmp\`. External writable storage: \`${userSimDir}\` (\`VB_CACHE_DIR\` and \`VB_REMOTE_SCRATCH_ROOT\` are preconfigured; default \`python3\` includes \`numpy\`, \`matplotlib\`, \`Pillow\`, and \`virtuoso_bridge\`).`,
      `- If multiple instances are ambiguous, use \`virtuoso_list_instances\` and ask the user to select an \`instance_id\`. Reuse the same ID for checks and dialog dismissal.`,
      `- If no user Virtuoso GUI is open for the target \`cds.lib\`, call \`virtuoso_ensure_session\` (reuses matching user GUI first, otherwise spawns an isolated managed Xvfb Virtuoso that retires when idle).`,
      `- Before editing an existing CellView, call \`virtuoso_preflight_cellview\`; if locked or open in user GUI, operate on the auto-created side-by-side draft and ask the engineer to confirm merging back.`,
      `- Host-side dialog self-healing: when CIW times out or reports \`IPC lane is busy\`, call \`virtuoso_check_connection\` (runs on the host to read blocking X11 dialogs + the instance's CDS.log), then call \`virtuoso_dismiss_dialog(window_id, expected_title, action, instance_id)\` to close the blocking Virtuoso dialog, fix the root cause, and continue autonomously.`,
      ].join('\n')
    },
  }))

  ctx.effect(() => async () => {
    bashApprovalHook.dispose()
    for (const session of sessionsById.values()) grants.get(session)?.()
    sessionsById.clear()
    await Promise.allSettled([
      spectre.dispose(),
      oceanPool.dispose(),
      virtuosoPool.dispose(),
      ...pendingCleanups,
    ])
  })
}

export { resolveUserSimDir, projectKey, generateRunId, allocateRunDir, resolveEdaEnvScript, buildEdaCommand } from './paths.ts'
export { Semaphore, killProcessGroup, spawnManaged } from './process.ts'
export { SpectreService, scanSpectreLog, writeJsonAtomic } from './spectre.ts'
export { OceanPool, resolveIdleTtlSec } from './ocean-pool.ts'
export { PdkNetlistService, parseSpiceNumber, detectClampedParams, extractInstanceLines } from './pdk-netlist.ts'
export {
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
  hasActiveSimulationChild,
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
