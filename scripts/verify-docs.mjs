#!/usr/bin/env node
import { existsSync, globSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

const started = performance.now()
const repo = resolve(import.meta.dirname, '..')
const { values } = parseArgs({ options: {
  root: { type: 'string', default: repo },
  json: { type: 'boolean' },
} })
const root = resolve(values.root)
const indexes = ['AGENTS.md', 'README.md']
const engineering = 'docs/engineering/'
const ledger = engineering + 'rules-ledger.md'
const featureMap = 'docs/feature-map.yaml'
const toolContract = 'config/tool-doc-contract.json'
const evalSchemaFile = 'scripts/lib/eval-schema.mjs'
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
  const codePattern = /\bE_[A-Z][A-Z0-9_]*\b/g
  const registered = new Map()
  for (const [index, line] of lines.entries()) {
    for (const code of line.match(codePattern) ?? []) {
      if (!registered.has(code)) registered.set(code, index + 1)
    }
  }
  const pendingCheckers = new Set(['scripts/check-architecture.mjs', 'scripts/check-test-integrity.mjs', 'scripts/verify-docs.mjs'])
  const implemented = new Set()
  const realRoot = realpathSync(root)
  for (const source of globSync('scripts/**/*', { cwd: root, exclude: ['**/node_modules/**', '**/.runtime/**'] }).sort()) {
    if (!/\/(?:[^/.]+|[^/]+\.(?:[cm]?[jt]s|sh|py))$/.test(source) || !featureFile(source, realRoot)) continue
    const checker = pendingCheckers.delete(source)
    const text = read(source).replace(/(?:^|\s)(?:\/\*[\s\S]*?\*\/|(?:\/\/|#).*?$)/gm, ' ')
    for (const code of new Set(text.match(codePattern))) {
      implemented.add(code)
      if (checker && !registered.has(code)) report('E_LEDGER_DRIFT', ledger, 1, '未登记 ' + code + '。',
        source + ' 已实现这个错误码。', '在规则账本中登记 ' + code + ' 及其检查入口。')
    }
  }
  for (const source of pendingCheckers) {
    report('E_LEDGER_DRIFT', source, 1, '缺少规则检查器。', '无法核对规则账本。', '恢复该检查脚本。')
  }
  for (const [code, line] of registered) {
    if (!implemented.has(code)) report('E_LEDGER_DRIFT', ledger, line, code + ' 在 scripts/ 下没有出处。',
      '台账登记的错误码在检查器、脚本和自动化测试中均未找到。', '核对对应实现是否已写入，或删除过期的错误码。')
  }
}

const featureFields = ['id', 'name', 'status']
const pathFields = ['sources', 'tests', 'docs']

function featureError(line, message, reason, fix) {
  report('E_FEATURE_MAP', featureMap, line, message, reason, fix)
}

function scalar(text) {
  if (/^'(?:[^']|'')*'$/.test(text)) return text.slice(1, -1).replaceAll("''", "'").trim()
  if (/^"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"$/.test(text)) return JSON.parse(text).trim()
  if (/^(?:[\[\]{},#&*!|>'"%@`]|[-?:](?:\s|$)|(?:null|~|true|false)$)|:(?:\s|$)/i.test(text)) return ''
  return text.trim()
}

function parseFeatureMap(lines) {
  const features = []
  const headers = ['schemaVersion: 1', 'features:']
  let list
  for (const [index, raw] of lines.entries()) {
    const line = index + 1
    const text = raw.replace(/("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')|(?:^| +)#.*$/g, (match, quoted) => quoted ?? '').trimEnd()
    if (!text) continue
    const invalid = message => featureError(line, message, '功能地图仅支持固定层级的 YAML 字段、单行标量与缩进列表。',
      '按 schemaVersion: 1、features: 开头，功能、字段、列表项分别缩进 2、4、6 个空格。')
    if (headers.length) {
      const expected = headers.shift()
      if (text !== expected) return invalid('此处应为 ' + expected + '。')
      continue
    }
    const item = /^      - +(.+)$/.exec(text)
    if (list && item) {
      const value = scalar(item[1])
      if (!value) return invalid('列表项必须是非空标量。')
      list.push({ line, value })
      continue
    }
    const field = /^(  - |    )([a-z]+):(?: +(.+))?$/.exec(text)
    if (!field || (!features.length && field[1] !== '  - ')) return invalid('字段、列表项或缩进不合法。')
    const [, prefix, key, rawValue] = field
    if (prefix === '  - ') features.push({ line })
    const feature = features.at(-1)
    if (Object.hasOwn(feature, key)) return invalid('重复字段 ' + key + '。')
    list = undefined
    if (featureFields.includes(key)) {
      const value = scalar(rawValue ?? '')
      if (!value) return invalid(key + ' 必须是非空标量。')
      feature[key] = { line, value }
    } else if (pathFields.includes(key) || key === 'verify') {
      if (rawValue !== undefined) return invalid(key + ' 必须使用非空缩进列表。')
      list = []
      feature[key] = { line, items: list }
    } else return invalid('未知字段 ' + key + '。')
  }
  if (!features.length) return featureError(lines.length || 1, '缺少功能条目。', '无法定位核心功能的实现与测试。', '在 features: 下添加功能条目。')
  return features
}

function featureFile(path, realRoot) {
  if (/^(?:\/|[a-z]:)|[\\\x00-\x1f]|(?:^|\/)\.\.(?:\/|$)/i.test(path)) return
  try {
    const target = realpathSync(join(root, path))
    if (target.startsWith(realRoot + sep) && statSync(target).isFile()) return relative(realRoot, target)
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'ENAMETOOLONG'].includes(error.code)) throw error
  }
}

function checkFeatureMap() {
  const features = parseFeatureMap(linesOf(featureMap))
  if (!features) return
  const ids = new Map()
  const realRoot = realpathSync(root)
  for (const feature of features) {
    const id = feature.id?.value
    if (ids.has(id)) featureError(feature.id.line, '重复 id：' + id + '。', '第 ' + ids.get(id) + ' 行已使用这个 ID。', '为每个功能分配唯一的 id。')
    else if (id) ids.set(id, feature.id.line)
    for (const key of [...featureFields, ...pathFields, 'verify']) {
      if (key === 'verify' && !feature.verify) continue
      if (!feature[key] || feature[key].items?.length === 0) featureError(feature[key]?.line ?? feature.line,
        (id ?? '功能条目') + ' 缺少非空 ' + key + '。', '每个功能都须登记基本信息、实现、测试与文档。',
        key === 'tests' ? '在 tests 下绑定至少一个自动化测试文件。' : '补齐 ' + key + ' 字段。')
    }
    const tests = []
    for (const key of pathFields) {
      for (const { line, value } of feature[key]?.items ?? []) {
        const file = featureFile(value, realRoot)
        if (!file) featureError(line, key + ' 路径无效：' + value + '。',
          '路径必须指向仓库根目录内实际存在的文件。', '改用相对于仓库根目录的文件路径，或恢复缺失的文件。')
        else if (key === 'tests') tests.push(file)
      }
    }
    const testFile = /(?:^|[./])(?:test|spec)\.[cm]?[jt]sx?$|^patches\/.+\/test-[^/]+\.mjs$/
    if (feature.status?.value === 'active' && tests.length && !tests.some(file => testFile.test(file))) {
      featureError(feature.tests.line, 'active 功能未绑定自动化测试。', '仅登记普通文件不能证明有回归测试。',
        '在 tests 下列出对应的 .test、.spec 或补丁 test-*.mjs 测试文件。')
    }
  }
}


let cachedTs
function loadTypeScript() {
  if (cachedTs) return cachedTs
  const require = createRequire(import.meta.url)
  const pluginsDir = join(repo, 'plugins')
  if (existsSync(pluginsDir)) {
    for (const ent of readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory()) continue
      const dir = join(pluginsDir, ent.name, 'node_modules', 'typescript')
      if (existsSync(join(dir, 'package.json')) && require(join(dir, 'package.json')).version === '5.9.3') {
        cachedTs = require(dir)
        return cachedTs
      }
    }
  }
  throw new Error('需要本仓库插件 node_modules 中已有的 TypeScript 5.9.3，请先恢复项目开发依赖。')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function containsIdentifier(text, ident) {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(ident)}(?![A-Za-z0-9_])`).test(text)
}

function splitMarkdownBlocks(text) {
  const blocks = []
  let current = []
  let fence = null
  const flush = () => {
    if (current.length) {
      blocks.push(current.join('\n'))
      current = []
    }
  }
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      current.push(line)
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = null
      continue
    }
    if (marker) {
      // Attach fenced code block to immediately preceding intro line/item when present.
      fence = marker[1]
      current.push(line)
      continue
    }
    if (!line.trim()) {
      flush()
      continue
    }
    if (/^#{1,6}\s/.test(line) || /^ {0,3}(?:[-*+]|\d+[.)])\s/.test(line)) {
      flush()
    }
    current.push(line)
  }
  flush()
  return blocks
}

function stripOtherToolCalls(text, toolName, allToolNames) {
  let out = text
  for (const other of allToolNames) {
    if (other === toolName) continue
    const callRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(other)}\\s*\\(`, 'g')
    let result = ''
    let pos = 0
    let match
    while ((match = callRe.exec(out)) !== null) {
      let i = callRe.lastIndex
      let depth = 1
      let quote = null
      while (i < out.length && depth > 0) {
        const ch = out[i]
        if (quote) {
          if (ch === '\\') i++
          else if (ch === quote) quote = null
        } else if (ch === '"' || ch === "'") {
          quote = ch
        } else if (ch === '(') {
          depth++
        } else if (ch === ')') {
          depth--
        }
        i++
      }
      const newlines = out.slice(match.index, i).replace(/[^\n]/g, '')
      result += out.slice(pos, match.index) + (newlines || ' ')
      pos = i
      callRe.lastIndex = i
    }
    if (pos > 0) out = result + out.slice(pos)
  }
  return out
}

function stripQuotedValues(text) {
  return text.replace(/([:=])\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g, '$1 ""')
}

function docMentionsParamForTool(docText, toolName, paramName, allToolNames = []) {
  const esc = escapeRegExp(paramName)
  const idRe = new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`)
  const keyOrAssignRe = new RegExp(`(?<![A-Za-z0-9_"'])${esc}\\s*[=:]|"${esc}"\\s*:`)
  const toolCallArgRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(toolName)}\\s*\\([^)]*(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`)

  const lineHasParam = (line, inFence) => {
    const noVal = stripQuotedValues(line)
    if (inFence) {
      return keyOrAssignRe.test(noVal) || toolCallArgRe.test(noVal)
    }
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      if (idRe.test(stripQuotedValues(m[1]))) return true
    }
    return keyOrAssignRe.test(noVal) || toolCallArgRe.test(noVal)
  }

  for (const rawBlock of splitMarkdownBlocks(docText)) {
    if (!containsIdentifier(rawBlock, toolName)) continue
    const block = stripOtherToolCalls(rawBlock, toolName, allToolNames)
    let fence = null
    for (const line of block.split(/\r?\n/)) {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (fence) {
        if (marker?.[1].startsWith(fence) && !marker[2].trim()) {
          fence = null
          continue
        }
        if (lineHasParam(line, true)) return true
        continue
      }
      if (marker) {
        fence = marker[1]
        continue
      }
      if (lineHasParam(line, false)) return true
    }
  }
  return false
}

function findJsonLine(lines, needle, startLine = 1, endLine = lines.length) {
  const quoted = JSON.stringify(needle)
  const lo = Math.max(0, startLine - 1)
  const hi = Math.min(lines.length, endLine)
  for (let i = lo; i < hi; i++) {
    if (lines[i].includes(quoted)) return i + 1
  }
  return Math.max(1, startLine)
}

function buildToolLineRanges(rawLines, toolNames) {
  const ranges = new Map()
  const keyPositions = []
  const nameSet = new Set(toolNames)
  for (let i = 0; i < rawLines.length; i++) {
    const m = /^\s*"([^"]+)"\s*:\s*\{/.exec(rawLines[i])
    if (m && nameSet.has(m[1])) keyPositions.push({ name: m[1], line: i + 1 })
  }
  for (let i = 0; i < keyPositions.length; i++) {
    const start = keyPositions[i].line
    const end = i + 1 < keyPositions.length ? keyPositions[i + 1].line - 1 : rawLines.length
    ranges.set(keyPositions[i].name, [start, end])
  }
  return ranges
}

function extractDefinedTools() {
  const files = globSync('plugins/novosense-*/src/**/*.{ts,tsx}', {
    cwd: root,
    exclude: ['**/node_modules/**', '**/tests/**', '**/lib/**', '**/dist/**'],
  }).sort().filter(file => stat(file)?.isFile())
  const candidateFiles = files.filter(file => read(file).includes('defineTool'))
  if (!candidateFiles.length) return []

  const ts = loadTypeScript()
  const tools = []

  const unwrap = node => {
    while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node))) {
      node = node.expression
    }
    return node
  }
  const propName = node => (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) ? node.text : null

  const collectBindingNames = (bindingName, out = new Set()) => {
    if (!bindingName) return out
    if (ts.isIdentifier(bindingName)) {
      out.add(bindingName.text)
    } else if (ts.isObjectBindingPattern(bindingName) || ts.isArrayBindingPattern(bindingName)) {
      for (const el of bindingName.elements) {
        if (ts.isBindingElement(el)) collectBindingNames(el.name, out)
      }
    }
    return out
  }

  const hasHoistedVarInScope = (scopeContainer, identName) => {
    let found = false
    const scan = node => {
      if (found) return
      if (node !== scopeContainer && (ts.isFunctionLike(node) || ts.isClassLike(node))) return
      if (ts.isVariableDeclarationList(node)) {
        const isBlockScoped = (node.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0
        if (!isBlockScoped) {
          for (const decl of node.declarations) {
            if (collectBindingNames(decl.name).has(identName)) {
              found = true
              return
            }
          }
        }
      }
      ts.forEachChild(node, scan)
    }
    scan(scopeContainer)
    return found
  }

  // Lexically resolve a const binding visible from `fromNode`. Any shadowing let/var/param/destructuring/function stops lookup.
  const resolveConstBinding = (identName, fromNode, extraBindings) => {
    let cur = fromNode
    while (cur) {
      if (ts.isCatchClause(cur) && cur.variableDeclaration && collectBindingNames(cur.variableDeclaration.name).has(identName)) {
        return null
      }
      if ((ts.isForStatement(cur) || ts.isForInStatement(cur) || ts.isForOfStatement(cur))
        && cur.initializer && ts.isVariableDeclarationList(cur.initializer)) {
        for (const decl of cur.initializer.declarations) {
          if (collectBindingNames(decl.name).has(identName)) return null
        }
      }
      if (ts.isFunctionLike(cur)) {
        if (cur.body && hasHoistedVarInScope(cur.body, identName)) return null
        const extra = extraBindings?.get(identName)
        if (extra && extra.ownerFn === cur) return extra
        if (cur.parameters.some(p => collectBindingNames(p.name).has(identName))) return null
      }
      const stmts = (ts.isBlock(cur) || ts.isModuleBlock(cur) || ts.isSourceFile(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur))
        ? cur.statements
        : null
      if (stmts) {
        if (ts.isSourceFile(cur) && hasHoistedVarInScope(cur, identName)) return null
        for (const stmt of stmts) {
          if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === identName) return null
          if (ts.isClassDeclaration(stmt) && stmt.name?.text === identName) return null
          if (ts.isImportDeclaration(stmt) && stmt.importClause) {
            if (stmt.importClause.name?.text === identName) return null
            const nb = stmt.importClause.namedBindings
            if (nb && ts.isNamespaceImport(nb) && nb.name.text === identName) return null
            if (nb && ts.isNamedImports(nb) && nb.elements.some(e => e.name.text === identName)) return null
          }
          if (!ts.isVariableStatement(stmt)) continue
          const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text === identName) {
              if (!isConst || !decl.initializer) return null
              return { node: decl.initializer, scopeNode: decl }
            }
            if (collectBindingNames(decl.name).has(identName)) return null
          }
        }
      }
      cur = cur.parent
    }
    return null
  }

  // Evaluate an object expression in exact left-to-right property/spread order. Returns Map<key, {node, scopeNode}> or null.
  const evalObjectProps = (rawNode, scopeNode, extraBindings = null, visited = new Set()) => {
    const node = unwrap(rawNode)
    if (!node) return null
    if (ts.isIdentifier(node)) {
      const bound = resolveConstBinding(node.text, scopeNode, extraBindings)
      if (!bound) return null
      const visitKey = `${node.text}@${bound.scopeNode.pos}`
      if (visited.has(visitKey)) return null
      const nextVisited = new Set(visited)
      nextVisited.add(visitKey)
      return evalObjectProps(bound.node, bound.scopeNode, extraBindings, nextVisited)
    }
    if (!ts.isObjectLiteralExpression(node)) return null
    const props = new Map()
    for (const prop of node.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const key = propName(prop.name)
        if (!key) return null
        props.set(key, { node: prop.initializer, scopeNode: prop })
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        const key = prop.name.text
        props.set(key, { node: prop.name, scopeNode: prop })
      } else if (ts.isSpreadAssignment(prop)) {
        const spreadMap = evalObjectProps(prop.expression, prop, extraBindings, visited)
        if (!spreadMap) return null
        for (const [k, v] of spreadMap) props.set(k, v)
      } else if (ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
        const key = propName(prop.name)
        if (!key) return null
        props.set(key, { node: prop, scopeNode: prop })
      } else {
        return null
      }
    }
    return props
  }

  const extractParams = (paramRef, extraBindings) => {
    const props = evalObjectProps(paramRef.node, paramRef.scopeNode, extraBindings)
    if (!props) return null
    const params = []
    for (const [name, specRef] of props) {
      const specProps = evalObjectProps(specRef.node, specRef.scopeNode, extraBindings)
      let required = false
      if (specProps) {
        if (specProps.has('required')) {
          const reqNode = unwrap(specProps.get('required').node)
          if (reqNode?.kind === ts.SyntaxKind.TrueKeyword) required = true
          else if (reqNode?.kind === ts.SyntaxKind.FalseKeyword) required = false
          else required = 'unknown'
        }
      } else {
        // Spec has an unresolvable spread/binding: check direct literal `required: true`, otherwise fail-closed (`unknown`).
        const rawSpec = unwrap(specRef.node)
        let directReq = 'unknown'
        if (rawSpec && ts.isObjectLiteralExpression(rawSpec)) {
          for (const prop of rawSpec.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const k = propName(prop.name)
              if (!k) {
                directReq = 'unknown'
              } else if (k === 'required') {
                const reqNode = unwrap(prop.initializer)
                if (reqNode?.kind === ts.SyntaxKind.TrueKeyword) directReq = true
                else if (reqNode?.kind === ts.SyntaxKind.FalseKeyword) directReq = false
                else directReq = 'unknown'
              }
            } else if (ts.isShorthandPropertyAssignment(prop)) {
              if (prop.name.text === 'required') directReq = 'unknown'
            } else {
              directReq = 'unknown'
            }
          }
        }
        required = directReq
      }
      params.push({ name, required })
    }
    return params
  }

  for (const file of candidateFiles) {
    const text = read(file)
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const lineOf = node => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

    const extractToolFromSpec = (rawObj, scopeNode, fallbackLine, extraBindings = null) => {
      const props = evalObjectProps(rawObj, scopeNode, extraBindings)
      if (!props) return null
      const nameRef = props.get('name')
      if (!nameRef) return null
      const nameNode = unwrap(nameRef.node)
      if (!nameNode || (!ts.isStringLiteral(nameNode) && !ts.isNoSubstitutionTemplateLiteral(nameNode))) return null
      const paramsRef = props.get('parameters')
      const params = paramsRef ? extractParams(paramsRef, extraBindings) : []
      return { file, line: lineOf(nameNode) || fallbackLine, name: nameNode.text, params }
    }

    const resolveMappedArray = node => {
      let cur = node.parent
      while (cur) {
        if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parameters.length >= 1) {
          const firstParam = cur.parameters[0].name
          if (ts.isIdentifier(firstParam)) {
            const call = cur.parent
            if (call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'map') {
              let receiver = unwrap(call.expression.expression)
              let recvScope = call.expression
              if (receiver && ts.isIdentifier(receiver)) {
                const bound = resolveConstBinding(receiver.text, recvScope, null)
                if (bound) {
                  receiver = unwrap(bound.node)
                  recvScope = bound.scopeNode
                }
              }
              if (receiver && ts.isArrayLiteralExpression(receiver)) {
                return { paramName: firstParam.text, elements: receiver.elements, recvScope, fnNode: cur }
              }
            }
          }
        }
        cur = cur.parent
      }
      return null
    }

    const visit = node => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'defineTool' && node.arguments.length >= 1) {
        const arg = unwrap(node.arguments[0])
        const callLine = lineOf(node)
        const mapped = resolveMappedArray(node)
        if (mapped) {
          for (const el of mapped.elements) {
            const bindings = new Map([[mapped.paramName, { node: el, scopeNode: mapped.recvScope, ownerFn: mapped.fnNode }]])
            const item = extractToolFromSpec(arg, node, lineOf(el), bindings)
            if (!item || item.params === null) {
              report('E_TOOL_SKILL_SYNC', file, lineOf(el), '无法静态解析数组映射中自研工具的名称或 parameters。',
                '工具参数同步检查要求所有自研工具及展开/覆盖后的参数均可静态审计（DOCS-03）。',
                '确保数组元素与映射覆盖均使用静态字面量 name 及静态 const parameters。')
            } else {
              tools.push(item)
            }
          }
        } else {
          const direct = extractToolFromSpec(arg, node, callLine)
          if (!direct) {
            report('E_TOOL_SKILL_SYNC', file, callLine, '无法静态解析 defineTool(...) 的工具名称或展开对象。',
              '工具参数同步检查要求所有自研工具及展开属性可被静态审计（DOCS-03）。',
              '向 defineTool 传入静态字面量对象或同作用域 const 对象展开。')
          } else if (direct.params === null) {
            report('E_TOOL_SKILL_SYNC', file, direct.line, `无法静态解析自研工具 ${direct.name} 的 parameters 定义。`,
              '工具参数同步检查需要静态识别每个工具的参数键与必填属性（DOCS-03）。',
              '改用静态对象字面量或同作用域 const 对象声明 parameters。')
          } else {
            tools.push(direct)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return tools
}

function checkEvalCatalogSync(definedByName) {
  const evalLstat = lstatSync(join(root, evalSchemaFile), { throwIfNoEntry: false })
  if (!evalLstat && root !== repo) return
  const realRoot = realpathSync(root)
  if (!featureFile(evalSchemaFile, realRoot)) {
    report('E_TOOL_SKILL_SYNC', evalSchemaFile, 1, 'Eval Studio 清单文件缺失、越界或为失效软链接。',
      'DOCS-03 要求 Eval Studio 工具与技能清单位于仓库内真实文件。', `恢复仓库内真实文件 ${evalSchemaFile}。`)
    return
  }
  const ts = loadTypeScript()
  const text = read(evalSchemaFile)
  const sf = ts.createSourceFile(evalSchemaFile, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const lineOf = pos => sf.getLineAndCharacterOfPosition(pos).line + 1
  const propName = node => (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) ? node.text : null

  const extractCatalog = varName => {
    let decl
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue
      const exported = stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
      if (!exported) continue
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === varName) { decl = d; break }
      }
      if (decl) break
    }
    if (!decl || !decl.initializer || !ts.isArrayLiteralExpression(decl.initializer)) {
      report('E_TOOL_SKILL_SYNC', evalSchemaFile, decl ? lineOf(decl.getStart(sf)) : 1,
        `缺少可静态审计的数组导出 ${varName}。`,
        'DOCS-03 要求 Eval Studio 工具与技能全景清单与仓库源码保持单点同步，避免静态表漂移。',
        `在 ${evalSchemaFile} 中以静态字面量数组导出 ${varName}。`)
      return null
    }
    const items = new Map()
    const declLine = lineOf(decl.getStart(sf))
    for (const el of decl.initializer.elements) {
      if (!ts.isObjectLiteralExpression(el)) {
        report('E_TOOL_SKILL_SYNC', evalSchemaFile, lineOf(el.getStart(sf)),
          `${varName} 包含非字面量对象条目，无法静态核验。`,
          'DOCS-03 禁止在清单数组中使用不可静态展开的动态表达式。',
          `在 ${varName} 中显式写出 { id: '...' } 字面量对象。`)
        continue
      }
      let idProp = null
      let invalidObj = false
      for (const pr of el.properties) {
        if (ts.isSpreadAssignment(pr)) {
          report('E_TOOL_SKILL_SYNC', evalSchemaFile, lineOf(pr.getStart(sf)),
            `${varName} 条目包含对象展开（...），无法静态确认最终 id。`,
            'DOCS-03 禁止在清单条目中使用对象展开以防运行时覆盖 id。',
            `将 ${varName} 的该条目改写为显式字面量属性。`)
          invalidObj = true
          continue
        }
        if (!ts.isPropertyAssignment(pr)) {
          report('E_TOOL_SKILL_SYNC', evalSchemaFile, lineOf(pr.getStart(sf)),
            `${varName} 条目包含简写属性或访问器，无法静态核验。`,
            'DOCS-03 要求清单条目仅使用显式键值字面量属性。',
            `将 ${varName} 的该条目改写为显式键值属性。`)
          invalidObj = true
          continue
        }
        if (ts.isComputedPropertyName(pr.name)) {
          report('E_TOOL_SKILL_SYNC', evalSchemaFile, lineOf(pr.name.getStart(sf)),
            `${varName} 条目包含计算属性名，无法静态确认最终 id。`,
            'DOCS-03 禁止在清单条目中使用计算属性名以防覆盖 id。',
            `将 ${varName} 中的计算属性名改为静态字面量键名。`)
          invalidObj = true
          continue
        }
        if (propName(pr.name) === 'id') {
          if (idProp) {
            report('E_TOOL_SKILL_SYNC', evalSchemaFile, lineOf(pr.getStart(sf)),
              `${varName} 同一条目中存在重复的 id 属性。`,
              '同名属性会覆盖前面的 id，导致静态审计与运行时值不一致。',
              `删除 ${varName} 该条目中重复的 id 属性。`)
            invalidObj = true
            continue
          }
          idProp = pr
        }
      }
      if (invalidObj) continue
      if (!idProp || !ts.isStringLiteralLike(idProp.initializer)) {
        report('E_TOOL_SKILL_SYNC', evalSchemaFile, lineOf(el.getStart(sf)),
          `${varName} 条目缺少字符串字面量 id。`,
          'DOCS-03 需要唯一静态 id 对照插件工具与企业技能。',
          `为 ${varName} 的该条目补齐字符串字面量 id。`)
        continue
      }
      const id = idProp.initializer.text
      const line = lineOf(idProp.initializer.getStart(sf))
      if (items.has(id)) {
        report('E_TOOL_SKILL_SYNC', evalSchemaFile, line, `${varName} 中存在重复 id：${id}。`,
          '重复条目会导致 Eval Studio 展示与权限过滤不一致。', `移除 ${varName} 中重复的 ${id}。`)
        continue
      }
      items.set(id, line)
    }
    return { items, declLine }
  }

  const toolCatalog = extractCatalog('NOVOSENSE_TOOL_CATALOG')
  if (toolCatalog) {
    for (const [name, tool] of definedByName) {
      if (!toolCatalog.items.has(name)) {
        report('E_TOOL_SKILL_SYNC', evalSchemaFile, toolCatalog.declLine,
          `Eval Studio 工具清单 NOVOSENSE_TOOL_CATALOG 缺少自研工具 ${name}（定义于 ${tool.file}:${tool.line}）。`,
          '新增或改名自研工具后必须同步 Eval Studio 上下文全景清单（DOCS-03）。',
          `将 ${name} 加入 ${evalSchemaFile} 的 NOVOSENSE_TOOL_CATALOG。`)
      }
    }
    for (const [id, line] of toolCatalog.items) {
      if (!definedByName.has(id)) {
        report('E_TOOL_SKILL_SYNC', evalSchemaFile, line,
          `Eval Studio 工具清单 NOVOSENSE_TOOL_CATALOG 包含不存在或已下线的工具 ${id}。`,
          '残留旧工具名会导致 Eval Studio 上下文全景与真实插件能力脱节（DOCS-03）。',
          `从 ${evalSchemaFile} 的 NOVOSENSE_TOOL_CATALOG 移除或更正 ${id}。`)
      }
    }
  }

  const skillCatalog = extractCatalog('CORPORATE_SKILL_CATALOG')
  const skillDirs = new Set(
    globSync('skills/corporate/*/SKILL.md', { cwd: root })
      .filter(file => featureFile(file, realRoot))
      .map(file => file.split('/')[2])
      .filter(Boolean)
  )
  if (skillCatalog) {
    for (const dir of [...skillDirs].sort()) {
      if (!skillCatalog.items.has(dir)) {
        report('E_TOOL_SKILL_SYNC', evalSchemaFile, skillCatalog.declLine,
          `Eval Studio 技能清单 CORPORATE_SKILL_CATALOG 缺少企业技能 ${dir}。`,
          '新增或改名企业技能后必须同步 Eval Studio 技能清单（DOCS-03）。',
          `将 ${dir} 加入 ${evalSchemaFile} 的 CORPORATE_SKILL_CATALOG。`)
      }
    }
    for (const [id, line] of skillCatalog.items) {
      if (!skillDirs.has(id)) {
        report('E_TOOL_SKILL_SYNC', evalSchemaFile, line,
          `Eval Studio 技能清单 CORPORATE_SKILL_CATALOG 包含不存在的企业技能 ${id}。`,
          '残留已下线技能名会导致 Eval Studio 展示与仓库脱节（DOCS-03）。',
          `从 ${evalSchemaFile} 的 CORPORATE_SKILL_CATALOG 移除或更正 ${id}。`)
      }
    }
  }
}

function checkToolDocSync() {
  const definedTools = extractDefinedTools()
  const contractStat = stat(toolContract)
  if (!definedTools.length && !contractStat) {
    checkEvalCatalogSync(new Map())
    return
  }
  if (!contractStat?.isFile()) {
    report('E_TOOL_SKILL_SYNC', toolContract, 1, '缺少工具与文档同步契约文件。',
      `仓库源码定义了 ${definedTools.length} 个自研工具，必须通过 ${toolContract} 核验 Skill 与手册覆盖（DOCS-03）。`,
      `创建 ${toolContract} 并登记所有自研工具对应的 Skill/文档路径。`)
    return
  }
  const rawLines = linesOf(toolContract)
  let contract
  try {
    contract = JSON.parse(read(toolContract))
  } catch (error) {
    report('E_TOOL_SKILL_SYNC', toolContract, 1, `工具同步契约 JSON 解析失败：${error.message}`,
      'DOCS-03 依赖合法的 JSON 契约文件。', `修复 ${toolContract} 的 JSON 语法错误。`)
    return
  }
  if (!contract || typeof contract !== 'object' || contract.schemaVersion !== 1 || !contract.tools || typeof contract.tools !== 'object' || Array.isArray(contract.tools)) {
    report('E_TOOL_SKILL_SYNC', toolContract, 1, '工具同步契约格式无效（须包含 schemaVersion: 1 与 tools 对象）。',
      'DOCS-03 要求契约采用固定结构，避免静默跳过校验。', `按 schemaVersion: 1、tools: {...} 修正 ${toolContract}。`)
    return
  }

  const realRoot = realpathSync(root)
  const docCache = new Map()
  const loadDoc = rel => {
    if (!docCache.has(rel)) docCache.set(rel, read(rel))
    return docCache.get(rel)
  }

  const byName = new Map()
  for (const tool of definedTools) {
    if (byName.has(tool.name)) {
      report('E_TOOL_SKILL_SYNC', tool.file, tool.line, `发现重复的自研工具名 ${tool.name}。`,
        '同名工具会导致文档同步与模型调用歧义。', '保持每个自研工具名在全仓唯一。')
      continue
    }
    byName.set(tool.name, tool)
  }

  const allToolNames = [...new Set([...byName.keys(), ...Object.keys(contract.tools)])]
  const toolRanges = buildToolLineRanges(rawLines, Object.keys(contract.tools))
  const lineInTool = (toolName, needle) => {
    const [start, end] = toolRanges.get(toolName) ?? [1, rawLines.length]
    return findJsonLine(rawLines, needle, start, end)
  }

  for (const [name, tool] of byName) {
    const entry = contract.tools[name]
    if (!entry || typeof entry !== 'object') {
      report('E_TOOL_SKILL_SYNC', tool.file, tool.line, `自研工具 ${name} 未在 ${toolContract} 中登记。`,
        '新增或改名工具后必须同步更新对应 Skill/手册并登记到契约（DOCS-03）。',
        `更新对应 Skill 或手册，并将 ${name} 加入 ${toolContract}。`)
      continue
    }
    const [entryLine] = toolRanges.get(name) ?? [findJsonLine(rawLines, name)]
    if (!Array.isArray(entry.docs) || entry.docs.length === 0) {
      report('E_TOOL_SKILL_SYNC', toolContract, entryLine, `工具 ${name} 缺少非空 docs 列表。`,
        '每个自研工具至少须绑定 1 份仓库内 Markdown Skill 或手册文档（DOCS-03）。',
        `在 ${toolContract} 中为 ${name} 补齐 .md 文档路径列表。`)
      continue
    }
    const validDocs = []
    for (const docPath of entry.docs) {
      const checked = typeof docPath === 'string' ? featureFile(docPath, realRoot) : undefined
      if (!checked || !checked.endsWith('.md')) {
        report('E_TOOL_SKILL_SYNC', toolContract, lineInTool(name, String(docPath)),
          `工具 ${name} 绑定的文档路径无效或非 Markdown 文件：${docPath}。`,
          'DOCS-03 仅允许绑定仓库内实际存在的 .md Skill/手册文件，禁止绑定源码文件。',
          `修正 ${toolContract} 中的路径，确保指向有效的 .md 文档。`)
      } else {
        validDocs.push(checked)
        if (!containsIdentifier(loadDoc(checked), name)) {
          report('E_TOOL_SKILL_SYNC', toolContract, lineInTool(name, docPath),
            `绑定文档 ${checked} 中未提及工具 ${name}。`,
            '声明为工具主文档的文件必须实际包含该工具的使用说明（DOCS-03）。',
            `在 ${checked} 中补充 ${name} 的使用说明，或从 ${toolContract} 移除无关路径。`)
        }
      }
    }
    const internal = entry.internalParams ?? []
    if (!Array.isArray(internal) || internal.some(p => typeof p !== 'string' || !p.trim())) {
      report('E_TOOL_SKILL_SYNC', toolContract, entryLine, `工具 ${name} 的 internalParams 必须为非空字符串数组。`,
        '非法 internalParams 配置会削弱参数覆盖校验（DOCS-03）。',
        `将 ${name}.internalParams 修正为字符串数组。`)
      continue
    }
    const paramMap = new Map(tool.params.map(p => [p.name, p]))
    const internalSet = new Set(internal)
    for (const p of internalSet) {
      if (!paramMap.has(p)) {
        report('E_TOOL_SKILL_SYNC', toolContract, lineInTool(name, p),
          `工具 ${name} 的 internalParams 包含已不存在的参数 ${p}。`,
          '清理过期参数可防止契约与真实接口漂移（DOCS-03）。',
          `从 ${toolContract} 的 ${name}.internalParams 中删除 ${p}。`)
      } else if (paramMap.get(p).required === true) {
        report('E_TOOL_SKILL_SYNC', toolContract, lineInTool(name, p),
          `工具 ${name} 的必填参数 ${p}（required: true）不得列入 internalParams 豁免。`,
          '必填参数直接决定 Agent 能否正确调用该工具，必须在绑定 Skill/文档中明确说明（DOCS-03）。',
          `从 ${name}.internalParams 移除 ${p}，并在 ${validDocs[0] ?? '绑定 Skill'} 中补充该参数说明。`)
      } else if (paramMap.get(p).required === 'unknown') {
        report('E_TOOL_SKILL_SYNC', toolContract, lineInTool(name, p),
          `工具 ${name} 的参数 ${p} 含无法静态判定的必填声明，禁止列入 internalParams 豁免。`,
          '为防止动态展开绕过必填参数保护，无法静态确认非必填的参数不得豁免（DOCS-03）。',
          `将 ${p} 的参数声明改为静态 const，或在 ${validDocs[0] ?? '绑定 Skill'} 中明确说明并移出 internalParams。`)
      }
    }
    if (validDocs.length) {
      for (const { name: paramName } of tool.params) {
        if (internalSet.has(paramName)) continue
        const covered = validDocs.some(rel => docMentionsParamForTool(loadDoc(rel), name, paramName, allToolNames))
        if (!covered) {
          report('E_TOOL_SKILL_SYNC', tool.file, tool.line,
            `工具 ${name} 的参数 ${paramName} 未在提及该工具的 Skill/文档段落中明确说明（${validDocs.join('、')}）。`,
            '仅在无关段落或普通英文词中出现不算已说明；新增或修改参数后须在对应工具段落用行内代码或调用示例说明（DOCS-03）。',
            `在 ${validDocs[0]} 涉及 ${name} 的章节中用 \`${paramName}\` 说明用法；非必填低层参数可显式登记到 ${toolContract} 的 internalParams。`)
        }
      }
    }
  }

  for (const name of Object.keys(contract.tools)) {
    if (!byName.has(name)) {
      report('E_TOOL_SKILL_SYNC', toolContract, lineInTool(name, name),
        `契约中登记的工具 ${name} 在 plugins/novosense-*/src 下已不存在。`,
        '下线或重命名工具后须同步清理契约与文档（DOCS-03）。',
        `从 ${toolContract} 中删除过期的 ${name} 条目。`)
    }
  }

  checkEvalCatalogSync(byName)

  const retired = contract.retiredPhrases ?? []
  if (!Array.isArray(retired)) {
    report('E_TOOL_SKILL_SYNC', toolContract, findJsonLine(rawLines, 'retiredPhrases'),
      'retiredPhrases 必须为数组。', 'DOCS-03 需要遍历废弃口径列表。', `修正 ${toolContract} 的 retiredPhrases。`)
    return
  }
  const retiredStart = findJsonLine(rawLines, 'retiredPhrases')
  for (const rule of retired) {
    const ruleLine = findJsonLine(rawLines, typeof rule?.phrase === 'string' && rule.phrase ? rule.phrase : 'retiredPhrases', retiredStart)
    if (!rule || typeof rule.phrase !== 'string' || !rule.phrase || !Array.isArray(rule.scope) || !rule.scope.length || typeof rule.reason !== 'string' || !rule.reason || typeof rule.fix !== 'string' || !rule.fix) {
      report('E_TOOL_SKILL_SYNC', toolContract, ruleLine,
        'retiredPhrases 条目缺少 phrase、scope、reason 或 fix。',
        '每条旧口径拦截规则必须给出清晰的原因与改法（DOCS-03）。',
        `补齐 ${toolContract} 中该 retiredPhrases 条目的必填字段。`)
      continue
    }
    const matchedFiles = new Set()
    for (const pattern of rule.scope) {
      if (typeof pattern !== 'string' || !pattern.trim() || /^(?:\/|[a-z]:)|[\\\x00-\x1f]|(?:^|\/)\.\.(?:\/|$)/i.test(pattern)) {
        report('E_TOOL_SKILL_SYNC', toolContract, findJsonLine(rawLines, String(pattern), ruleLine),
          `retiredPhrases 的 scope 模式不合法：${String(pattern)}。`,
          'scope 必须为仓库内安全的相对路径或 glob 字符串（DOCS-03）。',
          `在 ${toolContract} 中修正该 scope 为相对仓库根目录的合法 glob。`)
        continue
      }
      const hits = []
      for (const file of globSync(pattern, { cwd: root, exclude: ['**/node_modules/**', '**/.runtime/**'] }).sort()) {
        const safe = featureFile(file, realRoot)
        if (safe && safe !== toolContract) {
          matchedFiles.add(safe)
          hits.push(safe)
        }
      }
      if (!hits.length) {
        report('E_TOOL_SKILL_SYNC', toolContract, findJsonLine(rawLines, pattern, ruleLine),
          `retiredPhrases 的 scope 模式未匹配到任何仓库文件：${pattern}。`,
          '零匹配的 scope 会让废弃口径防线静默失效（DOCS-03）。',
          `核对 ${toolContract} 中的 glob 路径，或删除已无对应文档的 scope 条目。`)
      }
    }
    for (const file of [...matchedFiles].sort()) {
      for (const [idx, lineText] of linesOf(file).entries()) {
        if (lineText.includes(rule.phrase)) {
          report('E_TOOL_SKILL_SYNC', file, idx + 1, `文档残留已废弃旧口径：“${rule.phrase}”。`, rule.reason, rule.fix)
        }
      }
    }
  }
}

const locks = readLocks()
const docs = new Map()
const engineeringDocs = globSync(engineering + '*.md', { cwd: root }).sort().filter(file => stat(file)?.isFile())
const realRootForSkills = realpathSync(root)
const corporateSkills = []
for (const file of globSync('skills/corporate/**/*.md', { cwd: root }).sort()) {
  if (featureFile(file, realRootForSkills)) corporateSkills.push(file)
  else report('E_DOC_DEAD_PATH', file, 1, '企业 Skill 文档路径越界或指向仓库外软链接。',
    '所有企业 Skill 文档必须位于仓库根目录内，避免读取仓库外文件。', '移除越界软链接并恢复仓库内真实 Markdown 文件。')
}
const skills = [...globSync('.agents/skills/*/SKILL.md', { cwd: root }), ...corporateSkills].sort()
const opsAndPluginDocs = []
for (const file of [
  ...globSync('docs/ops/*.md', { cwd: root }),
  ...globSync('plugins/novosense-*/README.md', { cwd: root }),
  ...globSync('plugins/novosense-*/docs/DETAIL.md', { cwd: root }),
].sort()) {
  if (featureFile(file, realRootForSkills)) opsAndPluginDocs.push(file)
  else report('E_DOC_DEAD_PATH', file, 1, '运维或插件文档路径越界或指向仓库外软链接。',
    '所有运维与插件文档必须位于仓库根目录内，避免读取仓库外文件。', '移除越界软链接并恢复仓库内真实 Markdown 文件。')
}
for (const file of [...indexes, ...engineeringDocs, ...skills, ...opsAndPluginDocs]) {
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
  if (file === 'AGENTS.md' && lines.length > 80) report('E_AGENTS_BLOAT', file, 81, '共 ' + lines.length + ' 行，超过 80 行。',
    '入口文件过长会掩盖按任务必读的规范。', '将细则移到 docs/engineering/ 或对应的检查脚本。')
}

if (docs.has(ledger)) checkLedger(docs.get(ledger))
else report('E_LEDGER_DRIFT', ledger, 1, '缺少规则账本。', '无法核对检查器与台账错误码。', '恢复规则账本。')
const mapFile = stat(featureMap)
if (mapFile?.isFile()) checkFeatureMap()
else if (root === repo || mapFile) featureError(1, '缺少功能地图文件。', '无法核对功能与测试绑定。', '恢复 ' + featureMap + '。')

checkToolDocSync()

issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code))
const byCode = {}
for (const { code } of issues) byCode[code] = (byCode[code] ?? 0) + 1
const summary = { docsChecked: docs.size + (mapFile?.isFile() ? 1 : 0) + (stat(toolContract)?.isFile() ? 1 : 0), rulesChecked: 7, errors: issues.length, byCode }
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
