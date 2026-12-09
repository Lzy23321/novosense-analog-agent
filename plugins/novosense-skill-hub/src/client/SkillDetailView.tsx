import { useCallback, useState } from 'react'
import { AUTHOR_SKILL_NAME, INDEX_SKILL_NAME } from '../shared/constants'
import type { SkillFileEntry, SkillHubIdentity, SkillSummary } from '../shared/types'
import { downloadSkill, type HubApi } from './api'
import { detailMetadata, isAdmin } from './helpers'
import { useAction, useResource } from './hooks'
import { categoryName, useLocale } from './locales'
import { MarkdownSection, ReferenceFile } from './MarkdownSection'
import type { Toast } from './toast'
import { Back, Code, Icon, IconButton, LintStrip, Modal, Notice, Progress, Skeleton, Switch, Title } from './ui'

type SkillKey = Pick<SkillSummary, 'scope' | 'name'>
function FileText({ api, skill, entry, revision }: { api: HubApi; skill: SkillKey; entry: SkillFileEntry; revision: number }) {
  const { scope, name } = skill
  const { t } = useLocale()
  const load = useCallback((signal: AbortSignal) => api.file({ scope, name }, entry.relPath, signal), [api, scope, name, entry.relPath])
  const file = useResource(load, revision)
  return <><Notice error={file.error} retry={file.retry}/>{file.data ? <>
    <Code>{file.data.content}</Code>{file.data.truncated && <p className="nsh-muted">{t('truncated')}</p>}
  </> : file.loading && <Skeleton/>}</>
}
interface Props {
  skill: SkillSummary; identity: SkillHubIdentity; api: HubApi; revision: number
  back(): void; cite(name: string): void; refresh(): void; toast: Toast
}
export function SkillDetailView({ skill, api, revision, identity, back, cite, refresh, toast }: Props) {
  const { t, lang } = useLocale()
  const { scope, name } = skill
  const load = useCallback((signal: AbortSignal) => api.detail({ scope, name }, signal), [api, scope, name])
  const readFile = useCallback((path: string, signal: AbortSignal) => api.file({ scope, name }, path, signal), [api, scope, name])
  const detail = useResource(load, revision)
  const action = useAction()
  const [confirm, setConfirm] = useState(false)
  const info = detail.data?.summary ?? skill
  const metadata = detailMetadata(info)
  const submission = info.submission ?? skill.submission
  const manage = (scope === 'corporate' || scope === 'project') && isAdmin(identity, scope)
  const tier = () => action.run(async () => {
    await api.tier({ name, tier: info.tier === 'core' ? 'catalog' : 'core' })
    toast('tierChanged'); refresh()
  })
  const restore = () => action.run(async () => {
    if (scope !== 'corporate' && scope !== 'project') return
    await api.restore({ scope, name }); setConfirm(false); toast('restored'); refresh()
  })
  return <div className="nsh-view">
    <div className="nsh-drawer-bar"><Back onClick={back}/></div>
    <header className="nsh-detail-head nsh-skill-head">
      <div className="nsh-skill-heading">
        <h2><Title {...info}/></h2>
        <div className="nsh-skill-sub">
          <code>/{name}</code>
          {metadata.category && <span className="nsh-chip-tag">{categoryName(lang, metadata.category)}</span>}
          {metadata.version && <span className="nsh-chip-tag">{metadata.version}</span>}
        </div>
      </div>
      <div className="nsh-actions">
        <button type="button" className="nsh-tool-btn" title={t('citeToChat')} aria-label={t('citeToChat')} onClick={() => cite(name)}>
          <Icon name="cite" size={14}/><span>{t('cite')}</span>
        </button>
        <button type="button" className="nsh-tool-btn" title={t('export')} aria-label={t('export')} disabled={action.busy}
          onClick={() => action.run(async () => { await downloadSkill(api, skill); toast('exported') })}>
          <Icon name="export" size={14}/><span>{t('exportShort')}</span>
        </button>
      </div>
    </header>
    {submission?.status === 'rejected' && <section className="nsh-box nsh-danger"><h3>{t('rejection')}</h3><p className="nsh-prose">{submission.rejectionNote}</p>
      <small>{t('reviewer')} · {submission.reviewer} {submission.reviewedAt && <time dateTime={submission.reviewedAt}>{new Date(submission.reviewedAt).toLocaleString(lang)}</time>}</small></section>}
    <Notice error={detail.error} retry={detail.retry}/>{!confirm && <Notice error={action.error} retry={action.retry}/>}
    {action.busy && <Progress/>}{detail.loading && !detail.data && <Skeleton/>}
    {detail.data && <>
      <MarkdownSection heading={<h3>{t('markdown')}</h3>} body={detail.data.body} toast={toast}/>
      {!!detail.data.references.length && <section><h3>{t('references')}</h3>{detail.data.references.map(entry => <ReferenceFile key={entry.relPath} read={readFile} {...{ entry, revision, toast }}/>)}</section>}
      {!!detail.data.scripts.length && <section className="nsh-box nsh-warning"><div className="nsh-section-head"><h3>{t('scripts')}</h3><span className="nsh-caution">{t('scriptsFlag')}</span></div>{detail.data.scripts.map(entry => <div key={entry.relPath}><h4><code>{entry.relPath}</code></h4>
        {entry.content !== undefined ? <Code>{entry.content}</Code> : <FileText {...{ entry, api, skill, revision }}/>}</div>)}</section>}
      <LintStrip report={detail.data.lint}/>
      {manage && (scope === 'corporate' || info.hasBackup) && <section className="nsh-govern"><h3>{t('governance')}</h3>
        {scope === 'corporate' && <div className="nsh-line"><span>{t('setCore')}</span><Switch checked={info.tier === 'core'} label={t('setCore')} onChange={tier} disabled={info.locked || name === AUTHOR_SKILL_NAME || name === INDEX_SKILL_NAME || action.busy || detail.loading || !!detail.error}/></div>}
        {info.hasBackup && <button className="nsh-btn" disabled={action.busy || detail.loading || !!detail.error} onClick={() => { action.clear(); setConfirm(true) }}>{t('restore')}</button>}
      </section>}
    </>}
    {confirm && <Modal title={t('restore')} close={() => { action.clear(); setConfirm(false) }} busy={action.busy}><p>{t('restoreConfirm')}</p><Notice error={action.error} retry={restore}/>
      <div className="nsh-actions"><button className="nsh-btn" disabled={action.busy} onClick={() => { action.clear(); setConfirm(false) }}>{t('cancel')}</button><button className="nsh-btn nsh-primary" disabled={action.busy} onClick={restore}>{t('restore')}</button></div></Modal>}
  </div>
}
