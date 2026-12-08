import { createHash, randomInt } from 'node:crypto'
import { chmod, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CATEGORY_SET, MAX_NOTE_CHARS } from '../shared/constants'
import type { PersonalScope, SharedTargetScope, SkillHubIdentity, SubmissionDetail, SubmissionSummary } from '../shared/types'
import { atomicText, codeIs, dir, entries, failMissing, HubError, info, pinnedDir, readJson, readText, readTree, requireValue, temporary, validName, writeTree, type Tree } from './files'
import { accountName, accountUid, admin, canSubmit } from './identity'
import { fileEntries, lengthOf, lintTree, requireClean } from './linter'
import { parseFrontmatter, rewrite, scalar } from './frontmatter'
import { category, sharedCatalog } from './catalog'
import type { Paths } from './paths'

export interface Proposal extends SubmissionSummary {
  sourceScope?: PersonalScope
  workspace?: string
}
export interface ProposalInput {
  sourceName: string; sourceScope?: PersonalScope; targetName: string; targetScope: SharedTargetScope
  category: SubmissionSummary['category']; note: string
}
export function sharedScope(scope: unknown): asserts scope is SharedTargetScope {
  requireValue(scope === 'corporate' || scope === 'project', '共享层无效')
}
export function noteText(note: unknown, required = false): asserts note is string {
  requireValue(typeof note === 'string' && lengthOf(note) <= MAX_NOTE_CHARS && (!required || note.trim()), '请填写不超过 300 字的说明')
}
function digest(tree: Tree, s: Pick<Proposal, 'sourceName' | 'targetName' | 'targetScope' | 'category' | 'note' | 'sourceScope' | 'workspace'>) {
  const h = createHash('sha256')
  h.update(JSON.stringify([s.sourceName, s.targetName, s.targetScope, s.category, s.note, s.sourceScope, s.workspace]))
  for (const path of [...tree.keys()].sort()) h.update(JSON.stringify([path, tree.get(path)]))
  return h.digest('hex')
}
function location(id: string) {
  requireValue(typeof id === 'string' && id.length < 500, '提报编号无效')
  const match = /^([^/]+)\/([a-z0-9-]+)@(\d{13,20})#([a-f0-9]{64})$/.exec(id)
  requireValue(match && accountName.test(match[1]), '提报编号无效')
  validName(match[2])
  return { user: match[1], name: match[2], stamp: match[3], digest: match[4], folder: match[2] + '@' + match[3] }
}
async function assertQueueDir(root: string) {
  const st = await info(root)
  requireValue(st?.isDirectory(), '提报目录无效或包含符号链接', 403)
}
async function atProposal<T>(p: Paths, scope: SharedTargetScope, id: string, fn: (path: string, uid: number) => Promise<T>) {
  const loc = location(id)
  const root = p.queues[scope]
  if (!root) throw failMissing()
  await assertQueueDir(root)
  const uid = await accountUid(loc.user)
  return pinnedDir(join(root, loc.user), async (user, owner) => {
    requireValue(owner === uid, '提交人目录属主不匹配', 403)
    return pinnedDir(join(user, loc.folder), (path, owner) => {
      requireValue(owner === uid, '提报目录属主不匹配', 403)
      return fn(path, uid)
    })
  })
}
export function receiptPath(p: Paths, scope: SharedTargetScope, id: string) {
  const root = p.shared(scope)
  if (!root) throw failMissing()
  return join(root, '.reviews', createHash('sha256').update(id).digest('hex') + '.json')
}
export async function createProposal(p: Paths, actor: SkillHubIdentity, original: Tree, input: ProposalInput) {
  const { targetName, targetScope, sourceName, sourceScope } = input
  sharedScope(targetScope)
  validName(targetName)
  validName(sourceName)
  requireValue(targetName !== 'ns-index', '公司总目录由系统维护', 403)
  requireValue(CATEGORY_SET.has(input.category), '请选择有效分类')
  noteText(input.note)
  const root = p.queues[targetScope]
  requireValue(root && await canSubmit(p, targetScope, actor.username), '提报目录不可写，请导出离线包交给管理员', 403)
  const tree = new Map(original)
  const raw = tree.get('SKILL.md') || ''
  tree.set('SKILL.md', rewrite(raw, targetName, { category: input.category }))
  const lint = requireClean(tree, targetScope, targetName)
  const { data, metadata } = parseFrontmatter(tree.get('SKILL.md')!)
  const current = (await sharedCatalog(p, targetScope, { disabled: [] }, false)).find(s => s.name === targetName)
  const stamp = Date.now().toString() + randomInt(1000000).toString().padStart(6, '0')
  const workspace = sourceScope === 'workspace-personal' ? p.cwd : undefined
  const folder = targetName + '@' + stamp
  const id = actor.username + '/' + folder + '#' + digest(tree, { ...input, workspace })
  const s: Proposal = { sourceName, sourceScope, targetName, targetScope, category: input.category, note: input.note,
    workspace, id, submitter: actor.username, title: scalar(metadata.title) || undefined,
    description: String(data.description), submittedAt: new Date(Number(stamp.slice(0, 13))).toISOString(), status: 'pending', lint,
    isUpgrade: !!current, currentVersion: current?.version, hasScripts: lint.hasScripts, scriptFiles: lint.scriptFiles }
  await dir(root, 0o775)
  await assertQueueDir(root)
  const user = join(root, actor.username)
  await dir(user, 0o755)
  await pinnedDir(user, async (base, owner) => {
    requireValue(owner === actor.uid, '提交人目录属主不匹配', 403)
    const tmp = temporary(base)
    await mkdir(tmp, { mode: 0o700 })
    try {
      await writeTree(join(tmp, 'payload'), tree, true)
      await atomicText(join(tmp, 'submission.json'), JSON.stringify(s), 0o644)
      await chmod(tmp, 0o775)
      await rename(tmp, join(base, folder))
    } finally { await rm(tmp, { recursive: true, force: true }) }
  })
  return s
}
export async function readProposal(p: Paths, actor: SkillHubIdentity, scope: SharedTargetScope, id: string, full = true) {
  sharedScope(scope)
  const loc = location(id)
  if (actor.username !== loc.user) admin(actor, scope)
  return atProposal(p, scope, id, async (path, uid) => {
    const decision = await readJson<Proposal | null>(receiptPath(p, scope, id), null)
    let s: Proposal
    if (decision) {
      s = decision
      if (actor.uid === uid && !await info(join(p.shared(scope)!, '.skill-hub-publication'))) {
        const local = await readJson<Proposal>(join(path, 'submission.json'))
        if (local.status !== s.status || local.reviewedAt !== s.reviewedAt)
          await atomicText(join(path, 'submission.json'), JSON.stringify(s), 0o644)
      }
    } else {
      s = JSON.parse(await readText(join(path, 'submission.json'), undefined, uid))
      requireValue(s.status === 'pending', '审核状态与共享记录不符', 403)
    }
    requireValue(s && s.id === id && s.targetScope === scope && s.targetName === loc.name && s.submitter === loc.user && CATEGORY_SET.has(s.category), '提报信息与目录不符', 403)
    const strings = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string')
    requireValue(typeof s.description === 'string' && (s.title === undefined || typeof s.title === 'string')
      && typeof s.isUpgrade === 'boolean' && typeof s.hasScripts === 'boolean' && strings(s.scriptFiles)
      && typeof s.lint?.ok === 'boolean' && strings(s.lint.scriptFiles) && Array.isArray(s.lint.issues)
      && s.lint.issues.every(i => i && typeof i.message === 'string' && ['error','warning'].includes(i.severity))
      && s.submittedAt === new Date(Number(loc.stamp.slice(0,13))).toISOString(), '提报摘要有误', 403)
    validName(s.sourceName)
    noteText(s.note)
    const tree = full ? await readTree(join(path, 'payload'), uid) : new Map<string, string>()
    if (full) {
      requireValue(digest(tree, s) === loc.digest, '提报快照已改变，请重新提交后审核', 409)
      const { data, metadata } = parseFrontmatter(tree.get('SKILL.md') || '')
      const lint = lintTree(tree, scope, loc.name)
      s = { ...s, title: scalar(metadata.title) || undefined, description: String(data.description),
        lint, hasScripts: lint.hasScripts, scriptFiles: lint.scriptFiles }
    }
    return { submission: s, tree }
  })
}
// The administrator-owned receipt is authoritative where the reviewer's OS
// account cannot replace an employee's inbox file. The submitter also syncs it
// on their next read after approval or rejection.
export async function mirrorReview(p: Paths, scope: SharedTargetScope, s: Proposal) {
  try {
    await atProposal(p, scope, s.id, path => atomicText(join(path, 'submission.json'), JSON.stringify(s), 0o644))
  } catch (e) {
    if (!codeIs(e, 'EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR', 'ELOOP')) {
      process.emitWarning('审核决定已保存，共享目录中的审核回执为准', { code: 'NS_SKILL_REVIEW_MIRROR' })
    }
  }
}
export async function proposals(p: Paths, actor: SkillHubIdentity, scope: SharedTargetScope) {
  const queue = p.queues[scope]
  if (!queue) return []
  const all = scope === 'corporate' ? actor.isCorporateAdmin : actor.isProjectAdmin
  const users = all ? (await entries(queue)).filter(e => e.isDirectory() && accountName.test(e.name)).map(e => e.name) : [actor.username]
  const rows: Proposal[] = []
  for (const user of users) {
    for (const item of await entries(join(queue, user))) {
      if (!item.isDirectory() || !/^[a-z0-9-]+@\d{13,20}$/.test(item.name)) continue
      try {
        const data = await pinnedDir(join(queue, user), u => pinnedDir(join(u, item.name), base => readJson<Proposal>(join(base, 'submission.json'))))
        if (!data || typeof data.id !== 'string' || data.id.split('#')[0] !== user + '/' + item.name) continue
        rows.push((await readProposal(p, actor, scope, data.id, false)).submission)
      } catch (e) {
        if (!(e instanceof HubError || e instanceof SyntaxError) && !codeIs(e, 'ENOENT', 'EACCES', 'ENOTDIR', 'ELOOP')) throw e
      }
    }
  }
  return rows.sort((a,b) => b.submittedAt.localeCompare(a.submittedAt) || b.id.localeCompare(a.id))
}
export async function submissionDetail(p: Paths, actor: SkillHubIdentity, scope: SharedTargetScope, id: string): Promise<SubmissionDetail> {
  const { submission, tree } = await readProposal(p, actor, scope, id)
  const current = (await sharedCatalog(p, scope, { disabled: [] }, false)).find(s => s.name === submission.targetName)
  const raw = tree.get('SKILL.md') || ''
  const currentRawMarkdown = current ? await pinnedDir(dirname(current.sourcePath), path => readText(join(path, 'SKILL.md'))) : undefined
  const files = fileEntries(tree, true)
  return { submission: { ...submission, isUpgrade: !!current, currentVersion: current?.version }, newRawMarkdown: raw, newBody: parseFrontmatter(raw).body, currentRawMarkdown,
    currentBody: currentRawMarkdown ? parseFrontmatter(currentRawMarkdown).body : undefined,
    scripts: files.filter(s => s.kind === 'script'), references: files.filter(s => s.kind !== 'script') }
}

