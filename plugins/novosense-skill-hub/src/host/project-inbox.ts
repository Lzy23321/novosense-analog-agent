import { constants, type Stats } from 'node:fs'
import { access, chmod, chown, mkdir, open, realpath, rmdir, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { projectGroup } from '../shared/admin-group'
import { codeIs, HubError, info, pinnedDir, readText, requireValue, temporary } from './files'
import type { Paths } from './paths'
import { unavailable } from './project-discovery'

const projectQueueMarker = '.novalab-skills-dir'
const unsafe = '项目提报箱权限或属组不安全，请联系项目负责人或使用离线包'
const mode = (s: Stats) => s.mode & 0o7777

export async function projectPolicy(authority?: string) {
  if (!authority) return
  const root = await info(authority)
  if (!root?.isDirectory() || root.mode & 0o002) return
  // Without verifiable NSS membership only a sole filesystem owner may publish.
  let group
  try { group = await projectGroup(root.uid, root.gid, !!(root.mode & 0o2000)) }
  catch { group = undefined }
  if (root.mode & 0o020 && root.gid !== group?.gid) return
  if (group && !group.personal && mode(root) !== 0o2775) return
  const uid = process.getuid!()
  const admin = group ? group.users.has(uid) && (process.getgid!() === group.gid || process.getgroups!().includes(group.gid))
    : root.uid === uid
  return { root, group, admin }
}
type Policy = NonNullable<Awaited<ReturnType<typeof projectPolicy>>>

function trusted(dir: Stats, policy: Policy) {
  const { group, root } = policy
  if (!dir.isDirectory() || dir.mode & 0o002) return false
  if (dir.uid !== root.uid && !group?.users.has(dir.uid)) return false
  return !(dir.mode & 0o020) || dir.gid === group?.gid
}

function managed(st: Stats, policy: Policy, reviews: boolean) {
  if (!trusted(st, policy)) return false
  if (policy.group && !policy.group.personal) {
    return st.gid === policy.group.gid && mode(st) === (reviews ? 0o2731 : 0o2775)
  }
  return !reviews || (st.mode & 0o777) === 0o711 || (!!policy.group && (st.mode & 0o777) === 0o731)
}

export async function checkProjectDir(p: Paths, path: string, reviews: boolean) {
  const policy = await p.projectPolicy()
  const st = await info(path)
  requireValue(policy?.admin && st && managed(st, policy, reviews), unsafe, 403)
}

export async function checkQueue(base: string, expected: Stats, project?: string) {
  const opened = await stat(base)
  requireValue(opened.dev === expected.dev && opened.ino === expected.ino &&
    opened.gid === expected.gid && opened.uid === expected.uid && mode(opened) === mode(expected), '提报目录已变更', 409)
  if (project) {
    const target = await readText(join(base, projectQueueMarker), 16384, opened.uid, file => {
      requireValue(mode(file) === 0o644, unsafe, 403)
    })
    requireValue(target === project, '此提报箱已关联其他项目技能目录', 409)
  }
}

export async function projectInbox(p: Paths) {
  const project = p.shared('project'), queue = p.queues.project
  if (!project) return { state: 'unlinked' as const }
  const policy = await p.projectPolicy()
  if (!queue || !policy?.group) return { state: 'unsafe' as const }
  try {
    const parent = await info(dirname(queue))
    if (parent && !trusted(parent, policy)) return { state: 'unsafe' as const }
    const st = await info(queue)
    if (!st) {
      if (parent && policy.admin) await access(dirname(queue), constants.W_OK | constants.X_OK)
      return { state: 'uninitialized' as const }
    }
    if (st.isDirectory() && mode(st) === 0o3777 && policy.group.users.has(st.uid) && st.gid === policy.group.gid) {
      const reviews = await info(join(project, '.reviews'))
      if (!reviews || !managed(reviews, policy, true)) return { state: 'unsafe' as const }
      if (!policy.group.personal) {
        const backup = await info(join(project, '.backup'))
        if (!backup || !managed(backup, policy, false)) return { state: 'unsafe' as const }
      }
      await pinnedDir(queue, base => checkQueue(base, st, project))
      return { state: 'flat' as const, st }
    }
    // Legacy nested inboxes remain readable. Only the original owner can
    // submit there; a member's 0750 subfolder may be invisible to the lead.
    if (trusted(st, policy) && st.uid === policy.root.uid &&
        !(st.mode & 0o2000) && !await info(join(queue, projectQueueMarker))) return { state: 'legacy' as const, st }
  } catch (e) {
    if (!(e instanceof HubError) && !unavailable(e)) throw e
  }
  return { state: 'unsafe' as const }
}

export async function initializeInbox(p: Paths) {
  const project = p.shared('project'), queue = p.queues.project
  const policy = await p.projectPolicy()
  requireValue(project && queue && policy?.admin && policy.group, unsafe, 403)
  const { group } = policy
  const parent = dirname(queue)
  await pinnedDir(parent, async base => {
    requireValue(await realpath(base) === parent && trusted(await stat(base), policy), unsafe, 403)
    const path = join(base, basename(queue))
    requireValue(!await info(path), '提报箱已变更，请刷新后重试', 409)
    // mkdir is exclusive. Never chmod a pre-existing shared directory.
    await mkdir(path, { mode: 0o700 })
    try {
      if ((await stat(path)).gid !== group.gid) await chown(path, -1, group.gid)
      await chmod(path, 0o2700)
      requireValue(mode(await stat(path)) === 0o2700, unsafe, 403)
      const probe = temporary(path)
      const file = await open(probe, 'wx', 0o600)
      try { requireValue((await file.stat()).gid === group.gid, unsafe, 403) }
      finally { await file.close(); await unlink(probe) }
      const tag = await open(join(path, projectQueueMarker), 'wx', 0o600)
      try { await tag.writeFile(project); await tag.chmod(0o644); await tag.sync() }
      finally { await tag.close() }
      await chmod(path, 0o3777)
      const st = await stat(path)
      requireValue(mode(st) === 0o3777 && st.gid === group.gid, unsafe, 403)
    } catch (e) {
      try {
        await chmod(path, 0o700)
        await unlink(join(path, projectQueueMarker)).catch(error => { if (!codeIs(error, 'ENOENT')) throw error })
        await rmdir(path)
      } catch (cleanup) {
        throw new AggregateError([e, cleanup], '提报箱初始化中断，请由项目负责人检查残留目录')
      }
      if (unavailable(e) || codeIs(e, 'EINVAL', 'ENOTSUP')) throw new HubError(unsafe, 403)
      throw e
    }
  })
}
