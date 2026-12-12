import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../check-test-integrity.mjs', import.meta.url))
const sample = 'plugins/sample/tests/nested/reader.spec.tsx'
const helper = 'scripts/tests/shared/environment.mjs'
const baseline = 'scripts/tests/baseline.json'
const valid = "it('normal', () => expect(42).toBe(42))\n"

function fixture(t, files = { [sample]: valid }, allowedSkips = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ns-test-integrity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function put(file, data) {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
  }
  put(baseline, JSON.stringify({ files: {}, allowedSkips }))
  for (const [file, data] of Object.entries(files)) put(file, data)
  function run(...args) {
    const result = spawnSync(process.execPath, [script, '--root', root, '--baseline', baseline, '--json', ...args],
      { encoding: 'utf8', timeout: 15000 })
    assert.ifError(result.error)
    assert.equal(result.stderr, '')
    const report = JSON.parse(result.stdout)
    assert.equal(report.tool, 'check-test-integrity')
    assert.equal(report.ok, result.status === 0)
    return { ...report, status: result.status }
  }
  return { root, put, run, saved: () => JSON.parse(readFileSync(join(root, baseline), 'utf8')) }
}

test('scans all supported paths, counts registrations and assertions, and tolerates growth', t => {
  const patch = 'patches/nested/demo/test-a.mjs'
  const f = fixture(t, {
    [sample]: [
      'import { it as check, expect as verify } from "vitest"',
      "check.each([1, 2])('value', n => verify(<b>{n}</b>).toBeTruthy())",
      "const text = 'it.skip and describe.only'; // test.only()",
      "check('child', () => Children.only(text))",
    ].join('\n'),
    [helper]: "export function requireFixture(context) { context.skip('no license') } // skip-reason: requires a test license",
    [patch]: "test('patch', () => { assert.ok(true); assert(true) })",
    'scripts/tests/sub/launcher.test.js': "it('script', () => {})",
    'plugins/sample/tests/node_modules/ignored.test.ts': "it.only('vendor', () => {})",
    'patches/upstream/test-ignored.mjs': "test.only('vendor', () => {})",
  }, { [helper]: 1 })
  const first = f.run('--write-baseline')
  assert.deepEqual(first.issues, [])
  assert.equal(first.status, 0)
  assert.equal(first.summary.tests, 4)
  assert.equal(first.summary.assertions, 3)
  assert.equal(first.summary.files, 3)
  assert.equal(first.summary.skips, 1)
  assert.deepEqual(f.saved().files[sample], { tests: 2, assertions: 1 })
  assert.equal(Object.hasOwn(f.saved().files, helper), false)
  assert.deepEqual(f.saved().allowedSkips, { [helper]: 1 })
  const before = f.saved()
  f.put(patch, "test('one', () => { assert.ok(true); assert(true) })\ntest('two', () => assert.deepEqual([], []))")
  f.put('scripts/tests/new.spec.mjs', valid)
  const growth = f.run()
  assert.equal(growth.status, 0)
  assert.deepEqual(growth.summary.growth, [patch, 'scripts/tests/new.spec.mjs'])
  assert.deepEqual(f.saved(), before)
  assert.equal(f.run('--write-baseline').status, 0)
  assert.deepEqual(f.saved().files[patch], { tests: 2, assertions: 3 })
})

test('counts only invoked expect matchers, including negated and async chains', t => {
  const sampleRoot = fixture(t, { [sample]: [
    'expect(1); expect(2).toBe; expect(3).not; expect(4).toString.call(null)',
    'expect(1).random(); expect(1).not(); expect(2).resolves',
    'expect(1).toBe(1); expect(fn).not.toThrow()',
    'await expect(task).rejects.toThrow(); await expect(task).resolves.not.toBeNull()',
  ].join('\n') })
  assert.equal(sampleRoot.run('--write-baseline').summary.assertions, 4)
  sampleRoot.put(sample, 'expect(1); expect(2); expect(3); expect(4)')
  assert.equal(sampleRoot.run().issues[0].code, 'E_TEST_BASELINE_DROP')
})

test('resolves scoped registration options and destructured modifiers at each use', t => {
  const sampleRoot = fixture(t, { [sample]: [
    'import { it as check } from "vitest"',
    'const opts = { skip: true } as const; const optsAlias = opts',
    "test('one', opts, fn)",
    "test('two', { ...optsAlias }, fn)",
    'const { skip: later } = test; const { only: focus } = check',
    "later('three', fn)",
    "focus('four', fn)",
    "{ const opts = { timeout: 10 }; test('safe', opts, fn) }",
    "{ const { only: focus } = Children; focus(child) }",
    "const options = { only: true }; describe('group', options, fn)",
  ].join('\n') })
  assert.deepEqual(sampleRoot.run().issues.map(issue => [issue.code, issue.line]).sort(), [
    ['E_TEST_ONLY', 7], ['E_TEST_ONLY', 10], ['E_TEST_SKIP', 3], ['E_TEST_SKIP', 4], ['E_TEST_SKIP', 6],
  ].sort())
})

test('reports skipped tests and conditional modifiers with their source lines', t => {
  const cases = [
    "test.skip('name', fn)", "it.skip('name', fn)", "describe.skip('name', fn)", "suite.skip('name', fn)",
    "test.todo('later')", "it.todo('later')", "xtest('name', fn)", "xit('name', fn)", "xdescribe('name', fn)",
    "test.skipIf(true)('name', fn)", "it.runIf(false)('name', fn)", "skipIf(true)", "runIf(false)",
    "test('opts', { skip: !ready }, fn)", "t.test('child', { skip: 'reason' }, fn)", "t.skip('reason')",
    "it('fixture', ({ skip }) => skip('reason'))",
  ]
  const f = fixture(t, { [sample]: cases.join('\n') })
  const report = f.run()
  assert.equal(report.status, 1)
  assert.deepEqual(report.issues.map(issue => [issue.code, issue.file, issue.line]),
    cases.map((_, i) => ['E_TEST_SKIP', sample, i + 1]))
  for (const issue of report.issues) {
    assert.ok(issue.reason)
    assert.match(issue.fix, /skip-reason/)
  }
})

test('requires both a real adjacent comment and a per-file allowance, including helpers', t => {
  const f = fixture(t, {}, { [sample]: 1 })
  const approved = "// skip-reason: external simulator missing in dev\nit.skip('sim', fn)"
  f.put(sample, approved)
  assert.equal(f.run().status, 0)
  f.put(sample, "const pretend = '// skip-reason: fake';\nit.skip('no comment', fn)")
  assert.equal(f.run().issues[0].code, 'E_TEST_SKIP')
  f.put(sample, "// skip-reason:   \nit.skip('empty reason', fn)")
  assert.equal(f.run().issues[0].code, 'E_TEST_SKIP')
  f.put(sample, "// skip-reason: x！...   --\nit.skip('too short', fn)")
  assert.equal(f.run().issues[0].code, 'E_TEST_SKIP')
  f.put(sample, "// skip-reason: 缺少授权\nit.skip('approved', fn)")
  assert.equal(f.run().status, 0)
  f.put(sample, approved + "\n" + approved)
  const over = f.run('--write-baseline')
  assert.equal(over.status, 1)
  assert.deepEqual(over.issues.map(issue => issue.line), [4])
  assert.deepEqual(f.saved().files, {})
  f.put(sample, approved)
  f.put(helper, "ctx.skip('unregistered') // skip-reason: external fixture missing")
  assert.deepEqual(f.run().issues.map(issue => [issue.file, issue.code]), [[helper, 'E_TEST_SKIP']])
})

test('rejects every focused case, including suite options and aliases, even with a reason', t => {
  const cases = [
    "test.only('focus', fn)", "it['only']('focus', fn)", "describe.only('focus', fn)",
    "suite.only('focus', fn)", "test('focus', { only: true }, fn)", "t.test('focus', { only: true }, fn)",
    "v.it.only.each([1])('focus', fn)", "example.only('focus', fn)",
  ]
  const f = fixture(t, { [sample]: ['import * as v from "vitest"', 'import example from "node:test"',
    ...cases.map(row => row + ' // skip-reason: not an exemption')].join('\n') }, { [sample]: cases.length })
  const report = f.run()
  assert.equal(report.status, 1)
  assert.deepEqual(report.issues.map(issue => [issue.code, issue.line]), cases.map((_, i) => ['E_TEST_ONLY', i + 3]))
})

test('dropping a case, assertion or whole file fails even during a baseline rewrite', t => {
  const original = valid + "test('two', () => { assert.ok(true); assert(true) })"
  const f = fixture(t, { [sample]: original })
  assert.equal(f.run('--write-baseline').status, 0)
  const before = f.saved()
  for (const reduced of [
    "it('one', () => { expect(42).toBe(42); assert.ok(true); assert(true) })",
    valid + "test('two', () => assert(true))",
    valid.replace('expect(42).toBe(42)', '42') + "test('two', () => { assert.ok(true); assert(true) })",
    null,
  ]) {
    if (reduced === null) rmSync(join(f.root, sample))
    else f.put(sample, reduced)
    const report = f.run('--write-baseline')
    assert.equal(report.status, 1)
    assert.deepEqual(report.issues.map(issue => [issue.code, issue.file]), [['E_TEST_BASELINE_DROP', sample]])
    assert.deepEqual(f.saved(), before)
  }
})

test('fails closed for missing or corrupt baselines and malformed test source', t => {
  const f = fixture(t)
  rmSync(join(f.root, baseline))
  assert.equal(f.run().issues[0].code, 'E_TEST_CONFIG')
  assert.equal(f.run('--write-baseline').status, 0)
  f.put(baseline, '{"files":{"x":{"tests":0}},"allowedSkips":{}}')
  assert.equal(f.run('--write-baseline').issues[0].code, 'E_TEST_CONFIG')
  f.put(baseline, '{"files":{},"allowedSkips":{}}')
  f.put(sample, 'it(')
  assert.equal(f.run('--write-baseline').issues[0].code, 'E_TEST_PARSE')
})

