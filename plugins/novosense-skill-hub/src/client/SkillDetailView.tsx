import { useCallback, useState } from 'react'
import { AUTHOR_SKILL_NAME, INDEX_SKILL_NAME, PROTECTED_SHARED_SKILLS } from '../shared/constants'
import type { SkillFileEntry, SkillHubIdentity, SkillSummary } from '../shared/types'
import { downloadSkill, type HubApi } from './api'
import { detailMetadata, isAdmin, isPersonal, submissionsFor } from './helpers'
import { useAction, useResource } from './hooks'
import { categoryName, useLocale } from './locales'
import { MarkdownSection, ReferenceFile } from './MarkdownSection'
import type { Toast } from './toast'
import { Back, Code, Icon, LintStrip, Modal, Notice, Progress, Skeleton, SubmissionBadge, Switch, Title } from './ui'

type SkillKey = Pick<SkillSummary, 'scope' | 'name'>
const confirmation = {
  delete: { message: 'deleteConfirm', submit: 'confirmDelete' },
  unpublish: { message: 'unpublishConfirm', submit: 'confirmUnpublish' },
  restore: { message: 'restoreConfirm', submit: 'restore' },
} as const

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
  skill: SkillSummary; exportForLead?: boolean; projectSkillsDir?: string; identity: SkillHubIdentity; api: HubApi; revision: number
  back(): void; cite(name: string): void; refresh(): void; toast: Toast
}
export function SkillDetailView({ skill, api, revision, identity, exportForLead, projectSkillsDir, back, cite, refresh, toast }: Props) {
  const { t, lang } = useLocale()
  const { scope, name } = skill
  const load = useCallback((signal: AbortSignal) => api.detail({ scope, name }, signal), [api, scope, name])
  const readFile = useCallback((path: string, signal: AbortSignal) => api.file({ scope, name }, path, signal), [api, scope, name])
  const detail = useResource(load, revision)
  const action = useAction()
  const [pendingConfirm, setPendingConfirm] = useState<{ choice: keyof typeof confirmation; projectDir?: string }>()
  const confirm = pendingConfirm && (scope !== 'project' || pendingConfirm.projectDir === projectSkillsDir)
    ? pendingConfirm.choice : undefined
  const prompt = (choice?: keyof typeof confirmation) => {
    action.clear()
    setPendingConfirm(choice ? { choice, projectDir: projectSkillsDir } : undefined)
  }
  const blocked = action.busy || detail.loading || !!detail.error
  const info = detail.data?.summary ?? skill
  const metadata = detailMetadata(info)
  const submissions = submissionsFor(skill.submissions || skill.submission ? skill : info)
  const personal = isPersonal(scope)
  const handoff = personal && exportForLead
  const exportLabel = t(handoff ? 'projectExport' : 'export')
  const manage = !personal && isAdmin(identity, scope)
  const protectedSkill = info.builtin || PROTECTED_SHARED_SKILLS.has(name)
  const tier = () => action.run(async () => {
    await api.tier({ name, tier: info.tier === 'core' ? 'catalog' : 'core' })
    toast('tierChanged'); refresh()
  })
  const applyConfirmed = () => action.run(async () => {
    if (!confirm || !pendingConfirm) return
    const targetProjectDir = scope === 'project' ? pendingConfirm.projectDir : undefined
    if (confirm === 'restore' && manage) {
      await api.restore({ scope, name, projectSkillsDir: targetProjectDir })
      toast('restored')
    } else if (confirm === 'delete' && personal) {
      await api.deletePersonal({ scope, name })
      toast('deleted')
      back()
    } else if (confirm === 'unpublish' && manage && !protectedSkill) {
      await api.unpublish({ scope, name, projectSkillsDir: targetProjectDir })
      toast('unpublished')
      back()
    }
    setPendingConfirm(undefined)
    refresh()
  })
  return <div className="nsh-view">
    <div className="nsh-drawer-bar"><Back onClick={back}/></div>
    <header className="nsh-detail-head nsh-skill-head">
      <div className="nsh-skill-heading">
        <h2><Title {...info}/></h2>
        <div className="nsh-skill-sub">
          <code>/{name}</code>
          {personal && submissions.map(item => <SubmissionBadge key={item.targetScope} submission={item} scoped={!!skill.submissions}/>)}
          {metadata.category && <span className="nsh-chip-tag">{categoryName(lang, metadata.category)}</span>}
          {metadata.version && <span className="nsh-chip-tag">{metadata.version}</span>}
        </div>
      </div>
      <div className="nsh-actions">
        <button type="button" className="nsh-tool-btn" title={t('citeToChat')} aria-label={t('citeToChat')} onClick={() => cite(name)}>
          <Icon name="cite" size={14}/><span>{t('cite')}</span>
        </button>
        <button type="button" className="nsh-tool-btn" title={exportLabel} aria-label={exportLabel} disabled={action.busy}
          onClick={() => action.run(async () => { await downloadSkill(api, skill); toast('exported') })}>
          <Icon name="export" size={14}/><span>{handoff ? exportLabel : t('exportShort')}</span>
        </button>
        {personal && <button type="button" className="nsh-tool-btn nsh-destructive" disabled={blocked || !detail.data}
          onClick={() => prompt('delete')}>{t('delete')}</button>}
      </div>
    </header>
    {submissions.map(submission => submission.status === 'rejected' && <section key={submission.targetScope} className="nsh-box nsh-danger">
      <h3>{t(submission.targetScope)} · {t('rejection')}</h3><p className="nsh-prose">{submission.rejectionNote}</p>
      <small>{t('reviewer')} · {submission.reviewer} {submission.reviewedAt && <time dateTime={submission.reviewedAt}>{new Date(submission.reviewedAt).toLocaleString(lang)}</time>}</small></section>)}
    <Notice error={detail.error} retry={detail.retry}/>{!confirm && <Notice error={action.error} retry={action.retry}/>}
    {action.busy && <Progress/>}{detail.loading && !detail.data && <Skeleton/>}
    {detail.data && <>
      <MarkdownSection heading={<h3>{t('markdown')}</h3>} body={detail.data.body} toast={toast}/>
      {!!detail.data.references.length && <section><h3>{t('references')}</h3>{detail.data.references.map(entry => <ReferenceFile key={entry.relPath} read={readFile} {...{ entry, revision, toast }}/>)}</section>}
      {!!detail.data.scripts.length && <section className="nsh-box nsh-warning"><div className="nsh-section-head"><h3>{t('scripts')}</h3><span className="nsh-caution">{t('scriptsFlag')}</span></div>{detail.data.scripts.map(entry => <div key={entry.relPath}><h4><code>{entry.relPath}</code></h4>
        {entry.content !== undefined ? <Code>{entry.content}</Code> : <FileText {...{ entry, api, skill, revision }}/>}</div>)}</section>}
      <LintStrip report={detail.data.lint}/>
      {manage && <section className="nsh-govern"><h3>{t('governance')}</h3>
        {scope === 'corporate' && <div className="nsh-line"><span>{t('setCore')}</span><Switch checked={info.tier === 'core'} label={t('setCore')} onChange={tier} disabled={info.locked || name === AUTHOR_SKILL_NAME || name === INDEX_SKILL_NAME || blocked}/></div>}
        {info.hasBackup && <button type="button" className="nsh-btn" disabled={blocked} onClick={() => prompt('restore')}>{t('restore')}</button>}
        {protectedSkill ? <p className="nsh-muted">{t('protectedSkill')}</p>
          : <button type="button" className="nsh-btn nsh-destructive" disabled={blocked} onClick={() => prompt('unpublish')}>{t('unpublish')}</button>}
      </section>}
    </>}
    {confirm && (personal || manage) && <Modal title={t(confirm)} close={() => prompt()} busy={action.busy}>
      <p>{t(scope === 'global-personal' ? 'global' : scope === 'workspace-personal' ? 'workspace' : scope)} · <code>/{name}</code></p>
      <p>{t(confirmation[confirm].message)}</p>
      <Notice error={action.error} retry={applyConfirmed} disabled={blocked}/>
      {action.busy && <Progress/>}
      <div className="nsh-actions">
        <button type="button" className="nsh-btn" disabled={action.busy} onClick={() => prompt()}>{t('cancel')}</button>
        <button type="button" className={'nsh-btn ' + (confirm === 'restore' ? 'nsh-primary' : 'nsh-destructive')}
          disabled={blocked} onClick={applyConfirmed}>{t(confirmation[confirm].submit)}</button>
      </div>
    </Modal>}
  </div>
}
