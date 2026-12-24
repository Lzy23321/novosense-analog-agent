import { useState } from 'react'
import type { ImportRequest, SkillHubContextInfo } from '../shared/types'
import { readPackage, validPackage, type HubApi } from './api'
import { projectAccess } from './helpers'
import { useAction } from './hooks'
import { useLocale, type Key } from './locales'
import type { Toast } from './toast'
import { Modal, Notice, Progress } from './ui'

interface Props {
  api: HubApi; context: SkillHubContextInfo; close(): void; refresh(): void; toast: Toast
  projectTab: boolean; projectAdmin: boolean
}
export function ImportModal({ api, context, close, refresh, toast, projectTab, projectAdmin }: Props) {
  const { t } = useLocale()
  const access = projectAccess(context, projectAdmin)
  const [file, setFile] = useState<File>()
  const [choice, setChoice] = useState<ImportRequest['target']>(
    projectTab && access.publish ? 'project' : projectTab && access.submit ? 'project-submission' : 'global-personal')
  const targets: [ImportRequest['target'], Key][] = [['global-personal', 'global']]
  if (context.cwd) targets.push(['workspace-personal', 'workspace'])
  if (context.canSubmitCorporate) targets.push(['corporate-submission', 'importCorporate'])
  if (access.publish) targets.push(['project', 'projectPublish'])
  else if (access.submit) targets.push(['project-submission', 'importProject'])
  const target = targets.some(([value]) => value === choice) ? choice : undefined
  const disabled = !target || !file || !validPackage(file)
  const project = target === 'project' || target === 'project-submission'
  const action = useAction()
  const send = () => {
    if (disabled) return
    void action.run(async () => {
      await api.import({ target, filename: file.name, base64: await readPackage(file),
        projectSkillsDir: project ? context.projectSkillsDir : undefined })
      toast(target === 'project' ? 'projectPublished' : 'imported'); refresh(); close()
    })
  }
  return <Modal title={t('import')} close={close} busy={action.busy}><form className="nsh-form" onSubmit={e => { e.preventDefault(); send() }}>
    <label>{t('file')}<input type="file" accept=".tgz" disabled={action.busy} onChange={e => setFile(e.target.files?.[0])}/></label>
    {file && !validPackage(file) && <span className="nsh-bad">{t('badFile')}</span>}
    <label>{t('targetImport')}<select disabled={action.busy} value={target ?? ''} onChange={e => { action.clear(); setChoice(e.target.value as ImportRequest['target']) }}>
      {!target && <option disabled value="">{t('destinationChanged')}</option>}
      {targets.map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}</select></label>
    {project && <><strong>{context.projectName}</strong><code className="nsh-project-path" dir="ltr">{context.projectSkillsDir}</code></>}
    {target === 'project' && <p className="nsh-box nsh-warning">{t('projectUpgradeHint')}</p>}
    <Notice error={action.error} retry={send} disabled={disabled || action.busy}/>{action.busy && <Progress/>}
    <div className="nsh-actions"><button type="submit" className="nsh-btn nsh-primary" disabled={disabled || action.busy}>{t(target === 'project' ? 'projectPublish' : 'import')}</button></div>
  </form></Modal>
}
