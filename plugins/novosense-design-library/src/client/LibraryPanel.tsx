import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from 'react'
import { formatClvLabel } from '../shared/clv-mention.ts'
import type {
  CellEntry,
  ClvRef,
  LibraryEntry,
  SearchHit,
  SearchResult,
  ViewEntry,
  WorkspaceStatusResult,
} from '../shared/types.ts'
import { designLibraryApi, DesignLibraryApiError, resolveSessionScope } from './api.ts'
import type { ClientContextLike, ClientSessionScope } from './client-context.ts'
import { copyTextToClipboard } from './clipboard.ts'
import { insertClvReference } from './composer-insert.ts'
import {
  IconCell,
  IconCheck,
  IconChevron,
  IconClose,
  IconCopy,
  IconEye,
  IconFolder,
  IconLibrary,
  IconPin,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSwitch,
  IconView,
  IconWarning,
} from './icons.tsx'
import { PanelScopeGeneration } from './panel-scope.ts'
import { useLocale } from './locales.ts'
import {
  consumePendingNavigation,
  notifyWorkspaceStatus,
  subscribeNavigation,
  subscribeWorkspaceStatus,
  type NavigationIntent,
} from './navigation-bus.ts'

const CELLS_PAGE_SIZE = 100
const SEARCH_DEBOUNCE_MS = 180
const SEARCH_LIMIT = 80

export interface LibraryPanelProps {
  readonly ctx: ClientContextLike
  readonly scope: ClientSessionScope
  readonly visible: boolean
}

interface CellsState {
  readonly items: readonly CellEntry[]
  readonly total: number
  readonly hasMore: boolean
  readonly loading: boolean
  readonly loadingMore: boolean
  readonly error?: string
}

interface ViewsState {
  readonly items: readonly ViewEntry[]
  readonly loading: boolean
  readonly error?: string
}

interface EnvDraftRow {
  readonly id: number
  readonly key: string
  readonly value: string
  readonly missing: boolean
}

function clvKey(library: string, cell?: string, view?: string): string {
  return formatClvLabel({
    library,
    ...(cell !== undefined ? { cell } : {}),
    ...(view !== undefined ? { view } : {}),
  })
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof DesignLibraryApiError && error.message) return error.message
  if (error instanceof Error && error.message) return error.message
  return fallback
}

function sortLibrariesForGroup(libraries: readonly LibraryEntry[]): LibraryEntry[] {
  const available: LibraryEntry[] = []
  const unavailable: LibraryEntry[] = []
  for (const lib of libraries) {
    if (lib.available) available.push(lib)
    else unavailable.push(lib)
  }
  return [...available, ...unavailable]
}

function buildEnvDraftRows(
  status: WorkspaceStatusResult | null,
  nextRowId: () => number,
): EnvDraftRow[] {
  const overrides = status?.binding?.envOverrides ?? {}
  const missingSet = new Set(status?.unresolvedEnvVars ?? [])
  const seen = new Set<string>()
  const rows: EnvDraftRow[] = []

  for (const missingVar of status?.unresolvedEnvVars ?? []) {
    if (seen.has(missingVar)) continue
    seen.add(missingVar)
    rows.push({
      id: nextRowId(),
      key: missingVar,
      value: overrides[missingVar] ?? '',
      missing: true,
    })
  }

  for (const [key, value] of Object.entries(overrides)) {
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({
      id: nextRowId(),
      key,
      value,
      missing: missingSet.has(key),
    })
  }

  return rows
}

export function LibraryPanel({ ctx, scope, visible }: LibraryPanelProps) {
  const resolvedScope = useMemo(
    () => resolveSessionScope(ctx, scope.sessionId, scope.cwd),
    [ctx, scope.sessionId, scope.cwd],
  )
  const scopeKey = `${resolvedScope.sessionId}\0${resolvedScope.cwd ?? ''}`

  return <ScopedLibraryPanel key={scopeKey} ctx={ctx} scope={resolvedScope} visible={visible} />
}

function ScopedLibraryPanel({ ctx, scope: resolvedScope, visible }: LibraryPanelProps) {
  const { t } = useLocale()
  const scopeGenerationRef = useRef<PanelScopeGeneration | null>(null)
  if (scopeGenerationRef.current === null) scopeGenerationRef.current = new PanelScopeGeneration()
  const requests = scopeGenerationRef.current

  useLayoutEffect(() => {
    if (requests.signal().aborted) requests.renew()
    return () => requests.invalidate()
  }, [requests])

  const [status, setStatus] = useState<WorkspaceStatusResult | null>(null)
  const [initialLoading, setInitialLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionBusy, setActionBusy] = useState<'scan' | 'bind' | 'unbind' | 'refresh' | 'env' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const [selectedCandidate, setSelectedCandidate] = useState<string>('')
  const [activeDrawer, setActiveDrawer] = useState<'none' | 'env' | 'switch'>('none')
  const [envRows, setEnvRows] = useState<EnvDraftRow[]>([])
  const [envError, setEnvError] = useState<string | null>(null)
  const envRowIdRef = useRef(1)

  const [dismissedWarningSig, setDismissedWarningSig] = useState<string>('')
  const [warningsExpanded, setWarningsExpanded] = useState(false)

  const [searchInput, setSearchInput] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [scopeLibrary, setScopeLibrary] = useState('')
  const [searchResult, setSearchResult] = useState<SearchResult | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)

  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    pinned: true,
    design: true,
    reference: false,
  })
  const [expandedLibs, setExpandedLibs] = useState<Record<string, boolean>>({})
  const [expandedCells, setExpandedCells] = useState<Record<string, boolean>>({})
  const [cellsByLib, setCellsByLib] = useState<Record<string, CellsState>>({})
  const [viewsByCell, setViewsByCell] = useState<Record<string, ViewsState>>({})

  const [selectedKey, setSelectedKey] = useState<string>('')
  const [flashKey, setFlashKey] = useState<string>('')
  const [copiedId, setCopiedId] = useState<string>('')
  const [footerNotice, setFooterNotice] = useState<string>('')

  const treeRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const browsingScrollRef = useRef(0)
  const wasSearchingRef = useRef(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const statusRef = useRef<WorkspaceStatusResult | null>(null)
  const cellsByLibRef = useRef<Record<string, CellsState>>({})
  const viewsByCellRef = useRef<Record<string, ViewsState>>({})
  const pendingRevealRef = useRef<ClvRef | null>(null)

  statusRef.current = status
  cellsByLibRef.current = cellsByLib
  viewsByCellRef.current = viewsByCell

  const showNotice = useCallback((message: string) => {
    const signal = requests.signal()
    setFooterNotice(message)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => {
      if (!signal.aborted) setFooterNotice('')
    }, 3000)
  }, [requests])

  const triggerFlash = useCallback((targetKey: string) => {
    const signal = requests.signal()
    setSelectedKey(targetKey)
    setFlashKey(targetKey)
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    flashTimerRef.current = setTimeout(() => {
      if (!signal.aborted) setFlashKey('')
    }, 1800)

    const scrollTarget = () => {
      const container = treeRef.current
      if (!container || signal.aborted) return
      const rows = container.querySelectorAll<HTMLElement>('[data-clv-id]')
      for (const row of rows) {
        if (row.dataset.clvId === targetKey) {
          row.scrollIntoView({ block: 'center', behavior: 'smooth' })
          break
        }
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(scrollTarget))
    } else {
      scrollTarget()
    }
  }, [requests])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    }
  }, [])

  const applyWorkspaceStatus = useCallback((next: WorkspaceStatusResult, clearTreeCaches: boolean) => {
    const previous = statusRef.current
    const bindingChanged = previous?.binding?.cdsLibPath !== next.binding?.cdsLibPath ||
      (previous !== null && (previous.workspaceId !== next.workspaceId ||
        JSON.stringify(previous.binding?.envOverrides) !== JSON.stringify(next.binding?.envOverrides)))
    if (clearTreeCaches || bindingChanged) {
      requests.renew()
      setActionBusy(null)
      setSearchResult(null)
      setSelectedKey('')
      setCopiedId('')
      setFlashKey('')
      setFooterNotice('')
      if (bindingChanged) {
        setActiveDrawer('none')
        setEnvRows([])
        setEnvError(null)
      }
      if (previous?.binding) pendingRevealRef.current = null
      cellsByLibRef.current = {}
      viewsByCellRef.current = {}
      setCellsByLib({})
      setViewsByCell({})
      setExpandedLibs({})
      setExpandedCells({})
    }
    statusRef.current = next
    setInitialLoading(false)
    setStatus(next)
    setLoadError(null)
    setActionError(null)
    if (next.candidates.length > 0) {
      setSelectedCandidate(prev =>
        next.candidates.some(c => c.path === prev)
          ? prev
          : (next.binding?.cdsLibPath && next.candidates.some(c => c.path === next.binding?.cdsLibPath)
            ? next.binding.cdsLibPath
            : next.candidates[0].path),
      )
    } else {
      setSelectedCandidate('')
    }

    if (next.state === 'bound') {
      const hasDesign = next.libraries.some(lib => lib.group === 'design' && (next.binding?.showInvisible || !lib.invisible))
      if (!hasDesign) {
        setExpandedGroups(prev => (prev.reference ? prev : { ...prev, reference: true }))
      }
      setScopeLibrary(prev => (prev && !next.libraries.some(lib => lib.name === prev) ? '' : prev))
    } else {
      setActiveDrawer('none')
      setScopeLibrary('')
      setSearchInput('')
      setDebouncedQuery('')
      setSearchResult(null)
    }
  }, [requests])

  const fetchStatus = useCallback(async (local?: AbortSignal) => {
    const signal = requests.signal(local)
    if (signal.aborted) return
    setInitialLoading(statusRef.current === null)
    try {
      const next = await designLibraryApi.workspaceStatus(resolvedScope, signal)
      if (signal.aborted) return
      applyWorkspaceStatus(next, false)
    } catch (error) {
      if (signal.aborted) return
      const msg = errorMessage(error, t('errorLoadStatus'))
      if (statusRef.current === null) setLoadError(msg)
      else setActionError(msg)
    } finally {
      if (!signal.aborted) setInitialLoading(false)
    }
  }, [applyWorkspaceStatus, requests, resolvedScope, t])

  useEffect(() => {
    const controller = new AbortController()
    void fetchStatus(controller.signal)
    return () => controller.abort()
  }, [fetchStatus])

  useEffect(() => {
    if (!visible || !status || status.state !== 'bound' || !status.indexStatus.indexing) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void fetchStatus(controller.signal)
    }, 1500)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [visible, status, fetchStatus])

  useEffect(() => {
    return subscribeWorkspaceStatus((sid, next) => {
      if (sid !== resolvedScope.sessionId) return
      if (!requests.signal().aborted) applyWorkspaceStatus(next, false)
    })
  }, [applyWorkspaceStatus, requests, resolvedScope.sessionId])

  useEffect(() => {
    const signal = requests.signal()
    const trimmed = searchInput.trim()
    const isNowSearching = trimmed.length > 0
    if (isNowSearching && !wasSearchingRef.current && treeRef.current) {
      browsingScrollRef.current = treeRef.current.scrollTop
    }

    const timer = setTimeout(() => {
      if (signal.aborted) return
      setDebouncedQuery(trimmed)
      if (!isNowSearching && wasSearchingRef.current) {
        requestAnimationFrame(() => {
          if (!signal.aborted && treeRef.current) treeRef.current.scrollTop = browsingScrollRef.current
        })
      }
      wasSearchingRef.current = isNowSearching
    }, trimmed === '' ? 0 : SEARCH_DEBOUNCE_MS)

    return () => clearTimeout(timer)
  }, [searchInput, requests, requests.version])

  const showInvisible = status?.binding?.showInvisible ?? false
  const isBound = status?.state === 'bound'

  const runSearch = useCallback(async (query: string, local?: AbortSignal) => {
    const signal = requests.signal(local)
    if (signal.aborted) return
    if (!query) {
      setSearchResult(null)
      setSearchError(null)
      setSearchLoading(false)
      return
    }
    setSearchLoading(true)
    setSearchError(null)
    try {
      const res = await designLibraryApi.catalogSearch(
        resolvedScope,
        {
          query,
          ...(scopeLibrary ? { scopeLibrary } : {}),
          includeInvisible: showInvisible,
          limit: SEARCH_LIMIT,
        },
        signal,
      )
      if (signal.aborted) return
      setSearchResult(res)
    } catch (error) {
      if (signal.aborted) return
      setSearchError(errorMessage(error, t('errorSearch')))
    } finally {
      if (!signal.aborted) setSearchLoading(false)
    }
  }, [requests, resolvedScope, scopeLibrary, showInvisible, t])

  useEffect(() => {
    if (!isBound || !debouncedQuery) {
      setSearchResult(null)
      setSearchError(null)
      setSearchLoading(false)
      return
    }
    const controller = new AbortController()
    void runSearch(debouncedQuery, controller.signal)
    return () => controller.abort()
  }, [isBound, debouncedQuery, runSearch, requests.version])

  const loadCells = useCallback(async (libraryName: string, offset = 0, append = false): Promise<readonly CellEntry[]> => {
    const signal = requests.signal()
    setCellsByLib(prev => {
      const existing = prev[libraryName]
      return {
        ...prev,
        [libraryName]: {
          items: existing?.items ?? [],
          total: existing?.total ?? 0,
          hasMore: existing?.hasMore ?? false,
          loading: !append,
          loadingMore: append,
          error: undefined,
        },
      }
    })
    try {
      const page = await designLibraryApi.catalogCells(resolvedScope, {
        library: libraryName,
        offset,
        limit: CELLS_PAGE_SIZE,
      }, signal)
      if (signal.aborted) return []
      let merged: CellEntry[] = []
      setCellsByLib(prev => {
        const existing = append ? (prev[libraryName]?.items ?? []) : []
        const seen = new Set(existing.map(c => c.cell))
        merged = [...existing]
        for (const item of page.cells) {
          if (!seen.has(item.cell)) {
            seen.add(item.cell)
            merged.push(item)
          }
        }
        return {
          ...prev,
          [libraryName]: {
            items: merged,
            total: page.total,
            hasMore: page.hasMore,
            loading: false,
            loadingMore: false,
          },
        }
      })
      return merged
    } catch (error) {
      if (signal.aborted) return []
      const msg = errorMessage(error, t('errorLoadCells'))
      setCellsByLib(prev => {
        const existing = prev[libraryName]
        return {
          ...prev,
          [libraryName]: {
            items: existing?.items ?? [],
            total: existing?.total ?? 0,
            hasMore: existing?.hasMore ?? false,
            loading: false,
            loadingMore: false,
            error: msg,
          },
        }
      })
      return cellsByLibRef.current[libraryName]?.items ?? []
    }
  }, [requests, resolvedScope, t])

  const loadViews = useCallback(async (libraryName: string, cellName: string): Promise<readonly ViewEntry[]> => {
    const signal = requests.signal()
    const key = clvKey(libraryName, cellName)
    setViewsByCell(prev => ({
      ...prev,
      [key]: {
        items: prev[key]?.items ?? [],
        loading: true,
        error: undefined,
      },
    }))
    try {
      const result = await designLibraryApi.catalogViews(resolvedScope, {
        library: libraryName,
        cell: cellName,
      }, signal)
      if (signal.aborted) return []
      setViewsByCell(prev => ({
        ...prev,
        [key]: {
          items: result.views,
          loading: false,
        },
      }))
      return result.views
    } catch (error) {
      if (signal.aborted) return []
      const msg = errorMessage(error, t('errorLoadViews'))
      setViewsByCell(prev => ({
        ...prev,
        [key]: {
          items: prev[key]?.items ?? [],
          loading: false,
          error: msg,
        },
      }))
      return viewsByCellRef.current[key]?.items ?? []
    }
  }, [requests, resolvedScope, t])

  const executeReveal = useCallback(async (ref: ClvRef) => {
    const signal = requests.signal()
    if (signal.aborted) return
    const currentStatus = statusRef.current
    if (!currentStatus || currentStatus.state !== 'bound') {
      pendingRevealRef.current = ref
      return
    }
    pendingRevealRef.current = null

    const targetLib = currentStatus.libraries.find(lib => lib.name === ref.library)
    const targetLabel = formatClvLabel(ref)
    if (!targetLib) {
      showNotice(t('revealNotFound', { label: targetLabel }))
      return
    }

    setSearchInput('')
    setDebouncedQuery('')
    setScopeLibrary('')

    if (targetLib.invisible && !currentStatus.binding?.showInvisible) {
      try {
        const updated = await designLibraryApi.workspaceUpdatePrefs(resolvedScope, { showInvisible: true }, signal)
        if (signal.aborted) return
        applyWorkspaceStatus(updated, false)
        notifyWorkspaceStatus(resolvedScope.sessionId, updated)
      } catch (error) {
        if (!signal.aborted) console.warn('[novosense-design-library] Could not enable hidden libraries while revealing a reference:', error)
      }
      if (signal.aborted) return
    }

    setExpandedGroups(prev => ({
      ...prev,
      [targetLib.group]: true,
      ...(targetLib.pinned ? { pinned: true } : {}),
    }))

    if (!ref.cell || !targetLib.available) {
      triggerFlash(clvKey(ref.library))
      return
    }

    setExpandedLibs(prev => ({ ...prev, [ref.library]: true }))

    let loadedCells = cellsByLibRef.current[ref.library]?.items ?? []
    if (!loadedCells.some(c => c.cell === ref.cell)) {
      if (loadedCells.length === 0) {
        loadedCells = await loadCells(ref.library, 0, false)
        if (signal.aborted) return
      }
      if (!loadedCells.some(c => c.cell === ref.cell)) {
        try {
          const targeted = await designLibraryApi.catalogCells(resolvedScope, {
            library: ref.library,
            query: ref.cell,
            limit: 50,
          }, signal)
          if (signal.aborted) return
          const exact = targeted.cells.find(c => c.cell === ref.cell)
          if (exact) {
            setCellsByLib(prev => {
              const existing = prev[ref.library]
              const existingItems = existing?.items ?? []
              if (existingItems.some(c => c.cell === exact.cell)) return prev
              return {
                ...prev,
                [ref.library]: {
                  items: [...existingItems, exact],
                  total: Math.max(existing?.total ?? 0, existingItems.length + 1),
                  hasMore: existing?.hasMore ?? false,
                  loading: false,
                  loadingMore: false,
                },
              }
            })
            loadedCells = [...loadedCells, exact]
          }
        } catch {
          if (signal.aborted) return
          // Ignore targeted lookup error.
        }
      }
    }

    if (!loadedCells.some(c => c.cell === ref.cell)) {
      triggerFlash(clvKey(ref.library))
      showNotice(t('revealNotFound', { label: targetLabel }))
      return
    }

    const cellId = clvKey(ref.library, ref.cell)
    if (!ref.view) {
      triggerFlash(cellId)
      return
    }

    setExpandedCells(prev => ({ ...prev, [cellId]: true }))
    let loadedViews = viewsByCellRef.current[cellId]?.items ?? []
    if (!loadedViews.some(v => v.view === ref.view)) {
      loadedViews = await loadViews(ref.library, ref.cell)
      if (signal.aborted) return
    }

    if (!loadedViews.some(v => v.view === ref.view)) {
      triggerFlash(cellId)
      showNotice(t('revealNotFound', { label: targetLabel }))
      return
    }

    triggerFlash(clvKey(ref.library, ref.cell, ref.view))
  }, [applyWorkspaceStatus, loadCells, loadViews, requests, resolvedScope, showNotice, t, triggerFlash])

  const handleNavigationIntent = useCallback((intent: NavigationIntent) => {
    const signal = requests.signal()
    if (signal.aborted || intent.sessionId !== resolvedScope.sessionId) return
    if (intent.kind === 'search') {
      setScopeLibrary('')
      setSearchInput(intent.query)
      setDebouncedQuery(intent.query.trim())
      requestAnimationFrame(() => {
        if (!signal.aborted) searchInputRef.current?.focus()
      })
    } else if (intent.kind === 'reveal') {
      void executeReveal(intent.ref)
    }
  }, [executeReveal, requests, resolvedScope.sessionId])

  useEffect(() => {
    const pending = consumePendingNavigation(resolvedScope.sessionId)
    if (pending) handleNavigationIntent(pending)
    return subscribeNavigation(intent => {
      if (intent.sessionId !== resolvedScope.sessionId) return
      consumePendingNavigation(resolvedScope.sessionId)
      handleNavigationIntent(intent)
    })
  }, [handleNavigationIntent, resolvedScope.sessionId])

  useEffect(() => {
    if (status?.state === 'bound' && pendingRevealRef.current) {
      const pending = pendingRevealRef.current
      pendingRevealRef.current = null
      void executeReveal(pending)
    }
  }, [status, executeReveal])

  const handleRescan = async () => {
    const signal = requests.signal()
    setActionBusy('scan')
    setActionError(null)
    try {
      const next = await designLibraryApi.workspaceScan(resolvedScope, signal)
      if (signal.aborted) return
      applyWorkspaceStatus(next, false)
      notifyWorkspaceStatus(resolvedScope.sessionId, next)
    } catch (error) {
      if (signal.aborted) return
      setActionError(errorMessage(error, t('errorAction')))
    } finally {
      if (!signal.aborted) setActionBusy(null)
    }
  }

  const handleBind = async (cdsLibPath: string) => {
    const signal = requests.signal()
    if (!cdsLibPath) return
    setActionBusy('bind')
    setActionError(null)
    try {
      const next = await designLibraryApi.workspaceBind(resolvedScope, cdsLibPath, signal)
      if (signal.aborted) return
      applyWorkspaceStatus(next, true)
      notifyWorkspaceStatus(resolvedScope.sessionId, next)
      setActiveDrawer('none')
    } catch (error) {
      if (signal.aborted) return
      setActionError(errorMessage(error, t('errorAction')))
    } finally {
      if (!signal.aborted) setActionBusy(null)
    }
  }

  const handleUnbind = async () => {
    const signal = requests.signal()
    setActionBusy('unbind')
    setActionError(null)
    try {
      const next = await designLibraryApi.workspaceUnbind(resolvedScope, signal)
      if (signal.aborted) return
      applyWorkspaceStatus(next, true)
      notifyWorkspaceStatus(resolvedScope.sessionId, next)
      setActiveDrawer('none')
    } catch (error) {
      if (signal.aborted) return
      setActionError(errorMessage(error, t('errorAction')))
    } finally {
      if (!signal.aborted) setActionBusy(null)
    }
  }

  const handleRefresh = async () => {
    const signal = requests.signal()
    setActionBusy('refresh')
    setActionError(null)
    try {
      const next = await designLibraryApi.catalogRefresh(resolvedScope, signal)
      if (signal.aborted) return
      applyWorkspaceStatus(next, true)
      notifyWorkspaceStatus(resolvedScope.sessionId, next)
    } catch (error) {
      if (signal.aborted) return
      setActionError(errorMessage(error, t('errorAction')))
    } finally {
      if (!signal.aborted) setActionBusy(null)
    }
  }

  const handleTogglePin = async (library: LibraryEntry) => {
    const signal = requests.signal()
    if (!status?.binding) return
    const currentPinned = status.binding.pinnedLibraries
    const isPinned = library.pinned || currentPinned.includes(library.name)
    const nextPinned = isPinned
      ? currentPinned.filter(name => name !== library.name)
      : [...currentPinned, library.name]

    const prevStatus = status
    setStatus({
      ...status,
      binding: { ...status.binding, pinnedLibraries: nextPinned },
      libraries: status.libraries.map(lib =>
        lib.name === library.name ? { ...lib, pinned: !isPinned } : lib,
      ),
    })

    try {
      const updated = await designLibraryApi.workspaceUpdatePrefs(resolvedScope, {
        pinnedLibraries: nextPinned,
      }, signal)
      if (signal.aborted) return
      applyWorkspaceStatus(updated, false)
      notifyWorkspaceStatus(resolvedScope.sessionId, updated)
    } catch (error) {
      if (signal.aborted) return
      setStatus(prevStatus)
      setActionError(errorMessage(error, t('errorAction')))
    }
  }

  const handleToggleShowInvisible = async () => {
    const signal = requests.signal()
    if (!status?.binding) return
    const nextValue = !status.binding.showInvisible
    const prevStatus = status
    setStatus({
      ...status,
      binding: { ...status.binding, showInvisible: nextValue },
    })
    try {
      const updated = await designLibraryApi.workspaceUpdatePrefs(resolvedScope, {
        showInvisible: nextValue,
      }, signal)
      if (signal.aborted) return
      applyWorkspaceStatus(updated, false)
      notifyWorkspaceStatus(resolvedScope.sessionId, updated)
    } catch (error) {
      if (signal.aborted) return
      setStatus(prevStatus)
      setActionError(errorMessage(error, t('errorAction')))
    }
  }

  const openEnvDrawer = () => {
    setEnvError(null)
    setEnvRows(buildEnvDraftRows(statusRef.current, () => envRowIdRef.current++))
    setActiveDrawer(prev => (prev === 'env' ? 'none' : 'env'))
  }

  const openEnvDrawerForced = () => {
    setEnvError(null)
    setEnvRows(buildEnvDraftRows(statusRef.current, () => envRowIdRef.current++))
    setActiveDrawer('env')
  }

  const toggleSwitchDrawer = () => {
    setActionError(null)
    const next = activeDrawer === 'switch' ? 'none' : 'switch'
    setActiveDrawer(next)
    if (next === 'switch' && (statusRef.current?.candidates.length ?? 0) === 0) void handleRescan()
  }

  const handleSaveEnv = async (event: FormEvent) => {
    const signal = requests.signal()
    event.preventDefault()
    setActionBusy('env')
    setEnvError(null)
    const overrides: Record<string, string> = {}
    for (const row of envRows) {
      const key = row.key.trim()
      const value = row.value.trim()
      if (key !== '' && value !== '') overrides[key] = value
    }
    try {
      const updated = await designLibraryApi.workspaceUpdatePrefs(resolvedScope, {
        envOverrides: overrides,
      }, signal)
      if (signal.aborted) return
      applyWorkspaceStatus(updated, true)
      notifyWorkspaceStatus(resolvedScope.sessionId, updated)
      setActiveDrawer('none')
      showNotice(t('envSaved'))
    } catch (error) {
      if (signal.aborted) return
      setEnvError(errorMessage(error, t('errorAction')))
    } finally {
      if (!signal.aborted) setActionBusy(null)
    }
  }

  const handleCopyPath = async (id: string, path: string, label: string) => {
    const signal = requests.signal()
    const copied = await copyTextToClipboard(path, t('copyPromptLabel'))
    if (signal.aborted) return
    if (copied) {
      setCopiedId(id)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        if (!signal.aborted) setCopiedId('')
      }, 1200)
      showNotice(t('copiedPath', { label }))
    } else {
      showNotice(t('copyFailed'))
    }
  }

  const handleInsertRef = (ref: ClvRef) => {
    const label = formatClvLabel(ref)
    const ok = insertClvReference(ctx, resolvedScope.sessionId, ref)
    showNotice(ok ? t('insertedRef', { label }) : t('insertRefFailed'))
  }

  const handleToggleLibrary = (library: LibraryEntry) => {
    if (!library.available) return
    const nextOpen = !expandedLibs[library.name]
    setExpandedLibs(prev => ({ ...prev, [library.name]: nextOpen }))
    if (nextOpen && !cellsByLib[library.name]) {
      void loadCells(library.name, 0, false)
    }
  }

  const handleToggleCell = (libraryName: string, cellName: string) => {
    const key = clvKey(libraryName, cellName)
    const nextOpen = !expandedCells[key]
    setExpandedCells(prev => ({ ...prev, [key]: nextOpen }))
    if (nextOpen && !viewsByCell[key]) {
      void loadViews(libraryName, cellName)
    }
  }

  const hasInvisibleLibraries = useMemo(
    () => (status?.libraries ?? []).some(lib => lib.invisible),
    [status],
  )

  const visibleLibraries = useMemo(() => {
    const all = status?.libraries ?? []
    return showInvisible ? all : all.filter(lib => !lib.invisible)
  }, [status, showInvisible])

  const groupedLibraries = useMemo(() => {
    const filtered = scopeLibrary
      ? visibleLibraries.filter(lib => lib.name === scopeLibrary)
      : visibleLibraries
    return {
      pinned: sortLibrariesForGroup(filtered.filter(lib => lib.pinned)),
      design: sortLibrariesForGroup(filtered.filter(lib => lib.group === 'design')),
      reference: sortLibrariesForGroup(filtered.filter(lib => lib.group === 'reference')),
    }
  }, [visibleLibraries, scopeLibrary])

  const warningSignature = useMemo(() => {
    if (!status) return ''
    return `${status.warnings.length}:${status.unresolvedEnvVars.join(',')}:${status.warnings[0]?.message ?? ''}`
  }, [status])

  const showWarningBanner =
    status?.state === 'bound' &&
    status.warnings.length > 0 &&
    dismissedWarningSig !== warningSignature

  const isIndexing = Boolean(
    status?.state === 'bound' && (status.indexStatus.indexing || searchResult?.indexing || searchLoading),
  )

  if (initialLoading && !status) {
    return (
      <section className="ndl-panel" aria-label={t('panelTitle')}>
        <header className="ndl-header">
          <div className="ndl-header__top">
            <h2 className="ndl-header__title">{t('panelTitle')}</h2>
          </div>
        </header>
        <div className="ndl-body ndl-skeleton-list" aria-busy="true" aria-label={t('loadingCatalog')}>
          <div className="ndl-skeleton-row" />
          <div className="ndl-skeleton-row ndl-skeleton-row--short" />
          <div className="ndl-skeleton-row" />
          <div className="ndl-skeleton-row ndl-skeleton-row--short" />
        </div>
      </section>
    )
  }

  if (!status && loadError) {
    return (
      <section className="ndl-panel" aria-label={t('panelTitle')}>
        <header className="ndl-header">
          <div className="ndl-header__top">
            <h2 className="ndl-header__title">{t('panelTitle')}</h2>
          </div>
        </header>
        <div className="ndl-empty-card" role="alert">
          <IconWarning size={20} className="ndl-empty-card__icon ndl-empty-card__icon--error" />
          <p className="ndl-empty-card__text">{loadError}</p>
          <button type="button" className="ndl-btn ndl-btn--primary" onClick={() => void fetchStatus()}>
            {t('retry')}
          </button>
        </div>
      </section>
    )
  }

  if (!status || status.state === 'unbound') {
    const candidates = status?.candidates ?? []
    return (
      <section className="ndl-panel" aria-label={t('panelTitle')}>
        <header className="ndl-header">
          <div className="ndl-header__top">
            <h2 className="ndl-header__title">{t('panelTitle')}</h2>
            <button
              type="button"
              className="ndl-icon-btn"
              title={t('rescan')}
              aria-label={t('rescan')}
              disabled={actionBusy !== null}
              onClick={() => void handleRescan()}
            >
              <IconRefresh size={15} className={actionBusy === 'scan' ? 'ndl-spin' : undefined} />
            </button>
          </div>
        </header>

        <div className="ndl-unbound">
          {actionError && (
            <div className="ndl-inline-error" role="alert">
              <span>{actionError}</span>
              <button type="button" className="ndl-link-btn" onClick={() => void handleRescan()}>
                {t('retry')}
              </button>
            </div>
          )}

          {candidates.length === 0 && (
            <div className="ndl-empty-card">
              <IconFolder size={22} className="ndl-empty-card__icon" />
              <p className="ndl-empty-card__text">{t('unboundEmpty')}</p>
              {status?.scanTruncated && <p className="ndl-muted">{t('scanTruncated')}</p>}
              <button
                type="button"
                className="ndl-btn ndl-btn--secondary"
                disabled={actionBusy !== null}
                onClick={() => void handleRescan()}
              >
                <IconRefresh size={14} className={actionBusy === 'scan' ? 'ndl-spin' : undefined} />
                <span>{actionBusy === 'scan' ? t('rescanning') : t('rescan')}</span>
              </button>
            </div>
          )}

          {candidates.length === 1 && (
            <div className="ndl-bind-card">
              <h3 className="ndl-bind-card__title">{t('unboundTitle')}</h3>
              <p className="ndl-muted">{t('unboundSingleHint')}</p>
              <code className="ndl-bind-card__path" title={candidates[0].path}>
                {candidates[0].relativePath}
              </code>
              {status?.scanTruncated && <p className="ndl-muted">{t('scanTruncated')}</p>}
              <div className="ndl-bind-card__actions">
                <button
                  type="button"
                  className="ndl-btn ndl-btn--primary"
                  disabled={actionBusy !== null}
                  onClick={() => void handleBind(candidates[0].path)}
                >
                  {actionBusy === 'bind' ? t('bindingInProgress') : t('bindThisCdsLib')}
                </button>
                <button
                  type="button"
                  className="ndl-btn ndl-btn--secondary"
                  disabled={actionBusy !== null}
                  onClick={() => void handleRescan()}
                >
                  {actionBusy === 'scan' ? t('rescanning') : t('rescan')}
                </button>
              </div>
            </div>
          )}

          {candidates.length > 1 && (
            <form
              className="ndl-bind-card"
              onSubmit={e => {
                e.preventDefault()
                void handleBind(selectedCandidate || candidates[0].path)
              }}
            >
              <h3 className="ndl-bind-card__title">{t('unboundTitle')}</h3>
              <p className="ndl-muted">{t('unboundMultiHint', { count: candidates.length })}</p>
              <div className="ndl-radio-list" role="radiogroup" aria-label={t('unboundTitle')}>
                {candidates.map(candidate => (
                  <label key={candidate.path} className="ndl-radio-item" title={candidate.path}>
                    <input
                      type="radio"
                      name="ndl-cds-candidate"
                      value={candidate.path}
                      checked={(selectedCandidate || candidates[0].path) === candidate.path}
                      onChange={() => setSelectedCandidate(candidate.path)}
                    />
                    <code className="ndl-radio-item__path">{candidate.relativePath}</code>
                  </label>
                ))}
              </div>
              {status?.scanTruncated && <p className="ndl-muted">{t('scanTruncated')}</p>}
              <div className="ndl-bind-card__actions">
                <button type="submit" className="ndl-btn ndl-btn--primary" disabled={actionBusy !== null}>
                  {actionBusy === 'bind' ? t('bindingInProgress') : t('bindSelectedCdsLib')}
                </button>
                <button
                  type="button"
                  className="ndl-btn ndl-btn--secondary"
                  disabled={actionBusy !== null}
                  onClick={() => void handleRescan()}
                >
                  {actionBusy === 'scan' ? t('rescanning') : t('rescan')}
                </button>
              </div>
            </form>
          )}
        </div>
      </section>
    )
  }

  const renderCopyButton = (copyId: string, path: string, label: string) => {
    const done = copiedId === copyId
    return (
      <button
        type="button"
        className={`ndl-row-action ndl-copy-btn${done ? ' ndl-copy-btn--done' : ''}`}
        title={t('copyPathWithTarget', { path })}
        aria-label={`${t('copyPath')} ${label}`}
        onClick={event => {
          event.stopPropagation()
          void handleCopyPath(copyId, path, label)
        }}
      >
        {done ? <IconCheck size={14} /> : <IconCopy size={14} />}
      </button>
    )
  }

  const renderLibraryBranch = (lib: LibraryEntry, groupKey: string) => {
    const libRowId = clvKey(lib.name)
    const isExpanded = Boolean(expandedLibs[lib.name])
    const cellsState = cellsByLib[lib.name]
    const countLabel = cellsState && !cellsState.loading && !cellsState.error
      ? cellsState.total
      : lib.cellCount

    return (
      <div key={`${groupKey}:${lib.name}`} className="ndl-branch">
        <div
          className={`ndl-row${selectedKey === libRowId ? ' ndl-row--active' : ''}${flashKey === libRowId ? ' ndl-row--flash' : ''}${!lib.available ? ' ndl-row--unavailable' : ''}`}
          style={{ '--ndl-depth': 0 } as CSSProperties}
          data-clv-id={libRowId}
        >
          {lib.available ? (
            <button
              type="button"
              className="ndl-twist"
              aria-expanded={isExpanded}
              aria-label={t('expandOrCollapse', { name: lib.name })}
              onClick={() => handleToggleLibrary(lib)}
            >
              <IconChevron size={13} expanded={isExpanded} />
            </button>
          ) : (
            <span className="ndl-indent" aria-hidden="true" />
          )}

          <button
            type="button"
            className="ndl-pick"
            aria-pressed={selectedKey === libRowId}
            title={lib.available ? lib.path : (lib.unavailableReason ?? t('unavailableDefault'))}
            onClick={() => {
              setSelectedKey(libRowId)
              if (lib.available) handleToggleLibrary(lib)
            }}
          >
            <IconLibrary size={15} className="ndl-pick__glyph" />
            <code className="ndl-pick__name">{lib.name}</code>
            {lib.invisible && <span className="ndl-tag ndl-tag--muted">{t('badgeHidden')}</span>}
            {!lib.available && (
              <span
                className="ndl-tag ndl-tag--warn"
                title={lib.unavailableReason ?? t('unavailableDefault')}
              >
                {t('badgeUnavailable')}
              </span>
            )}
            {lib.available && countLabel !== undefined && (
              <span className="ndl-row__count">{countLabel}</span>
            )}
          </button>

          <div className="ndl-row__actions">
            <button
              type="button"
              className={`ndl-row-action ndl-pin-btn${lib.pinned ? ' ndl-pin-btn--active' : ''}`}
              title={lib.pinned ? t('unpinLibrary') : t('pinLibrary')}
              aria-label={lib.pinned ? t('unpinLibrary') : t('pinLibrary')}
              aria-pressed={lib.pinned}
              onClick={event => {
                event.stopPropagation()
                void handleTogglePin(lib)
              }}
            >
              <IconPin size={14} filled={lib.pinned} />
            </button>
            {lib.available && renderCopyButton(`lib:${lib.name}`, lib.path, lib.name)}
            {lib.available && (
              <button
                type="button"
                className="ndl-row-action ndl-plus-btn"
                title={`${t('insertRef')} ${libRowId}`}
                aria-label={`${t('insertRef')} ${libRowId}`}
                onClick={event => {
                  event.stopPropagation()
                  handleInsertRef({ library: lib.name })
                }}
              >
                <IconPlus size={14} />
              </button>
            )}
          </div>
        </div>

        {lib.available && isExpanded && (
          <div className="ndl-children">
            {cellsState?.loading && (
              <div className="ndl-skeleton-list ndl-skeleton-list--nested" aria-busy="true">
                <div className="ndl-skeleton-row" />
                <div className="ndl-skeleton-row ndl-skeleton-row--short" />
              </div>
            )}

            {cellsState?.error && (
              <div className="ndl-nested-error" role="alert">
                <span>{cellsState.error}</span>
                <button
                  type="button"
                  className="ndl-link-btn"
                  onClick={() => void loadCells(lib.name, 0, false)}
                >
                  {t('retry')}
                </button>
              </div>
            )}

            {cellsState && !cellsState.loading && !cellsState.error && cellsState.items.length === 0 && (
              <p className="ndl-nested-empty">{t('emptyCells')}</p>
            )}

            {cellsState?.items.map(cell => {
              const cellRowId = clvKey(lib.name, cell.cell)
              const cellExpanded = Boolean(expandedCells[cellRowId])
              const viewsState = viewsByCell[cellRowId]
              const viewCount = viewsState && !viewsState.loading && !viewsState.error
                ? viewsState.items.length
                : cell.viewCount

              return (
                <div key={cellRowId} className="ndl-branch">
                  <div
                    className={`ndl-row${selectedKey === cellRowId ? ' ndl-row--active' : ''}${flashKey === cellRowId ? ' ndl-row--flash' : ''}`}
                    style={{ '--ndl-depth': 1 } as CSSProperties}
                    data-clv-id={cellRowId}
                  >
                    <button
                      type="button"
                      className="ndl-twist"
                      aria-expanded={cellExpanded}
                      aria-label={t('expandOrCollapse', { name: cellRowId })}
                      onClick={() => handleToggleCell(lib.name, cell.cell)}
                    >
                      <IconChevron size={13} expanded={cellExpanded} />
                    </button>

                    <button
                      type="button"
                      className="ndl-pick"
                      aria-pressed={selectedKey === cellRowId}
                      title={cell.path}
                      onClick={() => {
                        setSelectedKey(cellRowId)
                        handleToggleCell(lib.name, cell.cell)
                      }}
                    >
                      <IconCell size={15} className="ndl-pick__glyph" />
                      <code className="ndl-pick__name">{cell.cell}</code>
                      {viewCount !== undefined && <span className="ndl-row__count">{viewCount}</span>}
                    </button>

                    <div className="ndl-row__actions">
                      {renderCopyButton(`cell:${cellRowId}`, cell.path, cellRowId)}
                      <button
                        type="button"
                        className="ndl-row-action ndl-plus-btn"
                        title={`${t('insertRef')} ${cellRowId}`}
                        aria-label={`${t('insertRef')} ${cellRowId}`}
                        onClick={event => {
                          event.stopPropagation()
                          handleInsertRef({ library: lib.name, cell: cell.cell })
                        }}
                      >
                        <IconPlus size={14} />
                      </button>
                    </div>
                  </div>

                  {cellExpanded && (
                    <div className="ndl-children">
                      {viewsState?.loading && (
                        <div className="ndl-skeleton-list ndl-skeleton-list--deep" aria-busy="true">
                          <div className="ndl-skeleton-row ndl-skeleton-row--short" />
                        </div>
                      )}

                      {viewsState?.error && (
                        <div className="ndl-nested-error ndl-nested-error--deep" role="alert">
                          <span>{viewsState.error}</span>
                          <button
                            type="button"
                            className="ndl-link-btn"
                            onClick={() => void loadViews(lib.name, cell.cell)}
                          >
                            {t('retry')}
                          </button>
                        </div>
                      )}

                      {viewsState && !viewsState.loading && !viewsState.error && viewsState.items.length === 0 && (
                        <p className="ndl-nested-empty ndl-nested-empty--deep">{t('emptyViews')}</p>
                      )}

                      {viewsState?.items.map(view => {
                        const viewRowId = clvKey(lib.name, cell.cell, view.view)
                        return (
                          <div
                            key={viewRowId}
                            className={`ndl-row${selectedKey === viewRowId ? ' ndl-row--active' : ''}${flashKey === viewRowId ? ' ndl-row--flash' : ''}`}
                            style={{ '--ndl-depth': 2 } as CSSProperties}
                            data-clv-id={viewRowId}
                          >
                            <span className="ndl-indent" aria-hidden="true" />
                            <button
                              type="button"
                              className="ndl-pick"
                              aria-pressed={selectedKey === viewRowId}
                              title={view.path}
                              onClick={() => setSelectedKey(viewRowId)}
                            >
                              <IconView size={15} className="ndl-pick__glyph" />
                              <code className="ndl-pick__name">{view.view}</code>
                            </button>
                            <div className="ndl-row__actions">
                              {renderCopyButton(`view:${viewRowId}`, view.path, viewRowId)}
                              <button
                                type="button"
                                className="ndl-row-action ndl-plus-btn"
                                title={`${t('insertRef')} ${viewRowId}`}
                                aria-label={`${t('insertRef')} ${viewRowId}`}
                                onClick={event => {
                                  event.stopPropagation()
                                  handleInsertRef({
                                    library: lib.name,
                                    cell: cell.cell,
                                    view: view.view,
                                  })
                                }}
                              >
                                <IconPlus size={14} />
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}

            {cellsState?.hasMore && (
              <div className="ndl-load-more">
                <button
                  type="button"
                  className="ndl-link-btn"
                  disabled={cellsState.loadingMore}
                  onClick={() => void loadCells(lib.name, cellsState.items.length, true)}
                >
                  {cellsState.loadingMore ? t('loadingMore') : t('loadMore')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  const renderGroup = (
    groupKey: 'pinned' | 'design' | 'reference',
    label: string,
    items: readonly LibraryEntry[],
  ) => {
    if (items.length === 0) return null
    if (scopeLibrary) {
      return <div key={groupKey}>{items.map(lib => renderLibraryBranch(lib, groupKey))}</div>
    }
    const isOpen = Boolean(expandedGroups[groupKey])
    return (
      <div key={groupKey} className="ndl-group">
        <button
          type="button"
          className="ndl-group__header"
          aria-expanded={isOpen}
          onClick={() => setExpandedGroups(prev => ({ ...prev, [groupKey]: !prev[groupKey] }))}
        >
          <IconChevron size={12} expanded={isOpen} />
          <span className="ndl-group__title">{label}</span>
          <span className="ndl-group__count">{items.length}</span>
        </button>
        {isOpen && items.map(lib => renderLibraryBranch(lib, groupKey))}
      </div>
    )
  }

  const renderSearchHit = (hit: SearchHit) => {
    const ref: ClvRef = {
      library: hit.library,
      ...(hit.cell !== undefined ? { cell: hit.cell } : {}),
      ...(hit.view !== undefined ? { view: hit.view } : {}),
    }
    const label = formatClvLabel(ref)
    const HitIcon = hit.kind === 'library' ? IconLibrary : hit.kind === 'cell' ? IconCell : IconView
    return (
      <div
        key={`${hit.kind}:${label}`}
        className={`ndl-row ndl-row--search${selectedKey === label ? ' ndl-row--active' : ''}`}
        data-clv-id={label}
      >
        <button
          type="button"
          className="ndl-pick"
          aria-pressed={selectedKey === label}
          title={hit.path}
          onClick={() => setSelectedKey(label)}
          onDoubleClick={() => void executeReveal(ref)}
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
        <div className="ndl-row__actions">
          {renderCopyButton(`search:${label}`, hit.path, label)}
          <button
            type="button"
            className="ndl-row-action ndl-plus-btn"
            title={`${t('insertRef')} ${label}`}
            aria-label={`${t('insertRef')} ${label}`}
            onClick={event => {
              event.stopPropagation()
              handleInsertRef(ref)
            }}
          >
            <IconPlus size={14} />
          </button>
        </div>
      </div>
    )
  }

  const unresolvedCount = status.unresolvedEnvVars.length
  const totalLibs = visibleLibraries.length

  return (
    <section className="ndl-panel" aria-label={t('panelTitle')}>
      <header className="ndl-header">
        <div className="ndl-header__top">
          <h2 className="ndl-header__title">{t('panelTitle')}</h2>
          <div className="ndl-header__actions">
            <button
              type="button"
              className="ndl-icon-btn"
              title={t('refresh')}
              aria-label={t('refresh')}
              disabled={actionBusy !== null}
              onClick={() => void handleRefresh()}
            >
              <IconRefresh size={15} className={actionBusy === 'refresh' ? 'ndl-spin' : undefined} />
            </button>
            <button
              type="button"
              className={`ndl-icon-btn${activeDrawer === 'env' ? ' ndl-icon-btn--active' : ''}${unresolvedCount > 0 ? ' ndl-icon-btn--warn' : ''}`}
              title={t('envSettings')}
              aria-label={t('envSettings')}
              aria-expanded={activeDrawer === 'env'}
              onClick={openEnvDrawer}
            >
              <IconSettings size={15} />
              {unresolvedCount > 0 && (
                <span className="ndl-icon-btn__badge" aria-hidden="true">
                  {unresolvedCount}
                </span>
              )}
            </button>
            <button
              type="button"
              className={`ndl-icon-btn${activeDrawer === 'switch' ? ' ndl-icon-btn--active' : ''}`}
              title={t('switchOrUnbind')}
              aria-label={t('switchOrUnbind')}
              aria-expanded={activeDrawer === 'switch'}
              onClick={toggleSwitchDrawer}
            >
              <IconSwitch size={15} />
            </button>
          </div>
        </div>
        {status.binding && (
          <code className="ndl-header__path" title={status.binding.cdsLibPath}>
            {status.binding.cdsLibPath}
          </code>
        )}
      </header>

      {actionError && (
        <div className="ndl-inline-error ndl-inline-error--bar" role="alert">
          <span>{actionError}</span>
          <button type="button" className="ndl-icon-btn" aria-label={t('close')} onClick={() => setActionError(null)}>
            <IconClose size={13} />
          </button>
        </div>
      )}

      {showWarningBanner && (
        <div className="ndl-warning-banner" role="status">
          <div className="ndl-warning-banner__row">
            <IconWarning size={14} className="ndl-warning-banner__icon" />
            <div className="ndl-warning-banner__body">
              <span className="ndl-warning-banner__text">
                {unresolvedCount > 0
                  ? t('warningsMissingEnv', {
                    count: unresolvedCount,
                    vars: status.unresolvedEnvVars.slice(0, 3).join(', '),
                  })
                  : t('warningsTitle', { count: status.warnings.length })}
              </span>
              <div className="ndl-warning-banner__actions">
                {unresolvedCount > 0 && (
                  <button type="button" className="ndl-link-btn" onClick={openEnvDrawerForced}>
                    {t('goConfigureEnv')}
                  </button>
                )}
                <button
                  type="button"
                  className="ndl-link-btn ndl-link-btn--muted"
                  aria-expanded={warningsExpanded}
                  onClick={() => setWarningsExpanded(prev => !prev)}
                >
                  {t('toggleDetails')}
                </button>
              </div>
            </div>
            <button
              type="button"
              className="ndl-icon-btn ndl-icon-btn--sm"
              title={t('dismissBanner')}
              aria-label={t('dismissBanner')}
              onClick={() => setDismissedWarningSig(warningSignature)}
            >
              <IconClose size={13} />
            </button>
          </div>
          {warningsExpanded && (
            <ul className="ndl-warning-banner__list">
              {status.warnings.map((warning, index) => (
                <li key={`${warning.code}:${index}`} className="ndl-warning-banner__item">
                  <span>{warning.message}</span>
                  {warning.file && (
                    <code className="ndl-warning-banner__loc">
                      {warning.file}{warning.line ? `:${warning.line}` : ''}
                    </code>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {activeDrawer === 'env' && (
        <form className="ndl-drawer" onSubmit={event => void handleSaveEnv(event)}>
          <div className="ndl-drawer__head">
            <div>
              <h3 className="ndl-drawer__title">{t('envDrawerTitle')}</h3>
              <p className="ndl-muted">{t('envDrawerDesc')}</p>
            </div>
            <button
              type="button"
              className="ndl-icon-btn ndl-icon-btn--sm"
              aria-label={t('close')}
              onClick={() => setActiveDrawer('none')}
            >
              <IconClose size={14} />
            </button>
          </div>

          {envError && <div className="ndl-inline-error" role="alert">{envError}</div>}

          <div className="ndl-env-list">
            {envRows.length === 0 && <p className="ndl-muted">{t('envEmpty')}</p>}
            {envRows.map(row => (
              <div key={row.id} className="ndl-env-row">
                <div className="ndl-env-row__key-wrap">
                  <input
                    type="text"
                    className="ndl-input"
                    value={row.key}
                    placeholder={t('envKeyPlaceholder')}
                    aria-label={t('envKeyPlaceholder')}
                    onChange={e => {
                      const nextKey = e.target.value
                      setEnvRows(prev => prev.map(item => (item.id === row.id ? { ...item, key: nextKey } : item)))
                    }}
                  />
                  {row.missing && <span className="ndl-tag ndl-tag--warn">{t('envMissingTag')}</span>}
                </div>
                <div className="ndl-env-row__val-wrap">
                  <input
                    type="text"
                    className="ndl-input"
                    value={row.value}
                    placeholder={t('envValuePlaceholder')}
                    aria-label={t('envValuePlaceholder')}
                    onChange={e => {
                      const nextVal = e.target.value
                      setEnvRows(prev => prev.map(item => (item.id === row.id ? { ...item, value: nextVal } : item)))
                    }}
                  />
                  <button
                    type="button"
                    className="ndl-icon-btn ndl-icon-btn--sm"
                    title={t('envRemoveVar')}
                    aria-label={t('envRemoveVar')}
                    onClick={() => setEnvRows(prev => prev.filter(item => item.id !== row.id))}
                  >
                    <IconClose size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="ndl-drawer__foot">
            <button
              type="button"
              className="ndl-link-btn"
              onClick={() =>
                setEnvRows(prev => [
                  ...prev,
                  { id: envRowIdRef.current++, key: '', value: '', missing: false },
                ])
              }
            >
              + {t('envAddVar')}
            </button>
            <div className="ndl-drawer__btns">
              <button type="button" className="ndl-btn ndl-btn--secondary" onClick={() => setActiveDrawer('none')}>
                {t('cancel')}
              </button>
              <button type="submit" className="ndl-btn ndl-btn--primary" disabled={actionBusy === 'env'}>
                {actionBusy === 'env' ? t('saving') : t('save')}
              </button>
            </div>
          </div>
        </form>
      )}

      {activeDrawer === 'switch' && (
        <div className="ndl-drawer">
          <div className="ndl-drawer__head">
            <div>
              <h3 className="ndl-drawer__title">{t('switchOrUnbind')}</h3>
              <p className="ndl-muted">{t('switchHint')}</p>
            </div>
            <button
              type="button"
              className="ndl-icon-btn ndl-icon-btn--sm"
              aria-label={t('close')}
              onClick={() => setActiveDrawer('none')}
            >
              <IconClose size={14} />
            </button>
          </div>

          {status.candidates.length > 0 && (
            <div className="ndl-radio-list" role="radiogroup" aria-label={t('switchCdsLib')}>
              {status.candidates.map(candidate => (
                <label key={candidate.path} className="ndl-radio-item" title={candidate.path}>
                  <input
                    type="radio"
                    name="ndl-switch-cds"
                    value={candidate.path}
                    checked={selectedCandidate === candidate.path}
                    onChange={() => setSelectedCandidate(candidate.path)}
                  />
                  <code className="ndl-radio-item__path">{candidate.relativePath}</code>
                </label>
              ))}
            </div>
          )}

          <div className="ndl-drawer__foot">
            <button
              type="button"
              className="ndl-btn ndl-btn--danger"
              disabled={actionBusy !== null}
              onClick={() => void handleUnbind()}
            >
              {actionBusy === 'unbind' ? t('unbinding') : t('unbind')}
            </button>
            <div className="ndl-drawer__btns">
              <button
                type="button"
                className="ndl-btn ndl-btn--secondary"
                disabled={actionBusy !== null}
                onClick={() => void handleRescan()}
              >
                {actionBusy === 'scan' ? t('rescanning') : t('rescan')}
              </button>
              {status.candidates.length > 0 && (
                <button
                  type="button"
                  className="ndl-btn ndl-btn--primary"
                  disabled={
                    actionBusy !== null ||
                    !selectedCandidate ||
                    selectedCandidate === status.binding?.cdsLibPath
                  }
                  onClick={() => void handleBind(selectedCandidate)}
                >
                  {actionBusy === 'bind' ? t('bindingInProgress') : t('switchCdsLib')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="ndl-filter">
        <label className="ndl-search-box">
          <IconSearch size={14} className="ndl-search-box__icon" />
          <input
            ref={searchInputRef}
            type="search"
            className="ndl-search-box__input"
            value={searchInput}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            onChange={e => setSearchInput(e.target.value)}
          />
          {searchInput && (
            <button
              type="button"
              className="ndl-icon-btn ndl-icon-btn--xs"
              aria-label={t('close')}
              onClick={() => {
                setSearchInput('')
                searchInputRef.current?.focus()
              }}
            >
              <IconClose size={12} />
            </button>
          )}
        </label>

        <div className="ndl-filter__row">
          <label className="ndl-scope">
            <span className="ndl-scope__label">{t('searchScope')}</span>
            <select
              className="ndl-scope__select"
              value={scopeLibrary}
              aria-label={t('searchScope')}
              onChange={e => {
                const next = e.target.value
                setScopeLibrary(next)
                if (next) {
                  setExpandedLibs(prev => ({ ...prev, [next]: true }))
                  if (!cellsByLib[next]) {
                    const target = visibleLibraries.find(lib => lib.name === next)
                    if (target?.available) void loadCells(next, 0, false)
                  }
                }
              }}
            >
              <option value="">{t('scopeWholeProject')}</option>
              {visibleLibraries.map(lib => (
                <option key={lib.name} value={lib.name}>
                  {t('scopeSingleLibrary', { library: lib.name })}
                </option>
              ))}
            </select>
          </label>

          {hasInvisibleLibraries && (
            <button
              type="button"
              role="switch"
              aria-checked={showInvisible}
              className={`ndl-toggle-chip${showInvisible ? ' ndl-toggle-chip--on' : ''}`}
              onClick={() => void handleToggleShowInvisible()}
            >
              <IconEye size={13} />
              <span>{t('showHiddenLibraries')}</span>
            </button>
          )}
        </div>
      </div>

      {isIndexing && (
        <div className="ndl-progress" role="progressbar" aria-label={t('indexingCatalog')}>
          <div className="ndl-progress__bar" />
        </div>
      )}

      <div ref={treeRef} className="ndl-tree" aria-label={t('panelTitle')}>
        {debouncedQuery ? (
          <>
            {searchLoading && !searchResult && (
              <div className="ndl-skeleton-list" aria-busy="true">
                <div className="ndl-skeleton-row" />
                <div className="ndl-skeleton-row ndl-skeleton-row--short" />
                <div className="ndl-skeleton-row" />
              </div>
            )}
            {searchError && (
              <div className="ndl-inline-error" role="alert">
                <span>{searchError}</span>
                <button type="button" className="ndl-link-btn" onClick={() => void runSearch(debouncedQuery)}>
                  {t('retry')}
                </button>
              </div>
            )}
            {searchResult && searchResult.items.length === 0 && !searchLoading && (
              <p className="ndl-empty-text">{t('emptySearch')}</p>
            )}
            {searchResult?.items.map(renderSearchHit)}
            {searchResult?.truncated && (
              <p className="ndl-muted ndl-tree-note">{t('searchTruncatedNote')}</p>
            )}
          </>
        ) : (
          <>
            {!scopeLibrary && renderGroup('pinned', t('groupPinned'), groupedLibraries.pinned)}
            {renderGroup('design', t('groupDesign'), groupedLibraries.design)}
            {renderGroup('reference', t('groupReference'), groupedLibraries.reference)}
            {visibleLibraries.length === 0 && <p className="ndl-empty-text">{t('emptySearch')}</p>}
          </>
        )}
      </div>

      <footer className="ndl-footer" role="status" aria-live="polite">
        <span className="ndl-footer__text">
          {footerNotice
            ? footerNotice
            : status.indexStatus.indexing
              ? t('indexingCatalog')
              : status.indexStatus.ready
                ? t('statusSummary', { libs: totalLibs, cells: status.indexStatus.totalCells })
                : t('statusLibsOnly', { libs: totalLibs })}
        </span>
      </footer>
    </section>
  )
}
