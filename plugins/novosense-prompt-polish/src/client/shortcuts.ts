import { pluginId } from '../shared'
import type { Preview } from './preview'

type Target = { modal: string | null; region: string; target: Element | null }
type Gesture = { composing: boolean; defaultPrevented: boolean; code: string; repeat: boolean
  alt: boolean; control: boolean; shift: boolean; meta: boolean }
type Fixed = { type: 'reset' } | { type: 'keydown'; context: Target; gesture: Gesture; consume(): void }
type Binding = { code: string; modifiers: string[] }
interface Command { id: string; label(): string }
export interface Shortcuts {
  runtime: string
  register(command: Command & { aliases: string[]; defaults: Record<string, Binding>; regions: string[]; modals: string[]
    resolve(context: Target): { status: 'handled'; run(): void } | { status: 'pass' } }): () => void
  registerFixed(command: Command & { keys: string[]; bindings: Binding[]; group: string }): () => void
  observeFixedInput(callback: (event: Fixed) => void): () => void
}

export function registerKeys(keys: Shortcuts, label: () => string, previews: Set<Preview>) {
  const regions = ['editable', 'page']
  const binding = { code: 'KeyP', modifiers: ['alt'] }
  function current(context: Target) {
    if (context.modal !== null || !regions.includes(context.region)) return
    const session = context.target?.closest('[data-conversation-session]')?.getAttribute('data-conversation-session')
    if (session) return [...previews].find(p => p.sessionId === session)
    if (previews.size === 1 && context.region === 'page') return [...previews][0]
  }
  const off = keys.register({
    id: pluginId, label, aliases: [], regions, modals: [],
    defaults: { 'desktop:linux': binding, 'desktop:windows': binding, 'desktop:macos': binding },
    resolve(context) {
      const target = current(context)
      return target?.ready() ? { status: 'handled', run: () => void target.start() } : { status: 'pass' }
    },
  })
  // DSH Web rejects Alt+P as an editable default, including on Linux.
  const fixed = keys.runtime === 'web' ? keys.registerFixed({
    id: pluginId + '.web', label, keys: ['Alt', 'P'], bindings: [binding], group: 'input',
  }) : undefined
  const stop = keys.observeFixedInput(event => {
    if (event.type === 'reset') return
    const { gesture: g } = event
    if (g.repeat || g.composing || g.defaultPrevented || g.control || g.shift || g.meta) return
    const target = current(event.context)
    if (!target || target.composing) return
    if (fixed && g.code === 'KeyP' && g.alt && target.ready()) {
      event.consume()
      void target.start()
    } else if (g.code === 'Escape' && !g.alt && (target.state.kind === 'loading' || target.state.kind === 'result')) {
      event.consume()
      target.close()
    }
  })
  return () => { stop(); fixed?.(); off() }
}
