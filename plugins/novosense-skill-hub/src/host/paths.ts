import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PersonalScope, SharedTargetScope } from '../shared/types'
import { projectPolicy, checkProjectDir } from './project-inbox'
import { resolveProject } from './project-binding'
import { normalizeHome } from './project-discovery'
import { siteAdminGroup } from '../shared/admin-group'
import { codeIs, dir, info, requireValue } from './files'

export interface Options {
  sharedSkillsDir?: string
  submissionsDir?: string
  projectSkillsDir?: string
  dshHome?: string
  builtinDir?: string
  pollIntervalMs?: number
}

export async function writable(path: string | undefined, allowCreate = false): Promise<boolean> {
  if (!path) return false
  try {
    let target = path
    let st = await info(target)
    if (!st && allowCreate) { target = dirname(target); st = await info(target) }
    if (!st?.isDirectory()) return false
    await access(target, constants.W_OK | constants.X_OK)
    return true
  }
  catch (error) { if (codeIs(error, 'EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ELOOP', 'ENOTDIR')) return false; throw error }
}
export async function resolvePaths(options: Options, cwd = process.cwd()) {
  requireValue(typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0') && cwd.length <= 4096, '工作区必须是绝对路径')
  cwd = await normalizeHome(resolve(cwd))
  const corporate = options.sharedSkillsDir || process.env.NOVOSENSE_SHARED_SKILLS_DIR
  const projectOverride = options.projectSkillsDir || process.env.NOVOSENSE_PROJECT_SKILLS_DIR
  const home = resolve(options.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh'))
  const companyRoot = corporate && resolve(corporate)
  const corporateQueue = options.submissionsDir || process.env.NOVOSENSE_SKILL_SUBMISSIONS_DIR || (companyRoot && join(dirname(companyRoot), 'skills-submissions'))
  const personal = (scope: PersonalScope, enabled = true) => join(scope === 'workspace-personal' ? join(cwd, '.dsh') : home, enabled ? 'skills' : 'skills-disabled')
  const builtin = options.builtinDir || fileURLToPath(new URL('../skills-builtin/', import.meta.url))
  // In the source checkout this module sits in src/host; the installed entry sits in lib.
  const builtinDir = options.builtinDir || ((await info(builtin))?.isDirectory() ? builtin : fileURLToPath(new URL('../../skills-builtin/', import.meta.url)))
  const ctx = { cwd, home, companyRoot, builtinDir, corporateQueue }
  const resolved = await resolveProject(ctx, projectOverride)
  const project = resolved.hasProjectSkillsDir ? resolved.project : undefined
  const shared = (scope: SharedTargetScope) => scope === 'project' ? project : companyRoot
  const queues = { corporate: corporateQueue, project: resolved.projectQueue }
  // Resolve NSS once per operation, never across requests or membership changes.
  let group: ReturnType<typeof siteAdminGroup> | undefined
  const adminGroup = () => group ??= siteAdminGroup()
  let authority: ReturnType<typeof projectPolicy> | undefined
  const policyForProject = () => authority ??= projectPolicy(resolved.projectAuthority)
  async function sharedDir(scope: SharedTargetScope, path: string, mode = 0o775): Promise<void> {
    if (scope === 'project') {
      const policy = await policyForProject()
      requireValue(policy?.admin, '当前账号没有项目管理权限', 403)
      const reviews = mode === 0o731
      await dir(path, policy.group ? mode : mode & ~0o020)
      await checkProjectDir(paths, path, reviews)
      return
    }
    const policy = await adminGroup()
    await dir(path, mode, mode === 0o731 && !policy)
    if (policy) {
      const st = await info(path)
      requireValue(st && st.isDirectory() && st.gid === policy.gid && [...policy.users.values()].includes(st.uid) &&
        (st.mode & 0o7777) === (0o2000 | mode), '共享目录权限或属组不符，请由原属主迁移', 403)
    }
  }
  const paths = { ...ctx, ...resolved, queues, personal, shared, adminGroup, sharedDir, projectPolicy: policyForProject,
    prefs: join(home, 'novosense-skill-prefs.json'),
    current: (scope: SharedTargetScope) => scope === 'corporate' && companyRoot ? join(companyRoot, 'current') : shared(scope),
    backup: (scope: SharedTargetScope) => { const root = shared(scope); return root && join(root, scope === 'project' ? '.backup' : 'backup') },
  }
  return paths
}
export type Paths = Awaited<ReturnType<typeof resolvePaths>>

