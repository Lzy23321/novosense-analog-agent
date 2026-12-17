import { Fragment, useEffect, useState } from 'react'
import type { Member, Overview, Totals } from '../types'
import { dayOf, shift } from '../dates'
import { call, errorKey, type Key, type Translate } from './api'

type Labels = { t: Translate; locale: string }
type Report = Labels & { data: Overview }
type Dates = Pick<Overview,'from'|'to'>
const presets = ['today','week','thirty','month','ninety'] as const
export function period(preset: typeof presets[number], now = Date.now()) {
  const to = dayOf(now)
  const from = preset === 'month' ? to.slice(0,8) + '01' : shift(to,-{today:0,week:6,thirty:29,ninety:89}[preset])
  return {from,to}
}
export function csvCell(input: string | number) {
  let text = String(input)
  if (/^[\t\r\n]|^\s*[=+@-]/.test(text)) text = "'" + text
  return '"' + text.replaceAll('"', '""') + '"'
}
const model = (id:string, t:Translate) => id === 'unknown' ? t('unknown') : id || '—'
const columns = ['member','displayName','state','tail','tokens','active','model','recent','cost'] as const
const date = (value:string|null, locale:string) => value ? new Date(value).toLocaleString(locale, {timeZone:'Asia/Shanghai'}) : '—'
function percent(rate: number | null, locale: string) {
  return rate === null ? '—' : rate.toLocaleString(locale, { style:'percent', maximumFractionDigits:1 })
}
function duration(minutes: number, locale: string, t: Translate) {
  const hours = minutes >= 60
  return (hours ? minutes / 60 : minutes).toLocaleString(locale, { maximumFractionDigits:1 }) + ' ' + t(hours ? 'hour' : 'minute')
}
function money(row: Totals, t: Translate, locale: string, exact = false) {
  const cost = row.estimatedCostCny
  if (cost === null) return t('unpriced')
  const amount = cost.toLocaleString(locale, { minimumFractionDigits:2, maximumFractionDigits:exact || cost < 0.01 ? 10 : 2 })
  return '¥' + amount + (row.hasUnpriced ? ' · ' + t('partial') : '')
}
function unclassified(row: Totals) {
  return row.totalTokens - row.inputTokens - row.outputTokens - row.cacheReadTokens - row.cacheWriteTokens
}
export function companyCsv(rows: Member[], t: Translate, locale: string, dates?: Dates) {
  const header = [...columns,'sessions','cache','input','output','read','write','missingTokens','incompleteTokens','status','from','to'] as const
  return '\ufeff' + [header.map(t), ...rows.map(r => [r.userId,r.displayName,t(r.bound ? 'bound' : 'unboundLabel'),
    r.bound ? r.keyTail.slice(-4) : '',r.totalTokens,r.activityIncomplete && !r.activeMinutes ? '—' : duration(r.activeMinutes,locale,t),
    model(r.mainModel,t),r.lastActiveAt ?? '',r.estimatedCostCny ?? t('unpriced'),r.sessionsCount ?? '—',percent(r.cacheHitRate,locale),
    r.inputTokens,r.outputTokens,r.cacheReadTokens,r.cacheWriteTokens,r.unpricedTokens,unclassified(r),
    t(r.hasUnpriced ? r.pricedTokens ? 'partial' : 'unpriced' : r.estimated ? 'estimated' : 'priced'),
    dates?.from ?? '',dates?.to ?? ''])].map(row => row.map(csvCell).join(',')).join('\r\n')
}
function Kpis({data,t,locale}:Report) {
  const k = data.kpis
  const num = (n:number) => n.toLocaleString(locale)
  return <>
    <dl className="naa-kpis">
      <div><dt>{t('cost')}</dt><dd>{money(k,t,locale)}</dd>
        <dd className="naa-sub">{k.hasUnpriced ? t('missingTokens')+' '+num(k.unpricedTokens) : t('priced')+' '+num(k.pricedTokens)+' Token'}</dd></div>
      <div><dt>{t('tokens')}</dt><dd>{num(k.totalTokens)}</dd>
        <dd className="naa-sub">{t('input')} {num(k.inputTokens)} · {t('output')} {num(k.outputTokens)}<br/>
          {t('read')} {num(k.cacheReadTokens)} · {t('write')} {num(k.cacheWriteTokens)}
          {k.incomplete && <><br/>{t('incompleteTokens')} {num(unclassified(k))}</>}</dd></div>
      <div><dt>{t('activeBound')}</dt><dd>{num(k.activeMembers)} / {num(k.boundMembers)}</dd>
        <dd className="naa-sub">{t('unboundLabel')} {num(data.members.length - k.boundMembers)}</dd></div>
      <div><dt>{t('average')}</dt><dd>{percent(k.averageCacheHitRate,locale)}</dd>
        <dd className="naa-sub">{t('duration')} {duration(k.activeMinutes,locale,t)}</dd></div>
    </dl>
    {(k.incomplete || data.members.some(r => r.activityIncomplete)) && <p className="naa-note">{t('legacy')}</p>}
    {k.estimated && <p className="naa-note">{t('estimated')}</p>}
  </>
}
function Charts({data,t,locale,selected,select}: Report & { selected:string; select(id:string):void }) {
  const [metric,setMetric] = useState<'cost'|'volume'>('cost')
  const value = (row:Totals) => metric === 'cost' ? row.estimatedCostCny ?? 0 : row.totalTokens
  const peak = Math.max(...data.dailySeries.map(value))
  const sum = value(data.kpis)
  const [point,setPoint] = useState('')
  const tip = (r:Overview['dailySeries'][number]) =>
    [r.date,money(r,t,locale,true),r.totalTokens.toLocaleString(locale)+' Token'].join(' · ')
  const hover = data.dailySeries.find(r => r.date === point)
  const models = [...data.modelBreakdown].sort((a,b) => value(b) - value(a))
  return <div className="naa-charts">
    <section className="naa-card">
      <div className="naa-heading"><h2>{t('trend')}</h2><div className="naa-switch">
        {(['cost','volume'] as const).map(key => <button key={key} aria-pressed={metric === key}
          onClick={() => setMetric(key)}>{t(key)}</button>)}</div></div>
      <div className="naa-note">{hover ? tip(hover) : !data.kpis.totalTokens ? t('noUsage') :
        metric === 'cost' ? money(data.kpis,t,locale,true) : data.kpis.totalTokens.toLocaleString(locale)+' Token'}</div>
      <div className="naa-plot" onMouseLeave={() => setPoint('')}>
        {data.dailySeries.map(r => <button key={r.date} title={tip(r)} aria-label={tip(r)}
          onFocus={() => setPoint(r.date)} onBlur={() => setPoint('')} onMouseEnter={() => setPoint(r.date)}
          onClick={() => setPoint(r.date)} data-current={r.date === point}>
          <span style={{height:peak && value(r) ? 'max(3px,' + value(r)/peak*100 + '%)' : 0}}/></button>)}
      </div>
      <div className="naa-axis"><span>{data.from}</span>{data.from !== data.to && <span>{data.to}</span>}</div>
    </section>
    <section className="naa-card">
      <h2>{t('distribution')} · {t(metric)}</h2><p className="naa-note">{models.length ? t('filterHint') : t('noUsage')}</p>
      <div className="naa-bars">{models.map(r => {
        const fraction = sum ? value(r)/sum : 0
        return <button key={r.model} aria-pressed={selected === r.model} onClick={() => select(selected === r.model ? '' : r.model)}>
          <span>{model(r.model,t)}</span><strong>{metric === 'cost' ? money(r,t,locale) : r.totalTokens.toLocaleString(locale)}
            {sum > 0 && (metric !== 'cost' || r.priced) && ' · '+percent(fraction,locale)}</strong>
          <span className="naa-track"><span style={{width:fraction*100+'%'}}/></span>
        </button>
      })}</div>
    </section>
  </div>
}

function Details({row,t,locale}:Labels & {row:Member}) {
  return <div className="naa-scroll">
    <p>{t('sessions')} {row.sessionsCount ?? '—'} · {t('cache')} {percent(row.cacheHitRate,locale)}
      {(row.incomplete || row.activityIncomplete) && ' · '+t('missing')}</p>
    {row.modelDetails.length ? <table className="naa-inner"><thead><tr>
      {(['modelName','tokens','input','output','read','write','cache','cost'] as const).map(key => <th key={key}>{t(key)}</th>)}
    </tr></thead><tbody>{row.modelDetails.map(m => <tr key={m.model}><th>{model(m.model,t)}</th>
      <td>{m.totalTokens.toLocaleString(locale)}</td>
      {[m.inputTokens,m.outputTokens,m.cacheReadTokens,m.cacheWriteTokens].map((n,i) =>
        <td key={i}>{m.incomplete ? '—' : n.toLocaleString(locale)}</td>)}
      <td>{percent(m.cacheHitRate,locale)}</td><td>{money(m,t,locale,true)}{m.estimated && ' · '+t('estimated')}</td>
    </tr>)}</tbody></table> : t('noUsage')}
  </div>
}
function Prices({data,t,locale,sync,busy}:Report & {sync():void; busy:boolean}) {
  const p = data.pricing
  return <details className="naa-card naa-prices"><summary>{t('prices')} · {t(p.source === 'cache' ? 'cached' : p.source)}</summary>
    <div className="naa-heading"><span>{t('perMillion')} · {date(p.syncedAt,locale)}</span>
      <button className="naa-button" disabled={busy} onClick={sync}>{t('sync')}</button></div>
    {!!p.models.length && <div className="naa-scroll"><table className="naa-inner"><thead><tr>
      {(['modelName','rateType','input','output','read','write','hours1','hours12'] as const).map(key => <th key={key}>{t(key)}</th>)}
    </tr></thead><tbody>{p.models.map(m => [m,...m.tiers].map((r,i) => <tr key={m.id+':'+i}>
      <th>{m.id}</th><td>{'above' in r ? t('above')+' '+r.above.toLocaleString(locale) : t('standard')}</td>
      {([r.input,r.output,r.cacheRead,r.cacheWrite,r.cacheWrite1h,r.cacheWrite12h]).map((n,j) =>
        <td key={j}>{n === null ? '—' : n.toLocaleString(locale,{maximumFractionDigits:10})}</td>)}
    </tr>))}</tbody></table></div>}
  </details>
}

export function Company({ t, locale }: Labels) {
  const [data, setData] = useState<Overview>()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [selected, select] = useState('')
  const [sort,setSort] = useState('cost')
  const [open, setOpen] = useState('')
  const [draft,setDraft] = useState(() => period('week'))
  const [request,load] = useState<Dates & {refreshPricing?:boolean}>(draft)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<Key>()
  useEffect(() => {
    const ctrl = new AbortController()
    setBusy(true); setError(undefined)
    void call('getCompanyOverview', request, ctrl.signal).then(v => {
      if (ctrl.signal.aborted) return
      setData(v)
      select(old => v.modelBreakdown.some(r => r.model === old) ? old : '')
    }).catch(e => {
      if (!ctrl.signal.aborted) {
        setError(errorKey(e))
        if (errorKey(e) === 'forbidden') setData(undefined)
      }
    }).finally(() => { if (!ctrl.signal.aborted) setBusy(false) })
    return () => ctrl.abort()
  }, [request])
  const needle = query.trim().toLowerCase()
  const order = (r: Member) => sort === 'recent' ? Date.parse(r.lastActiveAt ?? '') || 0 : sort === 'active' ? r.activeMinutes :
    sort === 'tokens' ? r.totalTokens : r.estimatedCostCny ?? -1
  const rows = data?.members.filter(r => (filter === 'all' || r.bound === (filter === 'bound')) &&
    (!selected || r.modelDetails.some(m => m.model === selected)) &&
    [r.userId,r.displayName,String(r.uid)].some(v => v.toLowerCase().includes(needle)))
    .sort((a,b) => order(b)-order(a)) ?? []
  function download() {
    if (!data) return
    const url = URL.createObjectURL(new Blob([companyCsv(rows,t,locale,data)],{type:'text/csv;charset=utf-8'}))
    const a = document.createElement('a')
    a.href = url; a.download = 'NovaLab-'+data.from+'_'+data.to+'.csv'; a.click()
    setTimeout(() => URL.revokeObjectURL(url),1000)
  }
  const invalid = !draft.from || !draft.to || draft.from > draft.to
  return <section className="naa-page" aria-labelledby="naa-overview">
    <header className="naa-heading">
      <h1 id="naa-overview">{t('overview')}</h1><div className="naa-actions">
        <button className="naa-button" disabled={busy} onClick={() => load({...request,refreshPricing:true})}>{t(error ? 'retry':'refresh')}</button>
        <button className="naa-button" disabled={busy || !rows.length} onClick={download}>{t('export')}</button>
        {data && <a className="naa-button naa-primary" href={data.fastHubAdminUrl} target="_blank" rel="noopener noreferrer">{t('portal')} ↗</a>}
      </div>
    </header>
    <div className="naa-heading">
      <div className="naa-switch">{presets.map(key => {
        const dates = period(key)
        return <button key={key} aria-pressed={dates.from === request.from && dates.to === request.to}
          onClick={() => { setDraft(dates); load(dates) }}>{t(key)}</button>
      })}</div>
      <form className="naa-dates" onSubmit={e => { e.preventDefault(); if (!invalid) load({...draft}) }}>
        {(['from','to'] as const).map(key => <input key={key} type="date" required aria-label={t(key)}
          value={draft[key]} onChange={e => setDraft({...draft,[key]:e.target.value})}/>)}
        <button className="naa-button" disabled={invalid}>{t('apply')}</button>
      </form>
    </div>
    {invalid && <p className="naa-error" role="alert">{t('invalidRange')}</p>}
    {busy && <progress className="naa-progress" aria-label={t('load')}/>}
    {error && <p className="naa-error" role="alert">{t(error)}</p>}
    {data && <>
      <p className="naa-note">{t('period')} · {data.from} — {data.to}</p>
      <Kpis {...{data,t,locale}}/>
      <Charts {...{data,t,locale,selected,select}}/>
      <section className="naa-card">
        <div className="naa-heading"><h2>{t('members')} · {rows.length}</h2>
          <div className="naa-filters"><input type="search" value={query} aria-label={t('search')} placeholder={t('search')} onChange={e => setQuery(e.target.value)}/>
            <select value={filter} onChange={e => setFilter(e.target.value)} aria-label={t('state')}>
              {(['all','bound','unboundLabel'] as const).map(v => <option key={v} value={v}>{t(v)}</option>)}</select>
            <select value={selected} onChange={e => select(e.target.value)} aria-label={t('modelName')}>
              <option value="">{t('allModels')}</option>
              {data.modelBreakdown.map(r => <option key={r.model} value={r.model}>{model(r.model,t)}</option>)}</select>
            <select value={sort} onChange={e => setSort(e.target.value)} aria-label={t('sort')}>
              {(['cost','tokens','active','recent'] as const).map(v => <option key={v} value={v}>{t('sort')} · {t(v)}</option>)}</select>
          </div>
        </div>
        <table className="naa-table"><thead><tr>{columns.map(key => <th key={key} scope="col">{t(key)}</th>)}</tr></thead>
          <tbody>{rows.map(r => {
            const expanded = open === r.userId
            const toggle = () => setOpen(expanded ? '' : r.userId)
            const cells = [r.displayName,t(r.bound ? 'bound':'unboundLabel'),r.keyTail || '—',r.totalTokens.toLocaleString(locale),
              r.activityIncomplete && !r.activeMinutes ? '—' : duration(r.activeMinutes,locale,t),model(r.mainModel,t),date(r.lastActiveAt,locale),money(r,t,locale)]
            return <Fragment key={r.userId}><tr className="naa-row" onClick={toggle}><th scope="row">
              <button className="naa-member" aria-expanded={expanded} onClick={e => { e.stopPropagation(); toggle() }}>{r.userId}</button></th>
              {cells.map((value,i) => <td key={columns[i+1]} data-label={t(columns[i+1])}>{value}</td>)}</tr>
              {expanded && <tr className="naa-detail"><td colSpan={columns.length}><Details row={r} t={t} locale={locale}/></td></tr>}
            </Fragment>
          })}</tbody></table>
        {!rows.length && <p role="status">{t('empty')}</p>}
      </section>
      <Prices {...{data,t,locale,busy}} sync={() => load({from:data.from,to:data.to,refreshPricing:true})}/>
    </>}
  </section>
}
