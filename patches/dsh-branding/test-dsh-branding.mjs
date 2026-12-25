import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { entryFrom } from './apply-dsh-branding.mjs'

const npmCache = fileURLToPath(new URL('../../.runtime/cache/npm/', import.meta.url))
const script = fileURLToPath(new URL('./apply-dsh-branding.mjs', import.meta.url))

function checkVoiceBundles(source, client) {
  const names = ['EXTENSION_BUNDLES', 'EXPERIMENTAL_BUNDLES']
  if (!client) names.push('OPTIONAL_BUNDLES')
  for (const name of ['HIDDEN_BUNDLES', ...names]) {
    const contents = new RegExp(`const ${name}\\s*=\\s*(?:new Set\\()?\\[([^\\]]*)\\]`).exec(source)?.[1]
    assert.ok(contents, name)
    if (name === 'HIDDEN_BUNDLES') {
      for (const pkg of ['@deepseek-ai/dsh-client-ui-environment', 'novosense-brand', 'novosense-account-admin', 'novosense-feedback', 'dshmarket']) {
        assert.equal(contents.split(pkg).length - 1, 1, name + ': ' + pkg)
      }
    }
    for (const suffix of ['experimental-voice-input-bundle', 'read-aloud-bundle']) {
      const pkg = '@deepseek-ai/dsh-' + suffix
      assert.equal(contents.split(pkg).length - 1, name === 'HIDDEN_BUNDLES' ? 1 : 0, name + ': ' + pkg)
    }
  }
}

function checkFirefoxMenus(menu, model) {
  assert.ok(menu.includes('(0,react.useLayoutEffect)(()=>{if(!open||!portal||anchorRef===void 0){setExternalAnchor(null);return}'))
  assert.ok(menu.includes('element.style.setProperty(`anchor-name`,previous,priority)}},[open,portal,anchorRef,anchorName]);'))
  assert.ok(menu.includes('position-try-fallbacks:--dsh-menu-above, --dsh-menu-wide-below, --dsh-menu-wide-above,'))
  assert.ok(menu.includes('position-try-fallbacks:--dsh-menu-below, --dsh-menu-wide-above, --dsh-menu-wide-below,'))
  assert.ok(model.includes('position-anchor:var(--dsh-model-anchor);position-try-fallbacks:--dsh-model-below, --dsh-model-wide-above, --dsh-model-wide-below, --dsh-model-window;'))
  assert.ok(model.includes('@position-try --dsh-model-below{top:calc(anchor(bottom) + 8px);bottom:12px;align-self:start}'))
  assert.ok(model.includes('@position-try --dsh-model-wide-above{left:12px;right:12px;align-self:end}'))
  assert.ok(model.includes('@position-try --dsh-model-wide-below{left:12px;right:12px;top:calc(anchor(bottom) + 8px);'))
  assert.ok(model.includes('@position-try --dsh-model-window{left:12px;right:12px;top:max(12px, var(--dsh-frame-overlay-top,12px));bottom:12px;'))
}


function checkReviewPermissionGlyphs(source) {
  assert.ok(source.includes('function NovosenseReviewGlyph({ mode, strokeWidth })'))
  for (const [id, mode] of [['review-balanced', 'balanced'], ['review-strict', 'strict']]) {
    assert.ok(source.includes('[`' + id + '`,{menu:(0,react_jsx_runtime.jsx)(NovosenseReviewGlyph,{mode:`' + mode + '`,strokeWidth:1}),trigger:(0,react_jsx_runtime.jsx)(NovosenseReviewGlyph,{mode:`' + mode + '`,strokeWidth:1.3})}]'))
  }
  assert.ok(source.includes("d: 'M8 4.6Q8.6 7.2 11.2 7.8Q8.6 8.4 8 11Q7.4 8.4 4.8 7.8Q7.4 7.2 8 4.6Z'"))
  assert.ok(source.includes("d: 'M6.35 7.2V6.05A1.65 1.65 0 0 1 9.65 6.05V7.2'"))
}

test('DSH 0.2.3-alpha.4 real artifacts: preflight, apply, syntax, idempotence, and drift', () => {
  const root = mkdtempSync(join(tmpdir(), 'novosense-brand-test-'))
  const read = file => readFileSync(file, 'utf8')
  const extracted = new Set()
  function copy(pkg, asset) {
    const dir = join(root, '@deepseek-ai', pkg)
    if (!extracted.has(pkg)) {
      mkdirSync(dir, { recursive: true })
      const packed = execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--json', '--cache', npmCache,
        '--pack-destination', root, 'https://registry.npmjs.org/@deepseek-ai/' + pkg + '/-/' + pkg + '-0.2.3-alpha.4.tgz'], { encoding: 'utf8', timeout: 30000 })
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
      ['dsh-web-app', 'presets/standard.patch.yml'],
      ['dsh-web-app', 'presets/ptc.patch.yml'],
      ['dsh-web-app', 'presets/cordis.patch.yml'],
      ['dsh-client-ui-primitives', 'lib/client.js'],
      ['dsh-client-ui-model-selection', 'lib/client.js'],
      ['dsh-client-ui-permission-presets', 'lib/client.js'],
    ]
    const files = targets.map(([pkg, path]) => {
      copy(pkg, 'package.json')
      return copy(pkg, path)
    })
    const originals = files.map(read)
    assert.equal(run('--check').status, 1)
    assert.deepEqual(files.map(read), originals)

    // Drift in the final target must fail before the first target is modified.
    const permissions = files.at(-1)
    chmodSync(permissions, 0o644)
    writeFileSync(permissions, originals.at(-1).replace('PermissionIconAutoReviewMedium', 'PermissionIconDrifted'))
    const rejected = run()
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /Expected one original or branded match/)
    assert.deepEqual(files.slice(0, -1).map(read), originals.slice(0, -1))
    writeFileSync(permissions, originals.at(-1))

    const first = run()
    assert.equal(first.status, 0, first.stderr)
    assert.equal(first.stdout.match(/^patched /gm)?.length, targets.length)
    const branded = files.map(read)
    assert.match(branded[0], /const productTitle=`纳芯智研 · NovaLab`/)
    assert.match(branded[1], /this\.wordmark=\$e\(he\.wordmark,"NovaLab"\)/)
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
    for (const core of ['novosense-brand', 'novosense-account-admin', 'novosense-feedback', 'dshmarket']) {
      assert.ok(branded[6].includes('`' + core + '`'), 'client HIDDEN_BUNDLES missing ' + core)
      assert.equal(branded[7].split('"' + core + '"').length - 1, 2, 'official bundles missing ' + core)
    }
    checkVoiceBundles(branded[6], true)
    checkVoiceBundles(branded[7], false)
    for (const index of [8, 9, 10]) {
      assert.equal(branded[index], originals[index].replace('          - id: tool-web\n', '          - id: tool-web\n            disabled: true\n'))
    }
    checkFirefoxMenus(branded[11], branded[12])
    checkReviewPermissionGlyphs(branded[13])
    for (const file of files.filter(file => file.endsWith('.js'))) execFileSync(process.execPath, ['--check', file], { timeout: 30_000 })

    const stat = () => files.map(file => statSync(file, { bigint: true }).mtimeNs)
    const times = stat()
    for (const flags of [[], ['--check']]) {
      const again = run(...flags)
      assert.equal(again.status, 0, again.stderr)
      assert.equal(again.stdout.match(/^verified /gm)?.length, targets.length)
      assert.deepEqual(files.map(read), branded)
      assert.deepEqual(stat(), times)
    }
    chmodSync(files[8], 0o644)
    writeFileSync(files[8], originals[8])
    assert.match(run('--check').stderr, /Branding missing: dsh-web-app\/presets\/standard.patch.yml/)
    assert.equal(read(files[8]), originals[8])
    writeFileSync(files[8], branded[8])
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
