import { userInfo } from 'node:os'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SharedTargetScope, SkillHubIdentity } from '../shared/types'
import { codeIs, HubError, info, requireValue } from './files'
import { writable, type Paths } from './paths'

export const accountName = /^[a-zA-Z0-9_][a-zA-Z0-9._$-]{0,127}$/
export async function accountUid(username: string) {
  requireValue(accountName.test(username), '提交账号无效', 403)
  const own = userInfo()
  if (username === own.username) return own.uid
  const passwd = await readFile('/etc/passwd', 'utf8')
  const account = passwd.split('\n').find(line => line.startsWith(username + ':'))?.split(':')
  if (account && /^\d+$/.test(account[2])) return Number(account[2])
  // The site provisions NFS homes at /home/<login> for directory-service users.
  // Only trust this binding under a root-owned, non-user-writable home root.
  const homes = await info('/home')
  const home = await info(join('/home', username))
  if (homes?.uid === 0 && !(homes.mode & 0o022) && home?.isDirectory()) return home.uid
  throw new HubError('无法核对提交人的 Linux 账号', 403)
}
export async function identity(paths: Paths): Promise<SkillHubIdentity> {
  const { username, uid } = userInfo()
  requireValue(accountName.test(username), '当前 Linux 账号名无效', 403)
  const admins = (process.env.NOVOSENSE_ADMIN_USERS || '').split(/[\s,]+/)
  const canWriteCorporate = await writable(paths.companyRoot, true)
  const canWriteProject = paths.projectWritable
  return { username, uid, canWriteCorporate, canWriteProject, isProjectAdmin: canWriteProject,
    isCorporateAdmin: admins.includes(username) && canWriteCorporate }
}
export function admin(actor: SkillHubIdentity, scope: SharedTargetScope) {
  requireValue(scope === 'corporate' ? actor.isCorporateAdmin : actor.isProjectAdmin, '当前账号没有该共享层的管理权限', 403)
}
export async function canSubmit(paths: Paths, scope: SharedTargetScope, username: string) {
  const root = paths.queues[scope]
  if (!root) return false
  try {
    const queue = await info(root)
    if (queue) {
      if (!queue.isDirectory()) return false
      const inbox = join(root, username)
      const user = await info(inbox)
      if (user && user.uid !== process.getuid?.()) return false
      return await writable(inbox, true)
    }
    return (scope === 'corporate' || paths.projectWritable) && await writable(root, true)
  } catch (e) { if (codeIs(e, 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR')) return false; throw e }
}

