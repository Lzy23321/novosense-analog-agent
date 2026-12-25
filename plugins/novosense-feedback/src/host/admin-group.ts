// Keep this host-only policy in sync with novosense-account-admin and novosense-skill-hub.
import { execFile } from 'node:child_process'
import { userInfo } from 'node:os'
import { promisify } from 'node:util'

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

export type SiteAdminGroupInfo = NonNullable<Awaited<ReturnType<typeof siteAdminGroup>>>

export async function resolveAdminUids(
  uidFor: (name: string) => Promise<number> = lookupUid,
  warn?: (msg: string) => void,
): Promise<Set<number>> {
  const result = new Set<number>()
  const group = await siteAdminGroup()
  if (group) {
    for (const uid of group.users.values()) result.add(uid)
    return result
  }
  for (const name of siteAdmins()) {
    if (!accountName.test(name)) continue
    try {
      result.add(await uidFor(name))
    } catch (error) {
      warn?.('无法解析管理员账号 UID：' + name + ' (' + String(error) + ')')
    }
  }
  return result
}

export async function isAuthorizedAdmin(
  username: string,
  uid: number,
  uidFor: (name: string) => Promise<number> = lookupUid,
  warn?: (msg: string) => void,
  groupFor: () => Promise<SiteAdminGroupInfo | undefined> = siteAdminGroup,
): Promise<boolean> {
  const admins = siteAdmins()
  if (!admins.includes(username)) return false
  const group = await groupFor()
  if (group) {
    return group.authorized && group.users.get(username) === uid
  }
  try {
    return (await uidFor(username)) === uid
  } catch (error) {
    warn?.('管理员账号 UID 校验失败：' + String(error))
    return false
  }
}
