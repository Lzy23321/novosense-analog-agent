import { userInfo } from 'node:os'
import { accountName, lookupUid, siteAdmins } from '../shared/admin-group'
import { join } from 'node:path'
import type { SharedTargetScope, SkillHubIdentity } from '../shared/types'
import { codeIs, HubError, info, requireValue } from './files'
import { projectInbox } from './project-inbox'
import { writable, type Paths } from './paths'

export { accountName }
export async function accountUid(username: string) {
  requireValue(accountName.test(username), '提交账号无效', 403)
  const own = userInfo()
  if (username === own.username) return own.uid
  try { return await lookupUid(username) }
  catch { throw new HubError('无法通过 NSS 核对提交人的 Linux 账号', 403) }
}
export async function identity(paths: Paths): Promise<SkillHubIdentity> {
  const { username, uid } = userInfo()
  requireValue(accountName.test(username), '当前 Linux 账号名无效', 403)
  const group = await paths.adminGroup()
  const corporate = group && paths.companyRoot ? await info(paths.companyRoot) : undefined
  const approved = group ? group.authorized && !!corporate?.isDirectory() && group.gid === corporate.gid &&
    [...group.users.values()].includes(corporate.uid) && (corporate.mode & 0o7777) === 0o2775 : siteAdmins().includes(username)
  const canWriteCorporate = await writable(paths.companyRoot, true)
  const canWriteProject = paths.projectWritable && !!(await paths.projectPolicy())?.admin
  return { username, uid, canWriteCorporate, canWriteProject, isProjectAdmin: canWriteProject,
    isCorporateAdmin: approved && canWriteCorporate }
}
export function admin(actor: SkillHubIdentity, scope: SharedTargetScope) {
  requireValue(scope === 'corporate' ? actor.isCorporateAdmin : actor.isProjectAdmin, '当前账号没有该共享层的管理权限', 403)
}
export async function projectSubmissionState(paths: Paths, username: string) {
  const inbox = await projectInbox(paths)
  if (inbox.state !== 'flat' && inbox.state !== 'legacy') return inbox.state
  const queue = paths.queues.project!
  if (inbox.state === 'flat') return await writable(queue) ? 'ready' : 'readonly'
  if (inbox.st.uid !== process.getuid!()) return 'readonly'
  const user = join(queue, username)
  const existing = await info(user)
  return (!existing || existing.uid === process.getuid!()) && await writable(user, true) ? 'ready' : 'readonly'
}

export async function canSubmit(paths: Paths, scope: SharedTargetScope, username: string) {
  if (scope === 'project') return await projectSubmissionState(paths, username) === 'ready'
  const root = paths.queues[scope]
  if (!root) return false
  try {
    const queue = await info(root)
    if (queue) {
      if (!queue.isDirectory()) return false
      if ((queue.mode & 0o2000) || process.env.NOVOSENSE_ADMIN_GROUP) {
        const group = await paths.adminGroup()
        return (queue.mode & 0o7777) === 0o3777 && queue.gid !== 0 &&
          (!group || (group.gid === queue.gid && [...group.users.values()].includes(queue.uid))) && await writable(root)
      }
      const inbox = join(root, username)
      const user = await info(inbox)
      if (user && user.uid !== process.getuid?.()) return false
      return await writable(inbox, true)
    }
    return await writable(root, true)
  } catch (e) { if (codeIs(e, 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR')) return false; throw e }
}

