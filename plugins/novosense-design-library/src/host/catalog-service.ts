import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { BindingRecord, CellsPageResult, LibraryEntry, SearchHit, SearchResult, ViewsResult, WorkspaceStatusResult } from '../shared/types.ts'
import type { BindingStore } from './binding-store.ts'
import { parseCdsLib, type ParseResult } from './cds-lib-parser.ts'
import { ClvIndex, defaultCatalogCacheTtl, emptyIndexStatus, fingerprintPaths, indexKey, isClvName, listCells, listViews, type IndexInput, type PageOptions } from './clv-index.ts'
import { containsPath, isMissing, withDeadline } from './fs-boundary.ts'
import { scanWorkspace } from './workspace-scan.ts'

export interface CatalogSession {
  id: string
  header: { cwd?: string }
}

export interface WorkspaceHost {
  sessions: { get(id: string): CatalogSession | undefined }
  workingDirectory?: { get(session: CatalogSession): string }
  sessionPersistence?: { stat(id: string, options?: { signal?: AbortSignal }): Promise<{ header: CatalogSession['header'] } | undefined> }
  workspaceRegistry?: {
    list(): readonly { id: string; path: string; sessionIds: readonly string[] }[]
    resolveByPath(path: string): Promise<{ id: string; path: string } | undefined>
  }
}

export interface WorkspaceRequest {
  sessionId: string
  cwd?: string
  signal?: AbortSignal
}

interface WorkspaceAddress { workspaceId: string; workspaceRoot: string }
interface Preferences { envOverrides?: Record<string, string>; pinnedLibraries?: string[]; showInvisible?: boolean }
interface CatalogSnapshot { parse: ParseResult; fingerprint: string; pollAfter: number }
type ScannedWorkspace = Awaited<ReturnType<typeof scanWorkspace>>
type SearchOptions = PageOptions & {
  scopeLibrary?: string
  includeInvisible?: boolean
  kind?: SearchHit['kind']
  group?: LibraryEntry['group']
}

export class CatalogError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message)
  }
}

const emptyScan: ScannedWorkspace = { candidates: [], scanTruncated: false }
const pathHash = (path: string) => 'path_' + createHash('sha256').update(path).digest('hex')
const maxCachedWorkspaces = 32

export class ClvCatalog {
  private readonly lifetime = new AbortController()
  private readonly parses = new Map<string, CatalogSnapshot>()
  private readonly scanCache = new Map<string, { until: number; value: ScannedWorkspace }>()
  private readonly pendingScans = new Map<string, Promise<ScannedWorkspace>>()
  private readonly pendingParses = new Map<string, Promise<CatalogSnapshot>>()
  private readonly writes = new Map<string, Promise<unknown>>()

  constructor(
    private readonly host: WorkspaceHost,
    private readonly store: BindingStore,
    private readonly index = new ClvIndex(),
    private readonly cacheTtl = defaultCatalogCacheTtl,
  ) {}

  async dispose(): Promise<void> {
    this.lifetime.abort()
    const releaseIndex = this.index.dispose()
    this.parses.clear()
    this.scanCache.clear()
    await Promise.allSettled([releaseIndex, ...this.writes.values(), ...this.pendingParses.values(), ...this.pendingScans.values()])
    await this.store.close()
  }

  private requestSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
  }

  async resolveWorkspace(request: WorkspaceRequest): Promise<WorkspaceAddress> {
    const { sessionId } = request
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(sessionId)) {
      throw new CatalogError('bad-request', 'Invalid session id', 400)
    }
    return withDeadline(3_000, this.requestSignal(request.signal), async signal => {
      const session = this.host.sessions.get(sessionId)
      const header = session?.header ?? (await this.host.sessionPersistence?.stat(sessionId, { signal }))?.header
      signal.throwIfAborted()
      if (!header) throw new CatalogError('unknown-session', 'Session was not found', 404)

      const registry = this.host.workspaceRegistry
      const owner = registry?.list().find(workspace => workspace.sessionIds.includes(sessionId))
      if (owner) return { workspaceId: owner.id, workspaceRoot: owner.path }

      // The client hint never supplies a filesystem root. Only a DSH session
      // or its registered workspace can authorize access to a binding.
      const cwd = (session ? this.host.workingDirectory?.get(session) : undefined) ?? header.cwd
      if (!cwd || !isAbsolute(cwd)) throw new CatalogError('no-workspace', 'This session has no working directory', 404)
      const workspaceRoot = await realpath(cwd)
      if (!(await stat(workspaceRoot)).isDirectory()) throw new CatalogError('no-workspace', 'Workspace directory does not exist', 404)
      signal.throwIfAborted()
      const registered = await registry?.resolveByPath(workspaceRoot)
      return registered ? { workspaceId: registered.id, workspaceRoot: registered.path } :
        { workspaceId: pathHash(workspaceRoot), workspaceRoot }
    })
  }

  private async getBinding(workspace: WorkspaceAddress): Promise<BindingRecord | undefined> {
    const binding = await this.store.get(workspace.workspaceId)
    return binding?.workspaceId === workspace.workspaceId && binding.workspaceRoot === workspace.workspaceRoot ? binding : undefined
  }

  private remember<T>(cache: Map<string, T>, id: string, value: T): void {
    cache.delete(id)
    if (cache.size >= maxCachedWorkspaces) {
      const first = cache.keys().next().value
      if (first !== undefined) cache.delete(first)
    }
    cache.set(id, value)
  }

  private async scan(workspace: WorkspaceAddress, force: boolean, signal?: AbortSignal): Promise<ScannedWorkspace> {
    const id = workspace.workspaceId
    const cached = this.scanCache.get(id)
    if (!force && cached && cached.until > Date.now()) return cached.value
    let pending = this.pendingScans.get(id)
    if (!pending) {
      pending = scanWorkspace(workspace.workspaceRoot, { signal: this.lifetime.signal }).then(value => {
        this.remember(this.scanCache, id, { until: Date.now() + this.cacheTtl, value })
        return value
      }).finally(() => this.pendingScans.delete(id))
      this.pendingScans.set(id, pending)
    }
    return withDeadline(3_500, this.requestSignal(signal), () => pending)
  }

  private async parseBinding(binding: BindingRecord, force: boolean, signal?: AbortSignal): Promise<CatalogSnapshot> {
    const key = indexKey(binding)
    const cached = this.parses.get(key)
    if (!force && cached && cached.pollAfter > Date.now()) return cached
    let pending = this.pendingParses.get(key)
    if (!pending) {
      // Shared readers use the plugin lifetime. Cancelling one caller never
      // cancels a catalog update another caller is waiting for.
      pending = withDeadline(6_000, this.lifetime.signal, async check => {
        if (!force && cached && await fingerprintPaths(cached.parse.sourcePaths, check) === cached.fingerprint) {
          cached.pollAfter = Date.now() + this.cacheTtl
          return cached
        }

        // Re-check the saved file after symlink and directory changes.
        let parse: ParseResult
        let inside = false
        try {
          const [root, file] = await Promise.all([realpath(binding.workspaceRoot), realpath(binding.cdsLibPath)])
          inside = root === binding.workspaceRoot && containsPath(root, file)
        } catch (error) {
          if (!isMissing(error)) throw error
        }
        check.throwIfAborted()
        if (inside) {
          parse = await parseCdsLib(binding.cdsLibPath, { workspaceRoot: binding.workspaceRoot, envOverrides: binding.envOverrides, signal: check })
        } else {
          parse = {
            libraries: [], unresolvedEnvVars: [], sourcePaths: [binding.cdsLibPath],
            warnings: [{ code: 'unreadable', message: 'The bound cds.lib is missing or outside the workspace', file: binding.cdsLibPath }],
          }
        }

        const snapshot = { parse, fingerprint: await fingerprintPaths(parse.sourcePaths, check), pollAfter: Date.now() + this.cacheTtl }
        check.throwIfAborted()
        // A warm sidebar only polls for completion when the status reports a rebuild.
        if (cached && cached.fingerprint !== snapshot.fingerprint) this.index.invalidate(key)
        this.remember(this.parses, key, snapshot)
        return snapshot
      }).finally(() => this.pendingParses.delete(key))
      this.pendingParses.set(key, pending)
    }
    return withDeadline(6_500, this.requestSignal(signal), () => pending)
  }

  private async catalog(binding: BindingRecord, signal?: AbortSignal, force = false): Promise<{ parse: ParseResult; indexInput: IndexInput }> {
    const { parse } = await this.parseBinding(binding, force, signal)
    const pinned = new Set(binding.pinnedLibraries)
    const libraries = parse.libraries.map(library => ({ ...library, pinned: pinned.has(library.name) }))
    return {
      parse: { ...parse, libraries },
      indexInput: { ...binding, libraries, sourcePaths: parse.sourcePaths },
    }
  }

  private async status(workspace: WorkspaceAddress, request: WorkspaceRequest, scan: boolean, refresh = false, discover = true, startIndex = true): Promise<WorkspaceStatusResult> {
    const binding = await this.getBinding(workspace)
    const discovered = scan || (!binding && discover) ? await this.scan(workspace, scan, request.signal) :
      this.scanCache.get(workspace.workspaceId)?.value ?? emptyScan
    if (!binding) {
      return { ...workspace, ...discovered, state: 'unbound', libraries: [], warnings: [], unresolvedEnvVars: [], indexStatus: emptyIndexStatus }
    }
    const { parse, indexInput } = await this.catalog(binding, request.signal, refresh)
    if (startIndex) void this.index.start(indexInput, refresh)
    return {
      ...workspace, ...discovered, binding, state: 'bound', libraries: parse.libraries,
      warnings: parse.warnings, unresolvedEnvVars: parse.unresolvedEnvVars, indexStatus: this.index.status(indexInput),
    }
  }

  async getWorkspaceStatus(request: WorkspaceRequest, options: { discover?: boolean; startIndex?: boolean } = {}): Promise<WorkspaceStatusResult> {
    return this.status(await this.resolveWorkspace(request), request, false, false, options.discover, options.startIndex)
  }

  async scanWorkspace(request: WorkspaceRequest): Promise<WorkspaceStatusResult> {
    return this.status(await this.resolveWorkspace(request), request, true)
  }

  private async mutate<T>(request: WorkspaceRequest, operation: (workspace: WorkspaceAddress) => Promise<T>): Promise<T> {
    const workspace = await this.resolveWorkspace(request)
    const id = workspace.workspaceId
    const pending = (this.writes.get(id) ?? Promise.resolve()).catch(() => {
      // allow-silent-catch: The previous writer receives its own error. Allow the next workspace write to run.
    }).then(() => {
      this.requestSignal(request.signal).throwIfAborted()
      return operation(workspace)
    })
    this.writes.set(id, pending)
    try {
      return await pending
    } finally {
      if (this.writes.get(id) === pending) this.writes.delete(id)
    }
  }

  bindCdsLib(request: WorkspaceRequest & { cdsLibPath: string } & Preferences): Promise<WorkspaceStatusResult> {
    return this.mutate(request, async workspace => {
      const candidate = resolve(workspace.workspaceRoot, request.cdsLibPath)
      let canonical: string
      try {
        canonical = await withDeadline(3_000, this.requestSignal(request.signal), async check => {
          const path = await realpath(candidate)
          if (!containsPath(workspace.workspaceRoot, path) || !(await stat(path)).isFile()) {
            throw new CatalogError('invalid-cds-lib', 'Select a cds.lib file inside this workspace', 400)
          }
          check.throwIfAborted()
          return path
        })
      } catch (error) {
        if (isMissing(error)) throw new CatalogError('invalid-cds-lib', 'The selected cds.lib does not exist', 400)
        throw error
      }
      const prior = await this.getBinding(workspace)
      const binding: BindingRecord = {
        ...workspace, cdsLibPath: canonical,
        envOverrides: request.envOverrides ?? prior?.envOverrides ?? {},
        pinnedLibraries: request.pinnedLibraries ?? prior?.pinnedLibraries ?? [],
        showInvisible: request.showInvisible ?? prior?.showInvisible ?? false,
        updatedAt: Date.now(),
      }
      // Complete parsing before making a new binding durable.
      await this.parseBinding(binding, true, request.signal)
      await this.store.put(binding)
      if (prior) this.dropIndex(prior)
      return this.status(workspace, request, false)
    })
  }

  unbindCdsLib(request: WorkspaceRequest): Promise<WorkspaceStatusResult> {
    return this.mutate(request, async workspace => {
      const prior = await this.getBinding(workspace)
      await this.store.delete(workspace.workspaceId)
      if (prior) this.dropIndex(prior)
      return this.status(workspace, request, false)
    })
  }

  updatePrefs(request: WorkspaceRequest & Preferences): Promise<WorkspaceStatusResult> {
    return this.mutate(request, async workspace => {
      const binding = await this.getBinding(workspace)
      if (!binding) throw new CatalogError('unbound', 'Bind a cds.lib before saving catalog preferences', 409)
      const next: BindingRecord = {
        ...binding,
        envOverrides: request.envOverrides ?? binding.envOverrides,
        pinnedLibraries: request.pinnedLibraries ?? binding.pinnedLibraries,
        showInvisible: request.showInvisible ?? binding.showInvisible,
        updatedAt: Date.now(),
      }
      if (indexKey(next) !== indexKey(binding)) {
        await this.parseBinding(next, true, request.signal)
        await this.store.put(next)
        this.dropIndex(binding)
      } else {
        await this.store.put(next)
      }
      return this.status(workspace, request, false)
    })
  }

  private dropIndex(binding: BindingRecord) {
    const key = indexKey(binding)
    this.parses.delete(key)
    this.index.invalidate(key)
  }

  async refreshCatalog(request: WorkspaceRequest): Promise<WorkspaceStatusResult> {
    return this.status(await this.resolveWorkspace(request), request, false, true)
  }

  private async configured(request: WorkspaceRequest) {
    const binding = await this.getBinding(await this.resolveWorkspace(request))
    if (!binding) throw new CatalogError('unbound', 'This workspace has no bound cds.lib', 409)
    return { binding, ...await this.catalog(binding, request.signal) }
  }

  private selectLibrary(libraries: LibraryEntry[], name: string, includeInvisible: boolean): LibraryEntry {
    const library = libraries.find(entry => entry.name === name && (includeInvisible || !entry.invisible))
    if (!library) throw new CatalogError('unknown-library', 'Library was not found in the bound catalog', 404)
    if (!library.available) throw new CatalogError('unavailable-library', library.unavailableReason ?? 'Library directory is unavailable', 409)
    return library
  }

  async listCells(request: WorkspaceRequest & PageOptions & { library: string; includeInvisible?: boolean }): Promise<CellsPageResult> {
    const { binding, parse } = await this.configured(request)
    const library = this.selectLibrary(parse.libraries, request.library, request.includeInvisible ?? binding.showInvisible)
    return listCells(library.path, { ...request, signal: this.requestSignal(request.signal) }, library.name)
  }

  async listViews(request: WorkspaceRequest & { library: string; cell: string; includeInvisible?: boolean }): Promise<ViewsResult> {
    if (!isClvName(request.cell)) throw new CatalogError('bad-request', 'Invalid cell name', 400)
    const { binding, parse } = await this.configured(request)
    const library = this.selectLibrary(parse.libraries, request.library, request.includeInvisible ?? binding.showInvisible)
    return listViews(library.path, request.cell, library.name, this.requestSignal(request.signal))
  }

  async searchCatalog(request: WorkspaceRequest & SearchOptions): Promise<SearchResult> {
    const { binding, indexInput } = await this.configured(request)
    void this.index.start(indexInput)
    this.requestSignal(request.signal).throwIfAborted()
    return this.index.search(indexInput, { ...request, includeInvisible: request.includeInvisible ?? binding.showInvisible })
  }

  async getSystemPromptSummary(request: WorkspaceRequest): Promise<string> {
    try {
      const binding = await this.getBinding(await this.resolveWorkspace(request))
      if (!binding) return ''
      const { parse } = await this.parseBinding(binding, false, request.signal)
      const design = parse.libraries.filter(library => library.group === 'design')
      const reference = parse.libraries.length - design.length
      const names = design.filter(library => !library.invisible).slice(0, 12)
        .map(library => JSON.stringify(library.name.slice(0, 80))).join(', ')
      return [
        'Virtuoso cds.lib: ' + JSON.stringify(binding.cdsLibPath.slice(0, 512)) + '.',
        design.length + ' design libraries, ' + reference + ' reference libraries.' + (names ? ' Design libraries: ' + names + '.' : ''),
        'Use virtuoso_design_library to resolve @clv[lib/cell/view] mentions in this workspace.',
      ].join(' ')
    } catch (error) {
      if (error instanceof CatalogError && error.status === 404) return ''
      throw error
    }
  }
}
