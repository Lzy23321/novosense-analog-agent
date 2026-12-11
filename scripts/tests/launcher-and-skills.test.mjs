import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const script = name => path.join(repo, 'scripts', name);

function temporary(t, prefix) {
  const dir = fs.mkdtempSync(prefix);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, { mode });
}

function run(bin, args, env, expectedStatus = 0) {
  const result = spawnSync(bin, args, { env, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, expectedStatus, result.stderr);
  return result;
}

function launcherFixture(t) {
  const home = temporary(t, path.join(tmpdir(), 'ns-launcher-'));
  const prefix = '/tmp/novosense-analog-agent-';
  const runtime = temporary(t, prefix + 'nsut-');
  const base = path.join(home, 'base');
  const bin = path.join(home, 'bin');
  // Only the username is synthetic. Ownership checks still use the real UID.
  write(path.join(bin, 'id'), `#!/bin/sh
if [ "$1" = -un ]; then echo "${runtime.slice(prefix.length)}"; else exec /usr/bin/id "$@"; fi
`, 0o700);
  const env = { HOME: home, PATH: bin + ':' + process.env.PATH, LANG: 'C.UTF-8' };
  return { base, bin, env, home, runtime };
}

test('Firefox dry-run and launches use the local profile and a private, temporary login page', t => {
  const { home, base, bin, env, runtime } = launcherFixture(t);
  const firefox = path.join(bin, 'firefox');
  const url = 'http://127.0.0.1:8123/?page=one&token=fixture-secret&value="</script>';
  const query = path.join(home, 'url');
  write(query, url + '\n');
  write(path.join(base, 'bin/novosense-dsh'), `#!/bin/sh
touch "$HOME/looked-up"
cat "$HOME/url"
`, 0o700);
  // The browser double doesn't need an X server.
  write(path.join(bin, 'python3.11'), '#!/bin/sh\nexit 0\n', 0o700);
  write(firefox, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const pages = args.filter(a => a.startsWith('file:')).map(a => {
  const file = require('node:url').fileURLToPath(a);
  return { file, mode: fs.statSync(file).mode & 0o777, html: fs.readFileSync(file, 'utf8') };
});
console.log(JSON.stringify({ args, pages }));
process.exitCode = Number(process.env.FF_STATUS || 0);
`, 0o700);
  const cli = script('novosense-firefox');
  const flags = ['--base', base, '--firefox', firefox];
  const profile = path.join(runtime, 'firefox-profile');
  fs.chmodSync(runtime, 0o750);
  const dry = run(cli, [...flags, '--dry-run', '--dsh', url], env).stdout;
  assert.ok(dry.includes('FIREFOX_PROFILE_DIR=' + profile + '\n'));
  assert.match(dry, /^FIREFOX: .*file:\/\//m);
  assert.doesNotMatch(dry, /token=|fixture-secret/);
  assert.equal(fs.existsSync(path.join(home, 'looked-up')), false);
  assert.deepEqual(fs.readdirSync(runtime), []);
  assert.equal(fs.statSync(runtime).mode & 0o777, 0o750);

  const legacy = path.join(home, 'legacy');
  write(path.join(legacy, 'im-ibus.so'), '');
  const override = path.join(home, 'custom profile');
  for (const options of [
    { args: [], urls: [url], profile },
    { args: ['--ime-dir', legacy, '--profile', override, '--dsh', 'https://example.invalid/?token=second'], urls: ['https://example.invalid/?token=second', url], profile: override },
  ]) {
    const result = run(cli, [...flags, ...options.args], { ...env, DISPLAY: ':0', FF_STATUS: '7' }, 7);
    const { args, pages } = JSON.parse(result.stdout);
    assert.deepEqual(args.slice(0, 3), ['--no-remote', '--profile', options.profile]);
    assert.doesNotMatch(JSON.stringify(args), /token=|fixture-secret/);
    assert.equal(pages.length, options.urls.length);
    for (const [i, { file, mode, html }] of pages.entries()) {
      assert.equal(mode, 0o600);
      assert.equal(path.dirname(file), runtime);
      assert.equal(fs.existsSync(file), false, 'launcher must remove redirect on Firefox exit');
      const meta = html.match(/<meta http-equiv="refresh" content="0; url=([^"]+)">/)[1];
      const decoded = meta.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
      assert.equal(decoded, options.urls[i]);
      const js = html.match(/<script>window\.location\.replace\(([^<]+)\);<\/script>/)[1];
      assert.equal(JSON.parse(js), options.urls[i]);
    }
    assert.equal(fs.statSync(options.profile).mode & 0o777, 0o700);
    assert.equal(fs.statSync(runtime).mode & 0o777, 0o700);
  }

  const target = path.join(home, 'untouched');
  write(target, 'original');
  const rejected = run('bash', ['-c', 'ln -s "$TARGET" "$RUN/open-dsh-$$.html" && exec "$@"', 'bash', cli, ...flags, '--dsh'],
    { ...env, DISPLAY: ':0', TARGET: target, RUN: runtime }, 3);
  assert.match(rejected.stderr, /无法创建私有登录跳转文件/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
});

test('DSH foreground child inherits site limits and scratch, and resolves bundled or configured skills', t => {
  const { home, base, bin, env } = launcherFixture(t);
  // Keep even a regressed launcher from changing the host /tmp when tests run as root.
  write(path.join(bin, 'chmod'), '#!/bin/bash\nfor arg in "$@"; do [[ $arg != /tmp ]] || exit 42; done\nexec /usr/bin/chmod "$@"\n', 0o700);
  const scratch = temporary(t, '/tmp/ns_ut_sim_');
  const keys = ['NOVOSENSE_SIM_SCRATCH', 'NOVOSENSE_OCEAN_IDLE_TTL_SEC', 'NOVOSENSE_SPECTRE_MAX_CONCURRENCY', 'NOVOSENSE_SPECTRE_MAX_TIMEOUT_SEC'];
  const values = [scratch, '300', '8', '0'];
  const site = keys.map((key, i) => key + '="' + values[i] + '"').join('\n');
  const sitePath = path.join(base, 'config/site.env');
  write(sitePath, site + '\n');
  write(path.join(home, '.novosense-analog-agent/user.env'), [...keys, 'NOVOSENSE_SHARED_SKILLS_DIR'].map(key => key + '=""').join('\n'));
  write(path.join(base, 'config/workspaces.yaml.example'), '');
  write(path.join(base, 'config/site-models.patch.yml.example'), '[]');
  write(path.join(base, 'config/dsh-market-policy.json.template'), '{}');
  fs.mkdirSync(path.join(base, 'runtime/node/bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(base, 'runtime/node/bin/node'));
  write(path.join(base, 'runtime/pnpm/bin/pnpm'), '#!/bin/sh\nexit 0\n', 0o700);
  const bundles = ['dsh-better-sidebar', 'dshmarket', 'novosense-design-library', 'novosense-brand', 'novosense-account-admin', 'novosense-skill-hub', 'novosense-sim', 'dsh-context'];
  const plugins = bundles.map(name => ({ name, version: '1', tarball: './tarballs/' + name + '.tgz' }));
  for (const { tarball } of plugins) write(path.join(base, 'plugins-offline', tarball), '');
  write(path.join(base, 'plugins-offline/installed-manifest.json'), JSON.stringify({ plugins }));
  write(path.join(base, 'plugins-offline/SHA256SUMS'), '');
  write(path.join(base, 'dsh/node_modules/.bin/dsh'), `#!/bin/bash
if [[ $1 == plugin ]]; then mkdir -p "$DSH_HOME/profiles/web"; exit; fi
if [[ " $* " == *" --dump-config "* ]]; then echo 'better-sidebar dsh-market ${bundles.join(' ')}'; exit; fi
env > "$HOME/child.env"
sleep 0.2
`, 0o700);

  const defaults = path.join(base, 'skills-default');
  fs.mkdirSync(path.join(defaults, 'current'), { recursive: true });
  for (const shared of [defaults, path.join(home, 'admin-skills')]) {
    if (shared !== defaults) write(sitePath, site + '\nNOVOSENSE_SHARED_SKILLS_DIR="' + shared + '"\n');
    const launchEnv = shared === defaults ? env : { ...env, NOVOSENSE_SHARED_SKILLS_DIR: '' };
    run(script('novosense-dsh'), ['--base', base, 'start', '--foreground', '--workspace', home], launchEnv);
    const lines = fs.readFileSync(path.join(home, 'child.env'), 'utf8').split('\n');
    for (const [i, key] of keys.entries()) assert.ok(lines.includes(key + '=' + values[i]), key);
    assert.ok(lines.includes('NOVOSENSE_SHARED_SKILLS_DIR=' + shared));
    assert.ok(lines.includes('VB_CACHE_DIR=' + path.join(scratch, 'vb-cache')));
    for (const dir of [scratch, path.join(scratch, 'vb-cache')]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
});

test('dsh-context verifies identical pinned bytes on cache hits and npm fetches before extraction', t => {
  const dir = temporary(t, path.join(tmpdir(), 'ns-upstream-'));
  const name = 'dsh-context-0.90.1.tgz';
  const source = path.join(repo, 'upstream/dsh-context-cache', name);
  const cache = path.join(dir, 'cache');
  const cached = path.join(cache, name);
  const bad = path.join(dir, 'tampered.tgz');
  const output = path.join(dir, 'offline.tgz');
  const original = fs.readFileSync(source);
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 1;
  write(bad, changed);
  write(cached, original);
  const localBase = path.join(repo, '.runtime/base-dist');
  const base = process.env.NOVOSENSE_BASE_DIR || (fs.existsSync(localBase) ? localBase : '/var/tmp/novosense-analog-agent-base');
  const args = [path.join(repo, 'patches/dsh-context/build-offline-dsh-context.mjs'), '--cache-dir', cache, '--base-dsh-dir', path.join(base, 'dsh'), '--out', output];
  write(path.join(dir, 'npm'), `#!/bin/bash
echo "npm pack stdout"
cp -- "$PACK_FIXTURE" "\${@: -1}/${name}"
`, 0o700);
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH, PACK_FIXTURE: source };
  assert.equal(JSON.parse(run(process.execPath, args, env).stdout).upstreamSource, 'cache');
  fs.unlinkSync(output);
  write(cached, changed);
  assert.match(run(process.execPath, args, env, 1).stderr, /Upstream SHA-256 mismatch/);
  assert.equal(fs.existsSync(output), false);
  fs.unlinkSync(cached);
  assert.match(run(process.execPath, args, { ...env, PACK_FIXTURE: bad }, 1).stderr, /Upstream SHA-256 mismatch/);
  assert.deepEqual(fs.readdirSync(cache), []);
  const fetched = run(process.execPath, args, env);
  assert.match(fetched.stderr, /\[build\] Upstream cache miss/);
  assert.equal(JSON.parse(fetched.stdout).upstreamSource, 'npm-fetch');
  assert.deepEqual(fs.readFileSync(cached), original);
});
