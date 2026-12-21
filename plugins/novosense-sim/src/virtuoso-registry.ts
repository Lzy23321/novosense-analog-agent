import {
  accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync,
  readFileSync, realpathSync, statSync, unlinkSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

export interface VirtuosoInstanceRecord {
  readonly schema_version: 1
  readonly instance_id: string
  readonly kind: 'gui' | 'managed_xvfb'
  readonly pid: number
  readonly start_ticks: number
  readonly boot_id: string
  readonly host: string
  readonly port: number
  readonly cwd: string
  readonly cds_lib_path: string
  readonly display: string
  readonly cds_log_path: string
  readonly identity_path: string
  readonly log_path: string
  readonly started_at: string
  readonly updated_at: string
}

export function resolveVirtuosoRegistryDir(env: NodeJS.ProcessEnv = process.env): string {
  const username = userInfo().username
  return resolve(env.NOVOSENSE_VIRTUOSO_REGISTRY_DIR || `/tmp/novalab-${username}/virtuoso-instances`)
}

// The managed launcher's private display cookie lives beside its per-worker CDS.log.
export function applyManagedXAuthority(env: NodeJS.ProcessEnv, instance: VirtuosoInstanceRecord) {
  if (instance.kind !== 'managed_xvfb' || !instance.cds_log_path) return
  const dir = dirname(instance.cds_log_path)
  if (basename(dirname(dir)) !== 'managed-virtuoso' || !basename(dir).startsWith('worker-')) return
  const path = join(dir, 'Xauthority')
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat?.isFile() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600) env.XAUTHORITY = path
}

export function readCurrentBootId(): string {
  return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
}

export function readProcStartTicks(pid: number): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const end = stat.lastIndexOf(')')
    const fields = stat.slice(end + 1).trim().split(/\s+/)
    const ticks = Number(fields[19])
    if (fields[0] === 'Z' || fields[0] === 'X') return null
    if (end < 0 || !Number.isSafeInteger(ticks) || ticks < 0) throw new Error(`Invalid /proc/${pid}/stat`)
    return ticks
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH')) return null
    throw error
  }
}

function isRecord(value: unknown, name: string): value is VirtuosoInstanceRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<VirtuosoInstanceRecord>
  if (record.kind !== 'gui' && record.kind !== 'managed_xvfb') return false
  // Allocation contract stays 1024..32767 (managed_xvfb dynamic pool), while
  // discovery of an existing local user GUI allows unprivileged ports up to 65535.
  const maxPort = record.kind === 'gui' ? 65535 : 32767
  return record.schema_version === 1
    && typeof record.pid === 'number' && Number.isSafeInteger(record.pid) && record.pid > 0 && name === `${record.pid}.json`
    && typeof record.start_ticks === 'number' && Number.isSafeInteger(record.start_ticks) && record.start_ticks >= 0
    && record.instance_id === `${record.kind}-${record.pid}-${record.start_ticks}`
    && record.host === '127.0.0.1' && typeof record.port === 'number' && Number.isInteger(record.port)
    && record.port >= 1024 && record.port <= maxPort
    && typeof record.boot_id === 'string' && !!record.boot_id
    && typeof record.display === 'string' && !record.display.includes('\0')
    && typeof record.cwd === 'string' && isAbsolute(record.cwd) && !record.cwd.includes('\0')
    && [record.cds_lib_path, record.cds_log_path, record.identity_path, record.log_path].every(path =>
      typeof path === 'string' && (!path || isAbsolute(path)) && !path.includes('\0'))
    && typeof record.started_at === 'string' && Number.isFinite(Date.parse(record.started_at))
    && typeof record.updated_at === 'string' && Number.isFinite(Date.parse(record.updated_at))
}

interface RegistryOptions {
  env?: NodeJS.ProcessEnv
  pruneStale?: boolean
  bootId?: string
  readStartTicks?: (pid: number) => number | null | undefined
}

function readEntry(path: string, name: string, bootId: string, options: RegistryOptions): VirtuosoInstanceRecord | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size > 65536) return
    const value: unknown = JSON.parse(readFileSync(fd, 'utf8'))
    if (!isRecord(value, name)) return
    const readTicks = options.readStartTicks ?? readProcStartTicks
    if (value.boot_id === bootId && readTicks(value.pid) === value.start_ticks) {
      if (!options.readStartTicks && statSync(`/proc/${value.pid}`).uid !== stat.uid) return
      return value
    }
    if (options.pruneStale !== false) {
      const current = lstatSync(path)
      if (current.dev === stat.dev && current.ino === stat.ino) unlinkSync(path)
    }
  } finally {
    closeSync(fd)
  }
}

export function listRegisteredVirtuosoInstances(options: RegistryOptions = {}): VirtuosoInstanceRecord[] {
  const dir = resolveVirtuosoRegistryDir(options.env)
  const live: VirtuosoInstanceRecord[] = []
  let directory: number | undefined
  try {
    if (realpathSync(dir) !== dir) return []
    directory = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const stat = fstatSync(directory)
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) return []
    const base = `/proc/self/fd/${directory}`
    const bootId = options.bootId ?? readCurrentBootId()
    if (!bootId) return []
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isFile() || !/^\d+\.json$/.test(entry.name)) continue
      try {
        const record = readEntry(join(base, entry.name), entry.name, bootId, options)
        if (record) live.push(record)
      } catch (error) {
        if (error instanceof SyntaxError || (error instanceof Error && 'code' in error)) continue
        throw error
      }
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error) return []
    throw error
  } finally {
    if (directory !== undefined) closeSync(directory)
  }
  return live.sort((left, right) => left.kind.localeCompare(right.kind)
    || Date.parse(left.started_at) - Date.parse(right.started_at) || left.pid - right.pid)
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

export function findCdsLibNear(dir: string): string | undefined {
  try {
    let current = realpathSync(dir)
    const device = statSync(current).dev
    for (let level = 0; level <= 4; level++) {
      const stat = statSync(current)
      if (!stat.isDirectory() || stat.dev !== device) break
      accessSync(current, constants.R_OK | constants.X_OK)
      const path = join(current, 'cds.lib')
      const file = statSync(path, { throwIfNoEntry: false })
      if (file?.isFile() && file.dev === device) {
        accessSync(path, constants.R_OK)
        return realpathSync(path)
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  } catch {
    return undefined
  }
}

export interface VirtuosoSelectionCriteria {
  instanceId?: string
  cdsLibPath?: string
  workspaceDir?: string
}

interface VirtuosoSelection {
  status: 'matched' | 'ambiguous' | 'none'
  instance?: VirtuosoInstanceRecord
  candidates: VirtuosoInstanceRecord[]
  matchReason: string
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path !== '..' && !path.startsWith('../') && !isAbsolute(path)
}

export function selectVirtuosoInstance(
  instances: readonly VirtuosoInstanceRecord[], criteria: VirtuosoSelectionCriteria = {},
): VirtuosoSelection {
  function select(candidates: VirtuosoInstanceRecord[], matchReason: string): VirtuosoSelection {
    if (candidates.length === 1) return { status: 'matched', instance: candidates[0], candidates, matchReason }
    return { status: candidates.length ? 'ambiguous' : 'none', candidates, matchReason }
  }

  if (criteria.instanceId !== undefined) {
    return select(instances.filter(record => record.instance_id === criteria.instanceId), 'instance_id')
  }
  if (!instances.length) return select([], 'none')
  const workspace = criteria.workspaceDir && canonical(criteria.workspaceDir)
  const cdsLib = criteria.cdsLibPath || (workspace && findCdsLibNear(workspace))
  if (cdsLib) {
    const path = canonical(cdsLib)
    const exact = instances.filter(record => record.cds_lib_path && canonical(record.cds_lib_path) === path)
    if (exact.length) return select(exact, 'cds_lib_path')
    if (criteria.cdsLibPath !== undefined) {
      return { status: 'none', candidates: [], matchReason: 'not_found' }
    }
  }
  if (workspace) {
    const exact = instances.filter(record => canonical(record.cwd) === workspace)
    if (exact.length) return select(exact, 'cwd')
    const matches = instances.filter(record => {
      if (!record.cds_lib_path) return false
      const dir = dirname(canonical(record.cds_lib_path))
      return contains(dir, workspace) || contains(workspace, dir)
    })
    if (matches.length) return select(matches, 'workspace')
  }
  // When a caller scoped the lookup by workspace or cds.lib and nothing matched,
  // never silently fall back to an unrelated project's GUI/instance.
  if (criteria.cdsLibPath !== undefined || criteria.workspaceDir !== undefined) {
    return { status: 'none', candidates: [], matchReason: 'not_found' }
  }
  return select([...instances], instances.length === 1 ? 'single' : 'unmatched')
}
