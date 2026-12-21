#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { parseArgs } from 'node:util'

const started = performance.now()
const repo = path.resolve(import.meta.dirname, '..')
const { values } = parseArgs({ options: {
  root: { type: 'string', default: repo }, json: { type: 'boolean' }, 'write-allowances': { type: 'boolean' },
} })
const root = path.resolve(values.root)
if (!statSync(root).isDirectory()) throw new Error('检查根路径必须是目录')

function entries(dir) {
  return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) : []
}

function loadTypeScript() {
  const require = createRequire(import.meta.url)
  for (const plugin of entries(path.join(repo, 'plugins'))) {
    const dir = path.join(repo, 'plugins', plugin.name, 'node_modules/typescript')
    if (existsSync(path.join(dir, 'package.json')) && require(path.join(dir, 'package.json')).version === '5.9.3') {
      return require(dir)
    }
  }
  throw new Error('需要本仓库插件 node_modules 中已有的 TypeScript 5.9.3，请先恢复项目开发依赖。')
}

const ts = loadTypeScript()
const frontend = 'docs/engineering/frontend.md'
const backend = 'docs/engineering/backend-and-plugins.md'
const server = 'docs/engineering/server-baseline.md'
const rules = {
  E_CLIENT_IMPORT: ['FE-01', frontend + ' §1.3', '内部模块会随宿主升级变化，可能导致整个 Slot 白屏。', '使用公开的 Slot 和服务接口，在插件内声明所需类型。'],
  E_UI_LIB: ['FE-02', frontend + ' §1.3', '第三方 UI 框架绕过宿主主题并增加离线包体积。', '使用插件自有控件和 --dsw-alias-* 语义变量。'],
  E_DOM_MOUNT: ['FE-03', frontend + ' §1.1–1.2', '独立挂载会脱离宿主主题和组件生命周期。', '通过 ctx.slots.inject/register 注册组件。临时 DOM 需清理并用 // allow-dom-mount: 说明理由。'],
  E_UI_CSS: ['FE-04', frontend + ' §2.1、§3.2', '硬编码色值会破坏明暗主题，触屏上悬停状态可能残留。', '颜色引用 var(--dsw-alias-*)，将 :hover 放进 @media (hover: hover)。'],
  E_CLIENT_INJECT: ['FE-05', frontend + ' §1.6', 'Cordis 客户端上下文 Proxy 会对未在 inject 中声明的服务属性直接抛错，导致整个副作用 fiber 回滚。', '必需服务写入顶层 export const inject，按需服务放进 ctx.inject([...], scope => ...) 并在回调内读取，可选服务改用 ctx.get(...)。'],
  E_MANIFEST: ['BE-01', backend + ' §1', '离线包可能缺少入口或文案，市场和宿主也可能拒绝加载。', '修正报错字段并核对包内文件，补齐中英文对应的键。'],
  E_CONFIG_IO: ['BE-02', backend + ' §3.1', '直接访问用户配置会绕过宿主，可能破坏其他插件和注释。', '使用 configEditor.edit(ctx.fiber.entry, ...) 更新当前插件。'],
  E_SESSION_POLL: ['BE-03', backend + ' §2.2', '轮询会增加会话开销并遗漏生命周期变化。', '订阅生命周期事件，通过 ctx.sessionProjections 派生状态。'],
  E_SILENT_CATCH: ['BE-04', backend + ' §6.2', '静默吞错会隐藏 I/O 和外部调用故障。', '处理或上报异常。可预期的降级须在 catch 同行或块内首行写 // allow-silent-catch: 具体原因。'],
  E_TYPE_ESCAPE: ['BE-05', backend + ' §6.2', '绕过类型检查会把输入或接口不匹配留到运行时。', '收窄输入、修正接口类型，必要的例外用 // allow-type-escape: 说明理由。'],
  E_ALLOWANCE_GROWTH: ['BE-06', backend + ' §6.2', '新增豁免注释会放宽架构门禁。', '请先修复根因，不要用注释逃逸；必要例外须经 GOV-01 跨模型只读复核后用 --write-allowances 更新基线。'],
  E_NFS_WATCH: ['ENV-01', server + ' §4.3', '公司 NFS v3 上的文件事件可能丢失。', '启用 usePolling，或用 // allow-nfs-watch: 说明轮询兜底或本地目录。'],
  E_LD_ISOLATION: ['ENV-02', server + ' §4.6', 'Cadence 的动态库可能导致网络、Node 或 Python 工具加载错误版本。', '在入口顶部执行 unset LD_LIBRARY_PATH，或通过 env -u LD_LIBRARY_PATH 运行命令。'],
}
const issues = []
const scanned = new Set()
function report(code, file, line, message, [ruleId, doc, reason, fix] = rules[code]) {
  issues.push({ code, ruleId, file, line, message, reason, fix, doc })
}
const allowanceLines = new Map()
function recordAllowance(file, line) {
  if (!allowanceLines.has(file)) allowanceLines.set(file, [])
  allowanceLines.get(file).push(line)
}
function checkAllowances() {
  const file = 'scripts/tests/allowances-baseline.json'
  const target = path.join(root, file)
  const byFile = {}
  let total = 0
  for (const name of [...allowanceLines.keys()].sort()) {
    byFile[name] = allowanceLines.get(name).length
    total += byFile[name]
  }
  const current = { total, byFile }
  if (values['write-allowances']) {
    if (!issues.length) {
      mkdirSync(path.dirname(target), { recursive: true })
      const temp = target + '.tmp.' + process.pid
      writeFileSync(temp, JSON.stringify(current, null, 2) + '\n', { flag: 'wx' })
      renameSync(temp, target)
    }
  } else if (existsSync(target)) {
    try {
      const baseline = JSON.parse(readFileSync(target, 'utf8')).byFile
      if (!isRecord(baseline) || Object.values(baseline).some(count => !Number.isSafeInteger(count) || count < 0)) {
        throw new Error('byFile 须为每个文件记录非负整数')
      }
      for (const [name, count] of Object.entries(byFile)) {
        const limit = baseline[name] ?? 0
        if (count > limit) report('E_ALLOWANCE_GROWTH', name, allowanceLines.get(name)[limit], `行内豁免数超过基线：${limit} → ${count}`)
      }
    } catch (error) {
      report('E_ALLOWANCE_GROWTH', file, 1, '无法核对豁免基线：' + error.message)
    }
  }
  return current
}
function read(file) {
  scanned.add(file)
  return readFileSync(path.join(root, file), 'utf8')
}
function* walk(dir) {
  for (const entry of entries(path.join(root, dir))) {
    const file = path.posix.join(dir, entry.name)
    if (entry.isDirectory() && !['node_modules', '.git'].includes(entry.name)) yield* walk(file)
    if (entry.isFile()) yield file
  }
}
const isUiLib = name => /^(?:tailwindcss|antd|element-plus|@(?:mui|chakra-ui|arco-design|tailwindcss)\/[^/]+)(?:\/|$)/.test(name)
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function jsonDocument(file) {
  if (!existsSync(path.join(root, file))) {
    report('E_MANIFEST', file, 1, '缺少 ' + file)
    return
  }
  const source = read(file)
  const tree = ts.parseJsonText(file, source)
  const lines = new Map()
  function locate(node, prefix) {
    if (!node || !ts.isObjectLiteralExpression(node)) return
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) continue
      const key = [...prefix, prop.name.text]
      lines.set(JSON.stringify(key), 1 + tree.getLineAndCharacterOfPosition(prop.name.getStart(tree)).line)
      locate(prop.initializer, key)
    }
  }
  try {
    const data = JSON.parse(source)
    if (!isRecord(data)) throw new Error('顶层必须为 JSON 对象')
    locate(tree.statements[0]?.expression, [])
    return { data, line: (...keys) => lines.get(JSON.stringify(keys)) ?? 1 }
  } catch (error) {
    const pos = tree.parseDiagnostics[0]?.start ?? 0
    report('E_MANIFEST', file, 1 + tree.getLineAndCharacterOfPosition(pos).line, error.message)
  }
}
function localeKeys(value, prefix = [], keys = new Set()) {
  for (const [key, child] of Object.entries(value)) {
    const parts = [...prefix, key]
    if (isRecord(child) && Object.keys(child).length) localeKeys(child, parts, keys)
    else keys.add(parts.join('.'))
  }
  return keys
}
function checkLocales(dir) {
  const en = jsonDocument(dir + '/locale/en.json')
  const zh = jsonDocument(dir + '/locale/zh.json')
  if (!en || !zh) return
  const english = localeKeys(en.data)
  const chinese = localeKeys(zh.data)
  for (const [lang, keys, other] of [['zh', chinese, english], ['en', english, chinese]]) {
    const missing = [...other].filter(key => !keys.has(key)).sort()
    if (missing.length) report('E_MANIFEST', dir + '/locale/' + lang + '.json', 1, '缺少翻译键：' + missing.join(', '))
  }
}
function checkManifest(dir, bundle) {
  const file = dir + '/package.json'
  if (!bundle && !existsSync(path.join(root, file))) return
  const doc = jsonDocument(file)
  if (!doc) return
  const { data, line } = doc
  for (const group of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(data[group] ?? {})) {
      if (group !== 'optionalDependencies' && isUiLib(name)) report('E_UI_LIB', file, line(group, name), group + ' 引入了 ' + name)
      if (bundle && group !== 'devDependencies' && ['cordis', '@deepseek-ai/cordis'].includes(name)) {
        report('E_MANIFEST', file, line(group, name), group + ' 禁止声明 ' + name)
      }
    }
  }
  if (!bundle) return
  const bad = (msg, ...key) => report('E_MANIFEST', file, line(...key), msg)
  if (data.type !== 'module') bad('type 必须为 module', 'type')
  const patch = data.dsh?.bundle?.patch
  const base = path.join(root, dir)
  if (typeof patch !== 'string' || !patch || path.isAbsolute(patch) ||
      !path.resolve(base, patch).startsWith(base + path.sep) || !statSync(path.resolve(base, patch), { throwIfNoEntry: false })?.isFile()) {
    bad('dsh.bundle.patch 必须指向包内实际存在的文件', 'dsh', 'bundle', 'patch')
  }
  if (!Array.isArray(data.files) || !data.files.length || data.files.some(f => typeof f !== 'string' || !f.trim())) {
    bad('files 必须是非空文件白名单', 'files')
  }
  const version = data.engines?.dsh
  if (typeof version !== 'string' || /workspace:/i.test(version) || !/\d+\.\d+\.\d+-[0-9a-z][0-9a-z.-]*/i.test(version)) {
    bad('engines.dsh 需要预发布版本，例如 ^0.2.3-alpha.3，并且不能使用 workspace:', 'engines', 'dsh')
  }
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
    if (Object.hasOwn(data.scripts ?? {}, hook)) bad('禁止安装期脚本 ' + hook, 'scripts', hook)
  }
}

const namedColors = new Set(('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood ' +
  'cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki ' +
  'darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet ' +
  'deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow ' +
  'grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow ' +
  'lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen ' +
  'linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise ' +
  'mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen ' +
  'paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown ' +
  'seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white ' +
  'whitesmoke yellow yellowgreen accentcolor accentcolortext activetext buttonborder buttonface buttontext canvas canvastext field fieldtext graytext ' +
  'highlight highlighttext linktext mark marktext selecteditem selecteditemtext visitedtext').split(/\s+/))

function checkFocusOutlines(file, outlines) {
  const rings = []
  const resets = []
  for (const { selector, line, value, important } of outlines) {
    const excluded = []
    const plain = selector.replace(/:not\(([^()]*)\)/gi, (_, list) => {
      excluded.push(...list.split(',').map(item => item.trim()))
      return ''
    })
    const match = plain.match(/(?:^|[\s>+~])(input|\*|\.[\w-]+)?:focus-visible$/i)
    if (!match) continue
    const target = match[1] ?? '*'
    const weighted = selector.replace(/:where\([^()]*\)/gi, '').replace(/:not\(([^()]*)\)/gi, '$1')
    const weight = [Number(important), (weighted.match(/#[\w-]+/g) ?? []).length,
      (weighted.match(/[.:][\w-]+|\[[^\]]*\]/g) ?? []).length, (weighted.match(/(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length]
    if (target.startsWith('.') && /^none$/i.test(value)) resets.push({ selector, target, weight })
    if (!target.startsWith('.') && !/^(?:none|0(?:px)?|unset|initial)$/i.test(value)) rings.push({ selector, line, excluded, weight })
  }
  for (const reset of resets) {
    const conflict = rings.find(ring => {
      const diff = ring.weight.findIndex((value, index) => value !== reset.weight[index])
      return diff >= 0 && ring.weight[diff] > reset.weight[diff] && !ring.excluded.includes(reset.target)
    })
    if (conflict) report('E_UI_CSS', file, conflict.line,
      `高权重通用 ${conflict.selector} 的 outline 压住了子输入框 ${reset.selector} 的 outline: none。`,
      ['FE-04', frontend + ' §3.2', '圆角复合输入框内会冒出直角蓝框。', '降低通用 :focus-visible 选择器权重或用 :not(...) 排除复合输入框，保留外层键盘焦点提示。'])
  }
}

// Mask CSS trivia, strings and image URLs without changing source offsets.
function checkCss(file) {
  const source = read(file)
  const masked = source.replace(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\burl\(\s*(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:\\[\s\S]|[^()\\])*)\s*\)/gi,
    token => token.replace(/[^\n]/g, ' '))
  const line = index => source.slice(0, index).split('\n').length
  const stack = []
  const outlines = []
  let start = 0
  function declaration(end) {
    const part = masked.slice(start, end)
    if (/^\s*@import\b/i.test(part)) {
      const spec = source.slice(start + part.search(/@import/i), end).match(/^@import\s+(?:url\(\s*)?["']?([^'"\s);]+)/i)?.[1]
      if (spec && isUiLib(spec)) report('E_UI_LIB', file, line(start + part.search(/@import/i)), '@import 引入了 ' + spec)
      return
    }
    const prop = part.match(/^\s*([-\w]+)\s*:/)
    if (!prop) return
    const name = prop[1].toLowerCase()
    if (file.startsWith('plugins/novosense-brand/src/') && name.startsWith('--dsw-alias-')) return
    const colorProperty = /^(?:--|background|border|outline|text-|box-shadow|fill$|stroke|color|accent-|caret-|column-rule|scrollbar-color|flood-color|stop-color|lighting-color|filter|backdrop-filter)/.test(name)
    const value = part.slice(prop[0].length)
    const rule = stack.at(-1)
    if (name === 'outline' && rule && /:focus-visible\b/i.test(rule.prelude)) {
      const important = /!\s*important\s*$/i.test(value)
      if (important || !rule.outline?.important) rule.outline = { value: value.replace(/!\s*important\s*$/i, '').trim(), important }
    }
    let exemptDepth = 0
    const tokens = /#[\w-]+|[-\w]+(?:\()?|[()]/g
    for (const match of value.matchAll(tokens)) {
      const token = match[0].toLowerCase()
      if (exemptDepth) {
        if (token.endsWith('(')) exemptDepth++
        if (token === ')') exemptDepth--
        continue
      }
      if (token === 'var(' && /^\s*--dsw-alias-[\w-]+\s*[,)]/.test(value.slice(match.index + 4))) {
        exemptDepth = 1
        continue
      }
      if (/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$|^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\($/i.test(token) ||
          (colorProperty && namedColors.has(token))) {
        report('E_UI_CSS', file, line(start + prop[0].length + match.index), '功能样式直接使用色值 ' + match[0])
        break
      }
    }
  }
  for (const match of masked.matchAll(/[{};]/g)) {
    const end = match.index
    const prelude = masked.slice(start, end)
    if (match[0] === '{') {
      const media = /^\s*@media\b/i.test(prelude) && prelude.split(',').every(query =>
        /\(\s*hover\s*:\s*hover\s*\)/i.test(query) && !/\b(?:not|or)\b/i.test(query))
      const guard = media || stack.at(-1)?.guard
      if (!guard && !/^\s*@/.test(prelude)) {
        const hover = /(?<!\\):hover\b/i.exec(prelude)
        if (hover) report('E_UI_CSS', file, line(start + hover.index), ':hover 缺少 @media (hover: hover) 保护')
      }
      stack.push({ guard, prelude, start })
    } else {
      declaration(end)
      if (match[0] === '}') {
        const rule = stack.pop()
        if (rule?.outline) for (const item of rule.prelude.matchAll(/(?:[^,()]|\([^()]*\))+/g)) {
          const selector = item[0].trim()
          if (selector) outlines.push({ selector, line: line(rule.start + item.index + item[0].search(/\S/)), ...rule.outline })
        }
      }
    }
    start = end + 1
  }
  checkFocusOutlines(file, outlines)
}

// Use a local-only compiler host for lexical bindings. No lib files, imported
// packages or fixture code need to be loaded or executed.
function makeProgram(sources) {
  const options = { noLib: true, noResolve: true, allowJs: true, target: ts.ScriptTarget.Latest,
    moduleDetection: ts.ModuleDetectionKind.Force, jsx: ts.JsxEmit.Preserve }
  const host = ts.createCompilerHost(options)
  host.getSourceFile = filename => {
    const file = path.relative(root, filename)
    const source = sources.get(file)
    if (source === undefined) return
    const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
    return ts.createSourceFile(filename, source, options.target, true, kind)
  }
  options.allowNonTsExtensions = true // Includes the extensionless Node entry point.
  return ts.createProgram([...sources.keys()].map(f => path.join(root, f)), options, host)
}
function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node))) node = node.expression
  return node
}
function property(node) {
  if (!node) return
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text
}
function walkNodes(node, visit) {
  visit(node)
  ts.forEachChild(node, child => walkNodes(child, visit))
}
function declarationOf(node, checker) {
  const symbol = checker.getSymbolAtLocation(node)
  return symbol?.valueDeclaration ?? symbol?.declarations?.[0]
}
function initializer(node, checker) {
  const decl = declarationOf(node, checker)
  if (decl && ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const)) return decl.initializer
}
function constant(node, checker, depth = 0) {
  if (!node || depth > 12) return
  node = unwrap(node)
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isIdentifier(node)) return constant(initializer(node, checker), checker, depth + 1)
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = constant(node.left, checker, depth + 1)
    const right = constant(node.right, checker, depth + 1)
    if (left !== undefined && right !== undefined) return left + right
  }
}
function moduleMember(node, checker, depth = 0) {
  if (!node || depth > 12) return ''
  node = unwrap(node)
  const next = expr => moduleMember(expr, checker, depth + 1)
  if (property(node)) return next(node.expression) + '.' + property(node)
  if (ts.isAwaitExpression(node)) return next(node.expression)
  if (ts.isCallExpression(node) && (node.expression.text === 'require' || node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
    return constant(node.arguments[0], checker) ?? ''
  }
  if (!ts.isIdentifier(node)) return ''
  const decl = declarationOf(node, checker)
  if (!decl) return ['fs', 'chokidar', 'path'].includes(node.text) ? node.text : ''
  if (ts.isNamespaceImport(decl) || ts.isImportClause(decl) || ts.isImportSpecifier(decl)) {
    let imp = decl
    while (imp && !ts.isImportDeclaration(imp)) imp = imp.parent
    const base = imp?.moduleSpecifier.text ?? ''
    return ts.isImportSpecifier(decl) ? base + '.' + (decl.propertyName ?? decl.name).text : base
  }
  if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
    return next(decl.parent.parent.initializer) + '.' + (decl.propertyName ?? decl.name).text
  }
  return next(initializer(node, checker))
}
function literalModule(node, checker) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return constant(node.moduleSpecifier, checker)
  if (ts.isExternalModuleReference(node)) return constant(node.expression, checker)
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return constant(node.argument.literal, checker)
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) return constant(node.arguments[0], checker)
}

function commentsOf(tree) {
  // Token boundaries come from the parser (including JSX, regex and template
  // literals). Looking for comment delimiters in raw source would misread all three.
  const comments = new Map()
  function save(pos, end, kind) {
    if (!comments.has(pos)) comments.set(pos, { pos, end, kind, text: tree.text.slice(pos, end) })
  }
  function visit(node) {
    if (node.kind <= ts.SyntaxKind.LastToken) {
      const start = node.getStart(tree)
      // JSX text is itself a token and may contain literal "//" or "/*".
      if (start <= node.pos || node.kind === ts.SyntaxKind.JsxText) return
      const takeTrivia = (pos, end, kind) => { if (end <= start) save(pos, end, kind) }
      ts.forEachLeadingCommentRange(tree.text, node.pos, takeTrivia)
      ts.forEachTrailingCommentRange(tree.text, node.pos, takeTrivia)
    } else {
      for (const child of node.getChildren(tree)) visit(child)
    }
  }
  visit(tree)
  return [...comments.values()]
}
function pathMentions(node, checker, pattern, depth = 0) {
  if (!node || depth > 12) return false
  node = unwrap(node)
  const literal = constant(node, checker)
  if (literal !== undefined) return pattern.test(literal)
  const next = child => pathMentions(child, checker, pattern, depth + 1)
  if (ts.isIdentifier(node)) return next(initializer(node, checker))
  if (ts.isTemplateExpression(node)) return pattern.test(node.head.text) || node.templateSpans.some(s => pattern.test(s.literal.text) || next(s.expression))
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return next(node.left) || next(node.right)
  if (ts.isConditionalExpression(node)) return next(node.whenTrue) || next(node.whenFalse)
  if (ts.isNewExpression(node) && node.expression.text === 'URL') return next(node.arguments?.[0])
  if (ts.isCallExpression(node) && /^(?:node:)?path(?:\.posix|\.win32)?\.(?:join|resolve)$/.test(moduleMember(node.expression, checker))) {
    return node.arguments.some(next)
  }
  return false
}

const clipboardPaths = new Set([
  'plugins/novosense-design-library/src/client/clipboard.ts',
  'plugins/novosense-sim/src/client.ts',
])
function enclosingFunction(node) {
  while (node && !ts.isFunctionLike(node)) node = node.parent
  return node
}
function temporaryClipboard(call, file, checker) {
  if (!clipboardPaths.has(file) || property(call.expression) !== 'appendChild' || call.arguments.length !== 1) return false
  const area = call.arguments[0]
  if (!ts.isIdentifier(area)) return false
  const creation = initializer(area, checker)
  if (!creation || !ts.isCallExpression(creation) || creation.expression.getText() !== 'document.createElement' ||
      constant(creation.arguments[0], checker) !== 'textarea') return false
  const owner = enclosingFunction(call)
  if (!owner?.body) return false
  // Both audited helpers append their own textarea and release it in finally.
  let cleaned = false
  walkNodes(owner.body, node => {
    if (!ts.isTryStatement(node) || !node.finallyBlock) return
    for (const stmt of node.finallyBlock.statements) {
      if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) continue
      const fn = stmt.expression.expression
      if (property(fn) === 'remove' && checker.getSymbolAtLocation(fn.expression) === checker.getSymbolAtLocation(area)) cleaned = true
    }
  })
  return cleaned
}
function documentBody(node, checker, depth = 0) {
  if (!node || depth > 8) return false
  node = unwrap(node)
  if (ts.isIdentifier(node)) return documentBody(initializer(node, checker), checker, depth + 1)
  return property(node) === 'body' && (node.expression.text === 'document' ||
    (property(node.expression) === 'document' && ['window', 'globalThis'].includes(node.expression.expression.text)))
}
const fsMethod = /^(?:node:)?fs(?:(?:\/|\.)promises)?\.(\w+)$/
function watchPolling(node, checker, depth = 0) {
  if (!node || depth > 8) return
  node = unwrap(node)
  if (ts.isIdentifier(node)) return watchPolling(initializer(node, checker), checker, depth + 1)
  if (!ts.isObjectLiteralExpression(node)) return
  // Later properties override earlier options, including spread objects.
  for (const prop of [...node.properties].reverse()) {
    if (ts.isSpreadAssignment(prop)) {
      const setting = watchPolling(prop.expression, checker, depth + 1)
      if (setting !== undefined) return setting
    }
    if (prop.name?.text !== 'usePolling') continue
    let value = prop.initializer
    if (ts.isShorthandPropertyAssignment(prop)) value = checker.getShorthandAssignmentValueSymbol(prop)?.valueDeclaration?.initializer
    if (value && ts.isIdentifier(value)) value = initializer(value, checker) ?? value
    return value?.kind !== ts.SyntaxKind.FalseKeyword && value?.kind !== ts.SyntaxKind.NullKeyword &&
      value?.text !== 'undefined' && value?.text !== '0'
  }
}
function pollingEnvironment(call) {
  // A setting in another branch/function does not configure this watcher.
  for (let current = call; current.parent; current = current.parent) {
    const parent = current.parent
    if (!ts.isBlock(parent) && !ts.isSourceFile(parent)) continue
    const index = parent.statements.indexOf(current)
    for (let i = index - 1; i >= 0; i--) {
      const stmt = parent.statements[i]
      if (!ts.isExpressionStatement(stmt) || !ts.isBinaryExpression(stmt.expression)) continue
      const { left, right, operatorToken } = stmt.expression
      if (operatorToken.kind !== ts.SyntaxKind.EqualsToken || property(left) !== 'CHOKIDAR_USEPOLLING' ||
          property(left.expression) !== 'env' || left.expression.expression.text !== 'process') continue
      if (ts.isStringLiteralLike(right)) return !['', '0', 'false'].includes(right.text.toLowerCase())
      return ![ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(right.kind) && right.text !== 'undefined' && right.text !== '0'
    }
    if (ts.isFunctionLike(parent.parent)) break
  }
  return false
}
function statusCalls(start, checker, bad) {
  const visited = new Set()
  function follow(name) {
    if (!name || !ts.isIdentifier(name)) return
    const decl = declarationOf(name, checker)
    const fn = decl && ts.isFunctionDeclaration(decl) ? decl : initializer(name, checker)
    if (fn && ts.isFunctionLike(fn) && fn.body) visit(fn.body)
  }
  function visit(node) {
    if (!node || visited.has(node)) return
    visited.add(node)
    if (ts.isFunctionLike(node)) return
    if (ts.isCallExpression(node)) {
      const name = node.expression
      if (name.expression?.text !== 'console' && node.arguments.some(arg => pathMentions(arg, checker, /(?:^|\/)agent\/status(?:$|[/?#])/))) bad(node)
      follow(name)
    }
    ts.forEachChild(node, visit)
  }
  if (!start) return
  if (ts.isIdentifier(start)) follow(start)
  else visit(ts.isFunctionLike(start) ? start.body : start)
}
function checkSource(tree, checker, file) {
  const plugin = file.startsWith('plugins/')
  const testFile = /(?:^|\/)(?:tests?|__tests__|fixtures)(?:\/|$)|(?:^|\/)test-[^/]+$|\.(?:spec|test)\.[^/]+$/.test(file)
  const checkTypes = plugin && /\.tsx?$/.test(file) && !testFile
  const checkWatch = plugin || /^scripts\/.*\.m?js$/.test(file)
  const mayPoll = plugin && tree.text.includes('agent/status')
  const line = pos => 1 + tree.getLineAndCharacterOfPosition(pos).line
  const at = node => line(node.getStart(tree))
  const bad = (code, node, msg) => report(code, file, at(node), msg)
  const allow = new Map()
  const directives = []
  for (const comment of commentsOf(tree)) {
    const loc = line(comment.pos)
    if (comment.kind === ts.SyntaxKind.SingleLineCommentTrivia) {
      const match = comment.text.match(/\/\/\s*allow-(dom-mount|silent-catch|type-escape|nfs-watch):[ \t]*(\S.*)$/)
      if (match) {
        recordAllowance(file, loc)
        if (!allow.has(match[1])) allow.set(match[1], new Set())
        allow.get(match[1]).add(loc)
      }
    }
    if (checkTypes) {
      const body = comment.text.slice(2).replace(/\*\/$/, '')
      body.split(/\r?\n/).forEach((part, i) => {
        const directive = part.match(/^\s*(?:\*\s*)?(@ts-(?:ignore|expect-error|nocheck)|eslint-disable(?:-next-line|-line)?)\b/)
        if (directive) directives.push([loc + i, directive[1]])
      })
    }
  }
  const allowed = (tag, ...lines) => lines.some(n => allow.get(tag)?.has(n))
  for (const [loc, directive] of directives) {
    if (!allowed('type-escape', loc - 1, loc)) report('E_TYPE_ESCAPE', file, loc, '类型或 lint 压制注释 ' + directive)
  }
  function silent(node, body) {
    const first = at(body)
    if (!allowed('silent-catch', at(node), first, ...(ts.isBlock(body) && first < line(body.end - 1) ? [first + 1] : []))) {
      bad('E_SILENT_CATCH', node, '异常处理为空，且没有写明降级原因')
    }
  }
  const checkedStatus = new Set()
  function checkPoll(node) {
    if (!mayPoll) return
    statusCalls(node, checker, call => {
      if (checkedStatus.has(call)) return
      checkedStatus.add(call)
      bad('E_SESSION_POLL', call, '定时器或循环中请求 agent/status')
    })
  }
  function checkCall(node) {
    const fn = node.expression
    const name = property(fn) ?? fn.text
    if (!testFile && property(fn) === 'catch') {
      const cb = node.arguments[0]
      if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
        const body = unwrap(cb.body)
        if ((ts.isBlock(body) && !body.statements.length) || (ts.isIdentifier(body) && body.text === 'undefined')) silent(fn.name ?? fn.argumentExpression, body)
      }
    }
    const origin = moduleMember(fn, checker)
    if (plugin) {
      if (name === 'setInterval' || /^(?:node:)?timers\.setInterval$/.test(origin)) checkPoll(node.arguments[0])
      if (name === 'createElement' && fn.expression?.text === 'document' && constant(node.arguments[0], checker)?.toLowerCase() === 'iframe') {
        bad('E_DOM_MOUNT', node, "禁止 document.createElement('iframe')")
      }
      const createRoot = origin === 'react-dom/client.createRoot' ||
        (name === 'createRoot' && (ts.isIdentifier(fn) || fn.expression?.text === 'ReactDOM'))
      const render = origin === 'react-dom.render' || (name === 'render' && fn.expression?.text === 'ReactDOM')
      const mounts = (createRoot && documentBody(node.arguments[0], checker)) ||
        (render && documentBody(node.arguments[1], checker)) ||
        (['appendChild', 'append', 'insertAdjacentHTML', 'prepend', 'replaceChildren', 'insertBefore'].includes(name) && documentBody(fn.expression, checker))
      if (mounts && !allowed('dom-mount', at(node), at(node) - 1) && !temporaryClipboard(node, file, checker)) {
        bad('E_DOM_MOUNT', node, '直接向 document.body 挂载内容')
      }
    }
    if (!checkWatch && !plugin) return
    const method = origin.match(fsMethod)?.[1]
    if (checkWatch && method === 'watch' && !allowed('nfs-watch', at(node), at(node) - 1)) {
      bad('E_NFS_WATCH', node, origin + ' 缺少轮询兜底')
    }
    if (checkWatch && origin === 'chokidar.watch' && !watchPolling(node.arguments[1], checker) && !pollingEnvironment(node)) {
      bad('E_NFS_WATCH', node, origin + ' 缺少 usePolling 配置')
    }
    if (plugin && method && /^(?:readFile|writeFile|appendFile|createReadStream|createWriteStream|open|unlink|rm|truncate|rename|copyFile|cp|link|symlink)(?:Sync)?$/.test(method)) {
      const count = /^(?:rename|copyFile|cp|link|symlink)/.test(method) ? 2 : 1
      if (node.arguments.slice(0, count).some(arg => pathMentions(arg, checker, /(?:^|[\\/])cordis\.patch\.yml$/))) {
        bad('E_CONFIG_IO', node, origin + ' 直接访问 cordis.patch.yml')
      }
    }
  }
  walkNodes(tree, node => {
    if (plugin) {
      const spec = literalModule(node, checker)
      if (spec && /^@deepseek-ai\/dsh-client-/.test(spec)) bad('E_CLIENT_IMPORT', node, '源码引用内部包 ' + spec)
      if (spec && isUiLib(spec)) bad('E_UI_LIB', node, '源码引入 UI 库 ' + spec)
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(tree) === 'iframe' &&
          file !== 'plugins/novosense-analog-canvas/src/client/CanvasPanel.tsx') {
        bad('E_DOM_MOUNT', node, 'JSX 渲染了 iframe')
      }
      if (ts.isIterationStatement(node, false)) checkPoll(node)
    }
    if (!testFile && ts.isCatchClause(node) && !node.block.statements.length) silent(node, node.block)
    if (ts.isCallExpression(node)) checkCall(node)
    if (checkTypes && (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node))) {
      const inner = unwrap(node.expression)
      const double = (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) && inner.type.kind === ts.SyntaxKind.UnknownKeyword
      // The type may be on a different line from the start of the expression.
      const loc = at(node.type)
      if ((node.type.kind === ts.SyntaxKind.AnyKeyword || double) && !allowed('type-escape', loc, loc - 1, at(node), at(node) - 1)) {
        report('E_TYPE_ESCAPE', file, loc, double ? '使用了经过 unknown 的双重断言' : '将值断言为 any')
      }
    }
  })
}

// Shell entry points are never executed. Read command words (including command
// substitutions), discard quoted arguments/comments and skip here-document bodies.
function shellCommands(source) {
  const commands = []
  const annotations = []
  let i = 0
  let line = 1
  const take = () => {
    const c = source[i++]
    if (c === '\n') line++
    return c
  }
  function scan(terminator = '') {
    const subshell = Boolean(terminator)
    let words = [], word = '', active = false, first = line, quote = '', heredocs = []
    function flushWord() {
      if (active) words.push(word)
      word = ''
      active = false
    }
    function flush() {
      flushWord()
      if (words.length) commands.push({ words, line: first, subshell })
      words = []
    }
    while (i < source.length) {
      const c = take()
      if (c === '\\' && quote !== "'" && i < source.length) {
        const next = take()
        if (next !== '\n') { active = true; word += next }
        continue
      }
      if (c === terminator && !quote) {
        flush()
        return
      }
      if (c === '`' && quote !== "'") {
        scan('`')
        word += '$()'
        active = true
        continue
      }
      if (c === '$' && source[i] === '(' && quote !== "'") {
        i++
        scan(')')
        word += '$()'
        active = true
        continue
      }
      if (quote) {
        if (c === quote) quote = ''
        else word += c
      } else if (c === '"' || c === "'") {
        if (!active && !words.length) first = line
        active = true
        quote = c
      } else if (c === '#' && !active) {
        const end = source.indexOf('\n', i)
        const comment = source.slice(i, end < 0 ? source.length : end)
        if (/^\s*allow-eda-ld-path:\s*\S/.test(comment)) annotations.push(line)
        i = end < 0 ? source.length : end
      } else if (c === '<' && source[i] === '<' && source[i + 1] !== '<') {
        const marker = source.slice(i + 1).match(/^(-?)\s*(['"]?)([\w.-]+)\2/)
        if (marker) {
          heredocs.push(marker[3])
          i += 1 + marker[0].length
        }
      } else if (c === '\n' || ';&|()'.includes(c)) {
        flush()
        if (c === '\n') {
          for (const delimiter of heredocs) {
            while (i < source.length) {
              const end = source.indexOf('\n', i)
              const row = source.slice(i, end < 0 ? source.length : end).replace(/^\t+/, '')
              i = end < 0 ? source.length : end + 1
              line++
              if (row === delimiter) break
            }
          }
          heredocs = []
        }
      } else if (/\s/.test(c)) flushWord()
      else {
        if (!active && !words.length) first = line
        active = true
        word += c
      }
    }
    flush()
  }
  scan()
  return { commands, annotations }
}
const unsetLine = /^\s*unset\s+(?:-v\s+)?(?:[A-Za-z_]\w*\s+)*LD_LIBRARY_PATH(?:\s+[A-Za-z_]\w*)*\s*(?:$|#|;|&&)/
const blockStart = /^\s*(?:\w+\s*\(\)|function\b|if\b|while\b|until\b|for\b|case\b|\{|\()/
function shellPrologue(source) {
  // A cleanup in a function, conditional or heredoc cannot clean the caller.
  for (const row of source.split(/\r?\n/)) {
    if (unsetLine.test(row) || /^\s*(?:export\s+)?LD_LIBRARY_PATH=(?:''|"")?\s*(?:#.*)?$/.test(row)) return true
    if (!/^\s*(?:#.*|set\s+[-\w ]+|umask\s+\d+)?$/.test(row)) break
  }
  return false
}
function checkShell(file) {
  const source = read(file)
  const { commands, annotations } = shellCommands(source)
  for (const line of annotations) recordAllowance(file, line)
  if (annotations.length || shellPrologue(source)) return
  const rows = source.split(/\r?\n/)
  for (const { words, line, subshell } of commands) {
    // Also accept an unconditional cleanup after path/argument setup, or a
    // sourced sibling with a verified cleanup prologue.
    const header = !subshell && !rows.slice(0, line - 1).some(row => blockStart.test(row) || /(?:&&|\|\||\\)\s*$/.test(row))
    if (header && words[0] === 'unset' && unsetLine.test(rows[line - 1])) return
    if (header && ['.', 'source'].includes(words[0]) && rows[line - 1].trimStart().startsWith(words[0] + ' ')) {
      const sibling = words[1]?.match(/^(?:(?:\.\/)?scripts\/|\.\/|\$(?:\{?(?:SELF_DIR|script_dir)\}?)\/)([\w.-]+\.sh)$/)
      if (sibling) {
        const lib = path.join(root, 'scripts', sibling[1])
        if (existsSync(lib) && shellPrologue(readFileSync(lib, 'utf8'))) return
      }
    }
    let clean = false
    for (let j = 0; j < words.length; j++) {
      const arg = words[j]
      if (/^(?:if|then|elif|else|do|while|until|!|exec|command|time|\{)$/.test(arg)) continue
      if (/^[a-z_]\w*=/i.test(arg)) {
        if (arg === 'LD_LIBRARY_PATH=') clean = true
        continue
      }
      if (path.basename(arg) === 'timeout') {
        while (words[j + 1]?.startsWith('-')) {
          if (['-s', '--signal', '-k', '--kill-after'].includes(words[++j])) j++
        }
        j++ // duration
        continue
      }
      if (path.basename(arg) === 'env') {
        while (words[j + 1]?.startsWith('-')) {
          const flag = words[++j]
          if (flag === '-u' || flag === '--unset') {
            if (words[++j] === 'LD_LIBRARY_PATH') clean = true
          } else if (flag === '-i' || flag === '--ignore-environment' || flag === '--unset=LD_LIBRARY_PATH') clean = true
        }
        continue
      }
      if (!clean && /^(?:node|pnpm|npm|curl|firefox(?:-esr)?|python(?:\d+(?:\.\d+)?)?|\$\{?(?:NODE|PNPM|NPM|CURL|FIREFOX|PYTHON)(?:_BIN)?\}?)$/i.test(path.basename(arg))) {
        report('E_LD_ISOLATION', file, line, arg + ' 执行前未清除 LD_LIBRARY_PATH')
        return
      }
      break
    }
  }
}

const sources = new Map()
for (const dir of entries(path.join(root, 'plugins'))) {
  if (!dir.isDirectory() || dir.name === 'node_modules') continue
  const plugin = 'plugins/' + dir.name
  const bundle = dir.name.startsWith('novosense-')
  checkManifest(plugin, bundle)
  if (bundle) checkLocales(plugin)
  for (const file of walk(plugin + '/src')) {
    if (/\.(?:tsx?|m?js)$/.test(file)) sources.set(file, read(file))
    if (file.endsWith('.css')) checkCss(file)
  }
}
for (const file of walk('scripts')) {
  if (/\.(?:[cm]?js)$/.test(file) || (file === 'scripts/novosense-mock-fasthub' || file === 'scripts/novosense-eval-web')) sources.set(file, read(file))
  if (/^scripts\/(?:[^/]+\.sh|novosense-(?:dsh|firefox))$/.test(file) && file !== 'scripts/version-lock.sh') checkShell(file)
}
for (const file of walk('patches')) if (file.endsWith('.mjs')) sources.set(file, read(file))

const clientFilePattern = /^plugins\/(novosense-[^/]+)\/src\/(?:client\.tsx?|client\/.+\.tsx?)$/
const clientEntryPattern = /^plugins\/(novosense-[^/]+)\/src\/(?:client\.tsx?|client\/index\.tsx?)$/
const cordisContextTypePattern = /(?:ClientContext|ContextLike|^Context$)/
const cordisBuiltins = new Set([
  'effect', 'inject', 'get', 'set', 'provide', 'accessor', 'mixin',
  'on', 'once', 'off', 'emit', 'parallel', 'serial', 'bail', 'waterfall',
  'logger', 'reflect', 'fiber', 'registry', 'events', 'extend', 'isolate',
  'plugin', 'dispose', 'runtime',
])

function unwrapExpr(node) {
  while (node && (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node)
  )) node = node.expression
  return node
}

function extractInjectNames(node, checker, depth = 0) {
  if (!node || depth > 6) return []
  node = unwrapExpr(node)
  if (ts.isIdentifier(node)) return extractInjectNames(initializer(node, checker), checker, depth + 1)
  if (ts.isStringLiteralLike(node)) return [node.text]
  if (ts.isArrayLiteralExpression(node)) {
    const names = []
    for (const el of node.elements) {
      const item = unwrapExpr(el)
      const value = constant(item, checker)
      if (typeof value === 'string') names.push(value)
    }
    return names
  }
  if (ts.isObjectLiteralExpression(node)) {
    const names = []
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) continue
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : undefined
      if (!key) continue
      const val = unwrapExpr(prop.initializer)
      if ((key === 'required' || key === 'optional') && ts.isArrayLiteralExpression(val)) {
        names.push(...extractInjectNames(val, checker, depth + 1))
      } else {
        names.push(key)
      }
    }
    return names
  }
  return []
}

function isCordisContextType(typeNode) {
  if (!typeNode) return false
  if (ts.isParenthesizedTypeNode(typeNode)) return isCordisContextType(typeNode.type)
  if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
    return typeNode.types.some(isCordisContextType)
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const name = ts.isIdentifier(typeNode.typeName)
      ? typeNode.typeName.text
      : ts.isQualifiedName(typeNode.typeName) ? typeNode.typeName.right.text : ''
    if (cordisContextTypePattern.test(name)) return true
    if (['Pick', 'Omit', 'Partial', 'Required', 'Readonly'].includes(name) && typeNode.typeArguments?.length) {
      return isCordisContextType(typeNode.typeArguments[0])
    }
  }
  return false
}

function collectPluginClientInjects(program, checker) {
  const injects = new Map()
  for (const file of sources.keys()) {
    const match = file.match(clientEntryPattern)
    if (!match || file.endsWith('.d.ts')) continue
    const tree = program.getSourceFile(path.join(root, file))
    if (!tree) continue
    const set = injects.get(match[1]) ?? new Set()
    for (const stmt of tree.statements) {
      if (!ts.isVariableStatement(stmt)) continue
      if (!stmt.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === 'inject' && decl.initializer) {
          for (const name of extractInjectNames(decl.initializer, checker)) set.add(name)
        }
      }
    }
    injects.set(match[1], set)
  }
  return injects
}

function checkClientInject(tree, checker, file, baseInjects) {
  const line = pos => 1 + tree.getLineAndCharacterOfPosition(pos).line
  const at = node => line(node.getStart(tree))
  const localTypeProps = new Map()
  const localTypeAliases = new Map()
  const importedCordisAliases = new Set()
  for (const stmt of tree.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      const props = new Map()
      for (const member of stmt.members) {
        if (ts.isPropertySignature(member) && (ts.isIdentifier(member.name) || ts.isStringLiteralLike(member.name)) && member.type) {
          props.set(member.name.text, member.type)
        }
      }
      localTypeProps.set(stmt.name.text, props)
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      localTypeAliases.set(stmt.name.text, stmt.type)
      if (ts.isTypeLiteralNode(stmt.type)) {
        const props = new Map()
        for (const member of stmt.type.members) {
          if (ts.isPropertySignature(member) && (ts.isIdentifier(member.name) || ts.isStringLiteralLike(member.name)) && member.type) {
            props.set(member.name.text, member.type)
          }
        }
        localTypeProps.set(stmt.name.text, props)
      }
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)) {
      for (const spec of stmt.importClause.namedBindings.elements) {
        const importedName = spec.propertyName ? spec.propertyName.text : spec.name.text
        if (cordisContextTypePattern.test(importedName)) importedCordisAliases.add(spec.name.text)
      }
    }
  }
  function isContextType(typeNode, depth = 0) {
    if (!typeNode || depth > 6) return false
    if (isCordisContextType(typeNode)) return true
    if (ts.isParenthesizedTypeNode(typeNode)) return isContextType(typeNode.type, depth + 1)
    if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
      return typeNode.types.some(t => isContextType(t, depth + 1))
    }
    if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
      const name = typeNode.typeName.text
      if (importedCordisAliases.has(name)) return true
      if (['Pick', 'Omit', 'Partial', 'Required', 'Readonly'].includes(name) && typeNode.typeArguments?.length) {
        return isContextType(typeNode.typeArguments[0], depth + 1)
      }
      const alias = localTypeAliases.get(name)
      if (alias) return isContextType(alias, depth + 1)
    }
    return false
  }
  function objectPropType(typeNode, propName) {
    if (!typeNode) return undefined
    if (ts.isParenthesizedTypeNode(typeNode)) return objectPropType(typeNode.type, propName)
    if (ts.isTypeLiteralNode(typeNode)) {
      for (const member of typeNode.members) {
        if (ts.isPropertySignature(member) && (ts.isIdentifier(member.name) || ts.isStringLiteralLike(member.name)) && member.name.text === propName) {
          return member.type
        }
      }
    }
    if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
      return localTypeProps.get(typeNode.typeName.text)?.get(propName)
    }
    return undefined
  }
  function propNameOf(nameNode) {
    if (!nameNode) return undefined
    if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode)) return nameNode.text
    if (ts.isComputedPropertyName(nameNode)) {
      const val = constant(unwrapExpr(nameNode.expression), checker)
      return typeof val === 'string' ? val : undefined
    }
    return undefined
  }
  function intersectSets(a, b) {
    return new Set([...a].filter(item => b.has(item)))
  }

  const bindings = new Map()
  const namedCallbackInjects = new Map()
  const classThisStack = []
  function bindSymbol(ident, injectSet, isReassign = false) {
    const sym = checker.getSymbolAtLocation(ident)
    if (!sym) return
    if (isReassign && bindings.has(sym)) {
      bindings.set(sym, intersectSets(bindings.get(sym), injectSet))
    } else {
      bindings.set(sym, injectSet)
    }
  }
  function resolveLocalCallbackFn(expr) {
    const unwrapped = unwrapExpr(expr)
    if (!unwrapped) return undefined
    if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) return unwrapped
    if (ts.isIdentifier(unwrapped)) {
      const sym = checker.getSymbolAtLocation(unwrapped)
      const decl = sym?.valueDeclaration ?? sym?.declarations?.[0]
      if (!decl) return undefined
      if (ts.isFunctionDeclaration(decl)) return decl
      if (ts.isVariableDeclaration(decl) && decl.initializer) {
        const init = unwrapExpr(decl.initializer)
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return init
      }
    }
    return undefined
  }
  function registerNamedCallback(fnNode, injectSet) {
    const prev = namedCallbackInjects.get(fnNode)
    namedCallbackInjects.set(fnNode, prev ? intersectSets(prev, injectSet) : injectSet)
  }
  function resolveContext(expr) {
    const node = unwrapExpr(expr)
    if (!node) return undefined
    if (ts.isIdentifier(node)) {
      const sym = checker.getSymbolAtLocation(node)
      return sym ? bindings.get(sym) : undefined
    }
    if (ts.isPropertyAccessExpression(node) && unwrapExpr(node.expression)?.kind === ts.SyntaxKind.ThisKeyword) {
      return classThisStack.at(-1)?.get(node.name.text)
    }
    if (ts.isElementAccessExpression(node) && unwrapExpr(node.expression)?.kind === ts.SyntaxKind.ThisKeyword &&
        ts.isStringLiteralLike(node.argumentExpression)) {
      return classThisStack.at(-1)?.get(node.argumentExpression.text)
    }
    return undefined
  }
  function checkAccess(activeSet, propName, errorNode) {
    if (!propName || activeSet.has(propName) || cordisBuiltins.has(propName)) return
    report('E_CLIENT_INJECT', file, at(errorNode), `未声明 inject 却直接读取客户端服务 ${propName}`)
  }
  function checkDestructuring(pattern, activeSet) {
    for (const el of pattern.elements) {
      if (el.dotDotDotToken) continue
      const propName = el.propertyName
        ? propNameOf(el.propertyName)
        : (ts.isIdentifier(el.name) ? el.name.text : undefined)
      checkAccess(activeSet, propName, el.propertyName ?? el.name)
    }
  }
  function isExportedApply(fn) {
    if (ts.isFunctionDeclaration(fn) && fn.name?.text === 'apply' &&
        fn.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return true
    const parent = fn.parent
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && parent.name.text === 'apply') {
      const stmt = parent.parent?.parent
      if (stmt && ts.isVariableStatement(stmt) && stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return true
    }
    return false
  }
  function bindFunctionParams(fn, skipFirst = false) {
    const exportedApply = !skipFirst && isExportedApply(fn)
    const callbackSet = !skipFirst ? namedCallbackInjects.get(fn) : undefined
    fn.parameters.forEach((param, index) => {
      if (skipFirst && index === 0) return
      if (callbackSet && index === 0) {
        if (ts.isIdentifier(param.name)) bindSymbol(param.name, callbackSet)
        else if (ts.isObjectBindingPattern(param.name)) checkDestructuring(param.name, callbackSet)
        return
      }
      if ((exportedApply && index === 0) || isContextType(param.type)) {
        if (ts.isIdentifier(param.name)) bindSymbol(param.name, baseInjects)
        else if (ts.isObjectBindingPattern(param.name)) checkDestructuring(param.name, baseInjects)
      } else if (ts.isObjectBindingPattern(param.name) && param.type) {
        for (const el of param.name.elements) {
          if (el.dotDotDotToken || !ts.isIdentifier(el.name)) continue
          const propName = el.propertyName ? propNameOf(el.propertyName) : el.name.text
          if (propName && isContextType(objectPropType(param.type, propName))) {
            bindSymbol(el.name, baseInjects)
          }
        }
      }
    })
  }
  function visit(node) {
    if (!node) return
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isTypeNode(node) || ts.isImportDeclaration(node)) return

    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const thisProps = new Map()
      for (const member of node.members) {
        if (ts.isPropertyDeclaration(member) && isContextType(member.type)) {
          const propName = propNameOf(member.name)
          if (propName) thisProps.set(propName, baseInjects)
        }
        if (ts.isConstructorDeclaration(member)) {
          for (const param of member.parameters) {
            if (ts.isParameterPropertyDeclaration(param, member) && ts.isIdentifier(param.name) && isContextType(param.type)) {
              thisProps.set(param.name.text, baseInjects)
            }
          }
        }
      }
      classThisStack.push(thisProps)
      ts.forEachChild(node, visit)
      classThisStack.pop()
      return
    }

    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)) {
      bindFunctionParams(node)
      ts.forEachChild(node, visit)
      return
    }

    if (ts.isVariableDeclaration(node)) {
      if (node.initializer) {
        visit(node.initializer)
        const ctxSet = resolveContext(node.initializer)
        if (ctxSet) {
          if (ts.isIdentifier(node.name)) bindSymbol(node.name, ctxSet)
          else if (ts.isObjectBindingPattern(node.name)) checkDestructuring(node.name, ctxSet)
        } else if (ts.isIdentifier(node.name) && isContextType(node.type)) {
          bindSymbol(node.name, baseInjects)
        }
      } else if (ts.isIdentifier(node.name) && isContextType(node.type)) {
        bindSymbol(node.name, baseInjects)
      }
      if (ts.isObjectBindingPattern(node.name) || ts.isArrayBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (ts.isBindingElement(el) && el.initializer) visit(el.initializer)
        }
      }
      return
    }

    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      visit(node.right)
      const rhsSet = resolveContext(node.right)
      if (rhsSet) {
        if (ts.isObjectLiteralExpression(node.left)) {
          for (const prop of node.left.properties) {
            if (ts.isShorthandPropertyAssignment(prop)) checkAccess(rhsSet, prop.name.text, prop.name)
            else if (ts.isPropertyAssignment(prop)) {
              checkAccess(rhsSet, propNameOf(prop.name), prop.name)
            }
          }
        } else if (ts.isPropertyAccessExpression(node.left) && unwrapExpr(node.left.expression)?.kind === ts.SyntaxKind.ThisKeyword && classThisStack.length) {
          const map = classThisStack.at(-1)
          const key = node.left.name.text
          map.set(key, map.has(key) ? intersectSets(map.get(key), rhsSet) : rhsSet)
        } else if (ts.isIdentifier(node.left)) {
          bindSymbol(node.left, rhsSet, true)
        }
      }
      visit(node.left)
      return
    }

    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression)
      const isInjectMethod = (ts.isPropertyAccessExpression(callee) && callee.name.text === 'inject') ||
        (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) && callee.argumentExpression.text === 'inject')
      const parentSet = isInjectMethod ? resolveContext(callee.expression) : undefined
      if (parentSet) {
        visit(node.expression)
        if (node.arguments[0]) visit(node.arguments[0])
        const added = node.arguments[0] ? extractInjectNames(node.arguments[0], checker) : []
        const childSet = new Set([...parentSet, ...added])
        const cb = node.arguments[1] ? unwrapExpr(node.arguments[1]) : undefined
        if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
          const first = cb.parameters[0]
          if (first) {
            if (ts.isIdentifier(first.name)) bindSymbol(first.name, childSet)
            else if (ts.isObjectBindingPattern(first.name)) checkDestructuring(first.name, childSet)
          }
          bindFunctionParams(cb, true)
          for (const p of cb.parameters.slice(1)) visit(p)
          visit(cb.body)
          for (const extra of node.arguments.slice(2)) visit(extra)
          return
        }
        for (const extra of node.arguments.slice(1)) visit(extra)
        return
      }
    }

    if (ts.isPropertyAccessExpression(node)) {
      const activeSet = resolveContext(node.expression)
      if (activeSet) checkAccess(activeSet, node.name.text, node.name)
    } else if (ts.isElementAccessExpression(node)) {
      const activeSet = resolveContext(node.expression)
      if (activeSet) {
        const key = constant(unwrapExpr(node.argumentExpression), checker)
        if (typeof key === 'string') checkAccess(activeSet, key, node.argumentExpression)
      }
    }

    ts.forEachChild(node, visit)
  }

  function precollectNamedCallbacks(node) {
    if (!node) return
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression)
      const isInjectMethod = (ts.isPropertyAccessExpression(callee) && callee.name.text === 'inject') ||
        (ts.isElementAccessExpression(callee) && constant(unwrapExpr(callee.argumentExpression), checker) === 'inject')
      if (isInjectMethod && node.arguments.length >= 2) {
        const arg1 = unwrapExpr(node.arguments[1])
        if (arg1 && ts.isIdentifier(arg1)) {
          const fnNode = resolveLocalCallbackFn(arg1)
          if (fnNode) {
            const added = extractInjectNames(node.arguments[0], checker)
            registerNamedCallback(fnNode, new Set([...baseInjects, ...added]))
          }
        }
      }
    }
    ts.forEachChild(node, precollectNamedCallbacks)
  }
  precollectNamedCallbacks(tree)
  visit(tree)
}

const program = makeProgram(sources)
const checker = program.getTypeChecker()
const pluginClientInjects = collectPluginClientInjects(program, checker)
for (const file of sources.keys()) {
  const tree = program.getSourceFile(path.join(root, file))
  if (!tree) throw new Error('无法解析受控源码：' + file)
  checkSource(tree, checker, file)
  const clientMatch = file.match(clientFilePattern)
  if (clientMatch && !file.endsWith('.d.ts')) {
    checkClientInject(tree, checker, file, pluginClientInjects.get(clientMatch[1]) ?? new Set())
  }
}
const allowances = checkAllowances()
issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code))
const byCode = {}
for (const { code } of issues) byCode[code] = (byCode[code] ?? 0) + 1
const summary = { filesScanned: scanned.size, errors: issues.length, byCode, allowances }
const durationMs = Math.round(performance.now() - started)
if (values.json) {
  console.log(JSON.stringify({ ok: !issues.length, tool: 'check-architecture', durationMs, summary, issues }, null, 2))
} else {
  for (const issue of issues) {
    console.log(`[${issue.code}] ${issue.file}:${issue.line}\n  违规：${issue.message}\n  原因：${issue.reason}\n  怎么修：${issue.fix}\n  规范：${issue.doc}（规则 ID: ${issue.ruleId}）`)
  }
  console.log(`已扫描 ${summary.filesScanned} 个文件，登记 ${allowances.total} 处行内豁免，发现 ${summary.errors} 处违规，耗时 ${durationMs} ms。`)
}
process.exitCode = issues.length ? 1 : 0
