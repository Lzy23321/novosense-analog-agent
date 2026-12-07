import copy from '../locale/en.json'
import lightIcon from '../assets/favicon.svg?raw'
import darkIcon from '../assets/favicon-dark.svg?raw'

export const name = 'novosense-brand'
export const inject = ['webServer']
type Dispose = () => void
interface HostContext {
  effect(factory: () => Dispose): void
  webServer: {
    register(route: { kind: 'exact'; auth: 'anonymous'; path: string; resource(): Response }): Dispose
    tapIndex(transform: (html: string) => string): Dispose
  }
}

const icons = [
  { scheme: 'light', path: '/novosense-brand/favicon.svg', svg: lightIcon },
  { scheme: 'dark', path: '/novosense-brand/favicon-dark.svg', svg: darkIcon },
] as const

export function brandIndex(html: string): string {
  const links = icons.map(({ scheme, path }) =>
    `<link rel="icon" type="image/svg+xml" href="${path}" media="(prefers-color-scheme: ${scheme})">`).join('\n')
  // Preserve the manifest, apple-touch-icon, and DSH's boot scripts.
  return html.replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, head => head
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>\s*/gi, '')
    .replace(/<link\b(?=[^>]*\srel\s*=\s*(["'])icon\1)[^>]*>\s*/gi, '')
    .replace(/<\/head>/i, `<title>${copy.tabTitle}</title>\n${links}\n</head>`))
}

export function apply(ctx: HostContext): void {
  for (const { path, svg } of icons) {
    ctx.effect(() => ctx.webServer.register({
      auth: 'anonymous', kind: 'exact', path,
      // The DSH resource route enforces GET/HEAD and supplies HEAD without a body.
      resource: () => new Response(svg, { headers: {
        'content-type': 'image/svg+xml; charset=utf-8',
        'x-content-type-options': 'nosniff',
      } }),
    }))
  }
  ctx.effect(() => ctx.webServer.tapIndex(brandIndex))
}
