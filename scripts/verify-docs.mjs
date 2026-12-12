#!/usr/bin/env node
import { globSync, readFileSync, realpathSync, statSync } from 'node:fs'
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
  for (const source of globSync('scripts/**/*', { cwd: root, exclude: ['**/node_modules/**', '**/.runtime/**'] }).sort()) {
    if (!/\/(?:[^/.]+|[^/]+\.(?:[cm]?[jt]s|sh|py))$/.test(source) || !stat(source)?.isFile()) continue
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
  if (file === 'AGENTS.md' && lines.length > 80) report('E_AGENTS_BLOAT', file, 81, '共 ' + lines.length + ' 行，超过 80 行。',
    '入口文件过长会掩盖按任务必读的规范。', '将细则移到 docs/engineering/ 或对应的检查脚本。')
}

if (docs.has(ledger)) checkLedger(docs.get(ledger))
else report('E_LEDGER_DRIFT', ledger, 1, '缺少规则账本。', '无法核对检查器与台账错误码。', '恢复规则账本。')
const mapFile = stat(featureMap)
if (mapFile?.isFile()) checkFeatureMap()
else if (root === repo || mapFile) featureError(1, '缺少功能地图文件。', '无法核对功能与测试绑定。', '恢复 ' + featureMap + '。')

issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code))
const byCode = {}
for (const { code } of issues) byCode[code] = (byCode[code] ?? 0) + 1
const summary = { docsChecked: docs.size + (mapFile?.isFile() ? 1 : 0), rulesChecked: 6, errors: issues.length, byCode }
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
