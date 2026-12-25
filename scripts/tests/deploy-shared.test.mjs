import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../deploy-base.sh', import.meta.url));
const read = file => readFileSync(file, 'utf8');
const mode = path => statSync(path).mode & 0o7777;
const write = (file, data, mode = 0o644) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data, { mode });
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'novalab-deploy-'));
  t.after(() => {
    execFileSync('find', [root, '-uid', String(process.getuid()), '-type', 'd', '-exec', 'chmod', 'u+w', '--', '{}', '+']);
    rmSync(root, { recursive: true });
  });
  const base = join(root, 'base'), releases = join(root, 'novalab'), shared = join(root, 'dsh-shared');
  const defaults = join(base, 'skills-default'), skills = join(shared, 'shared-skills');
  const live = join(skills, 'current'), site = join(shared, 'site.env');
  const current = join(releases, 'current'), snapshot = join(current, 'config/site.env');
  const reference = 'ns-existing/references/data.txt';
  write(join(base, 'manifest/BASE_MARKER'), 'novosense-analog-agent-base\n');
  write(join(base, 'plugins-offline/package.tgz'), 'fixture');
  write(join(base, 'config/site.env.example'), 'NOVOSENSE_FASTHUB_URL="http://example"\n# NOVOSENSE_TELEMETRY_DIR=""\nNOVOSENSE_ADMIN_USERS=""\n');
  write(join(base, 'bin/novosense-dsh'), '#!/bin/sh\n', 0o755);
  write(join(base, 'runtime/node/bin/node'), '#!/bin/sh\nexec "' + process.execPath + '" "$@"\n', 0o755);
  write(join(base, 'scripts/check-env.sh'), '#!/bin/sh\ntest -s "$2/config/site.env"\n', 0o755);
  write(join(defaults, 'current/ns-existing/SKILL.md'), 'existing');
  write(join(defaults, 'current', reference), 'v1');
  write(join(defaults, 'registry.json'), JSON.stringify([{ name: 'ns-existing', tier: 'catalog', title: 'Existing' }]));
  function prepare() {
    execFileSync('bash', ['-ec', '(cd plugins-offline && sha256sum package.tgz > SHA256SUMS); ' +
      'find . -type f ! -path ./manifest/SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > manifest/SHA256SUMS'], { cwd: base });
  }
  function run(...args) {
    prepare();
    return spawnSync('bash', [script, ...args], { encoding: 'utf8', timeout: 10000, input: 'y\n' });
  }
  const release = (id, ...args) => run('--source', base, '--releases-dir', releases, '--release-id', id, ...args);
  function deploy(id, ...args) {
    const result = release(id, ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stderr;
  }
  return { root, base, releases, shared, defaults, skills, live, site, current, snapshot, reference, prepare, run, deploy, release };
}

test('versioned deploy provisions sticky shared directories, site snapshot before --check and initial skills', t => {
  const { shared, skills, site, snapshot, live, deploy } = fixture(t);
  const log = deploy('v1', '--check');
  assert.match(log, /NOVOSENSE_FASTHUB_URL/);
  assert.match(log, /已初始化默认公司技能/);
  assert.equal(mode(skills), 0o755);
  assert.equal(mode(site), 0o644);
  assert.equal(mode(snapshot), 0o444);
  assert.equal(read(snapshot), read(site));
  assert.ok(read(site).includes('NOVOSENSE_ADMIN_USERS="' + userInfo().username + '"'));
  for (const [key, dir] of [['SHARED_SKILLS', 'shared-skills'], ['SKILL_SUBMISSIONS', 'skills-submissions'], ['TELEMETRY', 'telemetry']]) {
    assert.ok(read(site).split('\n').includes('NOVOSENSE_' + key + '_DIR="' + join(shared, dir) + '"'));
    if (dir === 'shared-skills') continue;
    const path = join(shared, dir);
    assert.equal(mode(path), 0o1777);
    if (spawnSync('setfacl', ['--version']).status === 0 && !log.includes('default ACL unavailable')) {
      const acl = execFileSync('getfacl', ['-cp', '--', path], { encoding: 'utf8' });
      assert.ok(acl.includes('default:user:' + userInfo().username + ':r-x'));
      assert.match(acl, /^default:group::---$/m);
      assert.match(acl, /^default:other::---$/m);
    }
  }
  assert.equal(mode(join(live, 'ns-existing')), 0o755);
  assert.equal(mode(join(live, 'ns-existing/SKILL.md')), 0o644);
  assert.match(read(join(live, 'ns-index/SKILL.md')), /ns-existing/);
});

test('unchanged built-ins preserve the live inodes, registry, index and backup state', t => {
  const { live, skills, deploy } = fixture(t);
  deploy('v1');
  const files = [join(live, 'ns-existing/SKILL.md'), join(live, 'ns-index/SKILL.md'), join(skills, 'registry.json')];
  const identity = file => [statSync(file).ino, statSync(file).mtimeMs];
  const before = files.map(identity);
  assert.match(deploy('v2', '--sync-builtin-skills', 'auto'), /unchanged\) 1/);
  assert.deepEqual(files.map(identity), before);
  assert.equal(existsSync(join(skills, 'backup/ns-existing.prev')), false);
});

test('non-TTY prompt ignores piped yes, auto merges nested content and registry, rollback preserves shared state', t => {
  const { defaults, skills, live, site, current, snapshot, reference, run, releases, deploy } = fixture(t);
  deploy('v1');
  const custom = join(live, 'ns-custom/SKILL.md'), registry = join(skills, 'registry.json');
  const row = { name: 'ns-custom', tier: 'catalog', title: 'Custom', reviewedBy: 'alice' };
  write(custom, 'custom');
  const inode = statSync(custom).ino;
  write(registry, JSON.stringify([...JSON.parse(read(registry)), row]));
  const before = read(registry);
  write(site, read(site).replace('http://example', 'http://private-gateway'));
  write(join(defaults, 'current', reference), 'v2');
  write(join(defaults, 'current/ns-added/SKILL.md'), 'added');
  write(join(defaults, 'registry.json'), JSON.stringify([{ name: 'ns-existing', title: 'New' }, { name: 'ns-added' }]));
  const report = deploy('v2');
  assert.match(report, /added\) ns-added.*modified\) ns-existing.*custom\) 1/);
  assert.match(report, /--sync-builtin-skills auto/);
  assert.equal(read(registry), before);
  assert.equal(read(join(live, reference)), 'v1');
  assert.equal(existsSync(join(live, 'ns-added')), false);
  assert.equal(existsSync(join(skills, 'backup')), false);
  deploy('v2', '--sync-builtin-skills', 'auto', '--check');
  const prev = join(skills, 'backup/ns-existing.prev/references/data.txt');
  assert.equal(read(prev), 'v1');
  assert.equal(read(join(live, reference)), 'v2');
  assert.equal(read(join(live, 'ns-added/SKILL.md')), 'added');
  assert.equal(read(custom), 'custom');
  assert.equal(statSync(custom).ino, inode);
  const rows = JSON.parse(read(registry));
  assert.deepEqual(rows.find(r => r.name === row.name), row);
  assert.equal(rows.find(r => r.name === 'ns-existing').title, 'New');
  assert.ok(Date.parse(rows.find(r => r.name === 'ns-added').updatedAt));
  assert.match(read(join(live, 'ns-index/SKILL.md')), /ns-custom/);
  assert.equal(read(snapshot), read(site));
  assert.match(read(snapshot), /http:\/\/private-gateway/);
  write(join(defaults, 'current', reference), 'v3');
  deploy('v3', '--sync-builtin-skills', 'auto');
  assert.equal(read(prev), 'v2');
  const result = run('--releases-dir', releases, '--rollback', 'v1', '--check');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(current), 'releases/v1');
  assert.match(read(snapshot), /http:\/\/example/);
  assert.match(read(site), /http:\/\/private-gateway/);
  assert.equal(read(join(live, reference)), 'v3');
});

test('classic prefix and opted-out deployment stay independent, migration fills gaps and preserves administrator values', t => {
  const { root, base, shared, snapshot, run, deploy } = fixture(t);
  const legacy = 'NOVOSENSE_FASTHUB_URL="http://legacy"\nNOVOSENSE_ADMIN_USERS="admin,admin2"\nNOVOSENSE_TELEMETRY_DIR=""\nNOVOSENSE_EDA_PROFILES="ic618=/apps/eda/ic618.csh,ic251=/apps/eda/ic251.csh"\nNOVOSENSE_EDA_PROFILE="ic618"\n';
  write(join(base, 'config/site.env'), legacy);
  const classic = run('--source', base, '--prefix', join(root, 'classic'));
  assert.equal(classic.status, 0, classic.stderr);
  deploy('v1', '--no-shared-dir');
  assert.equal(existsSync(shared), false);
  assert.equal(read(snapshot), legacy);
  const other = join(root, 'other site');
  deploy('v2', '--shared-dir', other, '--sync-builtin-skills', 'skip');
  assert.match(read(snapshot), /http:\/\/legacy/);
  assert.match(read(snapshot), /"admin,admin2"/);
  assert.ok(read(snapshot).includes('NOVOSENSE_EDA_PROFILES="ic618=/apps/eda/ic618.csh,ic251=/apps/eda/ic251.csh"'));
  assert.ok(read(snapshot).includes('NOVOSENSE_EDA_PROFILE="ic618"'));
  assert.ok(read(snapshot).includes('NOVOSENSE_TELEMETRY_DIR="' + join(other, 'telemetry') + '"'));
  assert.equal(existsSync(join(other, 'shared-skills/current')), false);
  assert.equal(read(snapshot), read(join(other, 'site.env')));
});

test('shared and nested skill symlinks are rejected without moving current or overwriting targets', t => {
  const { root, shared, live, current, release, deploy } = fixture(t);
  const victim = join(root, 'victim');
  mkdirSync(victim, { mode: 0o700 });
  for (const name of ['', 'shared-skills', 'skills-submissions', 'telemetry', 'simulation', 'feedback', 'site.env']) {
    const link = join(shared, name);
    symlinkSync(victim, link);
    const result = release('bad');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /symlink/);
    assert.equal(mode(victim), 0o700);
    rmSync(link);
    mkdirSync(shared, { recursive: true });
  }
  deploy('v1');
  symlinkSync(victim, join(live, 'ns-existing/escape'));
  assert.notEqual(release('v2', '--sync-builtin-skills', 'auto').status, 0);
  assert.equal(readlinkSync(current), 'releases/v1');
  assert.equal(mode(victim), 0o700);
});

test('simulation data survives deploy, stage and promotion, including sites without a previous simulation directory', t => {
  const { shared, releases, deploy, run, current } = fixture(t);
  const sim = join(shared, 'simulation'), history = join(sim, 'history');
  deploy('v1');
  assert.equal(mode(sim), 0o755);
  assert.equal(mode(history), 0o755);
  rmSync(sim, { recursive: true });
  deploy('v2', '--stage');
  assert.equal(existsSync(sim), false);
  const promote = () => run('--releases-dir', releases, '--promote', '--sync-builtin-skills', 'skip');
  const promoted = promote();
  assert.equal(promoted.status, 0, promoted.stderr);
  assert.equal(readlinkSync(current), 'releases/v2');
  const files = [join(sim, 'site.json'), join(history, 'previous.json')];
  const inodes = files.map(file => {
    write(file, 'preserved', 0o600);
    return statSync(file).ino;
  });
  deploy('v3');
  const before = [sim, history, ...files].map(file => statSync(file, { bigint: true }).ctimeNs);
  deploy('v4', '--stage');
  assert.deepEqual([sim, history, ...files].map(file => statSync(file, { bigint: true }).ctimeNs), before);
  assert.equal(promote().status, 0);
  for (const [i, file] of files.entries()) {
    assert.equal(read(file), 'preserved');
    assert.equal(statSync(file).ino, inodes[i]);
    assert.equal(mode(file), 0o644);
  }
});

test('deploy, stage and promotion reject linked simulation entries without touching targets or switching current', t => {
  const { root, shared, releases, release, deploy, current, run } = fixture(t);
  const sim = join(shared, 'simulation'), history = join(sim, 'history');
  const victim = join(root, 'victim');
  write(victim, 'private', 0o600);
  deploy('v1');
  deploy('v2', '--stage');
  for (const link of [join(sim, 'site.json'), join(history, 'previous.json')]) {
    for (const makeLink of [symlinkSync, linkSync]) {
      makeLink(victim, link);
      assert.notEqual(release('bad').status, 0);
      assert.notEqual(release('staged', '--stage').status, 0);
      assert.notEqual(run('--releases-dir', releases, '--promote').status, 0);
      rmSync(link);
    }
  }
  rmSync(history, { recursive: true });
  symlinkSync(root, history);
  assert.notEqual(release('bad').status, 0);
  assert.equal(mode(root), 0o700);
  assert.equal(read(victim), 'private');
  assert.equal(mode(victim), 0o600);
  assert.equal(readlinkSync(current), 'releases/v1');
});

test('failed environment check keeps the previous release, and successful auto can exchange live directories using bundled Python', t => {
  const { base, defaults, live, current, reference, deploy, release } = fixture(t);
  write(join(base, 'runtime/python/bin/python3.11'), '#!/bin/sh\nexec python3.11 "$@"\n', 0o755);
  deploy('v1');
  write(join(defaults, 'current', reference), 'upgraded');
  write(join(base, 'scripts/check-env.sh'), '#!/bin/sh\nexit 1\n');
  assert.notEqual(release('v2', '--check', '--sync-builtin-skills', 'auto').status, 0);
  assert.equal(readlinkSync(current), 'releases/v1');
  assert.equal(read(join(live, reference)), 'v1');
  deploy('v2', '--sync-builtin-skills', 'auto');
  assert.equal(read(join(live, reference)), 'upgraded');
});

test('R1 hardening: backup .prev.json stays in sync, provenance blocks custom-skill overwrite, site.env filters secrets and enforces alignment, multi-admin ACL verified', t => {
  const { root, base, releases, shared, defaults, skills, live, site, snapshot, reference, deploy, release } = fixture(t);

  // 1) Migration strips non-whitelisted/sensitive keys from legacy site.env
  const legacyWithSecret = [
    'NOVOSENSE_FASTHUB_URL="http://legacy-gw"',
    'OPENAI_API_KEY="sk-must-not-leak"',
    'FASTHUB_TOKEN="secret-token"',
    'NOVOSENSE_ADMIN_USERS="' + userInfo().username + ',colleague1"',
  ].join('\n') + '\n';
  write(join(base, 'config/site.env'), legacyWithSecret);
  deploy('v0', '--no-shared-dir');
  deploy('v1', '--check');
  assert.doesNotMatch(read(site), /OPENAI_API_KEY|sk-must-not-leak|FASTHUB_TOKEN|secret-token/);
  assert.match(read(site), /http:\/\/legacy-gw/);
  assert.ok(existsSync(join(skills, '.builtin-manifest.json')));

  // Verify ACL includes both current user and colleague1 (if colleague1 exists on host)
  const facl = execFileSync('getfacl', ['-p', '--', join(shared, 'skills-submissions')], { encoding: 'utf8' });
  assert.match(facl, new RegExp('^default:user:' + userInfo().username + ':r[-w]x', 'm'));
  const hasColleague1 = spawnSync('id', ['-u', 'colleague1']).status === 0;
  if (hasColleague1) {
    assert.match(facl, /^default:user:colleague1:r[-w]x/m);
  }

  // 2) Pre-existing custom corporate skill colliding with a newly shipped built-in must NOT be overwritten
  const collisionSkill = join(live, 'ns-colliding/SKILL.md');
  write(collisionSkill, 'custom corporate version');
  const collisionInode = statSync(collisionSkill).ino;
  const regPath = join(skills, 'registry.json');
  const regRows = JSON.parse(read(regPath));
  regRows.push({ name: 'ns-colliding', tier: 'catalog', title: 'Custom Corp', author: 'alice', reviewedBy: 'mortal' });
  write(regPath, JSON.stringify(regRows, null, 2));

  // Add a colliding built-in AND update existing built-in ns-existing
  write(join(defaults, 'current/ns-colliding/SKILL.md'), 'new builtin version');
  write(join(defaults, 'current', reference), 'v2');
  write(join(defaults, 'registry.json'), JSON.stringify([
    { name: 'ns-existing', tier: 'catalog', title: 'Existing v2' },
    { name: 'ns-colliding', tier: 'catalog', title: 'Builtin Colliding' },
  ]));
  const log = deploy('v2', '--sync-builtin-skills', 'auto', '--check');
  assert.match(log, /conflict\) ns-colliding/);
  assert.equal(read(collisionSkill), 'custom corporate version');
  assert.equal(statSync(collisionSkill).ino, collisionInode);

  // 3) backup/<name>.prev.json must record the previous registry entry alongside .prev
  const prevMeta = JSON.parse(read(join(skills, 'backup/ns-existing.prev.json')));
  assert.equal(prevMeta.name, 'ns-existing');
  assert.equal(prevMeta.title, 'Existing');

  // 4) Divergent path in site.env must fail closed
  write(site, read(site).replace(join(shared, 'shared-skills'), join(root, 'elsewhere-skills')));
  const mismatched = release('v3', '--sync-builtin-skills', 'auto');
  assert.notEqual(mismatched.status, 0);
  assert.match(mismatched.stderr, /site\.env path mismatch/);
});

test('R2 hardening: ACL revocation & missing getfacl fail-closed, commented secrets stripped, relative/dynamic paths rejected, strict provenance blocks admin-edited & pre-manifest overwrites', t => {
  const { root, base, shared, defaults, skills, live, site, reference, deploy, release } = fixture(t);
  const me = userInfo().username;
  const hasColleague1 = spawnSync('id', ['-u', 'colleague1']).status === 0;

  // 0) Malformed/ambiguous quoted value in legacy site.env must fail closed without creating shared site.env
  write(join(base, 'config/site.env'), 'NOVOSENSE_FASTHUB_URL="http://legacy-r2 # OPENAI_API_KEY=demo-disabled note="old"\n');
  deploy('v-malformed-src', '--no-shared-dir');
  const malformed = release('v-malformed-mig');
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /malformed quoted value/);
  assert.equal(existsSync(site), false);

  // 1) Legacy migration must strip commented-out secrets and inline comments (including quoted key=value in trailing comments)
  const legacySecret = [
    '# OPENAI_API_KEY="demo-disabled"',
    'NOVOSENSE_FASTHUB_URL="http://legacy-r2" # OPENAI_API_KEY="demo-disabled"',
    'NOVOSENSE_DEFAULT_LOCALE=zh # OPENAI_API_KEY="demo-disabled"',
    'NOVOSENSE_SKILL_SUBMISSIONS_DIR= # OPENAI_API_KEY="demo-disabled"',
    'NOVOSENSE_ADMIN_USERS="' + (hasColleague1 ? me + ',colleague1' : me) + '"',
  ].join('\n') + '\n';
  write(join(base, 'config/site.env'), legacySecret);
  deploy('v0', '--no-shared-dir');
  deploy('v1', '--check');
  assert.doesNotMatch(read(site), /OPENAI_API_KEY|demo-disabled/);
  assert.match(read(site), /^NOVOSENSE_FASTHUB_URL="http:\/\/legacy-r2"$/m);
  assert.match(read(site), /^NOVOSENSE_DEFAULT_LOCALE=zh$/m);
  assert.ok(read(site).includes('NOVOSENSE_SKILL_SUBMISSIONS_DIR="' + join(shared, 'skills-submissions') + '"'));

  // 2) Exact default ACL r-x and revocation of removed admin
  const subDir = join(shared, 'skills-submissions');
  const faclBefore = execFileSync('getfacl', ['-p', '--', subDir], { encoding: 'utf8' });
  assert.match(faclBefore, new RegExp('^default:user:' + me + ':r-x(?:\\s|$)', 'm'));
  if (hasColleague1) {
    assert.match(faclBefore, /^default:user:colleague1:r-x(?:\s|$)/m);
    write(site, read(site).replace(me + ',colleague1', me));
    deploy('v1b', '--check');
    const faclAfter = execFileSync('getfacl', ['-p', '--', subDir], { encoding: 'utf8' });
    assert.doesNotMatch(faclAfter, /^user:colleague1:/m);
    assert.doesNotMatch(faclAfter, /^default:user:colleague1:/m);
  }

  // 3) Admin-customized built-in (differs from .builtin-manifest.json sha256) must be classified as conflict and preserved
  write(join(live, reference), 'admin-customized-live');
  const customInode = statSync(join(live, reference)).ino;
  write(join(defaults, 'current', reference), 'v2-upstream-builtin');
  const conflictLog = deploy('v2', '--sync-builtin-skills', 'auto', '--check');
  assert.match(conflictLog, /conflict\) ns-existing/);
  assert.equal(read(join(live, reference)), 'admin-customized-live');
  assert.equal(statSync(join(live, reference)).ino, customInode);

  // 4) Legacy site without .builtin-manifest.json and missing registry entry must also classify differing skill as conflict
  rmSync(join(skills, '.builtin-manifest.json'));
  write(join(skills, 'registry.json'), '[]\n');
  write(join(defaults, 'current', reference), 'v3-upstream-builtin');
  const legacyConflictLog = deploy('v3', '--sync-builtin-skills', 'auto', '--check');
  assert.match(legacyConflictLog, /conflict\) ns-existing/);
  assert.equal(read(join(live, reference)), 'admin-customized-live');

  // 5) Relative path and dynamic variable paths in site.env must fail closed
  const origSite = read(site);
  for (const badVal of ['dsh-shared/shared-skills', '$HOME/dsh-shared/shared-skills', '$NOVOSENSE_BASE_DIR/skills-default', join(shared, 'shared-skills').replace('/', '//')]) {
    write(site, origSite.replace(join(shared, 'shared-skills'), badVal));
    const bad = release('v-bad-path');
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /static absolute path/);
  }
  write(site, origSite);

  // 6) Successful setfacl still requires getfacl to verify the installed ACL.
  const binNoFacl = join(root, 'bin-no-facl');
  mkdirSync(binNoFacl, { recursive: true });
  for (const cmd of ['bash', 'sh', 'awk', 'sed', 'grep', 'stat', 'realpath', 'dirname', 'basename', 'mkdir', 'chmod', 'cp', 'mv', 'rm', 'ln', 'mktemp', 'install', 'sha256sum', 'find', 'sort', 'xargs', 'id', 'flock', 'readlink', 'cat', 'timeout', 'date', 'tr', 'cut', 'head', 'tail', 'wc', 'setfacl']) {
    const found = spawnSync('which', [cmd], { encoding: 'utf8' }).stdout.trim();
    if (found) symlinkSync(found, join(binNoFacl, cmd));
  }
  const noFacl = spawnSync('bash', [script, '--source', base, '--releases-dir', join(root, 'novalab'), '--release-id', 'v-no-facl'], {
    encoding: 'utf8',
    timeout: 10000,
    env: { PATH: binNoFacl, HOME: process.env.HOME },
  });
  assert.notEqual(noFacl.status, 0);
  assert.match(noFacl.stderr, /setfacl and getfacl are required/);

  // A system without ACL tools may use a verified private SGID group.
  rmSync(join(binNoFacl, 'setfacl'));
  symlinkSync('/usr/bin/getent', join(binNoFacl, 'getent'));
  const missingTools = spawnSync('bash', [script, '--source', base, '--releases-dir', join(root, 'novalab'), '--release-id', 'v-sgid'], {
    encoding: 'utf8', timeout: 10000, env: { PATH: binNoFacl, HOME: process.env.HOME },
  });
  assert.equal(missingTools.status, 0, missingTools.stderr);
  assert.equal(mode(subDir), 0o3777);
  assert.equal(mode(join(shared, 'telemetry')), 0o3777);

  // 7) Minor 2: writeIndex falls back to staged SKILL.md inline YAML metadata.category when registry.json omits category
  write(join(defaults, 'current', 'ns-inline-cat', 'SKILL.md'), '---\nname: ns-inline-cat\ndescription: inline\nmetadata: {category: eda-tool, title: 内联分类测试}\n---\nbody\n');
  deploy('v4', '--sync-builtin-skills', 'auto', '--check');
  const idxText = read(join(live, 'ns-index', 'SKILL.md'));
  const edaSection = idxText.slice(idxText.indexOf('## EDA工具'), idxText.indexOf('## 脚本效率'));
  assert.match(edaSection, /\/ns-inline-cat/);
});

test('user-owned ancestor symlink in shared-dir is rejected while root-owned system symlink canonicalizes safely', t => {
  const { root, release } = fixture(t);
  const realParent = join(root, 'real-parent');
  const linkParent = join(root, 'link-parent');
  mkdirSync(realParent, { recursive: true });
  symlinkSync(realParent, linkParent);
  const bad = release('v-user-ancestor', '--shared-dir', join(linkParent, 'dsh-shared'));
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unsafe shared-dir/);

  // Verify canonicalize_safe_shared_dir accepts a root-owned system symlink ancestor (e.g. /var/run -> /run),
  // rejects a root-owned symlink at the leaf itself, and rejects raw .. traversal.
  const helper = execFileSync('bash', ['-c', `
    set -euo pipefail
    eval "$(sed -n '/^canonicalize_safe_shared_dir()/,/^}/p' "$1")"
    out=$(canonicalize_safe_shared_dir /var/run/novalab-test-shared)
    printf 'OK:%s\n' "$out"
    if canonicalize_safe_shared_dir /var/run >/dev/null 2>&1; then
      printf 'BAD_LEAF\n'
      exit 1
    fi
    printf 'LEAF_REJECTED\n'
    if canonicalize_safe_shared_dir /var/run/../dsh-shared >/dev/null 2>&1; then
      printf 'BAD_DOTDOT\n'
      exit 1
    fi
    printf 'DOTDOT_REJECTED\n'
  `, '--', script], { encoding: 'utf8' });
  assert.match(helper, /^OK:\/run\/novalab-test-shared$/m);
  assert.match(helper, /^LEAF_REJECTED$/m);
  assert.match(helper, /^DOTDOT_REJECTED$/m);
});

test('NFSv3 ACL fallback verifies private/admin group for 3777 and fails closed on shared peer groups or EACCES', t => {
  const { root, base, releases, shared, deploy } = fixture(t);
  deploy('v0', '--no-shared-dir');
  const stubBin = join(root, 'nfs-bin');
  mkdirSync(stubBin, { recursive: true });
  write(join(stubBin, 'setfacl'), '#!/bin/sh\necho "setfacl: $3: Operation not supported" >&2\nexit 1\n', 0o755);
  const env = { ...process.env, PATH: `${stubBin}:${process.env.PATH}` };
  const res = spawnSync(script, ['--source', base, '--releases-dir', releases, '--release-id', 'v-nfs3', '--sync-builtin-skills', 'auto'], { encoding: 'utf8', env });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /does not support POSIX ACL/);
  assert.equal(mode(join(shared, 'skills-submissions')), 0o3777);
  assert.equal(mode(join(shared, 'telemetry')), 0o3777);

  // Fail closed when directory group contains a non-admin peer (would leak telemetry/submissions via SGID)
  const sharedGrpBin = join(root, 'shared-grp-bin');
  mkdirSync(sharedGrpBin, { recursive: true });
  write(join(sharedGrpBin, 'setfacl'), '#!/bin/sh\necho "setfacl: $3: Operation not supported" >&2\nexit 1\n', 0o755);
  write(join(sharedGrpBin, 'getent'), '#!/bin/sh\nif [ "$1" = group ]; then echo "analog:x:$2:peer_not_admin"; exit 0; fi\nexec /usr/bin/getent "$@"\n', 0o755);
  const failPeer = spawnSync(script, ['--source', base, '--releases-dir', releases, '--release-id', 'v-nfs3-peer', '--sync-builtin-skills', 'auto'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${sharedGrpBin}:${process.env.PATH}` },
  });
  assert.notEqual(failPeer.status, 0);
  assert.match(failPeer.stderr, /non-admin user 'peer_not_admin'/);
  // Existing 3777 SGID permissions must NOT be stripped when a subsequent deploy fails validation
  assert.equal(mode(join(shared, 'skills-submissions')), 0o3777);
  assert.equal(mode(join(shared, 'telemetry')), 0o3777);

  // Fail closed when setfacl returns Permission denied even if the pathname contains "Not supported"
  const permBin = join(root, 'perm-bin');
  mkdirSync(permBin, { recursive: true });
  write(join(permBin, 'setfacl'), '#!/bin/sh\necho "setfacl: /tmp/Not supported/path: Permission denied" >&2\nexit 1\n', 0o755);
  const failPerm = spawnSync(script, ['--source', base, '--releases-dir', releases, '--release-id', 'v-nfs3-perm', '--sync-builtin-skills', 'auto'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${permBin}:${process.env.PATH}` },
  });
  assert.notEqual(failPerm.status, 0);
  assert.match(failPerm.stderr, /failed to configure administrator access ACL/);
});

test('independently built offline plugins enforce the same administrator and NSS policy', () => {
  const source = file => read(new URL('../../plugins/novosense-' + file, import.meta.url));
  const policy = text => text.match(/\/\/ BEGIN standalone NSS policy\n[\s\S]+?\/\/ END standalone NSS policy/)?.[0];
  const canonical = policy(source('skill-hub/src/shared/admin-group.ts'));
  assert.ok(canonical);
  assert.equal(policy(source('account-admin/src/host/telemetry.ts')), canonical);
  assert.equal(policy(source('feedback/src/host/admin-group.ts')), canonical);
});

function managed(t) {
  const f = fixture(t);
  const { root, site, shared, base, releases } = f;
  const group = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();
  const { username, gid } = userInfo();
  const bin = join(root, 'bin');
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH };
  const deployArgs = id => ['--source', base, '--releases-dir', releases, '--release-id', id, '--sync-builtin-skills', 'auto'];
  const run = (...args) => {
    f.prepare();
    return spawnSync('bash', [script, ...args], { env, timeout: 10000, encoding: 'utf8' });
  };
  write(site, [
    'NOVOSENSE_ADMIN_USERS="' + username + '"',
    'NOVOSENSE_ADMIN_GROUP="' + group + '"',
    'NOVOSENSE_SHARED_SKILLS_DIR="' + join(shared, 'shared-skills') + '"',
    'NOVOSENSE_SKILL_SUBMISSIONS_DIR="' + join(shared, 'skills-submissions') + '"',
    'NOVOSENSE_TELEMETRY_DIR="' + join(shared, 'telemetry') + '"',
  ].join('\n') + '\n');
  write(join(bin, 'setfacl'), '#!/bin/sh\necho "setfacl: target: Operation not supported" >&2\nexit 1\n', 0o755);
  return { ...f, bin, username, gid, group, env, deployArgs, run };
}

test('original owner can migrate an ACL site, including shared patch files, without making a release writable', t => {
  const { root, site, shared, releases, snapshot, current, deploy, release } = fixture(t);
  deploy('v1');
  const group = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();
  write(site, read(site) + 'NOVOSENSE_ADMIN_GROUP="' + group + '"\n');
  const patch = join(shared, 'site-models.patch.yml');
  write(patch, '[]\n');
  const sim = join(shared, 'simulation'), history = join(sim, 'history');
  const records = [join(sim, 'site.json'), join(history, 'previous.json')];
  for (const file of records) write(file, 'preserved');
  deploy('migrated', '--sync-builtin-skills', 'skip');
  for (const dir of [sim, history]) assert.equal(mode(dir), 0o2775);
  for (const file of records) {
    assert.equal(read(file), 'preserved');
    assert.equal(mode(file), 0o664);
  }
  assert.equal(mode(patch), 0o664);
  assert.equal(mode(site), 0o664);
  assert.equal(mode(snapshot), 0o444);
  assert.equal(mode(join(releases, 'releases/v1')), 0o555);
  for (const name of ['skills-submissions', 'telemetry']) {
    const path = join(shared, name);
    assert.equal(mode(path), 0o3777);
    assert.doesNotMatch(execFileSync('getfacl', ['-cp', '--', path], { encoding: 'utf8' }), /^(default:|user:[^:]|group:[^:])/m);
  }
  chmodSync(records[0], 0o644);
  deploy('next', '--stage', '--sync-builtin-skills', 'skip');
  assert.equal(mode(records[0]), 0o644);
  assert.notEqual(release('bad', '--no-shared-dir').status, 0);
  assert.equal(readlinkSync(current), 'releases/migrated');
  assert.equal(mode(root), 0o700);
});

test('dedicated admin group rejects supplementary/primary peers, NSS errors, gid 0 and a missing process group', t => {
  const { username, group, gid, bin, run, deployArgs, site, current } = managed(t);
  const groupLine = group + ':x:' + gid + ':';
  const lookup = join(bin, 'getent');
  const stub = (row, passwd = 'exec /usr/bin/getent "$@"') => write(lookup,
    '#!/bin/sh\nif [ "$1" = group ]; then echo "' + row + '"; exit 0; fi\n' + passwd + '\n', 0o755);
  for (const [row, passwd, expected] of [
    [groupLine + 'peer', undefined, /non-admin user 'peer'/],
    [groupLine, '/usr/bin/getent passwd; echo "peer:x:9999:' + gid + '::/:/bin/sh"', /primary GID/],
    [groupLine, 'exit 1', /unable to enumerate NSS/],
    [groupLine, 'echo "bad-record"', /malformed NSS/],
    [groupLine, 'exit 0', /malformed NSS/],
    [group + ':x:0:' + username, undefined, /unsafe administrator GID/],
    [group + ':x:4000000:' + username, undefined, /current process/],
  ]) {
    stub(row, passwd);
    const result = run(...deployArgs('bad'));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
    assert.ok(!existsSync(current));
  }
  write(lookup, '#!/bin/sh\nexit 2\n');
  assert.match(run(...deployArgs('no-nss')).stderr, /unable to resolve group/);
  rmSync(lookup);
  const original = read(site);
  write(site, original.replace('USERS="' + username + '"', 'USERS="colleague1"'));
  assert.notEqual(run(...deployArgs('unlisted')).status, 0);
  write(site, original);
  assert.match(run(...deployArgs('writable'), '--writable').stderr, /read-only/);
});

test('group deployment verifies SGID, executable bits, immutable releases, and rejects extra links', async t => {
  const { root, base, shared, releases, site, skills, live, current, snapshot, deployArgs, run, bin } = managed(t);
  write(join(base, 'skills-default/current/ns-existing/scripts/run.sh'), '#!/bin/bash\n', 0o755);
  const result = run(...deployArgs('v1'));
  assert.equal(result.status, 0, result.stderr);
  for (const dir of [releases, join(releases, 'releases'), shared, skills, live, join(skills, 'backup'), join(live, 'ns-existing/scripts')])
    assert.equal(mode(dir), 0o2775, dir);
  for (const file of [site, join(skills, 'registry.json'), join(skills, '.builtin-manifest.json'), join(live, 'ns-index/SKILL.md')])
    assert.equal(mode(file), 0o664, file);
  for (const dir of ['telemetry', 'skills-submissions']) assert.equal(mode(join(shared, dir)), 0o3777);
  assert.equal(mode(join(live, 'ns-existing/scripts/run.sh')), 0o775);
  assert.equal(mode(current), 0o555);
  assert.equal(mode(snapshot), 0o444);
  assert.equal(mode(join(current, 'runtime/node/bin/node')), 0o555);
  const lock = createServer();
  const key = createHash('sha256').update(releases).digest('hex');
  await new Promise((resolve, reject) => lock.once('error', reject).listen('\0novosense-deploy-' + key, resolve));
  try {
    for (const args of [deployArgs('v2'), ['--releases-dir', join(releases, '..', 'novalab'), '--rollback', 'v1']]) {
      const blocked = run(...args);
      assert.notEqual(blocked.status, 0);
      assert.match(blocked.stderr, /deploy lock/);
    }
  } finally { await new Promise(resolve => lock.close(resolve)); }
  const hard = join(root, 'hard');
  for (const file of [site, join(live, 'ns-existing/SKILL.md')]) {
    linkSync(file, hard);
    const retry = run(...deployArgs('v2'));
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /hard link/);
    rmSync(hard);
  }
  write(join(bin, 'setfacl'), '#!/bin/sh\necho "setfacl: target: Permission denied" >&2\nexit 1\n');
  assert.match(run(...deployArgs('v2')).stderr, /Permission denied/);
  assert.equal(readlinkSync(current), 'releases/v1');
});

// Run B with a real, unprivileged subordinate UID. The namespace maps the
// fixture owner and its group to themselves. No account or group is modified.
const asSecondPublisher = String.raw`
import ctypes, os, subprocess, sys
uid, gid, peer, subordinate = map(int, sys.argv[1:5])
ready, notify = os.pipe()
resume, release = os.pipe()
pid = os.fork()
if not pid:
    os.close(ready)
    os.close(release)
    if ctypes.CDLL(None).unshare(0x10000000) != 0: sys.exit(1)
    os.write(notify, b'1')
    if not os.read(resume, 1): sys.exit(1)
    os.setgid(gid)
    os.setuid(int(sys.argv[5]))
    os.execvp(sys.argv[6], sys.argv[6:])
os.close(notify)
os.close(resume)
if not os.read(ready, 1): sys.exit(1)
try:
    subprocess.run(['newuidmap', str(pid), str(uid), str(uid), '1', str(peer), str(subordinate), '1'], check=True, timeout=3)
    subprocess.run(['newgidmap', str(pid), str(gid), str(gid), '1'], check=True, timeout=3)
    os.write(release, b'1')
finally:
    os.close(release)
    status = os.waitpid(pid, 0)[1]
sys.exit(os.waitstatus_to_exitcode(status))
`;

test('two Linux UIDs can deploy, sync, skip foreign read-only history and roll back without sudo', t => {
  const f = managed(t);
  const { root, username, group, gid, site, live, current, releases, skills, reference, env, bin, defaults } = f;
  const subordinate = existsSync('/etc/subuid') && read('/etc/subuid').split('\n').find(line => line.startsWith(username + ':'))?.split(':')[1];
  const peer = spawnSync('id', ['-u', 'colleague1'], { encoding: 'utf8' });
  assert.ok(subordinate && !peer.status && existsSync('/usr/bin/newuidmap') && existsSync('/usr/bin/newgidmap'),
    'The Rocky multi-account fixture needs colleague1, a subordinate UID and newuidmap/newgidmap');
  const deploy = join(root, 'deploy-base.sh');
  const node = join(root, 'node');
  copyFileSync(script, deploy);
  copyFileSync(process.execPath, node);
  write(join(f.base, 'runtime/node/bin/node'), '#!/bin/sh\nexec "' + node + '" "$@"\n');
  chmodSync(root, 0o2775);
  write(site, read(site).replace('USERS="' + username + '"', 'USERS="' + username + ',colleague1"'));
  write(join(bin, 'getent'), '#!/bin/sh\nif [ "$1" = group ]; then echo "' + group + ':x:' + gid + ':colleague1"; else exec /usr/bin/getent "$@"; fi\n', 0o755);
  const namespace = (...args) => spawnSync('python3.11', ['-I', '-c', asSecondPublisher, String(process.getuid()), String(gid),
    peer.stdout.trim(), subordinate, ...args], { cwd: root, encoding: 'utf8', env, timeout: 15000 });
  const asB = (...args) => namespace(peer.stdout.trim(), ...args);
  const first = f.run(...f.deployArgs('v1'));
  assert.equal(first.status, 0, first.stderr);
  try {
    write(join(defaults, 'current', reference), 'v2');
    f.prepare();
    const second = asB('bash', deploy, ...f.deployArgs('v2'), '--keep', '1', '--check');
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stderr, /skipped: v1/);
    assert.equal(statSync(join(releases, 'releases/v2')).uid, Number(subordinate));
    assert.equal(mode(join(releases, 'releases/v1')), 0o555);
    assert.equal(read(join(live, reference)), 'v2');
    assert.equal(read(join(skills, 'backup/ns-existing.prev/references/data.txt')), 'v1');
    assert.equal(mode(join(skills, 'backup/ns-existing.prev.json')), 0o664);
    const rollback = asB('bash', deploy, '--releases-dir', releases, '--rollback', 'v1', '--check');
    assert.equal(rollback.status, 0, rollback.stderr);
    assert.equal(readlinkSync(current), 'releases/v1');
    write(join(defaults, 'current', reference), 'v3');
    f.prepare();
    const next = namespace(String(process.getuid()), 'bash', deploy, ...f.deployArgs('v3'), '--keep', '1');
    assert.equal(next.status, 0, next.stderr);
    assert.match(next.stderr, /cleaned: v1; skipped: v2/);
    assert.equal(read(join(live, reference)), 'v3');
    assert.equal(read(join(skills, 'backup/ns-existing.prev/references/data.txt')), 'v2');
    // P1-1: Admin A stages v4, Admin B promotes v4 and syncs built-in skills across UIDs
    write(join(defaults, 'current', reference), 'v4');
    f.prepare();
    const stagedByA = namespace(String(process.getuid()), 'bash', deploy, ...f.deployArgs('v4'), '--stage', '--keep', '2', '--check');
    assert.equal(stagedByA.status, 0, stagedByA.stderr);
    assert.equal(readlinkSync(current), 'releases/v3');
    assert.equal(readlinkSync(join(releases, 'candidate')), 'releases/v4');
    assert.equal(read(join(live, reference)), 'v3');
    const promotedByB = asB('bash', deploy, '--releases-dir', releases, '--promote', '--sync-builtin-skills', 'auto', '--keep', '2', '--check');
    assert.equal(promotedByB.status, 0, promotedByB.stderr);
    assert.equal(readlinkSync(current), 'releases/v4');
    assert.equal(existsSync(join(releases, 'candidate')), false);
    assert.equal(read(join(live, reference)), 'v4');
    assert.equal(read(join(skills, 'backup/ns-existing.prev/references/data.txt')), 'v3');
  } finally {
    const cleanup = asB('find', root, '-uid', peer.stdout.trim(), '-type', 'd', '-exec', 'chmod', 'ug+w', '--', '{}', '+');
    assert.equal(cleanup.status, 0, cleanup.stderr);
  }
});

test('--stage installs candidate without mutating live shared state, protects current/candidate, and --promote switches atomically', t => {
  const { root, releases, current, shared, skills, live, site, reference, defaults, bin, run, deployArgs, prepare } = managed(t);
  const candidate = join(releases, 'candidate');

  // Initial live release v1, then upgrade to v2
  assert.equal(run(...deployArgs('v1'), '--keep', '3').status, 0);
  write(join(defaults, 'current', reference), 'v2');
  prepare();
  assert.equal(run(...deployArgs('v2'), '--keep', '3').status, 0);
  assert.equal(readlinkSync(current), 'releases/v2');
  assert.equal(read(join(live, reference)), 'v2');

  // Record live shared stats and arm a setfacl spy to prove --stage never mutates existing shared dirs/ACLs (P1-5)
  const subs = join(shared, 'skills-submissions');
  const tel = join(shared, 'telemetry');
  const before = [shared, skills, subs, tel, site].map(p => {
    const st = statSync(p);
    return { p, ino: st.ino, mode: st.mode, mtimeMs: st.mtimeMs };
  });
  const siteBefore = read(site);
  const spyLog = join(root, 'setfacl-called.log');
  write(join(bin, 'setfacl'), '#!/bin/sh\necho called >> "' + spyLog + '"\nexit 99\n', 0o755);

  // Stage v3 with --keep 1: current stays v2, shared skills stay v2, both v2 & v3 survive prune
  write(join(defaults, 'current', reference), 'v3');
  prepare();
  const staged = run(...deployArgs('v3'), '--stage', '--keep', '1', '--check');
  assert.equal(staged.status, 0, staged.stderr);
  assert.equal(existsSync(spyLog), false, 'setfacl must not run during --stage on an existing site');
  for (const snap of before) {
    const st = statSync(snap.p);
    assert.equal(st.ino, snap.ino, 'inode unchanged during --stage: ' + snap.p);
    assert.equal(st.mode, snap.mode, 'mode unchanged during --stage: ' + snap.p);
  }
  assert.equal(read(site), siteBefore);
  assert.equal(readlinkSync(current), 'releases/v2');
  assert.equal(readlinkSync(candidate), 'releases/v3');
  assert.equal(read(join(live, reference)), 'v2');
  assert.equal(existsSync(join(releases, 'releases/v2')), true);
  assert.equal(existsSync(join(releases, 'releases/v3')), true);
  assert.equal(existsSync(join(releases, 'releases/v1')), false);
  assert.equal(mode(join(releases, 'releases/v3')), 0o555);
  assert.match(staged.stderr, /candidate\/bin\/novalab open/);
  assert.match(staged.stderr, /--promote --sync-builtin-skills auto --check/);

  // Auto --rollback must skip unpromoted candidate v3 (and fail since v1 was pruned)
  const autoRbNoPrev = run('--releases-dir', releases, '--rollback');
  assert.notEqual(autoRbNoPrev.status, 0);
  assert.match(autoRbNoPrev.stderr, /no previous release/);
  assert.equal(readlinkSync(current), 'releases/v2');

  // Non-interactive prompt --promote promotes v3, keeps live skills until pinned retry command runs (P1-6)
  const promotedPrompt = run('--releases-dir', releases, '--promote', '--sync-builtin-skills', 'prompt', '--keep', '2', '--check');
  assert.equal(promotedPrompt.status, 0, promotedPrompt.stderr);
  assert.equal(readlinkSync(current), 'releases/v3');
  assert.equal(existsSync(candidate), false);
  assert.equal(read(join(live, reference)), 'v2');
  assert.match(promotedPrompt.stderr, /--promote v3 --shared-dir /);
  assert.match(promotedPrompt.stderr, /--sync-only --sync-builtin-skills auto/);

  // Running the exact pinned --sync-only retry command succeeds idempotently while v3 is current
  const retrySync = run('--releases-dir', releases, '--promote', 'v3', '--shared-dir', shared, '--sync-only', '--sync-builtin-skills', 'auto');
  assert.equal(retrySync.status, 0, retrySync.stderr);
  assert.equal(readlinkSync(current), 'releases/v3');
  assert.equal(read(join(live, reference)), 'v3');
  assert.equal(existsSync(join(releases, 'releases/v2')), true);

  // Rollback after promote returns cleanly to v2
  const rb = run('--releases-dir', releases, '--rollback', '--check');
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(readlinkSync(current), 'releases/v2');

  // Stale --sync-only retry for v3 after current moved back to v2 MUST fail closed and never flip current (P1-3)
  const staleRetry = run('--releases-dir', releases, '--promote', 'v3', '--shared-dir', shared, '--sync-only', '--sync-builtin-skills', 'auto');
  assert.notEqual(staleRetry.status, 0);
  assert.match(staleRetry.stderr, /no longer active as current/);
  assert.equal(readlinkSync(current), 'releases/v2');
});

test('--stage and --promote enforce safety rails, consecutive-stage rollback safety, config drift refusal, and first-ever stage->promote', t => {
  const { root, releases, current, shared, live, site, defaults, reference, run, deployArgs, prepare } = managed(t);
  const candidate = join(releases, 'candidate');

  // 1. First-ever --stage (no current yet) -> --promote initializes current & built-in skills
  const firstStage = run(...deployArgs('v1'), '--stage', '--keep', '4', '--check');
  assert.equal(firstStage.status, 0, firstStage.stderr);
  assert.equal(existsSync(current), false);
  assert.equal(readlinkSync(candidate), 'releases/v1');
  assert.equal(existsSync(join(live, reference)), false);
  const firstPromote = run('--releases-dir', releases, '--promote', '--sync-builtin-skills', 'auto', '--keep', '4', '--check');
  assert.equal(firstPromote.status, 0, firstPromote.stderr);
  assert.equal(readlinkSync(current), 'releases/v1');
  assert.equal(existsSync(candidate), false);
  assert.equal(read(join(live, reference)), 'v1');

  // Deploy v2 live
  write(join(defaults, 'current', reference), 'v2');
  prepare();
  assert.equal(run(...deployArgs('v2'), '--keep', '4').status, 0);

  // 2. Flag & target safety rails
  const overCurrent = run(...deployArgs('v2'), '--stage');
  assert.notEqual(overCurrent.status, 0);
  assert.match(overCurrent.stderr, /cannot stage over the active current release/);
  assert.notEqual(run(...deployArgs('v3'), '--stage', '--writable').status, 0);
  assert.notEqual(run('--releases-dir', releases, '--promote', '--writable').status, 0);
  assert.notEqual(run('--releases-dir', releases, '--promote').status, 0);
  assert.notEqual(run(...deployArgs('v3'), '--stage', '--promote').status, 0);
  assert.notEqual(run(...deployArgs('v3'), '--stage', '--rollback').status, 0);
  assert.notEqual(run('--source', join(releases, 'releases/v1'), '--stage').status, 0);

  // 3. Reject non-symlink candidate regular file before modifying anything (P1-7)
  write(candidate, 'not a symlink');
  const badCand = run(...deployArgs('v3'), '--stage');
  assert.notEqual(badCand.status, 0);
  assert.match(badCand.stderr, /candidate is not a symlink/);
  assert.equal(existsSync(join(releases, 'releases/v3')), false);
  rmSync(candidate);

  // 4. Consecutive stages v3 then v4: auto-rollback MUST skip BOTH unpromoted v3 and v4 and land on v1 (P1-4)
  write(join(defaults, 'current', reference), 'v3');
  prepare();
  assert.equal(run(...deployArgs('v3'), '--stage', '--keep', '5').status, 0);
  write(join(defaults, 'current', reference), 'v4');
  prepare();
  assert.equal(run(...deployArgs('v4'), '--stage', '--keep', '5').status, 0);
  assert.equal(readlinkSync(candidate), 'releases/v4');
  const rb = run('--releases-dir', releases, '--rollback');
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(readlinkSync(current), 'releases/v1');
  assert.equal(readlinkSync(candidate), 'releases/v4');

  // Cannot promote already-active release without explicit --sync-builtin-skills auto
  const dupPromote = run('--releases-dir', releases, '--promote', 'v1');
  assert.notEqual(dupPromote.status, 0);
  assert.match(dupPromote.stderr, /already active as current/);

  // 5. Promote refuses mismatched --shared-dir and refuses security-sensitive site.env drift even with --sync-builtin-skills skip (P1-2, P1-3)
  const wrongShared = join(root, 'other-shared');
  mkdirSync(wrongShared, { recursive: true });
  const wrongPromote = run('--releases-dir', releases, '--shared-dir', wrongShared, '--promote', 'v4', '--sync-builtin-skills', 'skip');
  assert.notEqual(wrongPromote.status, 0);
  assert.match(wrongPromote.stderr, /does not match staged release shared root/);

  const origSite = read(site);
  write(site, origSite + '\nNOVOSENSE_FASTHUB_URL="http://127.0.0.1:19999"\n', 0o664);
  const driftPromote = run('--releases-dir', releases, '--promote', 'v4', '--sync-builtin-skills', 'skip');
  assert.notEqual(driftPromote.status, 0);
  assert.match(driftPromote.stderr, /security-sensitive site\.env drift/);
  assert.equal(readlinkSync(current), 'releases/v1');

  write(site, origSite + '\nNOVOSENSE_EDA_PROFILES="ic618=/apps/eda/ic618.csh"\n', 0o664);
  const edaProfilesDrift = run('--releases-dir', releases, '--promote', 'v4', '--sync-builtin-skills', 'skip');
  assert.notEqual(edaProfilesDrift.status, 0);
  assert.match(edaProfilesDrift.stderr, /security-sensitive site\.env drift for NOVOSENSE_EDA_PROFILES/);
  assert.equal(readlinkSync(current), 'releases/v1');

  write(site, origSite + '\nNOVOSENSE_EDA_PROFILE="ic618"\n', 0o664);
  const edaProfileDrift = run('--releases-dir', releases, '--promote', 'v4', '--sync-builtin-skills', 'skip');
  assert.notEqual(edaProfileDrift.status, 0);
  assert.match(edaProfileDrift.stderr, /security-sensitive site\.env drift for NOVOSENSE_EDA_PROFILE/);
  assert.equal(readlinkSync(current), 'releases/v1');
  write(site, origSite, 0o664);

  // 6. Existing live site with missing site.env MUST fail closed during --stage without recreating site.env (P1-1)
  rmSync(site);
  const missingSiteStage = run(...deployArgs('v5'), '--stage');
  assert.notEqual(missingSiteStage.status, 0);
  assert.match(missingSiteStage.stderr, /missing or unsafe site\.env/);
  assert.equal(existsSync(site), false);
  write(site, origSite, 0o664);

  // 7. Candidate symlink pointing to an unmarked existing directory MUST be rejected (P1-4)
  const bogus = join(releases, 'releases/v9');
  mkdirSync(bogus, { recursive: true });
  rmSync(candidate);
  symlinkSync('releases/v9', candidate);
  const badTargetStage = run(...deployArgs('v5'), '--stage');
  assert.notEqual(badTargetStage.status, 0);
  assert.match(badTargetStage.stderr, /invalid candidate target directory/);
  rmSync(candidate);
  rmSync(bogus, { recursive: true });
});

test('deploy-base tolerates post-commit NFSv3 silly-rename cleanup failure on unpack directory', t => {
  const { root, base, releases, shared, prepare } = fixture(t);
  prepare();
  const archiveDir = join(root, 'archives');
  const fakeBin = join(root, 'fake-bin');
  mkdirSync(archiveDir, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });

  const archive = join(archiveDir, 'novalab-base-v1.tar.gz');
  const pack = spawnSync('tar', ['-C', root, '-czf', archive, '--transform', 's|^base|novalab-base-v1|', 'base'], { encoding: 'utf8' });
  assert.equal(pack.status, 0, pack.stderr);
  const sha = spawnSync('sha256sum', ['novalab-base-v1.tar.gz'], { cwd: archiveDir, encoding: 'utf8' });
  assert.equal(sha.status, 0, sha.stderr);
  write(archive + '.sha256', sha.stdout);

  // Simulate NFSv3 silly-rename: rm refuses removing .deploy-unpack.* with Directory not empty.
  const rmWrapper = join(fakeBin, 'rm');
  write(rmWrapper, `#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    */.deploy-unpack.*)
      printf 'rm: cannot remove %s: Directory not empty\n' "$arg" >&2
      exit 1
      ;;
  esac
done
exec /bin/rm "$@"
`, 0o755);

  const res = spawnSync(
    'bash',
    [script, '--archive', archive, '--releases-dir', releases, '--shared-dir', shared, '--stage', '--keep', '5'],
    { encoding: 'utf8', env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` } },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /WARNING: release committed, but temporary unpack directory is still busy/);
  assert.doesNotMatch(res.stderr, /failed at line/);
  assert.equal(readlinkSync(join(releases, 'candidate')), 'releases/v1');
  assert.equal(existsSync(join(releases, 'releases/v1/manifest/BASE_MARKER')), true);
});

test('legacy site without feedback stays read-only on --stage and initializes feedback dirs on --promote', t => {
  const { shared, releases, base, deploy } = fixture(t);
  deploy('v1');
  rmSync(join(shared, 'feedback'), { recursive: true, force: true });
  assert.equal(existsSync(join(shared, 'feedback')), false);
  const stageRes = spawnSync('bash', [script, '--source', base, '--releases-dir', releases, '--release-id', 'v2', '--stage', '--sync-builtin-skills', 'auto'], {
    encoding: 'utf8', timeout: 15000,
  });
  assert.equal(stageRes.status, 0, stageRes.stderr);
  assert.equal(existsSync(join(shared, 'feedback')), false, '--stage must remain read-only');
  const promoteRes = spawnSync('bash', [script, '--releases-dir', releases, '--promote', '--sync-builtin-skills', 'auto'], {
    encoding: 'utf8', timeout: 15000,
  });
  assert.equal(promoteRes.status, 0, promoteRes.stderr);
  assert.equal(existsSync(join(shared, 'feedback', 'inbox')), true, '--promote must initialize feedback/inbox');
  assert.equal(existsSync(join(shared, 'feedback', 'triage')), true, '--promote must initialize feedback/triage');
  assert.equal(statSync(join(shared, 'feedback', 'inbox')).mode & 0o1007, 0o1007);
  assert.equal(statSync(join(shared, 'feedback', 'triage')).mode & 0o022, 0);
});
