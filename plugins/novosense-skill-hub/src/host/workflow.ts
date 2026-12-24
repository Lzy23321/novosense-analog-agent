import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { realpath, rename, rm } from 'node:fs/promises'
import { AUTHOR_SKILL_NAME, INDEX_SKILL_NAME, PROTECTED_SHARED_SKILLS } from '../shared/constants'
import type { ApproveRequest, CorporateTier, DeletePersonalRequest, ImportRequest, InitializeProjectRequest, LintIssue, ProjectBindingRequest, PublishProjectRequest, RejectRequest, RestorePrevRequest, SetTierRequest, SharedTargetScope, SkillHubIdentity, SkillHubSnapshot, SkillScope, SubmitRequest, ToggleRequest, UnpublishRequest } from '../shared/types'
import { category, detail, findSkill, personalCatalog, personalScope, preferences, prefKey, PublicationIndex, registry, sharedCatalog, skillTree, writeIndex, type RegistryRow } from './catalog'
import { atomicText, codeIs, dir, failMissing, HubError, info, pinnedDir, readJson, readTree, relativeFile, requireValue, temporary, validName, writeTree, type Tree } from './files'
import { parseFrontmatter, rewrite, scalar } from './frontmatter'
import { admin, canSubmit, identity, projectSubmissionState } from './identity'
import { lengthOf, requireClean } from './linter'
import { resolvePaths, type Options, type Paths } from './paths'
import { createProposal, mirrorReview, noteText, proposals, readProposal, receiptPath, sharedScope, submissionDetail, type Proposal } from './submissions'
import { pack, unpack } from './tarball'
import { browseProjectDirs, updateBinding, verifyProjectTarget } from './project-binding'
import { initializeInbox, projectInbox } from './project-inbox'
import { normalizeHome } from './project-discovery'
import { removePersonalSkill } from './personal'
import { exclusive, Publication } from './publication'

export function skillScope(value: unknown): asserts value is SkillScope {
  requireValue(value === 'corporate' || value === 'project' || value === 'global-personal' || value === 'workspace-personal', '技能层级无效')
}
function validTier(value: unknown): asserts value is CorporateTier {
  requireValue(value === 'core' || value === 'catalog', '公司技能层级无效')
}
function checkProjectTarget(p: Paths, expected?: string, required = false) {
  if (required) requireValue(typeof expected === 'string' && expected.length > 0, '项目关联已变更，请刷新后重试', 409)
  if (expected !== undefined) requireValue(expected === p.project, '项目关联已变更，请刷新后重试', 409)
}
async function manage<T>(p: Paths, actor: SkillHubIdentity, scope: SharedTargetScope, action: (tx: Publication) => Promise<T>) {
  admin(actor, scope)
  const root = p.shared(scope)
  if (!root) throw failMissing()
  if (scope === 'project') await verifyProjectTarget(p, root)
  await p.sharedDir(scope, root)
  if (scope === 'project') {
    await pinnedDir(root, async () => {
      requireValue(await realpath(root) === root, '项目技能目录无效或包含符号链接', 403)
    })
    await verifyProjectTarget(p, root)
  }
  return exclusive(root, async () => {
    if (scope === 'project') {
      requireValue((await info(root))?.isDirectory() && await realpath(root) === root, '项目技能目录无效或包含符号链接', 403)
      await verifyProjectTarget(p, root)
    }
    await p.sharedDir(scope, p.current(scope)!)
    await p.sharedDir(scope, p.backup(scope)!)
    const rebuild = async () => { if (scope === 'corporate') await writeIndex(p) }
    const group = scope === 'project' ? (await p.projectPolicy())?.group : undefined
    const coManaged = scope === 'corporate' ? !!process.env.NOVOSENSE_ADMIN_GROUP : group && !group.personal
    const groupWrite = scope !== 'project' || !!group
    const tx = await Publication.begin(root, rebuild, coManaged ? 0o664 : 0o644, groupWrite)
    let result: T
    try {
      result = await action(tx)
      await tx.commit()
    } catch (error) {
      const changed = tx.changed
      try {
        await tx.rollback()
        if (changed) await rebuild()
        await tx.clean()
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], '发布恢复记录已保留，下一次操作会继续恢复')
      }
      throw error
    }
    await tx.clean()
    return result
  })
}
async function saveDecision(tx: Publication, p: Paths, scope: SharedTargetScope, s: Proposal) {
  const path = receiptPath(p, scope, s.id)
  await p.sharedDir(scope, dirname(path), 0o731)
  await tx.replaceText(path, JSON.stringify(s))
}
async function updateRegistry(tx: Publication, p: Paths, scope: SharedTargetScope, row: RegistryRow | string) {
  const rows = await registry(p, scope)
  if (typeof row === 'string') delete rows[row]
  else rows[row.name] = row
  await tx.replaceText(join(p.shared(scope)!, 'registry.json'), JSON.stringify(Object.values(rows).sort((a,b) => a.name.localeCompare(b.name)), null, 2))
  if (scope === 'corporate') await writeIndex(p)
}
function toRow(s: RegistryRow): RegistryRow {
  const { name, title, category, tier, version, author, reviewedBy, updatedAt } = s
  return { name, title, category, tier, version, author, reviewedBy, updatedAt }
}
async function savePrevious(tx: Publication, p: Paths, scope: SharedTargetScope, from: string, row: RegistryRow) {
  const backup = join(p.backup(scope)!, row.name + '.prev')
  await tx.stash(backup)
  await tx.move(from, backup)
  await tx.replaceText(backup + '.json', JSON.stringify(toRow(row)))
}
function reviewed(s: Proposal, actor: SkillHubIdentity, status: 'approved' | 'rejected', rejectionNote?: string): Proposal {
  const { publicationState, novosensePublicationId, ...proposal } = s
  return { ...proposal, status, reviewer: actor.username, reviewedAt: new Date().toISOString(), rejectionNote }
}

async function publish(tx: Publication, p: Paths, actor: SkillHubIdentity, scope: SharedTargetScope,
  tree: Tree, s: Pick<Proposal, 'targetName' | 'category' | 'submitter'>, requestedTier?: CorporateTier) {
  const name = s.targetName
  requireValue(name !== INDEX_SKILL_NAME, '总目录由系统生成', 403)
  requireClean(tree, scope, name)
  const prev = (await sharedCatalog(p, scope, { disabled: [] }, false)).find(v => v.name === name)
  const raw = tree.get('SKILL.md')!
  const meta = parseFrontmatter(raw).metadata
  const version = scalar(meta.version) || (prev && /^\d+$/.test(prev.version) ? String(Number(prev.version) + 1) : '1')
  const tier = scope === 'project' ? 'direct' : name === AUTHOR_SKILL_NAME ? 'core' : requestedTier || (prev?.tier === 'core' ? 'core' : 'catalog')
  const row: RegistryRow = { name, title: scalar(meta.title) || undefined, category: s.category, tier, version, author: scalar(meta.author) || s.submitter,
    reviewedBy: actor.username, updatedAt: new Date().toISOString() }
  // A new publication never inherits an ID from a submission or imported archive.
  // restorePrev moves the original tree intact, retaining its publication identity.
  const novosensePublicationId = randomUUID()
  tree.set('SKILL.md', rewrite(raw, name, { category: row.category, tier, version, author: row.author, novosensePublicationId }))
  const stage = join(tx.temp, 'next')
  const groupWrite = scope === 'corporate' ? !!process.env.NOVOSENSE_ADMIN_GROUP : !!(await p.projectPolicy())?.group
  const treeMode = groupWrite ? 0o775 : 0o755
  await writeTree(stage, tree, treeMode)
  const live = join(p.current(scope)!, name)
  if (await info(live)) {
    requireValue(prev && !prev.builtin, '现有技能目录无效，请先核对', 409)
    await savePrevious(tx, p, scope, live, prev)
  } else if (prev?.builtin) {
    const baseline = join(tx.temp, 'baseline')
    await writeTree(baseline, await skillTree(p, prev), treeMode)
    await savePrevious(tx, p, scope, baseline, prev)
  }
  await tx.move(stage, live)
  await updateRegistry(tx, p, scope, row)
  return { publishedName: name, version, novosensePublicationId }
}

async function directPublish(p: Paths, tree: Tree, name: string, group: unknown, expected?: string, requireExpected = false) {
  checkProjectTarget(p, expected, requireExpected)
  const actor = await identity(p)
  admin(actor, 'project')
  validName(name)
  const raw = tree.get('SKILL.md')!
  const id = category(group ?? parseFrontmatter(raw).metadata.category)
  tree.set('SKILL.md', rewrite(raw, name, { category: id }))
  // Validate before manage() creates the first shared directory.
  requireClean(tree, 'project', name)
  return manage(p, actor, 'project', tx => publish(tx, p, actor, 'project', tree,
    { targetName: name, category: id, submitter: actor.username }))
}

export class SkillHub {
  revision = 0
  readonly changes = new Set<(revision: number) => void>()
  readonly observers = new Set<(p: Paths) => Promise<void>>()
  readonly invalidators = new Set<() => void>()
  constructor(readonly options: Options = {}, private readonly sessionCwd?: (id: string) => string | undefined) {}
  notify = () => {
    this.revision++
    for (const change of this.changes) change(this.revision)
  }
  private changed() {
    for (const invalidate of this.invalidators) invalidate()
    this.notify()
    return this.revision
  }
  async snapshot(cwd?: string, sessionId?: string): Promise<SkillHubSnapshot> {
    const revision = this.revision
    const p = await resolvePaths(this.options, (sessionId && this.sessionCwd?.(sessionId)) || cwd)
    const actor = await identity(p), prefs = await preferences(p)
    await Promise.all(Array.from(this.observers, observe => observe(p)))
    // A receipt is committed after its live tree. Never pair a fresh approval
    // with a directory listing taken before that approval.
    const shared = async (scope: SharedTargetScope) => {
      const queue = await proposals(p, actor, scope)
      const live = queue.some(q => q.status === 'approved' && q.submitter === actor.username) ? new PublicationIndex() : undefined
      const skills = await sharedCatalog(p, scope, prefs, true, live)
      if (queue.some(q => q.status === 'pending')) {
        const versions = new Map(skills.map(s => [s.name, s.version]))
        for (const q of queue) if (q.status === 'pending') {
          q.currentVersion = versions.get(q.targetName)
          q.isUpgrade = versions.has(q.targetName)
        }
      }
      return { queue, skills, live }
    }
    const [corporate, project, ws, home] = await Promise.all([
      shared('corporate'), shared('project'), personalCatalog(p, 'workspace-personal'), personalCatalog(p, 'global-personal'),
    ])
    const queue = [...corporate.queue, ...project.queue].sort((a,b) => b.submittedAt.localeCompare(a.submittedAt) || b.id.localeCompare(a.id))
    for (const s of [...ws, ...home]) {
      for (const proposal of queue) {
        if (proposal.submitter !== actor.username || proposal.sourceName !== s.name || proposal.sourceScope !== s.scope ||
            (proposal.workspace && proposal.workspace !== p.cwd) || s.submissions?.[proposal.targetScope]) continue
        const { id, targetScope, targetName, status, rejectionNote, reviewer, reviewedAt, submittedAt } = proposal
        const live = targetScope === 'corporate' ? corporate.live : project.live
        const publicationState = status === 'approved' ? live?.state(targetName, proposal.novosensePublicationId) : undefined
        s.submissions ??= {}
        s.submissions[targetScope] = { id, targetScope, targetName, status, publicationState, rejectionNote, reviewer, reviewedAt, submittedAt }
        s.submission ??= s.submissions[targetScope]
        if (s.submissions.corporate && s.submissions.project) break
      }
    }
    const inbox = await projectSubmissionState(p, actor.username)
    return { revision, identity: actor, skills: [...corporate.skills, ...project.skills, ...ws, ...home],
      pendingReviews: queue.filter(q => q.status === 'pending' && (q.targetScope === 'corporate' ? actor.isCorporateAdmin : actor.isProjectAdmin)),
      context: { cwd: p.cwd, corporateSkillsDir: p.companyRoot, projectRoot: p.projectRoot, projectName: p.projectRoot && basename(p.projectRoot),
        projectSkillsDir: p.hasProjectSkillsDir ? p.project : undefined, hasProjectSkillsDir: p.hasProjectSkillsDir,
        projectSource: !p.hasProjectSkillsDir ? 'unlinked' : p.projectManual ? 'manual' : 'auto',
        projectOverride: p.projectOverride, projectDisabled: p.projectDisabled, projectEmptyReadOnly: p.projectEmptyReadOnly,
        canSubmitCorporate: await canSubmit(p, 'corporate', actor.username), projectInbox: inbox, canSubmitProject: inbox === 'ready' } }
  }
  async browseProject(path?: string, cwd?: string, sessionId?: string) {
    const p = await resolvePaths(this.options, (sessionId && this.sessionCwd?.(sessionId)) || cwd)
    return browseProjectDirs(p, path)
  }
  private async boundPaths(input: ProjectBindingRequest | InitializeProjectRequest) {
    let effectiveCwd = input.cwd
    if (this.sessionCwd) {
      requireValue(typeof input.sessionId === 'string' && input.sessionId.length > 0, '请从当前会话工作区修改项目关联', 403)
      const boundCwd = this.sessionCwd(input.sessionId)
      requireValue(typeof boundCwd === 'string' && boundCwd.length > 0, '无法识别当前会话工作区', 403)
      if (input.cwd !== undefined) {
        requireValue(await normalizeHome(resolve(input.cwd)) === await normalizeHome(resolve(boundCwd)), '工作区与当前会话不一致', 403)
      }
      effectiveCwd = boundCwd
    } else {
      requireValue(typeof input.cwd === 'string' && input.cwd.length > 0, '请选择要关联的工作区')
    }
    return resolvePaths(this.options, effectiveCwd)
  }
  async initializeProject(input: InitializeProjectRequest) {
    const p = await this.boundPaths(input)
    checkProjectTarget(p, input.projectSkillsDir, true)
    const actor = await identity(p)
    admin(actor, 'project')
    const inbox = await projectInbox(p)
    if (inbox.state === 'flat') return { ok: true, revision: this.revision }
    requireValue(inbox.state === 'uninitialized', '请核对项目提报箱与管理员组，已有目录不会被覆盖', 403)
    await manage(p, actor, 'project', async tx => {
      const locked = await projectInbox(p)
      if (locked.state === 'flat') return
      requireValue(locked.state === 'uninitialized', '提报箱已变更，请刷新后重试', 409)
      const root = p.shared('project')!
      await p.sharedDir('project', join(root, '.reviews'), 0o731)
      const registryPath = join(root, 'registry.json')
      if (!await info(registryPath)) await tx.replaceText(registryPath, '[]')
      else await registry(p, 'project')
      await initializeInbox(p)
    })
    return { ok: true, revision: this.changed() }
  }
  async projectBinding(input: ProjectBindingRequest) {
    const p = await this.boundPaths(input)
    const result = await updateBinding(p, input)
    return { ok: true, ...result, revision: this.changed() }
  }
  private async load(scope: SkillScope, name: string, cwd?: string, report?: (file: string, message: string) => void) {
    skillScope(scope); validName(name)
    const paths = await resolvePaths(this.options, cwd)
    const { summary, list } = await findSkill(paths, scope, name)
    return { summary, tree: await skillTree(paths, summary, list, report) }
  }
  async detail(scope: SkillScope, name: string, cwd?: string) {
    const issues: LintIssue[] = []
    const { summary, tree } = await this.load(scope, name, cwd, (file, message) => {
      issues.push({ code: 'unsafe-file', severity: 'error', file, message })
    })
    const result = detail(summary, tree)
    if (issues.length) { result.lint.ok = false; result.lint.issues.push(...issues) }
    return result
  }
  async file(scope: SkillScope, name: string, relPath: string, cwd?: string) {
    relativeFile(relPath)
    const { tree } = await this.load(scope, name, cwd)
    const content = tree.get(relPath)
    if (content === undefined) throw failMissing()
    return { relPath, content, charCount: lengthOf(content), truncated: false }
  }
  async toggle({ scope, name, enabled, cwd }: ToggleRequest) {
    skillScope(scope); validName(name)
    requireValue(typeof enabled === 'boolean', '启停状态无效')
    requireValue(scope !== 'corporate' || name !== INDEX_SKILL_NAME || enabled, '公司技能总目录须保持启用', 403)
    requireValue(scope === 'corporate' || !enabled || !name.startsWith('ns-'), '公司保留的 ns- 名称不能在其他层启用', 403)
    const p = await resolvePaths(this.options, cwd)
    const { summary } = await findSkill(p, scope, name)
    if (personalScope(scope)) {
      const parent = dirname(p.personal(scope))
      await exclusive(parent, async () => {
        const from = join(p.personal(scope, !enabled), name), to = join(p.personal(scope, enabled), name)
        const old = await info(from), next = await info(to)
        if (next?.isDirectory() && !old) return
        requireValue(old?.isDirectory() && !next, '技能目录冲突，请刷新检查', 409)
        await dir(dirname(to))
        await rename(from, to)
      })
    } else {
      await dir(p.home)
      await exclusive(p.home, async () => {
        const prefs = await preferences(p)
        const key = prefKey(p, scope, summary.name)
        const disabled = new Set(prefs.disabled)
        if (enabled) disabled.delete(key); else disabled.add(key)
        await atomicText(p.prefs, JSON.stringify({ disabled: [...disabled] }), 0o600)
      })
    }
    return { ok: true, enabled, revision: this.changed() }
  }
  async deletePersonal({ scope, name, cwd, sessionId }: DeletePersonalRequest) {
    skillScope(scope)
    requireValue(personalScope(scope), '只能删除个人私有技能', 403)
    validName(name)
    let effectiveCwd = cwd
    if (scope === 'workspace-personal' && this.sessionCwd) {
      requireValue(typeof sessionId === 'string' && sessionId.length > 0, '请从当前会话工作区执行删除', 403)
      const boundCwd = this.sessionCwd(sessionId)
      requireValue(typeof boundCwd === 'string' && boundCwd.length > 0, '无法识别当前会话工作区', 403)
      if (cwd !== undefined) {
        requireValue(await normalizeHome(resolve(cwd)) === await normalizeHome(resolve(boundCwd)), '工作区与当前会话不一致', 403)
      }
      effectiveCwd = boundCwd
    }
    await removePersonalSkill(await resolvePaths(this.options, effectiveCwd), scope, name)
    return { ok: true, name, revision: this.changed() }
  }
  async publishProject(input: PublishProjectRequest) {
    requireValue(personalScope(input.sourceScope), '只能从个人私有技能发布', 403)
    const p = await resolvePaths(this.options, input.cwd)
    const { tree } = await this.load(input.sourceScope, input.name, p.cwd)
    requireClean(tree, input.sourceScope, input.name)
    const result = await directPublish(p, tree, input.targetName, input.category, input.projectSkillsDir, Boolean(this.sessionCwd))
    return { ok: true, publishedName: result.publishedName, version: result.version, revision: this.changed() }
  }
  async submit(input: SubmitRequest) {
    requireValue(personalScope(input.sourceScope), '只可提报个人技能')
    const p = await resolvePaths(this.options, input.cwd)
    if (input.targetScope === 'project') checkProjectTarget(p, input.projectSkillsDir, Boolean(this.sessionCwd))
    const { tree } = await this.load(input.sourceScope, input.name, input.cwd)
    requireClean(tree, input.sourceScope, input.name)
    const submission = await createProposal(p, await identity(p), tree, { ...input, sourceName: input.name, category: category(input.category) })
    return { ok: true, submission, revision: this.changed() }
  }
  async submission(scope: SharedTargetScope, id: string, cwd?: string) {
    sharedScope(scope)
    const p = await resolvePaths(this.options, cwd)
    return submissionDetail(p, await identity(p), scope, id)
  }
  async approve(input: ApproveRequest) {
    const { targetScope: scope, id } = input
    sharedScope(scope)
    if (input.tier !== undefined) validTier(input.tier)
    const p = await resolvePaths(this.options, input.cwd), actor = await identity(p)
    if (scope === 'project') checkProjectTarget(p, input.projectSkillsDir, Boolean(this.sessionCwd))
    const result = await manage(p, actor, scope, async tx => {
      const { submission: s, tree } = await readProposal(p, actor, scope, id)
      requireValue(s.status === 'pending', '这条提报已经审核', 409)
      const published = await publish(tx, p, actor, scope, tree, s, input.tier)
      const decision = { ...reviewed(s, actor, 'approved'), novosensePublicationId: published.novosensePublicationId }
      await saveDecision(tx, p, scope, decision)
      return { ...published, decision }
    })
    await mirrorReview(p, scope, result.decision)
    return { ok: true, publishedName: result.publishedName, version: result.version, revision: this.changed() }
  }
  async reject(input: RejectRequest) {
    sharedScope(input.targetScope)
    noteText(input.reason, true)
    const p = await resolvePaths(this.options, input.cwd), actor = await identity(p)
    if (input.targetScope === 'project') checkProjectTarget(p, input.projectSkillsDir, Boolean(this.sessionCwd))
    const decision = await manage(p, actor, input.targetScope, async tx => {
      const { submission: s } = await readProposal(p, actor, input.targetScope, input.id, false)
      requireValue(s.status === 'pending', '这条提报已经审核', 409)
      const rejected = reviewed(s, actor, 'rejected', input.reason.trim())
      await saveDecision(tx, p, input.targetScope, rejected)
      return rejected
    })
    await mirrorReview(p, input.targetScope, decision)
    return { ok: true, revision: this.changed() }
  }
  async setTier(input: SetTierRequest) {
    validName(input.name); validTier(input.tier)
    const p = await resolvePaths(this.options), actor = await identity(p)
    await manage(p, actor, 'corporate', async tx => {
      const { summary } = await findSkill(p, 'corporate', input.name)
      requireValue(![INDEX_SKILL_NAME, AUTHOR_SKILL_NAME].includes(input.name) || input.tier === 'core', '此内置入口须保持常驻', 403)
      await updateRegistry(tx, p, 'corporate', { ...toRow(summary), tier: input.tier, reviewedBy: actor.username, updatedAt: new Date().toISOString() })
    })
    return { ok: true, name: input.name, tier: input.tier, revision: this.changed() }
  }
  async unpublish({ scope, name, cwd, projectSkillsDir }: UnpublishRequest) {
    sharedScope(scope); validName(name)
    const protectedSkill = () => new HubError('内置入口受保护，无法下线或移除', 403, 'protectedSkill')
    if (PROTECTED_SHARED_SKILLS.has(name)) throw protectedSkill()
    const p = await resolvePaths(this.options, cwd), actor = await identity(p)
    if (scope === 'project') checkProjectTarget(p, projectSkillsDir, Boolean(this.sessionCwd))
    await manage(p, actor, scope, async tx => {
      const summary = (await sharedCatalog(p, scope, { disabled: [] }, false)).find(s => s.name === name)
      if (!summary) throw failMissing()
      if (summary.builtin) throw protectedSkill()
      await savePrevious(tx, p, scope, join(p.current(scope)!, name), summary)
      await updateRegistry(tx, p, scope, name)
    })
    return { ok: true, name, revision: this.changed() }
  }
  async restorePrev({ scope, name, cwd, projectSkillsDir }: RestorePrevRequest) {
    sharedScope(scope); validName(name)
    requireValue(name !== INDEX_SKILL_NAME, '公司总目录由系统维护', 403)
    const p = await resolvePaths(this.options, cwd), actor = await identity(p)
    if (scope === 'project') checkProjectTarget(p, projectSkillsDir, Boolean(this.sessionCwd))
    await manage(p, actor, scope, async tx => {
      const backup = join(p.backup(scope)!, name + '.prev')
      requireValue((await info(backup))?.isDirectory(), '没有可恢复的上一版', 404)
      const summary = (await sharedCatalog(p, scope, { disabled: [] }, false)).find(s => s.name === name)
      const tree = await readTree(backup)
      requireClean(tree, scope, name)
      const meta = parseFrontmatter(tree.get('SKILL.md')!).metadata
      const row = await readJson<RegistryRow>(backup + '.json', { name, category: category(meta.category),
        title: scalar(meta.title) || undefined, version: scalar(meta.version) || '1', author: scalar(meta.author),
        tier: scope === 'project' ? 'direct' : meta.tier === 'core' ? 'core' : 'catalog' })
      const live = join(p.current(scope)!, name), old = join(tx.temp, 'old')
      if (await info(live)) {
        requireValue(summary && !summary.builtin, '现有目录无效，请先核对', 409)
        await tx.move(live, old)
        await tx.move(backup, live)
        await tx.move(old, backup)
        await tx.replaceText(backup + '.json', JSON.stringify(toRow(summary)))
      } else {
        await tx.move(backup, live)
        await tx.stash(backup + '.json')
      }
      await updateRegistry(tx, p, scope, { ...row, name, reviewedBy: actor.username, updatedAt: new Date().toISOString() })
    })
    return { ok: true, name, revision: this.changed() }
  }
  async export(scope: SkillScope, name: string, cwd?: string) {
    const { tree } = await this.load(scope, name, cwd)
    requireClean(tree, scope, name)
    return { filename: name + '.novosense-skill.tgz', base64: pack(tree).toString('base64') }
  }
  async import(input: ImportRequest) {
    const { target, cwd } = input
    requireValue(['corporate-submission', 'project-submission', 'project', 'global-personal', 'workspace-personal'].includes(target), '导入目标无效')
    requireValue(typeof input.filename === 'string' && /\.tgz$/i.test(input.filename), '请选择 .tgz 技能包')
    const p = await resolvePaths(this.options, cwd), tree = unpack(input.base64)
    const parsed = parseFrontmatter(tree.get('SKILL.md')!)
    const source = parsed.data.name
    validName(source)
    const name = input.targetName || source
    validName(name)
    if (target === 'project') {
      await directPublish(p, tree, name, input.category, input.projectSkillsDir, Boolean(this.sessionCwd))
    } else if (target === 'corporate-submission' || target === 'project-submission') {
      if (target === 'project-submission') checkProjectTarget(p, input.projectSkillsDir, Boolean(this.sessionCwd))
      await createProposal(p, await identity(p), tree, { sourceName: source, targetName: name, targetScope: target === 'corporate-submission' ? 'corporate' : 'project',
        category: category(input.category ?? parsed.metadata.category), note: input.note ?? '' })
    } else {
      tree.set('SKILL.md', rewrite(tree.get('SKILL.md')!, name, {}))
      requireClean(tree, target, name)
      const root = p.personal(target)
      await dir(root)
      await exclusive(dirname(root), async () => {
        const duplicate = () => new HubError('目标位置已存在同名技能，未覆盖原内容', 409, 'alreadyExists')
        if (await info(join(root, name)) || await info(join(p.personal(target, false), name))) throw duplicate()
        const tmp = temporary(root)
        try {
          await writeTree(tmp, tree, 0o700)
          try { await rename(tmp, join(root, name)) }
          catch (error) {
            if (codeIs(error, 'EEXIST', 'ENOTEMPTY', 'ENOTDIR')) throw duplicate()
            throw error
          }
        } finally { await rm(tmp, { recursive: true, force: true }) }
      })
    }
    return { ok: true, name, target, revision: this.changed() }
  }
}

