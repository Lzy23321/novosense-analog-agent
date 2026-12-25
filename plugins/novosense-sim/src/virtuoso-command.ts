import { normalize } from 'node:path'

const DIRECT_VIRTUOSO_BINS = new Set(['virtuoso', 'icfb', 'layoutPlus'])

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'while', 'until', 'for', 'in', '!', '{', '}',
])

const INFO_ONLY_FLAGS = new Set(['-W', '-V', '-version', '--version', '-help', '-h', '--help'])

const WRAPPER_SKIP_ONE_ARG: Record<string, Set<string>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  exec: new Set(['-a']),
  'xvfb-run': new Set(['-e', '--error-file', '-f', '--auth-file', '-n', '--server-num', '-p', '--xauth-protocol', '-s', '--server-args', '-w', '--wait']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
}

const TRANSPARENT_WRAPPERS = new Set([
  'env', 'nohup', 'nice', 'timeout', 'stdbuf', 'command', 'exec', 'time', 'setsid', 'xvfb-run',
])

const RAW_VIRTUOSO_MENTION = /\b(?:virtuoso|icfb|layoutPlus)\b|\/(?:virtuoso|icfb|layoutPlus)(?:[^A-Za-z0-9_-]|$)/

export interface DirectVirtuosoMatch {
  readonly matched: true
  readonly executable: string
  readonly segment: string
}

export type DirectVirtuosoDetection = DirectVirtuosoMatch | { readonly matched: false }

export interface ParsedSegment {
  tokens: string[]
  raw: string
  stdin?: string
  stdinFile?: string
  stdout?: string
  stdoutAppend?: boolean
  pipedToNext?: boolean
  substitutions: string[]
  isCasePattern?: boolean
}

function substitutionEnd(code: string, start: number, backtick: boolean): number {
  let quote = ''
  let level = 1
  for (let i = start; i < code.length; i++) {
    const ch = code[i]
    if (ch === '\\' && quote !== "'") { i++; continue }
    if (backtick && ch === '\x60') return i
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === "'" || ch === '"' || ch === '\x60') quote = ch
    else if (ch === '(') level++
    else if (ch === ')' && --level === 0) return i
  }
  return code.length
}

export function parseShellSegments(command: string): ParsedSegment[] {
  const segments: ParsedSegment[] = []
  let segment: ParsedSegment = { tokens: [], raw: '', substitutions: [] }
  let redirect: string | undefined
  let current = ''
  let inToken = false
  let segStart = 0
  let inSingle = false
  let inDouble = false
  let caseDepth = 0
  let expectingCaseIn = false
  let inCasePattern = false
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean; target: ParsedSegment }> = []

  const pushToken = (): void => {
    if (inToken) {
      if (redirect === '>' || redirect === '>>' || redirect === '>|') { segment.stdout = current; segment.stdoutAppend = redirect === '>>' }
      else if (redirect === '<') segment.stdinFile = current
      else if (redirect === '<<<') segment.stdin = current
      else if (!redirect) {
        if (!inCasePattern && current === 'case' && segment.tokens.length === 0) {
          caseDepth += 1
          expectingCaseIn = true
        } else if (expectingCaseIn && current === 'in') {
          expectingCaseIn = false
          inCasePattern = true
        } else if (caseDepth > 0 && current === 'esac' && segment.tokens.length === 0) {
          caseDepth -= 1
          inCasePattern = false
          expectingCaseIn = false
        }
        segment.tokens.push(current)
      }
      redirect = undefined
      current = ''
      inToken = false
    }
  }

  const pushSegment = (endIdx: number, piped = false, casePatternEnd = false): void => {
    pushToken()
    if (segment.tokens.length || segment.substitutions.length) {
      segment.raw = command.slice(segStart, endIdx).trim()
      if (piped) segment.pipedToNext = true
      if (inCasePattern || casePatternEnd) segment.isCasePattern = true
      segments.push(segment)
    }
    redirect = undefined
    segment = { tokens: [], raw: '', substitutions: [] }
    segStart = endIdx + 1
  }

  let i = 0
  while (i < command.length) {
    const ch = command[i]!
    const next = i + 1 < command.length ? command[i + 1] : ''

    if (inSingle) {
      if (ch === '\'') inSingle = false
      else current += ch
      i += 1
      continue
    }

    if ((ch === '$' && next === '(') || ch === '\x60') {
      const start = i + (ch === '$' ? 2 : 1)
      const end = substitutionEnd(command, start, ch === '\x60')
      segment.substitutions.push(command.slice(start, end))
      current += '\0'
      inToken = true
      i = end + 1
      continue
    }

    if (inDouble) {
      if (ch === '\\' && i + 1 < command.length) {
        current += command[i + 1]!
        i += 2
        continue
      }
      if (ch === '"') inDouble = false
      else current += ch
      i += 1
      continue
    }

    if (ch === '\\' && i + 1 < command.length) {
      if (next === '\n') {
        i += 2
        continue
      }
      inToken = true
      current += next
      i += 2
      continue
    }

    if (ch === '\'') {
      inSingle = true
      inToken = true
      i += 1
      continue
    }

    if (ch === '"') {
      inDouble = true
      inToken = true
      i += 1
      continue
    }

    if (ch === '#' && !inToken) {
      while (i < command.length && command[i] !== '\n') i += 1
      continue
    }

    if (ch === '<' || ch === '>' || (ch === '&' && next === '>')) {
      const fd = inToken && /^\d+$/.test(current) ? current : ''
      if (fd) { inToken = false; current = '' }
      pushToken()
      const op = command.startsWith('<<<', i) ? '<<<'
        : ['>>', '<<', '>&', '<&', '&>', '>|', '<>'].includes(command.slice(i, i + 2)) ? command.slice(i, i + 2) : ch
      if (op !== '<<') {
        redirect = fd && fd !== '1' && fd !== '0' ? 'skip' : op
        i += op.length
        continue
      }
      i += 2
      let stripTabs = false
      if (command[i] === '-') {
        stripTabs = true
        i += 1
      }
      while (i < command.length && (command[i] === ' ' || command[i] === '\t')) i += 1
      let delim = ''
      let quoteChar = ''
      while (i < command.length) {
        const c = command[i]!
        if (quoteChar) {
          if (c === quoteChar) {
            quoteChar = ''
            i += 1
            continue
          }
          delim += c
          i += 1
          continue
        }
        if (c === '\'' || c === '"') {
          quoteChar = c
          i += 1
          continue
        }
        if (c === '\\' && i + 1 < command.length) {
          delim += command[i + 1]!
          i += 2
          continue
        }
        if (/[\s;&|()<>]/.test(c)) break
        delim += c
        i += 1
      }
      if (delim) pendingHeredocs.push({ delimiter: delim, stripTabs, target: segment })
      continue
    }

    if (ch === '\n') {
      pushSegment(i)
      i += 1
      for (const hd of pendingHeredocs) {
        const start = i
        while (i < command.length) {
          const lineStart = i
          const lineEnd = command.indexOf('\n', i)
          const rawLine = lineEnd === -1 ? command.slice(i) : command.slice(i, lineEnd)
          const normalized = (hd.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine).replace(/\r$/, '')
          i = lineEnd === -1 ? command.length : lineEnd + 1
          if (normalized === hd.delimiter) {
            hd.target.stdin = command.slice(start, lineStart)
            break
          }
        }
      }
      pendingHeredocs.length = 0
      segStart = i
      continue
    }

    if (ch === ';' && next === ';') {
      pushSegment(i)
      if (caseDepth > 0) inCasePattern = true
      i += 2
      segStart = i
      continue
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      pushSegment(i)
      i += 2
      segStart = i
      continue
    }

    if (ch === ')') {
      const wasCasePattern = inCasePattern
      pushSegment(i, false, wasCasePattern)
      if (wasCasePattern) inCasePattern = false
      i += 1
      segStart = i
      continue
    }

    if (ch === '|') {
      pushSegment(i, !inCasePattern)
      i += 1
      segStart = i
      continue
    }

    if (ch === ';' || ch === '&' || ch === '(') {
      pushSegment(i)
      i += 1
      segStart = i
      continue
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pushToken()
      i += 1
      continue
    }

    inToken = true
    current += ch
    i += 1
  }

  pushSegment(command.length)
  return segments
}

export function unwrapCommandTokens(tokens: readonly string[]): readonly string[] {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]!
    if (SHELL_KEYWORDS.has(tok) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1
      continue
    }
    if (tok === 'function' && idx + 1 < tokens.length) {
      idx += 2
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*\(\)$/.test(tok)) {
      idx += 1
      continue
    }
    const base = tok.split('/').pop() ?? tok
    if (!TRANSPARENT_WRAPPERS.has(base)) break

    idx += 1
    const skipArgFlags = WRAPPER_SKIP_ONE_ARG[base]
    while (idx < tokens.length) {
      const opt = tokens[idx]!
      if (base === 'command' && (opt === '-v' || opt === '-V')) return []
      if (opt === '--') {
        idx += 1
        break
      }
      if (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) {
        idx += 1
        continue
      }
      if (opt.startsWith('-') && opt.length > 1) {
        idx += 1
        if (skipArgFlags?.has(opt) && idx < tokens.length) idx += 1
        continue
      }
      break
    }
    if (base === 'timeout' && idx < tokens.length) {
      idx += 1
    }
  }
  return tokens.slice(idx)
}

const SHELLS = new Set(['bash', 'sh', 'csh', 'tcsh', 'zsh', 'ksh', 'dash'])
const MAX_DEPTH = 8
const MAX_CHARS = 128 * 1024

const PYTHON_LAUNCH_FUNCS = new Set([
  'Popen', 'run', 'call', 'check_call', 'check_output', 'getoutput', 'getstatusoutput',
  'system', 'popen', 'spawn', 'spawnl', 'spawnle', 'spawnlp', 'spawnlpe',
  'spawnv', 'spawnve', 'spawnvp', 'spawnvpe', 'execl', 'execle', 'execlp',
  'execlpe', 'execv', 'execve', 'execvp', 'execvpe', 'posix_spawn', 'posix_spawnp',
])

const TRIPLE_DOUBLE = '"""'
const TRIPLE_SINGLE = "\x27\x27\x27"

// Linear O(n) Python lexer for literal launch arguments (immune to catastrophic regex backtracking).
function tokenizePython(code: string): string[] {
  const tokens: string[] = []
  const len = code.length
  let i = 0
  while (i < len) {
    const ch = code[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i += 1; continue }
    if (ch === '#') {
      const nl = code.indexOf('\n', i + 1)
      i = nl === -1 ? len : nl + 1
      continue
    }
    let quoteStart = i
    if (/[rRuUbBfF]/.test(ch)) {
      if (i + 1 < len && (code[i + 1] === '"' || code[i + 1] === '\'')) quoteStart = i + 1
      else if (i + 2 < len && /[rRuUbBfF]/.test(code[i + 1]!) && (code[i + 2] === '"' || code[i + 2] === '\'')) quoteStart = i + 2
    }
    if (code[quoteStart] === '"' || code[quoteStart] === '\'') {
      const q = code[quoteStart]!
      const triple = code[quoteStart + 1] === q && code[quoteStart + 2] === q
      const delimLen = triple ? 3 : 1
      let j = quoteStart + delimLen
      let closed = false
      while (j < len) {
        const c = code[j]!
        if (c === '\\') { j += 2; continue }
        if (triple) {
          if (c === q && code[j + 1] === q && code[j + 2] === q) { j += 3; closed = true; break }
        } else if (c === q) {
          j += 1; closed = true; break
        }
        j += 1
      }
      tokens.push(closed ? code.slice(quoteStart, j) : code.slice(quoteStart, len))
      i = closed ? j : len
      continue
    }
    if (/[A-Za-z0-9_]/.test(ch)) {
      let j = i + 1
      while (j < len && /[A-Za-z0-9_]/.test(code[j]!)) j += 1
      tokens.push(code.slice(i, j))
      i = j
      continue
    }
    tokens.push(ch)
    i += 1
  }
  return tokens
}

function* pythonLaunches(code: string): Generator<string | string[]> {
  const tokens = tokenizePython(code)
  const literal = (index: number) => {
    const token = tokens[index]
    if (!token || (token[0] !== '\'' && token[0] !== '"')) return
    const triple = token.startsWith(TRIPLE_DOUBLE) || token.startsWith(TRIPLE_SINGLE)
    const size = triple ? 3 : 1
    if (token.length < size * 2) return
    return token.slice(size, -size).replace(/\\(['"\\])/g, '$1')
  }
  for (let i = 0; i < tokens.length; i++) {
    const fn = tokens[i]!
    if (!PYTHON_LAUNCH_FUNCS.has(fn) || tokens[i + 1] !== '(') continue
    let j = i + 2
    if (['args', 'argv', 'command', 'cmd', 'file', 'path'].includes(tokens[j] ?? '') && tokens[j + 1] === '=') j += 2
    if (tokens[j] === '[' || tokens[j] === '(') {
      const argv: string[] = []
      for (j++; j < tokens.length; j += 2) {
        const value = literal(j)
        if (value === undefined || ![',', ']', ')'].includes(tokens[j + 1] ?? '')) break
        argv.push(value)
        if (tokens[j + 1] !== ',') break
      }
      if (argv.length) yield argv
    } else {
      const value = literal(j)
      if (value !== undefined && [',', ')'].includes(tokens[j + 1] ?? '')) yield value
    }
  }
}

export function interpreterInput(args: string[], stdin: string | undefined, python: boolean, files: Map<string, string>) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-') return stdin
    if (arg === '--') return args[i + 1] ? files.get(normalize(args[i + 1]!)) : stdin
    if (!arg.startsWith('-')) return files.get(normalize(arg))
    if (!python && /^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg)) return
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) return args[i + 1]
    if (python && arg === '-m') return
    if (python ? ['-X', '-W'].includes(arg) : ['-o', '-O'].includes(arg)) i++
  }
  return stdin
}

function producedStdout(executable: string, args: string[], stdin: string | undefined, files: Map<string, string>): string | undefined {
  if (executable === 'cat') {
    if (stdin !== undefined) return stdin
    const first = args.find(a => !a.startsWith('-'))
    return first ? files.get(normalize(first)) : undefined
  }
  if (executable === 'tee') return stdin
  if (executable === 'echo') {
    let idx = 0
    while (idx < args.length && /^-[neE]+$/.test(args[idx]!)) idx += 1
    return args.slice(idx).join(' ') + '\n'
  }
  if (executable === 'printf') {
    if (!args.length) return undefined
    const [fmt, ...rest] = args
    if (rest.length && (fmt === '%s' || fmt === '%s\\n' || fmt === '%s\n')) return rest.join(' ') + '\n'
    return args.join(' ').replace(/\\n/g, '\n')
  }
  return undefined
}

function resolvesVirtuosoViaLookup(sub: string): string | undefined {
  const inner = parseShellSegments(sub)
  for (const s of inner) {
    const tokens = s.tokens
    if (!tokens.length) continue
    const head = tokens[0]!.split('/').at(-1)!
    let target: string | undefined
    if (head === 'which') target = tokens.slice(1).find(t => !t.startsWith('-'))
    else if (head === 'command' && tokens.some(t => t === '-v' || t === '-V')) target = tokens.slice(1).find(t => !t.startsWith('-'))
    else if (head === 'type') target = tokens.slice(1).find(t => !t.startsWith('-'))
    const base = target?.split('/').at(-1)
    if (base && DIRECT_VIRTUOSO_BINS.has(base)) return base
  }
  return undefined
}

export function detectDirectVirtuosoCommand(command: string): DirectVirtuosoDetection {
  const rawMentionsVirtuoso = RAW_VIRTUOSO_MENTION.test(command)
  if (command.length > MAX_CHARS) {
    return rawMentionsVirtuoso
      ? { matched: true, executable: 'virtuoso', segment: '(command exceeds inspection limit)' }
      : { matched: false }
  }
  if (!rawMentionsVirtuoso && !/['"\\]/.test(command)) return { matched: false }

  let remaining = MAX_CHARS * (MAX_DEPTH + 1)
  let limitHit = false

  function inspect(input: string | string[], depth: number): DirectVirtuosoMatch | undefined {
    if (depth > MAX_DEPTH || remaining <= 0) {
      limitHit = true
      return
    }
    const raw = typeof input === 'string' ? input : input.join(' ')
    remaining -= raw.length
    if (remaining < 0) {
      limitHit = true
      return
    }
    if (!raw) return
    const segments: ParsedSegment[] = typeof input === 'string' ? parseShellSegments(raw)
      : [{ tokens: input, raw, substitutions: [] }]
    const files = new Map<string, string>()
    let pipedStdin: string | undefined

    for (const seg of segments) {
      const inheritedStdin = pipedStdin
      pipedStdin = undefined
      for (const nested of seg.substitutions) {
        const hit = inspect(nested, depth + 1)
        if (hit) return hit
      }
      if (seg.isCasePattern) continue

      const effectiveStdin = seg.stdin
        ?? (seg.stdinFile && !seg.stdinFile.includes('\0') ? files.get(normalize(seg.stdinFile)) : undefined)
        ?? inheritedStdin

      const [bin, ...args] = unwrapCommandTokens(seg.tokens)
      if (!bin) continue

      if (bin === '\0' && seg.substitutions.length) {
        const resolved = resolvesVirtuosoViaLookup(seg.substitutions[0]!)
        if (resolved && !(args.length && args.every(arg => INFO_ONLY_FLAGS.has(arg)))) {
          return { matched: true, executable: resolved, segment: seg.raw.replace(/\s+/g, ' ').trim() }
        }
      }

      const executable = bin.split('/').at(-1)!
      if (DIRECT_VIRTUOSO_BINS.has(executable)) {
        if (args.length && args.every(arg => INFO_ONLY_FLAGS.has(arg))) continue
        return { matched: true, executable, segment: seg.raw.replace(/\s+/g, ' ').trim() }
      }

      const outText = producedStdout(executable, args, effectiveStdin, files)
      if (seg.stdout && !seg.stdout.includes('\0')) {
        const path = normalize(seg.stdout)
        if (outText !== undefined) {
          files.set(path, seg.stdoutAppend ? (files.get(path) ?? '') + outText : outText)
        } else if (files.has(path)) {
          limitHit = true
        }
      }
      if (executable === 'tee') {
        const teeAppend = args.some(a => a === '-a' || a === '--append')
        for (const arg of args) {
          if (arg.startsWith('-') || arg.includes('\0')) continue
          const path = normalize(arg)
          if (outText !== undefined) files.set(path, teeAppend ? (files.get(path) ?? '') + outText : outText)
          else if (files.has(path)) limitHit = true
        }
      }
      if (seg.pipedToNext) pipedStdin = outText

      let nested: string | undefined
      let python = false
      if (SHELLS.has(executable)) nested = interpreterInput(args, effectiveStdin, false, files)
      else if (executable === 'source' || executable === '.') {
        const target = args.find(a => a !== '--' && !a.startsWith('-'))
        nested = target && !target.includes('\0') ? files.get(normalize(target)) : undefined
      } else if (executable === 'eval') nested = args.slice(args[0] === '--' ? 1 : 0).join(' ')
      else if (executable === 'script') {
        const index = args.findIndex(arg => /^-[a-zA-Z]*c$/.test(arg) || arg === '--command')
        nested = index >= 0 ? args[index + 1] : args.find(arg => arg.startsWith('--command='))?.slice(10)
      } else if (/^python(?:3(?:\.\d+)?)?$/.test(executable)) {
        nested = interpreterInput(args, effectiveStdin, true, files)
        python = true
      } else if (bin.includes('/')) {
        nested = files.get(normalize(bin))
        python = !!nested && /^#![^\n]*\bpython[\d.]*\b/.test(nested)
      }
      if (!nested) continue
      if (depth >= MAX_DEPTH || nested.length > remaining) {
        limitHit = true
        continue
      }
      if (python) {
        remaining -= nested.length
        for (const launch of pythonLaunches(nested)) {
          const hit = inspect(launch, depth + 1)
          if (hit) return hit
        }
      } else {
        const hit = inspect(nested, depth + 1)
        if (hit) return hit
      }
    }
  }

  const found = inspect(command, 0)
  if (found) return found
  if (limitHit && rawMentionsVirtuoso) {
    return { matched: true, executable: 'virtuoso', segment: '(inspection budget exceeded)' }
  }
  return { matched: false }
}
