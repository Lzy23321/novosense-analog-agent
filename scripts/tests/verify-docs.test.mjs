import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'

const checker = resolve(import.meta.dirname, '../verify-docs.mjs')
const server = 'docs/engineering/server-baseline.md'
const backend = 'docs/engineering/backend-and-plugins.md'
const firefox = 'docs/engineering/firefox-ime.md'
const ledger = 'docs/engineering/rules-ledger.md'
const skill = '.agents/skills/example/SKILL.md'
const architecture = 'scripts/check-architecture.mjs'
const integrity = 'scripts/check-test-integrity.mjs'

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
  write(ledger, ['`E_SILENT_CATCH` `E_NEW_RULE` `E_TEST_SKIP`', architecture, '`' + integrity + '`', ''].join('\n'))
  write(architecture, '// report("E_RETIRED_RULE")\nconst rules = { E_SILENT_CATCH: [], E_NEW_RULE: [] }\n')
  write(integrity, 'report("E_TEST_SKIP")\n')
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
  return { write, read, run, check }
}

test('合法仓库通过，JSON 回执包含扫描计数和耗时', t => {
  const report = fixture(t).check(0)
  assert.equal(report.tool, 'verify-docs')
  assert.ok(Number.isFinite(report.durationMs) && report.durationMs >= 0)
  assert.deepEqual(report.summary, { docsChecked: 7, rulesChecked: 5, errors: 0, byCode: {} })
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
  assert.deepEqual(report.summary.byCode, { E_LEDGER_DRIFT: 1 })
  assert.equal(report.issues[0].file, ledger)
  assert.match(report.issues[0].message, /\bE_SILENT_CATCH\b/)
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
