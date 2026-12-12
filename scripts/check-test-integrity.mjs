#!/usr/bin/env node
import { existsSync, globSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const repo = resolve(import.meta.dirname, '..')
const tool = 'check-test-integrity'
const testPatterns = ['plugins/*/tests/**/*.{spec,test}.{ts,tsx,js,mjs}', 'scripts/tests/**/*.{spec,test}.{js,mjs}', 'patches/**/test-*.mjs']
const exclude = ['**/node_modules/**', '**/.runtime/**', '**/upstream/**', '**/.git/**']
const caseNames = new Set(['it', 'test', 'xit', 'xtest', 'fit'])
const suites = new Set(['describe', 'suite', 'xdescribe', 'fdescribe'])
const factories = new Set(['each', 'for', 'runIf', 'skipIf', 'extend'])
const modifiers = new Set(['skip', 'only', 'todo', 'fails', 'concurrent', 'sequential', ...factories])
const skipFix = '恢复执行，或在同一行或上一行注明 // skip-reason: 具体环境原因（至少 4 个文字或数字），并在基线 allowedSkips 中登记该文件的条数。'
const baselineFix = '恢复缺失的测试和断言，再运行检查。'

function compiler() {
  const require = createRequire(import.meta.url)
  for (const plugin of readdirSync(join(repo, 'plugins')).sort()) {
    const moduleDir = join(repo, 'plugins', plugin, 'node_modules/typescript')
    if (existsSync(moduleDir)) return require(moduleDir)
  }
  throw new Error('插件目录中找不到已安装的 TypeScript。')
}

function inspect(ts, checker, source, allowed, issues) {
  const file = source.fileName
  const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1
  const report = (code, pos, reason, fix) => issues.push({ code, file, line: line(pos), reason, fix })
  for (const diagnostic of source.parseDiagnostics) {
    report('E_TEST_PARSE', diagnostic.start, ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'), '修复语法后重新运行检查。')
  }

  const aliases = new Map()
  const namespaces = new Set()
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt)) continue
    const spec = stmt.moduleSpecifier.text
    const isTestModule = ['node:test', 'vitest'].includes(spec)
    const isAssertModule = ['node:assert', 'node:assert/strict', 'assert', 'assert/strict'].includes(spec)
    if (!isTestModule && !isAssertModule) continue
    const bindings = stmt.importClause?.namedBindings
    const defaultName = stmt.importClause?.name
    if (defaultName) aliases.set(defaultName.text, isTestModule ? 'test' : 'assert')
    if (bindings && ts.isNamespaceImport(bindings)) {
      if (isTestModule) namespaces.add(bindings.name.text)
      else aliases.set(bindings.name.text, 'assert')
    } else for (const item of bindings?.elements ?? []) {
      const original = (item.propertyName ?? item.name).text
      aliases.set(item.name.text, isAssertModule && original === 'strict' ? 'assert' : original)
    }
  }

  function member(node) {
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text
  }

  function name(node) {
    if (ts.isIdentifier(node)) return aliases.get(node.text) ?? node.text
    const key = member(node)
    if (key && ts.isIdentifier(node.expression)) {
      if (namespaces.has(node.expression.text)) return key
      if (key === 'test' && ['t', 'ctx', 'context'].includes(node.expression.text)) return 'test'
    }
  }

  // Follow chained modifiers, including it.each(rows)(...) and it.each followed by a tagged template.
  function registration(node) {
    const base = name(node)
    if (base) return caseNames.has(base) || suites.has(base) ? base : undefined
    if (ts.isCallExpression(node) || ts.isParenthesizedExpression(node)) return registration(node.expression)
    if (ts.isTaggedTemplateExpression(node)) return registration(node.tag)
    if (modifiers.has(member(node))) return registration(node.expression)
  }

  function hasMatcher(node) {
    let chain = node
    while (true) {
      const next = chain.parent
      if (next.expression !== chain) return false
      const key = member(next)
      if (key && /^to[A-Z]/.test(key) && !['toString', 'toLocaleString'].includes(key)) {
        return ts.isCallExpression(next.parent) && next.parent.expression === next
      }
      if (!ts.isParenthesizedExpression(next) && !ts.isNonNullExpression(next) &&
          !['not', 'resolves', 'rejects'].includes(key)) return false
      chain = next
    }
  }

  function destructuredModifier(callee) {
    if (!ts.isIdentifier(callee)) return
    const binding = checker.getSymbolAtLocation(callee)?.valueDeclaration
    if (!binding || !ts.isBindingElement(binding) || !ts.isObjectBindingPattern(binding.parent)) return
    const receiver = binding.parent.parent.initializer
    if (!receiver || !registration(receiver)) return
    return (binding.propertyName ?? binding.name).text
  }

  function checkOptions(node, usage = null, seen = new Set()) {
    if (!node || seen.has(node)) return
    seen.add(node)
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
      return checkOptions(node.expression, usage, seen)
    }
    if (ts.isIdentifier(node)) {
      const decl = checker.getSymbolAtLocation(node)?.valueDeclaration
      if (decl && ts.isVariableDeclaration(decl)) checkOptions(decl.initializer, usage ?? node, seen)
      return
    }
    if (!ts.isObjectLiteralExpression(node)) return
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop)) checkOptions(prop.expression, usage, seen)
      if (!prop.name) continue
      const key = ts.isComputedPropertyName(prop.name) ? prop.name.expression : prop.name
      if (key.text === 'skip') skips.push(usage ?? prop)
      if (key.text === 'only' && prop.initializer?.kind !== ts.SyntaxKind.FalseKeyword) only(usage ?? prop)
    }
  }

  const skips = []
  const reasonLines = new Set()
  let tests = 0
  let assertions = 0
  function only(node) {
    report('E_TEST_ONLY', node.getStart(source), '该写法只运行选定的测试。', '去掉 only 或改用普通测试入口。')
  }
  function checkCall(node) {
    const callee = node.expression
    const id = name(callee)
    const method = member(callee)
    const modifier = destructuredModifier(callee)
    if ((id === 'expect' && hasMatcher(node)) || id === 'assert' || (method && name(callee.expression) === 'assert')) assertions++
    if (!method && ['xit', 'xtest', 'xdescribe', 'skip', 'skipIf', 'runIf', 'todo'].includes(modifier ?? id)) skips.push(callee)
    if (method && ['xit', 'xtest', 'xdescribe'].includes(id)) skips.push(callee)
    if (id === 'fit' || id === 'fdescribe' || modifier === 'only') only(callee)

    const base = registration(callee)
    if (!base || factories.has(method)) return
    if (caseNames.has(base)) tests++
    // Only the registration's options can disable a node:test case or suite.
    for (const arg of node.arguments.slice(0, 2)) checkOptions(arg)
  }
  function visit(node) {
    if (ts.isCallExpression(node)) checkCall(node)
    const method = member(node)
    if (modifiers.has(method)) {
      const receiver = node.expression
      const framework = registration(receiver) || (ts.isIdentifier(receiver) && namespaces.has(receiver.text))
      const marker = node.name ?? node.argumentExpression
      if (method === 'only' && framework) only(marker)
      const contextCall = ts.isCallExpression(node.parent) && node.parent.expression === node
      if (['skip', 'todo', 'skipIf', 'runIf'].includes(method) && (framework || contextCall)) skips.push(marker)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  // Read actual comment trivia between AST tokens, so a string, regexp or template cannot supply a waiver.
  function collectComments(node) {
    const children = node.getChildren(source)
    if (children.length) return children.forEach(collectComments)
    const start = node.getStart(source)
    function comment(pos, end, kind) {
      if (end > start || kind !== ts.SyntaxKind.SingleLineCommentTrivia) return
      const reason = source.text.slice(pos, end).match(/^\/\/\s*skip-reason:(.*)$/)?.[1]
      if (reason?.match(/[\p{L}\p{N}]/gu)?.length >= 4) reasonLines.add(line(pos))
    }
    ts.forEachLeadingCommentRange(source.text, node.pos, comment)
    ts.forEachTrailingCommentRange(source.text, node.pos, comment)
  }
  if (skips.length) collectComments(source)
  for (const [index, node] of skips.entries()) {
    const pos = node.getStart(source)
    const current = line(pos)
    if (!reasonLines.has(current) && !reasonLines.has(current - 1))
      report('E_TEST_SKIP', pos, '跳过测试的位置缺少具体原因。', skipFix)
    else if (index >= allowed)
      report('E_TEST_SKIP', pos, '该文件的跳过条数超过已登记的 ' + allowed + ' 条。', skipFix)
  }
  return { tests, assertions, skips: skips.length }
}

function counts(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function readBaseline(path, write) {
  if (write && !existsSync(path)) return { files: {}, allowedSkips: {} }
  const data = JSON.parse(readFileSync(path, 'utf8'))
  for (const field of ['files', 'allowedSkips']) {
    if (!data?.[field] || typeof data[field] !== 'object' || Array.isArray(data[field])) throw new Error('基线缺少有效的 ' + field)
    for (const [file, value] of Object.entries(data[field])) {
      const valid = field === 'files' ? counts(value?.tests) && counts(value?.assertions) : counts(value)
      if (!valid) throw new Error('基线中的计数无效：' + file)
    }
  }
  return data
}

function check(root, path, write) {
  const baseline = readBaseline(path, write)
  const ts = compiler()
  const options = { cwd: root, exclude }
  const testFiles = new Set(globSync(testPatterns, options))
  const scan = new Set([...testFiles, ...globSync('scripts/tests/**/*.mjs', options)])
  const compilerOptions = { noLib: true, noResolve: true, allowJs: true, types: [], target: ts.ScriptTarget.Latest,
    moduleDetection: ts.ModuleDetectionKind.Force, jsx: ts.JsxEmit.Preserve }
  const host = ts.createCompilerHost(compilerOptions)
  host.getSourceFile = file => scan.has(file)
    ? ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true) : undefined
  const program = ts.createProgram([...scan], compilerOptions, host)
  const checker = program.getTypeChecker()
  const issues = []
  const summary = { files: testFiles.size, tests: 0, assertions: 0, skips: 0, growth: [] }
  const files = {}
  const allowedSkips = {}
  for (const file of [...scan].sort()) {
    const { tests, assertions, skips } = inspect(ts, checker, program.getSourceFile(file), baseline.allowedSkips[file] ?? 0, issues)
    if (skips) allowedSkips[file] = skips
    summary.skips += skips
    if (!testFiles.has(file)) continue
    files[file] = { tests, assertions }
    summary.tests += tests
    summary.assertions += assertions
    const floor = baseline.files[file]
    if (floor && (tests < floor.tests || assertions < floor.assertions)) {
      issues.push({ code: 'E_TEST_BASELINE_DROP', file, line: 1,
        reason: '用例 ' + floor.tests + ' → ' + tests + '，断言 ' + floor.assertions + ' → ' + assertions + '。', fix: baselineFix })
    } else if (!floor || tests > floor.tests || assertions > floor.assertions) summary.growth.push(file)
  }
  for (const file of Object.keys(baseline.files)) {
    if (!testFiles.has(file)) issues.push({ code: 'E_TEST_BASELINE_DROP', file, line: 1, reason: '基线中的测试文件已缺失。', fix: baselineFix })
  }
  if (write && !issues.length) {
    mkdirSync(dirname(path), { recursive: true })
    const temp = path + '.tmp.' + process.pid
    writeFileSync(temp, JSON.stringify({ files, allowedSkips }, null, 2) + '\n', { flag: 'wx' })
    renameSync(temp, path)
  }
  return { ok: !issues.length, tool, summary, issues }
}

const json = process.argv.includes('--json')
let result
let baselineFile = 'scripts/tests/baseline.json'
let write = false
try {
  const { values } = parseArgs({ options: {
    root: { type: 'string', default: repo }, baseline: { type: 'string', default: baselineFile },
    json: { type: 'boolean' }, 'write-baseline': { type: 'boolean' },
  } })
  const root = resolve(values.root)
  const path = resolve(root, values.baseline)
  baselineFile = relative(root, path)
  write = values['write-baseline']
  result = check(root, path, write)
} catch (error) {
  result = { ok: false, tool, summary: {}, issues: [{ code: 'E_TEST_CONFIG', file: baselineFile, line: 1,
    reason: error.message, fix: '检查参数、基线和本地 TypeScript 安装后重试。' }] }
}
if (json) console.log(JSON.stringify(result))
else {
  for (const issue of result.issues) console.error('[' + issue.code + '] ' + issue.file + ':' + issue.line + ' ' + issue.reason + ' ' + issue.fix)
  if (result.ok) {
    const { files, tests, assertions, skips, growth } = result.summary
    console.log(tool + ' 通过：' + files + ' 个测试文件，' + tests + ' 处用例，' + assertions + ' 处断言，' + skips + ' 处已登记的跳过。')
    if (write) console.log('已写入 ' + baselineFile)
    else if (growth.length) console.log('新增或增加覆盖的文件可用 --write-baseline 更新基线：\n' + growth.join('\n'))
  }
}
if (!result.ok) process.exitCode = 1

