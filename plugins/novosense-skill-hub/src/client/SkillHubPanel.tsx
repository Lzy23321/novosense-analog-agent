import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { SKILL_CATEGORIES } from '../shared/constants'
import type { SharedTargetScope, SkillSummary, SubmissionSummary } from '../shared/types'
import type { ClientContext, SessionScope } from './client-context'
import { service } from './client-context'
import { createApi, type HubApi } from './api'
import { citeSkill } from './composer-insert'
import { detailMetadata, groupsFor, isPersonal, matchesFilter, submissionsFor, type LibraryTab } from './helpers'
import { useAction, useResource } from './hooks'
import { ImportModal } from './ImportModal'
import { categoryName, useLocale } from './locales'
import { ProjectBar } from './ProjectBar'
import { reviewQueue, ReviewList, ReviewView, type ReviewScope } from './ReviewView'
import { SkillDetailView } from './SkillDetailView'
import { SubmitModal } from './SubmitModal'
import type { Toast } from './toast'
import { Icon, IconButton, Notice, Skeleton, SubmissionBadge, Switch, TabStrip, Title } from './ui'

type Tab = LibraryTab | 'reviews'
type Selection = { view: 'skill' | 'submit'; id: string } | { view: 'review'; id: string; target: SharedTargetScope } | { view: 'import' | 'bind' }
interface PanelProps {
  ctx: ClientContext; scope: SessionScope; visible: boolean; toast: Toast
  subscribe(listener: (baseline?: number) => void): () => void
}

function Group({ kind, label, count, children }: { kind: string; label: string; count: number; children: ReactNode }) {
  const [open, setOpen] = useState(true)
  const id = useId()
  const dotClass = kind === 'core' || kind === 'workspace' ? 'nsh-dot nsh-dot-core' : 'nsh-dot nsh-dot-cat'
  return <section className="nsh-group"><h3><button className="nsh-group-head" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
    <Icon name="chevron" size={12}/><span className={dotClass} aria-hidden="true"/><span>{label}</span><small>{count}</small></button></h3>
    <div className="nsh-group-body" id={id} hidden={!open}>{children}</div>
  </section>
}

function SkillCard({ skill, api, open, submit, cite, toast, refresh }: {
  skill: SkillSummary; api: HubApi; open(): void; submit(): void; cite(name: string): void; toast: Toast; refresh(): void
}) {
  const { t, lang } = useLocale()
  const action = useAction()
  const toggle = () => action.run(async () => {
    const result = await api.toggle({ scope: skill.scope, name: skill.name, enabled: !skill.enabled })
    toast(result.enabled ? 'enabled' : 'disabled'); refresh()
  })
  const privateSkill = isPersonal(skill.scope)
  const meta = detailMetadata(skill)
  const switchLabel = skill.locked ? t('locked') : t(skill.enabled ? 'disable' : 'enable') + ' ' + skill.name
  return <article className={'nsh-card' + (skill.enabled ? '' : ' nsh-disabled')}>
    <div className="nsh-card-main">
      <div className="nsh-card-head">
        <button type="button" className="nsh-card-title" onClick={open}>
          <span className={'nsh-dot ' + (skill.enabled ? 'nsh-dot-on' : 'nsh-dot-off')} aria-hidden="true"/>
          <Title {...skill}/>
        </button>
        <Switch checked={skill.enabled} label={switchLabel} disabled={skill.locked || action.busy} onChange={toggle}/>
      </div>
      {skill.description && <p className="nsh-description" title={skill.description}>{skill.description}</p>}
      <Notice error={action.error} retry={toggle} disabled={action.busy || skill.locked}/>
    </div>
    <div className="nsh-card-foot">
      <div className="nsh-card-meta">
        {meta.category && <span className="nsh-chip-tag">{categoryName(lang, meta.category)}</span>}
        {privateSkill && submissionsFor(skill).map(item => <SubmissionBadge key={item.targetScope} submission={item} scoped={!!skill.submissions}/>)}
      </div>
      <div className="nsh-card-foot-acts">
        {privateSkill && <button type="button" className="nsh-card-btn" onClick={submit}>{t('submit')}</button>}
        <button type="button" className="nsh-card-btn" onClick={open}>{t('detail')}</button>
        <button type="button" className="nsh-card-btn nsh-card-btn-cite" title={t('citeToChat')} aria-label={t('cite')} onClick={() => cite(skill.name)}>
          <Icon name="cite" size={12}/><span>{t('cite')}</span>
        </button>
      </div>
    </div>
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
  const { t, lang } = useLocale()
  const { sessionId, cwd } = scope
  const snapshotApi = useMemo(() => createApi({ sessionId, cwd }), [sessionId, cwd])
  const [revision, refresh] = useReducer((value: number) => value + 1, 0)
  const snapshot = useResource(snapshotApi.snapshot, revision, visible)
  // The initial HTTP read may have completed before the socket was admitted.
  const [baseline, setBaseline] = useState<number>()
  useEffect(() => {
    if (!visible) { setBaseline(undefined); return }
    return subscribe(initial => initial === undefined ? refresh() : setBaseline(initial))
  }, [visible, subscribe])
  useEffect(() => {
    if (!visible || baseline === undefined || snapshot.loading) return
    setBaseline(undefined)
    if (snapshot.data && snapshot.data.revision < baseline) refresh()
  }, [baseline, visible, snapshot.loading, snapshot.data])
  const data = snapshot.data
  const effectiveCwd = data?.context.cwd || cwd
  const api = useMemo(() => createApi({ sessionId, cwd: effectiveCwd }), [sessionId, effectiveCwd])
  const tabsId = useId()
  const [selectedTab, setTab] = useState<Tab>('corporate')
  const projectSkillsDir = data?.context.projectSkillsDir
  const [selection, setSelection] = useState<{ view: Selection; projectSkillsDir?: string }>()
  // Never reuse a draft, file or review decision after the workspace is rebound.
  const selected = selection?.projectSkillsDir === projectSkillsDir ? selection?.view : undefined
  const select = (view: Selection) => setSelection({ view, projectSkillsDir })
  const back = useCallback(() => setSelection(undefined), [])
  useEffect(() => { if (selection && !selected) back() }, [selection, selected, back])
  const [reviewScope, setReviewScope] = useState<ReviewScope>('reviewAll')
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const [category, setCategory] = useState('')
  const { pending, filters, active } = reviewQueue(data, reviewScope)
  const authorized = filters.length > 1
  const tab = selectedTab === 'reviews' && !authorized ? 'corporate' : selectedTab
  const all = data?.skills ?? []
  const enabledCount = all.filter(s => s.enabled).length
  const tabs: { key: Tab; count: number }[] = [{ key: 'corporate', count: all.filter(s => s.scope === 'corporate').length }]
  tabs.push({ key: 'project', count: all.filter(s => s.scope === 'project').length })
  tabs.push({ key: 'personal', count: all.filter(s => isPersonal(s.scope)).length })
  if (authorized) tabs.push({ key: 'reviews', count: pending.length })
  const matches = all.filter(s => matchesFilter(s, query, category))
  const reviews = pending.filter(s => (active === 'reviewAll' || active === s.targetScope) &&
    matchesFilter({ ...s, name: s.targetName }, query, category))
  const skill = selected && (selected.view === 'skill' || selected.view === 'submit') ? all.find(s => s.id === selected.id) : undefined
  const review = selected?.view === 'review' ? pending.find(s => s.id === selected.id && s.targetScope === selected.target) : undefined
  const cite = (name: string) => { if (!citeSkill(ctx, sessionId, name)) toast('insertError', true) }
  const openReview = (item: SubmissionSummary) => select({ view: 'review', id: item.id, target: item.targetScope })
  const filtered = !!query.trim() || !!category
  const drawerOpen = selected?.view === 'skill' && !!skill && !!data

  return <section className="nsh-panel" aria-label={t('hub')}>
    <div className="nsh-panel-scroll">
      <Notice error={snapshot.error} retry={snapshot.retry}/>
      {review && data ? <ReviewView key={review.targetScope + '/' + review.id} item={review} context={data.context} {...{ api, revision, back, refresh, toast }}/>
      : <>
        <header className="nsh-header">
          <div className="nsh-header-title">
            <h2>{t('hub')}</h2>
            {data && <span className="nsh-header-count">{enabledCount}/{all.length} {t('enabledCount')}</span>}
          </div>
          <div className="nsh-actions">
            <IconButton icon="refresh" label={t('refresh')} onClick={refresh} disabled={snapshot.loading}/>
            <button type="button" className="nsh-tool-btn" title={t('import')} aria-label={t('import')} onClick={() => select({ view: 'import' })} disabled={!data}>
              <Icon name="import" size={14}/><span>{t('importShort')}</span>
            </button>
          </div>
        </header>
        {!data && snapshot.loading && <Skeleton/>}
        {data && <>
          <TabStrip id={tabsId} label={t('hub')} active={tab} select={key => { setTab(key); back() }}
            items={tabs.map(item => ({ ...item, label: t(item.key), pending: item.key === 'reviews' && item.count > 0 }))}/>
          {tab === 'project' && <ProjectBar key={projectSkillsDir ?? ''} {...{ api, refresh, toast }} context={data.context}
            openPicker={selected?.view === 'bind'} writable={data.identity.isProjectAdmin}/>}
          {tab === 'reviews' && <div className="nsh-chips nsh-review-scopes" role="group" aria-label={t('reviewScope')}>
            {filters.map(({ key, count }) => <button type="button" className="nsh-chip" key={key} aria-pressed={active === key}
              onClick={() => setReviewScope(key)}>{t(key)}{key === 'project' && data.context.projectName && ' · ' + data.context.projectName}
              <span>{count}</span></button>)}
          </div>}
          <div className="nsh-filter">
            <div className="nsh-search">
              <Icon name="search" size={14}/>
              <input ref={search} type="text" value={query} placeholder={t('search')} aria-label={t('search')} onChange={e => setQuery(e.target.value)}/>
              {query && <IconButton icon="close" label={t('clear')} onClick={() => { setQuery(''); search.current?.focus() }}/>}
            </div>
            <div className="nsh-chips" role="group" aria-label={t('category')}>
              <button type="button" className="nsh-chip" aria-pressed={category === ''} onClick={() => setCategory('')}>{t('allCategories')}</button>
              {SKILL_CATEGORIES.map(c => (
                <button key={c.id} type="button" className="nsh-chip" aria-pressed={category === c.id} onClick={() => setCategory(c.id)}>{c[lang]}</button>
              ))}
            </div>
          </div>
          <div className="nsh-list" id={tabsId + '-pane'} role="tabpanel" aria-labelledby={tabsId + '-' + tab}>
            {tab === 'reviews' ? (filtered && !reviews.length ? <p className="nsh-empty">{t('noMatches')}</p> : <ReviewList items={reviews} select={openReview} projectName={data.context.projectName}/>) :
              groupsFor(tab, matches).map(group => {
                const list = group.items.length ? group.items.map(s =>
                  <SkillCard key={s.id} skill={s} {...{ api, cite, toast, refresh }} open={() => select({ view: 'skill', id: s.id })} submit={() => select({ view: 'submit', id: s.id })}/>)
                  : <p className="nsh-empty">{t(filtered ? 'noMatches' : 'empty')}</p>
                if (group.key === 'project') return <div key={group.key} className="nsh-flat-list">{list}</div>
                return <Group key={group.key} kind={group.key} label={t(group.key)} count={group.items.length}>{list}</Group>
              })}
          </div>
          <footer className="nsh-footer">{t('footer')}</footer>
        </>}
      </>}
    </div>
    {drawerOpen && skill && data && (
      <div className="nsh-drawer-backdrop" onClick={e => { if (e.target === e.currentTarget) back() }}>
        <div className="nsh-drawer" role="dialog" aria-modal="true" aria-label={skill.name.replace(/-/g, ' ')}>
          <SkillDetailView key={skill.id + ':' + (data.context.projectSkillsDir ?? '')} {...{ skill, api, revision, back, cite, refresh, toast }} identity={data.identity}
            projectSkillsDir={data.context.projectSkillsDir}
            exportForLead={data.context.hasProjectSkillsDir && !data.identity.isProjectAdmin && !data.context.canSubmitProject}/>
        </div>
      </div>
    )}
    {visible && selected?.view === 'submit' && skill && data && <SubmitModal key={skill.id + ':' + (data.context.projectSkillsDir ?? '')} {...{ api, skill, revision, refresh, toast }} context={data.context} projectAdmin={data.identity.isProjectAdmin}
      chooseProject={() => { setTab('project'); select({ view: 'bind' }) }} close={back}/>}
    {visible && selected?.view === 'import' && data && <ImportModal key={data.context.projectSkillsDir ?? ''} {...{ api, refresh, toast }} context={data.context} close={back}
      projectTab={tab === 'project'} projectAdmin={data.identity.isProjectAdmin}/>}
  </section>
}
