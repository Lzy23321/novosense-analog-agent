export const name = 'novosense-svg-preview'

type Dispose = () => void
interface PromptScope {
  effect(factory: () => Dispose): void
  systemPrompt: {
    section(definition: { name: string; order: number; interpolate: false; text: string }): Dispose
  }
}
interface HostContext {
  inject?(services: ['systemPrompt'], mount: (scope: PromptScope) => void): void
}

export const SVG_PREVIEW_PROMPT_TEXT =
  '前端会将 ```svg 围栏自动渲染为可缩放/导出的高清矢量图。讲解器件剖面、电路框图、信号流、时序图，以及其他任何配图比纯文字更直观的概念或原理场景时，即便用户未明说“画图”，均可主动输出简洁的 ```svg 辅助说明（优先于 ASCII 字符画）；简单问答跳过，勿冒充真实仿真结果或替代 Canvas/Virtuoso 改图。'

export function apply(ctx?: HostContext): void {
  ctx?.inject?.(['systemPrompt'], scope => {
    scope.effect(() => scope.systemPrompt.section({
      name: 'novosense-svg-preview:fence',
      order: 9890,
      interpolate: false,
      text: SVG_PREVIEW_PROMPT_TEXT,
    }))
  })
}
