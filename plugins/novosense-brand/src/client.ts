import { createElement, useSyncExternalStore, type ReactNode } from 'react'
import { syncMenuPositions } from './menu-position.ts'
import copy from '../locale/en.json'
import mark from '../assets/mark.svg?raw'
import markDark from '../assets/mark-dark.svg?raw'
import wordmark from '../assets/wordmark.svg?raw'
import wordmarkDark from '../assets/wordmark-dark.svg?raw'
import hero from '../assets/hero.svg?raw'
import heroDark from '../assets/hero-dark.svg?raw'

type Dispose = () => void
type BrandProps = { size?: number; children?: ReactNode }
type BrandSlot = (props: BrandProps) => ReactNode
interface ClientContext {
  theme: {
    getTheme(): { active: { colorScheme: string } }
    overrideTokens?(source: string, tokens: Record<string, { light: string; dark: string }>): Dispose
  }
  slots: {
    inject(name: string, factory: () => Dispose): Dispose
    register(options: { name: string; priority: number; id?: string }, render: BrandSlot): Dispose
  }
  on(event: 'theme/change', listener: () => void): Dispose
  effect(factory: () => Dispose | void): void
}

const image = (svg: string) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
export const inject = ['slots', 'theme']

export function syncDocumentTitle(doc: Document): Dispose {
  const upstream = 'DeepSeek Harness'
  const { tabTitle } = copy
  let lastChange: { before: string; after: string } | undefined
  const sync = () => {
    const before = doc.title
    const after = !before || before === upstream ? tabTitle
      : before.endsWith(' — ' + upstream) ? before.slice(0, -upstream.length) + tabTitle
      : before
    if (before === after) return
    lastChange = { before, after }
    doc.title = after
  }
  sync()
  const observer = new MutationObserver(sync)
  observer.observe(doc.head, { childList: true, subtree: true, characterData: true })
  return () => {
    observer.disconnect()
    if (lastChange && doc.title === lastChange.after) doc.title = lastChange.before
  }
}

export function apply(ctx: ClientContext): void {
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  ctx.on('theme/change', () => { for (const listener of listeners) listener() })
  const darkMode = () => ctx.theme.getTheme().active.colorScheme === 'dark'

  function artwork(lightSvg: string, darkSvg: string, word = false): BrandSlot {
    const light = image(lightSvg)
    const dark = image(darkSvg)
    return function BrandArtwork({ size }) {
      const isDark = useSyncExternalStore(subscribe, darkMode, darkMode)
      return createElement('img', {
        src: isDark ? dark : light, alt: word ? copy.productName : '',
        width: word ? 92 : size, height: word ? 24 : size,
        draggable: false, style: { display: 'block', maxWidth: '100%', objectFit: 'contain' },
      })
    }
  }

  function register(name: string, render: BrandSlot, id?: string) {
    ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({ name, priority: -10, id }, render)))
  }
  register('sidebar.brand.mark', artwork(mark, markDark))
  register('sidebar.brand.name', artwork(wordmark, wordmarkDark, true))
  register('conversation.hero.brand.mark', artwork(hero, heroDark))
  register('conversation.hero.frame', ({ children }) => children, 'pixel-whale')

  ctx.effect(() => {
    try {
      return ctx.theme.overrideTokens?.('novosense-brand', {
        '--dsw-alias-brand-primary': { light: '#0459C1', dark: '#4d9cff' },
      })
    } catch (error) {
      console.warn('NovaLab theme override unavailable', error)
    }
  })
  if (typeof document !== 'undefined') {
    ctx.effect(() => syncDocumentTitle(document))
    ctx.effect(() => syncMenuPositions(document))
  }
}
