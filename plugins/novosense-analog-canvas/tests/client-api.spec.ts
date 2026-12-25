import { afterEach, expect, test, vi } from 'vitest'
import { ApiError, bootstrapUrl, post } from '../src/client/api.ts'
import { listenForReturn, openStandalone, returnToSidebar } from '../src/client/handoff.ts'
import { hostRouteUrl } from '../src/client/host-route-url.ts'

const target = { sessionId: 'session-one', editorInstanceId: crypto.randomUUID() }
const url = 'http://127.0.0.1:9000/auth/bootstrap?ticket=one-use'
const ticket = { ...target, url, requestId: crypto.randomUUID(), title: 'test', connected: true, surface: 'sidebar', pairing: 'unpaired' } as const
const fetchMock = vi.fn<typeof fetch>()
const success = (data: unknown) => Response.json({ ok: true, data })

afterEach(() => {
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

test('preserves proxy directories and desktop scheme, strips query and fragment', () => {
  expect(hostRouteUrl('/canvas/open', 'https://lab.local/server/user?token=a#top').href).toBe('https://lab.local/server/user/canvas/open')
  expect(hostRouteUrl('///canvas/open', 'dsh-app://app/').href).toBe('dsh-app://app/canvas/open')
  vi.stubGlobal('__DSH_TRANSPORT__', { streamBaseUrl: 'http://localhost/sub/' })
  expect(hostRouteUrl('/canvas/open').pathname).toBe('/sub/canvas/open')
})

test('sends JSON with the session, checks the envelope even for non-2xx failures', async () => {
  vi.stubGlobal('document', { baseURI: 'https://lab.local/dsh/' })
  vi.stubGlobal('fetch', fetchMock.mockResolvedValueOnce(success(ticket)).mockResolvedValueOnce(Response.json({
    ok: false, error: { code: 'READ_ONLY', message: 'read only' },
  }, { status: 403 })))
  await expect(post('open', target)).resolves.toEqual(ticket)
  const [endpoint, init] = fetchMock.mock.calls[0]
  expect(String(endpoint)).toBe('https://lab.local/dsh/novosense-analog-canvas/api/open')
  expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(target) })
  await expect(post('open', target)).rejects.toMatchObject({ code: 'READ_ONLY', message: 'read only' })
})

test('rejects malformed data, HTTP failures disguised as success and crossed session replies', async () => {
  vi.stubGlobal('fetch', fetchMock)
  for (const response of [new Response('not JSON'), success({}), success({ ...ticket, sessionId: 'other' }),
    success({ ...ticket, editorInstanceId: 'other' }), Response.json({ ok: true, data: ticket }, { status: 503 })]) {
    fetchMock.mockResolvedValueOnce(response)
    await expect(post('open', target)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  }
  expect(() => bootstrapUrl({ ...ticket, url: 'https://external.invalid/auth/bootstrap?ticket=test' })).toThrow(ApiError)
})

function popup() {
  const tab = { closed: false, opener: {} as unknown, close: vi.fn(), location: { replace: vi.fn() } }
  vi.stubGlobal('window', { open: vi.fn(() => tab) })
  vi.stubGlobal('fetch', fetchMock)
  return tab
}

test('the released frame can request return only from its own window and exact Canvas origin', () => {
  vi.stubGlobal('window', new EventTarget())
  const reclaim = vi.fn()
  const stop = listenForReturn(window, url, reclaim)
  const emit = (source: object, origin: string, data = 'novosense-analog-canvas:return-to-sidebar') => {
    window.dispatchEvent(Object.assign(new Event('message'), { source, origin, data }))
  }
  const origin = new URL(url).origin
  emit({}, origin)
  emit(window, 'http://127.0.0.1:9001')
  emit(window, origin, 'unrelated')
  expect(reclaim).not.toHaveBeenCalled()
  emit(window, origin)
  expect(reclaim).toHaveBeenCalledTimes(1)
  stop()
  emit(window, origin)
  expect(reclaim).toHaveBeenCalledTimes(1)
})

test('blocked popup never starts the handoff', async () => {
  vi.stubGlobal('window', { open: vi.fn(() => null) })
  vi.stubGlobal('fetch', fetchMock)
  await expect(openStandalone(target)).rejects.toMatchObject({ code: 'POPUP_BLOCKED' })
  expect(window.open).toHaveBeenCalledWith('about:blank', '_blank')
  expect(fetchMock).not.toHaveBeenCalled()
})

test('busy response closes the empty tab without cancelling another transfer', async () => {
  const tab = popup()
  fetchMock.mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'HANDOFF_BUSY', message: 'busy' } }, { status: 409 }))
  await expect(openStandalone(target)).rejects.toMatchObject({ code: 'HANDOFF_BUSY' })
  expect(tab.close).toHaveBeenCalledTimes(1)
  expect(tab.location.replace).not.toHaveBeenCalled()
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

test('navigation failure cancels precisely the prepared request and closes the new tab', async () => {
  const tab = popup()
  tab.location.replace.mockImplementation(() => { throw new Error('cannot navigate') })
  fetchMock.mockResolvedValueOnce(success(ticket)).mockResolvedValueOnce(success(target))
  await expect(openStandalone(target)).rejects.toThrow('cannot navigate')
  expect(tab.close).toHaveBeenCalledTimes(1)
  const [endpoint, init] = fetchMock.mock.calls[1]
  expect(String(endpoint)).toMatch(/\/handoff\.cancel$/)
  expect(JSON.parse(String(init?.body))).toEqual({ ...target, requestId: ticket.requestId, reason: 'open-failed' })
})

test('severs opener before starting, navigates only when ready, and reclaims via handoff.return', async () => {
  const tab = popup()
  let ready!: (response: Response) => void
  fetchMock.mockReturnValueOnce(new Promise(resolve => { ready = resolve })).mockResolvedValueOnce(success(ticket))
  const moving = openStandalone(target)
  expect(tab.opener).toBeNull()
  expect(tab.location.replace).not.toHaveBeenCalled()
  ready(success(ticket))
  await moving
  expect(tab.location.replace).toHaveBeenCalledWith(url)
  expect(tab.close).not.toHaveBeenCalled()
  await expect(returnToSidebar(target)).resolves.toBe(url)
  expect(fetchMock.mock.calls.map(([endpoint]) => String(endpoint).split('/').at(-1))).toEqual(['handoff.start', 'handoff.return'])
})

test('validates editor.inspect, editor.save, editor.close, and roots.favorite/unfavorite envelopes', async () => {
  vi.stubGlobal('fetch', fetchMock)
  const liveState = { projectTitle: 'Bandgap', filePath: null, dirty: true, unsafe: false, busy: false, pendingEdits: false, bound: false, sequence: 1 }
  fetchMock
    .mockResolvedValueOnce(success({ ...target, ownerGeneration: 3, state: liveState }))
    .mockResolvedValueOnce(success({ ...target, result: { status: 'saved', dirty: false, filePath: '/lab/.analog-canvas/Bandgap/project.icproj.json', projectTitle: 'Bandgap' } }))
    .mockResolvedValueOnce(success({ ...target, closed: true }))
    .mockResolvedValueOnce(success({ roots: [{ kind: 'custom', path: '/lab/fav' }] }))
    .mockResolvedValueOnce(success({ roots: [] }))
    .mockResolvedValueOnce(success({ ...target, closed: 'not-bool' }))

  await expect(post('editor.inspect', target)).resolves.toMatchObject({ ownerGeneration: 3, state: liveState })
  await expect(post('editor.save', { ...target, projectName: 'Bandgap' })).resolves.toMatchObject({ result: { status: 'saved', dirty: false } })
  await expect(post('editor.close', { ...target, expectedGeneration: 3 })).resolves.toMatchObject({ closed: true })
  await expect(post('roots.favorite', { sessionId: target.sessionId, path: '/lab/fav' })).resolves.toEqual({ roots: [{ kind: 'custom', path: '/lab/fav' }] })
  await expect(post('roots.unfavorite', { sessionId: target.sessionId, path: '/lab/fav' })).resolves.toEqual({ roots: [] })
  await expect(post('editor.close', target)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
})

test('preserves structured FILE_CONFLICT owner on ApiError and ignores malformed owner payloads', async () => {
  vi.stubGlobal('fetch', fetchMock)
  const owner = {
    editorInstanceId: 'editor-old',
    sessionId: 'session-old',
    surface: 'sidebar',
    ownerGeneration: 2,
    projectTitle: 'Bandgap',
    filePath: '/lab/bandgap.icproj.json',
    dirty: true,
    pairing: 'paired',
    agentBusy: false,
  }
  fetchMock
    .mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'FILE_CONFLICT', message: 'busy', owner } }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'FILE_CONFLICT', message: 'busy', owner: { bad: true } } }, { status: 409 }))

  await expect(post('project.openExternal', { sessionId: 'session-new', path: '/lab/bandgap.icproj.json' }))
    .rejects.toMatchObject({ code: 'FILE_CONFLICT', owner })
  try {
    await post('project.openExternal', { sessionId: 'session-new', path: '/lab/bandgap.icproj.json' })
    throw new Error('expected rejection')
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).owner).toBeUndefined()
  }
})
