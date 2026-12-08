import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { SkillSummary, SubmissionSummary } from '../shared/types'
import type { ClientContext, SessionScope } from './client-context'
import { service } from './client-context'
import { createApi, type HubApi } from './api'
import { citeSkill } from './composer-insert'
import { groupsFor, isAdmin, isPersonal, matchesFilter, statusKey, type LibraryTab } from './helpers'
import { useAction, useResource } from './hooks'
import { ImportModal } from './ImportModal'
import { useLocale } from './locales'
import { ReviewList, ReviewView } from './ReviewView'
import { SkillDetailView } from './SkillDetailView'
import { SubmitModal } from './SubmitModal'
import type { Toast } from './toast'
import { Categories, Icon, IconButton, Notice, Skeleton, Switch, TabStrip, Title } from './ui'

type Tab = LibraryTab | 'reviews'
type Selection = { view: 'skill' | 'submit'; id: string } | { view: 'review'; id: string; target: string } | { view: 'import' }
interface PanelProps {
  ctx: ClientContext; scope: SessionScope; visible: boolean; toast: Toast
  subscribe(listener: () => void): () => void
}

function Group({ label, count, children }: { label: string; count: number; children: ReactNode }) {
  const [open, setOpen] = useState(true)
  const id = useId()
  return <section className="nsh-group"><h3><button className="nsh-group-head" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
    <Icon name="chevron" size={12}/><span>{label}</span><small>{count}</small></button></h3>
    <div className="nsh-group-body" id={id} hidden={!open}>{children}</div>
  </section>
}

function SkillCard({ skill, api, open, submit, cite, toast, refresh }: {
  skill: SkillSummary; api: HubApi; open(): void; submit(): void; cite(name: string): void; toast: Toast; refresh(): void
}) {
  const { t } = useLocale()
  const action = useAction()
  const toggle = () => action.run(async () => {
    const result = await api.toggle({ scope: skill.scope, name: skill.name, enabled: !skill.enabled })
    toast(result.enabled ? 'enabled' : 'disabled'); refresh()
  })
  const privateSkill = isPersonal(skill.scope)
  const switchLabel = skill.locked ? t('locked') : t(skill.enabled ? 'disable' : 'enable') + ' ' + skill.name
  return <article className={'nsh-card' + (skill.enabled ? '' : ' nsh-disabled')}>
    <div className="nsh-card-head"><button className="nsh-card-title" onClick={open}><Title {...skill}/></button>
      <div className="nsh-card-actions">
        {privateSkill && <button className="nsh-link" onClick={submit}>{t('submit')}</button>}
        <IconButton icon="cite" label={t('cite')} onClick={() => cite(skill.name)}/>
        <Switch checked={skill.enabled} label={switchLabel} disabled={skill.locked || action.busy} onChange={toggle}/>
      </div>
    </div>
    {skill.description && <p className="nsh-description" title={skill.description}>{skill.description}</p>}
    {privateSkill && skill.submission && <span className={'nsh-badge nsh-status-' + skill.submission.status}>{t(statusKey(skill.submission))}</span>}
    <Notice error={action.error} retry={toggle} disabled={action.busy || skill.locked}/>
  </article>
}

export function SkillHubPanel(props: PanelProps) {
  const { ctx, scope } = props
  const list = service(ctx, 'sessions')?.list
  const subscribe = useCallback((fn: () => void) => list?.subscribe(fn) ?? (() => {}), [list])
  const get = () => scope.cwd || list?.getSnapshot().byId?.[scope.sessionId]?.cwd
  const cwd = useSyncExternalStore(subscribe, get, get)
  // Drop previous workspace data and cancel its reads before displaying a different session.
  return <Hub key={JSON.stringify([scope.sessionId, cwd])} {...props} scope={{ sessionId: scope.sessionId, cwd }}/>
}

function Hub({ ctx, scope, visible, subscribe, toast }: PanelProps) {
  const { t } = useLocale()
  const { sessionId, cwd } = scope
  const snapshotApi = useMemo(() => createApi({ sessionId, cwd }), [sessionId, cwd])
  const [revision, refresh] = useReducer((value: number) => value + 1, 0)
  useEffect(() => subscribe(refresh), [subscribe])
  const snapshot = useResource(snapshotApi.snapshot, revision)
  const data = snapshot.data
  const effectiveCwd = data?.context.cwd || cwd
  const api = useMemo(() => createApi({ sessionId, cwd: effectiveCwd }), [sessionId, effectiveCwd])
  const tabsId = useId()
  const [selectedTab, setTab] = useState<Tab>('corporate')
  const [selected, select] = useState<Selection>()
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const [category, setCategory] = useState('')
  const authorized = !!(data?.identity.isCorporateAdmin || data?.identity.isProjectAdmin)
  const project = !!data?.context.hasProjectSkillsDir
  const tab = (selectedTab === 'project' && !project) || (selectedTab === 'reviews' && !authorized) ? 'corporate' : selectedTab
  const all = data?.skills ?? []
  const pending = data?.pendingReviews.filter(item => item.status === 'pending' && isAdmin(data.identity, item.targetScope)) ?? []
  const tabs: { key: Tab; count: number }[] = [{ key: 'corporate', count: all.filter(s => s.scope === 'corporate').length }]
  if (project) tabs.push({ key: 'project', count: all.filter(s => s.scope === 'project').length })
  tabs.push({ key: 'personal', count: all.filter(s => isPersonal(s.scope)).length })
  if (authorized) tabs.push({ key: 'reviews', count: pending.length })
  const matches = all.filter(s => matchesFilter(s, query, category))
  const reviews = pending.filter(s => matchesFilter({ ...s, name: s.targetName }, query, category))
  const skill = selected && (selected.view === 'skill' || selected.view === 'submit') ? all.find(s => s.id === selected.id) : undefined
  const review = selected?.view === 'review' ? pending.find(s => s.id === selected.id && s.targetScope === selected.target) : undefined
  const back = () => select(undefined)
  const cite = (name: string) => { if (!citeSkill(ctx, sessionId, name)) toast('insertError', true) }
  const openReview = (item: SubmissionSummary) => select({ view: 'review', id: item.id, target: item.targetScope })
  const filtered = !!query.trim() || !!category
  return <section className="nsh-panel" aria-label={t('hub')}>
    <Notice error={snapshot.error} retry={snapshot.retry}/>
    {selected?.view === 'skill' && skill && data ? <SkillDetailView key={skill.id} {...{ skill, api, revision, back, cite, refresh, toast }} identity={data.identity}/>
    : review ? <ReviewView key={review.id} item={review} {...{ api, revision, back, refresh, toast }}/>
    : <>
      <header className="nsh-header"><h2>{t('hub')}</h2><div className="nsh-actions">
        <IconButton icon="refresh" label={t('refresh')} onClick={refresh} disabled={snapshot.loading}/>
        <button type="button" className="nsh-tool-btn" title={t('import')} aria-label={t('import')} onClick={() => select({ view: 'import' })} disabled={!data}><Icon name="import" size={14}/><span>{t('importShort')}</span></button>
      </div></header>
      {!data && snapshot.loading && <Skeleton/>}
      {data && <>
        <TabStrip id={tabsId} label={t('hub')} active={tab} select={key => { setTab(key); back() }}
          items={tabs.map(item => ({ ...item, label: t(item.key), pending: item.key === 'reviews' && item.count > 0 }))}/>
        <div className="nsh-filter"><div className="nsh-search"><Icon name="search" size={14}/><input ref={search} type="text" value={query} placeholder={t('search')} aria-label={t('search')} onChange={e => setQuery(e.target.value)}/>
          {query && <IconButton icon="close" label={t('clear')} onClick={() => { setQuery(''); search.current?.focus() }}/>}</div>
          <select aria-label={t('category')} value={category} onChange={e => setCategory(e.target.value)}><Categories all/></select></div>
        <div className="nsh-list" id={tabsId + '-pane'} role="tabpanel" aria-labelledby={tabsId + '-' + tab}>
          {tab === 'reviews' ? (filtered && !reviews.length ? <p className="nsh-empty">{t('noMatches')}</p> : <ReviewList items={reviews} select={openReview}/>) :
            groupsFor(tab, matches).map(group => {
              const list = group.items.length ? group.items.map(s =>
                <SkillCard key={s.id} skill={s} {...{ api, cite, toast, refresh }} open={() => select({ view: 'skill', id: s.id })} submit={() => select({ view: 'submit', id: s.id })}/>)
                : <p className="nsh-empty">{t(filtered ? 'noMatches' : 'empty')}</p>
              if (group.key === 'project') return <div key={group.key} className="nsh-flat-list">{list}</div>
              return <Group key={group.key} label={t(group.key)} count={group.items.length}>{list}</Group>
            })}
        </div>
      </>}
      <footer className="nsh-footer">{t('footer')}</footer>
    </>}
    {visible && selected?.view === 'submit' && skill && data && <SubmitModal key={skill.id} {...{ api, skill, revision, refresh, toast }} context={data.context} close={back}/>}
    {visible && selected?.view === 'import' && data && <ImportModal {...{ api, refresh, toast }} context={data.context} close={back}/>}
  </section>
}
