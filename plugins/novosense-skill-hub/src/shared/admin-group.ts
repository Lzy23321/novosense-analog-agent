// Keep this host-only policy in sync with account-admin. Offline builds copy one plugin at a time.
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

// A project may use a Linux user-private group, or an explicitly named
// SGID admin group. Never grant inbox read access to a generic design group.
export async function projectGroup(uid: number, gid: number, sgid: boolean) {
  if (!uid || !gid) return
  const accounts = await lookup('passwd')
  const owners = accounts.filter(row => Number(row[2]) === uid)
  if (owners.length !== 1 || !numeric(owners[0][3])) return
  // A 0755 env/ may belong to a functional group. New non-SGID children
  // inherit the creator's primary group, never authorize the functional group.
  if (!sgid) gid = Number(owners[0][3])
  if (!gid) return
  const groups = await lookup('group', String(gid))
  const [group] = groups
  if (groups.length !== 1 || group.length !== 4 || !numeric(group[2]) || Number(group[2]) !== gid) return
  const members = new Set(group[3] ? group[3].split(',') : [])
  const names = new Map<string, number>()
  const ids = new Set<number>(), aliases = new Set<number>()
  for (const [name, , id, primary, ...rest] of accounts) {
    if (rest.length !== 3 || !numeric(id) || !numeric(primary) || names.has(name)) return
    if (ids.has(Number(id))) aliases.add(Number(id))
    ids.add(Number(id))
    names.set(name, Number(id))
    if (Number(primary) === gid) members.add(name)
  }
  const users = new Set<number>()
  for (const member of members) {
    const id = names.get(member)
    if (!accountName.test(member) || !id || aliases.has(id)) return
    users.add(id)
  }
  if (!users.has(uid)) return
  const personal = names.get(group[0]) === uid && users.size === 1 &&
    accounts.some(row => Number(row[2]) === uid && Number(row[3]) === gid)
  if (!personal && !(sgid && /^novalab-[a-zA-Z0-9_-]+-admins$/.test(group[0]))) return
  return { gid, users, personal }
}
