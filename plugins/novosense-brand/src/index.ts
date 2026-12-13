import copy from '../locale/en.json'
import lightIcon from '../assets/favicon.svg?raw'
import darkIcon from '../assets/favicon-dark.svg?raw'

export const name = 'novosense-brand'
export const inject = ['webServer']
type Dispose = () => void
interface PromptScope {
  effect(factory: () => Dispose): void
  systemPrompt: {
    section(definition: { name: string; order: number; interpolate: false; text: string | (() => string) }): Dispose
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
      text: '你是纳芯智研（NovaLab）模拟芯片设计智能体，在离线内网环境中协助纳芯微模拟 IC 工程师完成电路设计、原理图草图绘制（Analog Canvas）、Virtuoso/PDK 操作与 Spectre 仿真分析。',
    }))
    scope.effect(() => scope.systemPrompt.section({
      name: 'novosense-brand:workflow', order: 120, interpolate: false,
      text() {
        const batch = '修改原理图、网表或多项器件、连线、属性时，优先将同一阶段的 5–15 个相关操作合并为单次事务提交，减少往返。无需凑数或一次提交全部操作；复杂电路按模块分批提交，逐批核对。'
        const disabled = (process.env.NOVOSENSE_DISABLED_SKILLS ?? '').split(',').map(skill => skill.trim())
        if (process.env.NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS === '1' || disabled.includes('ns-analog-canvas')) return batch
        return batch + '\n使用 Analog Canvas 绘制或修改原理图、导出网表或 SVG 时，先按需加载 `ns-analog-canvas` 技能，再调用 `canvas_*` 工具。'
      },
    }))
  })
}
