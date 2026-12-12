#!/usr/bin/env node
import { globSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const started = performance.now()
const { values } = parseArgs({ options: {
  root: { type: 'string', default: resolve(import.meta.dirname, '..') },
  json: { type: 'boolean' },
} })
const root = resolve(values.root)
const indexes = ['AGENTS.md', 'README.md']
const engineering = 'docs/engineering/'
const ledger = engineering + 'rules-ledger.md'
const lockFile = 'config/versions.lock.yaml'
const versionDocs = new Set([...indexes, ...['server-baseline', 'firefox-ime', 'backend-and-plugins'].map(name => engineering + name + '.md')])
const knownDir = /^(?:scripts|docs|config|plugins|patches|\.agents|\.githooks)\//
const ledgerPath = /^(?:scripts\/(?:[^/]+\.mjs|tests\/.+)|docs\/engineering\/[^/]+\.md)$/
const issues = []
const report = (code, file, line, message, reason, fix) => issues.push({ code, file, line, message, reason, fix })
const read = file => readFileSync(join(root, file), 'utf8')
const stat = file => statSync(join(root, file), { throwIfNoEntry: false })

function linesOf(file) {
  const lines = read(file).split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

function readLocks() {
  const locks = new Map()
  if (!stat(lockFile)?.isFile()) {
    report('E_DOC_VERSION_DRIFT', lockFile, 1, '缺少版本锁文件。', '无法核对文档中的版本。', '恢复仓库的版本锁文件。')
    return locks
  }
  for (const [i, line] of linesOf(lockFile).entries()) {
    const field = /^(dsh|firefox|node|pnpm|python):\s*(.*)$/.exec(line)
    if (!field) continue
    const value = /^(["']?)([\w.+-]+)\1(?:\s+#.*)?\s*$/.exec(field[2])
    if (!value || locks.has(field[1])) {
      report('E_DOC_VERSION_DRIFT', lockFile, i + 1, field[1] + ' 的锁值无效或重复。', '版本声明需要唯一的锁值。', '保留一个顶层版本值。')
    }
    locks.set(field[1], value?.[2])
  }
  return locks
}

function checkVersions(file, line, text, locks) {
  function compare(key, version) {
    const locked = locks.get(key)
    if (locked !== version) report('E_DOC_VERSION_DRIFT', file, line, key + ' 声明为 ' + version + '。',
      lockFile + ' 中' + (locked ? '锁定了 ' + locked : '缺少 ' + key + ' 的有效锁值') + '。',
      locked ? '将此处的版本更新为 ' + locked + '。' : '补齐版本锁后重新校验。')
  }

  // Only compare full release declarations. Host and workstation compatibility levels are independent.
  const plain = text.replace(/[`*]/g, '')
  for (const clause of plain.split(/[。；;]/)) {
    for (const match of clause.matchAll(/(?:engines\.dsh[^|^。；;]*?|["']dsh["']\s*:\s*["'])\^(\d+\.\d+\.\d+-[a-z]+\.\d+)\b/gi)) {
      compare('dsh', match[1])
    }
    for (const match of clause.matchAll(/\b(dsh|firefox|node(?:\.js)?|pnpm|python)\s+v?(\d+\.\d+(?:\.\d+)?(?:esr|-[a-z]+\.\d+)?)\b/gi)) {
      const key = match[1].toLowerCase().replace('.js', '')
      const before = clause.slice(0, match.index).split(/[|，,（(]/).at(-1)
      if (/历史|旧版|曾用|曾使用|上游|最低兼容|系统|开发机/.test(before)) continue
      const bundled = /底座|内置|自带|绿色|便携|锁定|bundled|pinned/i.test(before)
      const fullVersion = /^\d+\.\d+\.\d+/.test(match[2]) || (key === 'firefox' && match[2].endsWith('esr'))
      const namedDsh = key === 'dsh' && match[2].includes('-') && !before.includes('兼容')
      const namedFirefox = key === 'firefox' && match[2].endsWith('esr') && clause.trim() === match[0]
      if ((bundled && fullVersion) || namedDsh || namedFirefox) compare(key, match[2])
    }
    // The baseline table and the portable Firefox directory listing place labels apart from values.
    for (const match of clause.matchAll(/(?:底座内置(?:绿色中文版)?|firefox\s+官方绿色简体中文版)\s*(\d+\.\d+(?:\.\d+)?esr)\b/gi)) {
      compare('firefox', match[1])
    }
    const node = /\bDSH 用 Node\.js\s*\|\s*(\d+\.\d+\.\d+)\s*（由只读底座内置）/i.exec(clause)
    if (node) compare('node', node[1])
  }
}

function targetPaths(file, raw, isLink) {
  let target = raw.split(/[?#]/, 1)[0]
  if (isLink && target.includes('%')) {
    try {
      target = decodeURIComponent(target)
    } catch (error) {
      if (!(error instanceof URIError)) throw error
      // A literal '%' is also a valid filename character.
    }
  }
  if (!target || /(?:\.\.\.|…|[<>{}*$\\]|^(?:[a-z][\w+.-]*:|[~/]))/i.test(target)) return []
  const unprefixed = target.replace(/^\.\//, '')
  if (/^(?:\.runtime|upstream)\//.test(unprefixed)) return []
  if (!isLink && !knownDir.test(unprefixed)) return []
  const candidates = []
  if (isLink) candidates.push(join(dirname(file), target))
  if (knownDir.test(unprefixed)) candidates.push(unprefixed)
  return [...new Set(candidates.map(path => relative(root, resolve(root, path))))]
    .filter(path => path !== '..' && !/^(?:\.\.|\.runtime|upstream)\//.test(path))
}

function outsideCheckout(prefix) {
  // Inline code can name installed-base files, upstream documentation, or a path inside a plugin package.
  return /(?:底座|部署目录|安装目录)\s*$|官方文档[（(][^）)]*$|`meta\.detail`[^。；]*例如\s*$/.test(prefix)
}

// Read destinations before inline code so a link's display label cannot create a second reference.
function references(file, text) {
  const refs = []
  const markup = /\[[^\]]*\]\(\s*(?:<([^>]+)>|((?:[^\s()]|\([^()\s]*\))+))(?:\s+["'][^"']*["'])?\s*\)|^\s*\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))|(`+)(.+?)\5/g
  const prose = text.replace(markup, (whole, angle, url, defAngle, defUrl, ticks, code, offset) => {
    if (!ticks) refs.push({ path: angle ?? url ?? defAngle ?? defUrl, link: true })
    else if (!outsideCheckout(text.slice(0, offset))) {
      if (!/\s/.test(code.trim())) refs.push({ path: code.trim(), link: false })
      else if (file === ledger) return code
    }
    return ' '
  })
  if (file === ledger || indexes.includes(file)) {
    for (const match of prose.matchAll(/(?<![\w./:$%-])(?:docs\/engineering|scripts)\/[\w./*<>{}$-]+/g)) {
      const path = match[0].replace(/\.$/, '')
      if ((file === ledger && ledgerPath.test(path)) || path.startsWith(engineering) && path.endsWith('.md')) {
        refs.push({ path, link: false, plain: true })
      }
    }
  }
  return refs
}

function checkReferences(file, line, text, registered) {
  const checked = new Set()
  for (const ref of references(file, text)) {
    const paths = targetPaths(file, ref.path, ref.link)
    for (const path of paths) registered?.add(path)
    if (!paths.length || (ref.plain && file !== ledger) || checked.has(ref.path)) continue
    checked.add(ref.path)
    if (paths.some(path => {
      const item = stat(path)
      return item?.isFile() || item?.isDirectory()
    })) continue
    const inLedger = file === ledger && paths.some(path => ledgerPath.test(path))
    report(inLedger ? 'E_LEDGER_DRIFT' : 'E_DOC_DEAD_PATH', file, line, '找不到 ' + ref.path + '。',
      inLedger ? '账本中的检查入口或依据已失效。' : '该仓库内引用无法定位到文件或目录。',
      '修正文档中的路径，或恢复对应的文件或目录。')
  }
}

function checkLedger(lines) {
  const registered = new Set(lines.join('\n').match(/\bE_[A-Z][A-Z0-9_]*\b/g))
  for (const source of ['scripts/check-architecture.mjs', 'scripts/check-test-integrity.mjs']) {
    if (!stat(source)?.isFile()) {
      report('E_LEDGER_DRIFT', source, 1, '缺少规则检查器。', '无法核对规则账本。', '恢复该检查脚本。')
      continue
    }
    // The checkers use rule-table keys and string literals for their emitted codes.
    const implemented = new Set()
    const sourceText = linesOf(source).filter(line => !/^\s*(?:\/\/|\/\*|\*)/.test(line)).join('\n')
    for (const match of sourceText.matchAll(/(["'`])(E_[A-Z][A-Z0-9_]*)\1|\b(E_[A-Z][A-Z0-9_]*)\s*:/g)) {
      implemented.add(match[2] ?? match[3])
    }
    for (const code of implemented) {
      if (!registered.has(code)) report('E_LEDGER_DRIFT', ledger, 1, '未登记 ' + code + '。',
        source + ' 已实现这个错误码。', '在规则账本中登记 ' + code + ' 及其检查入口。')
    }
  }
}

const locks = readLocks()
const docs = new Map()
const engineeringDocs = globSync(engineering + '*.md', { cwd: root }).sort().filter(file => stat(file)?.isFile())
const skills = globSync('.agents/skills/*/SKILL.md', { cwd: root }).sort()
for (const file of [...indexes, ...engineeringDocs, ...skills]) {
  if (stat(file)?.isFile()) docs.set(file, linesOf(file))
  else report('E_DOC_UNREGISTERED', file, 1, '缺少工程文档目录表。', '读者无法从此入口查找工程规范。', '恢复目录表并登记工程文档。')
}

for (const [file, lines] of docs) {
  const registered = indexes.includes(file) ? new Set() : undefined
  let fence
  for (const [i, text] of lines.entries()) {
    if (versionDocs.has(file)) checkVersions(file, i + 1, text, locks)
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text)
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = undefined
    } else if (marker) fence = marker[1]
    else checkReferences(file, i + 1, text, registered)
  }
  if (registered) for (const doc of engineeringDocs) {
    if (!registered.has(doc)) report('E_DOC_UNREGISTERED', file, 1, '目录表缺少 ' + doc + '。',
      '新增的工程规范需要从两个根目录入口都能找到。', '将 ' + doc + ' 加入本文件的目录表。')
  }
  if (file === ledger) checkLedger(lines)
  if (file === 'AGENTS.md' && lines.length > 80) report('E_AGENTS_BLOAT', file, 81, '共 ' + lines.length + ' 行，超过 80 行。',
    '入口文件过长会掩盖按任务必读的规范。', '将细则移到 docs/engineering/ 或对应的检查脚本。')
}

issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code))
const byCode = {}
for (const { code } of issues) byCode[code] = (byCode[code] ?? 0) + 1
const summary = { docsChecked: docs.size, rulesChecked: 5, errors: issues.length, byCode }
const durationMs = Math.round(performance.now() - started)
if (values.json) {
  console.log(JSON.stringify({ ok: !issues.length, tool: 'verify-docs', durationMs, summary, issues }, null, 2))
} else {
  for (const issue of issues) {
    console.log(`[${issue.code}] ${issue.file}:${issue.line}\n  违规：${issue.message}\n  原因：${issue.reason}\n  怎么修：${issue.fix}`)
  }
  console.log(`已检查 ${summary.docsChecked} 份文档、${summary.rulesChecked} 条规则，发现 ${summary.errors} 处违规，耗时 ${durationMs} ms。`)
}
process.exitCode = issues.length ? 1 : 0
