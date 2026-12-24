import { constants } from 'node:fs'
import { access, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { SKILL_NAME_RE } from '../shared/constants'
import type { BrowseEntry, BrowseRoot, ProjectBindingRequest, ProjectBrowseResponse } from '../shared/types'
import { atomicText, dir, HubError, info, pinnedDir, readJson, readText, requireValue } from './files'
import { parseFrontmatter } from './frontmatter'
import { boundary, discoverProject, normalizeHome, probe, readable, SCAN_LIMIT, unavailable, type Candidate } from './project-discovery'
import { exclusive } from './publication'

type Binding = { mode: 'manual'; path: string } | { mode: 'disabled' }
export interface ProjectContext {
  home: string; cwd: string; companyRoot?: string; builtinDir: string; corporateQueue?: string
}
const bindingsPath = (home: string) => join(home, 'novosense-project-skill-bindings.json')
async function bindings(home: string) {
  const records = await readJson<Record<string, Binding>>(bindingsPath(home), {})
  requireValue(records && typeof records === 'object' && !Array.isArray(records), '项目绑定配置格式无效')
  return records
}
const invalid = () => new HubError('请选择存在且可读的绝对目录路径', 400, 'projectInvalid')
const conflict = () => new HubError('不能关联系统目录、公司共享、底座或私有目录', 403, 'projectConflict')
const notSkills = () => new HubError('该目录不是空目录，且未检测到任何项目技能（缺少 registry.json 或技能子目录），请确认是否选错目录', 400, 'projectNotSkills')
const inside = (path: string, root: string) => root === '/' || path === root || path.startsWith(root + '/')

// Resolve the longest existing prefix, so even a not-yet-created target below a
// symlinked env/ cannot be used to publish inside private or corporate storage.
async function location(path: string) {
  let parent = resolve(path)
  while (!await info(parent)) parent = dirname(parent)
  const base = await realpath(parent)
  return { real: join(base, path.slice(parent.length)), authority: base, parent, exists: parent === path }
}
const SYSTEM_SUBTREES = ['/etc', '/usr', '/var', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/run', '/root']
const SYSTEM_EXACT = ['/tmp', '/nashome']

async function guard(ctx: ProjectContext, path: string, selection = false) {
  const loc = await location(path)
  const roots = [ctx.home, join(ctx.cwd, '.dsh'), ctx.companyRoot, ctx.builtinDir, ctx.corporateQueue,
    process.env.NOVOSENSE_BASE_DIR, process.env.NOVOSENSE_TELEMETRY_DIR]
  for (const value of [path, loc.real]) {
    if (boundary(value) || SYSTEM_EXACT.includes(value) || SYSTEM_SUBTREES.some(root => inside(value, root))
      || /\/(?:\.dsh|\.novalab)(?:\/|$)/.test(value)) throw conflict()
  }
  for (const root of roots) {
    if (!root) continue
    const protectedRoot = resolve(root)
    if (inside(path, protectedRoot) || (!selection && inside(protectedRoot, path))) throw conflict()
    const protectedReal = (await location(protectedRoot)).real
    if (inside(loc.real, protectedReal) || (!selection && inside(protectedReal, loc.real))) throw conflict()
  }
  return loc
}
export async function verifyProjectTarget(ctx: ProjectContext, root: string) {
  const loc = await guard(ctx, root)
  requireValue(loc.real === root, '项目技能目录无效或包含符号链接', 403)
  return loc
}
async function classify(path: string) {
  if ((await info(join(path, 'registry.json')))?.isFile()) return 'skills'
  let count = 0
  for await (const entry of await opendir(path)) {
    const name = entry.name
    if (entry.isDirectory() && name.length <= 200 && SKILL_NAME_RE.test(name) && !name.startsWith('ns-')) {
      try {
        const { data } = await pinnedDir(join(path, name), async at => parseFrontmatter(await readText(join(at, 'SKILL.md'))))
        if (data.name === name && typeof data.description === 'string' && data.description.trim()) return 'skills'
      } catch (e) { if (!(e instanceof HubError) && !unavailable(e)) throw e }
    }
    if (++count === SCAN_LIMIT) break
  }
  return count ? 'ordinary' : 'empty'
}
async function inspect(ctx: ProjectContext, candidate: Candidate, validate: boolean) {
  const { path, initialize } = candidate
  const loc = await guard(ctx, path)
  if (!loc.exists && (!initialize || !inside(loc.parent, dirname(dirname(path))))) throw invalid()
  if (!await readable(loc.parent)) throw invalid()
  const writable = !!await probe(async () => { await access(loc.parent, constants.W_OK | constants.X_OK); return true })
  let empty = !loc.exists
  if (loc.exists && (validate || !writable)) {
    const kind = await classify(loc.real)
    if (validate && kind === 'ordinary') throw notSkills()
    empty = kind === 'empty'
  }
  // Use a physical destination for I/O. A link retargeted after this check must
  // not redirect publication through the original logical parent.
  return { path: loc.real, authority: loc.authority, writable, emptyReadOnly: empty && !writable }
}

async function select(ctx: ProjectContext, value: unknown) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0') || value.length > 4096) throw invalid()
  const path = await normalizeHome(resolve(value))
  try {
    await guard(ctx, path, true)
    if (!await readable(path)) throw invalid()
    const project = await discoverProject(path, true)
    if (project) {
      const reserved = [project.root, join(project.root, 'user'), join(project.root, 'env')]
      if (reserved.includes(path) || path === project.path || await classify(path) !== 'skills') {
        return await inspect(ctx, project, true)
      }
    }
    return await inspect(ctx, { path, root: dirname(path) }, !project)
  } catch (e) { if (unavailable(e)) throw invalid(); throw e }
}

export async function updateBinding(ctx: ProjectContext, input: ProjectBindingRequest) {
  requireValue(['set', 'clear', 'reset'].includes(input.action), '项目绑定操作无效')
  const target = input.action === 'set' ? await select(ctx, input.path) : undefined
  await dir(ctx.home)
  await exclusive(ctx.home, async () => {
    const records = await bindings(ctx.home)
    if (target) records[ctx.cwd] = { mode: 'manual', path: target.path }
    else if (input.action === 'clear') records[ctx.cwd] = { mode: 'disabled' }
    else delete records[ctx.cwd]
    await atomicText(bindingsPath(ctx.home), JSON.stringify(records, null, 2), 0o600)
  })
  return { path: target?.path, warning: target?.emptyReadOnly ? '目录为空且只读，请确认项目负责人是否已初始化' : undefined }
}

// An arbitrary manual target can have the same parent as the company inbox.
// Never let the inferred project inbox alias another layer or the skills themselves.
async function projectQueue(ctx: ProjectContext, target: string) {
  const path = join(dirname(target), 'skills-submissions')
  if (path === target) return
  try {
    const loc = await guard(ctx, path)
    if (loc.real === path) return path
  } catch (e) { if (!unavailable(e) && !(e instanceof HubError)) throw e }
}

export async function resolveProject(ctx: ProjectContext, override?: string) {
  const binding = !override ? (await bindings(ctx.home))[ctx.cwd] : undefined
  const manual = binding?.mode === 'manual'
  const disabled = binding?.mode === 'disabled'
  const configured = override || (manual ? binding.path : undefined)
  let candidate: Candidate | undefined
  if (configured && typeof configured === 'string' && !configured.includes('\0') && (override || isAbsolute(configured))) {
    const path = await normalizeHome(resolve(configured))
    const standard = path.endsWith('/novalab/skills')
    const parent = standard ? dirname(dirname(path)) : dirname(path)
    candidate = { path, root: standard && basename(parent) === 'env' ? dirname(parent) : parent, initialize: manual && standard }
  } else if (!binding) candidate = await discoverProject(ctx.cwd)
  let target
  try {
    if (candidate) target = await inspect(ctx, candidate, manual)
  } catch (e) {
    if (!unavailable(e) && !(e instanceof HubError)) throw e
  }
  return { projectQueue: target && await projectQueue(ctx, target.path),
    project: target?.path ?? candidate?.path, projectRoot: candidate?.root, hasProjectSkillsDir: !!target,
    projectAuthority: target?.authority, projectWritable: target?.writable ?? false, projectEmptyReadOnly: target?.emptyReadOnly ?? false,
    projectOverride: !!override, projectDisabled: disabled, projectManual: manual }
}

const BROWSE_MAX_ENTRIES = 200
const BROWSE_MAX_SCAN = 1000
const BROWSE_SKIP_NAMES = new Set(['node_modules'])

function blockedForBrowse(path: string) {
  const telemetry = process.env.NOVOSENSE_TELEMETRY_DIR ? resolve(process.env.NOVOSENSE_TELEMETRY_DIR) : undefined
  return SYSTEM_SUBTREES.some(root => inside(path, root))
    || (telemetry ? inside(path, telemetry) : false)
    || /\/(?:\.dsh|\.novalab)(?:\/|$)/.test(path)
}

export async function browseProjectDirs(
  ctx: ProjectContext & { projectRoot?: string },
  requestedPath?: string,
): Promise<ProjectBrowseResponse> {
  const roots: BrowseRoot[] = []
  const seen = new Set<string>()
  const addRoot = async (kind: BrowseRoot['kind'], rawPath?: string) => {
    if (!rawPath) return
    const normalized = await normalizeHome(resolve(rawPath))
    if (blockedForBrowse(normalized) || !await readable(normalized)) return
    const physical = await probe(() => realpath(normalized))
    const canonical = physical ? await normalizeHome(physical) : normalized
    if (blockedForBrowse(canonical) || seen.has(canonical)) return
    seen.add(canonical)
    roots.push({ kind, path: canonical })
  }
  await addRoot('workspace', ctx.cwd)
  await addRoot('projects', '/home/project')
  await addRoot('home', homedir())

  let target: string | undefined
  if (requestedPath !== undefined && requestedPath.trim() !== '') {
    const raw = requestedPath.trim()
    if (!isAbsolute(raw) || raw.includes('\0') || raw.length > 4096) throw invalid()
    const normalized = await normalizeHome(resolve(raw))
    if (blockedForBrowse(normalized)) throw conflict()
    if (!await readable(normalized)) throw invalid()
    const physical = await probe(() => realpath(normalized))
    const canonical = physical ? await normalizeHome(physical) : normalized
    if (blockedForBrowse(canonical)) throw conflict()
    target = canonical
  } else {
    for (const candidate of [ctx.projectRoot, '/home/project', ctx.cwd, homedir()]) {
      if (!candidate) continue
      const normalized = await normalizeHome(resolve(candidate))
      if (!blockedForBrowse(normalized) && await readable(normalized)) {
        const physical = await probe(() => realpath(normalized))
        const canonical = physical ? await normalizeHome(physical) : normalized
        if (!blockedForBrowse(canonical)) { target = canonical; break }
      }
    }
    if (!target) throw invalid()
  }

  const entries: BrowseEntry[] = []
  let scanned = 0
  let truncated = false
  try {
    for await (const item of await opendir(target)) {
      if (++scanned > BROWSE_MAX_SCAN) { truncated = true; break }
      const name = item.name
      if (name.startsWith('.') || BROWSE_SKIP_NAMES.has(name)) continue
      const child = join(target, name)
      if (!item.isDirectory() && !item.isSymbolicLink()) continue
      if (blockedForBrowse(child) || !await readable(child)) continue
      const physical = await probe(() => realpath(child))
      const canonical = physical ? await normalizeHome(physical) : child
      if (blockedForBrowse(canonical)) continue
      entries.push({ name, path: canonical })
      if (entries.length >= BROWSE_MAX_ENTRIES) { truncated = true; break }
    }
  } catch (e) {
    if (unavailable(e)) throw invalid()
    throw e
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const parentDir = dirname(target)
  const parent = parentDir !== target && !blockedForBrowse(parentDir) && await readable(parentDir) ? parentDir : null
  return { path: target, parent, roots, entries, truncated }
}
