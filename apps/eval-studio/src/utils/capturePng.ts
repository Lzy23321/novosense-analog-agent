export interface CaptureOptions {
  title?: string
  subtitle?: string
  fileBaseName?: string
  backgroundColor?: string
  maxWidth?: number
}

export interface RenderedPage {
  blob: Blob
  width: number
  height: number
  pixelRatio: number
  pageIndex: number
  totalPages: number
}

const MAX_CANVAS_PIXELS = 24_000_000
const MAX_CANVAS_DIM = 16_000

function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\r\n]+/g, '-')
    .replace(/\s+/g, '_')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 80)
  return cleaned || 'novosense-eval-report'
}

function collectDocumentCss(): string {
  const chunks: string[] = []
  // Capture resolved root CSS custom properties so SVG foreignObject renders identical theme tokens
  try {
    const rootStyle = window.getComputedStyle(document.documentElement)
    const vars: string[] = []
    for (let i = 0; i < rootStyle.length; i += 1) {
      const prop = rootStyle[i]
      if (prop.startsWith('--')) {
        const val = rootStyle.getPropertyValue(prop)
        if (val) vars.push(`${prop}:${val};`)
      }
    }
    if (vars.length) {
      chunks.push(`:root, html, body { ${vars.join(' ')} }`)
    }
  } catch (err) {
    console.warn('[capturePng] root vars collect warning:', err)
  }

  for (const sheet of Array.from(document.styleSheets)) {
    try {
      const rules = sheet.cssRules
      if (!rules) continue
      for (const rule of Array.from(rules)) {
        chunks.push(rule.cssText)
      }
    } catch (err) {
      // Cross-origin stylesheet (should not happen in offline singlefile build)
      console.warn('[capturePng] skip stylesheet:', err)
    }
  }

  // Export-specific overrides: unclip scroll containers, hide interactive-only controls, crisp text
  chunks.push(`
    [data-capture-ignore="true"] { display: none !important; }
    .table-wrap, .heatmap-scroll { overflow: visible !important; max-width: none !important; }
    .capture-export-root {
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      color: var(--text-primary, #0f172a);
      background: var(--bg-app, #f8fafc);
    }
    .capture-export-root *, .capture-export-root *::before, .capture-export-root *::after {
      animation: none !important;
      transition: none !important;
    }
  `)
  return chunks.join('\n')
}

function syncFormAndCanvasState(origRoot: HTMLElement, cloneRoot: HTMLElement): void {
  const origInputs = origRoot.querySelectorAll('input, textarea, select')
  const cloneInputs = cloneRoot.querySelectorAll('input, textarea, select')
  for (let i = 0; i < origInputs.length && i < cloneInputs.length; i += 1) {
    const orig = origInputs[i]
    const clone = cloneInputs[i]
    if (orig instanceof HTMLInputElement && clone instanceof HTMLInputElement) {
      clone.setAttribute('value', orig.value)
      if (orig.checked) clone.setAttribute('checked', 'checked')
      else clone.removeAttribute('checked')
    } else if (orig instanceof HTMLTextAreaElement && clone instanceof HTMLTextAreaElement) {
      clone.textContent = orig.value
    } else if (orig instanceof HTMLSelectElement && clone instanceof HTMLSelectElement) {
      for (let j = 0; j < orig.options.length && j < clone.options.length; j += 1) {
        if (orig.options[j].selected) clone.options[j].setAttribute('selected', 'selected')
        else clone.options[j].removeAttribute('selected')
      }
    }
  }

  const origCanvases = origRoot.querySelectorAll('canvas')
  const cloneCanvases = cloneRoot.querySelectorAll('canvas')
  for (let i = 0; i < origCanvases.length && i < cloneCanvases.length; i += 1) {
    try {
      const dataUrl = origCanvases[i].toDataURL('image/png')
      const img = document.createElement('img')
      img.src = dataUrl
      img.style.width = `${origCanvases[i].clientWidth || origCanvases[i].width}px`
      img.style.height = `${origCanvases[i].clientHeight || origCanvases[i].height}px`
      cloneCanvases[i].replaceWith(img)
    } catch (err) {
      console.warn('[capturePng] canvas copy skipped:', err)
    }
  }
}

function buildExportBanner(title: string, subtitle?: string, pageInfo?: string): HTMLDivElement {
  const banner = document.createElement('div')
  banner.style.display = 'flex'
  banner.style.justifyContent = 'space-between'
  banner.style.alignItems = 'center'
  banner.style.gap = '12px'
  banner.style.padding = '12px 16px'
  banner.style.marginBottom = '14px'
  banner.style.borderRadius = '10px'
  banner.style.border = '1px solid #dbe4f0'
  banner.style.background = '#ffffff'

  const left = document.createElement('div')
  const h = document.createElement('div')
  h.textContent = title
  h.style.fontSize = '15px'
  h.style.fontWeight = '700'
  h.style.color = '#0f172a'
  left.appendChild(h)

  if (subtitle) {
    const sub = document.createElement('div')
    sub.textContent = subtitle
    sub.style.fontSize = '11.5px'
    sub.style.color = '#475569'
    sub.style.marginTop = '2px'
    left.appendChild(sub)
  }

  const right = document.createElement('div')
  right.style.textAlign = 'right'
  right.style.fontSize = '11px'
  right.style.color = '#64748b'
  right.style.flexShrink = '0'
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false })
  right.textContent = pageInfo ? `Novosense Eval Studio · ${stamp} · ${pageInfo}` : `Novosense Eval Studio · ${stamp}`

  banner.appendChild(left)
  banner.appendChild(right)
  return banner
}

function pickPixelRatio(width: number, height: number): number {
  for (const ratio of [2, 1.5, 1]) {
    if (width * ratio <= MAX_CANVAS_DIM && height * ratio <= MAX_CANVAS_DIM && width * height * ratio * ratio <= MAX_CANVAS_PIXELS) {
      return ratio
    }
  }
  return 1
}

async function renderNodeToPngTiles(
  node: HTMLElement,
  width: number,
  height: number,
  cssText: string,
  backgroundColor: string,
): Promise<Array<{ blob: Blob; width: number; height: number; pixelRatio: number }>> {
  const safeW = Math.min(MAX_CANVAS_DIM, Math.max(100, Math.ceil(width)))
  const safeTotalH = Math.max(80, Math.ceil(height))
  const maxTileH = Math.max(800, Math.min(MAX_CANVAS_DIM, Math.floor(MAX_CANVAS_PIXELS / safeW)))

  const svgNS = 'http://www.w3.org/2000/svg'
  const xhtmlNS = 'http://www.w3.org/1999/xhtml'
  const tiles: Array<{ blob: Blob; width: number; height: number; pixelRatio: number }> = []

  for (let yOffset = 0; yOffset < safeTotalH; yOffset += maxTileH) {
    const sliceH = Math.min(maxTileH, safeTotalH - yOffset)
    const pixelRatio = pickPixelRatio(safeW, sliceH)
    // Hard guard: ensure pixel & dimension limits are NEVER exceeded before allocating Canvas
    const canvasW = Math.min(MAX_CANVAS_DIM, Math.round(safeW * pixelRatio))
    const canvasH = Math.min(MAX_CANVAS_DIM, Math.round(sliceH * pixelRatio))
    const effectiveRatio = (canvasW * canvasH > MAX_CANVAS_PIXELS)
      ? Math.sqrt(MAX_CANVAS_PIXELS / (safeW * sliceH))
      : pixelRatio
    const finalW = Math.max(1, Math.min(MAX_CANVAS_DIM, Math.floor(safeW * effectiveRatio)))
    const finalH = Math.max(1, Math.min(MAX_CANVAS_DIM, Math.floor(sliceH * effectiveRatio)))

    const svg = document.createElementNS(svgNS, 'svg')
    svg.setAttribute('xmlns', svgNS)
    svg.setAttribute('width', String(safeW))
    svg.setAttribute('height', String(sliceH))
    svg.setAttribute('viewBox', `0 ${yOffset} ${safeW} ${sliceH}`)

    const styleEl = document.createElementNS(svgNS, 'style')
    styleEl.textContent = cssText
    svg.appendChild(styleEl)

    const fo = document.createElementNS(svgNS, 'foreignObject')
    fo.setAttribute('x', '0')
    fo.setAttribute('y', '0')
    fo.setAttribute('width', String(safeW))
    fo.setAttribute('height', String(safeTotalH))

    const container = document.createElementNS(xhtmlNS, 'div') as unknown as HTMLDivElement
    container.setAttribute('xmlns', xhtmlNS)
    container.className = 'capture-export-root'
    container.style.width = `${safeW}px`
    container.style.minHeight = `${safeTotalH}px`
    container.style.padding = '16px'
    container.style.background = backgroundColor
    container.appendChild(yOffset === 0 ? node : (node.cloneNode(true) as HTMLElement))
    fo.appendChild(container)
    svg.appendChild(fo)

    const xml = new XMLSerializer().serializeToString(svg)
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.decoding = 'async'
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('SVG 渲染为图像失败（可能包含不受支持的外部资源）'))
      el.src = dataUrl
    })

    const canvas = document.createElement('canvas')
    canvas.width = finalW
    canvas.height = finalH
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('浏览器不支持 2D Canvas 绘图')
    ctx.fillStyle = backgroundColor
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.scale(finalW / safeW, finalH / sliceH)
    ctx.drawImage(img, 0, 0, safeW, sliceH)

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(b => {
        if (b) resolve(b)
        else reject(new Error('导出 PNG 失败（画布可能超出浏览器上限）'))
      }, 'image/png')
    })

    tiles.push({ blob, width: safeW, height: sliceH, pixelRatio: Number(effectiveRatio.toFixed(2)) })
  }
  return tiles
}

function measureLayout(
  root: HTMLElement,
  targetWidth: number,
  measureChildrenOf?: HTMLElement,
): { width: number; height: number; childHeights: number[] } {
  const stage = document.createElement('div')
  stage.className = 'capture-export-root'
  stage.style.position = 'fixed'
  stage.style.left = '-99999px'
  stage.style.top = '0'
  stage.style.width = `${targetWidth}px`
  stage.style.padding = '16px'
  stage.style.visibility = 'hidden'
  stage.style.pointerEvents = 'none'
  stage.style.zIndex = '-1'
  stage.appendChild(root)
  document.body.appendChild(stage)
  try {
    const scrollers = stage.querySelectorAll<HTMLElement>('.table-wrap, .heatmap-scroll')
    let maxNeededW = targetWidth
    for (const sc of Array.from(scrollers)) {
      sc.style.overflow = 'visible'
      sc.style.maxWidth = 'none'
      const sw = sc.scrollWidth + 48
      if (sw > maxNeededW) maxNeededW = Math.min(2200, sw)
    }
    if (maxNeededW > targetWidth) {
      stage.style.width = `${maxNeededW}px`
    }
    const width = Math.ceil(stage.scrollWidth)
    const height = Math.ceil(stage.scrollHeight)
    const targetParent = measureChildrenOf ?? root
    const childHeights = Array.from(targetParent.children).map(ch => Math.ceil((ch as HTMLElement).getBoundingClientRect().height + 16))
    return { width, height, childHeights }
  } finally {
    stage.remove()
  }
}

export async function renderElementToPngPages(
  target: HTMLElement,
  options: CaptureOptions = {},
): Promise<RenderedPage[]> {
  const backgroundColor = options.backgroundColor ?? '#f8fafc'
  const cssText = collectDocumentCss()
  const rect = target.getBoundingClientRect()
  const baseWidth = Math.min(options.maxWidth ?? 1800, Math.max(720, Math.ceil(rect.width)))

  const clone = target.cloneNode(true) as HTMLElement
  syncFormAndCanvasState(target, clone)
  for (const ignored of Array.from(clone.querySelectorAll('[data-capture-ignore="true"]'))) {
    ignored.remove()
  }

  const wrapper = document.createElement('div')
  wrapper.style.display = 'flex'
  wrapper.style.flexDirection = 'column'
  wrapper.style.gap = '14px'
  if (options.title) {
    wrapper.appendChild(buildExportBanner(options.title, options.subtitle))
  }
  wrapper.appendChild(clone)

  // Measure clone's direct children heights accurately (NOT wrapper's banner + clone!)
  const measured = measureLayout(wrapper, baseWidth, clone)
  const maxPageHeight = Math.max(1000, Math.min(MAX_CANVAS_DIM - 200, Math.floor(MAX_CANVAS_PIXELS / Math.max(1, measured.width)) - 200))

  // Single-page fast path when total height fits within budget
  if (measured.height <= maxPageHeight) {
    const tiles = await renderNodeToPngTiles(wrapper, measured.width, measured.height, cssText, backgroundColor)
    return tiles.map((t, i) => ({ ...t, pageIndex: i + 1, totalPages: tiles.length }))
  }

  // If only 1 giant child block, tile-slice vertically so Canvas limit is still never breached
  if (clone.children.length <= 1) {
    const tiles = await renderNodeToPngTiles(wrapper, measured.width, measured.height, cssText, backgroundColor)
    return tiles.map((t, i) => ({ ...t, pageIndex: i + 1, totalPages: tiles.length }))
  }

  // Ultra-long report auto-pagination at direct child block boundaries using accurate clone childHeights
  const blocks = Array.from(clone.children) as HTMLElement[]
  const pagesNodes: HTMLElement[][] = []
  let current: HTMLElement[] = []
  let accH = 120

  for (let i = 0; i < blocks.length; i += 1) {
    const bh = measured.childHeights[i] ?? 400
    if (current.length > 0 && accH + bh > maxPageHeight) {
      pagesNodes.push(current)
      current = []
      accH = 120
    }
    current.push(blocks[i])
    accH += bh
  }
  if (current.length > 0) pagesNodes.push(current)

  const rawTiles: Array<{ blob: Blob; width: number; height: number; pixelRatio: number }> = []
  for (let p = 0; p < pagesNodes.length; p += 1) {
    const pageWrap = document.createElement('div')
    pageWrap.style.display = 'flex'
    pageWrap.style.flexDirection = 'column'
    pageWrap.style.gap = '14px'
    if (options.title) {
      pageWrap.appendChild(buildExportBanner(options.title, options.subtitle, `第 ${p + 1} / ${pagesNodes.length} 段`))
    }
    const pageBody = document.createElement('div')
    pageBody.className = clone.className
    pageBody.style.display = 'flex'
    pageBody.style.flexDirection = 'column'
    pageBody.style.gap = '14px'
    for (const blk of pagesNodes[p]) {
      pageBody.appendChild(blk)
    }
    pageWrap.appendChild(pageBody)
    const m = measureLayout(pageWrap, measured.width)
    // Even if a single block in this page is taller than maxPageHeight, renderNodeToPngTiles safely splits it!
    const pageTiles = await renderNodeToPngTiles(pageWrap, m.width, m.height, cssText, backgroundColor)
    rawTiles.push(...pageTiles)
  }

  return rawTiles.map((t, idx) => ({ ...t, pageIndex: idx + 1, totalPages: rawTiles.length }))
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export interface CopyResult {
  ok: boolean
  fallbackDownloaded: boolean
  totalPages: number
  pixelRatio: number
  message: string
}

/**
 * Copy PNG directly to system clipboard.
 * Calls navigator.clipboard.write([new ClipboardItem({ 'image/png': blobPromise })])
 * SYNCHRONOUSLY within the user click gesture so Chrome/Edge/Safari never reject it.
 */
export async function copyElementPng(
  target: HTMLElement,
  options: CaptureOptions = {},
): Promise<CopyResult> {
  const baseName = sanitizeFileName(options.fileBaseName ?? options.title ?? 'novosense-eval-report')
  const pagesPromise = renderElementToPngPages(target, options)

  const canAsyncClipboard = typeof navigator !== 'undefined'
    && Boolean(navigator.clipboard)
    && typeof navigator.clipboard.write === 'function'
    && typeof ClipboardItem !== 'undefined'

  if (canAsyncClipboard) {
    try {
      const firstBlobPromise = pagesPromise.then(pages => pages[0].blob)
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': firstBlobPromise })])
      const pages = await pagesPromise
      const ratio = pages[0]?.pixelRatio ?? 1
      const msg = pages.length > 1
        ? `报告较长已自动分页（共 ${pages.length} 页），第 1 页长图已复制到剪贴板；完整分页请点「保存 PNG」`
        : `高清长图（${ratio}x）已复制到剪贴板，可直接 Ctrl+V 粘贴到飞书/企微/PPT`
      return { ok: true, fallbackDownloaded: false, totalPages: pages.length, pixelRatio: ratio, message: msg }
    } catch (err) {
      console.warn('[capturePng] clipboard.write fallback:', err)
      const pages = await pagesPromise
      triggerBlobDownload(pages[0].blob, `${baseName}.png`)
      return {
        ok: false,
        fallbackDownloaded: true,
        totalPages: pages.length,
        pixelRatio: pages[0]?.pixelRatio ?? 1,
        message: '浏览器限制剪贴板写入（如非 HTTPS 或 Firefox 策略），已自动降级为下载 PNG 文件',
      }
    }
  }

  const pages = await pagesPromise
  triggerBlobDownload(pages[0].blob, `${baseName}.png`)
  return {
    ok: false,
    fallbackDownloaded: true,
    totalPages: pages.length,
    pixelRatio: pages[0]?.pixelRatio ?? 1,
    message: '当前浏览器不支持图片剪贴板写入，已自动下载 PNG 文件',
  }
}

export interface SaveResult {
  ok: boolean
  cancelled?: boolean
  usedPicker: boolean
  totalPages: number
  pixelRatio: number
  message: string
}

interface FileSystemWritableLike {
  write(data: Blob): Promise<void>
  close(): Promise<void>
}

interface FileSystemFileHandleLike {
  name?: string
  createWritable(): Promise<FileSystemWritableLike>
}

type ShowSaveFilePickerFn = (opts: {
  suggestedName?: string
  types?: Array<{ description?: string; accept: Record<string, string[]> }>
}) => Promise<FileSystemFileHandleLike>

/**
 * Save PNG with native OS Save-As dialog (window.showSaveFilePicker on Chrome/Edge)
 * called SYNCHRONOUSLY within the click gesture, with clean <a download> fallback on Firefox.
 */
export async function saveElementPng(
  target: HTMLElement,
  options: CaptureOptions = {},
): Promise<SaveResult> {
  const baseName = sanitizeFileName(options.fileBaseName ?? options.title ?? 'novosense-eval-report')
  const suggestedName = `${baseName}.png`
  const picker = (window as unknown as { showSaveFilePicker?: ShowSaveFilePickerFn }).showSaveFilePicker

  if (typeof picker === 'function') {
    let handle: FileSystemFileHandleLike
    try {
      handle = await picker({
        suggestedName,
        types: [{ description: 'PNG 图像', accept: { 'image/png': ['.png'] } }],
      })
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        return { ok: false, cancelled: true, usedPicker: true, totalPages: 0, pixelRatio: 1, message: '已取消保存' }
      }
      console.warn('[capturePng] showSaveFilePicker fallback:', err)
      const pages = await renderElementToPngPages(target, options)
      pages.forEach((p, idx) => {
        const fname = pages.length > 1 ? `${baseName}_p${idx + 1}.png` : suggestedName
        triggerBlobDownload(p.blob, fname)
      })
      return {
        ok: true,
        usedPicker: false,
        totalPages: pages.length,
        pixelRatio: pages[0]?.pixelRatio ?? 1,
        message: pages.length > 1 ? `已导出 ${pages.length} 张分页长图到浏览器下载目录` : '已导出 PNG 长图到浏览器下载目录',
      }
    }

    const pages = await renderElementToPngPages(target, options)
    const writable = await handle.createWritable()
    await writable.write(pages[0].blob)
    await writable.close()
    for (let i = 1; i < pages.length; i += 1) {
      triggerBlobDownload(pages[i].blob, `${baseName}_p${i + 1}.png`)
    }
    return {
      ok: true,
      usedPicker: true,
      totalPages: pages.length,
      pixelRatio: pages[0]?.pixelRatio ?? 1,
      message: pages.length > 1
        ? `第 1 页已保存到 ${handle.name || suggestedName}，其余 ${pages.length - 1} 页已自动下载`
        : `高清长图（${pages[0]?.pixelRatio ?? 1}x）已保存到 ${handle.name || suggestedName}`,
    }
  }

  // Firefox ESR / browsers without File System Access API
  const pages = await renderElementToPngPages(target, options)
  pages.forEach((p, idx) => {
    const fname = pages.length > 1 ? `${baseName}_p${idx + 1}.png` : suggestedName
    triggerBlobDownload(p.blob, fname)
  })
  return {
    ok: true,
    usedPicker: false,
    totalPages: pages.length,
    pixelRatio: pages[0]?.pixelRatio ?? 1,
    message: pages.length > 1
      ? `已导出 ${pages.length} 张分页长图（${pages[0]?.pixelRatio ?? 1}x）`
      : `高清长图（${pages[0]?.pixelRatio ?? 1}x）已导出下载`,
  }
}
