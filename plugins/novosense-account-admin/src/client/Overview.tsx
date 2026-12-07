import { Fragment, useEffect, useState } from 'react'
import type { Member, Overview as OverviewData } from '../types'
import { call, errorKey, type Key, type Translate } from './api'

export function csvCell(input: string | number) {
  let text = String(input)
  if (/^[\t\r\n]|^\s*[=+@-]/.test(text)) text = "'" + text
  return '"' + text.replaceAll('"', '""') + '"'
}
function model(row: Member, t: Translate) { return row.mainModel === 'unknown' ? t('unknown') : row.mainModel || '—' }
const columns = ['member','displayName','state','tail','tokens','active','model','recent'] as const
function date(value: string | null, locale: string) { return value ? new Date(value).toLocaleString(locale) : '—' }
function percent(rate: number | null, locale: string) {
  return rate === null ? '—' : rate.toLocaleString(locale, { style: 'percent', maximumFractionDigits: 1 })
}
function duration(minutes: number, locale: string, t: Translate) {
  const hours = minutes >= 60
  return (hours ? minutes / 60 : minutes).toLocaleString(locale, { maximumFractionDigits: 1 }) + ' ' + t(hours ? 'hour' : 'minute')
}
export function companyCsv(rows: Member[], t: Translate, locale: string) {
  const header = [...columns.map(t), t('sessions'), t('cache')]
  return '\ufeff' + [header, ...rows.map(r => [r.userId, r.displayName, t(r.bound ? 'bound' : 'unboundLabel'),
    r.keyTail, r.totalTokens, duration(r.activeMinutes, locale, t), model(r,t), r.lastActiveAt ?? '',
    r.sessionsCount, percent(r.cacheHitRate, locale)])].map(row => row.map(csvCell).join(',')).join('\r\n')
}
export function Company({ t, locale }: { t: Translate; locale: string }) {
  const [data, setData] = useState<OverviewData>()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [open, setOpen] = useState('')
  const [attempt, reload] = useState(0)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<Key>()
  useEffect(() => {
    const ctrl = new AbortController()
    setBusy(true); setError(undefined)
    void call('getCompanyOverview', {}, ctrl.signal).then(v => { if (!ctrl.signal.aborted) setData(v) })
      .catch(e => { if (!ctrl.signal.aborted) { setError(errorKey(e)); if (errorKey(e) === 'forbidden') setData(undefined) } })
      .finally(() => { if (!ctrl.signal.aborted) setBusy(false) })
    return () => ctrl.abort()
  }, [attempt])
  const needle = query.trim().toLowerCase()
  const rows = data?.members.filter(r => (filter === 'all' || r.bound === (filter === 'bound')) &&
    (r.userId.toLowerCase().includes(needle) || r.displayName.toLowerCase().includes(needle))) ?? []
  function download() {
    const url = URL.createObjectURL(new Blob([companyCsv(rows,t,locale)], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url; a.download = 'NovaLab-' + data?.month + '.csv'; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const k = data?.kpis
  return <section className="naa-page" aria-labelledby="naa-overview"><header className="naa-heading">
    <h1 id="naa-overview">{t('overview')}</h1><div className="naa-actions">
      <button className="naa-button" disabled={busy} onClick={() => reload(attempt + 1)}>{t(error ? 'retry' : 'refresh')}</button>
      <button className="naa-button" disabled={!rows.length} onClick={download}>{t('export')}</button></div></header>
    {busy && <progress className="naa-progress" aria-label={t('load')}/>}
    {error && <p className="naa-error" role="alert">{t(error)}</p>}
    {k && <><dl className="naa-kpis">{([
      ['boundMembers', k.boundMembers.toLocaleString(locale)], ['monthly', k.monthTokens.toLocaleString(locale)],
      ['duration', duration(k.activeMinutes,locale,t)], ['average', percent(k.averageCacheHitRate,locale)],
    ] as const).map(([label,value]) => <div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>)}</dl>
    <div className="naa-filters"><input type="search" value={query} aria-label={t('search')} placeholder={t('search')} onChange={e => setQuery(e.target.value)}/>
      <select value={filter} onChange={e => setFilter(e.target.value)} aria-label={t('state')}>
        {(['all','bound','unboundLabel'] as const).map(v => <option key={v} value={v}>{t(v)}</option>)}</select></div>
    <div className="naa-grid"><table className="naa-table"><thead><tr>{columns.map(key => <th key={key} scope="col">{t(key)}</th>)}</tr></thead>
      <tbody>{rows.map(r => {
        const expanded = open === r.userId
        const toggle = () => setOpen(expanded ? '' : r.userId)
        const cells = [r.displayName,t(r.bound ? 'bound' : 'unboundLabel'),r.keyTail || '—',r.totalTokens.toLocaleString(locale),
          duration(r.activeMinutes,locale,t),model(r,t),date(r.lastActiveAt,locale)]
        return <Fragment key={r.userId}><tr className="naa-row" onClick={toggle}><th scope="row">
          <button className="naa-member" aria-expanded={expanded} onClick={e => { e.stopPropagation(); toggle() }}>{r.userId}</button></th>
          {cells.map((value,i) => <td key={columns[i+1]} data-label={t(columns[i+1])}>{value}</td>)}</tr>
          {expanded && <tr className="naa-detail"><td colSpan={8}><dl>{([['model', model(r,t)], ['sessions', r.sessionsCount.toLocaleString(locale)],
            ['cache', percent(r.cacheHitRate,locale)]] as const).map(([label,value]) => <div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>)}</dl></td></tr>}
        </Fragment>
      })}</tbody></table></div>
      {!rows.length && <p role="status">{t('empty')}</p>}</>}
  </section>
}
