import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, opendir, readFile, realpath, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { CellsPageResult, IndexStatus, LibraryEntry, SearchHit, SearchResult, ViewEntry, ViewsResult } from '../shared/types.ts'
import { containsPath, fsErrorCode, isMissing, withDeadline } from './fs-boundary.ts'

const metadata = new Set(['cdsinfo.tag', 'data.dm', 'prop.xx', 'master.tag', '.oalib'])
const knownViews = new Set(['schematic', 'symbol', 'layout', 'spectre', 'functional', 'veriloga', 'maestro', 'extracted'])
const maxEntries = 150_000
export const defaultCatalogCacheTtl = 45_000
const ioTimeout = 3_000

export function isClvName(name: string): boolean {
  return name.length > 0 && name.length <= 255 && !name.startsWith('.') && !name.endsWith('.cdslck')
    && !metadata.has(name) && !/[/\\[\]\x00-\x1f\x7f]/.test(name) && name.trim() === name
}

async function* childDirs(path: string, root: string, signal: AbortSignal) {
  const directory = await opendir(path)
  for await (const child of directory) {
    signal.throwIfAborted()
    if (!isClvName(child.name)) continue
    const childPath = join(path, child.name)
    if (child.isDirectory()) yield { name: child.name, path: childPath }
    else if (child.isSymbolicLink()) {
      try {
        const actual = await realpath(childPath)
        if (containsPath(root, actual) && (await stat(actual)).isDirectory()) yield { name: child.name, path: actual }
      } catch (error) {
        if (!isMissing(error) && fsErrorCode(error) !== 'ELOOP') throw error
      }
    }
  }
}

async function viewType(path: string, signal: AbortSignal): Promise<string | undefined> {
  const dir = await opendir(path)
  let hasPayload = false
  for await (const entry of dir) {
    signal.throwIfAborted()
    if (!entry.isFile()) continue
    if (entry.name === 'sch.oa') return 'schematic'
    if (entry.name === 'spectre.ocn') return 'spectre'
    if (entry.name.endsWith('.oa')) return entry.name.slice(0, -3)
    if (entry.name === 'master.tag' || isClvName(entry.name)) hasPayload = true
  }
  if (hasPayload || knownViews.has(basename(path))) return basename(path)
  return undefined
}

async function* readViews(root: string, cellPath: string, signal: AbortSignal) {
  for await (const view of childDirs(cellPath, root, signal)) {
    // A symlink back to a library or a cell is not an OA view directory.
    if (view.path === root || view.path === cellPath) continue
    try {
      const type = await viewType(view.path, signal)
      if (type !== undefined) yield { ...view, type }
    } catch (error) {
      if (!isMissing(error) && !['EACCES', 'EPERM'].includes(fsErrorCode(error) ?? '')) throw error
    }
  }
}

export interface PageOptions { query?: string; offset?: number; limit?: number; signal?: AbortSignal }

export function pageLimit(limit = 25): number {
  return Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 25
}

export function pageOffset(offset = 0): number {
  return Number.isSafeInteger(offset) ? Math.max(0, offset) : 0
}

export async function listCells(libPath: string, options: PageOptions = {}, library = basename(libPath)): Promise<CellsPageResult> {
  return withDeadline(ioTimeout, options.signal, async signal => {
    const root = await realpath(libPath)
    const query = options.query?.trim().toLowerCase() ?? ''
    const offset = pageOffset(options.offset)
    const limit = pageLimit(options.limit)
    const candidates: { name: string; path: string }[] = []
    for await (const cell of childDirs(root, root, signal)) {
      if (cell.path !== root && cell.name.toLowerCase().includes(query)) candidates.push(cell)
    }
    candidates.sort((a, b) => a.name.localeCompare(b.name))
    const cells: CellsPageResult['cells'] = []
    let total = 0
    // The presence of one view identifies an off-page cell; collect complete
    // view lists only for cells that make the requested page.
    for (const cell of candidates) {
      const isOnPage = total >= offset && cells.length < limit
      const views: string[] = []
      try {
        for await (const view of readViews(root, cell.path, signal)) {
          views.push(view.name)
          if (!isOnPage) break
        }
      } catch (error) {
        if (!isMissing(error) && !['EACCES', 'EPERM'].includes(fsErrorCode(error) ?? '')) throw error
      }
      if (!views.length) continue
      total++
      if (isOnPage) {
        cells.push({ library, cell: cell.name, path: cell.path, views: views.sort(), viewCount: views.length })
      }
    }
    return { library, libraryPath: root, cells, total, hasMore: offset + cells.length < total }
  })
}

export async function listViews(libPath: string, cellName: string, library = basename(libPath), signal?: AbortSignal): Promise<ViewsResult> {
  if (!isClvName(cellName)) throw new Error('Invalid cell name')
  return withDeadline(ioTimeout, signal, async check => {
    const root = await realpath(libPath)
    const cellPath = await realpath(join(root, cellName))
    if (cellPath === root || !containsPath(root, cellPath)) throw new Error('Cell is outside the library')
    const views: ViewEntry[] = []
    for await (const view of readViews(root, cellPath, check)) {
      views.push({ library, cell: cellName, view: view.name, path: view.path, viewType: view.type })
    }
    views.sort((a, b) => a.view.localeCompare(b.view))
    return { library, cell: cellName, cellPath, views }
  })
}

export interface IndexInput {
  workspaceId: string
  cdsLibPath: string
  envOverrides: Record<string, string>
  libraries: readonly LibraryEntry[]
  sourcePaths: readonly string[]
}

type IndexedHit = Pick<SearchHit, 'kind' | 'library' | 'path' | 'cell' | 'view'>

interface IndexData {
  fingerprint: string
  updatedAt: number
  hits: IndexedHit[]
  totalCells: number
  totalViews: number
  truncated: boolean
}

interface IndexState {
  key: string
  data?: IndexData
  controller: AbortController
  pending?: Promise<void>
  checkAfter: number
}

export function indexKey(input: Pick<IndexInput, 'workspaceId' | 'cdsLibPath' | 'envOverrides'>): string {
  const env = Object.entries(input.envOverrides).sort(([a], [b]) => a.localeCompare(b))
  return createHash('sha256').update(JSON.stringify([input.workspaceId, input.cdsLibPath, env])).digest('hex')
}

/** Follow symlinks for metadata and include the link itself, so retargets invalidate even within one timestamp tick. */
export async function fingerprintPaths(paths: readonly string[], signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  for (const path of [...new Set(paths)].sort()) {
    signal.throwIfAborted()
    try {
      const link = await lstat(path, { bigint: true })
      const target = link.isSymbolicLink() ? await stat(path, { bigint: true }) : link
      hash.update(JSON.stringify([path, String(link.ctimeNs), String(target.dev), String(target.ino),
        String(target.mtimeNs), String(target.ctimeNs), String(target.size)]))
    } catch (error) {
      const code = fsErrorCode(error)
      if (!isMissing(error) && !['EACCES', 'EPERM', 'ELOOP'].includes(code ?? '')) throw error
      hash.update(JSON.stringify([path, code]))
    }
  }
  return hash.digest('hex')
}

function cacheDirectory(): string {
  const { username, uid } = userInfo()
  return join('/tmp', 'novosense-analog-agent-' + (isClvName(username) ? username : uid), 'clv-index')
}

async function ensurePrivateCache(dir: string): Promise<void> {
  if (resolve(dir) !== dir || !containsPath('/tmp', dir) || dirnameForCache(dir) === '/tmp') {
    throw new Error('Design library index cache must be under a private directory in /tmp')
  }
  const base = dirnameForCache(dir)
  // Linux NFS superblock magic. Cache writes stay on the local machine.
  if ((await statfs('/tmp')).type === 0x6969) throw new Error('Index cache cannot use NFS')
  for (const path of [base, dir]) {
    try {
      await mkdir(path, { mode: 0o700 })
    } catch (error) {
      if (fsErrorCode(error) !== 'EEXIST') throw error
    }
    const info = await lstat(path)
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o777) !== 0o700 ||
      await realpath(path) !== path || (await statfs(path)).type === 0x6969) {
      throw new Error('Design library index cache directory is not private local storage: ' + path)
    }
  }
}

function dirnameForCache(dir: string): string {
  return resolve(dir, '..')
}

async function readCache(path: string, fingerprint: string, signal: AbortSignal): Promise<IndexData | undefined> {
  try {
    const file = await lstat(path)
    if (!file.isFile() || file.size > 96 * 1024 * 1024) return undefined
    const data = JSON.parse(await readFile(path, { encoding: 'utf8', signal })) as Partial<IndexData> & { version?: number } | null
    if (data?.version === 1 && data.fingerprint === fingerprint && Array.isArray(data.hits) && data.hits.length <= maxEntries &&
      typeof data.updatedAt === 'number' && typeof data.totalCells === 'number' &&
      typeof data.totalViews === 'number' && typeof data.truncated === 'boolean' &&
      data.hits.every(hit => hit && (hit.kind === 'cell' || hit.kind === 'view') &&
        typeof hit.library === 'string' && typeof hit.path === 'string' && typeof hit.cell === 'string' &&
        (hit.kind === 'cell' || typeof hit.view === 'string'))) return data as IndexData
    return undefined
  } catch (error) {
    if (!(isMissing(error) || error instanceof SyntaxError)) throw error
    return undefined
  }
}

async function saveCache(path: string, data: IndexData, signal: AbortSignal) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, ...data }), { mode: 0o600, flag: 'wx', signal })
    signal.throwIfAborted()
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

export const emptyIndexStatus: IndexStatus = {
  ready: false, indexing: false, totalCells: 0, totalViews: 0, truncated: false,
}

interface IndexOptions {
  cacheDir?: string
  maxCells?: number
  timeoutMs?: number
  pollMs?: number
  onError?: (error: unknown) => void
}

export class ClvIndex {
  private readonly states = new Map<string, IndexState>()
  private readonly directory: string
  private queue = Promise.resolve()

  constructor(private readonly options: IndexOptions = {}) {
    this.directory = options.cacheDir ?? cacheDirectory()
  }

  invalidate(key: string): void {
    this.states.get(key)?.controller.abort()
    this.states.delete(key)
  }

  async dispose(): Promise<void> {
    for (const key of this.states.keys()) this.invalidate(key)
    await this.queue
  }

  /** Coalesce requests and serialize jobs to keep NFS load bounded across workspaces. */
  start(input: IndexInput, force = false): Promise<void> {
    const key = indexKey(input)
    if (force) this.invalidate(key)
    const current = this.states.get(key)
    if (current) {
      this.states.delete(key)
      this.states.set(key, current)
      if (current.pending || current.checkAfter > Date.now()) return current.pending ?? Promise.resolve()
    }
    const state = current ?? { key, controller: new AbortController(), checkAfter: 0 }
    this.states.set(key, state)
    if (this.states.size > 8) {
      const oldest = this.states.keys().next().value
      if (oldest !== undefined) this.invalidate(oldest)
    }
    const pending = this.queue.then(async () => {
      if (state.controller.signal.aborted) return
      await this.build(state, input, force)
    }).catch(error => {
      if (!state.controller.signal.aborted) this.options.onError?.(error)
    }).finally(() => {
      state.pending = undefined
      state.checkAfter = Date.now() + (this.options.pollMs ?? defaultCatalogCacheTtl)
    })
    state.pending = pending
    this.queue = pending
    return pending
  }

  private async build(state: IndexState, input: IndexInput, force: boolean): Promise<void> {
    const libraries = input.libraries.toSorted((a, b) => Number(a.group === 'reference') - Number(b.group === 'reference'))
    const sources = [...input.sourcePaths, input.cdsLibPath, ...libraries.map(library => library.path)]
    const identity = createHash('sha256').update(JSON.stringify(libraries.map(({ name, path, available }) => [name, path, available]))).digest('hex')
    const fingerprint = (signal: AbortSignal) => fingerprintPaths(sources, signal).then(stamps => stamps + identity)
    const signal = state.controller.signal
    const signature = await withDeadline(ioTimeout, signal, fingerprint)
    if (!force && state.data?.fingerprint === signature) return
    state.data = undefined

    let filename: string | undefined
    try {
      await withDeadline(ioTimeout, signal, () => ensurePrivateCache(this.directory))
      filename = join(this.directory, state.key + '.json')
      if (!force) {
        const saved = await withDeadline(ioTimeout, signal, check => readCache(filename!, signature, check))
        if (saved) {
          state.data = saved
          return
        }
      }
    } catch (error) {
      signal.throwIfAborted()
      this.options.onError?.(error)
      filename = undefined
    }

    const data: IndexData = { fingerprint: signature, updatedAt: Date.now(), hits: [], totalCells: 0, totalViews: 0, truncated: false }
    let timedOut = false
    await withDeadline(this.options.timeoutMs ?? 10_000, signal, async deadline => {
      for (const library of libraries) {
        deadline.throwIfAborted()
        if (!library.available) continue
        try {
          const root = await realpath(library.path)
          if (root !== library.path) continue
          for await (const cell of childDirs(root, root, deadline)) {
            if (cell.path === root) continue
            const views: IndexedHit[] = []
            for await (const view of readViews(root, cell.path, deadline)) {
              if (data.hits.length + views.length + 1 >= maxEntries) break
              views.push({ kind: 'view', library: library.name, cell: cell.name, view: view.name, path: view.path })
            }
            deadline.throwIfAborted()
            if (views.length === 0 && data.hits.length + 1 < maxEntries) continue
            if (data.totalCells >= (this.options.maxCells ?? 50_000) || data.hits.length + views.length + 1 >= maxEntries) {
              data.truncated = true
              return
            }
            data.hits.push({ kind: 'cell', library: library.name, cell: cell.name, path: cell.path })
            for (const view of views) data.hits.push(view)
            data.totalCells++
            data.totalViews += views.length
          }
        } catch (error) {
          if (!isMissing(error) && !['EACCES', 'EPERM'].includes(fsErrorCode(error) ?? '')) throw error
          data.truncated = true
        }
      }
    }, () => { timedOut = true; data.truncated = true })

    if (await withDeadline(ioTimeout, signal, fingerprint) !== signature) {
      throw new Error('Library files changed during indexing')
    }
    state.data = data
    if (filename && !timedOut) await withDeadline(ioTimeout, signal, check => saveCache(filename!, data, check))
  }

  status(input: IndexInput): IndexStatus {
    const state = this.states.get(indexKey(input))
    const { data } = state ?? {}
    return {
      ready: data !== undefined, indexing: state?.pending !== undefined && state.data === undefined, totalCells: data?.totalCells ?? 0,
      totalViews: data?.totalViews ?? 0, truncated: data?.truncated ?? false, updatedAt: data?.updatedAt,
    }
  }

  search(input: IndexInput, options: PageOptions & {
    scopeLibrary?: string; includeInvisible?: boolean; kind?: SearchHit['kind']; group?: LibraryEntry['group']
  }): SearchResult {
    const state = this.states.get(indexKey(input))
    const catalog = new Map(input.libraries.map(library => [library.name, library]))
    const query = options.query?.trim().toLowerCase() ?? ''
    const limit = pageLimit(options.limit)
    const offset = pageOffset(options.offset)
    const items: SearchHit[] = []
    let total = 0

    const add = (hit: IndexedHit, library: LibraryEntry) => {
      if ((options.scopeLibrary !== undefined && library.name !== options.scopeLibrary) ||
        (options.kind !== undefined && options.kind !== hit.kind) ||
        (options.group !== undefined && options.group !== library.group) ||
        (library.invisible && !options.includeInvisible)) return
      const label = [hit.library, hit.cell, hit.view].filter(Boolean).join('/').toLowerCase()
      if (!label.includes(query)) return
      if (total >= offset && items.length < limit) {
        items.push({ ...hit, group: library.group, invisible: library.invisible, cdsLibPath: input.cdsLibPath })
      }
      total++
    }

    for (const library of catalog.values()) add({ kind: 'library', library: library.name, path: library.path }, library)
    for (const hit of state?.data?.hits ?? []) {
      const library = catalog.get(hit.library)
      if (library?.available && containsPath(library.path, hit.path)) add(hit, library)
    }
    return { items, total, truncated: state?.data?.truncated ?? false, indexing: state?.pending !== undefined && state.data === undefined }
  }
}
