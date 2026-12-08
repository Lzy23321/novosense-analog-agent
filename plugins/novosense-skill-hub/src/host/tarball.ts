import { gzipSync, gunzipSync } from 'node:zlib'
import { MAX_PACKAGE_BYTES } from '../shared/constants'
import { decodeText, HubError, MAX_ENTRIES, relativeFile, requireValue, type Tree } from './files'

const block = 512
const maxTar = MAX_PACKAGE_BYTES + MAX_ENTRIES * 1024 + 20 * block
const padded = (length: number) => Math.ceil(length / block) * block
function checksum(header: Buffer) {
  let sum = 0
  for (let i = 0; i < block; i++) sum += i >= 148 && i < 156 ? 32 : header[i]
  return sum
}
function stringField(header: Buffer, at: number, length: number) {
  const bytes = header.subarray(at, at + length)
  const end = bytes.indexOf(0)
  requireValue(end < 0 || bytes.subarray(end).every(c => c === 0), '归档字段格式有误')
  return decodeText(end < 0 ? bytes : bytes.subarray(0, end))
}
function octal(header: Buffer, start: number, length: number) {
  const value = header.toString('ascii', start, start + length)
  requireValue(/^ *[0-7]+[\0 ]*$/.test(value), '归档数字字段有误')
  return parseInt(value.trim(), 8)
}
function splitName(path: string) {
  if (Buffer.byteLength(path) <= 100) return ['', path]
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
    const prefix = path.slice(0, at), name = path.slice(at + 1)
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return [prefix, name]
  }
  throw new HubError('路径太长，无法写入标准 ustar 包')
}
export function pack(tree: Tree) {
  requireValue(tree.size <= MAX_ENTRIES && tree.has('SKILL.md'), '技能包缺少入口或文件过多')
  const chunks: Buffer[] = []
  let total = 0
  for (const [path, text] of tree) {
    const [prefix, name] = splitName(relativeFile(path))
    const data = Buffer.from(text)
    decodeText(data)
    total += data.length
    requireValue(total <= MAX_PACKAGE_BYTES, '技能包超过大小限制', 413)
    const h = Buffer.alloc(block)
    h.write(name)
    h.write('0000644\0', 100)
    h.write('0000000\0', 108)
    h.write('0000000\0', 116)
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124)
    h.write('00000000000\0', 136)
    h.write('0', 156)
    h.write('ustar\0' + '00', 257)
    h.write(prefix, 345)
    h.write(checksum(h).toString(8).padStart(6, '0') + '\0 ', 148)
    chunks.push(h, data, Buffer.alloc(padded(data.length) - data.length))
  }
  chunks.push(Buffer.alloc(2 * block))
  const result = gzipSync(Buffer.concat(chunks))
  requireValue(result.length <= MAX_PACKAGE_BYTES, '压缩包超过大小限制', 413)
  return result
}
export function unpack(base64: string): Tree {
  requireValue(typeof base64 === 'string' && base64.length <= Math.ceil(MAX_PACKAGE_BYTES / 3) * 4, '压缩包超过大小限制', 413)
  requireValue(base64.length > 0 && base64.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(base64), '压缩包的 base64 格式有误')
  const compressed = Buffer.from(base64, 'base64')
  requireValue(compressed.length <= MAX_PACKAGE_BYTES, '压缩包超过大小限制', 413)
  let tar: Buffer
  try { tar = gunzipSync(compressed, { maxOutputLength: maxTar }) }
  catch { throw new HubError('gzip 数据损坏或解压后超过限制') }
  const files: Tree = new Map(), seen = new Set<string>(), dirs = new Set<string>()
  let offset = 0, total = 0, ended = false
  while (offset + block <= tar.length) {
    const h = tar.subarray(offset, offset + block)
    if (h.every(byte => byte === 0)) {
      requireValue(tar.length - offset >= 2 * block && tar.subarray(offset).every(byte => byte === 0), 'tar 结束块有误')
      ended = true; break
    }
    requireValue(h.toString('ascii', 257, 265) === 'ustar\0' + '00', '须使用 POSIX ustar 归档')
    requireValue(checksum(h) === octal(h, 148, 8), 'tar 校验未通过')
    const size = octal(h, 124, 12)
    const type = h[156]
    requireValue(type === 0 || type === 48 || type === 53, '仅允许普通文件和目录，禁止链接与特殊条目')
    const directory = type === 53
    let name = [stringField(h, 345, 155), stringField(h, 0, 100)].filter(Boolean).join('/')
    if (directory && name.endsWith('/')) name = name.slice(0, -1)
    if (name.startsWith('./')) name = name.slice(2)
    offset += block
    requireValue(offset + padded(size) <= tar.length && (!directory || size === 0), 'tar 条目长度无效')
    if (name === '.' && directory) continue
    relativeFile(name)
    requireValue(!seen.has(name) && seen.size < MAX_ENTRIES && name.split('/').length <= 32, '包内路径重复或条目过多')
    const segments = name.split('/')
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join('/')
      requireValue(!files.has(parent), '目录与文件路径冲突')
      dirs.add(parent)
    }
    requireValue(directory || !dirs.has(name), '目录与文件路径冲突')
    seen.add(name)
    if (directory) dirs.add(name)
    else {
      total += size
      requireValue(total <= MAX_PACKAGE_BYTES, '解压后超过大小限制', 413)
      files.set(name, decodeText(tar.subarray(offset, offset + size)))
    }
    offset += padded(size)
  }
  requireValue(ended && tar.length % block === 0, 'tar 文件不完整')
  if (files.has('SKILL.md')) return files
  const prefix = [...files.keys()][0]?.split('/')[0] + '/'
  requireValue(files.has(prefix + 'SKILL.md') && [...files.keys()].every(p => p.startsWith(prefix)), '技能包必须有唯一的 SKILL.md 入口')
  return new Map([...files].map(([p, value]) => [p.slice(prefix.length), value]))
}

