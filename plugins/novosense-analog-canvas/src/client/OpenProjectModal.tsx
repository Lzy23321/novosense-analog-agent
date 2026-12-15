import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { STANDALONE_SESSION_ID } from '../shared/types.ts'
import { ApiError } from './api.ts'
import type { CanvasClient } from './canvas-client.ts'
import type { ExportDialogRequest, ImportDialogRequest } from './close-coordinator.ts'
import { errorKey, formatMessage, useMessages, type Message } from './locales.ts'
import { ProjectPicker, type PickerState } from './project-picker.ts'

interface ModalProps {
  client: CanvasClient
  sessionId: string
  close(): void
  exportRequest?: ExportDialogRequest
  onExported?(exportedPath: string): void
  importRequest?: ImportDialogRequest
  onImported?(files: Array<{ name: string; bytesBase64: string }>): void
}

function EntryIcon({ folder }: { folder: boolean }) {
  return <svg className="ns-canvas-icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"
    fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round" strokeLinecap="round">
    {folder ? <path d="M3 6Q3 4 5 4h5l2 3h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2zM3 10h18" />
      : <path d="M5 3h9l5 5v13H5zM14 3v5h5M8 14h2m4 0h2m-6-3 4 3-4 3z" />}
  </svg>
}

function StarIcon({ filled }: { filled: boolean }) {
  return <svg className="ns-canvas-star-icon" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"
    fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
    <path d="M12 2.8l2.85 5.77 6.37.93-4.61 4.49 1.09 6.35L12 17.34l-5.7 3 1.09-6.35-4.61-4.49 6.37-.93z" />
  </svg>
}

function UpIcon() {
  return <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"
    fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 19V5M5 12l7-7 7 7" />
  </svg>
}

export function OpenProjectModal({ client, sessionId, close, exportRequest, onExported, importRequest, onImported }: ModalProps) {
  const text = useMessages(client.ctx.locale)
  const dialog = useRef<HTMLDialogElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const fileNameInput = useRef<HTMLInputElement>(null)
  const titleId = useId()
  const isExport = !!exportRequest
  const isImport = !!importRequest
  const [{ roots, defaultLibrary, listing, pending, error }, setState] = useState<PickerState>({ roots: [], pending: 'list' })
  const [picker] = useState(() => new ProjectPicker(client, sessionId, setState, close, {
    extensions: importRequest?.accept,
    preferWorkspaceRoot: isImport,
  }))
  const [path, setPath] = useState('')
  const [exportName, setExportName] = useState(exportRequest?.suggestedName ?? '')
  const [selectedImportPaths, setSelectedImportPaths] = useState<string[]>([])
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState<Message | undefined>()
  const [needsOverwrite, setNeedsOverwrite] = useState(false)

  useLayoutEffect(() => {
    const element = dialog.current!
    const previous = document.activeElement
    element.showModal()
    ;(isExport ? fileNameInput.current : input.current)?.focus()
    return () => {
      element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [isExport])

  useEffect(() => {
    void picker.load()
    return () => picker.dispose()
  }, [picker])

  useEffect(() => {
    if (!listing) return
    setPath(listing.path)
    setNeedsOverwrite(false)
    setActionError(undefined)
    list.current?.scrollTo(0, 0)
  }, [listing])

  const main = sessionId === STANDALONE_SESSION_ID
  const isDefaultLibrary = !!defaultLibrary && listing?.path === defaultLibrary.path
  const selectedRoot = roots.find(root => root.path === listing?.path)
  const selectValue = isDefaultLibrary ? defaultLibrary.path : (selectedRoot?.path ?? '')
  const parent = main && selectedRoot ? undefined : listing?.path.slice(0, listing.path.lastIndexOf('/'))
  const busy = !!pending || actionBusy
  const empty = !listing?.entries.length && !busy && !error
  const customRoots = roots.filter(root => root.kind === 'custom')
  const showFavoriteAction = !main && !!listing && (listing.canFavorite || listing.favorited)
  const pathEdited = !!listing && path.trim() !== '' && path.trim() !== listing.path
  const trimmedExportName = exportName.trim()
  const exportDestination = listing?.path && trimmedExportName ? `${listing.path.replace(/\/$/u, '')}/${trimmedExportName}` : ''

  const submitExport = async (overwrite: boolean) => {
    if (!exportRequest || !listing?.path || !trimmedExportName || actionBusy) return
    setActionBusy(true)
    setActionError(undefined)
    try {
      const saved = await client.exportFile(sessionId, listing.path, trimmedExportName, exportRequest.bytesBase64, overwrite)
      onExported?.(saved.path)
    } catch (issue) {
      if (issue instanceof ApiError && issue.code === 'FILE_EXISTS') {
        setNeedsOverwrite(true)
        setActionError('exportExists')
      } else {
        setActionError(errorKey(issue, 'exportFailed'))
      }
    } finally {
      setActionBusy(false)
    }
  }

  const toggleImportPath = (targetPath: string) => {
    if (!importRequest) return
    setActionError(undefined)
    setSelectedImportPaths(prev => {
      if (!importRequest.multiple) return prev.includes(targetPath) ? [] : [targetPath]
      return prev.includes(targetPath) ? prev.filter(item => item !== targetPath) : [...prev, targetPath]
    })
  }

  const submitImport = async () => {
    if (!importRequest || !selectedImportPaths.length || actionBusy) return
    setActionBusy(true)
    setActionError(undefined)
    try {
      const { files } = await client.readImport(sessionId, selectedImportPaths)
      onImported?.(files.map(file => ({ name: file.name, bytesBase64: file.bytesBase64 })))
    } catch (issue) {
      setActionError(errorKey(issue, 'importFailed'))
    } finally {
      setActionBusy(false)
    }
  }

  const modalTitle = isExport
    ? text.exportTitle
    : isImport
      ? formatMessage(text.importTitle, { label: importRequest.label })
      : text.choose

  return createPortal(<dialog className="ns-canvas-base ns-canvas-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (!actionBusy) close() }}
    onClick={event => { if (event.target === event.currentTarget && !actionBusy) close() }}>
    <div className="ns-canvas-picker">
      <header className="ns-canvas-row">
        <h2 className="ns-canvas-title" id={titleId}>{modalTitle}</h2>
        <button type="button" className="ns-canvas-button" disabled={actionBusy} onClick={close}>{text.close}</button>
      </header>

      {/* Row 1: Quick locations dropdown + blue favorite chips */}
      <div className="ns-canvas-quick-row">
        <select className="ns-canvas-input ns-canvas-root-select" id={`${titleId}-root`} value={selectValue} disabled={busy}
          aria-label={text.root} onChange={event => event.target.value && picker.browse(event.target.value)}>
          {!selectValue && <option value="">{text.quickSwitch}</option>}
          {defaultLibrary && <optgroup label={text.defaultSavePathLabel}>
            <option value={defaultLibrary.path}>{text.defaultLibraryShort}</option>
          </optgroup>}
          {(['current', 'registered', 'home', 'custom'] as const).map(kind => {
            const options = roots.filter(root => root.kind === kind)
            const label = main && kind === 'current' ? text.home : text[kind]
            return options.length > 0 && <optgroup key={kind} label={label}>
              {options.map(root => <option key={root.path} value={root.path}>
                {kind === 'custom' ? `★ ${root.path.split('/').filter(Boolean).at(-1) || root.path}` : `${label} · ${root.path.split('/').filter(Boolean).at(-1) || root.path}`}
              </option>)}
            </optgroup>
          })}
        </select>

        {!main && customRoots.length > 0 && <div className="ns-canvas-favorites" role="group" aria-label={text.custom}>
          {customRoots.map(root => {
            const isCurrent = listing?.path === root.path
            return <span className="ns-canvas-chip ns-canvas-chip-fav" data-current={isCurrent ? 'true' : undefined} key={root.path}>
              <button type="button" className="ns-canvas-button ns-canvas-chip-go" disabled={busy} title={root.path}
                onClick={() => void picker.browse(root.path)}>
                <StarIcon filled />
                <span className="ns-canvas-chip-label">{root.path.split('/').filter(Boolean).at(-1) || root.path}</span>
              </button>
              <button type="button" className="ns-canvas-button ns-canvas-chip-remove" disabled={busy}
                aria-label={`${text.removeFavorite}: ${root.path}`} title={text.removeFavorite}
                onClick={() => void picker.unfavorite(root.path)}>×</button>
            </span>
          })}
        </div>}
      </div>

      {/* Row 2: Symmetrical full-width address bar [↑] [path input (+ ↵ when edited)] [★] */}
      <form className="ns-canvas-address-form" onSubmit={event => { event.preventDefault(); if (path.trim()) void picker.browse(path.trim()) }}>
        <div className="ns-canvas-address-row">
          <button type="button" className="ns-canvas-button ns-canvas-icon-btn" disabled={busy || !parent}
            aria-label={text.up} title={text.up} onClick={() => parent && picker.browse(parent)}>
            <UpIcon />
          </button>
          <div className="ns-canvas-path-wrap">
            <input className="ns-canvas-input ns-canvas-address-input" id={`${titleId}-path`} ref={input} value={path} title={path} required
              aria-label={main ? text.workspacePath : text.directory}
              placeholder={text.absolute} spellCheck={false} readOnly={busy} onChange={event => setPath(event.target.value)} />
            {pathEdited && <button type="submit" className="ns-canvas-button ns-canvas-path-go" disabled={busy}
              aria-label={text.goToPath} title={text.goToPath}>↵</button>}
          </div>
          {showFavoriteAction && <button type="button"
            className={listing.favorited ? 'ns-canvas-button ns-canvas-icon-btn ns-canvas-fav-active' : 'ns-canvas-button ns-canvas-icon-btn'}
            disabled={busy}
            aria-pressed={listing.favorited}
            aria-label={listing.favorited ? text.removeFavorite : text.favoriteDir}
            title={listing.favorited ? `${text.favoritedDir}（点击取消收藏）` : text.favoriteHint}
            onClick={() => void (listing.favorited ? picker.unfavorite(listing.path) : picker.favorite(listing.path))}>
            <StarIcon filled={!!listing.favorited} />
          </button>}
        </div>
      </form>

      {error && <div className="ns-canvas-error" role="alert">{text[error]}
        <button type="button" className="ns-canvas-button" onClick={() => picker.retry()}>{text.retry}</button>
      </div>}

      <div className="ns-canvas-list" role="group" ref={list} aria-label={text.folders} aria-busy={busy}>
        {pending && pending !== 'open' && pending !== 'favorite' ? <div role="status" aria-label={text.listing} className="ns-canvas-skeleton" /> :
          listing?.entries.map(entry => {
            const isProjectEntry = !isImport && (!entry.directory || !!entry.projectPath)
            const displayName = entry.projectName || entry.name
            const targetPath = entry.projectPath || entry.path
            const isNavFolder = isExport || isImport ? entry.directory : !isProjectEntry
            const isSelected = isImport && !entry.directory && selectedImportPaths.includes(entry.path)
            return <button type="button"
              className={isSelected ? 'ns-canvas-button ns-canvas-entry ns-canvas-entry-selected' : 'ns-canvas-button ns-canvas-entry'}
              key={entry.path}
              title={targetPath}
              aria-pressed={isImport && !entry.directory ? isSelected : undefined}
              aria-label={`${isNavFolder ? text.folder : text.project}: ${displayName}`}
              disabled={busy || (isExport && !isNavFolder)}
              onClick={() => {
                if (isImport) {
                  if (entry.directory) void picker.browse(entry.path)
                  else toggleImportPath(entry.path)
                } else if (isExport) {
                  if (isNavFolder) void picker.browse(entry.path)
                } else if (isProjectEntry) {
                  void picker.open(targetPath)
                } else {
                  void picker.browse(entry.path)
                }
              }}>
              <EntryIcon folder={isNavFolder} />
              <span className="ns-canvas-filename">
                {displayName}
                {entry.projectName && entry.projectName !== entry.name && <small className="ns-canvas-entry-sub">{entry.name}</small>}
              </span>
              {isNavFolder && <span aria-hidden="true">›</span>}
              {isSelected && <span className="ns-canvas-check" aria-hidden="true">✓</span>}
            </button>
          })}
        {empty && <p className="ns-canvas-hint">{isImport ? text.importEmpty : isDefaultLibrary ? text.defaultLibraryEmpty : text.empty}</p>}
        {listing?.truncated && <p className="ns-canvas-hint">{text.truncated}</p>}
      </div>

      {isExport && <form className="ns-canvas-export-bar" onSubmit={event => { event.preventDefault(); void submitExport(needsOverwrite) }}>
        <div className="ns-canvas-export-row">
          <label className="ns-canvas-export-label" htmlFor={`${titleId}-export-name`}>{text.exportFileName}</label>
          <input
            className="ns-canvas-input"
            id={`${titleId}-export-name`}
            ref={fileNameInput}
            value={exportName}
            placeholder={text.exportFilePlaceholder}
            spellCheck={false}
            readOnly={actionBusy}
            onChange={event => {
              setExportName(event.target.value)
              setNeedsOverwrite(false)
              setActionError(undefined)
            }}
          />
        </div>
        {exportDestination && <p className="ns-canvas-export-dest" title={exportDestination}>
          {formatMessage(text.exportDestHint, { path: exportDestination })}
        </p>}
        {actionError && <div className="ns-canvas-error" role="alert">{text[actionError]}</div>}
        <div className="ns-canvas-export-actions">
          <button type="button" className="ns-canvas-button" disabled={actionBusy} onClick={close}>{text.cancel}</button>
          <button type="submit" className="ns-canvas-button ns-canvas-primary" disabled={busy || !listing?.path || !trimmedExportName}>
            {actionBusy ? text.exporting : needsOverwrite ? text.exportOverwrite : text.exportSave}
          </button>
        </div>
      </form>}

      {isImport && <div className="ns-canvas-export-bar">
        <div className="ns-canvas-row">
          <span className="ns-canvas-hint" style={{ flex: 1 }}>
            {selectedImportPaths.length > 0
              ? formatMessage(text.importSelectedCount, { count: selectedImportPaths.length })
              : text.importSelectHint}
          </span>
          <div className="ns-canvas-export-actions">
            <button type="button" className="ns-canvas-button" disabled={actionBusy} onClick={close}>{text.cancel}</button>
            <button type="button" className="ns-canvas-button ns-canvas-primary" disabled={busy || !selectedImportPaths.length}
              onClick={() => void submitImport()}>
              {actionBusy ? text.importing : text.importConfirm}
            </button>
          </div>
        </div>
        {actionError && <div className="ns-canvas-error" role="alert">{text[actionError]}</div>}
      </div>}

      {(pending === 'open' || actionBusy) && <progress className="ns-canvas-progress" aria-label={actionBusy ? (isImport ? text.importing : text.exporting) : text.loading} />}
    </div>
  </dialog>, document.body)
}
