import { chmod, mkdir, mkdtemp, opendir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { projectGroup } from '../src/shared/admin-group'
import { SkillHub } from '../src/host/workflow'
import { category } from '../src/host/catalog'
import { pack } from '../src/host/tarball'
import { SKILL_CATEGORIES } from '../src/shared/constants'
import { categoryName } from '../src/client/locales'

let root: string, cwd: string, home: string, project: string, target: string, hub: SkillHub
const raw = (version = '1') => `---
name: demo
description: 示例
metadata: {version: "${version}", category: old-group}
---
版本 ${version}
`
const pkg = (version = '1') => ({ target: 'project' as const, filename: 'demo.tgz', cwd,
  base64: pack(new Map([['SKILL.md', raw(version)]])).toString('base64') })
const set = (path: string) => hub.projectBinding({ action: 'set', path, cwd })
const make = (path: string) => mkdir(path, { recursive: true })
beforeEach(async () => {
  vi.stubEnv('NOVOSENSE_PROJECT_SKILLS_DIR', '')
  root = await mkdtemp(join(tmpdir(), 'nsh-bind-'))
  home = join(root, 'dsh')
  cwd = join(root, 'workspace')
  project = join(root, 'project')
  target = join(project, 'env/novalab/skills')
  await make(cwd)
  await make(join(project, 'env'))
  await make(join(project, 'user/alice'))
  await writeFile(join(project, 'env/project.lib'), '')
  hub = new SkillHub({ dshHome: home, sharedSkillsDir: join(root, 'company') })
})
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })

it('七分类按中英文顺序展示，空值和历史未知分类回退到其他', () => {
  expect(SKILL_CATEGORIES.map(c => [c.id, categoryName('zh', c.id), categoryName('en', c.id)])).toEqual([
    ['circuit-design', '电路设计', 'Circuit Design'], ['sim-verify', '仿真验证', 'Sim & Verify'],
    ['layout-phys', '版图', 'Layout'], ['eda-tool', 'EDA工具', 'EDA Tools'], ['script-util', '脚本效率', 'Scripts & Flow'],
    ['report-flow', '报告规范', 'Reports'], ['other', '其他', 'Other'],
  ])
  for (const value of [undefined, '', null, 'unknown', '__proto__']) expect(category(value)).toBe('other')
  for (const { id } of SKILL_CATEGORIES) expect(category(id)).toBe(id)
})

it.each(['', 'user', 'user/alice', 'env'])('选择项目的 %s 自动校正，绑定和查看均不落盘', async sub => {
  expect(await set(join(project, sub))).toMatchObject({ path: target })
  const snapshot = await hub.snapshot(cwd)
  expect(snapshot.context).toMatchObject({ projectSource: 'manual', projectSkillsDir: target, projectRoot: project })
  expect(snapshot.identity.isProjectAdmin).toBe(true)
  expect(await readdir(join(project, 'env'))).toEqual(['project.lib'])
})

it('按工作区持久化、清除和恢复，优先级为站点 > 手动 > 标记 > 目录特征', async () => {
  const custom = join(root, 'custom'), marked = join(root, 'marked')
  await make(custom); await make(marked)
  await writeFile(join(cwd, '.novalab-project.json'), JSON.stringify({ skillsDir: '../marked' }))
  const session = new SkillHub(hub.options, id => id === 'here' ? cwd : undefined)
  await expect(session.projectBinding({ action: 'set', path: custom, sessionId: 'here', cwd: project })).rejects.toMatchObject({ status: 403 })
  await session.projectBinding({ action: 'set', path: custom, sessionId: 'here', cwd: cwd + '/./' })
  const file = join(home, 'novosense-project-skill-bindings.json')
  expect((await stat(file)).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ [cwd]: { mode: 'manual', path: custom } })
  expect((await hub.snapshot(cwd)).context.projectSkillsDir).toBe(custom)
  expect((await hub.snapshot(root)).context.projectSource).toBe('unlinked')
  await hub.projectBinding({ action: 'clear', cwd })
  expect(JSON.parse(await readFile(file, 'utf8'))[cwd]).toEqual({ mode: 'disabled' })
  expect((await hub.snapshot(cwd)).context.projectSource).toBe('unlinked')
  vi.stubEnv('NOVOSENSE_PROJECT_SKILLS_DIR', custom)
  expect((await hub.snapshot(cwd)).context.projectSkillsDir).toBe(custom)
  vi.stubEnv('NOVOSENSE_PROJECT_SKILLS_DIR', '')
  await hub.projectBinding({ action: 'reset', cwd })
  expect((await hub.snapshot(cwd)).context).toMatchObject({ projectSource: 'auto', projectSkillsDir: marked })
  expect(await readdir(custom)).toEqual([])
})

it('拒绝系统、公司、私有和底座根目录及软链别名，失效与无读权限路径也失败', async () => {
  const base = join(root, 'base')
  vi.stubEnv('NOVOSENSE_BASE_DIR', base)
  const company = hub.options.sharedSkillsDir!
  const priv = join(cwd, '.dsh/skills-disabled')
  for (const path of [join(company, 'current'), priv, join(home, 'skills'), join(base, 'runtime')]) await make(path)
  await symlink(company, join(root, 'alias'))
  for (const path of ['/', '/etc', '/usr', '/var', '/tmp', '/home', '/home/project', '/simulation', company,
    join(root, 'alias/current'), priv, home, join(home, 'skills'), base, join(base, 'runtime')]) {
    await expect(set(path)).rejects.toMatchObject({ status: 403, code: 'projectConflict' })
  }
  await symlink(join(root, 'missing'), join(root, 'broken'))
  await symlink(join(root, 'loop'), join(root, 'loop'))
  const denied = join(root, 'denied')
  await make(denied); await chmod(denied, 0o111)
  try {
    for (const path of ['relative', join(root, 'missing'), join(root, 'broken'), join(root, 'loop'), denied]) {
      await expect(set(path)).rejects.toMatchObject({ status: 400, code: 'projectInvalid' })
    }
  } finally { await chmod(denied, 0o755) }
  expect(await readdir(home)).toEqual(['skills'])
})

it('业务目录、深层或伪造的技能、软链技能均不误挂；识别直接技能和清单', async () => {
  const ordinary = join(root, 'work')
  await make(join(ordinary, 'data/demo'))
  await writeFile(join(ordinary, 'data/demo/SKILL.md'), raw())
  await writeFile(join(ordinary, 'data/SKILL.md'), 'invalid')
  await symlink(join(ordinary, 'data/demo'), join(ordinary, 'demo'))
  await expect(set(ordinary)).rejects.toMatchObject({ status: 400, code: 'projectNotSkills', message: expect.stringContaining('缺少 registry.json') })
  await set(join(ordinary, 'data'))
  expect((await hub.snapshot(cwd)).skills.find(s => s.scope === 'project')).toMatchObject({ name: 'demo', category: 'other' })
  await writeFile(join(ordinary, 'registry.json'), '[]')
  expect((await set(ordinary)).path).toBe(ordinary)
})

it('最多浅扫前 200 个条目，不以第 201 个条目作为挂载证据', async () => {
  const work = join(root, 'many')
  await Promise.all(Array.from({ length: 201 }, (_, i) => make(join(work, 'demo-' + i))))
  const order: string[] = []
  for await (const item of await opendir(work)) order.push(item.name)
  const last = order[200]
  await writeFile(join(work, last, 'SKILL.md'), raw().replace('name: demo', 'name: ' + last))
  await expect(set(work)).rejects.toMatchObject({ code: 'projectNotSkills' })
})

it('项目提报箱不能复用公司提报箱或技能目录自身', async () => {
  const custom = join(root, 'custom')
  await make(custom)
  await make(join(root, 'skills-submissions'))
  await set(custom)
  expect((await hub.snapshot(cwd)).context.canSubmitProject).toBe(false)
  await expect(set(join(root, 'skills-submissions'))).rejects.toMatchObject({ code: 'projectConflict' })
})

it('负责人首次直接发布、升级、恢复、下线，始终保留上一版且无需提报箱', async () => {
  await set(project)
  await hub.import(pkg())
  expect((await hub.detail('project', 'demo', cwd)).summary).toMatchObject({ version: '1', category: 'other', tier: 'direct' })
  await hub.import(pkg('2'))
  expect(await readFile(join(target, '.backup/demo.prev/SKILL.md'), 'utf8')).toContain('版本 1')
  expect((await hub.detail('project', 'demo', cwd)).summary.hasBackup).toBe(true)
  const input = { scope: 'project' as const, name: 'demo', cwd }
  await hub.restorePrev(input)
  expect((await hub.detail('project', 'demo', cwd)).body).toContain('版本 1')
  await hub.unpublish(input)
  expect(JSON.parse(await readFile(join(target, 'registry.json'), 'utf8'))).toEqual([])
  expect(await readdir(dirname(target))).toEqual(['skills'])
})

it('私有技能可直接发布，切换目标和撤销写权限后均拒绝旧请求', async () => {
  await set(project)
  await make(join(home, 'skills/demo'))
  await writeFile(join(home, 'skills/demo/SKILL.md'), raw())
  const input = { cwd, projectSkillsDir: target, sourceScope: 'global-personal' as const, name: 'demo', targetName: 'renamed' }
  await hub.publishProject(input)
  expect((await hub.detail('project', 'renamed', cwd)).summary.category).toBe('other')
  expect(await readFile(join(home, 'skills/demo/SKILL.md'), 'utf8')).toBe(raw())
  const another = join(root, 'another')
  await make(another); await set(another)
  await expect(hub.publishProject(input)).rejects.toMatchObject({ status: 409 })
  await expect(hub.import({ ...pkg(), projectSkillsDir: target })).rejects.toMatchObject({ status: 409 })
  await chmod(another, 0o555)
  try {
    await expect(hub.publishProject({ ...input, projectSkillsDir: another })).rejects.toMatchObject({ status: 403 })
    expect(await readdir(another)).toEqual([])
  } finally { await chmod(another, 0o755) }
})

it('校正后目标经过软链进入公司层时拒绝绑定，已绑定路径被替换后重新检查', async () => {
  const company = hub.options.sharedSkillsDir!
  await make(company)
  await symlink(company, dirname(target))
  await expect(set(project)).rejects.toMatchObject({ code: 'projectConflict' })
  const safe = join(root, 'safe')
  await make(safe); await set(safe)
  await rm(safe, { recursive: true })
  await symlink(company, safe)
  expect((await hub.snapshot(cwd)).context.projectSource).toBe('unlinked')
  await expect(hub.import(pkg())).rejects.toMatchObject({ status: 403 })
  expect(await readdir(company)).toEqual([])
})

it('空只读目录允许绑定但禁止发布，仅存在可写提报箱才可提报', async () => {
  await make(target); await chmod(target, 0o555)
  try {
    expect((await set(target)).warning).toBe('目录为空且只读，请确认项目负责人是否已初始化')
    const snapshot = await hub.snapshot(cwd)
    expect(snapshot.identity.isProjectAdmin).toBe(false)
    expect(snapshot.context).toMatchObject({ projectEmptyReadOnly: true, canSubmitProject: false })
    await expect(hub.import(pkg())).rejects.toMatchObject({ status: 403 })
    const queue = join(dirname(target), 'skills-submissions')
    await make(queue)
    expect((await hub.snapshot(cwd)).context.canSubmitProject).toBe(true)
    await hub.import({ ...pkg(), target: 'project-submission' })
    expect(await readdir(join(queue, userInfo().username))).toHaveLength(1)
    expect(await readdir(target)).toEqual([])
    await chmod(target, 0o755)
    const [pending] = (await hub.snapshot(cwd)).pendingReviews
    expect(pending.targetScope).toBe('project')
    await chmod(queue, 0o777)
    expect((await hub.snapshot(cwd)).pendingReviews).toHaveLength(0)
    await expect(hub.submission('project', pending.id, cwd)).rejects.toMatchObject({ status: 403 })
    await expect(hub.approve({ cwd, ...pending })).rejects.toMatchObject({ status: 403 })
  } finally { await chmod(target, 0o755) }
})

it('启用会话校验时省略 sessionId 拒绝项目绑定，并拦截系统子树与遥测目录', async () => {
  const custom = join(root, 'custom'), telemetry = join(root, 'telemetry')
  await make(custom); await make(telemetry); await make(join(telemetry, 'sub'))
  vi.stubEnv('NOVOSENSE_TELEMETRY_DIR', telemetry)
  const session = new SkillHub(hub.options, id => id === 's1' ? cwd : undefined)
  await expect(session.projectBinding({ action: 'set', path: custom, cwd })).rejects.toMatchObject({ status: 403 })
  await expect(session.projectBinding({ action: 'set', path: custom, sessionId: '', cwd })).rejects.toMatchObject({ status: 403 })
  await session.projectBinding({ action: 'set', path: custom, sessionId: 's1', cwd })
  expect((await hub.snapshot(cwd)).context.projectSkillsDir).toBe(custom)
  for (const blocked of ['/etc/ssl', '/usr/bin', '/var/log', telemetry, join(telemetry, 'sub')]) {
    await expect(set(blocked)).rejects.toMatchObject({ code: 'projectConflict', status: 403 })
  }
})

it('umask 077 下首次发布将新建中间目录 novalab 与目标均设为 0775，不改既有 env 权限', async () => {
  const envDir = join(project, 'env')
  await chmod(envDir, 0o750)
  await set(project)
  const prevMask = process.umask(0o077)
  try {
    await hub.import(pkg())
    expect((await stat(envDir)).mode & 0o777).toBe(0o750)
    expect((await stat(dirname(target))).mode & 0o777).toBe(0o775)
    expect((await stat(target)).mode & 0o777).toBe(0o775)
    expect((await stat(join(target, '.backup'))).mode & 0o777).toBe(0o775)
  } finally {
    process.umask(prevMask)
    await chmod(envDir, 0o755)
  }
})

it('项目写入（导入、下线、恢复）须校验 projectSkillsDir 一致性，切项目后返回 409', async () => {
  const a = join(root, 'proj-a'), b = join(root, 'proj-b')
  await make(a); await make(b)
  const session = new SkillHub(hub.options, id => id === 's1' ? cwd : undefined)
  await session.projectBinding({ action: 'set', path: a, sessionId: 's1', cwd })
  await expect(session.import(pkg())).rejects.toMatchObject({ status: 409 })
  await session.import({ ...pkg('1'), projectSkillsDir: a })
  await session.import({ ...pkg('2'), projectSkillsDir: a })
  await expect(session.unpublish({ scope: 'project', name: 'demo', cwd })).rejects.toMatchObject({ status: 409 })
  await expect(session.unpublish({ scope: 'project', name: 'demo', cwd, projectSkillsDir: b })).rejects.toMatchObject({ status: 409 })
  await expect(session.restorePrev({ scope: 'project', name: 'demo', cwd })).rejects.toMatchObject({ status: 409 })
  await expect(session.restorePrev({ scope: 'project', name: 'demo', cwd, projectSkillsDir: b })).rejects.toMatchObject({ status: 409 })
  await session.restorePrev({ scope: 'project', name: 'demo', cwd, projectSkillsDir: a })
  await session.unpublish({ scope: 'project', name: 'demo', cwd, projectSkillsDir: a })

  // Switch workspace to read-only project B: stale write targeting A must still return 409, not 403
  await chmod(b, 0o555)
  try {
    await session.projectBinding({ action: 'set', path: b, sessionId: 's1', cwd })
    await expect(session.import({ ...pkg('3'), projectSkillsDir: a })).rejects.toMatchObject({ status: 409 })
    await expect(session.unpublish({ scope: 'project', name: 'demo', cwd, projectSkillsDir: a })).rejects.toMatchObject({ status: 409 })
    await expect(session.restorePrev({ scope: 'project', name: 'demo', cwd, projectSkillsDir: a })).rejects.toMatchObject({ status: 409 })
  } finally { await chmod(b, 0o755) }
})

it('目录选择器只列出可读非隐藏子目录，提供快捷入口，并拒绝系统目录与私有配置目录', async () => {
  await make(join(root, 'alpha'))
  await make(join(root, 'beta'))
  await make(join(root, '.hidden'))
  await make(join(root, '.dsh'))
  await writeFile(join(root, 'plain.txt'), 'file')
  const listed = await hub.browseProject(root, cwd)
  expect(listed.path).toBe(root)
  expect(listed.entries.map(e => e.name)).toContain('alpha')
  expect(listed.entries.map(e => e.name)).toContain('beta')
  expect(listed.entries.map(e => e.name)).not.toContain('.hidden')
  expect(listed.entries.map(e => e.name)).not.toContain('.dsh')
  expect(listed.entries.map(e => e.name)).not.toContain('plain.txt')
  expect(listed.roots.some(r => r.kind === 'workspace' && r.path === cwd)).toBe(true)

  await expect(hub.browseProject('/etc', cwd)).rejects.toMatchObject({ code: 'projectConflict', status: 403 })
  await expect(hub.browseProject('/usr/bin', cwd)).rejects.toMatchObject({ code: 'projectConflict', status: 403 })
  await expect(hub.browseProject(join(root, '.dsh'), cwd)).rejects.toMatchObject({ code: 'projectConflict', status: 403 })
  await expect(hub.browseProject('relative/path', cwd)).rejects.toMatchObject({ code: 'projectInvalid', status: 400 })
})

it('仅当前会话可初始化，绑定本身不建目录，重复初始化不覆盖已有清单', async () => {
  await set(project)
  const session = new SkillHub(hub.options, id => id === 's1' ? cwd : undefined)
  const input = { cwd, projectSkillsDir: target, sessionId: 's1' }
  expect((await session.snapshot(cwd)).context).toMatchObject({ projectInbox: 'uninitialized', canSubmitProject: false })
  await expect(session.initializeProject({ ...input, cwd: root })).rejects.toMatchObject({ status: 403 })
  await expect(session.initializeProject({ ...input, sessionId: undefined })).rejects.toMatchObject({ status: 403 })
  await expect(session.initializeProject({ ...input, projectSkillsDir: root })).rejects.toMatchObject({ status: 409 })
  await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
  await session.initializeProject(input)
  expect((await session.snapshot(cwd)).context).toMatchObject({ projectInbox: 'ready', canSubmitProject: true })
  const queue = join(dirname(target), 'skills-submissions')
  expect((await stat(queue)).mode & 0o7777).toBe(0o3777)
  expect((await stat(queue)).gid).toBe(userInfo().gid)
  expect((await stat(join(target, '.reviews'))).mode & 0o777).toBe(0o731)
  expect((await stat(join(target, '.backup'))).isDirectory()).toBe(true)
  await session.import({ ...pkg(), projectSkillsDir: target })
  const before = await readFile(join(target, 'registry.json'), 'utf8')
  await session.initializeProject(input)
  expect(await readFile(join(target, 'registry.json'), 'utf8')).toBe(before)
})

it('即使是公司管理员也不能利用全员可写目录获取项目管理权或初始化不安全提报箱', async () => {
  vi.stubEnv('NOVOSENSE_ADMIN_USERS', userInfo().username)
  await make(target)
  await set(project)
  await chmod(target, 0o777)
  expect((await hub.snapshot(cwd)).identity).toMatchObject({ isCorporateAdmin: true, isProjectAdmin: false })
  await expect(hub.import(pkg())).rejects.toMatchObject({ status: 403 })
  await expect(hub.initializeProject({ cwd, projectSkillsDir: target })).rejects.toMatchObject({ status: 403 })
  await chmod(target, 0o755)
  const queue = join(dirname(target), 'skills-submissions')
  await make(queue)
  await chmod(queue, 0o3777)
  expect((await hub.snapshot(cwd)).context).toMatchObject({ projectInbox: 'unsafe', canSubmitProject: false })
  await expect(hub.initializeProject({ cwd, projectSkillsDir: target })).rejects.toMatchObject({ status: 403 })
  await expect(hub.import({ ...pkg(), target: 'project-submission' })).rejects.toMatchObject({ status: 403 })
  expect(await readdir(queue)).toEqual([])
  expect(await readdir(target)).toEqual([])
})

it('用户私有组混入其他主组或附加成员时拒绝开箱，保留属主在 0755 的直发权限', async () => {
  await make(target)
  await chmod(target, 0o755)
  await set(project)
  const bin = join(root, 'bin'), cmd = join(bin, 'getent')
  await make(bin)
  vi.stubEnv('PATH', bin + ':' + process.env.PATH)
  const { username, gid } = userInfo()
  for (const extra of ['extra', '']) {
    await writeFile(cmd, '#!/bin/sh\nif [ "$1" = group ]; then echo "' + username + ':x:' + gid + ':' + extra +
      '"; else /usr/bin/getent passwd; echo "extra:x:4000001:' + (extra ? 4000002 : gid) + '::/:/bin/bash"; fi\n', { mode: 0o755 })
    const snap = await hub.snapshot(cwd)
    expect(snap.identity.isProjectAdmin).toBe(true)
    expect(snap.context.projectInbox).toBe('unsafe')
    await expect(hub.initializeProject({ cwd, projectSkillsDir: target })).rejects.toMatchObject({ status: 403 })
  }
  await hub.import(pkg())
  expect((await stat(join(target, 'demo'))).mode & 0o777).toBe(0o755)
})

it('手动绑定同一父目录下的另一技能目录时不能借用原提报箱或跨目录审核', async () => {
  const a = join(root, 'siblings/a'), b = join(root, 'siblings/b')
  await make(a); await make(b)
  await set(a)
  const session = new SkillHub(hub.options, () => cwd)
  const input = { cwd, projectSkillsDir: a, sessionId: 's' }
  await session.initializeProject(input)
  const proposal = { ...pkg(), target: 'project-submission' as const, projectSkillsDir: a }
  await session.import(proposal)
  const { id } = (await session.snapshot(cwd)).pendingReviews[0]
  await set(b)
  const stale = { ...input, id, targetScope: 'project' as const }
  await expect(session.initializeProject(input)).rejects.toMatchObject({ status: 409 })
  await expect(session.import(proposal)).rejects.toMatchObject({ status: 409 })
  await expect(session.submit({ ...stale, name: 'demo', sourceScope: 'global-personal', targetName: 'demo', category: 'other', note: '' })).rejects.toMatchObject({ status: 409 })
  await expect(session.approve(stale)).rejects.toMatchObject({ status: 409 })
  await expect(session.reject({ ...stale, reason: '退回' })).rejects.toMatchObject({ status: 409 })
  const snapshot = await session.snapshot(cwd)
  expect(snapshot.pendingReviews).toHaveLength(0)
  expect(snapshot.context.projectInbox).toBe('unsafe')
  await expect(session.submission('project', id, cwd)).rejects.toMatchObject({ status: 403 })
  expect(await readdir(b)).toEqual([])
})

it('专用的多人管理组需要 SGID，拒绝借用公共组，同一提报箱不能混入目录式记录', async () => {
  await make(target)
  await set(project)
  const bin = join(root, 'bin'), cmd = join(bin, 'getent')
  await make(bin)
  vi.stubEnv('PATH', bin + ':' + process.env.PATH)
  const { gid } = userInfo()
  const group = (name: string) => writeFile(cmd, '#!/bin/sh\nif [ "$1" = group ]; then echo "' + name + ':x:' + gid +
    ':peer"; else /usr/bin/getent passwd; echo "peer:x:4000001:4000002::/:/bin/bash"; fi\n', { mode: 0o755 })
  await group('analog')
  await chmod(target, 0o2775)
  expect((await hub.snapshot(cwd)).identity.isProjectAdmin).toBe(false)
  await group('novalab-demo-admins')
  await chmod(target, 0o775)
  expect((await hub.snapshot(cwd)).identity.isProjectAdmin).toBe(false)
  await chmod(target, 0o2775)
  await hub.initializeProject({ cwd, projectSkillsDir: target })
  expect((await hub.snapshot(cwd)).context.projectInbox).toBe('ready')
  const queue = join(dirname(target), 'skills-submissions')
  const tag = join(queue, '.novalab-skills-dir')
  await hub.import({ ...pkg(), target: 'project-submission' })
  const pending = (await hub.snapshot(cwd)).pendingReviews[0]
  expect(pending.id).toMatch(/^flat-v2\//)
  const nested = userInfo().username + '/demo@1234567890000#' + 'a'.repeat(64)
  await expect(hub.submission('project', nested, cwd)).rejects.toMatchObject({ status: 403 })
  await chmod(tag, 0o666)
  expect((await hub.snapshot(cwd)).context.projectInbox).toBe('unsafe')
  await expect(hub.approve({ cwd, ...pending })).rejects.toMatchObject({ status: 403 })
  await chmod(tag, 0o644)
  await hub.approve({ cwd, ...pending })
  expect((await stat(join(target, 'demo'))).mode & 0o7777).toBe(0o2775)
  expect((await stat(join(target, 'registry.json'))).mode & 0o777).toBe(0o664)
  await chmod(join(target, '.backup'), 0o755)
  expect((await hub.snapshot(cwd)).context.projectInbox).toBe('unsafe')
  await expect(hub.import(pkg())).rejects.toMatchObject({ status: 403 })
})

it('0755 职能组目录采用属主个人主组，只有涉及管理员的 UID 别名会阻止开箱', async () => {
  const bin = join(root, 'bin'), cmd = join(bin, 'getent')
  await make(bin)
  vi.stubEnv('PATH', bin + ':' + process.env.PATH)
  const records = (duplicate: number) => writeFile(cmd, [
    '#!/bin/sh', 'if [ "$1" = group ]; then', '  test "$2" = 7001 || exit 2', '  echo lead:x:7001:',
    'else', '  echo lead:x:7001:7001::/:/bin/bash', '  echo svc:x:8001:8001::/:/bin/false',
    '  echo alias:x:' + duplicate + ':8001::/:/bin/false', 'fi', '',
  ].join('\n'), { mode: 0o755 })
  await records(8001)
  expect(await projectGroup(7001, 9001, false)).toMatchObject({ gid: 7001, personal: true })
  await records(7001)
  expect(await projectGroup(7001, 9001, false)).toBeUndefined()
})
