import { constants } from 'node:fs'
import { access, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PersonalScope, SharedTargetScope } from '../shared/types'
import { codeIs, info, requireValue } from './files'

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
  catch (error) { if (codeIs(error, 'EACCES', 'EPERM', 'EROFS', 'ENOENT')) return false; throw error }
}
export async function resolvePaths(options: Options, cwd = process.cwd()) {
  requireValue(typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0') && cwd.length <= 4096, '工作区必须是绝对路径')
  cwd = resolve(cwd)
  const corporate = options.sharedSkillsDir || process.env.NOVOSENSE_SHARED_SKILLS_DIR
  const projectOverride = options.projectSkillsDir || process.env.NOVOSENSE_PROJECT_SKILLS_DIR
  let project = projectOverride && resolve(projectOverride)
  for (let at = cwd; !project && dirname(at) !== at; at = dirname(at)) {
    if (basename(dirname(at)) === 'user') project = join(dirname(dirname(at)), 'skills')
  }
  const home = resolve(options.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh'))
  const companyRoot = corporate && resolve(corporate)
  let hasProjectSkillsDir = false
  try {
    if (project && (await info(project))?.isDirectory()) {
      const path = await realpath(project)
      const company = companyRoot && (await realpath(companyRoot).catch(e => {
        if (codeIs(e, 'ENOENT')) return companyRoot
        throw e
      }))
      // A caller-selected workspace must never reinterpret the company registry
      // as a project registry and evade the company's additional admin roster.
      hasProjectSkillsDir = !company || (path !== company && !path.startsWith(company + '/') && !company.startsWith(path + '/'))
    }
  } catch (e) { if (!codeIs(e, 'ENOENT', 'EACCES', 'EPERM', 'ENOTDIR')) throw e }
  const projectRoot = project && dirname(project)
  const queues = {
    corporate: options.submissionsDir || process.env.NOVOSENSE_SKILL_SUBMISSIONS_DIR || (companyRoot && join(dirname(companyRoot), 'skills-submissions')),
    project: hasProjectSkillsDir && projectRoot ? join(projectRoot, 'skills-submissions') : undefined,
  }
  const personal = (scope: PersonalScope, enabled = true) => join(scope === 'workspace-personal' ? join(cwd, '.dsh') : home, enabled ? 'skills' : 'skills-disabled')
  const shared = (scope: SharedTargetScope) => scope === 'project' ? (hasProjectSkillsDir ? project : undefined) : companyRoot
  const builtin = options.builtinDir || fileURLToPath(new URL('../skills-builtin/', import.meta.url))
  // In the source checkout this module sits in src/host; the installed entry sits in lib.
  const builtinDir = options.builtinDir || ((await info(builtin))?.isDirectory() ? builtin : fileURLToPath(new URL('../../skills-builtin/', import.meta.url)))
  return { cwd, home, companyRoot, project, projectRoot, hasProjectSkillsDir, queues, personal, shared, builtinDir,
    prefs: join(home, 'novosense-skill-prefs.json'),
    current: (scope: SharedTargetScope) => scope === 'corporate' && companyRoot ? join(companyRoot, 'current') : shared(scope),
    backup: (scope: SharedTargetScope) => { const root = shared(scope); return root && join(root, scope === 'project' ? '.backup' : 'backup') },
  }
}
export type Paths = Awaited<ReturnType<typeof resolvePaths>>

