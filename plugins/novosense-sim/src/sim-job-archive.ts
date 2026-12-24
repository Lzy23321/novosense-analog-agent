import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, rename, unlink } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { digest, identifier } from './cluster-storage.ts'
import { writeJsonAtomic } from './spectre.ts'

const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
export async function readBounded(file: string, max: number, root: string, tail = false, privateFile = false) {
  const fd = await open(file, flags)
  try {
    const st = await fd.stat()
    const actual = await realpath('/proc/self/fd/' + fd.fd)
    if (
      !st.isFile() ||
      !actual.startsWith(root + '/') ||
      (!tail && st.size > max) ||
      (privateFile && (st.uid !== userInfo().uid || (st.mode & 0o777) !== 0o600 || st.nlink !== 1))
    )
      throw Error('文件越界、过大或权限无效 ' + file)
    const buf = Buffer.alloc(Math.min(max, st.size))
    let offset = 0
    while (offset < buf.length) {
      const { bytesRead } = await fd.read(buf, offset, buf.length - offset, st.size - buf.length + offset)
      if (!bytesRead) throw Error('读取时文件发生变化')
      offset += bytesRead
    }
    return buf.toString('utf8')
  } finally {
    await fd.close()
  }
}

export async function directory(path: string, mode: 'create' | 'home' | 'read' = 'create') {
  if (mode === 'create')
    await mkdir(path, { mode: 0o700 }).catch((e) => {
      if (e.code !== 'EEXIST') throw e
    })
  const st = await lstat(path)
  if (
    !st.isDirectory() ||
    st.uid !== userInfo().uid ||
    st.mode & (mode === 'home' ? 0o022 : 0o077) ||
    (await realpath(path)) !== path
  )
    throw Error('仿真任务目录权限异常 ' + path)
}

export const archiveId = z.string().regex(/^\d{8}T\d{6}Z-[a-f0-9]{16}$/)
export type DateRange = {
  from_date?: string
  to_date?: string
  from_stamp?: string
  before_stamp?: string
  reported?: Set<string>
}

// Both engines inspect jobs/YYYYMMDD. Count a broken day or run only once per query.
export function firstSkipped({ reported }: DateRange, key: string) {
  if (reported?.has(key)) return false
  reported?.add(key)
  return true
}
export function inRunRange(key: string, range: DateRange) {
  return inRange(key.slice(0, 8), range) &&
    (!range.from_stamp || key >= range.from_stamp) &&
    (!range.before_stamp || key < range.before_stamp)
}
export function inRange(day: string, { from_date, to_date }: DateRange) {
  return (!from_date || day >= from_date) && (!to_date || day <= to_date)
}

type Kind = 'jobs' | 'batches'
function missing(error: unknown) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  return undefined
}
const marker = z.object({
  schema_version: z.literal(1),
  engine: z.literal('spectre'),
  host: z.string(),
  uid: z.number().int(),
  scratch: z.string(),
  run_id: archiveId,
})
const maxIndexBytes = 256 << 10
// The other engine shares the jobs directory and permits larger result summaries.
async function read(file: string, shared = false) {
  const raw = await readBounded(file, shared ? 2 << 20 : maxIndexBytes, dirname(file), false, true)
  const data = JSON.parse(raw)
  if (data?.engine !== 'maestro' && Buffer.byteLength(raw) > maxIndexBytes) throw Error('任务索引过大')
  return data
}
const fileId = (name: string) => name.endsWith('.json') && archiveId.safeParse(name.slice(0, -5)).data

// Paths are derived from validated IDs only. Pointers never supply filesystem paths.
export class JobArchive {
  private readonly owner = { uid: userInfo().uid, host: identifier.parse(hostname()) }
  private readonly active: string
  constructor(
    private readonly root: string,
    private readonly scratch: string,
  ) {
    this.active = join(root, 'active', this.owner.host)
  }

  owns(value: unknown) {
    const v = value as Partial<{ uid: number; host: string; scratch: string; engine: string }> | null
    return (
      v?.uid === this.owner.uid && v.host === this.owner.host && v.scratch === this.scratch && v.engine !== 'maestro'
    )
  }

  async init() {
    for (const path of [join(this.root, 'jobs'), join(this.root, 'batches'), dirname(this.active), this.active])
      await directory(path)
  }

  private pointer(key: string) {
    return join(this.active, 'spectre-' + archiveId.parse(key) + '.json')
  }

  private async existingMarker(key: string) {
    await directory(this.active, 'read')
    const data = await read(this.pointer(key)).catch(missing)
    if (data === undefined) return false
    if (!this.owns(data) || marker.parse(data).run_id !== key) throw Error('活跃任务归属或编号冲突')
    return true
  }

  async mark(run_id: string) {
    if (await this.existingMarker(run_id)) return
    await writeJsonAtomic(this.pointer(run_id), {
      schema_version: 1,
      engine: 'spectre',
      ...this.owner,
      scratch: this.scratch,
      run_id,
    })
  }

  async unmark(key: string) {
    try {
      if (await this.existingMarker(key)) await unlink(this.pointer(key)).catch(missing)
    } catch (error) {
      // Completion is already durable. Retry cleanup when recovering this pointer.
      console.warn('[novosense-sim] 活跃索引清理失败', key, (error as Error).message.slice(0, 256))
    }
  }

  async *activeIds() {
    for await (const entry of await opendir(this.active)) {
      if (!entry.name.startsWith('spectre-')) continue
      const key = fileId(entry.name.slice('spectre-'.length))
      if (!key) continue
      const data = marker.parse(await read(this.pointer(key)))
      if (data.run_id !== key) throw Error('活跃任务编号冲突')
      if (this.owns(data)) yield key
    }
  }

  private dated(kind: Kind, key: string) {
    return join(this.root, kind, archiveId.parse(key).slice(0, 8), key + '.json')
  }

  // Old installations did not have active pointers. Discover their outstanding
  // jobs once per host/scratch, and again if files appear at the old level.
  // Leave completed files in place until a direct lookup needs them.
  async discoverLegacy(isActive: (key: string, value: unknown) => boolean) {
    const jobs = join(this.root, 'jobs')
    const checkpoint = join(this.root, '.legacy-' + digest(JSON.stringify([this.owner, this.scratch])) + '.json')
    const stamp = (await lstat(jobs, { bigint: true })).mtimeNs.toString()
    const previous = (await read(checkpoint).catch(missing))?.jobs_mtime_ns
    if (previous === stamp) return
    for await (const entry of await opendir(jobs)) {
      const key = fileId(entry.name)
      if (!key) continue
      const file = join(jobs, entry.name)
      // A new day directory also changes the parent timestamp. Don't reopen
      // every old terminal record when only that directory was added.
      const meta = await lstat(file, { bigint: true }).catch(missing)
      if (!meta || (previous && meta.ctimeNs < BigInt(previous))) continue
      if (await lstat(this.dated('jobs', key)).catch(missing)) continue
      const data = await read(file).catch(missing)
      if (this.owns(data) && isActive(key, data)) await this.mark(key)
    }
    await writeJsonAtomic(checkpoint, { jobs_mtime_ns: stamp })
  }

  async hasJobFile(key: string) {
    return !!(
      (await lstat(this.dated('jobs', key)).catch(missing)) ||
      (await lstat(join(this.root, 'jobs', key + '.json')).catch(missing))
    )
  }

  async load<T>(kind: Kind, key: string, parse: (data: unknown) => T, migrate = true) {
    if (!archiveId.safeParse(key).success) return
    const file = this.dated(kind, key)
    const legacy = join(this.root, kind, key + '.json')
    const dir = dirname(file)
    const current = await directory(dir, 'read')
      .then(() => read(file, kind === 'jobs'))
      .catch(missing)
    const data = current === undefined ? await read(legacy).catch(missing) : current
    if (!this.owns(data)) return
    const item = parse(data)
    // Only the locked writer migrates, after checking identity and schema.
    // A crash leaves either the old file or the new file, never two copies.
    if (current === undefined && migrate) {
      await directory(dir)
      await rename(legacy, file)
    }
    return item
  }

  async save(kind: Kind, key: string, data: unknown) {
    const file = this.dated(kind, key)
    if (!this.owns(data)) throw Error('任务归属不匹配')
    if (Buffer.byteLength(JSON.stringify(data, null, 2)) >= maxIndexBytes) throw Error('任务索引过大')
    await directory(dirname(file))
    await writeJsonAtomic(file, data)
  }

  async *history<T>(range: DateRange, signal: AbortSignal, parse: (key: string, data: unknown) => T) {
    const root = join(this.root, 'jobs')
    await directory(root, 'read')
    const legacy = new Set<string>()
    const days: string[] = []
    for await (const entry of await opendir(root)) {
      signal.throwIfAborted()
      if (/^\d{8}$/.test(entry.name) && inRange(entry.name, range)) days.push(entry.name)
      const key = fileId(entry.name)
      if (key && inRunRange(key, range)) legacy.add(key)
    }
    let readable = false
    let directoryError: unknown
    for (const day of days) {
      signal.throwIfAborted()
      const dir = join(root, day)
      try {
        await directory(dir, 'read')
        for await (const entry of await opendir(dir)) {
          signal.throwIfAborted()
          const key = fileId(entry.name)
          if (!key || !key.startsWith(day) || legacy.has(key) || !inRunRange(key, range)) continue
          try {
            const data = await read(join(dir, entry.name), true)
            if (this.owns(data)) yield parse(key, data)
          } catch {
            if (firstSkipped(range, key)) yield undefined
          }
        }
        readable = true
      } catch (error) {
        signal.throwIfAborted()
        directoryError ??= error
        if (firstSkipped(range, day)) yield undefined
      }
    }
    // Preserve a directory error when none of the requested history was accessible.
    if (directoryError && !readable && !legacy.size) throw directoryError
    for (const key of legacy) {
      signal.throwIfAborted()
      try {
        const job = await this.load('jobs', key, (value) => parse(key, value), false)
        if (job) yield job
      } catch {
        if (firstSkipped(range, key)) yield undefined
      }
    }
  }
}
