import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const cli = path.resolve(import.meta.dirname, '../check-architecture.mjs')
const plugin = 'plugins/demo/'
const src = plugin + 'src/index.ts'
const css = plugin + 'src/styles.css'
const bundle = 'plugins/novosense-fixture/'
const manifest = {
  type: 'module', engines: { dsh: '^0.2.3-alpha.3' }, dsh: { bundle: { patch: './cordis.patch.yml' } },
  files: ['cordis.patch.yml', 'locale/*.json'], devDependencies: { cordis: '1' },
}
const goodBundle = {
  [bundle + 'package.json']: JSON.stringify(manifest, null, 2),
  [bundle + 'cordis.patch.yml']: '[]',
  [bundle + 'locale/zh.json']: '{"meta":{"title":"标题"},"simple":"测试"}',
  [bundle + 'locale/en.json']: '{"simple":"test","meta":{"title":"title"}}',
}
function run(t, files, json = true, extra = []) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'architecture-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [file, value] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    writeFileSync(path.join(dir, file), value)
  }
  const result = spawnSync(process.execPath, [cli, '--root', dir, ...(json ? ['--json'] : []), ...extra],
    { encoding: 'utf8', cwd: os.tmpdir(), timeout: 15000 })
  assert.ifError(result.error)
  assert.equal(result.stderr, '')
  if (!json) return result
  const output = JSON.parse(result.stdout)
  assert.equal(output.tool, 'check-architecture')
  assert.ok(Number.isFinite(output.durationMs) && output.durationMs >= 0)
  assert.equal(output.ok, result.status === 0)
  assert.equal(output.summary.errors, output.issues.length)
  assert.ok(Number.isInteger(output.summary.filesScanned) && output.summary.filesScanned > 0)
  const counts = {}
  for (const issue of output.issues) {
    assert.equal(typeof issue.file, 'string')
    assert.ok(Number.isInteger(issue.line) && issue.line >= 1)
    for (const key of ['code', 'ruleId', 'message', 'reason', 'fix', 'doc']) assert.ok(issue[key]?.trim(), key)
    assert.match(issue.doc, /^docs\/engineering\/.*\.md §/)
    counts[issue.code] = (counts[issue.code] ?? 0) + 1
  }
  assert.deepEqual(output.summary.byCode, counts)
  if (extra.includes('--write-allowances')) {
    const saved = JSON.parse(readFileSync(path.join(dir, 'scripts/tests/allowances-baseline.json'), 'utf8'))
    assert.deepEqual(saved, output.summary.allowances)
    return saved
  }
  return { status: result.status, issues: output.issues }
}
const lines = (...rows) => rows.join('\n')
function rule(code, ruleId, bad, expected, good) {
  test(code + ' ' + ruleId, t => {
    const failed = run(t, bad)
    assert.equal(failed.status, 1)
    const actual = failed.issues.map(issue => {
      assert.equal(issue.code, code, JSON.stringify(issue))
      assert.equal(issue.ruleId, ruleId)
      return issue.file + ':' + issue.line
    })
    assert.deepEqual(actual.sort(), [...expected].sort())
    assert.deepEqual(run(t, good), { status: 0, issues: [] })
  })
}
rule('E_CLIENT_IMPORT', 'FE-01', {
  [src]: lines("import { x } from '@deepseek-ai/dsh-client-ui'", "export * from '@deepseek-ai/dsh-client-foo'",
    "import('@deepseek-ai/dsh-client-x')", "require('@deepseek-ai/dsh-client-x/y')",
    "import type { T } from '@deepseek-ai/dsh-client-ui'", "import impl = require('@deepseek-ai/dsh-client-x')"),
}, [1, 2, 3, 4, 5, 6].map(n => src + ':' + n), {
  [src]: lines("// import '@deepseek-ai/dsh-client-ui'", `const sample = "require('@deepseek-ai/dsh-client-x')"`,
    "import { Schema } from '@deepseek-ai/schemastery'"),
  [plugin + 'package.json']: '{"dsh":{"client":{"inject":["@deepseek-ai/dsh-client-ui"]}}}',
})
rule('E_UI_LIB', 'FE-02', {
  [src]: lines("import 'antd/dist/x'", "export { Button } from '@mui/material'", "import('@chakra-ui/react')", "require('element-plus')"),
  [plugin + 'package.json']: lines('{', '"dependencies":{"@arco-design/web-react":"1"},',
    '"devDependencies":{"tailwindcss":"1"},', '"peerDependencies":{"antd":"1"}', '}'),
  [css]: '@import "tailwindcss";',
}, [...[1, 2, 3, 4].map(n => src + ':' + n), ...[2, 3, 4].map(n => plugin + 'package.json:' + n), css + ':1'], {
  [src]: `import 'antd-example'; const text = "import('@mui/material')"`,
  [css]: '/* @import "tailwindcss"; */ .widget { color: var(--dsw-alias-label); }',
  [plugin + 'package.json']: '{"description":"uses neither antd nor @mui","dependencies":{"react":"1"}}',
})
const jsx = src + 'x'
rule('E_DOM_MOUNT', 'FE-03', {
  [jsx]: lines('const a = <iframe />', 'const b = <iframe>oops</iframe>', "document.createElement('iframe')",
    'createRoot(document.body!)', 'ReactDOM.render(a, document.body)', 'document.body.appendChild(a)',
    "document.body.insertAdjacentHTML('beforeend', html)", 'const dst = document.body; dst.append(a)'),
}, Array.from({ length: 8 }, (_, i) => jsx + ':' + (i + 1)), {
  [jsx]: lines('const frame = <IframeSettings />', 'createPortal(<Menu />, document.body)',
    'createRoot(slot).render(<Panel />)', "const sample = \"document.createElement('iframe')\"",
    'document.body.appendChild(temp) // allow-dom-mount: removed after copy in finally'),
})
rule('E_UI_CSS', 'FE-04', {
  [css]: lines('.x:hover { color: #fff; }', '.x { background: var(--local, black); }', '.y { border: 1px solid rgba(0,0,0,.2); }',
    '.z { color: light-dark(CanvasText, Canvas); }', '.q { background: hsl(100 0% 0%); }', '.f { color: #010203ff; }',
    '@media (hover: hover), (max-width: 600px) { .x:hover { color: inherit } }',
    '@media not (hover: hover) { .y:hover { color: inherit } }', '.q { color: hsla(0,0%,0%,1); }', '.f { background: white; }'),
}, [1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => css + ':' + n), {
  [css]: lines('/* .x:hover { color: #fff } */', '.q { --local: var(--dsw-alias-key, color-mix(in srgb, CanvasText 20%, transparent)); }',
    '.c { background: transparent; color: currentColor; border: none; fill: inherit; }',
    '@media (hover: hover) and (pointer: fine) { @supports (display: grid) { .c:is(:hover) { color: var(--local) } } }',
    `#abc, [data-label=":hover"] { content: "color:#fff; :hover"; background-image: url("art.svg#fff"); }`,
    '.q { white-space: nowrap; animation-name: black; }'),
  'plugins/novosense-brand/src/tokens.css': ':root { --dsw-alias-brand-primary: #0080ff; }',
  [plugin + 'src/art.svg']: '<svg fill="#fff" />',
  ...Object.fromEntries(Object.entries(goodBundle).map(([file, content]) => [file.replace('novosense-fixture', 'novosense-brand'), content])),
})
const badManifest = lines('{', '"type":"commonjs",', '"engines":{"dsh":"workspace:^1.0.0-alpha.3"},',
  '"dsh":{"bundle":{"patch":"./missing.yml"}},', '"files":[],', '"dependencies":{"cordis":"1"},',
  '"peerDependencies":{"@deepseek-ai/cordis":"1"},','"optionalDependencies":{"cordis":"1"},',
  '"scripts":{"install":"x","postinstall":"x","prepare":"x","preinstall":"x"}', '}')
rule('E_MANIFEST', 'BE-01', {
  ...goodBundle, [bundle + 'package.json']: badManifest,
  [bundle + 'locale/en.json']: '{"title":"en","meta":{"name":"n"}}', [bundle + 'locale/zh.json']: '{"title":"zh","extra":"多余"}',
}, [...[2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 9].map(n => bundle + 'package.json:' + n),
  bundle + 'locale/en.json:1', bundle + 'locale/zh.json:1'], goodBundle)
rule('E_CONFIG_IO', 'BE-02', {
  [src]: lines("import { writeFile as save, rename } from 'node:fs/promises'", "import { join } from 'node:path'",
    "const config = join(home, 'cordis.patch.yml')", "save(config, 'x')",
    'rename(old, `${home}/cordis.patch.yml`)', "require('fs').readFileSync('./cordis.patch.yml')"),
}, [4, 5, 6].map(n => src + ':' + n), {
  [src]: lines("import fs from 'node:fs'", "const docs = 'cordis.patch.yml'", "fs.writeFileSync(log, docs)",
    "ctx.configEditor.edit(ctx.fiber.entry, change)", "other.readFile('cordis.patch.yml')",
    "fs.readFileSync('old-cordis.patch.yml')"),
})
rule('E_SESSION_POLL', 'BE-03', {
  [src]: lines("setInterval(() => fetch('/agent/status'), 500)", "while (live) { await ctx.call('agent/status') }",
    "const check = () => fetch('agent/status');", "window.setInterval(check, 50)"),
}, [1, 2, 3].map(n => src + ':' + n), {
  [src]: lines("ctx.on('turn/end', update); ctx.sessionProjections.register(projection)", "fetch('/agent/status')",
    "setInterval(() => { const example = 'agent/status'; console.log(example) }, 10)",
    "while (live) { fetch('agent/models'); break }"),
})
const script = 'scripts/task.mjs'
const mock = 'scripts/novosense-mock-fasthub'
const patch = 'patches/group/apply.mjs'
rule('E_SILENT_CATCH', 'BE-04', {
  [src]: lines('try { load() } catch {', '  // ignore', '}', 'promise.catch(() => undefined)',
    'promise.catch(function () {})', 'try { io() } catch {} // allow-silent-catch:   '),
  [script]: 'try { check() } catch {}',
  [mock]: 'try { parse() } catch {}',
  [patch]: 'promise.catch(() => {})',
  'scripts/legacy.cjs': 'promise.catch(() => {})',
}, [...[1, 4, 5, 6].map(n => src + ':' + n), script + ':1', mock + ':1', patch + ':1', 'scripts/legacy.cjs:1'], {
  [src]: lines('try { load() } catch { // allow-silent-catch: ENOENT expected', '}',
    'try { load() } catch {', '  // allow-silent-catch: unsupported legacy clipboard', '}',
    'promise.catch(() => undefined) // allow-silent-catch: already reported by writer',
    'promise.catch(() => ({}))', 'try { load() } catch (error) { throw error }'),
  [script]: "const example = 'try {} catch {}'; const re = /catch {}/",
  'scripts/tests/case.test.mjs': 'try {} catch {}', 'patches/brand/test-brand.mjs': 'try {} catch {}',
  [mock]: 'const html = `<script>try {} catch {}</script>`',
})
rule('E_TYPE_ESCAPE', 'BE-05', {
  [src]: lines('const a = value as any', 'const b = <any>value', 'const c = (value as unknown) as Foo',
    '// @ts-ignore', '// @ts-expect-error: no', '/* @ts-nocheck */', '/* eslint-disable-next-line foo */',
    'value as any // allow-type-escape:   '),
}, Array.from({ length: 8 }, (_, i) => src + ':' + (i + 1)), {
  [src]: lines('// allow-type-escape: legacy wire ABI validated by the caller', 'const a = value as unknown as T',
    'value as any // allow-type-escape: external API boundary', 'const b = value as Foo',
    "const text = '// @ts-ignore'; const regex = /eslint-disable/", '// allow-type-escape: pending vendor declarations',
    '// @ts-expect-error vendor declaration', 'call()'),
  [plugin + 'src/tests/unit.ts']: '// @ts-ignore\nvalue as any',
})
rule('E_NFS_WATCH', 'ENV-01', {
  [src]: lines("import * as files from 'node:fs'", "import { watch as observe } from 'fs/promises'", "import monitor from 'chokidar'",
    'files.watch(dir, cb)', 'observe(dir)', 'monitor.watch(dir)', 'monitor.watch(dir, { usePolling: false })'),
  [script]: lines("const { watch: fileChanges } = require('fs')", 'fileChanges(home, callback)'),
}, [...[4, 5, 6, 7].map(n => src + ':' + n), script + ':2'], {
  [src]: lines("import fs from 'node:fs'; import c from 'chokidar'", 'const opts = { usePolling: process.env.NFS === "1" }',
    'c.watch(home, opts)', 'fs.watch(tmp) // allow-nfs-watch: local /tmp only',
    '// allow-nfs-watch: periodic rescan catches missed NFS events', 'fs.watch(home)', 'const other = { watch() {} }; other.watch(home)',
    "function example(fs) { fs.watch('not a filesystem watcher') }", "const docs = 'fs.watch()'"),
})
const shell = 'scripts/run.sh'
rule('E_LD_ISOLATION', 'ENV-02', {
  [shell]: lines('#!/bin/bash', "echo 'unset LD_LIBRARY_PATH'", 'node build.mjs', 'unset LD_LIBRARY_PATH'),
  'scripts/novosense-dsh': 'exec "$BASE/bin/node" start',
  'scripts/novosense-firefox': 'env LANG=C firefox',
  'scripts/helper.sh': 'reply=$(curl "$url")',
  'scripts/local.sh': "cleanup() {\n  unset LD_LIBRARY_PATH\n}\npython3.11 main.py",
}, [shell + ':3', 'scripts/novosense-dsh:1', 'scripts/novosense-firefox:1', 'scripts/helper.sh:1', 'scripts/local.sh:4'], {
  [shell]: lines('#!/bin/bash', 'set -eu', 'unset LD_LIBRARY_PATH LD_PRELOAD', 'pnpm build', 'curl example'),
  'scripts/network.sh': 'env -u LD_LIBRARY_PATH curl "$url"\nLD_LIBRARY_PATH= npm test',
  'scripts/cadence.sh': '# allow-eda-ld-path: Cadence embeds this Python interpreter\npython setup.py',
  'scripts/version-lock.sh': 'curl $url',
  'scripts/eda/other.sh': 'curl $url',
  'scripts/common.sh': '#!/bin/sh\nunset LD_LIBRARY_PATH',
  'scripts/from-common.sh': 'source "$script_dir/common.sh"\nnode task.mjs',
  'scripts/data.sh': lines('cat <<\'EXAMPLE\'', 'python3 script.py', 'EXAMPLE', "echo 'curl && node'", 'printf "%s" pnpm', '# npm test'),
})
test('BE-06 records real waivers once and blocks increases per file, not just in total', t => {
  const baseline = 'scripts/tests/allowances-baseline.json'
  const files = {
    [src]: lines('try {} catch {} // allow-silent-catch: optional lookup', 'value as any // allow-type-escape: external type',
      'document.body.append(el) // allow-dom-mount: clipboard', 'fs.watch(home) // allow-nfs-watch: local path',
      "const fake = '// allow-type-escape: string'"),
    [shell]: lines('unset LD_LIBRARY_PATH', '# allow-eda-ld-path: special interpreter', "echo '# allow-eda-ld-path: example'"),
  }
  const saved = run(t, files, true, ['--write-allowances'])
  assert.deepEqual(saved, { total: 5, byFile: { [src]: 4, [shell]: 1 } })
  assert.equal(run(t, { ...files, [baseline]: JSON.stringify(saved) }).status, 0)
  const reduced = { total: 5, byFile: { [src]: 3, 'scripts/other.sh': 2 } }
  const { issues } = run(t, { ...files, [baseline]: JSON.stringify(reduced) })
  assert.deepEqual(issues.map(issue => [issue.code, issue.ruleId, issue.file, issue.line]), [
    ['E_ALLOWANCE_GROWTH', 'BE-06', src, 4], ['E_ALLOWANCE_GROWTH', 'BE-06', shell, 2],
  ])
  assert.match(issues[0].fix, /GOV-01/)
  assert.equal(run(t, { [src]: 'export {}', [baseline]: JSON.stringify(saved) }).status, 0)
  assert.equal(run(t, { ...files, [baseline]: '{' }).status, 1)
})

test('FE-04 catches a stronger generic focus outline even before a later class reset', t => {
  const reset = '.search-input:focus-visible { outline: none }'
  const ring = '{ outline: 2px solid var(--accent); outline-offset: 1px }'
  const { issues } = run(t, { [css]: lines('.panel button:focus-visible,', '.panel input:focus-visible ' + ring, reset) })
  assert.deepEqual(issues.map(issue => [issue.code, issue.ruleId, issue.line]), [['E_UI_CSS', 'FE-04', 2]])
  assert.match(issues[0].message, /\.panel input:focus-visible.*\.search-input:focus-visible/)
  assert.match(issues[0].fix, /:not\(/)
  assert.equal(run(t, { [css]: lines(reset, '.panel .toolbar :focus-visible ' + ring) }).status, 1)
  assert.equal(run(t, { [css]: lines('.panel input:not(.search-input):focus-visible ' + ring,
    '.panel input:focus-visible:not(.search-input) ' + ring, ':where(.panel) input:focus-visible ' + ring,
    '.panel button:focus-visible ' + ring, '.panel input[type="radio"]:focus-visible ' + ring, '.panel :focus-visible ' + ring,
    '/* .panel input:focus-visible ' + ring + ' */', '.panel input:focus-visible { outline: 0 }', reset) }).status, 0)
  assert.equal(run(t, { [css]: lines('.panel input:focus-visible ' + ring,
    '.search-input:focus-visible { outline: none !important }') }).status, 0)
})

test('manifest identifies missing files, invalid JSON and the exact unmatched leaf keys', t => {
  const { issues } = run(t, {
    [bundle + 'package.json']: JSON.stringify({ ...manifest, engines: { dsh: '^0.2.3' } }),
    [bundle + 'locale/en.json']: 'not json',
  })
  assert.deepEqual(issues.map(i => i.code), Array(4).fill('E_MANIFEST'))
  assert.ok(issues.some(i => i.message.includes('预发布版本')))
  assert.ok(issues.some(i => i.message.includes('dsh.bundle.patch')))
  assert.ok(issues.some(i => i.file.endsWith('/zh.json') && i.message.includes('缺少')))
  const mismatch = run(t, { ...goodBundle, [bundle + 'locale/zh.json']: '{"meta":{"title":"标题","extra":"x"}}' })
  assert.deepEqual(mismatch.issues.map(i => i.message).sort(), ['缺少翻译键：meta.extra', '缺少翻译键：simple'].sort())
})
test('human output identifies the rule and gives a reason, fix and document', t => {
  const { status, stdout } = run(t, { [src]: "\nimport 'antd'" }, false)
  assert.equal(status, 1)
  assert.match(stdout, /\[E_UI_LIB\] plugins\/demo\/src\/index\.ts:2\n  违规：.+\n  原因：.+\n  怎么修：.+\n  规范：docs\/engineering\/frontend\.md §.+FE-02/)
})
test('strings cannot grant an exemption and blank explanations do not count', t => {
  const { issues } = run(t, {
    [src]: lines("const sample = '// allow-type-escape: not a comment'", 'value as any',
      'try {} catch {} // allow-silent-catch:', 'document.body.append(el) // allow-dom-mount:  ',
      'fs.watch(home) // allow-nfs-watch:    '),
    [shell]: "echo '# allow-eda-ld-path: sample'\ncurl example",
  })
  assert.deepEqual(issues.map(i => i.code).sort(), ['E_DOM_MOUNT', 'E_LD_ISOLATION', 'E_NFS_WATCH', 'E_SILENT_CATCH', 'E_TYPE_ESCAPE'])
})
test('analog-canvas iframe exception is scoped strictly to CanvasPanel.tsx', t => {
  const allowedFile = 'plugins/novosense-analog-canvas/src/client/CanvasPanel.tsx'
  const otherFile = 'plugins/novosense-analog-canvas/src/client/OtherPanel.tsx'
  const files = Object.fromEntries(Object.entries(goodBundle).map(([key, value]) => [key.replace('novosense-fixture', 'novosense-analog-canvas'), value]))
  assert.deepEqual(run(t, { ...files, [allowedFile]: 'export const Panel = () => <iframe title="Analog Canvas" />' }).issues, [])
  assert.deepEqual(run(t, { ...files, [otherFile]: 'export const Other = () => <iframe title="Other" />' }).issues.map(i => i.code), ['E_DOM_MOUNT'])
})
test('clipboard exception requires a textarea and cleanup in the audited helper', t => {
  const file = 'plugins/novosense-design-library/src/client/clipboard.ts'
  const files = Object.fromEntries(Object.entries(goodBundle).map(([key, value]) => [key.replace('novosense-fixture', 'novosense-design-library'), value]))
  const body = lines('function copy() {', "  const area = document.createElement('textarea')", '  document.body.appendChild(area)',
    "  try { area.select(); document.execCommand('copy') } finally { area.remove() }", '}')
  assert.deepEqual(run(t, { ...files, [file]: body }), { status: 0, issues: [] })
  for (const broken of [body.replace('textarea', 'div'), body.replace('area.remove()', 'notify()')]) {
    const { issues } = run(t, { ...files, [file]: broken })
    assert.deepEqual(issues.map(i => [i.code, i.line]), [['E_DOM_MOUNT', 3]])
  }
})
test('ordinary render methods, JSX text and watcher option overrides', t => {
  const { issues } = run(t, {
    [jsx]: lines("import observer from 'chokidar'", 'const good = { usePolling: true }',
      "const example = <p>// @ts-ignore</p>", 'table.render(row, document.body)',
      'observer.watch(dir, { ...good, usePolling: false })', 'observer.watch(dir, { usePolling: false, ...good })',
      'process.env.CHOKIDAR_USEPOLLING = "1"', 'observer.watch(dir)', 'process.env.CHOKIDAR_USEPOLLING = "false"', 'observer.watch(dir)'),
  })
  assert.deepEqual(issues.map(i => [i.code, i.line]), [['E_NFS_WATCH', 5], ['E_NFS_WATCH', 10]])
})
test('shell detects a wrapped command and keeps a heredoc from granting an exemption', t => {
  const { issues } = run(t, {
    [shell]: lines('cat <<EOF', '# allow-eda-ld-path: sample documentation', 'unset LD_LIBRARY_PATH', 'EOF',
      'timeout -k 2s 10s "$BASE/bin/node" task.mjs'),
    'scripts/other.sh': 'unset LD_LIBRARY_PATH && exec node task.mjs',
    'scripts/old.sh': 'out=`curl example`',
  })
  assert.deepEqual(issues.map(i => [i.code, i.line]), [['E_LD_ISOLATION', 1], ['E_LD_ISOLATION', 5]])
})

test('E_CLIENT_INJECT FE-05 catches uninjected Cordis client service access across files and scopes without false positives', t => {
  const entry = bundle + 'src/client/index.tsx'
  const helper = bundle + 'src/client/canvas-client.ts'
  const single = 'plugins/novosense-single/'
  const singleBundle = Object.fromEntries(Object.entries(goodBundle).map(([k, v]) => [k.replace('novosense-fixture', 'novosense-single'), v]))
  const singleEntry = single + 'src/client.tsx'

  const bad = {
    ...goodBundle,
    ...singleBundle,
    [entry]: lines(
      "export const inject = ['slots', 'locale', 'theme'] as const",
      'export interface ClientContext {',
      '  connection?: unknown',
      '  slots: { inject(name: string, fn: () => () => void): void }',
      '  locale: unknown',
      '  theme: unknown',
      '  get?(name: string): unknown',
      '  effect(fn: () => () => void): void',
      '  inject(deps: readonly string[], cb: (scope: any) => void): void',
      '}',
      'export function apply(ctx: ClientContext) {',
      '  void ctx.connection',
      '  void ctx?.betterSidebar',
      "  void ctx['layout']",
      '  const { sidebarRight } = ctx',
      '  void (ctx as Record<string, unknown>).connection',
      '  const alias = ctx',
      '  void alias.connection',
      "  ctx.inject(['betterSidebar'], scope => {",
      '    void scope.betterSidebar',
      '    void scope.connection',
      "    scope.inject(['layout'], inner => {",
      '      void inner.betterSidebar',
      '      void inner.layout',
      '      void inner.sidebarRight',
      '    })',
      '    void scope.layout',
      '  })',
      '  void ctx.betterSidebar',
      "  ctx.inject(['betterSidebar'], ctx => {",
      '    void ctx.betterSidebar',
      '    void ctx.layout',
      '  })',
      '  void ctx.betterSidebar',
      '}',
    ),
    [helper]: lines(
      "import type { ClientContext } from './index.tsx'",
      'export class CanvasClient {',
      '  constructor(readonly ctx: ClientContext) {}',
      '  listen() {',
      '    void this.ctx.locale',
      '    return this.ctx.connection',
      '  }',
      '}',
    ),
    [singleEntry]: lines(
      "export const inject = ['slots']",
      'export function apply(ctx: any) {',
      '  void ctx.slots',
      '  void ctx.theme',
      '}',
    ),
  }

  const failed = run(t, bad)
  assert.equal(failed.status, 1)
  const actual = failed.issues.map(issue => {
    assert.equal(issue.code, 'E_CLIENT_INJECT', JSON.stringify(issue))
    assert.equal(issue.ruleId, 'FE-05')
    assert.match(issue.fix, /export const inject/)
    assert.match(issue.fix, /ctx\.inject/)
    assert.match(issue.fix, /ctx\.get/)
    assert.match(issue.doc, /^docs\/engineering\/frontend\.md §/)
    return issue.file + ':' + issue.line
  })
  assert.deepEqual(actual.sort(), [
    entry + ':12',
    entry + ':13',
    entry + ':14',
    entry + ':15',
    entry + ':16',
    entry + ':18',
    entry + ':21',
    entry + ':25',
    entry + ':27',
    entry + ':29',
    entry + ':32',
    entry + ':34',
    helper + ':6',
    singleEntry + ':4',
  ].sort())

  const good = {
    ...goodBundle,
    [entry]: lines(
      "export const inject = ['slots', 'locale', 'theme'] as const",
      'export interface ClientContext {',
      '  connection?: unknown',
      '  slots: { inject(name: string, fn: () => () => void): void }',
      '  locale: unknown',
      '  theme: unknown',
      '  get?(name: string): unknown',
      '  effect(fn: () => () => void): void',
      '  on(event: string, fn: () => void): () => void',
      '  inject?(deps: readonly string[], cb: (scope: ClientContext) => void): void',
      '}',
      'function Panel({ scope }: { scope: { sessionId: string; cwd?: string } }) {',
      '  return scope.sessionId + (scope.cwd ?? "")',
      '}',
      'export function getService(ctx: ClientContext, name: string) {',
      "  if (typeof ctx.get === 'function') return ctx.get(name)",
      '  return (ctx as Record<string, unknown>)[name]',
      '}',
      'export function apply(ctx: ClientContext) {',
      '  // ctx.connection in a comment is ignored',
      '  const plain = { connection: 1 }; void plain.connection',
      "  ctx.slots.inject('main', () => () => {})",
      '  ctx.effect(() => () => {})',
      "  const conn = ctx.get?.('connection')",
      '  void conn; void ctx.locale; void ctx.theme',
      "  ctx.inject?.(['betterSidebar'], s => {",
      '    void s.betterSidebar',
      '    void s.locale',
      '    s.effect(() => () => {})',
      '  })',
      '  return Panel',
      '}',
    ),
    [helper]: lines(
      "import type { ClientContext } from './index.tsx'",
      'export class CanvasClient {',
      '  constructor(readonly ctx: ClientContext) {}',
      '  listen() {',
      "    const conn = this.ctx.get?.('connection')",
      '    return [this.ctx.locale, this.ctx.theme, conn]',
      '  }',
      '}',
    ),
  }
  assert.deepEqual(run(t, good), { status: 0, issues: [] })
})

test('FE-05 覆盖常量键下标、计算解构、跨文件类型别名、外层别名赋值防污染、具名回调与 ctx.runtime', t => {
  const files = {
    ...goodBundle,
    'plugins/novosense-test/src/client/types.ts': lines(
      'export interface ClientContext {',
      '  locale: unknown',
      '  connection?: unknown',
      '  betterSidebar?: unknown',
      '  runtime?: unknown',
      '  inject(deps: string[], fn: (s: ClientContext) => void): void',
      '}',
    ),
    'plugins/novosense-test/src/client/helper.ts': lines(
      "import type { ClientContext as Ctx } from './types'",
      'export function badAlias(c: Ctx) { return c.connection }',
    ),
    'plugins/novosense-test/src/client/index.tsx': lines(
      "import type { ClientContext } from './types'",
      "export const inject = ['locale'] as const",
      'export function apply(ctx: ClientContext) {',
      "  const k = 'connection'",
      '  void ctx[k]',
      '  const { [k]: rpc } = ctx',
      '  void rpc',
      '  let outer = ctx',
      "  ctx.inject(['betterSidebar'], scope => { outer = scope })",
      '  void outer.betterSidebar',
      '  void ctx.runtime',
      '  function onReady(scoped: ClientContext) { return scoped.betterSidebar }',
      "  ctx.inject(['betterSidebar'], onReady)",
      '}',
    ),
  }
  const result = run(t, files)
  const fe05 = result.issues.filter(i => i.code === 'E_CLIENT_INJECT')
  assert.equal(fe05.length, 4, JSON.stringify(fe05))
  assert.ok(fe05.some(i => i.file.endsWith('helper.ts') && i.message.includes('connection')))
  assert.ok(fe05.some(i => i.file.endsWith('index.tsx') && i.message.includes('connection')))
  assert.ok(fe05.some(i => i.file.endsWith('index.tsx') && i.message.includes('betterSidebar')))
  assert.ok(!fe05.some(i => i.message.includes('runtime')))
})
