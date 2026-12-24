import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { SkillDetailView } from '../src/client/SkillDetailView'
import { createApi } from '../src/client/api'
import { Modal, SubmissionBadge } from '../src/client/ui'
import type { SkillScope, SkillSummary } from '../src/shared/types'

// Exercise the detail component's action handlers without a browser or a live Host.
let choice: string | undefined
let skill: SkillSummary
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState: () => [choice, (next?: string) => { choice = next }],
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: () => 'zh',
}))
vi.mock('../src/client/hooks', () => ({
  useResource: () => ({ data: { summary: skill, body: '', scripts: [], references: [] } }),
  useAction: () => ({ clear: vi.fn(), run: (fn: () => Promise<void>) => fn() }),
}))
beforeEach(() => { choice = undefined })
function elements(node: ReactNode): ReactElement[] {
  return Children.toArray(node).flatMap(child => isValidElement<{ children?: ReactNode }>(child)
    ? [child, ...elements(child.props.children)] : [])
}
function details(scope: SkillScope, name: string, admin: boolean, projectSkillsDir?: string) {
  skill = {
    id: scope + ':' + name, name, scope, tier: 'direct', description: '', version: '1', category: 'eda-tool',
    enabled: false, hasBackup: false, author: '', refCount: 0, scriptCount: 0, hasScripts: false, sourcePath: '',
  }
  const identity = { username: 'user', uid: 1, isCorporateAdmin: admin, isProjectAdmin: admin, canWriteCorporate: admin, canWriteProject: admin }
  const api = { ...createApi({ sessionId: 's' }), deletePersonal: vi.fn(), unpublish: vi.fn() }
  const back = vi.fn(), refresh = vi.fn(), toast = vi.fn()
  let currentProjectDir = projectSkillsDir
  const view = () => elements(SkillDetailView({ api, skill, identity, projectSkillsDir: currentProjectDir, revision: 1, cite: vi.fn(), back, refresh, toast }))
  const button = (text: string) => view().find(el => el.type === 'button' && el.props.children === text)
  const setProjectDir = (next?: string) => { currentProjectDir = next }
  return { api, view, button, back, refresh, toast, setProjectDir }
}

it.each([
  ['global-personal', 'bias', '删除', '确认删除', 'deletePersonal', 'deleted'],
  ['workspace-personal', 'bias', '删除', '确认删除', 'deletePersonal', 'deleted'],
  ['corporate', 'ns-bias', '下线并移除', '确认下线并移除', 'unpublish', 'unpublished'],
  ['project', 'bias', '下线并移除', '确认下线并移除', 'unpublish', 'unpublished'],
] as const)('%s 的危险操作显示技能名，允许取消，确认后才发送请求并刷新列表', async (scope, name, open, confirm, method, success) => {
  const { api, view, button, back, refresh, toast } = details(scope, name, method === 'unpublish')
  expect(button(confirm)).toBeUndefined()
  button(open)!.props.onClick()
  const dialog = view().find(el => el.type === Modal)!
  expect(dialog.props.title).toBe(open)
  const contents = elements(dialog.props.children)
  expect(contents.find(el => el.type === 'code')?.props.children.join('')).toBe('/' + name)
  expect(contents.some(el => el.type === 'p' && String(el.props.children).includes(method === 'unpublish' ? '.prev' : '无法恢复'))).toBe(true)
  button('取消')!.props.onClick()
  expect(button(confirm)).toBeUndefined()
  expect(api[method]).not.toHaveBeenCalled()
  button(open)!.props.onClick()
  await button(confirm)!.props.onClick()
  expect(api[method]).toHaveBeenCalledExactlyOnceWith({ scope, name })
  expect(toast).toHaveBeenCalledWith(success)
  expect(refresh).toHaveBeenCalledOnce()
  expect(back).toHaveBeenCalledOnce()
})
it('隐藏普通同事共享层管理按钮，对内置共享入口解释保护原因', () => {
  for (const scope of ['project', 'corporate'] as const) {
    const { button } = details(scope, 'sample', false)
    expect(button('删除')).toBeUndefined()
    expect(button('下线并移除')).toBeUndefined()
  }
  for (const name of ['ns-index', 'ns-skill-creator-lite', 'ns-skill-creator']) {
    const { button, view } = details('corporate', name, true)
    expect(button('下线并移除')).toBeUndefined()
    expect(view().some(el => el.props.children === '内置入口受保护，无法下线或移除')).toBe(true)
  }
})
it('切换项目目录时自动失效旧确认框，不会对新项目同名技能执行下线', async () => {
  const { api, button, setProjectDir } = details('project', 'bias', true, '/proj/a/skills')
  button('下线并移除')!.props.onClick()
  expect(button('确认下线并移除')).toBeDefined()
  setProjectDir('/proj/b/skills')
  expect(button('确认下线并移除')).toBeUndefined()
  expect(api.unpublish).not.toHaveBeenCalled()
})

it.each([
  ['published', '已发布'], ['removed', '已移除'], ['superseded', '已被替换'],
  ['unknown', '发布状态未知'], [undefined, '发布状态未知'],
] as const)('卡片和详情均保留通过记录并显示 %s', (publicationState, label) => {
  const { view } = details('global-personal', 'bias', false)
  skill.submission = { id: 'a', status: 'approved', publicationState, targetScope: 'corporate', targetName: 'ns-bias', submittedAt: '' }
  const badge = view().find(el => el.type === SubmissionBadge)!
  expect(SubmissionBadge(badge.props).props.children.join('')).toBe('审核已通过 · ' + label)
})

it('公司和当前项目的提报状态分别显示，切换项目后不会回退到旧项目的兼容字段', () => {
  const { view } = details('global-personal', 'bias', false, '/a/skills')
  const corporate = { id: 'a', status: 'approved', publicationState: 'superseded', targetScope: 'corporate', targetName: 'ns-bias', submittedAt: '' } as const
  const project = { id: 'b', status: 'rejected', targetScope: 'project', targetName: 'bias', rejectionNote: '请补充参考', submittedAt: '' } as const
  skill.submission = project
  skill.submissions = { corporate, project }
  const labels = () => view().filter(el => el.type === SubmissionBadge).map(el => SubmissionBadge(el.props).props.children.join(''))
  expect(labels()).toEqual(['公司共享 · 审核已通过 · 已被替换', '项目共享 · 已退回'])
  expect(view().some(el => el.props.children === project.rejectionNote)).toBe(true)
  skill.submissions = { corporate }
  expect(labels()).toEqual(['公司共享 · 审核已通过 · 已被替换'])
  expect(view().some(el => el.props.children === project.rejectionNote)).toBe(false)
})
