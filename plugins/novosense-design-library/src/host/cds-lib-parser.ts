import { constants } from 'node:fs'
import { access, open, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { LibraryEntry, ParseWarning } from '../shared/types.ts'
import { containsPath, fsErrorCode, isMissing, withDeadline } from './fs-boundary.ts'

export interface ParseOptions {
  workspaceRoot: string
  envOverrides?: Record<string, string>
  processEnv?: NodeJS.ProcessEnv
  pinnedLibraries?: readonly string[]
  signal?: AbortSignal
}

export interface ParseResult {
  libraries: LibraryEntry[]
  warnings: ParseWarning[]
  unresolvedEnvVars: string[]
  /** Both source files and missing include candidates affect the catalog. */
  sourcePaths: string[]
}

const variables = /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g
const sensitiveHostEnv = /^(?:DSH_.*|NOVOSENSE_GATEWAY_KEY|.*(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD))/i
const maxFileBytes = 4 * 1024 * 1024
const maxIncludes = 512

/** Tokenize without shell interpretation. A comment is allowed after a token or at line start. */
function tokenize(line: string): string[] | undefined {
  const tokens: string[] = []
  const token = /"(?:\\["\\]|[^"])*"|'(?:\\['\\]|[^'])*'|[^\s"'#]+/y
  let at = 0
  while (at < line.length) {
    if (/\s/.test(line[at])) {
      at++
      continue
    }
    if (line[at] === '#' || line.startsWith('--', at)) break
    token.lastIndex = at
    const match = token.exec(line)
    if (!match) return undefined
    const raw = match[0]
    const quoted = raw.startsWith('"') || raw.startsWith("'")
    tokens.push(quoted ? raw.slice(1, -1).replace(/\\(['"\\])/g, '$1') : raw)
    at = token.lastIndex
    if (at < line.length && /["']/.test(line[at])) return undefined
  }
  return tokens
}

function* logicalLines(contents: string): Generator<{ text: string; line: number }> {
  let pending = ''
  let start = 1
  let quote: string | undefined
  for (const [index, raw] of contents.split(/\r?\n/).entries()) {
    let end = raw.length
    for (let at = 0; at < raw.length; at++) {
      const char = raw[at]
      if (char === '\\' && quote && /['"\\]/.test(raw[at + 1] ?? '')) {
        at++
      } else if (char === quote) {
        quote = undefined
      } else if (!quote && (char === '"' || char === "'")) {
        quote = char
      } else if (!quote && (char === '#' || (raw.startsWith('--', at) && (at === 0 || /\s/.test(raw[at - 1]))))) {
        end = at
        break
      }
    }
    const line = raw.slice(0, end).trimEnd()
    if (line.endsWith('\\') && !line.endsWith('\\\\')) {
      pending += line.slice(0, -1)
      continue
    }
    yield { text: pending + line, line: start }
    pending = ''
    quote = undefined
    start = index + 2
  }
  if (pending) yield { text: pending + '\\', line: start }
}

export async function parseCdsLib(cdsLibPath: string, options: ParseOptions): Promise<ParseResult> {
  return withDeadline(5_000, options.signal, async signal => {
    const root = await realpath(options.workspaceRoot)
    const primary = resolve(cdsLibPath)
    const active = new Set<string>()
    const sourcePaths = new Set<string>()
    const unresolved = new Set<string>()
    const warnings: ParseWarning[] = []
    const libraries = new Map<string, LibraryEntry>()
    const display = new Map<string, boolean>()
    const pinned = new Set(options.pinnedLibraries)
    let includeCount = 0

    const env = options.processEnv ?? process.env

    function expand(raw: string, file: string, line: number): { path: string; missing: boolean } {
      let missing = false
      const path = raw.replace(variables, (whole: string, braced: string | undefined, plain: string | undefined) => {
        const variable = braced ?? plain!
        if (options.envOverrides && Object.hasOwn(options.envOverrides, variable)) return options.envOverrides[variable]
        if (!sensitiveHostEnv.test(variable) && Object.hasOwn(env, variable) && env[variable] !== undefined) return env[variable]
        unresolved.add(variable)
        missing = true
        warnings.push({ code: 'missing_env', message: 'Environment variable ' + variable + ' is not set', file, line, variable })
        return whole
      })
      // Normalizing '..' across an unresolved variable can hide which segment is missing.
      const absolute = missing ? (isAbsolute(path) ? path : dirname(file) + '/' + path) : resolve(dirname(file), path)
      return { path: absolute, missing }
    }

    async function define(name: string, rawPath: string, via: LibraryEntry['definedVia'], file: string, line: number, direct: boolean) {
      const expanded = expand(rawPath, file, line)
      let path = expanded.path
      let unavailableReason: string | undefined
      if (expanded.missing) {
        unavailableReason = 'Library path contains an unresolved environment variable'
      } else {
        try {
          path = await realpath(path)
          if (!(await stat(path)).isDirectory()) unavailableReason = 'Library path is not a directory'
          else await access(path, constants.R_OK | constants.X_OK)
        } catch (error) {
          unavailableReason = isMissing(error) ? 'Library directory does not exist' :
            'Library directory cannot be opened (' + (fsErrorCode(error) ?? 'unknown error') + ')'
        }
      }
      signal.throwIfAborted()
      if (!expanded.missing) sourcePaths.add(expanded.path)
      // Cadence accepts the last reachable definition. A missing SOFTDEFINE
      // leaves an existing definition intact, while still surfacing a
      // standalone unavailable library in the catalog.
      if (via === 'SOFTDEFINE' && unavailableReason && libraries.has(name)) return
      libraries.set(name, {
        name, path, rawPath, group: direct && containsPath(root, path) ? 'design' : 'reference',
        invisible: display.get(name) ?? false, pinned: pinned.has(name), available: unavailableReason === undefined,
        ...(unavailableReason ? { unavailableReason } : {}), sourceFile: file, definedVia: via,
      })
    }

    async function visit(requested: string, parent?: { file: string; line: number; soft: boolean }): Promise<void> {
      signal.throwIfAborted()
      if (includeCount++ >= maxIncludes || active.size >= 64) {
        warnings.push({ code: 'syntax', message: 'cds.lib include limit reached', file: parent?.file ?? requested, line: parent?.line })
        return
      }
      sourcePaths.add(requested)
      let file: string
      let contents: string
      try {
        file = await realpath(requested)
        if (active.has(file)) {
          warnings.push({ code: 'cycle', message: 'Include cycle: ' + file, file: parent?.file ?? file, line: parent?.line })
          return
        }
        // Refuse pipes/devices before reading, including paths in included files.
        const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
        try {
          const info = await handle.stat({ bigint: true })
          if (!info.isFile() || info.size > maxFileBytes) throw new Error('Expected a regular cds.lib file up to 4 MiB')
          const buffer = Buffer.alloc(Number(info.size) + 1)
          let length = 0
          while (length < buffer.length) {
            signal.throwIfAborted()
            const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
            if (!bytesRead) break
            length += bytesRead
          }
          if (length !== Number(info.size) || (await handle.stat({ bigint: true })).ctimeNs !== info.ctimeNs) {
            throw new Error('cds.lib changed while reading')
          }
          contents = buffer.toString('utf8', 0, length).replace(/^\uFEFF/, '')
        } finally {
          await handle.close()
        }
      } catch (error) {
        if (!isMissing(error) || !parent?.soft) {
          warnings.push({
            code: isMissing(error) && parent ? 'missing_include' : 'unreadable',
            message: 'Cannot open cds.lib: ' + requested + ' (' + (fsErrorCode(error) ?? (error as Error).message) + ')',
            file: parent?.file ?? requested, line: parent?.line,
          })
        }
        return
      }
      sourcePaths.add(file)
      active.add(file)
      try {
        for (const { text, line } of logicalLines(contents)) {
          signal.throwIfAborted()
          const words = tokenize(text)
          const directive = words?.[0]?.toUpperCase()
          if (words?.length === 0) continue
          if (words?.length === 2 && words[1] && (directive === 'INCLUDE' || directive === 'SOFTINCLUDE')) {
            const expanded = expand(words[1], file, line)
            if (!expanded.missing) await visit(expanded.path, { file, line, soft: directive === 'SOFTINCLUDE' })
          } else if (words?.length === 3 && words[1] && words[2] && (directive === 'DEFINE' || directive === 'SOFTDEFINE')) {
            await define(words[1], words[2], directive, file, line, parent === undefined)
          } else if (words?.length === 2 && words[1] && directive === 'UNDEFINE') {
            libraries.delete(words[1])
            display.delete(words[1])
          } else if (words?.length === 4 && words[1] && directive === 'ASSIGN' && words[2].toUpperCase() === 'DISPLAY' &&
            /^(?:invisible|visible)$/i.test(words[3])) {
            const invisible = words[3].toLowerCase() === 'invisible'
            display.set(words[1], invisible)
            const library = libraries.get(words[1])
            if (library) library.invisible = invisible
          } else if (!words || ['INCLUDE', 'SOFTINCLUDE', 'DEFINE', 'SOFTDEFINE', 'UNDEFINE'].includes(directive ?? '') ||
            (directive === 'ASSIGN' && (!words[2] || words[2].toUpperCase() === 'DISPLAY'))) {
            warnings.push({ code: 'syntax', message: 'Invalid cds.lib directive: ' + (directive ?? 'unclosed quote'), file, line })
          }
          // Other Cadence directives (e.g. comments/properties via ASSIGN) have no catalog effect.
        }
      } finally {
        active.delete(file)
      }
    }

    await visit(primary)
    return { libraries: [...libraries.values()], warnings, unresolvedEnvVars: [...unresolved].sort(), sourcePaths: [...sourcePaths] }
  })
}
