import { useCallback, useState } from 'react'
import { CORPORATE_PREFIX, MAX_NOTE_CHARS, SKILL_NAME_RE, type SkillCategoryId } from '../shared/constants'
import type { SharedTargetScope, SkillHubContextInfo, SkillSummary } from '../shared/types'
import { downloadSkill, type HubApi } from './api'
import { isPersonal, projectAccess } from './helpers'
import { useAction, useResource } from './hooks'
import { useLocale } from './locales'
import type { Toast } from './toast'
import { Categories, LintStrip, Modal, Notice, Progress, Skeleton } from './ui'

interface Props {
  api: HubApi; skill: SkillSummary; context: SkillHubContextInfo; projectAdmin: boolean; revision: number
  close(): void; refresh(): void; toast: Toast; chooseProject(): void
}
const targetNameFor = (name: string, scope: SharedTargetScope) => (scope === 'corporate' ? CORPORATE_PREFIX : '') + name.replace(/^ns-/, '')
export function SubmitModal({ api, skill, context, projectAdmin, revision, close, refresh, toast, chooseProject }: Props) {
  const { t } = useLocale()
  const { canSubmitCorporate: corporate, projectSkillsDir, projectName } = context
  const access = projectAccess(context, projectAdmin)
  const project = access.publish || access.submit
  const [target, setTarget] = useState<SharedTargetScope>(corporate ? 'corporate' : 'project')
  const [names, setNames] = useState({ corporate: targetNameFor(skill.name, 'corporate'), project: targetNameFor(skill.name, 'project') })
  const [category, setCategory] = useState<SkillCategoryId>(skill.category)
  const [note, setNote] = useState('')
  const [exporting, setExporting] = useState(false)
  const { scope, name } = skill
  const load = useCallback((signal: AbortSignal) => api.detail({ scope, name }, signal), [api, scope, name])
  const detail = useResource(load, revision)
  const action = useAction()
  const report = detail.data?.lint
  const targetName = names[target].trim()
  const nameIssue = targetName.length > 200 || !SKILL_NAME_RE.test(targetName) ? 'invalidName' :
    target === 'corporate' && !targetName.startsWith(CORPORATE_PREFIX) ? 'corporateName' :
    target === 'project' && targetName.startsWith(CORPORATE_PREFIX) ? 'personalName' : undefined
  const direct = target === 'project' && access.publish
  const available = target === 'corporate' ? corporate : project
  const offline = !corporate && !project
  const lintBlocked = report && (!report.ok || report.issues.some(issue => issue.severity === 'error'))
  const exportBlocked = action.busy || detail.loading || !!detail.error || !report || !!lintBlocked
  const blocked = exportBlocked || !available || !!nameIssue
  const send = (download: boolean) => {
    if (download ? exportBlocked : blocked) return
    setExporting(download)
    void action.run(async () => {
      if (download) { await downloadSkill(api, skill); toast('exported') }
      else if (isPersonal(scope)) {
        if (direct) {
          await api.publishProject({ sourceScope: scope, name, targetName, category, projectSkillsDir })
          toast('projectPublished')
        } else {
          await api.submit({ sourceScope: scope, name, targetScope: target, targetName, category, note: note.trim(),
            ...(target === 'project' && { projectSkillsDir }) })
          toast('submitted')
        }
        refresh()
      }
      close()
    })
  }
  const choose = (scope: SharedTargetScope) => { action.clear(); setTarget(scope) }
  return <Modal title={t('submit')} close={close} busy={action.busy}><form className="nsh-form" onSubmit={e => { e.preventDefault(); send(false) }}>
    <code>{name}</code>
    <fieldset className="nsh-targets" disabled={action.busy}>
      <legend>{t('target')}</legend>
      <div className="nsh-target-options">
        <label className="nsh-target">
          <span><input type="radio" name="target" value="corporate" disabled={!corporate} checked={corporate && target === 'corporate'} onChange={() => choose('corporate')}/>{t('corporate')}</span>
          <small>{t(corporate ? 'importCorporate' : 'corporateUnavailable')}</small>
        </label>
        <label className="nsh-target">
          <span><input type="radio" name="target" value="project" disabled={!project} checked={project && target === 'project'} onChange={() => choose('project')}/>{t('project')}</span>
          {access.linked && projectName && <strong>{projectName}</strong>}
          <small>{t(access.publish ? 'projectPublish' : access.reason ?? 'importProject')}</small>
        </label>
      </div>
      {access.linked ? <div className="nsh-muted">{t('projectFolder')} <code className="nsh-project-path" dir="ltr">{projectSkillsDir}</code></div>
        : context.projectOverride ? <p className="nsh-muted">{t('projectOverride')}</p>
        : <button className="nsh-btn" type="button" onClick={chooseProject}>{t('projectSet')}</button>}
    </fieldset>
    {!available && !offline && <p role="status">{t('submissionTargetChanged')}</p>}
    {offline && <p>{t('offline')}</p>}
    {available && <>
      <label>{t('targetName')}<input required disabled={action.busy} value={names[target]} onChange={e => setNames({ ...names, [target]: e.target.value })} aria-invalid={!!nameIssue} autoCapitalize="none" spellCheck={false}/></label>
      {nameIssue && <span className="nsh-bad">{t(nameIssue)}</span>}
      <label>{t('category')}<select disabled={action.busy} value={category} onChange={e => setCategory(e.target.value as SkillCategoryId)}><Categories/></select></label>
      {direct ? <p className="nsh-box nsh-warning">{t('projectUpgradeHint')}</p> :
      <label><span className="nsh-line">{t('note')}<small>{Array.from(note).length}/{MAX_NOTE_CHARS}</small></span><textarea disabled={action.busy} rows={3} value={note} onChange={e => setNote(Array.from(e.target.value).slice(0, MAX_NOTE_CHARS).join(''))}/></label>}
    </>}
    <Notice error={detail.error} retry={detail.retry}/>{detail.loading && !report && <Skeleton/>}{report && <LintStrip report={report}/>}
    {lintBlocked && <p className="nsh-bad">{t(offline ? 'offlineLintBlocked' : 'lintBlocked')}</p>}
    <Notice error={action.error} retry={() => send(exporting)} disabled={exporting ? exportBlocked : blocked}/>{action.busy && <Progress/>}
    <div className="nsh-actions">
      <button type="button" className={offline ? 'nsh-btn nsh-primary' : 'nsh-btn'} disabled={exportBlocked} onClick={() => send(true)}>{t('offlineExport')}</button>
      {available && <button type="submit" className="nsh-btn nsh-primary" disabled={blocked}>{t(direct ? 'projectPublish' : target === 'project' ? 'projectSubmit' : 'submit')}</button>}
    </div>
  </form></Modal>
}
