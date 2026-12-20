import { pluginId } from './shared'
import type { Catalog } from './host/context'
import { polish, type Services } from './host/polish'
import { registerRoutes, type ServerContext } from './host/routes'

export const name = pluginId
export const inject = ['webServer', 'llm', 'sessions', 'agents', 'agentDefaultModel']

interface Host extends ServerContext, Services {
  inject(keys: string[], apply: (scope: Host) => void): void
  effect(start: () => () => void): void
  clvCatalog: Catalog
}
export function apply(ctx: Host) {
  let catalog: Catalog | undefined
  ctx.inject(['clvCatalog'], scope => {
    scope.effect(() => {
      catalog = scope.clvCatalog
      return () => { catalog = undefined }
    })
  })
  ctx.effect(() => registerRoutes(ctx, (data, signal) => polish(ctx, data, signal, catalog)))
}
