import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('../novosense-firefox', import.meta.url));
const direct = 'user_pref("network.proxy.type", 0);\n';
const motion = 'user_pref("general.smoothScroll", false);\nuser_pref("ui.prefersReducedMotion", 1);\n';
const proxy = '// BEGIN novosense-firefox-proxy\n' + direct + '// END novosense-firefox-proxy\n';
const vnc = '// BEGIN novosense-firefox-vnc\n' + motion + '// END novosense-firefox-vnc\n';
const custom = 'user_pref("custom.keep", true);\n';
const disable = { NOVOSENSE_FIREFOX_VNC_OPTIMIZE: '0' };
const systemProxy = { NOVOSENSE_FIREFOX_USE_SYSTEM_PROXY: '1' };

function fixture(t, withNode) {
  const home = fs.mkdtempSync('/tmp/novalab-vnc-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  const base = path.join(home, 'base');
  const firefox = path.join(base, 'runtime/firefox/firefox');
  const profile = path.join(home, 'profile');
  const user = path.join(profile, 'user.js');
  const prefs = path.join(profile, 'prefs.js');
  fs.mkdirSync(bin);
  fs.mkdirSync(profile);
  fs.mkdirSync(path.dirname(firefox), { recursive: true });
  // Limit PATH even on hosts with a system Node. Keep the real UID for ownership checks.
  for (const cmd of ['awk', 'chmod', 'env', 'mkdir', 'mktemp', 'mv', 'readlink', 'realpath', 'rm', 'stat', 'tr']) {
    fs.symlinkSync('/usr/bin/' + cmd, path.join(bin, cmd));
  }
  fs.writeFileSync(path.join(bin, 'id'), `#!/bin/sh
if [ "$1" = -un ]; then echo "${home.slice('/tmp/novalab-'.length)}"; else exec /usr/bin/id "$@"; fi
`, { mode: 0o700 });
  if (withNode) fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.writeFileSync(firefox, `#!/bin/sh
[ ! -f "$3/user.js" ] || /bin/cat "$3/user.js"
`, { mode: 0o700 });

  function launchRaw(env = {}, args = [], status = 0) {
    const result = spawnSync(launcher, [
      '--base', base, '--system-ime', '--profile', profile, '--headless', ...args,
    ], { env: { HOME: home, PATH: bin, LANG: 'C.UTF-8', ...env }, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    return result;
  }
  function launch(env = {}, args = [], status = 0) {
    return launchRaw(env, args, status).stdout;
  }
  return { bin, user, prefs, firefox, launch, launchRaw };
}

for (const withNode of [true, false]) {
  const mode = withNode ? 'Node' : 'no Node';

  test(`Firefox VNC (${mode}): defaults are idempotent and independent of direct proxy`, t => {
    const { user, prefs, launch } = fixture(t, withNode);
    assert.equal(launch(), proxy + vnc);
    assert.equal(launch(), proxy + vnc);
    assert.equal(fs.statSync(user).mode & 0o777, 0o600);
    // Simulate Firefox saving preferences on exit.
    fs.writeFileSync(prefs, custom + direct + motion);
    assert.equal(launch(disable), proxy);
    assert.equal(fs.readFileSync(prefs, 'utf8'), custom + direct);
    assert.equal(launch(), proxy + vnc);
    fs.writeFileSync(prefs, custom + direct + motion);
    assert.equal(launch(systemProxy), vnc);
    assert.equal(fs.readFileSync(prefs, 'utf8'), custom + motion);
    assert.equal(launch({ ...disable, ...systemProxy }), '');
    assert.equal(fs.existsSync(user), false);
    assert.equal(fs.readFileSync(prefs, 'utf8'), custom);
    assert.equal(launch(), proxy + vnc);
    fs.writeFileSync(prefs, custom + direct + motion);
    assert.equal(launch({ ...disable, ...systemProxy }), '');
    assert.equal(fs.existsSync(user), false);
    assert.equal(fs.readFileSync(prefs, 'utf8'), custom);
  });

  test(`Firefox VNC (${mode}): retain unmanaged and changed preferences`, t => {
    const { user, prefs, launch } = fixture(t, withNode);
    fs.writeFileSync(user, custom);
    fs.writeFileSync(prefs, motion + direct);
    const off = { ...disable, ...systemProxy };
    assert.equal(launch(off), custom);
    assert.equal(fs.readFileSync(prefs, 'utf8'), motion + direct);
    assert.equal(launch(systemProxy), custom + vnc);
    const changed = 'user_pref("general.smoothScroll", true);\nuser_pref("ui.prefersReducedMotion", 0);\n';
    fs.writeFileSync(prefs, changed + direct);
    assert.equal(launch(off), custom);
    assert.equal(fs.readFileSync(prefs, 'utf8'), changed + direct);
  });

  test(`Firefox VNC (${mode}): malformed markers, invalid env, and symlinks abort before cleanup`, t => {
    const { user, prefs, launchRaw } = fixture(t, withNode);
    fs.writeFileSync(prefs, motion + direct);
    for (const broken of [
      vnc.split('// END')[0],
      '// END novosense-firefox-vnc\n',
      '// BEGIN novosense-firefox-vnc\n// BEGIN novosense-firefox-vnc\n// END novosense-firefox-vnc\n',
      vnc.replace(motion, proxy),
      vnc.replace('END novosense-firefox-vnc', 'END novosense-firefox-proxy'),
    ]) {
      fs.writeFileSync(user, custom + broken);
      const res = launchRaw({ ...disable, ...systemProxy }, [], 3);
      assert.match(res.stderr, /托管块标记不匹配|Nested|Unexpected|Missing|无法写入/);
      assert.equal(fs.readFileSync(user, 'utf8'), custom + broken);
      assert.equal(fs.readFileSync(prefs, 'utf8'), motion + direct);
    }
    fs.writeFileSync(user, custom);
    const badEnv = launchRaw({ NOVOSENSE_FIREFOX_VNC_OPTIMIZE: 'false' }, [], 3);
    assert.match(badEnv.stderr, /NOVOSENSE_FIREFOX_VNC_OPTIMIZE/);
    assert.equal(fs.readFileSync(user, 'utf8'), custom);

    fs.writeFileSync(user, vnc);
    fs.renameSync(prefs, prefs + '.original');
    fs.symlinkSync(prefs + '.original', prefs);
    const sym = launchRaw(disable, [], 3);
    assert.match(sym.stderr, /拒绝软链/);
    assert.equal(fs.readFileSync(user, 'utf8'), vnc);
    assert.equal(fs.readFileSync(prefs, 'utf8'), motion + direct);
  });
}

test('Firefox VNC (no Node): existing custom profile does not acquire a proxy override', t => {
  const { user, prefs, launch } = fixture(t, false);
  fs.writeFileSync(user, custom);
  fs.writeFileSync(prefs, direct + motion);
  assert.equal(launch(), custom + vnc);
  assert.equal(launch(disable), custom);
  assert.equal(fs.readFileSync(prefs, 'utf8'), direct);
});

test('Firefox VNC: explicit browser opts in and login cleanup leaves the VNC block intact', t => {
  const { user, firefox, launch } = fixture(t, true);
  const args = ['--firefox', firefox];
  assert.equal(launch({}, args), proxy);
  const during = launch({ NOVOSENSE_FIREFOX_VNC_OPTIMIZE: '1' }, [...args, 'http://127.0.0.1/?token=demo']);
  assert.match(during, /BEGIN novosense-firefox-login/);
  assert.ok(during.includes(vnc));
  assert.equal(fs.readFileSync(user, 'utf8'), proxy + vnc);
  assert.equal(launch({}, args), proxy);
});

test('Firefox VNC (no Node): stale fonts block is pruned and does not block restoring direct proxy', t => {
  const { user, launch } = fixture(t, false);
  const staleFonts = '// BEGIN novosense-firefox-fonts\nuser_pref("security.sandbox.content.read_path_whitelist", "/old/");\n// END novosense-firefox-fonts\n';
  fs.writeFileSync(user, staleFonts + '\n');
  assert.equal(launch(systemProxy), vnc);
  assert.equal(launch(), proxy + vnc);
});

test('Firefox VNC: auto-selected system Firefox disables VNC optimization by default', t => {
  const { bin, launch } = fixture(t, true);
  const sysFirefox = path.join(bin, 'firefox');
  fs.writeFileSync(sysFirefox, '#!/bin/sh\n[ ! -f "$3/user.js" ] || /bin/cat "$3/user.js"\n', { mode: 0o700 });
  assert.equal(launch({}, ['--system-firefox']), proxy);
  assert.equal(launch({ NOVOSENSE_FIREFOX_VNC_OPTIMIZE: '1' }, ['--system-firefox']), proxy + vnc);
});
