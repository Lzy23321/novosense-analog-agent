import { isValidElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, test, vi } from 'vitest'
import { ApiError } from '../src/client/api.ts'
import { CanvasClient } from '../src/client/canvas-client.ts'
import { CanvasSessionManager } from '../src/client/canvas-session-manager.ts'
import { getOptionalService, type ClientContext, type LayoutService, type Sidebar, type SidebarRightService } from '../src/client/client-context.ts'
import { CloseCoordinator, DIRTY_BACKGROUND_PROMPT_THRESHOLD, MAX_BACKGROUND_CANVASES, STUCK_LOADING_TIMEOUT_MS } from '../src/client/close-coordinator.ts'
import { BRIDGE_CHANNEL, BRIDGE_VERSION, parseBridgeMessage } from '../src/client/editor-bridge.ts'
import type { Connection } from '../src/client/event-socket.ts'
import { apply, inject as pluginInject } from '../src/client/index.tsx'
import { errorKey, messages, pluginId } from '../src/client/locales.ts'
import { StandaloneCanvasPage } from '../src/client/StandaloneCanvasPage.tsx'
import { StandaloneWorkspace } from '../src/client/standalone-workspace.ts'
import { STANDALONE_SESSION_ID, type Theme } from '../src/shared/types.ts'

const target = { sessionId: 'session-a', editorInstanceId: 'editor-a' }
const other = { sessionId: 'session-b', editorInstanceId: 'editor-b' }
const file = '/lab/ramp.icproj.json'

class FakeSocket extends EventTarget {
  readonly url: URL
  readonly close = vi.fn()
  constructor(url: string | URL) {
    super()
    this.url = new URL(String(url), 'http://localhost')
  }
  end(code = 1011) { this.dispatchEvent(Object.assign(new Event('close'), { code })) }
  emit(data: string) {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
}

function setup() {
  const streams: FakeSocket[] = []
  vi.stubGlobal('WebSocket', class extends FakeSocket {
    constructor(url: string | URL) { super(url); streams.push(this) }
  })
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const endpoint = String(input).split('/').at(-1)
    if (endpoint === 'theme') return Response.json({ ok: true, data: JSON.parse(String(init?.body)) })
    if (endpoint === 'status') return Response.json({ ok: true, data: {
      workspaceRoot: '/lab', instances: [target, other], claimed: true,
    } })
    if (endpoint === 'project.openExternal') return Response.json({ ok: true, data: { ...target, sessionId: String(input).includes('/standalone/') ? STANDALONE_SESSION_ID : target.sessionId, title: 'ramp' } })
    if (endpoint === 'open') return Response.json({ ok: true, data: { ...target, url: 'http://127.0.0.1:22000/auth/bootstrap?ticket=t1', defaultLibraryPath: '/lab/.analog-canvas' } })
    return Response.json({ ok: true, data: { ...target, title: 'canvas', surface: 'sidebar', connected: true, pairing: 'unpaired' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  let active = 'en-US'
  let scheme: Theme = 'light'
  let activePanel: string | null = null
  const localeListeners = new Set<() => void>()
  const themeListeners = new Set<() => void>()
  const layoutListeners = new Set<() => void>()
  const cleanups: (() => void)[] = []
  const dispose = vi.fn()
  const openTab = vi.fn()
  const updateTab = vi.fn()
  const register = vi.fn(() => dispose)
  const registerSlot = vi.fn<ClientContext['slots']['register']>(() => dispose)
  const registerTab = vi.fn<Sidebar['registerTab']>(() => dispose)
  const registerFileViewer = vi.fn<NonNullable<Sidebar['registerFileViewer']>>(() => dispose)
  const registerFileAction = vi.fn<NonNullable<Sidebar['registerFileAction']>>(() => dispose)
  const registerCloseHandler = vi.fn<SidebarRightService['registerCloseHandler']>(() => dispose)
  const selectPanel = vi.fn((id: string | null) => {
    activePanel = id
    for (const listener of layoutListeners) listener()
  })
  const codeViewer = vi.fn(() => 'code-view')
  const sidebar: Sidebar = {
    registerTab, openTab, updateTab, registerFileViewer, registerFileAction,
    getFileViewers: () => [{ id: 'code', title: () => 'Code', exts: ['json'], fetchStrategy: 'fsRead', priority: 1, component: codeViewer }],
  }
  const layout: LayoutService = {
    panelInfo: {
      getSnapshot: () => ({ activePanelId: activePanel }),
      subscribe: listener => { layoutListeners.add(listener); return () => layoutListeners.delete(listener) },
    },
    selectPanel,
  }
  const sidebarRight: SidebarRightService = { registerCloseHandler }
  const ctx: ClientContext = {
    effect: setupFn => { cleanups.push(setupFn()) },
    slots: { inject: vi.fn((_name, setupFn) => { cleanups.push(setupFn()) }), register: registerSlot },
    locale: {
      getSnapshot: () => ({ active }),
      subscribe: listener => { localeListeners.add(listener); return () => localeListeners.delete(listener) },
      register,
    },
    theme: { getTheme: () => ({ active: { colorScheme: scheme } }) },
    on: (_event, listener) => { themeListeners.add(listener); return () => themeListeners.delete(listener) },
    inject: vi.fn((services: string[], callback: (scope: Record<string, unknown>) => void) => {
      const scope: Record<string, unknown> = { effect: (setupFn: () => () => void) => { cleanups.push(setupFn()) } }
      if (services.includes('betterSidebar')) scope.betterSidebar = sidebar
      if (services.includes('layout')) scope.layout = layout
      if (services.includes('sidebarRight')) scope.sidebarRight = sidebarRight
      callback(scope)
    }) as unknown as ClientContext['inject'],
  }
  return {
    ctx, sidebar, layout, sidebarRight, streams, fetchMock, openTab, updateTab, register, registerSlot,
    registerTab, registerFileViewer, registerFileAction, registerCloseHandler, selectPanel, codeViewer, dispose,
    setLocale: (next: string) => { active = next; for (const listener of localeListeners) listener() },
    setTheme: (next: Theme) => { scheme = next; for (const listener of themeListeners) listener() },
    setActivePanel: (next: string | null) => { activePanel = next; for (const listener of layoutListeners) listener() },
    cleanup: () => { for (const stop of cleanups.splice(0)) stop() },
  }
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

test('soft registration waits for betterSidebar and unwinds without any sidebar service', () => {
  const { ctx, register, streams, cleanup } = setup()
  ctx.inject = vi.fn()
  apply(ctx)
  expect(ctx.inject).toHaveBeenCalledWith(['betterSidebar'], expect.any(Function))
  expect(ctx.inject).toHaveBeenCalledWith(['layout'], expect.any(Function))
  expect(ctx.inject).toHaveBeenCalledWith(['sidebarRight'], expect.any(Function))
  expect(register).toHaveBeenCalledTimes(2)
  expect(streams).toHaveLength(0)
  cleanup()
})

test('sidebar navigation and the main slot work without betterSidebar, with close button, path hint and empty state', async () => {
  const { ctx, registerSlot, fetchMock, setLocale, streams, cleanup } = setup()
  ctx.inject = vi.fn()
  apply(ctx)
  expect(ctx.slots.inject).toHaveBeenCalledWith('sidebar.panellist', expect.any(Function))
  expect(ctx.slots.inject).toHaveBeenCalledWith('main', expect.any(Function))
  expect(ctx.slots.inject).toHaveBeenCalledWith('shell.overlay', expect.any(Function))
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
  fetchMock.mockResolvedValueOnce(Response.json({
    ok: true,
    data: { workspaceRoot: '/home/test/AnalogCanvas', defaultLibraryPath: '/home/test/AnalogCanvas/.analog-canvas', editors: [], instances: [] },
  }))
  const stop = workspace.mount()
  await vi.waitFor(() => expect(workspace.snapshot().tabs).toHaveLength(1))
  const initial = workspace.snapshot().tabs[0]
  workspace.client.sidebar.updateTab(initial.id, { meta: { editorInstanceId: 'initial' } }, STANDALONE_SESSION_ID)
  workspace.client.create(STANDALONE_SESSION_ID)
  const second = workspace.snapshot().tabs[1]
  expect(workspace.snapshot().active).toBe(second.id)
  const markup = renderToStaticMarkup(element)
  expect(markup).toContain('aria-label="新建画布"')
  expect(markup).toContain('aria-label="关闭画布: 未命名画布 2"')
  expect(markup).toContain('默认保存路径')
  expect(markup.match(/ns-canvas-base ns-canvas-panel/g)).toHaveLength(2)
  expect(markup.match(/ns-canvas-sheet" hidden/g)).toHaveLength(1)
  expect(markup).toContain('aria-selected="true"')
  workspace.select(initial.id)
  expect(workspace.snapshot().active).toBe(initial.id)
  // Unmounting StandaloneCanvasPage preserves tabs so returning never loses open canvases.
  stop()
  expect(workspace.snapshot().tabs).toHaveLength(2)
  // Closing all tabs transitions cleanly into the empty workbench state.
  workspace.removeTab(second.id)
  workspace.removeTab(initial.id)
  expect(workspace.snapshot().empty).toBe(true)
  const emptyMarkup = renderToStaticMarkup(element)
  expect(emptyMarkup).toContain('暂无打开的画布')
  expect(emptyMarkup).toContain('打开工程')
  expect(streams).toHaveLength(0)
  cleanup()
})

test('main page restores existing canvases without creating duplicates or consuming a chat reply', async () => {
  const { ctx, fetchMock } = setup()
  const workspace = new StandaloneWorkspace(ctx)
  const editors = [
    { ...target, surface: 'main', projectTitle: 'Bandgap' },
    { ...other, surface: 'tab', fileName: 'ramp.icproj.json' },
  ]
  const response = (items: unknown[]) => Response.json({
    ok: true,
    data: { workspaceRoot: '/home/test/AnalogCanvas', defaultLibraryPath: '/home/test/AnalogCanvas/.analog-canvas', editors: items, instances: [] },
  })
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
  expect(renderToStaticMarkup(viewer.component(props))).toBe('code-view')
  const action = runtime.registerFileAction.mock.calls[0][0]
  expect(action.when({ isDir: false, sessionId: target.sessionId, path: file })).toBe(true)
  expect(action.when({ isDir: true, sessionId: target.sessionId, path: file })).toBe(false)
  await action.run({ sessionId: target.sessionId, path: file, fail: vi.fn() })
  expect(String(runtime.fetchMock.mock.calls[0][0])).toMatch(/\/project\.openExternal$/)
  expect(runtime.openTab).toHaveBeenCalledWith(expect.objectContaining({ meta: { editorInstanceId: target.editorInstanceId } }), { sessionId: target.sessionId })
  expect(runtime.registerCloseHandler).toHaveBeenCalledWith(pluginId, expect.any(Function))
  runtime.cleanup()
  expect(runtime.dispose).toHaveBeenCalledTimes(9)
})

test('one WebSocket routes validated open and focus to their session, with no extra metadata, and stops on cleanup', async () => {
  const { ctx, streams, openTab, cleanup } = setup()
  apply(ctx)
  expect(streams).toHaveLength(1)
  const stream = streams[0]
  expect(stream.url.pathname).toBe('/novosense-analog-canvas/api/ws')
  stream.emit('not json')
  stream.emit(JSON.stringify({ type: 'theme', ...target, title: 'ignored' }))
  stream.emit(JSON.stringify({ type: 'open', ...target }))
  for (const [sequence, type] of [[1, 'open'], [1, 'open'], [2, 'focus']]) {
    stream.emit(JSON.stringify({ ...other, type, sequence, title: 'canvas', url: 'private' }))
  }
  await vi.waitFor(() => expect(openTab).toHaveBeenCalledTimes(2))
  for (const [seed, scope] of openTab.mock.calls) {
    expect(scope).toEqual({ sessionId: other.sessionId })
    expect(seed).toEqual({ type: pluginId, id: `${pluginId}:${other.editorInstanceId}`, meta: { editorInstanceId: other.editorInstanceId }, title: 'canvas' })
  }
  cleanup()
  expect(stream.close).toHaveBeenCalledTimes(1)
  stream.emit(JSON.stringify({ type: 'open', sequence: 3, ...target, title: 'after' }))
  expect(openTab).toHaveBeenCalledTimes(2)
})

test('two pages reconcile one replay through status and only the winning page opens the editor', async () => {
  const { ctx, sidebar, openTab, streams, fetchMock } = setup()
  const secondOpen = vi.fn()
  const stop = new CanvasClient(ctx, sidebar).listen()
  const stopSecond = new CanvasClient(ctx, { ...sidebar, openTab: secondOpen }).listen()
  const event = JSON.stringify({ ...target, title: 'one', type: 'open', sequence: 42 })
  for (const claimed of [true, false]) fetchMock.mockResolvedValueOnce(Response.json({
    ok: true, data: { workspaceRoot: '/lab', claimed, instances: [target] },
  }))
  for (const stream of streams) {
    stream.emit(event)
    stream.emit(event)
  }
  await vi.waitFor(() => expect(openTab).toHaveBeenCalledTimes(1))
  expect(secondOpen).not.toHaveBeenCalled()
  expect(fetchMock).toHaveBeenCalledTimes(2)
  for (const [url, init] of fetchMock.mock.calls) {
    expect(String(url)).toMatch(/\/status$/)
    expect(JSON.parse(String(init?.body))).toEqual({
      sessionId: target.sessionId, claim: { editorInstanceId: target.editorInstanceId, sequence: 42, mounted: false },
    })
  }
  stop()
  stopSecond()
})

test('background pages wait for visibility and ignore a claim already handled by another tab', async () => {
  const doc = Object.assign(new EventTarget(), { hidden: true, baseURI: 'https://test.invalid/reverse/' })
  vi.stubGlobal('document', doc)
  const { ctx, sidebar, openTab, streams, fetchMock } = setup()
  const stop = new CanvasClient(ctx, sidebar).listen()
  expect(streams[0].url.href).toBe('wss://test.invalid/reverse/novosense-analog-canvas/api/ws')
  streams[0].emit(JSON.stringify({ ...target, title: 'tab', sequence: 1, type: 'open' }))
  expect(fetchMock).not.toHaveBeenCalled()
  fetchMock.mockResolvedValueOnce(Response.json({
    ok: true, data: { workspaceRoot: '/lab', claimed: false, instances: [target] },
  }))
  doc.hidden = false
  doc.dispatchEvent(new Event('visibilitychange'))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(openTab).not.toHaveBeenCalled()
  stop()
})

test('injected sockets back off once, reconcile a missed open and stop on page exit', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  const { ctx, sidebar, openTab } = setup()
  const sockets: FakeSocket[] = []
  const openWebSocket = vi.fn((path: string) => {
    const current = new FakeSocket(path)
    sockets.push(current)
    return current
  })
  const stop = new CanvasClient(ctx, sidebar, undefined, undefined, { openWebSocket }).listen()
  expect(openWebSocket).toHaveBeenCalledWith('/novosense-analog-canvas/api/ws')
  for (const wait of [500, 1000]) {
    const socket = sockets.at(-1)!
    socket.dispatchEvent(new Event('error'))
    socket.end(); socket.end()
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(wait - 1)
    expect(sockets.at(-1)).toBe(socket)
    vi.advanceTimersByTime(wait / 4 + 1)
    expect(sockets.at(-1)).not.toBe(socket)
  }
  sockets[2].dispatchEvent(new Event('open'))
  sockets[2].emit(JSON.stringify({ ...other, type: 'open', sequence: 99, title: 'late' }))
  await vi.advanceTimersByTimeAsync(0)
  expect(openTab).toHaveBeenCalledTimes(1)
  window.dispatchEvent(new Event('pagehide'))
  expect(sockets[2].close).toHaveBeenCalledTimes(1)
  window.dispatchEvent(new Event('pageshow'))
  sockets[3].end(4403)
  vi.advanceTimersByTime(30000)
  expect(sockets).toHaveLength(4)
  stop()
})

test('mounted editors receive theme and locale changes; focus never reclaims and only a matched open requests return', async () => {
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
    ['theme', { ...target, theme: 'dark', locale: 'en' }],
    ['theme', { ...other, theme: 'dark', locale: 'en' }],
    ['theme', { ...other, theme: 'light', locale: 'en' }],
  ])
  client.watch(target, recover)
  streams[0].emit(JSON.stringify({ type: 'focus', sequence: 1, ...target, title: 'one' }))
  streams[0].emit(JSON.stringify({ type: 'open', sequence: 2, ...target, sessionId: 'wrong', title: 'two' }))
  expect(recover).not.toHaveBeenCalled()
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: {
    workspaceRoot: '/lab', claimed: true, defaultLibraryPath: '/lab/.analog-canvas', instances: [{ ...target, connected: true, surface: 'standalone' }],
  } }))
  streams[0].emit(JSON.stringify({ type: 'open', sequence: 3, ...target, title: 'one' }))
  await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(1))
  stop()
  setTheme('dark')
  expect(fetchMock).toHaveBeenCalledTimes(5)
})

test('open events only focus an active sidebar and never trigger a busy return', async () => {
  const { ctx, sidebar, openTab, streams, fetchMock } = setup()
  const client = new CanvasClient(ctx, sidebar)
  const stop = client.listen()
  const recover = vi.fn()
  client.watch(target, recover)
  let sequence = 0
  for (const state of [{ surface: 'sidebar' }, { surface: 'standalone', handoff: 'committing' }]) {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: {
      workspaceRoot: '/lab', claimed: true, defaultLibraryPath: '/lab/.analog-canvas', instances: [{ ...target, connected: true, ...state }],
    } }))
    streams[0].emit(JSON.stringify({ type: 'open', sequence: ++sequence, ...target, title: 'one' }))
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
    { sessionId: target.sessionId, theme: 'light', locale: 'en', newInstance: true },
    { ...target, theme: 'light', locale: 'en' },
  ])
})

test('editor bridge validates channel, version, instance id and state shape strictly', () => {
  expect(parseBridgeMessage({ channel: BRIDGE_CHANNEL, version: BRIDGE_VERSION, editorInstanceId: 'e1', type: 'open-project' }, 'e1'))
    .toEqual({ type: 'open-project', editorInstanceId: 'e1' })
  expect(parseBridgeMessage({ channel: BRIDGE_CHANNEL, version: BRIDGE_VERSION, editorInstanceId: 'e2', type: 'open-project' }, 'e1'))
    .toBeNull()
  expect(parseBridgeMessage({ channel: 'wrong', version: BRIDGE_VERSION, editorInstanceId: 'e1', type: 'new-canvas' }, 'e1'))
    .toBeNull()
  const state = { projectTitle: 'Bandgap', filePath: null, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: false, sequence: 3 }
  expect(parseBridgeMessage({ channel: BRIDGE_CHANNEL, version: BRIDGE_VERSION, editorInstanceId: 'e1', type: 'state', state }, 'e1'))
    .toEqual({ type: 'state', editorInstanceId: 'e1', state })
})

test('CloseCoordinator handles sidebar close with save-and-close, conflict recovery, continue editing, and discard', async () => {
  const fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchMock)
  const sessions = new CanvasSessionManager()
  const hooks = {
    removeMainTab: vi.fn(),
    focusMainTab: vi.fn(),
    returnToMainPanel: vi.fn(),
    reopenSidebarTab: vi.fn(),
  }
  const coordinator = new CloseCoordinator(sessions, hooks)
  const dirtyState = { projectTitle: 'New Circuit', filePath: null, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: false, sequence: 2 }
  sessions.register({
    editorInstanceId: 'ed-1', sessionId: 'sess-1', tabId: 'tab-1',
    defaultLibraryPath: '/lab/.analog-canvas', ownerGeneration: 1,
  })
  sessions.updateState('ed-1', dirtyState)

  // Inspect returns dirty -> opens 3-button prompt with prefilled project name.
  fetchMock.mockResolvedValueOnce(Response.json({
    ok: true, data: { sessionId: 'sess-1', editorInstanceId: 'ed-1', ownerGeneration: 1, state: dirtyState },
  }))
  await coordinator.requestCloseByTab('sess-1', 'tab-1', 'sidebar')
  expect(coordinator.snapshot().prompt).toMatchObject({ kind: 'close-tab', origin: 'sidebar', projectName: 'New Circuit' })

  // User edits project name for first save, hits a conflict -> stays open, never calls editor.close.
  coordinator.setPromptProjectName('ed-1', 'Bandgap_v1')
  fetchMock.mockResolvedValueOnce(Response.json({
    ok: true, data: { sessionId: 'sess-1', editorInstanceId: 'ed-1', result: { status: 'conflict', dirty: true } },
  }))
  await coordinator.saveAndClosePrompt()
  expect(coordinator.snapshot().prompt?.kind).toBe('close-tab')
  expect(sessions.get('ed-1')).toBeDefined()

  // User chooses continue editing -> sidebar reopens the SAME live instance.
  coordinator.continueEditingPrompt()
  expect(coordinator.snapshot().prompt).toBeNull()
  expect(hooks.reopenSidebarTab).toHaveBeenCalledWith('sess-1', 'ed-1', 'New Circuit')

  // Next close attempt: save succeeds cleanly -> closes and destroys session.
  fetchMock.mockResolvedValueOnce(Response.json({
    ok: true, data: { sessionId: 'sess-1', editorInstanceId: 'ed-1', ownerGeneration: 1, state: dirtyState },
  }))
  await coordinator.requestCloseByTab('sess-1', 'tab-1', 'sidebar')
  coordinator.setPromptProjectName('ed-1', 'Bandgap_v1')
  fetchMock.mockResolvedValueOnce(Response.json({
    ok: true, data: { sessionId: 'sess-1', editorInstanceId: 'ed-1', result: { status: 'saved', dirty: false, filePath: '/lab/.analog-canvas/Bandgap_v1/project.icproj.json', projectTitle: 'Bandgap_v1' } },
  }))
  fetchMock.mockResolvedValueOnce(Response.json({
    ok: true, data: { sessionId: 'sess-1', editorInstanceId: 'ed-1', closed: true },
  }))
  await coordinator.saveAndClosePrompt()
  expect(coordinator.snapshot().prompt).toBeNull()
  expect(sessions.get('ed-1')).toBeUndefined()
  expect(coordinator.snapshot().toasts.at(-1)?.message).toBe('savedToast')
  expect(JSON.parse(String(fetchMock.mock.calls.at(-2)?.[1]?.body))).toEqual({
    sessionId: 'sess-1', editorInstanceId: 'ed-1', projectName: 'Bandgap_v1',
  })
  expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({
    sessionId: 'sess-1', editorInstanceId: 'ed-1', expectedGeneration: 1,
  })
  coordinator.dispose()
  sessions.dispose()
})

test('CloseCoordinator leave-main prompts on dirty canvases, saves without closing, and preserves parked sessions', async () => {
  const fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchMock)
  const sessions = new CanvasSessionManager()
  const hooks = {
    removeMainTab: vi.fn(),
    focusMainTab: vi.fn(),
    returnToMainPanel: vi.fn(),
    reopenSidebarTab: vi.fn(),
  }
  const coordinator = new CloseCoordinator(sessions, hooks)
  const dirtyState = { projectTitle: 'OpAmp', filePath: null, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: false, sequence: 1 }
  sessions.register({
    editorInstanceId: 'main-1', sessionId: STANDALONE_SESSION_ID, tabId: 'tab-main-1',
    defaultLibraryPath: '/home/u/AnalogCanvas/.analog-canvas', ownerGeneration: 2,
  })
  sessions.updateState('main-1', dirtyState)

  fetchMock.mockResolvedValueOnce(Response.json({
    ok: true, data: { sessionId: STANDALONE_SESSION_ID, editorInstanceId: 'main-1', ownerGeneration: 2, state: dirtyState },
  }))
  await coordinator.handleMainPanelLeave()
  expect(coordinator.snapshot().prompt?.kind).toBe('leave-main')

  fetchMock.mockResolvedValueOnce(Response.json({
    ok: true, data: { sessionId: STANDALONE_SESSION_ID, editorInstanceId: 'main-1', result: { status: 'saved', dirty: false, filePath: '/home/u/AnalogCanvas/.analog-canvas/OpAmp/project.icproj.json', projectTitle: 'OpAmp' } },
  }))
  await coordinator.saveFromLeavePrompt()
  expect(coordinator.snapshot().prompt).toBeNull()
  // Canvas remains alive (parked) and clean, never closed on leave-main.
  expect(sessions.get('main-1')?.state.dirty).toBe(false)
  expect(hooks.removeMainTab).not.toHaveBeenCalled()
  coordinator.dispose()
  sessions.dispose()
})

test('CloseCoordinator serializes concurrent close prompts and preserves prompt when close rejects with UNSAVED_CHANGES', async () => {
  const fetchMock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchMock)
  const sessions = new CanvasSessionManager()
  const hooks = {
    removeMainTab: vi.fn(),
    focusMainTab: vi.fn(),
    returnToMainPanel: vi.fn(),
    reopenSidebarTab: vi.fn(),
  }
  const coordinator = new CloseCoordinator(sessions, hooks)
  const d1 = { projectTitle: 'First', filePath: null, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: false, sequence: 1 }
  const d2 = { projectTitle: 'Second', filePath: null, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: false, sequence: 1 }
  sessions.register({ editorInstanceId: 'c1', sessionId: STANDALONE_SESSION_ID, tabId: 't1', ownerGeneration: 1 })
  sessions.register({ editorInstanceId: 'c2', sessionId: STANDALONE_SESSION_ID, tabId: 't2', ownerGeneration: 1 })
  sessions.updateState('c1', d1)
  sessions.updateState('c2', d2)

  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: { sessionId: STANDALONE_SESSION_ID, editorInstanceId: 'c1', ownerGeneration: 1, state: d1 } }))
  await coordinator.requestClose('c1', 'main')
  // Second close arrives while first prompt is still open -> queued, must not clobber first prompt.
  await coordinator.requestClose('c2', 'main')
  expect(coordinator.snapshot().prompt).toMatchObject({ kind: 'close-tab', item: { editorInstanceId: 'c1' } })

  // First save succeeds, but editor.close rejects with UNSAVED_CHANGES -> prompt must stay open and NO saved toast fires.
  fetchMock
    .mockResolvedValueOnce(Response.json({ ok: true, data: { sessionId: STANDALONE_SESSION_ID, editorInstanceId: 'c1', result: { status: 'saved', dirty: false, filePath: '/a/First/project.icproj.json', projectTitle: 'First' } } }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'UNSAVED_CHANGES', message: 'dirty again' } }, { status: 409 }))
  await coordinator.saveAndClosePrompt()
  expect(coordinator.snapshot().prompt).toMatchObject({ kind: 'close-tab', item: { editorInstanceId: 'c1' } })
  expect(coordinator.snapshot().toasts).toHaveLength(0)

  // User discards c1 -> c2 automatically dequeues and prompts.
  fetchMock
    .mockResolvedValueOnce(Response.json({ ok: true, data: { sessionId: STANDALONE_SESSION_ID, editorInstanceId: 'c1', closed: true } }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: { sessionId: STANDALONE_SESSION_ID, editorInstanceId: 'c2', ownerGeneration: 1, state: d2 } }))
  await coordinator.discardAndClosePrompt()
  await vi.waitFor(() => expect(coordinator.snapshot().prompt).toMatchObject({ kind: 'close-tab', item: { editorInstanceId: 'c2' } }))
  coordinator.continueEditingPrompt()
  expect(coordinator.snapshot().prompt).toBeNull()
  coordinator.dispose()
  sessions.dispose()
})

function createStrictCordisRuntime(options: { connection?: Connection; failThemeOn?: boolean } = {}) {
  const base = setup()
  const activeTabs = new Set<string>()
  const activeViewers = new Set<string>()
  const activeActions = new Set<string>()
  const activeCloseHandlers = new Set<string>()

  const trackedSidebar: Sidebar = {
    ...base.sidebar,
    registerTab: descriptor => {
      activeTabs.add(descriptor.id)
      base.registerTab(descriptor)
      return () => { activeTabs.delete(descriptor.id); base.dispose() }
    },
    registerFileViewer: descriptor => {
      activeViewers.add(descriptor.id)
      base.registerFileViewer(descriptor)
      return () => { activeViewers.delete(descriptor.id); base.dispose() }
    },
    registerFileAction: descriptor => {
      activeActions.add(descriptor.id)
      base.registerFileAction(descriptor)
      return () => { activeActions.delete(descriptor.id); base.dispose() }
    },
  }
  const trackedSidebarRight: SidebarRightService = {
    registerCloseHandler: (kind, handler) => {
      activeCloseHandlers.add(kind)
      base.registerCloseHandler(kind, handler)
      return () => { activeCloseHandlers.delete(kind); base.dispose() }
    },
  }

  const allServices: Record<string, unknown> = {
    slots: base.ctx.slots,
    locale: base.ctx.locale,
    theme: base.ctx.theme,
    betterSidebar: trackedSidebar,
    layout: base.layout,
    sidebarRight: trackedSidebarRight,
    ...(options.connection ? { connection: options.connection } : {}),
  }

  const builtins = new Set(['effect', 'inject', 'get', 'on', 'once', 'off', 'emit', 'dispose'])
  interface ChildFiber {
    deps: readonly string[]
    callback: (scope: Record<string, unknown>) => void
    disposers: (() => void)[]
    mount(): void
    dispose(): void
  }
  const childFibers: ChildFiber[] = []
  const rootDisposers: (() => void)[] = []

  function makeContextProxy(allowed: ReadonlySet<string>, disposers: (() => void)[]): ClientContext {
    const target: Record<string, unknown> = {
      effect: (setupFn: () => () => void) => {
        const stop = setupFn()
        if (typeof stop === 'function') disposers.push(stop)
      },
      get: (name: string) => allServices[name],
      on: (event: 'theme/change', listener: () => void) => {
        if (options.failThemeOn) throw new Error('theme listener failed')
        return base.ctx.on(event, listener)
      },
      inject: (deps: readonly string[], callback: (scope: Record<string, unknown>) => void) => {
        const childDisposers: (() => void)[] = []
        const childAllowed = new Set([...allowed, ...deps])
        const fiber: ChildFiber = {
          deps,
          callback,
          disposers: childDisposers,
          dispose() {
            for (const stop of childDisposers.splice(0).reverse()) stop()
          },
          mount() {
            fiber.dispose()
            const scope = makeContextProxy(childAllowed, childDisposers) as unknown as Record<string, unknown>
            try {
              callback(scope)
            } catch (error) {
              fiber.dispose()
              throw error
            }
          },
        }
        childFibers.push(fiber)
        fiber.mount()
      },
    }
    return new Proxy(target, {
      get(obj, prop, receiver) {
        if (typeof prop === 'symbol') return Reflect.get(obj, prop, receiver)
        if (builtins.has(prop)) return Reflect.get(obj, prop, receiver)
        if (!allowed.has(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`)
        }
        return allServices[prop]
      },
    }) as unknown as ClientContext
  }

  const rootAllowed = new Set<string>(pluginInject)
  const ctx = makeContextProxy(rootAllowed, rootDisposers)
  return {
    ...base,
    ctx,
    activeTabs,
    activeViewers,
    activeActions,
    activeCloseHandlers,
    childFibers,
    disposeAll() {
      for (const fiber of [...childFibers].reverse()) fiber.dispose()
      for (const stop of rootDisposers.splice(0).reverse()) stop()
    },
    remountSidebar() {
      const fiber = childFibers.find(item => item.deps.includes('betterSidebar'))
      if (!fiber) throw new Error('betterSidebar fiber not registered')
      fiber.mount()
    },
  }
}

test('strict Cordis Proxy: applies cleanly with connection via ctx.get and keeps tab, viewer and file action registered', () => {
  const sockets: FakeSocket[] = []
  const openWebSocket = vi.fn((path: string) => {
    const socket = new FakeSocket(path)
    sockets.push(socket)
    return socket
  })
  const runtime = createStrictCordisRuntime({ connection: { openWebSocket } })
  expect(() => apply(runtime.ctx)).not.toThrow()
  expect(openWebSocket).toHaveBeenCalledWith('/novosense-analog-canvas/api/ws')
  expect(runtime.streams).toHaveLength(0)
  expect([...runtime.activeTabs]).toEqual([pluginId])
  expect([...runtime.activeViewers]).toEqual([`${pluginId}:project`])
  expect([...runtime.activeActions]).toEqual([`${pluginId}:open`])
  expect([...runtime.activeCloseHandlers]).toEqual([pluginId])
  expect(getOptionalService(runtime.ctx, 'connection')?.openWebSocket).toBe(openWebSocket)

  runtime.disposeAll()
  expect(sockets[0].close).toHaveBeenCalledTimes(1)
  expect(runtime.activeTabs.size).toBe(0)
  expect(runtime.activeViewers.size).toBe(0)
  expect(runtime.activeActions.size).toBe(0)
})

test('strict Cordis Proxy: falls back to WebSocket when connection is absent and supports sidebar remount/dispose', () => {
  const runtime = createStrictCordisRuntime()
  expect(() => apply(runtime.ctx)).not.toThrow()
  expect(runtime.streams).toHaveLength(1)
  expect([...runtime.activeTabs]).toEqual([pluginId])
  expect([...runtime.activeViewers]).toEqual([`${pluginId}:project`])
  expect([...runtime.activeActions]).toEqual([`${pluginId}:open`])

  // Remounting betterSidebar disposes old registrations & socket and cleanly re-registers everything.
  runtime.remountSidebar()
  expect(runtime.streams[0].close).toHaveBeenCalledTimes(1)
  expect(runtime.streams).toHaveLength(2)
  expect([...runtime.activeTabs]).toEqual([pluginId])
  expect([...runtime.activeViewers]).toEqual([`${pluginId}:project`])
  expect([...runtime.activeActions]).toEqual([`${pluginId}:open`])

  runtime.disposeAll()
  expect(runtime.streams[1].close).toHaveBeenCalledTimes(1)
  expect(runtime.activeTabs.size).toBe(0)
  expect(runtime.activeViewers.size).toBe(0)
  expect(runtime.activeActions.size).toBe(0)
})

test('strict Cordis Proxy: uninjected property access throws and rolls back all fiber effects', () => {
  const runtime = createStrictCordisRuntime()
  const disposed = vi.fn()
  expect(() => {
    runtime.ctx.inject(['betterSidebar'], scope => {
      scope.effect(() => disposed, 'probe')
      // Direct access to an uninjected service must throw like @deepseek-ai/cordis ReflectService.
      void (scope as unknown as Record<string, unknown>).connection
    })
  }).toThrow('cannot get property "connection" without inject')
  expect(disposed).toHaveBeenCalledTimes(1)
})

test('strict Cordis Proxy & CanvasClient.listen: partial init failure rolls back visibilitychange, socket and sidebar effects', () => {
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    head: { querySelector: () => null, appendChild: () => {} },
    createElement: () => ({ dataset: {}, textContent: '', remove: () => {} }),
  })
  const addSpy = vi.spyOn(doc, 'addEventListener')
  vi.stubGlobal('document', doc)
  const runtime = createStrictCordisRuntime({ failThemeOn: true })

  expect(() => apply(runtime.ctx)).toThrow('theme listener failed')
  // All effects registered in the betterSidebar fiber before listen() threw must be rolled back.
  expect(runtime.activeTabs.size).toBe(0)
  expect(runtime.activeViewers.size).toBe(0)
  expect(runtime.activeActions.size).toBe(0)
  // The socket created inside listen() before listenTheme() threw must be closed cleanly.
  expect(runtime.streams).toHaveLength(1)
  expect(runtime.streams[0].close).toHaveBeenCalledTimes(1)
  // The visibilitychange listener signal must be aborted so no listener leaks.
  const visCall = addSpy.mock.calls.find(([event]) => event === 'visibilitychange')
  const signal = (visCall?.[2] as AddEventListenerOptions | undefined)?.signal
  expect(signal?.aborted).toBe(true)
  runtime.disposeAll()
})

test('parseBridgeMessage accepts ownerGeneration on state messages', () => {
  const parsed = parseBridgeMessage({
    channel: BRIDGE_CHANNEL,
    version: BRIDGE_VERSION,
    editorInstanceId: 'ed-gen',
    type: 'state',
    ownerGeneration: 4,
    state: { projectTitle: 'Amp', filePath: '/lab/amp.icproj.json', dirty: false, unsafe: false, busy: false, pendingEdits: false, bound: true, sequence: 2 },
  }, 'ed-gen')
  expect(parsed).toMatchObject({ type: 'state', editorInstanceId: 'ed-gen', ownerGeneration: 4 })
})

test('same-session openExternal FILE_CONFLICT focuses existing tab and StandaloneWorkspace dedupes by editorInstanceId', async () => {
  const { ctx, sidebar, openTab, fetchMock, cleanup } = setup()
  const sessions = new CanvasSessionManager()
  const coordinator = new CloseCoordinator(sessions, {
    removeMainTab: vi.fn(), focusMainTab: vi.fn(), returnToMainPanel: vi.fn(), reopenSidebarTab: vi.fn(),
  })
  sessions.register({ editorInstanceId: 'ed-same', sessionId: 'session-a', tabId: 'tab-same', title: 'Amp', filePath: file, ownerGeneration: 2 })
  sessions.updateState('ed-same', { projectTitle: 'Amp', filePath: file, dirty: false, unsafe: false, busy: false, pendingEdits: false, bound: true, sequence: 1 })
  fetchMock.mockResolvedValueOnce(Response.json({
    ok: false,
    error: { code: 'FILE_CONFLICT', message: 'already open', owner: { editorInstanceId: 'ed-same', sessionId: 'session-a', surface: 'sidebar', ownerGeneration: 2, projectTitle: 'Amp', filePath: file, dirty: false } },
  }, { status: 409 }))

  const client = new CanvasClient(ctx, sidebar, sessions, coordinator)
  await expect(client.openExternal('session-a', file)).resolves.toBeUndefined()
  expect(coordinator.snapshot().prompt).toBeNull()
  expect(openTab).toHaveBeenCalledWith(expect.objectContaining({ meta: { editorInstanceId: 'ed-same' } }), { sessionId: 'session-a' })

  // StandaloneWorkspace dedupes openTab by meta.editorInstanceId even when tab IDs differ
  const workspace = new StandaloneWorkspace(ctx, sessions, coordinator)
  workspace.client.sidebar.openTab({ type: pluginId, id: 'uuid-1', meta: { editorInstanceId: 'ed-main' }, title: 'MainAmp' }, { sessionId: STANDALONE_SESSION_ID })
  workspace.client.sidebar.openTab({ type: pluginId, id: `${pluginId}:ed-main`, meta: { editorInstanceId: 'ed-main' }, title: 'MainAmp' }, { sessionId: STANDALONE_SESSION_ID })
  expect(workspace.snapshot().tabs).toHaveLength(1)
  expect(workspace.snapshot().active).toBe('uuid-1')
  coordinator.dispose()
  sessions.dispose()
  cleanup()
})

test('cross-session conflict handover supports clean move, dirty save-and-move, UNSAVED_CHANGES upgrade, and busy/standalone guards', async () => {
  const { ctx, sidebar, openTab, fetchMock, cleanup } = setup()
  const sessions = new CanvasSessionManager()
  const closeSidebarTab = vi.fn()
  const navigateToSession = vi.fn()
  const reopenSidebarTab = vi.fn()
  const coordinator = new CloseCoordinator(sessions, {
    removeMainTab: vi.fn(),
    focusMainTab: vi.fn(),
    returnToMainPanel: vi.fn(),
    reopenSidebarTab,
    closeSidebarTab,
    navigateToSession,
    describeSession: sid => sid === 'session-a' ? '放大器设计' : undefined,
  })
  sessions.register({ editorInstanceId: 'ed-a', sessionId: 'session-a', tabId: 'tab-a', title: 'Amp', filePath: file, ownerGeneration: 3 })
  sessions.updateState('ed-a', { projectTitle: 'Amp', filePath: file, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: true, sequence: 2 })

  const dirtyOwner = {
    editorInstanceId: 'ed-a', sessionId: 'session-a', surface: 'sidebar' as const, ownerGeneration: 3,
    projectTitle: 'Amp', filePath: file, dirty: true, pairing: 'paired' as const, agentBusy: false,
  }
  fetchMock
    .mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'FILE_CONFLICT', message: 'busy', owner: dirtyOwner } }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: { sessionId: 'session-a', editorInstanceId: 'ed-a', ownerGeneration: 3, state: { projectTitle: 'Amp', filePath: file, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: true, sequence: 3 } } }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: { sessionId: 'session-a', editorInstanceId: 'ed-a', result: { status: 'saved', dirty: false, filePath: file, projectTitle: 'Amp' } } }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: { sessionId: 'session-a', editorInstanceId: 'ed-a', closed: true } }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: { sessionId: 'session-b', editorInstanceId: 'ed-b', title: 'Amp', surface: 'sidebar', connected: false, pairing: 'unpaired' } }))

  const client = new CanvasClient(ctx, sidebar, sessions, coordinator)
  await client.openExternal('session-b', file)
  expect(coordinator.snapshot().prompt).toMatchObject({
    kind: 'conflict-move',
    sourceLabel: '放大器设计',
    dirty: true,
    paired: true,
    inCurrentPage: true,
  })

  await coordinator.confirmConflictMove()
  expect(coordinator.snapshot().prompt).toBeNull()
  expect(sessions.get('ed-a')).toBeUndefined()
  expect(closeSidebarTab).toHaveBeenCalledWith('session-a', 'tab-a')
  expect(openTab).toHaveBeenCalledWith(expect.objectContaining({ meta: { editorInstanceId: 'ed-b' } }), { sessionId: 'session-b' })

  // Standalone active owner blocks move and allows jumping to source
  const standaloneOwner = { ...dirtyOwner, editorInstanceId: 'ed-det', surface: 'standalone' as const }
  fetchMock.mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'FILE_CONFLICT', message: 'busy', owner: standaloneOwner } }, { status: 409 }))
  sessions.register({ editorInstanceId: 'ed-det', sessionId: 'session-a', tabId: 'tab-det', detached: true, ownerGeneration: 3 })
  await client.openExternal('session-b', file)
  expect(coordinator.snapshot().prompt).toMatchObject({ kind: 'conflict-move', standaloneActive: true, canNavigateSource: true })
  coordinator.jumpToConflictSource()
  expect(navigateToSession).toHaveBeenCalledWith('session-a')
  expect(reopenSidebarTab).toHaveBeenCalledWith('session-a', 'ed-det', 'Amp')

  coordinator.dispose()
  sessions.dispose()
  cleanup()
})

test('global background LRU evicts overflow beyond 6 across multiple pages, protects running/dirty/foreground, and cleans stuck zombies', async () => {
  const { fetchMock, cleanup } = setup()
  const channels = new Set<{ onmessage: ((ev: MessageEvent) => void) | null; postMessage(data: unknown): void; close(): void }>()
  class FakeBroadcastChannel {
    onmessage: ((ev: MessageEvent) => void) | null = null
    constructor() { channels.add(this) }
    postMessage(data: unknown) {
      for (const peer of channels) {
        if (peer !== this) peer.onmessage?.({ data } as MessageEvent)
      }
    }
    close() { channels.delete(this) }
  }
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)

  let fg1: string | null = 'fg-page1'
  const runningSessions = new Set<string>(['running-session'])
  const closedTabs1: string[] = []
  const sessions1 = new CanvasSessionManager()
  const coord1 = new CloseCoordinator(sessions1, {
    removeMainTab: vi.fn(), focusMainTab: vi.fn(), returnToMainPanel: vi.fn(), reopenSidebarTab: vi.fn(),
    closeSidebarTab: (sid, tid) => closedTabs1.push(`${sid}:${tid}`),
    isSessionRunning: sid => runningSessions.has(sid),
    getForegroundSessionId: () => fg1,
  })

  const fg2 = 'fg-page2'
  const closedTabs2: string[] = []
  const sessions2 = new CanvasSessionManager()
  const coord2 = new CloseCoordinator(sessions2, {
    removeMainTab: vi.fn(), focusMainTab: vi.fn(), returnToMainPanel: vi.fn(), reopenSidebarTab: vi.fn(),
    closeSidebarTab: (sid, tid) => closedTabs2.push(`${sid}:${tid}`),
    getForegroundSessionId: () => fg2,
  })

  const addClean = (mgr: CanvasSessionManager, id: string, sid: string, ts: number) => {
    const rec = mgr.register({ editorInstanceId: id, sessionId: sid, tabId: `tab-${id}`, ownerGeneration: 1 })
    mgr.updateState(id, { projectTitle: id, filePath: `/lab/${id}.icproj.json`, dirty: false, unsafe: false, busy: false, pendingEdits: false, bound: true, sequence: 1 })
    rec.lastActiveAt = ts
    return rec
  }

  // Page 1 has 4 clean bg canvases (ts 100..400), 1 running-session clean canvas (ts 50), 1 dirty bg canvas (ts 60), 1 fg-page2 canvas (ts 70), 1 stuck zombie
  addClean(sessions1, 'p1-1', 'bg-1', 100)
  addClean(sessions1, 'p1-2', 'bg-2', 200)
  addClean(sessions1, 'p1-3', 'bg-3', 300)
  addClean(sessions1, 'p1-4', 'bg-4', 400)
  addClean(sessions1, 'p1-run', 'running-session', 50)
  const dirtyRec = sessions1.register({ editorInstanceId: 'p1-dirty', sessionId: 'dirty-session', tabId: 'tab-dirty', ownerGeneration: 1 })
  sessions1.updateState('p1-dirty', { projectTitle: 'Dirty', filePath: null, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: false, sequence: 2 })
  dirtyRec.lastActiveAt = 60
  addClean(sessions1, 'p1-peerfg', 'fg-page2', 70)
  const zombie = sessions1.register({ editorInstanceId: 'p1-zombie', sessionId: 'zombie-session', tabId: 'tab-zombie', ownerGeneration: 0 })
  zombie.createdAt = Date.now() - STUCK_LOADING_TIMEOUT_MS - 1000

  // Page 2 has 4 clean bg canvases (ts 150, 250, 350, 450) -> total clean bg = 8 > MAX_BACKGROUND_CANVASES (6)
  // Oldest 2 globally are p1-1 (ts 100) and p2-1 (ts 150)
  addClean(sessions2, 'p2-1', 'bg-5', 150)
  addClean(sessions2, 'p2-2', 'bg-6', 250)
  addClean(sessions2, 'p2-3', 'bg-7', 350)
  addClean(sessions2, 'p2-4', 'bg-8', 450)

  fetchMock.mockImplementation(async (input, init) => {
    const endpoint = String(input).split('/').at(-1)
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (endpoint === 'status' && body.sessionId === 'zombie-session') {
      return Response.json({ ok: true, data: { workspaceRoot: '/lab', defaultLibraryPath: '/lab/.analog-canvas', instances: [], editors: [] } })
    }
    if (endpoint === 'editor.close') {
      return Response.json({ ok: true, data: { sessionId: body.sessionId, editorInstanceId: body.editorInstanceId, closed: true } })
    }
    return Response.json({ ok: true, data: {} })
  })

  expect(MAX_BACKGROUND_CANVASES).toBe(6)
  coord1.notifyForegroundChange(fg1, null)
  coord2.notifyForegroundChange(fg2, null)
  await coord1.reconcileBackground()
  await coord2.reconcileBackground()

  // Global oldest 2 clean bg canvases evicted, zombie cleaned, protected ones preserved
  expect(sessions1.get('p1-1')).toBeUndefined()
  expect(closedTabs1).toContain('bg-1:tab-p1-1')
  expect(sessions1.get('p1-zombie')).toBeUndefined()
  expect(closedTabs1).toContain('zombie-session:tab-zombie')
  expect(sessions2.get('p2-1')).toBeUndefined()
  expect(closedTabs2).toContain('bg-5:tab-p2-1')

  expect(sessions1.get('p1-2')).toBeDefined()
  expect(sessions1.get('p1-run')).toBeDefined()
  expect(sessions1.get('p1-dirty')).toBeDefined()
  expect(sessions1.get('p1-peerfg')).toBeDefined()
  expect(sessions2.get('p2-2')).toBeDefined()

  coord1.dispose()
  coord2.dispose()
  sessions1.dispose()
  sessions2.dispose()
  cleanup()
})

test('background dirty threshold (5) prompts batch save-and-close, respects dismiss, and remote closed WS tears down cleanly', async () => {
  const { ctx, sidebar, fetchMock, streams, cleanup } = setup()
  const sessions = new CanvasSessionManager()
  const closedTabs: string[] = []
  const coordinator = new CloseCoordinator(sessions, {
    removeMainTab: vi.fn(), focusMainTab: vi.fn(), returnToMainPanel: vi.fn(), reopenSidebarTab: vi.fn(),
    closeSidebarTab: (sid, tid) => closedTabs.push(`${sid}:${tid}`),
    getForegroundSessionId: () => 'active-session',
    describeSession: sid => `会话-${sid}`,
  })

  for (let i = 1; i <= DIRTY_BACKGROUND_PROMPT_THRESHOLD; i++) {
    sessions.register({ editorInstanceId: `d-${i}`, sessionId: `s-${i}`, tabId: `tab-${i}`, ownerGeneration: 1 })
    sessions.updateState(`d-${i}`, { projectTitle: `Ckt${i}`, filePath: `/lab/ckt${i}.icproj.json`, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: true, sequence: 2 })
  }

  fetchMock.mockImplementation(async (input, init) => {
    const endpoint = String(input).split('/').at(-1)
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (endpoint === 'editor.inspect') {
      const rec = sessions.get(body.editorInstanceId)
      return Response.json({ ok: true, data: { sessionId: body.sessionId, editorInstanceId: body.editorInstanceId, ownerGeneration: 1, state: rec?.state } })
    }
    if (endpoint === 'editor.save') {
      return Response.json({ ok: true, data: { sessionId: body.sessionId, editorInstanceId: body.editorInstanceId, result: { status: 'saved', dirty: false, filePath: `/lab/${body.editorInstanceId}.icproj.json`, projectTitle: 'Saved' } } })
    }
    if (endpoint === 'editor.close') {
      return Response.json({ ok: true, data: { sessionId: body.sessionId, editorInstanceId: body.editorInstanceId, closed: true } })
    }
    return Response.json({ ok: true, data: {} })
  })

  await coordinator.checkBackgroundDirtyPrompt()
  expect(coordinator.snapshot().prompt).toMatchObject({ kind: 'background-dirty' })
  const dirtyPrompt = coordinator.snapshot().prompt
  if (dirtyPrompt?.kind === 'background-dirty') {
    expect(dirtyPrompt.items).toHaveLength(DIRTY_BACKGROUND_PROMPT_THRESHOLD)
  }

  // Dismissing suppresses repeat prompt at the same count
  coordinator.dismissBackgroundDirtyPrompt()
  expect(coordinator.snapshot().prompt).toBeNull()
  await coordinator.checkBackgroundDirtyPrompt()
  expect(coordinator.snapshot().prompt).toBeNull()

  // Adding a 6th dirty canvas re-triggers prompt, and batch saveAndCloseBackgroundDirty clears all 6
  sessions.register({ editorInstanceId: 'd-6', sessionId: 's-6', tabId: 'tab-6', ownerGeneration: 1 })
  sessions.updateState('d-6', { projectTitle: 'Ckt6', filePath: '/lab/ckt6.icproj.json', dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: true, sequence: 2 })
  await coordinator.checkBackgroundDirtyPrompt()
  expect(coordinator.snapshot().prompt?.kind).toBe('background-dirty')
  await coordinator.saveAndCloseBackgroundDirty()
  expect(coordinator.snapshot().prompt).toBeNull()
  expect(sessions.list()).toHaveLength(0)
  expect(closedTabs).toHaveLength(6)

  // Remote closed event over WS tears down local session and closes tab cleanly
  sessions.register({ editorInstanceId: 'ed-remote', sessionId: 's-rem', tabId: 'tab-rem', ownerGeneration: 1 })
  const client = new CanvasClient(ctx, sidebar, sessions, coordinator)
  const stopListen = client.listen()
  streams.at(-1)!.emit(JSON.stringify({ type: 'closed', sessionId: 's-rem', editorInstanceId: 'ed-remote', title: 'Rem', sequence: 1 }))
  expect(sessions.get('ed-remote')).toBeUndefined()
  expect(closedTabs).toContain('s-rem:tab-rem')

  stopListen()
  coordinator.dispose()
  sessions.dispose()
  cleanup()
})


test('guards conflict drift, batch dirty state drift, INSTANCE_NOT_FOUND, live zombie, and presence bye on dispose', async () => {
  const { fetchMock, cleanup } = setup()
  const postedMessages: unknown[] = []
  const bus = new Set<(event: { data: unknown }) => void>()
  class FakeChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null
    constructor(readonly name: string) {
      bus.add(this.dispatch)
    }
    private dispatch = (event: { data: unknown }) => {
      this.onmessage?.(event)
    }
    postMessage(data: unknown) {
      postedMessages.push(data)
      for (const listener of bus) {
        if (listener !== this.dispatch) listener({ data })
      }
    }
    close() {
      bus.delete(this.dispatch)
    }
  }
  vi.stubGlobal('BroadcastChannel', FakeChannel)

  const closedTabs: string[] = []
  let runningSession: string | null = null
  const sessions = new CanvasSessionManager()
  const coordinator = new CloseCoordinator(sessions, {
    removeMainTab: vi.fn(), focusMainTab: vi.fn(), returnToMainPanel: vi.fn(), reopenSidebarTab: vi.fn(),
    closeSidebarTab: (sid, tid) => closedTabs.push(`${sid}:${tid}`),
    getForegroundSessionId: () => 'chat-target',
    isSessionRunning: sid => sid === runningSession,
  })

  // 1. Conflict handover aborts when inspect returns drifted generation/filePath
  fetchMock.mockImplementation(async (input, init) => {
    const endpoint = String(input).split('/').at(-1)
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (endpoint === 'editor.inspect') {
      return Response.json({
        ok: true,
        data: {
          sessionId: body.sessionId,
          editorInstanceId: body.editorInstanceId,
          ownerGeneration: 2,
          state: { projectTitle: 'ProjB', filePath: '/lab/b.icproj.json', dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: true, sequence: 9 },
        },
      })
    }
    if (endpoint === 'status') {
      return Response.json({ ok: true, data: { workspaceRoot: '/lab', defaultLibraryPath: '/lab/.analog-canvas', instances: [{ editorInstanceId: 'inst-live-disc', connected: false }], editors: [] } })
    }
    if (endpoint === 'editor.close') {
      return Response.json({ ok: false, error: { code: 'INSTANCE_NOT_FOUND', message: 'not in session' } }, { status: 404 })
    }
    return Response.json({ ok: true, data: {} })
  })

  await coordinator.handleOpenConflict({
    targetSessionId: 'chat-target',
    path: '/lab/a.icproj.json',
    owner: {
      editorInstanceId: 'inst-drift', sessionId: 'chat-src', surface: 'sidebar', ownerGeneration: 1,
      projectTitle: 'ProjA', filePath: '/lab/a.icproj.json', dirty: true, unsafe: false, pendingEdits: false, busy: false, pairing: 'unpaired', agentBusy: false,
    },
    revealLocal: vi.fn(),
    retryOpen: vi.fn(),
  })
  expect(coordinator.snapshot().prompt).toBeNull()
  expect(coordinator.snapshot().toasts.some(t => t.message === 'busy')).toBe(true)

  // 2. INSTANCE_NOT_FOUND on evict keeps local session; disconnected Host instance is NOT deleted as zombie
  const z = sessions.register({ editorInstanceId: 'inst-live-disc', sessionId: 'chat-z', tabId: 'tab-z' })
  z.createdAt = Date.now() - STUCK_LOADING_TIMEOUT_MS - 5000
  for (let i = 0; i < MAX_BACKGROUND_CANVASES + 1; i++) {
    const rec = sessions.register({ editorInstanceId: `inst-ev-${i}`, sessionId: `chat-ev-${i}`, tabId: `tab-ev-${i}`, ownerGeneration: 1 })
    rec.lastActiveAt = 1000 + i
    sessions.updateState(`inst-ev-${i}`, { projectTitle: `P${i}`, filePath: `/lab/p${i}.icproj.json`, dirty: false, unsafe: false, busy: false, pendingEdits: false, bound: true, sequence: 2 })
  }
  await coordinator.reconcileBackground(Date.now())
  expect(sessions.get('inst-live-disc')).toBeDefined()
  expect(sessions.get('inst-ev-0')).toBeDefined()
  expect(closedTabs).toHaveLength(0)

  // 3. Batch dirty freezes ownerGeneration/filePath, skips mutated/running items, and avoids double closeTab on early WS closed
  for (let i = 0; i < DIRTY_BACKGROUND_PROMPT_THRESHOLD; i++) {
    sessions.register({ editorInstanceId: `inst-bd-${i}`, sessionId: `chat-bd-${i}`, tabId: `tab-bd-${i}`, ownerGeneration: 3 })
    sessions.updateState(`inst-bd-${i}`, { projectTitle: `D${i}`, filePath: `/lab/d${i}.icproj.json`, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: true, sequence: 4 })
  }
  const savedCalls: Array<{ id: string; expectedGeneration?: number; expectedFilePath?: string | null }> = []
  fetchMock.mockImplementation(async (input, init) => {
    const endpoint = String(input).split('/').at(-1)
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (endpoint === 'editor.inspect') {
      const rec = sessions.get(body.editorInstanceId)
      return Response.json({ ok: true, data: { sessionId: body.sessionId, editorInstanceId: body.editorInstanceId, ownerGeneration: rec?.ownerGeneration ?? 3, state: rec?.state } })
    }
    if (endpoint === 'editor.save') {
      savedCalls.push({ id: body.editorInstanceId, expectedGeneration: body.expectedGeneration, expectedFilePath: body.expectedFilePath })
      return Response.json({ ok: true, data: { sessionId: body.sessionId, editorInstanceId: body.editorInstanceId, result: { status: 'saved', dirty: false, filePath: body.expectedFilePath, projectTitle: 'Saved' } } })
    }
    if (endpoint === 'editor.close') {
      if (body.editorInstanceId === 'inst-bd-2') {
        coordinator.handleRemoteClosed(body.sessionId, body.editorInstanceId)
      }
      return Response.json({ ok: true, data: { sessionId: body.sessionId, editorInstanceId: body.editorInstanceId, closed: true } })
    }
    return Response.json({ ok: true, data: {} })
  })

  await coordinator.checkBackgroundDirtyPrompt()
  expect(coordinator.snapshot().prompt?.kind).toBe('background-dirty')
  sessions.get('inst-bd-0')!.ownerGeneration = 9
  runningSession = 'chat-bd-1'
  await coordinator.saveAndCloseBackgroundDirty()

  expect(savedCalls.map(c => c.id)).toEqual(['inst-bd-2', 'inst-bd-3', 'inst-bd-4'])
  expect(savedCalls[0]).toEqual({ id: 'inst-bd-2', expectedGeneration: 3, expectedFilePath: '/lab/d2.icproj.json' })
  expect(closedTabs.filter(item => item === 'chat-bd-2:tab-bd-2')).toHaveLength(1)
  expect(coordinator.snapshot().prompt?.kind).toBe('background-dirty')

  // 4. dispose() broadcasts bye before marking disposed
  postedMessages.length = 0
  coordinator.dispose()
  expect(postedMessages.some(msg => (msg as { type?: string })?.type === 'bye')).toBe(true)
  sessions.dispose()
  cleanup()
})
