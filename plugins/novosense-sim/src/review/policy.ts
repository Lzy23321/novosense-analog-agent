import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'
import {
  interpreterInput,
  parseShellSegments,
  unwrapCommandTokens,
} from '../virtuoso-command.ts'

export const STANDARD_PRESET = 'standard'

export interface PolicyContext {
  readonly workspaceDir?: string
  readonly userSimDir: string
  readonly vbCacheDir: string
}

export interface ApplyPatchEntry {
  readonly kind: 'add' | 'update' | 'delete'
  readonly path: string
  readonly moveTo?: string
}

export type PolicyDecision =
  | { readonly outcome: 'fast_allow' }
  | { readonly outcome: 'hard_deny'; readonly code: string; readonly reason: string }
  | {
      readonly outcome: 'ask_direct'
      readonly reason: string
      readonly displayReason: { readonly zh: string; readonly en: string }
    }
  | {
      readonly outcome: 'needs_judge'
      readonly summary: string
      readonly targetLabel: string
    }

const CADENCE_BINARY_BASENAMES = new Set(['data.dm', 'master.tag', 'maestro.sdb'])
const CADENCE_BINARY_EXTENSIONS = new Set(['.oa', '.sdb'])
const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'ksh', 'dash', 'csh', 'tcsh'])
const DELETE_BINS = new Set(['rm', 'unlink', 'rmdir', 'shred'])
const SAFE_DEV_TARGETS = new Set(['/dev/null', '/dev/zero', '/dev/stdout', '/dev/stderr', '/dev/full'])
const DESTRUCTIVE_DIALOG_RE = /delete|remove|overwrite|discard|purge|destroy|replace|abandon|clear\s+all|清空|删除|覆盖|丢弃|放弃|移除/i
const INLINE_PYTHON_DELETE_RE = /\b(?:shutil\.rmtree|os\.(?:remove|unlink|rmdir))\b|\.(?:unlink|rmdir)\s*\(/
const WHOLE_LIB_DELETE_RE = /\.library\.delete\s*\(|\bdelete_library\s*\(|\bddDeleteObj\s*\(\s*ddGetObj\s*\(\s*\\?["'][^"'\\\s]+\\?["']\s*\)\s*\)/
const VIRTUOSO_LITERAL_DELETE_RE = /\bddDeleteObj\s*\(\s*ddGetObj\s*\(\s*\\?["'][^"'\\]+\\?["']\s+\\?["'][^"'\\]+\\?["']|\b(?:dbDeleteCellView|layout_delete_cell|maeDeleteTest|maeDeleteHistory|axlDeleteHistory)\b/
const VIRTUOSO_ANY_DELETE_RE = /\bddDeleteObj\b/

function severityOf(decision: PolicyDecision): number {
  switch (decision.outcome) {
    case 'fast_allow': return 0
    case 'needs_judge': return 1
    case 'ask_direct': return 2
    case 'hard_deny': return 3
  }
}

function pickHigher(current: PolicyDecision, candidate: PolicyDecision): PolicyDecision {
  return severityOf(candidate) > severityOf(current) ? candidate : current
}

export function isCadenceBinaryPath(filePath: string): boolean {
  const base = basename(filePath).toLowerCase()
  if (CADENCE_BINARY_BASENAMES.has(base)) return true
  return CADENCE_BINARY_EXTENSIONS.has(extname(base))
}

export function parseApplyPatchHeaders(input: string): ApplyPatchEntry[] | null {
  if (typeof input !== 'string' || !input.trim()) return null
  const entries: ApplyPatchEntry[] = []
  let current: { kind: 'add' | 'update' | 'delete'; path: string; moveTo?: string } | null = null
  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('*** Add File: ')) {
      current = { kind: 'add', path: line.slice('*** Add File: '.length).trim() }
      entries.push(current)
    } else if (line.startsWith('*** Update File: ')) {
      current = { kind: 'update', path: line.slice('*** Update File: '.length).trim() }
      entries.push(current)
    } else if (line.startsWith('*** Delete File: ')) {
      current = { kind: 'delete', path: line.slice('*** Delete File: '.length).trim() }
      entries.push(current)
    } else if (line.startsWith('*** Move to: ') && current) {
      current.moveTo = line.slice('*** Move to: '.length).trim()
    }
  }
  return entries
}

function tryRealpath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

function expandSimpleHome(raw: string): string {
  if (raw === '~') return homedir()
  if (raw.startsWith('~/')) return join(homedir(), raw.slice(2))
  return raw
}

function isStrictSubpath(target: string, root: string): boolean {
  const normTarget = resolve(target)
  const normRoot = resolve(root)
  return normTarget !== normRoot && normTarget.startsWith(normRoot + sep)
}

/**
 * Only exempt explicit, non-ambiguous subpaths inside the user's disposable scratch or vb-cache subdirs.
 * Never exempt `/tmp` globally (live Bridge/runtime state lives under `/tmp/novalab-<user>`),
 * and never exempt the scratch root directory itself.
 */
export function isSafeScratchSubpath(rawTarget: string, workdir: string, ctx: PolicyContext): boolean {
  const trimmed = rawTarget.trim()
  if (!trimmed) return false
  if (/[*?\[\]$`\0]/.test(trimmed)) return false
  if (trimmed === '..' || trimmed.includes('/../') || trimmed.startsWith('../') || trimmed.endsWith('/..')) {
    return false
  }
  const expanded = expandSimpleHome(trimmed)
  const resolved = resolve(workdir, expanded)
  const canonical = tryRealpath(resolved)
  const safeRoots = [
    resolve(join(ctx.userSimDir, 'scratch')),
    tryRealpath(join(ctx.userSimDir, 'scratch')),
    resolve(ctx.vbCacheDir),
    tryRealpath(ctx.vbCacheDir),
  ]
  return safeRoots.some(root => isStrictSubpath(resolved, root) && isStrictSubpath(canonical, root))
}

function isCatastrophicTarget(rawTarget: string, workdir: string): boolean {
  const trimmed = rawTarget.trim()
  if (!trimmed) return false
  if (/^(?:\/+|\/+\*|~\/?|~\/+\*|\$HOME\/?|\$HOME\/+\*|\$\{HOME\}\/?|\$\{HOME\}\/+\*)$/.test(trimmed)) {
    return true
  }
  if (/[*?\[$`\0]/.test(trimmed)) return false
  const home = resolve(homedir())
  const resolved = resolve(workdir, expandSimpleHome(trimmed))
  return resolved === '/' || resolved === home
}

function isWholeWorkspaceOrLibraryTarget(rawTarget: string, workdir: string, ctx: PolicyContext): boolean {
  const trimmed = rawTarget.trim()
  if (!trimmed) return false
  if (trimmed === '.' || trimmed === './' || trimmed === '..' || trimmed === '../' || trimmed === '*' || trimmed === './*') {
    return true
  }
  if (/[*?\[$`\0]/.test(trimmed)) return false
  const resolved = resolve(workdir, expandSimpleHome(trimmed))
  if (ctx.workspaceDir && resolved === resolve(ctx.workspaceDir)) return true
  if (resolved === resolve(ctx.userSimDir) || resolved === resolve(ctx.vbCacheDir)) return true
  if (existsSync(join(resolved, 'cds.lib')) || existsSync(join(resolved, 'cdsinfo.tag'))) {
    return true
  }
  return false
}

function extractRmOperands(args: readonly string[]): { recursive: boolean; operands: string[] } {
  let recursive = false
  let afterDoubleDash = false
  const operands: string[] = []
  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
      if (arg === '--recursive' || (!arg.startsWith('--') && /[rR]/.test(arg))) {
        recursive = true
      }
      continue
    }
    operands.push(arg)
  }
  return { recursive, operands }
}

function isPythonBin(execName: string): boolean {
  return /^python(?:2|3(?:\.\d+)?)?$/.test(execName)
}

function inspectInlineCode(code: string, label: string): PolicyDecision {
  if (WHOLE_LIB_DELETE_RE.test(code)) {
    return {
      outcome: 'ask_direct',
      reason: `Inline ${label} requests deleting an entire Virtuoso library.`,
      displayReason: {
        zh: `检测到删除整个 Virtuoso 设计库的操作（${label}），请确认是否继续。`,
        en: `Detected deletion of an entire Virtuoso library (${label}). Confirm before proceeding.`,
      },
    }
  }
  const withoutLiteralDdDelete = code.replace(
    /\bddDeleteObj\s*\(\s*ddGetObj\s*\(\s*\\?["'][^"'\\]+\\?["']\s+\\?["'][^"'\\]+\\?["'][^)]*\)\s*\)/g,
    '',
  )
  if (VIRTUOSO_ANY_DELETE_RE.test(withoutLiteralDdDelete)) {
    return {
      outcome: 'ask_direct',
      reason: `Inline ${label} invokes ddDeleteObj with a dynamic or non-literal target.`,
      displayReason: {
        zh: `检测到目标范围不明确的 Virtuoso 删除调用（ddDeleteObj），请人工确认后再执行。`,
        en: `Detected ddDeleteObj with dynamic or ambiguous target in ${label}. Confirm manually.`,
      },
    }
  }
  if (VIRTUOSO_LITERAL_DELETE_RE.test(code)) {
    return {
      outcome: 'needs_judge',
      summary: '显式删除 Virtuoso 设计对象或 Maestro 项',
      targetLabel: label,
    }
  }
  if (INLINE_PYTHON_DELETE_RE.test(code)) {
    return {
      outcome: 'needs_judge',
      summary: '内联 Python 删除文件或目录',
      targetLabel: label,
    }
  }
  return { outcome: 'fast_allow' }
}

const XARGS_VALUE_FLAGS = new Set([
  '-a', '--arg-file', '-d', '--delimiter', '-E', '-e', '--eof',
  '-I', '-i', '--replace', '-L', '-l', '--max-lines', '-n', '--max-args',
  '-P', '--max-procs', '-s', '--max-chars', '--process-slot-var',
])

function extractXargsTarget(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') return args[i + 1]
    if (!arg.startsWith('-') || arg === '-') return arg
    if (arg.startsWith('--') && arg.includes('=')) continue
    if (XARGS_VALUE_FLAGS.has(arg)) {
      i += 1
      continue
    }
    // Combined short flag with attached value like -n1, -P4, -I{}
    if (/^-[aEdiIlLnPs].+/.test(arg)) continue
  }
  return undefined
}

function evaluateSegment(
  bin: string,
  args: readonly string[],
  stdin: string | undefined,
  stdout: string | undefined,
  workdir: string,
  allowRelativeScratch: boolean,
  ctx: PolicyContext,
  depth: number,
  evalNestedShell: (script: string, nextDepth: number) => PolicyDecision,
): PolicyDecision {
  const execName = basename(bin)

  // 1. Catastrophic block-device / disk wipe commands
  if (/^mkfs(?:\..+)?$/.test(execName) || execName === 'wipefs' || execName === 'fdisk' || execName === 'parted') {
    return {
      outcome: 'hard_deny',
      code: 'NOVOSENSE_CATASTROPHIC_COMMAND_DENIED',
      reason: `已拒绝高危磁盘/分区操作命令（${execName}）。`,
    }
  }
  if (execName === 'dd') {
    const ofArg = args.find(a => a.startsWith('of='))
    const dest = ofArg?.slice(3).trim() || stdout?.trim()
    if (dest && dest.startsWith('/dev/') && !SAFE_DEV_TARGETS.has(dest)) {
      return {
        outcome: 'hard_deny',
        code: 'NOVOSENSE_CATASTROPHIC_COMMAND_DENIED',
        reason: `已拒绝向块设备裸写数据（${ofArg ?? `> ${dest}`}）。`,
      }
    }
    return { outcome: 'fast_allow' }
  }

  // 2. Shell file/directory deletions: rm, unlink, rmdir, shred
  if (DELETE_BINS.has(execName)) {
    const { recursive, operands } = execName === 'rm'
      ? extractRmOperands(args)
      : { recursive: false, operands: args.filter(a => !a.startsWith('-')) }

    if (operands.some(op => isCatastrophicTarget(op, workdir))) {
      return {
        outcome: 'hard_deny',
        code: 'NOVOSENSE_CATASTROPHIC_COMMAND_DENIED',
        reason: `已拒绝清空根目录或用户家目录的高危删除命令（${execName}）。`,
      }
    }
    if (operands.some(op => /(?:^|\/)[^/]*\.cdslck(?:\.|$)/i.test(op))) {
      return {
        outcome: 'ask_direct',
        reason: `Direct removal of Cadence .cdslck lock file (${operands.join(', ')}).`,
        displayReason: {
          zh: `检测到直接删除 Cadence 锁文件（.cdslck），请先用 virtuoso_check_locks 核验归属并确认后再执行。`,
          en: `Detected direct removal of Cadence .cdslck lock file. Confirm before proceeding.`,
        },
      }
    }
    if (recursive && operands.some(op => isWholeWorkspaceOrLibraryTarget(op, workdir, ctx))) {
      return {
        outcome: 'ask_direct',
        reason: `Recursive deletion targets workspace root or OA library (${operands.join(', ')}).`,
        displayReason: {
          zh: `检测到递归删除整个工作区或设计库目录（${operands.slice(0, 3).join(', ')}），请人工确认后再执行。`,
          en: `Recursive deletion targets workspace root or OA library (${operands.slice(0, 3).join(', ')}). Confirm manually.`,
        },
      }
    }
    if (
      operands.length > 0
      && operands.every(op => (allowRelativeScratch || op.startsWith('/')) && isSafeScratchSubpath(op, workdir, ctx))
    ) {
      return { outcome: 'fast_allow' }
    }
    return {
      outcome: 'needs_judge',
      summary: recursive ? '递归删除目录/文件' : '删除文件或目录',
      targetLabel: operands.slice(0, 4).join(', ') || execName,
    }
  }

  // 3. find -delete / -exec rm, xargs rm
  if (execName === 'find') {
    const hasDelete = args.includes('-delete')
    const execIdx = args.findIndex(a => a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir')
    const execTarget = execIdx >= 0 ? basename(args[execIdx + 1] ?? '') : ''
    if (hasDelete || DELETE_BINS.has(execTarget)) {
      return {
        outcome: 'needs_judge',
        summary: '通过 find 批量删除文件',
        targetLabel: args.slice(0, 4).join(' ') || 'find',
      }
    }
    return { outcome: 'fast_allow' }
  }
  if (execName === 'xargs') {
    const cmdTok = extractXargsTarget(args)
    if (cmdTok && DELETE_BINS.has(basename(cmdTok))) {
      return {
        outcome: 'needs_judge',
        summary: '通过 xargs 批量删除文件',
        targetLabel: cmdTok,
      }
    }
    return { outcome: 'fast_allow' }
  }

  // 4. Destructive Git operations
  if (execName === 'git') {
    let idx = 0
    while (idx < args.length && args[idx]!.startsWith('-')) {
      const opt = args[idx]!
      idx += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(opt) ? 2 : 1
    }
    const sub = args[idx]
    const rest = args.slice(idx + 1)
    if (sub === 'push') {
      const hasForce = rest.some(a =>
        a === '-f' || a === '--force' || a === '--mirror'
        || (/^-[^-]*f/.test(a) && !a.startsWith('--'))
        || a.startsWith('--force-with-lease') || a.startsWith('--force-if-includes')
        || (/^\+/.test(a) && !a.startsWith('+-')),
      )
      if (hasForce) {
        return {
          outcome: 'ask_direct',
          reason: 'Git remote force push rewrites shared history.',
          displayReason: {
            zh: '检测到 git 强推（force push）改写远端历史，请人工确认后再执行。',
            en: 'Detected git force push rewriting remote history. Confirm before proceeding.',
          },
        }
      }
    } else if (sub === 'reset' && rest.includes('--hard')) {
      return { outcome: 'needs_judge', summary: 'git reset --hard 丢弃本地修改', targetLabel: 'git reset --hard' }
    } else if (sub === 'clean') {
      const dryRun = rest.some(a => a === '-n' || a === '--dry-run' || (/^-[^-]*n/.test(a) && !a.startsWith('--')))
      const force = rest.some(a => a === '--force' || (/^-[^-]*f/.test(a) && !a.startsWith('--')))
      if (force && !dryRun) {
        return { outcome: 'needs_judge', summary: 'git clean 强制清理未跟踪文件', targetLabel: 'git clean' }
      }
    } else if (sub === 'checkout' && rest.includes('--')) {
      return { outcome: 'needs_judge', summary: 'git checkout -- 覆盖工作区文件', targetLabel: 'git checkout --' }
    } else if (sub === 'restore') {
      const stagedOnly = rest.some(a => a === '--staged' || a === '-S') && !rest.some(a => a === '--worktree' || a === '-W')
      if (!stagedOnly) {
        return { outcome: 'needs_judge', summary: 'git restore 覆盖工作区文件', targetLabel: 'git restore' }
      }
    } else if (sub === 'branch' && rest.includes('-D')) {
      return { outcome: 'needs_judge', summary: 'git branch -D 强制删除分支', targetLabel: 'git branch -D' }
    }
    return { outcome: 'fast_allow' }
  }

  // 5. Cliosoft SOS destructive commands
  if (execName === 'soscmd') {
    const sub = args.find(a => !a.startsWith('-'))?.toLowerCase() ?? ''
    if (sub === 'purge') {
      return {
        outcome: 'ask_direct',
        reason: 'Cliosoft SOS purge permanently removes history.',
        displayReason: {
          zh: '检测到 Cliosoft SOS 永久清除历史命令（soscmd purge），请人工确认后再执行。',
          en: 'Detected soscmd purge permanently removing history. Confirm manually.',
        },
      }
    }
    if (sub === 'discardco') {
      const forced = args.some(a => /^-+(?:f|force|all)$/i.test(a))
      if (forced) {
        return {
          outcome: 'ask_direct',
          reason: 'Cliosoft SOS forced/bulk discardco.',
          displayReason: {
            zh: '检测到 Cliosoft SOS 强制或批量丢弃修改（soscmd discardco），请人工确认后再执行。',
            en: 'Detected forced/bulk soscmd discardco. Confirm manually.',
          },
        }
      }
      return { outcome: 'needs_judge', summary: 'SOS 丢弃本地签出修改', targetLabel: 'soscmd discardco' }
    }
    if (sub === 'delete' || sub === 'rm' || sub === 'remove' || sub === 'unco' || sub === 'abandonco') {
      const bulk = args.some(a => /^-+all$/i.test(a) || /[*?]/.test(a))
      if (bulk) {
        return {
          outcome: 'ask_direct',
          reason: `Cliosoft SOS bulk destructive operation (soscmd ${sub}).`,
          displayReason: {
            zh: `检测到 Cliosoft SOS 批量删除/取消签出（soscmd ${sub}），请人工确认后再执行。`,
            en: `Detected bulk soscmd ${sub}. Confirm manually.`,
          },
        }
      }
      return { outcome: 'needs_judge', summary: `SOS 删除或取消签出（${sub}）`, targetLabel: `soscmd ${sub}` }
    }
    return { outcome: 'fast_allow' }
  }

  // 6. Broad recursive permissions / killall / pkill -9
  if ((execName === 'chmod' || execName === 'chown') && args.some(a => a === '-R' || a === '--recursive')) {
    return { outcome: 'needs_judge', summary: `递归修改权限/属主（${execName} -R）`, targetLabel: args.slice(-2).join(' ') || execName }
  }
  if (execName === 'killall' || (execName === 'pkill' && args.some(a => a === '-9' || a === '-KILL' || a === '-SIGKILL'))) {
    return { outcome: 'needs_judge', summary: `批量强制终止进程（${execName}）`, targetLabel: args.join(' ') || execName }
  }

  // 7. Nested shell (`bash -c ...`, `sh -c ...`)
  if (SHELL_NAMES.has(execName) && depth < 4) {
    const nested = interpreterInput([...args], stdin, false, new Map())
    if (nested) return evalNestedShell(nested, depth + 1)
    return { outcome: 'fast_allow' }
  }

  // 8. Inline Python (`python3 -c ...` or heredoc) and `virtuoso-bridge eval`
  if (isPythonBin(execName)) {
    const code = interpreterInput([...args], stdin, true, new Map())
    if (code) return inspectInlineCode(code, `${execName} inline`)
    return { outcome: 'fast_allow' }
  }
  if (execName === 'virtuoso-bridge' && args[0] === 'eval') {
    const skillText = args.slice(1).join(' ') + (stdin ? '\n' + stdin : '')
    return inspectInlineCode(skillText, 'virtuoso-bridge eval')
  }

  return { outcome: 'fast_allow' }
}

function evaluateBashCommand(command: string, workdir: string, ctx: PolicyContext): PolicyDecision {
  const inspectScript = (script: string, depth: number, inheritedHasCd = false): PolicyDecision => {
    if (depth > 4 || !script.trim()) return { outcome: 'fast_allow' }
    let best: PolicyDecision = { outcome: 'fast_allow' }
    const segments = parseShellSegments(script)
    let sawCd = inheritedHasCd || depth > 0
    for (const seg of segments) {
      for (const sub of seg.substitutions) {
        best = pickHigher(best, inspectScript(sub, depth + 1, true))
        if (best.outcome === 'hard_deny') return best
      }
      if (seg.isCasePattern) continue
      const [bin, ...args] = unwrapCommandTokens(seg.tokens)
      if (!bin) continue
      if (basename(bin) === 'cd') {
        sawCd = true
        continue
      }
      best = pickHigher(
        best,
        evaluateSegment(bin, args, seg.stdin, seg.stdout, workdir, !sawCd, ctx, depth, (nested, d) => inspectScript(nested, d, sawCd)),
      )
      if (best.outcome === 'hard_deny') return best
    }
    return best
  }
  return inspectScript(command, 0, false)
}

export function evaluateStandardPolicy(
  toolName: string,
  args: unknown,
  ctx: PolicyContext,
): PolicyDecision {
  const rec = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  const workdir = ctx.workspaceDir ?? process.cwd()

  if (toolName === 'write' || toolName === 'edit' || toolName === 'str_replace_editor' || toolName === 'str_replace_based_edit_tool') {
    const rawPath = (typeof rec.path === 'string' && rec.path)
      || (typeof rec.file_path === 'string' && rec.file_path)
      || (typeof rec.filePath === 'string' && rec.filePath)
      || ''
    if (rawPath && isCadenceBinaryPath(rawPath)) {
      return {
        outcome: 'hard_deny',
        code: 'NOVOSENSE_CADENCE_BINARY_EDIT_DENIED',
        reason: `禁止使用文本工具直接改写 Cadence 二进制数据库文件（${basename(rawPath)}），请通过 virtuoso_bridge 操作。`,
      }
    }
    return { outcome: 'fast_allow' }
  }

  if (toolName === 'apply_patch') {
    const patchText = (typeof rec.input === 'string' && rec.input)
      || (typeof rec.patch === 'string' && rec.patch)
      || ''
    const entries = parseApplyPatchHeaders(patchText) ?? []
    for (const entry of entries) {
      if (isCadenceBinaryPath(entry.path) || (entry.moveTo && isCadenceBinaryPath(entry.moveTo))) {
        return {
          outcome: 'hard_deny',
          code: 'NOVOSENSE_CADENCE_BINARY_EDIT_DENIED',
          reason: `禁止通过文本补丁修改 Cadence 二进制数据库文件（${basename(entry.moveTo ?? entry.path)}），请通过 virtuoso_bridge 操作。`,
        }
      }
    }
    const deleted = entries
      .filter(e => e.kind === 'delete')
      .map(e => e.path)
      .filter(p => !isSafeScratchSubpath(p, workdir, ctx))
    if (deleted.length > 0) {
      return {
        outcome: 'needs_judge',
        summary: '通过 apply_patch 删除文件',
        targetLabel: deleted.slice(0, 4).join(', '),
      }
    }
    return { outcome: 'fast_allow' }
  }

  if (toolName === 'virtuoso_dismiss_dialog') {
    const action = typeof rec.action === 'string' ? rec.action.trim().toLowerCase() : ''
    const title = typeof rec.expected_title === 'string' ? rec.expected_title : ''
    const isSafeDismiss = action === 'escape' || action === 'no' || action === 'cancel'
    if (action && !isSafeDismiss && DESTRUCTIVE_DIALOG_RE.test(title)) {
      return {
        outcome: 'ask_direct',
        reason: `Dismissing destructive Virtuoso dialog "${title}" with action "${action}".`,
        displayReason: {
          zh: `即将对高危 Virtuoso 弹窗「${title}」点击「${action}」，请人工确认后再执行。`,
          en: `About to confirm destructive Virtuoso dialog "${title}" with "${action}". Confirm manually.`,
        },
      }
    }
    return { outcome: 'fast_allow' }
  }

  if (toolName === 'bash') {
    const command = typeof rec.command === 'string' ? rec.command : ''
    if (!command.trim()) return { outcome: 'fast_allow' }
    const rawWorkdir = typeof rec.workdir === 'string' && rec.workdir.trim() ? resolve(workdir, rec.workdir.trim()) : workdir
    return evaluateBashCommand(command, rawWorkdir, ctx)
  }

  return { outcome: 'fast_allow' }
}
