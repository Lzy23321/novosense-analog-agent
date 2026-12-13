import { isValidElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, test, vi } from 'vitest'
import { ApiError } from '../src/client/api.ts'
import { CanvasClient } from '../src/client/canvas-client.ts'
import type { ClientContext, Sidebar } from '../src/client/client-context.ts'
import { apply } from '../src/client/index.tsx'
import { errorKey, messages, pluginId } from '../src/client/locales.ts'
import { StandaloneCanvasPage } from '../src/client/StandaloneCanvasPage.tsx'
import { StandaloneWorkspace } from '../src/client/standalone-workspace.ts'
import { STANDALONE_SESSION_ID, type Theme } from '../src/shared/types.ts'

const target = { sessionId: 'session-a', editorInstanceId: 'editor-a' }
const other = { sessionId: 'session-b', editorInstanceId: 'editor-b' }
const file = '/lab/ramp.icproj.json'

function setup() {
  const streams: Stream[] = []
  class Stream extends EventTarget {
    constructor(readonly url: URL) { super(); streams.push(this) }
    close = vi.fn()
    emit(data: string) { this.dispatchEvent(new MessageEvent('message', { data })) }
  }
  vi.stubGlobal('EventSource', Stream)
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    return Response.json({ ok: true, data: { ...target, ...body, title: 'ramp' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  const dispose = vi.fn()
  const effects: Array<() => void> = []
  let theme: Theme = 'light'
  let locale = 'en'
  const change = new Set<() => void>()
  const openTab = vi.fn<Sidebar['openTab']>()
  const registerTab = vi.fn<Sidebar['registerTab']>(() => dispose)
  const registerFileViewer = vi.fn<NonNullable<Sidebar['registerFileViewer']>>(() => dispose)
  const registerFileAction = vi.fn<NonNullable<Sidebar['registerFileAction']>>(() => dispose)
  const sidebar: Sidebar = {
    openTab, registerTab, registerFileAction, registerFileViewer, updateTab: vi.fn(),
    getFileViewers: () => [{ id: 'code', title: () => 'Code', priority: -100, exts: [], fetchStrategy: 'fsRead',
      component: props => <span>{props.viewerId}:{props.path}</span> }],
  }
  const register = vi.fn(() => dispose)
  const registerSlot = vi.fn<ClientContext['slots']['register']>(() => vi.fn())
  const ctx: ClientContext = {
    slots: { inject: vi.fn((_name, setupSlot) => { effects.push(setupSlot()) }), register: registerSlot },
    locale: { getSnapshot: () => ({ active: locale }), subscribe: () => dispose, register },
    theme: { getTheme: () => ({ active: { colorScheme: theme } }) },
    on(event, listener) {
      expect(event).toBe('theme/change')
      change.add(listener)
      return () => { change.delete(listener) }
    },
    effect: setupEffect => { effects.push(setupEffect()) },
    inject: vi.fn<ClientContext['inject']>((_services, setupScope) => setupScope({ betterSidebar: sidebar, effect: ctx.effect })),
  }
  return {
    ctx, sidebar, openTab, streams, register, registerSlot, registerTab, registerFileViewer, registerFileAction, fetchMock, dispose,
    setLocale(value: string) { locale = value },
    setTheme(value: Theme) { theme = value; for (const listener of change) listener() },
    cleanup() { for (const fn of effects.reverse()) fn() },
  }
}

afterEach(() => { vi.unstubAllGlobals() })

test('soft registration waits for betterSidebar and unwinds without any sidebar service', () => {
  const { ctx, register, streams, cleanup } = setup()
  ctx.inject = vi.fn()
  apply(ctx)
  expect(ctx.inject).toHaveBeenCalledWith(['betterSidebar'], expect.any(Function))
  expect(register).toHaveBeenCalledTimes(2)
  expect(streams).toHaveLength(0)
  cleanup()
})

test('sidebar navigation and the main slot work without betterSidebar or a chat session', async () => {
  const { ctx, registerSlot, fetchMock, setLocale, streams, cleanup } = setup()
  ctx.inject = vi.fn()
  apply(ctx)
  expect(ctx.slots.inject).toHaveBeenCalledWith('sidebar.panellist', expect.any(Function))
  expect(ctx.slots.inject).toHaveBeenCalledWith('main', expect.any(Function))
  const [[nav, Icon], [panel, Page]] = registerSlot.mock.calls
  expect(nav).toMatchObject({ name: 'sidebar.panellist', id: pluginId, order: 22, locale: pluginId })
  expect(panel).toEqual({ name: 'main', key: pluginId, locale: pluginId })
  if (nav.name !== 'sidebar.panellist') throw new Error('Missing canvas navigation')
  expect(nav.label()).toBe('Analog Canvas')
  setLocale('zh-CN')
  expect(nav.label()).toBe('模拟电路画布')
  expect(renderToStaticMarkup(<Icon size={18} />)).toContain('<svg aria-hidden="true" width="18"')
  const element = Page({ size: 18 })
  if (!isValidElement<{ workspace: StandaloneWorkspace }>(element)) throw new Error('Missing canvas page')
  expect(element.type).toBe(StandaloneCanvasPage)
  const { workspace } = element.props
  expect(renderToStaticMarkup(element)).toContain('正在打开画布')
  expect(fetchMock).not.toHaveBeenCalled()
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: { workspaceRoot: '/home/test/AnalogCanvas', editors: [], instances: [] } }))
  const stop = workspace.mount()
  await vi.waitFor(() => expect(workspace.snapshot().tabs).toHaveLength(1))
  const initial = workspace.snapshot().tabs[0]
  workspace.client.sidebar.updateTab(initial.id, { meta: { editorInstanceId: 'initial' } }, STANDALONE_SESSION_ID)
  workspace.client.create(STANDALONE_SESSION_ID)
  const second = workspace.snapshot().tabs[1]
  expect(workspace.snapshot().active).toBe(second.id)
  const markup = renderToStaticMarkup(element)
  expect(markup).toContain('＋ 新建画布')
  expect(markup).toContain('打开工程')
  expect(markup).toContain('独立标签页打开')
  expect(markup.match(/ns-canvas-base ns-canvas-panel/g)).toHaveLength(2)
  expect(markup.match(/ns-canvas-sheet" hidden/g)).toHaveLength(1)
  expect(markup).toContain('aria-pressed="true" title="未命名画布 2"')
  workspace.select(initial.id)
  expect(renderToStaticMarkup(element)).toContain('aria-pressed="true" title="未命名画布 1"')
  expect(workspace.snapshot().tabs[0].meta?.editorInstanceId).toBe('initial')
  await workspace.client.openExternal(STANDALONE_SESSION_ID, file)
  expect(renderToStaticMarkup(element)).toContain('aria-pressed="true" title="ramp"')
  expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    '/novosense-analog-canvas/api/standalone/status', '/novosense-analog-canvas/api/standalone/project.openExternal',
  ])
  expect(streams).toHaveLength(0)
  stop()
  cleanup()
})

test('main page restores existing canvases without creating duplicates or consuming a chat reply', async () => {
  const { ctx, fetchMock } = setup()
  const workspace = new StandaloneWorkspace(ctx)
  const editors = [
    { ...target, surface: 'main', projectTitle: 'Bandgap' },
    { ...other, surface: 'tab', fileName: 'ramp.icproj.json' },
  ]
  const response = (items: unknown[]) => Response.json({ ok: true, data: { workspaceRoot: '/home/test/AnalogCanvas', editors: items, instances: [] } })
  fetchMock.mockResolvedValueOnce(response(editors))
  await workspace.load()
  expect(workspace.snapshot()).toMatchObject({ error: 'loadFailed', tabs: [] })
  fetchMock.mockResolvedValueOnce(response(editors.map(item => ({ ...item, sessionId: STANDALONE_SESSION_ID }))))
  await workspace.load()
  expect(workspace.snapshot().tabs).toMatchObject([
    { title: 'Bandgap', meta: { editorInstanceId: target.editorInstanceId } },
    { title: 'ramp.icproj.json', meta: { editorInstanceId: other.editorInstanceId } },
  ])
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

test('multi-instance tab, locale changes, compound extension dispatch and non-project JSON passthrough', async () => {
  const runtime = setup()
  apply(runtime.ctx)
  const tab = runtime.registerTab.mock.calls[0][0]
  expect(tab).toMatchObject({ id: pluginId, order: 58, multiple: true })
  expect(tab.dedupeKey({ id: 'tab', meta: { editorInstanceId: 'instance' } })).toBe('instance')
  expect(tab.dedupeKey({ id: 'new' })).toBeUndefined()
  expect(tab.title()).toBe('Analog Canvas')
  runtime.setLocale('zh-CN')
  expect(tab.title()).toBe('模拟电路画布')
  const viewer = runtime.registerFileViewer.mock.calls[0][0]
  expect(viewer.exts).toContain('json')
  expect(viewer.detect?.(file)).toBe(true)
  expect(viewer.detect?.(file + '.bak')).toBe(false)
  const props = { scope: target, path: '/lab/config.json', viewerId: viewer.id }
  expect(renderToStaticMarkup(viewer.component(props))).toContain('code:/lab/config.json')
  expect(renderToStaticMarkup(viewer.component({ ...props, path: file }))).toContain('用模拟电路画布打开')
  runtime.setLocale('en')
  expect(renderToStaticMarkup(viewer.component({ ...props, path: file }))).toContain('Open in Analog Canvas')
  const action = runtime.registerFileAction.mock.calls[0][0]
  expect(action.when({ ...target, isDir: false, path: file })).toBe(true)
  expect(action.when({ ...target, isDir: true, path: file })).toBe(false)
  expect(action.when({ ...target, isDir: false, path: props.path })).toBe(false)
  await action.run({ ...target, path: file, fail: vi.fn() })
  expect(String(runtime.fetchMock.mock.calls[0][0])).toMatch(/\/project\.openExternal$/)
  expect(runtime.openTab).toHaveBeenCalledWith(expect.objectContaining({ meta: { editorInstanceId: target.editorInstanceId } }), { sessionId: target.sessionId })
  runtime.cleanup()
  expect(runtime.dispose).toHaveBeenCalledTimes(5)
})

test('one SSE stream routes only open and focus to their session, with no extra metadata, and stops on cleanup', () => {
  const { ctx, streams, openTab, cleanup } = setup()
  apply(ctx)
  expect(streams).toHaveLength(1)
  const stream = streams[0]
  expect(stream.url.pathname).toBe('/novosense-analog-canvas/api/events')
  stream.emit('not json')
  stream.emit(JSON.stringify({ type: 'theme', ...target, title: 'ignored' }))
  stream.emit(JSON.stringify({ type: 'open', ...target }))
  for (const type of ['open', 'focus']) stream.emit(JSON.stringify({ ...other, type, title: 'canvas', url: 'private' }))
  expect(openTab).toHaveBeenCalledTimes(2)
  for (const [seed, scope] of openTab.mock.calls) {
    expect(scope).toEqual({ sessionId: other.sessionId })
    expect(seed).toEqual({ type: pluginId, id: `${pluginId}:${other.editorInstanceId}`, meta: { editorInstanceId: other.editorInstanceId }, title: 'canvas' })
  }
  cleanup()
  expect(stream.close).toHaveBeenCalledTimes(1)
  stream.emit(JSON.stringify({ type: 'open', ...target, title: 'after' }))
  expect(openTab).toHaveBeenCalledTimes(2)
})

test('mounted editors receive theme changes; focus never reclaims and only a matched open requests return', async () => {
  const { ctx, sidebar, setTheme, streams, fetchMock } = setup()
  const client = new CanvasClient(ctx, sidebar)
  const stop = client.listen()
  const recover = vi.fn()
  const unwatch = client.watch(target, recover)
  client.watch(other, vi.fn())
  setTheme('dark')
  unwatch()
  setTheme('light')
  expect(fetchMock.mock.calls.map(([endpoint, init]) => [String(endpoint).split('/').at(-1), JSON.parse(String(init?.body))])).toEqual([
    ['theme', { ...target, theme: 'dark' }], ['theme', { ...other, theme: 'dark' }], ['theme', { ...other, theme: 'light' }],
  ])
  client.watch(target, recover)
  streams[0].emit(JSON.stringify({ type: 'focus', ...target, title: 'one' }))
  streams[0].emit(JSON.stringify({ type: 'open', ...target, sessionId: 'wrong', title: 'two' }))
  expect(recover).not.toHaveBeenCalled()
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: {
    workspaceRoot: '/lab', instances: [{ ...target, connected: true, surface: 'standalone' }],
  } }))
  streams[0].emit(JSON.stringify({ type: 'open', ...target, title: 'one' }))
  await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(1))
  stop()
  setTheme('dark')
  expect(fetchMock).toHaveBeenCalledTimes(4)
})

test('open events only focus an active sidebar and never trigger a busy return', async () => {
  const { ctx, sidebar, openTab, streams, fetchMock } = setup()
  const client = new CanvasClient(ctx, sidebar)
  const stop = client.listen()
  const recover = vi.fn()
  client.watch(target, recover)
  for (const state of [{ surface: 'sidebar' }, { surface: 'standalone', handoff: 'committing' }]) {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: {
      workspaceRoot: '/lab', instances: [{ ...target, connected: true, ...state }],
    } }))
    streams[0].emit(JSON.stringify({ type: 'open', ...target, title: 'one' }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(recover).not.toHaveBeenCalled()
  }
  expect(openTab).toHaveBeenCalledTimes(2)
  expect(fetchMock.mock.calls.map(([endpoint]) => String(endpoint).split('/').at(-1))).toEqual(['status', 'status'])
  stop()
})

test('Canvas errors offer distinct localized next steps in both languages', () => {
  const { ctx, setLocale } = setup()
  const codes = ['TOO_LARGE', 'INVALID_FILE', 'CANVAS_NOT_INSTALLED', 'PORT_EXHAUSTED', 'FORBIDDEN']
  const keys = codes.map(code => errorKey(new ApiError(code), 'loadFailed'))
  expect(keys).toEqual(['tooLarge', 'invalidFile', 'notInstalled', 'portsBusy', 'accessDenied'])
  const english = messages(ctx.locale)
  setLocale('zh-CN')
  const chinese = messages(ctx.locale)
  for (const key of keys) {
    expect(english[key]).toMatch(/[a-z]/i)
    expect(chinese[key]).toMatch(/[\u4e00-\u9fff]/)
    expect(chinese[key]).not.toMatch(/[。.]$/)
  }
})

test('new tabs request independent instances; restoring a known id never allocates a new one', async () => {
  const { ctx, sidebar, fetchMock } = setup()
  const client = new CanvasClient(ctx, sidebar)
  const signal = new AbortController().signal
  await client.open(target.sessionId, undefined, signal)
  await client.open(target.sessionId, target.editorInstanceId, signal)
  expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { sessionId: target.sessionId, theme: 'light', newInstance: true }, { ...target, theme: 'light' },
  ])
})
