import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accept, available, canApply, hint, pauseAuto, revert, type Input } from '../src/client/composer'
import { Preview } from '../src/client/preview'
import { registerKeys, type Shortcuts } from '../src/client/shortcuts'
import { protect, type RequestData, type Result } from '../src/shared'

const draft = (text = '帮我看看', rev = 1): Input => ({ draft: text, draftRev: rev, phase: 'plain', occurrences: [] })
const result = (text = '请检查电路'): Result => ({ intent: '检查', enhanced_prompt: text, changed: true,
  missing_specs: [], validation: { ok: true, warnings: [] }, model: 'm', elapsedMs: 8 })
function editor() {
  let rev = 1
  const actions = {
    captureInsertion: () => ({ draftRev: rev }),
    insertText: vi.fn((_text: string, span: { draftRev: number }) => {
      if (span.draftRev !== rev) return false
      rev++
      return true
    }),
  }
  const send = vi.fn(async (_data: RequestData, _signal: AbortSignal) => result())
  const p = new Preview('s', actions, draft(), vi.fn(), send)
  const edit = (text: string) => p.update(draft(text, ++rev))
  return { p, edit, actions, send }
}
describe('composer safety', () => {
  it('performs a single full-range guarded insert and undo with no draft reset', () => {
    const { actions } = editor()
    const before = draft('帮我看看\n电路')
    const undo = accept(before, actions, result())!
    expect(actions.insertText).toHaveBeenCalledWith('请检查电路', { draftRev: 1, start: 0, end: before.draft.length })
    expect(undo.revision).toBe(2)
    expect(revert(draft(undo.applied, 2), actions, undo)).toBe(true)
    expect(actions.insertText).toHaveBeenLastCalledWith(before.draft, { start: 0, end: undo.applied.length, draftRev: 2 })
  })
  it('guards against revisions during acceptance or after manual changes', () => {
    const { actions, edit } = editor()
    const undo = accept(draft(), actions, result())!
    edit('更多内容')
    expect(revert(draft(undo.applied, 2), actions, undo)).toBe(false)
    expect(accept(draft(), actions, result())).toBeUndefined()
    expect(actions.insertText).toHaveBeenCalledOnce()
  })
  it('keeps the protection map and only writes literal CLV text when identities remain intact', async () => {
    const { p, actions, edit, send } = editor()
    const original = '@clv[L/a/schematic] 和 @clv[L/b/symbol]'
    edit(original)
    send.mockResolvedValue(result('比较 [[REF_0]] 与 [[REF_1]]'))
    await p.start()
    expect(send.mock.calls[0][0]).toMatchObject({ draft: '[[REF_0]] 和 [[REF_1]]', refs: protect(original).refs })
    expect(canApply(p.input, result('[[REF_1]] 与 [[REF_0]]'))).toBe(false)
    expect(canApply(p.input, result('[[REF_0]] 和 [[REF_0]]'))).toBe(false)
    expect(p.apply()).toBe(true)
    expect(actions.insertText).toHaveBeenCalledWith('比较 @clv[L/a/schematic] 与 @clv[L/b/symbol]', expect.anything())
  })
  it('protects chips, quote nodes, commands and rejected results', () => {
    const { actions } = editor()
    const content = draft('@clv[L/a/schematic]')
    expect(accept({ ...content, occurrences: [{ source: 'clv' }] }, actions, result('看 [[REF_0]]'))).toBeUndefined()
    expect(accept(draft('> quoted\nquestion'), actions, result())).toBeUndefined()
    expect(accept(draft('/goal analyze'), actions, result())).toBeUndefined()
    expect(accept(draft(), actions, { ...result(), validation: { ok: false, warnings: ['boundary'] } })).toBeUndefined()
    expect(actions.insertText).not.toHaveBeenCalled()
  })
  it('uses a local hint, disables empty, busy, command and composing input', () => {
    expect(hint('调一下')).toBe(true)
    expect(hint('调一下，保持 60deg')).toBe(false)
    expect(available(draft('  '), false)).toBe(false)
    for (const phase of ['claimed', 'adjudicating', 'submitting', 'sending']) expect(available({ ...draft(), phase }, false)).toBe(false)
    expect(available(draft(), true)).toBe(false)
  })
})
describe('preview lifetime', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    const storage = new Map<string, string>()
    vi.stubGlobal('window', { localStorage: { getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v) } })
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
  it('starts off, persists opt-in, debounces and deduplicates', async () => {
    const { p, edit, send } = editor()
    edit('看看电路')
    await vi.advanceTimersByTimeAsync(2000)
    expect(send).not.toHaveBeenCalled()
    p.setAuto(true)
    expect(editor().p.auto).toBe(true)
    edit('看看电路1')
    await vi.advanceTimersByTimeAsync(1300)
    edit('看看电路2')
    await vi.advanceTimersByTimeAsync(1499)
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await p.start()
    expect(send).toHaveBeenCalledOnce()
    p.close()
    edit('看看电路2')
    await vi.advanceTimersByTimeAsync(2000)
    expect(send).toHaveBeenCalledOnce()
  })
  it('does not submit a restored draft on unrelated composition events', async () => {
    const { p, send } = editor()
    p.setAuto(true)
    p.composition(true)
    p.composition(false)
    await vi.advanceTimersByTimeAsync(1600)
    expect(send).not.toHaveBeenCalled()
  })
  it('reports storage failures and cancels an in-flight automatic preview when switched off', async () => {
    const { p, edit, send } = editor()
    vi.stubGlobal('window', { localStorage: { setItem() { throw new Error('quota') } } })
    p.setAuto(true)
    expect(p.storageFailed).toBe(true)
    send.mockImplementation(() => new Promise(() => {}))
    edit('分析电路')
    await vi.advanceTimersByTimeAsync(1550)
    p.setAuto(false)
    expect(send.mock.calls[0][1].aborted).toBe(true)
    expect(p.state.kind).toBe('idle')
  })
  it('aborts stale results even if transport keeps resolving and cancels on style change', async () => {
    const { p, edit, send } = editor()
    const first = p.start()
    edit('new content')
    await first
    expect(send.mock.calls[0][1].aborted).toBe(true)
    expect(p.state.kind).toBe('idle')
    const second = p.start()
    await p.start('engineering')
    await second
    expect(send.mock.calls[1][1].aborted).toBe(true)
    expect(p.state.kind).toBe('result')
    edit('changed again')
    expect(p.state.kind).toBe('idle')
  })
  it('retains the undo strip only for the exact applied revision', async () => {
    const { p, edit, actions } = editor()
    await p.start()
    expect(p.apply()).toBe(true)
    p.update(draft('请检查电路', 2))
    expect(p.state.kind).toBe('undo')
    edit('new edit')
    expect(p.undo()).toBe(false)
    expect(actions.insertText).toHaveBeenCalledOnce()
  })
  it('does not run during IME or repeat calls on composition events', async () => {
    const { p, edit, send } = editor()
    p.setAuto(true)
    edit('修改')
    p.composition(true)
    edit('修改中')
    await p.start()
    await vi.advanceTimersByTimeAsync(2500)
    expect(send).not.toHaveBeenCalled()
    p.composition(false)
    await vi.advanceTimersByTimeAsync(1500)
    expect(send).toHaveBeenCalledOnce()
  })
  it.each(['API_KEY=placeholder', 'token: value', 'sk-abcdefghij', 'Bearer abcdefghi', '~~~\ncode\n~~~',
    '\x60\x60\x60js', 'ERROR x\nWARN y\nINFO z', 'long\n'.repeat(18), '长'.repeat(1601)])('pauses automatic preview for risky draft %#', async text => {
    const { p, edit, send } = editor()
    expect(pauseAuto(text)).toBe(true)
    p.setAuto(true)
    edit(text)
    await vi.advanceTimersByTimeAsync(2000)
    expect(send).not.toHaveBeenCalled()
    expect(p.state.kind).toBe('paused')
  })
  it('uses the DSH web fixed input and excludes IME, terminal and modal gestures', async () => {
    const { p, send } = editor()
    let listener!: Parameters<Shortcuts['observeFixedInput']>[0]
    const off = vi.fn()
    const keys: Shortcuts = {
      runtime: 'web', register: vi.fn(() => off), registerFixed: vi.fn(() => off),
      observeFixedInput: fn => { listener = fn; return off },
    }
    const dispose = registerKeys(keys, () => 'Polish', new Set([p]))
    expect(keys.register).toHaveBeenCalledWith(expect.objectContaining({ regions: ['editable', 'page'] }))
    const fire = (composing: boolean, region = 'page', modal: string | null = null, code = 'KeyP') => listener({
      type: 'keydown', context: { region, modal, target: null }, consume: vi.fn(),
      gesture: { composing, defaultPrevented: false, code, repeat: false, alt: code !== 'Escape', control: false, meta: false, shift: false },
    })
    fire(true)
    fire(false, 'terminal')
    fire(false, 'page', 'settings')
    expect(send).not.toHaveBeenCalled()
    fire(false)
    expect(send).toHaveBeenCalledOnce()
    fire(false, 'page', null, 'Escape')
    expect(send.mock.calls[0][1].aborted).toBe(true)
    dispose()
    expect(off).toHaveBeenCalledTimes(3)
  })
})
