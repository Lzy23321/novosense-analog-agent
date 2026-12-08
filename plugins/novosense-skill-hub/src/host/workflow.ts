import { basename, dirname, join } from 'node:path'
import { rename, rm } from 'node:fs/promises'
import { AUTHOR_SKILL_NAME, INDEX_SKILL_NAME } from '../shared/constants'
import type { ApproveRequest, CorporateTier, ImportRequest, LintIssue, RejectRequest, RestorePrevRequest, SetTierRequest, SharedTargetScope, SkillHubIdentity, SkillHubSnapshot, SkillScope, SubmitRequest, ToggleRequest } from '../shared/types'
import { category, detail, findSkill, personalCatalog, personalScope, preferences, prefKey, registry, sharedCatalog, skillTree, writeIndex, type RegistryRow } from './catalog'
import { atomicText, dir, failMissing, HubError, info, readJson, readTree, relativeFile, requireValue, temporary, validName, writeTree, type Tree } from './files'
import { parseFrontmatter, rewrite, scalar } from './frontmatter'
import { admin, canSubmit, identity } from './identity'
import { lengthOf, requireClean } from './linter'
import { resolvePaths, type Options, type Paths } from './paths'
import { createProposal, mirrorReview, noteText, proposals, readProposal, receiptPath, sharedScope, submissionDetail, type Proposal } from './submissions'
import { pack, unpack } from './tarball'
import { exclusive, Publication } from './publication'

export function skillScope(value: unknown): asserts value is SkillScope {
  requireValue(value === 'corporate' || value === 'project' || value === 'global-personal' || value === 'workspace-personal', '技能层级无效')
}
function validTier(value: unknown): asserts value is CorporateTier {
  requireValue(value === 'core' || value === 'catalog', '公司技能层级无效')
}
async function manage<T>(p: Paths, actor: SkillHubIdentity, scope: SharedTargetScope, action: (tx: Publication) => Promise<T>) {
  admin(actor, scope)
  const root = p.shared(scope)
  if (!root) throw failMissing()
  await dir(root, 0o775)
  return exclusive(root, async () => {
    await dir(p.current(scope)!, 0o775)
    await dir(p.backup(scope)!, 0o775)
    const rebuild = async () => { if (scope === 'corporate') await writeIndex(p) }
    const tx = await Publication.begin(root, rebuild)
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
  await dir(dirname(path), 0o775)
  await tx.replaceText(path, JSON.stringify(s))
}
async function updateRegistry(tx: Publication, p: Paths, scope: SharedTargetScope, row: RegistryRow) {
  const rows = await registry(p, scope)
  rows[row.name] = row
  await tx.replaceText(join(p.shared(scope)!, 'registry.json'), JSON.stringify(Object.values(rows).sort((a,b) => a.name.localeCompare(b.name)), null, 2))
  if (scope === 'corporate') await writeIndex(p)
}
function toRow(s: RegistryRow): RegistryRow {
  const { name, title, category, tier, version, author, reviewedBy, updatedAt } = s
  return { name, title, category, tier, version, author, reviewedBy, updatedAt }
}
function reviewed(s: Proposal, actor: SkillHubIdentity, status: 'approved' | 'rejected', rejectionNote?: string): Proposal {
  return { ...s, status, reviewer: actor.username, reviewedAt: new Date().toISOString(), rejectionNote }
}

export class SkillHub {
  revision = 0
  readonly changes = new Set<(revision: number) => void>()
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
    const p = await resolvePaths(this.options, (sessionId && this.sessionCwd?.(sessionId)) || cwd)
    const actor = await identity(p), prefs = await preferences(p)
    const [corp, project, ws, home, companyQ, projectQ] = await Promise.all([
      sharedCatalog(p, 'corporate', prefs), sharedCatalog(p, 'project', prefs), personalCatalog(p, 'workspace-personal'),
      personalCatalog(p, 'global-personal'), proposals(p, actor, 'corporate'), proposals(p, actor, 'project'),
    ])
    const queue = [...companyQ, ...projectQ].sort((a,b) => b.submittedAt.localeCompare(a.submittedAt) || b.id.localeCompare(a.id))
    for (const s of [...ws, ...home]) {
      const proposal = queue.find(q => q.submitter === actor.username && q.sourceName === s.name && q.sourceScope === s.scope && (!q.workspace || q.workspace === p.cwd))
      if (proposal) {
        const { id, targetScope, targetName, status, rejectionNote, reviewer, reviewedAt, submittedAt } = proposal
        s.submission = { id, targetScope, targetName, status, rejectionNote, reviewer, reviewedAt, submittedAt }
      }
    }
    return { revision: this.revision, identity: actor, skills: [...corp, ...project, ...ws, ...home],
      pendingReviews: queue.filter(q => q.status === 'pending' && (q.targetScope === 'corporate' ? actor.isCorporateAdmin : actor.isProjectAdmin)),
      context: { cwd: p.cwd, corporateSkillsDir: p.companyRoot, projectRoot: p.projectRoot, projectName: p.projectRoot && basename(p.projectRoot),
        projectSkillsDir: p.project, hasProjectSkillsDir: p.hasProjectSkillsDir,
        canSubmitCorporate: await canSubmit(p, 'corporate', actor.username), canSubmitProject: await canSubmit(p, 'project', actor.username) } }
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
  async submit(input: SubmitRequest) {
    requireValue(personalScope(input.sourceScope), '只可提报个人技能')
    const p = await resolvePaths(this.options, input.cwd)
    const { tree } = await this.load(input.sourceScope, input.name, input.cwd)
    requireClean(tree, input.sourceScope, input.name)
    const submission = await createProposal(p, await identity(p), tree, { ...input, sourceName: input.name })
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
    const result = await manage(p, actor, scope, async tx => {
      const { submission: s, tree } = await readProposal(p, actor, scope, id)
      requireValue(s.status === 'pending', '这条提报已经审核', 409)
      const name = s.targetName
      requireValue(name !== INDEX_SKILL_NAME, '总目录由系统生成', 403)
      requireClean(tree, scope, name)
      const prev = (await sharedCatalog(p, scope, { disabled: [] }, false)).find(v => v.name === name)
      const raw = tree.get('SKILL.md')!
      const meta = parseFrontmatter(raw).metadata
      const version = scalar(meta.version) || (prev && /^\d+$/.test(prev.version) ? String(Number(prev.version) + 1) : '1')
      const tier = scope === 'project' ? 'direct' : name === AUTHOR_SKILL_NAME ? 'core' : input.tier || (prev?.tier === 'core' ? 'core' : 'catalog')
      const row: RegistryRow = { name, title: scalar(meta.title) || undefined, category: s.category, tier, version, author: scalar(meta.author) || s.submitter,
        reviewedBy: actor.username, updatedAt: new Date().toISOString() }
      tree.set('SKILL.md', rewrite(raw, name, { category: row.category, tier, version, author: row.author }))
      const stage = join(tx.temp, 'next')
      await writeTree(stage, tree, true, 0o775)
      const live = join(p.current(scope)!, name), backup = join(p.backup(scope)!, name + '.prev')
      if (await info(live)) {
        requireValue(prev && !prev.builtin, '现有技能目录无效，请先核对', 409)
        await tx.stash(backup)
        await tx.move(live, backup)
        await tx.replaceText(backup + '.json', JSON.stringify(toRow(prev)))
      } else if (prev?.builtin) {
        const baseline = join(tx.temp, 'baseline')
        await writeTree(baseline, await skillTree(p, prev), true, 0o775)
        await tx.stash(backup)
        await tx.move(baseline, backup)
        await tx.replaceText(backup + '.json', JSON.stringify(toRow(prev)))
      }
      await tx.move(stage, live)
      await updateRegistry(tx, p, scope, row)
      const decision = reviewed(s, actor, 'approved')
      await saveDecision(tx, p, scope, decision)
      return { publishedName: name, version, decision }
    })
    await mirrorReview(p, scope, result.decision)
    return { ok: true, publishedName: result.publishedName, version: result.version, revision: this.changed() }
  }
  async reject(input: RejectRequest) {
    sharedScope(input.targetScope)
    noteText(input.reason, true)
    const p = await resolvePaths(this.options, input.cwd), actor = await identity(p)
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
  async restorePrev({ scope, name, cwd }: RestorePrevRequest) {
    sharedScope(scope); validName(name)
    requireValue(name !== INDEX_SKILL_NAME, '公司总目录由系统维护', 403)
    const p = await resolvePaths(this.options, cwd), actor = await identity(p)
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
    requireValue(['corporate-submission', 'project-submission', 'global-personal', 'workspace-personal'].includes(target), '导入目标无效')
    requireValue(typeof input.filename === 'string' && /\.tgz$/i.test(input.filename), '请选择 .tgz 技能包')
    const p = await resolvePaths(this.options, cwd), tree = unpack(input.base64)
    const parsed = parseFrontmatter(tree.get('SKILL.md')!)
    const source = parsed.data.name
    validName(source)
    const name = input.targetName || source
    validName(name)
    if (target === 'corporate-submission' || target === 'project-submission') {
      await createProposal(p, await identity(p), tree, { sourceName: source, targetName: name, targetScope: target === 'corporate-submission' ? 'corporate' : 'project',
        category: input.category ?? category(parsed.metadata.category), note: input.note ?? '' })
    } else {
      tree.set('SKILL.md', rewrite(tree.get('SKILL.md')!, name, {}))
      requireClean(tree, target, name)
      const root = p.personal(target)
      await dir(root)
      await exclusive(dirname(root), async () => {
        requireValue(!await info(join(root, name)) && !await info(join(p.personal(target, false), name)), '个人目录中已有同名技能', 409)
        const tmp = temporary(root)
        try { await writeTree(tmp, tree, false); await rename(tmp, join(root, name)) }
        finally { await rm(tmp, { recursive: true, force: true }) }
      })
    }
    return { ok: true, name, target, revision: this.changed() }
  }
}

