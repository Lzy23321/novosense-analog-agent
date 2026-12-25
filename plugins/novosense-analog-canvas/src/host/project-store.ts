import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { host as messages } from '../../locale/zh.json' with { type: 'json' }
import type { BrowseResult, Root } from '../shared/types.ts'
import type { CanvasRuntime, Library, Project } from './artifact-locator.ts'
import { CanvasError, codeOf, isRecord, requireThat } from './errors.ts'

export const projectLimit = 16 * 1024 * 1024
const suffix = '.icproj.json'
const importExtensions = new Set(['.spi', '.cir', '.sp', '.scs', '.inc', '.lib', '.rnl', '.icproj.json', '.json'])
function normalizeExtensions(input?: readonly string[]) {
  if (!input?.length) return undefined
  const filtered = [...new Set(input.map(ext => ext.trim().toLowerCase()).filter(ext => importExtensions.has(ext)))]
  return filtered.length ? filtered : undefined
}
const internalNames = new Set(['.history', '.recycle', '.creations', '.creation.json', '.project-meta.json', '.pending-create'])
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export const inside = (root: string, path: string) => {
  const child = relative(root, path)
  return child !== '..' && !child.startsWith('../') && !isAbsolute(child)
}
const conflict = () => new CanvasError('FILE_CONFLICT', messages.alreadyOpen)
const forbidden = () => new CanvasError('PATH_FORBIDDEN', '请选择允许访问的项目目录', 403)
const missing = (error: unknown) => {
  if (codeOf(error) !== 'ENOENT') throw error
  return undefined
}

async function noLink(path: string) {
  if ((await lstat(path).catch(missing))?.isSymbolicLink()) throw forbidden()
}

interface Grant { id: string; path: string; revision: number; bytes: Buffer }
const binding = ({ id, path, revision, bytes }: Grant) => ({ id, path, revision, name: basename(path), byteDigest: hash(bytes) })
function summary(path: string, project: Project) {
  const fileName = basename(path)
  const document = project.documents.find(item => item.id === project.topDocumentId)
  return { fileName, filePath: path, projectId: project.id, projectTitle: project.name.trim() || fileName.slice(0, -suffix.length),
    partCount: document?.instances.length ?? null }
}

function checkRoots(path: string, roots?: readonly Root[]) {
  if (roots && !roots.some(root => inside(root.path, path))) throw forbidden()
}

interface InstanceFiles {
  id: string
  root: string
  grants: Map<string, Grant>
  approved: Map<string, string>
  summaries: Map<string, ReturnType<typeof summary>>
  launch?: string
}
interface StoreOptions { stateDirectory?: string; baseDirectory?: string; homeRoot?: string; nasHomeRoot?: string }

class WorkspaceLibrary {
  private tail = Promise.resolve()
  readonly library: Library
  readonly defaultRoot: string
  constructor(readonly stateDirectory: string, root: string, private runtime: CanvasRuntime) {
    this.defaultRoot = join(root, '.analog-canvas')
    this.library = runtime.createProjectLibrary({ stateDirectory, defaultRoot: this.defaultRoot })
  }

  run<Result>(operation: () => Promise<Result>) {
    const result = this.tail.then(async () => {
      await mkdir(this.stateDirectory, { recursive: true, mode: 0o700 })
      if (await realpath(this.stateDirectory) !== this.stateDirectory) throw forbidden()
      await noLink(this.defaultRoot)
      return operation()
    })
    this.tail = result.then(() => {}, () => {})
    return result
  }

  async checkLibrary(knownPath?: string) {
    const settings = join(this.stateDirectory, 'project-library.json')
    await noLink(join(this.defaultRoot, '.creations'))
    const bytes = await this.runtime.readLimited(settings, 1024 * 1024).catch(missing)
    if (bytes) {
      const value: unknown = JSON.parse(bytes.toString())
      if (!isRecord(value) || !Array.isArray(value.roots) || value.roots.length !== 1 || value.roots[0]?.path !== this.defaultRoot) throw forbidden()
    }
    if (knownPath) {
      if (inside(this.defaultRoot, knownPath)) await noLink(join(dirname(knownPath), '.history'))
      return
    }
    for (const directory of [this.defaultRoot, join(this.defaultRoot, '.recycle')]) {
      await noLink(directory)
      const entries = await readdir(directory, { withFileTypes: true }).catch(missing)
      for (const entry of entries ?? []) {
        if (entry.isSymbolicLink()) throw forbidden()
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const project = join(directory, entry.name)
        for (const name of ['.history', 'project.icproj.json', '.creation.json', '.project-meta.json', '.pending-create']) await noLink(join(project, name))
      }
    }
  }
}

export class ProjectStore {
  private libraries = new Map<string, WorkspaceLibrary>()
  private grantsByInstance = new Map<string, InstanceFiles>()
  private writers = new Map<string, InstanceFiles>()
  private readonly home = homedir()
  private readonly state: string
  private readonly base?: string
  private readonly homeRoot: string
  private readonly nasHomeRoot: string
  private directories?: { home: string; state: string }
  constructor(private runtime: CanvasRuntime, options: StoreOptions = {}) {
    this.state = options.stateDirectory ?? join(process.env.DSH_HOME || join(this.home, '.local/state'), 'novosense-analog-canvas')
    this.base = options.baseDirectory ?? process.env.NOVOSENSE_BASE_DIR
    this.homeRoot = options.homeRoot ?? '/home'
    this.nasHomeRoot = options.nasHomeRoot ?? '/nashome'
  }

  private async resolvedDirectories() {
    if (!this.directories) {
      await mkdir(this.state, { recursive: true, mode: 0o700 })
      const state = await realpath(this.state)
      const home = await realpath(this.home).catch(missing) ?? resolve(this.home)
      this.directories = { home, state }
    }
    return this.directories
  }

  private async canonical(input: string) {
    if (!isAbsolute(input) || input.includes('\0')) throw forbidden()
    const { home, state } = await this.resolvedDirectories()
    const base = this.base && (await realpath(this.base).catch(missing) ?? resolve(this.base))
    const check = (path: string) => {
      if (path === '/' || ['/etc', '/dev', '/proc', '/sys', '/root', '/boot', '/run', this.state, state].some(root => inside(root, path)) ||
          (base && inside(base, path))) throw forbidden()
      for (const parent of [this.homeRoot, this.nasHomeRoot]) {
        if (!inside(parent, path)) continue
        const child = relative(parent, path)
        if (!child || child.startsWith('.')) throw forbidden()
        if (parent === this.homeRoot && inside(join(parent, 'project'), path)) continue
        if (![this.home, home].some(dir => dir !== parent && inside(parent, dir) && inside(dir, path))) throw forbidden()
      }
    }
    check(resolve(input))
    const path = await realpath(input)
    check(path)
    return path
  }

  async workspace(input: string) {
    const root = await this.canonical(input)
    requireThat((await stat(root)).isDirectory(), 'NOT_DIRECTORY', '请选择工作区目录')
    return root
  }

  async standaloneWorkspace() {
    const { home } = await this.resolvedDirectories()
    const path = join(home, 'AnalogCanvas')
    await noLink(path)
    await mkdir(path, { recursive: true, mode: 0o700 })
    if (await this.workspace(path) !== path) throw forbidden()
    return path
  }

  private async library(root: string) {
    const { state } = await this.resolvedDirectories()
    let current = this.libraries.get(root)
    if (!current) {
      current = new WorkspaceLibrary(join(state, hash(root)), root, this.runtime)
      this.libraries.set(root, current)
    }
    return current
  }

  private async customRoots(library: WorkspaceLibrary) {
    const file = join(library.stateDirectory, 'roots.json')
    await noLink(file)
    const bytes = await this.runtime.readLimited(file, 1024 * 1024).catch(missing)
    const paths: unknown = bytes ? JSON.parse(bytes.toString()) : []
    requireThat(Array.isArray(paths) && paths.every(path => typeof path === 'string'), 'ROOTS_INVALID', '自定义目录记录损坏')
    return { file, paths: paths.filter((path): path is string => typeof path === 'string') }
  }

  async roots(root: string, registered: readonly string[], standalone = false) {
    const roots = new Map<string, Root>()
    const add = async (input: string, kind: Root['kind']) => {
      try {
        const path = await this.workspace(input)
        if (!roots.has(path)) roots.set(path, { path, kind })
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'PATH_FORBIDDEN', 'NOT_DIRECTORY'].includes(codeOf(error))) throw error
        if (kind === 'home' && codeOf(error) === 'ENOENT') roots.set(input, { path: input, kind })
      }
    }
    await add(root, 'current')
    for (const path of registered) await add(path, 'registered')
    const path = join(root, '.analog-canvas')
    await noLink(path)
    const defaultLibrary = { path, exists: (await stat(path).catch(missing))?.isDirectory() ?? false }
    if (!standalone) {
      const library = await this.library(root)
      const { paths } = await library.run(() => this.customRoots(library))
      await add(join(this.home, 'AnalogCanvas'), 'home')
      for (const custom of paths) await add(custom, 'custom')
    }
    return { roots: [...roots.values()], defaultLibrary }
  }

  async favorite(root: string, input: string, enabled: boolean, registered: readonly string[], remember = false) {
    requireThat(isAbsolute(input) && !input.includes('\0'))
    const path = enabled ? await this.workspace(input) : input
    if (enabled) {
      await access(path, constants.R_OK | constants.X_OK)
      if (!remember) {
        const { roots } = await this.roots(root, registered)
        if (roots.some(item => item.path === path && item.kind !== 'custom')) return { roots }
      }
    }
    const library = await this.library(root)
    await library.run(async () => {
      const { file, paths } = await this.customRoots(library)
      const remaining = paths.filter(item => item !== path)
      if (enabled) remaining.unshift(path)
      if (enabled || remaining.length !== paths.length) await this.runtime.writeDurable(file, JSON.stringify(remaining.slice(0, 100)))
    })
    const { roots } = await this.roots(root, registered)
    return { roots }
  }

  private async browseProject(directory: string) {
    const projectPath = join(directory, 'project.icproj.json')
    try {
      const info = await lstat(projectPath)
      if (!info.isFile() || info.size > projectLimit || await this.canonical(projectPath) !== projectPath) return
      const project = this.runtime.parseProject((await this.runtime.readLimited(projectPath, projectLimit)).toString('utf8'))
      return { projectPath, projectName: project.name }
    } catch {
      return undefined
    }
  }

  async browse(root: string, input: string, remember = false, allowed?: readonly Root[], registered: readonly string[] = [], extensions?: readonly string[]): Promise<BrowseResult> {
    if (allowed && remember) throw forbidden()
    const path = input === join(this.home, 'AnalogCanvas') ? await this.standaloneWorkspace() : await this.workspace(input)
    checkRoots(path, allowed)
    const exts = normalizeExtensions(extensions)
    const matchesFile = (name: string) => {
      const lower = name.toLowerCase()
      return exts ? exts.some(ext => lower.endsWith(ext)) : lower.endsWith(suffix)
    }
    const entries: BrowseResult['entries'] = []
    for (const item of await readdir(path, { withFileTypes: true })) {
      if (internalNames.has(item.name)) continue
      if (!item.isDirectory() && !(item.isFile() && matchesFile(item.name))) continue
      try {
        const child = await this.canonical(join(path, item.name))
        checkRoots(child, allowed)
        await access(child, constants.R_OK)
        if (item.isFile() && (await stat(child)).size > projectLimit) continue
        const project = !exts && item.isDirectory() && basename(path) === '.analog-canvas' ? await this.browseProject(child) : undefined
        entries.push({ name: item.name, path: child, directory: item.isDirectory(), ...project })
        if (entries.length > 500) break
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'PATH_FORBIDDEN'].includes(codeOf(error))) throw error
      }
    }
    const roots = allowed ?? (remember ? await this.favorite(root, path, true, registered, true) : await this.roots(root, registered)).roots
    const kind = roots.find(item => item.path === path)?.kind
    const isDefaultLibrary = path === join(root, '.analog-canvas')
    return { path, entries: entries.slice(0, 500), truncated: entries.length > 500,
      favorited: !allowed && kind === 'custom', canFavorite: !allowed && !isDefaultLibrary && (!kind || kind === 'custom') }
  }

  attach(instanceId: string, root: string) {
    this.grantsByInstance.set(instanceId, { id: instanceId, root, grants: new Map(), approved: new Map(), summaries: new Map() })
  }

  writerOf(path: string) {
    return this.writers.get(path)?.id
  }

  hasAnyWriter(instanceId: string) {
    for (const writer of this.writers.values()) if (writer.id === instanceId) return true
    return false
  }

  metadata(id: string, projectId?: string) {
    const files = this.grantsByInstance.get(id)
    if (!files) return
    return [...files.summaries.values()].findLast(item => !projectId || item.projectId === projectId)
  }

  detach(instanceId: string) {
    const instance = this.grantsByInstance.get(instanceId)
    if (!instance) return
    this.grantsByInstance.delete(instanceId)
    for (const [path, writer] of this.writers) if (writer === instance) this.writers.delete(path)
  }

  private async projectPath(input: string, allowed?: readonly Root[]) {
    requireThat(input.endsWith(suffix), 'INVALID_FILE', '仅支持 .icproj.json 项目文件')
    const path = await this.canonical(input)
    checkRoots(path, allowed)
    const info = await stat(path)
    requireThat(path.endsWith(suffix) && info.isFile(), 'INVALID_FILE', '仅支持 .icproj.json 项目文件')
    requireThat(info.size <= projectLimit, 'TOO_LARGE', '项目文件超过 16 MiB', 413)
    await access(path, constants.R_OK)
    try {
      await access(dirname(path), constants.W_OK | constants.X_OK)
      await access(path, constants.W_OK)
    } catch (error) {
      if (!['EACCES', 'EROFS', 'EPERM'].includes(codeOf(error))) throw error
      throw new CanvasError('READ_ONLY', messages.readOnly, 403)
    }
    return path
  }

  async exportFile(directoryInput: string, fileNameInput: string, bytesBase64: string, overwrite = false, allowed?: readonly Root[]) {
    const fileName = fileNameInput.trim()
    requireThat(
      fileName.length > 0 && fileName.length <= 180 && fileName !== '.' && fileName !== '..' && !/[/\\\0]/.test(fileName),
      'INVALID_FILE',
      '请输入有效的文件名',
      400,
    )
    const cleanB64 = bytesBase64.replace(/\s+/g, '')
    requireThat(/^[A-Za-z0-9+/]*={0,2}$/.test(cleanB64) && cleanB64.length % 4 === 0, 'INVALID_REQUEST', '导出数据格式无效', 400)
    const bytes = Buffer.from(cleanB64, 'base64')
    requireThat(bytes.length <= projectLimit, 'TOO_LARGE', '导出文件超过 16 MiB', 413)
    const dir = await this.canonical(directoryInput)
    checkRoots(dir, allowed)
    const dirInfo = await stat(dir).catch(missing)
    requireThat(dirInfo?.isDirectory(), 'PATH_FORBIDDEN', '请选择有效的目标目录', 400)
    try {
      await access(dir, constants.W_OK | constants.X_OK)
    } catch (error) {
      if (!['EACCES', 'EROFS', 'EPERM'].includes(codeOf(error))) throw error
      throw new CanvasError('READ_ONLY', messages.readOnly, 403)
    }
    const destination = join(dir, fileName)
    await noLink(destination)
    const existing = await lstat(destination).catch(missing)
    if (existing) {
      requireThat(!existing.isDirectory(), 'INVALID_FILE', '目标路径是文件夹，请更换文件名', 400)
      if (!overwrite) throw new CanvasError('FILE_EXISTS', '目标文件已存在，请确认是否覆盖或修改文件名', 409)
    }
    const temporary = join(dir, `.analog-export-${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
      await noLink(destination)
      await rename(temporary, destination)
    } finally {
      await rm(temporary, { force: true }).catch(error => console.warn('novosense-analog-canvas export tmp cleanup:', error))
    }
    return { path: destination, bytes: bytes.length }
  }

  async readImportFiles(inputs: readonly string[], allowed?: readonly Root[]) {
    requireThat(inputs.length > 0 && inputs.length <= 20, 'INVALID_REQUEST', '请选择 1 到 20 个要导入的文件', 400)
    const files: Array<{ name: string; path: string; bytesBase64: string }> = []
    let totalBytes = 0
    for (const input of inputs) {
      const lower = input.toLowerCase()
      requireThat([...importExtensions].some(ext => lower.endsWith(ext)), 'INVALID_FILE', '不支持导入此类型的文件', 400)
      const resolved = await this.canonical(input)
      checkRoots(resolved, allowed)
      const info = await stat(resolved)
      requireThat(info.isFile(), 'INVALID_FILE', '请选择有效的导入文件', 400)
      requireThat(info.size <= projectLimit, 'TOO_LARGE', '导入文件超过 16 MiB', 413)
      totalBytes += info.size
      requireThat(totalBytes <= projectLimit, 'TOO_LARGE', '本次导入文件总大小超过 16 MiB', 413)
      await access(resolved, constants.R_OK)
      const bytes = await this.runtime.readLimited(resolved, projectLimit)
      files.push({ name: basename(resolved), path: resolved, bytesBase64: bytes.toString('base64') })
    }
    return { files }
  }

  async queueExternal(id: string, input: string, allowed?: readonly Root[]) {
    const instance = this.grantsByInstance.get(id)
    requireThat(instance)
    const path = await this.projectPath(input, allowed)
    const bytes = await this.runtime.readLimited(path)
    let project: Project
    try { project = this.runtime.parseProject(bytes.toString()) } catch (error) {
      throw new CanvasError('INVALID_PROJECT', `项目格式无效，请选择有效的项目文件（${codeOf(error)}）`, 400)
    }
    requireThat(this.grantsByInstance.get(id) === instance)
    const holder = this.writers.get(path)
    if (holder) throw new CanvasError('FILE_CONFLICT', messages.alreadyOpen, 409, { ownerInstanceId: holder.id, filePath: path })
    this.writers.set(path, instance)
    instance.launch = randomUUID()
    instance.approved.set(instance.launch, path)
    instance.summaries.set(path, summary(path, project))
  }

  async request(id: string, route: string, body: Record<string, unknown>, recentId?: string, live = () => true) {
    const instance = this.grantsByInstance.get(id)
    requireThat(instance)
    const check = () => requireThat(live() && this.grantsByInstance.get(id) === instance, 'INSTANCE_STALE', '请刷新编辑器', 403)
    const target = typeof body.id === 'string' ? body.id : recentId
    const bound = isRecord(body.binding) && typeof body.binding.id === 'string' ? instance.grants.get(body.binding.id) : undefined
    const known = route === 'save' && !body.saveAs ? bound?.path : target && instance.approved.get(target)
    const source = known && basename(known) === 'project.icproj.json' && basename(dirname(dirname(known))) === '.analog-canvas'
      ? dirname(dirname(dirname(known))) : instance.root
    const useSource = route === 'save' || route === 'history' || body.action === 'restore-version'
    const library = await this.library(useSource ? source : instance.root)
    const runtime = this.runtime
    return library.run(async () => {
      check()
      const recentProjects = [...instance.approved].map(([id, path]) => ({ id, name: basename(path), path }))
      if (route === 'next-launch') {
        const launch = instance.launch
        instance.launch = undefined
        return launch ? { status: 'queued', id: launch } : { status: 'empty' }
      }
      if (route === 'recent') return { status: 'listed', files: recentProjects }
      if (route === 'forget' || route === 'release') {
        requireThat(target)
        const file = instance.grants.get(target)
        if (route === 'forget') instance.approved.delete(target)
        else if (file) {
          instance.grants.delete(target)
          instance.summaries.delete(file.path)
          this.writers.delete(file.path)
        }
        return { status: 'done' }
      }
      await library.checkLibrary(useSource ? known : undefined)
      const disk = library.library
      if (route === 'library') {
        const { root, projects } = await disk.list()
        return { status: 'listed', root, projects, recentProjects }
      }
      const reserve = (path: string) => {
        check()
        const existing = this.writers.get(path)
        if (existing && existing !== instance) throw conflict()
        this.writers.set(path, instance)
      }
      const create = async (project: Project, bytes: Buffer, bind: boolean) => {
        const key = body.creationKey
        requireThat(key === undefined || (typeof key === 'string' && key.length > 0 && key.length <= 200))
        const path = await disk.allocate({ key, bytes, name: project.name }).catch(error => {
          if (key === undefined && error instanceof Error && error.message === 'Invalid creation identity') return disk.allocate()
          throw error
        })
        reserve(path)
        try {
          const previous = await runtime.readLimited(path).catch(missing)
          if (!previous) await runtime.commitProjectFile(path, null, bytes, disk)
          else if (!previous.equals(bytes)) throw conflict()
          if (!bind) return { status: 'done' }
          check()
          const file = [...instance.grants.values()].find(item => item.path === path) ?? { id: randomUUID(), path, bytes, revision: 1 }
          instance.grants.set(file.id, file)
          instance.approved.set(file.id, path)
          instance.summaries.set(path, summary(path, project))
          return { status: 'saved', file: binding(file) }
        } finally {
          if (![...instance.grants.values()].some(file => file.path === path) && this.writers.get(path) === instance) this.writers.delete(path)
        }
      }
      if (route === 'save') {
        requireThat(typeof body.text === 'string' && Buffer.byteLength(body.text) <= projectLimit)
        const project = runtime.parseProject(body.text)
        const bytes = Buffer.from(runtime.serializeProject(project))
        requireThat(bytes.length <= projectLimit)
        if (!body.binding || body.saveAs === true) return create(project, bytes, true)
        requireThat(isRecord(body.binding) && typeof body.binding.id === 'string')
        const file = bound
        if (!file || file.revision !== body.binding.revision || file.path !== body.binding.path ||
            this.writers.get(file.path) !== instance || await this.projectPath(file.path) !== file.path ||
            project.id !== runtime.parseProject(file.bytes.toString()).id) throw conflict()
        check()
        const warning = await runtime.commitProjectFile(file.path, file.bytes, bytes, disk)
        file.bytes = bytes
        file.revision++
        instance.summaries.set(file.path, summary(file.path, project))
        return { status: 'saved', file: binding(file), warning }
      }
      if (route === 'open' && !target) return { status: 'failed', message: '请从工作台的项目目录选择文件' }
      let path: string
      if (route === 'resume') {
        requireThat(typeof body.path === 'string' && [...instance.approved.values()].includes(body.path))
        path = body.path
      } else {
        requireThat(target)
        path = instance.approved.get(target) ?? await disk.resolve(target)
      }
      if (await this.projectPath(path) !== path) throw forbidden()
      const bytes = await runtime.readLimited(path)
      const text = bytes.toString('utf8')
      const project = runtime.parseProject(text)
      if (route === 'open' || route === 'resume') {
        if (route === 'resume' && body.byteDigest !== hash(bytes)) throw conflict()
        const existing = [...instance.grants.values()].find(file => file.path === path)
        if (existing && !existing.bytes.equals(bytes)) throw conflict()
        reserve(path)
        const file = existing ?? { id: randomUUID(), path, bytes, revision: 1 }
        instance.grants.set(file.id, file)
        if (target && instance.approved.get(target) === path) instance.approved.delete(target)
        instance.approved.set(file.id, path)
        instance.summaries.delete(path)
        instance.summaries.set(path, summary(path, project))
        return { status: 'opened', file: binding(file), text }
      }
      if (route === 'saved-copy') return { status: 'read', name: project.name, text }
      if (route === 'library-action' && body.action === 'favorite' && typeof body.favorite === 'boolean' && target) {
        await disk.favorite(target, body.favorite)
        return { status: 'done' }
      }
      const copy = (source: typeof project) => {
        const copyId = typeof body.creationKey === 'string' ? `copy-${hash(body.creationKey).slice(0, 32)}` : randomUUID()
        const independent = runtime.createIndependentProject(source, copyId, source.name)
        return create(independent, Buffer.from(runtime.serializeProject(independent)), false)
      }
      if (route === 'copy-to-library' || (route === 'library-action' && body.action === 'duplicate')) return copy(project)
      requireThat(route === 'history' || (route === 'library-action' && ['restore-version', 'branch-version'].includes(String(body.action))), 'UNSUPPORTED', '请从工作台管理项目目录')
      const history = runtime.projectHistory(await disk.historyDirectory(path), path)
      const versions = await history.list()
      if (route === 'history') return { status: 'listed', currentText: text, versions }
      const version = versions.find(item => item.id === body.version)
      requireThat(version)
      const previous = runtime.parseProject(version.text)
      if (body.action === 'branch-version') return copy(previous)
      if (this.writers.has(path) || body.expectedText !== text || previous.id !== project.id) throw conflict()
      reserve(path)
      try {
        await runtime.commitProjectFile(path, bytes, Buffer.from(version.text), disk)
        return { status: 'done' }
      } finally {
        if (this.writers.get(path) === instance) this.writers.delete(path)
      }
    })
  }
}
