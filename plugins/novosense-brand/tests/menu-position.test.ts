import { afterEach, describe, expect, it, vi } from 'vitest'
import { menuPosition, syncMenuPositions } from '../src/menu-position.ts'

const viewport = { width: 390, height: 500 }
const card = { width: 150, height: 100 }
const anchor = { left: 100, right: 180, top: 200, bottom: 230 }

describe('menu placement', () => {
  it('uses the preferred side and respects horizontal alignment', () => {
    expect(menuPosition(anchor, card, viewport)).toMatchObject({ left: 100, top: 234 })
    expect(menuPosition(anchor, card, viewport, 'top', 'end')).toMatchObject({ left: 30, top: 96 })
    expect(menuPosition(anchor, card, viewport, 'right')).toMatchObject({ left: 184, top: 200 })
  })

  it('flips above, below and to the left when the preferred side is too small', () => {
    expect(menuPosition({ ...anchor, top: 390, bottom: 420 }, card, viewport, 'bottom').top).toBe(286)
    expect(menuPosition({ ...anchor, top: 60, bottom: 90 }, card, viewport, 'top').top).toBe(94)
    expect(menuPosition({ ...anchor, left: 220, right: 300 }, card, viewport, 'right').left).toBe(66)
  })

  it('clamps point anchors and offscreen controls with the frame clearance', () => {
    const point = { left: 388, right: 388, top: 498, bottom: 498 }
    expect(menuPosition(point, card, viewport)).toMatchObject({ left: 228, top: 388 })
    expect(menuPosition({ ...anchor, left: -20, right: 60 }, card, viewport, 'bottom', 'end').left).toBe(12)
    expect(menuPosition({ ...anchor, top: 2 }, card, viewport, 'right', 'start', 68).top).toBe(68)
    expect(menuPosition({ left: 67, right: 67, top: 98, bottom: 98 }, card, viewport)).toMatchObject({ left: 67, top: 102 })
  })

  it('limits tall lists to the larger available space, with no side oscillation', () => {
    const tall = { ...card, height: 600 }
    expect(menuPosition(anchor, tall, viewport, 'top')).toEqual({ left: 100, top: 234, maxHeight: 254 })
    expect(menuPosition({ ...anchor, top: 310, bottom: 340 }, tall, viewport)).toEqual({ left: 100, top: 12, maxHeight: 294 })
    expect(menuPosition(anchor, tall, viewport, 'right')).toEqual({ left: 184, top: 12, maxHeight: 476 })
  })

  it('falls back vertically when side=right fits neither right nor left', () => {
    const narrow = { width: 220, height: 500 }
    const centered = { left: 70, right: 150, top: 200, bottom: 230 }
    const pos = menuPosition(centered, card, narrow, 'right')
    expect(pos.top).toBe(234)
    expect(pos.top).toBeGreaterThanOrEqual(centered.bottom)
  })
})

afterEach(() => vi.unstubAllGlobals())

function harness() {
  class Element {
    properties = new Map<string, string>()
    style = {
      getPropertyValue: (name: string) => this.properties.get(name) ?? '',
      setProperty: (name: string, value: string) => this.properties.set(name, value),
      removeProperty: (name: string) => this.properties.delete(name),
    }
    dataset = { anchorSide: 'bottom', anchorAlign: 'start' }
    parentNode: object | null = null
    isConnected = true
    setAttribute = vi.fn()
    removeAttribute = vi.fn()
    contains = vi.fn(() => false)
    rows = { scrollTop: 0 }
    querySelector = () => this.rows
    rect = { ...anchor, width: 80, height: 30 }
    getBoundingClientRect = () => {
      if (!this.properties.has('--ns-menu-height')) this.rows.scrollTop = 0
      return this.rect
    }
  }
  vi.stubGlobal('HTMLElement', Element)
  let mutate!: (records: { target: object; attributeName?: string }[]) => void
  const disconnect = vi.fn()
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: typeof mutate) { mutate = callback }
    observe = vi.fn()
    disconnect = disconnect
  })
  let resize!: () => void
  const releaseResize = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe = vi.fn()
    disconnect = releaseResize
  })
  const trigger = new Element()
  const menu = new Element()
  const submenu = new Element()
  const name = '--dsh-menu-trigger-abc'
  trigger.style.setProperty('anchor-name', name)
  menu.style.setProperty('position-anchor', name)
  menu.rect = { ...anchor, ...card, top: 12 }
  submenu.style.setProperty('--dsh-submenu-parent', '--dsh-submenu-abc')
  const body = { children: [submenu] }
  submenu.parentNode = body
  const sheet = { remove: vi.fn(), textContent: '' }
  const win = Object.assign(new EventTarget(), {
    innerWidth: viewport.width, innerHeight: viewport.height,
    requestAnimationFrame: vi.fn((_callback: () => void) => 1), cancelAnimationFrame: vi.fn(),
  })
  const doc = Object.assign(new EventTarget(), {
    body, defaultView: win, createElement: () => sheet, head: { append: vi.fn() },
    querySelectorAll: () => [menu, trigger],
  })
  const removeScroll = vi.spyOn(doc, 'removeEventListener')
  const removeResize = vi.spyOn(win, 'removeEventListener')
  const dispose = syncMenuPositions(doc as unknown as Document)
  menu.parentNode = body
  body.children.push(menu)
  mutate([{ target: body }])
  return {
    doc, win, trigger, menu, submenu, sheet, dispose, disconnect, releaseResize, removeScroll, removeResize,
    flush: () => win.requestAnimationFrame.mock.calls.at(-1)![0](),
    update: () => mutate([{ target: menu, attributeName: 'data-anchor-side' }]),
    restyle: () => mutate([{ target: menu, attributeName: 'style' }]),
    resize: () => resize(),
    remove() {
      menu.parentNode = null
      body.children.pop()
      mutate([{ target: body }])
    },
  }
}

describe('body portal lifecycle', () => {
  it('tracks scrolling, attribute changes, menu growth and window resizing', () => {
    const h = harness()
    const read = h.menu.style.getPropertyValue
    expect(h.submenu.setAttribute).not.toHaveBeenCalled()
    expect(read('--ns-menu-top')).toBe('234px')
    expect(read('--ns-menu-width')).toBe('80px')
    h.menu.rows.scrollTop = 160
    h.trigger.rect = { ...h.trigger.rect, top: 125, bottom: 155 }
    h.doc.dispatchEvent(new Event('scroll'))
    h.flush()
    expect(read('--ns-menu-top')).toBe('159px')
    expect(h.menu.rows.scrollTop).toBe(160)
    h.menu.dataset.anchorSide = 'top'
    h.update()
    h.flush()
    expect(read('--ns-menu-top')).toBe('21px')
    h.menu.rect.height = 140
    h.resize()
    h.flush()
    expect(read('--ns-menu-top')).toBe('159px')
    h.win.innerWidth = 200
    h.win.dispatchEvent(new Event('resize'))
    h.flush()
    expect(read('--ns-menu-left')).toBe('38px')
    h.dispose()
  })

  it('releases a reused portal when its trigger changes and binds it again once available', () => {
    const h = harness()
    h.menu.style.setProperty('position-anchor', '--dsh-menu-trigger-other')
    h.restyle()
    expect(h.releaseResize).toHaveBeenCalledOnce()
    expect(h.menu.style.getPropertyValue('--ns-menu-top')).toBe('')
    h.trigger.style.setProperty('anchor-name', '--dsh-menu-trigger-other')
    h.trigger.rect = { ...h.trigger.rect, top: 165, bottom: 195 }
    h.restyle()
    expect(h.menu.style.getPropertyValue('--ns-menu-top')).toBe('199px')
    h.dispose()
    expect(h.releaseResize).toHaveBeenCalledTimes(2)
  })

  it.each(['remove', 'dispose'] as const)('releases observers, styles, frames and listeners on %s', action => {
    const h = harness()
    h.resize()
    h[action]()
    expect(h.win.cancelAnimationFrame).toHaveBeenCalledWith(1)
    expect(h.removeScroll).toHaveBeenCalledWith('scroll', expect.any(Function), true)
    expect(h.removeResize).toHaveBeenCalledWith('resize', expect.any(Function))
    expect(h.releaseResize).toHaveBeenCalledOnce()
    expect(h.menu.removeAttribute).toHaveBeenCalledWith('data-ns-fixed-menu')
    expect([...h.menu.properties]).toEqual([['position-anchor', '--dsh-menu-trigger-abc']])
    if (action === 'remove') h.dispose()
    expect(h.disconnect).toHaveBeenCalledOnce()
    expect(h.sheet.remove).toHaveBeenCalledOnce()
  })
})

describe('nested scrollable viewport preservation', () => {
  it('preserves scrollTop on nested searchable menu list containers during re-measure', () => {
    const h = harness()
    const nested = { scrollTop: 92 }
    ;(h.menu as unknown as { querySelectorAll: () => unknown[] }).querySelectorAll = () => [h.menu.rows, nested]
    const origRect = h.menu.getBoundingClientRect
    h.menu.getBoundingClientRect = () => {
      if (!h.menu.properties.has('--ns-menu-height')) {
        h.menu.rows.scrollTop = 0
        nested.scrollTop = 0
      }
      return origRect()
    }
    h.resize()
    h.flush()
    expect(nested.scrollTop).toBe(92)
    h.dispose()
  })
})
