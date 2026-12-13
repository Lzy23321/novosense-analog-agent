import { useCallback, useEffect, useRef, useState } from 'react'
import { STANDALONE_SESSION_ID } from '../shared/types.ts'
import { bootstrapUrl, post, type Target } from './api.ts'
import type { CanvasClient } from './canvas-client.ts'
import type { Scope, Tab } from './client-context.ts'
import { listenForReturn, openStandalone, returnToSidebar } from './handoff.ts'
import { errorKey, useMessages, type Message } from './locales.ts'
import { OpenProjectModal } from './OpenProjectModal.tsx'
import { OverflowMenu, type Action } from './OverflowMenu.tsx'

type Transfer = 'detach' | 'reclaim'
interface PanelProps { client: CanvasClient; scope: Scope; tab: Tab; visible: boolean }

export function CanvasPanel({ client, scope: { sessionId }, tab, visible }: PanelProps) {
  const text = useMessages(client.ctx.locale)
  const main = sessionId === STANDALONE_SESSION_ID
  const reclaim = main ? text.returnToMain : text.reclaim
  const instance = useRef(tab.meta?.editorInstanceId)
  const frame = useRef<HTMLIFrameElement>(null)
  const [target, setTarget] = useState<Target>()
  const [url, setUrl] = useState<string>()
  const [detached, setDetached] = useState(false)
  const [picker, setPicker] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [loading, setLoading] = useState(true)
  const [transferring, setTransferring] = useState(false)
  const [error, setError] = useState<{ key: Message; retry?: Transfer }>()
  const transfer = useRef<AbortController>()

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    setError(undefined)
    const load = async () => {
      try {
        if (signal.aborted) return
        const result = await client.open(sessionId, instance.current, signal)
        if (signal.aborted) return
        const { editorInstanceId } = result
        if (!instance.current) {
          instance.current = editorInstanceId
          client.sidebar.updateTab(tab.id, { meta: { editorInstanceId } }, sessionId)
        }
        setTarget({ sessionId, editorInstanceId })
        setDetached(!result.url && result.surface === 'standalone')
        if (result.url) setUrl(bootstrapUrl(result))
        else if (result.surface !== 'standalone') setError({ key: 'inUse' })
      } catch (issue) {
        if (!signal.aborted) setError({ key: errorKey(issue, 'loadFailed') })
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    }
    queueMicrotask(load)
    return () => controller.abort()
  }, [attempt, client, sessionId, tab.id])

  const handoff = useCallback(async (action: Transfer) => {
    if (!target || transfer.current) return
    const controller = new AbortController()
    transfer.current = controller
    setTransferring(true)
    setError(undefined)
    try {
      if (action === 'detach') await openStandalone(target, controller.signal)
      else setUrl(await returnToSidebar(target, controller.signal))
      setDetached(action === 'detach')
    } catch (issue) {
      if (!controller.signal.aborted) setError({ key: errorKey(issue, 'handoffFailed'), retry: action })
    } finally {
      transfer.current = undefined
      if (!controller.signal.aborted) setTransferring(false)
    }
  }, [target])

  useEffect(() => {
    if (!target) return
    const unwatch = client.watch(target, () => void handoff('reclaim'))
    return () => { unwatch(); transfer.current?.abort() }
  }, [client, target, handoff])

  useEffect(() => {
    const sender = frame.current?.contentWindow
    if (!detached || !url || !sender) return
    return listenForReturn(sender, url, () => void handoff('reclaim'))
  }, [detached, url, handoff])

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
          setError({ key: 'handoffFailed', retry: 'detach' })
        }
      } catch (issue) {
        if (!controller.signal.aborted) setError({ key: errorKey(issue, 'handoffFailed'), retry: 'reclaim' })
      }
    }, 31_000)
    return () => { clearTimeout(timer); controller.abort() }
  }, [detached, sessionId, target, main, handoff])

  const actions: Action[] = [
    { label: main ? text.newCanvas : text.create, run: () => client.create(sessionId) },
    { label: detached ? reclaim : text.detach, disabled: loading || transferring || (!url && !detached),
      run: () => void handoff(detached ? 'reclaim' : 'detach') },
  ]
  const retry = () => error?.retry ? void handoff(error.retry) : setAttempt(previous => previous + 1)

  return <section className="ns-canvas-base ns-canvas-panel" aria-label={text.title}>
    <div className={main ? 'ns-canvas-bar ns-canvas-main-bar' : 'ns-canvas-bar'}>
      <button className="ns-canvas-button ns-canvas-primary" onClick={() => setPicker(true)}>{main ? text.openProject : text.open}</button>
      <div className="ns-canvas-actions">
        {actions.map(action => <button className="ns-canvas-button" key={action.label} onClick={action.run} disabled={action.disabled}>{action.label}</button>)}
      </div>
      {transferring && <progress className="ns-canvas-progress" aria-label={text.transferring} />}
      {!main && <OverflowMenu label={text.more} actions={actions} />}
    </div>
    {error && <div className={url ? 'ns-canvas-error' : 'ns-canvas-center ns-canvas-error'} role="alert">
      {text[error.key]}<button className="ns-canvas-button" onClick={retry}>{text.retry}</button>
    </div>}
    {loading && !url && <div className="ns-canvas-center" role="status"><span className="ns-canvas-spinner" />{text.loading}</div>}
    {url && <iframe ref={frame} className="ns-canvas-frame" title={text.title} src={url} referrerPolicy="no-referrer" hidden={main && detached} />}
    {(!url || main) && detached && <div className="ns-canvas-center">
      <div className="ns-canvas-card" role="status">
        <div className="ns-canvas-card-title">{text.detached}</div>
        <p className="ns-canvas-card-desc">{main ? text.detachedMainHint : text.detachedHint}</p>
        <button className="ns-canvas-button ns-canvas-primary ns-canvas-card-action" disabled={transferring} onClick={() => handoff('reclaim')}>{reclaim}</button>
      </div>
    </div>}
    {picker && visible && <OpenProjectModal client={client} sessionId={sessionId} close={() => setPicker(false)} />}
  </section>
}
