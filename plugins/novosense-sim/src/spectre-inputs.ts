import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export interface Dependency {
  path: string
  section?: string
  sha256: string | null
  status: 'ok' | 'missing' | 'unreadable'
}

export interface InputScan {
  // Persisted with the run, so pending work can be checked after a host restart.
  files: { path: string; actual: string; stamp: string }[]
  absent?: string[]
  untracked?: string
}

export function fileStamp(st: BigIntStats) {
  // GNU stat on the worker reports seconds with nine fractional digits.
  // Device numbers are mount-local, so don't compare them across NFS clients.
  const seconds = (ns: bigint) => (ns < 0 ? '-' : '') + String((ns < 0 ? -ns : ns) / 1000000000n) +
    '.' + String((ns < 0 ? -ns : ns) % 1000000000n).padStart(9, '0')
  return [st.ino, st.size, seconds(st.mtimeNs), seconds(st.ctimeNs)].join(':')
}

type Reference = { name: string; section?: string }
const directive = /^((?:\w+_)?include|\.(?:inc(?:lude)?|lib)|[\x60#]include)\b/i
const argument = /^[ \t]+(?:"([^"]+)"|'([^']+)'|([^\s"']+))(?:[ \t]+section[ \t]*=[ \t]*([^\s/]+))?/i

// Keep only a prefix of an unfinished line. A parasitic element list can be
// huge, whereas an include path must fit in a Linux pathname.
function parser() {
  let prefix = '', block = false, comment = false, pending = '', quote = ''
  const tokens = /\/[*\/]|["']/g
  let untracked = false
  const refs = new Map<string, Reference>()
  function append(text: string) {
    if (!prefix) text = text.trimStart()
    if (prefix.length < 65536) prefix += text.slice(0, 65536 - prefix.length)
  }
  function finish() {
    const m = directive.exec(prefix)
    if (m) {
      const value = argument.exec(prefix.slice(m[0].length))
      const name = value && (value[1] ?? value[2] ?? value[3])
      if (!/^(?:ahdl_)?include$/i.test(m[0]) || !name || /[\\$\x60]|^~/.test(name)) untracked = true
      else {
        const section = value?.[4]?.replace(/^["']|["']$/g, '')
        // Detach the short captures from the decoded megabyte chunk.
        const key = JSON.stringify([name, section])
        if (!refs.has(key)) refs.set(key, {
          name: Buffer.from(name).toString(),
          section: section && Buffer.from(section).toString(),
        })
      }
    }
    prefix = ''
    comment = false
    quote = ''
  }
  function fragment(part: string, complete: boolean) {
    if (pending) { part = pending + part; pending = '' }
    let start = 0
    while (start < part.length && !comment) {
      if (block) {
        const end = part.indexOf('*/', start)
        if (end < 0) {
          if (!complete && part.endsWith('*')) pending = '*'
          break
        }
        block = false
        start = end + 2
      } else if (quote) {
        const end = part.indexOf(quote, start)
        if (end < 0) { append(part.slice(start)); break }
        append(part.slice(start, end + 1))
        quote = ''
        start = end + 1
      } else {
        // A leading star comments out the entire SPICE line, including any /*.
        if (!prefix && /^\s*\*/.test(part.slice(start))) {
          comment = true
          break
        }
        tokens.lastIndex = start
        const token = tokens.exec(part)
        if (!token) {
          if (!complete && part.endsWith('/')) pending = '/'
          append(part.slice(start, part.length - pending.length))
          break
        }
        append(part.slice(start, token.index))
        start = tokens.lastIndex
        if (token[0] === '//') comment = true
        else if (token[0] === '/*') {
          append(' ')
          block = true
        } else {
          if (token[0] === '"' || !/\w$/.test(prefix)) quote = token[0]
          append(token[0])
        }
      }
    }
    if (complete) finish()
  }
  return {
    push(text: string) {
      if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n')
      let start = 0
      for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
        fragment(text.slice(start, end), true)
        start = end + 1
      }
      if (start < text.length) fragment(text.slice(start), false)
    },
    end() {
      fragment('', true)
      return { refs: [...refs.values()], untracked: untracked || block }
    },
  }
}

export type CheckDependency = (path: string, actual: string) => void

interface Scanned {
  refs: Reference[]
  untracked: boolean
  sha256: string
  actual: string
  stamp: string
}

async function scanFile(
  path: string,
  buffer: Buffer,
  scanned: Map<string, Scanned>,
  signal?: AbortSignal,
  check?: CheckDependency,
): Promise<Scanned> {
  signal?.throwIfAborted()
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile()) throw Object.assign(Error('不是普通文件 ' + path), { code: 'EINVAL' })
    const actual = await realpath('/proc/self/fd/' + file.fd)
    check?.(path, actual)
    const stamp = fileStamp(before)
    const previous = scanned.get(actual)
    if (previous) {
      if (previous.stamp !== stamp) throw Error('扫描期间文件发生变化 ' + path)
      return previous
    }
    const hash = createHash('sha256')
    const decoder = new StringDecoder('utf8')
    const input = parser()
    let left = Number(before.size)
    while (left > 0) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(buffer, 0, Math.min(left, buffer.length), null)
      if (!bytesRead) throw Error('扫描期间文件被截短 ' + path)
      const bytes = buffer.subarray(0, bytesRead)
      hash.update(bytes)
      input.push(decoder.write(bytes))
      left -= bytesRead
    }
    input.push(decoder.end())
    if (stamp !== fileStamp(await file.stat({ bigint: true })) || await realpath(path) !== actual)
      throw Error('扫描期间文件发生变化 ' + path)
    const result = { ...input.end(), sha256: hash.digest('hex'), actual, stamp }
    scanned.set(actual, result)
    return result
  } finally {
    await file.close()
  }
}

export async function scanDependencies(
  input: string,
  sourceDir: string,
  signal?: AbortSignal,
  check?: CheckDependency,
) {
  const buffer = Buffer.allocUnsafe(1 << 20)
  const scanned = new Map<string, Scanned>()
  const expanded = new Set<string>()
  const absent = new Set<string>()
  const heavyDir = dirname(input)
  const root = await scanFile(input, buffer, scanned, signal)
  if (root.actual !== input) throw Error('网表快照不能是软链接')
  const scan: InputScan = { files: [{ path: input, actual: root.actual, stamp: root.stamp }] }
  if (root.untracked) scan.untracked = input
  const dependencies: Dependency[] = []
  const seen = new Map<string, Dependency>([[input, { path: input, status: 'ok', sha256: root.sha256 }]])
  const recorded = new Set<string>()
  // Per deck only. Queue references, never the text of previously read files.
  const queue = [{ directory: heavyDir, refs: root.refs }]
  expanded.add(JSON.stringify([root.actual, heavyDir]))
  for (const { directory, refs } of queue) {
    for (const { name, section } of refs) {
      signal?.throwIfAborted()
      // Spectre checks the including file's directory, the working directory, then -I.
      const candidates = new Set([directory, heavyDir, sourceDir].map(base => resolve(base, name)))
      let chosen: Dependency | undefined
      for (const path of candidates) {
        let dep = seen.get(path)
        if (!dep) {
          try {
            const child = await scanFile(path, buffer, scanned, signal, check)
            dep = { path, sha256: child.sha256, status: 'ok' }
            scan.files.push({ path, actual: child.actual, stamp: child.stamp })
            if (child.untracked) scan.untracked ??= path
            // File aliases can have different relative include bases. A directory
            // symlink back to the same base must not expand the same tree again.
            if (child.refs.length) {
              const key = JSON.stringify([child.actual, await realpath(dirname(path))])
              if (!expanded.has(key)) {
                expanded.add(key)
                queue.push({ directory: dirname(path), refs: child.refs })
              }
            }
          } catch (error) {
            signal?.throwIfAborted()
            const code = (error as NodeJS.ErrnoException).code
            if (!code) throw error
            dep = { path, sha256: null, status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable' }
          }
          seen.set(path, dep)
        }
        // If no candidate exists, report the user's source location, not
        // the newly allocated scratch directory that will be discarded.
        if (!chosen || (directory === heavyDir && path === resolve(sourceDir, name))) chosen = dep
        if (dep.status !== 'missing') { chosen = dep; break }
        absent.add(path)
      }
      const key = JSON.stringify([chosen!.path, section])
      if (!recorded.has(key)) {
        recorded.add(key)
        dependencies.push({ ...chosen!, section })
      }
    }
  }
  if (absent.size) scan.absent = [...absent]
  return { inputSha: root.sha256, dependencies, scan }
}
