import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { baseDir, hasFixtures, lockedValue } from './test-environment.mjs';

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
  const prefix = '/tmp/novalab-';
  let runtime;
  if (numericUser) {
    // A unique ns account at the very top of the default DSH and Bridge ranges.
    runtime = prefix + 'ns' + (randomInt(10_000_000, 90_000_000) * 6000 + 5999);
    fs.mkdirSync(runtime, { mode: 0o700 });
    t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  } else {
    runtime = temporary(t, prefix + 'ns.ut-');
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

test('NovaLab aliases preserve help, status and Firefox paths for dotted usernames', t => {
  const { base, env, runtime } = launcherFixture(t);
  for (const [name, oldName] of [['novalab', 'novosense-dsh'], ['novalab-firefox', 'novosense-firefox']]) {
    assert.equal(fs.readlinkSync(script(name)), oldName);
    assert.ok(fs.lstatSync(script(oldName)).isFile());
    const help = run(script(name), ['--help'], env).stdout;
    assert.ok(help.startsWith('用法：' + name + ' '));
    assert.equal(help, run(script(oldName), ['--help'], env).stdout);
  }
  const status = name => run(script(name), ['--base', base, 'status', '--json'], env, 1).stdout;
  const report = status('novalab');
  assert.equal(report, status('novosense-dsh'));
  assert.equal(JSON.parse(report).runtime_dir, runtime);
  const dry = name => run(script(name), ['--base', base, '--firefox', '/bin/true', '--dry-run'], env).stdout;
  const preview = dry('novalab-firefox');
  assert.equal(preview, dry('novosense-firefox'));
  assert.ok(preview.includes('FIREFOX_PROFILE_DIR=' + runtime + '/firefox-profile'));
});

const proxyPrefs = [
  '// BEGIN novosense-firefox-proxy',
  'user_pref("network.proxy.type", 0);',
  '// END novosense-firefox-proxy', '',
].join('\n');

test('Firefox isolates dconf and XDG on local storage and only manages its own direct proxy preference', t => {
  const { home, base, bin, env, runtime } = launcherFixture(t);
  const firefox = path.join(bin, 'firefox');
  const profile = path.join(home, 'profile');
  const xdg = path.join(runtime, 'firefox-xdg');
  const prefs = path.join(profile, 'user.js');
  const custom = 'user_pref("network.proxy.type", 5);\nuser_pref("custom.keep", true);\n';
  write(prefs, custom);
  write(firefox, `#!${process.execPath}
const fs = require('node:fs');
const { GSETTINGS_BACKEND, XDG_CONFIG_HOME, XDG_CACHE_HOME } = process.env;
console.log(JSON.stringify({
  env: [GSETTINGS_BACKEND, XDG_CONFIG_HOME, XDG_CACHE_HOME],
  prefs: fs.readFileSync(process.argv[process.argv.indexOf('--profile') + 1] + '/user.js', 'utf8'),
}));
`, 0o700);
  const cli = script('novalab-firefox');
  const flags = ['--base', base, '--system-ime', '--firefox', firefox, '--profile', profile, '--headless'];
  const dry = run(cli, [...flags, '--dry-run'], env).stdout;
  assert.ok(dry.includes('FIREFOX_ENV GSETTINGS_BACKEND=memory\n'));
  assert.ok(dry.includes('FIREFOX_ENV XDG_CONFIG_HOME=' + xdg + '/config\n'));
  assert.ok(dry.includes('FIREFOX_ENV XDG_CACHE_HOME=' + xdg + '/cache\n'));
  assert.equal(fs.existsSync(xdg), false);
  assert.equal(fs.readFileSync(prefs, 'utf8'), custom);
  for (const setting of [undefined, '0', '1']) {
    const launched = JSON.parse(run(cli, flags, {
      ...env, NOVOSENSE_FIREFOX_USE_SYSTEM_PROXY: setting, GSETTINGS_BACKEND: 'dconf',
      XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    }).stdout);
    assert.deepEqual(launched.env, ['memory', xdg + '/config', xdg + '/cache']);
    assert.equal(launched.prefs, setting === '1' ? custom : custom + proxyPrefs);
    assert.equal(fs.statSync(prefs).mode & 0o777, 0o600);
    for (const dir of [xdg, xdg + '/config', xdg + '/cache']) {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
  }
  fs.rmdirSync(xdg + '/cache');
  fs.symlinkSync(home, xdg + '/cache');
  assert.match(run(cli, flags, env, 3).stderr, /拒绝软链目录/);
});

test('Firefox dry-run and launches use private user.js startup prefs and scrub tokens on exit', t => {
  const { home, base, bin, env, runtime } = launcherFixture(t);
  const firefox = path.join(bin, 'firefox');
  const url = 'http://127.0.0.1:8123/?page=one&token=fixture-secret&pipe=a|b';
  const query = path.join(home, 'url');
  write(query, url + '\n');
  write(path.join(base, 'bin/novosense-dsh'), '#!/bin/sh\nexit 1\n', 0o700);
  write(path.join(base, 'bin/novalab'), `#!/bin/sh
touch "$HOME/looked-up"
cat "$HOME/url"
`, 0o700);
  fs.mkdirSync(path.join(base, 'runtime/node/bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(base, 'runtime/node/bin/node'));
  // The browser double doesn't need an X server.
  write(path.join(bin, 'python3.11'), '#!/bin/sh\nexit 0\n', 0o700);
  write(firefox, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const profIdx = args.indexOf('--profile');
const profileDir = profIdx >= 0 ? args[profIdx + 1] : '';
const userJsPath = path.join(profileDir, 'user.js');
const userJs = fs.existsSync(userJsPath)
  ? { mode: fs.statSync(userJsPath).mode & 0o777, text: fs.readFileSync(userJsPath, 'utf8') }
  : null;
// Simulate Firefox persisting user.js preferences into prefs.js before exit.
if (userJs) {
  const match = userJs.text.match(/user_pref\("browser\.startup\.homepage", (".*")\);/);
  fs.writeFileSync(
    path.join(profileDir, 'prefs.js'),
    ['user_pref("intl.locale.requested", "zh-CN");', ...(match ? [match[0]] : []), ''].join(String.fromCharCode(10)),
    { mode: 0o600 },
  );
}
console.log(JSON.stringify({ args, userJs }));
process.exitCode = Number(process.env.FF_STATUS || 0);
`, 0o700);
  const cli = script('novalab-firefox');
  const flags = ['--base', base, '--firefox', firefox];
  const profile = path.join(runtime, 'firefox-profile');
  fs.chmodSync(runtime, 0o750);
  const dry = run(cli, [...flags, '--dry-run', '--dsh', url], env).stdout;
  assert.ok(dry.includes('FIREFOX_PROFILE_DIR=' + profile + '\n'));
  assert.ok(dry.includes('FIREFOX_LOGIN_PREFS=' + path.join(profile, 'user.js') + '\n'));
  assert.doesNotMatch(dry, /token=|fixture-secret|file:\/\//);
  assert.equal(fs.existsSync(path.join(home, 'looked-up')), false);
  assert.deepEqual(fs.readdirSync(runtime), []);
  assert.equal(fs.statSync(runtime).mode & 0o777, 0o750);

  const legacy = path.join(home, 'legacy');
  write(path.join(legacy, 'im-ibus.so'), '');
  const override = path.join(home, 'custom profile');
  write(path.join(override, 'user.js'), 'user_pref("custom.keep", true);\n', 0o600);
  for (const options of [
    { args: [], urls: [url], profile, keepCustom: false },
    {
      args: ['--ime-dir', legacy, '--profile', override, '--dsh', 'https://example.invalid/?token=second', 'http://127.0.0.1:9999/plain'],
      urls: ['https://example.invalid/?token=second', 'http://127.0.0.1:9999/plain', url],
      profile: override,
      keepCustom: true,
    },
  ]) {
    // Exercise a rollback base with just the legacy command on the second launch.
    if (options.keepCustom) fs.renameSync(path.join(base, 'bin/novalab'), path.join(base, 'bin/novosense-dsh'));
    const result = run(cli, [...flags, ...options.args], { ...env, DISPLAY: ':0', FF_STATUS: '7' }, 7);
    const { args, userJs } = JSON.parse(result.stdout);
    assert.deepEqual(args, ['--no-remote', '--profile', options.profile]);
    assert.doesNotMatch(JSON.stringify(args), /token=|fixture-secret/);
    assert.ok(userJs, 'user.js must exist while Firefox is running');
    assert.equal(userJs.mode, 0o600);
    const hp = userJs.text.match(/user_pref\("browser\.startup\.homepage", (".*")\);/);
    assert.ok(hp);
    const expectedHomepage = options.urls.map(u => u.replaceAll('|', '%7C')).join('|');
    assert.equal(JSON.parse(hp[1]), expectedHomepage);
    assert.match(userJs.text, /user_pref\("browser\.startup\.page", 1\);/);
    assert.match(userJs.text, /user_pref\("browser\.sessionstore\.resume_from_crash", false\);/);

    const userJsPath = path.join(options.profile, 'user.js');
    const original = options.keepCustom ? 'user_pref("custom.keep", true);\n' : '';
    assert.equal(fs.readFileSync(userJsPath, 'utf8'), original + proxyPrefs);
    const prefsText = fs.readFileSync(path.join(options.profile, 'prefs.js'), 'utf8');
    assert.match(prefsText, /intl\.locale\.requested/);
    assert.doesNotMatch(prefsText, /token=|fixture-secret/);
    assert.equal(fs.statSync(options.profile).mode & 0o777, 0o700);
    assert.equal(fs.statSync(runtime).mode & 0o777, 0o700);
  }

  const target = path.join(home, 'untouched');
  write(target, 'original');
  fs.rmSync(path.join(profile, 'user.js'), { force: true });
  fs.symlinkSync(target, path.join(profile, 'user.js'));
  const rejected = run(cli, [...flags, '--dsh'], { ...env, DISPLAY: ':0' }, 3);
  assert.match(rejected.stderr, /拒绝软链配置文件/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
});

test('Real bundled Firefox preserves SameSite=Strict cookie on first DSH login without CLI token', async t => {
  const bundled = path.join(baseDir, 'runtime/firefox/firefox');
  if (!hasFixtures(t, bundled)) return;

  const { home, base, bin, env, runtime } = launcherFixture(t);
  fs.mkdirSync(path.join(base, 'runtime/node/bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(base, 'runtime/node/bin/node'));
  write(path.join(bin, 'python3.11'), '#!/bin/sh\nexit 0\n', 0o700);
  const hits = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const cookie = req.headers.cookie || '';
    if (u.pathname !== '/favicon.ico') hits.push({ url: req.url, cookie });
    if (u.searchParams.get('token') === 'real-ff-samesite-secret') {
      res.writeHead(303, {
        Location: './',
        'Set-Cookie': 'dsh-auth=ok; Max-Age=3600; Path=/; HttpOnly; SameSite=Strict',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      res.end();
      return;
    }
    res.writeHead(cookie.includes('dsh-auth=ok') ? 200 : 401, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(cookie.includes('dsh-auth=ok') ? '<h1>OK</h1>' : '<h1>401</h1>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const port = server.address().port;
  const loginUrl = `http://127.0.0.1:${port}/?token=real-ff-samesite-secret`;
  write(path.join(base, 'bin/novalab'), `#!/bin/sh\necho '${loginUrl}'\n`, 0o700);

  const child = spawn(script('novalab-firefox'), [
    '--base', base, '--firefox', bundled, '--system-ime', '--dsh', '--headless',
  ], { env: { ...env, DISPLAY: ':0' }, stdio: 'pipe' });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });

  const deadline = Date.now() + 12_000;
  while (
    Date.now() < deadline
    && child.exitCode === null
    && child.signalCode === null
    && !hits.some(h => h.url === '/' && h.cookie.includes('dsh-auth=ok'))
  ) {
    await new Promise(r => setTimeout(r, 150));
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    await once(child, 'exit');
  }

  assert.ok(hits.some(h => h.url === '/?token=real-ff-samesite-secret'), stderr || JSON.stringify(hits));
  const rootHit = hits.find(h => h.url === '/');
  assert.ok(rootHit, JSON.stringify(hits));
  assert.match(rootHit.cookie, /dsh-auth=ok/, 'SameSite=Strict cookie must be sent on the initial 303 redirect');

  const profile = path.join(runtime, 'firefox-profile');
  assert.equal(fs.readFileSync(path.join(profile, 'user.js'), 'utf8'), proxyPrefs, 'only proxy prefs may remain after login');
  const prefsPath = path.join(profile, 'prefs.js');
  if (fs.existsSync(prefsPath)) {
    assert.doesNotMatch(fs.readFileSync(prefsPath, 'utf8'), /real-ff-samesite-secret/);
  }
});

function prepareDsh(base, web = 'env > "$HOME/child.env"\nsleep 0.2') {
  write(path.join(base, 'config/user.env.example'), '');
  write(path.join(base, 'config/workspaces.yaml.example'), '');
  write(path.join(base, 'config/site-models.patch.yml.example'), fs.readFileSync(path.join(repo, 'config/site-models.patch.yml.example')));
  write(path.join(base, 'config/dsh-market-policy.json.template'), '{}');
  fs.mkdirSync(path.join(base, 'runtime/node/bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(base, 'runtime/node/bin/node'));
  write(path.join(base, 'runtime/pnpm/bin/pnpm'), '#!/bin/sh\nexit 0\n', 0o700);
  const bundles = ['dsh-better-sidebar', 'dshmarket', 'novosense-design-library', 'novosense-brand', 'novosense-account-admin', 'novosense-skill-hub', 'novosense-sim', 'novosense-analog-canvas', 'dsh-context', '@changfenhuang/dsh-genui', 'novosense-svg-preview', 'novosense-feedback'];
  const plugins = bundles.map(name => ({ name, version: '1', tarball: './tarballs/' + name.replace(/^@/, '').replace('/', '-') + '.tgz' }));
  for (const { tarball } of plugins) write(path.join(base, 'plugins-offline', tarball), '');
  write(path.join(base, 'plugins-offline/installed-manifest.json'), JSON.stringify({ plugins }));
  write(path.join(base, 'plugins-offline/SHA256SUMS'), '');
  write(path.join(base, 'dsh/node_modules/.bin/dsh'), `#!/bin/bash
if [[ $1 == plugin ]]; then mkdir -p "$DSH_HOME/profiles/web"; printf '%s\\n' "$@" > "$HOME/plugin-args"; exit; fi
if [[ " $* " == *" --dump-config "* ]]; then echo 'better-sidebar dsh-market ${bundles.join(' ')}'; exit; fi
${web}
`, 0o700);
}

test('sync-plugins passes the scoped GenUI package as one named local archive and requires all eleven bundles', t => {
  const { home, base, env } = launcherFixture(t);
  prepareDsh(base);
  const sync = ['--base', base, 'sync-plugins'];
  run(script('novalab'), sync, env);
  const args = fs.readFileSync(path.join(home, 'plugin-args'), 'utf8').trim().split('\n');
  assert.deepEqual(args.slice(0, 6), ['plugin', '--profile', 'web', 'add', '--offline', '--ignore-scripts']);
  assert.equal(args.length, 18);
  assert.ok(!args.some(arg => arg.startsWith('novosense-prompt-polish@')));
  const offline = path.join(base, 'plugins-offline');
  for (const name of ['@changfenhuang/dsh-genui', 'novosense-svg-preview', 'novosense-feedback']) {
    const file = name === '@changfenhuang/dsh-genui' ? 'changfenhuang-dsh-genui' : name;
    assert.ok(args.includes(name + '@file:' + path.join(offline, 'tarballs', file + '.tgz')));
  }
  const manifest = path.join(offline, 'installed-manifest.json');
  const { plugins } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  write(manifest, JSON.stringify({ plugins: plugins.slice(0, 9) }));
  assert.match(run(script('novalab'), sync, env, 3).stderr, /installed-manifest/);
});

test('plugin migration refuses a symlinked profile manifest without touching its target', t => {
  const { home, base, env } = launcherFixture(t);
  prepareDsh(base);
  const profile = path.join(home, '.novalab/dsh/profiles/web');
  const target = path.join(home, 'other-profile.json');
  const original = JSON.stringify({ dependencies: { 'novosense-prompt-polish': 'file:old.tgz' } });
  write(target, original);
  fs.mkdirSync(profile, { recursive: true });
  fs.symlinkSync(target, path.join(profile, 'package.json'));
  assert.match(run(script('novalab'), ['--base', base, 'init'], env, 5).stderr, /无法更新 web 插件清单/);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(home, 'plugin-args')), false);
});

test('offline init migrates a web profile after its retired archive disappears and preserves user plugins', t => {
  const source = path.join(baseDir, 'plugins-offline/installed-manifest.json');
  if (!hasFixtures(t, source, path.join(baseDir, 'dsh/node_modules/.bin/dsh'))) return;
  const { home, base, env, runtime } = launcherFixture(t);
  const retired = 'novosense-prompt-polish';
  const custom = retired + '-personal';
  const profile = path.join(home, '.novalab/dsh/profiles/web');
  const manifest = path.join(profile, 'package.json');
  const offline = path.join(base, 'plugins-offline');
  const plugins = JSON.parse(fs.readFileSync(source, 'utf8')).plugins.filter(p => p.name !== retired);
  write(path.join(offline, 'installed-manifest.json'), JSON.stringify({ plugins }));
  write(path.join(offline, 'SHA256SUMS'), 'new base');
  fs.symlinkSync(path.join(baseDir, 'plugins-offline/tarballs'), path.join(offline, 'tarballs'));
  for (const dir of ['dsh', 'runtime']) fs.symlinkSync(path.join(baseDir, dir), path.join(base, dir));
  fs.symlinkSync(path.join(repo, 'config'), path.join(base, 'config'));

  // Create a real pnpm lockfile and installed modules before taking the old archive offline.
  const archives = [retired, custom].map(name => {
    write(path.join(home, 'package/package.json'), JSON.stringify({
      name, version: '0.1.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }));
    write(path.join(home, 'package/cordis.patch.yml'), '[]\n');
    const archive = path.join(home, name + '.tgz');
    run('tar', ['-czf', archive, '-C', home, 'package'], env);
    return archive;
  });
  const oldHub = path.join(home, 'old-hub.tgz');
  fs.copyFileSync(path.join(offline, plugins.find(p => p.name === 'novosense-skill-hub').tarball), oldHub);
  run(path.join(base, 'dsh/node_modules/.bin/dsh'), ['plugin', '--profile', 'web', 'add', '--offline', '--ignore-scripts', oldHub, ...archives], {
    ...env, DSH_HOME: path.join(home, '.novalab/dsh'), DSH_TELEMETRY_MODE: 'DISABLED',
    PNPM_CONFIG_STORE_DIR: path.join(runtime, 'pnpm-store'), PNPM_CONFIG_OFFLINE: 'true',
    PATH: [path.join(base, 'runtime/node/bin'), path.join(base, 'runtime/pnpm/bin'), env.PATH].join(':'),
  });
  const read = () => JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const before = read();
  assert.ok(before.dependencies[retired] && before.dsh.profile.bundles.includes(retired));
  assert.ok(before.dependencies[custom] && before.dsh.profile.bundles.includes(custom));
  before.customSettings = { preserved: true };
  write(manifest, JSON.stringify(before));
  const patch = path.join(profile, 'cordis.patch.yml');
  const original = '# user preferences\n- id: locale\n  name: "@deepseek-ai/dsh-client-locale"\n  config:\n    preference: en\n';
  write(patch, original);
  fs.unlinkSync(archives[0]);
  fs.unlinkSync(oldHub);
  const init = () => run(script('novalab'), ['--base', base, 'init'], env);
  init();
  const after = read();
  assert.equal(Object.hasOwn(after.dependencies, retired), false);
  assert.equal(after.dsh.profile.bundles.includes(retired), false);
  assert.equal(fs.existsSync(path.join(profile, 'node_modules', retired)), false);
  assert.doesNotMatch(fs.readFileSync(path.join(profile, 'pnpm-lock.yaml'), 'utf8'), /novosense-prompt-polish:/);
  assert.notEqual(after.dependencies['novosense-skill-hub'], before.dependencies['novosense-skill-hub']);
  assert.equal(after.dependencies[custom], before.dependencies[custom]);
  assert.ok(after.dsh.profile.bundles.includes(custom));
  assert.deepEqual(after.customSettings, before.customSettings);
  assert.equal(fs.readFileSync(patch, 'utf8'), original);
  for (const { name } of plugins) assert.ok(after.dsh.profile.bundles.includes(name), name);

  // Even a matching base fingerprint cannot bless a stale activation.
  const stale = structuredClone(after);
  stale.dsh.profile.bundles.push(retired);
  write(manifest, JSON.stringify(stale));
  init();
  assert.deepEqual(read(), after);
  assert.doesNotMatch(init().stdout, /正在从本地离线包同步/);
});

test('virtuoso-hook backs up once, updates only its guarded block and preserves engineer code', t => {
  const { home, base, env } = launcherFixture(t);
  const target = path.join(home, '.cdsinit');
  const backup = target + '.novosense.bak';
  const original = '; 本人的配置\r\nload("my file.il")\r\n';
  const suffix = 'printf("still here")\n';
  const relative = 'runtime/virtuoso/novosense_bridge_autoload.il';
  const autoload = path.join(base, relative);
  const hook = (...args) => run(script('novalab'), ['--base', base, 'virtuoso-hook', ...args], env).stdout;
  write(autoload, '');
  assert.match(hook('uninstall'), /未安装/);
  assert.equal(fs.existsSync(target), false);
  write(target, original, 0o644);
  assert.match(hook('status'), /未安装/);
  assert.equal(JSON.parse(hook('status', '--json')).installed, false);
  assert.equal(fs.existsSync(backup), false);
  hook('install');
  const expected = original + [
    '; BEGIN NOVOSENSE VIRTUOSO BRIDGE',
    '; Managed by novosense-dsh virtuoso-hook — do not edit inside this block.',
    `when(isFile("${autoload}") errset(load("${autoload}")))`,
    '; END NOVOSENSE VIRTUOSO BRIDGE', '',
  ].join('\n');
  assert.equal(fs.readFileSync(backup, 'utf8'), original);
  assert.equal(fs.readFileSync(target, 'utf8'), expected);
  const inode = fs.statSync(target).ino;
  hook('install');
  assert.equal(fs.statSync(target).ino, inode);
  assert.equal(fs.readFileSync(target, 'utf8'), expected);
  assert.match(hook('status'), /已安装/);
  assert.deepEqual(JSON.parse(hook('status', '--json')), {
    installed: true, cdsinit: target, autoload, autoload_exists: true, valid: true,
  });
  fs.appendFileSync(target, suffix);
  const moved = path.join(home, 'new base', relative);
  write(moved, '');
  run(script('novalab'), ['--base', path.join(home, 'new base'), 'virtuoso-hook', 'install'], env);
  assert.equal(fs.readFileSync(target, 'utf8'), expected.replaceAll(autoload, moved) + suffix);
  fs.unlinkSync(moved);
  const status = JSON.parse(hook('status', '--json'));
  assert.equal(status.autoload, moved);
  assert.equal(status.autoload_exists, false);
  assert.equal(status.valid, false);
  hook('uninstall');
  assert.equal(fs.readFileSync(target, 'utf8'), original + suffix);
  assert.equal(fs.readFileSync(backup, 'utf8'), original);
  assert.match(hook('uninstall'), /未安装/);
  assert.match(hook('status'), /未安装/);
});

test('virtuoso-hook preserves non-UTF8 bytes and a missing final newline, rejecting unsafe edits', t => {
  const { home, base, env } = launcherFixture(t);
  const cli = script('novalab');
  const flags = ['--base', base, 'virtuoso-hook'];
  const target = path.join(home, '.cdsinit');
  const engineer = path.join(home, 'engineer.il');
  const original = Buffer.from('; \xff\xfe\nload("engineer.il")', 'latin1');
  write(engineer, original);
  fs.symlinkSync(engineer, target);
  assert.match(run(cli, [...flags, 'install'], env, 3).stderr, /符号链接/);
  assert.deepEqual(fs.readFileSync(engineer), original);
  assert.equal(fs.existsSync(target + '.novosense.bak'), false);
  fs.unlinkSync(target);
  write(target, original);
  run(cli, [...flags, 'install'], env);
  run(cli, [...flags, 'uninstall'], env);
  assert.deepEqual(fs.readFileSync(target), original);
  const broken = '; BEGIN NOVOSENSE VIRTUOSO BRIDGE\nload("keep.il")\n';
  write(target, broken);
  for (const action of ['install', 'uninstall']) {
    assert.match(run(cli, [...flags, action], env, 3).stderr, /标记/);
    assert.equal(fs.readFileSync(target, 'utf8'), broken);
  }
  for (const args of [[], ['install', '--json'], ['status', '--port', '20000'], ['status', '-n', '80'], ['install', 'status']]) {
    run(cli, [...flags, ...args], env, 2);
  }
});

test('init and start auto-install virtuoso-hook, update on base change, respect uninstall opt-out, and warn non-fatally on unsafe .cdsinit', t => {
  const { home, base, env } = launcherFixture(t);
  prepareDsh(base);
  const cli = script('novalab');
  const relative = 'runtime/virtuoso/novosense_bridge_autoload.il';
  const autoload = path.join(base, relative);
  write(autoload, '; mock autoload\n');
  const target = path.join(home, '.cdsinit');
  const backup = target + '.novosense.bak';
  const optout = path.join(home, '.novalab/virtuoso-hook.disabled');
  const original = '; personal init\nload("custom.il")\n';
  write(target, original, 0o644);

  // 1. novalab init automatically installs the hook and backs up original .cdsinit
  const firstInit = run(cli, ['--base', base, 'init'], env);
  assert.match(firstInit.stdout, /Virtuoso 自动连接钩子已配置/);
  assert.equal(fs.readFileSync(backup, 'utf8'), original);
  assert.ok(fs.readFileSync(target, 'utf8').includes(`when(isFile("${autoload}") errset(load("${autoload}")))`));
  assert.equal(fs.existsSync(optout), false);

  // 2. Subsequent start is silent and idempotent (inode preserved)
  const inode = fs.statSync(target).ino;
  const startEnv = { ...env, NOVOSENSE_SIM_SCRATCH: path.join(home, 'scratch') };
  const secondStart = run(cli, ['--base', base, 'start', '--foreground', '--workspace', home], startEnv);
  assert.doesNotMatch(secondStart.stdout, /Virtuoso 自动连接钩子已配置/);
  assert.equal(fs.statSync(target).ino, inode);

  // 3. Base upgrade automatically updates autoload path while keeping original backup intact
  const base2 = path.join(home, 'base-v2');
  prepareDsh(base2);
  const autoload2 = path.join(base2, relative);
  write(autoload2, '; mock autoload v2\n');
  const upgradeStart = run(cli, ['--base', base2, 'start', '--foreground', '--workspace', home], startEnv);
  assert.match(upgradeStart.stdout, /Virtuoso 自动连接钩子已配置/);
  assert.ok(fs.readFileSync(target, 'utf8').includes(`when(isFile("${autoload2}") errset(load("${autoload2}")))`));
  assert.equal(fs.readFileSync(backup, 'utf8'), original);

  // 4. Explicit uninstall removes managed block and writes opt-out marker so init/start do not re-inject
  const uninstalled = run(cli, ['--base', base2, 'virtuoso-hook', 'uninstall'], env);
  assert.match(uninstalled.stdout, /已卸载/);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  assert.equal(fs.existsSync(optout), true);
  assert.equal(fs.statSync(optout).mode & 0o777, 0o600);
  assert.match(run(cli, ['--base', base2, 'virtuoso-hook', 'status'], env).stdout, /自动配置：已关闭/);
  run(cli, ['--base', base2, 'init'], env);
  run(cli, ['--base', base2, 'start', '--foreground', '--workspace', home], startEnv);
  assert.equal(fs.readFileSync(target, 'utf8'), original);

  // 5. Explicit install clears opt-out marker and restores managed block
  run(cli, ['--base', base2, 'virtuoso-hook', 'install'], env);
  assert.equal(fs.existsSync(optout), false);
  assert.ok(fs.readFileSync(target, 'utf8').includes(`when(isFile("${autoload2}") errset(load("${autoload2}")))`));

  // 6. Malformed BEGIN/END markers during auto-install MUST NOT overwrite or truncate .cdsinit (bytes & inode preserved)
  const broken = '; BEGIN NOVOSENSE VIRTUOSO BRIDGE\nload("keep.il")\n';
  write(target, broken, 0o644);
  const brokenInode = fs.statSync(target).ino;
  const brokenInit = run(cli, ['--base', base2, 'init'], env);
  assert.match(brokenInit.stderr, /未能自动配置 ~\/\.cdsinit Virtuoso 钩子/);
  assert.equal(fs.readFileSync(target, 'utf8'), broken);
  assert.equal(fs.statSync(target).ino, brokenInode);
  const brokenStart = run(cli, ['--base', base2, 'start', '--foreground', '--workspace', home], startEnv);
  assert.match(brokenStart.stderr, /未能自动配置 ~\/\.cdsinit Virtuoso 钩子/);
  assert.equal(fs.readFileSync(target, 'utf8'), broken);
  assert.equal(fs.statSync(target).ino, brokenInode);

  // 7. Hardlinked opt-out marker is rejected without chmodding its linked target or modifying .cdsinit
  write(target, original, 0o644);
  run(cli, ['--base', base2, 'virtuoso-hook', 'install'], env);
  const installedText = fs.readFileSync(target, 'utf8');
  const victim = path.join(home, 'victim.txt');
  write(victim, 'untouched', 0o644);
  fs.linkSync(victim, optout);
  assert.match(run(cli, ['--base', base2, 'virtuoso-hook', 'uninstall'], env, 3).stderr, /不安全的钩子关闭标记/);
  assert.equal(fs.statSync(victim).mode & 0o777, 0o644);
  assert.equal(fs.readFileSync(target, 'utf8'), installedText);
  assert.match(run(cli, ['--base', base2, 'virtuoso-hook', 'install'], env, 3).stderr, /不安全的钩子关闭标记/);
  assert.equal(fs.existsSync(optout), true);
  fs.unlinkSync(optout);

  // 8. Symlinked autoload script is rejected on manual install (preserving opt-out) and warned on auto-install
  run(cli, ['--base', base2, 'virtuoso-hook', 'uninstall'], env);
  assert.equal(fs.existsSync(optout), true);
  const baseBad = path.join(home, 'base-bad');
  prepareDsh(baseBad);
  const badAutoload = path.join(baseBad, relative);
  fs.mkdirSync(path.dirname(badAutoload), { recursive: true });
  fs.symlinkSync(autoload2, badAutoload);
  assert.match(run(cli, ['--base', baseBad, 'virtuoso-hook', 'install'], env, 3).stderr, /自动加载脚本/);
  assert.equal(fs.existsSync(optout), true);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  fs.unlinkSync(optout);
  const badAuto = run(cli, ['--base', baseBad, 'start', '--foreground', '--workspace', home], startEnv);
  assert.match(badAuto.stderr, /自动加载脚本为符号链接/);
  assert.equal(fs.readFileSync(target, 'utf8'), original);

  // 8b. status rejects canonical block pointing to arbitrary non-autoload file or stale base
  const arbitrary = path.join(home, 'AGENTS.md');
  write(arbitrary, '# not an autoload script\n');
  write(target, [
    '; BEGIN NOVOSENSE VIRTUOSO BRIDGE',
    '; Managed by novosense-dsh virtuoso-hook — do not edit inside this block.',
    `when(isFile(${JSON.stringify(arbitrary)}) errset(load(${JSON.stringify(arbitrary)})))`,
    '; END NOVOSENSE VIRTUOSO BRIDGE', '',
  ].join('\n'), 0o644);
  const badTargetStatus = JSON.parse(run(cli, ['--base', base2, 'virtuoso-hook', 'status', '--json'], env).stdout);
  assert.equal(badTargetStatus.installed, true);
  assert.equal(badTargetStatus.autoload_exists, false);
  assert.equal(badTargetStatus.valid, false);
  // Pointing to old base autoload while checking status against base2 also reports valid: false
  write(target, [
    '; BEGIN NOVOSENSE VIRTUOSO BRIDGE',
    '; Managed by novosense-dsh virtuoso-hook — do not edit inside this block.',
    `when(isFile(${JSON.stringify(autoload)}) errset(load(${JSON.stringify(autoload)})))`,
    '; END NOVOSENSE VIRTUOSO BRIDGE', '',
  ].join('\n'), 0o644);
  const staleBaseStatus = JSON.parse(run(cli, ['--base', base2, 'virtuoso-hook', 'status', '--json'], env).stdout);
  assert.equal(staleBaseStatus.installed, true);
  assert.equal(staleBaseStatus.autoload_exists, true);
  assert.equal(staleBaseStatus.valid, false);

  // 9. Unsafe symlinked .cdsinit warns non-fatally during init/start without failing launcher
  const engineer = path.join(home, 'engineer.il');
  write(engineer, '; symlink target\n');
  fs.unlinkSync(target);
  fs.symlinkSync(engineer, target);
  const warnStart = run(cli, ['--base', base2, 'start', '--foreground', '--workspace', home], startEnv);
  assert.match(warnStart.stderr, /未能自动配置 ~\/\.cdsinit Virtuoso 钩子/);
  assert.equal(fs.readFileSync(engineer, 'utf8'), '; symlink target\n');
});

test('status lists only owned live Virtuoso identities without changing DSH state or exposing tokens', t => {
  const { home, base, env, runtime } = launcherFixture(t, true);
  const flags = ['--base', base, 'status'];
  const status = (...args) => run(script('novalab'), [...flags, ...args], env, 1).stdout;
  const report = () => JSON.parse(status('--json'));
  const registry = path.join(runtime, 'virtuoso-instances');
  const pid = process.pid;
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  const live = {
    schema_version: 1, instance_id: 'gui-test', kind: 'gui', pid,
    start_ticks: Number(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19]),
    boot_id: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    host: '127.0.0.1', port: 27001, cwd: home, cds_lib_path: path.join(home, 'cds.lib'),
    display: ':0', cds_log_path: path.join(home, 'CDS.log'),
  };
  const entry = path.join(registry, `${pid}.json`);
  assert.match(status(), /已发现 Virtuoso 实例：0 个.*virtuoso-hook install/);
  fs.mkdirSync(registry, { mode: 0o700 });
  write(entry, JSON.stringify({ ...live, token: 'do-not-print' }));
  write(path.join(registry, '99999999.json'), JSON.stringify({ ...live, pid: 99999999 }));
  write(path.join(registry, '1.json'), '{broken');
  const user = runtime.slice('/tmp/novalab-'.length);
  const canvasPort = 22000 + Number(user.slice(2)) % 4000;
  assert.deepEqual(report(), {
    running: false, healthy: false, pid: null, port: null, user,
    dsh_home: path.join(home, '.novalab/dsh'), runtime_dir: runtime,
    canvas_port: canvasPort, canvas_port_source: 'derived',
    bridge_port: 31999, bridge_port_source: 'derived', log: path.join(runtime, 'dsh.log'), virtuoso_instances: [live],
  });
  const human = status();
  assert.ok(human.includes(`Canvas 隔离端口（候选）：${canvasPort}（来源 derived）`));
  assert.match(human, /已发现 Virtuoso 实例：1 个/);
  assert.ok(human.includes(`gui PID ${pid} 端口 27001`));
  assert.ok(human.includes(live.cds_lib_path));
  assert.doesNotMatch(human, /do-not-print/);
  for (const change of [{ start_ticks: live.start_ticks + 1 }, { boot_id: 'previous-boot' }, { pid: process.ppid }]) {
    write(entry, JSON.stringify({ ...live, ...change }));
    assert.deepEqual(report().virtuoso_instances, []);
  }
  const custom = path.join(home, 'custom-registry');
  const other = path.join(custom, `${pid}.json`);
  const managed = { ...live, kind: 'managed_xvfb', start_ticks: String(live.start_ticks) };
  fs.mkdirSync(custom, { mode: 0o700 });
  write(other, JSON.stringify(managed));
  fs.unlinkSync(entry);
  fs.symlinkSync(other, entry);
  assert.deepEqual(report().virtuoso_instances, []);
  env.NOVOSENSE_VIRTUOSO_REGISTRY_DIR = path.join(home, 'link');
  fs.symlinkSync(custom, env.NOVOSENSE_VIRTUOSO_REGISTRY_DIR);
  assert.deepEqual(report().virtuoso_instances, []);
  env.NOVOSENSE_VIRTUOSO_REGISTRY_DIR = custom;
  assert.deepEqual(report().virtuoso_instances, [managed]);
  const highPort = { ...live, port: 65003 };
  write(other, JSON.stringify(highPort));
  assert.deepEqual(report().virtuoso_instances, [highPort]);
  write(other, JSON.stringify({ ...live, port: 65536 }));
  assert.deepEqual(report().virtuoso_instances, []);
  write(other, JSON.stringify({ ...live, port: 1023 }));
  assert.deepEqual(report().virtuoso_instances, []);
  // Allocation contract CONTRACT-01 stays strictly 1024..32767
  run(script('novalab'), ['--base', base, 'status', '--json'], { ...env, NOVOSENSE_BRIDGE_PORT: '65003' }, 2);
});

test('launcher prefers shared Cadence indexes, falls back to bundled versions and respects explicit overrides', t => {
  const { home, base, env } = launcherFixture(t);
  prepareDsh(base);
  const shared = path.join(home, 'shared root');
  const launch = () => {
    run(script('novalab'), ['--base', base, 'start', '--foreground', '--workspace', home], {
      ...env, NOVOSENSE_SIM_SCRATCH: path.join(home, 'scratch'), NOVOSENSE_SHARED_DIR: shared,
    });
    return fs.readFileSync(path.join(home, 'child.env'), 'utf8').match(/^NOVOSENSE_CADENCE_INDEX_DIR=(.*)$/m)?.[1];
  };
  write(path.join(base, 'cadence-index/IC231/search.sqlite'), '');
  assert.equal(launch(), path.join(base, 'cadence-index'));
  write(path.join(shared, 'cadence-index/IC618/search.sqlite'), '');
  assert.equal(launch(), path.join(shared, 'cadence-index'));
  env.NOVOSENSE_CADENCE_INDEX_DIR = path.join(home, 'custom');
  assert.equal(launch(), env.NOVOSENSE_CADENCE_INDEX_DIR);
});

test('only the deployed site can set admin users and the administrator group', t => {
  const { home, base, env } = launcherFixture(t);
  prepareDsh(base);
  write(path.join(home, '.novalab/user.env'), 'NOVOSENSE_ADMIN_USERS=intruder\nNOVOSENSE_ADMIN_GROUP=staff\n');
  const launch = () => {
    run(script('novalab'), ['--base', base, 'start', '--foreground', '--workspace', home], {
      ...env, NOVOSENSE_SIM_SCRATCH: path.join(home, 'scratch'), NOVOSENSE_ADMIN_USERS: 'fake', NOVOSENSE_ADMIN_GROUP: 'fake',
    });
    return fs.readFileSync(path.join(home, 'child.env'), 'utf8').split('\n').filter(line => line.startsWith('NOVOSENSE_ADMIN_')).sort();
  };
  assert.deepEqual(launch(), []);
  write(path.join(base, 'config/site.env'), 'NOVOSENSE_ADMIN_USERS="alice,bob"\nNOVOSENSE_ADMIN_GROUP="publishers"\n');
  assert.deepEqual(launch(), ['NOVOSENSE_ADMIN_GROUP=publishers', 'NOVOSENSE_ADMIN_USERS=alice,bob']);
  const site = path.join(base, 'config/site.env');
  fs.chmodSync(site, 0o666);
  assert.throws(launch, /站点配置/);
  fs.unlinkSync(site);
  fs.symlinkSync(path.join(home, '.novalab/user.env'), site);
  assert.throws(launch, /站点配置/);
});

test('cluster uses isolated bundled Python with site authority and no DSH setup', t => {
  const { base, home, env } = launcherFixture(t);
  const site = path.join(base, 'config/site.env');
  const helper = path.join(base, 'bin/cluster-admin.py');
  const python = path.join(base, 'runtime/python/bin/python3.11');
  const shared = path.join(home, 'site root');
  write(site, [
    'NOVOSENSE_SHARED_DIR="' + shared + '/"',
    'NOVOSENSE_SIMULATION_DIR=/ignored',
    'NOVOSENSE_ADMIN_USERS="alice,bob"',
    'NOVOSENSE_ADMIN_GROUP=publishers',
  ].join('\n'));
  write(path.join(home, '.novalab/user.env'), 'NOVOSENSE_SHARED_DIR=/personal\nNOVOSENSE_SIMULATION_DIR=/personal\nNOVOSENSE_ADMIN_USERS=me\n');
  const launch = (args, status = 0) => run(script('novalab'), ['--base', base, 'cluster', ...args], {
    ...env, NOVOSENSE_SHARED_DIR: '/caller', NOVOSENSE_SIMULATION_DIR: '/caller',
    NOVOSENSE_ADMIN_USERS: 'intruder', NOVOSENSE_ADMIN_GROUP: 'staff', PYTHONHOME: '/invalid',
  }, status);
  for (const args of [[], ['unknown'], ['status', 'refresh'], ['discover', '--port', '16503']]) launch(args, 2);
  assert.match(launch(['status'], 3).stderr, /Python 3\.11/);
  write(python, '#!/bin/sh\nexec /usr/bin/python3.11 "$@"\n', 0o700);
  write(helper, [
    'import json, os, sys',
    'print(json.dumps([sys.flags.isolated, sys.argv, os.getenv("NOVOSENSE_SIMULATION_DIR"),',
    '                  os.getenv("NOVOSENSE_ADMIN_USERS"), os.getenv("NOVOSENSE_ADMIN_GROUP")]))',
  ].join('\n'));
  for (const action of ['discover', 'refresh', 'status']) {
    assert.deepEqual(JSON.parse(launch([action]).stdout),
      [1, [helper, action], path.join(shared, 'simulation'), 'alice,bob', 'publishers']);
  }
  write(site, 'NOVOSENSE_SHARED_SKILLS_DIR=/legacy/shared-skills\n');
  assert.equal(JSON.parse(launch(['status']).stdout)[2], '/legacy/simulation');
  write(site, 'NOVOSENSE_SHARED_SKILLS_DIR=/home/$HOME/shared-skills\n');
  assert.equal(JSON.parse(launch(['status']).stdout)[2], null);
  for (const value of ['', 'relative', '/', '$HOME/shared', '/home/$HOME', '/site/../other']) {
    write(site, 'NOVOSENSE_SHARED_DIR="' + value + '"\nNOVOSENSE_SHARED_SKILLS_DIR=/fallback/shared-skills\n');
    assert.deepEqual(JSON.parse(launch(['status']).stdout), [1, [helper, 'status'], null, null, null]);
  }
  assert.equal(fs.existsSync(path.join(home, '.novalab/dsh')), false);
});

test('DSH takes simulation from literal site root while preserving personal shared directory overrides', t => {
  const { base, home, env } = launcherFixture(t);
  prepareDsh(base);
  write(path.join(home, '.novalab/user.env'), 'NOVOSENSE_SHARED_DIR=/personal\nNOVOSENSE_SIMULATION_DIR=/personal\nNOVOSENSE_FEEDBACK_DIR=/personal-fb\n');
  const launch = () => {
    run(script('novalab'), ['--base', base, 'start', '--foreground', '--workspace', home], {
      ...env, NOVOSENSE_SIMULATION_DIR: '/caller', NOVOSENSE_FEEDBACK_DIR: '/caller-fb', NOVOSENSE_SIM_SCRATCH: path.join(home, 'scratch'),
    });
    return fs.readFileSync(path.join(home, 'child.env'), 'utf8');
  };
  const noSite = launch();
  assert.doesNotMatch(noSite, /^NOVOSENSE_SIMULATION_DIR=/m);
  assert.doesNotMatch(noSite, /^NOVOSENSE_FEEDBACK_DIR=/m);
  write(path.join(base, 'config/site.env'), 'NOVOSENSE_SHARED_DIR=/site\nNOVOSENSE_SIMULATION_DIR=/ignored\n');
  const child = launch();
  assert.match(child, /^NOVOSENSE_SHARED_DIR=\/personal$/m);
  assert.match(child, /^NOVOSENSE_SIMULATION_DIR=\/site\/simulation$/m);
  assert.match(child, /^NOVOSENSE_FEEDBACK_DIR=\/site\/feedback$/m);
});

test('NOVOSENSE_EDA_PROFILES is site-only without $HOME expansion while NOVOSENSE_EDA_PROFILE allows user/env override', t => {
  const { home, base, env } = launcherFixture(t);
  prepareDsh(base);
  write(path.join(home, '.novalab/user.env'), [
    'NOVOSENSE_EDA_PROFILES="evil=/tmp/evil.sh"',
    'NOVOSENSE_EDA_PROFILE="ic251"',
    '',
  ].join('\n'));
  const launch = (extra = {}) => {
    run(script('novalab'), ['--base', base, 'start', '--foreground', '--workspace', home], {
      ...env,
      NOVOSENSE_SIM_SCRATCH: path.join(home, 'scratch'),
      NOVOSENSE_EDA_PROFILES: 'injected=/tmp/injected.sh',
      ...extra,
    });
    return fs.readFileSync(path.join(home, 'child.env'), 'utf8')
      .split('\n')
      .filter(line => line.startsWith('NOVOSENSE_EDA_'))
      .sort();
  };
  // Without site.env, process env & user.env NOVOSENSE_EDA_PROFILES are stripped/ignored, while NOVOSENSE_EDA_PROFILE passes through
  assert.deepEqual(launch(), ['NOVOSENSE_EDA_PROFILE=ic251']);

  // Site config sets NOVOSENSE_EDA_PROFILES (and must NOT expand $HOME) + default NOVOSENSE_EDA_PROFILE
  write(path.join(base, 'config/site.env'), [
    'NOVOSENSE_EDA_PROFILES="ic618=/apps/eda/env/ic618.csh,ic251=$HOME/must-not-expand.csh"',
    'NOVOSENSE_EDA_PROFILE="ic618"',
    '',
  ].join('\n'));
  // user.env overrides NOVOSENSE_EDA_PROFILE -> ic251, but CANNOT override NOVOSENSE_EDA_PROFILES
  assert.deepEqual(launch(), [
    'NOVOSENSE_EDA_PROFILE=ic251',
    'NOVOSENSE_EDA_PROFILES=ic618=/apps/eda/env/ic618.csh,ic251=$HOME/must-not-expand.csh',
  ]);
  // Process env overrides NOVOSENSE_EDA_PROFILE -> ic261, still CANNOT override NOVOSENSE_EDA_PROFILES
  assert.deepEqual(launch({ NOVOSENSE_EDA_PROFILE: 'ic261' }), [
    'NOVOSENSE_EDA_PROFILE=ic261',
    'NOVOSENSE_EDA_PROFILES=ic618=/apps/eda/env/ic618.csh,ic251=$HOME/must-not-expand.csh',
  ]);
});

test('launcher exports dynamic Bridge and managed Virtuoso settings with user and environment precedence', t => {
  const { home, base, env } = launcherFixture(t);
  prepareDsh(base);
  const launch = () => {
    run(script('novalab'), ['--base', base, 'start', '--foreground', '--workspace', home], {
      ...env, NOVOSENSE_SIM_SCRATCH: path.join(home, 'scratch'),
    });
    return fs.readFileSync(path.join(home, 'child.env'), 'utf8').split('\n');
  };
  const defaults = launch();
  assert.ok(defaults.includes('NOVOSENSE_MANAGED_VIRTUOSO_MAX=2'));
  assert.ok(defaults.includes('NOVOSENSE_MANAGED_VIRTUOSO_IDLE_TTL_SEC=1800'));
  assert.ok(defaults.includes('NOVOSENSE_MANAGED_VIRTUOSO_MEM_MAX_MB=8192'));
  write(path.join(base, 'config/site.env'), [
    'NOVOSENSE_BRIDGE_DYNAMIC_PORT_BASE=29000', 'NOVOSENSE_BRIDGE_DYNAMIC_PORT_SPAN=400',
    'NOVOSENSE_MANAGED_VIRTUOSO_MAX=4', 'NOVOSENSE_MANAGED_VIRTUOSO_IDLE_TTL_SEC=60',
    'NOVOSENSE_MANAGED_VIRTUOSO_MEM_MAX_MB=4096', '',
  ].join('\n'));
  write(path.join(home, '.novalab/user.env'), 'NOVOSENSE_MANAGED_VIRTUOSO_MAX=3\nNOVOSENSE_BRIDGE_DYNAMIC_PORT_SPAN=200\n');
  env.NOVOSENSE_MANAGED_VIRTUOSO_IDLE_TTL_SEC = '90';
  const configured = launch();
  assert.ok(configured.includes('NOVOSENSE_BRIDGE_DYNAMIC_PORT_BASE=29000'));
  assert.ok(configured.includes('NOVOSENSE_BRIDGE_DYNAMIC_PORT_SPAN=200'));
  assert.ok(configured.includes('NOVOSENSE_MANAGED_VIRTUOSO_MAX=3'));
  assert.ok(configured.includes('NOVOSENSE_MANAGED_VIRTUOSO_IDLE_TTL_SEC=90'));
  assert.ok(configured.includes('NOVOSENSE_MANAGED_VIRTUOSO_MEM_MAX_MB=4096'));
});

test('E_PORT_CONTRACT: launcher matches the shared Bridge vectors and configuration precedence', t => {
  const { home, base, env } = launcherFixture(t, true);
  prepareDsh(base);
  const cases = JSON.parse(fs.readFileSync(new URL('./bridge-ports.json', import.meta.url), 'utf8'));
  const status = (input, code) => run(script('novalab'), ['--base', base, 'status', '--json'], { ...env, ...input }, code);
  for (const entry of cases) {
    const result = status(entry.env, entry.port === null ? 2 : 1);
    if (entry.port === null) assert.match(result.stderr, /端口/);
    else assert.equal(JSON.parse(result.stdout).bridge_port, entry.port, `E_PORT_CONTRACT: ${JSON.stringify(entry.env)}`);
  }
  write(path.join(base, 'config/site.env'), 'NOVOSENSE_BRIDGE_PORT=27010\n');
  assert.equal(JSON.parse(status({}, 1).stdout).bridge_port, 27010);
  write(path.join(home, '.novalab/user.env'), 'NOVOSENSE_BRIDGE_PORT=27011\n');
  assert.equal(JSON.parse(status({}, 1).stdout).bridge_port, 27011);
  assert.equal(JSON.parse(status({ RB_PORT: '27012' }, 1).stdout).bridge_port, 27012);
});

test('Canvas candidate follows shared account, port and band vectors', t => {
  const { base, bin, env, runtime } = launcherFixture(t);
  const cases = JSON.parse(fs.readFileSync(new URL('./canvas-ports.json', import.meta.url), 'utf8'));
  write(path.join(bin, 'id'), `#!/bin/sh
case "$1" in
  -un) echo "$TEST_USERNAME" ;;
  -u) echo "$TEST_UID" ;;
  *) exec /usr/bin/id "$@" ;;
esac
`, 0o700);
  for (const entry of cases) {
    const result = run(script('novalab'), ['--base', base, 'status', '--json'], {
      ...env, ...entry.env, TEST_USERNAME: entry.username, TEST_UID: String(entry.uid),
      NOVOSENSE_VIRTUOSO_REGISTRY_DIR: path.join(runtime, 'virtuoso-instances'),
    }, entry.port === null ? 2 : 1);
    if (entry.port === null) {
      assert.match(result.stderr, /Canvas 端口|自动端口段必须位于 22000 至 25999/);
      assert.equal(result.stdout, '');
    } else {
      const status = JSON.parse(result.stdout);
      assert.equal(status.canvas_port, entry.port, JSON.stringify(entry));
      assert.equal(status.canvas_port_source, entry.env.NOVOSENSE_CANVAS_PORT ? 'configured' : 'derived');
    }
  }
});

test('DSH inherits the Canvas candidate and band with process, user and site precedence', t => {
  const { base, home, env } = launcherFixture(t);
  prepareDsh(base);
  const canvas = path.join(base, 'runtime/analog-canvas');
  fs.mkdirSync(canvas, { recursive: true });
  env.NOVOSENSE_ANALOG_CANVAS_DIST = path.join(home, 'old-base/runtime/analog-canvas');
  const cli = script('novalab');
  const args = ['--base', base, 'start', '--foreground', '--workspace', home];
  const child = path.join(home, 'child.env');
  env.NOVOSENSE_SIM_SCRATCH = path.join(home, 'scratch');
  run(cli, args.slice(2), { ...env, NOVOSENSE_BASE_DIR: base });
  assert.ok(fs.readFileSync(child, 'utf8').split('\n').includes(`NOVOSENSE_ANALOG_CANVAS_DIST=${env.NOVOSENSE_ANALOG_CANVAS_DIST}`));
  fs.unlinkSync(child);
  const launch = (port, low, span) => {
    run(cli, args, env);
    const lines = fs.readFileSync(child, 'utf8').split('\n');
    assert.ok(lines.includes(`NOVOSENSE_CANVAS_PORT=${port}`));
    assert.ok(lines.includes(`NOVOSENSE_CANVAS_PORT_BASE=${low}`));
    assert.ok(lines.includes(`NOVOSENSE_CANVAS_PORT_SPAN=${span}`));
    assert.ok(lines.includes(`NOVOSENSE_ANALOG_CANVAS_DIST=${canvas}`));
    fs.unlinkSync(child);
  };
  launch(22000 + process.getuid() % 4000, 22000, 4000);
  write(path.join(base, 'config/site.env'), 'NOVOSENSE_CANVAS_PORT=23011\nNOVOSENSE_CANVAS_PORT_BASE=23000\nNOVOSENSE_CANVAS_PORT_SPAN=1000\n');
  launch(23011, 23000, 1000);
  write(path.join(home, '.novalab/user.env'), 'NOVOSENSE_CANVAS_PORT=24012\nNOVOSENSE_CANVAS_PORT_BASE=24000\nNOVOSENSE_CANVAS_PORT_SPAN=500\n');
  launch(24012, 24000, 500);
  env.NOVOSENSE_CANVAS_PORT = '1024';
  env.NOVOSENSE_CANVAS_PORT_BASE = '25000';
  env.NOVOSENSE_CANVAS_PORT_SPAN = '00010';
  launch(1024, 25000, 10);
  env.NOVOSENSE_CANVAS_PORT = 'abc';
  assert.match(run(cli, args, env, 2).stderr, /Canvas 端口/);
  assert.ok(!fs.existsSync(child));
});

test('launcher normalizes the local child connection but preserves an SSH tunnel', t => {
  const { home, base, env } = launcherFixture(t);
  prepareDsh(base);
  const launch = host => {
    run(script('novalab'), ['--base', base, 'start', '--foreground', '--workspace', home], {
      ...env, NOVOSENSE_SIM_SCRATCH: path.join(home, 'scratch'), RB_PORT_OVERRIDE: '27001',
      RB_PORT: '27002', NOVOSENSE_BRIDGE_PORT: '28001', VB_REMOTE_HOST: host,
      VB_LOCAL_PORT: '28002', VB_REMOTE_PORT: '65476',
    });
    return fs.readFileSync(path.join(home, 'child.env'), 'utf8').split('\n');
  };
  const local = launch('localhost');
  for (const key of ['RB_PORT_OVERRIDE', 'RB_PORT', 'NOVOSENSE_BRIDGE_PORT', 'VB_LOCAL_PORT', 'VB_REMOTE_PORT']) {
    assert.ok(local.includes(`${key}=27001`), key);
  }
  const remote = launch('example.invalid');
  assert.ok(remote.includes('VB_LOCAL_PORT=28002'));
  assert.ok(remote.includes('VB_REMOTE_PORT=65476'));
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
  write(path.join(home, '.novalab/user.env'), [...keys, 'NOVOSENSE_SHARED_SKILLS_DIR'].map(key => key + '=""').join('\n'));
  prepareDsh(base);
  const defaults = path.join(base, 'skills-default');
  fs.mkdirSync(path.join(defaults, 'current'), { recursive: true });
  for (const shared of [defaults, path.join(home, 'admin-skills')]) {
    if (shared !== defaults) write(sitePath, site + '\nNOVOSENSE_SHARED_SKILLS_DIR="' + shared + '"\n');
    const launchEnv = shared === defaults ? env : { ...env, NOVOSENSE_SHARED_SKILLS_DIR: '' };
    run(script('novalab'), ['--base', base, 'start', '--foreground', '--workspace', home], launchEnv);
    const lines = fs.readFileSync(path.join(home, 'child.env'), 'utf8').split('\n');
    for (const [i, key] of keys.entries()) assert.ok(lines.includes(key + '=' + values[i]), key);
    assert.ok(lines.includes('NOVOSENSE_SHARED_SKILLS_DIR=' + shared));
    const expectedIpcTmp = path.join(scratch, 'vb-cache', 'ipc-tmp');
    assert.ok(lines.includes('VB_REMOTE_SCRATCH_ROOT=' + expectedIpcTmp), 'VB_REMOTE_SCRATCH_ROOT must live inside vb-cache');
    assert.equal(fs.statSync(expectedIpcTmp).mode & 0o777, 0o700);
    assert.ok(lines.includes('VB_CACHE_DIR=' + path.join(scratch, 'vb-cache')));
    for (const dir of [scratch, path.join(scratch, 'vb-cache')]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
});

test('dsh-context verifies identical pinned bytes on cache hits and npm fetches before extraction', t => {
  const dir = temporary(t, path.join(tmpdir(), 'ns-upstream-'));
  const name = `dsh-context-${lockedValue('dsh-context', 'plugins')}.tgz`;
  const source = path.join(repo, 'upstream/dsh-context-cache', name);
  if (!hasFixtures(t, source, path.join(baseDir, 'dsh/node_modules'))) return;
  const cache = path.join(dir, 'cache');
  const cached = path.join(cache, name);
  const bad = path.join(dir, 'tampered.tgz');
  const output = path.join(dir, 'offline.tgz');
  const original = fs.readFileSync(source);
  assert.equal(createHash('sha256').update(original).digest('hex'), lockedValue('dshContextUpstreamSha256'));
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 1;
  write(bad, changed);
  write(cached, original);
  const args = [path.join(repo, 'patches/dsh-context/build-offline-dsh-context.mjs'), '--cache-dir', cache, '--base-dsh-dir', path.join(baseDir, 'dsh'), '--out', output];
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
  const { base, home, env, runtime, bin } = launcherFixture(t);
  prepareDsh(base);
  const site = path.join(base, 'config/site.env');
  run('mkfifo', [site], env);
  const cli = script('novalab');
  assert.match(run(cli, ['--base', base, 'init'], env, 2).stderr, /站点配置/);
  fs.unlinkSync(site);
  // Hold the launcher itself after lock acquisition, without relying on a
  // non-regular site.env being accepted or leaving a blocked child behind.
  const mkdir = path.join(bin, 'mkdir');
  write(mkdir, '#!/bin/bash\nif [[ $3 == "$HOME/.novalab" ]]; then kill -STOP "$PPID"; fi\nexec /usr/bin/mkdir "$@"\n', 0o700);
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
  fs.unlinkSync(mkdir);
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
  const cli = script('novalab');
  const flags = ['--base', base, 'start', '--foreground', '--workspace', home];
  const user = path.join(home, '.novalab/user.env');
  const locale = path.join(home, '.novalab/dsh/profiles/web/cordis.patch.yml');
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
  const cli = script('novalab');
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
    write(path.join(base, 'bin/novosense-firefox'), '#!/bin/sh\necho legacy > "$HOME/opened"\n', 0o700);
    write(path.join(base, 'bin/novalab-firefox'), '#!/bin/sh\necho opened > "$HOME/opened"\n', 0o700);
    run(cli, [...flags, 'open'], env);
    assert.equal(fs.readFileSync(path.join(home, 'opened'), 'utf8'), 'opened\n');
    fs.unlinkSync(path.join(base, 'bin/novalab-firefox'));
    run(cli, [...flags, 'open'], env);
    assert.equal(fs.readFileSync(path.join(home, 'opened'), 'utf8'), 'legacy\n');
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


// --detach and orphaned IME self-healing regression tests
test('novalab-firefox --detach returns promptly while detached Firefox stays alive', async t => {
  const { home, base, bin, runtime, env } = launcherFixture(t);
  write(path.join(bin, 'python3.11'), '#!/bin/sh\nexit 0\n', 0o700);
  const pidFile = path.join(home, 'ff.pid');
  const stubFf = path.join(home, 'fake-firefox');
  write(stubFf, `#!/bin/sh\necho $$ > "${pidFile}"\nsleep 30\n`, 0o700);

  const res = run(script('novalab-firefox'), [
    '--base', base, '--firefox', stubFf, '--system-ime', '--detach', 'http://127.0.0.1:17000/',
  ], { ...env, DISPLAY: ':99' });
  assert.match(res.stderr, /已在后台启动/);
  assert.ok(fs.existsSync(pidFile), 'detached firefox stub must have started');
  const ffPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(ffPid > 0);
  t.after(() => { try { process.kill(ffPid, 'SIGKILL'); } catch {} });
  process.kill(ffPid, 0);
  assert.ok(fs.existsSync(path.join(runtime, 'firefox.log')));
});

test('novalab-firefox self-heals orphaned portable IME daemons but refuses live Firefox', async t => {
  const { home, base, bin, runtime, env } = launcherFixture(t);
  write(path.join(bin, 'python3.11'), '#!/bin/sh\nexit 0\n', 0o700);
  const imeDir = path.join(base, 'runtime/ime');
  write(path.join(imeDir, 'IME_MARKER'), 'portable\n');
  for (const exe of ['ibus-daemon', 'ibus', 'ibus-ui-gtk3', 'ibus-engine-rime', 'dbus-daemon']) {
    write(path.join(imeDir, 'bin', exe), '#!/bin/sh\nexit 1\n', 0o700);
  }
  for (const rel of ['immodules/im-ibus.so', 'share/dbus/session.conf.template', 'share/ibus/component/rime.xml.template', 'share/glib-2.0/schemas/gschemas.compiled']) {
    write(path.join(imeDir, rel), 'stub\n', 0o600);
  }
  const display = ':88';
  const imeRunDir = path.join(runtime, 'ime', 'disp-_88');
  fs.mkdirSync(path.join(imeRunDir, 'lock'), { recursive: true, mode: 0o700 });

  // 1. Spawn a truly orphaned portable IME dummy process (reparented to init/subreaper, no launcher flock, no live Firefox)
  const orphanPid = Number(run('/bin/sh', ['-c', 'NOVOSENSE_IME_SESSION="$1" /bin/sleep 60 </dev/null >/dev/null 2>&1 & echo $!', '--', imeRunDir], env).stdout.trim());
  assert.ok(orphanPid > 0);
  t.after(() => { try { process.kill(orphanPid, 'SIGKILL'); } catch {} });
  write(path.join(imeRunDir, 'lock/dbus.pid'), `${orphanPid}\n`, 0o600);

  const stubFf = path.join(home, 'fake-firefox');
  write(stubFf, '#!/bin/sh\nexit 0\n', 0o700);
  const res = run(script('novalab-firefox'), [
    '--base', base, '--ime-dir', imeDir, '--firefox', stubFf, 'http://127.0.0.1:17000/',
  ], { ...env, DISPLAY: display }, 3);
  assert.match(res.stderr, /自动清理/);
  assert.doesNotMatch(res.stderr, /发现尚未退出的旧会话/);
  let alive = true;
  try { process.kill(orphanPid, 0); } catch { alive = false; }
  assert.equal(alive, false, 'orphaned portable IME process must be cleaned up automatically');

  // 2. When lock/firefox.pid points to a live Firefox of the same session, refuse instead of killing it
  fs.mkdirSync(path.join(imeRunDir, 'lock'), { recursive: true, mode: 0o700 });
  const liveFf = spawn('/bin/sleep', ['60'], {
    env: { ...env, NOVOSENSE_IME_SESSION: imeRunDir },
    stdio: 'ignore',
  });
  t.after(() => { try { liveFf.kill('SIGKILL'); } catch {} });
  write(path.join(imeRunDir, 'lock/firefox.pid'), `${liveFf.pid}\n`, 0o600);
  const blocked = run(script('novalab-firefox'), [
    '--base', base, '--ime-dir', imeDir, '--firefox', stubFf, 'http://127.0.0.1:17000/',
  ], { ...env, DISPLAY: display }, 3);
  assert.match(blocked.stderr, /仍在运行的旧内置 Firefox/);
  process.kill(liveFf.pid, 0);
});

test('novalab-firefox whitelists bundled fonts in user.js for Linux content sandbox and preserves it after login scrub', t => {
  const tmp = fs.mkdtempSync(path.join(tmpdir(), 'novosense-ff-fonts-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const base = path.join(tmp, 'base');
  const home = path.join(tmp, 'home');
  const profileDir = path.join(tmp, 'profile');
  fs.mkdirSync(path.join(base, 'runtime/fonts'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  write(path.join(base, 'runtime/fonts/FONTS_MARKER'), 'ok\n');
  const stubFf = path.join(home, 'fake-firefox');
  const seenUserJs = path.join(home, 'seen-user.js');
  write(stubFf, `#!/bin/sh\ncp "${profileDir}/user.js" "${seenUserJs}"\nexit 0\n`, 0o700);
  const env = { ...process.env, HOME: home, DISPLAY: ':99' };
  delete env.FONTCONFIG_FILE;

  const dry = run(script('novalab-firefox'), [
    '--dry-run', '--base', base, '--system-ime', '--profile', profileDir, '--firefox', stubFf, 'http://127.0.0.1:17001/?token=secret123',
  ], env);
  assert.match(dry.stdout, new RegExp(`FIREFOX_FONT_SANDBOX_WHITELIST=${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/runtime/fonts/,`));
  assert.match(dry.stdout, /fontconfig\/[0-9a-f]{12}\/$/m);

  run(script('novalab-firefox'), [
    '--base', base, '--system-ime', '--headless', '--profile', profileDir, '--firefox', stubFf, 'http://127.0.0.1:17001/?token=secret123',
  ], env);

  const during = fs.readFileSync(seenUserJs, 'utf8');
  assert.match(during, /BEGIN novosense-firefox-fonts/);
  assert.match(during, /user_pref\("security\.sandbox\.content\.read_path_whitelist"/);
  assert.match(during, /runtime\/fonts\//);
  assert.match(during, /BEGIN novosense-firefox-login/);
  assert.match(during, /secret123/);

  const after = fs.readFileSync(path.join(profileDir, 'user.js'), 'utf8');
  assert.match(after, /BEGIN novosense-firefox-fonts/, 'font sandbox whitelist must survive login scrub on exit');
  assert.match(after, /security\.sandbox\.content\.read_path_whitelist/);
  assert.doesNotMatch(after, /secret123/, 'login token must still be scrubbed on exit');
});

test('novalab-firefox isolates XDG/dconf, matches display IBus bus file, and tracks managed proxy state', t => {
  const { home, bin, runtime, env: baseEnv } = launcherFixture(t);
  const origXdg = path.join(home, 'orig-xdg');
  const otherBus = path.join(origXdg, 'ibus/bus/other-unix-10');
  const busFile = path.join(origXdg, 'ibus/bus/mock-unix-99');
  const profileDir = path.join(home, 'profile');
  fs.mkdirSync(path.dirname(busFile), { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  write(otherBus, 'IBUS_ADDRESS=unix:path=/tmp/other-ibus.sock\n');
  write(busFile, 'IBUS_ADDRESS=unix:path=/tmp/mock-ibus.sock\n');
  const stubFf = path.join(home, 'fake-firefox');
  write(stubFf, '#!/bin/sh\nexit 0\n', 0o700);
  // Build a clean PATH without system ibus while reusing launcherFixture's synthetic `id` stub
  const cleanBin = path.join(home, 'clean-bin');
  fs.mkdirSync(cleanBin, { recursive: true });
  fs.symlinkSync(path.join(bin, 'id'), path.join(cleanBin, 'id'));
  for (const cmd of ['bash', 'sh', 'readlink', 'realpath', 'tr', 'mkdir', 'chmod', 'stat', 'mktemp', 'mv', 'rm', 'cat', 'grep', 'awk', 'tail', 'dirname', 'printf', 'env', 'node']) {
    for (const dir of ['/usr/bin', '/bin', path.dirname(process.execPath)]) {
      const full = path.join(dir, cmd);
      if (fs.existsSync(full) && !fs.existsSync(path.join(cleanBin, cmd))) {
        fs.symlinkSync(full, path.join(cleanBin, cmd));
      }
    }
  }
  const env = { ...baseEnv, HOME: home, DISPLAY: ':99.0', XDG_CONFIG_HOME: origXdg, PATH: cleanBin };
  delete env.IBUS_ADDRESS;
  delete env.IBUS_ADDRESS_FILE;
  delete env.NOVOSENSE_FIREFOX_USE_SYSTEM_PROXY;
  delete env.NOVOSENSE_FIREFOX_ALLOW_DCONF;

  const dry = run(script('novalab-firefox'), [
    '--dry-run', '--base', path.join(home, 'no-base'), '--system-ime', '--profile', profileDir, '--firefox', stubFf, 'http://127.0.0.1:17001/',
  ], env);
  assert.match(dry.stdout, /FIREFOX_ENV GSETTINGS_BACKEND=memory/);
  assert.match(dry.stdout, new RegExp(`FIREFOX_ENV XDG_CONFIG_HOME=${runtime.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/firefox-xdg/config`));
  assert.match(dry.stdout, new RegExp(`FIREFOX_ENV IBUS_ADDRESS_FILE=${busFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  // ALLOW_DCONF=1 omits GSETTINGS_BACKEND=memory while keeping /tmp XDG isolation
  const dryDconf = run(script('novalab-firefox'), [
    '--dry-run', '--base', path.join(home, 'no-base'), '--system-ime', '--profile', profileDir, '--firefox', stubFf, 'http://127.0.0.1:17001/',
  ], { ...env, NOVOSENSE_FIREFOX_ALLOW_DCONF: '1' });
  assert.doesNotMatch(dryDconf.stdout, /GSETTINGS_BACKEND=memory/);

  // Ambiguous bus files for the same display (neither matching machine-id) are skipped
  write(path.join(origXdg, 'ibus/bus/ambig-unix-99'), 'IBUS_ADDRESS=unix:path=/tmp/ambig.sock\n');
  const dryAmbig = run(script('novalab-firefox'), [
    '--dry-run', '--base', path.join(home, 'no-base'), '--system-ime', '--profile', profileDir, '--firefox', stubFf, 'http://127.0.0.1:17001/',
  ], env);
  assert.doesNotMatch(dryAmbig.stdout, /IBUS_ADDRESS_FILE=/);

  // Unmanaged prefs.js network.proxy.type=0 must NOT be stripped if launcher never managed proxy
  write(path.join(profileDir, 'prefs.js'), 'user_pref("browser.foo", true);\nuser_pref("network.proxy.type", 0);\n');
  run(script('novalab-firefox'), [
    '--base', path.join(home, 'no-base'), '--system-ime', '--headless', '--profile', profileDir, '--firefox', stubFf, 'http://127.0.0.1:17001/',
  ], { ...env, NOVOSENSE_FIREFOX_USE_SYSTEM_PROXY: '1' });
  assert.match(fs.readFileSync(path.join(profileDir, 'prefs.js'), 'utf8'), /user_pref\("network\.proxy\.type", 0\);/, 'unmanaged prefs.js direct setting must be preserved');

  // Once launcher manages proxy in user.js, toggling USE_SYSTEM_PROXY=1 cleans both user.js and prefs.js
  run(script('novalab-firefox'), [
    '--base', path.join(home, 'no-base'), '--system-ime', '--headless', '--profile', profileDir, '--firefox', stubFf, 'http://127.0.0.1:17001/',
  ], env);
  assert.match(fs.readFileSync(path.join(profileDir, 'user.js'), 'utf8'), /user_pref\("network\.proxy\.type", 0\);/);

  run(script('novalab-firefox'), [
    '--base', path.join(home, 'no-base'), '--system-ime', '--headless', '--profile', profileDir, '--firefox', stubFf, 'http://127.0.0.1:17001/',
  ], { ...env, NOVOSENSE_FIREFOX_USE_SYSTEM_PROXY: '1' });
  assert.equal(fs.existsSync(path.join(profileDir, 'user.js')), false, 'managed proxy-only user.js should be removed on opt-out');
  const prefsAfter = fs.readFileSync(path.join(profileDir, 'prefs.js'), 'utf8');
  assert.match(prefsAfter, /user_pref\("browser\.foo", true\);/);
  assert.doesNotMatch(prefsAfter, /network\.proxy\.type/, 'stale managed network.proxy.type=0 must be stripped from prefs.js on opt-out');
});

test('novalab reads NOVOSENSE_SHARED_DIR from site.env to auto-discover shared multi-IC cadence-index', t => {
  const { home, base, env } = launcherFixture(t);
  prepareDsh(base);
  const shared = path.join(home, 'dsh-shared');
  write(path.join(shared, 'cadence-index/IC231/search.sqlite'), '');
  write(path.join(base, 'config/site.env'), `NOVOSENSE_SHARED_DIR="${shared}"\nNOVOSENSE_FASTHUB_URL="http://192.168.6.44:8080"\n`);
  const cleanEnv = { ...env, NOVOSENSE_SIM_SCRATCH: path.join(home, 'scratch') };
  delete cleanEnv.NOVOSENSE_SHARED_DIR;
  delete cleanEnv.NOVOSENSE_CADENCE_INDEX_DIR;
  run(script('novalab'), ['--base', base, 'start', '--foreground', '--workspace', home], cleanEnv);
  const childEnv = fs.readFileSync(path.join(home, 'child.env'), 'utf8');
  assert.equal(childEnv.match(/^NOVOSENSE_SHARED_DIR=(.*)$/m)?.[1], shared);
  assert.equal(childEnv.match(/^NOVOSENSE_CADENCE_INDEX_DIR=(.*)$/m)?.[1], path.join(shared, 'cadence-index'));
});
