import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  AI_QUADRANTS,
  BUG_CATEGORIES,
  GENERAL_CATEGORIES,
  MAX_BODY_CHARS,
  MAX_EXCERPT_CHARS,
  MAX_LOG_TAIL_CHARS,
  MAX_REPLY_CHARS,
  MAX_TICKET_BYTES,
  MAX_TITLE_CHARS,
  MAX_TRIAGE_BYTES,
  QUADRANTS,
  TICKET_ID_PATTERN,
  TICKET_STATUSES,
  TICKET_TYPES,
} from '../shared/constants.ts'
import type {
  AiDiagnosis,
  DiagnosticsSnapshot,
  Identity,
  RootCauseQuadrant,
  StoredTicket,
  TicketStatus,
  TicketView,
  TriageRecord,
} from '../shared/types.ts'
import {
  accountName,
  isAuthorizedAdmin,
  lookupUid,
  resolveAdminUids,
  siteAdminGroup,
  siteAdmins,
  type SiteAdminGroupInfo,
} from './admin-group.ts'
import { codeIs, FeedbackError } from './errors.ts'

const run = promisify(execFile)
const ALL_CATEGORIES = [...GENERAL_CATEGORIES, ...BUG_CATEGORIES] as const
const MAX_LIST_SCAN_FILES = 1000
const MAX_LIST_RETURN_TICKETS = 500
const MAX_LIST_TOTAL_BYTES = 4 * 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isOneOf<const T extends readonly string[]>(list: T, value: unknown): value is T[number] {
  return typeof value === 'string' && list.includes(value)
}

function isCanonicalAbsolutePath(dir: string): boolean {
  return dir.startsWith('/') &&
    !dir.includes('//') &&
    !/[$~`\0]/.test(dir) &&
    !(`/${dir}/`).includes('/../') &&
    !(`/${dir}/`).includes('/./')
}

export function resolveFeedbackDir(configured?: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = (configured || env.NOVOSENSE_FEEDBACK_DIR || '').trim()
  if (!raw) return ''
  const normalized = raw.endsWith('/') && raw.length > 1 ? raw.slice(0, -1) : raw
  return isCanonicalAbsolutePath(normalized) ? normalized : ''
}

export function generateTicketId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const suffix = randomBytes(4).toString('hex').toUpperCase()
  return `FB-${stamp}-${suffix}`
}

async function hasVerifiedAdminDefaultAcl(dir: string, allowedAdminNames: ReadonlySet<string>): Promise<boolean> {
  if (allowedAdminNames.size === 0) return false
  try {
    const { stdout } = await run('getfacl', ['-cdp', '--', dir], {
      timeout: 2000,
      maxBuffer: 65536,
      env: { ...process.env, LC_ALL: 'C' },
    })
    const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    if (!lines.length) return false
    let hasGroupDeny = false
    let hasOtherDeny = false
    let hasAuthorizedAdminRead = false
    for (const line of lines) {
      const clean = line.replace(/\s+#.*$/, '')
      const parts = clean.split(':')
      if (parts.length !== 3) return false
      const [tag, qual, perms] = parts
      if (tag === 'group' && qual === '') {
        if (perms !== '---') return false
        hasGroupDeny = true
      } else if (tag === 'other' && qual === '') {
        if (perms !== '---') return false
        hasOtherDeny = true
      } else if (tag === 'group' && qual !== '') {
        if (perms !== '---') return false
      } else if (tag === 'user' && qual !== '') {
        if (!allowedAdminNames.has(qual)) return false
        if (perms.startsWith('r')) hasAuthorizedAdminRead = true
      }
    }
    return hasGroupDeny && hasOtherDeny && hasAuthorizedAdminRead
  } catch (error) {
    const stderr = isRecord(error) && typeof error.stderr === 'string' ? error.stderr.trim() : ''
    const killed = isRecord(error) && (Boolean(error.killed) || Boolean(error.signal))
    if (!killed && (codeIs(error, 'ENOENT', 'ENOTSUP', 'EOPNOTSUPP') ||
        /^getfacl: [^\n]+: (Operation not supported|Not supported)$/.test(stderr))) {
      return false
    }
    throw error
  }
}

async function isPrivateAdminSgidGroup(gid: number, adminUids: ReadonlySet<number>): Promise<boolean> {
  if (!gid || adminUids.size === 0) return false
  try {
    const [grpRes, pwdRes] = await Promise.all([
      run('getent', ['group', String(gid)], { timeout: 2000, maxBuffer: 65536, env: { ...process.env, LC_ALL: 'C' } }),
      run('getent', ['passwd'], { timeout: 2000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }),
    ])
    const grpRows = grpRes.stdout.trim().split(/\r?\n/).filter(Boolean).map(r => r.split(':'))
    if (grpRows.length !== 1 || grpRows[0].length !== 4 || Number(grpRows[0][2]) !== gid) return false
    const members = new Set(grpRows[0][3] ? grpRows[0][3].split(',').filter(Boolean) : [])
    const nameToUid = new Map<string, number>()
    const uidCounts = new Map<number, number>()
    for (const rawRow of pwdRes.stdout.trim().split(/\r?\n/).filter(Boolean)) {
      const row = rawRow.split(':')
      if (row.length !== 7 || !/^\d+$/.test(row[2]) || !/^\d+$/.test(row[3])) return false
      if (nameToUid.has(row[0])) return false
      const uid = Number(row[2])
      const primaryGid = Number(row[3])
      nameToUid.set(row[0], uid)
      uidCounts.set(uid, (uidCounts.get(uid) ?? 0) + 1)
      if (primaryGid === gid) members.add(row[0])
    }
    if (!members.size) return false
    for (const member of members) {
      const uid = nameToUid.get(member)
      if (uid === undefined || (uidCounts.get(uid) ?? 0) !== 1 || !adminUids.has(uid)) return false
    }
    return true
  } catch {
    return false
  }
}

async function hasUnexpectedExtendedAcl(dir: string): Promise<boolean> {
  try {
    const { stdout } = await run('getfacl', ['-cp', '--', dir], {
      timeout: 2000,
      maxBuffer: 65536,
      env: { ...process.env, LC_ALL: 'C' },
    })
    return /^(?:default:|user:[^:]|group:[^:])/m.test(stdout)
  } catch (error) {
    const stderr = isRecord(error) && typeof error.stderr === 'string' ? error.stderr.trim() : ''
    const killed = isRecord(error) && (Boolean(error.killed) || Boolean(error.signal))
    if (!killed && (codeIs(error, 'ENOENT', 'ENOTSUP', 'EOPNOTSUPP') ||
        /^getfacl: [^\n]+: (Operation not supported|Not supported)$/.test(stderr))) {
      return false
    }
    return true
  }
}


interface ReadBudget {
  remainingBytes: number
}

async function readVerifiedJsonFile(
  filePath: string,
  maxBytes: number,
  allowedUids?: ReadonlySet<number>,
  budget?: ReadBudget,
): Promise<{ data: unknown; uid: number; size: number } | null> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await handle.stat()
    if (!st.isFile() || st.nlink !== 1 || st.size === 0 || st.size > maxBytes) {
      throw new FeedbackError('errStorage', '文件内容或链接状态无效', 400)
    }
    if (allowedUids && !allowedUids.has(st.uid)) {
      return null
    }
    if (budget) {
      if (st.size > budget.remainingBytes) {
        budget.remainingBytes = 0
        return null
      }
      budget.remainingBytes -= st.size
    }
    const bytes = Buffer.alloc(st.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new FeedbackError('errStorage', '文件读取不完整', 500)
      offset += bytesRead
    }
    return { data: JSON.parse(bytes.toString('utf8')), uid: st.uid, size: st.size }
  } finally {
    await handle.close()
  }
}

export function validateSnapshot(raw: unknown): DiagnosticsSnapshot | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return undefined
  if (typeof raw.product !== 'string' || typeof raw.dshVersion !== 'string' ||
      typeof raw.os !== 'string' || typeof raw.nodeVersion !== 'string' ||
      typeof raw.logTail !== 'string' || typeof raw.collectedAt !== 'string' ||
      !Array.isArray(raw.plugins) || !raw.plugins.every(item => typeof item === 'string')) {
    return undefined
  }
  return {
    product: raw.product.slice(0, 128),
    dshVersion: raw.dshVersion.slice(0, 64),
    os: raw.os.slice(0, 128),
    nodeVersion: raw.nodeVersion.slice(0, 64),
    plugins: raw.plugins.slice(0, 64).map(item => item.slice(0, 128)),
    logTail: raw.logTail.slice(0, MAX_LOG_TAIL_CHARS),
    collectedAt: raw.collectedAt.slice(0, 64),
  }
}

function validateAiDiagnosis(raw: unknown): AiDiagnosis | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return undefined
  if (!isOneOf(AI_QUADRANTS, raw.quadrant) || typeof raw.conclusion !== 'string' ||
      typeof raw.suggestedFix !== 'string' || !Array.isArray(raw.evidence) ||
      !raw.evidence.every(item => typeof item === 'string')) {
    return undefined
  }
  return {
    quadrant: raw.quadrant,
    conclusion: raw.conclusion.slice(0, 4000),
    evidence: raw.evidence.slice(0, 16).map(item => item.slice(0, 1000)),
    suggestedFix: raw.suggestedFix.slice(0, 4000),
  }
}

function validateTicket(raw: unknown, expectedId: string, fileUid: number): StoredTicket | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.schemaVersion !== 1 || raw.id !== expectedId || !TICKET_ID_PATTERN.test(expectedId)) return undefined
  if (!isOneOf(TICKET_TYPES, raw.type)) return undefined
  if (!isOneOf(ALL_CATEGORIES, raw.category)) return undefined
  if (!isOneOf(QUADRANTS, raw.quadrant)) return undefined
  if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > MAX_TITLE_CHARS) return undefined
  if (typeof raw.body !== 'string' || raw.body.length > MAX_BODY_CHARS) return undefined
  if (typeof raw.reporter !== 'string' || !accountName.test(raw.reporter)) return undefined
  if (raw.reporterUid !== fileUid || typeof raw.reporterDisplayName !== 'string') return undefined
  if (typeof raw.createdAt !== 'string' || Number.isNaN(Date.parse(raw.createdAt))) return undefined
  if (typeof raw.includeExcerpt !== 'boolean') return undefined
  if (raw.excerptText !== undefined && (typeof raw.excerptText !== 'string' || raw.excerptText.length > MAX_EXCERPT_CHARS)) {
    return undefined
  }
  return {
    schemaVersion: 1,
    id: expectedId,
    type: raw.type,
    category: raw.category,
    quadrant: raw.quadrant,
    title: raw.title,
    body: raw.body,
    reporter: raw.reporter,
    reporterUid: fileUid,
    reporterDisplayName: raw.reporterDisplayName.slice(0, 128),
    createdAt: raw.createdAt,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId.slice(0, 128) : undefined,
    aiDiagnosis: validateAiDiagnosis(raw.aiDiagnosis),
    snapshot: validateSnapshot(raw.snapshot),
    includeExcerpt: raw.includeExcerpt,
    excerptText: raw.includeExcerpt ? raw.excerptText : undefined,
  }
}

function validateTriage(raw: unknown, expectedId: string, fileUid: number): TriageRecord | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.schemaVersion !== 1 || raw.ticketId !== expectedId || !TICKET_ID_PATTERN.test(expectedId)) return undefined
  if (!isOneOf(TICKET_STATUSES, raw.status)) return undefined
  if (!isOneOf(QUADRANTS, raw.quadrant)) return undefined
  if (typeof raw.adminReply !== 'string' || raw.adminReply.length > MAX_REPLY_CHARS) return undefined
  if (typeof raw.updatedAt !== 'string' || Number.isNaN(Date.parse(raw.updatedAt))) return undefined
  if (typeof raw.updatedBy !== 'string' || !accountName.test(raw.updatedBy)) return undefined
  if (raw.updatedByUid !== fileUid) return undefined
  return {
    schemaVersion: 1,
    ticketId: expectedId,
    status: raw.status,
    quadrant: raw.quadrant,
    adminReply: raw.adminReply,
    updatedAt: raw.updatedAt,
    updatedBy: raw.updatedBy,
    updatedByUid: fileUid,
  }
}

function mergeTicketView(ticket: StoredTicket, triage?: TriageRecord): TicketView {
  return {
    id: ticket.id,
    type: ticket.type,
    category: ticket.category,
    quadrant: triage ? triage.quadrant : ticket.quadrant,
    status: triage ? triage.status : 'pending',
    title: ticket.title,
    body: ticket.body,
    reporter: ticket.reporter,
    reporterUid: ticket.reporterUid,
    reporterDisplayName: ticket.reporterDisplayName,
    createdAt: ticket.createdAt,
    updatedAt: triage ? triage.updatedAt : ticket.createdAt,
    aiDiagnosis: ticket.aiDiagnosis,
    snapshot: ticket.snapshot,
    includeExcerpt: ticket.includeExcerpt,
    excerptText: ticket.excerptText,
    adminReply: triage ? triage.adminReply : '',
    updatedBy: triage?.updatedBy,
  }
}

export interface StorageDeps {
  uidFor?: (name: string) => Promise<number>
  adminGroupFor?: () => Promise<SiteAdminGroupInfo | undefined>
  hasDefaultAclFor?: (dir: string, allowedAdmins: ReadonlySet<string>) => Promise<boolean>
  verifySgidGroupFor?: (gid: number, adminUids: ReadonlySet<number>) => Promise<boolean>
  warn?: (msg: string) => void
}

async function verifyRootDirectory(
  root: string,
  group: SiteAdminGroupInfo | undefined,
  adminUids: ReadonlySet<number>,
): Promise<void> {
  const rootStat = await lstat(root).catch(error => {
    throw new FeedbackError('errStorage', '无法访问共享反馈根目录', 503, { cause: error })
  })
  if (!rootStat.isDirectory() || (rootStat.mode & 0o002) !== 0) {
    throw new FeedbackError('errStorage', '共享反馈根目录类型或权限异常', 503)
  }
  if (group) {
    const admins = new Set(group.users.values())
    if ((rootStat.mode & 0o7777) !== 0o2775 || rootStat.gid !== group.gid || !admins.has(rootStat.uid)) {
      throw new FeedbackError('errStorage', '共享反馈根目录权限不符合管理员组规范', 503)
    }
  } else if (adminUids.size === 0 || !adminUids.has(rootStat.uid) || (rootStat.mode & 0o022) !== 0) {
    throw new FeedbackError('errStorage', '共享反馈根目录属主或写权限异常', 503)
  }
}

async function verifyInboxDirectory(
  root: string,
  group: SiteAdminGroupInfo | undefined,
  adminUids: ReadonlySet<number>,
  aclCheck: (dir: string, allowedAdmins: ReadonlySet<string>) => Promise<boolean>,
  sgidCheck: (gid: number, adminUids: ReadonlySet<number>) => Promise<boolean>,
): Promise<{ inbox: string; mode: number; gid: number; hasAcl: boolean }> {
  await verifyRootDirectory(root, group, adminUids)
  const inbox = join(root, 'inbox')
  const st = await lstat(inbox).catch(error => {
    throw new FeedbackError('errStorage', '共享反馈收件目录不存在', 503, { cause: error })
  })
  if (!st.isDirectory()) throw new FeedbackError('errStorage', '共享反馈收件目录无效', 503)
  const mode = st.mode & 0o7777
  if (group) {
    const admins = new Set(group.users.values())
    if (mode !== 0o3777 || st.gid !== group.gid || !admins.has(st.uid) || (await hasUnexpectedExtendedAcl(inbox))) {
      throw new FeedbackError('errStorage', '共享反馈收件目录权限不符合管理员组规范', 503)
    }
    return { inbox, mode, gid: st.gid, hasAcl: false }
  }
  if (adminUids.size === 0 || !adminUids.has(st.uid) || (mode & 0o1007) !== 0o1007) {
    throw new FeedbackError('errStorage', '共享反馈收件目录缺少粘滞位或属主异常', 503)
  }
  const allowedAdminNames = new Set(siteAdmins().filter(name => accountName.test(name)))
  if (mode === 0o1777) {
    if (!(await aclCheck(inbox, allowedAdminNames))) {
      throw new FeedbackError('errStorage', '共享反馈收件目录缺少合规管理员默认读 ACL', 503)
    }
    return { inbox, mode, gid: st.gid, hasAcl: true }
  }
  if (mode === 0o3777) {
    if (!(await sgidCheck(st.gid, adminUids)) || (await hasUnexpectedExtendedAcl(inbox))) {
      throw new FeedbackError('errStorage', '共享反馈收件目录 SGID 组或残留 ACL 不合规', 503)
    }
    return { inbox, mode, gid: st.gid, hasAcl: false }
  }
  throw new FeedbackError('errStorage', '共享反馈收件目录权限模式不受支持', 503)
}

async function verifyTriageDirectory(
  root: string,
  group: SiteAdminGroupInfo | undefined,
  adminUids: ReadonlySet<number>,
): Promise<string> {
  await verifyRootDirectory(root, group, adminUids)
  const triage = join(root, 'triage')
  const st = await lstat(triage).catch(error => {
    throw new FeedbackError('errStorage', '共享反馈状态目录不存在', 503, { cause: error })
  })
  if (!st.isDirectory() || (st.mode & 0o002) !== 0) {
    throw new FeedbackError('errStorage', '共享反馈状态目录无效', 503)
  }
  if (group) {
    const admins = new Set(group.users.values())
    if ((st.mode & 0o7777) !== 0o2775 || st.gid !== group.gid || !admins.has(st.uid)) {
      throw new FeedbackError('errStorage', '共享反馈状态目录权限不符合管理员组规范', 503)
    }
  } else if (adminUids.size === 0 || !adminUids.has(st.uid) || (st.mode & 0o022) !== 0) {
    throw new FeedbackError('errStorage', '共享反馈状态目录属主或权限异常', 503)
  }
  return triage
}

export async function writeInboxTicket(
  root: string,
  identity: Identity,
  ticket: StoredTicket,
  deps: StorageDeps = {},
): Promise<void> {
  if (!root) throw new FeedbackError('errNotConfigured', '尚未配置共享反馈目录', 503)
  if (!TICKET_ID_PATTERN.test(ticket.id) || ticket.reporter !== identity.username || ticket.reporterUid !== identity.uid) {
    throw new FeedbackError('errBadRequest', '工单身份信息无效', 400)
  }
  const uidFor = deps.uidFor ?? lookupUid
  const group = await (deps.adminGroupFor ?? siteAdminGroup)()
  const adminUids = group ? new Set(group.users.values()) : await resolveAdminUids(uidFor, deps.warn)
  const aclCheck = deps.hasDefaultAclFor ?? hasVerifiedAdminDefaultAcl
  const sgidCheck = deps.verifySgidGroupFor ?? isPrivateAdminSgidGroup
  const { inbox, mode: inboxMode, gid: inboxGid, hasAcl } = await verifyInboxDirectory(root, group, adminUids, aclCheck, sgidCheck)

  const bytes = Buffer.from(JSON.stringify(ticket, null, 2) + '\n', 'utf8')
  if (bytes.length > MAX_TICKET_BYTES) {
    throw new FeedbackError('errTooLarge', '提交内容超出大小限制', 413)
  }

  const target = join(inbox, ticket.id + '.json')
  const tmp = join(inbox, '.' + identity.username + '.' + process.pid + '.' + randomUUID() + '.tmp')
  const handle = await open(tmp, 'wx', 0o640)
  let renamed = false
  try {
    try {
      await handle.writeFile(bytes)
      let st = await handle.stat()
      if (!st.isFile() || st.uid !== identity.uid || st.nlink !== 1) {
        throw new FeedbackError('errStorage', '临时工单文件属性校验失败', 503)
      }
      if (inboxMode & 0o2000) {
        if (st.gid !== inboxGid || !st.gid) {
          throw new FeedbackError('errStorage', '共享反馈目录 SGID 组继承失败', 503)
        }
        if ((st.mode & 0o077) !== 0o040) {
          await handle.chmod(0o640)
          st = await handle.stat()
        }
        if ((st.mode & 0o077) !== 0o040 || st.gid !== inboxGid) {
          throw new FeedbackError('errStorage', '共享反馈文件组只读权限校验失败', 503)
        }
      } else {
        if (!hasAcl) {
          throw new FeedbackError('errStorage', '共享反馈目录缺少默认读 ACL', 503)
        }
        if ((st.mode & 0o007) !== 0 || (st.mode & 0o040) === 0) {
          await handle.chmod(0o640)
          st = await handle.stat()
        }
        if ((st.mode & 0o007) !== 0 || (st.mode & 0o040) === 0) {
          throw new FeedbackError('errStorage', '共享反馈文件访问权限校验失败', 503)
        }
      }
      if (st.uid !== identity.uid || st.nlink !== 1 || !st.isFile()) {
        throw new FeedbackError('errStorage', '发布前工单文件完整性校验失败', 503)
      }
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tmp, target)
    renamed = true
  } finally {
    if (!renamed) {
      await unlink(tmp).catch(error => {
        if (!codeIs(error, 'ENOENT')) deps.warn?.('清理临时提报文件失败：' + String(error))
      })
    }
  }
}

async function readTriageRecords(
  root: string,
  adminUids: ReadonlySet<number>,
  resolveUid: (username: string) => Promise<number | null>,
  budget: ReadBudget,
  warn?: (msg: string) => void,
): Promise<Map<string, TriageRecord>> {
  const map = new Map<string, TriageRecord>()
  // Fail-closed: if no authorized admin UIDs are resolved, trust zero triage files.
  if (adminUids.size === 0) return map
  const triageDir = join(root, 'triage')
  let entries
  try {
    const st = await lstat(triageDir)
    if (!st.isDirectory() || (st.mode & 0o002) !== 0) return map
    entries = await readdir(triageDir, { withFileTypes: true })
  } catch (error) {
    if (!codeIs(error, 'ENOENT', 'ENOTDIR')) {
      warn?.('读取反馈状态目录失败：' + String(error))
    }
    return map
  }
  entries.sort((a, b) => b.name.localeCompare(a.name))
  let scanned = 0
  for (const item of entries) {
    if (scanned >= MAX_LIST_SCAN_FILES || budget.remainingBytes <= 0) break
    if (!item.isFile() || !item.name.endsWith('.json')) continue
    const ticketId = item.name.slice(0, -5)
    if (!TICKET_ID_PATTERN.test(ticketId)) continue
    scanned++
    try {
      const read = await readVerifiedJsonFile(join(triageDir, item.name), MAX_TRIAGE_BYTES, adminUids, budget)
      if (!read) continue
      const parsed = validateTriage(read.data, ticketId, read.uid)
      if (!parsed) continue
      const expectedUid = await resolveUid(parsed.updatedBy)
      if (expectedUid !== read.uid) continue
      map.set(ticketId, parsed)
    } catch (error) {
      if (!codeIs(error, 'ENOENT')) {
        warn?.('跳过无效状态回执 ' + item.name + '：' + String(error))
      }
    }
  }
  return map
}

export async function listTickets(
  root: string,
  identity: Identity,
  scope: 'mine' | 'admin',
  deps: StorageDeps = {},
): Promise<TicketView[]> {
  if (!root) return []
  const uidFor = deps.uidFor ?? lookupUid
  const groupFor = deps.adminGroupFor ?? siteAdminGroup
  const group = await groupFor()
  if (scope === 'admin') {
    const allowed = await isAuthorizedAdmin(identity.username, identity.uid, uidFor, deps.warn, async () => group)
    if (!allowed) throw new FeedbackError('errForbidden', '当前账号无权查看全部反馈', 403)
  }

  const adminUids = group ? new Set(group.users.values()) : await resolveAdminUids(uidFor, deps.warn)
  const aclCheck = deps.hasDefaultAclFor ?? hasVerifiedAdminDefaultAcl
  const sgidCheck = deps.verifySgidGroupFor ?? isPrivateAdminSgidGroup
  let inbox: string
  try {
    ({ inbox } = await verifyInboxDirectory(root, group, adminUids, aclCheck, sgidCheck))
  } catch (error) {
    if (scope === 'mine' && codeIs(error, 'ENOENT')) return []
    throw error
  }

  const uidCache = new Map<string, number | null>()
  const resolveUid = async (username: string): Promise<number | null> => {
    if (uidCache.has(username)) return uidCache.get(username) ?? null
    try {
      const resolved = await uidFor(username)
      uidCache.set(username, resolved)
      return resolved
    } catch {
      uidCache.set(username, null)
      return null
    }
  }

  const triageBudget: ReadBudget = { remainingBytes: Math.floor(MAX_LIST_TOTAL_BYTES / 4) }
  const inboxBudget: ReadBudget = { remainingBytes: MAX_LIST_TOTAL_BYTES }
  const [entries, triageMap] = await Promise.all([
    readdir(inbox, { withFileTypes: true }),
    readTriageRecords(root, adminUids, resolveUid, triageBudget, deps.warn),
  ])

  entries.sort((a, b) => b.name.localeCompare(a.name))
  const allowedOwnerUids = scope === 'mine' ? new Set([identity.uid]) : undefined

  const results: TicketView[] = []
  let scanned = 0
  for (const item of entries) {
    if (scanned >= MAX_LIST_SCAN_FILES || results.length >= MAX_LIST_RETURN_TICKETS || inboxBudget.remainingBytes <= 0) {
      break
    }
    if (!item.isFile() || !item.name.endsWith('.json')) continue
    const ticketId = item.name.slice(0, -5)
    if (!TICKET_ID_PATTERN.test(ticketId)) continue
    scanned++
    const fullPath = join(inbox, item.name)
    try {
      const read = await readVerifiedJsonFile(fullPath, MAX_TICKET_BYTES, allowedOwnerUids, inboxBudget)
      if (!read) continue
      const ticket = validateTicket(read.data, ticketId, read.uid)
      if (!ticket) continue
      if (scope === 'mine' && ticket.reporter !== identity.username) continue
      if (scope === 'admin') {
        const expectedUid = await resolveUid(ticket.reporter)
        if (expectedUid !== read.uid) continue
      }
      results.push(mergeTicketView(ticket, triageMap.get(ticketId)))
    } catch (error) {
      if (scope === 'mine' && codeIs(error, 'EACCES', 'EPERM', 'ENOENT')) continue
      if (!codeIs(error, 'ENOENT')) {
        deps.warn?.('跳过无效提报文件 ' + item.name + '：' + String(error))
      }
    }
  }

  return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
}

export async function writeTriageRecord(
  root: string,
  identity: Identity,
  input: { ticketId: string; status: TicketStatus; quadrant: RootCauseQuadrant; adminReply: string },
  deps: StorageDeps = {},
): Promise<TicketView> {
  if (!root) throw new FeedbackError('errNotConfigured', '尚未配置共享反馈目录', 503)
  if (!TICKET_ID_PATTERN.test(input.ticketId)) {
    throw new FeedbackError('errBadRequest', '无效的工单编号', 400)
  }
  const uidFor = deps.uidFor ?? lookupUid
  const groupFor = deps.adminGroupFor ?? siteAdminGroup
  const group = await groupFor()
  const allowed = await isAuthorizedAdmin(identity.username, identity.uid, uidFor, deps.warn, async () => group)
  if (!allowed) throw new FeedbackError('errForbidden', '当前账号无权修改工单状态', 403)

  const adminUids = group ? new Set(group.users.values()) : await resolveAdminUids(uidFor, deps.warn)
  const aclCheck = deps.hasDefaultAclFor ?? hasVerifiedAdminDefaultAcl
  const sgidCheck = deps.verifySgidGroupFor ?? isPrivateAdminSgidGroup
  const { inbox } = await verifyInboxDirectory(root, group, adminUids, aclCheck, sgidCheck)
  let ticket: StoredTicket | undefined
  try {
    const read = await readVerifiedJsonFile(join(inbox, input.ticketId + '.json'), MAX_TICKET_BYTES)
    if (read) {
      const parsed = validateTicket(read.data, input.ticketId, read.uid)
      if (parsed && (await uidFor(parsed.reporter)) === read.uid) {
        ticket = parsed
      }
    }
  } catch (error) {
    if (codeIs(error, 'ENOENT')) throw new FeedbackError('errNotFound', '未找到对应的工单', 404)
    throw new FeedbackError('errStorage', '无法读取目标工单', 500, { cause: error })
  }
  if (!ticket) throw new FeedbackError('errNotFound', '未找到有效的工单记录', 404)

  const triageDir = await verifyTriageDirectory(root, group, adminUids)
  const record: TriageRecord = {
    schemaVersion: 1,
    ticketId: input.ticketId,
    status: input.status,
    quadrant: input.quadrant,
    adminReply: input.adminReply.trim().slice(0, MAX_REPLY_CHARS),
    updatedAt: new Date().toISOString(),
    updatedBy: identity.username,
    updatedByUid: identity.uid,
  }
  const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n', 'utf8')
  if (bytes.length > MAX_TRIAGE_BYTES) {
    throw new FeedbackError('errTooLarge', '回复内容超出限制', 413)
  }

  const target = join(triageDir, input.ticketId + '.json')
  const tmp = join(triageDir, '.' + input.ticketId + '.' + process.pid + '.' + randomUUID() + '.tmp')
  const fileMode = group ? 0o664 : 0o644
  const handle = await open(tmp, 'wx', fileMode)
  let renamed = false
  try {
    try {
      await handle.writeFile(bytes)
      await handle.chmod(fileMode)
      const st = await handle.stat()
      if (!st.isFile() || st.uid !== identity.uid || st.nlink !== 1) {
        throw new FeedbackError('errStorage', '状态回执文件属性校验失败', 503)
      }
      if (group && st.gid !== group.gid) {
        throw new FeedbackError('errStorage', '状态回执文件 SGID 组继承失败', 503)
      }
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tmp, target)
    renamed = true
  } finally {
    if (!renamed) {
      await unlink(tmp).catch(error => {
        if (!codeIs(error, 'ENOENT')) deps.warn?.('清理临时状态回执失败：' + String(error))
      })
    }
  }
  return mergeTicketView(ticket, record)
}
