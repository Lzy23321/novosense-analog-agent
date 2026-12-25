import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { hostname, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../cluster-admin.py', import.meta.url))
const rows = [
  'batch*|node2|8|4096|(null)|idle|0/8/0/8',
  'batch|node10|16|8192|a,b|mix|8/8/0/16',
  'batch|node2|8|4096|(null)|idle|0/8/0/8',
  'design|node2|8|4096|(null)|idle|0/8/0/8',
]
const read = file => readFileSync(file, 'utf8')
const save = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o644 })

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'cluster-admin-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'shared', 'simulation')
  const bin = join(base, 'bin')
  mkdirSync(root, { recursive: true, mode: 0o755 })
  mkdirSync(bin, { mode: 0o755 })
  const config = join(root, 'site-config.json')
  const snapshot = join(root, 'cluster-topology.json')
  const history = join(root, 'history')
  const site = { schema_version: 1, cluster_id: 'test-1', slurm_bin: bin, fsquota: join(bin, 'fsquota') }
  save(config, site)
  const calls = join(base, 'calls')
  const info = join(bin, 'sinfo')
  const control = join(bin, 'scontrol')
  const output = join(base, 'output')
  writeFileSync(output, rows.join('\n') + '\n')
  writeFileSync(control, '#!/bin/sh\n[ "$#" = 2 ] && [ "$1 $2" = "show config" ] || exit 5\n' +
    'echo config >> "' + calls + '"\necho "  ClusterName = test-1"\n', { mode: 0o755 })
  writeFileSync(info, '#!/bin/sh\n[ "$#" = 4 ] && [ "$*" = "-h -N -o %P|%N|%c|%m|%f|%t|%C" ] || exit 6\n' +
    '[ "$LC_ALL" = C ] && [ "$PATH" = /usr/bin:/bin ] && [ -z "$SECRET$SLURM_CONF" ] || exit 7\n' +
    'echo info >> "' + calls + '"\ncat "' + output + '"\n', { mode: 0o755 })
  function run(action, env = {}) {
    const result = spawnSync('python3.11', ['-I', script, action], { timeout: 15000, encoding: 'utf8',
      env: { PATH: process.env.PATH, NOVOSENSE_SIMULATION_DIR: root, SECRET: 'private',
        SLURM_CONF: '/untrusted', ...env } })
    assert.ifError(result.error)
    assert.doesNotMatch(result.stderr, /Traceback|private/)
    return result
  }
  function ok(action, env) {
    const result = run(action, env)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  function fail(action, pattern, env) {
    const result = run(action, env)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, pattern)
    assert.equal(result.stdout, '')
  }
  return { root, config, site, snapshot, history, calls, info, control, output, ok, fail }
}

test('status is read-only, discover honors seven days, refresh archives exact prior bytes', t => {
  const { root, calls, config, snapshot, history, ok } = fixture(t)
  const original = read(config)
  assert.equal(ok('status').status, 'missing')
  assert.deepEqual(readdirSync(root), ['site-config.json'])
  assert.equal(existsSync(calls), false)
  assert.equal(ok('discover', { NOVOSENSE_ADMIN_USERS: userInfo().username }).revision, 1)
  const data = JSON.parse(read(snapshot))
  assert.equal(data.cluster_id, 'test-1')
  assert.equal(data.source_host, hostname())
  assert.equal(data.schema_version, 1)
  assert.match(data.updated_at, /Z$/)
  assert.equal(data.revision, 1)
  assert.equal(statSync(snapshot).mode & 0o777, 0o644)
  assert.deepEqual(data.partitions.map(p => p.name), ['batch', 'design'])
  assert.deepEqual(data.partitions[0], { name: 'batch', nodes: [
    { name: 'node10', cpus: 16, memory_mb: 8192, features: 'a,b' },
    { name: 'node2', cpus: 8, memory_mb: 4096, features: '(null)' },
  ], fingerprint: createHash('sha256').update('node10|16|8192|a,b\nnode2|8|4096|(null)').digest('hex') })
  data.updated_at = new Date(Date.now() - 6.99 * 86400000).toISOString()
  save(snapshot, data)
  assert.equal(ok('discover').status, 'fresh')
  data.updated_at = new Date(Date.now() - 7 * 86400000).toISOString()
  save(snapshot, data)
  const expired = read(snapshot)
  assert.equal(ok('status').status, 'expired')
  assert.equal(read(snapshot), expired)
  assert.equal(read(calls), 'config\ninfo\n')
  const inode = statSync(snapshot).ino
  assert.equal(ok('discover').revision, 2)
  assert.notEqual(statSync(snapshot).ino, inode)
  assert.equal(read(join(history, 'cluster-topology-1.json')), expired)
  const latest = read(snapshot)
  assert.equal(ok('refresh').revision, 3)
  assert.equal(read(join(history, 'cluster-topology-2.json')), latest)
  assert.equal(read(calls), 'config\ninfo\n'.repeat(3))
  assert.equal(read(config), original)
})

test('partial, inconsistent, malformed, excessive and failed queries preserve the last snapshot', t => {
  const { fail, ok, output, control, snapshot, info } = fixture(t)
  ok('refresh')
  const original = read(snapshot)
  for (const [text, reason] of [
    ['', /empty/], [rows[0], /scontrol failed/], [rows.join('\n') + '\nwrong', /column/],
    [rows[0].replace('node2', '../x'), /invalid/], [rows[0].replace('|8|', '|0|'), /integer/],
    [rows.join('\n') + '\n' + rows[0].replace('4096', '4095'), /conflicting/],
  ]) {
    writeFileSync(output, text)
    fail('refresh', reason)
    assert.equal(read(snapshot), original)
  }
  writeFileSync(info, '#!/bin/sh\nhead -c 9000000 /dev/zero\n')
  fail('refresh', /too large/)
  writeFileSync(info, '#!/bin/sh\necho private >&2\nexit 3\n')
  fail('refresh', /sinfo failed/)
  writeFileSync(control, '#!/bin/sh\necho ClusterName=wrong\n')
  fail('refresh', /ClusterName mismatch/)
  assert.equal(read(snapshot), original)
})

test('unknown schemas, invalid fingerprints and non-site identities fail closed before discovery', t => {
  const { ok, fail, config, site, snapshot, calls } = fixture(t)
  fail('discover', /administrator/, { NOVOSENSE_ADMIN_USERS: 'someone-else', USER: 'someone-else' })
  fail('refresh', /administrator group/, { NOVOSENSE_ADMIN_USERS: userInfo().username, NOVOSENSE_ADMIN_GROUP: 'users' })
  for (const patch of [{ schema_version: 2 }, { schema_version: true }, { fsquota: 'relative' }, { slurm_bin: '/x/../y' }]) {
    save(config, { ...site, ...patch })
    fail('refresh', /schema_version|absolute/)
  }
  save(config, site)
  ok('discover')
  const data = JSON.parse(read(snapshot))
  for (const patch of [{ schema_version: 2 }, { cluster_id: 'other' }, { revision: 0 },
    { partitions: [{ ...data.partitions[0], fingerprint: '0'.repeat(64) }] }]) {
    save(snapshot, { ...data, ...patch })
    const original = read(snapshot)
    fail('refresh', /schema_version|cluster_id|integer|fingerprint/)
    assert.equal(read(snapshot), original)
  }
  assert.equal(read(calls), 'config\ninfo\n')
})

test('reject writable paths and linked config/topology/history, allow safe software links only', t => {
  const { ok, fail, root, config, snapshot, history, info } = fixture(t)
  for (const path of [root, config, info]) {
    const mode = statSync(path).mode
    chmodSync(path, mode | 0o020)
    fail('refresh', /unsafe write/)
    chmodSync(path, mode)
  }
  for (const path of [root, config]) {
    renameSync(path, path + '-real')
    symlinkSync(path + '-real', path)
    fail('refresh', /link/)
    rmSync(path)
    renameSync(path + '-real', path)
  }
  // Safe admin/IT software symlink succeeds, but writable target or cyclic link fails closed.
  renameSync(info, info + '-real')
  symlinkSync(info + '-real', info)
  assert.equal(ok('refresh').status, 'updated')
  chmodSync(info + '-real', 0o777)
  fail('refresh', /unsafe write/)
  chmodSync(info + '-real', 0o755)
  rmSync(info)
  symlinkSync(info, info)
  fail('refresh', /link/)
  rmSync(info)
  // Relative symlink `link/../bin/sinfo` resolves via real target of `link`, catching writable real parent.
  const evilRoot = join(root, '..', 'evil-parent')
  const evilSub = join(evilRoot, 'sub')
  const evilBin = join(evilRoot, 'bin')
  mkdirSync(evilSub, { recursive: true, mode: 0o755 })
  mkdirSync(evilBin, { recursive: true, mode: 0o755 })
  writeFileSync(join(evilBin, 'sinfo'), read(info + '-real'), { mode: 0o755 })
  const dirLink = join(info, '..', 'dirlink')
  symlinkSync(evilSub, dirLink)
  symlinkSync('dirlink/../bin/sinfo', info)
  chmodSync(evilRoot, 0o777)
  fail('refresh', /unsafe write/)
  chmodSync(evilRoot, 0o755)
  rmSync(info)
  rmSync(dirLink)
  renameSync(info + '-real', info)
  rmSync(snapshot)
  linkSync(config, snapshot)
  fail('refresh', /link/)
  rmSync(snapshot)
  symlinkSync(config, snapshot)
  fail('refresh', /link/)
  rmSync(snapshot)
  ok('refresh')
  const original = read(snapshot)
  symlinkSync(root, history)
  fail('refresh', /link/)
  assert.equal(read(snapshot), original)
  assert.equal(existsSync(join(root, 'cluster-topology-1.json')), false)
})

function pythonCheck(program) {
  const result = spawnSync('python3.11', ['-I', '-c',
    'import os, runpy, sys\nmodule = runpy.run_path(sys.argv[1])\n' + program, script],
  { timeout: 5000, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
}

test('administrator groups require real membership, complete NSS records and unique IDs', () => {
  pythonCheck(String.raw`
from unittest.mock import patch
admin = module["administrators"]
os.environ.update(NOVOSENSE_ADMIN_GROUP="cad-admin", NOVOSENSE_ADMIN_USERS="me,other")
group = "cad-admin:x:42:other"
passwd = "me:x:10:42:::/bin/sh\nother:x:11:50:::/bin/sh"
def lookup(argv, seconds):
    return group if argv[1] == "group" else passwd
with patch.dict(admin.__globals__, query=lookup), patch.object(os, "geteuid", return_value=10), \
     patch.object(os, "getegid", return_value=42), patch.object(os, "getgroups", return_value=[]):
    assert admin(None) == ({10, 11}, 42)
    for extra in ["alias:x:10:30:::/bin/sh", "outsider:x:12:42:::/bin/sh", "bad"]:
        original = passwd
        passwd += "\n" + extra
        try:
            admin(None)
            raise AssertionError("accepted invalid group")
        except ValueError:
            pass
        passwd = original
    with patch.dict(os.environ, NOVOSENSE_ADMIN_GROUP=""):
        assert admin(None) == ({10, 11}, None)
        passwd += "\nalias:x:11:30:::/bin/sh"
        try:
            admin(None)
            raise AssertionError("accepted ambiguous administrator uid")
        except ValueError:
            pass
        passwd = original
    group += ",outsider"
    try:
        admin(None)
        raise AssertionError("accepted non-admin supplementary member")
    except ValueError:
        pass
`)
})

test('a descendant holding stdout open cannot outlive the scheduler query deadline', () => {
  pythonCheck(String.raw`
try:
    module["query"](["/bin/sh", "-c", "sleep 30 & exit 0"], seconds=0.15)
    raise AssertionError("accepted stalled query")
except TimeoutError:
    pass
`)
})

test('independent partition totals distinguish removal from truncated sinfo', t => {
  const {control,output,ok,fail,snapshot} = fixture(t)
  ok('discover')
  writeFileSync(output, rows[0] + '\n')
  const totals = count => writeFileSync(control, '#!/bin/sh\nif [ "$2" = config ]; then echo ClusterName=test-1; else echo PartitionName=batch TotalNodes=' + count + '; fi\n')
  totals(2)
  fail('refresh', /unconfirmed loss/)
  totals(1)
  assert.equal(ok('refresh').revision, 2)
  assert.deepEqual(JSON.parse(read(snapshot)).partitions[0].nodes.map(n => n.name), ['node2'])
})
