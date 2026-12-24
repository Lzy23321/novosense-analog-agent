import { useEffect, useId, useRef, type ReactNode } from 'react'
import { MAX_BODY_CHARS, MAX_DESCRIPTION_CHARS, SKILL_CATEGORIES } from '../shared/constants'
import type { LintReport, SkillSummary } from '../shared/types'
import { skillTitle, statusKey } from './helpers'
import { lintMessage, useLocale, type Key } from './locales'

export function SubmissionBadge({ submission, scoped }: { submission: NonNullable<SkillSummary['submission']>; scoped?: boolean }) {
  const { t } = useLocale()
  const state = submission.status === 'approved' ? submission.publicationState ?? 'unknown' : undefined
  return <span className={'nsh-badge nsh-status-' + (state ?? submission.status)}>
    {scoped && submission.status !== 'pending' ? t(submission.targetScope) + ' · ' : ''}{t(statusKey(submission))}{state && ' · ' + t(state === 'published' ? 'publicationLive' : state)}
  </span>
}

const paths = {
  hub: 'M3 5.5 8.5 4l5.5 1.5v14L8.5 18 3 19.5z M8.5 4v14 M17 4.5l4 14.2-3 .8-4-14.2z',
  create: 'M14 4H5v16h14v-9 M14 4v5h5 M14 4l5 5 M8 14h7 M11.5 10.5v7',
  refresh: 'M20 4v5h-5 M20 9a8 8 0 1 0 0 6',
  import: 'M12 3v12m-4-4 4 4 4-4 M4 15v5h16v-5',
  cite: 'M12 5v14M5 12h14',
  export: 'M12 15V3m-4 4 4-4 4 4 M4 15v5h16v-5',
  copy: 'M8 8h12v13H8z M16 8V3H3v14h5',
  search: 'M16.5 16.5 21 21 M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0',
  back: 'm12 5-7 7 7 7 M5 12h15',
  close: 'm6 6 12 12 M18 6 6 18',
  chevron: 'm8 5 7 7-7 7',
}
export function Icon({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]}/></svg>
}
interface TabOption<K extends string> { key: K; label: string; count?: number; pending?: boolean }
export function TabStrip<K extends string>({ id, label, items, active, select }: {
  id: string; label: string; items: TabOption<K>[]; active: K; select(key: K): void
}) {
  return <div role="tablist" className="nsh-tabs" aria-label={label}>
    {items.map((item, index) => <button key={item.key} id={id + '-' + item.key} type="button" role="tab"
      aria-controls={id + '-pane'} aria-selected={active === item.key} tabIndex={active === item.key ? 0 : -1}
      onClick={() => select(item.key)}
      onKeyDown={event => {
        let next: number
        switch (event.key) {
          case 'ArrowRight': next = (index + 1) % items.length; break
          case 'ArrowLeft': next = (index + items.length - 1) % items.length; break
          case 'Home': next = 0; break
          case 'End': next = items.length - 1; break
          default: return
        }
        event.preventDefault()
        const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
        buttons?.[next]?.focus()
        select(items[next].key)
      }}>
      {item.label}{item.count !== undefined && <span className={'nsh-count' + (item.pending ? ' nsh-pending' : '')}>{item.count}</span>}
    </button>)}
  </div>
}
export function IconButton({ icon, label, onClick, disabled }: { icon: keyof typeof paths; label: string; onClick(): void; disabled?: boolean }) {
  return <button type="button" className="nsh-icon" title={label} aria-label={label} onClick={onClick} disabled={disabled}><Icon name={icon}/></button>
}
export function Title({ name, title, showCommand = false, children }: { name: string; title?: string; showCommand?: boolean; children?: ReactNode }) {
  const label = skillTitle({ name, title })
  return <span className="nsh-title"><strong>{label.primary}</strong>{showCommand && <code>{label.command}</code>}{children}</span>
}
export function Switch({ checked, label, disabled, onChange }: { checked: boolean; label: string; disabled?: boolean; onChange(): void }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} title={label} className="nsh-switch" disabled={disabled} onClick={onChange}><span/></button>
}
export function Notice({ error, retry, disabled }: { error?: Key; retry(): void; disabled?: boolean }) {
  const { t } = useLocale()
  return error ? <div role="alert" className="nsh-notice nsh-danger"><span>{t(error)}</span><button className="nsh-link" type="button" disabled={disabled} onClick={retry}>{t('retry')}</button></div> : null
}
export function Progress() {
  const { t } = useLocale()
  return <progress className="nsh-progress" aria-label={t('working')}/>
}
export function Skeleton() {
  const { t } = useLocale()
  return <div className="nsh-skeleton" aria-label={t('loading')} aria-busy="true"><span/><span/><span/></div>
}
export function Categories({ all = false }: { all?: boolean }) {
  const { lang, t } = useLocale()
  return <>{all && <option value="">{t('categories')}</option>}{SKILL_CATEGORIES.map(c => <option key={c.id} value={c.id}>{c[lang]}</option>)}</>
}
export function Back({ onClick }: { onClick(): void }) {
  const { t } = useLocale()
  return <button type="button" className="nsh-back" onClick={onClick}><Icon name="back" size={14}/>{t('back')}</button>
}
export function Modal({ title, close, busy, children }: { title: string; close(): void; busy?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  const { t } = useLocale()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} className="nsh-dialog" aria-labelledby={id} onCancel={e => { e.preventDefault(); if (!busy) close() }}
    onClick={e => {
      if (busy || e.target !== e.currentTarget) return
      const rect = e.currentTarget.getBoundingClientRect()
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) close()
    }}>
    <header className="nsh-header"><h2 id={id}>{title}</h2><IconButton icon="close" label={t('close')} disabled={busy} onClick={close}/></header>
    {children}
  </dialog>
}
export function LintStrip({ report }: { report: LintReport }) {
  const { t } = useLocale()
  const sensitive = report.issues.some(issue => issue.code === 'secret' || issue.code === 'personal-path')
  return <section aria-label={t('lint')}>
    <div className="nsh-section-head"><h3>{t('lint')}</h3><span className={report.ok ? 'nsh-good' : 'nsh-bad'}>{t(report.ok ? 'lintPass' : 'lintFailed')}</span></div>
    <div className="nsh-lint"><div className="nsh-tags"><span>{t('descLength')} <code>{report.descriptionLength}/{MAX_DESCRIPTION_CHARS}</code></span><span>{t('bodyLength')} <code>{report.bodyLength}/{MAX_BODY_CHARS}</code></span>
      <span className={sensitive ? 'nsh-caution' : ''}>{t(sensitive ? 'sensitiveFlag' : 'sensitiveOk')}</span><span className={report.hasScripts ? 'nsh-caution' : ''}>{t(report.hasScripts ? 'scriptsFlag' : 'noScripts')}</span></div>
    {report.issues.length > 0 && <ul className="nsh-issues">{report.issues.map((issue, i) => <li key={i}><strong>{t(issue.severity === 'error' ? 'lintError' : 'lintWarn')}</strong> · {t(lintMessage(issue.code))} {issue.file && <code>{issue.file}</code>}</li>)}</ul>}</div>
  </section>
}
export function Code({ children }: { children: string }) {
  return <pre className="nsh-code" tabIndex={0}><code>{children}</code></pre>
}
