import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { STANDALONE_SESSION_ID } from '../shared/types.ts'
import { CanvasPanel, type PanelControls } from './CanvasPanel.tsx'
import { useMessages } from './locales.ts'
import type { StandaloneWorkspace } from './standalone-workspace.ts'

const scope = { sessionId: STANDALONE_SESSION_ID }

function compactPath(fullPath: string): string {
  const parts = fullPath.split('/').filter(Boolean)
  if (parts.length <= 2) return fullPath
  return `…/${parts.slice(-2).join('/')}`
}

export function StandaloneCanvasPage({ workspace }: { workspace: StandaloneWorkspace }) {
  const text = useMessages(workspace.client.ctx.locale)
  const { tabs, active, defaultLibraryPath, initialized, empty, error } = useSyncExternalStore(
    workspace.subscribe, workspace.snapshot, workspace.snapshot,
  )
  const sessions = workspace.client.sessions
  const coordinator = workspace.client.coordinator
  useSyncExternalStore(
    listener => sessions ? sessions.subscribe(listener) : () => {},
    () => sessions ? sessions.snapshot() : 0,
    () => 0,
  )

  const selected = useRef<HTMLDivElement>(null)
  const [controlsByTab, setControlsByTab] = useState<Record<string, PanelControls>>({})

  useEffect(() => workspace.mount(), [workspace])
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])

  const handleControls = useCallback((tabId: string, controls: PanelControls) => {
    setControlsByTab(previous => {
      const current = previous[tabId]
      if (current && current.detached === controls.detached && current.busy === controls.busy && current.canTransfer === controls.canTransfer) {
        return previous
      }
      return { ...previous, [tabId]: controls }
    })
  }, [])

  const activeTab = tabs.find(tab => tab.id === active)
  const activeInstanceId = activeTab?.meta?.editorInstanceId
  const activeRecord = activeInstanceId && sessions ? sessions.get(activeInstanceId) : undefined
  const activeControls = active ? controlsByTab[active] : undefined
  const activeFilePath = activeRecord?.state.filePath ?? null
  const pathFull = activeFilePath || activeRecord?.defaultLibraryPath || defaultLibraryPath
  const pathDisplay = activeFilePath
    ? `${text.currentFileLabel}：${compactPath(activeFilePath)}`
    : `${text.defaultSavePathLabel}：${compactPath(pathFull)}`

  const closeTab = (tabId: string, instanceId?: string) => {
    if (coordinator) {
      void coordinator.requestCloseByTab(STANDALONE_SESSION_ID, tabId, 'main', instanceId)
    } else {
      workspace.removeTab(tabId)
    }
  }

  return <section className="ns-canvas-base ns-canvas-workbench" aria-label={text.title}>
    {error ? <div className="ns-canvas-center ns-canvas-error" role="alert">
      {text[error]}<button type="button" className="ns-canvas-button" onClick={() => void workspace.load()}>{text.retry}</button>
    </div> : !initialized && !tabs.length ? <div className="ns-canvas-center" role="status">
      <span className="ns-canvas-spinner" />{text.loading}
    </div> : empty || !tabs.length ? <div className="ns-canvas-center">
      <div className="ns-canvas-card">
        <div className="ns-canvas-card-title">{text.emptyWorkbenchTitle}</div>
        <p className="ns-canvas-card-desc">{text.emptyWorkbenchDesc}</p>
        <div className="ns-canvas-subhint" title={defaultLibraryPath}>{text.defaultSavePathLabel}：{defaultLibraryPath}</div>
        <div className="ns-canvas-row">
          <button type="button" className="ns-canvas-button ns-canvas-primary ns-canvas-card-action"
            onClick={() => workspace.client.create(STANDALONE_SESSION_ID)}>{text.newCanvas}</button>
          <button type="button" className="ns-canvas-button ns-canvas-card-action"
            onClick={() => workspace.client.openProjectPicker(STANDALONE_SESSION_ID)}>{text.openProject}</button>
        </div>
      </div>
    </div> : <>
      <div className="ns-canvas-tabs-bar">
        <div className="ns-canvas-tabs" role="tablist" aria-label={text.canvases} onKeyDown={event => {
          if (!tabs.length) return
          const index = tabs.findIndex(item => item.id === active)
          if (event.key === 'ArrowRight') {
            event.preventDefault()
            workspace.select(tabs[(index + 1 + tabs.length) % tabs.length].id)
          } else if (event.key === 'ArrowLeft') {
            event.preventDefault()
            workspace.select(tabs[(index - 1 + tabs.length) % tabs.length].id)
          } else if (event.key === 'Home') {
            event.preventDefault()
            workspace.select(tabs[0].id)
          } else if (event.key === 'End') {
            event.preventDefault()
            workspace.select(tabs[tabs.length - 1].id)
          }
        }}>
          {tabs.map((tab, index) => {
            const record = tab.meta?.editorInstanceId && sessions ? sessions.get(tab.meta.editorInstanceId) : undefined
            const title = record?.state.projectTitle || tab.title || `${text.untitled} ${index + 1}`
            const dirty = !!(record && !record.detached && (record.state.dirty || record.state.unsafe || record.state.pendingEdits))
            const isActive = active === tab.id
            return <div key={tab.id} ref={isActive ? selected : undefined}
              className="ns-canvas-tab-pill" data-active={isActive ? 'true' : undefined}>
              <button type="button" role="tab" aria-selected={isActive}
                className="ns-canvas-button ns-canvas-tab" title={title}
                onClick={() => workspace.select(tab.id)}>
                <span className="ns-canvas-tab-label">{title}</span>
                {dirty && <span className="ns-canvas-dirty-dot" aria-label={text.unsavedIndicator} title={text.unsavedIndicator} />}
              </button>
              <button type="button" className="ns-canvas-button ns-canvas-tab-close"
                aria-label={`${text.closeCanvas}: ${title}`} title={text.closeCanvas}
                onClick={() => closeTab(tab.id, tab.meta?.editorInstanceId)}>×</button>
            </div>
          })}
          <button type="button" className="ns-canvas-button ns-canvas-tab-add"
            aria-label={text.newCanvas} title={text.newCanvas}
            onClick={() => workspace.client.create(STANDALONE_SESSION_ID)}>＋</button>
        </div>
        <div className="ns-canvas-tabs-meta">
          <span className="ns-canvas-status-path" title={pathFull}><span className="ns-canvas-status-text">{pathDisplay}</span></span>
          {activeControls && <button type="button" className="ns-canvas-button"
            disabled={!activeControls.canTransfer}
            onClick={activeControls.transfer}>
            {activeControls.detached ? text.returnToMain : text.detach}
          </button>}
        </div>
      </div>
      {tabs.map(tab => <div key={tab.id} className="ns-canvas-sheet" hidden={active !== tab.id}>
        <CanvasPanel client={workspace.client} scope={scope} tab={tab} visible={active === tab.id} onControlsChange={handleControls} />
      </div>)}
    </>}
  </section>
}
