import { useMemo } from 'react'
import { renderInline } from '../inline.ts'
import { t } from '../i18n/index.ts'
import { GENUI_LIMITS } from '../genui-runtime/limits.ts'
import css from './visual.module.css'

// Template contents have an inert owner document. Rebuild a passive subset,
// without copying URLs, forms, scriptable elements, event handlers or stylesheets.
const elements = new Set('div span header main section article footer h1 h2 h3 h4 p pre code strong b em i small sub sup br hr ul ol li table thead tbody tr td th details summary meter progress svg g rect circle ellipse path text tspan line polyline polygon'.split(' '))
const attrs = new Set('class title open min max value colspan rowspan viewBox width height d x y x1 y1 x2 y2 cx cy r rx ry points transform fill stroke stroke-width text-anchor font-size'.split(' '))
function passive(html: string) {
  const template = document.createElement('template')
  template.innerHTML = html
  for (const el of template.content.querySelectorAll('*')) {
    if (!elements.has(el.localName)) { el.remove(); continue }
    for (const attr of [...el.attributes]) {
      if ((attr.name !== 'style' && !attrs.has(attr.name)) ||
          /[\\@&<>]|\/\*|url\s*\(|image|src\s*\(|https?:|\/\//i.test(attr.value)) el.removeAttributeNode(attr)
    }
  }
  return '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><style>body{font:14px/1.5 system-ui;overflow-wrap:anywhere;color-scheme:light dark;color:CanvasText}svg{max-width:100%}</style>' + template.innerHTML
}
export function VisualNode({ node }) {
  const doc = useMemo(() => node.html?.length <= GENUI_LIMITS.maxCode ? passive(node.html) : '', [node.html])
  return <div data-genui-visual>
    {node.title && <div>{renderInline(node.title)}</div>}
    {doc ? <iframe className={css.frame} title={node.title || t('block.visualLabel')} sandbox="" referrerPolicy="no-referrer" srcDoc={doc} style={{ height: 'min(50vh, 420px)' }} />
      : <div role="alert">{t('block.visualInvalid', { max: GENUI_LIMITS.maxCode })}</div>}
  </div>
}
