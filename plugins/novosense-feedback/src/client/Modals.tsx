import { useEffect, useState, type ReactNode } from 'react'
import { BUG_CATEGORIES, GENERAL_CATEGORIES } from '../shared/constants.ts'
import type { BugCategory, ExportResponse, GeneralCategory, TicketView } from '../shared/types.ts'
import { callApi, errorKey } from './api.ts'
import type { ClientContext } from './client-context.ts'
import { buildDiagnosePrompt, insertTextIntoSession, startIsolatedDiagnosis } from './composer.ts'
import { IconClose } from './icons.tsx'
import { useLocale } from './locales.ts'
import {
  categoryCopyKey,
  quadrantCopyKey,
  statusCopyKey,
  useFeedbackStore,
  type ConfirmDraftState,
  type FeedbackStore,
} from './store.ts'

function formatTime(iso: string, locale: string): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms))
}

function downloadFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function DialogFrame({
  title,
  wide = false,
  onClose,
  footer,
  children,
}: {
  title: string
  wide?: boolean
  onClose: () => void
  footer: ReactNode
  children: ReactNode
}) {
  const { t } = useLocale()
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <div className="nfb-modal-layer">
      <div className="nfb-modal-backdrop" onClick={onClose} />
      <div className={wide ? 'nfb-modal nfb-modal-wide' : 'nfb-modal'} role="dialog" aria-modal="true" aria-label={title}>
        <div className="nfb-modal-head">
          <h2 className="nfb-modal-title">{title}</h2>
          <button type="button" className="nfb-icon-btn" onClick={onClose} aria-label={t('close')}>
            <IconClose size={16} />
          </button>
        </div>
        <div className="nfb-modal-body">{children}</div>
        <div className="nfb-modal-foot">{footer}</div>
      </div>
    </div>
  )
}

function GeneralFeedbackModal({ store }: { store: FeedbackStore }) {
  const { t } = useLocale()
  const [category, setCategory] = useState<GeneralCategory>('suggestion')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    if (!title.trim() || !body.trim()) {
      setError(t('errMissingFields'))
      return
    }
    setBusy(true)
    setError('')
    try {
      const res = await callApi('submit', { type: 'general', category, title: title.trim(), body: body.trim() })
      store.closeModal()
      store.bumpRevision()
      store.showToast(`${t('submittedToast')} (${res.ticket.id})`)
    } catch (err) {
      setError(t(errorKey(err)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogFrame
      title={t('generalFeedback')}
      onClose={() => { if (!busy) store.closeModal() }}
      footer={
        <>
          <button type="button" className="nfb-btn" disabled={busy} onClick={() => store.closeModal()}>{t('cancel')}</button>
          <button type="button" className="nfb-btn nfb-btn-primary" disabled={busy} onClick={() => void submit()}>
            {busy ? t('submitting') : t('submit')}
          </button>
        </>
      }
    >
      <div className="nfb-field">
        <span className="nfb-label">{t('category')}</span>
        <div className="nfb-chips" role="group" aria-label={t('category')}>
          {GENERAL_CATEGORIES.map(item => (
            <button
              key={item}
              type="button"
              className="nfb-chip"
              aria-pressed={category === item}
              disabled={busy}
              onClick={() => setCategory(item)}
            >
              {t(categoryCopyKey(item))}
            </button>
          ))}
        </div>
      </div>
      <label className="nfb-field">
        <span className="nfb-label">{t('title')}</span>
        <input
          type="text"
          className="nfb-input"
          value={title}
          disabled={busy}
          placeholder={t('titlePlaceholder')}
          onChange={e => { setTitle(e.target.value); setError('') }}
        />
      </label>
      <label className="nfb-field">
        <span className="nfb-label">{t('body')}</span>
        <textarea
          className="nfb-textarea"
          rows={4}
          value={body}
          disabled={busy}
          placeholder={t('bodyPlaceholder')}
          onChange={e => { setBody(e.target.value); setError('') }}
        />
      </label>
      {error && <p className="nfb-error" role="alert">{error}</p>}
    </DialogFrame>
  )
}

function MyReportsModal({ store, revision }: { store: FeedbackStore; revision: number }) {
  const { t, locale } = useLocale()
  const [tickets, setTickets] = useState<TicketView[]>([])
  const [expanded, setExpanded] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [reloadTick, setReloadTick] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setBusy(true)
    setError('')
    void callApi('listMine', {}, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return
        setTickets(res.tickets)
        setExpanded(prev => (res.tickets.some(item => item.id === prev) ? prev : ''))
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(t(errorKey(err)))
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [revision, reloadTick])

  return (
    <DialogFrame
      title={t('myReports')}
      wide
      onClose={() => store.closeModal()}
      footer={
        <>
          <button type="button" className="nfb-btn" onClick={() => store.openGeneral()}>{t('newFeedback')}</button>
          <button type="button" className="nfb-btn nfb-btn-primary" onClick={() => store.closeModal()}>{t('close')}</button>
        </>
      }
    >
      {error && (
        <div className="nfb-inline-error" role="alert">
          <span>{error}</span>
          <button type="button" className="nfb-btn nfb-btn-sm" onClick={() => setReloadTick(n => n + 1)}>{t('retry')}</button>
        </div>
      )}
      {busy && !tickets.length ? (
        <div className="nfb-empty">{t('loading')}</div>
      ) : !tickets.length ? (
        <div className="nfb-empty">{t('emptyMine')}</div>
      ) : (
        <div className="nfb-report-list">
          {tickets.map(ticket => {
            const isOpen = expanded === ticket.id
            return (
              <div key={ticket.id} className="nfb-report-card">
                <button
                  type="button"
                  className="nfb-report-head"
                  aria-expanded={isOpen}
                  onClick={() => setExpanded(isOpen ? '' : ticket.id)}
                >
                  <div className="nfb-row-between">
                    <span className="nfb-report-title">{ticket.title}</span>
                    <span className={`nfb-pill nfb-status-${ticket.status}`}>{t(statusCopyKey(ticket.status))}</span>
                  </div>
                  <div className="nfb-meta-row">
                    <span>{formatTime(ticket.createdAt, locale)}</span>
                  </div>
                </button>
                {ticket.adminReply && (
                  <div className="nfb-report-reply">
                    <div className="nfb-reply-box">
                      <div className="nfb-reply-head">{t('adminReplyHeader')} · {formatTime(ticket.updatedAt, locale)}</div>
                      <div>{ticket.adminReply}</div>
                    </div>
                  </div>
                )}
                {isOpen && ticket.body && (
                  <div className="nfb-report-body">
                    <div className="nfb-pre-text">{ticket.body}</div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </DialogFrame>
  )
}

function BugEntryModal({
  ctx,
  sessionId,
  store,
}: {
  ctx: ClientContext
  sessionId?: string
  store: FeedbackStore
}) {
  const { t } = useLocale()
  const ui = useFeedbackStore(store)
  const [category, setCategory] = useState<BugCategory>('tool_error')
  const [description, setDescription] = useState('')
  const [mode, setMode] = useState<'in-place' | 'isolated' | 'direct'>('in-place')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const confirm = async () => {
    setError('')
    const catLabel = t(categoryCopyKey(category))
    if (mode === 'in-place') {
      const prompt = buildDiagnosePrompt(catLabel, description)
      if (!sessionId || !insertTextIntoSession(ctx, sessionId, prompt)) {
        setError(t('errInsert'))
        return
      }
      store.closeModal()
      store.showToast(t('insertedToast'))
      return
    }
    if (mode === 'isolated') {
      if (!startIsolatedDiagnosis(ctx, catLabel, description, category)) {
        setError(t('errIsolated'))
        return
      }
      store.closeModal()
      store.showToast(t('isolatedToast'))
      return
    }
    setBusy(true)
    try {
      const diag = await callApi('getDiagnostics', { sessionId })
      const clean = description.trim()
      const shortTitle = clean ? `[${catLabel}] ${clean.slice(0, 48)}${clean.length > 48 ? '…' : ''}` : `[${catLabel}] `
      store.openConfirmSubmit({
        type: 'bug_direct',
        category,
        quadrant: 'none',
        title: shortTitle,
        body: clean,
        sessionId,
        snapshot: diag.snapshot,
        excerptText: diag.excerptText,
        includeExcerpt: false,
      })
    } catch (err) {
      setError(t(errorKey(err)))
    } finally {
      setBusy(false)
    }
  }

  const primaryLabel = mode === 'in-place'
    ? t('insertPrompt')
    : mode === 'isolated'
      ? t('startIsolated')
      : t('nextStep')

  return (
    <DialogFrame
      title={t('submitBugTitle')}
      wide
      onClose={() => { if (!busy) store.closeModal() }}
      footer={
        <>
          <button type="button" className="nfb-btn" disabled={busy} onClick={() => store.closeModal()}>{t('cancel')}</button>
          <button type="button" className="nfb-btn nfb-btn-primary" disabled={busy} onClick={() => void confirm()}>
            {busy ? t('loading') : primaryLabel}
          </button>
        </>
      }
    >
      {ui.pendingDraft && (
        <div className="nfb-draft-notice">
          <span>{t('pendingDraftBanner')}</span>
          <button
            type="button"
            className="nfb-btn nfb-btn-sm nfb-btn-primary"
            onClick={() => store.setPendingDraft(ui.pendingDraft, true)}
          >
            {t('openPendingDraft')}
          </button>
        </div>
      )}

      <div className="nfb-field">
        <span className="nfb-label">{t('bugCategory')}</span>
        <div className="nfb-chips" role="group" aria-label={t('bugCategory')}>
          {BUG_CATEGORIES.map(item => (
            <button
              key={item}
              type="button"
              className="nfb-chip"
              aria-pressed={category === item}
              disabled={busy}
              onClick={() => setCategory(item)}
            >
              {t(categoryCopyKey(item))}
            </button>
          ))}
        </div>
      </div>

      <label className="nfb-field">
        <span className="nfb-label">{t('bugDesc')}</span>
        <textarea
          className="nfb-textarea"
          rows={3}
          value={description}
          disabled={busy}
          placeholder={t('bugDescPlaceholder')}
          onChange={e => { setDescription(e.target.value); setError('') }}
        />
      </label>

      <div className="nfb-field">
        <span className="nfb-label">{t('modeLabel')}</span>
        <div className="nfb-paths" role="radiogroup" aria-label={t('modeLabel')}>
          <button
            type="button"
            className={mode === 'in-place' ? 'nfb-path is-selected' : 'nfb-path'}
            role="radio"
            aria-checked={mode === 'in-place'}
            disabled={busy}
            onClick={() => setMode('in-place')}
          >
            <span className="nfb-radio" aria-hidden="true" />
            <span className="nfb-path-body">
              <span className="nfb-path-head">
                <span>{t('modeInPlace')}</span>
                <span className="nfb-pill nfb-status-confirmed">{t('modeInPlaceBadge')}</span>
              </span>
              <span className="nfb-path-desc">{t('modeInPlaceDesc')}</span>
            </span>
          </button>

          <button
            type="button"
            className={mode === 'isolated' ? 'nfb-path is-selected' : 'nfb-path'}
            role="radio"
            aria-checked={mode === 'isolated'}
            disabled={busy}
            onClick={() => setMode('isolated')}
          >
            <span className="nfb-radio" aria-hidden="true" />
            <span className="nfb-path-body">
              <span className="nfb-path-head"><span>{t('modeIsolated')}</span></span>
              <span className="nfb-path-desc">{t('modeIsolatedDesc')}</span>
            </span>
          </button>

          <button
            type="button"
            className={mode === 'direct' ? 'nfb-path is-selected' : 'nfb-path'}
            role="radio"
            aria-checked={mode === 'direct'}
            disabled={busy}
            onClick={() => setMode('direct')}
          >
            <span className="nfb-radio" aria-hidden="true" />
            <span className="nfb-path-body">
              <span className="nfb-path-head"><span>{t('modeDirect')}</span></span>
              <span className="nfb-path-desc">{t('modeDirectDesc')}</span>
            </span>
          </button>
        </div>
      </div>

      {error && <p className="nfb-error" role="alert">{error}</p>}
    </DialogFrame>
  )
}

function ConfirmSubmitModal({ draft, store }: { draft: ConfirmDraftState; store: FeedbackStore }) {
  const { t } = useLocale()
  const [title, setTitle] = useState(draft.title)
  const [body, setBody] = useState(draft.body)
  const [includeExcerpt, setIncludeExcerpt] = useState(draft.includeExcerpt)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    if (!title.trim() || !body.trim()) {
      setError(t('errMissingFields'))
      return
    }
    setBusy(true)
    setError('')
    try {
      const trimmedBody = body.trim()
      const bodyUnchanged = trimmedBody === draft.body.trim()
      const res = await callApi('submit', {
        type: draft.type,
        category: draft.category,
        quadrant: draft.quadrant,
        title: title.trim(),
        body: trimmedBody,
        sessionId: draft.sessionId,
        includeSnapshot: true,
        snapshot: draft.snapshot,
        includeExcerpt,
        excerptText: includeExcerpt ? draft.excerptText : undefined,
        aiDiagnosis: bodyUnchanged ? draft.aiDiagnosis : undefined,
        draftId: draft.draftId,
      })
      store.setPendingDraft(null, false)
      store.closeModal()
      store.bumpRevision()
      store.showToast(`${t('submittedToast')} (${res.ticket.id})`)
    } catch (err) {
      setError(t(errorKey(err)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogFrame
      title={t('confirmBugTitle')}
      wide
      onClose={() => { if (!busy) store.closeModal() }}
      footer={
        <>
          <button type="button" className="nfb-btn" disabled={busy} onClick={() => store.closeModal()}>{t('cancel')}</button>
          <button type="button" className="nfb-btn nfb-btn-primary" disabled={busy} onClick={() => void submit()}>
            {busy ? t('submitting') : t('confirmSubmit')}
          </button>
        </>
      }
    >
      <label className="nfb-field">
        <span className="nfb-label">{t('title')}</span>
        <input
          type="text"
          className="nfb-input"
          value={title}
          disabled={busy}
          onChange={e => { setTitle(e.target.value); setError('') }}
        />
      </label>

      <label className="nfb-field">
        <span className="nfb-label">
          <span>{t('reportContent')}</span>
          {draft.quadrant !== 'none' && (
            <span className={`nfb-pill nfb-quad-${draft.quadrant}`}>{t(quadrantCopyKey(draft.quadrant))}</span>
          )}
        </span>
        <textarea
          className="nfb-textarea"
          rows={8}
          value={body}
          disabled={busy}
          onChange={e => { setBody(e.target.value); setError('') }}
        />
      </label>

      {draft.snapshot && (
        <details className="nfb-details">
          <summary>
            <span>{t('runtimeSnapshot')}</span>
            <span className="nfb-pill nfb-pill-neutral">{draft.snapshot.product}</span>
          </summary>
          <div className="nfb-details-body">
            <div className="nfb-kv-grid">
              <div className="nfb-kv">
                <span className="nfb-kv-k">{t('versionLabel')}</span>
                <span className="nfb-kv-v">{draft.snapshot.product} / DSH {draft.snapshot.dshVersion}</span>
              </div>
              <div className="nfb-kv">
                <span className="nfb-kv-k">{t('osLabel')}</span>
                <span className="nfb-kv-v">{draft.snapshot.os}</span>
              </div>
              {draft.snapshot.plugins.length > 0 && (
                <div className="nfb-kv nfb-kv-wide">
                  <span className="nfb-kv-k">{t('pluginsLabel')}</span>
                  <span className="nfb-kv-v">{draft.snapshot.plugins.join(', ')}</span>
                </div>
              )}
            </div>
            {draft.snapshot.logTail && <pre className="nfb-code">{draft.snapshot.logTail}</pre>}
          </div>
        </details>
      )}

      {draft.excerptText && (
        <>
          <div className="nfb-switch-row">
            <span className="nfb-switch-label">{t('includeExcerpt')}</span>
            <button
              type="button"
              className="nfb-switch"
              role="switch"
              aria-checked={includeExcerpt}
              aria-label={t('includeExcerpt')}
              disabled={busy}
              onClick={() => setIncludeExcerpt(v => !v)}
            >
              <span className="nfb-switch-thumb" />
            </button>
          </div>
          {includeExcerpt && <div className="nfb-pre-text nfb-mono">{draft.excerptText}</div>}
        </>
      )}

      {error && <p className="nfb-error" role="alert">{error}</p>}
    </DialogFrame>
  )
}

function ExportPreviewModal({ pack, store }: { pack: ExportResponse; store: FeedbackStore }) {
  const { t } = useLocale()
  return (
    <DialogFrame
      title={`${t('exportModalTitle')} (${pack.count})`}
      wide
      onClose={() => store.closeModal()}
      footer={
        <>
          <button
            type="button"
            className="nfb-btn"
            onClick={() => {
              const clipboard = navigator.clipboard
              if (!clipboard?.writeText) {
                store.showToast(t('copyFailed'))
                return
              }
              void clipboard.writeText(pack.content).then(
                () => store.showToast(t('copied')),
                () => store.showToast(t('copyFailed')),
              )
            }}
          >
            {t('copy')}
          </button>
          <button
            type="button"
            className="nfb-btn nfb-btn-primary"
            onClick={() => {
              downloadFile(pack.filename, pack.content, pack.format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8')
              store.showToast(t('downloaded'))
            }}
          >
            {t('download')} {pack.filename}
          </button>
        </>
      }
    >
      <pre className="nfb-code nfb-code-tall">{pack.content}</pre>
    </DialogFrame>
  )
}

export function FeedbackOverlayHost({ ctx, store }: { ctx: ClientContext; store: FeedbackStore }) {
  const state = useFeedbackStore(store)
  return (
    <>
      {state.modal?.kind === 'general' && <GeneralFeedbackModal store={store} />}
      {state.modal?.kind === 'my-reports' && <MyReportsModal store={store} revision={state.revision} />}
      {state.modal?.kind === 'bug-entry' && (
        <BugEntryModal ctx={ctx} sessionId={state.modal.sessionId} store={store} />
      )}
      {state.modal?.kind === 'confirm-submit' && (
        <ConfirmSubmitModal draft={state.modal.draft} store={store} />
      )}
      {state.modal?.kind === 'export-preview' && (
        <ExportPreviewModal pack={state.modal.pack} store={store} />
      )}
      {state.toast && (
        <div className="nfb-toast-host" aria-live="polite">
          <button
            type="button"
            className={state.toast.tone === 'error' ? 'nfb-toast is-error' : 'nfb-toast'}
            role="status"
            onClick={() => store.dismissToast()}
          >
            <span className="nfb-toast-dot" aria-hidden="true" />
            <span>{state.toast.text}</span>
          </button>
        </div>
      )}
    </>
  )
}
