const margin = 12
const gap = 4
type Size = Pick<DOMRect, 'width' | 'height'>
type Anchor = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>

export function menuPosition(anchor: Anchor, menu: Size, viewport: Size, side?: string, align?: string, safeTop = margin) {
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max))
  const bottom = viewport.height - margin
  const right = viewport.width - margin
  const height = Math.max(0, bottom - safeTop)
  let maxHeight = height
  let left = align === 'end' ? anchor.right - menu.width : anchor.left
  let top = anchor.top
  const placeVertical = (preferred: 'top' | 'bottom') => {
    const above = anchor.top - gap - safeTop
    const below = bottom - anchor.bottom - gap
    // When neither side fits, use the larger scroll area without covering the trigger.
    const up = preferred === 'top'
      ? above >= menu.height || above >= below
      : below < menu.height && above > below
    maxHeight = clamp(up ? above : below, 0, height)
    top = up ? anchor.top - gap - Math.min(menu.height, maxHeight) : anchor.bottom + gap
  }
  if (side === 'right') {
    const onRight = anchor.right + gap
    const onLeft = anchor.left - gap - menu.width
    if (onRight + menu.width <= right) {
      left = onRight
    } else if (onLeft >= margin) {
      left = onLeft
    } else {
      // Narrow viewports: fall back vertically instead of overlapping the trigger horizontally.
      placeVertical('bottom')
    }
  } else {
    placeVertical(side === 'top' ? 'top' : 'bottom')
  }
  return {
    left: clamp(left, margin, right - menu.width),
    top: clamp(top, safeTop, bottom - Math.min(menu.height, maxHeight)),
    maxHeight,
  }
}

// Keep React's inline position-anchor intact for re-anchoring and plugin disposal.
// Only Menu's direct body portals opt in. SubmenuPanel uses its own parent anchor.
const rules = `
body > [data-ns-fixed-menu] {
  position: fixed !important;
  position-anchor: auto !important;
  position-area: none !important;
  position-try-fallbacks: none !important;
  place-self: auto !important;
  inset: var(--ns-menu-top, var(--dsh-menu-window-top, 12px)) auto auto var(--ns-menu-left, 12px) !important;
  height: max-content !important;
  max-height: var(--ns-menu-height, none) !important;
}
body > [data-ns-fixed-menu][data-match-anchor-width] {
  min-width: var(--ns-menu-width) !important;
}`

function anchorName(menu: HTMLElement) {
  return menu.style.getPropertyValue('position-anchor').trim()
}

function followMenu(doc: Document, win: Window, menu: HTMLElement, trigger: HTMLElement) {
  const { style } = menu
  menu.setAttribute('data-ns-fixed-menu', '')
  let frame: number | undefined
  const place = () => {
    frame = undefined
    const viewport = { width: win.innerWidth, height: win.innerHeight }
    const anchor = trigger.getBoundingClientRect()
    // Expanding the flex viewport to its natural height resets scroll offsets in Gecko,
    // including nested scroll viewports inside searchable menus.
    const scrolled: Array<{ node: HTMLElement; top: number }> = []
    const candidates: HTMLElement[] = typeof menu.querySelectorAll === 'function'
      ? [menu, ...Array.from(menu.querySelectorAll<HTMLElement>('*'))]
      : [menu, ...(menu.querySelector<HTMLElement>(':scope > [role="presentation"]') ? [menu.querySelector<HTMLElement>(':scope > [role="presentation"]')!] : [])]
    for (const node of candidates) {
      if (node.scrollTop > 0) scrolled.push({ node, top: node.scrollTop })
    }
    style.setProperty('--ns-menu-width', Math.min(anchor.width, Math.max(0, viewport.width - 2 * margin)) + 'px')
    // Measure the natural card, not the previous side's clipped scroll area.
    style.removeProperty('--ns-menu-height')
    style.removeProperty('--ns-menu-top')
    const card = menu.getBoundingClientRect()
    const { top, left, maxHeight } = menuPosition(anchor, card, viewport,
      menu.dataset.anchorSide, menu.dataset.anchorAlign, Math.max(margin, card.top))
    style.setProperty('--ns-menu-top', top + 'px')
    style.setProperty('--ns-menu-left', left + 'px')
    style.setProperty('--ns-menu-height', maxHeight + 'px')
    for (const { node, top: savedTop } of scrolled) node.scrollTop = savedTop
  }
  const schedule = () => {
    if (frame === undefined) frame = win.requestAnimationFrame(place)
  }
  const scroll = (event: Event) => {
    if (!menu.contains(event.target as Node)) schedule()
  }
  const resize = new ResizeObserver(schedule)
  resize.observe(menu)
  resize.observe(trigger)
  doc.addEventListener('scroll', scroll, true)
  win.addEventListener('resize', schedule)
  place()
  return {
    name: anchorName(menu), trigger, schedule,
    dispose() {
      resize.disconnect()
      doc.removeEventListener('scroll', scroll, true)
      win.removeEventListener('resize', schedule)
      if (frame !== undefined) win.cancelAnimationFrame(frame)
      menu.removeAttribute('data-ns-fixed-menu')
      for (const key of ['top', 'left', 'width', 'height']) style.removeProperty('--ns-menu-' + key)
    },
  }
}

export function syncMenuPositions(doc: Document) {
  const win = doc.defaultView
  if (!win) return () => {}
  const sheet = doc.createElement('style')
  sheet.textContent = rules
  doc.head.append(sheet)
  const active = new Map<HTMLElement, ReturnType<typeof followMenu>>()
  let awaitingTrigger = false
  const reconcile = () => {
    awaitingTrigger = false
    for (const [menu, binding] of active) {
      if (menu.parentNode === doc.body && binding.trigger.isConnected &&
          binding.name === anchorName(menu) && binding.trigger.style.getPropertyValue('anchor-name') === binding.name) continue
      binding.dispose()
      active.delete(menu)
    }
    for (const menu of doc.body.children) {
      if (!(menu instanceof HTMLElement) || active.has(menu)) continue
      const name = anchorName(menu)
      if (!/^--dsh-menu-trigger-[\w-]+$/.test(name)) continue
      const trigger = [...doc.querySelectorAll<HTMLElement>(`[style*="${name}"]`)]
        .find(el => el.style.getPropertyValue('anchor-name') === name)
      if (trigger) active.set(menu, followMenu(doc, win, menu, trigger))
      else awaitingTrigger = true
    }
  }
  const observer = new MutationObserver(records => {
    let changed = awaitingTrigger
    for (const { target, attributeName } of records) {
      if (target === doc.body) changed = true
      if (!(target instanceof HTMLElement)) continue
      if (attributeName && target.parentNode === doc.body) {
        const binding = active.get(target)
        // Our CSS variables also mutate style, but leave the inline anchor intact.
        if (attributeName === 'style') changed ||= binding?.name !== (anchorName(target) || undefined)
        else binding?.schedule()
      }
      for (const binding of active.values()) {
        if (!binding.trigger.isConnected) changed = true
        if (binding.trigger === target) {
          if (target.style.getPropertyValue('anchor-name') !== binding.name) changed = true
          else binding.schedule()
        }
      }
    }
    if (changed) reconcile()
  })
  observer.observe(doc.body, {
    childList: true, subtree: true,
    attributeFilter: ['style', 'data-anchor-side', 'data-anchor-align', 'data-match-anchor-width'],
  })
  reconcile()
  return () => {
    observer.disconnect()
    for (const binding of active.values()) binding.dispose()
    active.clear()
    sheet.remove()
  }
}
