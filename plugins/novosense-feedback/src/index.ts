import type { IncomingMessage } from 'node:http'
import Schema from '@deepseek-ai/schemastery'
import { PLUGIN_ID } from './shared/constants.ts'
import { currentIdentity } from './host/identity.ts'
import { registerRoutes, type Admission, type WebServer } from './host/routes.ts'
import { FeedbackService, type SessionQueryLike } from './host/service.ts'
import { registerDiagnoseSkillProvider, type SkillRegistry } from './host/skill-provider.ts'
import { registerFeedbackTools, type ToolRegistry } from './host/tools.ts'

export const name = PLUGIN_ID
export const provide = ['novosenseFeedback']
export const inject = ['webServer', 'connection', 'skills', 'tools', 'sessionQuery']

export const Config = Schema.object({})

interface HostContext {
  webServer: WebServer
  connection: { admit(req: IncomingMessage): Admission }
  skills: SkillRegistry
  tools: ToolRegistry
  sessionQuery: SessionQueryLike
  logger: { warn(message: string): void }
  effect(fn: () => (() => void) | void): () => void
  inject(names: string[], fn: (scope: HostContext) => void): void
  provide(name: string, value: unknown): void
}

export async function apply(ctx: HostContext) {
  const warn = (message: string) => ctx.logger.warn(PLUGIN_ID + ': ' + message)
  const identity = await currentIdentity(warn)

  // Production storage root comes strictly from launcher-controlled NOVOSENSE_FEEDBACK_DIR.
  const service = new FeedbackService(identity, {
    sessionQuery: ctx.sessionQuery,
    warn,
  })

  ctx.provide('novosenseFeedback', service)

  ctx.inject(['connection.authentication'], scoped => {
    scoped.effect(() =>
      registerRoutes(
        scoped.webServer,
        service,
        req => scoped.connection.admit(req),
        warn,
      ),
    )
  })

  ctx.effect(() => registerDiagnoseSkillProvider(ctx.skills, warn))
  ctx.effect(() => registerFeedbackTools(ctx.tools, service))
}
