import { readFileSync, writeFileSync, rmSync, cpSync } from 'node:fs'

// Line ranges refer exclusively to the verified git archive (never a mutable checkout).
function edit(file, cuts, transform = s => s) {
  const lines = readFileSync(file, 'utf8').split('\n')
  for (const range of cuts.split(' ').filter(Boolean)) {
    const [start, end = start] = range.split('-').map(Number)
    if (!start || end > lines.length) throw Error(file + ': ' + range)
    lines.fill(null, start - 1, end)
  }
  writeFileSync(file, transform(lines.filter(line => line !== null).join('\n')))
}
const client = (name, ...args) => edit('src/client/' + name, ...args)
const drop = paths => paths.split(' ').forEach(file => rmSync('src/' + file, { recursive: true }))

// Remove registries, guard repair, validation, subtree walkers and side effects together.
client('blocks/render-node.tsx', '29 36 41-42 44 294 409 422-425 430-431 650 654', s => s.replace('QuizNode, ', ''))
client('blocks/advanced.tsx', '620-697')
client('blocks/forms.tsx', '12 107-108', s => s.replace(/        \|\| isDatePickerValueValid.*/, '      return true').replaceAll('quizRetry','retryAnswers'))
client('submission-registry.ts', '3 32 113 115 120 170-172 203', s => s.replace(/return member\?\.kind !== 'field' \|\| member.fieldType.*/, 'return true'))
client('conditions.ts', '164-166')
client('walk-spec.ts', '28-30')
client('computed.ts', '46', s => s.replace(", 'carousel'", ''))
client('GenuiBlock.tsx', '17 25 27 114 117-122 147-148 156-157 275-283 295-299', s => s
  .replaceAll('trackedAction','onAction').replace(', datePickers','')
  .replace(" || node.type === 'map' || node.type === 'date-picker'", ''))
client('GenuiBlock.module.css', '996-998 2408-2437 2445-2522', s => s
  .replace('.gradeExp,', '.gradeExp { white-space: pre-line; }')
  .replace('.quizOpt:focus-visible, ', '').replace('.quizRetry:focus-visible', '.submit:focus-visible'))
client('genui-runtime/schema.ts', '71-72 178-181 264-271 375 381-388 470 475 484 490-493')
client('genui-runtime/normalize.ts', '213 256-262 264', s => s
  .replace(/: type === 'map'.* : undefined/, ': undefined').replace(" || type === 'carousel'", ''))
client('genui-runtime/limits.ts', '', s => s.replace(/^  max(?:Map|Quiz|Carousel|Social|XPost|LinkedIn).*\n/gm,''))
client('guard.ts', '37-38 163-164 400-408 460-495 609-619 940 966-976 1027-1050 1486-1518 1791 2125 2128-2129 2138-2140 2449-2476 2583-2586 2746-2770 2788-2790 2806-2809', s => s
  .replace('DATE_PICKER_MODES, ', '').replaceAll("case 'schedule': ", '')
  .replaceAll(" || v.type === 'carousel'", '').replace(" case 'carousel':", '')
  .replace(/(?:v\.)?type === 'carousel'.*? : v.items/g, 'v.items')
  .replace(/; carouselCaps\?: boolean|, carouselCaps: true| \/ carousel ≤ \$\{GENUI_LIMITS.maxCarouselItems\}/g, '')
  .replace("} else if (node.type === 'image-group'", "if (node.type === 'image-group'")
  .replace('if (s.toLowerCase().includes', String.raw`if (/(?:image|https?|ftp):|[\\<>]|\/\//i.test(s) || s.toLowerCase().includes`)
  .replace('const s = sanitizeEChartOption(val,', "if (/^(?:image|link|sublink|icon|extraCssText|__proto__|constructor|prototype)$/i.test(key)) continue\n    const s = sanitizeEChartOption(val,"))
// Gantt shares ISO dates and axis scaling with the removed personal calendar.
client('date-picker.ts', '', s => s.split('\n').slice(0,7).join('\n'))
client('schedule-data.ts', '354 357-374 526 529-549', s => s.replace(', SCHEDULE_VIEWS', '').replaceAll('schedule events','Gantt events'))
for (const lang of ['zh','en']) client('i18n/'+lang+'.ts', '', s => s.replaceAll('quizRetry','retryAnswers')
  .replace(/^\s*'(?:map\.|ach\w*\.|social\.|tpl\.|panel\.|block\.(?:quiz|datePicker|schedule|carousel)).*$/gmi,''))
client('genui-runtime/value-utils.ts', '26-45', s => s + String.raw`
export function safeHref() { return undefined }
export function safeMediaSrc(value: unknown) {
  return typeof value === 'string' && value.length <= 524288 &&
    /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(value) ? value : undefined
}
`)
client('primitive-adapter.ts', '', () => "export * from './standalone/primitive-adapter.tsx'\n")
drop('plugin/dsh-go-compiler.ts plugin/dsh-go-native.ts plugin/dsh-go-view.ts plugin/dsh-go-types.ts plugin/dsh-go-submission.ts')
drop('client/achievements.ts client/achievement-store.ts client/achievement-toast.tsx client/examples client/asset-maplibre.ts client/map-config.ts client/map-worker-ownership.ts client/map-core.ts client/map-lazy.ts client/map-data.ts client/maplibre-resources.ts client/social-text.ts client/templates.ts client/gallery.ts client/artifact client/dom-fence.tsx client/svg-fence.tsx')
drop('client/blocks/map.tsx client/blocks/social-post.tsx client/blocks/carousel.tsx client/blocks/schedule.tsx client/blocks/date-picker.tsx')
for (const file of ['map','social-post','schedule','date-picker']) drop('client/blocks/'+file+'.module.css')

edit('src/plugin/tool.ts', '32-33 205-276 279-285 461-462', s => s
  .replace(/  'Validate the JSON body.*/, "  '校验交互图表、表格、表单或 3D 视图的 dsh-ui JSON 规范（纯校验不渲染）。复杂 dsh-ui 围栏输出前将完整 JSON 字符串传给 spec，按诊断修正通过后逐字使用 validated_json。'")
  .replace("const SPEC_SIZE_GUIDANCE = ' Keep table cells short. Put long explanations in prose and split large independent sections into separate calls. Keep linked controls together.'",
           "const SPEC_SIZE_GUIDANCE = '单元格保持简短，长解释写在正文，大型独立模块拆成多个围栏，联动控件放在同一块内。'"))
edit('src/plugin/index.ts', '33-34 129-193 221-254', s => {
  const start = s.indexOf('  installDshGoNative(')
  const end = s.indexOf('  installFenceFeedback(')
  if (start < 0 || end <= start) throw Error('Host registration changed')
  return (s.slice(0,start) + `
  const { fenceSection = 'minimal', fenceFeedback = true } = config ?? {}
  if (fenceSection !== false) ctx.systemPrompt.section({
    name: 'genui:fence', order: ctx.systemPrompt.getSectionOrder('STRUCTURED_OUTPUT'),
    interpolate: false, text: '涉及多组数据对比、工程指标表、参数调节趋势（滑块）、流程图、3D 器件/版图示意、交互表单，以及其他适合用交互图表或可视化卡片辅助解释的场景时，即便用户未明说“画图”，只要比纯文字更直观，均可主动按需读取 genui 技能并用 dsh-ui 围栏呈现；简单问答或只需源码时跳过。'
  })
  installFenceFeedback(ctx, fenceFeedback, false)
  ctx.inject(['tools'], scope => {
    scope.effect(() => scope.tools.register(createValidateDshUiTool(fenceSection !== false)))
  })
` + s.slice(s.indexOf("  ctx.inject(['skills']", end))).replace("import { Context }","import type { Context }")
    .replace('createRenderUiTool, ', '')
})
// Keep the production IIFEs and upstream CSS Modules. Use the standalone React
// primitives and mount the generated styles within the client lifecycle.
edit('tsdown.config.ts','84-187 202-261 299-327 381-382', s => s
  .replace("  libConfig,", "  libConfig, clientConfig,")
  .replace('twitterTextPlugin(), ', '').replace(', maplibreResourcesPlugin()', '')
  .replace(/.*maplibre.*\n/g, line => line.includes('function assetConfig') ? line.replace(" | 'maplibre'", '') : '')
  .replace("deps: { alwaysBundle: TWITTER_TEXT_PACKAGES },", "deps: { alwaysBundle: () => true }, minify: true,")
  .replace('plugins: [twitterTextPlugin()],','')
  .replace(/        `if \(typeof document[\s\S]+?        '}',/, "        'genuiStyles.push([tagId,css]);',")
  .replace('intro: \'var module', 'intro: \'var genuiStyles = []; var module'))
cpSync(new URL('./client.tsx', import.meta.url), 'src/client/index.tsx')
cpSync(new URL('./visual.tsx', import.meta.url), 'src/client/blocks/visual.tsx')
drop('client/blocks/visual-document.ts')
for (const lang of ['zh','en']) client('i18n/'+lang+'.ts', '', s => s.replace("'action.inline':", "'offline.sendFailed': '"+(lang==='zh'?'发送失败，请重试':'Send failed. Try again')+"',\n  'action.inline':"))
client('mermaid-core.ts', '', s => s
  .replace('export async function renderMermaid(code: string, target?: HTMLElement): Promise<string> {', match => match + String.raw`
  if (/(?:%%\{|^\s*---|^\s*(?:click|style|classDef|linkStyle)\b|\b(?:href|img)\b|@import|url\s*\(|https?:|\/\/|[<\\&])/im.test(code.replace(/<br\s*\/?>|<[-=.]+/gi, ''))) throw Error('Offline Mermaid')
`))
client('genui-runtime/diagnostics.ts', '115-116', s => s.replace(" || type === 'carousel'", '').replace(/const items = type === 'carousel'.*/, 'const items = value.items'))
client('blocks/gallery.module.css', '33-39 64-69 104-106')
edit('src/plugin/inline-content-diagnostic.ts', '52-55 164-171')
// The normal turn-stopping fence correction remains. Delegate empty-stream
// retries to DSH instead of importing another copy of the host LLM runtime.
edit('src/plugin/fence-feedback.ts', '366-426 689-694')
client('asset-loader.ts','', s => s.replace(" | 'maplibre'", '').replace(/let embeddedAssetBase[\s\S]*?\n}\n/, '')
  .replace(/  if \(embeddedAssetBase.*/, "  if (!/^(?:mermaid|three|echarts-core|echarts-full|icons)\\.js$/.test(file)) throw Error('Unknown asset')"))
client('asset-script.ts','', s => s.replace('script.src = src','script.src = new URL(src, window.location.origin).href'))
client('i18n/index.ts','', s => s.replace('locale.getLocale?.().active', 'locale.getSnapshot?.().active ?? locale.getLocale?.().active'))
edit('src/plugin/index.ts', '', s => s.replace("kind: 'prefix', path:", "kind: 'prefix', auth: 'anonymous', path:"))
client('guard.ts', '', s => s.replaceAll('an http(s) or relative media URL','an inline base64 raster image'))
// WebGL2 can be unavailable on a remote desktop. Avoid throwing from the
// engine constructor (which logs an error before the block can fall back).
client('scene3d-core.ts', '', s => s.replace('const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })', `
  const surface = document.createElement('canvas')
  const context = surface.getContext('webgl2', { antialias: true, alpha: true })
  const renderer = context
    ? new THREE.WebGLRenderer({ canvas: surface, context, antialias: true, alpha: true })
    : new (await import('three/addons/renderers/SVGRenderer.js')).SVGRenderer()
  renderer.domElement.style.touchAction = 'none'
  renderer.domElement.style.display = 'block'
  renderer.domElement.dataset.engine = context ? 'webgl2' : 'svg'`)
  .replace('renderer.dispose()', `threeScene.traverse(object => {
      object.geometry?.dispose()
      object.material?.dispose()
    })
    renderer.dispose?.()`))
client('blocks/advanced.tsx', '', s => s.replace('dispose = await m.mountScene(ref.current, scene)', `dispose = await m.mountScene(ref.current, scene)
        if (!alive) { dispose(); return }`))
