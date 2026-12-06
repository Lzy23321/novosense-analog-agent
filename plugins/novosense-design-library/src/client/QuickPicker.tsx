import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { formatClvLabel } from '../shared/clv-mention.ts'
import type { ClvRef, SearchHit, SearchResult, WorkspaceStatusResult } from '../shared/types.ts'
import { designLibraryApi, DesignLibraryApiError, resolveSessionScope } from './api.ts'
import type { ClientContextLike } from './client-context.ts'
import { copyTextToClipboard } from './clipboard.ts'
import { insertClvReference } from './composer-insert.ts'
import {
  IconArrowRight,
  IconCell,
  IconCheck,
  IconClose,
  IconCopy,
  IconFolder,
  IconLibrary,
  IconLink,
  IconRefresh,
  IconSearch,
  IconView,
} from './icons.tsx'
import { useLocale } from './locales.ts'
import {
  notifyWorkspaceStatus,
  requestOpenLibraryPanel,
  requestSearchClv,
  subscribeWorkspaceStatus,
} from './navigation-bus.ts'

const QUICK_LIMIT = 8
const QUICK_DEBOUNCE_MS = 140

export interface QuickPickerSlotProps {
  readonly sessionId?: string
}

interface PopoverPlacement {
  readonly left: number
  readonly width: number
  readonly top?: number
  readonly bottom?: number
  readonly maxHeight: number
}

function readTopClearance(): number {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 0
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-top-clearance').trim()
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function computePlacement(anchor: DOMRect): PopoverPlacement {
  const margin = 8
  const gap = 8
  const topSafe = readTopClearance() + margin
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(440, Math.max(260, vw - margin * 2))
  const left = Math.max(margin, Math.min(anchor.left, vw - width - margin))

  const spaceAbove = Math.max(0, anchor.top - gap - topSafe)
  const spaceBelow = Math.max(0, vh - anchor.bottom - gap - margin)

  if (spaceAbove >= 220 || spaceAbove >= spaceBelow) {
    return {
      left,
      width,
      bottom: Math.max(margin, vh - anchor.top + gap),
      maxHeight: Math.min(420, Math.max(160, spaceAbove)),
    }
  }

  return {
    left,
    width,
    top: Math.max(topSafe, anchor.bottom + gap),
    maxHeight: Math.min(420, Math.max(160, spaceBelow)),
  }
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof DesignLibraryApiError && error.message) return error.message
  if (error instanceof Error && error.message) return error.message
  return fallback
}

function QuickPickerBody({ ctx, sessionId }: { readonly ctx: ClientContextLike; readonly sessionId: string }) {
  const { t } = useLocale()
  const resolvedScope = useMemo(() => resolveSessionScope(ctx, sessionId), [ctx, sessionId])

  const [open, setOpen] = useState(false)
  const [placement, setPlacement] = useState<PopoverPlacement | null>(null)
  const [status, setStatus] = useState<WorkspaceStatusResult | null>(null)
  const [statusLoading, setStatusLoading] = useState(false)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<'scan' | 'bind' | null>(null)
  const [selectedCandidate, setSelectedCandidate] = useState('')

  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [searchResult, setSearchResult] = useState<SearchResult | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [copiedKey, setCopiedKey] = useState('')

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const closePopover = useCallback((restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus())
    }
  }, [])

  const updatePlacement = useCallback(() => {
    const anchor = triggerRef.current?.getBoundingClientRect()
    if (!anchor) return
    setPlacement(computePlacement(anchor))
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    updatePlacement()
  }, [open, updatePlacement])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      closePopover(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closePopover(true)
      }
    }
    const onReposition = () => updatePlacement()
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onReposition)
    window.addEventListener('scroll', onReposition, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onReposition)
      window.removeEventListener('scroll', onReposition, true)
    }
  }, [open, closePopover, updatePlacement])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    }
  }, [])

  useEffect(() => {
    return subscribeWorkspaceStatus((sid, next) => {
      if (sid !== sessionId) return
      setStatus(next)
      if (next.candidates.length > 0) {
        setSelectedCandidate(prev =>
          next.candidates.some(c => c.path === prev) ? prev : next.candidates[0].path,
        )
      }
    })
  }, [sessionId])

  const loadStatus = useCallback(async (signal?: AbortSignal) => {
    setStatusLoading(true)
    setStatusError(null)
    try {
      const next = await designLibraryApi.workspaceStatus(resolvedScope, signal)
      if (signal?.aborted) return
      setStatus(next)
      if (next.candidates.length > 0) {
        setSelectedCandidate(prev =>
          next.candidates.some(c => c.path === prev) ? prev : next.candidates[0].path,
        )
      }
    } catch (error) {
      if (signal?.aborted) return
      setStatusError(errorMessage(error, t('errorLoadStatus')))
    } finally {
      if (!signal?.aborted) setStatusLoading(false)
    }
  }, [resolvedScope, t])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    void loadStatus(controller.signal)
    return () => controller.abort()
  }, [open, loadStatus])

  useEffect(() => {
    if (open && status?.state === 'bound') {
      requestAnimationFrame(() => searchRef.current?.focus())
    }
  }, [open, status?.state])

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query.trim())
    }, QUICK_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])

  useEffect(() => {
    if (!open || status?.state !== 'bound') return
    const controller = new AbortController()
    setSearchLoading(true)
    setSearchError(null)
    designLibraryApi
      .catalogSearch(
        resolvedScope,
        {
          query: debouncedQuery,
          includeInvisible: status.binding?.showInvisible ?? false,
          limit: QUICK_LIMIT,
        },
        controller.signal,
      )
      .then(res => {
        if (controller.signal.aborted) return
        setSearchResult(res)
        setActiveIndex(0)
      })
      .catch(error => {
        if (controller.signal.aborted) return
        setSearchError(errorMessage(error, t('errorSearch')))
      })
      .finally(() => {
        if (!controller.signal.aborted) setSearchLoading(false)
      })
    return () => controller.abort()
  }, [open, status?.state, status?.binding?.showInvisible, debouncedQuery, resolvedScope, t])

  const handleRescan = async () => {
    setBusyAction('scan')
    setStatusError(null)
    try {
      const next = await designLibraryApi.workspaceScan(resolvedScope)
      setStatus(next)
      notifyWorkspaceStatus(sessionId, next)
      if (next.candidates.length > 0) setSelectedCandidate(next.candidates[0].path)
    } catch (error) {
      setStatusError(errorMessage(error, t('errorAction')))
    } finally {
      setBusyAction(null)
    }
  }

  const handleBind = async (cdsLibPath: string) => {
    if (!cdsLibPath) return
    setBusyAction('bind')
    setStatusError(null)
    try {
      const next = await designLibraryApi.workspaceBind(resolvedScope, cdsLibPath)
      setStatus(next)
      notifyWorkspaceStatus(sessionId, next)
    } catch (error) {
      setStatusError(errorMessage(error, t('errorAction')))
    } finally {
      setBusyAction(null)
    }
  }

  const handlePickHit = (hit: SearchHit) => {
    const ref: ClvRef = {
      library: hit.library,
      ...(hit.cell !== undefined ? { cell: hit.cell } : {}),
      ...(hit.view !== undefined ? { view: hit.view } : {}),
    }
    insertClvReference(ctx, sessionId, ref)
    closePopover(false)
  }

  const handleCopyHitPath = async (key: string, path: string) => {
    const copied = await copyTextToClipboard(path, t('copyPromptLabel'))
    if (copied) {
      setCopiedKey(key)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => setCopiedKey(''), 1200)
    }
  }

  const handleOpenInSidebar = () => {
    const trimmed = query.trim()
    closePopover(false)
    if (trimmed) {
      requestSearchClv(ctx, sessionId, trimmed, resolvedScope.cwd)
    } else {
      requestOpenLibraryPanel(ctx, sessionId, resolvedScope.cwd)
    }
  }

  const items = searchResult?.items ?? []

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (items.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex(prev => (prev + 1) % items.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(prev => (prev - 1 + items.length) % items.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const hit = items[activeIndex] ?? items[0]
      if (hit) handlePickHit(hit)
    }
  }

  const popoverNode =
    open && typeof document !== 'undefined'
      ? createPortal(
          <section
            ref={popoverRef}
            className="ndl-popover"
            role="dialog"
            aria-label={t('citeCircuit')}
            style={
              placement
                ? {
                    left: `${placement.left}px`,
                    width: `${placement.width}px`,
                    maxHeight: `${placement.maxHeight}px`,
                    ...(placement.top !== undefined ? { top: `${placement.top}px` } : {}),
                    ...(placement.bottom !== undefined ? { bottom: `${placement.bottom}px` } : {}),
                  }
                : undefined
            }
          >
            <header className="ndl-popover__head">
              <div className="ndl-popover__title-wrap">
                <h2 className="ndl-popover__title">{t('citeCircuit')}</h2>
                {status?.binding && (
                  <code className="ndl-popover__sub" title={status.binding.cdsLibPath}>
                    {status.binding.cdsLibPath}
                  </code>
                )}
              </div>
              <button
                type="button"
                className="ndl-icon-btn ndl-icon-btn--sm"
                aria-label={t('close')}
                onClick={() => closePopover(true)}
              >
                <IconClose size={14} />
              </button>
            </header>

            {statusLoading && !status && (
              <div className="ndl-popover__body ndl-skeleton-list" aria-busy="true">
                <div className="ndl-skeleton-row" />
                <div className="ndl-skeleton-row ndl-skeleton-row--short" />
              </div>
            )}

            {statusError && (
              <div className="ndl-popover__body">
                <div className="ndl-inline-error" role="alert">
                  <span>{statusError}</span>
                  <button type="button" className="ndl-link-btn" onClick={() => void loadStatus()}>
                    {t('retry')}
                  </button>
                </div>
              </div>
            )}

            {status && status.state === 'unbound' && (
              <div className="ndl-popover__body ndl-popover__unbound">
                {status.candidates.length === 0 && (
                  <div className="ndl-popover__empty-unbound">
                    <IconFolder size={18} className="ndl-empty-card__icon" />
                    <p className="ndl-muted">{t('unboundEmpty')}</p>
                    <button
                      type="button"
                      className="ndl-btn ndl-btn--secondary"
                      disabled={busyAction !== null}
                      onClick={() => void handleRescan()}
                    >
                      <IconRefresh size={13} className={busyAction === 'scan' ? 'ndl-spin' : undefined} />
                      <span>{busyAction === 'scan' ? t('rescanning') : t('rescan')}</span>
                    </button>
                  </div>
                )}

                {status.candidates.length === 1 && (
                  <div className="ndl-popover__bind">
                    <p className="ndl-muted">{t('unboundSingleHint')}</p>
                    <code className="ndl-bind-card__path" title={status.candidates[0].path}>
                      {status.candidates[0].relativePath}
                    </code>
                    <div className="ndl-bind-card__actions">
                      <button
                        type="button"
                        className="ndl-btn ndl-btn--primary"
                        disabled={busyAction !== null}
                        onClick={() => void handleBind(status.candidates[0].path)}
                      >
                        {busyAction === 'bind' ? t('bindingInProgress') : t('bindThisCdsLib')}
                      </button>
                      <button
                        type="button"
                        className="ndl-btn ndl-btn--secondary"
                        disabled={busyAction !== null}
                        onClick={() => void handleRescan()}
                      >
                        {busyAction === 'scan' ? t('rescanning') : t('rescan')}
                      </button>
                    </div>
                  </div>
                )}

                {status.candidates.length > 1 && (
                  <div className="ndl-popover__bind">
                    <p className="ndl-muted">{t('unboundMultiHint', { count: status.candidates.length })}</p>
                    <div className="ndl-radio-list" role="radiogroup" aria-label={t('unboundTitle')}>
                      {status.candidates.map(candidate => (
                        <label key={candidate.path} className="ndl-radio-item" title={candidate.path}>
                          <input
                            type="radio"
                            name="ndl-quick-cds"
                            value={candidate.path}
                            checked={(selectedCandidate || status.candidates[0].path) === candidate.path}
                            onChange={() => setSelectedCandidate(candidate.path)}
                          />
                          <code className="ndl-radio-item__path">{candidate.relativePath}</code>
                        </label>
                      ))}
                    </div>
                    <div className="ndl-bind-card__actions">
                      <button
                        type="button"
                        className="ndl-btn ndl-btn--primary"
                        disabled={busyAction !== null}
                        onClick={() => void handleBind(selectedCandidate || status.candidates[0].path)}
                      >
                        {busyAction === 'bind' ? t('bindingInProgress') : t('bindSelectedCdsLib')}
                      </button>
                      <button
                        type="button"
                        className="ndl-btn ndl-btn--secondary"
                        disabled={busyAction !== null}
                        onClick={() => void handleRescan()}
                      >
                        {busyAction === 'scan' ? t('rescanning') : t('rescan')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {status && status.state === 'bound' && (
              <>
                <div className="ndl-popover__search">
                  <label className="ndl-search-box">
                    <IconSearch size={14} className="ndl-search-box__icon" />
                    <input
                      ref={searchRef}
                      type="search"
                      className="ndl-search-box__input"
                      value={query}
                      placeholder={t('quickSearchPlaceholder')}
                      aria-label={t('quickSearchPlaceholder')}
                      onChange={e => setQuery(e.target.value)}
                      onKeyDown={handleSearchKeyDown}
                    />
                  </label>
                </div>

                {(searchLoading || searchResult?.indexing) && (
                  <div className="ndl-progress" role="progressbar" aria-label={t('indexingCatalog')}>
                    <div className="ndl-progress__bar" />
                  </div>
                )}

                <div className="ndl-popover__results" role="listbox" aria-label={t('citeCircuit')}>
                  {searchError && (
                    <div className="ndl-inline-error" role="alert">
                      <span>{searchError}</span>
                    </div>
                  )}

                  {!searchLoading && !searchError && items.length === 0 && (
                    <p className="ndl-empty-text">
                      {debouncedQuery ? t('emptySearch') : t('emptyQuickSearch')}
                    </p>
                  )}

                  {items.map((hit, index) => {
                    const label = formatClvLabel({
                      library: hit.library,
                      ...(hit.cell !== undefined ? { cell: hit.cell } : {}),
                      ...(hit.view !== undefined ? { view: hit.view } : {}),
                    })
                    const hitKey = `${hit.kind}:${label}`
                    const HitIcon = hit.kind === 'library' ? IconLibrary : hit.kind === 'cell' ? IconCell : IconView
                    const copied = copiedKey === hitKey
                    return (
                      <div
                        key={hitKey}
                        className={`ndl-row ndl-row--quick${index === activeIndex ? ' ndl-row--active' : ''}`}
                        role="option"
                        aria-selected={index === activeIndex}
                      >
                        <button
                          type="button"
                          className="ndl-pick"
                          title={hit.path}
                          onMouseEnter={() => setActiveIndex(index)}
                          onClick={() => handlePickHit(hit)}
                        >
                          <HitIcon size={15} className="ndl-pick__glyph" />
                          <code className="ndl-pick__name">{label}</code>
                          <span className="ndl-tag ndl-tag--muted">
                            {hit.kind === 'library'
                              ? (hit.group === 'design' ? t('groupDesign') : t('groupReference'))
                              : hit.kind === 'cell'
                                ? t('kindCell')
                                : t('kindView')}
                          </span>
                        </button>
                        <div className="ndl-row__actions ndl-row__actions--always">
                          <button
                            type="button"
                            className={`ndl-row-action ndl-copy-btn${copied ? ' ndl-copy-btn--done' : ''}`}
                            title={t('copyPathWithTarget', { path: hit.path })}
                            aria-label={`${t('copyPath')} ${label}`}
                            onClick={event => {
                              event.stopPropagation()
                              void handleCopyHitPath(hitKey, hit.path)
                            }}
                          >
                            {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                          </button>
                        </div>
                      </div>
                    )
                  })}

                  {searchResult && searchResult.total > items.length && (
                    <p className="ndl-muted ndl-tree-note">
                      {t('quickSearchSummary', { shown: items.length, total: searchResult.total })}
                    </p>
                  )}
                </div>
              </>
            )}

            <footer className="ndl-popover__foot">
              <button type="button" className="ndl-popover__open-full" onClick={handleOpenInSidebar}>
                <span>{t('openInDesignLibrary')}</span>
                <IconArrowRight size={14} />
              </button>
            </footer>
          </section>,
          document.body,
        )
      : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`ndl-composer-btn${open ? ' ndl-composer-btn--open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t('citeCircuit')}
        aria-label={t('citeCircuit')}
        onClick={() => setOpen(prev => !prev)}
      >
        <IconLink size={14} />
        <span className="ndl-composer-btn__label">{t('citeCircuit')}</span>
      </button>
      {popoverNode}
    </>
  )
}

/** Create the `conversation.input.left` slot component bound to this plugin's Cordis context. */
export function createQuickPickerSlot(ctx: ClientContextLike) {
  return function QuickPickerSlot({ sessionId }: QuickPickerSlotProps) {
    if (!sessionId) return null
    return <QuickPickerBody ctx={ctx} sessionId={sessionId} />
  }
}
