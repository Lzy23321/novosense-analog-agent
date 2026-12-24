import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { pack, unpack } from '../src/host/tarball'
import { createHash } from 'node:crypto'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import * as submissions from '../src/host/submissions'
import { SkillHub } from '../src/host/workflow'
import { resolvePaths } from '../src/host/paths'
import { identity } from '../src/host/identity'
import { exclusive, Publication } from '../src/host/publication'
import { parseFrontmatter } from '../src/host/frontmatter'
import type { SubmissionSummary } from '../src/shared/types'

let root: string, cwd: string, company: string, project: string, home: string, queue: string, hub: SkillHub
const raw = (message = '检查电路', version = '1') => [
  '---', 'name: bandgap', "description: '带隙启动: 复查'", 'metadata:', '  title: 带隙检查',
  '  category: sim-verify', '  version: "' + version + '"', '---', message, '',
].join('\n')
async function source(text: string, scope = 'global-personal') {
  const root = scope === 'global-personal' ? home : join(cwd, '.dsh')
  const path = join(root, 'skills/bandgap')
  await mkdir(join(path, 'scripts'), { recursive: true })
  await writeFile(join(path, 'SKILL.md'), text)
  await writeFile(join(path, 'scripts/check.py'), '# 检查输入\n')
  return path
}
const submit = (targetScope: 'corporate' | 'project' = 'corporate', sourceScope: 'global-personal' | 'workspace-personal' = 'global-personal') =>
  hub.submit({ sourceScope, name: 'bandgap', targetScope, targetName: targetScope === 'corporate' ? 'ns-bandgap' : 'project-bandgap',
    category: 'circuit-design', note: '复核启动条件', cwd })
const approve = (s: SubmissionSummary) => hub.approve({ id: s.id, targetScope: s.targetScope, cwd })
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ns-hub-'))
  company = join(root, 'corporate'); home = join(root, 'home'); queue = join(root, 'inbox')
  project = join(root, 'product/skills'); cwd = join(dirname(project), 'user', userInfo().username, 'cell')
  await mkdir(cwd, { recursive: true })
  hub = new SkillHub({ sharedSkillsDir: company, dshHome: home, submissionsDir: queue })
  vi.stubEnv('NOVOSENSE_ADMIN_USERS', userInfo().username)
  vi.stubEnv('NOVOSENSE_PROJECT_SKILLS_DIR', '')
})
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })

describe('分层目录和审核发布', () => {
  it('优先会话路径，项目目录不存在时隐藏，公司内置基线仍可读', async () => {
    const scoped = new SkillHub(hub.options, () => cwd)
    const s = await scoped.snapshot(root, 'active-session')
    expect(s.context).toMatchObject({ cwd, projectRoot: dirname(project), hasProjectSkillsDir: false, canSubmitProject: false })
    expect(s.skills.map(s => s.name).sort()).toEqual(['ns-index', 'ns-skill-creator', 'ns-skill-creator-lite'])
    expect((await hub.detail('corporate', 'ns-skill-creator-lite', cwd)).body).toContain('个人 Skill')
    await mkdir(project)
    expect((await scoped.snapshot(root, 'active-session')).identity.isProjectAdmin).toBe(true)
    expect((await resolvePaths({ ...hub.options, projectSkillsDir: root }, cwd)).project).toBe(root)
  })
  it('只向审核组开放提报，已存在的收件目录和回执目录也收紧权限', async () => {
    const userDir = join(queue, userInfo().username)
    const reviews = join(company, '.reviews')
    await mkdir(userDir, { recursive: true })
    await chmod(userDir, 0o755)
    await mkdir(reviews, { recursive: true })
    await chmod(reviews, 0o775)
    await source(raw())
    const { submission } = await submit()
    const dir = join(queue, submission.id.split('#')[0])
    const mode = async (path: string) => (await lstat(path)).mode & 0o777
    for (const path of [userDir, dir, join(dir, 'payload'), join(dir, 'payload/scripts')])
      expect(await mode(path)).toBe(0o750)
    for (const file of ['submission.json', 'payload/SKILL.md', 'payload/scripts/check.py'])
      expect(await mode(join(dir, file))).toBe(0o640)

    await approve(submission)
    expect(await mode(reviews)).toBe(0o731)
    const receipt = join(reviews, createHash('sha256').update(submission.id).digest('hex') + '.json')
    expect(await mode(receipt)).toBe(0o644)
    expect(JSON.parse(await readFile(receipt, 'utf8')).status).toBe('approved')
    expect(await mode(join(dir, 'submission.json'))).toBe(0o640)
  })
  it('公司权限同时检查名单与目录写权限，普通账号不能审核、切层或恢复', async () => {
    await source(raw())
    const { submission } = await submit()
    vi.stubEnv('NOVOSENSE_ADMIN_USERS', 'different-user')
    expect((await hub.snapshot(cwd)).identity).toMatchObject({ isCorporateAdmin: false, canWriteCorporate: true })
    await expect(approve(submission)).rejects.toMatchObject({ status: 403 })
    await expect(hub.reject({ id: submission.id, targetScope: 'corporate', reason: '更正', cwd })).rejects.toMatchObject({ status: 403 })
    await expect(hub.setTier({ name: 'ns-bandgap', tier: 'core' })).rejects.toMatchObject({ status: 403 })
    await expect(hub.restorePrev({ scope: 'corporate', name: 'ns-bandgap', cwd })).rejects.toMatchObject({ status: 403 })
    await mkdir(company)
    await chmod(company, 0o555)
    vi.stubEnv('NOVOSENSE_ADMIN_USERS', userInfo().username)
    try { expect((await identity(await resolvePaths(hub.options, cwd))).isCorporateAdmin).toBe(false) }
    finally { await chmod(company, 0o755) }
  })
  it('个人卡片跟踪状态、公司审核、切换层级、升级与恢复上一版', async () => {
    await source(raw())
    await source(raw('工作区内不同的技能'), 'workspace-personal')
    const { submission } = await submit()
    const initial = await hub.snapshot(cwd)
    expect(initial.pendingReviews.map(s => s.id)).toEqual([submission.id])
    expect(initial.skills.find(s => s.scope === 'global-personal')?.submission?.status).toBe('pending')
    expect(initial.skills.find(s => s.scope === 'workspace-personal')?.submission).toBeUndefined()
    const view = await hub.submission('corporate', submission.id, cwd)
    expect(view.scripts[0]).toMatchObject({ relPath: 'scripts/check.py', content: '# 检查输入\n' })
    expect(parseFrontmatter(view.newRawMarkdown).data.name).toBe('ns-bandgap')
    await expect(approve(submission)).resolves.toMatchObject({ publishedName: 'ns-bandgap', version: '1' })
    const index = join(company, 'current/ns-index/SKILL.md')
    expect(await readFile(index, 'utf8')).toContain(join(company, 'current/ns-bandgap/SKILL.md'))
    expect((await hub.snapshot(cwd)).skills.find(s => s.scope === 'global-personal')?.submission?.status).toBe('approved')
    await hub.setTier({ name: 'ns-bandgap', tier: 'core' })
    expect(await readFile(index, 'utf8')).not.toContain('/ns-bandgap')
    await source(raw('第二版', '2'))
    const upgrade = (await submit()).submission
    expect(upgrade).toMatchObject({ isUpgrade: true, currentVersion: '1' })
    expect((await hub.submission('corporate', upgrade.id, cwd)).currentTier).toBe('core')
    await approve(upgrade)
    expect((await hub.detail('corporate', 'ns-bandgap', cwd)).summary.tier).toBe('core')
    expect((await hub.detail('corporate', 'ns-bandgap', cwd)).body).toContain('第二版')
    await hub.restorePrev({ scope: 'corporate', name: 'ns-bandgap', cwd })
    const restored = await hub.detail('corporate', 'ns-bandgap', cwd)
    expect(restored.body).toContain('检查电路')
    expect(restored.summary).toMatchObject({ version: '1', tier: 'core', hasBackup: true })
    await expect(approve(upgrade)).rejects.toMatchObject({ status: 409 })
    await rm(join(company,'current/ns-bandgap'), { recursive: true })
    await hub.restorePrev({ scope:'corporate', name:'ns-bandgap', cwd })
    expect((await hub.detail('corporate','ns-bandgap',cwd)).summary).toMatchObject({ version:'2', hasBackup:false })
  })
  it.each(['corporate', 'project'] as const)('%s 发布编号独立于名称、版本和个人启停，恢复沿用旧编号', async scope => {
    await mkdir(project)
    if (scope === 'project') await hub.initializeProject({ cwd, projectSkillsDir: project })
    const fake = '11111111-1111-4111-8111-111111111111'
    await source(raw().replace('metadata:', 'metadata:\n  novosensePublicationId: ' + fake))
    const a = (await submit(scope)).submission
    const name = a.targetName
    const state = async (s = a) => (await hub.submission(scope, s.id, cwd)).submission.publicationState
    const card = async () => (await hub.snapshot(cwd)).skills.find(s => s.scope === 'global-personal')?.submission
    expect(await state()).toBeUndefined()
    await approve(a)
    const currentId = async () => parseFrontmatter((await hub.detail(scope, name, cwd)).rawMarkdown).metadata.novosensePublicationId
    const id = await currentId()
    expect(id).not.toBe(fake)
    expect(await state()).toBe('published')
    await hub.toggle({ scope, name, enabled: false, cwd })
    expect(await card()).toMatchObject({ status: 'approved', publicationState: 'published' })
    await hub.unpublish({ scope, name, cwd })
    expect(await card()).toMatchObject({ status: 'approved', publicationState: 'removed' })
    const b = (await submit(scope)).submission
    expect((await card())?.status).toBe('pending')
    await approve(b)
    expect(await currentId()).not.toBe(id)
    expect(await state()).toBe('superseded')
    expect(await state(b)).toBe('published')
    await hub.restorePrev({ scope, name, cwd })
    expect(await currentId()).toBe(id)
    expect(await state()).toBe('published')
    expect(await card()).toMatchObject({ status: 'approved', publicationState: 'superseded' })
    const live = join(scope === 'corporate' ? join(company, 'current') : project, name)
    await rm(live, { recursive: true })
    expect(await state()).toBe('removed')
    expect((await card())?.publicationState).toBe('removed')
  })
  it('刷新中途刚批准的回执不会与批准前的目录比较', async () => {
    await source(raw())
    const a = (await submit()).submission
    const original = submissions.proposals
    const spy = vi.spyOn(submissions, 'proposals').mockImplementation(async (p, actor, scope) => {
      if (scope === 'corporate') await approve(a)
      return original(p, actor, scope)
    })
    try {
      const snapshot = await hub.snapshot(cwd)
      expect(snapshot.skills.find(s => s.scope === 'global-personal')?.submission?.publicationState).toBe('published')
      expect(snapshot.revision).toBeLessThan(hub.revision)
    } finally { spy.mockRestore() }
  })
  it('项目直发与重新导入导出的共享包均生成新编号，不能冒充旧发布', async () => {
    await mkdir(project)
    await source(raw())
    await hub.initializeProject({ cwd, projectSkillsDir: project })
    const a = (await submit('project')).submission
    await approve(a)
    const name = a.targetName
    const pkg = await hub.export('project', name, cwd)
    const state = async () => (await hub.submission('project', a.id, cwd)).submission.publicationState
    await hub.publishProject({ sourceScope: 'global-personal', name: 'bandgap', targetName: name, category: 'circuit-design', cwd })
    expect(await state()).toBe('superseded')
    await hub.restorePrev({ scope: 'project', name, cwd })
    expect(await state()).toBe('published')
    await hub.import({ ...pkg, target: 'project', cwd })
    expect(await state()).toBe('superseded')
  })
  it('缺少编号、文件损坏、目录失联或发布未完成时不误判移除', async () => {
    await source(raw())
    const a = (await submit()).submission
    await approve(a)
    const current = join(company, 'current')
    const skill = join(current, a.targetName, 'SKILL.md')
    const receipt = join(company, '.reviews', createHash('sha256').update(a.id).digest('hex') + '.json')
    const saved = JSON.parse(await readFile(receipt, 'utf8'))
    const original = await readFile(skill, 'utf8')
    expect(parseFrontmatter(original).metadata.novosensePublicationId).toBe(saved.novosensePublicationId)
    expect(saved.publicationState).toBeUndefined()
    const unknown = async () => {
      expect((await hub.snapshot(cwd)).skills.find(s => s.scope === 'global-personal')?.submission)
        .toMatchObject({ status: 'approved', publicationState: 'unknown' })
      expect((await hub.submission('corporate', a.id, cwd)).submission.publicationState).toBe('unknown')
    }
    await rename(current, current + '-offline')
    await unknown()
    await rename(current + '-offline', current)
    const tx = await Publication.begin(company, async () => {})
    await tx.move(join(current, a.targetName), join(tx.temp, 'staged'))
    await unknown()
    await tx.rollback()
    await tx.clean()
    await writeFile(skill, 'broken')
    await unknown()
    await writeFile(skill, original.replace(saved.novosensePublicationId, 'invalid'))
    await unknown()
    await writeFile(skill, original)
    delete saved.novosensePublicationId
    await writeFile(receipt, JSON.stringify(saved))
    await unknown()
  })
  it('项目按 Linux 权限收录，退回意见只回到对应个人卡片', async () => {
    await mkdir(project); await source(raw())
    vi.stubEnv('NOVOSENSE_ADMIN_USERS', '')
    await hub.initializeProject({ cwd, projectSkillsDir: project })
    const rejected = (await submit('project')).submission
    await hub.reject({ id: rejected.id, targetScope: 'project', reason: '请补全脚本参数', cwd })
    expect((await hub.snapshot(cwd)).skills.find(s => s.scope === 'global-personal')?.submission).toMatchObject({
      status: 'rejected', rejectionNote: '请补全脚本参数', reviewer: userInfo().username,
    })
    await approve((await submit('project')).submission)
    expect((await hub.detail('project', 'project-bandgap', cwd)).summary.tier).toBe('direct')
    expect(await readFile(join(project, 'registry.json'), 'utf8')).toContain('project-bandgap')
  })
  it('停用私有技能原子移动，共享项偏好仅写个人文件，索引锁定', async () => {
    await source(raw())
    await approve((await submit()).submission)
    const request = { name: 'bandgap', scope: 'global-personal' as const, cwd }
    await hub.toggle({ ...request, enabled: false })
    expect((await lstat(join(home, 'skills-disabled/bandgap'))).isDirectory()).toBe(true)
    await hub.toggle({ ...request, enabled: true })
    await hub.toggle({ scope: 'corporate', name: 'ns-bandgap', enabled: false, cwd })
    expect((await lstat(join(home, 'novosense-skill-prefs.json'))).mode & 0o777).toBe(0o600)
    expect((await hub.detail('corporate', 'ns-index', cwd)).body).not.toContain('/ns-bandgap')
    expect(await readFile(join(company, 'current/ns-index/SKILL.md'), 'utf8')).toContain('/ns-bandgap')
    await expect(hub.toggle({ scope: 'corporate', name: 'ns-index', enabled: false, cwd })).rejects.toMatchObject({ status: 403 })
  })
  it.each([
    ['global-personal', true], ['global-personal', false], ['workspace-personal', true], ['workspace-personal', false],
  ] as const)('删除 %s 技能（启用 %s），清理偏好并通知重载，不影响同名技能', async (scope, enabled) => {
    const other = scope === 'global-personal' ? 'workspace-personal' : 'global-personal'
    const path = await source(raw(), scope)
    const keep = await source(raw('保留'), other)
    const request = { scope, name: 'bandgap', cwd }
    if (!enabled) await hub.toggle({ ...request, enabled })
    const prefs = join(home, 'novosense-skill-prefs.json')
    const disabled = [other + ':bandgap', 'project:' + project + ':bandgap', 'corporate:ns-bandgap']
    await writeFile(prefs, JSON.stringify({ disabled: [...disabled, scope + ':bandgap'] }))
    const invalidate = vi.fn(), notify = vi.fn(), revision = hub.revision + 1
    hub.invalidators.add(invalidate); hub.changes.add(notify)
    await expect(hub.deletePersonal(request)).resolves.toEqual({ ok: true, name: 'bandgap', revision })
    expect(invalidate).toHaveBeenCalledOnce()
    expect(notify).toHaveBeenCalledWith(revision)
    expect(JSON.parse(await readFile(prefs, 'utf8'))).toEqual({ disabled })
    await expect(lstat(enabled ? path : join(dirname(dirname(path)), 'skills-disabled/bandgap'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(keep, 'SKILL.md'), 'utf8')).toContain('保留')
    expect((await hub.snapshot(cwd)).skills.some(s => s.scope === scope)).toBe(false)
    await expect(hub.deletePersonal(request)).rejects.toMatchObject({ status: 404 })
    expect(hub.revision).toBe(revision)
  })
  it('删除拒绝共享层、非法名、两个同名目录和锁冲突', async () => {
    const path = await source(raw())
    const request = { scope: 'global-personal' as const, name: 'bandgap', cwd }
    for (const scope of ['corporate', 'project']) {
      await expect(hub.deletePersonal({ ...request, scope } as typeof request)).rejects.toMatchObject({ status: 403 })
    }
    for (const name of ['../bandgap', '/etc', 'a/b', '', '..']) {
      await expect(hub.deletePersonal({ ...request, name })).rejects.toMatchObject({ status: 400 })
    }
    await exclusive(home, async () => {
      await expect(hub.deletePersonal(request)).rejects.toMatchObject({ status: 409 })
    })
    await mkdir(join(home, 'skills-disabled/bandgap'), { recursive: true })
    await expect(hub.deletePersonal(request)).rejects.toMatchObject({ status: 409 })
    expect(await readFile(join(path, 'SKILL.md'), 'utf8')).toBe(raw())
  })
  it.each(['.dsh', '.dsh/skills', '.dsh/skills-disabled', '.dsh/skills/bandgap'])('删除拒绝软链接 %s', async part => {
    const path = await source(raw())
    const link = join(cwd, part)
    await mkdir(dirname(link), { recursive: true })
    await symlink(part === '.dsh' ? home : part.endsWith('bandgap') ? path : dirname(path), link)
    await expect(hub.deletePersonal({ scope: 'workspace-personal', name: 'bandgap', cwd })).rejects.toMatchObject({ status: 403 })
    expect(await readFile(join(path, 'SKILL.md'), 'utf8')).toBe(raw())
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
  })
  it('删除拒绝祖先目录软链接、非本人属主及越权跨工作区会话', async () => {
    const wsSkill = join(cwd, '.dsh/skills/ws-only')
    await mkdir(wsSkill, { recursive: true })
    await writeFile(join(wsSkill, 'SKILL.md'), raw('ws-only'))
    const cwdLink = join(dirname(cwd), 'ws-symlink')
    await symlink(cwd, cwdLink)
    await expect(hub.deletePersonal({ scope: 'workspace-personal', name: 'ws-only', cwd: cwdLink })).rejects.toMatchObject({ status: 403 })
    expect(await readFile(join(wsSkill, 'SKILL.md'), 'utf8')).toBe(raw('ws-only'))

    const uidSpy = vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 1000) + 9999)
    try {
      await expect(hub.deletePersonal({ scope: 'workspace-personal', name: 'ws-only', cwd })).rejects.toMatchObject({ status: 403 })
      expect(await readFile(join(wsSkill, 'SKILL.md'), 'utf8')).toBe(raw('ws-only'))
    } finally {
      uidSpy.mockRestore()
    }

    const otherCwd = join(dirname(cwd), 'other-ws')
    await mkdir(otherCwd, { recursive: true })
    const sessionBound = new SkillHub(hub.options, id => (id === 'sess-1' ? otherCwd : undefined))
    await expect(sessionBound.deletePersonal({ scope: 'workspace-personal', name: 'ws-only', cwd })).rejects.toMatchObject({ status: 403 })
    await expect(sessionBound.deletePersonal({ scope: 'workspace-personal', name: 'ws-only', cwd, sessionId: 'unknown' })).rejects.toMatchObject({ status: 403 })
    await expect(sessionBound.deletePersonal({ scope: 'workspace-personal', name: 'ws-only', cwd, sessionId: 'sess-1' })).rejects.toMatchObject({ status: 403 })
    expect(await readFile(join(wsSkill, 'SKILL.md'), 'utf8')).toBe(raw('ws-only'))

    const matching = new SkillHub(hub.options, id => (id === 'sess-ok' ? cwd : undefined))
    await expect(matching.deletePersonal({ scope: 'workspace-personal', name: 'ws-only', cwd, sessionId: 'sess-ok' })).resolves.toMatchObject({ ok: true, name: 'ws-only' })
    await expect(lstat(wsSkill)).rejects.toThrow()
  })
  it('个人技能目录与项目共享目录重合时禁止越权删除', async () => {
    const path = await source(raw())
    const overlap = new SkillHub({ ...hub.options, projectSkillsDir: dirname(path) })
    await expect(overlap.deletePersonal({ scope: 'global-personal', name: 'bandgap', cwd })).rejects.toMatchObject({ status: 403 })
    expect(await readFile(join(path, 'SKILL.md'), 'utf8')).toBe(raw())
  })
  it('偏好文件损坏时中止个人删除并保留原内容', async () => {
    const path = await source(raw())
    await writeFile(join(home, 'novosense-skill-prefs.json'), '{broken')
    await expect(hub.deletePersonal({ scope: 'global-personal', name: 'bandgap', cwd })).rejects.toThrow(/记录格式/)
    expect(await readFile(join(path, 'SKILL.md'), 'utf8')).toBe(raw())
    expect(hub.revision).toBe(0)
  })
  it.each(['corporate', 'project'] as const)('管理员下线 %s，轮换备份、刷新清单并支持离线恢复', async scope => {
    await mkdir(project)
    if (scope === 'project') await hub.initializeProject({ cwd, projectSkillsDir: project })
    await source(raw())
    const { submission } = await submit(scope)
    await approve(submission)
    await source(raw('最新内容', '2'))
    await approve((await submit(scope)).submission)
    const name = submission.targetName
    const base = scope === 'corporate' ? company : project
    const live = scope === 'corporate' ? join(company, 'current', name) : join(project, name)
    const backup = join(base, scope === 'corporate' ? 'backup' : '.backup', name + '.prev')
    const index = join(company, 'current/ns-index/SKILL.md')
    const registry = join(base, 'registry.json')
    const other = { name: 'other', version: '1' }
    await writeFile(registry, JSON.stringify([...JSON.parse(await readFile(registry, 'utf8')), other]))
    if (scope === 'corporate') expect(await readFile(index, 'utf8')).toContain('/' + name)
    expect(await readFile(join(backup, 'SKILL.md'), 'utf8')).toContain('检查电路')
    const invalidate = vi.fn(), revision = hub.revision + 1
    hub.invalidators.add(invalidate)
    await expect(hub.unpublish({ scope, name, cwd })).resolves.toEqual({ ok: true, name, revision })
    expect(invalidate).toHaveBeenCalledOnce()
    await expect(lstat(live)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(backup, 'SKILL.md'), 'utf8')).toContain('最新内容')
    expect(JSON.parse(await readFile(backup + '.json', 'utf8'))).toMatchObject({ name, version: '2' })
    expect(JSON.parse(await readFile(registry, 'utf8'))).toEqual([other])
    if (scope === 'corporate') expect(await readFile(index, 'utf8')).not.toContain('/' + name)
    else await expect(lstat(index)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await hub.snapshot(cwd)).skills.some(s => s.name === name)).toBe(false)
    await expect(hub.unpublish({ scope, name, cwd })).rejects.toMatchObject({ status: 404 })
    await hub.restorePrev({ scope, name, cwd })
    expect((await hub.detail(scope, name, cwd)).body).toContain('最新内容')
  })
  it('公司总目录缩短时删除旧附页，不留下已下线条目的路径', async () => {
    await source(raw())
    await approve((await submit()).submission)
    const refs = join(company, 'current/ns-index/references')
    await mkdir(refs, { recursive: true })
    await writeFile(join(refs, 'catalog.md'), '旧目录 /ns-bandgap')
    await writeFile(join(refs, 'other.md'), '保留')
    await hub.unpublish({ scope: 'corporate', name: 'ns-bandgap', cwd })
    await expect(lstat(join(refs, 'catalog.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(refs, 'other.md'), 'utf8')).toBe('保留')
  })
  it('公司与项目均拒绝普通同事下线，管理员也不能移除内置入口', async () => {
    await mkdir(project)
    vi.stubEnv('NOVOSENSE_ADMIN_USERS', '')
    await chmod(project, 0o555)
    try {
      await expect(hub.unpublish({ scope: 'corporate', name: 'ns-demo', cwd })).rejects.toMatchObject({ status: 403 })
      await expect(hub.unpublish({ scope: 'project', name: 'demo', cwd })).rejects.toMatchObject({ status: 403 })
    } finally { await chmod(project, 0o755) }
    vi.stubEnv('NOVOSENSE_ADMIN_USERS', userInfo().username)
    for (const scope of ['corporate', 'project'] as const) {
      for (const name of ['ns-index', 'ns-skill-creator-lite', 'ns-skill-creator']) {
        await expect(hub.unpublish({ scope, name, cwd })).rejects.toMatchObject({ status: 403, code: 'protectedSkill' })
      }
      await expect(hub.unpublish({ scope, name: '../demo', cwd })).rejects.toMatchObject({ status: 400 })
    }
    expect(hub.revision).toBe(0)
  })
  it('下线写清单失败时恢复线上技能、旧备份及总目录', async () => {
    await source(raw())
    await approve((await submit()).submission)
    await source(raw('第二版', '2'))
    await approve((await submit()).submission)
    const revision = hub.revision
    await writeFile(join(company, 'registry.json'), '{broken')
    await expect(hub.unpublish({ scope: 'corporate', name: 'ns-bandgap', cwd })).rejects.toThrow(/记录格式/)
    expect(await readFile(join(company, 'current/ns-bandgap/SKILL.md'), 'utf8')).toContain('第二版')
    expect(await readFile(join(company, 'backup/ns-bandgap.prev/SKILL.md'), 'utf8')).toContain('检查电路')
    expect(await readFile(join(company, 'current/ns-index/SKILL.md'), 'utf8')).toContain('/ns-bandgap')
    expect(hub.revision).toBe(revision)
  })
  it('审核绑定到实际查看的快照，内容被换掉后拒绝发布', async () => {
    await source(raw())
    const s = (await submit()).submission
    await writeFile(join(queue, s.id.split('#')[0], 'payload/scripts/check.py'), 'print(2)')
    await expect(approve(s)).rejects.toMatchObject({ status: 409 })
    await expect(lstat(join(company, 'current/ns-bandgap'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('同一共享目录不能通过项目路径绕过公司管理员名单', async () => {
    const same = new SkillHub({ ...hub.options, sharedSkillsDir: project })
    await mkdir(project)
    vi.stubEnv('NOVOSENSE_ADMIN_USERS', '')
    const s = await same.snapshot(cwd)
    expect(s.context.hasProjectSkillsDir).toBe(false)
    expect(s.identity).toMatchObject({ isCorporateAdmin: false, isProjectAdmin: false })
    await expect(same.restorePrev({ scope: 'project', name: 'demo', cwd })).rejects.toMatchObject({ status: 403 })
  })
  it('清单损坏时保留公司内置入口，公布失败时回滚先前的目录更改', async () => {
    await source(raw())
    await approve((await submit()).submission)
    await writeFile(join(company,'registry.json'),'{broken')
    const s = await hub.snapshot(cwd)
    expect(s.skills.map(x => x.name)).toEqual(expect.arrayContaining(['ns-index','ns-skill-creator','ns-skill-creator-lite']))
    await source(raw('尚未发布','2'))
    const next = (await submit()).submission
    await expect(approve(next)).rejects.toThrow(/记录格式/)
    expect((await hub.detail('corporate','ns-bandgap',cwd)).body).toContain('检查电路')
  })
  it('并发写入返回冲突，下一次管理操作可恢复上次中断的发布', async () => {
    await mkdir(company)
    await exclusive(company, async () => {
      await expect(exclusive(company,async () => {})).rejects.toMatchObject({status:409})
    })
    const live=join(company,'current'), prev=join(company,'old')
    await mkdir(live)
    await writeFile(join(live,'SKILL.md'),'原文')
    const tx=await Publication.begin(company,async () => {})
    await tx.move(live,prev)
    await tx.replaceText(join(company,'registry.json'),'[]')
    const rebuild=vi.fn(async () => {})
    const recovered=await Publication.begin(company,rebuild)
    expect(rebuild).toHaveBeenCalledOnce()
    expect(await readFile(join(live,'SKILL.md'),'utf8')).toBe('原文')
    await expect(lstat(join(company,'registry.json'))).rejects.toMatchObject({code:'ENOENT'})
    await recovered.commit()
    await recovered.clean()
  })
  it('包含软链接的个人技能不能提报或导出', async () => {
    const src = await source(raw())
    await symlink(join(src, 'SKILL.md'), join(src, 'linked.md'))
    expect((await hub.detail('global-personal', 'bandgap', cwd)).lint).toMatchObject({
      ok: false, issues: [expect.objectContaining({ severity: 'error', file: 'linked.md' })],
    })
    await expect(submit()).rejects.toThrow(/链接/)
    await expect(hub.export('global-personal', 'bandgap', cwd)).rejects.toThrow(/链接/)
  })
  it('导出导入个人目录或审核队列，保留脚本且拒绝重复覆盖', async () => {
    await source(raw())
    const exported = await hub.export('global-personal', 'bandgap', cwd)
    const input = { ...exported, target: 'workspace-personal' as const, cwd }
    expect(await hub.import(input)).toMatchObject({ ok: true, name: 'bandgap' })
    await expect(hub.import(input)).rejects.toMatchObject({ status: 409, code: 'alreadyExists' })
    await hub.toggle({ scope: input.target, name: 'bandgap', enabled: false, cwd })
    await expect(hub.import(input)).rejects.toMatchObject({ status: 409, code: 'alreadyExists' })
    expect((await hub.file('workspace-personal', 'bandgap', 'scripts/check.py', cwd)).content).toBe('# 检查输入\n')
    await hub.import({ ...input, target: 'corporate-submission', targetName: 'ns-from-package' })
    expect((await hub.snapshot(cwd)).pendingReviews.map(q => q.targetName)).toEqual(['ns-from-package'])
  })
})


describe('SGID 公司队列 flat-v2', () => {
  const mode = async (path: string) => (await lstat(path)).mode & 0o7777
  async function enableGroup() {
    const group = execFileSync('id', ['-gn'], { encoding: 'utf8', timeout: 3000 }).trim()
    vi.stubEnv('NOVOSENSE_ADMIN_GROUP', group)
    await mkdir(company, { recursive: true })
    await chmod(company, 0o2775)
    await mkdir(queue, { recursive: true })
    await chmod(queue, 0o3777)
  }
  it('随机单文件、旧目录共存，审核重算脚本并忽略伪造的状态和回执字段', async () => {
    const personal = await source(raw())
    const legacy = (await submit()).submission
    await enableGroup()
    await writeFile(join(personal, 'scripts/check.py'), '#!/usr/bin/env python3\nprint(123)')
    const s = (await submit()).submission
    const names = await readdir(queue)
    const file = names.find(name => name.endsWith('.json'))!
    expect(names).toHaveLength(2)
    expect(file).toMatch(/^[a-f0-9]{32}\.submission\.json$/)
    const path = join(queue, file)
    expect(await mode(path)).toBe(0o640)
    expect((await lstat(path)).gid).toBe((await lstat(queue)).gid)
    const record = JSON.parse(await readFile(path, 'utf8'))
    expect(record).toMatchObject({ version: 'flat-v2', submitterUid: userInfo().uid })
    Object.assign(record.proposal, { status: 'approved', reviewer: 'fake', rejectionNote: 'fake', lint: {}, hasScripts: false })
    await writeFile(path, JSON.stringify(record))
    expect((await hub.snapshot(cwd)).pendingReviews.map(x => x.id)).toEqual(expect.arrayContaining([legacy.id, s.id]))
    const detail = await hub.submission('corporate', s.id, cwd)
    expect(detail.submission).toMatchObject({ status: 'pending', reviewer: undefined, rejectionNote: undefined, hasScripts: true })
    expect(detail.scripts[0].content).toContain('print(123)')
    await approve(s)
    expect((await hub.submission('corporate', s.id, cwd)).submission.publicationState).toBe('published')
    expect((await hub.snapshot(cwd)).skills.find(v => v.scope === 'global-personal')?.submission?.publicationState).toBe('published')
    await expect(approve(s)).rejects.toMatchObject({ status: 409 })
    await hub.reject({ targetScope: 'corporate', id: legacy.id, reason: '使用新版', cwd })
    expect((await hub.submission('corporate', legacy.id, cwd)).submission.status).toBe('rejected')
    expect((await hub.submission('corporate', s.id, cwd)).submission.reviewer).toBe(userInfo().username)
    const hash = createHash('sha256').update(s.id).digest('hex')
    expect(await mode(join(company, '.reviews'))).toBe(0o2731)
    for (const name of ['.reviews/' + hash + '.json', 'registry.json', 'current/ns-index/SKILL.md', 'current/ns-bandgap/SKILL.md'])
      expect(await mode(join(company, name))).toBe(0o664)
    for (const name of ['current', 'backup', 'current/ns-bandgap', 'current/ns-bandgap/scripts', 'current/ns-index'])
      expect(await mode(join(company, name))).toBe(0o2775)
    expect(await mode(join(company, 'current/ns-bandgap/scripts/check.py'))).toBe(0o775)
    expect(JSON.parse(await readFile(path, 'utf8')).proposal.reviewer).toBe('fake')
  })
  it('审阅后再校验属主、大小、链接和压缩包，阻止替换文件或复用原编号', async () => {
    await enableGroup()
    await source(raw())
    const s = (await submit()).submission
    const path = join(queue, (await readdir(queue))[0])
    const original = await readFile(path, 'utf8')
    const record = JSON.parse(original)
    await hub.submission('corporate', s.id, cwd)
    const tree = unpack(record.payload)
    tree.set('scripts/check.py', 'print(2)')
    await writeFile(path, JSON.stringify({ ...record, payload: pack(tree).toString('base64') }))
    await expect(approve(s)).rejects.toMatchObject({ status: 409 })
    for (const patch of [{ version: 1 }, { submitterUid: userInfo().uid + 1 }, { payload: 'invalid!' },
      { proposal: { ...record.proposal, note: '伪造说明' } }, { proposal: { ...record.proposal, submitter: 'root' } }]) {
      await writeFile(path, JSON.stringify({ ...record, ...patch }))
      await expect(approve(s)).rejects.toThrow()
    }
    await truncate(path, 6 * 1024 * 1024)
    await expect(approve(s)).rejects.toMatchObject({ status: 413 })
    await writeFile(path, original)
    const other = join(queue, 'other')
    await link(path, other)
    await expect(approve(s)).rejects.toMatchObject({ status: 403 })
    await rm(other)
    await rename(path, other)
    await symlink(other, path)
    await expect(approve(s)).rejects.toMatchObject({ status: 403 })
    expect((await hub.snapshot(cwd)).pendingReviews).toHaveLength(0)
    await expect(lstat(join(company, 'current/ns-bandgap'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('名单内但未加入进程组的账号不能审核，组查询异常不退回单管理员', async () => {
    await enableGroup()
    const bin = join(root, 'bin')
    await mkdir(bin)
    vi.stubEnv('PATH', bin + ':' + process.env.PATH)
    vi.stubEnv('NOVOSENSE_ADMIN_GROUP', 'team')
    const cmd = join(bin, 'getent')
    await writeFile(cmd, '#!/bin/sh\nif [ "$1" = group ]; then echo "team:x:4000000:' + userInfo().username + '"; else exec /usr/bin/getent "$@"; fi\n', { mode: 0o755 })
    expect((await hub.snapshot(cwd)).identity.isCorporateAdmin).toBe(false)
    await writeFile(cmd, '#!/bin/sh\nexit 2\n')
    await expect(hub.snapshot(cwd)).rejects.toThrow(/NSS/)
  })
})

it('同一私有技能的两条提报分别跟踪审核和发布，项目切换后仅保留公司记录', async () => {
  await mkdir(project)
  await source(raw())
  await expect(submit('project')).rejects.toMatchObject({ status: 403 })
  await hub.initializeProject({ cwd, projectSkillsDir: project })
  const corporate = (await submit()).submission
  const first = (await submit('project')).submission
  expect(first.id).toMatch(/^flat-v2\//)
  const inbox = join(dirname(project), 'skills-submissions')
  const file = join(inbox, first.id.split('/')[1].split('#')[0] + '.submission.json')
  expect((await lstat(file)).mode & 0o7777).toBe(0o640)
  expect((await hub.snapshot(cwd)).pendingReviews).toHaveLength(2)
  await approve(corporate)
  await hub.reject({ id: first.id, targetScope: 'project', reason: '补充测试', cwd })
  const card = async (at = cwd) => (await hub.snapshot(at)).skills.find(s => s.scope === 'global-personal')!
  expect((await card()).submissions).toMatchObject({
    corporate: { id: corporate.id, status: 'approved', publicationState: 'published' },
    project: { id: first.id, status: 'rejected', rejectionNote: '补充测试' },
  })
  const next = (await submit('project')).submission
  await approve(next)
  await hub.unpublish({ scope: 'project', name: next.targetName, cwd })
  expect((await card()).submissions).toMatchObject({
    corporate: { id: corporate.id, publicationState: 'published' },
    project: { id: next.id, publicationState: 'removed' },
  })
  expect((await card(root)).submissions?.project).toBeUndefined()
  expect((await card(root)).submission?.id).toBe(corporate.id)
  await chmod(inbox, 0o1777)
  expect((await hub.snapshot(cwd)).context.canSubmitProject).toBe(false)
  await expect(submit('project')).rejects.toMatchObject({ status: 403 })
})
