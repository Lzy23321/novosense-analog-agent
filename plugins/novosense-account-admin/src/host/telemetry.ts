import { constants } from 'node:fs'
import { open, readdir, rename, stat, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Binding, Identity, Member, Overview, Snapshot } from '../types'
import { count, dayOf, validUsage } from './usage'

const accountName = /^[a-zA-Z0-9_][a-zA-Z0-9._$-]{0,127}$/
const maxBytes = 2 * 1024 * 1024
const run = promisify(execFile)
async function accountUid(name: string) {
  const { stdout } = await run('getent', ['passwd', name], { timeout: 2000, maxBuffer: 16384 })
  const fields = stdout.trim().split(':')
  return fields[0] === name ? Number(fields[2]) : -1
}
export function bindingOf(key?: string): Binding {
  return { bound: !!key, keyTail: key && key.length > 4 ? key.slice(-4) : '' }
}
export async function writeSnapshot(dir: string, row: Snapshot) {
  if (!dir) return
  if (!accountName.test(row.userId)) throw new Error('Invalid account name')
  const target = join(dir, row.userId + '.json')
  const tmp = join(dir, row.userId + '.' + process.pid + '.' + randomUUID() + '.tmp')
  // The directory default ACL may grant administrators read access. Never grant access to others.
  const file = await open(tmp, 'wx', 0o640)
  let renamed = false
  try {
    try {
      const bytes = Buffer.from(JSON.stringify(publicRow(row, row.userId, row.uid)))
      if (bytes.length > maxBytes) throw new Error('Snapshot exceeds size limit')
      await file.writeFile(bytes)
      // A setgid team directory may use group ownership alone. The launcher's
      // private umask masks g+r there. An explicit default ACL takes precedence.
      const mode = (await file.stat()).mode
      if (!(mode & 0o040) && ((await stat(dir)).mode & 0o2000)) {
        const { stdout } = await run('getfacl', ['-cdp', '--', dir], { timeout: 2000, maxBuffer: 65536 })
        if (!stdout.trim()) await file.chmod((mode & 0o777) | 0o040)
      }
      await file.sync()
    } finally { await file.close() }
    await rename(tmp, target)
    renamed = true
  } finally {
    if (!renamed) await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}
function publicRow(row: Snapshot, id: string, owner: number): Snapshot {
  if (!row || row.userId !== id || row.uid !== owner || typeof row.displayName !== 'string' || row.displayName.length > 512 ||
    typeof row.bound !== 'boolean' || typeof row.keyTail !== 'string' || row.keyTail.length > 4 ||
    !count(row.sessionsCount) || !Number.isInteger(row.sessionsCount) || !validUsage(row))
    throw new Error('Invalid snapshot')
  const { uid, userId, displayName, bound, keyTail, sessionsCount, totalInputTokens, totalOutputTokens,
    cacheReadTokens, cacheWriteTokens, activeMinutes, lastActiveAt, models, daily } = row
  return { uid, userId, displayName, bound, keyTail: bound ? keyTail : '', sessionsCount, totalInputTokens, totalOutputTokens,
    cacheReadTokens, cacheWriteTokens, activeMinutes, lastActiveAt, models, daily }
}
export async function readMembers(dir: string, own: Snapshot, warn: () => void, uidFor = accountUid) {
  const rows = [own]
  if (!dir) return rows
  const files = await readdir(dir, { withFileTypes: true })
  for (const item of files) {
    const id = item.name.slice(0, -5)
    if (!item.isFile() || !item.name.endsWith('.json') || !accountName.test(id) || id === own.userId) continue
    try {
      const file = await open(join(dir, item.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = await file.stat()
        if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes || stat.uid !== await uidFor(id)) throw new Error('Invalid owner or size')
        const bytes = Buffer.alloc(stat.size)
        let offset = 0
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
          if (!bytesRead) throw new Error('Incomplete snapshot')
          offset += bytesRead
        }
        rows.push(publicRow(JSON.parse(bytes.toString('utf8')), id, stat.uid))
      } finally { await file.close() }
    } catch { warn() }
  }
  return rows
}
export function overview(rows: Snapshot[], now = Date.now()): Overview {
  const month = dayOf(now).slice(0, 7)
  const members: Member[] = rows.map(row => ({ ...row,
    totalTokens: row.totalInputTokens + row.totalOutputTokens,
    monthTokens: Object.entries(row.daily).reduce((n, [d, v]) => d.startsWith(month + '-') ? n + v : n, 0),
    mainModel: Object.entries(row.models).sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? '',
    cacheHitRate: row.totalInputTokens ? row.cacheReadTokens / row.totalInputTokens : null,
  })).sort((a,b) => b.monthTokens - a.monthTokens || a.userId.localeCompare(b.userId))
  const rates = members.flatMap(m => m.cacheHitRate === null ? [] : [m.cacheHitRate])
  return { month, members, kpis: {
    boundMembers: members.filter(m => m.bound).length,
    monthTokens: members.reduce((s,m) => s + m.monthTokens, 0),
    activeMinutes: members.reduce((s,m) => s + m.activeMinutes, 0),
    averageCacheHitRate: rates.length ? rates.reduce((s,n) => s+n, 0) / rates.length : null,
  } }
}
export type ReadUsage = (signal: AbortSignal) => Promise<Omit<Snapshot, keyof Identity | keyof Binding>>
