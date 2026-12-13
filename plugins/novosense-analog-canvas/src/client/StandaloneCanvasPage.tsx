import { useEffect, useRef, useSyncExternalStore } from 'react'
import { STANDALONE_SESSION_ID } from '../shared/types.ts'
import { CanvasPanel } from './CanvasPanel.tsx'
import { useMessages } from './locales.ts'
import type { StandaloneWorkspace } from './standalone-workspace.ts'

const scope = { sessionId: STANDALONE_SESSION_ID }

export function StandaloneCanvasPage({ workspace }: { workspace: StandaloneWorkspace }) {
  const text = useMessages(workspace.client.ctx.locale)
  const { tabs, active, error } = useSyncExternalStore(workspace.subscribe, workspace.snapshot, workspace.snapshot)
  const selected = useRef<HTMLButtonElement>(null)
  useEffect(() => workspace.mount(), [workspace])
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])

  return <section className="ns-canvas-base ns-canvas-workbench" aria-label={text.title}>
    {error ? <div className="ns-canvas-center ns-canvas-error" role="alert">
      {text[error]}<button className="ns-canvas-button" onClick={() => void workspace.load()}>{text.retry}</button>
    </div> : !tabs.length ? <div className="ns-canvas-center" role="status">
      <span className="ns-canvas-spinner" />{text.loading}
    </div> : <>
      <div className="ns-canvas-tabs" role="group" aria-label={text.canvases}>
        {tabs.map((tab, index) => {
          const title = tab.title || `${text.untitled} ${index + 1}`
          return <button className="ns-canvas-button ns-canvas-tab" key={tab.id} ref={active === tab.id ? selected : undefined}
            aria-pressed={active === tab.id} title={title} onClick={() => workspace.select(tab.id)}>{title}</button>
        })}
      </div>
      {tabs.map(tab => <div key={tab.id} className="ns-canvas-sheet" hidden={active !== tab.id}>
        <CanvasPanel client={workspace.client} scope={scope} tab={tab} visible={active === tab.id} />
      </div>)}
    </>}
  </section>
}
