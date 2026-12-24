import Schema from '@deepseek-ai/schemastery'
import type { IncomingMessage } from 'node:http'
import { DEFAULT_POLL_INTERVAL_MS, PLUGIN_ID } from './shared/constants'
import { resolvePaths, type Options } from './host/paths'
import { dir } from './host/files'
import { registerProviders, type SkillRegistry } from './host/provider'
import { registerRoutes, type Admission, type WebServer } from './host/routes'
import { SkillHub } from './host/workflow'

export const name = PLUGIN_ID
export const provide = ['novosenseSkillHub']
export const inject = ['skills', 'webServer', 'connection']
export const Config = Schema.object({
  sharedSkillsDir: Schema.string().default(''),
  submissionsDir: Schema.string().default(''),
  projectSkillsDir: Schema.string().default(''),
  pollIntervalMs: Schema.number().default(DEFAULT_POLL_INTERVAL_MS),
})
interface Session { header?: { cwd?: string } }
interface Host {
  skills: SkillRegistry
  webServer: WebServer
  connection: { admit(req: IncomingMessage): Admission }
  logger: { warn(msg: string): void }
  get(name: string): unknown
  provide(name: string, value: SkillHub): void
  effect(fn: () => () => void): void
  on(event: 'skills/change', fn: () => void, opts: { global: boolean }): () => void
  inject(names: string[], fn: (ctx: Host) => void): void
}
export function apply(ctx: Host, options: Options = {}) {
  const warn = (error: unknown) => ctx.logger.warn(PLUGIN_ID + ': ' + String(error))
  const service = new SkillHub(options, id => {
    const sessions = ctx.get('sessions') as { get(id: string): Session | undefined } | undefined
    const session = sessions?.get(id)
    if (!session) return
    const working = ctx.get('workingDirectory') as { get(session: Session): string | undefined } | undefined
    return working?.get(session) || session.header?.cwd
  })
  ctx.provide('novosenseSkillHub', service)
  ctx.effect(() => registerProviders(ctx.skills, service, warn))
  ctx.effect(() => ctx.on('skills/change', service.notify, { global: true }))
  ctx.inject(['connection.authentication'], scoped => {
    scoped.effect(() => registerRoutes(scoped.webServer, service, req => scoped.connection.admit(req), warn))
  })
  // DSH's native personal provider can immediately scan its private directory.
  return resolvePaths(options).then(p => dir(p.personal('global-personal'))).catch(warn)
}

