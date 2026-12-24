import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { createApi, downloadSkill, RequestError } from '../src/client/api'
import { ImportModal } from '../src/client/ImportModal'
import { ProjectBar } from '../src/client/ProjectBar'
import { reviewQueue, ReviewView } from '../src/client/ReviewView'
import { SubmitModal } from '../src/client/SubmitModal'
import { Notice } from '../src/client/ui'
import type { SkillHubContextInfo, SkillSummary, SubmissionSummary } from '../src/shared/types'

// Retain each hook's state across explicit renders, so retries and edits use the latest form.
let cursor = 0
let state: unknown[] = []
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = cursor++
    if (!(index in state)) state[index] = initial
    return [state[index], (next: unknown) => { state[index] = next }]
  },
  useRef: (current: unknown) => ({ current }),
  useId: () => 'id',
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useSyncExternalStore: () => 'zh',
}))
vi.mock('../src/client/api', async original => ({
  ...await original<typeof import('../src/client/api')>(),
  downloadSkill: vi.fn(),
  readPackage: async () => 'YQ==',
}))
vi.mock('../src/client/hooks', async original => ({
  ...await original<typeof import('../src/client/hooks')>(),
  useResource: () => ({ data: { lint, submission: item, scripts: [], references: [], newRawMarkdown: 'body' } }),
}))
beforeEach(() => { state = []; vi.clearAllMocks() })
function elements(node: ReactNode): ReactElement[] {
  return Children.toArray(node).flatMap(child => isValidElement<{ children?: ReactNode }>(child)
    ? [child, ...elements(child.props.children)] : [])
}
function render(component: () => ReactNode) {
  const view = () => { cursor = 0; return elements(component()) }
  const button = (label: string) => view().find(el => el.type === 'button' && el.props.children === label)!
  const submit = () => view().find(el => el.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
  return { view, button, submit }
}
const projectSkillsDir = '/proj/a/novalab/skills'
const context: SkillHubContextInfo = {
  cwd: '/workspace', projectSkillsDir, projectName: 'analog-a', projectSource: 'auto', hasProjectSkillsDir: true,
  projectDisabled: false, projectOverride: false, projectEmptyReadOnly: false, canSubmitCorporate: true,
  canSubmitProject: true, projectInbox: 'ready',
}
const lint = { ok: true, hasScripts: false, scriptFiles: [], referenceFiles: [], issues: [], descriptionLength: 5, bodyLength: 40 }
const skill: SkillSummary = {
  scope: 'global-personal', id: 's', name: 'bias', category: 'other', description: '', author: '', version: '1', tier: 'direct',
  enabled: true, hasBackup: false, refCount: 0, scriptCount: 0, hasScripts: false, sourcePath: '',
}
const item: SubmissionSummary = {
  id: 'a', targetScope: 'project', targetName: 'bias', sourceName: 'bias', submitter: 'user', status: 'pending',
  description: '', category: 'other', note: '', isUpgrade: false, hasScripts: false, scriptFiles: [], lint, submittedAt: '',
}
function props(changes: Partial<SkillHubContextInfo> = {}) {
  const api = { ...createApi({ cwd: context.cwd, sessionId: 's' }), submit: vi.fn(), publishProject: vi.fn(),
    initializeProject: vi.fn(), approve: vi.fn(), reject: vi.fn(), import: vi.fn() }
  return { api, skill, context: { ...context, ...changes }, toast: vi.fn(), refresh: vi.fn(), close: vi.fn(),
    back: vi.fn(), chooseProject: vi.fn(), revision: 0, projectAdmin: false }
}

it.each([false, true])('公司和项目并列，按负责人身份 %s 直接发布或送审，并绑定实际路径', projectAdmin => {
  const p = props()
  const { view, button, submit } = render(() => SubmitModal({ ...p, projectAdmin }))
  const radios = view().filter(el => el.props.type === 'radio')
  expect(radios.map(el => el.props.value)).toEqual(['corporate', 'project'])
  expect(view().map(el => el.props.children)).toEqual(expect.arrayContaining(['analog-a', projectSkillsDir]))
  radios[1].props.onChange()
  expect(button(projectAdmin ? '发布到项目共享' : '提报到项目共享').props.disabled).toBe(false)
  expect(view().some(el => el.type === 'p' && String(el.props.children).includes('同名技能会被替换'))).toBe(projectAdmin)
  submit()
  expect(p.api[projectAdmin ? 'publishProject' : 'submit']).toHaveBeenCalledExactlyOnceWith({
    sourceScope: 'global-personal', name: 'bias', category: 'other', targetName: 'bias', projectSkillsDir,
    ...(!projectAdmin && { targetScope: 'project', note: '' }),
  })
  expect(p.api[projectAdmin ? 'submit' : 'publishProject']).not.toHaveBeenCalled()
})
it('无项目时可打开原有绑定入口，公司可提报时也可单独导出', () => {
  const p = props({ projectInbox: 'unlinked', hasProjectSkillsDir: false, projectSkillsDir: undefined, projectName: undefined })
  const { view, button } = render(() => SubmitModal(p))
  expect(view().filter(el => el.props.type === 'radio').map(el => el.props.disabled)).toEqual([false, true])
  button('选择项目路径').props.onClick()
  expect(p.chooseProject).toHaveBeenCalledOnce()
  button('导出 .novosense-skill.tgz').props.onClick()
  expect(downloadSkill).toHaveBeenCalledWith(p.api, skill)
  expect(p.api.submit).not.toHaveBeenCalled()
})
it.each([
  ['unsafe', '权限、属组或配置异常'], ['uninitialized', '尚未初始化'], ['readonly', '无投递权限'],
] as const)('两种目标都不可用时保留禁用原因和离线导出 %s', (projectInbox, reason) => {
  const p = props({ projectInbox, canSubmitCorporate: false, canSubmitProject: false })
  const { view, button } = render(() => SubmitModal(p))
  expect(view().filter(el => el.props.type === 'radio').map(el => el.props.disabled)).toEqual([true, true])
  expect(view().map(el => el.props.children)).toEqual(expect.arrayContaining([expect.stringContaining(reason), expect.stringContaining('公司提报箱')]))
  expect(button('导出 .novosense-skill.tgz').props.disabled).toBe(false)
})
it('仅负责人可初始化，先确认目录，失败可就地重试', async () => {
  const p = props({ projectInbox: 'uninitialized', canSubmitProject: false })
  let writable = false
  const { view, button } = render(() => ProjectBar({ ...p, writable }))
  expect(button('初始化项目提报箱')).toBeUndefined()
  writable = true
  p.api.initializeProject.mockRejectedValueOnce(new RequestError('denied'))
  button('初始化项目提报箱').props.onClick()
  expect(p.api.initializeProject).not.toHaveBeenCalled()
  await button('确认初始化').props.onClick()
  const failure = view().find(el => el.type === Notice && el.props.error === 'projectInitializeDenied')!
  expect(p.refresh).not.toHaveBeenCalled()
  await failure.props.retry()
  expect(p.api.initializeProject.mock.calls).toEqual([[{ projectSkillsDir }], [{ projectSkillsDir }]])
  expect(p.toast).toHaveBeenCalledWith('projectInitialized')
  expect(p.refresh).toHaveBeenCalledOnce()
})
it('切换项目时旧的初始化确认失效，异常目录不允许初始化', () => {
  const p = props({ projectInbox: 'uninitialized', canSubmitProject: false })
  const { button } = render(() => ProjectBar({ ...p, writable: true }))
  button('初始化项目提报箱').props.onClick()
  p.context.projectSkillsDir = '/proj/b/skills'
  expect(button('确认初始化')).toBeUndefined()
  p.context.projectInbox = 'unsafe'
  expect(button('初始化项目提报箱')).toBeUndefined()
})
it.each([true, false])('项目导入携带目录，负责人 %s 决定导入目标', async projectAdmin => {
  const p = props()
  const { view, submit } = render(() => ImportModal({ ...p, projectAdmin, projectTab: true }))
  view().find(el => el.props.type === 'file')!.props.onChange({ target: { files: [{ name: 'a.tgz', size: 100 }] } })
  submit()
  await Promise.resolve()
  expect(p.api.import).toHaveBeenCalledExactlyOnceWith({
    target: projectAdmin ? 'project' : 'project-submission', filename: 'a.tgz', base64: 'YQ==', projectSkillsDir,
  })
})
it('审核范围按权限统计待审数量，撤销权限后回到全部', () => {
  const identity = { username: 'u', uid: 1, isCorporateAdmin: true, isProjectAdmin: true, canWriteCorporate: true, canWriteProject: true }
  const corporate = { ...item, targetScope: 'corporate' as const }
  const data = { revision: 0, context, identity, skills: [], pendingReviews: [item, corporate, { ...item, status: 'approved' as const }] }
  expect(reviewQueue(data, 'project')).toEqual({
    pending: [item, corporate], active: 'project',
    filters: [{ key: 'reviewAll', count: 2 }, { key: 'corporate', count: 1 }, { key: 'project', count: 1 }],
  })
  identity.isProjectAdmin = false
  expect(reviewQueue(data, 'project')).toEqual({
    pending: [corporate], active: 'reviewAll', filters: [{ key: 'reviewAll', count: 1 }, { key: 'corporate', count: 1 }],
  })
})
it.each(['approve', 'reject'] as const)('项目审核 %s 携带所展示的目录', decision => {
  const p = props()
  const { view, button } = render(() => ReviewView({ ...p, item }))
  expect(view().some(el => el.props.children === projectSkillsDir)).toBe(true)
  if (decision === 'reject') view().find(el => el.type === 'textarea')!.props.onChange({ target: { value: '修改' } })
  button(decision === 'approve' ? '批准发布' : '退回修改').props.onClick()
  expect(p.api[decision]).toHaveBeenCalledExactlyOnceWith({
    id: item.id, targetScope: 'project', projectSkillsDir, ...(decision === 'reject' && { reason: '修改' }),
  })
})

it('失去项目权限后不把已选择的包改投个人目录', () => {
  const p = props()
  const { view, submit } = render(() => ImportModal({ ...p, projectTab: true }))
  view().find(el => el.props.type === 'file')!.props.onChange({ target: { files: [{ name: 'a.tgz', size: 100 }] } })
  p.context.canSubmitProject = false
  p.context.projectInbox = 'readonly'
  expect(view().find(el => el.type === 'select')!.props.value).toBe('')
  expect(view().find(el => el.props.type === 'submit')!.props.disabled).toBe(true)
  submit()
  expect(p.api.import).not.toHaveBeenCalled()
})
