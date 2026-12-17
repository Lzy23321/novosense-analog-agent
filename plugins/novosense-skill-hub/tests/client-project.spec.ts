import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { createApi } from '../src/client/api'
import { ProjectBar } from '../src/client/ProjectBar'
import { ImportModal } from '../src/client/ImportModal'
import type { SkillHubContextInfo } from '../src/shared/types'

let draft: string | undefined
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initial?: string) => [draft ?? initial, (next?: string) => { draft = next }],
  useSyncExternalStore: () => 'zh',
}))
vi.mock('../src/client/hooks', () => ({
  useAction: () => ({ clear: vi.fn(), run: (fn: () => Promise<void>) => fn() }),
}))
function elements(node: ReactNode): ReactElement[] {
  return Children.toArray(node).flatMap(child => isValidElement<{ children?: ReactNode }>(child)
    ? [child, ...elements(child.props.children)] : [])
}
const cwd = '/workspace'
const context: SkillHubContextInfo = {
  cwd, projectSkillsDir: '/dept/skills', projectSource: 'manual', hasProjectSkillsDir: true,
  canSubmitCorporate: false, canSubmitProject: false, projectDisabled: false, projectOverride: false, projectEmptyReadOnly: true,
}
function props() {
  return { context, api: { ...createApi({ cwd, sessionId: 's' }), projectBinding: vi.fn() },
    refresh: vi.fn(), toast: vi.fn(), close: vi.fn() }
}
beforeEach(() => { draft = undefined })

it('项目状态条显示路径、来源、只读和导出指引，可更改、解除、恢复', async () => {
  const p = props()
  const view = () => elements(ProjectBar({ ...p, writable: false }))
  const button = (text: string) => view().find(el => el.type === 'button' && el.props.children === text)!
  const labels = view().map(el => el.props.children)
  expect(labels).toEqual(expect.arrayContaining(['手动指定', context.projectSkillsDir, '只读（由项目负责人维护）',
    '目录为空且只读，请确认项目负责人是否已初始化', expect.stringContaining('导出 .tgz')]))
  button('更改项目路径').props.onClick()
  view().find(el => el.type === 'input')!.props.onChange({ target: { value: '/new' } })
  view().find(el => el.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
  await Promise.resolve()
  await button('解除关联').props.onClick()
  await button('恢复自动识别').props.onClick()
  expect(p.api.projectBinding.mock.calls).toEqual([[{ action: 'set', cwd, path: '/new' }], [{ action: 'clear', cwd }], [{ action: 'reset', cwd }]])
  expect(p.refresh).toHaveBeenCalledTimes(3)
})
it('未关联时保持选择入口，可维护时明确显示直接发布的权限', () => {
  const unlinked = { ...context, projectSource: 'unlinked' as const, projectSkillsDir: undefined, hasProjectSkillsDir: false, projectEmptyReadOnly: false }
  const view = elements(ProjectBar({ ...props(), writable: false, context: unlinked }))
  expect(view.map(e => e.props.children)).toEqual(expect.arrayContaining(['未关联', '选择项目路径']))
  const linked = elements(ProjectBar({ ...props(), writable: true, context: { ...context, projectEmptyReadOnly: false } }))
  expect(linked.map(e => e.props.children)).toContain('可维护')
})
it.each([
  [false, false, 'global-personal', []],
  [false, true, 'project-submission', ['project-submission']],
  [true, false, 'project', ['project']],
  [true, true, 'project', ['project']],
] as const)('按维护权限 %s 和提报箱权限 %s 决定可用导入目标', (projectAdmin, canSubmitProject, initial, expected) => {
  const view = elements(ImportModal({ ...props(), projectTab: true, projectAdmin, context: { ...context, canSubmitProject } }))
  expect(view.find(e => e.type === 'select')!.props.value).toBe(initial)
  expect(view.filter(e => e.type === 'option' && e.props.value.startsWith('project')).map(e => e.props.value)).toEqual(expected)
})
