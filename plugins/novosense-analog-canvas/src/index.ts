import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage } from 'node:http'
import { CanvasService, type WorkspaceAccess } from './host/canvas-service.ts'
import { codeOf } from './host/errors.ts'
import { registerRoutes, type WebServer } from './host/routes.ts'
import { registerTools, type ToolRegistry } from './host/tools.ts'

export const name = 'novosense-analog-canvas'
export const inject = ['webServer', 'connection', 'sessions', 'workingDirectory', 'tools']
export const provide = ['analogCanvas']

type Host = Context & WorkspaceAccess & {
  connection: { admit(req: IncomingMessage): unknown }
  tools: ToolRegistry
  webServer: WebServer
}

declare module '@deepseek-ai/cordis' {
  interface Context { analogCanvas: CanvasService }
}

export function apply(context: Context) {
  const ctx = context as Host
  const report = (error: unknown) => ctx.logger.warn(`${name}: ${codeOf(error)}`)
  const service = new CanvasService({
    sessions: ctx.sessions, workingDirectory: ctx.workingDirectory,
    get workspaceRegistry() { return ctx.get('workspaceRegistry') as WorkspaceAccess['workspaceRegistry'] },
    get subagents() { return ctx.get('subagents') as WorkspaceAccess['subagents'] },
  }, { report })
  ctx.effect(() => () => service.dispose())
  ctx.provide('analogCanvas', service)
  ctx.effect(() => registerTools(ctx.tools, service))
  ctx.inject(['connection.authentication'], provider => {
    const host = provider as Host
    host.effect(() => registerRoutes(host.webServer, service, req => {
      const verdict = host.connection.admit(req)
      return verdict !== null && typeof verdict === 'object' && !('rejection' in verdict) &&
        (verdict as { peer?: { principal?: { kind?: unknown } } }).peer?.principal?.kind === 'owner'
    }, report))
  })
}
