import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const helper = fileURLToPath(new URL('../../patches/virtuoso-bridge/novosense_registry.py', import.meta.url));
const vectors = JSON.parse(fs.readFileSync(new URL('./bridge-ports.json', import.meta.url), 'utf8'));
const runPython = promisify(execFile);

function fixture(context) {
  const root = fs.mkdtempSync('/tmp/ns-registry-');
  const registry = path.join(root, 'virtuoso-instances');
  const env = {
    PATH: process.env.PATH, HOME: root, NOVOSENSE_VIRTUOSO_REGISTRY_DIR: registry,
    VB_BRIDGE_TOKEN: path.join(root, 'token'), PYTHONDONTWRITEBYTECODE: '1',
  };
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { env, cwd: root, encoding: 'utf8', timeout: 10_000 };
  function python(args, expected = 0) {
    const result = spawnSync('python3.11', args, options);
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return result.stdout;
  }
  const cli = (...args) => JSON.parse(python([helper, ...args]));
  const prepare = (...args) => cli('prepare', '--pid', String(process.pid), '--cwd', root, '--json', ...args);
  const filename = pid => path.join(registry, `${pid}.json`);
  const evaluate = (code, ...args) => JSON.parse(python(['-c', `
import sys, json, os
sys.path.insert(0, sys.argv[1])
import novosense_registry as registry
${code}`, path.dirname(helper), ...args]));
  return { root, registry, env, options, python, cli, prepare, filename, evaluate };
}

async function listen(context, port, handler) {
  const server = net.createServer({ allowHalfOpen: true }, handler);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise(resolve => server.close(resolve)));
}

test('default registry directory uses the NovaLab runtime without overrides', context => {
  const { env, evaluate } = fixture(context);
  delete env.NOVOSENSE_VIRTUOSO_REGISTRY_DIR;
  // Keep default path resolution intact, without creating or chmodding the real registry.
  const [username, directory] = evaluate(`
import pwd
from unittest.mock import patch
username = pwd.getpwuid(os.getuid()).pw_name
with patch.object(registry, "_private_dir", lambda path: path):
    print(json.dumps([username, str(registry.registry_dir())]))`);
  assert.equal(directory, `/tmp/novalab-${username}/virtuoso-instances`);
});

test('CONTRACT-01: GUI primary port follows every shared vector and UID fallback', context => {
  const { evaluate, prepare, env, python, root } = fixture(context);
  const ports = evaluate(`
ports = []
for item in json.loads(sys.argv[2]):
    try:
        ports.append(registry.resolve_primary_port(username="ns5999", environ=item["env"]))
    except ValueError:
        ports.append(None)
print(json.dumps(ports))`, JSON.stringify(vectors));
  assert.deepEqual(ports, vectors.map(item => item.port));
  assert.equal(evaluate('print(registry.resolve_primary_port("user", 12345, {}))'), 26345);
  const { port } = prepare();
  env.RB_PORT_OVERRIDE = String(port);
  env.VB_REMOTE_PORT = '65476';
  assert.equal(prepare().port, port);
  assert.equal(prepare('--preferred-port', '1024').port, port);
  env.RB_PORT_OVERRIDE = '2e4';
  python([helper, 'prepare', '--pid', String(process.pid), '--cwd', root], 2);
});

test('prepare writes private, canonical per-PID metadata and simple SKILL settings', context => {
  const { root, registry, prepare, filename, python, cli } = fixture(context);
  const library = path.join(root, 'a project = one.lib');
  fs.writeFileSync(library, '');
  fs.symlinkSync(library, path.join(root, 'cds.lib'));
  const record = prepare('--display', ':10', '--cds-log', 'CDS.log');
  const bridge = path.join(root, 'bridge', String(process.pid));
  const file = filename(process.pid);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), record);
  assert.equal(record.schema_version, 1);
  assert.equal(record.instance_id, `gui-${process.pid}-${record.start_ticks}`);
  assert.equal(record.host, '127.0.0.1');
  assert.equal(record.cds_lib_path, library);
  assert.equal(record.cds_log_path, path.join(root, 'CDS.log'));
  assert.equal(record.display, ':10');
  assert.equal(record.identity_path, path.join(bridge, 'identity.txt'));
  assert.equal(record.log_path, path.join(bridge, 'bridge.log'));
  assert.equal(record.boot_id, fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim());
  assert.match(record.started_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(record.started_at, record.updated_at);
  for (const dir of [root, registry, path.dirname(bridge), bridge]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const output = python([helper, 'prepare', '--pid', String(process.pid), '--cwd', root, '--skill']);
  assert.match(output, /^RB_PORT_OVERRIDE=\d+$/m);
  assert.match(output, /^RB_SKILL_PATH=\/.*\/ramic_bridge\.il$/m);
  assert.match(output, /^RB_DAEMON_PATH=\/.*\/ramic_bridge_daemon_3\.py$/m);
  assert.ok(output.includes(`RB_IDENTITY_PATH=${record.identity_path}\n`));
  for (let attempt = 0; attempt < 2; attempt++) python([helper, 'unregister', '--pid', String(process.pid)]);
  assert.deepEqual(cli('list', '--json', '--no-handshake'), []);
  assert.deepEqual(fs.readdirSync(registry), []);
});

test('symlinked registry, insecure runtime root and symlinked PID directories fail closed', context => {
  const { root, registry, python } = fixture(context);
  const args = [helper, 'prepare', '--pid', String(process.pid), '--cwd', root];
  fs.symlinkSync(root, registry);
  python(args, 2);
  fs.unlinkSync(registry);
  fs.chmodSync(root, 0o755);
  python(args, 2);
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, 'bridge'), { mode: 0o700 });
  fs.symlinkSync(root, path.join(root, 'bridge', String(process.pid)));
  python(args, 2);
  assert.deepEqual(fs.readdirSync(registry), []);
});

test('busy primary and managed Xvfb use the bounded dynamic pool; exhaustion fails', async context => {
  const { prepare, env, python, root } = fixture(context);
  const primary = prepare().port;
  await listen(context, primary, socket => socket.destroy());
  const secondary = prepare('--preferred-port', String(primary)).port;
  assert.notEqual(secondary, primary);
  assert.ok(secondary >= 29000 && secondary <= 31999);
  const managed = prepare('--kind', 'managed_xvfb', '--preferred-port', '1024');
  assert.ok(managed.port >= 29000 && managed.port <= 31999);
  assert.equal(managed.instance_id, `managed_xvfb-${process.pid}-${managed.start_ticks}`);
  env.NOVOSENSE_BRIDGE_DYNAMIC_PORT_BASE = String(managed.port);
  env.NOVOSENSE_BRIDGE_DYNAMIC_PORT_SPAN = '1';
  await listen(context, managed.port, socket => socket.destroy());
  const args = [helper, 'prepare', '--pid', String(process.pid), '--cwd', root, '--kind', 'managed_xvfb'];
  python(args, 2);
  env.NOVOSENSE_BRIDGE_DYNAMIC_PORT_BASE = '31999';
  env.NOVOSENSE_BRIDGE_DYNAMIC_PORT_SPAN = '2';
  python(args, 2);
});

test('parallel prepare reserves unique ports even before any daemon starts listening', async context => {
  const { options, root, cli } = fixture(context);
  const children = Array.from({ length: 5 }, () => spawn('sleep', ['20'], { ...options, stdio: 'ignore' }));
  try {
    const calls = children.map(child => runPython('python3.11', [helper, 'prepare', '--pid', String(child.pid), '--cwd', root], options));
    const records = (await Promise.all(calls)).map(result => JSON.parse(result.stdout));
    assert.equal(new Set(records.map(record => record.port)).size, children.length);
    assert.ok(records.filter(record => record.port >= 29000 && record.port <= 31999).length >= children.length - 1);
    assert.equal(cli('list', '--no-handshake').length, children.length);
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = once(child, 'close');
      child.kill();
      await done;
    }));
  }
  assert.deepEqual(cli('list', '--no-handshake'), []);
});

test('liveness distinguishes boot, PID reuse, dead PID and a temporarily unavailable daemon', context => {
  const { root, cli, prepare, filename, evaluate } = fixture(context);
  const record = prepare();
  const live = filename(process.pid);
  const dead = filename(2147483647);
  fs.writeFileSync(dead, JSON.stringify({ ...record, pid: 2147483647 }), { mode: 0o600 });
  assert.deepEqual(cli('list', '--no-prune', '--no-handshake'), [record]);
  assert.ok(fs.existsSync(dead));
  assert.deepEqual(cli('list'), []);
  assert.ok(fs.existsSync(live));
  assert.ok(!fs.existsSync(dead));
  for (const change of [{ boot_id: 'other-boot' }, { start_ticks: record.start_ticks + 1 }]) {
    fs.writeFileSync(live, JSON.stringify({ ...record, ...change }), { mode: 0o600 });
    assert.deepEqual(cli('list', '--no-handshake'), []);
    assert.ok(!fs.existsSync(live));
  }
  assert.ok(evaluate(`
ticks = registry.read_proc_start_ticks(os.getpid())
with open('/proc/self/comm', 'w') as handle:
    handle.write('ciw (with) )')
print(json.dumps(ticks > 0 and registry.read_proc_start_ticks(os.getpid()) == ticks))`));
  assert.equal(cli('select', '--json', '--cwd', root).status, 'none');
});

test('authenticated hello verifies the response MAC and PID without sending SKILL or pruning on failure', async context => {
  const { options, env, prepare, filename, evaluate } = fixture(context);
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(env.VB_BRIDGE_TOKEN, token, { mode: 0o600 });
  const record = prepare();
  const mac = (...parts) => createHmac('sha256', token).update(parts.map(part => `${Buffer.byteLength(part)}:${part}`).join('')).digest('hex');
  let mode = 'valid';
  await listen(context, record.port, socket => {
    let request = '';
    socket.on('data', chunk => { request += chunk; });
    socket.on('end', () => {
      const hello = JSON.parse(request);
      assert.equal(hello.op, 'hello');
      assert.equal(hello.mac, mac('vb1-hello', '1', hello.nonce));
      assert.ok(!('skill' in hello));
      const body = JSON.stringify({ auth: 'on', proto: 1, virtuoso_pid: mode === 'wrong-pid' ? 1 : process.pid });
      const signature = mode === 'forged' ? '0'.repeat(64) : mac('vb1-response', hello.nonce, '\x02', body);
      socket.end(`\x02${signature}${body}`);
    });
  });
  const query = async (...args) => JSON.parse((await runPython('python3.11', [helper, ...args], options)).stdout);
  const published = evaluate(`print(json.dumps(registry.register_instance(${process.pid}, os.getcwd(), port=${record.port})))`);
  assert.equal(published.port, record.port);
  assert.deepEqual(await query('list'), [published]);
  assert.deepEqual((await query('select', '--instance-id', record.instance_id)).instance, published);
  for (mode of ['forged', 'wrong-pid']) {
    assert.deepEqual(await query('list'), []);
    assert.ok(fs.existsSync(filename(process.pid)));
  }
});

test('discovery allows local GUI ports up to 65535 (e.g. 65003) while allocation and managed_xvfb stay within 1024-32767', context => {
  const { root, prepare, cli, python } = fixture(context);
  // Publish an existing local GUI on port 65003
  const highGui = prepare('--kind', 'gui', '--port', '65003');
  assert.equal(highGui.port, 65003);
  assert.deepEqual(cli('list', '--no-handshake', '--json'), [highGui]);
  // managed_xvfb must still reject ports outside its dynamic pool (29000-31999)
  python([helper, 'prepare', '--pid', String(process.pid), '--cwd', root, '--kind', 'managed_xvfb', '--port', '65003'], 2);
  python([helper, 'prepare', '--pid', String(process.pid), '--cwd', root, '--kind', 'managed_xvfb', '--port', '32768'], 2);
  // Allocation preferred-port still enforces CONTRACT-01 (1024-32767)
  python([helper, 'prepare', '--pid', String(process.pid), '--cwd', root, '--kind', 'gui', '--preferred-port', '65003'], 2);
});

test('routing respects explicit ID, real cds.lib, workspace containment, and refuses implicit GUI-first or unrelated fallback', async context => {
  const { root, options, env, prepare, evaluate } = fixture(context);
  fs.mkdirSync(path.join(root, 'work'));
  fs.mkdirSync(path.join(root, 'elsewhere'));
  fs.symlinkSync(path.join(root, 'work'), path.join(root, 'alias'));
  const results = evaluate(`
gui = dict(instance_id='gui-a', kind='gui', cwd='work', cds_lib_path='work/cds.lib')
managed = dict(gui, instance_id='xvfb-a', kind='managed_xvfb')
other = dict(gui, instance_id='gui-b', cwd='second', cds_lib_path='second/sub/cds.lib')
all_records = [managed, other, gui]
def select(items, **criteria):
    result = registry.select_instance(items, **criteria)
    return result['instance']['instance_id'] if result['instance'] else result['status']
print(json.dumps([
    select(all_records, instance_id='xvfb-a', cds_lib_path='second/sub/cds.lib', cwd='work'),
    select([gui], instance_id='absent'),
    select(all_records, cds_lib_path='alias/cds.lib', cwd='second'),
    select([gui, other], cds_lib_path='alias/cds.lib', cwd='second'),
    select(all_records + [dict(gui, instance_id='gui-c')], cds_lib_path='work/cds.lib', cwd='second'),
    select([gui, other], cwd='alias'), select([gui, other], cwd='work/nested'),
    select([gui, other], cwd='second'), select([gui, other], cwd='second/sub/project'),
    select([gui, other], cwd='work-other'), select([other], cwd='elsewhere'),
    select(all_records), select([])
]))`);
  assert.deepEqual(results, ['xvfb-a', 'none', 'ambiguous', 'gui-a', 'ambiguous', 'gui-a', 'gui-a', 'gui-b', 'gui-b', 'none', 'none', 'ambiguous', 'none']);

  // Verify select_live_instance does NOT handshake an unrelated GUI before filtering by cwd!
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(env.VB_BRIDGE_TOKEN, token, { mode: 0o600 });
  const record = prepare();
  let connections = 0;
  await listen(context, record.port, socket => {
    connections++;
    socket.end();
  });
  const res = JSON.parse((await runPython('python3.11', [helper, 'select', '--json', '--cwd', path.join(root, 'elsewhere')], options)).stdout);
  assert.equal(res.status, 'none');
  assert.equal(connections, 0);
});

test('SKILL autoload is balanced, relocatable, idempotent and registers cleanup', () => {
  const source = fs.readFileSync(new URL('../../runtime/virtuoso/novosense_bridge_autoload.il', import.meta.url), 'utf8');
  let depth = 0;
  for (const character of source.replace(/"(?:\\.|[^"\\])*"|;[^\n]*/g, '')) {
    if (character === '(') depth++;
    if (character === ')') assert.ok(--depth >= 0);
  }
  assert.equal(depth, 0);
  assert.doesNotMatch(source, /\/(?:home|nashome|opt|eda)\//);
  assert.match(source, /boundp\('RBIpc\).*ipcIsAliveProcess\(RBIpc\)/);
  assert.match(source, /regExitBefore\('nsBridgeUnregister\)/);
  assert.match(source, /get_filename\(piport\)/);
  assert.match(source, /prepare --skill/);
  assert.match(source, /unregister --pid/);
  assert.match(source, /unless\(nsBridgeRunning\(\) RBStart\(\)\)/);
  assert.match(source, /nsBridgeRefreshRegistry\(\)/);
  assert.match(source, /--port %d/);
});
