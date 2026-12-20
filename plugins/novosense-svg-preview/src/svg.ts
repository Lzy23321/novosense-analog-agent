const ns = 'http://www.w3.org/2000/svg'
const limit = 512 * 1024
export type Drawing = { svg: string, width: number, height: number }
const tags = new Set(('svg g defs title desc path circle ellipse rect line polygon polyline text tspan textPath ' +
  'linearGradient radialGradient stop pattern marker clipPath mask use symbol').split(' '))
const attributes = new Set(('id class x y x1 x2 y1 y2 dx dy width height viewBox preserveAspectRatio d points ' +
  'pathLength r rx ry cx cy fx fy fr transform rotate gradientUnits gradientTransform offset spreadMethod ' +
  'patternUnits patternContentUnits patternTransform clipPathUnits maskUnits maskContentUnits refX refY ' +
  'markerWidth markerHeight markerUnits orient textLength lengthAdjust startOffset href').split(' '))
const paint = new Set(('fill stroke stroke-width stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray ' +
  'stroke-dashoffset fill-rule fill-opacity stroke-opacity stop-color stop-opacity marker-start marker-mid marker-end ' +
  'font-size font-family font-weight font-style text-anchor dominant-baseline alignment-baseline baseline-shift ' +
  'letter-spacing word-spacing opacity color clip-path clip-rule mask visibility display vector-effect').split(' '))

// Rebuild the download in a fresh XML document. No foreign namespaces,
// processing instructions, active content or network-capable CSS survive.
function safePaint(value: string) {
  return /^(?:[-\w\s.,%#'"]+|(?:rgb|hsl)a?\([\d.,% /+-]+\)|url\(#[\w.-]+\))$/i.test(value)
}
function clean(root: Element) {
  const doc = document.implementation.createDocument(ns, 'svg')
  function copy(source: Element, target: Element, depth: number) {
    if (depth > 128) throw Error('SVG depth')
    for (const attr of source.attributes) {
      const key = attr.localName
      const value = attr.value.trim()
      if (key === 'href') {
        if (/^#[\w.-]+$/.test(value)) target.setAttribute('href', value)
      } else if (attr.namespaceURI === null && key === 'style') {
        for (const declaration of value.split(';')) {
          const [property, v, extra] = declaration.split(':').map(s => s.trim())
          if (extra === undefined && v && paint.has(property) && safePaint(v)) target.setAttribute(property, v)
        }
      } else if (attr.namespaceURI === null && (attributes.has(key) || (paint.has(key) && safePaint(value)))) {
        target.setAttribute(key, value)
      }
    }
    for (const child of source.childNodes) {
      if (child.nodeType === 3 || child.nodeType === 4) target.append(doc.createTextNode(child.textContent ?? ''))
      if (!(child instanceof Element) || !tags.has(child.localName) || child.namespaceURI !== ns) continue
      copy(child, target.appendChild(doc.createElementNS(ns, child.localName)), depth + 1)
    }
  }
  copy(root, doc.documentElement, 0)
  return doc.documentElement
}
const length = (v: string | null) => v && /^(?:\d+\.?\d*|\.\d+)(?:px)?$/.test(v.trim()) ? parseFloat(v) : 0
export function parse(code: string): Drawing | 'large' | 'invalid' {
  if (code.length > limit || new TextEncoder().encode(code).length > limit) return 'large'
  if (/<!DOCTYPE/i.test(code)) return 'invalid'
  try {
    const parser = new DOMParser()
    let root = parser.parseFromString(code, 'image/svg+xml').documentElement
    if (root.localName !== 'svg' || root.querySelector('parsererror')) return 'invalid'
    if (!root.namespaceURI && !root.hasAttribute('xmlns')) {
      // Firefox omits a synthetic xmlns attribute on a namespace-less XML node.
      // Serialize the validated root first so comments and processing instructions
      // cannot capture the replacement intended for its opening tag.
      const xml = new XMLSerializer().serializeToString(root).replace(/^<svg(?=[\s/>])/, '<svg xmlns="' + ns + '"')
      root = parser.parseFromString(xml, 'image/svg+xml').documentElement
    }
    if (root.namespaceURI !== ns || root.localName !== 'svg') return 'invalid'
    const box = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number)
    const validBox = box?.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0
    const w = validBox ? box[2] : length(root.getAttribute('width')) || 300
    const h = validBox ? box[3] : length(root.getAttribute('height')) || 150
    if (!Number.isFinite(w/h) || w/h <= 0) return 'invalid'
    if (!validBox) root.setAttribute('viewBox', '0 0 '+w+' '+h)
    const scale = Math.min(2, 4096 / Math.max(w,h))
    const width = Math.max(1, Math.round(w * scale))
    const height = Math.max(1, Math.round(h * scale))
    root.setAttribute('width', String(width))
    root.setAttribute('height', String(height))
    return { svg: new XMLSerializer().serializeToString(root), width, height }
  } catch { return 'invalid' }
}
export function sanitized(drawing: Drawing) {
  const root = new DOMParser().parseFromString(drawing.svg, 'image/svg+xml').documentElement
  return new XMLSerializer().serializeToString(clean(root))
}
export const svgBlob = (svg: string) => new Blob([svg], { type: 'image/svg+xml' })
export function save(blob: Blob, file: string) {
  const a = document.createElement('a')
  const url = URL.createObjectURL(blob)
  try {
    a.href = url
    a.download = file
    a.click()
  } finally { setTimeout(() => URL.revokeObjectURL(url), 0) }
}
export async function rasterize(drawing: Drawing, dark: boolean) {
  const image = new Image()
  const url = URL.createObjectURL(svgBlob(drawing.svg))
  try {
    image.src = url
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = drawing.width
    canvas.height = drawing.height
    const context = canvas.getContext('2d')
    if (!context) throw Error('Canvas unavailable')
    context.fillStyle = dark ? '#181b21' : '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error('PNG')), 'image/png'))
  } finally { URL.revokeObjectURL(url) }
}
