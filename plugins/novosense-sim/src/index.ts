import { lstatSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { createVirtuosoPreflightTool } from './cellview-preflight.ts'
import { OceanPool } from './ocean-pool.ts'
import { createVirtuosoEnsureSessionTool, VirtuosoPool } from './virtuoso-pool.ts'
import { projectKey, resolveUserSimDir } from './paths.ts'
import { createPdkNetlistTool, PdkNetlistService, type ClvCatalogLike } from './pdk-netlist.ts'
import { createScreenshotTool } from './screenshot.ts'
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
  ctx.effect(() => ctx.tools.register(createScreenshotTool(ctx, { userSimDir, getWorkspaceDir })))

  ctx.effect(() => ctx.systemPrompt.section({
    name,
    order: 126,
    interpolate: false,
    text: () => {
      const disabledSkills = new Set((process.env.NOVOSENSE_DISABLED_SKILLS ?? '').split(',').map(s => s.trim()).filter(Boolean))
      const hideSpectreSkillHint = process.env.NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS === '1' || disabledSkills.has('ns-spectre-run')
      return [
        `## 仿真运行环境（novosense-sim）`,
        ...(hideSpectreSkillHint ? [] : [`- 写网表或运行 Spectre 前先加载 \`ns-spectre-run\` 技能。探索性仿真用单点 \`scratch\` 模式，不往工作区写入临时文件。`]),
        `- 使用 PDK 晶体管时先调用 \`pdk_netlist_gen\`，获取 CDF 计算的 \`as/ad/ps/pd\` 和参数钳位检查结果，不要手写只有 \`w/l\` 的 MOS 实例。`,
        `- 首次操作 Cadence Virtuoso 图形界面（原理图、符号、版图、Maestro、SOS）前调用一次 \`virtuoso_check_connection\`。同一实例后续操作正常时无需逐步复查。Bridge 断开时严禁用 \`virtuoso -nograph\` 绕过。`,
        `- \`bash\` 在 \`bwrap\` 沙盒内运行：每条命令都有独立的临时 \`/tmp\`（\`--tmpfs /tmp\`）；\`/proc\` 也被隔离（\`--unshare-pid\`），\`ps\` 和 \`virtuoso-bridge inspect-dialogs\` 看不到宿主机上的 Virtuoso 进程号。`,
        `- 跨命令传递或由原生 SKILL（\`execute_skill\`）写出的文件，放在当前工作区或 \`$VB_REMOTE_SCRATCH_ROOT\`（\`${vbIpcTmpDir}\`）与宿主机 Virtuoso 共享，切勿放在 \`/tmp\`。外置可写热盘：\`${userSimDir}\`。已配置 \`VB_CACHE_DIR\` 和 \`VB_REMOTE_SCRATCH_ROOT\`；默认 \`python3\` 含 \`numpy\`、\`matplotlib\`、\`Pillow\`、\`virtuoso_bridge\`。`,
        `- 多个实例无法区分时，调用 \`virtuoso_list_instances\`，请用户选择 \`instance_id\`。检查连接和关闭弹窗时沿用同一 ID。`,
        `- 若用户未打开目标 \`cds.lib\` 对应的 Virtuoso 界面，调用 \`virtuoso_ensure_session\`。它优先复用匹配的用户界面，否则在独立 Xvfb 中启动托管实例，空闲后自动退出。`,
        `- 编辑已有 CellView 前先调用 \`virtuoso_preflight_cellview\`。若已锁定或已在用户界面打开，只编辑自动创建的并排草稿，合并回原件前请工程师确认。`,
        `- CIW 超时或报告 \`IPC lane is busy\` 时，调用 \`virtuoso_check_connection\` 在宿主机读取阻塞的 X11 弹窗和该实例的 CDS.log，再用 \`virtuoso_dismiss_dialog(window_id, expected_title, action, instance_id)\` 关闭阻塞弹窗，修复根因后自主继续。`,
        `- 需要目视检查 Analog Canvas 导出的 SVG、Virtuoso 原理图或版图、ViVA 波形或桌面窗口时，直接调用 \`capture_screenshot\`，不要在 \`bash\` 中自行拼装 \`rsvg-convert\`、\`firefox\`、\`scrot\` 等截图命令。`,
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
