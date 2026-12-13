import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { type ReactElement, createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply as client, syncDocumentTitle } from '../src/client.ts'
import { apply as host, inject } from '../src/index.ts'
import manifest from '../package.json'
import en from '../locale/en.json'
import zh from '../locale/zh.json'

const { store } = vi.hoisted(() => ({ store: vi.fn() }))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useSyncExternalStore: store,
}))
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); store.mockReset() })

function lifecycle() {
  const effects: (() => void)[] = []
  return {
    effect(register: () => (() => void) | void) {
      const dispose = register()
      if (dispose) effects.push(dispose)
    },
    dispose() { for (const dispose of effects.reverse()) dispose() },
  }
}

function clientHarness() {
  const life = lifecycle()
  let scheme = 'light'
  const subscriptions = new Set<() => void>()
  const slots = new Map<string, { options: { priority: number; id?: string }; render: Parameters<Parameters<typeof client>[0]['slots']['register']>[1] }>()
  const removeTokens = vi.fn()
  const ctx: Parameters<typeof client>[0] = {
    effect: life.effect,
    theme: { getTheme: () => ({ active: { colorScheme: scheme } }), overrideTokens: vi.fn(() => removeTokens) },
    on(event, cb) {
      expect(event).toBe('theme/change')
      subscriptions.add(cb)
      return () => { subscriptions.delete(cb) }
    },
    slots: {
      inject(key, run) {
        const dispose = run()
        expect(slots.has(key)).toBe(true)
        return dispose
      },
      register(options, render) {
        slots.set(options.name, { options, render })
        return () => { slots.delete(options.name) }
      },
    },
  }
  return { ctx, slots, removeTokens, life, setScheme(value: string) {
    scheme = value
    for (const cb of subscriptions) cb()
  } }
}

describe('browser bundle', () => {
  it('shadows all four seats and passes frame children through by identity', () => {
    const h = clientHarness()
    client(h.ctx)
    expect([...h.slots.keys()]).toEqual(['sidebar.brand.mark', 'sidebar.brand.name', 'conversation.hero.brand.mark', 'conversation.hero.frame'])
    expect([...h.slots.values()].map(s => s.options.priority)).toEqual([-10, -10, -10, -10])
    const frame = h.slots.get('conversation.hero.frame')!
    expect(frame.options.id).toBe('pixel-whale')
    const child = createElement('button')
    expect(frame.render({ children: child })).toBe(child)
    expect(h.ctx.theme.overrideTokens).toHaveBeenCalledWith('novosense-brand', {
      '--dsw-alias-brand-primary': { light: '#0459C1', dark: '#4d9cff' },
    })
    h.life.dispose()
    expect(h.slots.size).toBe(0)
    expect(h.removeTokens).toHaveBeenCalledOnce()
  })

  it('uses the current theme at mount and resubscribes artwork to theme/change', () => {
    const h = clientHarness()
    client(h.ctx)
    store.mockImplementation((_subscribe, snapshot) => snapshot())
    const pictures = () => [...h.slots.values()].slice(0, 3).map(({ render }) =>
      (render({ size: 34 }) as ReactElement<{ width: number; src: string }>).props)
    const light = pictures()
    expect(light.map(i => i.width)).toEqual([34, 92, 34])
    const [subscribe] = store.mock.calls[0]
    const redraw = vi.fn()
    const release = subscribe(redraw)
    h.setScheme('dark')
    expect(redraw).toHaveBeenCalledOnce()
    const dark = pictures()
    for (const [i, img] of dark.entries()) {
      expect(img.src).not.toBe(light[i].src)
      expect(decodeURIComponent(img.src)).toContain('#FFFFFF')
    }
    expect(decodeURIComponent(light[0].src)).toContain('#0459C1')
    expect(decodeURIComponent(light[1].src)).not.toContain('<text')
    release()
    h.setScheme('light')
    expect(redraw).toHaveBeenCalledOnce()
    expect(pictures()).toEqual(light)
  })

  it('keeps artwork when optional token overrides are absent or rejected', () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const override of [undefined, () => { throw Error('unsupported token') }]) {
      const h = clientHarness()
      h.ctx.theme.overrideTokens = override
      client(h.ctx)
      expect(h.slots.size).toBe(4)
    }
    expect(log).toHaveBeenCalledOnce()
  })

  it('preserves the full session name and releases title observation', () => {
    const observe = vi.fn()
    const disconnect = vi.fn()
    let notify!: () => void
    vi.stubGlobal('MutationObserver', class {
      constructor(cb: () => void) { notify = cb }
      observe = observe
      disconnect = disconnect
    })
    const doc = { title: 'DeepSeek Harness', head: {} } as Document
    const dispose = syncDocumentTitle(doc)
    expect(doc.title).toBe(zh.tabTitle)
    expect(observe).toHaveBeenCalledOnce()
    doc.title = 'AFE — 温漂 — DeepSeek Harness'
    notify()
    notify()
    expect(doc.title).toBe('AFE — 温漂 — ' + en.tabTitle)
    dispose()
    expect(disconnect).toHaveBeenCalledOnce()
    expect(doc.title).toBe('AFE — 温漂 — DeepSeek Harness')
  })
})

it('transforms the index and registers exactly two offline DSH resources', async () => {
  const life = lifecycle()
  type Server = Parameters<typeof host>[0]['webServer']
  const routes = new Map<string, Parameters<Server['register']>[0]>()
  let transform: Parameters<Server['tapIndex']>[0] | undefined
  host({ effect: life.effect, webServer: {
    register(route) {
      expect(route).toMatchObject({ kind: 'exact', auth: 'anonymous' })
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
    tapIndex(fn) { transform = fn; return () => { transform = undefined } },
  } })
  const original = '<html><head><link href="./favicon.svg" rel="icon"><title>DeepSeek Harness</title>' +
    '<link rel="apple-touch-icon" href="./apple.png"><link rel="icon" href="./favicon-dark.svg">' +
    '<script type="module" src="./assets/index.js"></script></head><body>DSH</body></html>'
  const html = transform!(original)
  expect(transform!(html)).toBe(html)
  expect(html.match(/rel="icon"/g)).toHaveLength(2)
  expect(html.match(/<title>纳芯智研 · NovaLab<\/title>/g)).toHaveLength(1)
  expect(html).toContain('<link rel="apple-touch-icon" href="./apple.png">')
  expect(html).toContain('<script type="module" src="./assets/index.js"></script>')
  expect([...routes.keys()]).toEqual(['/novosense-brand/favicon.svg', '/novosense-brand/favicon-dark.svg'])
  for (const [path, route] of routes) {
    const scheme = path.endsWith('-dark.svg') ? 'dark' : 'light'
    expect(html).toContain(`href="${path}" media="(prefers-color-scheme: ${scheme})"`)
    const result = await route.resource()
    expect(result.status).toBe(200)
    expect(result.headers.get('content-type')).toContain('image/svg+xml')
    expect(await result.text()).toBe(readFileSync('assets/' + path.split('/').pop(), 'utf8'))
  }
  life.dispose()
  expect(routes.size).toBe(0)
  expect(transform).toBeUndefined()
})

it('disables only the offline web and official plugin recommendation rows', () => {
  const rows = readFileSync('cordis.patch.yml', 'utf8').trim().split('\n- id: ')
  expect(rows.shift()).toBe('- insert:\n    - id: novosense-brand\n      name: novosense-brand')
  expect(rows.sort()).toEqual([
    'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http', 'tool-web', 'ui-settings-web-search',
    'plugin-recommendations', 'client-ui-plugin-recommendations',
  ].map(id => `${id}\n  disabled: true`).sort())
})

it('scopes the NovaLab identity and reevaluates only the skill hint at prompt assembly', () => {
  expect(inject).toEqual(['webServer'])
  const life = lifecycle()
  const prompts = lifecycle()
  const sections = new Map<string, { order: number; interpolate: boolean; text: string | (() => string) }>()
  host({
    effect: life.effect,
    webServer: { register: () => vi.fn(), tapIndex: () => vi.fn() },
    inject(services, mount) {
      expect(services).toEqual(['systemPrompt'])
      mount({
        effect: prompts.effect,
        systemPrompt: {
          section(definition) {
            sections.set(definition.name, definition)
            return () => { sections.delete(definition.name) }
          },
        },
      })
    },
  })
  const identity = sections.get('harness:identity')
  expect(identity).toMatchObject({ order: -1000, interpolate: false })
  for (const term of ['纳芯智研（NovaLab）模拟芯片设计智能体', '离线内网', '纳芯微模拟 IC 工程师', '电路设计', 'Analog Canvas', 'Virtuoso/PDK', 'Spectre']) {
    expect(identity?.text).toContain(term)
  }
  const workflow = sections.get('novosense-brand:workflow')
  expect(workflow).toMatchObject({ order: 120, interpolate: false })
  const render = workflow?.text
  if (typeof render !== 'function') throw new Error('Expected a dynamic workflow section')
  vi.stubEnv('NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS', undefined)
  vi.stubEnv('NOVOSENSE_DISABLED_SKILLS', undefined)
  const normal = render()
  expect(normal).toMatch(/同一阶段的 5–15 个相关操作.*单次事务.*无需凑数.*按模块分批提交.*核对/)
  expect(normal).toMatch(/Analog Canvas.*原理图.*网表.*SVG.*先按需加载 `ns-analog-canvas`.*再调用 `canvas_\*`/)
  const batch = normal.split('\n')[0]
  vi.stubEnv('NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS', '1')
  expect(render()).toBe(batch)
  vi.stubEnv('NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS', '0')
  vi.stubEnv('NOVOSENSE_DISABLED_SKILLS', 'ns-spectre-run, ns-analog-canvas ,other')
  expect(render()).toBe(batch)
  vi.stubEnv('NOVOSENSE_DISABLED_SKILLS', 'ns-analog-canvas-extra,ns-spectre-run')
  expect(render()).toBe(normal)
  prompts.dispose()
  expect(sections.size).toBe(0)
  life.dispose()
})

it('packs only the two runtime bundles, local metadata, icon, and docs', () => {
  expect(manifest.engines.dsh).toBe('^0.2.3-alpha.3')
  expect(manifest.dependencies).toEqual({})
  for (const name of ['peerDependencies', 'optionalDependencies']) expect(manifest).not.toHaveProperty(name)
  for (const name of ['preinstall', 'install', 'postinstall', 'prepare']) expect(manifest.scripts).not.toHaveProperty(name)
  const packed = JSON.parse(execFileSync('npm', ['pack', '--offline', '--dry-run', '--json'], { encoding: 'utf8', timeout: 30_000 }))
  const expected = ['README.md', 'cordis.patch.yml', 'docs/DETAIL.md', 'icon.svg', 'lib/client.js',
    'lib/index.js', 'locale/en.json', 'locale/zh.json', 'package.json']
  expect(packed[0].files.map((file: { path: string }) => file.path).sort()).toEqual(expected)
  expect([...manifest.files, 'package.json'].sort()).toEqual(expected)
  expect(manifest.exports).toEqual({
    '.': './lib/index.js', './client': './lib/client.js', './icon': './icon.svg',
    './package.json': './package.json', './locale/*.json': './locale/*.json',
  })
  const js = readFileSync('lib/client.js', 'utf8')
  expect([...js.matchAll(/require\("([^"]+)"\)/g)].map(m => m[1])).toEqual(['react'])
})
