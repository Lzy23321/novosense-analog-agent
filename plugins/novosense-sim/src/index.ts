import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { OceanPool } from './ocean-pool.ts'
import { resolveUserSimDir } from './paths.ts'
import { createPdkNetlistTool, PdkNetlistService, type ClvCatalogLike } from './pdk-netlist.ts'
import { createSpectreTool, SpectreService } from './spectre.ts'

export const name = 'novosense-sim'
export const provide = ['novosenseSim']
export const inject = ['tools', 'systemPrompt', 'sandboxPolicy', 'workingDirectory']

interface SessionLike {
  readonly id: string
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
}

export interface NovosenseSimService {
  readonly userSimDir: string
  readonly spectre: SpectreService
  readonly oceanPool: OceanPool
  readonly pdkNetlist: PdkNetlistService
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    novosenseSim: NovosenseSimService
  }
}

export function apply(context: Context): void {
  const ctx = context as HostContext
  const userSimDir = resolveUserSimDir()
  const spectre = new SpectreService({ userSimDir })
  const oceanPool = new OceanPool({ userSimDir })
  const pdkNetlist = new PdkNetlistService({ userSimDir, oceanPool })

  const service: NovosenseSimService = { userSimDir, spectre, oceanPool, pdkNetlist }
  ctx.provide('novosenseSim', service)

  const grants = new WeakMap<SessionLike, () => void>()
  const sessionsById = new Map<string, SessionLike>()
  const pendingCleanups = new Set<Promise<void>>()

  const grantSession = (session: SessionLike): void => {
    sessionsById.set(session.id, session)
    if (process.platform === 'win32' || grants.has(session)) return
    try {
      grants.set(session, ctx.sandboxPolicy.registerWritableRoot(session, userSimDir))
    } catch (err) {
      ctx.logger.warn(`${name}: could not register writable sim root ${userSimDir}: ${String(err)}`)
    }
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

  const getWorkspaceDir = (sessionId: string): string => {
    const session = sessionsById.get(sessionId)
    if (session) {
      try {
        return ctx.workingDirectory.get(session)
      } catch {
        // Fall through to process cwd.
      }
    }
    return process.cwd()
  }

  ctx.effect(() => ctx.tools.register(createSpectreTool(spectre, getWorkspaceDir)))
  ctx.effect(() => ctx.tools.register(createPdkNetlistTool(pdkNetlist, sessionId => ({
    workspaceDir: getWorkspaceDir(sessionId),
    clvCatalog: ctx.get('clvCatalog') as ClvCatalogLike | undefined,
  }))))

  ctx.effect(() => ctx.systemPrompt.section({
    name,
    order: 126,
    interpolate: false,
    text: () => [
      `## Simulation Runtime (novosense-sim)`,
      `- Before writing netlists or running Spectre, load skill \`ns-spectre-run\` (keeps exploratory runs in single-point \`scratch\` mode without cluttering the workspace).`,
      `- For PDK transistors, call \`pdk_netlist_gen\` first to obtain CDF-computed \`as/ad/ps/pd\` and clamp checks instead of hand-writing bare MOS \`w/l\` lines.`,
      `- External writable hot-disk root: \`${userSimDir}\` (persists across bash commands; default \`python3\` includes \`numpy\`, \`matplotlib\`, \`Pillow\`, and \`virtuoso_bridge\`).`,
    ].join('\n'),
  }))

  ctx.effect(() => async () => {
    await Promise.allSettled([
      spectre.dispose(),
      oceanPool.dispose(),
      ...pendingCleanups,
    ])
  })
}

export { resolveUserSimDir, projectKey, generateRunId, allocateRunDir, resolveEdaEnvScript, buildEdaCommand } from './paths.ts'
export { Semaphore, killProcessGroup, spawnManaged } from './process.ts'
export { SpectreService, scanSpectreLog, writeJsonAtomic } from './spectre.ts'
export { OceanPool, resolveIdleTtlSec } from './ocean-pool.ts'
export { PdkNetlistService, parseSpiceNumber, detectClampedParams, extractInstanceLines } from './pdk-netlist.ts'
