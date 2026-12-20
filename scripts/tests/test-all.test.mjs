import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('test-all checks Python without running it, rebuilds before tests and requires the release base', context => {
  const root = mkdtempSync(join(tmpdir(), 'ns-test-all-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => writeFileSync(join(root, file), content);
  execFileSync('git', ['init', '-q'], { cwd: root, timeout: 5000 });
  for (const dir of ['scripts/tests', 'patches/dsh-branding', 'patches/analog-canvas', 'bin']) mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(new URL('../test-all.sh', import.meta.url), join(root, 'scripts/test-all.sh'));
  for (const plugin of ['brand', 'design-library', 'account-admin', 'skill-hub', 'sim', 'analog-canvas', 'svg-preview', 'prompt-polish']) {
    mkdirSync(join(root, 'plugins/novosense-' + plugin), { recursive: true });
    write('plugins/novosense-' + plugin + '/artifact', 'stale');
  }
  write('bin/pnpm', `#!/bin/bash
case "$1" in
  typecheck) exit 0;;
  build) echo fresh > artifact;;
  test) grep -qx fresh artifact;;
  *) exit 2;;
esac
`);
  chmodSync(join(root, 'bin/pnpm'), 0o700);
  for (const name of ['dsh', 'dshmarket']) write(`patches/dsh-branding/test-${name}-branding.mjs`, '');
  write('patches/analog-canvas/test-analog-canvas-runtime.mjs', '');
  write('scripts/tests/stub.test.mjs', '');
  const run = mode => {
    const result = spawnSync('bash', ['scripts/test-all.sh'], {
      cwd: root, encoding: 'utf8', timeout: 20000,
      env: { HOME: root, PATH: `${root}/bin:${process.env.PATH}`, MODE: mode },
    });
    assert.ifError(result.error);
    return result;
  };
  write('bad input.py', 'def broken(:');
  const invalid = run('dev');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /bad input\.py[\s\S]*SyntaxError/);
  write('bad input.py', 'raise RuntimeError("must not execute")');
  const dev = run('dev');
  assert.equal(dev.status, 0, dev.stderr);
  assert.match(dev.stdout, /SKIPPED.*dsh-context/);
  assert.equal(existsSync(join(root, '__pycache__')), false);
  const release = run('release');
  assert.equal(release.status, 1);
  assert.match(release.stderr, /FAIL.*dsh-context/);
  assert.equal(run('relase').status, 2);
});
