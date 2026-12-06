import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage } from 'node:http'
import { registerAgentTool, type ToolRegistry } from './host/agent-tool.ts'
import { createBindingStore, type StorageDomain } from './host/binding-store.ts'
import { ClvCatalog, type WorkspaceHost } from './host/catalog-service.ts'
import { ClvIndex } from './host/clv-index.ts'
import { registerRoutes, type WebServer } from './host/routes.ts'

export const name = 'novosense-design-library'
export const provide = ['clvCatalog']
export const inject = ['webServer', 'sessions', 'connection', 'tools', 'systemPrompt']

interface PromptContext { session?: { id: string }; signal?: AbortSignal }
interface PromptSections { sections: { name: string; text: string; retire?: boolean }[] }

type HostContext = Context & WorkspaceHost & {
  webServer: WebServer
  connection: { admit(req: IncomingMessage): unknown }
  tools: ToolRegistry
  storageDomain?: StorageDomain
  profileContext?: { dir: string }
  systemPrompt: {
    section(section: {
      name: string; order: number; interpolate: false; text(context: PromptContext): string
    }): () => void
  }
  on(event: 'system-prompt/assemble', callback: (
    assembly: PromptSections, context: PromptContext, next: () => Promise<PromptSections>
  ) => Promise<PromptSections>): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    clvCatalog: ClvCatalog
  }
}

export function apply(context: Context): void {
  const ctx = context as HostContext
  const report = (error: unknown) => ctx.logger.warn(name + ': ' + String(error))
  const catalog = new ClvCatalog(
    {
      sessions: ctx.sessions,
      get workingDirectory() { return ctx.get('workingDirectory') as WorkspaceHost['workingDirectory'] },
      get workspaceRegistry() { return ctx.get('workspaceRegistry') as WorkspaceHost['workspaceRegistry'] },
      get sessionPersistence() { return ctx.get('sessionPersistence') as WorkspaceHost['sessionPersistence'] },
    },
    createBindingStore(() => ctx.get('storageDomain') as StorageDomain | undefined, (ctx.get('profileContext') as HostContext['profileContext'])?.dir),
    new ClvIndex({ onError: report }),
  )
  ctx.effect(() => () => catalog.dispose())
  ctx.provide('clvCatalog', catalog)
  ctx.effect(() => registerAgentTool(ctx.tools, catalog))
  ctx.effect(() => ctx.systemPrompt.section({
    name, order: 125, interpolate: false, text: () => '',
  }))
  // The DSH section callback is synchronous. The assembly seam lets the
  // registered contribution read cold bindings without synchronous disk I/O.
  ctx.on('system-prompt/assemble', async (_assembly, prompt, next) => {
    const presentation = await next()
    const section = presentation.sections.find(entry => entry.name === name && !entry.retire)
    if (!section || !prompt.session) return presentation
    try {
      section.text = await catalog.getSystemPromptSummary({ sessionId: prompt.session.id, signal: prompt.signal })
    } catch (error) {
      prompt.signal?.throwIfAborted()
      report(error)
    }
    return presentation
  })

  // Better Sidebar's anonymous route uses the same native admission; the
  // nested authentication provider is required by Cordis for connection.admit.
  ctx.inject(['connection.authentication'], provider => {
    const host = provider as HostContext
    host.effect(() => registerRoutes(host.webServer, catalog, req => {
      const verdict = host.connection.admit(req)
      return !(verdict !== null && typeof verdict === 'object' && 'rejection' in verdict)
    }, report))
  })
}
