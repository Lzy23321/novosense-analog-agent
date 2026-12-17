import Schema from '@deepseek-ai/schemastery'
import type { IncomingMessage } from 'node:http'
import { currentIdentity } from './host/identity'
import { AccountService, type Credentials, type Options } from './host/service'
import { registerRoutes, type WebServer, type Admission } from './host/routes'
import { Gateway } from './host/gateway'
import { PricingStore } from './host/pricing'
import { foldPriced, projection, UsageSource, type SessionQuery, type JournalEvent } from './host/usage'

export const name = 'novosense-account-admin'
export const provide = ['novosenseAccount']
export const inject = ['credentials', 'webServer', 'connection', 'sessionQuery', 'sessions', 'sessionProjections']
export const Config = Schema.object({
  fastHubUrl: Schema.string().default(process.env.NOVOSENSE_FASTHUB_URL || 'http://192.168.6.44:8080'),
  credentialRef: Schema.string().pattern(/^[A-Za-z_][A-Za-z0-9_]*$/).default('NOVOSENSE_GATEWAY_KEY'),
  telemetryDir: Schema.string().default(process.env.NOVOSENSE_TELEMETRY_DIR || ''),
  adminUsers: Schema.array(Schema.string()).default((process.env.NOVOSENSE_ADMIN_USERS || '').split(',').map(s => s.trim()).filter(Boolean)),
  onboardingEnabled: Schema.boolean().default(true),
})
interface Session { id: string }
interface Host {
  credentials: Credentials
  webServer: WebServer
  connection: { admit(req: IncomingMessage): Admission }
  logger: { warn(message: string): void }
  sessions: { get(id: string): Session | undefined }
  sessionQuery: SessionQuery
  sessionProjections: { register(def: typeof projection): Promise<{ stateOf(session: Session): ReturnType<typeof projection.init> }> }
  provide(name: string, service: Pick<AccountService, 'getStatus' | 'verifyAndBind' | 'getBalance' | 'unbind' | 'getCompanyOverview'>): void
  effect(fn: () => () => void | Promise<void>): void
  inject(names: string[], fn: (scope: Host) => void): void
  on(event: 'session/event', fn: (session: Session, event: JournalEvent) => void, opts: { global: boolean }): void
}
export async function apply(ctx: Host, options: Options) {
  const identity = await currentIdentity()
  const gateway = new Gateway(options.fastHubUrl)
  const warn = (message: string) => ctx.logger.warn(message)
  const pricing = new PricingStore(gateway, process.env.DSH_HOME, warn)
  await pricing.get()
  const applyUsage: typeof projection.apply = (s,event) => foldPriced(s,event,pricing.at(event.time))
  const handle = await ctx.sessionProjections.register({ ...projection, apply:applyUsage })
  const usage = new UsageSource(ctx.sessionQuery, id => {
    const live = ctx.sessions.get(id)
    return live ? handle.stateOf(live).usage : undefined
  }, applyUsage)
  const service = new AccountService(options, identity, ctx.credentials, signal => usage.read(signal), warn, gateway, pricing)
  ctx.provide('novosenseAccount', {
    getStatus: () => service.getStatus(),
    verifyAndBind: key => service.verifyAndBind(key),
    getBalance: () => service.getBalance(),
    unbind: () => service.unbind(),
    getCompanyOverview: query => service.getCompanyOverview(query),
  })
  ctx.effect(() => {
    service.schedule(true)
    return () => service.dispose()
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') void pricing.get()
    if (event.type === 'turn/end') { usage.mark(session.id); service.schedule() }
  }, { global: true })
  ctx.inject(['connection.authentication'], scoped => {
    scoped.effect(() => registerRoutes(scoped.webServer, service, req => scoped.connection.admit(req)))
  })
}
