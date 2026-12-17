import { constants } from 'node:fs'
import { access, opendir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { codeIs, HubError, info, readText } from './files'

export const unavailable = (e: unknown) => codeIs(e, 'EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ELOOP', 'ENOTDIR', 'ENAMETOOLONG')
export async function probe<T>(read: () => Promise<T>) {
  try { return await read() }
  catch (error) { if (!unavailable(error)) throw error }
}

// Only this system alias may be removed before comparing a private path to realpath.
export async function normalizeHome(path: string) {
  if (path.startsWith('/nashome/') && (await probe(() => info('/nashome')))?.isSymbolicLink()
    && await probe(() => realpath('/nashome')) === '/home') return '/home/' + path.slice('/nashome/'.length)
  return path
}
export async function readable(path: string) {
  return !!await probe(async () => {
    if (!(await stat(path)).isDirectory()) return false
    await access(path, constants.R_OK | constants.X_OK)
    return true
  })
}
const file = (path: string) => probe(async () => (await stat(path)).isFile())
const projectDisk = '/home/project'
export const boundary = (at: string) => dirname(at) === '/home' ||
  ['/', '/home', '/home/project/cad_data', '/simulation'].includes(at)
const onDisk = (path: string) => path.startsWith(projectDisk + '/')

export const SCAN_LIMIT = 200
async function scaffold(root: string, manual: boolean) {
  let start = !!await file(join(root, 'usr_lst')), count = 0
  const children: string[] = []
  for await (const entry of await opendir(root)) {
    const child = join(root, entry.name)
    if (!start && entry.name.endsWith('_ic_start')) start = !!await file(child)
    if (entry.isDirectory()) children.push(child)
    if (manual && ++count === SCAN_LIMIT) break
  }
  if (start) {
    for (const child of children) {
      if (await readable(join(child, 'cds_master')) && await readable(join(child, 'work_libs'))) return true
    }
  }
  return false
}
async function isProject(root: string, manual: boolean) {
  if (!await readable(root)) return false
  const env = join(root, 'env')
  if (await readable(env) && await readable(join(root, 'user'))) {
    for (const name of ['project.lib', 'project.cshrc', 'project.cdsinit', 'project.cdsenv']) {
      if (await file(join(env, name))) return true
    }
  }
  return probe(() => scaffold(root, manual))
}
export interface Candidate { root: string; path: string; initialize?: boolean }
async function projectTarget(root: string): Promise<Candidate> {
  const preferred = join(root, 'novalab/skills'), env = join(root, 'env/novalab/skills')
  for (const path of [preferred, env, join(root, 'skills')]) {
    if (await readable(path)) return { root, path }
  }
  return { root, path: await readable(join(root, 'env')) ? env : preferred, initialize: true }
}
async function marker(root: string) {
  try {
    const rootStat = await info(root)
    if (!rootStat?.isDirectory() || (rootStat.mode & 0o002) !== 0) return
    const markerPath = join(root, '.novalab-project.json')
    const markerStat = await info(markerPath)
    if (!markerStat?.isFile() || (markerStat.mode & 0o002) !== 0) return
    const data = JSON.parse(await readText(markerPath, 16384))
    if (typeof data?.skillsDir === 'string' && data.skillsDir.trim() && !data.skillsDir.includes('\0')) {
      const target = resolve(root, data.skillsDir)
      if (await readable(target)) return { root, path: target }
    }
  } catch (e) {
    if (!unavailable(e) && !(e instanceof SyntaxError || e instanceof HubError)) throw e
  }
}

// A deliberate manual selection can also identify an off-site copy of a project.
// Automatic probing outside the project disk keeps only the legacy user/<login> layout.
async function search(path: string, manual: boolean): Promise<Candidate | undefined> {
  const ancestors: string[] = []
  for (let at = path; ; at = dirname(at)) {
    if (boundary(at) || at === '/tmp' || at === '/var/tmp') break
    if (!manual) {
      const marked = await marker(at)
      if (marked) return marked
    }
    ancestors.push(at)
  }
  // A marker higher up still outranks a nearer inferred root.
  for (const at of ancestors) {
    if ((manual || onDisk(at)) && await isProject(at, manual)) return projectTarget(at)
  }
  let legacy: Candidate | undefined
  for (const at of ancestors) {
    if (!onDisk(at) && basename(dirname(at)) === 'user') {
      const root = dirname(dirname(at))
      if (!boundary(root)) {
        legacy = { root, path: join(root, 'skills') }
        if (await readable(legacy.path)) return legacy
      }
    }
  }
  return manual ? undefined : legacy
}
export async function discoverProject(path: string, manual = false) {
  const logical = await search(path, manual)
  if (logical && (logical.initialize || await readable(logical.path))) return logical
  const physical = await probe(() => realpath(path))
  if (physical && physical !== path && onDisk(physical)) return await search(physical, manual) ?? logical
  return logical
}
