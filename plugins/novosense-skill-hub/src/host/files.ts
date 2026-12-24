import { constants as F, type Stats } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { MAX_PACKAGE_BYTES, SKILL_NAME_RE, type HubErrorCode } from '../shared/constants.ts'

export class HubError extends Error {
  readonly status: number
  readonly code?: HubErrorCode
  constructor(message: string, status = 400, code?: HubErrorCode) {
    super(message)
    this.status = status
    this.code = code
  }
}
export function requireValue(condition: unknown, message: string, status = 400): asserts condition {
  if (!condition) throw new HubError(message, status)
}
export function codeIs(error: unknown, ...codes: string[]) {
  return error instanceof Error && codes.includes((error as NodeJS.ErrnoException).code || '')
}
export const failMissing = () => new HubError('未找到对应的记录或目录', 404)
export function validName(value: unknown): asserts value is string {
  requireValue(typeof value === 'string' && value.length <= 200 && SKILL_NAME_RE.test(value), '技能名应使用小写英文、数字和单连字符')
}
export function relativeFile(path: string) {
  requireValue(typeof path === 'string' && Buffer.byteLength(path) <= 4096 && !/[\\:\x00-\x1f\x7f]/.test(path)
    && path.split('/').every(s => s && s !== '.' && s !== '..' && Buffer.byteLength(s) <= 255), '包内路径无效或越界')
  return path
}
export async function info(path: string) {
  try { return await lstat(path) } catch (error) { if (codeIs(error, 'ENOENT')) return undefined; throw error }
}
async function setDirMode(path: string, mode: number) {
  const h = await open(path, F.O_NOFOLLOW | F.O_DIRECTORY | F.O_RDONLY)
  try {
    const current = (await h.stat()).mode
    if ((current & 0o777) !== mode) await h.chmod((current & 0o2000) | mode)
  } finally { await h.close() }
}
export async function dir(path: string, mode = 0o700, enforceMode = false) {
  const missing: string[] = []
  let cur = path
  while (cur !== dirname(cur)) {
    const existing = await info(cur)
    if (existing) {
      requireValue(existing.isDirectory(), '目录无效或包含符号链接')
      break
    }
    missing.push(cur)
    cur = dirname(cur)
  }
  let createdLeaf = false
  for (let i = missing.length - 1; i >= 0; i--) {
    const seg = missing[i]
    let created = false
    try {
      await mkdir(seg, { mode })
      created = true
      if (i === 0) createdLeaf = true
    } catch (error) {
      if (!codeIs(error, 'EEXIST')) throw error
    }
    const segStat = await lstat(seg)
    requireValue(segStat.isDirectory(), '目录无效或包含符号链接')
    if (created && mode !== 0o700 && (segStat.mode & 0o777) !== mode) {
      await setDirMode(seg, mode)
    }
  }
  const st = await lstat(path)
  requireValue(st.isDirectory(), '目录无效或包含符号链接')
  const uid = process.getuid?.()
  const owned = uid === undefined || st.uid === uid
  if (enforceMode && !owned) requireValue((st.mode & 0o777) === mode, '共享目录权限不符，请由原属主迁移', 403)
  if ((enforceMode || (createdLeaf && mode !== 0o700)) && (st.mode & 0o777) !== mode && (createdLeaf || owned)) {
    await setDirMode(path, mode)
  }
}
export async function directoryEntries(path: string) {
  try {
    return await pinnedDir(path, p => readdir(p, { withFileTypes: true }))
  } catch (error) { if (!codeIs(error, 'ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP')) throw error }
}
export async function entries(path?: string) {
  return path ? await directoryEntries(path) ?? [] : []
}
// Anchor every untrusted directory component on a live Linux directory descriptor.
// Renaming a submission or replacing it with a symlink cannot redirect a later read.
export async function pinnedDir<T>(path: string, fn: (anchored: string, uid: number) => Promise<T>): Promise<T> {
  const handle = await open(path, F.O_RDONLY | F.O_NOFOLLOW | F.O_DIRECTORY)
  try { return await fn('/proc/self/fd/' + handle.fd, (await handle.stat()).uid) }
  finally { await handle.close() }
}
export async function readText(path: string, limit = MAX_PACKAGE_BYTES, uid?: number, check?: (st: Stats) => void) {
  const h = await open(path, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK)
  try {
    const st = await h.stat()
    requireValue(st.isFile() && (uid === undefined || (uid === st.uid && st.nlink === 1)), '文件类型或属主无效', 403)
    check?.(st)
    requireValue(st.size <= limit, '文件超出大小限制', 413)
    const bytes = Buffer.alloc(st.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await h.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    requireValue(offset === st.size, '文件已变动，请刷新后重试', 409)
    return decodeText(bytes.subarray(0, offset))
  } finally { await h.close() }
}
export function decodeText(bytes: Buffer) {
  requireValue(!bytes.includes(0), '技能包包含二进制文件')
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  catch { throw new HubError('文件须使用 UTF-8 纯文本') }
}
export async function readJson<T>(path: string, fallback?: T): Promise<T> {
  try { return JSON.parse(await readText(path)) }
  catch (error) {
    if (codeIs(error, 'ENOENT') && fallback !== undefined) return fallback
    if (error instanceof SyntaxError) throw new HubError('保存的记录格式有误')
    throw error
  }
}
export const temporary = (parent: string) => join(parent, '.skill-hub-' + randomUUID())
export async function atomicText(path: string, text: string, mode: number) {
  const tmp = temporary(dirname(path))
  try {
    const file = await open(tmp, 'wx', mode)
    try { await file.writeFile(text); await file.chmod(mode); await file.sync() }
    finally { await file.close() }
    await rename(tmp, path)
  } finally { await rm(tmp, { force: true }) }
}
export type Tree = Map<string, string>
export const MAX_ENTRIES = 1024
export async function readTree(root: string, expectedUid?: number, report?: (file: string, message: string) => void) {
  const files: Tree = new Map()
  let bytes = 0, count = 0
  async function walk(path: string, prefix: string) {
    await pinnedDir(path, async (base, uid) => {
      requireValue(expectedUid === undefined || expectedUid === uid, '提报目录属主不匹配', 403)
      for (const item of await readdir(base, { withFileTypes: true })) {
        const rel = relativeFile(prefix + item.name)
        requireValue(++count <= MAX_ENTRIES && rel.split('/').length <= 32, '技能包含过多文件或目录层次')
        const target = join(base, item.name)
        if (item.isDirectory()) { await walk(target, rel + '/'); continue }
        try {
          requireValue(item.isFile(), '禁止符号链接及特殊文件：' + rel)
          const content = await readText(target, MAX_PACKAGE_BYTES - bytes, expectedUid)
          bytes += Buffer.byteLength(content)
          files.set(rel, content)
        } catch (e) {
          if (!report || !(e instanceof HubError)) throw e
          report(rel, e.message)
        }
      }
    })
  }
  await walk(root, '')
  return files
}
export async function writeTree(root: string, tree: Tree, mode: 0o700 | 0o750 | 0o755 | 0o775) {
  const shared = mode !== 0o700
  const fileMode = mode & 0o664
  await mkdir(root, { mode })
  for (const [path, content] of tree) {
    const target = join(root, relativeFile(path))
    const parts = path.split('/').slice(0, -1)
    let parent = root
    for (const part of parts) {
      parent = join(parent, part)
      await mkdir(parent, { recursive: true, mode })
      if (shared) await chmod(parent, ((await lstat(parent)).mode & 0o2000) | mode)
    }
    await writeFile(target, content, { flag: 'wx', mode: fileMode })
    if (shared) await chmod(target, mode === 0o775 && content.startsWith('#!') ? 0o775 : fileMode)
  }
  if (shared) await chmod(root, ((await lstat(root)).mode & 0o2000) | mode)
}

