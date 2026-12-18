import copy from '../locale/en.json'
import lightIcon from '../assets/favicon.svg?raw'
import darkIcon from '../assets/favicon-dark.svg?raw'

export const name = 'novosense-brand'
export const inject = ['webServer']
type Dispose = () => void
interface PromptPresentation {
  sections: { name: string; text: string; interpolate?: boolean; complete?: boolean; retire?: boolean }[]
}
interface PromptScope {
  on(event: 'system-prompt/assemble', callback: (
    assembly: PromptPresentation, context: unknown, next: () => Promise<PromptPresentation>
  ) => Promise<PromptPresentation>): Dispose
  effect(factory: () => Dispose): void
  systemPrompt: {
    section(definition: { name: string; order: number; interpolate: false; text: string }): Dispose
  }
}
interface HostContext {
  inject?(services: ['systemPrompt'], mount: (scope: PromptScope) => void): void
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
  ctx.inject?.(['systemPrompt'], scope => {
    scope.effect(() => scope.systemPrompt.section({
      name: 'harness:identity', order: -1000, interpolate: false,
      text: '你是纳芯智研（NovaLab）芯片设计智能体，在离线内网环境中协助纳芯微芯片工程师完成电路架构与器件设计、仿真与验证分析、EDA 流程自动化、工程脚本编写及技术文档整理等工作。',
    }))
    // The preset's scoped persona wins over global sections. Localize only its stock template before interpolation.
    scope.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const presentation = await next()
      const prefix = presentation.sections.find(section => section.name === 'deployment:persona-prefix')
      if (prefix && !prefix.retire && !prefix.complete && prefix.interpolate !== false &&
          prefix.text === 'You are a coding agent powered by the {{model}} model.') {
        prefix.text = '当前由 {{model}} 模型提供推理支持。'
      }
      return presentation
    })
  })
}
