import { createHash, randomBytes, randomInt } from 'node:crypto'
import { chmod, mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CATEGORY_SET, MAX_NOTE_CHARS, MAX_PACKAGE_BYTES } from '../shared/constants'
import type { PersonalScope, SharedTargetScope, SkillHubIdentity, SubmissionDetail, SubmissionSummary } from '../shared/types'
import { atomicText, codeIs, dir, entries, failMissing, HubError, info, pinnedDir, readJson, readText, readTree, requireValue, temporary, validName, writeTree, type Tree } from './files'
import { accountName, accountUid, admin, canSubmit } from './identity'
import { fileEntries, lengthOf, lintTree, requireClean } from './linter'
import { parseFrontmatter, rewrite, scalar } from './frontmatter'
import { pack, unpack } from './tarball'
import { personalScope, PublicationIndex, sharedCatalog } from './catalog'
import { checkQueue, projectInbox } from './project-inbox'
import type { Paths } from './paths'

export interface Proposal extends SubmissionSummary {
  novosensePublicationId?: string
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
  requireValue(st && st.isDirectory(), '提报目录无效或包含符号链接', 403)
}
async function atProposal<T>(p: Paths, scope: SharedTargetScope, id: string, fn: (path: string, uid: number) => Promise<T>) {
  const loc = location(id)
  const root = p.queues[scope]
  if (!root) throw failMissing()
  await assertQueueDir(root)
  const uid = await accountUid(loc.user)
  const read = (base: string) => pinnedDir(join(base, loc.user), async (user, owner) => {
    requireValue(owner === uid, '提交人目录属主不匹配', 403)
    return pinnedDir(join(user, loc.folder), (path, owner) => {
      requireValue(owner === uid, '提报目录属主不匹配', 403)
      return fn(path, uid)
    })
  })
  if (scope === 'corporate') return read(root)
  const inbox = await projectInbox(p)
  requireValue(inbox.state === 'legacy', '此项目提报箱不接受目录式提报', 403)
  return pinnedDir(root, async base => {
    await checkQueue(base, inbox.st)
    return read(base)
  })
}
export function receiptPath(p: Paths, scope: SharedTargetScope, id: string) {
  const root = p.shared(scope)
  if (!root) throw failMissing()
  return join(root, '.reviews', createHash('sha256').update(id).digest('hex') + '.json')
}
const flatFile = /^([0-9a-f]{32})\.submission\.json$/
const flatId = /^flat-v2\/([0-9a-f]{32})#[0-9a-f]{64}$/
const maxEnvelope = Math.ceil(MAX_PACKAGE_BYTES / 3) * 4 + MAX_PACKAGE_BYTES
interface FlatEnvelope {
  version: 'flat-v2'
  submitterUid: number
  proposal: Proposal
  payload: string
}
function snapshotId(key: string, uid: number, proposal: Proposal, tree: Tree, project?: string) {
  const snapshot = [key, uid, proposal.submitter, proposal.submittedAt, digest(tree, proposal)]
  if (project) snapshot.push(project)
  return 'flat-v2/' + key + '#' + createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
}

// Keep the random filename independent of the digest. Only a reader of the
// private envelope knows the complete ID needed to locate a public receipt.
export class SubmissionStore {
  private inbox?: ReturnType<typeof projectInbox>
  constructor(private p: Paths, private actor: SkillHubIdentity, private scope: SharedTargetScope) {}
  private async queue() {
    const root = this.p.queues[this.scope]
    if (!root) throw failMissing()
    const st = await info(root)
    requireValue(st && st.isDirectory(), '提报目录无效或包含符号链接', 403)
    if (this.scope === 'project') {
      const inbox = await (this.inbox ??= projectInbox(this.p))
      requireValue((inbox.state === 'flat' || inbox.state === 'legacy') &&
        inbox.st.dev === st.dev && inbox.st.ino === st.ino, '项目提报箱不可用', 403)
      return { root, st: inbox.st, project: inbox.state === 'flat' ? this.p.project : undefined }
    }
    return { root, st, project: undefined }
  }
  async create(s: Proposal, tree: Tree, folder: string) {
    const { root, st, project } = await this.queue()
    if (project || (this.scope === 'corporate' && ((st.mode & 0o2000) || process.env.NOVOSENSE_ADMIN_GROUP))) {
      const group = !project && await this.p.adminGroup()
      requireValue((st.mode & 0o7777) === 0o3777 && st.gid !== 0 &&
        (!group || (st.gid === group.gid && [...group.users.values()].includes(st.uid))), '提报目录未配置专用管理员组', 403)
      const key = randomBytes(16).toString('hex')
      s.id = snapshotId(key, this.actor.uid, s, tree, project)
      const envelope: FlatEnvelope = { version: 'flat-v2', submitterUid: this.actor.uid, proposal: s, payload: pack(tree).toString('base64') }
      const data = Buffer.from(JSON.stringify(envelope))
      requireValue(data.length <= maxEnvelope, '提报文件超过大小限制', 413)
      await pinnedDir(root, async base => {
        await checkQueue(base, st, project)
        const tmp = temporary(base)
        const file = await open(tmp, 'wx', 0o600)
        let published = false
        try {
          try {
            const original = await file.stat()
            requireValue(original.gid === st.gid && original.uid === this.actor.uid, '提报文件未继承管理员组', 403)
            await file.writeFile(data)
            await file.chmod(0o640)
            await file.sync()
            const saved = await file.stat()
            requireValue(saved.isFile() && saved.nlink === 1 && saved.gid === st.gid && saved.size === data.length &&
              (saved.mode & 0o7777) === 0o640, '提报文件权限无效', 403)
          } finally { await file.close() }
          await rename(tmp, join(base, key + '.submission.json'))
          published = true
        } finally { if (!published) await rm(tmp, { force: true }) }
      })
      return
    }
    if (this.scope === 'corporate') return writeNested(root, this.actor, s, tree, folder)
    requireValue(st.uid === this.actor.uid, '只有原属主可以使用旧项目提报箱投递', 403)
    await pinnedDir(root, async base => {
      await checkQueue(base, st)
      // Create just this child. Walking above the pinned descriptor would
      // treat /proc/self/fd/<n> as an untrusted filesystem symlink.
      try { await mkdir(join(base, this.actor.username), { mode: 0o750 }) }
      catch (error) { if (!codeIs(error, 'EEXIST')) throw error }
      await writeNested(base, this.actor, s, tree, folder)
    })
  }

  async readFlat(key: string, expectedId?: string) {
    requireValue(/^[0-9a-f]{32}$/.test(key), '提报编号无效')
    const { root, st, project } = await this.queue()
    requireValue(this.scope === 'corporate' || project, '提报箱未初始化', 403)
    const { actor } = this
    const { proposal: raw, submitterUid, payload } = await pinnedDir(root, async base => {
      await checkQueue(base, st, project)
      const path = join(base, key + '.submission.json')
      const entry = await info(path)
      requireValue(entry && entry.isFile() && entry.nlink === 1, '提报须为普通单链接文件', 403)
      if (actor.uid !== entry.uid) admin(actor, this.scope)
      const text = await readText(path, maxEnvelope, entry.uid, opened => {
        requireValue(opened.gid === st.gid && (opened.mode & 0o7777) === 0o640 && opened.ino === entry.ino &&
          opened.dev === entry.dev, '提报文件权限或属组无效', 403)
      })
      let envelope: FlatEnvelope
      try { envelope = JSON.parse(text) }
      catch { throw new HubError('提报文件格式错误') }
      requireValue(envelope?.version === 'flat-v2' && envelope.submitterUid === entry.uid, '提报文件属主不匹配', 403)
      return envelope
    })
    requireValue(raw && typeof raw.submitter === 'string' && accountName.test(raw.submitter) &&
      await accountUid(raw.submitter) === submitterUid && raw.targetScope === this.scope &&
      CATEGORY_SET.has(raw.category) && typeof raw.submittedAt === 'string' && Number.isFinite(Date.parse(raw.submittedAt)) &&
      new Date(raw.submittedAt).toISOString() === raw.submittedAt, '提报信息与属主或队列不符', 403)
    validName(raw.sourceName)
    validName(raw.targetName)
    noteText(raw.note)
    requireValue(raw.targetName !== 'ns-index' && (raw.sourceScope === undefined || personalScope(raw.sourceScope)) &&
      (raw.workspace === undefined || (typeof raw.workspace === 'string' && raw.workspace.length <= 4096)), '提报来源无效', 403)
    const tree = unpack(payload)
    const id = snapshotId(key, submitterUid, raw, tree, project)
    requireValue(raw.id === id && (!expectedId || expectedId === id), '提报快照已改变，请重新提交后审核', 409)
    const lint = lintTree(tree, this.scope, raw.targetName)
    const { data, metadata } = parseFrontmatter(tree.get('SKILL.md')!)
    const decision = await readJson<Proposal | null>(receiptPath(this.p, this.scope, id), null)
    if (decision) requireValue(decision.id === id && decision.submitter === raw.submitter &&
      decision.targetScope === this.scope && (decision.status === 'approved' || decision.status === 'rejected'), '审核回执无效', 403)
    // Do not allow the submitter to provide reviewer, decision, lint results or
    // any other authoritative fields. Reconstruct the summary from the snapshot.
    const { sourceName, sourceScope, targetName, category, note, workspace, submitter, submittedAt } = raw
    const submission: Proposal = {
      id, sourceName, sourceScope, targetName, targetScope: this.scope, category, note, workspace, submitter, submittedAt,
      title: scalar(metadata.title) || undefined, description: typeof data.description === 'string' ? data.description : '',
      lint, hasScripts: lint.hasScripts, scriptFiles: lint.scriptFiles, isUpgrade: false,
      status: decision?.status ?? 'pending', reviewer: decision?.reviewer, reviewedAt: decision?.reviewedAt,
      rejectionNote: decision?.rejectionNote, novosensePublicationId: decision?.novosensePublicationId,
    }
    return { submission, tree }
  }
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
  if (targetScope === 'corporate') await dir(root, 0o775)
  await new SubmissionStore(p, actor, targetScope).create(s, tree, folder)
  return s
}
async function writeNested(root: string, actor: SkillHubIdentity, s: Proposal, tree: Tree, folder: string) {
  const user = join(root, actor.username)
  await dir(user, 0o750, true)
  await pinnedDir(user, async (base, owner) => {
    requireValue(owner === actor.uid, '提交人目录属主不匹配', 403)
    const tmp = temporary(base)
    await mkdir(tmp, { mode: 0o700 })
    try {
      await writeTree(join(tmp, 'payload'), tree, 0o750)
      await atomicText(join(tmp, 'submission.json'), JSON.stringify(s), 0o640)
      await chmod(tmp, 0o750)
      await rename(tmp, join(base, folder))
    } finally { await rm(tmp, { recursive: true, force: true }) }
  })
}
export async function readProposal(p: Paths, actor: SkillHubIdentity, scope: SharedTargetScope, id: string, full = true) {
  sharedScope(scope)
  const flat = typeof id === 'string' && flatId.exec(id)
  if (flat) return new SubmissionStore(p, actor, scope).readFlat(flat[1], id)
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
          await atomicText(join(path, 'submission.json'), JSON.stringify(s), 0o640)
      }
    } else {
      s = JSON.parse(await readText(join(path, 'submission.json'), undefined, uid))
      requireValue(s.status === 'pending', '审核状态与共享记录不符', 403)
      delete s.novosensePublicationId
      delete s.publicationState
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
// Only the submitter writes their inbox, including older group-writable queues.
// For cross-account reviews readProposal syncs the receipt on the next read.
export async function mirrorReview(p: Paths, scope: SharedTargetScope, s: Proposal) {
  if (flatId.test(s.id) || s.reviewer !== s.submitter) return
  try {
    await atProposal(p, scope, s.id, path => atomicText(join(path, 'submission.json'), JSON.stringify(s), 0o640))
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
  const inbox = scope === 'project' ? await projectInbox(p) : undefined
  if (inbox && inbox.state !== 'flat' && inbox.state !== 'legacy') return []
  const flat = !inbox || inbox.state === 'flat'
  const items = all || flat ? await entries(queue) : []
  const users = inbox?.state === 'flat' ? [] : all ? items.filter(e => e.isDirectory() && accountName.test(e.name)).map(e => e.name) : [actor.username]
  const rows: Proposal[] = []
  if (flat) {
    const store = new SubmissionStore(p, actor, scope)
    for (const item of items) {
      const match = item.isFile() && flatFile.exec(item.name)
      if (!match) continue
      try { rows.push((await store.readFlat(match[1])).submission) }
      catch (e) {
        if (!(e instanceof HubError) && !codeIs(e, 'ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP')) throw e
      }
    }
  }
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
  const live = submission.status === 'approved' ? new PublicationIndex() : undefined
  const current = (await sharedCatalog(p, scope, { disabled: [] }, false, live)).find(s => s.name === submission.targetName)
  const publicationState = live?.state(submission.targetName, submission.novosensePublicationId)
  const raw = tree.get('SKILL.md') || ''
  const currentRawMarkdown = current ? await pinnedDir(dirname(current.sourcePath), path => readText(join(path, 'SKILL.md'))) : undefined
  const files = fileEntries(tree, true)
  const currentTier = current?.tier === 'core' || current?.tier === 'catalog' ? current.tier : undefined
  return { currentTier, submission: { ...submission, publicationState, isUpgrade: !!current, currentVersion: current?.version }, newRawMarkdown: raw, newBody: parseFrontmatter(raw).body, currentRawMarkdown,
    currentBody: currentRawMarkdown ? parseFrontmatter(currentRawMarkdown).body : undefined,
    scripts: files.filter(s => s.kind === 'script'), references: files.filter(s => s.kind !== 'script') }
}

