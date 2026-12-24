import { useCallback, useId, useMemo, useState } from 'react'
import { AUTHOR_SKILL_NAME, MAX_NOTE_CHARS } from '../shared/constants'
import type { CorporateTier, SharedTargetScope, SkillHubContextInfo, SkillHubSnapshot, SubmissionDetail, SubmissionSummary } from '../shared/types'
import type { HubApi } from './api'
import { isAdmin } from './helpers'
import { useAction, useResource } from './hooks'
import { categoryName, useLocale } from './locales'
import { MarkdownSection, ReferenceFile } from './MarkdownSection'
import type { Toast } from './toast'
import { Back, Code, LintStrip, Notice, Progress, Skeleton, TabStrip, Title } from './ui'

export function scriptReview(detail: SubmissionDetail) {
  const { submission, scripts } = detail
  const expected = new Set([...submission.scriptFiles, ...submission.lint.scriptFiles, ...scripts.map(file => file.relPath)])
  const required = submission.hasScripts || submission.lint.hasScripts || expected.size > 0
  const complete = !required || (scripts.length > 0 && [...expected].every(path => {
    const entry = scripts.find(file => file.relPath === path)
    return typeof entry?.content === 'string' && Array.from(entry.content).length >= entry.charCount
  }))
  // The acknowledgement applies only to the exact text displayed to the reviewer.
  const signature = JSON.stringify(scripts.map(file => [file.relPath, file.content]))
  return { required, complete, signature }
}

export type ReviewScope = 'reviewAll' | SharedTargetScope
export function reviewQueue(data: SkillHubSnapshot | undefined, scope: ReviewScope) {
  const allowed = (['corporate', 'project'] as const).filter(key => data && isAdmin(data.identity, key) &&
    (key === 'corporate' || !!data.context.projectSkillsDir))
  const pending = data?.pendingReviews.filter(item => item.status === 'pending' && allowed.includes(item.targetScope)) ?? []
  const filters = [
    { key: 'reviewAll' as const, count: pending.length },
    ...allowed.map(key => ({ key, count: pending.filter(item => item.targetScope === key).length })),
  ]
  const active = scope !== 'reviewAll' && allowed.includes(scope) ? scope : 'reviewAll'
  return { pending, filters, active }
}

export function ReviewList({ items, select, projectName }: { items: SubmissionSummary[]; select(item: SubmissionSummary): void; projectName?: string }) {
  const { t, lang } = useLocale()
  if (!items.length) return <p className="nsh-empty">{t('emptyReviews')}</p>
  return <div className="nsh-reviews">{items.map(item => <button className="nsh-review-card" key={item.targetScope + '/' + item.id} onClick={() => select(item)}>
    <Title title={item.title} name={item.targetName}/><span className="nsh-muted">{t('submitter')} · {item.submitter}</span>
    <span className="nsh-tags"><span>{t(item.targetScope)}{item.targetScope === 'project' && projectName && ' · ' + projectName}</span><span>{t(item.isUpgrade ? 'upgrade' : 'newEntry')}</span><span>{categoryName(lang, item.category)}</span>
      {item.hasScripts && <span className="nsh-caution">{t('scriptsFlag')}</span>}<span className={item.lint.ok ? 'nsh-good' : 'nsh-bad'}>{t(item.lint.ok ? 'lintPass' : 'lintFailed')}</span></span>
  </button>)}</div>
}

export function ReviewView({ item, context, api, revision, back, refresh, toast }: {
  item: SubmissionSummary; context: SkillHubContextInfo; api: HubApi; revision: number; back(): void; refresh(): void; toast: Toast
}) {
  const { t } = useLocale()
  const { id, targetScope } = item
  const projectSkillsDir = targetScope === 'project' ? context.projectSkillsDir : undefined
  const load = useCallback((signal: AbortSignal) => api.submission(id, targetScope, signal), [api, id, targetScope])
  const detail = useResource(load, revision)
  const versionId = useId()
  const [version, setVersion] = useState<'submittedVersion' | 'liveVersion'>('submittedVersion')
  const [checked, setChecked] = useState<string>()
  const coreOnly = item.targetName === AUTHOR_SKILL_NAME
  const [selectedTier, setTier] = useState<CorporateTier>()
  const tier = coreOnly ? 'core' : selectedTier ?? detail.data?.currentTier ?? 'catalog'
  const [reason, setReason] = useState('')
  const [operation, setOperation] = useState<'approve' | 'reject'>()
  const action = useAction()
  const data = detail.data
  const submitted = !data?.submission.isUpgrade || version === 'submittedVersion'
  const body = submitted ? data?.newBody : data?.currentBody
  const source = submitted ? data?.newRawMarkdown : data?.currentRawMarkdown
  const record = data?.submission ?? item
  const audit = useMemo(() => data && scriptReview(data), [data])
  const blocked = !data || action.busy || detail.loading || !!detail.error || record.status !== 'pending' ||
    record.targetScope !== targetScope || record.id !== id || (targetScope === 'project' && !projectSkillsDir)
  const approveDisabled = blocked || !record.lint.ok || record.lint.issues.some(i => i.severity === 'error') ||
    !audit || !audit.complete || (audit.required && checked !== audit.signature)
  const rejectDisabled = blocked || !reason.trim()
  function decide(decision: 'approve' | 'reject') {
    if (decision === 'approve' ? approveDisabled : rejectDisabled) return
    setOperation(decision)
    void action.run(async () => {
      if (decision === 'approve') {
        await api.approve({ id, targetScope, ...(targetScope === 'corporate' ? { tier: selectedTier } : { projectSkillsDir }) }); toast('published')
      } else {
        await api.reject({ id, targetScope, projectSkillsDir, reason: reason.trim() }); toast('returned')
      }
      back(); refresh()
    })
  }
  return <div className="nsh-view"><Back onClick={back}/><header className="nsh-detail-head"><h2><Title title={record.title} name={record.targetName} showCommand/></h2>
    <div className="nsh-tags"><span>{t(record.targetScope)}{projectSkillsDir && context.projectName && ' · ' + context.projectName}</span><span>{t(record.isUpgrade ? 'upgrade' : 'newEntry')}</span><span>{t('submitter')} · {record.submitter}</span></div>
    {projectSkillsDir && <code className="nsh-project-path" dir="ltr">{projectSkillsDir}</code>}</header>
    <Notice error={detail.error} retry={detail.retry}/>{detail.loading && !data && <Skeleton/>}
    {data && audit && <>
      {audit.required && <section className="nsh-box nsh-warning"><h3>{t('scriptsFlag')}</h3>
        {data.scripts.map(file => <div key={file.relPath}><h4><code>{file.relPath}</code></h4>{typeof file.content === 'string' && <Code>{file.content}</Code>}</div>)}
        {!audit.complete && <Notice error="missingScripts" retry={detail.retry}/>}
        <label className="nsh-check"><input type="checkbox" checked={audit.complete && checked === audit.signature} disabled={!audit.complete || blocked}
          onChange={e => setChecked(e.target.checked ? audit.signature : undefined)}/>{t('checked')}</label></section>}
      {record.note && <section><h3>{t('note')}</h3><p className="nsh-prose">{record.note}</p></section>}
      {record.isUpgrade && <TabStrip<typeof version> id={versionId} label={t('version')} active={version} select={setVersion}
        items={[{ key: 'submittedVersion', label: t('submittedVersion') }, { key: 'liveVersion', label: t('liveVersion') }]}/>}
      <div role={record.isUpgrade ? 'tabpanel' : undefined} id={versionId + '-pane'}
        aria-labelledby={record.isUpgrade ? versionId + '-' + version : undefined}>
        {source !== undefined
          ? <MarkdownSection heading={<h3>{t('markdown')}</h3>} body={body ?? source} source={source} toast={toast}/>
          : <Notice error="reviewMissing" retry={detail.retry}/>}
      </div>
      {submitted && data.references.length > 0 && <section><h3>{t('references')}</h3>
        {data.references.map(entry => <ReferenceFile key={entry.relPath} {...{ entry, revision, toast }}/>)}</section>}
      <LintStrip report={record.lint}/>
      <section className="nsh-form nsh-govern">{targetScope === 'corporate' && <label>{t('tier')}<select value={tier} disabled={blocked || coreOnly} onChange={e => setTier(e.target.value as CorporateTier)}>
        <option value="catalog">{t('tierCatalog')}</option><option value="core">{t('setCore')}</option></select></label>}
        <label><span className="nsh-line">{t('reason')}<small>{Array.from(reason).length}/{MAX_NOTE_CHARS}</small></span>
          <textarea rows={2} value={reason} onChange={e => setReason(Array.from(e.target.value).slice(0, MAX_NOTE_CHARS).join(''))}/></label>
        <Notice error={action.error} retry={() => operation && decide(operation)} disabled={operation === 'approve' ? approveDisabled : rejectDisabled}/>
        {action.busy && <Progress/>}<div className="nsh-actions"><button className="nsh-btn" disabled={rejectDisabled} onClick={() => decide('reject')}>{t('reject')}</button>
          <button className="nsh-btn nsh-primary" disabled={approveDisabled} onClick={() => decide('approve')}>{t('approve')}</button></div>
      </section>
    </>}
  </div>
}
