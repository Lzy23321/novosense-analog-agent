import { useEffect, useState, type FormEvent } from 'react'
import { BUG_CATEGORIES, GENERAL_CATEGORIES, QUADRANTS, TICKET_STATUSES } from '../shared/constants.ts'
import type { AdminListResponse, RootCauseQuadrant, TicketStatus, TicketView } from '../shared/types.ts'
import { callApi, errorKey } from './api.ts'
import { useLocale } from './locales.ts'
import {
  categoryCopyKey,
  quadrantCopyKey,
  statusCopyKey,
  typeCopyKey,
  useFeedbackStore,
  type FeedbackStore,
} from './store.ts'

const ALL_CATEGORIES = Array.from(new Set([...BUG_CATEGORIES, ...GENERAL_CATEGORIES]))

function formatTime(iso: string, locale: string): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms))
}

export function AdminPanel({ store }: { store: FeedbackStore }) {
  const { t, locale } = useLocale()
  const ui = useFeedbackStore(store)
  const [data, setData] = useState<AdminListResponse | null>(null)
  const [query, setQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState('all')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [quadrantFilter, setQuadrantFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')
  const [selectedId, setSelectedId] = useState('')
  const [mobileDetail, setMobileDetail] = useState(false)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [reloadTick, setReloadTick] = useState(0)

  const [editStatus, setEditStatus] = useState<TicketStatus>('pending')
  const [editQuadrant, setEditQuadrant] = useState<RootCauseQuadrant>('none')
  const [editReply, setEditReply] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [exporting, setExporting] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setBusy(true)
    setError('')
    void callApi(
      'admin/list',
      {
        query,
        type: typeFilter,
        category: categoryFilter,
        quadrant: quadrantFilter,
        status: statusFilter,
      },
      controller.signal,
    )
      .then(res => {
        if (controller.signal.aborted) return
        setData(res)
        setSelectedId(prev => (res.tickets.some(item => item.id === prev) ? prev : res.tickets[0]?.id ?? ''))
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(t(errorKey(err)))
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [query, typeFilter, categoryFilter, quadrantFilter, statusFilter, ui.revision, reloadTick])

  const selected: TicketView | undefined = data?.tickets.find(item => item.id === selectedId)

  useEffect(() => {
    if (!selected) return
    setEditStatus(selected.status)
    setEditQuadrant(selected.quadrant)
    setEditReply(selected.adminReply)
    setSaveError('')
  }, [selected?.id, selected?.updatedAt])

  const handleSave = async (event: FormEvent) => {
    event.preventDefault()
    if (!selected) return
    setSaving(true)
    setSaveError('')
    try {
      const res = await callApi('admin/triage', {
        ticketId: selected.id,
        status: editStatus,
        quadrant: editQuadrant,
        adminReply: editReply,
      })
      store.bumpRevision()
      store.showToast(`${t('saved')} (${t(statusCopyKey(res.ticket.status))})`)
    } catch (err) {
      setSaveError(t(errorKey(err)))
    } finally {
      setSaving(false)
    }
  }

  const handleExport = async (format: 'md' | 'json') => {
    setExporting(true)
    try {
      const pack = await callApi('admin/export', {
        format,
        query,
        type: typeFilter,
        category: categoryFilter,
        quadrant: quadrantFilter,
        status: statusFilter,
      })
      store.openExportPreview(pack)
    } catch (err) {
      store.showToast(t(errorKey(err)), 'error')
    } finally {
      setExporting(false)
    }
  }

  const counts = data?.counts ?? { total: 0, pending: 0, active: 0, resolved: 0 }
  const tickets = data?.tickets ?? []

  return (
    <section className="nfb-admin" aria-label={t('adminTitle')}>
      <header className="nfb-admin-head">
        <h1 className="nfb-admin-title">{t('adminTitle')}</h1>
        <div className="nfb-admin-actions">
          <button type="button" className="nfb-btn nfb-btn-sm" disabled={busy} onClick={() => setReloadTick(n => n + 1)}>
            {t('refresh')}
          </button>
          <button type="button" className="nfb-btn nfb-btn-sm" disabled={exporting} onClick={() => void handleExport('md')}>
            {t('exportMd')}
          </button>
          <button type="button" className="nfb-btn nfb-btn-sm" disabled={exporting} onClick={() => void handleExport('json')}>
            {t('exportJson')}
          </button>
        </div>
      </header>

      <div className="nfb-admin-top">
        <div className="nfb-kpis">
          <div className="nfb-kpi">
            <span className="nfb-kpi-label">{t('kpiTotal')}</span>
            <strong className="nfb-kpi-val">{counts.total}</strong>
          </div>
          <div className="nfb-kpi">
            <span className="nfb-kpi-label">{t('kpiPending')}</span>
            <strong className="nfb-kpi-val nfb-kpi-warn">{counts.pending}</strong>
          </div>
          <div className="nfb-kpi">
            <span className="nfb-kpi-label">{t('kpiActive')}</span>
            <strong className="nfb-kpi-val nfb-kpi-info">{counts.active}</strong>
          </div>
          <div className="nfb-kpi">
            <span className="nfb-kpi-label">{t('kpiResolved')}</span>
            <strong className="nfb-kpi-val nfb-kpi-good">{counts.resolved}</strong>
          </div>
        </div>

        <div className="nfb-filters">
          <input
            type="search"
            className="nfb-filter-input"
            value={query}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            onChange={e => setQuery(e.target.value)}
          />
          <select className="nfb-filter-select" value={typeFilter} aria-label={t('allTypes')} onChange={e => setTypeFilter(e.target.value)}>
            <option value="all">{t('allTypes')}</option>
            <option value="bug_ai">{t('typeBugAi')}</option>
            <option value="bug_direct">{t('typeBugDirect')}</option>
            <option value="general">{t('typeGeneral')}</option>
          </select>
          <select className="nfb-filter-select" value={categoryFilter} aria-label={t('allCategories')} onChange={e => setCategoryFilter(e.target.value)}>
            <option value="all">{t('allCategories')}</option>
            {ALL_CATEGORIES.map(c => (
              <option key={c} value={c}>{t(categoryCopyKey(c))}</option>
            ))}
          </select>
          <select className="nfb-filter-select" value={quadrantFilter} aria-label={t('allQuadrants')} onChange={e => setQuadrantFilter(e.target.value)}>
            <option value="all">{t('allQuadrants')}</option>
            {QUADRANTS.map(q => (
              <option key={q} value={q}>{t(quadrantCopyKey(q))}</option>
            ))}
          </select>
          <select className="nfb-filter-select" value={statusFilter} aria-label={t('allStatuses')} onChange={e => setStatusFilter(e.target.value)}>
            <option value="all">{t('allStatuses')}</option>
            {TICKET_STATUSES.map(s => (
              <option key={s} value={s}>{t(statusCopyKey(s))}</option>
            ))}
          </select>
        </div>

        {error && (
          <div className="nfb-inline-error" role="alert">
            <span>{error}</span>
            <button type="button" className="nfb-btn nfb-btn-sm" onClick={() => setReloadTick(n => n + 1)}>{t('retry')}</button>
          </div>
        )}
      </div>

      <div className="nfb-split" data-mobile-view={mobileDetail ? 'detail' : 'list'}>
        <div className="nfb-ticket-list" role="list">
          {busy && !tickets.length ? (
            <div className="nfb-empty">{t('loading')}</div>
          ) : !tickets.length ? (
            <div className="nfb-empty">{t('emptyAdmin')}</div>
          ) : (
            tickets.map(ticket => (
              <button
                key={ticket.id}
                type="button"
                className={selected?.id === ticket.id ? 'nfb-ticket-row is-selected' : 'nfb-ticket-row'}
                onClick={() => {
                  setSelectedId(ticket.id)
                  setMobileDetail(true)
                }}
              >
                <div className="nfb-row-between">
                  <span className="nfb-code-id">{ticket.id} · {t(typeCopyKey(ticket.type))}</span>
                  <span className={`nfb-pill nfb-status-${ticket.status}`}>{t(statusCopyKey(ticket.status))}</span>
                </div>
                <div className="nfb-ticket-title">{ticket.title}</div>
                <div className="nfb-meta-row">
                  <span>@{ticket.reporter}</span>
                  <span>·</span>
                  <span>{t(categoryCopyKey(ticket.category))}</span>
                  {ticket.quadrant !== 'none' && (
                    <span className={`nfb-pill nfb-quad-${ticket.quadrant}`}>{t(quadrantCopyKey(ticket.quadrant))}</span>
                  )}
                </div>
              </button>
            ))
          )}
        </div>

        <div className="nfb-ticket-detail">
          {!selected ? (
            <div className="nfb-empty">{t('selectTicket')}</div>
          ) : (
            <>
              <button type="button" className="nfb-btn nfb-btn-sm nfb-detail-back" onClick={() => setMobileDetail(false)}>
                ← {t('backToList')}
              </button>

              <div className="nfb-detail-head">
                <div className="nfb-meta-row">
                  <span className="nfb-code-id">{selected.id}</span>
                  <span className="nfb-pill nfb-pill-neutral">{t(typeCopyKey(selected.type))}</span>
                  <span className={`nfb-pill nfb-status-${selected.status}`}>{t(statusCopyKey(selected.status))}</span>
                  {selected.quadrant !== 'none' && (
                    <span className={`nfb-pill nfb-quad-${selected.quadrant}`}>{t(quadrantCopyKey(selected.quadrant))}</span>
                  )}
                </div>
                <h2 className="nfb-detail-title">{selected.title}</h2>
                <div className="nfb-meta-row">
                  <span>@{selected.reporter}</span>
                  <span>·</span>
                  <span>{t(categoryCopyKey(selected.category))}</span>
                  <span>·</span>
                  <span>{formatTime(selected.createdAt, locale)}</span>
                </div>
              </div>

              {selected.aiDiagnosis && (
                <div className="nfb-detail-card">
                  <div className="nfb-row-between">
                    <h3>{t('rootCauseHeading')}</h3>
                    <span className={`nfb-pill nfb-quad-${selected.aiDiagnosis.quadrant}`}>
                      {t(quadrantCopyKey(selected.aiDiagnosis.quadrant))}
                    </span>
                  </div>
                  <p className="nfb-detail-para">{selected.aiDiagnosis.conclusion}</p>
                  {selected.aiDiagnosis.evidence.length > 0 && (
                    <ul className="nfb-evidence-list">
                      {selected.aiDiagnosis.evidence.map((line, idx) => <li key={idx}>{line}</li>)}
                    </ul>
                  )}
                  {selected.aiDiagnosis.suggestedFix && (
                    <p className="nfb-detail-para">
                      <strong>{t('suggestedFix')}：</strong>
                      {selected.aiDiagnosis.suggestedFix}
                    </p>
                  )}
                </div>
              )}

              <div className="nfb-detail-card">
                <h3>{t('detailContent')}</h3>
                <div className="nfb-pre-text">{selected.body}</div>
                {selected.includeExcerpt && selected.excerptText && (
                  <div className="nfb-field">
                    <span className="nfb-label">{t('excerptHeading')}</span>
                    <div className="nfb-pre-text nfb-mono">{selected.excerptText}</div>
                  </div>
                )}
              </div>

              {selected.snapshot && (
                <details className="nfb-details">
                  <summary>
                    <span>{t('runtimeSnapshot')}</span>
                    <span className="nfb-pill nfb-pill-neutral">{selected.snapshot.product}</span>
                  </summary>
                  <div className="nfb-details-body">
                    <div className="nfb-kv-grid">
                      <div className="nfb-kv">
                        <span className="nfb-kv-k">{t('versionLabel')}</span>
                        <span className="nfb-kv-v">{selected.snapshot.product} / DSH {selected.snapshot.dshVersion}</span>
                      </div>
                      <div className="nfb-kv">
                        <span className="nfb-kv-k">{t('osLabel')}</span>
                        <span className="nfb-kv-v">{selected.snapshot.os}</span>
                      </div>
                      {selected.snapshot.plugins.length > 0 && (
                        <div className="nfb-kv nfb-kv-wide">
                          <span className="nfb-kv-k">{t('pluginsLabel')}</span>
                          <span className="nfb-kv-v">{selected.snapshot.plugins.join(', ')}</span>
                        </div>
                      )}
                    </div>
                    {selected.snapshot.logTail && <pre className="nfb-code">{selected.snapshot.logTail}</pre>}
                  </div>
                </details>
              )}

              <form className="nfb-triage-form" onSubmit={e => void handleSave(e)}>
                <div className="nfb-triage-row">
                  <label className="nfb-field">
                    <span className="nfb-label">{t('statusField')}</span>
                    <select
                      className="nfb-select"
                      value={editStatus}
                      disabled={saving}
                      onChange={e => setEditStatus(e.target.value as TicketStatus)}
                    >
                      {TICKET_STATUSES.map(s => (
                        <option key={s} value={s}>{t(statusCopyKey(s))}</option>
                      ))}
                    </select>
                  </label>
                  <label className="nfb-field">
                    <span className="nfb-label">{t('quadrantField')}</span>
                    <select
                      className="nfb-select"
                      value={editQuadrant}
                      disabled={saving}
                      onChange={e => setEditQuadrant(e.target.value as RootCauseQuadrant)}
                    >
                      {QUADRANTS.map(q => (
                        <option key={q} value={q}>{t(quadrantCopyKey(q))}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="nfb-field">
                  <span className="nfb-label">{t('replyField')}</span>
                  <textarea
                    className="nfb-textarea"
                    rows={3}
                    value={editReply}
                    disabled={saving}
                    placeholder={t('replyPlaceholder')}
                    onChange={e => setEditReply(e.target.value)}
                  />
                </label>
                {saveError && <p className="nfb-error" role="alert">{saveError}</p>}
                <div className="nfb-triage-actions">
                  <button type="submit" className="nfb-btn nfb-btn-primary" disabled={saving}>
                    {saving ? t('saving') : t('save')}
                  </button>
                </div>
              </form>
            </>
          )}
        </div>
      </div>
    </section>
  )
}
