import { lstatSync, readdirSync, realpathSync } from 'node:fs'
﻿import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { PreToolDecision, ToolGuardDenial } from '@deepseek-ai/dsh-tools'
import {
  inspectCdslckFile,
  inspectCdslckFileSync,
  isCdslckFilename,
  isPathWithinRoots,
  isPathWithinRootsSync,
  scanDirectoryCdslcks,
  scanDirectoryCdslcksSync,
  type CdslckInspection,
  type CdslckScanOptions,
  type CdslckStatus,
} from './cdslck.ts'

export const CDSLCK_MUTATION_DENIED_CODE = 'CDSLCK_MUTATION_DENIED'

export type CdslckActionKind =
  | 'delete_lock'
  | 'overwrite_lock'
  | 'move_lock'
  | 'recursive_dir_mutation'
  | 'find_delete'
  | 'xargs_delete'
  | 'dynamic_script_mutation'

export interface CdslckCommandAction {
  readonly kind: CdslckActionKind
  readonly target?: string
  readonly targetsCdslck: boolean
  readonly isGlob?: boolean
  readonly unresolved?: boolean
  readonly unresolvedReason?: string
  readonly workdirOffset?: string
  readonly workdirUnresolved?: boolean
  readonly segment: string
}

export interface CdslckCommandAnalysis {
  readonly risk: 'none' | 'inspect_required' | 'high_risk'
  readonly actions: readonly CdslckCommandAction[]
}

export interface CdslckBlockedTarget {
  readonly path: string
  readonly status: CdslckStatus | 'unresolved' | 'outside_workspace' | 'truncated'
  readonly pid?: number
  readonly host?: string
  readonly user?: string
  readonly reason: string
}

export type CdslckCommandDecision =
  | {
      readonly allowed: true
      readonly risk: 'none' | 'verified_safe'
      readonly checkedLocks: readonly CdslckInspection[]
    }
  | {
      readonly allowed: false
      readonly code: typeof CDSLCK_MUTATION_DENIED_CODE
      readonly reason: string
      readonly blockedTargets: readonly CdslckBlockedTarget[]
      readonly checkedLocks: readonly CdslckInspection[]
    }

export interface CdslckCommandEvalOptions extends CdslckScanOptions {
  readonly effectiveWorkdir: string
  readonly allowedRoots: readonly string[]
}

export interface CdslckCommandSyncOptions {
  readonly effectiveWorkdir?: string
  readonly allowedRoots?: readonly string[]
}

interface ShellToken {
  readonly text: string
  readonly hasVarOrSubshell: boolean
  readonly hasUnquotedGlob: boolean
}

interface ParsedSegment {
  tokens: ShellToken[]
  outputRedirects: ShellToken[]
  substitutions: string[]
  heredocStdin?: string
  pipedToNext: boolean
  raw: string
}

const MAX_COMMAND_CHARS = 32_768
const MAX_PARSE_DEPTH = 4
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// Fast-path prefilter: commands that neither mention cdslck nor any mutation/wrapper/redirect/script verb exit with zero I/O.
const FAST_PATH_PREFILTER = /cdslck|['"\\]|>|\b(?:rm|unlink|mv|cp|install|ln|truncate|tee|dd|find|xargs|sed|perl|python\d*(?:\.\d+)*|node|ruby|sh|bash|zsh|dash|ksh|eval|exec|source)\b/i

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'while', 'until', 'for', 'in', '!', '{', '}',
])

const TRANSPARENT_WRAPPERS = new Set([
  'env', 'nohup', 'nice', 'timeout', 'stdbuf', 'command', 'exec', 'time', 'setsid', 'sudo', 'doas', 'ionice',
])

const WRAPPER_SKIP_ONE_ARG: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  exec: new Set(['-a']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
  sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U']),
  ionice: new Set(['-c', '-n', '-p']),
}

const SHELL_BINS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh'])
const MUTATOR_BINS = new Set(['rm', 'unlink', 'mv', 'truncate', 'tee', 'dd', 'cp', 'install', 'ln', 'sh', 'bash', 'dash', 'zsh', 'python', 'python3', 'perl', 'node'])
const READ_ONLY_BINS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'awk', 'stat', 'file', 'wc',
  'readlink', 'realpath', 'echo', 'printf', 'rsync', 'diff', 'cmp', 'md5sum', 'sha256sum', 'basename', 'dirname',
])

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function globToRegExp(glob: string): { test(value: string): boolean } {
  let out = '^'
  let i = 0
  while (i < glob.length) {
    const ch = glob[i]!
    if (ch === '\\' && i + 1 < glob.length) {
      out += glob[i + 1]!.replace(/[.+^${}()|[\]\\]/g, '\\$&')
      i += 2
      continue
    }
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
        } else {
          out += '.*'
          i += 2
        }
      } else {
        out += '[^/]*'
        i += 1
      }
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      i += 1
      continue
    }
    if (ch === '[') {
      let close = i + 1
      if (close < glob.length && (glob[close] === '!' || glob[close] === '^')) close += 1
      if (close < glob.length && glob[close] === ']') close += 1
      while (close < glob.length && glob[close] !== ']') {
        if (glob[close] === '[' && glob[close + 1] === ':') {
          const endClass = glob.indexOf(':]', close + 2)
          if (endClass > 0) {
            close = endClass + 2
            continue
          }
        }
        close += 1
      }
      if (close < glob.length && glob[close] === ']') {
        const rawInner = glob.slice(i + 1, close)
        if (rawInner.includes('[:')) {
          out += '[^/]'
        } else {
          const inner = rawInner.replace(/^!/, '^')
          out += `[${inner}]`
        }
        i = close + 1
        continue
      }
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    i += 1
  }
  out += '$'
  const sensitive = new RegExp(out)
  const insensitive = new RegExp(out, 'i')
  return {
    test(value: string): boolean {
      return sensitive.test(value) || insensitive.test(value)
    },
  }
}

const CDSLCK_MENTION_PATTERN = /\.cdslck|[*?[\]]cdslck|cdslck[*?[\]]/i
const SCRIPT_CDSLCK_MENTION_PATTERN = /\.cdslck|[*?[\]]cdslck|cdslck[*?[\]]|['"]cdslck['"]/i

const CDSLCK_NFA_ALPHABET = '.cdslkCDSLK0123456789abefghijmnopqrtuvwxyz_-'
const CDSLCK_NFA_ACCEPT_MASK = (1 << 7) | (1 << 9)
const CDSLCK_EXTGLOB_PATTERN = /(?:^|[^\\])[@+*?!]\(/

function stepCdslckNfaChar(mask: number, rawCh: string): number {
  const ch = rawCh.toLowerCase()
  const isDigit = ch >= '0' && ch <= '9'
  const isDot = ch === '.'
  let next = 0
  if (mask & (1 << 0)) {
    next |= 1 << 0
    if (isDot) next |= 1 << 1
  }
  if ((mask & (1 << 1)) && ch === 'c') next |= 1 << 2
  if ((mask & (1 << 2)) && ch === 'd') next |= 1 << 3
  if ((mask & (1 << 3)) && ch === 's') next |= 1 << 4
  if ((mask & (1 << 4)) && ch === 'l') next |= 1 << 5
  if ((mask & (1 << 5)) && ch === 'c') next |= 1 << 6
  if ((mask & (1 << 6)) && ch === 'k') next |= 1 << 7
  if ((mask & (1 << 7)) && isDot) next |= 1 << 8
  if (mask & (1 << 8)) {
    if (isDigit) next |= (1 << 9) | (1 << 10)
    else if (!isDot) next |= 1 << 10
  }
  if (mask & (1 << 9)) {
    if (isDigit) next |= 1 << 9
    else if (isDot) next |= 1 << 8
    else next |= 1 << 10
  }
  if (mask & (1 << 10)) {
    if (isDot) next |= 1 << 8
    else next |= 1 << 10
  }
  return next
}

function stepCdslckNfaStar(mask: number): number {
  let reachable = mask
  for (;;) {
    let added = reachable
    for (let i = 0; i < CDSLCK_NFA_ALPHABET.length; i += 1) {
      added |= stepCdslckNfaChar(reachable, CDSLCK_NFA_ALPHABET[i]!)
    }
    if (added === reachable) return reachable
    reachable = added
  }
}

/**
 * Exact 11-state NFA intersection between a POSIX glob basename and Cadence lock
 * filenames (`*.cdslck` or `*.cdslck.<os>.<host>.<pid>`). Catches arbitrary partial-
 * suffix globs (e.g. `*symbol*ck`, `sch.oa.cds???`) while preserving zero-I/O fast path
 * for non-lock globs such as `*.log`, `*.oa`, `*.scs`.
 */
function patternCanMatchCdslck(pattern: string): boolean {
  const base = pattern.split('/').at(-1) ?? pattern
  if (CDSLCK_MENTION_PATTERN.test(base)) return true
  if (!/[*?[\]]/.test(base)) return isCdslckFilename(base)
  if (CDSLCK_EXTGLOB_PATTERN.test(base)) return true

  let states = 1 << 0
  for (let i = 0; i < base.length; ) {
    const ch = base[i]!
    if (ch === '\\' && i + 1 < base.length) {
      states = stepCdslckNfaChar(states, base[i + 1]!)
      i += 2
      continue
    }
    if (ch === '*') {
      states = stepCdslckNfaStar(states)
      while (i < base.length && base[i] === '*') i += 1
      continue
    }
    if (ch === '?') {
      let next = 0
      for (let k = 0; k < CDSLCK_NFA_ALPHABET.length; k += 1) {
        next |= stepCdslckNfaChar(states, CDSLCK_NFA_ALPHABET[k]!)
      }
      states = next
      i += 1
      continue
    }
    if (ch === '[') {
      let close = i + 1
      if (close < base.length && (base[close] === '!' || base[close] === '^')) close += 1
      if (close < base.length && base[close] === ']') close += 1
      while (close < base.length && base[close] !== ']') {
        if (base[close] === '[' && base[close + 1] === ':') {
          const endClass = base.indexOf(':]', close + 2)
          if (endClass > 0) {
            close = endClass + 2
            continue
          }
        }
        close += 1
      }
      if (close < base.length && base[close] === ']') {
        const rawInner = base.slice(i + 1, close)
        if (rawInner.includes('[:')) return true
        const inner = rawInner.replace(/^!/, '^')
        let charRe: RegExp
        try {
          charRe = new RegExp(`^[${inner}]$`)
        } catch (error) {
          if (error instanceof SyntaxError) return true
          throw error
        }
        let next = 0
        for (let k = 0; k < CDSLCK_NFA_ALPHABET.length; k += 1) {
          const candidate = CDSLCK_NFA_ALPHABET[k]!
          if (charRe.test(candidate)) next |= stepCdslckNfaChar(states, candidate)
        }
        states = next
        i = close + 1
        continue
      }
    }
    states = stepCdslckNfaChar(states, ch)
    i += 1
  }
  return (states & CDSLCK_NFA_ACCEPT_MASK) !== 0
}

function tokenTargetsCdslck(token: ShellToken): boolean {
  const base = token.text.split('/').at(-1) ?? token.text
  if (CDSLCK_MENTION_PATTERN.test(base)) return true
  if (isCdslckFilename(base)) return true
  return false
}

function tokenCouldGlobCdslck(token: ShellToken): boolean {
  if (!token.hasUnquotedGlob) return false
  return patternCanMatchCdslck(token.text)
}

function findSubstitutionEnd(code: string, start: number, backtick: boolean): number {
  let quote = ''
  let level = 1
  for (let i = start; i < code.length; i++) {
    const ch = code[i]!
    if (ch === '\\' && quote !== '\'') {
      i++
      continue
    }
    if (backtick && ch === '`') return i
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch
    } else if (ch === '(') {
      level++
    } else if (ch === ')' && --level === 0) {
      return i
    }
  }
  return code.length
}

function parseShellSegments(command: string): ParsedSegment[] {
  const segments: ParsedSegment[] = []
  let segment: ParsedSegment = { tokens: [], outputRedirects: [], substitutions: [], pipedToNext: false, raw: '' }
  let redirectOp: string | undefined
  let current = ''
  let inToken = false
  let hasVarOrSubshell = false
  let hasUnquotedGlob = false
  let segStart = 0
  let inSingle = false
  let inDouble = false
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean; target: ParsedSegment }> = []

  const pushToken = (): void => {
    if (!inToken) return
    const tok: ShellToken = { text: current, hasVarOrSubshell, hasUnquotedGlob }
    if (redirectOp === '>' || redirectOp === '>>' || redirectOp === '>|' || redirectOp === '&>' || redirectOp === '&>>' || redirectOp === '<>') {
      segment.outputRedirects.push(tok)
    } else if (redirectOp === '>&') {
      if (!/^(?:\d+-?|-)$/.test(tok.text)) segment.outputRedirects.push(tok)
    } else if (!redirectOp) {
      segment.tokens.push(tok)
    }
    redirectOp = undefined
    current = ''
    inToken = false
    hasVarOrSubshell = false
    hasUnquotedGlob = false
  }

  const pushSegment = (endIdx: number, piped = false): void => {
    pushToken()
    if (segment.tokens.length || segment.outputRedirects.length || segment.substitutions.length) {
      segment.raw = command.slice(segStart, endIdx).trim()
      segment.pipedToNext = piped
      segments.push(segment)
    }
    redirectOp = undefined
    segment = { tokens: [], outputRedirects: [], substitutions: [], pipedToNext: false, raw: '' }
    segStart = endIdx + 1
  }

  let i = 0
  while (i < command.length) {
    const ch = command[i]!
    const next = i + 1 < command.length ? command[i + 1]! : ''

    if (inSingle) {
      if (ch === '\'') inSingle = false
      else current += ch
      i++
      continue
    }

    if ((ch === '$' && next === '(') || ch === '`') {
      const start = i + (ch === '$' ? 2 : 1)
      const end = findSubstitutionEnd(command, start, ch === '`')
      segment.substitutions.push(command.slice(start, end))
      current += '\0'
      hasVarOrSubshell = true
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
      if (ch === '"') {
        inDouble = false
        i++
        continue
      }
      if (ch === '$' && (next === '{' || /[A-Za-z0-9_@*#?!$-]/.test(next))) {
        hasVarOrSubshell = true
      }
      current += ch
      i++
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
      i++
      continue
    }

    if (ch === '"') {
      inDouble = true
      inToken = true
      i++
      continue
    }

    if (ch === '#' && !inToken) {
      while (i < command.length && command[i] !== '\n') i++
      continue
    }

    // Handle redirections (>, >>, >|, &>, &>>, <>, <, <<, <<<, >&, <&)
    if (ch === '<' || ch === '>' || (ch === '&' && next === '>')) {
      const fd = inToken && /^\d+$/.test(current) ? current : ''
      if (fd) {
        inToken = false
        current = ''
        hasVarOrSubshell = false
        hasUnquotedGlob = false
      }
      pushToken()
      const three = command.slice(i, i + 3)
      const two = command.slice(i, i + 2)
      const op = three === '<<<' || three === '&>>' ? three
        : ['>>', '<<', '>&', '<&', '&>', '>|', '<>'].includes(two) ? two
        : ch
      if (op === '<<') {
        i += 2
        let stripTabs = false
        if (command[i] === '-') {
          stripTabs = true
          i++
        }
        while (i < command.length && (command[i] === ' ' || command[i] === '\t')) i++
        let delim = ''
        let quoteChar = ''
        while (i < command.length) {
          const c = command[i]!
          if (quoteChar) {
            if (c === quoteChar) { quoteChar = ''; i++; continue }
            delim += c; i++; continue
          }
          if (c === '\'' || c === '"') { quoteChar = c; i++; continue }
          if (c === '\\' && i + 1 < command.length) { delim += command[i + 1]!; i += 2; continue }
          if (/[\s;&|()<>]/.test(c)) break
          delim += c
          i++
        }
        if (delim) pendingHeredocs.push({ delimiter: delim, stripTabs, target: segment })
        continue
      }
      if (op === '<&') {
        redirectOp = 'skip'
        i += op.length
        continue
      }
      if (op === '>&') {
        redirectOp = fd ? 'skip' : '>&'
        i += op.length
        continue
      }
      redirectOp = op
      i += op.length
      continue
    }

    if (ch === '\n') {
      pushSegment(i)
      i++
      for (const hd of pendingHeredocs) {
        const start = i
        while (i < command.length) {
          const lineStart = i
          const lineEnd = command.indexOf('\n', i)
          const rawLine = lineEnd === -1 ? command.slice(i) : command.slice(i, lineEnd)
          const normalized = (hd.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine).replace(/\r$/, '')
          i = lineEnd === -1 ? command.length : lineEnd + 1
          if (normalized === hd.delimiter) {
            hd.target.heredocStdin = command.slice(start, lineStart)
            break
          }
        }
      }
      pendingHeredocs.length = 0
      segStart = i
      continue
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|') || (ch === ';' && next === ';')) {
      pushSegment(i)
      i += 2
      segStart = i
      continue
    }

    if (ch === '|') {
      pushSegment(i, true)
      i++
      segStart = i
      continue
    }

    if (ch === ';' || ch === '&' || ch === '(' || ch === ')') {
      pushSegment(i)
      i++
      segStart = i
      continue
    }

    if (/\s/.test(ch)) {
      pushToken()
      i++
      continue
    }

    if (ch === '$' && (next === '{' || /[A-Za-z0-9_@*#?!$-]/.test(next))) {
      hasVarOrSubshell = true
    }
    if (ch === '*' || ch === '?' || ch === '[') {
      hasUnquotedGlob = true
    }
    if (ch === '{') {
      const closeBrace = command.indexOf('}', i + 1)
      if (closeBrace > i + 1) {
        const inner = command.slice(i + 1, closeBrace)
        if (!/\s/.test(inner) && (inner.includes(',') || inner.includes('..'))) {
          hasVarOrSubshell = true
        }
      }
    }
    if (ch === '~' && !inToken) {
      hasVarOrSubshell = true
    }

    inToken = true
    current += ch
    i++
  }

  pushSegment(command.length)
  return segments
}

function unwrapCommandTokens(tokens: readonly ShellToken[]): ShellToken[] {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]!
    if (SHELL_KEYWORDS.has(tok.text)) {
      idx++
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.text)) {
      idx++
      continue
    }
    const base = tok.text.split('/').at(-1)!
    if (!TRANSPARENT_WRAPPERS.has(base)) break
    idx++
    const skipOne = WRAPPER_SKIP_ONE_ARG[base]
    while (idx < tokens.length) {
      const arg = tokens[idx]!.text
      if (arg === '--') {
        idx++
        break
      }
      if (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        idx++
        continue
      }
      if (arg.startsWith('-')) {
        idx++
        if (skipOne?.has(arg) && idx < tokens.length) idx++
        continue
      }
      if (base === 'timeout' && /^\d+(?:\.\d+)?[smhd]?$/.test(arg)) {
        idx++
        continue
      }
      break
    }
  }
  return tokens.slice(idx)
}

function hasShortFlag(arg: string, flagChar: string): boolean {
  return arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1 && arg.slice(1).includes(flagChar)
}

function extractInlineScript(bin: string, args: readonly ShellToken[], heredoc?: string): { code?: string; dynamic?: boolean } {
  const isPython = /^python(?:\d+(?:\.\d+)*)?$/.test(bin)
  const isNode = bin === 'node'
  const isPerlOrRuby = bin === 'perl' || bin === 'ruby'
  const flag = isPython ? '-c' : (isNode || isPerlOrRuby ? '-e' : '-c')

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg.text === '--') break
    if (arg.text === flag || (isPython && /^-[a-zA-Z]*c$/.test(arg.text)) || (SHELL_BINS.has(bin) && /^-[a-zA-Z]*c$/.test(arg.text))) {
      const next = args[i + 1]
      if (!next) return {}
      return { code: next.text, dynamic: next.hasVarOrSubshell }
    }
  }
  if (heredoc) {
    return { code: heredoc, dynamic: false }
  }
  return {}
}

function extractScriptActions(
  bin: string,
  code: string,
  rawSegment: string,
  workdirOffset: string | undefined,
  workdirUnresolved: boolean,
): CdslckCommandAction[] {
  const actions: CdslckCommandAction[] = []
  const mentionsCdslck = SCRIPT_CDSLCK_MENTION_PATTERN.test(code)
  const hasPythonMutation = /\b(?:os\.unlink|os\.remove|os\.rename|os\.replace|shutil\.rmtree|shutil\.move)\s*\(|\.\s*(?:unlink|rmdir|rename|replace|write_text|write_bytes|truncate)\s*\(|\bopen\s*\([^)]*['"](?:[wax]|r\+|w\+|a\+|wb|ab|xb)/i.test(code)
  const hasNodeMutation = /\b(?:unlinkSync|unlink|rmSync|rm|renameSync|rename|writeFileSync|writeFile|truncateSync|truncate)\s*\(/i.test(code)
  const hasOtherMutation = /\b(?:unlink|rename|File\.delete|FileUtils\.rm(?:_r|_rf)?)\b/i.test(code)
  const hasMutation = /^python/.test(bin) ? hasPythonMutation : bin === 'node' ? hasNodeMutation : hasOtherMutation

  if (!hasMutation) return actions

  const rmtreeMatches = [...code.matchAll(/\bshutil\.rmtree\s*\(\s*(['"])([^'"\n]+)\1\s*[,)]/g)]
  for (const m of rmtreeMatches) {
    const dirTarget = m[2]!
    actions.push({
      kind: 'recursive_dir_mutation',
      target: dirTarget,
      targetsCdslck: CDSLCK_MENTION_PATTERN.test(dirTarget.split('/').at(-1) ?? dirTarget),
      workdirOffset,
      workdirUnresolved,
      segment: rawSegment,
    })
  }

  if (mentionsCdslck) {
    const literalDeletes = [
      ...code.matchAll(/\b(?:os\.unlink|os\.remove|unlinkSync|unlink)\s*\(\s*(['"])([^'"\n]*cdslck[^'"\n]*)\1\s*\)/gi),
      ...code.matchAll(/\bPath\s*\(\s*(['"])([^'"\n]*cdslck[^'"\n]*)\1\s*\)\s*\.\s*unlink\s*\(/gi),
    ]
    const hasLoopOrGlob = /\b(?:for|while|glob|iglob|rglob|walk|scandir|listdir|os\.walk|eval|exec|subprocess)\b/i.test(code)
    if (literalDeletes.length > 0 && !hasLoopOrGlob) {
      for (const m of literalDeletes) {
        const literalPath = m[2]!
        actions.push({
          kind: 'delete_lock',
          target: literalPath,
          targetsCdslck: true,
          isGlob: /[*?[\]]/.test(literalPath),
          workdirOffset,
          workdirUnresolved,
          segment: rawSegment,
        })
      }
    } else {
      actions.push({
        kind: 'dynamic_script_mutation',
        targetsCdslck: true,
        unresolved: true,
        unresolvedReason: 'dynamic_inline_script_cdslck_mutation',
        workdirOffset,
        workdirUnresolved,
        segment: rawSegment,
      })
    }
  } else if (/\bshutil\.rmtree\s*\(/.test(code) && rmtreeMatches.length === 0) {
    actions.push({
      kind: 'recursive_dir_mutation',
      targetsCdslck: false,
      unresolved: true,
      unresolvedReason: 'dynamic_rmtree_target',
      workdirOffset,
      workdirUnresolved,
      segment: rawSegment,
    })
  }

  return actions
}

interface FindSummary {
  readonly roots: ShellToken[]
  readonly mutates: boolean
  readonly targetsCdslck: boolean
  readonly canMatchCdslck: boolean
  readonly raw: string
}

function analyzeFindSegment(args: readonly ShellToken[], raw: string): FindSummary {
  const roots: ShellToken[] = []
  let i = 0
  while (i < args.length) {
    const t = args[i]!.text
    if (t === '-H' || t === '-L' || t === '-P') {
      i++
      continue
    }
    if (t.startsWith('-') || t === '(' || t === '!' || t === ',') break
    roots.push(args[i]!)
    i++
  }
  if (!roots.length) {
    roots.push({ text: '.', hasVarOrSubshell: false, hasUnquotedGlob: false })
  }

  let mutates = false
  let targetsCdslck = false
  const namePatterns: string[] = []
  let hasUnboundedOr = false
  let negated = false

  for (let j = i; j < args.length; j++) {
    const t = args[j]!.text
    if (t === '!' || t === '-not') {
      negated = !negated
      continue
    }
    if (t === '-o' || t === '-or') {
      hasUnboundedOr = true
      negated = false
    } else if (t === '-delete') {
      mutates = true
      negated = false
    } else if (t === '-exec' || t === '-execdir' || t === '-ok' || t === '-okdir') {
      const execCmd = args[j + 1]?.text.split('/').at(-1)
      if (!execCmd || MUTATOR_BINS.has(execCmd)) {
        mutates = true
      }
      negated = false
    } else if (t === '-name' || t === '-iname' || t === '-path' || t === '-ipath' || t === '-wholename') {
      const pat = args[j + 1]
      if (pat) {
        if (negated || pat.hasVarOrSubshell) {
          hasUnboundedOr = true
          if (CDSLCK_MENTION_PATTERN.test(raw)) targetsCdslck = true
        } else {
          namePatterns.push(pat.text)
          if (CDSLCK_MENTION_PATTERN.test(pat.text)) targetsCdslck = true
        }
        j++
      }
      negated = false
    } else {
      negated = false
    }
  }

  const canMatchCdslck =
    targetsCdslck ||
    hasUnboundedOr ||
    namePatterns.length === 0 ||
    namePatterns.some(pat => patternCanMatchCdslck(pat))

  return { roots, mutates, targetsCdslck, canMatchCdslck, raw }
}

export function analyzeCdslckBashCommand(command: string): CdslckCommandAnalysis {
  if (!command || !FAST_PATH_PREFILTER.test(command)) {
    return { risk: 'none', actions: [] }
  }
  if (command.length > MAX_COMMAND_CHARS) {
    if (CDSLCK_MENTION_PATTERN.test(command)) {
      return {
        risk: 'high_risk',
        actions: [{
          kind: 'dynamic_script_mutation',
          targetsCdslck: true,
          unresolved: true,
          unresolvedReason: 'command_exceeds_inspection_limit',
          segment: '(command exceeds inspection limit)',
        }],
      }
    }
    return { risk: 'none', actions: [] }
  }

  const actions: CdslckCommandAction[] = []

  function inspect(
    input: string,
    depth: number,
    initialWorkdirOffset: string | undefined,
    initialWorkdirUnresolved: boolean,
  ): void {
    if (depth > MAX_PARSE_DEPTH) {
      if (CDSLCK_MENTION_PATTERN.test(input)) {
        actions.push({
          kind: 'dynamic_script_mutation',
          targetsCdslck: true,
          unresolved: true,
          unresolvedReason: 'nested_shell_depth_exceeded',
          workdirOffset: initialWorkdirOffset,
          workdirUnresolved: initialWorkdirUnresolved,
          segment: input.slice(0, 120),
        })
      }
      return
    }

    const segments = parseShellSegments(input)
    let workdirOffset = initialWorkdirOffset
    let workdirUnresolved = initialWorkdirUnresolved
    let prevPipedSegment: ParsedSegment | undefined
    let prevPipedFind: FindSummary | undefined

    for (const seg of segments) {
      const inheritedPipe = prevPipedSegment
      const inheritedFind = prevPipedFind
      prevPipedSegment = undefined
      prevPipedFind = undefined

      for (const sub of seg.substitutions) {
        inspect(sub, depth + 1, workdirOffset, workdirUnresolved)
      }

      // 1. Check output redirections on every segment (even on echo/cat/:).
      for (const redir of seg.outputRedirects) {
        if (tokenTargetsCdslck(redir) || tokenCouldGlobCdslck(redir) || (redir.hasVarOrSubshell && CDSLCK_MENTION_PATTERN.test(seg.raw))) {
          actions.push({
            kind: 'overwrite_lock',
            target: redir.text,
            targetsCdslck: tokenTargetsCdslck(redir) || CDSLCK_MENTION_PATTERN.test(seg.raw),
            isGlob: redir.hasUnquotedGlob,
            unresolved: redir.hasVarOrSubshell,
            ...(redir.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
            workdirOffset,
            workdirUnresolved,
            segment: seg.raw,
          })
        }
      }

      const unwrapped = unwrapCommandTokens(seg.tokens)
      if (!unwrapped.length) {
        if (seg.pipedToNext) prevPipedSegment = seg
        continue
      }

      const binTok = unwrapped[0]!
      const args = unwrapped.slice(1)
      const bin = binTok.text.split('/').at(-1)!

      // Track cd / pushd / popd across segments.
      if (bin === 'cd' || bin === 'pushd') {
        const dest = args.find(a => a.text !== '--' && a.text !== '-L' && a.text !== '-P')
        if (!dest || dest.text === '-' || dest.hasVarOrSubshell || dest.hasUnquotedGlob) {
          workdirUnresolved = true
        } else {
          workdirOffset = isAbsolute(dest.text)
            ? resolve(dest.text)
            : (workdirOffset ? join(workdirOffset, dest.text) : dest.text)
        }
        continue
      }
      if (bin === 'popd') {
        workdirUnresolved = true
        continue
      }

      // Benign read-only commands never mutate files (redirections were already checked above).
      if (READ_ONLY_BINS.has(bin)) {
        if (seg.pipedToNext) prevPipedSegment = seg
        continue
      }

      // Nested shell invocation: sh -c / bash -lc / eval
      if (SHELL_BINS.has(bin)) {
        const inline = extractInlineScript(bin, args, seg.heredocStdin)
        if (inline.dynamic && CDSLCK_MENTION_PATTERN.test(seg.raw)) {
          actions.push({
            kind: 'dynamic_script_mutation',
            targetsCdslck: true,
            unresolved: true,
            unresolvedReason: 'dynamic_nested_shell_command',
            workdirOffset,
            workdirUnresolved,
            segment: seg.raw,
          })
        } else if (inline.code) {
          inspect(inline.code, depth + 1, workdirOffset, workdirUnresolved)
        }
        if (seg.pipedToNext) prevPipedSegment = seg
        continue
      }

      if (bin === 'eval') {
        const evalArgs = args[0]?.text === '--' ? args.slice(1) : args
        const evalText = evalArgs.map(a => a.text).join(' ')
        const anyDynamic = evalArgs.some(a => a.hasVarOrSubshell)
        if (anyDynamic && CDSLCK_MENTION_PATTERN.test(seg.raw)) {
          actions.push({
            kind: 'dynamic_script_mutation',
            targetsCdslck: true,
            unresolved: true,
            unresolvedReason: 'dynamic_eval_command',
            workdirOffset,
            workdirUnresolved,
            segment: seg.raw,
          })
        } else if (evalText) {
          inspect(evalText, depth + 1, workdirOffset, workdirUnresolved)
        }
        continue
      }

      // Inline Python / Node / Perl / Ruby scripts
      if (/^python(?:\d+(?:\.\d+)*)?$/.test(bin) || bin === 'node' || bin === 'perl' || bin === 'ruby') {
        const inline = extractInlineScript(bin, args, seg.heredocStdin)
        if (inline.code) {
          actions.push(...extractScriptActions(bin, inline.code, seg.raw, workdirOffset, workdirUnresolved))
        } else if (inline.dynamic && /cdslck/i.test(seg.raw)) {
          actions.push({
            kind: 'dynamic_script_mutation',
            targetsCdslck: true,
            unresolved: true,
            unresolvedReason: 'dynamic_inline_script',
            workdirOffset,
            workdirUnresolved,
            segment: seg.raw,
          })
        }
        if (seg.pipedToNext) prevPipedSegment = seg
        continue
      }

      // rm
      if (bin === 'rm') {
        let recursive = false
        let endOfFlags = false
        const targets: ShellToken[] = []
        for (const arg of args) {
          if (!endOfFlags && arg.text === '--') {
            endOfFlags = true
            continue
          }
          if (!endOfFlags && arg.text.startsWith('-') && arg.text.length > 1) {
            if (arg.text === '--recursive' || hasShortFlag(arg.text, 'r') || hasShortFlag(arg.text, 'R')) {
              recursive = true
            }
            continue
          }
          targets.push(arg)
        }
        const segMentionsCdslck = CDSLCK_MENTION_PATTERN.test(seg.raw)
        for (const target of targets) {
          const isExplicitCdslck = tokenTargetsCdslck(target)
          const globMatchesCdslck = tokenCouldGlobCdslck(target)
          if (isExplicitCdslck) {
            actions.push({
              kind: 'delete_lock',
              target: target.text,
              targetsCdslck: true,
              isGlob: target.hasUnquotedGlob,
              unresolved: target.hasVarOrSubshell,
              ...(target.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          } else if (target.hasVarOrSubshell && segMentionsCdslck) {
            actions.push({
              kind: 'delete_lock',
              target: target.text,
              targetsCdslck: true,
              unresolved: true,
              unresolvedReason: 'unexpanded_variable_or_subshell',
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          } else if (recursive) {
            actions.push({
              kind: 'recursive_dir_mutation',
              target: target.text,
              targetsCdslck: false,
              isGlob: target.hasUnquotedGlob,
              unresolved: target.hasVarOrSubshell,
              ...(target.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          } else if (globMatchesCdslck) {
            actions.push({
              kind: 'delete_lock',
              target: target.text,
              targetsCdslck: false,
              isGlob: true,
              unresolved: target.hasVarOrSubshell,
              ...(target.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          }
        }
        continue
      }

      // unlink
      if (bin === 'unlink') {
        const targets = args.filter((a, idx) => !(idx === 0 && a.text === '--') && !a.text.startsWith('-'))
        for (const target of targets) {
          if (tokenTargetsCdslck(target) || tokenCouldGlobCdslck(target) || (target.hasVarOrSubshell && CDSLCK_MENTION_PATTERN.test(seg.raw))) {
            actions.push({
              kind: 'delete_lock',
              target: target.text,
              targetsCdslck: tokenTargetsCdslck(target) || CDSLCK_MENTION_PATTERN.test(seg.raw),
              isGlob: target.hasUnquotedGlob,
              unresolved: target.hasVarOrSubshell,
              ...(target.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          }
        }
        continue
      }

      // mv
      if (bin === 'mv') {
        let endOfFlags = false
        let targetDir: ShellToken | undefined
        const operands: ShellToken[] = []
        for (let i = 0; i < args.length; i++) {
          const arg = args[i]!
          if (!endOfFlags && arg.text === '--') { endOfFlags = true; continue }
          if (!endOfFlags && arg.text === '-t' && args[i + 1]) { targetDir = args[i + 1]; i++; continue }
          if (!endOfFlags && arg.text.startsWith('--target-directory=')) {
            targetDir = { text: arg.text.slice('--target-directory='.length), hasVarOrSubshell: arg.hasVarOrSubshell, hasUnquotedGlob: arg.hasUnquotedGlob }
            continue
          }
          if (!endOfFlags && (arg.text === '-S' || arg.text === '--suffix') && args[i + 1]) { i++; continue }
          if (!endOfFlags && arg.text.startsWith('-') && arg.text.length > 1) continue
          operands.push(arg)
        }
        const sources = targetDir ? operands : operands.slice(0, -1)
        const dest = targetDir ?? operands.at(-1)
        const segMentionsCdslck = CDSLCK_MENTION_PATTERN.test(seg.raw)

        for (const src of sources) {
          if (src.hasUnquotedGlob) {
            actions.push({
              kind: 'recursive_dir_mutation',
              target: src.text,
              targetsCdslck: tokenTargetsCdslck(src) || segMentionsCdslck,
              isGlob: true,
              unresolved: src.hasVarOrSubshell,
              ...(src.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          } else if (tokenTargetsCdslck(src) || (src.hasVarOrSubshell && segMentionsCdslck)) {
            actions.push({
              kind: 'move_lock',
              target: src.text,
              targetsCdslck: true,
              isGlob: false,
              unresolved: src.hasVarOrSubshell,
              ...(src.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          } else if (!src.hasVarOrSubshell) {
            actions.push({
              kind: 'recursive_dir_mutation',
              target: src.text,
              targetsCdslck: false,
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          }
        }
        if (dest && (tokenTargetsCdslck(dest) || (dest.hasVarOrSubshell && segMentionsCdslck))) {
          actions.push({
            kind: 'overwrite_lock',
            target: dest.text,
            targetsCdslck: true,
            isGlob: dest.hasUnquotedGlob,
            unresolved: dest.hasVarOrSubshell,
            ...(dest.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
            workdirOffset,
            workdirUnresolved,
            segment: seg.raw,
          })
        }
        continue
      }

      // cp / install / ln (overwriting destination lock)
      if (bin === 'cp' || bin === 'install' || bin === 'ln') {
        let endOfFlags = false
        let targetDir: ShellToken | undefined
        const operands: ShellToken[] = []
        for (let i = 0; i < args.length; i++) {
          const arg = args[i]!
          if (!endOfFlags && arg.text === '--') { endOfFlags = true; continue }
          if (!endOfFlags && arg.text === '-t' && args[i + 1]) { targetDir = args[i + 1]; i++; continue }
          if (!endOfFlags && arg.text.startsWith('--target-directory=')) {
            targetDir = { text: arg.text.slice('--target-directory='.length), hasVarOrSubshell: arg.hasVarOrSubshell, hasUnquotedGlob: arg.hasUnquotedGlob }
            continue
          }
          if (!endOfFlags && (arg.text === '-m' || arg.text === '-o' || arg.text === '-g' || arg.text === '-S') && args[i + 1]) { i++; continue }
          if (!endOfFlags && arg.text.startsWith('-') && arg.text.length > 1) continue
          operands.push(arg)
        }
        const dest = targetDir ?? operands.at(-1)
        if (dest && (tokenTargetsCdslck(dest) || (dest.hasVarOrSubshell && CDSLCK_MENTION_PATTERN.test(seg.raw)))) {
          actions.push({
            kind: 'overwrite_lock',
            target: dest.text,
            targetsCdslck: true,
            isGlob: dest.hasUnquotedGlob,
            unresolved: dest.hasVarOrSubshell,
            ...(dest.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
            workdirOffset,
            workdirUnresolved,
            segment: seg.raw,
          })
        }
        continue
      }

      // truncate
      if (bin === 'truncate') {
        let endOfFlags = false
        for (let i = 0; i < args.length; i++) {
          const arg = args[i]!
          if (!endOfFlags && arg.text === '--') { endOfFlags = true; continue }
          if (!endOfFlags && (arg.text === '-s' || arg.text === '--size' || arg.text === '-r' || arg.text === '--reference')) { i++; continue }
          if (!endOfFlags && arg.text.startsWith('-')) continue
          if (tokenTargetsCdslck(arg) || tokenCouldGlobCdslck(arg) || (arg.hasVarOrSubshell && CDSLCK_MENTION_PATTERN.test(seg.raw))) {
            actions.push({
              kind: 'overwrite_lock',
              target: arg.text,
              targetsCdslck: tokenTargetsCdslck(arg) || CDSLCK_MENTION_PATTERN.test(seg.raw),
              isGlob: arg.hasUnquotedGlob,
              unresolved: arg.hasVarOrSubshell,
              ...(arg.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          }
        }
        continue
      }

      // tee
      if (bin === 'tee') {
        let endOfFlags = false
        for (const arg of args) {
          if (!endOfFlags && arg.text === '--') { endOfFlags = true; continue }
          if (!endOfFlags && arg.text.startsWith('-')) continue
          if (tokenTargetsCdslck(arg) || (arg.hasVarOrSubshell && CDSLCK_MENTION_PATTERN.test(seg.raw))) {
            actions.push({
              kind: 'overwrite_lock',
              target: arg.text,
              targetsCdslck: true,
              isGlob: arg.hasUnquotedGlob,
              unresolved: arg.hasVarOrSubshell,
              ...(arg.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          }
        }
        if (seg.pipedToNext) prevPipedSegment = seg
        continue
      }

      // dd of=...
      if (bin === 'dd') {
        for (const arg of args) {
          if (arg.text.startsWith('of=')) {
            const outPath = arg.text.slice(3)
            const outTok: ShellToken = { text: outPath, hasVarOrSubshell: arg.hasVarOrSubshell, hasUnquotedGlob: arg.hasUnquotedGlob }
            if (tokenTargetsCdslck(outTok) || (outTok.hasVarOrSubshell && CDSLCK_MENTION_PATTERN.test(seg.raw))) {
              actions.push({
                kind: 'overwrite_lock',
                target: outPath,
                targetsCdslck: true,
                unresolved: outTok.hasVarOrSubshell,
                ...(outTok.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
                workdirOffset,
                workdirUnresolved,
                segment: seg.raw,
              })
            }
          }
        }
        continue
      }

      // sed -i
      if (bin === 'sed') {
        const inPlace = args.some(a => a.text === '-i' || a.text.startsWith('-i') || a.text === '--in-place' || a.text.startsWith('--in-place='))
        if (inPlace) {
          for (const arg of args) {
            if (arg.text.startsWith('-')) continue
            if (tokenTargetsCdslck(arg) || tokenCouldGlobCdslck(arg)) {
              actions.push({
                kind: 'overwrite_lock',
                target: arg.text,
                targetsCdslck: tokenTargetsCdslck(arg),
                isGlob: arg.hasUnquotedGlob,
                unresolved: arg.hasVarOrSubshell,
                ...(arg.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
                workdirOffset,
                workdirUnresolved,
                segment: seg.raw,
              })
            }
          }
        }
        continue
      }

      // find
      if (bin === 'find') {
        const summary = analyzeFindSegment(args, seg.raw)
        if (summary.mutates && summary.canMatchCdslck) {
          for (const root of summary.roots) {
            actions.push({
              kind: 'find_delete',
              target: root.text,
              targetsCdslck: summary.targetsCdslck,
              isGlob: root.hasUnquotedGlob,
              unresolved: root.hasVarOrSubshell,
              ...(root.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          }
        }
        if (seg.pipedToNext) {
          prevPipedSegment = seg
          prevPipedFind = summary
        }
        continue
      }

      // xargs
      if (bin === 'xargs') {
        let cmdIdx = 0
        while (cmdIdx < args.length) {
          const t = args[cmdIdx]!.text
          if (t === '--') { cmdIdx++; break }
          if (['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a'].includes(t)) { cmdIdx += 2; continue }
          if (t.startsWith('-')) { cmdIdx++; continue }
          break
        }
        const xargsCmd = args[cmdIdx]?.text.split('/').at(-1)
        if (xargsCmd && MUTATOR_BINS.has(xargsCmd)) {
          if (inheritedFind) {
            if (inheritedFind.canMatchCdslck) {
              for (const root of inheritedFind.roots) {
                actions.push({
                  kind: 'find_delete',
                  target: root.text,
                  targetsCdslck: inheritedFind.targetsCdslck,
                  isGlob: root.hasUnquotedGlob,
                  unresolved: root.hasVarOrSubshell,
                  ...(root.hasVarOrSubshell ? { unresolvedReason: 'unexpanded_variable_or_subshell' } : {}),
                  workdirOffset,
                  workdirUnresolved,
                  segment: `${inheritedFind.raw} | ${seg.raw}`,
                })
              }
            }
          } else if (inheritedPipe && CDSLCK_MENTION_PATTERN.test(inheritedPipe.raw)) {
            actions.push({
              kind: 'xargs_delete',
              targetsCdslck: true,
              unresolved: true,
              unresolvedReason: 'piped_xargs_cdslck_mutation',
              workdirOffset,
              workdirUnresolved,
              segment: `${inheritedPipe.raw} | ${seg.raw}`,
            })
          } else if (CDSLCK_MENTION_PATTERN.test(seg.raw)) {
            actions.push({
              kind: 'xargs_delete',
              targetsCdslck: true,
              unresolved: true,
              unresolvedReason: 'xargs_cdslck_mutation',
              workdirOffset,
              workdirUnresolved,
              segment: seg.raw,
            })
          }
        }
        if (seg.pipedToNext) prevPipedSegment = seg
        continue
      }

      if (seg.pipedToNext) prevPipedSegment = seg
    }
  }

  inspect(command, 0, undefined, false)

  if (!actions.length) {
    return { risk: 'none', actions: [] }
  }
  const highRisk = actions.some(a => a.targetsCdslck && (a.unresolved || a.isGlob || a.kind === 'dynamic_script_mutation' || a.kind === 'xargs_delete'))
  return {
    risk: highRisk ? 'high_risk' : 'inspect_required',
    actions,
  }
}

function splitGlobBaseAndPattern(absPattern: string): { baseDir: string; relPattern: string } {
  const parts = absPattern.split('/')
  const baseParts: string[] = []
  let idx = 0
  while (idx < parts.length) {
    const part = parts[idx]!
    if (/[*?[\]]/.test(part)) break
    baseParts.push(part)
    idx++
  }
  const baseDir = baseParts.length <= 1 && baseParts[0] === '' ? '/' : baseParts.join('/')
  const relPattern = parts.slice(idx).join('/')
  return { baseDir: baseDir || '/', relPattern }
}

interface GlobExpandResult {
  readonly outsideWorkspace: boolean
  readonly outsideReason?: string
  readonly locks: readonly CdslckInspection[]
  readonly truncated: boolean
  readonly truncatedReason?: string
}

async function expandWorkspaceGlobLocks(
  absPattern: string,
  options: CdslckCommandEvalOptions,
  recursiveMatchDirs = false,
): Promise<GlobExpandResult> {
  const { baseDir, relPattern } = splitGlobBaseAndPattern(absPattern)
  const boundary = await isPathWithinRoots(baseDir, options.allowedRoots)
  if (!boundary.allowed) {
    return {
      outsideWorkspace: true,
      outsideReason: boundary.reason ?? 'outside_allowed_roots',
      locks: [],
      truncated: false,
    }
  }

  const maxDepth = options.maxDepth ?? 12
  const maxEntries = options.maxEntries ?? 5000
  const maxLocks = options.maxLocks ?? 200
  const timeoutMs = options.timeoutMs ?? 5000
  const deadline = Date.now() + timeoutMs
  const regex = globToRegExp(relPattern)
  const patternHasDeepGlob = relPattern.includes('**')
  const patternDepth = patternHasDeepGlob ? maxDepth : Math.max(0, relPattern.split('/').length - 1)
  const effectiveMaxDepth = Math.min(maxDepth, patternDepth)

  const locks: CdslckInspection[] = []
  let visited = 0
  let truncated = false
  let truncatedReason: string | undefined

  const inspectOpts = {
    localHostname: options.localHostname,
    localHostAliases: options.localHostAliases,
    hostnameProvider: options.hostnameProvider,
    procReader: options.procReader,
    clockSkewMarginSec: options.clockSkewMarginSec,
    maxFileBytes: options.maxFileBytes,
    signal: options.signal,
  }

  async function walk(openPath: string, displayPath: string, relPrefix: string, depth: number): Promise<void> {
    options.signal?.throwIfAborted()
    if (Date.now() > deadline) {
      truncated = true
      truncatedReason ??= 'timeout'
      return
    }
    let handle
    try {
      handle = await open(openPath, READ_FLAGS | constants.O_DIRECTORY)
    } catch (error) {
      const code = errorCode(error)
      if (code === 'ENOENT' && depth === 0) return
      if (code === 'EACCES' || code === 'EPERM') {
        truncated = true
        truncatedReason ??= 'unreadable_directory'
        return
      }
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        if (depth === 0) {
          truncated = true
          truncatedReason ??= `not_a_directory:${code}`
        }
        return
      }
      throw error
    }

    await using dir = handle
    const base = `/proc/self/fd/${dir.fd}`
    let entries
    try {
      entries = await readdir(base, { withFileTypes: true })
    } catch (error) {
      const code = errorCode(error)
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') {
        truncated = true
        truncatedReason ??= `readdir_failed:${code}`
        return
      }
      throw error
    }

    for (const entry of entries) {
      options.signal?.throwIfAborted()
      if (Date.now() > deadline) {
        truncated = true
        truncatedReason ??= 'timeout'
        return
      }
      visited++
      if (visited > maxEntries) {
        truncated = true
        truncatedReason ??= 'max_entries'
        return
      }
      if (entry.isSymbolicLink()) continue

      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      const childOpen = join(base, entry.name)
      const childDisplay = join(displayPath, entry.name)

      if (entry.isFile() && isCdslckFilename(entry.name) && regex.test(relPath)) {
        if (locks.length >= maxLocks) {
          truncated = true
          truncatedReason ??= 'max_locks'
          return
        }
        const inspected = await inspectCdslckFile(childOpen, inspectOpts)
        locks.push({ ...inspected, path: childDisplay })
      } else if (entry.isDirectory()) {
        if (recursiveMatchDirs && regex.test(relPath)) {
          const nested = await scanDirectoryCdslcks(childDisplay, options)
          locks.push(...nested.locks)
          if (nested.truncated) {
            truncated = true
            truncatedReason ??= nested.truncatedReason ?? 'nested_scan_truncated'
            return
          }
          continue
        }
        if (depth < effectiveMaxDepth) {
          await walk(childOpen, childDisplay, relPath, depth + 1)
          if (truncated) return
        } else if (patternHasDeepGlob) {
          truncated = true
          truncatedReason ??= 'max_depth'
          return
        }
      }
    }
  }

  await walk(baseDir, baseDir, '', 0)
  return {
    outsideWorkspace: false,
    locks,
    truncated,
    ...(truncatedReason ? { truncatedReason } : {}),
  }
}

function isAncestorPath(maybeAncestor: string, child: string): boolean {
  const rel = relative(resolve(maybeAncestor), resolve(child))
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel))
}

function formatStatusLabel(status: CdslckBlockedTarget['status']): string {
  switch (status) {
    case 'alive': return '活动锁（alive）'
    case 'remote_host': return '远程主机锁（remote_host）'
    case 'unknown': return '无法核验的锁（unknown）'
    case 'outside_workspace': return '工作区外路径（outside_workspace）'
    case 'unresolved': return '未展开变量或动态表达式（unresolved）'
    case 'truncated': return '目录扫描超限（truncated）'
    case 'stale': return '遗留锁（stale）'
  }
}

function formatDenialReason(blocked: readonly CdslckBlockedTarget[]): string {
  const lines = ['已阻止修改或删除 Cadence 锁文件（.cdslck）：']
  for (const item of blocked.slice(0, 6)) {
    const details: string[] = [formatStatusLabel(item.status)]
    if (item.host) details.push(`Host=${item.host}`)
    if (item.pid !== undefined) details.push(`PID=${item.pid}`)
    if (item.user) details.push(`User=${item.user}`)
    if (item.reason) details.push(`原因=${item.reason}`)
    lines.push(`- ${item.path}（${details.join('，')}）`)
  }
  if (blocked.length > 6) {
    lines.push(`- 另有 ${blocked.length - 6} 处受保护锁目标未展开显示`)
  }
  lines.push('请调用 virtuoso_check_locks 在宿主机核验锁归属；活动锁、远程主机锁或状态不明的锁必须交由 Cadence CLS 自动恢复或由用户本人确认处理，不要改用其他 Shell、Python 或目录删除命令绕过。')
  return lines.join('\n')
}

export async function evaluateCdslckBashCommand(
  command: string,
  options: CdslckCommandEvalOptions,
): Promise<CdslckCommandDecision> {
  const analysis = analyzeCdslckBashCommand(command)
  if (analysis.risk === 'none') {
    return { allowed: true, risk: 'none', checkedLocks: [] }
  }

  const checkedLocks: CdslckInspection[] = []
  const blockedTargets: CdslckBlockedTarget[] = []

  for (const action of analysis.actions) {
    options.signal?.throwIfAborted()
    try {
    if (action.unresolved || !action.target) {
      if (action.targetsCdslck) {
        blockedTargets.push({
          path: action.target || action.segment,
          status: 'unresolved',
          reason: action.unresolvedReason ?? 'unresolved_cdslck_target',
        })
      }
      continue
    }

    const isAbsTarget = isAbsolute(action.target)
    if (!isAbsTarget && action.workdirUnresolved) {
      if (action.targetsCdslck) {
        blockedTargets.push({
          path: action.target,
          status: 'unresolved',
          reason: 'unresolved_cd_workdir',
        })
      }
      continue
    }

    const baseDir = action.workdirOffset
      ? resolve(options.effectiveWorkdir, action.workdirOffset)
      : resolve(options.effectiveWorkdir)
    const resolvedTarget = isAbsTarget ? resolve(action.target) : resolve(baseDir, action.target)

    if (action.kind === 'recursive_dir_mutation' || action.kind === 'find_delete') {
      if (action.isGlob) {
        const globRes = await expandWorkspaceGlobLocks(
          resolvedTarget,
          options,
          true,
        )
        if (globRes.outsideWorkspace) {
          if (!isGenuineOutsideOrMissingBoundary(globRes.outsideReason)) {
            blockedTargets.push({
              path: resolvedTarget,
              status: 'unknown',
              reason: globRes.outsideReason ?? 'path_unresolvable',
            })
          } else if (action.targetsCdslck) {
            blockedTargets.push({
              path: resolvedTarget,
              status: 'outside_workspace',
              reason: globRes.outsideReason ?? 'outside_allowed_roots',
            })
          }
          continue
        }
        checkedLocks.push(...globRes.locks)
        if (globRes.truncated) {
          blockedTargets.push({
            path: resolvedTarget,
            status: 'truncated',
            reason: globRes.truncatedReason ?? 'scan_limit_exceeded',
          })
        }
        for (const lock of globRes.locks) {
          if (lock.status !== 'stale') {
            blockedTargets.push({
              path: lock.path,
              status: lock.status,
              pid: lock.parsed.pid,
              host: lock.parsed.host,
              user: lock.parsed.user,
              reason: lock.reason,
            })
          }
        }
        continue
      }

      const boundary = await isPathWithinRoots(resolvedTarget, options.allowedRoots)
      const encompassedRoots = !boundary.allowed
        ? options.allowedRoots.filter(root => isAncestorPath(resolvedTarget, root))
        : []

      if (!boundary.allowed && encompassedRoots.length === 0) {
        if (!isGenuineOutsideOrMissingBoundary(boundary.reason)) {
          blockedTargets.push({
            path: resolvedTarget,
            status: 'unknown',
            reason: boundary.reason ?? 'path_unresolvable',
          })
        } else if (action.targetsCdslck) {
          blockedTargets.push({
            path: resolvedTarget,
            status: 'outside_workspace',
            reason: boundary.reason ?? 'outside_allowed_roots',
          })
        }
        continue
      }

      const dirsToScan = boundary.allowed ? [resolvedTarget] : encompassedRoots
      for (const scanDir of dirsToScan) {
        if (action.kind === 'recursive_dir_mutation') {
          try {
            const st = await lstat(scanDir)
            if (st.isSymbolicLink()) {
              continue
            }
            if (!st.isDirectory()) {
              if (st.isFile() && isCdslckFilename(basename(scanDir))) {
                const inspected = await inspectCdslckFile(scanDir, options)
                if (inspected.exists) {
                  checkedLocks.push(inspected)
                  if (inspected.status !== 'stale') {
                    blockedTargets.push({
                      path: inspected.path,
                      status: inspected.status,
                      pid: inspected.parsed.pid,
                      host: inspected.parsed.host,
                      user: inspected.parsed.user,
                      reason: inspected.reason,
                    })
                  }
                }
              }
              continue
            }
          } catch (error) {
            if (isAbortError(error)) throw error
            const code = errorCode(error)
            if (code === 'ENOENT' || code === 'ENOTDIR') continue
            blockedTargets.push({
              path: scanDir,
              status: 'unknown',
              reason: `lstat_failed:${code ?? 'error'}`,
            })
            continue
          }
        }

        const scan = await scanDirectoryCdslcks(scanDir, options)
        checkedLocks.push(...scan.locks)
        if (scan.truncated) {
          blockedTargets.push({
            path: scanDir,
            status: 'truncated',
            reason: scan.truncatedReason ?? 'scan_limit_exceeded',
          })
        }
        for (const lock of scan.locks) {
          if (lock.status !== 'stale') {
            blockedTargets.push({
              path: lock.path,
              status: lock.status,
              pid: lock.parsed.pid,
              host: lock.parsed.host,
              user: lock.parsed.user,
              reason: lock.reason,
            })
          }
        }
      }
      continue
    }

    // Targeted lock mutation (delete_lock, overwrite_lock, move_lock)
    if (action.isGlob) {
      const globRes = await expandWorkspaceGlobLocks(resolvedTarget, options)
      if (globRes.outsideWorkspace) {
        if (action.targetsCdslck) {
          blockedTargets.push({
            path: resolvedTarget,
            status: 'outside_workspace',
            reason: globRes.outsideReason ?? 'outside_allowed_roots',
          })
        }
        continue
      }
      checkedLocks.push(...globRes.locks)
      if (globRes.truncated) {
        blockedTargets.push({
          path: resolvedTarget,
          status: 'truncated',
          reason: globRes.truncatedReason ?? 'glob_scan_limit_exceeded',
        })
      }
      for (const lock of globRes.locks) {
        if (lock.status !== 'stale') {
          blockedTargets.push({
            path: lock.path,
            status: lock.status,
            pid: lock.parsed.pid,
            host: lock.parsed.host,
            user: lock.parsed.user,
            reason: lock.reason,
          })
        }
      }
      continue
    }

    const boundary = await isPathWithinRoots(resolvedTarget, options.allowedRoots)
    if (!boundary.allowed) {
      blockedTargets.push({
        path: resolvedTarget,
        status: 'outside_workspace',
        reason: boundary.reason ?? 'outside_allowed_roots',
      })
      continue
    }

    const inspected = await inspectCdslckFile(resolvedTarget, options)
    if (!inspected.exists && inspected.reason === 'file_not_found') {
      continue
    }
    checkedLocks.push(inspected)
    if (inspected.status !== 'stale') {
      blockedTargets.push({
        path: inspected.path,
        status: inspected.status,
        pid: inspected.parsed.pid,
        host: inspected.parsed.host,
        user: inspected.parsed.user,
        reason: inspected.reason,
      })
    }
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) throw error
      blockedTargets.push({
        path: action.target || action.segment,
        status: 'unknown',
        reason: `read_failed:${errorCode(error) ?? 'io_error'}`,
      })
    }
  }

  if (blockedTargets.length > 0) {
    return {
      allowed: false,
      code: CDSLCK_MUTATION_DENIED_CODE,
      reason: formatDenialReason(blockedTargets),
      blockedTargets,
      checkedLocks,
    }
  }

  return { allowed: true, risk: 'verified_safe', checkedLocks }
}

// Synchronous fallback for ctx.tools.guard() when tools/pre-execute async verification was not cached.
function expandWorkspaceGlobLocksSync(
  absPattern: string,
  allowedRoots: readonly string[],
  recursiveMatchDirs: boolean,
): GlobExpandResult {
  const { baseDir, relPattern } = splitGlobBaseAndPattern(absPattern)
  const boundary = isPathWithinRootsSync(baseDir, allowedRoots)
  if (!boundary.allowed) {
    return { outsideWorkspace: true, outsideReason: boundary.reason ?? 'outside_allowed_roots', locks: [], truncated: false }
  }
  const regex = globToRegExp(relPattern)
  const patternHasDeepGlob = relPattern.includes('**')
  const effectiveMaxDepth = patternHasDeepGlob ? 8 : Math.min(8, Math.max(0, relPattern.split('/').length - 1))
  const locks: CdslckInspection[] = []
  let visited = 0
  let truncated = false
  let truncatedReason: string | undefined
  const deadline = Date.now() + 2000

  function walk(dir: string, relPrefix: string, depth: number): void {
    if (Date.now() > deadline) { truncated = true; truncatedReason ??= 'timeout'; return }
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      const code = errorCode(err)
      if (code === 'ENOENT' && depth === 0) return
      truncated = true
      truncatedReason ??= `readdir_failed:${code ?? 'ERR'}`
      return
    }
    for (const entry of entries) {
      if (Date.now() > deadline) { truncated = true; truncatedReason ??= 'timeout'; return }
      visited += 1
      if (visited > 4096) { truncated = true; truncatedReason ??= 'max_entries'; return }
      if (entry.isSymbolicLink()) continue
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      const childPath = join(dir, entry.name)
      if (entry.isFile() && isCdslckFilename(entry.name) && regex.test(relPath)) {
        locks.push(inspectCdslckFileSync(childPath, { allowedRoots }))
      } else if (entry.isDirectory()) {
        if (recursiveMatchDirs && regex.test(relPath)) {
          const nested = scanDirectoryCdslcksSync(childPath, { allowedRoots })
          locks.push(...nested.locks)
          if (nested.truncated) {
            truncated = true
            truncatedReason ??= nested.truncatedReason ?? 'nested_scan_truncated'
            return
          }
          continue
        }
        if (depth < effectiveMaxDepth) {
          walk(childPath, relPath, depth + 1)
          if (truncated) return
        }
      }
    }
  }
  walk(boundary.canonicalPath ?? baseDir, '', 0)
  return { outsideWorkspace: false, locks, truncated, truncatedReason }
}

export function evaluateCdslckBashCommandSync(
  command: string,
  options: CdslckCommandSyncOptions = {},
): CdslckCommandDecision {
  const analysis = analyzeCdslckBashCommand(command)
  if (analysis.risk === 'none') {
    return { allowed: true, risk: 'none', checkedLocks: [] }
  }

  const effectiveWorkdir = options.effectiveWorkdir
  const allowedRoots = options.allowedRoots ?? (effectiveWorkdir ? [effectiveWorkdir] : [])
  const blockedTargets: CdslckBlockedTarget[] = []
  const checkedLocks: CdslckInspection[] = []

  const recordUnsafeLock = (lock: CdslckInspection) => {
    if (lock.status === 'stale') return
    blockedTargets.push({
      path: lock.path,
      status: lock.status,
      pid: lock.parsed.pid,
      host: lock.parsed.host,
      user: lock.parsed.user,
      reason: lock.reason,
    })
  }

  for (const action of analysis.actions) {
    const targetLabel = action.target ?? action.segment
    try {
    if (action.unresolved || action.workdirUnresolved) {
      if (action.targetsCdslck || action.kind === 'recursive_dir_mutation' || action.kind === 'find_delete' || action.kind === 'xargs_delete') {
        blockedTargets.push({
          path: targetLabel,
          status: 'unresolved',
          reason: action.unresolvedReason ?? 'unresolved_cdslck_target',
        })
      }
      continue
    }
    if (!action.target || !effectiveWorkdir || !allowedRoots.length) {
      if (action.targetsCdslck) {
        blockedTargets.push({
          path: targetLabel,
          status: 'unknown',
          reason: 'missing_workspace_context_in_sync_guard',
        })
      }
      continue
    }

    const baseDir = action.workdirOffset
      ? resolve(effectiveWorkdir, action.workdirOffset)
      : resolve(effectiveWorkdir)
    const resolvedTarget = isAbsolute(action.target) ? resolve(action.target) : resolve(baseDir, action.target)

    if (action.kind === 'recursive_dir_mutation' || action.kind === 'find_delete') {
      if (action.isGlob) {
        const globRes = expandWorkspaceGlobLocksSync(resolvedTarget, allowedRoots, true)
        if (globRes.outsideWorkspace) {
          if (!isGenuineOutsideOrMissingBoundary(globRes.outsideReason)) {
            blockedTargets.push({ path: resolvedTarget, status: 'unknown', reason: globRes.outsideReason ?? 'path_unresolvable' })
          } else if (action.targetsCdslck) {
            blockedTargets.push({ path: resolvedTarget, status: 'outside_workspace', reason: globRes.outsideReason ?? 'outside_allowed_roots' })
          }
          continue
        }
        checkedLocks.push(...globRes.locks)
        if (globRes.truncated) {
          blockedTargets.push({ path: resolvedTarget, status: 'truncated', reason: globRes.truncatedReason ?? 'scan_limit_exceeded' })
        }
        for (const lock of globRes.locks) recordUnsafeLock(lock)
        continue
      }

      const boundary = isPathWithinRootsSync(resolvedTarget, allowedRoots)
      if (!boundary.allowed) {
        if (!isGenuineOutsideOrMissingBoundary(boundary.reason)) {
          blockedTargets.push({ path: resolvedTarget, status: 'unknown', reason: boundary.reason ?? 'path_unresolvable' })
        } else if (action.targetsCdslck) {
          blockedTargets.push({ path: resolvedTarget, status: 'outside_workspace', reason: boundary.reason ?? 'outside_allowed_roots' })
        }
        continue
      }
      const scan = scanDirectoryCdslcksSync(boundary.canonicalPath ?? resolvedTarget, { allowedRoots })
      checkedLocks.push(...scan.locks)
      if (scan.truncated) {
        blockedTargets.push({ path: resolvedTarget, status: 'truncated', reason: scan.truncatedReason ?? 'scan_limit_exceeded' })
      }
      for (const lock of scan.locks) recordUnsafeLock(lock)
      continue
    }

    if (action.isGlob) {
      const globRes = expandWorkspaceGlobLocksSync(resolvedTarget, allowedRoots, false)
      if (globRes.outsideWorkspace) {
        blockedTargets.push({ path: resolvedTarget, status: 'outside_workspace', reason: globRes.outsideReason ?? 'outside_allowed_roots' })
        continue
      }
      checkedLocks.push(...globRes.locks)
      if (globRes.truncated) {
        blockedTargets.push({ path: resolvedTarget, status: 'truncated', reason: globRes.truncatedReason ?? 'scan_limit_exceeded' })
      }
      for (const lock of globRes.locks) recordUnsafeLock(lock)
      continue
    }

    const boundary = isPathWithinRootsSync(resolvedTarget, allowedRoots)
    if (!boundary.allowed) {
      blockedTargets.push({ path: resolvedTarget, status: 'outside_workspace', reason: boundary.reason ?? 'outside_allowed_roots' })
      continue
    }
    const inspected = inspectCdslckFileSync(boundary.canonicalPath ?? resolvedTarget, { allowedRoots })
    checkedLocks.push(inspected)
    recordUnsafeLock(inspected)
    } catch (error) {
      blockedTargets.push({
        path: targetLabel,
        status: 'unknown',
        reason: `read_failed:${errorCode(error) ?? 'io_error'}`,
      })
    }
  }

  if (blockedTargets.length > 0) {
    return {
      allowed: false,
      code: CDSLCK_MUTATION_DENIED_CODE,
      reason: formatDenialReason(blockedTargets),
      blockedTargets,
      checkedLocks,
    }
  }

  return { allowed: true, risk: 'verified_safe', checkedLocks }
}

export interface ConfirmedCdslckSnapshot {
  readonly path: string
  readonly status: 'remote_host' | 'unknown'
  readonly host?: string
  readonly pid?: number
  readonly user?: string
  readonly dev?: number
  readonly ino?: number
  readonly mtimeMs?: number
  readonly size?: number
}

function canonicalLockPathSync(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    return filePath
  }
}

function readLockFileIdentitySync(filePath: string): { dev: number; ino: number; mtimeMs: number; size: number } | undefined {
  try {
    const st = lstatSync(filePath)
    return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return undefined
  }
}

function isGenuineOutsideOrMissingBoundary(reason: string | undefined): boolean {
  return reason === 'outside_allowed_roots'
    || reason === 'symlink_escapes_allowed_roots'
    || reason === 'unresolvable_parent:ENOENT'
    || reason === 'unresolvable_parent:ENOTDIR'
}

export function isUnreadableCdslckReason(reason: string | undefined): boolean {
  if (!reason) return false
  return reason === 'missing_workspace_context_in_sync_guard'
    || reason === 'symlink_forbidden'
    || reason === 'not_regular_file'
    || reason === 'lock_not_regular_file'
    || reason === 'file_too_large'
    || reason.startsWith('lock_file_too_large:')
    || reason.startsWith('lstat_failed:')
    || reason.startsWith('open_failed:')
    || reason.startsWith('lock_open_failed:')
    || reason.startsWith('read_failed:')
    || reason.startsWith('stat_failed:')
    || reason.startsWith('inspect_failed:')
    || reason.startsWith('scan_failed:')
    || reason.startsWith('path_unresolvable:')
    || reason.startsWith('unresolvable_target:')
    || reason.startsWith('unresolvable_parent:')
    || reason.startsWith('root_unresolvable:')
}

export function isConfirmableCdslckStatusAndReason(
  status: string,
  reason: string | undefined,
): boolean {
  if (status !== 'remote_host' && status !== 'unknown') return false
  return !isUnreadableCdslckReason(reason)
}

export function isConfirmableCdslckTargets(targets: readonly CdslckBlockedTarget[]): boolean {
  return targets.length > 0 && targets.every(
    t => isConfirmableCdslckStatusAndReason(t.status, t.reason),
  )
}

export function captureCdslckSnapshots(targets: readonly CdslckBlockedTarget[]): readonly ConfirmedCdslckSnapshot[] {
  const byPath = new Map<string, ConfirmedCdslckSnapshot>()
  for (const t of targets) {
    if (t.status !== 'remote_host' && t.status !== 'unknown') continue
    const canon = canonicalLockPathSync(t.path)
    const id = readLockFileIdentitySync(canon)
    byPath.set(canon, {
      path: canon,
      status: t.status,
      host: t.host,
      pid: t.pid,
      user: t.user,
      dev: id?.dev,
      ino: id?.ino,
      mtimeMs: id?.mtimeMs,
      size: id?.size,
    })
  }
  return [...byPath.values()]
}

export function matchesConfirmedCdslckSnapshots(
  currentTargets: readonly CdslckBlockedTarget[],
  snapshots: readonly ConfirmedCdslckSnapshot[],
): boolean {
  if (!isConfirmableCdslckTargets(currentTargets) || snapshots.length === 0) return false
  const byPath = new Map(snapshots.map(s => [s.path, s]))
  const matchedPaths = new Set<string>()
  for (const cur of currentTargets) {
    const canon = canonicalLockPathSync(cur.path)
    const snap = byPath.get(canon)
    if (!snap) return false
    if (cur.status !== snap.status || cur.host !== snap.host || cur.pid !== snap.pid || cur.user !== snap.user) {
      return false
    }
    const curId = readLockFileIdentitySync(canon)
    if (
      !curId
      || snap.dev === undefined
      || snap.ino === undefined
      || snap.dev !== curId.dev
      || snap.ino !== curId.ino
      || snap.mtimeMs !== curId.mtimeMs
      || snap.size !== curId.size
    ) {
      return false
    }
    matchedPaths.add(canon)
  }
  return matchedPaths.size > 0
}

export function mergeAskDecisions(
  primary: Extract<PreToolDecision, { kind: 'ask' }>,
  secondary: Extract<PreToolDecision, { kind: 'ask' }>,
): Extract<PreToolDecision, { kind: 'ask' }> {
  const readZh = (d: Extract<PreToolDecision, { kind: 'ask' }>) =>
    typeof d.displayReason === 'object' && d.displayReason
      ? (d.displayReason.zh ?? d.displayReason.en ?? d.reason ?? '')
      : (d.reason ?? '')
  const readEn = (d: Extract<PreToolDecision, { kind: 'ask' }>) =>
    typeof d.displayReason === 'object' && d.displayReason
      ? (d.displayReason.en ?? d.displayReason.zh ?? d.reason ?? '')
      : (d.reason ?? '')
  const pZh = readZh(primary).trim()
  const sZh = readZh(secondary).trim()
  const pEn = readEn(primary).trim()
  const sEn = readEn(secondary).trim()
  const zh = sZh && sZh !== pZh ? (pZh ? `${pZh}\n${sZh}` : sZh) : pZh
  const en = sEn && sEn !== pEn ? (pEn ? `${pEn} ${sEn}` : sEn) : pEn
  return {
    kind: 'ask',
    reason: zh || primary.reason || secondary.reason,
    displayReason: { zh, en },
  }
}

export function formatCdslckConfirmPrompt(
  targets: readonly CdslckBlockedTarget[],
  workspaceDir?: string,
): { readonly reason: string; readonly displayReason: { readonly zh: string; readonly en: string } } {
  const shortPath = (p: string) => {
    if (workspaceDir && p.startsWith(workspaceDir + '/')) return p.slice(workspaceDir.length + 1)
    return p
  }
  const zhLines = ['检测到远端主机或状态不明的 .cdslck 锁文件（本机无法确认进程是否已退出）：']
  const enItems: string[] = []
  for (const item of targets.slice(0, 6)) {
    const details: string[] = [formatStatusLabel(item.status)]
    if (item.host) details.push(`Host=${item.host}`)
    if (item.pid !== undefined) details.push(`PID=${item.pid}`)
    if (item.user) details.push(`User=${item.user}`)
    zhLines.push(`- ${shortPath(item.path)}（${details.join('，')}）`)
    enItems.push(`${shortPath(item.path)} (${item.status}${item.host ? `, Host=${item.host}` : ''}${item.pid !== undefined ? `, PID=${item.pid}` : ''}${item.user ? `, User=${item.user}` : ''})`)
  }
  if (targets.length > 6) {
    zhLines.push(`- 另有 ${targets.length - 6} 个远端/未知锁文件未展开`)
    enItems.push(`+${targets.length - 6} more`)
  }
  zhLines.push('请确认对应机器上的 Virtuoso 已关闭或确属本人旧锁后再允许修改或删除。')
  const zh = zhLines.join('\n')
  const en = `Remote or unknown .cdslck lock file(s): ${enItems.join('; ')}. Confirm the owning Virtuoso session is closed before modifying or removing.`
  return { reason: zh, displayReason: { zh, en } }
}

export function toCdslckGuardDenial(decision: CdslckCommandDecision): ToolGuardDenial | undefined {
  if (decision.allowed) return undefined
  return {
    info: { name: 'CdslckGuardError', code: decision.code },
    reason: decision.reason,
  }
}
