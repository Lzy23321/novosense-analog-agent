import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePaths } from '../src/host/paths'
import { normalizeHome, unavailable } from '../src/host/project-discovery'
import { SkillHub } from '../src/host/workflow'

// Map only the simulated company mounts to a private temporary tree. All link
// traversal, file descriptors, permissions and removals still go through Linux.
const mounts = vi.hoisted(() => ({ root: '' }))
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  const local = (path: string) => /^\/(?:nashome|home\/(?:project|testuser|share))(?:\/|$)/.test(path) ? mounts.root + path : path
  return {
    ...fs,
    lstat: (p: string) => fs.lstat(local(p)),
    stat: (p: string) => fs.stat(local(p)),
    access: (p: string, mode: number) => fs.access(local(p), mode),
    open: (p: string, flags: number) => fs.open(local(p), flags),
    opendir: (p: string) => fs.opendir(local(p)),
    realpath: async (p: string) => {
      const resolved = await fs.realpath(local(p))
      return resolved.startsWith(mounts.root + '/home') ? resolved.slice(mounts.root.length) : resolved
    },
  }
})
const project = '/home/project/BU/Archive_projects/demo'
const cwd = project + '/user/alice/cell'
const home = '/nashome/testuser/.novalab/dsh'
const make = (path: string) => mkdir(mounts.root + path, { recursive: true })
const write = (path: string, text = '') => writeFile(mounts.root + path, text)
const paths = (at: string) => resolvePaths({ dshHome: join(mounts.root, 'dsh') }, at)
beforeEach(async () => {
  vi.stubEnv('NOVOSENSE_PROJECT_SKILLS_DIR', '')
  mounts.root = await mkdtemp(join(tmpdir(), 'ns-mounts-'))
  await make('/home/testuser')
  await symlink('home', mounts.root + '/nashome')
})
afterEach(async () => { vi.unstubAllEnvs(); await rm(mounts.root, { recursive: true, force: true }) })

it('只允许 /nashome → /home 系统别名，能在实际目录删除自己的技能', async () => {
  await make(home + '/skills/demo')
  await write(home + '/skills/demo/SKILL.md', 'example')
  expect(await normalizeHome(home)).toBe('/home/testuser/.novalab/dsh')
  const hub = new SkillHub({ dshHome: home })
  await hub.deletePersonal({ scope: 'global-personal', name: 'demo', cwd: '/home/testuser' })
  await expect(readFile(mounts.root + home + '/skills/demo/SKILL.md')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('系统别名存在时仍拒绝家目录内部软链，保留目标内容', async () => {
  await make('/home/testuser/other/dsh/skills/demo')
  await symlink('other', mounts.root + '/home/testuser/.novalab')
  await write(home + '/skills/demo/SKILL.md', 'preserve')
  await expect(new SkillHub({ dshHome: home }).deletePersonal({ scope: 'global-personal', name: 'demo', cwd: '/home/testuser' }))
    .rejects.toMatchObject({ status: 403 })
  expect(await readFile(mounts.root + home + '/skills/demo/SKILL.md', 'utf8')).toBe('preserve')
})
it('拒绝错误的系统链接目标及同名前缀', async () => {
  await rm(mounts.root + '/nashome')
  await symlink('home/testuser', mounts.root + '/nashome')
  expect(await normalizeHome(home)).toBe(home)
  expect(await normalizeHome('/nashome2/testuser')).toBe('/nashome2/testuser')
})

it.each(['lib', 'cshrc', 'cdsinit', 'cdsenv'])('归档项目匹配 project.%s，兼容旧目录且优先 CAD 预建目录', async ext => {
  await make(cwd); await make(project + '/env')
  await write(project + '/env/project.' + ext)
  const alias = cwd.replace('/home/', '/nashome/')
  expect(await paths(alias)).toMatchObject({ cwd, projectRoot: project, project: project + '/env/novalab/skills', projectWritable: true })
  await make(project + '/skills')
  expect((await paths(alias)).project).toBe(project + '/skills')
  await make(project + '/env/novalab/skills')
  expect((await paths(alias)).project).toBe(project + '/env/novalab/skills')
  await make(project + '/novalab/skills')
  expect((await paths(alias)).project).toBe(project + '/novalab/skills')
  await make(project + '/marked')
  await write(cwd + '/.novalab-project.json', JSON.stringify({ skillsDir: '../../../marked' }))
  expect((await paths(alias)).project).toBe(project + '/marked')
})
it('上级显式标记优先于下层结构推断，失效标记安全回退', async () => {
  await make(cwd); await make(project + '/env')
  await write(project + '/env/project.lib')
  await make('/home/project/BU/shared')
  await write('/home/project/BU/.novalab-project.json', JSON.stringify({ skillsDir: 'shared' }))
  expect((await paths(cwd)).project).toBe('/home/project/BU/shared')
  await write('/home/project/BU/.novalab-project.json', JSON.stringify({ skillsDir: 'dead' }))
  await symlink('dead', mounts.root + '/home/project/BU/dead')
  expect((await paths(cwd)).projectRoot).toBe(project)
})

it.each(['usr_lst', 'demo_ic_start'])('脚手架 %s 需两个配套目录，逻辑路径未命中时重试物理路径', async marker => {
  const work = project + '/SUB/work_libs/testuser/cds'
  await make(work); await make(project + '/novalab/skills')
  await write(project + '/' + marker)
  const link = mounts.root + '/alias'
  await symlink(mounts.root + work, link)
  expect((await paths(link)).hasProjectSkillsDir).toBe(false)
  await make(project + '/SUB/cds_master')
  expect((await paths(link)).projectRoot).toBe(project)
})
it('不通过 cds.lib、.SOS、死软链、公共盘根或项目盘内的旧式 user 结构误判项目', async () => {
  await make(cwd + '/.SOS'); await make(project + '/skills')
  await write(cwd + '/cds.lib', 'INCLUDE /home/project/BU/other/project.lib')
  await symlink('env', mounts.root + project + '/env')
  expect((await paths(cwd)).hasProjectSkillsDir).toBe(false)
  for (const root of ['/home/project/cad_data', '/home/project', '/home/share', '/home/testuser']) {
    await make(root + '/env'); await make(root + '/user/alice'); await make(root + '/skills')
    await write(root + '/env/project.lib')
    expect((await paths(root + '/user/alice')).hasProjectSkillsDir).toBe(false)
  }
})
it('忽略边界目录、全局可写目录及软链标记，并安全降级 EROFS', async () => {
  await make('/home/share/shared-skills')
  await make('/home/share/sub/work')
  await write('/home/share/.novalab-project.json', JSON.stringify({ skillsDir: 'shared-skills' }))
  expect((await paths('/home/share/sub/work')).hasProjectSkillsDir).toBe(false)

  await make('/home/project/BU/world-dir/skills')
  await make('/home/project/BU/world-dir/sub')
  await write('/home/project/BU/world-dir/.novalab-project.json', JSON.stringify({ skillsDir: 'skills' }))
  await chmod(mounts.root + '/home/project/BU/world-dir', 0o777)
  try {
    expect((await paths('/home/project/BU/world-dir/sub')).hasProjectSkillsDir).toBe(false)
  } finally { await chmod(mounts.root + '/home/project/BU/world-dir', 0o755) }

  await make('/home/project/BU/link-dir/skills')
  await write('/home/project/BU/link-dir/real.json', JSON.stringify({ skillsDir: 'skills' }))
  await symlink('real.json', mounts.root + '/home/project/BU/link-dir/.novalab-project.json')
  expect((await paths('/home/project/BU/link-dir')).hasProjectSkillsDir).toBe(false)

  expect(unavailable(Object.assign(new Error('ro'), { code: 'EROFS' }))).toBe(true)
})
