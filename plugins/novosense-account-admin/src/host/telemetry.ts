import { constants } from 'node:fs'
import { open, readdir, rename, lstat, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Binding, Identity, Snapshot } from '../types'
import { userInfo } from 'node:os'
import { count, recentDetails, validUsage } from './usage'

// Keep in sync with Skill Hub. Offline builds copy one plugin at a time.
// BEGIN standalone NSS policy
const run = promisify(execFile)
export const accountName = /^[a-zA-Z0-9_][a-zA-Z0-9._$-]{0,127}$/
export const siteAdmins = () => (process.env.NOVOSENSE_ADMIN_USERS || '').split(/[\s,]+/).filter(Boolean)

async function lookup(database: 'group' | 'passwd', name?: string) {
  try {
    const { stdout } = await run('getent', name ? [database, name] : [database],
      { timeout: 5000, maxBuffer: 16 * 1024 * 1024 })
    if (stdout.trim()) return stdout.trimEnd().split('\n').map(line => line.split(':'))
  } catch (cause) {
    throw new Error('NSS 查询失败，请核对管理员组和账号服务', { cause })
  }
  throw new Error('NSS 查询结果为空')
}
const numeric = (text: string) => /^\d+$/.test(text) && Number(text) < 0xffffffff
export async function lookupUid(name: string) {
  if (!accountName.test(name)) throw new Error('无效的 Linux 账号')
  const rows = await lookup('passwd', name)
  const row = rows[0]
  if (rows.length !== 1 || row.length !== 7 || row[0] !== name || !numeric(row[2])) throw new Error('无法核对 Linux UID')
  return Number(row[2])
}

export async function siteAdminGroup() {
  const name = process.env.NOVOSENSE_ADMIN_GROUP
  if (!name) return
  const admins = new Set(siteAdmins())
  const invalid = () => new Error('NOVOSENSE_ADMIN_GROUP 必须是仅包含站点管理员的专用 Linux 组，请核对 NSS 成员和主组')
  if (!/^[A-Za-z_][A-Za-z0-9._-]*$/.test(name) || ['root', 'users', 'staff', 'analog'].includes(name) ||
      !admins.size || [...admins].some(user => !accountName.test(user))) throw invalid()
  const groups = await lookup('group', name)
  const [group] = groups
  if (groups.length !== 1 || group.length !== 4 || group[0] !== name || !numeric(group[2]) || !Number(group[2])) throw invalid()
  const gid = Number(group[2])
  const members = new Set(group[3] ? group[3].split(',') : [])
  const users = new Map<string, number>()
  const others = new Set<number>()
  for (const row of await lookup('passwd')) {
    const [user, , uid, primary] = row
    if (row.length !== 7 || !user || !numeric(uid) || !numeric(primary)) throw invalid()
    if (Number(primary) === gid) members.add(user)
    if (admins.has(user)) {
      if (users.has(user) || [...users.values()].includes(Number(uid))) throw invalid()
      users.set(user, Number(uid))
    } else others.add(Number(uid))
  }
  if (!members.size || users.size !== admins.size || [...members].some(user => !users.has(user)) ||
      [...users.values()].some(uid => others.has(uid))) throw invalid()
  const actor = userInfo()
  const authorized = members.has(actor.username) && users.get(actor.username) === actor.uid &&
    (actor.gid === gid || !!process.getgroups?.().includes(gid))
  return { gid, authorized, users }
}
// END standalone NSS policy

const maxBytes = 2 * 1024 * 1024
async function hasDefaultAcl(dir: string) {
  try {
    const { stdout } = await run('getfacl', ['-cdp', '--', dir], { timeout: 2000, maxBuffer: 65536,
      env: { ...process.env, LC_ALL: 'C' } })
    return !!stdout.trim()
  } catch (cause) {
    const e = cause as NodeJS.ErrnoException & { stderr?: string; killed?: boolean; signal?: string }
    if (!e.killed && !e.signal && (e.code === 'ENOENT' || e.code === 'ENOTSUP' || e.code === 'EOPNOTSUPP' ||
        /^getfacl: [^\n]+: (Operation not supported|Not supported)$/.test(e.stderr?.trim() || ''))) return false
    throw cause
  }
}
export function bindingOf(key?: string): Binding {
  return { bound: !!key, keyTail: key && key.length > 4 ? key.slice(-4) : '' }
}
export async function writeSnapshot(dir: string, row: Snapshot, now = Date.now()) {
  if (!dir) return
  if (!accountName.test(row.userId)) throw new Error('Invalid account name')
  const parent = await lstat(dir)
  const group = await siteAdminGroup()
  if (!parent.isDirectory() || (group && ((parent.mode & 0o7777) !== 0o3777 || parent.gid !== group.gid ||
      ![...group.users.values()].includes(parent.uid)))) throw new Error('Invalid telemetry directory')
  const target = join(dir, row.userId + '.json')
  const tmp = join(dir, row.userId + '.' + process.pid + '.' + randomUUID() + '.tmp')
  // The directory default ACL may grant administrators read access. Never grant access to others.
  const file = await open(tmp, 'wx', 0o640)
  let renamed = false
  try {
    try {
      const bytes = Buffer.from(JSON.stringify(publicRow(row, row.userId, row.uid, now)))
      if (bytes.length > maxBytes) throw new Error('Snapshot exceeds size limit')
      await file.writeFile(bytes)
      // A setgid team directory may use group ownership alone. The launcher's
      // private umask masks g+r there. An explicit default ACL takes precedence.
      const { mode, gid } = await file.stat()
      if (parent.mode & 0o2000) {
        if (gid !== parent.gid || !gid) throw new Error('Telemetry SGID inheritance failed')
        if (!(mode & 0o040) && !await hasDefaultAcl(dir)) {
          await file.chmod((mode & 0o777) | 0o040)
          const checked = await file.stat()
          if ((checked.mode & 0o077) !== 0o040 || checked.gid !== gid) throw new Error('Telemetry group read verification failed')
        }
      }
      await file.sync()
    } finally { await file.close() }
    await rename(tmp, target)
    renamed = true
  } finally {
    if (!renamed) await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}
function publicRow(row: Snapshot, id: string, owner: number, now = Date.now()): Snapshot {
  if (!row || row.userId !== id || row.uid !== owner || typeof row.displayName !== 'string' || row.displayName.length > 512 ||
    typeof row.bound !== 'boolean' || typeof row.keyTail !== 'string' || row.keyTail.length > 4 ||
    !count(row.sessionsCount) || !Number.isInteger(row.sessionsCount) || !validUsage(row))
    throw new Error('Invalid snapshot')
  const { uid, userId, displayName, bound, keyTail, sessionsCount, totalInputTokens, totalOutputTokens,
    cacheReadTokens, cacheWriteTokens, activeMinutes, lastActiveAt, models, daily, totalCostCny, unpricedTokens } = row
  return { uid, userId, displayName, bound, keyTail: bound ? keyTail : '', sessionsCount, totalInputTokens, totalOutputTokens,
    cacheReadTokens, cacheWriteTokens, activeMinutes, lastActiveAt, models, daily, totalCostCny, unpricedTokens, ...recentDetails(row, now) }
}
export async function readMembers(dir: string, own: Snapshot, warn: () => void, uidFor = lookupUid) {
  const rows = [own]
  if (!dir) return rows
  const files = await readdir(dir, { withFileTypes: true })
  for (const item of files) {
    const id = item.name.slice(0, -5)
    if (!item.isFile() || !item.name.endsWith('.json') || !accountName.test(id) || id === own.userId) continue
    try {
      const file = await open(join(dir, item.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = await file.stat()
        if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes || stat.uid !== await uidFor(id)) throw new Error('Invalid owner or size')
        const bytes = Buffer.alloc(stat.size)
        let offset = 0
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
          if (!bytesRead) throw new Error('Incomplete snapshot')
          offset += bytesRead
        }
        rows.push(publicRow(JSON.parse(bytes.toString('utf8')), id, stat.uid))
      } finally { await file.close() }
    } catch { warn() }
  }
  return rows
}
export { overview } from './overview'
export type ReadUsage = (signal: AbortSignal) => Promise<Omit<Snapshot, keyof Identity | keyof Binding>>
