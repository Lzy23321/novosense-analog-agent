import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { entryFrom } from './apply-dsh-branding.mjs'

const npmCache = fileURLToPath(new URL('../../.runtime/cache/npm/', import.meta.url))
const script = fileURLToPath(new URL('./apply-dsh-branding.mjs', import.meta.url))

test('DSH 0.2.3-alpha.3 real artifacts: preflight, apply, syntax, idempotence, and drift', () => {
  const root = mkdtempSync(join(tmpdir(), 'novosense-brand-test-'))
  const read = file => readFileSync(file, 'utf8')
  const extracted = new Set()
  function copy(pkg, asset) {
    const dir = join(root, '@deepseek-ai', pkg)
    if (!extracted.has(pkg)) {
      mkdirSync(dir, { recursive: true })
      const packed = execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--json', '--cache', npmCache,
        '--pack-destination', root, 'https://registry.npmjs.org/@deepseek-ai/' + pkg + '/-/' + pkg + '-0.2.3-alpha.3.tgz'], { encoding: 'utf8', timeout: 30000 })
      const archive = join(root, JSON.parse(packed)[0].filename)
      execFileSync('tar', ['-xzf', archive, '-C', dir, '--strip-components=1'], { timeout: 30000 })
      extracted.add(pkg)
    }
    return join(dir, asset)
  }
  function run(...args) {
    return spawnSync(process.execPath, [script, root, ...args], { encoding: 'utf8', timeout: 45_000 })
  }
  try {
    const index = copy('dsh-web-frontend', 'dist/index.html')
    const targets = [
      ['dsh-client-ui-layout', 'lib/client.js'],
      ['dsh-web-frontend', entryFrom(read(index))],
      ['dsh-client-ui-settings-models', 'lib/client.js'],
      ['dsh-client-remote-connection', 'lib/index.js'],
      ['dsh-client-ui-chat', 'lib/client.js'],
      ['dsh-client-ui-conversation', 'lib/client.js'],
      ['dsh-client-ui-plugin-manager', 'lib/client.js'],
      ['dsh-official-bundles', 'lib/index.js'],
    ]
    const files = targets.map(([pkg, path]) => {
      copy(pkg, 'package.json')
      return copy(pkg, path)
    })
    const originals = files.map(read)
    assert.equal(run('--check').status, 1)
    assert.deepEqual(files.map(read), originals)

    // Drift in the final target must fail before the first target is modified.
    const chat = files[4]
    chmodSync(chat, 0o644)
    writeFileSync(chat, originals[4].replace('function RunningWhaleTail()', 'function ChangedTail()'))
    const rejected = run()
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /Expected one original or branded match/)
    assert.deepEqual(files.slice(0, 4).map(read), originals.slice(0, 4))
    writeFileSync(chat, originals[4])

    const first = run()
    assert.equal(first.status, 0, first.stderr)
    assert.equal(first.stdout.match(/^patched /gm)?.length, 8)
    const branded = files.map(read)
    assert.match(branded[0], /const productTitle=`纳芯智研 · NovaLab`/)
    assert.match(branded[1], /this\.wordmark=di\(fi\.wordmark,"NovaLab"\)/)
    for (const title of ['纳芯智研', 'NovaLab']) {
      assert.ok(branded[2].includes('welcomeTitle:`' + title + '`,welcomeBody:`NOVOSENSE Advanced Lab`'))
    }
    for (const title of ['连接到 纳芯智研', 'Connect to NovaLab']) {
      assert.ok(branded[3].includes('authenticationTitle: "' + title + '"'))
    }
    assert.match(branded[4], /prefers-reduced-motion: no-preference/)
    assert.match(branded[4], /novosense-pulse-dot/)
    assert.equal(branded[4].split('const RunningStatus=')[1], originals[4].split('const RunningStatus=')[1])
    assert.ok(branded[5].includes('"hero.headline":`探寻未见之微`'))
    assert.ok(branded[5].includes('"hero.headline":`Explore the Unseen`'))
    assert.ok(branded[5].includes('false&&(0,react_jsx_runtime.jsx)(`span`,{className:HeroShell_module_css_default.previewBadge,children:t(`hero.preview`)})'))
    for (const core of ['novosense-brand', 'novosense-account-admin', 'dshmarket']) {
      assert.ok(branded[6].includes('`' + core + '`'), 'client HIDDEN_BUNDLES missing ' + core)
      assert.equal(branded[7].split('"' + core + '"').length - 1, 2, 'official bundles missing ' + core)
    }
    for (const file of files) execFileSync(process.execPath, ['--check', file], { timeout: 30_000 })

    const stat = () => files.map(file => statSync(file, { bigint: true }).mtimeNs)
    const times = stat()
    for (const flags of [[], ['--check']]) {
      const again = run(...flags)
      assert.equal(again.status, 0, again.stderr)
      assert.equal(again.stdout.match(/^verified /gm)?.length, 8)
      assert.deepEqual(files.map(read), branded)
      assert.deepEqual(stat(), times)
    }
    // A duplicated branded anchor is also ambiguous.
    chmodSync(files[0], 0o644)
    writeFileSync(files[0], branded[0] + 'const productTitle=`纳芯智研 · NovaLab`;')
    assert.match(run('--check').stderr, /Expected one original or branded match/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('BootPage requires one in-package index module', () => {
  const tag = '<script src="./assets/index-a1.js" type="module"></script>'
  assert.equal(entryFrom(tag), 'dist/assets/index-a1.js')
  for (const invalid of ['', tag + tag, tag.replace('./assets/', '../assets/'), tag.replace('module', 'text/javascript')]) {
    assert.throws(() => entryFrom(invalid), /one DSH module entry/)
  }
})
