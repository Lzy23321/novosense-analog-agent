import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'

const checker = resolve(import.meta.dirname, '../verify-docs.mjs')
const server = 'docs/engineering/server-baseline.md'
const backend = 'docs/engineering/backend-and-plugins.md'
const firefox = 'docs/engineering/firefox-ime.md'
const ledger = 'docs/engineering/rules-ledger.md'
const featureMap = 'docs/feature-map.yaml'
const skill = '.agents/skills/example/SKILL.md'
const architecture = 'scripts/check-architecture.mjs'
const integrity = 'scripts/check-test-integrity.mjs'
const contractTest = 'scripts/tests/contract.test.mjs'
const feature = [
  '  - id: contracts',
  '    name: "端口 #1: 共享契约"',
  '    status: active',
  '    sources:',
  '      - ' + architecture,
  '    tests:',
  '      - ' + contractTest,
  '    docs:',
  "      - '" + server + "' # 服务器基线",
  '    verify:',
  '      - ./scripts/verify quick',
  '',
].join('\n')

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'verify-docs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  const read = file => readFileSync(join(root, file), 'utf8')
  const indexes = [server, backend, firefox, ledger]
  write('AGENTS.md', indexes.map(path => '`' + path + '`').join('\n') + '\n')
  write('README.md', indexes.map(path => '[规范](' + path + ')').join('\n') + '\n')
  write('config/versions.lock.yaml', [
    'dsh: "0.2.3-alpha.3"', 'firefox: "153.8.0esr"', 'python: "3.11.18"', 'pnpm: "11.16.0"', 'node: "26.13.1"',
    'plugins:', '  dshmarket: "1.86.0"', '',
  ].join('\n'))
  write('docs/ROADMAP.md', '')
  write(backend, '示例 `"engines": { "dsh": "^0.2.3-alpha.3" }`（`^0.2.3` 会被拒绝）。\n')
  write(firefox, '底座内置绿色版 **Firefox 153.8.0esr**。最低兼容 Firefox ESR 140。\n')
  write(server, [
    '[路线图](../ROADMAP.md) [浏览器](firefox-ime.md#环境) [根路径](docs/engineering/)',
    'DSH 0.2.3-alpha.3。开发机 Node 24，系统 Python 3.6.8。',
    '生产实测 `dshmarket 1.85.2`，历史基准表 v0/v1。历史底座曾使用 DSH 0.2.1-alpha.1 和 Firefox 139.0.0esr。',
    '底座自带 Node 26.13.1、pnpm 11.16.0、Python 3.11.18。',
    '个人 `user.env`、底座 `config/site.env`。',
    '> 来源：官方文档（`docs/core-guidelines/backend.zh.md`）。',
    '插件包内可选的 `meta.detail`，例如 `docs/DETAIL.md`。',
    '',
  ].join('\n'))
  write(ledger, [
    '`E_SILENT_CATCH` `E_NEW_RULE` `E_TEST_SKIP` `E_PORT_CONTRACT` `E_VERSION_LOCK` `E_STALE_BASE`',
    architecture + ' E_DOC_UNREGISTERED E_DOC_DEAD_PATH E_DOC_VERSION_DRIFT',
    '`' + integrity + '` E_LEDGER_DRIFT E_AGENTS_BLOAT E_FEATURE_MAP E_TOOL_SKILL_SYNC', '',
  ].join('\n'))
  write(architecture, '// report("E_RETIRED_RULE")\nconst rules = { E_SILENT_CATCH: [], E_NEW_RULE: [] }\n')
  write(integrity, 'report("E_TEST_SKIP")\n')
  write('scripts/verify-docs.mjs', readFileSync(checker, 'utf8'))
  write('scripts/version-lock.sh', 'echo "E_VERSION_LOCK: missing"\n')
  write(contractTest, "test('E_PORT_CONTRACT: precedence', () => assert.equal(actual, expected, `E_STALE_BASE: different`))\n")
  write(featureMap, 'schemaVersion: 1\nfeatures:\n' + feature)
  write(skill, '[规则账本](../../../docs/engineering/rules-ledger.md) `scripts/`\n')
  const run = (...args) => {
    const result = spawnSync(process.execPath, [checker, '--root', root, ...args], { cwd: tmpdir(), encoding: 'utf8', timeout: 10000 })
    assert.ifError(result.error)
    assert.equal(result.stderr, '')
    return result
  }
  function check(status) {
    const result = run('--json')
    assert.equal(result.status, status, result.stdout)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, status === 0)
    assert.equal(report.summary.errors, report.issues.length)
    for (const issue of report.issues) {
      for (const key of ['code', 'file', 'message', 'reason', 'fix']) assert.ok(issue[key]?.length > 0, key)
      assert.ok(Number.isInteger(issue.line) && issue.line > 0)
    }
    return report
  }
  return { root, write, read, run, check }
}

test('合法仓库通过，JSON 回执包含扫描计数和耗时', t => {
  const report = fixture(t).check(0)
  assert.equal(report.tool, 'verify-docs')
  assert.ok(Number.isFinite(report.durationMs) && report.durationMs >= 0)
  assert.deepEqual(report.summary, { docsChecked: 8, rulesChecked: 7, errors: 0, byCode: {} })
  assert.deepEqual(report.issues, [])
})

test('两个目录表各自登记工程文档，近似路径和外部链接均不算登记', t => {
  const { write, read, check } = fixture(t)
  const extra = 'docs/engineering/extra.md'
  write(extra, '# New\n')
  write('README.md', read('README.md') + '[`' + extra + '`](https://example.org/' + extra + ')\n' + extra + '.bak\n')
  const missing = check(1)
  assert.deepEqual(missing.summary.byCode, { E_DOC_UNREGISTERED: 2 })
  assert.deepEqual(missing.issues.map(issue => issue.file), ['AGENTS.md', 'README.md'])
  write('README.md', read('README.md') + extra + '\n')
  assert.deepEqual(check(1).issues.map(issue => issue.file), ['AGENTS.md'])
})

test('精确报告失效的仓库路径，同时跳过外部、运行态与模板示例', t => {
  const { write, run, check } = fixture(t)
  write(skill, [
    '`.runtime/scripts/skip.sh` `upstream/docs/skip.md` [/home](/home/x/scripts/x) `/var/tmp/scripts/skip`',
    '[外部](https://example.org/docs/x) `scripts/<placeholder>/run` `scripts/*.mjs` [例](plugins/{name}/src)',
    '`scripts/.../skip` [临时](../../../.runtime/scripts/skip) [锚点](#sample)',
    '`scripts/not-exist.sh`',
    '[失效](../../../docs/engineering/missing.md#code)',
    '```markdown', '[文档示例](scripts/example-only)', '```',
    '',
  ].join('\n'))
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_DOC_DEAD_PATH: 2 })
  assert.deepEqual(report.issues.map(({ file, line }) => [file, line]), [[skill, 4], [skill, 5]])
  const human = run()
  assert.equal(human.status, 1)
  assert.match(human.stdout, /\[E_DOC_DEAD_PATH\] \.agents\/skills\/example\/SKILL\.md:4\n  违规：.*scripts\/not-exist\.sh.*\n  原因：.+\n  怎么修：.+/)
})

test('部署目录和插件包内示例的同名路径作为普通仓库引用时仍会报错', t => {
  const { write, check } = fixture(t)
  write(backend, '请编辑 `config/site.env` 和 `docs/DETAIL.md`。\n同目录 [规范](misspelled.md)。\n')
  assert.deepEqual(check(1).summary.byCode, { E_DOC_DEAD_PATH: 3 })
})

test('按锁值检查插件引擎、DSH 和内置 Firefox，保留兼容版本与历史记录', t => {
  const { write, read, check } = fixture(t)
  write(backend, read(backend).replace('^0.2.3-alpha.3', '^0.2.2-alpha.1') + '`engines.dsh` 写 `^0.2.2-alpha.1`。\n')
  write(firefox, read(firefox).replace('153.8.0esr', '152.0.0esr'))
  write(server, read(server).replace('DSH 0.2.3-alpha.3', 'DSH 0.2.2-alpha.1'))
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_DOC_VERSION_DRIFT: 4 })
  assert.deepEqual(report.issues.map(({ file, line }) => [file, line]), [[backend, 1], [backend, 2], [firefox, 1], [server, 2]])
  assert.match(report.issues[0].fix, /0\.2\.3-alpha\.3/)
  assert.match(report.issues[2].fix, /153\.8\.0esr/)
})

test('底座声明从临时仓库的锁文件取值，开发机与系统版本独立', t => {
  const { write, read, check } = fixture(t)
  write('config/versions.lock.yaml', read('config/versions.lock.yaml')
    .replace('26.13.1', '26.14.0').replace('11.16.0', '11.17.0').replace('3.11.18', '3.11.19'))
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_DOC_VERSION_DRIFT: 3 })
  assert.ok(report.issues.every(issue => issue.file === server && issue.line === 4))
})

test('规则账本须登记检查器实际实现的每个完整错误码', t => {
  const { write, read, check } = fixture(t)
  write(ledger, read(ledger).replace('E_SILENT_CATCH', 'E_SILENT_CATCH_OTHER'))
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_LEDGER_DRIFT: 2 })
  assert.equal(report.issues[0].file, ledger)
  assert.match(report.issues[0].message, /\bE_SILENT_CATCH\b/)
  assert.match(report.issues[1].message, /\bE_SILENT_CATCH_OTHER\b/)
})

test('台账反查脚本和测试中的契约码，注释、数据和近似名称不能给幽灵码背书', context => {
  const { write, read, check } = fixture(context)
  const ghost = 'E_' + 'GHOST_RULE'
  write(ledger, read(ledger) + '`' + ghost + '`\n')
  write('scripts/tests/data.json', JSON.stringify([ghost]))
  write(contractTest, read(contractTest) + `// ${ghost}\nconst other = '${ghost}_OTHER' /* ${ghost} */\n`)
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_LEDGER_DRIFT: 1 })
  assert.equal(report.issues[0].line, 4)
  assert.ok(report.issues[0].message.includes(ghost))
  write('scripts/verify', `print("${ghost}: diagnostic")\n`)
  check(0)
})

test('文档检查器自身的文档码和地图码也须登记', context => {
  const { write, read, check } = fixture(context)
  write(ledger, read(ledger).replace('E_DOC_DEAD_PATH', '').replace('E_FEATURE_MAP', ''))
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_LEDGER_DRIFT: 2 })
  assert.ok(report.issues.every(issue => issue.file === ledger && issue.reason.includes('scripts/verify-docs.mjs')))
  assert.match(report.issues.map(issue => issue.message).join(' '), /E_DOC_DEAD_PATH/)
  assert.match(report.issues.map(issue => issue.message).join(' '), /E_FEATURE_MAP/)
})

test('功能地图支持多项、引号、注释及 CRLF，verify 只登记不执行', context => {
  const { write, read, check } = fixture(context)
  const second = feature.replace('contracts', 'other').replace('./scripts/verify quick', 'not-a-command')
  write(featureMap, (read(featureMap) + '# 第二项\n' + second).replaceAll('\n', '\r\n'))
  check(0)
})

test('功能地图逐行报告源码、测试和文档中的失效路径', context => {
  const { write, read, check, run } = fixture(context)
  write(featureMap, read(featureMap).replace(architecture, 'scripts/missing.mjs')
    .replace(contractTest, 'scripts/missing.test.mjs').replace(server, 'docs/missing.md'))
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_FEATURE_MAP: 3 })
  assert.deepEqual(report.issues.map(issue => [issue.file, issue.line]), [[featureMap, 7], [featureMap, 9], [featureMap, 11]])
  assert.match(run().stdout, /\[E_FEATURE_MAP\] docs\/feature-map.yaml:7\n  违规：.*missing\.mjs.*\n  原因：.+\n  怎么修：.+/)
})

test('功能地图拒绝绝对路径、上级跳转、指向仓库外的软链接和目录', context => {
  const { root, write, read, check } = fixture(context)
  symlinkSync(checker, join(root, 'outside.mjs'))
  write(featureMap, read(featureMap).replace(architecture, [
    join(root, architecture), '../' + basename(root) + '/' + architecture, 'outside.mjs', 'scripts/tests',
  ].join('\n      - ')))
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_FEATURE_MAP: 4 })
  assert.deepEqual(report.issues.map(issue => issue.line), [7, 8, 9, 10])
})

test('功能地图重复 id 定位到后一条记录', context => {
  const { write, read, check } = fixture(context)
  write(featureMap, read(featureMap) + feature)
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_FEATURE_MAP: 1 })
  assert.equal(report.issues[0].line, 14)
  assert.match(report.issues[0].message, /contracts/)
})

test('active 功能不能省略 tests、留空或用普通文件冒充测试', context => {
  const { root, write, read, check } = fixture(context)
  const original = read(featureMap)
  symlinkSync('README.md', join(root, 'fake.test.mjs'))
  for (const replacement of ['', '    tests:\n', '    tests: []\n', '    tests:\n      - README.md\n', '    tests:\n      - fake.test.mjs\n']) {
    write(featureMap, original.replace('    tests:\n      - ' + contractTest + '\n', replacement))
    assert.deepEqual(check(1).summary.byCode, { E_FEATURE_MAP: 1 })
  }
})

test('功能地图拒绝未知版本、错误缩进、重复字段、损坏的引号和缺失的必填项', context => {
  const { write, read, check } = fixture(context)
  const original = read(featureMap)
  for (const [from, to, line] of [
    ['schemaVersion: 1', 'schemaVersion: 2', 1], ['features:', 'features', 2],
    ['    sources:', '   sources:', 6], ['    docs:', '    sources:', 10],
    ['"端口 #1: 共享契约"', '"未闭合', 4], ['status: active', 'status: null', 5],
    ['id: contracts', 'id: " "', 3], ['    status: active\n', '', 3],
  ]) {
    write(featureMap, original.replace(from, to))
    const report = check(1)
    assert.deepEqual(report.summary.byCode, { E_FEATURE_MAP: 1 })
    assert.equal(report.issues[0].line, line)
  }
})

test('规则账本中纯文本、行内代码和链接里的失效入口均可定位', t => {
  const { write, read, check } = fixture(t)
  write(ledger, read(ledger) + 'scripts/removed.mjs\n`scripts/tests/removed.test.mjs`\n[依据](missing-rule.md)\n`node scripts/renamed.mjs --json`\n')
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_LEDGER_DRIFT: 4 })
  assert.deepEqual(report.issues.map(issue => issue.line), [4, 5, 6, 7])
})

test('入口文件恰好 80 行通过，85 行时定位到首次超限的行', t => {
  const { write, read, check } = fixture(t)
  const eighty = read('AGENTS.md') + '说明\r\n'.repeat(76)
  write('AGENTS.md', eighty)
  check(0)
  write('AGENTS.md', eighty + '说明\n'.repeat(4) + '末行不带换行')
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_AGENTS_BLOAT: 1 })
  assert.equal(report.issues[0].file, 'AGENTS.md')
  assert.equal(report.issues[0].line, 81)
  assert.match(report.issues[0].message, /85 行/)
})

test('DOCS-03：新增未登记自研工具、新增未同步参数与残留旧口径均报 E_TOOL_SKILL_SYNC', t => {
  const { write, check } = fixture(t)
  write('plugins/novosense-demo/src/tools.ts', [
    'const shared = { instance_id: { type: "string" } } as const',
    'export function register(defineTool: any) {',
    '  return defineTool({',
    '    name: "demo_capture",',
    '    description: "demo",',
    '    parameters: { ...shared, region: { type: "string" }, attach_image: { type: "boolean" } },',
    '  })',
    '}',
    '',
  ].join('\n'))
  write('skills/corporate/ns-demo/SKILL.md', [
    '# Demo Skill',
    '调用 `demo_capture`，复用 `instance_id`。',
    '旧口径：目标 GUI 未打开或状态未知时调用一次 `virtuoso_ensure_session`。',
    '',
  ].join('\n'))
  write('config/tool-doc-contract.json', JSON.stringify({
    schemaVersion: 1,
    tools: {
      demo_capture: {
        docs: ['skills/corporate/ns-demo/SKILL.md'],
        internalParams: ['attach_image'],
      },
    },
    retiredPhrases: [
      {
        phrase: '目标 GUI 未打开或状态未知时调用一次 `virtuoso_ensure_session`',
        scope: ['skills/corporate/**/*.md'],
        reason: 'v0.3.2 起改为后台静默托管 Xvfb。',
        fix: '改写为默认后台托管 Xvfb 口径。',
      },
    ],
  }, null, 2) + '\n')

  // 1. Missing parameter `region` in docs + retired phrase -> 2 E_TOOL_SKILL_SYNC
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_TOOL_SKILL_SYNC: 2 })
  assert.ok(report.issues.some(i => i.message.includes('region')))
  assert.ok(report.issues.some(i => i.file === 'skills/corporate/ns-demo/SKILL.md' && i.line === 3))

  // 2. Fix doc: document `region` and remove retired phrase -> PASS
  write('skills/corporate/ns-demo/SKILL.md', '# Demo Skill\n调用 `demo_capture`，支持 `instance_id` 和 `region`。\n')
  check(0)

  // 3. Add a brand new unregistered tool via array declarations -> E_TOOL_SKILL_SYNC
  write('plugins/novosense-demo/src/extra.ts', [
    'const declarations = [{ name: "demo_unregistered", description: "x", parameters: { foo: { type: "string" } } }] as const',
    'export function reg(defineTool: any) { return declarations.map(d => defineTool({ ...d })) }',
    '',
  ].join('\n'))
  const unregistered = check(1)
  assert.deepEqual(unregistered.summary.byCode, { E_TOOL_SKILL_SYNC: 1 })
  assert.equal(unregistered.issues[0].file, 'plugins/novosense-demo/src/extra.ts')
  assert.match(unregistered.issues[0].message, /demo_unregistered/)
})

test('DOCS-03：契约中失效工具、失效 internalParams、失效文档路径或未提及工具名均报 E_TOOL_SKILL_SYNC', t => {
  const { write, check } = fixture(t)
  write('plugins/novosense-demo/src/tools.ts', [
    'export function register(defineTool: any) {',
    '  return defineTool({ name: "demo_only", description: "demo", parameters: { mode: { type: "string" } } })',
    '}',
    '',
  ].join('\n'))
  write('skills/corporate/ns-demo/SKILL.md', '# Demo\n只提到了 mode，漏写了工具名。\n')
  write('config/tool-doc-contract.json', JSON.stringify({
    schemaVersion: 1,
    tools: {
      demo_only: {
        docs: ['skills/corporate/ns-demo/SKILL.md', 'skills/corporate/ns-demo/missing.md'],
        internalParams: ['stale_param'],
      },
      ghost_tool: {
        docs: ['skills/corporate/ns-demo/SKILL.md'],
        internalParams: [],
      },
    },
    retiredPhrases: [],
  }, null, 2) + '\n')

  const report = check(1)
  assert.equal(report.summary.byCode.E_TOOL_SKILL_SYNC, 5)
  assert.ok(report.issues.some(i => i.message.includes('ghost_tool')))
  assert.ok(report.issues.some(i => i.message.includes('stale_param')))
  assert.ok(report.issues.some(i => i.message.includes('missing.md')))
  assert.ok(report.issues.some(i => i.message.includes('demo_only')))
  assert.ok(report.issues.some(i => i.message.includes('mode')))
})

test('DOCS-03：skills/corporate 下的失效相对链接也会触发 E_DOC_DEAD_PATH', t => {
  const { write, check } = fixture(t)
  write('skills/corporate/ns-demo/SKILL.md', '# Demo\n详见 [缺失分册](references/not-found.md)。\n')
  const report = check(1)
  assert.deepEqual(report.summary.byCode, { E_DOC_DEAD_PATH: 1 })
  assert.equal(report.issues[0].file, 'skills/corporate/ns-demo/SKILL.md')
  assert.equal(report.issues[0].line, 2)
})

test('DOCS-03：存在自研工具却缺少契约，或动态写法无法静态解析时 fail-closed 报错', t => {
  const { write, check } = fixture(t)
  write('plugins/novosense-demo/src/tools.ts', [
    'export function reg(defineTool: any, spec: any) {',
    '  return [defineTool(spec), defineTool({ name: "demo_ok", parameters: {} })]',
    '}',
    '',
  ].join('\n'))
  const report = check(1)
  assert.equal(report.summary.byCode.E_TOOL_SKILL_SYNC, 2)
  assert.ok(report.issues.some(i => i.file === 'plugins/novosense-demo/src/tools.ts' && i.line === 2))
  assert.ok(report.issues.some(i => i.file === 'config/tool-doc-contract.json'))
})

test('DOCS-03 P1-1：按作用域解析 const、按展开顺序覆盖 parameters，并拒绝同名 let 遮蔽', t => {
  const { write, check } = fixture(t)
  write('plugins/novosense-demo/src/tools.ts', [
    'const shared = { safe_param: { type: "string" } } as const',
    'const extra = { overridden_param: { type: "string", required: true } } as const',
    'const spec = { parameters: { spread_param: { type: "string" } } } as const',
    'const declarations = [{ name: "demo_map", description: "m", parameters: { old_p: { type: "string" } } }] as const',
    'export function reg(defineTool: any) {',
    '  const a = defineTool({ name: "demo_spread", ...spec })',
    '  const b = declarations.map(d => defineTool({ ...d, parameters: extra }))',
    '  {',
    '    let shared = { dynamic_only: { type: "string" } }',
    '    defineTool({ name: "demo_shadow", parameters: shared })',
    '  }',
    '  return [a, ...b]',
    '}',
    '',
  ].join('\n'))
  write('skills/corporate/ns-demo/SKILL.md', [
    '# Demo',
    '## `demo_spread`',
    '说明 `spread_param`。',
    '## `demo_map`',
    '使用 `demo_map`（缺少覆盖后的必填参数）。',
    '## `demo_shadow`',
    '说明 `demo_shadow`。',
    '',
  ].join('\n'))
  write('config/tool-doc-contract.json', JSON.stringify({
    schemaVersion: 1,
    tools: {
      demo_spread: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] },
      demo_map: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] },
      demo_shadow: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] },
    },
    retiredPhrases: [],
  }, null, 2) + '\n')

  const report = check(1)
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('overridden_param')))
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('demo_shadow')))
  assert.ok(!report.issues.some(i => i.message.includes('spread_param')))
})

test('DOCS-03 P1-2 & P1-3：禁止豁免 required:true 参数，普通英文词与无关段落不算参数已说明', t => {
  const { write, check } = fixture(t)
  write('plugins/novosense-demo/src/tools.ts', [
    'export function reg(defineTool: any) {',
    '  return defineTool({',
    '    name: "demo_locks",',
    '    parameters: {',
    '      target: { type: "string", required: true },',
    '      path: { type: "string" },',
    '    },',
    '  })',
    '}',
    '',
  ].join('\n'))
  write('skills/corporate/ns-demo/SKILL.md', [
    '# Demo',
    '## 锁文件格式',
    '锁文件里记录 <absolute path> 与宿主名。',
    '## 查锁工具',
    '调用 `demo_locks` 检查锁状态，支持 `target`。',
    '',
  ].join('\n'))
  write('config/tool-doc-contract.json', JSON.stringify({
    schemaVersion: 1,
    tools: {
      demo_locks: {
        docs: ['skills/corporate/ns-demo/SKILL.md'],
        internalParams: ['target'],
      },
    },
    retiredPhrases: [],
  }, null, 2) + '\n')

  const report = check(1)
  assert.equal(report.summary.byCode.E_TOOL_SKILL_SYNC, 2)
  assert.ok(report.issues.some(i => i.message.includes('required: true') && i.message.includes('target')))
  assert.ok(report.issues.some(i => i.message.includes('path')))

  // Fix both: remove target from internalParams and document `path` in the demo_locks section
  write('skills/corporate/ns-demo/SKILL.md', [
    '# Demo',
    '## 查锁工具',
    '调用 `demo_locks` 检查锁状态，参数 `target`、`path`。',
    '',
  ].join('\n'))
  write('config/tool-doc-contract.json', JSON.stringify({
    schemaVersion: 1,
    tools: {
      demo_locks: {
        docs: ['skills/corporate/ns-demo/SKILL.md'],
        internalParams: [],
      },
    },
    retiredPhrases: [],
  }, null, 2) + '\n')
  check(0)
})

test('DOCS-03 P2：拒绝非 .md 绑定、非法或零匹配 scope、越界企业 Skill 软链接，并按工具范围精确定位行号', t => {
  const { root, write, check } = fixture(t)
  write('plugins/novosense-demo/src/tools.ts', [
    'export function reg(defineTool: any) {',
    '  return [',
    '    defineTool({ name: "demo_a", parameters: { timeout_sec: { type: "integer" } } }),',
    '    defineTool({ name: "demo_b", parameters: {} }),',
    '  ]',
    '}',
    '',
  ].join('\n'))
  write('skills/corporate/ns-demo/SKILL.md', '# Demo\n`demo_a` 与 `demo_b`。\n')
  symlinkSync(checker, join(root, 'skills/corporate/ns-demo/escape.md'))
  write('config/tool-doc-contract.json', JSON.stringify({
    schemaVersion: 1,
    tools: {
      demo_a: {
        docs: ['skills/corporate/ns-demo/SKILL.md'],
        internalParams: ['timeout_sec'],
      },
      demo_b: {
        docs: ['plugins/novosense-demo/src/tools.ts'],
        internalParams: ['timeout_sec'],
      },
    },
    retiredPhrases: [
      {
        phrase: 'legacy',
        scope: [123, '../escape/*.md', 'skills/corporate/nonexistent/*.md'],
        reason: 'r',
        fix: 'f',
      },
    ],
  }, null, 2) + '\n')

  const report = check(1)
  assert.equal(report.summary.byCode.E_DOC_DEAD_PATH, 1)
  assert.ok(report.issues.some(i => i.code === 'E_DOC_DEAD_PATH' && i.file === 'skills/corporate/ns-demo/escape.md'))
  // demo_b's stale timeout_sec must point to demo_b's block (> line 8), NOT demo_a's timeout_sec on line 8!
  const staleB = report.issues.find(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('demo_b') && i.message.includes('timeout_sec'))
  assert.ok(staleB && staleB.line > 10, `expected demo_b line > 10, got ${staleB?.line}`)
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('非 Markdown')))
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('scope 模式不合法：123')))
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('scope 模式不合法：../escape/*.md')))
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('未匹配到任何仓库文件')))
})

test('DOCS-03 R2：解构形参、嵌套块提升 var 遮蔽、动态展开必填项与跨工具/JSON值误判均被拦住', t => {
  const { write, check } = fixture(t)
  // 1) Destructured param & hoisted var inside nested block must NOT resolve outer const shared
  write('plugins/novosense-demo/src/tools.ts', [
    'const shared = {} as const',
    'export function regA({ shared }: any, defineTool: any) {',
    '  return defineTool({ name: "demo_destr", parameters: shared })',
    '}',
    'export function regB(cond: boolean, defineTool: any) {',
    '  if (cond) { var shared = { real_p: { type: "string" } } }',
    '  return defineTool({ name: "demo_hoist", parameters: shared })',
    '}',
    'export function regC(base: any, defineTool: any) {',
    '  return defineTool({',
    '    name: "demo_dyn_req",',
    '    parameters: {',
    '      must_have: { ...base, required: true },',
    '      maybe_req: { ...base },',
    '    },',
    '  })',
    '}',
    'export function regD(defineTool: any) {',
    '  return [',
    '    defineTool({ name: "tool_read", parameters: { input: { type: "object" } } }),',
    '    defineTool({ name: "tool_edit", parameters: { input: { type: "object", required: true } } }),',
    '  ]',
    '}',
    '',
  ].join('\n'))
  write('skills/corporate/ns-demo/SKILL.md', [
    '# Demo',
    '## 工具用法',
    '- 使用 `demo_dyn_req`、`demo_destr`、`demo_hoist`。',
    '- 调用 `tool_edit` 提交修改。',
    '- 调用 `tool_read(input={"x": 1})` 读取状态。',
    '```json',
    '{ "direction": "input" }',
    '```',
    '',
  ].join('\n'))
  write('config/tool-doc-contract.json', JSON.stringify({
    schemaVersion: 1,
    tools: {
      demo_destr: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] },
      demo_hoist: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] },
      demo_dyn_req: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: ['must_have', 'maybe_req'] },
      tool_read: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] },
      tool_edit: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] },
    },
    retiredPhrases: [],
  }, null, 2) + '\n')

  const report = check(1)
  // P1-1: both demo_destr and demo_hoist must fail static parameter resolution (not silently use outer const shared={})
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('demo_destr')))
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('demo_hoist')))
  // P1-2: both must_have (required: true after ...base) and maybe_req (unknown required) must reject internalParams exemption
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('must_have') && i.message.includes('required: true')))
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('maybe_req') && i.message.includes('无法静态判定')))
  // P1-3: tool_read(input=...) and JSON value "direction": "input" must NOT satisfy tool_edit.input
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('tool_edit') && i.message.includes('input')))
  // Meanwhile tool_read.input IS validly documented via tool_read(input=...)
  assert.ok(!report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('tool_read') && i.message.includes('input')))
})

test('DOCS-03 R3：.map 内层遮蔽、计算属性覆盖 required、同段落跨行他工具调用与参数值均不误放行', t => {
  const { write, check } = fixture(t)
  write('plugins/novosense-demo/src/tools.ts', [
    'const declarations = [{ name: "map_item", parameters: {} }] as const',
    'export function regMap(defineTool: any) {',
    '  return declarations.map(spec => (({ spec }: any) => defineTool({ ...spec }))({ spec: {} }))',
    '}',
    'export function regComputed(key: string, defineTool: any) {',
    '  return defineTool({ name: "demo_comp", parameters: { p: { required: false, [key]: true } } })',
    '}',
    'export function regSamePara(defineTool: any) {',
    '  return [',
    '    defineTool({ name: "tool_read", parameters: { input: { type: "object" } } }),',
    '    defineTool({ name: "tool_edit", parameters: { input: { type: "object", required: true } } }),',
    '  ]',
    '}',
    '',
  ].join('\n'))
  write('skills/corporate/ns-demo/SKILL.md', [
    '# Demo',
    '使用 `demo_comp`、`map_item`。',
    '同段落说明 `tool_edit(direction="input")` 并紧接跨行调用：',
    '```python',
    'tool_read(',
    '  input={"a": 1}',
    ')',
    '```',
    '',
  ].join('\n'))
  write('config/tool-doc-contract.json', JSON.stringify({
    schemaVersion: 1,
    tools: {
      map_item: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] },
      demo_comp: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: ['p'] },
      tool_read: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] },
      tool_edit: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] },
    },
    retiredPhrases: [],
  }, null, 2) + '\n')

  const report = check(1)
  // P1-1: inner ({ spec }) shadows outer .map(spec => ...) so defineTool({ ...spec }) must fail static resolution
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.file === 'plugins/novosense-demo/src/tools.ts' && i.line === 1 && i.message.includes('无法静态解析数组映射')))
  // P1-2: { required: false, [key]: true } resets required to unknown and rejects internalParams
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('demo_comp') && i.message.includes('无法静态判定')))
  // P1-3: tool_edit(direction="input") and multi-line tool_read(input=...) in same paragraph do NOT satisfy tool_edit.input
  assert.ok(report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('tool_edit') && i.message.includes('input')))
  assert.ok(!report.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('tool_read') && i.message.includes('input')))
})

test('DOCS-03：Eval Studio 工具与技能全景清单缺少新增项、残留幽灵项或非法结构均报 E_TOOL_SKILL_SYNC', t => {
  const { write, check } = fixture(t)
  write('plugins/novosense-demo/src/tools.ts', `
    export const demoTool = defineTool({
      name: 'demo_live_tool',
      description: 'demo',
      parameters: { target: { type: 'string', required: true } },
      execute: async () => ({}),
    })
  `)
  write('skills/corporate/ns-demo/SKILL.md', '# demo\n\n使用 `demo_live_tool` 时必须传 `target`。\n')
  write('config/tool-doc-contract.json', JSON.stringify({
    schemaVersion: 1,
    tools: { demo_live_tool: { docs: ['skills/corporate/ns-demo/SKILL.md'], internalParams: [] } },
    retiredPhrases: [],
  }, null, 2))
  // Missing demo_live_tool + ghost tool + missing ns-demo + ghost skill
  write('scripts/lib/eval-schema.mjs', `
    export const NOVOSENSE_TOOL_CATALOG = [
      { group: 'Demo', id: 'ghost_retired_tool', label: 'Ghost', source: 'plugins/novosense-demo', description: 'old' },
    ]
    export const CORPORATE_SKILL_CATALOG = [
      { id: 'ns-ghost-skill', label: 'Ghost', description: 'old' },
    ]
  `)

  const bad = check(1)
  assert.ok(bad.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.file === 'scripts/lib/eval-schema.mjs' && i.message.includes('demo_live_tool')))
  assert.ok(bad.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.file === 'scripts/lib/eval-schema.mjs' && i.message.includes('ghost_retired_tool')))
  assert.ok(bad.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.file === 'scripts/lib/eval-schema.mjs' && i.message.includes('ns-demo')))
  assert.ok(bad.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.file === 'scripts/lib/eval-schema.mjs' && i.message.includes('ns-ghost-skill')))

  // Non-literal element, spread, computed key, duplicate id, dangling symlink, and empty skills dir fail closed
  write('scripts/lib/eval-schema.mjs', `
    const dyn = { id: 'demo_live_tool' }
    export const NOVOSENSE_TOOL_CATALOG = [
      dyn,
      { id: 'demo_live_tool', ...{ id: 'ghost_spread' } },
      { id: 'demo_live_tool', ['id']: 'ghost_computed' },
      { id: 'demo_live_tool', id: 'ghost_dup' },
    ]
    export const CORPORATE_SKILL_CATALOG = [{ id: 'ns-demo' }]
  `)
  const dynBad = check(1)
  assert.ok(dynBad.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('非字面量对象')))
  assert.ok(dynBad.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('对象展开')))
  assert.ok(dynBad.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('计算属性名')))
  assert.ok(dynBad.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('重复的 id 属性')))

  // Align Eval Studio catalogs -> passes cleanly
  write('scripts/lib/eval-schema.mjs', `
    export const NOVOSENSE_TOOL_CATALOG = [
      { group: 'Demo', id: 'demo_live_tool', label: 'Demo', source: 'plugins/novosense-demo', description: 'live' },
    ]
    export const CORPORATE_SKILL_CATALOG = [
      { id: 'ns-demo', label: 'Demo', description: 'live' },
    ]
  `)
  check(0)
})

test('DOCS-01：docs/ops 与插件 README / docs/DETAIL.md 中的失效路径也会触发 E_DOC_DEAD_PATH', t => {
  const { write, check } = fixture(t)
  write('docs/ops/runbook.md', '参见 [不存在文档](../engineering/missing-runbook.md)。\n')
  write('plugins/novosense-demo/README.md', '入口在 `plugins/novosense-demo/src/missing.ts`。\n')
  write('plugins/novosense-demo/docs/DETAIL.md', '详见 [缺页](./no-such-page.md)。\n')

  const res = check(1)
  assert.ok(res.issues.some(i => i.code === 'E_DOC_DEAD_PATH' && i.file === 'docs/ops/runbook.md'))
  assert.ok(res.issues.some(i => i.code === 'E_DOC_DEAD_PATH' && i.file === 'plugins/novosense-demo/README.md'))
  assert.ok(res.issues.some(i => i.code === 'E_DOC_DEAD_PATH' && i.file === 'plugins/novosense-demo/docs/DETAIL.md'))
})

test('DOCS-03 & DOCS-01：悬空 eval-schema 软链、空企业技能目录幽灵项与越界 ops 软链均 fail-closed', t => {
  const { root, write, read, check } = fixture(t)
  write('scripts/lib/eval-schema.mjs', `
    export const NOVOSENSE_TOOL_CATALOG = []
    export const CORPORATE_SKILL_CATALOG = [{ id: 'ns-ghost-when-empty' }]
  `)
  const emptySkillRes = check(1)
  assert.ok(emptySkillRes.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.message.includes('ns-ghost-when-empty')))

  rmSync(join(root, 'scripts/lib/eval-schema.mjs'))
  symlinkSync('/nonexistent-target-for-eval-schema.mjs', join(root, 'scripts/lib/eval-schema.mjs'))
  const outsideFile = join(tmpdir(), `verify-docs-outside-${process.pid}-${Date.now()}.md`)
  writeFileSync(outsideFile, '# outside\n')
  t.after(() => rmSync(outsideFile, { force: true }))
  mkdirSync(join(root, 'docs/ops'), { recursive: true })
  symlinkSync(outsideFile, join(root, 'docs/ops/escaped.md'))

  const symRes = check(1)
  assert.ok(symRes.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.file === 'scripts/lib/eval-schema.mjs'))
  assert.ok(symRes.issues.some(i => i.code === 'E_DOC_DEAD_PATH' && i.file === 'docs/ops/escaped.md'))

  // Out-of-repo symlink under scripts/ must not be read by checkLedger() to back a ledger error code
  const outsideScript = join(tmpdir(), `verify-docs-outside-${process.pid}-${Date.now()}.mjs`)
  writeFileSync(outsideScript, "export const leaked = 'E_OUTSIDE_LEAK'\n")
  t.after(() => rmSync(outsideScript, { force: true }))
  rmSync(join(root, 'scripts/lib/eval-schema.mjs'))
  symlinkSync(outsideScript, join(root, 'scripts/lib/eval-schema.mjs'))
  write(ledger, read(ledger) + '| L-EXT | external | check | `E_OUTSIDE_LEAK` | ref | ok |\n')
  const leakRes = check(1)
  assert.ok(leakRes.issues.some(i => i.code === 'E_LEDGER_DRIFT' && i.message.includes('E_OUTSIDE_LEAK')))
  assert.ok(leakRes.issues.some(i => i.code === 'E_TOOL_SKILL_SYNC' && i.file === 'scripts/lib/eval-schema.mjs'))
})
