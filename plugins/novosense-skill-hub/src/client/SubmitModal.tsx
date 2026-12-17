import { useCallback, useState } from 'react'
import { CORPORATE_PREFIX, MAX_NOTE_CHARS, SKILL_NAME_RE, type SkillCategoryId } from '../shared/constants'
import type { SharedTargetScope, SkillHubContextInfo, SkillSummary } from '../shared/types'
import { downloadSkill, type HubApi } from './api'
import { isPersonal } from './helpers'
import { useAction, useResource } from './hooks'
import { useLocale } from './locales'
import type { Toast } from './toast'
import { Categories, LintStrip, Modal, Notice, Progress, Skeleton } from './ui'

interface Props {
  api: HubApi; skill: SkillSummary; context: SkillHubContextInfo; projectAdmin: boolean; revision: number
  close(): void; refresh(): void; toast: Toast
}
const targetNameFor = (name: string, scope: SharedTargetScope) => (scope === 'corporate' ? CORPORATE_PREFIX : '') + name.replace(/^ns-/, '')
export function SubmitModal({ api, skill, context, projectAdmin, revision, close, refresh, toast }: Props) {
  const { t } = useLocale()
  const corporate = context.canSubmitCorporate
  const project = context.hasProjectSkillsDir && (projectAdmin || context.canSubmitProject)
  const [choice, setChoice] = useState<SharedTargetScope>(corporate ? 'corporate' : 'project')
  const target: SharedTargetScope = choice === 'corporate' && corporate || !project ? 'corporate' : 'project'
  const [names, setNames] = useState({ corporate: targetNameFor(skill.name, 'corporate'), project: targetNameFor(skill.name, 'project') })
  const [category, setCategory] = useState<SkillCategoryId>(skill.category)
  const [note, setNote] = useState('')
  const { scope, name } = skill
  const load = useCallback((signal: AbortSignal) => api.detail({ scope, name }, signal), [api, scope, name])
  const detail = useResource(load, revision)
  const action = useAction()
  const report = detail.data?.lint
  const targetName = names[target].trim()
  const nameIssue = targetName.length > 200 || !SKILL_NAME_RE.test(targetName) ? 'invalidName' :
    target === 'corporate' && !targetName.startsWith(CORPORATE_PREFIX) ? 'corporateName' :
    target === 'project' && targetName.startsWith(CORPORATE_PREFIX) ? 'personalName' : undefined
  const direct = target === 'project' && projectAdmin
  const offline = !corporate && !project
  const lintBlocked = report && (!report.ok || report.issues.some(issue => issue.severity === 'error'))
  const blocked = action.busy || detail.loading || !!detail.error || !report || !!lintBlocked || (!offline && !!nameIssue)
  const send = () => {
    if (blocked) return
    void action.run(async () => {
      if (offline) { await downloadSkill(api, skill); toast('exported') }
      else if (isPersonal(scope)) {
        if (direct) {
          await api.publishProject({ sourceScope: scope, name, targetName, category, projectSkillsDir: context.projectSkillsDir })
          toast('projectPublished')
        } else {
          await api.submit({ sourceScope: scope, name, targetScope: target, targetName, category, note: note.trim() })
          toast('submitted')
        }
        refresh()
      }
      close()
    })
  }
  return <Modal title={t('submit')} close={close} busy={action.busy}><form className="nsh-form" onSubmit={e => { e.preventDefault(); send() }}>
    <code>{name}</code>
    {offline ? <p>{t('offline')}</p> : <>
      <label>{t('target')}<select disabled={action.busy} value={target} onChange={e => setChoice(e.target.value as SharedTargetScope)}>{corporate && <option value="corporate">{t('corporate')}</option>}{project && <option value="project">{t(projectAdmin ? 'projectPublish' : 'project')}</option>}</select></label>
      <label>{t('targetName')}<input required disabled={action.busy} value={names[target]} onChange={e => setNames({ ...names, [target]: e.target.value })} aria-invalid={!!nameIssue} autoCapitalize="none" spellCheck={false}/></label>
      {nameIssue && <span className="nsh-bad">{t(nameIssue)}</span>}
      <label>{t('category')}<select disabled={action.busy} value={category} onChange={e => setCategory(e.target.value as SkillCategoryId)}><Categories/></select></label>
      {direct ? <><p>{t('projectUpgradeHint')}</p><code className="nsh-project-path">{context.projectSkillsDir}</code></> :
      <label><span className="nsh-line">{t('note')}<small>{Array.from(note).length}/{MAX_NOTE_CHARS}</small></span><textarea disabled={action.busy} rows={3} value={note} onChange={e => setNote(Array.from(e.target.value).slice(0, MAX_NOTE_CHARS).join(''))}/></label>}
    </>}
    <Notice error={detail.error} retry={detail.retry}/>{detail.loading && !report && <Skeleton/>}{report && <LintStrip report={report}/>}
    {lintBlocked && <p className="nsh-bad">{t(offline ? 'offlineLintBlocked' : 'lintBlocked')}</p>}
    <Notice error={action.error} retry={send} disabled={!!blocked}/>{action.busy && <Progress/>}
    <div className="nsh-actions"><button type="submit" className="nsh-btn nsh-primary" disabled={!!blocked}>{t(offline ? 'offlineExport' : direct ? 'projectPublish' : 'submit')}</button></div>
  </form></Modal>
}
