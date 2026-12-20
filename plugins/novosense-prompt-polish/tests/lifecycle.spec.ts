import { afterEach, expect, it, vi } from 'vitest'
import { apply as client } from '../src/client/index'
import { apply as host } from '../src/index'
import { pluginId } from '../src/shared'

vi.mock('../src/client/styles.css', () => ({ default: '.npp-card {}' }))
afterEach(() => vi.unstubAllGlobals())

it('mounts only the two composer slots and releases styles, IME, shortcuts and dictionaries', () => {
  const dispose: (() => void)[] = []
  const off = vi.fn()
  const style = { dataset: {}, textContent: '', remove: vi.fn() }
  const doc = { head: { append: vi.fn() }, createElement: () => style, addEventListener: vi.fn(), removeEventListener: vi.fn() }
  vi.stubGlobal('document', doc)
  const slots = {
    inject: vi.fn((_key: string, factory: () => () => void) => factory()),
    register: vi.fn(() => off),
  }
  const locale = { register: vi.fn(() => off), bind: () => () => 'Polish' }
  client({
    locale, slots,
    effect: start => { dispose.push(start()) },
    shortcuts: { runtime: 'web', register: () => off, registerFixed: () => off, observeFixedInput: () => off },
  })
  expect(slots.inject.mock.calls.map(c => c[0])).toEqual(['conversation.input.right', 'conversation.input.dock'])
  expect(slots.register).toHaveBeenCalledTimes(2)
  expect(locale.register).toHaveBeenCalledWith(pluginId, expect.objectContaining({
    zh: expect.objectContaining({ polish: '润色' }), en: expect.objectContaining({ polish: 'Polish' }),
  }))
  expect(style.textContent).toContain('.npp-card')
  expect(doc.addEventListener).toHaveBeenCalledTimes(2)
  for (const cleanup of dispose.reverse()) cleanup()
  expect(doc.removeEventListener.mock.calls).toEqual(doc.addEventListener.mock.calls)
  expect(style.remove).toHaveBeenCalledOnce()
  expect(off).toHaveBeenCalledTimes(6)
})

it('mounts a required-auth route without depending on a CLV service', () => {
  type Host = Parameters<typeof host>[0]
  const pending = new Map<string, (scope: Host) => void>()
  const off = vi.fn()
  const dispose: (() => void)[] = []
  const unexpected = () => { throw new Error('unexpected service access') }
  const ctx: Host = {
    clvCatalog: { getSystemPromptSummary: unexpected, listViews: unexpected },
    sessions: { get: unexpected },
    agents: { get: unexpected },
    agentDefaultModel: { currentSelection: unexpected },
    logger: { info: unexpected },
    llm: { isModelInCatalog: unexpected, prepareCall: unexpected },
    inject: ([name], apply) => { pending.set(name, apply) },
    effect: start => { dispose.push(start()) },
    webServer: { register: vi.fn(() => off) },
  }
  host(ctx)
  expect(pending.has('clvCatalog')).toBe(true)
  expect(ctx.webServer.register).toHaveBeenCalledWith(expect.objectContaining({ auth: 'required' }))
  expect(ctx.webServer.register).toHaveBeenCalledOnce()
  dispose.forEach(fn => fn())
  expect(off).toHaveBeenCalledOnce()
})
