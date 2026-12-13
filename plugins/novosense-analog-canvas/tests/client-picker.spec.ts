import { afterEach, expect, test, vi } from 'vitest'
import { CanvasClient } from '../src/client/canvas-client.ts'
import { ProjectPicker, type PickerState } from '../src/client/project-picker.ts'
import type { ClientContext, Sidebar } from '../src/client/client-context.ts'
import { messages } from '../src/client/locales.ts'
import zh from '../locale/zh.json'

const roots = ['current', 'registered', 'home', 'custom'].map(kind => ({ kind, path: `/lab/${kind}` }))
const listing = { path: '/lab/current', entries: [{ name: 'designs', directory: true, path: '/lab/current/designs' }], truncated: false }
const file = { name: 'opamp.icproj.json', path: '/lab/shared/opamp.icproj.json', directory: false }
const other = { path: '/lab/shared', entries: [file], truncated: false }
const success = (data: unknown) => Response.json({ ok: true, data })
const failure = (code: string) => Response.json({ ok: false, error: { code, message: 'internal detail' } }, { status: 403 })

function setup() {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(success({ roots })).mockResolvedValueOnce(success(listing))
  vi.stubGlobal('fetch', fetchMock)
  const openTab = vi.fn()
  const close = vi.fn()
  const ctx = { locale: { getSnapshot: () => ({ active: 'zh-CN' }) }, theme: { getTheme: () => ({ active: { colorScheme: 'dark' } }) } } as ClientContext
  const client = new CanvasClient(ctx, { openTab } as unknown as Sidebar)
  let state: PickerState
  const picker = new ProjectPicker(client, 'one', next => { state = next }, close)
  return { fetchMock, picker, state: () => state, close, openTab, text: messages(ctx.locale) }
}

afterEach(() => { vi.unstubAllGlobals() })

test('lists all quick roots, browses the current workspace, then remembers the canonical custom directory', async () => {
  const { fetchMock, picker, state } = setup()
  await picker.load()
  expect(state()).toMatchObject({ roots, listing })
  fetchMock.mockResolvedValueOnce(success(other))
  await picker.browse('/lab/link', true)
  expect(state().listing).toEqual(other)
  expect(state().roots.at(-1)).toEqual({ path: '/lab/shared', kind: 'custom' })
  expect(fetchMock.mock.calls.map(([endpoint, init]) => [String(endpoint).split('/').at(-1), JSON.parse(String(init?.body))])).toEqual([
    ['roots.list', { sessionId: 'one' }], ['roots.browse', { sessionId: 'one', path: '/lab/current', remember: false }],
    ['roots.browse', { sessionId: 'one', path: '/lab/link', remember: true }],
  ])
})

test('failed browse and read-only project preserve the modal; retry opens a fresh tab without persisting its ticket', async () => {
  const { fetchMock, picker, state, close, openTab, text } = setup()
  await picker.load()
  fetchMock.mockResolvedValueOnce(failure('PATH_FORBIDDEN')).mockResolvedValueOnce(success(other)).mockResolvedValueOnce(failure('READ_ONLY'))
  await picker.browse(other.path)
  expect(state()).toMatchObject({ roots, listing, error: 'forbidden' })
  await picker.retry()
  await picker.open(file.path)
  expect(state()).toMatchObject({ roots, listing: other, error: 'readOnly' })
  expect(text[state().error!]).toBe(zh.host.readOnly)
  expect(close).not.toHaveBeenCalled()
  expect(openTab).not.toHaveBeenCalled()
  const result = { sessionId: 'one', editorInstanceId: 'editor', title: file.name, url: 'not-for-tab-meta' }
  fetchMock.mockResolvedValueOnce(success(result))
  await picker.retry()
  const [endpoint, init] = fetchMock.mock.calls.at(-1)!
  expect(String(endpoint)).toMatch(/\/project\.openExternal$/)
  expect(JSON.parse(String(init?.body))).toEqual({ sessionId: 'one', path: file.path, theme: 'dark' })
  expect(openTab).toHaveBeenCalledWith(expect.objectContaining({ meta: { editorInstanceId: 'editor' } }), { sessionId: 'one' })
  expect(JSON.stringify(openTab.mock.calls)).not.toContain(result.url)
  expect(close).toHaveBeenCalledTimes(1)
})

test('disposing aborts in-flight browsing without publishing stale results', async () => {
  const { fetchMock, picker, state } = setup()
  await picker.load()
  let ready!: (response: Response) => void
  fetchMock.mockReturnValueOnce(new Promise(resolve => { ready = resolve }))
  const browsing = picker.browse(other.path)
  picker.dispose()
  ready(success(other))
  await browsing
  expect(fetchMock.mock.calls.at(-1)![1]?.signal?.aborted).toBe(true)
  expect(state().listing).toEqual(listing)
})
