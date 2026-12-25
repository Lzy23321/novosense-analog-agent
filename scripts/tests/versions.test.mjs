import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { baseDir, lockedValue } from './test-environment.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const plugins = ['brand', 'account-admin', 'design-library', 'skill-hub', 'sim', 'analog-canvas', 'svg-preview', 'feedback'].map(id => `novosense-${id}`);
const runtimeKeys = ['node', 'pnpm', 'dsh', 'python', 'firefox', 'firefoxLang', 'analogCanvas', 'analogCanvasCommit', 'dshGenuiCommit', 'dshGenuiOfflineSha256', 'dshGenuiPatchDir'];

function fixture(context, scripts) {
  const root = mkdtempSync(join(tmpdir(), 'ns-versions-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  for (const file of ['version-lock.sh', ...scripts]) {
    copyFileSync(join(repo, 'scripts', file), join(root, 'scripts', file));
  }
  return root;
}

test('seven local plugin manifests match the DSH and plugin locks', () => {
  const engine = '^' + lockedValue('dsh');
  for (const name of plugins) {
    const pkg = JSON.parse(readFileSync(join(repo, 'plugins', name, 'package.json'), 'utf8'));
    assert.equal(pkg.version, lockedValue(name, 'plugins'), name);
    assert.equal(pkg.engines.dsh, engine, name);
  }
});

test('GenUI lock names the scoped bundle, pinned offline archive and patch builder', () => {
  assert.equal(lockedValue('@changfenhuang/dsh-genui', 'plugins'), '0.18.2');
  assert.match(lockedValue('dshGenuiCommit'), /^[0-9a-f]{40}$/);
  assert.match(lockedValue('dshGenuiOfflineSha256'), /^[0-9a-f]{64}$/);
  assert.ok(lstatSync(join(repo, lockedValue('dshGenuiPatchDir'), 'build-offline-dsh-genui.mjs')).isFile());
});

function checkReleaseVersions(manifest) {
  for (const key of runtimeKeys) {
    const delivered = lockedValue(key, key === 'python' ? 'python' : '', manifest);
    assert.equal(delivered, lockedValue(key), `E_STALE_BASE: 交付清单的 ${key} 与仓库锁定值不同`);
  }
}

test('release rejects a self-consistent runtime upgrade outside the source lock', context => {
  const manifest = join(fixture(context, []), 'versions.lock.yaml');
  const settings = runtimeKeys.filter(key => key !== 'python').map(key => `${key}: "${lockedValue(key)}"`);
  writeFileSync(manifest, [...settings, 'python:', '  python: "3.11.999"'].join('\n'));
  assert.throws(() => checkReleaseVersions(manifest), /E_STALE_BASE: .*python/);
  writeFileSync(manifest, [...settings, 'python:', `  python: "${lockedValue('python')}"`].join('\n')
    .replace(/^analogCanvasCommit: .*$/m, `analogCanvasCommit: "${'0'.repeat(40)}"`));
  assert.throws(() => checkReleaseVersions(manifest), /E_STALE_BASE: .*analogCanvasCommit/);
});

if (process.env.NOVOSENSE_TEST_MODE === 'release') {
  test('release runtime manifest matches the source lock', () => {
    checkReleaseVersions(join(baseDir, 'manifest/versions.lock.yaml'));
  });

  test('release base ships the current launchers, checks and seven rebuilt plugins', () => {
    const stale = file => `E_STALE_BASE: ${file} 与本次构建不同，请重新构建或检查 NOVOSENSE_BASE_DIR`;
    for (const [name, legacy] of [['novalab', 'novosense-dsh'], ['novalab-firefox', 'novosense-firefox']]) {
      const launcher = join(baseDir, 'bin', name);
      const stat = lstatSync(launcher);
      assert.ok(stat.isFile(), stale(name));
      assert.equal(stat.mode & 0o111, 0o111, stale(name));
      assert.equal(readlinkSync(join(baseDir, 'bin', legacy)), name, stale(legacy));
      assert.ok(readFileSync(launcher).equals(readFileSync(join(repo, 'scripts', legacy))), stale(name));
    }
    for (const file of ['scripts/check-env.sh', 'scripts/version-lock.sh']) {
      assert.ok(readFileSync(join(baseDir, file)).equals(readFileSync(join(repo, 'scripts', file.split('/')[1]))), stale(file));
    }
    const offline = join(baseDir, 'plugins-offline');
    execFileSync('sha256sum', ['--check', '--strict', '--quiet', 'SHA256SUMS'], { cwd: offline, timeout: 30000 });
    const installed = JSON.parse(readFileSync(join(offline, 'installed-manifest.json'), 'utf8')).plugins;
    const catalog = JSON.parse(readFileSync(join(offline, 'plugins.json'), 'utf8'));
    assert.equal(installed.length, 12);
    assert.equal(catalog.count, 8);
    assert.deepEqual(catalog.plugins, installed.filter(p => !['dshmarket', 'novosense-account-admin', 'novosense-brand', 'novosense-feedback'].includes(p.name)));
    assert.deepEqual(installed.map(p => p.name).sort(), [
      ...plugins, '@changfenhuang/dsh-genui', 'dshmarket', 'dsh-better-sidebar', 'dsh-context',
    ].sort());
    for (const name of [...plugins, '@changfenhuang/dsh-genui']) {
      const entries = installed.filter(plugin => plugin.name === name);
      assert.equal(entries.length, 1, name);
      const [{ version, tarball }] = entries;
      assert.equal(version, lockedValue(name, 'plugins'), name);
      assert.match(tarball, /^\.\/tarballs\/[\w.-]+\.tgz$/);
      if (name === '@changfenhuang/dsh-genui') {
        const sha = createHash('sha256').update(readFileSync(join(offline, tarball))).digest('hex');
        assert.equal(sha, lockedValue('dshGenuiOfflineSha256'));
        const zhLocale = JSON.parse(execFileSync('tar', ['-xzOf', join(offline, tarball), 'package/locale/zh.json'], { timeout: 10000, encoding: 'utf8' }));
        assert.equal(zhLocale.meta?.title, '动态图表与表单');
        assert.equal(entries[0].description.zh, zhLocale.meta.description);
        assert.equal(entries[0].description.en, 'Offline interactive charts and forms');
        continue;
      }
      if (name === 'novosense-skill-hub') {
        const entries = execFileSync('tar', ['-tzf', join(offline, tarball)], { timeout: 10000, encoding: 'utf8' });
        assert.doesNotMatch(entries, /skills-builtin\/ns-prompt-polish\//);
      }
      for (const file of ['lib/index.js', 'lib/client.js']) {
        const bundled = execFileSync('tar', ['-xzOf', join(offline, tarball), `package/${file}`], { timeout: 10000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
        const fresh = readFileSync(join(repo, 'plugins', name, file), 'utf8');
        const normalize = text => name === 'novosense-design-library' && file === 'lib/client.js'
          ? text.replace(/^(\s*\/\/ \\0clv-css:)\/[^\n]+\/novosense-design-library\/src\/client\/styles\.css\.mjs$/m, '$1styles.css.mjs')
          : text;
        assert.ok(normalize(bundled) === normalize(fresh), stale(`${name}/${file}`));
      }
    }
  });
}

test('offline build uses the source lock, respects CLI versions and rejects ambiguous defaults', context => {
  const root = fixture(context, ['build-base.sh']);
  const source = readFileSync(join(repo, 'config/versions.lock.yaml'), 'utf8');
  const lock = join(root, 'config/versions.lock.yaml');
  mkdirSync(dirname(lock));
  const build = (...flags) => spawnSync('bash', ['scripts/build-base.sh', '--offline', '--skip-python', '--skip-ime', '--skip-firefox', ...flags], {
    cwd: root, encoding: 'utf8', timeout: 10000,
  });
  writeFileSync(lock, source.replace(/^node: .*$/m, 'node: "26.88.7"'));
  assert.match(build().stderr, /Node archive missing .*node-v26\.88\.7-/);
  assert.match(build('--node-version', '26.88.8').stderr, /Node archive missing .*node-v26\.88\.8-/);
  for (const invalid of [source + '\nnode: "26.88.9"\n', source.replace(/^pnpm: .*$/m, ''), source.replace(/^node: .*$/m, 'node: "../bad"')]) {
    writeFileSync(lock, invalid);
    const result = build();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /E_VERSION_LOCK/);
  }
});

test('relocated check-env checks each executable against the delivered manifest without a checkout', context => {
  const root = fixture(context, ['check-env.sh']);
  for (const dir of ['manifest', 'plugins-offline']) mkdirSync(join(root, dir));
  const runtimes = {
    node: ['runtime/node/bin/node', 'v30.0.0'], pnpm: ['runtime/pnpm/bin/pnpm', '12.0.0'],
    dsh: ['dsh/node_modules/.bin/dsh', 'dsh 0.3.0-alpha.1'], python: ['runtime/python/bin/python3', 'Python 3.11.99'],
    firefox: ['runtime/firefox/firefox', 'Mozilla Firefox 177.0esr'],
  };
  const manifest = join(root, 'manifest/versions.lock.yaml');
  const versions = 'node: "30.0.0"\npnpm: "12.0.0"\ndsh: "0.3.0-alpha.1"\npython:\n  enabled: true\n  python: "3.11.99"\nfirefox: "177.0esr"\n';
  writeFileSync(manifest, versions);
  const check = () => spawnSync('bash', ['scripts/check-env.sh', '--json'], { cwd: root, encoding: 'utf8', timeout: 10000 });
  for (const [file, version] of Object.values(runtimes)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
  }
  const valid = check();
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  for (const [key, [file, version]] of Object.entries(runtimes)) {
    const executable = join(root, file);
    writeFileSync(executable, '#!/bin/sh\necho 99.99.99\n');
    const changed = check();
    assert.equal(changed.status, 3, key);
    assert.deepEqual(JSON.parse(changed.stdout).checks.filter(item => item.status === 'fail').map(item => item.name), [`runtime_${key}`]);
    writeFileSync(executable, `#!/bin/sh\necho '${version}'\n`);
  }
  writeFileSync(manifest, versions.replace(/^firefox: .*$/m, ''));
  assert.equal(check().status, 3);
});
