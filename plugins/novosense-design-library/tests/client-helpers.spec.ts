import { afterEach, describe, expect, it, vi } from 'vitest'
import { getService, type ClientContextLike, type ClientLocaleServiceLike, type ReferenceInsertLike, type TokenSpanLike } from '../src/client/client-context.ts'
import {
  appendOffset,
  appendText,
  CLV_TRIGGER_SOURCE,
  foldClipboardOffset,
  insertClvReference,
  leadFor,
} from '../src/client/composer-insert.ts'
import { PanelScopeGeneration } from '../src/client/panel-scope.ts'
import { hostRouteUrl } from '../src/client/host-route-url.ts'
import { attachLocale, en, getActiveLocale, t, zh } from '../src/client/locales.ts'
import { clvReferenceRule, createClvTriggerSource } from '../src/client/mention.tsx'
import {
  consumePendingNavigation,
  LIBRARY_TAB_ID,
  notifyWorkspaceStatus,
  requestRevealClv,
  requestSearchClv,
  resetNavigationBus,
  subscribeNavigation,
  subscribeWorkspaceStatus,
} from '../src/client/navigation-bus.ts'

afterEach(() => {
  attachLocale(undefined)
  resetNavigationBus()
})

describe('panel request scope', () => {
  it('drops late completions across binding changes, workspace switches and unmount', async () => {
    const scope = new PanelScopeGeneration()
    const committed: string[] = []
    let finish!: () => void
    const responses = new Promise<void>(resolve => { finish = resolve })
    const request = async (label: string, signal: AbortSignal) => {
      await responses
      if (!signal.aborted) committed.push(label)
    }
    const first = request('original binding', scope.signal())
    scope.renew()
    const local = new AbortController()
    const second = request('another workspace', scope.signal(local.signal))
    scope.renew()
    const cancelledSearch = request('cancelled search', scope.signal(local.signal))
    local.abort()
    const current = request('current binding', scope.signal())
    finish()
    await Promise.all([first, second, cancelledSearch, current])
    expect(committed).toEqual(['current binding'])
    const late = request('after unmount', scope.signal())
    scope.invalidate()
    await late
    expect(committed).toEqual(['current binding'])
  })
})

describe('hostRouteUrl', () => {
  it('preserves reverse-proxy prefixes and strips leading slashes', () => {
    const url = hostRouteUrl('/novosense-design-library/api/workspace.status', 'https://eda.corp.local/dsh/proxy/3080?token=abc#chat')
    expect(url.href).toBe('https://eda.corp.local/dsh/proxy/3080/novosense-design-library/api/workspace.status')
  })

  it('works with placeholder origin when no DOM base exists', () => {
    const url = hostRouteUrl('novosense-design-library/api/catalog.search', '')
    expect(url.pathname).toBe('/novosense-design-library/api/catalog.search')
  })
})

describe('locales', () => {
  it('follows attached DSH locale service and interpolates parameters', () => {
    let active = 'zh'
    const listeners = new Set<() => void>()
    const fakeLocale: ClientLocaleServiceLike = {
      getSnapshot: () => ({ active }),
      subscribe: fn => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    }

    attachLocale(fakeLocale)
    expect(getActiveLocale()).toBe('zh')
    expect(t('unboundMultiHint', { count: 3 })).toContain('3')
    expect(t('scopeSingleLibrary', { library: 'test_prj' })).toBe('仅 test_prj')

    active = 'en-US'
    for (const listener of listeners) listener()
    expect(getActiveLocale()).toBe('en')
    expect(t('scopeSingleLibrary', { library: 'test_prj' })).toBe('Only test_prj')
  })

  it('keeps zh and en key sets aligned and omits trailing Chinese periods', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    for (const [key, value] of Object.entries(zh)) {
      expect(value.endsWith('。'), `zh.${key} should not end with a trailing Chinese period`).toBe(false)
    }
  })
})

describe('navigation-bus', () => {
  it('queues reveal intent for unmounted panels and opens betterSidebar tab', () => {
    const openTab = vi.fn()
    const ctx: ClientContextLike = {
      get: name => (name === 'betterSidebar' ? { openTab } : undefined),
    }

    const handled = requestRevealClv(ctx, 'sess-1', { library: 'test_prj', cell: 'bg_core', view: 'schematic' }, '/ws/proj')
    expect(handled).toBe(true)
    expect(openTab).toHaveBeenCalledWith(
      { type: LIBRARY_TAB_ID, reveal: true },
      { sessionId: 'sess-1', cwd: '/ws/proj' },
    )

    const intent = consumePendingNavigation('sess-1')
    expect(intent?.kind).toBe('reveal')
    if (intent?.kind === 'reveal') {
      expect(intent.ref).toEqual({ library: 'test_prj', cell: 'bg_core', view: 'schematic' })
    }
    expect(consumePendingNavigation('sess-1')).toBeUndefined()
  })

  it('delivers live search intents and workspace status updates', () => {
    const navSpy = vi.fn()
    const statusSpy = vi.fn()
    const offNav = subscribeNavigation(navSpy)
    const offStatus = subscribeWorkspaceStatus(statusSpy)

    requestSearchClv(undefined, 'sess-2', 'ota')
    expect(navSpy).toHaveBeenCalledTimes(1)
    expect(navSpy.mock.calls[0][0]).toMatchObject({ kind: 'search', sessionId: 'sess-2', query: 'ota' })

    notifyWorkspaceStatus('sess-2', {
      workspaceId: 'w1',
      workspaceRoot: '/ws',
      state: 'unbound',
      candidates: [],
      scanTruncated: false,
      libraries: [],
      warnings: [],
      unresolvedEnvVars: [],
      indexStatus: { ready: false, indexing: false, totalCells: 0, totalViews: 0, truncated: false },
    })
    expect(statusSpy).toHaveBeenCalledTimes(1)

    offNav()
    offStatus()
  })
})

describe('composer-insert', () => {
  it('computes folded detect offsets across existing chips and claimed commands', () => {
    expect(leadFor('')).toBe('')
    expect(leadFor('hello ')).toBe('')
    expect(leadFor('hello')).toBe(' ')
    expect(appendText('check', '@clv[a/b]')).toBe('check @clv[a/b]')

    // Draft: "@clv[test_prj/OTA] check" -> chip (len 18) collapses to 1 char + " check" (6) = 7
    const draft = '@clv[test_prj/OTA] check'
    const occ = [{ offset: 0, length: 18 }]
    expect(foldClipboardOffset(draft, occ, draft.length)).toBe(7)
    expect(appendOffset({ draft, occurrences: occ })).toBe(7)

    // Claimed command "/goal " (token len 5) + " check" -> 1 + 6 = 7
    expect(
      appendOffset({
        draft: '/goal check',
        phase: 'claimed',
        claim: { token: '/goal ' },
        occurrences: [],
      }),
    ).toBe(7)
  })

  it('inserts native inline reference chip through insertReference with separator', () => {
    let draft = 'analyze'
    let draftRev = 1
    const insertedRefs: { reference: ReferenceInsertLike; span: TokenSpanLike }[] = []
    const focus = vi.fn()

    const actx: ClientContextLike = {
      emit: (event, payload) => {
        if (event === 'slash/input-insert-text') {
          const text = (payload as { text: string }).text
          draft += text
          draftRev += 1
        }
      },
    }

    const ctx: ClientContextLike = {
      get: name => {
        if (name === 'sessions') return { scope: (sid: string) => (sid === 's1' ? actx : undefined) }
        if (name === 'conversation') {
          return {
            input: {
              for: () => ({
                state: { getSnapshot: () => ({ draft, draftRev, phase: 'idle', occurrences: [] }) },
                insertReference: (reference: ReferenceInsertLike, span: TokenSpanLike) => {
                  insertedRefs.push({ reference, span })
                  draftRev += 1
                  return true
                },
                focus,
              }),
            },
          }
        }
        return undefined
      },
    }

    const ok = insertClvReference(ctx, 's1', { library: 'test_prj', cell: 'bg_core', view: 'schematic' })
    expect(ok).toBe(true)
    expect(insertedRefs).toHaveLength(1)
    expect(insertedRefs[0].reference).toEqual({
      source: CLV_TRIGGER_SOURCE,
      ref: '@clv[test_prj/bg_core/schematic]',
      label: 'test_prj/bg_core/schematic',
      clipboardText: '@clv[test_prj/bg_core/schematic]',
    })
    expect(insertedRefs[0].span).toEqual({ draftRev: 2, start: 8, end: 8 })
    expect(focus).toHaveBeenCalledTimes(1)
  })

  it('falls back to setDraft when insertReference is unavailable', () => {
    let draft = 'review'
    const ctx: ClientContextLike = {
      get: name => {
        if (name === 'sessions') return { scope: () => ({}) }
        if (name === 'conversation') {
          return {
            input: {
              for: () => ({
                state: { getSnapshot: () => ({ draft, phase: 'idle', occurrences: [] }) },
                setDraft: (next: string) => { draft = next },
              }),
            },
          }
        }
        return undefined
      },
    }

    expect(insertClvReference(ctx, 's1', { library: 'test_prj', cell: 'OTA' })).toBe(true)
    expect(draft).toBe('review @clv[test_prj/OTA] ')
  })
})

describe('mention rule and @ trigger source', () => {
  it('matches canonical @clv[...] mentions in sent user text', () => {
    const text = 'Check @clv[test_prj/bg_core/schematic] and @clv[analogLib/vdc] please'
    const first = clvReferenceRule.match(text, 0)
    expect(first).toEqual({
      id: 'clv',
      start: 6,
      end: 38,
      data: {
        raw: '@clv[test_prj/bg_core/schematic]',
        label: 'test_prj/bg_core/schematic',
        library: 'test_prj',
        cell: 'bg_core',
        view: 'schematic',
      },
    })
    const second = clvReferenceRule.match(text, first!.end)
    expect(second?.data).toEqual({
      raw: '@clv[analogLib/vdc]',
      label: 'analogLib/vdc',
      library: 'analogLib',
      cell: 'vdc',
    })
    expect(clvReferenceRule.match(text, second!.end)).toBeUndefined()
  })

  it('produces @ trigger candidates, inserts native chip payload, and reveals on openReference', async () => {
    const onReveal = vi.fn(() => true)
    const source = createClvTriggerSource({}, {
      search: async () => [
        {
          kind: 'view',
          library: 'test_prj',
          cell: 'bg_core',
          view: 'schematic',
          path: '/ws/test_prj/bg_core/schematic',
          group: 'design',
          invisible: false,
          cdsLibPath: '/ws/cds.lib',
        },
      ],
      onReveal,
    })

    const controller = new AbortController()
    const candidates = await source.candidates({ sessionId: 's1' }, { query: 'bg', signal: controller.signal })
    expect(candidates).toHaveLength(1)
    expect(candidates[0].value).toBe('@clv[test_prj/bg_core/schematic]')

    const picked = source.onPick({ candidate: candidates[0] })
    expect(picked?.insert).toEqual({
      source: 'clv',
      ref: '@clv[test_prj/bg_core/schematic]',
      label: 'test_prj/bg_core/schematic',
      clipboardText: '@clv[test_prj/bg_core/schematic]',
    })

    expect(await source.codec.serialize('@clv[test_prj/bg_core/schematic]')).toBe('@clv[test_prj/bg_core/schematic]')
    expect(source.openReference?.({ sessionId: 's1' }, { ref: '@clv[test_prj/bg_core/schematic]' })).toBe(true)
    expect(onReveal).toHaveBeenCalledWith('s1', { library: 'test_prj', cell: 'bg_core', view: 'schematic' })
  })
})

describe('getService strict Cordis proxy safety', () => {
  it('returns undefined from ctx.get() without falling back to uninjected property access on a strict Cordis Proxy', () => {
    const accessed: string[] = []
    const strictCtx = new Proxy<ClientContextLike>(
      {
        get: (name: string) => (name === 'locale' ? { getSnapshot: () => ({ active: 'zh' }), subscribe: () => () => {} } : undefined),
      },
      {
        get(target, prop, receiver) {
          if (prop === 'get') return Reflect.get(target, prop, receiver)
          accessed.push(String(prop))
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      },
    )

    expect(getService(strictCtx, 'betterSidebar')).toBeUndefined()
    expect(getService<ClientLocaleServiceLike>(strictCtx, 'locale')?.getSnapshot().active).toBe('zh')
    expect(accessed).toEqual([])
  })

  it('falls back to direct property read only for plain legacy mocks without ctx.get', () => {
    const locale: ClientLocaleServiceLike = { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} }
    expect(getService<ClientLocaleServiceLike>({ locale }, 'locale')).toBe(locale)
    expect(getService(undefined, 'locale')).toBeUndefined()
  })
})
