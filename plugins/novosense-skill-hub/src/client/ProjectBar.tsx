import { useCallback, useEffect, useRef, useState } from 'react'
import type { BrowseRoot, ProjectBindingRequest, ProjectBrowseResponse, SkillHubContextInfo } from '../shared/types'
import { RequestError, type HubApi } from './api'
import { projectAccess } from './helpers'
import { useAction } from './hooks'
import { useLocale, type Key } from './locales'
import type { Toast } from './toast'
import { Modal, Notice, Progress } from './ui'

function FolderIcon() {
  return <svg className="nsh-picker-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6Q3 4 5 4h5l2 3h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2zM3 10h18"/>
  </svg>
}
function UpIcon() {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 19V5M5 12l7-7 7 7"/>
  </svg>
}
const rootLabelKey: Record<BrowseRoot['kind'], Key> = {
  workspace: 'browseWorkspace',
  projects: 'browseProjects',
  home: 'browseHome',
}

interface BrowserProps {
  api: HubApi
  path: string
  busy: boolean
  onNavigate(nextPath: string): void
}
function ProjectDirBrowser({ api, path, busy, onNavigate }: BrowserProps) {
  const { t } = useLocale()
  const [listing, setListing] = useState<ProjectBrowseResponse>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Key>()
  const seq = useRef(0)
  const controller = useRef<AbortController>()
  const initialPath = useRef(path.trim() || undefined)
  const navigateRef = useRef(onNavigate)
  navigateRef.current = onNavigate

  const browse = useCallback((target?: string, syncInput = false, fallbackOnError = false) => {
    const id = ++seq.current
    controller.current?.abort()
    const next = new AbortController()
    controller.current = next
    setLoading(true)
    setError(undefined)
    void api.browseProject(target, next.signal).then(
      data => {
        if (seq.current !== id) return
        setListing(data)
        setLoading(false)
        if (syncInput) navigateRef.current(data.path)
      },
      err => {
        if (seq.current !== id || next.signal.aborted) return
        if (fallbackOnError && target) {
          browse(undefined, false, false)
          return
        }
        setError(err instanceof RequestError ? err.key : 'loadError')
        setLoading(false)
      },
    )
  }, [api])

  useEffect(() => {
    const initial = initialPath.current
    browse(initial, !initial, Boolean(initial))
    return () => { seq.current++; controller.current?.abort() }
  }, [browse])

  const trimmed = path.trim()
  const edited = Boolean(listing && trimmed && trimmed !== listing.path)

  return <div className="nsh-picker">
    {listing && listing.roots.length > 0 && <div className="nsh-picker-roots" role="group" aria-label={t('browseFolders')}>
      {listing.roots.map(root => (
        <button key={root.path} type="button" className="nsh-chip"
          aria-pressed={listing.path === root.path} disabled={busy || loading}
          title={root.path} onClick={() => browse(root.path, true)}>
          {t(rootLabelKey[root.kind])}
        </button>
      ))}
    </div>}
    <div className="nsh-picker-bar">
      <button type="button" className="nsh-btn nsh-picker-up" disabled={busy || loading || !listing?.parent}
        aria-label={t('browseUp')} title={listing?.parent ? `${t('browseUp')}: ${listing.parent}` : t('browseUp')}
        onClick={() => listing?.parent && browse(listing.parent, true)}>
        <UpIcon/>
      </button>
      <span className="nsh-picker-current" dir="ltr" title={listing?.path}>{listing?.path ?? ''}</span>
      {edited && <button type="button" className="nsh-btn nsh-picker-go" disabled={busy || loading}
        title={t('browseGo')} onClick={() => browse(trimmed, true)}>
        {t('browseGo')}
      </button>}
    </div>
    <Notice error={error} retry={() => browse(trimmed || undefined, false)} disabled={busy || loading}/>
    <div className="nsh-picker-list" role="group" aria-label={t('browseFolders')} aria-busy={loading}>
      {loading && !listing ? <Progress/> : listing?.entries.length ? listing.entries.map(entry => (
        <button key={entry.path} type="button" className="nsh-picker-entry" disabled={busy || loading}
          title={entry.path} onClick={() => browse(entry.path, true)}>
          <FolderIcon/>
          <span className="nsh-picker-name" dir="ltr">{entry.name}</span>
          <span className="nsh-picker-arrow" aria-hidden="true">›</span>
        </button>
      )) : !loading && <p className="nsh-muted nsh-picker-empty">{t('browseEmpty')}</p>}
      {listing?.truncated && <p className="nsh-muted nsh-picker-empty">{t('browseTruncated')}</p>}
    </div>
  </div>
}

interface Props {
  api: HubApi; context: SkillHubContextInfo; writable: boolean; openPicker?: boolean; toast: Toast; refresh(): void
}
export function ProjectBar({ api, context, writable, openPicker, toast, refresh }: Props) {
  const { t } = useLocale()
  const [draft, setDraft] = useState<string | undefined>(openPicker ? '' : undefined)
  const [initializeDir, setInitializeDir] = useState<string>()
  const access = projectAccess(context, writable)
  const action = useAction()
  const { cwd, projectSource, projectSkillsDir, projectOverride, projectDisabled } = context
  const title = t(projectSkillsDir ? 'projectChange' : 'projectSet')
  const close = () => { setDraft(undefined); setInitializeDir(undefined); action.clear() }
  const confirming = access.initialize && !!initializeDir && initializeDir === projectSkillsDir
  const initialize = () => action.run(async () => {
    if (!confirming) return
    await api.initializeProject({ projectSkillsDir: initializeDir })
    setInitializeDir(undefined)
    refresh()
    toast('projectInitialized')
  })
  const apply = (input: ProjectBindingRequest) => action.run(async () => {
    await api.projectBinding(input)
    setDraft(undefined)
    refresh()
    toast('projectSaved')
  })
  const save = () => apply({ action: 'set', path: draft?.trim() ?? '', cwd })
  return <section className="nsh-project nsh-box" aria-label={t('project')}>
    <div className="nsh-tags">
      <span className="nsh-chip-tag">{t(projectSource === 'manual' ? 'projectManual' : projectSource === 'auto' ? 'projectAuto' : 'projectNone')}</span>
      {access.linked && <>
        <strong>{context.projectName}</strong>
        <span className={writable ? 'nsh-good' : 'nsh-muted'}>{t(writable ? 'projectLead' : 'projectMember')}</span>
        {!context.projectInbox && !access.submit && <span>{t(writable ? 'projectWritable' : 'projectReadOnly')}</span>}
      </>}
    </div>
    {projectSkillsDir && <code dir="ltr">{projectSkillsDir}</code>}
    {access.publish && <span>{t('projectLeadRights')}</span>}
    {!writable && access.submit && <span>{t('projectMemberRights')}</span>}
    {access.linked && access.reason && context.projectInbox && <span className="nsh-caution">{t(access.reason)}</span>}
    {access.initialize && projectSkillsDir && <div className="nsh-actions">
      <button type="button" className="nsh-btn nsh-primary" disabled={action.busy}
        onClick={() => { action.clear(); setInitializeDir(projectSkillsDir) }}>{t('projectInitialize')}</button>
    </div>}
    {context.projectEmptyReadOnly && !context.projectInbox && <span className="nsh-caution">{t('projectEmptyReadOnly')}</span>}
    {access.linked && !writable && !access.submit && <span className="nsh-muted">{t('projectExportHint')}</span>}
    {projectOverride ? <span className="nsh-muted">{t('projectOverride')}</span> :
      <div className="nsh-actions">
        <button type="button" className="nsh-btn" disabled={action.busy} onClick={() => { action.clear(); setDraft(projectSkillsDir ?? '') }}>{title}</button>
        <button type="button" className="nsh-link" disabled={action.busy || projectSource === 'auto'} onClick={() => apply({ action: 'reset', cwd })}>{t('projectReset')}</button>
        <button type="button" className="nsh-link" disabled={action.busy || projectDisabled} onClick={() => apply({ action: 'clear', cwd })}>{t('projectClear')}</button>
      </div>}
    {confirming ? <Modal title={t('projectInitialize')} close={close} busy={action.busy}>
      <div className="nsh-form">
        <p>{t('projectInitializeConfirm')}</p>
        <strong>{context.projectName}</strong>
        <code dir="ltr" className="nsh-project-path">{initializeDir}</code>
        <Notice error={action.error === 'denied' ? 'projectInitializeDenied' : action.error} retry={initialize} disabled={action.busy}/>
        {action.busy && <Progress/>}
        <div className="nsh-actions">
          <button type="button" className="nsh-btn" onClick={close} disabled={action.busy}>{t('cancel')}</button>
          <button type="button" className="nsh-btn nsh-primary" onClick={initialize} disabled={action.busy}>{t('projectInitializeAction')}</button>
        </div>
      </div>
    </Modal> : draft === undefined ? <>
      <Notice error={action.error} retry={action.retry} disabled={action.busy}/>{action.busy && <Progress/>}
    </> : <Modal title={title} close={close} busy={action.busy}>
      <form className="nsh-form" onSubmit={event => { event.preventDefault(); void save() }}>
        <label>{t('projectPath')}<input required autoFocus dir="ltr" spellCheck={false} autoCapitalize="none" maxLength={4096}
          value={draft} disabled={action.busy} aria-invalid={!!action.error} onChange={event => { action.clear(); setDraft(event.target.value) }}/></label>
        <ProjectDirBrowser api={api} path={draft} busy={action.busy} onNavigate={next => { action.clear(); setDraft(next) }}/>
        <p className="nsh-muted">{t('projectHint')}</p>
        <Notice error={action.error} retry={save} disabled={action.busy}/>{action.busy && <Progress/>}
        <div className="nsh-actions">
          <button className="nsh-btn" type="button" onClick={close} disabled={action.busy}>{t('cancel')}</button>
          <button className="nsh-btn nsh-primary" type="submit" disabled={action.busy || !draft.trim()}>{t('projectBind')}</button>
        </div>
      </form>
    </Modal>}
  </section>
}
