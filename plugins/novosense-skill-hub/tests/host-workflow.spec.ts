import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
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
    await approve(upgrade)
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
  it('项目按 Linux 权限收录，退回意见只回到对应个人卡片', async () => {
    await mkdir(project); await source(raw())
    vi.stubEnv('NOVOSENSE_ADMIN_USERS', '')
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
    await expect(hub.import(input)).rejects.toMatchObject({ status: 409 })
    expect((await hub.file('workspace-personal', 'bandgap', 'scripts/check.py', cwd)).content).toBe('# 检查输入\n')
    await hub.import({ ...input, target: 'corporate-submission', targetName: 'ns-from-package' })
    expect((await hub.snapshot(cwd)).pendingReviews.map(q => q.targetName)).toEqual(['ns-from-package'])
  })
})

