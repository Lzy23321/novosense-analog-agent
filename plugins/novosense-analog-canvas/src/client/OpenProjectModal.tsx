import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { STANDALONE_SESSION_ID } from '../shared/types.ts'
import type { CanvasClient } from './canvas-client.ts'
import { useMessages } from './locales.ts'
import { ProjectPicker, type PickerState } from './project-picker.ts'

interface ModalProps { client: CanvasClient; sessionId: string; close(): void }

function EntryIcon({ folder }: { folder: boolean }) {
  return <svg className="ns-canvas-icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"
    fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round" strokeLinecap="round">
    {folder ? <path d="M3 6Q3 4 5 4h5l2 3h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2zM3 10h18" />
      : <path d="M5 3h9l5 5v13H5zM14 3v5h5M8 14h2m4 0h2m-6-3 4 3-4 3z" />}
  </svg>
}

export function OpenProjectModal({ client, sessionId, close }: ModalProps) {
  const text = useMessages(client.ctx.locale)
  const dialog = useRef<HTMLDialogElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const titleId = useId()
  const [{ roots, listing, pending, error }, setState] = useState<PickerState>({ roots: [], pending: 'list' })
  const [picker] = useState(() => new ProjectPicker(client, sessionId, setState, close))
  const [path, setPath] = useState('')
  const [remember, setRemember] = useState(false)

  useLayoutEffect(() => {
    const element = dialog.current!
    const previous = document.activeElement
    element.showModal()
    input.current?.focus()
    return () => {
      element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  useEffect(() => {
    void picker.load()
    return () => picker.dispose()
  }, [picker])

  useEffect(() => {
    if (!listing) return
    setPath(listing.path)
    setRemember(false)
    list.current?.scrollTo(0, 0)
  }, [listing])

  const selected = roots.find(root => root.path === listing?.path)
  const main = sessionId === STANDALONE_SESSION_ID
  const parent = main && selected ? undefined : listing?.path.slice(0, listing.path.lastIndexOf('/'))
  const busy = !!pending
  const empty = !listing?.entries.length && !busy && !error
  return createPortal(<dialog className="ns-canvas-base ns-canvas-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close() }}
    onClick={event => { if (event.target === event.currentTarget) close() }}>
    <div className="ns-canvas-picker">
      <header className="ns-canvas-row">
        <h2 className="ns-canvas-title" id={titleId}>{text.choose}</h2>
        <button className="ns-canvas-button" onClick={close}>{text.close}</button>
      </header>
      <label className="ns-canvas-field">{text.root}
        <select className="ns-canvas-input" value={selected?.path ?? ''} disabled={busy} title={selected?.path}
          onChange={event => void picker.browse(event.currentTarget.value)}>
          {!selected && <option value="" disabled>{listing?.path || text.root}</option>}
          {(['current', 'registered', 'home', 'custom'] as const).map(kind => {
            const options = roots.filter(root => root.kind === kind)
            const label = main && kind === 'current' ? text.home : text[kind]
            return options.length > 0 && <optgroup key={kind} label={label}>
              {options.map(root => <option key={root.path} value={root.path}>{label} · {root.path}</option>)}
            </optgroup>
          })}
        </select>
      </label>
      <form className="ns-canvas-field" onSubmit={event => { event.preventDefault(); void picker.browse(path, remember) }}>
        <label htmlFor={`${titleId}-path`}>{main ? text.workspacePath : text.directory}</label>
        <div className="ns-canvas-row">
          <input className="ns-canvas-input" id={`${titleId}-path`} ref={input} value={path} title={path} required
            placeholder={text.absolute} spellCheck={false} readOnly={busy} onChange={event => setPath(event.currentTarget.value)} />
          <button className="ns-canvas-button ns-canvas-primary" disabled={busy || !path}>{text.browse}</button>
        </div>
        {!main && <label className="ns-canvas-check"><input type="checkbox" checked={remember} disabled={busy}
          onChange={event => setRemember(event.currentTarget.checked)} />{text.remember}</label>}
      </form>
      {error && <div className="ns-canvas-error" role="alert">{text[error]}
        <button className="ns-canvas-button" onClick={() => picker.retry()}>{text.retry}</button>
      </div>}
      {listing && <div className="ns-canvas-row">
        <span className="ns-canvas-path" title={listing.path}>{listing.path}</span>
        <button className="ns-canvas-button" disabled={busy || !parent} onClick={() => parent && picker.browse(parent)}>{text.up}</button>
      </div>}
      <div className="ns-canvas-list" role="group" ref={list} aria-label={text.folders} aria-busy={busy}>
        {pending && pending !== 'open' ? <div role="status" aria-label={text.listing} className="ns-canvas-skeleton" /> :
          listing?.entries.map(entry => <button className="ns-canvas-button ns-canvas-entry" key={entry.path}
            title={entry.path} aria-label={`${entry.directory ? text.folder : text.project}: ${entry.name}`}
            aria-disabled={busy} onClick={() => entry.directory ? picker.browse(entry.path) : picker.open(entry.path)}>
            <EntryIcon folder={entry.directory} />
            <span className="ns-canvas-filename">{entry.name}</span>
            {entry.directory && <span aria-hidden="true">›</span>}
          </button>)}
        {empty && <p className="ns-canvas-hint">{text.empty}</p>}
        {listing?.truncated && <p className="ns-canvas-hint">{text.truncated}</p>}
      </div>
      {pending === 'open' && <progress className="ns-canvas-progress" aria-label={text.loading} />}
    </div>
  </dialog>, document.body)
}
