import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  constants, accessSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'

const repo = resolve(import.meta.dirname, '../..')
const defaultReceipt = '.runtime/verify/latest.json'
const baseline = 'scripts/tests/baseline.json'
const allowanceFile = 'scripts/tests/allowances-baseline.json'
const hook = '.githooks/pre-commit'
const hookReceipt = '.runtime/verify/pre-commit.json'

function fixture(t, { withHead = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ns verify-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { HOME: root, PATH: dirname(process.execPath) + ':' + process.env.PATH, LANG: 'C.UTF-8' }
  const git = (...args) => execFileSync('git', args, { cwd: root, env, timeout: 5000, encoding: 'utf8' })
  // Borrow HEAD without checking out source files or making any commits.
  if (withHead) git('clone', '-q', '--local', '--shared', '--no-checkout', repo, '.')
  else git('init', '-q')
  const write = (file, source, mode = 0o600) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), source, { mode })
  }
  write(baseline, '{"files":{},"allowedSkips":{}}')
  for (const file of ['scripts/verify', hook]) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    copyFileSync(join(repo, file), join(root, file))
  }
  for (const name of ['architecture', 'test-integrity']) {
    write('scripts/check-' + name + '.mjs', [
      "import assert from 'node:assert/strict'",
      "assert.deepEqual(process.argv.slice(2), ['--json', '--root', process.cwd()])",
      'console.log(JSON.stringify({ ok: true, summary: {}, issues: [] }))',
    ].join('\n'))
  }
  const exec = (file, args, overrides = {}) => {
    const result = spawnSync(join(root, file), args, {
      cwd: join(root, 'scripts'), env: { ...env, ...overrides }, timeout: 15000, encoding: 'utf8',
    })
    assert.ifError(result.error)
    return result
  }
  const run = (args, overrides) => exec('scripts/verify', args, overrides)
  const read = file => readFileSync(join(root, file), 'utf8')
  const receipt = (file = defaultReceipt) => JSON.parse(read(file))
  return { root, git, write, exec, run, read, receipt }
}

function realChecks(workspace) {
  for (const name of ['architecture', 'test-integrity']) {
    const checker = 'check-' + name + '.mjs'
    const url = new URL('../' + checker, import.meta.url).href
    workspace.write('scripts/' + checker, 'await import(' + JSON.stringify(url) + ')')
  }
}

test('help lists the modes and an unknown command returns usage on stderr with code 2', t => {
  const f = fixture(t)
  const help = f.run(['--help'])
  assert.equal(help.status, 0, help.stderr)
  for (const mode of ['fast', 'quick', 'full', 'docs', 'ui', 'ime']) assert.ok(help.stdout.includes(mode))
  const invalid = f.run(['no-such-mode'])
  assert.equal(invalid.status, 2)
  assert.match(invalid.stderr, /未知.*no-such-mode[\s\S]*用法/)
  assert.equal(f.receipt().ok, false)
})

test('fast checks tracked and new files from a subdirectory and atomically replaces a receipt', t => {
  const f = fixture(t, { withHead: true })
  f.write('tracked with space.py', 'raise RuntimeError("do not execute during syntax checks")')
  f.git('add', 'tracked with space.py')
  f.write('new\nfile.mjs', 'throw Error("do not execute")')
  f.write('.gitignore', 'ignored.py\n.runtime/\n')
  f.write('ignored.py', 'broken : :')
  f.write(defaultReceipt, 'old receipt')
  linkSync(join(f.root, defaultReceipt), join(f.root, 'previous'))
  const result = f.run(['fast', '--json'])
  assert.equal(result.status, 0, result.stderr)
  const data = f.receipt()
  assert.deepEqual(JSON.parse(result.stdout), data)
  assert.equal(f.read('previous'), 'old receipt')
  assert.deepEqual(readdirSync(join(f.root, '.runtime/verify')).sort(), ['latest-fast.json', 'latest.json'])
  assert.deepEqual(f.receipt('.runtime/verify/latest-fast.json'), data)
  assert.equal(data.schemaVersion, 1)
  assert.equal(data.mode, 'fast')
  assert.equal(data.gitSha, f.git('rev-parse', 'HEAD').trim())
  assert.equal(data.gitDirty, true)
  assert.equal(data.ok, true)
  assert.ok(Number.isInteger(data.durationMs) && data.durationMs >= 0)
  assert.ok(Date.parse(data.finishedAt) >= Date.parse(data.startedAt))
  assert.deepEqual(data.steps.map(s => [s.name, s.status]), [
    ['syntax', 'PASS'], ['architecture', 'PASS'], ['test-integrity', 'PASS'],
  ])
  assert.match(data.steps[0].summary, /checked 6 files/)
  assert.ok(data.steps.every(s => Number.isInteger(s.durationMs) && s.durationMs >= 0))
  assert.match(result.stderr, /验收通过 PASS.*耗时.*latest\.json/)
  assert.equal(existsSync(join(f.root, '__pycache__')), false)
})

test('fast records Python syntax errors and both scanners report real rule violations', t => {
  const f = fixture(t)
  f.write('broken source.py', 'def broken(:')
  const syntax = f.run(['fast', '--json'])
  assert.notEqual(syntax.status, 0)
  assert.deepEqual(JSON.parse(syntax.stdout), f.receipt())
  assert.equal(f.receipt().steps[0].status, 'FAIL')
  assert.equal(f.receipt().steps[0].name, 'syntax')
  assert.match(f.receipt().steps[0].summary, /broken source\.py/)
  f.write('broken source.py', 'pass')
  realChecks(f)
  f.write('scripts/bad.mjs', 'try { work() } catch {}')
  const architecture = f.run(['fast', '--json'])
  assert.notEqual(architecture.status, 0)
  assert.match(architecture.stderr, /E_SILENT_CATCH.*bad\.mjs:1/)
  assert.equal(f.receipt().ok, false)
  assert.deepEqual(f.receipt().steps.map(s => s.status), ['PASS', 'FAIL'])
  assert.equal(f.receipt().steps.at(-1).name, 'architecture')
  f.write('scripts/bad.mjs', '')
  f.write('scripts/tests/bad.test.mjs', "it.skip('missing coverage', () => {})")
  const integrity = f.run(['fast', '--json'])
  assert.notEqual(integrity.status, 0)
  assert.match(integrity.stderr, /E_TEST_SKIP.*bad\.test\.mjs:1/)
  assert.deepEqual(f.receipt().steps.map(s => s.status), ['PASS', 'PASS', 'FAIL'])
  assert.equal(f.receipt().steps.at(-1).name, 'test-integrity')
})

test('quick records dev skips, full requires docs and passes the candidate base to release checks', t => {
  const f = fixture(t)
  f.write('scripts/test-all.sh', [
    '#!/usr/bin/env bash', 'set -eu', 'echo "$MODE $NOVOSENSE_BASE_DIR" >> runs',
    'echo "ℹ pass 1"; echo "ℹ skipped 0"',
    'if [[ $MODE == dev ]]; then echo "SKIPPED(dev): dsh-context 缺底座"; else exit "$RELEASE_CODE"; fi',
  ].join('\n'), 0o700)
  const env = { MODE: 'other', RELEASE_CODE: '7', NOVOSENSE_BASE_DIR: '/candidate base' }
  const quick = f.run(['quick', '--json'], env)
  assert.equal(quick.status, 0, quick.stderr)
  const data = f.receipt()
  assert.deepEqual(data, JSON.parse(quick.stdout))
  assert.equal(data.testMode, 'dev')
  assert.deepEqual(data.steps.map(s => [s.name, s.status]).slice(3), [
    ['test-all', 'PASS'], ['dsh-context', 'SKIPPED'], ['docs', 'SKIPPED'],
  ])
  assert.match(data.steps[4].summary, /SKIPPED\(dev\): dsh-context/)
  assert.match(data.steps[5].summary, /verify-docs\.mjs not installed yet/)

  const missing = f.run(['full'], env)
  assert.equal(missing.status, 1, missing.stderr)
  assert.match(missing.stderr, /尚未安装 scripts\/verify-docs\.mjs/)
  assert.equal(f.receipt().steps.at(-1).status, 'FAIL')
  assert.equal(f.read('runs'), 'dev /candidate base\n')
  f.write('scripts/verify-docs.mjs', "console.log('docs log')")
  const full = f.run(['--json', 'full'], env)
  assert.equal(full.status, 7, full.stderr)
  assert.equal(f.read('runs'), 'dev /candidate base\nrelease /candidate base\n')
  const release = f.receipt()
  assert.equal(release.testMode, 'release')
  assert.equal(release.ok, false)
  assert.deepEqual(release.steps.slice(-2).map(s => [s.name, s.status]), [['docs', 'PASS'], ['test-all', 'FAIL']])
  const passed = f.run(['full'], { ...env, RELEASE_CODE: '0' })
  assert.equal(passed.status, 0, passed.stderr)
  assert.ok(f.receipt().steps.every(step => step.status === 'PASS'))
})

test('test-all requires real runner summaries and checks per-suite execution and skip counts', t => {
  const workspace = fixture(t)
  const plugin = 'plugins/novosense-demo/tests/example.spec.ts'
  workspace.write(baseline, JSON.stringify({ files: {
    [plugin]: { tests: 3, assertions: 3 }, 'scripts/tests/demo.test.mjs': { tests: 2, assertions: 2 },
  }, allowedSkips: { [plugin]: 1, 'scripts/tests/test-environment.mjs': 1 } }))
  workspace.write('scripts/verify-docs.mjs', "console.log('docs log')")
  const check = (mode, output) => {
    workspace.write('scripts/test-all.sh', "#!/bin/bash\ncat <<'OUTPUT'\n" + output + '\nOUTPUT\n', 0o700)
    const result = workspace.run([mode, '--json'])
    const last = JSON.parse(result.stdout).steps.find(step => step.name === 'test-all')
    assert.ok(last, result.stderr)
    assert.equal(last.status, result.status === 0 ? 'PASS' : 'FAIL')
    return last
  }
  const vitest = '检查 novosense-demo\n\x1b[2m Tests \x1b[22m 2 passed | 1 skipped (3)'
  const node = '\nℹ pass 15\nℹ skipped 0'
  const allowed = check('quick', vitest + node)
  assert.equal(allowed.status, 'PASS', allowed.summary)
  assert.match(allowed.summary, /passed=17.*skipped=1/)
  assert.match(check('full', vitest + node).summary, /跳过.*skipped=1/)
  assert.match(check('quick', vitest + '\nℹ pass 6\nℹ skipped 4').summary, /超.*skipped=5/)
  assert.match(check('quick', vitest.replace('2 passed', '1 passed').replace('(3)', '(2)') + node).summary, /基线.*novosense-demo/)
  assert.equal(check('quick', vitest).status, 'FAIL')
  assert.equal(check('quick', 'done').status, 'FAIL')
  assert.equal(check('quick', 'ℹ pass 0\nℹ skipped 0').status, 'FAIL')
  assert.equal(check('full', '检查 novosense-demo\nTests 6 passed (6)\nℹ pass 2\nℹ skipped 1').status, 'FAIL')
})

test('dev counts the shared fixture calls and the parameterized skill beforeEach without inventing a dsh-context skip', t => {
  const workspace = fixture(t)
  const packaging = 'plugins/novosense-skill-hub/tests/skill-packaging.spec.ts'
  workspace.write(baseline, JSON.stringify({ files: {
    [packaging]: { tests: 8, assertions: 29 }, 'scripts/tests/example.test.mjs': { tests: 3, assertions: 3 },
  }, allowedSkips: { [packaging]: 1, 'scripts/tests/test-environment.mjs': 1 } }))
  workspace.write('scripts/test-all.sh', [
    '#!/bin/bash', 'echo "检查 novosense-skill-hub"', 'echo "SKIPPED(dev): 缺少 PyYAML"',
    'echo "Tests 79 passed | 5 skipped (84)"', 'echo "ℹ pass 74"', 'echo "ℹ skipped 3"',
  ].join('\n'), 0o700)
  const result = workspace.run(['quick'])
  assert.equal(result.status, 0, result.stderr)
  const { steps } = workspace.receipt()
  assert.match(steps.find(step => step.name === 'test-all').summary, /passed=153.*skipped=8/)
  assert.equal(steps.some(step => step.name === 'dsh-context'), false)
})

test('docs explains a missing checker and propagates an installed checker failure', t => {
  const f = fixture(t)
  const env = { NOVOSENSE_VERIFY_RECEIPT: 'receipts/env.json' }
  assert.notEqual(f.run(['docs'], env).status, 0)
  assert.match(f.receipt('scripts/receipts/env.json').steps[0].summary, /尚未安装/)
  f.write('scripts/verify-docs.mjs', "console.error('stale documentation'); process.exitCode = 3")
  const bad = f.run(['--receipt', '../custom path/docs.json', 'docs', '--json'], env)
  assert.equal(bad.status, 3)
  assert.match(bad.stderr, /stale documentation/)
  assert.deepEqual(JSON.parse(bad.stdout), f.receipt('custom path/docs.json'))
  assert.equal(f.receipt('custom path/docs.json').steps[0].status, 'FAIL')
})

test('ui and ime forward individual arguments, return the child status and keep JSON stdout clean', t => {
  const f = fixture(t)
  const stub = '#!/usr/bin/env bash\nprintf "%s\\0" "$@" > arguments\necho child-output\nexit "\${CHILD_CODE:-0}"\n'
  for (const name of ['accept-colleagues', 'verify-portable-ime']) f.write('scripts/' + name + '.sh', stub, 0o700)
  for (const args of [['--base', '/path with spaces'], ['--firefox', '--base', '/path with spaces']]) {
    const result = f.run(['ui', '--json', ...args])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).steps[0].status, 'PASS')
    assert.deepEqual(f.read('arguments').split('\0'), ['--firefox', '--base', '/path with spaces', ''])
  }
  const ime = f.run(['ime', '--base', 'a b', '--json'], { CHILD_CODE: '5' })
  assert.equal(ime.status, 5)
  assert.deepEqual(f.read('arguments').split('\0'), ['--base', 'a b', ''])
  assert.deepEqual(JSON.parse(ime.stdout), f.receipt())
  assert.equal(f.receipt().steps[0].status, 'FAIL')
})

test('executable pre-commit checks only index syntax and preserves both index and working tree', t => {
  const f = fixture(t)
  accessSync(join(repo, hook), constants.X_OK)
  f.write('bad.cjs', 'const value = 1')
  f.git('add', 'scripts/verify', 'bad.cjs', baseline)
  const index = readFileSync(join(f.root, '.git/index'))
  f.write(defaultReceipt, '{"mode":"quick","ok":true}')
  f.write('bad.cjs', 'const =;')
  f.write('untracked.py', 'def broken(:')
  const pass = f.exec(hook, [])
  assert.equal(pass.status, 0, pass.stderr)
  assert.equal(f.receipt(hookReceipt).mode, 'fast')
  assert.equal(f.read(defaultReceipt), '{"mode":"quick","ok":true}')
  assert.deepEqual(readFileSync(join(f.root, '.git/index')), index)
  assert.equal(f.read('bad.cjs'), 'const =;')
  f.git('add', 'bad.cjs')
  const badIndex = readFileSync(join(f.root, '.git/index'))
  f.write('bad.cjs', 'const fixed = 1')
  const blocked = f.exec(hook, [])
  assert.notEqual(blocked.status, 0)
  assert.match(blocked.stderr, /提交已拦截.*修复/)
  assert.equal(f.receipt(hookReceipt).ok, false)
  assert.match(f.receipt(hookReceipt).steps.at(-1).summary, /bad\.cjs/)
  assert.deepEqual(readFileSync(join(f.root, '.git/index')), badIndex)
  assert.equal(f.read('bad.cjs'), 'const fixed = 1')
})

test('pre-commit runs both real scanners on the exported tree, not unstaged fixes', t => {
  const workspace = fixture(t)
  realChecks(workspace)
  const source = 'scripts/bad.mjs'
  const sample = 'scripts/tests/bad.test.mjs'
  workspace.write(source, 'try { work() } catch {}')
  workspace.write(sample, "test.skip('uncovered', fn)")
  workspace.git('add', source, sample, baseline)
  workspace.write(source, 'work()')
  workspace.write(sample, "test('covered', fn)")
  assert.match(workspace.exec(hook, []).stderr, /E_SILENT_CATCH.*bad\.mjs/)
  workspace.git('add', source)
  assert.match(workspace.exec(hook, []).stderr, /E_TEST_SKIP.*bad\.test\.mjs/)
  workspace.git('add', sample)
  workspace.write(sample, "test.only('draft', fn)")
  workspace.write(source, 'try { work() } catch {}')
  const clean = workspace.exec(hook, [])
  assert.equal(clean.status, 0, clean.stderr)
})

test('GOV-01 compares staged per-file floors and allowances to HEAD and requires explicit approval', t => {
  const workspace = fixture(t, { withHead: true })
  const original = JSON.parse(workspace.git('show', 'HEAD:' + baseline))
  const [file] = Object.keys(original.files)
  const previous = workspace.git('ls-tree', '--name-only', 'HEAD', '--', allowanceFile)
    ? JSON.parse(workspace.git('show', 'HEAD:' + allowanceFile)) : { total: 0, byFile: {} }
  const stage = (name, content) => {
    workspace.write(name, JSON.stringify(content))
    workspace.git('add', name)
  }
  stage(allowanceFile, previous)
  for (const change of [
    data => data.files[file].tests--, data => data.files[file].assertions--,
    data => delete data.files[file], data => { data.allowedSkips[file] = (data.allowedSkips[file] ?? 0) + 1 },
  ]) {
    const relaxed = structuredClone(original)
    change(relaxed)
    stage(baseline, relaxed)
    workspace.write(baseline, JSON.stringify(original))
    const blocked = workspace.exec(hook, [])
    assert.notEqual(blocked.status, 0)
    assert.match(blocked.stderr, /GOV-01.*跨模型只读复核.*NOVOSENSE_ALLOW_BASELINE_RELAX=1 git commit/)
    assert.equal(workspace.receipt(hookReceipt).ok, false)
  }
  const approved = { NOVOSENSE_ALLOW_BASELINE_RELAX: '1' }
  assert.equal(workspace.exec(hook, [], approved).status, 0)
  stage(baseline, original)
  stage(allowanceFile, { total: previous.total + 1, byFile: { ...previous.byFile, 'scripts/new.mjs': 1 } })
  assert.match(workspace.exec(hook, []).stderr, /GOV-01.*scripts\/new\.mjs/)
  assert.equal(workspace.exec(hook, [], approved).status, 0)
  stage(allowanceFile, previous)
  original.files[file].tests++
  stage(baseline, original)
  assert.equal(workspace.exec(hook, []).status, 0)
})
