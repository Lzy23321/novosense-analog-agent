import { useEffect, useId, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { STANDALONE_SESSION_ID } from '../shared/types.ts'
import type { CanvasClient } from './canvas-client.ts'
import type { CanvasSessionManager } from './canvas-session-manager.ts'
import type { CloseCoordinator, GuardPrompt } from './close-coordinator.ts'
import { formatMessage, useMessages } from './locales.ts'
import { OpenProjectModal } from './OpenProjectModal.tsx'

interface OverlayProps {
  sessions: CanvasSessionManager
  coordinator: CloseCoordinator
  getClient(sessionId: string): CanvasClient | undefined
  locale: CanvasClient['ctx']['locale']
}

function GuardDialog({ prompt, coordinator, locale }: { prompt: GuardPrompt; coordinator: CloseCoordinator; locale: CanvasClient['ctx']['locale'] }) {
  const text = useMessages(locale)
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  useLayoutEffect(() => {
    const element = dialog.current!
    const previous = document.activeElement
    if (!element.open) element.showModal()
    return () => {
      if (element.open) element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  const onCancel = () => {
    if (prompt.busy) return
    if (prompt.kind === 'leave-main') coordinator.dismissLeavePrompt()
    else if (prompt.kind === 'background-dirty') coordinator.dismissBackgroundDirtyPrompt()
    else if (prompt.kind === 'conflict-move') coordinator.dismissConflictPrompt()
    else coordinator.continueEditingPrompt()
  }

  if (prompt.kind === 'close-tab') {
    const { item, projectName, busy } = prompt
    const displayName = item.projectTitle || text.untitled
    const errorText = item.customError || (item.error ? text[item.error] : undefined)
    const previewPath = item.bound && item.filePath
      ? item.filePath
      : `${item.defaultLibraryPath}/${(projectName.trim() || displayName)}/`
    return createPortal(<dialog className="ns-canvas-base ns-canvas-dialog ns-canvas-guard-dialog" ref={dialog} aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); onCancel() }}
      onClick={event => { if (event.target === event.currentTarget) onCancel() }}>
      <div className="ns-canvas-picker">
        <header className="ns-canvas-row">
          <h2 className="ns-canvas-title" id={titleId}>{text.unsavedCloseTitle}</h2>
        </header>
        <p className="ns-canvas-guard-desc">{formatMessage(text.unsavedCloseDesc, { name: displayName })}</p>
        {!item.bound && <label className="ns-canvas-field">{text.projectNameLabel}
          <input className="ns-canvas-input" value={projectName} disabled={busy}
            placeholder={text.projectNamePlaceholder}
            onChange={event => coordinator.setPromptProjectName(item.editorInstanceId, event.currentTarget.value)} />
        </label>}
        <div className="ns-canvas-subhint" title={previewPath}>{formatMessage(text.saveLocationHint, { path: previewPath })}</div>
        {errorText && <div className="ns-canvas-error" role="alert">{errorText}</div>}
        <div className="ns-canvas-guard-actions">
          <button type="button" className="ns-canvas-button ns-canvas-primary" disabled={busy}
            onClick={() => void coordinator.saveAndClosePrompt()}>{busy ? text.saving : text.saveAndClose}</button>
          <button type="button" className="ns-canvas-button" disabled={busy}
            onClick={() => coordinator.continueEditingPrompt()}>{text.continueEditing}</button>
          <button type="button" className="ns-canvas-button ns-canvas-danger" disabled={busy}
            onClick={() => void coordinator.discardAndClosePrompt()}>{text.discardAndClose}</button>
        </div>
      </div>
    </dialog>, document.body)
  }

  if (prompt.kind === 'conflict-move') {
    const {
      owner, projectTitle, projectName, sourceLabel, sourceKind, inCurrentPage,
      dirty, bound, paired, agentBusy, standaloneActive, defaultLibraryPath,
      canNavigateSource, busy, error, customError, filePath,
    } = prompt
    const displayName = projectTitle || text.untitled
    const source = sourceLabel || (sourceKind === 'main' ? text.standaloneWorkbench : text.otherSession)
    const description = standaloneActive
      ? formatMessage(text.conflictMoveStandaloneDesc, { name: displayName, source })
      : agentBusy
        ? formatMessage(text.conflictMoveBusyDesc, { name: displayName, source })
        : dirty
          ? formatMessage(text.conflictMoveDirtyDesc, { name: displayName, source })
          : formatMessage(text.conflictMoveCleanDesc, { name: displayName, source })
    const errorText = customError || (error ? text[error] : undefined)
    const previewPath = bound && filePath
      ? filePath
      : `${defaultLibraryPath}/${(projectName.trim() || displayName)}/`
    const canMove = !standaloneActive && !agentBusy

    return createPortal(<dialog className="ns-canvas-base ns-canvas-dialog ns-canvas-guard-dialog" ref={dialog} aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); onCancel() }}
      onClick={event => { if (event.target === event.currentTarget) onCancel() }}>
      <div className="ns-canvas-picker">
        <header className="ns-canvas-row">
          <h2 className="ns-canvas-title" id={titleId}>{text.conflictMoveTitle}</h2>
        </header>
        <p className="ns-canvas-guard-desc">{description}</p>
        {canMove && paired && <p className="ns-canvas-guard-note">{text.conflictMovePairedHint}</p>}
        {canMove && !inCurrentPage && <p className="ns-canvas-guard-note">{text.conflictMoveExternalWindowHint}</p>}
        {canMove && dirty && !bound && <label className="ns-canvas-field">{text.projectNameLabel}
          <input className="ns-canvas-input" value={projectName} disabled={busy}
            placeholder={text.projectNamePlaceholder}
            onChange={event => coordinator.setPromptProjectName(owner.editorInstanceId, event.currentTarget.value)} />
        </label>}
        {canMove && dirty && <div className="ns-canvas-subhint" title={previewPath}>{formatMessage(text.saveLocationHint, { path: previewPath })}</div>}
        {errorText && <div className="ns-canvas-error" role="alert">{errorText}</div>}
        <div className="ns-canvas-guard-actions">
          {canMove && <button type="button" className="ns-canvas-button ns-canvas-primary" disabled={busy}
            onClick={() => void coordinator.confirmConflictMove()}>
            {busy ? text.moving : dirty ? text.saveAndMoveHere : text.moveHere}
          </button>}
          {canNavigateSource && <button type="button" className="ns-canvas-button" disabled={busy}
            onClick={() => coordinator.jumpToConflictSource()}>{text.goToSource}</button>}
          <button type="button" className="ns-canvas-button" disabled={busy}
            onClick={() => coordinator.dismissConflictPrompt()}>{canMove ? text.cancel : text.close}</button>
        </div>
      </div>
    </dialog>, document.body)
  }

  if (prompt.kind === 'background-dirty') {
    const { items, projectNames, busy } = prompt
    const description = formatMessage(text.backgroundDirtyDesc, { count: items.length })

    return createPortal(<dialog className="ns-canvas-base ns-canvas-dialog ns-canvas-guard-dialog" ref={dialog} aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); onCancel() }}
      onClick={event => { if (event.target === event.currentTarget) onCancel() }}>
      <div className="ns-canvas-picker">
        <header className="ns-canvas-row">
          <h2 className="ns-canvas-title" id={titleId}>{text.backgroundDirtyTitle}</h2>
        </header>
        <p className="ns-canvas-guard-desc">{description}</p>
        <div className="ns-canvas-guard-items">
          {items.map(item => {
            const displayName = item.projectTitle || text.untitled
            const currentName = projectNames[item.editorInstanceId] ?? item.projectTitle
            const errorText = item.customError || (item.error ? text[item.error] : undefined)
            const sourceText = item.sourceLabel || (item.sessionId === STANDALONE_SESSION_ID ? text.standaloneWorkbench : text.otherSession)
            const previewPath = item.bound && item.filePath
              ? item.filePath
              : `${item.defaultLibraryPath}/${(currentName.trim() || displayName)}/`
            return <div className="ns-canvas-guard-item" key={item.editorInstanceId}>
              <div className="ns-canvas-guard-item-header">
                <div className="ns-canvas-guard-name">{displayName}</div>
                <button type="button" className="ns-canvas-button" disabled={busy}
                  onClick={() => coordinator.inspectBackgroundDirtyItem(item)}>{text.viewCanvas}</button>
              </div>
              <div className="ns-canvas-subhint">{formatMessage(text.sourceLabelPrefix, { source: sourceText })}</div>
              {!item.bound && <label className="ns-canvas-field">{text.projectNameLabel}
                <input className="ns-canvas-input" value={currentName} disabled={busy}
                  placeholder={text.projectNamePlaceholder}
                  onChange={event => coordinator.setPromptProjectName(item.editorInstanceId, event.currentTarget.value)} />
              </label>}
              <div className="ns-canvas-subhint" title={previewPath}>{formatMessage(text.saveLocationHint, { path: previewPath })}</div>
              {errorText && <div className="ns-canvas-error" role="alert">{errorText}</div>}
            </div>
          })}
        </div>
        <div className="ns-canvas-guard-actions">
          <button type="button" className="ns-canvas-button ns-canvas-primary" disabled={busy}
            onClick={() => void coordinator.saveAndCloseBackgroundDirty()}>{busy ? text.saving : text.saveAndCloseAll}</button>
          <button type="button" className="ns-canvas-button" disabled={busy}
            onClick={() => coordinator.dismissBackgroundDirtyPrompt()}>{text.notNow}</button>
        </div>
      </div>
    </dialog>, document.body)
  }

  const { items, projectNames, busy } = prompt
  const single = items.length === 1 ? items[0] : undefined
  const description = single
    ? formatMessage(text.unsavedLeaveSingleDesc, { name: single.projectTitle || text.untitled })
    : formatMessage(text.unsavedLeaveMultiDesc, { count: items.length })

  return createPortal(<dialog className="ns-canvas-base ns-canvas-dialog ns-canvas-guard-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onCancel() }}
    onClick={event => { if (event.target === event.currentTarget) onCancel() }}>
    <div className="ns-canvas-picker">
      <header className="ns-canvas-row">
        <h2 className="ns-canvas-title" id={titleId}>{text.unsavedLeaveTitle}</h2>
      </header>
      <p className="ns-canvas-guard-desc">{description}</p>
      <div className="ns-canvas-guard-items">
        {items.map(item => {
          const displayName = item.projectTitle || text.untitled
          const currentName = projectNames[item.editorInstanceId] ?? item.projectTitle
          const errorText = item.customError || (item.error ? text[item.error] : undefined)
          const previewPath = item.bound && item.filePath
            ? item.filePath
            : `${item.defaultLibraryPath}/${(currentName.trim() || displayName)}/`
          return <div className="ns-canvas-guard-item" key={item.editorInstanceId}>
            {!item.bound ? <label className="ns-canvas-field">{text.projectNameLabel}
              <input className="ns-canvas-input" value={currentName} disabled={busy}
                placeholder={text.projectNamePlaceholder}
                onChange={event => coordinator.setPromptProjectName(item.editorInstanceId, event.currentTarget.value)} />
            </label> : <div className="ns-canvas-guard-name">{displayName}</div>}
            <div className="ns-canvas-subhint" title={previewPath}>{formatMessage(text.saveLocationHint, { path: previewPath })}</div>
            {errorText && <div className="ns-canvas-error" role="alert">{errorText}</div>}
          </div>
        })}
      </div>
      <div className="ns-canvas-guard-actions">
        <button type="button" className="ns-canvas-button ns-canvas-primary" disabled={busy}
          onClick={() => void coordinator.saveFromLeavePrompt()}>{busy ? text.saving : text.saveNow}</button>
        <button type="button" className="ns-canvas-button" disabled={busy}
          onClick={() => coordinator.returnToCanvasFromPrompt()}>{text.returnToCanvas}</button>
        <button type="button" className="ns-canvas-button" disabled={busy}
          onClick={() => coordinator.dismissLeavePrompt()}>{text.later}</button>
      </div>
    </div>
  </dialog>, document.body)
}

export function CanvasOverlay({ sessions, coordinator, getClient, locale }: OverlayProps) {
  const parkRef = useRef<HTMLDivElement>(null)
  const overlay = useSyncExternalStore(coordinator.subscribe, coordinator.snapshot, coordinator.snapshot)
  const text = useMessages(locale)

  useEffect(() => {
    sessions.setParkContainer(parkRef.current)
    return () => sessions.setParkContainer(null)
  }, [sessions])

  const pickerClient = overlay.picker ? getClient(overlay.picker.sessionId) : undefined
  const exportClient = overlay.exportDialog ? getClient(overlay.exportDialog.sessionId) : undefined
  const importClient = overlay.importDialog ? getClient(overlay.importDialog.sessionId) : undefined

  return <>
    <div ref={parkRef} className="ns-canvas-park" aria-hidden="true" />
    {overlay.prompt && <GuardDialog prompt={overlay.prompt} coordinator={coordinator} locale={locale} />}
    {overlay.picker && pickerClient && <OpenProjectModal
      client={pickerClient}
      sessionId={overlay.picker.sessionId}
      close={() => coordinator.closePicker()}
    />}
    {overlay.exportDialog && exportClient && <OpenProjectModal
      client={exportClient}
      sessionId={overlay.exportDialog.sessionId}
      exportRequest={overlay.exportDialog}
      close={() => coordinator.closeExport({ status: 'cancelled' })}
      onExported={exportedPath => {
        coordinator.closeExport({ status: 'saved', path: exportedPath })
        coordinator.pushToast('exportSucceeded', 'info', exportedPath)
      }}
    />}
    {overlay.importDialog && importClient && <OpenProjectModal
      client={importClient}
      sessionId={overlay.importDialog.sessionId}
      importRequest={overlay.importDialog}
      close={() => coordinator.closeImport({ status: 'cancelled' })}
      onImported={files => coordinator.closeImport({ status: 'selected', files })}
    />}
    {overlay.toasts.length > 0 && <div className="ns-canvas-base ns-canvas-toasts" role="status" aria-live="polite">
      {overlay.toasts.map(toast => <div key={toast.id} className={`ns-canvas-toast ns-canvas-toast-${toast.tone}`}>
        <span>{toast.detail ? `${text[toast.message]}：${toast.detail}` : text[toast.message]}</span>
        <button type="button" className="ns-canvas-button ns-canvas-toast-close" aria-label={text.close}
          onClick={() => coordinator.dismissToast(toast.id)}>×</button>
      </div>)}
    </div>}
  </>
}
