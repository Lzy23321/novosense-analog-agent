import { basename, isAbsolute, resolve } from 'node:path'

export type ReviewActionKind =
  | 'read'
  | 'write'
  | 'truncate'
  | 'delete'
  | 'move'
  | 'sos_write'
  | 'virtuoso_delete'
  | 'virtuoso_overwrite'
  | 'virtuoso_edit'
  | 'shell_escape'
  | 'library_delete'
  | 'guard_tamper'
  | 'dynamic_script'

export type BridgeGrantOp =
  | 'delete_cellview'
  | 'overwrite_cellview'
  | 'delete_maestro'
  | 'unlock_maestro'
  | 'sos_write'

export interface BridgeGrantTarget {
  readonly op: BridgeGrantOp
  readonly lib?: string
  readonly cell?: string
  readonly view?: string
  readonly name?: string
}

export interface ExtractedAction {
  readonly kind: ReviewActionKind
  readonly toolName: string
  readonly path?: string
  readonly targetPath?: string
  readonly sourceBasename?: string
  readonly targetLabel?: string
  readonly virtuosoLib?: string
  readonly virtuosoCell?: string
  readonly bridgeTarget?: BridgeGrantTarget
  readonly detail: string
}

export interface ApplyPatchEntry {
  readonly kind: 'add' | 'delete' | 'update'
  readonly path: string
  readonly moveTo?: string
}

const DRAFT_CELL_RE = /^.+__ai_draft_[A-Za-z0-9_-]+$/
const FILE_MUTATION_BINS = new Set(['rm', 'unlink', 'rmdir', 'mv', 'cp', 'truncate', 'dd', 'install', 'ln', 'tee'])
const READ_ONLY_BINS = new Set([
  'ls', 'll', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'awk', 'stat', 'file',
  'wc', 'readlink', 'realpath', 'echo', 'printf', 'diff', 'cmp', 'md5sum', 'sha256sum',
  'basename', 'dirname', 'pwd', 'which', 'type', 'id', 'whoami', 'uname', 'date', 'env',
  'printenv', 'true', 'false', 'test', '[', 'sort', 'uniq', 'cut', 'tr', 'jq', 'tree',
])
const SOS_READ_SUBCMDS = new Set(['status', 'diff', 'history', 'version', 'help', 'ls', 'objstatus', 'workarea', 'lsw'])
const SOS_DESTRUCTIVE_SUBCMDS = new Set(['discardco', 'delete', 'rm', 'remove', 'checkin', 'ci', 'purge'])
const SOS_EDIT_SUBCMDS = new Set(['co', 'checkout', 'lock', 'update', 'add', 'tag', 'create', 'import'])
const TRANSPARENT_WRAPPERS = new Set(['env', 'nohup', 'nice', 'timeout', 'stdbuf', 'command', 'exec', 'time', 'ionice'])

const PATCH_BEGIN = '*** Begin Patch'
const PATCH_END = '*** End Patch'
const PATCH_EOF = '*** End of File'
const PATCH_ADD = '*** Add File: '
const PATCH_DELETE = '*** Delete File: '
const PATCH_UPDATE = '*** Update File: '
const PATCH_MOVE = '*** Move to: '
const UNICODE_WS = /\p{White_Space}/u

export function isDraftCellName(cell: string | undefined): boolean {
  return typeof cell === 'string' && DRAFT_CELL_RE.test(cell)
}

export function isDraftPath(filePath: string | undefined): boolean {
  if (!filePath) return false
  return filePath.split(/[\\/]+/).some(segment => DRAFT_CELL_RE.test(segment))
}

/**
 * Join a raw path with workdir WITHOUT collapsing `..` across potential symlinks or dropping globs.
 * Clean paths without `..` or shell meta still resolve normally for concise labels.
 */
export function resolveMaybeRelative(rawPath: string, workdir: string): string {
  const cleaned = rawPath.trim()
  if (!cleaned) return workdir
  if (/^[$`~]/.test(cleaned)) return cleaned
  const hasTraversalOrMeta = /(?:^|[\\/])\.\.(?:$|[\\/])|[?*[\]$`]|[?*+@!]\(|\{[^}]*(?:,|\.\.)[^}]*\}/.test(cleaned)
  if (!hasTraversalOrMeta) {
    return isAbsolute(cleaned) ? resolve(cleaned) : resolve(workdir, cleaned)
  }
  if (isAbsolute(cleaned)) return cleaned
  return workdir.endsWith('/') ? `${workdir}${cleaned}` : `${workdir}/${cleaned}`
}

function trimUnicode(value: string): string {
  let start = 0
  while (start < value.length && UNICODE_WS.test(value.charAt(start))) start++
  return trimEndUnicode(value.slice(start))
}

function trimEndUnicode(value: string): string {
  let end = value.length
  while (end > 0 && UNICODE_WS.test(value.charAt(end - 1))) end--
  return value.slice(0, end)
}

/**
 * Mirrors @deepseek-ai/dsh-fs-patch parsePatch state machine & Unicode whitespace rules.
 * Returns null on syntax error so callers fail conservatively rather than using partial results.
 */
export function parseApplyPatchHeaders(input: string): ApplyPatchEntry[] | null {
  let lines = trimUnicode(input).split(/\r?\n/u)
  if (lines.length === 0) return null
  const first = lines[0]
  const last = lines[lines.length - 1]
  if (['<<EOF', "<<'EOF'", '<<"EOF"'].includes(first) && last.endsWith('EOF') && lines.length >= 4) {
    lines = lines.slice(1, -1)
  }
  if (lines.length < 2) return null
  if (trimUnicode(lines[0]) !== PATCH_BEGIN || trimUnicode(lines[lines.length - 1]) !== PATCH_END) {
    return null
  }
  lines = lines.map((text, index) => (index < lines.length - 1 ? text.replace(/\r$/u, '') : text))

  interface ActiveOp {
    kind: 'add' | 'delete' | 'update'
    path: string
    moveTo?: string
    hunkCount: number
    currentHunkEmpty: boolean
    eofMarked: boolean
  }

  const ops: ActiveOp[] = []
  let ended = false

  const ensureValidUpdate = (op: ActiveOp | undefined): boolean => {
    if (!op || op.kind !== 'update') return true
    return op.hunkCount > 0 && !op.currentHunkEmpty
  }

  for (let i = 1; i < lines.length; i++) {
    const rawLine = lines[i]
    const isLast = i === lines.length - 1
    const current = ops.at(-1)
    const header = current?.kind === 'update' && !isLast ? trimEndUnicode(rawLine) : trimUnicode(rawLine)

    if (ended && !isLast) {
      if (trimUnicode(rawLine) !== '') return null
      continue
    }

    if (header === PATCH_END) {
      if (!ensureValidUpdate(current)) return null
      ended = true
      continue
    }

    if (header.startsWith(PATCH_ADD)) {
      if (!ensureValidUpdate(current)) return null
      const path = header.slice(PATCH_ADD.length)
      if (!path) return null
      ops.push({ kind: 'add', path, hunkCount: 0, currentHunkEmpty: false, eofMarked: false })
      continue
    }

    if (header.startsWith(PATCH_DELETE)) {
      if (!ensureValidUpdate(current)) return null
      const path = header.slice(PATCH_DELETE.length)
      if (!path) return null
      ops.push({ kind: 'delete', path, hunkCount: 0, currentHunkEmpty: false, eofMarked: false })
      continue
    }

    if (header.startsWith(PATCH_UPDATE)) {
      if (!ensureValidUpdate(current)) return null
      const path = header.slice(PATCH_UPDATE.length)
      if (!path) return null
      ops.push({ kind: 'update', path, hunkCount: 0, currentHunkEmpty: false, eofMarked: false })
      continue
    }

    if (ops.length === 0 && header.startsWith('*** Environment ID:')) {
      return null
    }

    if (current?.kind === 'add' && rawLine.startsWith('+')) {
      continue
    }

    if (current?.kind === 'update') {
      const text = trimEndUnicode(rawLine)
      const isMarker = text === '@@' || text.startsWith('@@ ')
      if (current.eofMarked) {
        if (text === '') continue
        if (!isMarker) return null
      }
      if (current.hunkCount === 0 && current.moveTo === undefined && text.startsWith(PATCH_MOVE)) {
        const dest = text.slice(PATCH_MOVE.length)
        if (!dest) return null
        current.moveTo = dest
        continue
      }
      if (isMarker) {
        if (current.hunkCount > 0 && current.currentHunkEmpty) return null
        current.hunkCount++
        current.currentHunkEmpty = true
        current.eofMarked = false
        continue
      }
      if (text === PATCH_EOF) {
        if (current.hunkCount > 0) {
          if (current.currentHunkEmpty) return null
          current.eofMarked = true
        }
        continue
      }
      const prefix = rawLine[0]
      if (rawLine !== '' && prefix !== ' ' && prefix !== '+' && prefix !== '-') {
        return null
      }
      if (current.hunkCount === 0) current.hunkCount = 1
      current.currentHunkEmpty = false
      continue
    }

    return null
  }

  return ops.map(({ kind, path, moveTo }) => ({ kind, path, ...(moveTo ? { moveTo } : {}) }))
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let buf = ''
  let quote: '"' | "'" | null = null
  let inToken = false
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) buf += segment[++i]
      else if (ch === quote) quote = null
      else buf += ch
      continue
    }
    if (ch === '#' && !inToken) break
    if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      buf += segment[++i]
      inToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(buf)
        buf = ''
        inToken = false
      }
      continue
    }
    buf += ch
    inToken = true
  }
  if (inToken) tokens.push(buf)
  return tokens
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = []
  let start = 0
  let quote: '"' | "'" | null = null
  let extglobDepth = 0
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      if (ch === '\\' && quote === '"') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if ((ch === '?' || ch === '*' || ch === '+' || ch === '@' || ch === '!') && command[i + 1] === '(') {
      extglobDepth++
      i++
      continue
    }
    if (extglobDepth > 0) {
      if (ch === '(') {
        extglobDepth++
        continue
      }
      if (ch === ')') {
        extglobDepth--
        continue
      }
    }
    if (ch === ';' || ch === '\n' || (ch === '|' && extglobDepth === 0) || (ch === '&' && command[i + 1] === '&')) {
      const part = command.slice(start, i).trim()
      if (part) segments.push(part)
      if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) i++
      start = i + 1
    }
  }
  const tail = command.slice(start).trim()
  if (tail) segments.push(tail)
  return segments
}

function unwrapTokens(raw: string[]): string[] {
  let idx = 0
  while (idx < raw.length) {
    const tok = raw[idx]
    if (/^[A-Za-z_]\w*=/.test(tok)) {
      idx++
      continue
    }
    const base = basename(tok)
    if (!TRANSPARENT_WRAPPERS.has(base)) break
    idx++
    while (idx < raw.length && raw[idx].startsWith('-')) {
      const flag = raw[idx]
      idx++
      if ((base === 'env' && (flag === '-u' || flag === '-C'))
        || (base === 'timeout' && (flag === '-k' || flag === '-s'))
        || (base === 'nice' && flag === '-n')) {
        idx++
      }
    }
    if (base === 'timeout' && idx < raw.length && /^\d+(?:\.\d+)?[smhd]?$/.test(raw[idx])) idx++
  }
  return raw.slice(idx)
}

function stripSkillComments(text: string): string {
  let out = ''
  let state: 'code' | 'string' | 'block' = 'code'
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (state === 'block') {
      if (ch === '*' && text[i + 1] === '/') {
        state = 'code'
        i++
      }
      continue
    }
    if (state === 'string') {
      out += ch
      if (ch === '\\' && i + 1 < text.length) out += text[++i]
      else if (ch === '"') state = 'code'
      continue
    }
    if (ch === '"') {
      state = 'string'
      out += ch
    } else if (ch === '/' && text[i + 1] === '*') {
      state = 'block'
      i++
    } else {
      out += ch
    }
  }
  return out
}

function findBalancedCalls(text: string, fnPattern: RegExp): Array<{ readonly name: string; readonly argStr: string }> {
  const results: Array<{ readonly name: string; readonly argStr: string }> = []
  const re = new RegExp(fnPattern.source, fnPattern.flags.includes('g') ? fnPattern.flags : fnPattern.flags + 'g')
  for (const m of text.matchAll(re)) {
    const name = m[1]
    const openIdx = (m.index ?? 0) + m[0].length - 1
    let depth = 1
    let quote: '"' | "'" | null = null
    let i = openIdx + 1
    for (; i < text.length && depth > 0; i++) {
      const ch = text[i]
      if (quote) {
        if (ch === '\\') i++
        else if (ch === quote) quote = null
        continue
      }
      if (ch === '"' || ch === "'") quote = ch
      else if (ch === '(') depth++
      else if (ch === ')') depth--
    }
    if (depth === 0) {
      results.push({ name, argStr: text.slice(openIdx + 1, i - 1) })
    }
  }
  return results
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = []
  let start = 0
  let depth = 0
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1)
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = text.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

function parseStringLiteral(expr: string | undefined): string | undefined {
  if (!expr) return undefined
  const m = /^(['"])([^'"]*)\1$/.exec(expr.trim())
  return m ? m[2] : undefined
}

const EDITOR_SIGNATURES: Record<string, {
  readonly offset: number
  readonly defaultView: string
  readonly positionalViewIdx: number
  readonly positionalModeIdx: number
}> = {
  SchematicEditor: { offset: 1, defaultView: 'schematic', positionalViewIdx: 3, positionalModeIdx: 4 },
  LayoutEditor: { offset: 1, defaultView: 'layout', positionalViewIdx: 3, positionalModeIdx: 4 },
  SymbolEditor: { offset: 1, defaultView: 'symbol', positionalViewIdx: 3, positionalModeIdx: 5 },
  open_cell_view: { offset: 0, defaultView: 'layout', positionalViewIdx: -1, positionalModeIdx: -1 },
  run_il_file: { offset: 1, defaultView: 'layout', positionalViewIdx: -1, positionalModeIdx: -1 },
}

function parsePythonEditorCall(fnName: string, argStr: string): {
  readonly mode?: string
  readonly isDynamicMode: boolean
  readonly lib?: string
  readonly cell?: string
  readonly view?: string
} {
  const sig = EDITOR_SIGNATURES[fnName]
  const rawArgs = splitTopLevelCommas(argStr)
  const positional: string[] = []
  const kwargs = new Map<string, string>()
  for (const part of rawArgs) {
    const kw = /^([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(part)
    if (kw) kwargs.set(kw[1], kw[2].trim())
    else positional.push(part)
  }

  const rawMode = kwargs.get('mode') ?? (sig.positionalModeIdx >= 0 ? positional[sig.positionalModeIdx] : undefined)
  const mode = rawMode === undefined ? 'a' : parseStringLiteral(rawMode)
  const isDynamicMode = rawMode !== undefined && mode === undefined

  const lib = parseStringLiteral(kwargs.get('lib')) ?? parseStringLiteral(positional[sig.offset])
  const cell = parseStringLiteral(kwargs.get('cell')) ?? parseStringLiteral(positional[sig.offset + 1])

  const rawView = kwargs.get('view') ?? (sig.positionalViewIdx >= 0 ? positional[sig.positionalViewIdx] : undefined)
  let view: string | undefined
  if (rawView === undefined || rawView === 'None') {
    view = lib && cell ? sig.defaultView : undefined
  } else {
    // Explicit dynamic expression like `view=target` MUST stay undefined rather than guessing default.
    view = parseStringLiteral(rawView)
  }

  return { mode, isDynamicMode, lib, cell, view }
}

function extractVirtuosoSignals(command: string, toolName: string): ExtractedAction[] {
  const actions: ExtractedAction[] = []
  const mentionsBridgeOrSkill = /virtuoso_bridge|virtuoso-bridge|execute_skill|load_il|run_il_file|open_cell_view|SchematicEditor|LayoutEditor|SymbolEditor|ddDeleteObj|dbDeleteCellView|dbOpenCellViewByType|axlRemoveTest|maeDelete|axlRemoveHistory|axlDeleteHistory|axlSetHistoryEntryLocked|delete_library|rename_library|unlock_history|set_history_lock/i.test(command)
  if (!mentionsBridgeOrSkill) return actions

  const cleaned = stripSkillComments(command).replace(/\\(["'])/g, '$1')
  const quoted = (s: string) => s.replace(/^['"]|['"]$/g, '')

  const escapeMatch = /\b(sh|system|csh|ipcBeginProcess|ipcBatchProcess)\s*\(/.exec(cleaned)
  if (escapeMatch && /execute_skill|virtuoso[-_]bridge|load_il|run_il_file|progn|ddGetObj|dbOpenCellView/i.test(cleaned)) {
    actions.push({ kind: 'shell_escape', toolName, detail: `SKILL 宿主机命令逃逸调用 ${escapeMatch[1]}(...)` })
  }

  for (const m of cleaned.matchAll(/\b(?:delete_library|rename_library)\s*\(\s*(?:[^,)]+,\s*)?(?:name\s*=\s*)?(['"][^'"]+['"])/g)) {
    const lib = quoted(m[1])
    actions.push({ kind: 'library_delete', toolName, targetLabel: lib, detail: `删除或重命名整个设计库 ${lib}` })
  }
  for (const m of cleaned.matchAll(/ddDeleteObj\s*\(\s*ddGetObj\s*\(\s*(['"][^'"]+['"])\s*(?:nil\s*){0,3}\)\s*\)/g)) {
    const lib = quoted(m[1])
    actions.push({ kind: 'library_delete', toolName, targetLabel: lib, detail: `SKILL ddDeleteObj 删除整个设计库 ${lib}` })
  }
  const libVars = new Map<string, string>()
  for (const m of cleaned.matchAll(/\b([A-Za-z_]\w*)\s*=\s*ddGetObj\s*\(\s*(['"][^'"]+['"])\s*(?:nil\s*){0,3}\)/g)) {
    libVars.set(m[1], quoted(m[2]))
  }
  for (const m of cleaned.matchAll(/ddDeleteObj\s*\(\s*([A-Za-z_]\w*)\s*\)/g)) {
    const lib = libVars.get(m[1])
    if (lib) {
      actions.push({ kind: 'library_delete', toolName, targetLabel: lib, detail: `SKILL ddDeleteObj(${m[1]}) 删除整个设计库 ${lib}` })
    }
  }

  for (const m of cleaned.matchAll(/ddDeleteObj\s*\(\s*ddGetObj\s*\(\s*(['"][^'"]+['"])\s+(['"][^'"]+['"])(?:\s+(['"][^'"]+['"]))?/g)) {
    const lib = quoted(m[1])
    const cell = quoted(m[2])
    const view = m[3] ? quoted(m[3]) : undefined
    const targetLabel = view ? `${lib}/${cell}/${view}` : `${lib}/${cell}`
    actions.push({
      kind: 'virtuoso_delete',
      toolName,
      targetLabel,
      virtuosoLib: lib,
      virtuosoCell: cell,
      bridgeTarget: { op: 'delete_cellview', lib, cell, ...(view ? { view } : {}) },
      detail: `SKILL ddDeleteObj 删除 ${targetLabel}`,
    })
  }
  for (const m of cleaned.matchAll(/dbDeleteCellView\s*\(\s*(['"][^'"]+['"])\s+(['"][^'"]+['"])\s+(['"][^'"]+['"])/g)) {
    const [lib, cell, view] = [quoted(m[1]), quoted(m[2]), quoted(m[3])]
    const targetLabel = `${lib}/${cell}/${view}`
    actions.push({
      kind: 'virtuoso_delete',
      toolName,
      targetLabel,
      virtuosoLib: lib,
      virtuosoCell: cell,
      bridgeTarget: { op: 'delete_cellview', lib, cell, view },
      detail: `SKILL dbDeleteCellView 删除 ${targetLabel}`,
    })
  }
  if (/\b(?:ddDeleteObj|dbDeleteCellView)\s*\(/.test(cleaned) && !actions.some(a => a.kind === 'library_delete' || a.kind === 'virtuoso_delete')) {
    actions.push({
      kind: 'virtuoso_delete',
      toolName,
      bridgeTarget: { op: 'delete_cellview' },
      detail: 'SKILL 动态调用 ddDeleteObj / dbDeleteCellView 删除 Virtuoso 对象',
    })
  }

  for (const call of findBalancedCalls(cleaned, /\b(axlRemoveTest|maeDeleteTest|axlRemoveHistoryEntry|maeDeleteHistory|axlDeleteHistoryEntry)\s*\(/g)) {
    const literalName = [...call.argStr.matchAll(/(['"])([^'"]+)\1/g)].map(x => x[2]).at(-1)
    actions.push({
      kind: 'virtuoso_delete',
      toolName,
      targetLabel: literalName ? `Maestro:${literalName}` : call.name,
      bridgeTarget: { op: 'delete_maestro', ...(literalName ? { name: literalName } : {}) },
      detail: `删除 Maestro Test/History (${call.name}${literalName ? ` ${literalName}` : ''})`,
    })
  }
  for (const call of findBalancedCalls(cleaned, /\b(unlock_history|set_history_lock|axlSetHistoryEntryLocked)\s*\(/gi)) {
    const isUnlock = /^unlock_history$/i.test(call.name) || /\b(?:False|nil)\b/i.test(call.argStr)
    if (!isUnlock) continue
    const literalName = [...call.argStr.matchAll(/(['"])([^'"]+)\1/g)].map(x => x[2]).at(-1)
    actions.push({
      kind: 'virtuoso_delete',
      toolName,
      targetLabel: literalName ? `Maestro:${literalName}` : 'Maestro History',
      bridgeTarget: { op: 'unlock_maestro', ...(literalName ? { name: literalName } : {}) },
      detail: `解锁受保护的 Maestro History${literalName ? ` (${literalName})` : ''}`,
    })
  }

  for (const call of findBalancedCalls(cleaned, /\b(SchematicEditor|LayoutEditor|SymbolEditor|open_cell_view|run_il_file)\s*\(/g)) {
    const parsed = parsePythonEditorCall(call.name, call.argStr)
    const targetLabel = [parsed.lib, parsed.cell, parsed.view].filter(Boolean).join('/') || undefined
    if (parsed.mode === 'w' || parsed.isDynamicMode) {
      actions.push({
        kind: 'virtuoso_overwrite',
        toolName,
        targetLabel,
        virtuosoLib: parsed.lib,
        virtuosoCell: parsed.cell,
        bridgeTarget: {
          op: 'overwrite_cellview',
          ...(parsed.lib ? { lib: parsed.lib } : {}),
          ...(parsed.cell ? { cell: parsed.cell } : {}),
          ...(parsed.view ? { view: parsed.view } : {}),
        },
        detail: parsed.isDynamicMode
          ? `以动态 mode 打开 ${targetLabel ?? 'CellView'}`
          : `以清空覆盖模式 mode="w" 打开 ${targetLabel ?? 'CellView'}`,
      })
    } else if (parsed.mode !== 'r') {
      actions.push({
        kind: 'virtuoso_edit',
        toolName,
        targetLabel,
        virtuosoLib: parsed.lib,
        virtuosoCell: parsed.cell,
        detail: `${call.name} 编辑 ${targetLabel ?? 'CellView'}`,
      })
    }
  }

  // Support 4-arg, 5-arg, and 6-arg dbOpenCellViewByType; non-safe or dynamic slot-4 mode is potential overwrite.
  const dbOpenCalls = [
    ...findBalancedCalls(cleaned, /\b(dbOpenCellViewByType)\s*\(/g),
    ...findBalancedCalls(cleaned, /(\()\s*dbOpenCellViewByType\s+/g).map(c => ({
      name: 'dbOpenCellViewByType',
      argStr: c.argStr.replace(/^\s*dbOpenCellViewByType\s+/, ''),
    })),
  ]
  for (const call of dbOpenCalls) {
    const skillArgs = splitSkillArgs(call.argStr)
    const lib = parseStringLiteral(skillArgs[0])
    const cell = parseStringLiteral(skillArgs[1])
    const view = parseStringLiteral(skillArgs[2])
    const targetLabel = [lib, cell, view].filter(Boolean).join('/') || undefined
    let isPotentialOverwrite = false
    let literalMode: string | undefined
    if (skillArgs.length >= 5) {
      literalMode = parseStringLiteral(skillArgs[4])
      const isSafe = literalMode === 'r' || literalMode === 'a' || skillArgs[4] === 'nil'
      isPotentialOverwrite = !isSafe
    } else if (skillArgs.length === 4) {
      literalMode = parseStringLiteral(skillArgs[3])
      isPotentialOverwrite = literalMode === 'w'
    }
    if (isPotentialOverwrite) {
      actions.push({
        kind: 'virtuoso_overwrite',
        toolName,
        targetLabel,
        virtuosoLib: lib,
        virtuosoCell: cell,
        bridgeTarget: {
          op: 'overwrite_cellview',
          ...(lib ? { lib } : {}),
          ...(cell ? { cell } : {}),
          ...(view ? { view } : {}),
        },
        detail: literalMode === 'w'
          ? `SKILL dbOpenCellViewByType(..., "w") 清空覆盖 ${targetLabel ?? 'CellView'}`
          : `SKILL dbOpenCellViewByType 动态模式打开 ${targetLabel ?? 'CellView'}`,
      })
    } else if (literalMode !== 'r') {
      actions.push({
        kind: 'virtuoso_edit',
        toolName,
        targetLabel,
        virtuosoLib: lib,
        virtuosoCell: cell,
        detail: `SKILL dbOpenCellViewByType 编辑 ${targetLabel ?? 'CellView'}`,
      })
    }
  }

  if (!actions.length && /\b(?:SchematicEditor|LayoutEditor|SymbolEditor|open_cell_view|execute_skill|load_il|run_il_file|execute_operations)\b/.test(cleaned)) {
    actions.push({ kind: 'virtuoso_edit', toolName, detail: '通过 Virtuoso Bridge 执行编辑或 SKILL 脚本' })
  }

  return actions
}

function splitSkillArgs(text: string): string[] {
  const args: string[] = []
  let i = 0
  const n = text.length
  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++
    if (i >= n) break
    const start = i
    if (text[i] === '"' || text[i] === "'") {
      const q = text[i++]
      while (i < n) {
        if (text[i] === '\\' && i + 1 < n) { i += 2; continue }
        if (text[i++] === q) break
      }
      args.push(text.slice(start, i))
      continue
    }
    let depth = 0
    while (i < n) {
      const ch = text[i]
      if (ch === '"' || ch === "'") {
        const q = text[i++]
        while (i < n) {
          if (text[i] === '\\' && i + 1 < n) { i += 2; continue }
          if (text[i++] === q) break
        }
        continue
      }
      if (ch === '(') { depth++; i++; continue }
      if (ch === ')') { depth = Math.max(0, depth - 1); i++; continue }
      if (depth === 0 && /\s/.test(ch)) break
      i++
    }
    args.push(text.slice(start, i))
  }
  return args
}

function extractRedirections(segment: string): Array<{ readonly op: '>' | '>>'; readonly dest: string }> {
  const redirs: Array<{ readonly op: '>' | '>>'; readonly dest: string }> = []
  let quote: '"' | "'" | null = null
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') break
    if (ch !== '>') continue
    const isAppend = segment[i + 1] === '>'
    if (isAppend) i++
    let j = i + 1
    while (j < segment.length && /\s/.test(segment[j])) j++
    if (j >= segment.length || segment[j] === '&') continue
    let dest = ''
    let dQuote: '"' | "'" | null = null
    while (j < segment.length) {
      const c = segment[j]
      if (dQuote) {
        if (c === '\\' && dQuote === '"' && j + 1 < segment.length) dest += segment[++j]
        else if (c === dQuote) dQuote = null
        else dest += c
        j++
        continue
      }
      if (c === '"' || c === "'") { dQuote = c; j++; continue }
      if (c === '\\' && j + 1 < segment.length) { dest += segment[++j]; j++; continue }
      if (/[\s;|&<>]/.test(c)) break
      dest += c
      j++
    }
    if (dest && dest !== '/dev/null') {
      redirs.push({ op: isAppend ? '>>' : '>', dest })
    }
    i = j - 1
  }
  return redirs
}

function parseCopyMoveArgs(args: string[]): {
  readonly sources: string[]
  readonly dest?: string
  readonly isExplicitDir: boolean
} {
  let targetDir: string | undefined
  let isExplicitDir = false
  const positional: string[] = []
  let afterDoubleDash = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!afterDoubleDash && a === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash) {
      if (a === '-t' || a === '--target-directory') {
        targetDir = args[++i]
        isExplicitDir = true
        continue
      }
      if (a.startsWith('--target-directory=')) {
        targetDir = a.slice('--target-directory='.length)
        isExplicitDir = true
        continue
      }
      if (/^-[A-Za-z]*t/.test(a)) {
        const tIdx = a.indexOf('t')
        const attached = a.slice(tIdx + 1)
        targetDir = attached || args[++i]
        isExplicitDir = true
        continue
      }
      if (a === '-S' || a === '--suffix' || a === '--backup') {
        if (a === '-S' || a === '--suffix') i++
        continue
      }
      if (a.startsWith('-')) continue
    }
    positional.push(a)
  }
  if (targetDir) return { sources: positional, dest: targetDir, isExplicitDir }
  if (positional.length < 2) return { sources: [], dest: undefined, isExplicitDir: false }
  return { sources: positional.slice(0, -1), dest: positional.at(-1), isExplicitDir: false }
}

function extractBashActions(command: string, workdir: string): ExtractedAction[] {
  const actions: ExtractedAction[] = []

  const GUARD_ENV_NAME_RE = /^DSH_NOVOSENSE_(?:REVIEW_MODE|APPROVED_TARGETS)$/
  const GUARD_ENV_ASSIGN_RE = /^DSH_NOVOSENSE_(?:REVIEW_MODE|APPROVED_TARGETS)=/

  actions.push(...extractVirtuosoSignals(command, 'bash'))

  const segments = splitShellSegments(command)
  let sawUnknownOrDynamic = false
  let effectiveCwd = workdir

  for (const seg of segments) {
    // Capture output redirections anywhere outside quotes (including `echo a>/pdk/a`, `1>/pdk/a`).
    for (const redir of extractRedirections(seg)) {
      actions.push({
        kind: redir.op === '>' ? 'truncate' : 'write',
        toolName: 'bash',
        path: resolveMaybeRelative(redir.dest, effectiveCwd),
        detail: `${redir.op === '>' ? '覆盖重定向' : '追加重定向'} ${redir.dest}`,
      })
    }

    const rawTokens = tokenizeSegment(seg)
    // Detect real env tampering on shell tokens (unset / env -u / export / leading assignment), never inside echo strings.
    let tamperDetected = false
    for (let ti = 0; ti < rawTokens.length; ti++) {
      const tok = rawTokens[ti]
      const baseTok = basename(tok)
      if (ti === 0 && (baseTok === 'unset' || baseTok === 'export' || baseTok === 'declare' || baseTok === 'typeset')) {
        if (rawTokens.slice(1).some(a => GUARD_ENV_NAME_RE.test(a) || GUARD_ENV_ASSIGN_RE.test(a))) {
          tamperDetected = true
          break
        }
      }
      if (baseTok === 'env') {
        for (let ei = ti + 1; ei < rawTokens.length; ei++) {
          const ea = rawTokens[ei]
          if (ea === '-u' && rawTokens[ei + 1] && GUARD_ENV_NAME_RE.test(rawTokens[ei + 1])) {
            tamperDetected = true
            break
          }
          if (ea.startsWith('-u') && GUARD_ENV_NAME_RE.test(ea.slice(2))) {
            tamperDetected = true
            break
          }
          if (GUARD_ENV_ASSIGN_RE.test(ea)) {
            tamperDetected = true
            break
          }
          if (!ea.startsWith('-') && !ea.includes('=')) break
        }
        if (tamperDetected) break
      }
      if (GUARD_ENV_ASSIGN_RE.test(tok)) {
        tamperDetected = true
        break
      }
      if (!tok.includes('=') && !TRANSPARENT_WRAPPERS.has(baseTok)) break
    }
    if (tamperDetected) {
      actions.push({ kind: 'guard_tamper', toolName: 'bash', detail: '试图清除或篡改 DSH_NOVOSENSE_* 审查上下文环境变量' })
    }

    const tokens = unwrapTokens(rawTokens)
    if (!tokens.length) continue
    const bin = basename(tokens[0])
    const args = tokens.slice(1)

    if (bin === 'cd') {
      const target = args.find(a => a !== '--' && !a.startsWith('-'))
      if (target && !/^[$`~]/.test(target)) effectiveCwd = resolveMaybeRelative(target, effectiveCwd)
      continue
    }

    if (bin === 'soscmd') {
      const subIdx = args.findIndex(a => !a.startsWith('-'))
      const sub = subIdx >= 0 ? args[subIdx].toLowerCase() : ''
      if (SOS_READ_SUBCMDS.has(sub)) {
        actions.push({ kind: 'read', toolName: 'bash', detail: `soscmd ${sub}` })
        continue
      }
      const targets: string[] = []
      for (let i = subIdx + 1; i < args.length; i++) {
        const a = args[i]
        if (a === '-m' || a === '-C' || a === '-comment' || a === '-aLog' || a === '-N') {
          i++
          continue
        }
        if (a.startsWith('-')) continue
        targets.push(resolveMaybeRelative(a, effectiveCwd))
      }
      if (SOS_DESTRUCTIVE_SUBCMDS.has(sub) || (sub === 'exitsos' && args.some(a => a === '-F' || a === '--force'))) {
        if (targets.length === 0) {
          actions.push({
            kind: 'sos_write',
            toolName: 'bash',
            targetLabel: `soscmd ${sub}`,
            bridgeTarget: { op: 'sos_write', name: sub },
            detail: `Cliosoft SOS 破坏性命令 soscmd ${sub}`,
          })
        } else {
          for (const tp of targets) {
            actions.push({
              kind: 'sos_write',
              toolName: 'bash',
              path: tp,
              targetLabel: `soscmd ${sub} ${tp}`,
              bridgeTarget: { op: 'sos_write', name: sub },
              detail: `Cliosoft SOS 破坏性命令 soscmd ${sub} ${tp}`,
            })
          }
        }
      } else if (SOS_EDIT_SUBCMDS.has(sub)) {
        if (targets.length === 0) {
          actions.push({ kind: 'write', toolName: 'bash', path: effectiveCwd, detail: `soscmd ${sub}` })
        } else {
          for (const tp of targets) {
            actions.push({ kind: 'write', toolName: 'bash', path: tp, detail: `soscmd ${sub} ${tp}` })
          }
        }
      } else {
        actions.push({ kind: 'write', toolName: 'bash', path: targets[0] ?? effectiveCwd, detail: `soscmd ${sub || '(unknown)'}` })
      }
      continue
    }

    if (bin === 'rm' || bin === 'unlink' || bin === 'rmdir') {
      const paths = args.filter(a => a !== '--' && !a.startsWith('-'))
      for (const p of paths) {
        actions.push({
          kind: 'delete',
          toolName: 'bash',
          path: resolveMaybeRelative(p, effectiveCwd),
          detail: `${bin} ${p}`,
        })
      }
      if (!paths.length) sawUnknownOrDynamic = true
      continue
    }

    if (bin === 'mv') {
      const { sources, dest, isExplicitDir } = parseCopyMoveArgs(args)
      if (dest && sources.length) {
        const resolvedDest = resolveMaybeRelative(dest, effectiveCwd)
        for (const s of sources) {
          const srcBase = /[*?$[\]`]/.test(s) ? undefined : basename(s)
          const effectiveTarget = isExplicitDir && srcBase
            ? `${resolvedDest.replace(/\/$/, '')}/${srcBase}`
            : resolvedDest
          actions.push({
            kind: 'move',
            toolName: 'bash',
            path: resolveMaybeRelative(s, effectiveCwd),
            targetPath: effectiveTarget,
            ...(srcBase ? { sourceBasename: srcBase } : {}),
            detail: `mv ${s} -> ${dest}`,
          })
        }
      }
      continue
    }

    if (bin === 'cp') {
      // Only destination is mutated; reading from read-only PDK into scratch is completely safe.
      const { sources, dest, isExplicitDir } = parseCopyMoveArgs(args)
      if (dest && sources.length) {
        const resolvedDest = resolveMaybeRelative(dest, effectiveCwd)
        actions.push({
          kind: 'truncate',
          toolName: 'bash',
          path: resolvedDest,
          detail: `cp -> ${dest}`,
        })
        for (const s of sources) {
          const srcBase = /[*?$[\]`]/.test(s) ? undefined : basename(s)
          if (!srcBase) continue
          actions.push({
            kind: 'truncate',
            toolName: 'bash',
            path: isExplicitDir ? `${resolvedDest.replace(/\/$/, '')}/${srcBase}` : resolvedDest,
            sourceBasename: srcBase,
            detail: `cp ${s} -> ${dest}`,
          })
        }
      }
      continue
    }

    if (bin === 'tee') {
      const append = args.some(a => a === '-a' || a === '--append' || /^-[A-Za-z]*a/.test(a))
      for (const p of args.filter(a => a !== '--' && !a.startsWith('-'))) {
        if (p === '/dev/null') continue
        actions.push({
          kind: append ? 'write' : 'truncate',
          toolName: 'bash',
          path: resolveMaybeRelative(p, effectiveCwd),
          detail: `tee${append ? ' -a' : ''} ${p}`,
        })
      }
      continue
    }

    if (bin === 'truncate') {
      for (let i = 0; i < args.length; i++) {
        const a = args[i]
        if (a === '-s' || a === '--size' || a === '-r' || a === '--reference') {
          i++
          continue
        }
        if (a === '--' || a.startsWith('-')) continue
        actions.push({
          kind: 'truncate',
          toolName: 'bash',
          path: resolveMaybeRelative(a, effectiveCwd),
          detail: `truncate ${a}`,
        })
      }
      continue
    }

    if (bin === 'dd') {
      for (const a of args) {
        if (a.startsWith('of=')) {
          const dest = a.slice(3)
          if (dest && dest !== '/dev/null') {
            actions.push({
              kind: 'truncate',
              toolName: 'bash',
              path: resolveMaybeRelative(dest, effectiveCwd),
              detail: `dd of=${dest}`,
            })
          }
        }
      }
      continue
    }

    if (FILE_MUTATION_BINS.has(bin)) {
      for (const p of args.filter(a => a !== '--' && !a.startsWith('-'))) {
        actions.push({
          kind: 'write',
          toolName: 'bash',
          path: resolveMaybeRelative(p, effectiveCwd),
          detail: `${bin} ${p}`,
        })
      }
      continue
    }

    if (bin === 'sed') {
      let inPlace = false
      let sawScript = false
      let afterDoubleDash = false
      const files: string[] = []
      for (let i = 0; i < args.length; i++) {
        const a = args[i]
        if (!afterDoubleDash && a === '--') {
          afterDoubleDash = true
          continue
        }
        if (!afterDoubleDash && a.startsWith('--')) {
          if (a === '--in-place' || a.startsWith('--in-place=')) inPlace = true
          else if (a === '--expression' || a === '--file') { sawScript = true; i++ }
          else if (a.startsWith('--expression=') || a.startsWith('--file=')) sawScript = true
          continue
        }
        if (!afterDoubleDash && a.startsWith('-') && a.length > 1) {
          // Walk short flags in order; stop once an option consuming an attached value (i/e/f) is seen.
          for (let j = 1; j < a.length; j++) {
            const ch = a[j]
            if (ch === 'i') {
              inPlace = true
              break
            }
            if (ch === 'e' || ch === 'f') {
              sawScript = true
              if (j === a.length - 1) i++
              break
            }
          }
          continue
        }
        if (!sawScript) {
          sawScript = true
          continue
        }
        files.push(a)
      }
      if (!inPlace) {
        actions.push({ kind: 'read', toolName: 'bash', detail: 'sed read' })
        continue
      }
      for (const f of files) {
        actions.push({
          kind: 'write',
          toolName: 'bash',
          path: resolveMaybeRelative(f, effectiveCwd),
          detail: `sed -i ${f}`,
        })
      }
      continue
    }

    if (bin === 'find' && (args.includes('-delete') || args.some(a => a === '-exec' || a === '-execdir'))) {
      const root = args.find(a => !a.startsWith('-') && a !== '!' && a !== '(' && a !== ')') ?? '.'
      actions.push({
        kind: 'delete',
        toolName: 'bash',
        path: resolveMaybeRelative(root, effectiveCwd),
        detail: `find 批量删除/执行 (${root})`,
      })
      continue
    }

    if (bin === 'xargs' && args.some(a => a === 'rm' || a === 'unlink' || a === 'mv')) {
      actions.push({ kind: 'delete', toolName: 'bash', path: effectiveCwd, detail: `xargs 批量文件删除 (${seg.slice(0, 80)})` })
      continue
    }

    if (bin === 'git') {
      const sub = args.find(a => !a.startsWith('-')) ?? ''
      if (['status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files'].includes(sub)) {
        actions.push({ kind: 'read', toolName: 'bash', detail: `git ${sub}` })
      } else {
        actions.push({ kind: 'write', toolName: 'bash', path: effectiveCwd, detail: `git ${sub}` })
      }
      continue
    }

    if (READ_ONLY_BINS.has(bin)) {
      actions.push({ kind: 'read', toolName: 'bash', detail: bin })
      continue
    }

    if (/^(?:python\d*(?:\.\d+)*|node|perl)$/.test(bin)) {
      if (/\b(?:rmtree|unlink|remove|rmSync|rmdir|ddDeleteObj|dbDeleteCellView|soscmd)\b/.test(seg)) {
        actions.push({ kind: 'dynamic_script', toolName: 'bash', path: effectiveCwd, detail: `${bin} 动态脚本含删除或受保护操作` })
      }
      continue
    }

    sawUnknownOrDynamic = true
  }

  if (!actions.length && sawUnknownOrDynamic) {
    actions.push({ kind: 'read', toolName: 'bash', detail: command.slice(0, 100) })
  }
  return actions
}

export function extractToolActions(toolName: string, args: unknown, workdir: string): ExtractedAction[] {
  const record = args && typeof args === 'object' ? args as Record<string, unknown> : {}

  if (toolName === 'bash') {
    const command = typeof record.command === 'string' ? record.command : ''
    if (!command.trim()) return []
    const rawWorkdir = typeof record.workdir === 'string' && record.workdir.trim()
      ? resolveMaybeRelative(record.workdir, workdir)
      : workdir
    return extractBashActions(command, rawWorkdir)
  }

  if (toolName === 'apply_patch') {
    const input = typeof record.input === 'string' ? record.input : ''
    if (!input.trim()) return []
    const parsed = parseApplyPatchHeaders(input)
    if (parsed === null) {
      return [{ kind: 'dynamic_script', toolName, detail: '无法解析或语法异常的 apply_patch 变更' }]
    }
    const actions: ExtractedAction[] = []
    for (const entry of parsed) {
      const resolvedPath = resolveMaybeRelative(entry.path, workdir)
      if (entry.kind === 'delete') {
        actions.push({ kind: 'delete', toolName, path: resolvedPath, detail: `apply_patch 删除 ${entry.path}` })
      } else if (entry.kind === 'update' && entry.moveTo) {
        actions.push({
          kind: 'move',
          toolName,
          path: resolvedPath,
          targetPath: resolveMaybeRelative(entry.moveTo, workdir),
          detail: `apply_patch 移动 ${entry.path} -> ${entry.moveTo}`,
        })
      } else {
        actions.push({ kind: 'write', toolName, path: resolvedPath, detail: `apply_patch ${entry.kind} ${entry.path}` })
      }
    }
    return actions
  }

  if (toolName === 'write' || toolName === 'edit') {
    const rawPath = typeof record.file_path === 'string' ? record.file_path : ''
    if (!rawPath) return []
    return [{
      kind: toolName === 'write' ? 'truncate' : 'write',
      toolName,
      path: resolveMaybeRelative(rawPath, workdir),
      detail: `${toolName} ${rawPath}`,
    }]
  }

  if (toolName === 'str_replace_editor') {
    const cmd = typeof record.command === 'string' ? record.command : ''
    const rawPath = typeof record.path === 'string' ? record.path : ''
    if (!rawPath || cmd === 'view') {
      return rawPath ? [{ kind: 'read', toolName, path: resolveMaybeRelative(rawPath, workdir), detail: `view ${rawPath}` }] : []
    }
    return [{
      kind: cmd === 'create' ? 'truncate' : 'write',
      toolName,
      path: resolveMaybeRelative(rawPath, workdir),
      detail: `str_replace_editor(${cmd || 'edit'}) ${rawPath}`,
    }]
  }

  return []
}
