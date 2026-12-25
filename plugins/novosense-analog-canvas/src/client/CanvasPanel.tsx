import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { STANDALONE_SESSION_ID } from '../shared/types.ts'
import { bootstrapUrl, post, type Target } from './api.ts'
import type { CanvasClient } from './canvas-client.ts'
import type { Scope, Tab } from './client-context.ts'
import { listenForReturn, openStandalone, returnToSidebar } from './handoff.ts'
import { errorKey, useMessages, type Message } from './locales.ts'

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

type Transfer = 'detach' | 'reclaim'

export interface PanelControls {
  detached: boolean
  busy: boolean
  canTransfer: boolean
  transfer(): void
}

interface PanelProps {
  client: CanvasClient
  scope: Scope
  tab: Tab
  visible: boolean
  onControlsChange?: (tabId: string, controls: PanelControls) => void
}

const NOTICE_KEY_PREFIX = 'novosense-analog-canvas.path-notice-dismissed.v1:'

function readNoticeDismissed(kind: 'main' | 'sidebar'): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(NOTICE_KEY_PREFIX + kind) === '1'
  } catch (error) {
    console.warn('novosense-analog-canvas', 'storage.read', error)
    return false
  }
}

function writeNoticeDismissed(kind: 'main' | 'sidebar') {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(NOTICE_KEY_PREFIX + kind, '1')
  } catch (error) {
    console.warn('novosense-analog-canvas', 'storage.write', error)
  }
}

function compactPath(fullPath: string): string {
  const parts = fullPath.split('/').filter(Boolean)
  if (parts.length <= 2) return fullPath
  return `…/${parts.slice(-2).join('/')}`
}

export function CanvasPanel({ client, scope, tab, visible, onControlsChange }: PanelProps) {
  const { sessionId } = scope
  const main = sessionId === STANDALONE_SESSION_ID
  const text = useMessages(client.ctx.locale)
  const reclaim = main ? text.returnToMain : text.reclaim
  const sessions = client.sessions
  const existingRecord = tab.meta?.editorInstanceId ? sessions?.get(tab.meta.editorInstanceId) : undefined
  const instance = useRef(tab.meta?.editorInstanceId)
  const hostRef = useRef<HTMLDivElement>(null)
  const transfer = useRef<AbortController>(undefined)

  const [target, setTarget] = useState<Target | undefined>(() => existingRecord ? { sessionId, editorInstanceId: existingRecord.editorInstanceId } : undefined)
  const [url, setUrl] = useState<string | undefined>(() => existingRecord?.url)
  const [defaultLibraryPath, setDefaultLibraryPath] = useState<string | undefined>(() => existingRecord?.defaultLibraryPath)
  const [detached, setDetached] = useState<boolean>(() => existingRecord?.detached ?? false)
  const [loading, setLoading] = useState<boolean>(() => !existingRecord?.url && !existingRecord?.detached)
  const [transferring, setTransferring] = useState(false)
  const [error, setError] = useState<{ key: Message; retry?: Transfer }>()
  const [attempt, setAttempt] = useState(0)
  const [noticeDismissed, setNoticeDismissed] = useState(() => readNoticeDismissed(main ? 'main' : 'sidebar'))

  useSyncExternalStore(
    listener => sessions ? sessions.subscribe(listener) : () => {},
    () => sessions ? sessions.snapshot() : 0,
    () => 0,
  )

  const liveRecord = target && sessions ? sessions.get(target.editorInstanceId) : undefined

  useEffect(() => {
    const id = instance.current
    const existing = id ? sessions?.get(id) : undefined
    if (existing && (existing.url || existing.detached) && attempt === 0) {
      sessions?.register({ editorInstanceId: existing.editorInstanceId, sessionId, tabId: tab.id })
      setTarget({ sessionId, editorInstanceId: existing.editorInstanceId })
      setUrl(existing.url)
      setDefaultLibraryPath(existing.defaultLibraryPath)
      setDetached(existing.detached)
      setLoading(false)
      if (!existing.detached) {
        void post('theme', { sessionId, editorInstanceId: existing.editorInstanceId, theme: client.theme, locale: client.locale })
          .catch(issue => console.warn('novosense-analog-canvas', 'theme.resync', issue))
      }
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    const load = async () => {
      setLoading(true)
      setError(undefined)
      try {
        const result = await client.open(sessionId, instance.current, signal)
        const { editorInstanceId } = result
        if (!instance.current) {
          instance.current = editorInstanceId
          client.sidebar.updateTab(tab.id, { meta: { editorInstanceId } }, sessionId)
        }
        const nextDetached = !result.url && result.surface === 'standalone'
        const nextUrl = result.url ? bootstrapUrl(result) : undefined
        if (nextUrl || nextDetached) {
          sessions?.register({
            editorInstanceId,
            sessionId,
            tabId: tab.id,
            url: nextUrl,
            defaultLibraryPath: result.defaultLibraryPath,
            detached: nextDetached,
            title: result.projectTitle || tab.title || undefined,
            filePath: result.filePath,
            dirty: result.dirty,
            ownerGeneration: result.ownerGeneration,
          })
        }
        setTarget({ sessionId, editorInstanceId })
        setDefaultLibraryPath(result.defaultLibraryPath)
        setDetached(nextDetached)
        if (nextUrl) setUrl(nextUrl)
        else if (result.surface !== 'standalone') setError({ key: 'inUse' })
      } catch (issue) {
        if (!signal.aborted) setError({ key: errorKey(issue, 'loadFailed') })
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    }
    queueMicrotask(load)
    return () => controller.abort()
  }, [attempt, client, sessionId, sessions, tab.id])

  const handoff = useCallback(async (action: Transfer) => {
    if (!target || transfer.current) return
    const controller = new AbortController()
    transfer.current = controller
    setTransferring(true)
    setError(undefined)
    try {
      if (action === 'detach') {
        await openStandalone(target, controller.signal)
        sessions?.setDetached(target.editorInstanceId, true)
      } else {
        const nextUrl = await returnToSidebar(target, controller.signal)
        setUrl(nextUrl)
        sessions?.setDetached(target.editorInstanceId, false, nextUrl)
      }
      setDetached(action === 'detach')
    } catch (issue) {
      if (!controller.signal.aborted) setError({ key: errorKey(issue, 'handoffFailed'), retry: action })
    } finally {
      transfer.current = undefined
      if (!controller.signal.aborted) setTransferring(false)
    }
  }, [sessions, target])

  useEffect(() => {
    onControlsChange?.(tab.id, {
      detached,
      busy: loading || transferring,
      canTransfer: !loading && !transferring && (!!url || detached),
      transfer: () => void handoff(detached ? 'reclaim' : 'detach'),
    })
  }, [detached, handoff, loading, onControlsChange, tab.id, transferring, url])

  useEffect(() => {
    if (visible && target) sessions?.touch(target.editorInstanceId)
  }, [visible, target, sessions])

  useEffect(() => {
    if (!target) return
    const unwatch = client.watch(target, () => void handoff('reclaim'))
    return () => { unwatch(); transfer.current?.abort() }
  }, [client, target, handoff])

  // Keep-alive iframe mount/park via moveBefore() so switching tabs or leaving main panel never reloads the editor.
  useIsomorphicLayoutEffect(() => {
    const hostEl = hostRef.current
    if (!sessions || !target || !url || !hostEl) return
    const frame = sessions.attachFrame(target.editorInstanceId, hostEl, url, text.title, {
      onReturn: () => void handoff('reclaim'),
      onOpenProject: () => client.openProjectPicker(sessionId),
      onNewCanvas: () => client.create(sessionId),
      onExportFile: request => client.openExportPicker({ sessionId, ...request }),
      onImportFile: request => client.openImportPicker({ sessionId, ...request }),
    })
    if (frame) frame.hidden = main && detached
    return () => {
      sessions.parkFrame(target.editorInstanceId, hostEl)
    }
  }, [client, detached, handoff, main, sessionId, sessions, target, text.title, url])

  // Fallback return listener when running without CanvasSessionManager (e.g. isolated unit tests).
  const fallbackFrame = useRef<HTMLIFrameElement>(null)
  useEffect(() => {
    if (sessions) return
    const sender = fallbackFrame.current?.contentWindow
    if (!detached || !url || !sender) return
    return listenForReturn(sender, url, () => void handoff('reclaim'))
  }, [detached, handoff, sessions, url])

  useEffect(() => {
    if (!detached || !target) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const { instances } = await post('status', { sessionId }, controller.signal)
        const current = instances.find(item => item.editorInstanceId === target.editorInstanceId)
        if (current?.surface === 'sidebar' && !current.handoff && !transfer.current) {
          if (main && !current.connected) return void handoff('reclaim')
          setDetached(false)
          sessions?.setDetached(target.editorInstanceId, false)
          setError({ key: 'handoffFailed', retry: 'detach' })
        }
      } catch (issue) {
        if (!controller.signal.aborted) setError({ key: errorKey(issue, 'handoffFailed'), retry: 'reclaim' })
      }
    }, 31_000)
    return () => { clearTimeout(timer); controller.abort() }
  }, [detached, sessionId, sessions, target, main, handoff])

  const retry = () => error?.retry ? void handoff(error.retry) : setAttempt(previous => previous + 1)
  const filePath = liveRecord?.state.filePath ?? null
  const displayDefaultPath = defaultLibraryPath || (main ? '~/AnalogCanvas/.analog-canvas' : (scope.cwd ? `${scope.cwd}/.analog-canvas` : '.analog-canvas'))
  const statusText = filePath
    ? `${text.currentFileLabel}：${compactPath(filePath)}`
    : `${text.defaultSavePathLabel}：${compactPath(displayDefaultPath)}`
  const statusFullPath = filePath || displayDefaultPath
  const showPathBanner = visible && !noticeDismissed && !filePath && !detached && !error

  return <section className="ns-canvas-base ns-canvas-panel" aria-label={text.title}>
    {!main && <div className="ns-canvas-bar">
      <span className="ns-canvas-status-path" title={statusFullPath}>
        {liveRecord?.state.dirty && <span className="ns-canvas-dirty-dot" aria-label={text.unsavedIndicator} title={text.unsavedIndicator} />}
        <span className="ns-canvas-status-text">{statusText}</span>
      </span>
      <div className="ns-canvas-actions">
        <button type="button" className="ns-canvas-button" onClick={() => void handoff(detached ? 'reclaim' : 'detach')}
          disabled={loading || transferring || (!url && !detached)}>{detached ? reclaim : text.detach}</button>
      </div>
      {transferring && <progress className="ns-canvas-progress" aria-label={text.transferring} />}
    </div>}
    {main && transferring && <progress className="ns-canvas-progress ns-canvas-main-progress" aria-label={text.transferring} />}
    {showPathBanner && <div className="ns-canvas-notice" role="note">
      <span className="ns-canvas-notice-text">{main ? text.mainPathNotice : text.sidebarPathNotice}</span>
      <button type="button" className="ns-canvas-button ns-canvas-notice-dismiss" aria-label={text.dismissNotice}
        onClick={() => { setNoticeDismissed(true); writeNoticeDismissed(main ? 'main' : 'sidebar') }}>×</button>
    </div>}
    {error && <div className={url ? 'ns-canvas-error' : 'ns-canvas-center ns-canvas-error'} role="alert">
      {text[error.key]}<button type="button" className="ns-canvas-button" onClick={retry}>{text.retry}</button>
    </div>}
    {loading && !url && <div className="ns-canvas-center" role="status"><span className="ns-canvas-spinner" />{text.loading}</div>}
    {sessions
      ? <div ref={hostRef} className="ns-canvas-frame-host" hidden={!url || (main && detached)} />
      : url && <iframe ref={fallbackFrame} className="ns-canvas-frame" title={text.title} src={url} referrerPolicy="origin" hidden={main && detached} />}
    {(!url || main) && detached && <div className="ns-canvas-center">
      <div className="ns-canvas-card" role="status">
        <div className="ns-canvas-card-title">{text.detached}</div>
        <p className="ns-canvas-card-desc">{main ? text.detachedMainHint : text.detachedHint}</p>
        <button type="button" className="ns-canvas-button ns-canvas-primary ns-canvas-card-action" disabled={transferring} onClick={() => handoff('reclaim')}>{reclaim}</button>
      </div>
    </div>}
  </section>
}
