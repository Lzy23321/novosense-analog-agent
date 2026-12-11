import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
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

function launcherFixture(t, numericUser = false) {
  const home = temporary(t, path.join(tmpdir(), 'ns-launcher-'));
  const prefix = '/tmp/novosense-analog-agent-';
  let runtime;
  if (numericUser) {
    // A unique ns account at the very top of the default DSH and Bridge ranges.
    runtime = prefix + 'ns' + (randomInt(10_000_000, 90_000_000) * 6000 + 5999);
    fs.mkdirSync(runtime, { mode: 0o700 });
    t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  } else {
    runtime = temporary(t, prefix + 'nsut-');
  }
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

function prepareDsh(base, web = 'env > "$HOME/child.env"\nsleep 0.2') {
  write(path.join(base, 'config/user.env.example'), '');
  write(path.join(base, 'config/workspaces.yaml.example'), '');
  write(path.join(base, 'config/site-models.patch.yml.example'), fs.readFileSync(path.join(repo, 'config/site-models.patch.yml.example')));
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
${web}
`, 0o700);
}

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
  prepareDsh(base);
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

test('launcher flock releases on SIGKILL, rejects a concurrent stop and refuses symlinks', async t => {
  const { base, home, env, runtime } = launcherFixture(t);
  prepareDsh(base);
  const site = path.join(base, 'config/site.env');
  run('mkfifo', [site], env);
  const cli = script('novosense-dsh');
  const lock = path.join(runtime, 'launcher.lock');
  const first = spawn(cli, ['--base', base, 'init'], { env, stdio: 'ignore' });
  const exit = once(first, 'exit');
  try {
    for (let i = 0; i < 200; i++) {
      if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8').trim() === String(first.pid)) break;
      await delay(15);
    }
    assert.equal(fs.readFileSync(lock, 'utf8').trim(), String(first.pid));
    assert.match(run(cli, ['--base', base, 'stop'], env, 4).stderr, /另一个启动器/);
  } finally {
    first.kill('SIGKILL');
    await exit;
  }
  fs.unlinkSync(site);
  run(cli, ['--base', base, 'init'], env);
  run(cli, ['--base', base, 'stop'], env);
  assert.equal(fs.statSync(lock).mode & 0o777, 0o600);

  const target = path.join(home, 'untouched');
  write(target, 'original');
  fs.unlinkSync(lock);
  fs.symlinkSync(target, lock);
  run(cli, ['--base', base, 'stop'], env, 3);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
});

test('site and personal locale/picker settings reach DSH; only the default gateway patch is rendered', t => {
  const { base, home, env, runtime } = launcherFixture(t);
  const cli = script('novosense-dsh');
  const flags = ['--base', base, 'start', '--foreground', '--workspace', home];
  const user = path.join(home, '.novosense-analog-agent/user.env');
  const locale = path.join(home, '.novosense-analog-agent/dsh/profiles/web/cordis.patch.yml');
  const gateway = 'http://localhost:8088/dev&a';
  prepareDsh(base, 'printf "%s\\n" "$@" > "$HOME/web.args"\nenv > "$HOME/child.env"\nsleep 0.1');
  write(locale, '[]\n');
  write(path.join(base, 'config/site.env'), [
    'NOVOSENSE_DEFAULT_LOCALE=zh',
    'NOVOSENSE_ALLOW_NATIVE_PICKER=true',
    'NOVOSENSE_FASTHUB_URL=' + gateway + '/',
    'NOVOSENSE_SIM_SCRATCH=' + path.join(home, 'scratch'),
  ].join('\n'));
  write(user, 'NOVOSENSE_DEFAULT_LOCALE=en\nNOVOSENSE_ALLOW_NATIVE_PICKER=""\n');
  const template = path.join(base, 'config/site-models.patch.yml.example');
  const original = fs.readFileSync(template, 'utf8');
  run(cli, flags, { ...env, DISPLAY: ':17' });
  const childEnv = () => fs.readFileSync(path.join(home, 'child.env'), 'utf8').split('\n');
  const args = () => fs.readFileSync(path.join(home, 'web.args'), 'utf8').trim().split('\n');
  assert.ok(childEnv().includes('DISPLAY=:17'));
  assert.ok(childEnv().includes('NOVOSENSE_DEFAULT_LOCALE=en'));
  assert.ok(childEnv().includes('NOVOSENSE_ALLOW_NATIVE_PICKER=true'));
  assert.match(fs.readFileSync(locale, 'utf8'), /preference: "en"/);
  const rendered = path.join(runtime, 'site-models.patch.yml');
  assert.equal(args()[args().indexOf('--patch') + 1], rendered);
  assert.equal(fs.statSync(rendered).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(rendered, 'utf8'), original.replaceAll('http://192.168.6.44:8080', gateway));
  assert.equal(fs.readFileSync(template, 'utf8'), original);

  const custom = path.join(home, 'custom.yml');
  write(custom, original);
  write(user, 'NOVOSENSE_ALLOW_NATIVE_PICKER=false\nNOVOSENSE_SITE_MODELS_PATCH=' + custom + '\n');
  run(cli, flags, { ...env, DISPLAY: ':17' });
  assert.ok(childEnv().includes('NOVOSENSE_DEFAULT_LOCALE=zh'));
  assert.ok(!childEnv().some(line => line.startsWith('DISPLAY=')));
  assert.equal(args()[args().indexOf('--patch') + 1], custom);
  assert.equal(fs.readFileSync(custom, 'utf8'), original);
});

async function unusedDshPair() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const base = randomInt(16000, 21999);
    const probes = [];
    try {
      for (const port of [base, base + 1]) {
        const server = net.createServer();
        probes.push(server);
        server.listen(port, '127.0.0.1');
        await once(server, 'listening');
      }
      return base;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    } finally {
      await Promise.all(probes.filter(server => server.listening).map(server =>
        new Promise(resolve => server.close(resolve))));
    }
  }
  throw new Error('Unable to reserve adjacent DSH test ports');
}

test('DSH retries bind collisions inside its own range; pinned ports and invalid ranges fail', async t => {
  const { base, home, env, runtime } = launcherFixture(t, true);
  const cli = script('novosense-dsh');
  prepareDsh(base, 'exec node "$HOME/service.cjs" "$0" "$@"');
  env.NOVOSENSE_SIM_SCRATCH = path.join(home, 'scratch');
  const flags = ['--base', base];
  const attempts = path.join(home, 'ports');
  const collide = path.join(home, 'collide');
  write(path.join(home, 'service.cjs'), `
const fs = require('node:fs'), http = require('node:http');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const home = process.env.HOME;
fs.appendFileSync(home + '/ports', port + '\\n');
const listen = () => http.createServer((req, res) => res.end('ready')).listen(port, '127.0.0.1',
  () => console.log('dsh web: http://127.0.0.1:' + port + '/'));
if (fs.existsSync(home + '/collide')) {
  if (fs.readFileSync(home + '/collide', 'utf8') === 'once') fs.unlinkSync(home + '/collide');
  require('node:net').createServer().listen(port, '127.0.0.1', listen);
} else listen();
`);
  // Use a small private segment so concurrent test runs can also verify wraparound.
  const low = await unusedDshPair();
  const high = low + 1;
  env.NOVOSENSE_PORT_BASE = String(low);
  env.NOVOSENSE_PORT_SPAN = '2';
  write(collide, 'once');
  try {
    run(cli, [...flags, 'start'], env);
    const ports = fs.readFileSync(attempts, 'utf8').trim().split('\n').map(Number);
    assert.deepEqual(ports, [high, low]);
    const status = JSON.parse(run(cli, [...flags, 'status', '--json'], env).stdout);
    assert.ok(status.healthy);
    assert.equal(status.port, low);
    assert.equal(status.bridge_port, 31999);
    const inode = fs.statSync(path.join(runtime, 'launcher.lock')).ino;
    write(path.join(base, 'bin/novosense-firefox'), '#!/bin/sh\necho opened > "$HOME/opened"\n', 0o700);
    run(cli, [...flags, 'open'], env);
    assert.ok(fs.existsSync(path.join(home, 'opened')));
    run(cli, [...flags, 'restart'], env);
    assert.equal(fs.statSync(path.join(runtime, 'launcher.lock')).ino, inode);
  } finally {
    run(cli, [...flags, 'stop'], env);
  }

  write(attempts, '');
  write(collide, 'always');
  run(cli, [...flags, 'start', '--port', String(high)], env, 4);
  assert.equal(fs.readFileSync(attempts, 'utf8'), String(high) + '\n');
  write(attempts, '');
  run(cli, [...flags, 'start', '--foreground'], env, 4);
  assert.equal(fs.readFileSync(attempts, 'utf8').trim().split('\n').length, 5);
  assert.ok(!fs.existsSync(path.join(runtime, 'dsh.pid')));
  for (const port of ['1023', '32768']) {
    run(cli, [...flags, 'start', '--port', port], env, 2);
    run(cli, [...flags, 'status', '--json'], { ...env, RB_PORT_OVERRIDE: port }, 2);
  }
  run(cli, [...flags, 'start'], { ...env, NOVOSENSE_PORT_BASE: '21999', NOVOSENSE_PORT_SPAN: '2' }, 2);
  run(cli, [...flags, 'status', '--json'], { ...env, NOVOSENSE_BRIDGE_PORT_BASE: '25999' }, 2);
});
