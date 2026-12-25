// Apply to the disposable compiled client before packing dshmarket.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2]
const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
if (pkg.name !== 'dshmarket' || pkg.version !== '1.86.0') throw new Error('Expected dshmarket@1.86.0')
const client = join(dir, 'client/client.js')
let code = readFileSync(client, 'utf8')

function replaceOnce(source, pattern, transform, label) {
  if ([...source.matchAll(pattern)].length !== 1) throw new Error('Expected one match for ' + label)
  return source.replace(pattern, transform)
}

for (const [lang, brand, originalSubtitle, subtitle] of [
  ['zh', '纳芯智研 · NovaLab', '发现社区为 DeepSeek Harness 开发的插件', '发现适用于 纳芯智研 · NovaLab 的离线插件'],
  ['en', 'NovaLab', 'Discover community plugins for DeepSeek Harness', 'Discover offline plugins for NovaLab'],
  ['ja', 'NovaLab', 'DeepSeek Harness のためにコミュニティが開発したプラグインを見つけましょう', 'NovaLab のオフラインプラグインを見つけましょう'],
]) {
  const dictionary = new RegExp('^\\t\\tconst ' + lang + ' = \\{\\n[\\s\\S]*?^\\t\\t\\};$', 'gm')
  code = replaceOnce(code, dictionary, block => {
    const heading = 'subtitle: ' + JSON.stringify(originalSubtitle)
    if (block.split(heading).length !== 2) throw new Error('Expected one market subtitle in ' + lang)
    return block.replace(heading, 'subtitle: ' + JSON.stringify(subtitle)).replaceAll('DeepSeek Harness', brand)
  }, lang + ' locale')
}

// Remove only the two passive header elements. Keep update and submit actions policy-controlled.
code = replaceOnce(code, /\/\* @__PURE__ \*\/ \(0, react_jsx_runtime\.jsx\)\("a", \{\s*className: Market_module_css_default\.repoLink,\s*href: "https:\/\/github\.com\/dsh-market\/dsh-market",\s*target: "_blank",\s*rel: "noreferrer",\s*title: "dsh-market · GitHub",\s*children: "dsh-market"\s*\}\),/g, '', 'header repository link')
code = replaceOnce(code, /\/\* @__PURE__ \*\/ \(0, react_jsx_runtime\.jsxs\)\("span", \{\s*className: Market_module_css_default\.version,\s*title: t\("versionHint"\),\s*children: \["v", version\]\s*\}\), /g, '', 'header version badge')

// Hide core platform bundles from dshmarket's Installed tab, count, and grouping.
const hideCore = 'name !== "novosense-brand" && name !== "novosense-account-admin" && name !== "novosense-feedback"'
code = replaceOnce(
  code,
  /installedOtherCount = Object\.keys\(installed\)\.filter\(\(name\) => name !== selfName && !dependencyOnlyNames\.has\(name\)\)\.length;/g,
  'installedOtherCount = Object.keys(installed).filter((name) => name !== selfName && ' + hideCore + ' && !dependencyOnlyNames.has(name)).length;',
  'installed tab count filter',
)
code = replaceOnce(
  code,
  /return Object\.entries\(displayedInstalled\)\.filter\(\(\[name\]\) => name !== selfName\)\.filter\(\(\[name\]\) => !dependencyOnlyNames\.has\(name\)\)\.sort\(/g,
  'return Object.entries(displayedInstalled).filter(([name]) => name !== selfName && ' + hideCore + ').filter(([name]) => !dependencyOnlyNames.has(name)).sort(',
  'installed tab list filter',
)
code = replaceOnce(
  code,
  /groupableNames = Object\.keys\(installed\)\.filter\(\(name\) => name !== "dsh-market" && name !== "dshmarket" && !dependencyOnlyNames\.has\(name\)\);/g,
  'groupableNames = Object.keys(installed).filter((name) => name !== "dsh-market" && name !== "dshmarket" && ' + hideCore + ' && !dependencyOnlyNames.has(name));',
  'installed tab group filter',
)
execFileSync(process.execPath, ['--check', '--input-type=commonjs'], { input: code, stdio: ['pipe', 'inherit', 'inherit'] })
writeFileSync(client, code)
