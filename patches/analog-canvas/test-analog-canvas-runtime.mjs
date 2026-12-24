import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { checkModule, verifyEditor } from './verify-editor.mjs';

const cache = resolve(import.meta.dirname, '../../.runtime/cache');
const scratch = join(cache, 'analog-canvas-build');
const out = process.env.ANALOG_CANVAS_DIST ?? (existsSync(join(cache, 'analog-canvas-dist'))
  ? join(cache, 'analog-canvas-dist') : join(scratch, 'dist'));
const api = await import(resolve(out, 'runtime/index.mjs'));
const { WebSocket } = await import(resolve(out, 'runtime/node-agent-relay.mjs'));

test('offline editor module graph, assets and standalone Host API', async () => {
  assert.equal(process.version, 'v26.13.1');
  const modules = verifyEditor(join(out, 'dist-novosense'));
  assert.ok(modules.some(path => path.endsWith('/netlist-process-presets.ts')));
  const html = await readFile(join(out, 'dist-novosense/index.html'), 'utf8');
  const entry = html.match(/<script type="module"[^>]+src="\.\/(assets\/[\w-]+\.js)"/u);
  assert.ok(entry);
  const bundle = await readFile(join(out, 'dist-novosense', entry[1]), 'utf8');
  assert.match(bundle, /已切回侧栏/u);
  assert.match(bundle, /novosense-analog-canvas:return-to-sidebar/u);
  const assetsDir = join(out, 'dist-novosense', 'assets');
  const assetFiles = await readdir(assetsDir);
  const allJs = (await Promise.all(assetFiles.filter(f => f.endsWith('.js')).map(f => readFile(join(assetsDir, f), 'utf8')))).join('\n');
  const allCss = (await Promise.all(assetFiles.filter(f => f.endsWith('.css')).map(f => readFile(join(assetsDir, f), 'utf8')))).join('\n');
  assert.match(allJs, /agent-status-badge/u);
  assert.match(allJs, /已连接/u);
  assert.match(allJs, /未连接/u);
  assert.match(allCss, /ns-agent-breathe/u);
  for (const name of ['features/simulation/browser-ngspice/executor.ts', 'spice-simulation-surface.tsx',
    'ngspice.wasm', 'sw.js', 'manifest.webmanifest', 'office/addin.js', 'gallery-client.ts',
    'gallery-publish.ts', 'analytics/client.ts', 'rnl-runtime.ts', 'office-link.tsx', 'app-update.ts',
    'powerpoint-save.tsx', 'gallery-publication-request.ts', 'gallery-details-request.ts', 'rnl-viewer.ts'])
    assert.throws(() => checkModule(`apps/editor/${name}`), /Forbidden/);
  for (const name of await readdir(join(out, 'runtime'))) {
    assert.ok(name.endsWith('.mjs'), name);
    const code = await readFile(join(out, 'runtime', name), 'utf8');
    assert.doesNotMatch(code, /WebSocketPair|eventSubscribers|AgentArtifacts|SIMULATION_ARTIFACTS|node_modules\/(?:wrangler|workerd|vite)\//u);
  }
  for (const name of ['AgentHttpClient', 'AgentSessionClient', 'executeTransaction', 'executeProjectTransaction',
    'createEdaSourceExport', 'createEdaSourceV3Export', 'parseProject', 'serializeProject', 'readLimited',
    'writeDurable', 'executeOperation', 'describeToolContract', 'toolInputSchema', 'editContract'])
    assert.equal(typeof api[name], 'function', name);
  assert.ok(api.toolInputSchema('advanced_transact'));
  assert.ok(api.editContract('add_instance'));
  assert.ok(api.describeToolContract({ tool: 'advanced_transact' }));
});

for (const surface of ['standalone', 'sidebar']) {
  test(`editor bridge keeps the ${surface} handoff notice after clean socket closure`, async context => {
    const sent = [];
    const parentMessages = [];
    let control, banner;
    class Control {
      static OPEN = 1;
      readyState = Control.OPEN;
      constructor() { control = this; }
      send(text) { sent.push(JSON.parse(text)); }
      close() { this.readyState = 3; this.onclose({ code: 1000, reason: 'HANDOFF_COMPLETE' }); }
    }
    const element = () => ({
      style: {}, dataset: {}, setAttribute() {}, remove() {},
      replaceChildren(...items) { this.children = items; },
    });
    const documentElement = { style: {}, classList: { toggle() {} } };
    const globals = {
      location: new URL('http://127.0.0.1:22456/editor?instance=round-trip'),
      window: { setTimeout, addEventListener() {}, parent: { postMessage: value => parentMessages.push(value) } },
      document: { documentElement, addEventListener() {}, createElement: element, body: { append: value => { banner = value; } } },
      WebSocket: Control,
    };
    for (const [key, value] of Object.entries(globals)) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, value });
      context.after(() => {
        if (previous) Object.defineProperty(globalThis, key, previous);
        else delete globalThis[key];
      });
    }
    const bridge = await import(`./overlay/apps/editor/src/dsh-bridge.ts?target=${surface}`);
    const root = { ...element(), set textContent(value) { this.replaceChildren(value); } };
    let autoPairCalls = 0;
    const editorObj = {
      currentId: () => 'ws-1',
      projectId: () => 'proj-1',
      activeId: 'ws-1',
      ready: true,
      flushNativeWorkspace: async () => {},
      session: {
        claimCode: null,
        error: null,
        pendingOperation: false,
        status: 'idle',
        newConnection: async () => {
          autoPairCalls++;
          assert.equal(bridge.pairingAllowed('proj-1'), true);
          editorObj.session.claimCode = 'auto-claim-1';
          bridge.bindEditor(editorObj);
        },
      },
    };
    bridge.connectControl(root, async () => {
      bridge.bindTransport({ revoke: async () => {}, stop: () => {} });
      bridge.bindEditor(editorObj);
    });
    const receive = (type, fields = {}) => control.onmessage({ data: JSON.stringify({ type, ownerGeneration: 1, requestId: 'move', ...fields }) });
    await receive('owner-granted', { instanceToken: 'one', theme: 'dark' });
    assert.equal(documentElement.style.colorScheme, 'dark');
    await receive('theme', { theme: 'light' });
    assert.equal(documentElement.style.colorScheme, 'light');
    await receive('pairing-pending');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(autoPairCalls, 1);
    assert.equal(sent.some(m => m.type === 'pairing-claim' && m.claimCode === 'auto-claim-1'), true);
    await receive('handoff-prepare');
    await receive('handoff-commit', { surface });
    assert.deepEqual(sent.map(message => message.type), ['pairing-claim', 'handoff-ready', 'handoff-complete']);
    control.close();
    assert.equal(bridge.persistenceEnabled(), false);
    const card = root.children[0].children[0];
    assert.equal(card.children[0].textContent, surface === 'sidebar' ? '已切回侧栏' : '已在独立标签页打开');
    if (surface === 'sidebar') {
      assert.equal(card.children.length, 2);
    } else {
      const btn = card.children[2];
      assert.equal(btn.textContent, '切回侧栏');
      btn.onclick({ isTrusted: false });
      assert.deepEqual(parentMessages, []);
      btn.onclick({ isTrusted: true });
      assert.deepEqual(parentMessages, ['novosense-analog-canvas:return-to-sidebar']);
    }
  });
}

const edit = {
  kind: 'add_instance', instance: {
    id: 'R1', symbolId: 'resistor', reference: 'R1',
    placement: { position: { x: 200, y: 120 }, rotation: 0, mirror: 'none' },
  },
};

async function liveSession(context) {
  const errors = [];
  const server = createServer(async (incoming, outgoing) => {
    try {
      const response = await relay.fetch(origin + incoming.url, {
        method: incoming.method, headers: incoming.headers, body: incoming, duplex: 'half',
      });
      outgoing.writeHead(response.status, { ...Object.fromEntries(response.headers), connection: 'close' });
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      errors.push(error);
      outgoing.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const relay = api.createNodeAgentRelay({ origin, onError: error => errors.push(error) });
  server.on('upgrade', relay.handleUpgrade);
  context.after(async () => {
    await relay.close();
    await new Promise(resolve => server.close(resolve));
    assert.equal(server.listening, false);
    assert.equal(await new Promise(resolve => server.getConnections((error, count) => resolve(error ?? count))), 0);
    assert.deepEqual(errors, []);
    const { alarmsFired, ...resources } = relay.stats();
    assert.deepEqual(resources, { sessions: 0, sockets: 0, timers: 0, pending: 0 });
  });

  const project = api.model.createEmptyProject('p1', 'Relay test');
  const documentId = project.documents[0].id;
  const service = api.agentAdapter.createAgentCircuitService({
    agentId: 'vertical-test', resolver: new api.InMemorySymbolResolver(api.builtInSymbols),
    permissions: { snapshot: true, render: true, sourceSpans: false,
      edit: { geometry: true, connectivity: true, presentation: true } },
    store: { getDocument: () => project.documents[0], getProject: () => project,
      commitDocument: next => { project.documents = [next]; } },
  });
  const response = await fetch(`${origin}/api/agent/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, signal: AbortSignal.timeout(3000),
    body: JSON.stringify({ projectSessionId: 'copy1', projectId: project.id, documentIds: [documentId],
      scopes: api.agentAdapter.AgentSessionScopeSchema.options }),
  });
  assert.equal(response.status, 200);
  const { session } = await response.json();
  const url = `${origin.replace('http:', 'ws:')}/api/agent/sessions/${session.sessionId}/editor`;
  const rejected = new WebSocket(url, ['icm-agent-session', 'wrong'], { origin, handshakeTimeout: 2000 });
  const [denial] = await once(rejected, 'error');
  assert.match(denial.message, /401/);
  const socket = new WebSocket(url, ['icm-agent-session', session.editorSecret], { origin, handshakeTimeout: 2000 });
  socket.on('error', error => errors.push(error));
  const calls = [];
  function handleCircuitRequest(data) {
    const message = JSON.parse(data);
    if (message.kind !== 'circuit-request') return;
    calls.push(message.payload.operation);
    const payload = service.handle(message.payload);
    socket.send(JSON.stringify({
      protocolVersion: api.agentAdapter.AGENT_SESSION_PROTOCOL_VERSION,
      sessionId: session.sessionId, messageId: crypto.randomUUID(), requestId: message.requestId,
      sentAt: new Date().toISOString(), kind: 'circuit-response', payload,
    }), { binary: message.payload.operation === 'transact' });
  }
  socket.on('message', handleCircuitRequest);
  await once(socket, 'open');
  assert.equal(socket.protocol, 'icm-agent-session');
  const attempts = { writes: 0, resumes: 0, invalidate: false };
  const http = new api.AgentHttpClient({ baseUrl: origin, fetch(input, init) {
    if (input.endsWith('/connectors/resume')) attempts.resumes++;
    if (input.endsWith('/circuit') && JSON.parse(init.body).operation === 'transact') {
      attempts.writes++;
      if (attempts.invalidate) init = { ...init, headers: { ...init.headers, authorization: 'Bearer invalid' } };
    }
    return relay.fetch(input, init);
  } });
  const client = new api.AgentSessionClient({ http, resumeInMemory: true });
  await client.redeem(session.claimCode);
  return { relay, socket, session, client, project, documentId, calls, attempts, handleCircuitRequest };
}

test('real loopback WS, claim, circuit transaction, revision readback, alarms and teardown', { timeout: 10_000 }, async context => {
  const { relay, socket, session, client, project, documentId, calls, handleCircuitRequest } = await liveSession(context);
  const initial = await client.snapshot(documentId);
  assert.equal(initial.revision, 0);
  const direct = api.executeTransaction(project.documents[0], {
    transactionId: 'direct', documentId, expectedRevision: 0, actor: { kind: 'human', id: 'direct' }, edits: [edit],
  }, { symbolResolver: new api.InMemorySymbolResolver(api.builtInSymbols) });
  assert.equal(direct.ok, true, JSON.stringify(direct.diagnostics));
  const report = await client.advancedTransact([edit], { documentId });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.revision, 1);
  const readback = await client.refreshSnapshot(documentId);
  assert.equal(readback.revision, 1);
  assert.equal(readback.snapshot.document.instances[0].id, 'R1');
  assert.deepEqual(project.documents[0].instances, direct.document.instances);
  assert.deepEqual(calls, ['snapshot', 'transact', 'snapshot']);
  assert.equal(relay.stats().timers, 1);
  await relay.scheduleAlarm(session.sessionId, Date.now() + 25);
  await relay.scheduleAlarm(session.sessionId, Date.now() + 5);
  await delay(50);
  assert.equal(relay.stats().alarmsFired, 1);
  assert.equal(relay.stats().timers, 1);
  socket.off('message', handleCircuitRequest);
  const received = once(socket, 'message');
  const interrupted = assert.rejects(client.refreshSnapshot(documentId), { code: 'EDITOR_DISCONNECTED' });
  assert.equal(JSON.parse((await received)[0]).kind, 'circuit-request');
  assert.equal(relay.stats().timers, 2);
  await relay.scheduleAlarm(session.sessionId, Date.now() + 20);
  const closed = once(socket, 'close');
  await relay.close();
  await Promise.all([closed, interrupted]);
  await delay(40);
  assert.equal(relay.stats().alarmsFired, 1);
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

test('atomic save and .history keep the previous file; external modifications conflict', { timeout: 5000 }, async context => {
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(scratch, 'project-'));
  context.after(() => rm(directory, { recursive: true }));
  const library = api.createProjectLibrary({ stateDirectory: join(directory, 'settings'), defaultRoot: join(directory, 'projects') });
  const file = await library.allocate();
  const bytes = name => Buffer.from(api.serializeProject(api.model.createEmptyProject('p1', name)));
  const before = bytes('Before');
  const after = bytes('After');
  assert.equal(await api.commitProjectFile(file, null, before, library), undefined);
  assert.equal(await api.commitProjectFile(file, before, after, library), undefined);
  assert.deepEqual(await readFile(file), after);
  const history = await library.historyDirectory(file);
  assert.equal(history, join(dirname(file), '.history'));
  assert.equal((await api.projectHistory(history, file).list())[0].text, before.toString());
  const external = bytes('External');
  await writeFile(file, external);
  await assert.rejects(api.commitProjectFile(file, after, before, library), api.FileConflict);
  assert.deepEqual(await readFile(file), external);
  assert.ok(!(await readdir(dirname(file))).some(path => path.endsWith('.tmp')));
});

async function projectFixture(context) {
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(scratch, 'allocation-'));
  context.after(() => rm(directory, { recursive: true }));
  const root = join(directory, 'projects');
  const open = () => api.createProjectLibrary({ stateDirectory: join(directory, 'settings'), defaultRoot: root });
  const library = open();
  await library.list();
  const bytes = name => Buffer.from(api.serializeProject(api.model.createEmptyProject('p1', name)));
  return { root, library, open, bytes, file: name => join(root, name, 'project.icproj.json') };
}

test('library allocates normalized readable names atomically and reserves recycled names', { timeout: 5000 }, async context => {
  const { library, file, bytes, root } = await projectFixture(context);
  const name = '低噪声 放大器-01';
  const paths = await Promise.all([library.allocate({ bytes: bytes(name) }), library.allocate({ name }), library.allocate({ name })]);
  assert.deepEqual(paths.sort(), [file(name), file(`${name}_1`), file(`${name}_2`)].sort());
  await mkdir(join(root, '.recycle', `${name}_3`), { recursive: true });
  assert.equal(await library.allocate({ name }), file(`${name}_4`));
  assert.equal(await library.allocate({ name: '  ...A/\\:*?"<>|\x01e\u0301_测  ' }), file('Aé_测'));
  assert.equal(await library.allocate({ name: '测'.repeat(100) }), file('测'.repeat(60)));
  assert.equal(await library.allocate({ name: 'A'.repeat(200) }), file('A'.repeat(80)));
  assert.equal(await library.allocate(), file('Untitled'));
  assert.equal(await library.allocate({ name: '.history' }), file('Untitled_1'));
  assert.equal(await library.allocate({ name: '.recycle' }), file('Untitled_2'));
  assert.equal(await library.allocate({ name: '../' }), file('Untitled_3'));
});

test('creation receipts survive reload, lost index and retry, never overwrite changed content', { timeout: 5000 }, async context => {
  const { library, open, bytes, root, file } = await projectFixture(context);
  const key = 'durable-key';
  const creation = { key, bytes: bytes('中文工程') };
  const paths = await Promise.all([library.allocate(creation), open().allocate(creation)]);
  const path = paths[0];
  assert.equal(paths[1], path);
  assert.ok([file('中文工程'), file('中文工程_1')].includes(path));
  await library.discardFailedAllocation(path);
  assert.equal(await open().allocate(creation), path);
  await api.commitProjectFile(path, null, creation.bytes, library);
  assert.equal(await open().allocate({ ...creation, name: 'Ignored' }), path);
  const index = join(root, '.creations', `${createHash('sha256').update(key).digest('hex')}.json`);
  await rm(index);
  assert.equal(await open().allocate(creation), path);
  const name = JSON.parse(await readFile(index, 'utf8')).directoryName;
  assert.equal(file(name), path);
  await assert.rejects(open().allocate({ key, bytes: bytes('Other') }), /conflict/iu);
  await writeFile(path, bytes('Changed'));
  await assert.rejects(open().allocate(creation), /conflict/iu);
  assert.deepEqual(await readFile(path), bytes('Changed'));
  assert.deepEqual((await readdir(root)).filter(item => !item.startsWith('.')), [name]);
});

test('legacy UUID receipts and interrupted readable projects remain discoverable', { timeout: 5000 }, async context => {
  const { library, file, bytes } = await projectFixture(context);
  const key = 'legacy';
  const hash = createHash('sha256').update(key).digest('hex');
  const legacy = file([hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-'));
  const before = bytes('Old');
  await mkdir(dirname(legacy));
  await writeFile(legacy, before);
  await writeFile(join(dirname(legacy), '.creation.json'), JSON.stringify({ key, digest: createHash('sha256').update(before).digest('hex') }));
  assert.equal(await library.allocate({ key, bytes: before }), legacy);
  const interrupted = await library.allocate({ name: '恢复' });
  const missing = await library.allocate({ name: 'Missing' });
  const history = api.projectHistory(await library.historyDirectory(interrupted), interrupted);
  await history.prepare(null, bytes('恢复'));
  const { projects } = await library.list();
  assert.equal(projects.find(item => item.path === legacy).name, 'Old');
  assert.match(projects.find(item => item.path === interrupted).warning, /recovered/iu);
  assert.match(projects.find(item => item.path === missing).error, /missing/iu);
  assert.deepEqual(await readFile(interrupted), bytes('恢复'));
});

test('failed allocation cleanup requires an uncommitted, unlinked, empty managed directory', { timeout: 5000 }, async context => {
  const { library, root, file, bytes } = await projectFixture(context);
  const clean = await library.allocate({ name: 'clean' });
  await mkdir(join(dirname(clean), '.history'));
  await library.discardFailedAllocation(clean);
  assert.equal(existsSync(dirname(clean)), false);
  const retained = await library.allocate({ name: 'retained' });
  const data = join(dirname(retained), 'user-file');
  await writeFile(data, 'keep');
  await library.discardFailedAllocation(retained);
  assert.equal(await readFile(data, 'utf8'), 'keep');
  const saved = await library.allocate({ name: 'saved' });
  await writeFile(saved, bytes('Saved'));
  await library.discardFailedAllocation(saved);
  assert.deepEqual(await readFile(saved), bytes('Saved'));
  const outside = join(dirname(root), 'outside');
  await mkdir(outside);
  const marker = join(outside, '.pending-create');
  await writeFile(marker, '1');
  await symlink(outside, join(root, 'alias'));
  await library.discardFailedAllocation(file('alias'));
  await library.discardFailedAllocation(join(outside, 'project.icproj.json'));
  assert.equal(await readFile(marker, 'utf8'), '1');
  await mkdir(join(root, 'linked-marker'));
  await symlink(marker, join(root, 'linked-marker', '.pending-create'));
  await library.discardFailedAllocation(file('linked-marker'));
  assert.ok(existsSync(join(root, 'linked-marker')));
  await symlink(outside, join(root, '.creations'));
  await assert.rejects(library.allocate({ key: 'escape', bytes: bytes('Test') }), /directory/iu);
  assert.deepEqual(await readdir(outside), ['.pending-create']);
});

test('withAuthorization never refreshes and replays a rejected write', { timeout: 10_000 }, async context => {
  const { client, attempts, documentId, calls, project } = await liveSession(context);
  await client.snapshot(documentId);
  attempts.invalidate = true;
  await assert.rejects(client.advancedTransact([edit], { documentId }), { code: 'TOKEN_INVALID' });
  assert.equal(attempts.writes, 1);
  assert.equal(attempts.resumes, 0);
  assert.deepEqual(calls, ['snapshot']);
  assert.equal(project.documents[0].revision, 0);
});

test('agentAdapter enforces incoming expectedRevision and expectedStructureRevision on actions and split batches', { timeout: 10_000 }, () => {
  const resolver = new api.InMemorySymbolResolver(api.builtInSymbols);
  let project = api.model.createEmptyProject('p-rev', 'Revision Guard');
  const documentId = project.documents[0].id;
  // Seed R1 so revision=1 and reference-targeted actions read snapshot
  const seed = api.executeTransaction(project.documents[0], {
    transactionId: 'seed-r1', documentId, expectedRevision: 0, actor: { kind: 'human', id: 'seed' }, edits: [edit],
  }, { symbolResolver: resolver });
  assert.equal(seed.ok, true);
  project = { ...project, documents: [seed.document], structureRevision: 2 };

  let plannedCalls = 0;
  let atomicCalls = 0;
  const host = {
    getDocument: id => project.documents.find(doc => doc.id === id),
    getProject: () => project,
    getResolver: () => resolver,
    dispatchTransaction(tx) {
      const { expectedStructureRevision: _s, ...docTx } = tx;
      const doc = host.getDocument(tx.documentId);
      const res = api.executeTransaction(doc, docTx, { symbolResolver: resolver });
      if (res.ok && res.applied && !tx.dryRun) {
        project = { ...project, documents: project.documents.map(d => (d.id === doc.id ? res.document : d)) };
      }
      return res;
    },
    planAuthoringCommand(docId, command) {
      plannedCalls++;
      if (command.kind === 'place-components') {
        return {
          edits: command.instances.map(item => ({
            kind: 'add_instance',
            instance: {
              id: item.id, symbolId: item.symbolId, reference: item.reference,
              placement: { position: item.placement.position, rotation: item.placement.rotation ?? 0, mirror: item.placement.mirror ?? 'none' },
            },
          })),
        };
      }
      if (command.kind === 'set-properties') {
        return {
          edits: [
            { kind: 'move_instance', instanceId: command.instanceId, position: command.placement.position },
          ],
        };
      }
      throw new Error(`Unexpected command: ${command.kind}`);
    },
    atomically(run, shouldCommit) {
      atomicCalls++;
      const before = project;
      const result = run();
      if (!shouldCommit(result)) project = before;
      return result;
    },
  };
  const service = api.agentAdapter.createAgentCircuitService({
    agentId: 'rev-guard-test',
    permissions: { snapshot: true, render: true, sourceSpans: false, semanticControl: false,
      edit: { geometry: true, connectivity: true, presentation: true } },
    host,
  });

  const base = (txId, extra) => ({
    apiVersion: api.agentAdapter.AGENT_API_VERSION,
    requestId: crypto.randomUUID(),
    operation: 'transact',
    documentId,
    transactionId: txId,
    ...extra,
  });

  // 1. plan.readSnapshot=true path (move by reference): stale doc rev must fail before planning
  const readSnapAction = [{ kind: 'move', target: { kind: 'instance', reference: 'R1' }, position: { x: 240, y: 120 } }];
  const staleDoc = service.handle(base('tx-stale-doc', { expectedRevision: 0, expectedStructureRevision: 2, actions: readSnapAction }));
  assert.equal(staleDoc.ok, false);
  assert.equal(staleDoc.error.code, 'STALE_REVISION');
  assert.equal(plannedCalls, 0);

  // 2. plan.readSnapshot=true path: stale structure rev must fail before planning
  const staleStruct = service.handle(base('tx-stale-struct', { expectedRevision: 1, expectedStructureRevision: 1, actions: readSnapAction }));
  assert.equal(staleStruct.ok, false);
  assert.equal(staleStruct.error.code, 'STALE_STRUCTURE_REVISION');
  assert.equal(plannedCalls, 0);

  // 3. Matching both revisions succeeds on plan.readSnapshot=true path (revision 1 -> 2)
  const freshMove = service.handle(base('tx-fresh-move', { expectedRevision: 1, expectedStructureRevision: 2, actions: readSnapAction }));
  assert.equal(freshMove.ok, true, JSON.stringify(freshMove));
  assert.equal(freshMove.revision, 2);
  assert.equal(plannedCalls, 1);

  // 4. Split action batch (place-component + connect): stale rev rejected before atomically()
  const splitActions = [
    { kind: 'place-component', symbol: 'resistor', id: 'R2', reference: 'R2', position: { x: 400, y: 120 } },
    { kind: 'connect', from: { kind: 'pin', instance: { kind: 'instance', id: 'R2' }, pin: '1' },
      to: { kind: 'pin', instance: 'R1', pin: '2' } },
  ];
  const staleSplit = service.handle(base('tx-stale-split', { expectedRevision: 1, expectedStructureRevision: 2, actions: splitActions }));
  assert.equal(staleSplit.ok, false);
  assert.equal(staleSplit.error.code, 'STALE_REVISION');
  assert.equal(atomicCalls, 0);

  const staleSplitStruct = service.handle(base('tx-stale-split-struct', { expectedRevision: 2, expectedStructureRevision: 0, actions: splitActions }));
  assert.equal(staleSplitStruct.ok, false);
  assert.equal(staleSplitStruct.error.code, 'STALE_STRUCTURE_REVISION');
  assert.equal(atomicCalls, 0);

  // 5. Matching both revisions on split batch succeeds atomically across multiple parts
  const freshSplit = service.handle(base('tx-fresh-split', { expectedRevision: 2, expectedStructureRevision: 2, actions: splitActions }));
  assert.equal(freshSplit.ok, true, JSON.stringify(freshSplit));
  assert.equal(atomicCalls, 1);
  assert.ok(project.documents[0].revision > 2);

  // 6. Direct edits transact also rejects stale expectedStructureRevision
  const directStaleStruct = service.handle(base('tx-direct-stale-struct', {
    expectedRevision: project.documents[0].revision,
    expectedStructureRevision: 1,
    edits: [{ kind: 'move_instance', instanceId: 'R1', position: { x: 260, y: 120 } }],
  }));
  assert.equal(directStaleStruct.ok, false);
  assert.equal(directStaleStruct.error.code, 'STALE_STRUCTURE_REVISION');
});

test('agentAdapter enforces expectedDocumentRevisions on remove_document/delete-cell and preserves nested STALE_REVISION', { timeout: 10_000 }, () => {
  const resolver = new api.InMemorySymbolResolver(api.builtInSymbols);
  let project = api.model.createEmptyProject('p-xdoc', 'Cross Doc Guard');
  const docA = project.documents[0].id;
  const docB = 'doc-child-b';
  project = {
    ...project,
    documents: [...project.documents, api.model.createEmptyDocument(docB, 'Child B')],
  };
  // Advance docB revision 0 -> 1 without bumping structureRevision
  const editB = api.executeTransaction(project.documents[1], {
    transactionId: 'seed-docb', documentId: docB, expectedRevision: 0, actor: { kind: 'human', id: 'human' }, edits: [edit],
  }, { symbolResolver: resolver });
  assert.equal(editB.ok, true);
  project = { ...project, documents: [project.documents[0], editB.document] };

  const host = {
    getDocument: id => project.documents.find(doc => doc.id === id),
    getProject: () => project,
    getResolver: () => resolver,
    dispatchTransaction(tx) {
      const { expectedStructureRevision: _s, ...docTx } = tx;
      const doc = host.getDocument(tx.documentId);
      const res = api.executeTransaction(doc, docTx, { symbolResolver: resolver });
      if (res.ok && res.applied && !tx.dryRun) {
        project = { ...project, documents: project.documents.map(d => (d.id === doc.id ? res.document : d)) };
      }
      return res;
    },
    dispatchProjectTransaction(tx) {
      const res = api.executeProjectTransaction(project, tx);
      if (res.ok && res.applied && !tx.dryRun) project = res.project;
      return res;
    },
    planAuthoringCommand(_docId, command) {
      if (command.kind === 'delete-cell') {
        return { structureEdits: [{ kind: 'remove_document', documentId: command.id }] };
      }
      throw new Error(`Unexpected command ${command.kind}`);
    },
  };
  const service = api.agentAdapter.createAgentCircuitService({
    agentId: 'xdoc-guard-test',
    permissions: { snapshot: true, render: true, sourceSpans: false, semanticControl: false,
      edit: { geometry: true, connectivity: true, presentation: true } },
    host,
  });
  const base = (txId, extra) => ({
    apiVersion: api.agentAdapter.AGENT_API_VERSION,
    requestId: crypto.randomUUID(),
    operation: 'transact',
    documentId: docA,
    transactionId: txId,
    expectedRevision: 0,
    expectedStructureRevision: 0,
    ...extra,
  });

  // 1. Direct remove_document(docB) with stale expectedDocumentRevisions[docB]=0 fails with STALE_REVISION
  const staleRemove = service.handle(base('tx-rem-stale', {
    expectedDocumentRevisions: { [docA]: 0, [docB]: 0 },
    structureEdits: [{ kind: 'remove_document', documentId: docB }],
  }));
  assert.equal(staleRemove.ok, false);
  assert.equal(staleRemove.error.code, 'STALE_REVISION');
  assert.equal(project.documents.length, 2);

  // 2. Command-generated delete-cell(docB) when docB is omitted from expectedDocumentRevisions fails with STALE_REVISION
  const unobservedDeleteCell = service.handle(base('tx-delcell-unobserved', {
    expectedDocumentRevisions: { [docA]: 0 },
    command: { kind: 'delete-cell', id: docB },
  }));
  assert.equal(unobservedDeleteCell.ok, false);
  assert.equal(unobservedDeleteCell.error.code, 'STALE_REVISION');
  assert.equal(project.documents.length, 2);

  // 3. Nested transact_document with stale revision propagates STALE_REVISION (not DOCUMENT_TRANSACTION_REJECTED)
  const nestedStale = service.handle(base('tx-nested-stale', {
    structureEdits: [{ kind: 'transact_document', documentId: docB, expectedRevision: 0, edits: [{ kind: 'move_instance', instanceId: 'R1', position: { x: 240, y: 120 } }] }],
  }));
  assert.equal(nestedStale.ok, false);
  assert.equal(nestedStale.error.code, 'STALE_REVISION');

  // 4. Matching expectedDocumentRevisions[docB]=1 allows delete-cell(docB) to succeed
  const okDeleteCell = service.handle(base('tx-delcell-ok', {
    expectedDocumentRevisions: { [docA]: 0, [docB]: 1 },
    command: { kind: 'delete-cell', id: docB },
  }));
  assert.equal(okDeleteCell.ok, true, JSON.stringify(okDeleteCell));
  assert.equal(project.documents.length, 1);
});

test('agentAdapter split batch preserves expectedDocumentRevisions on subsequent parts and rolls back unobserved cross-doc edits', { timeout: 10_000 }, () => {
  const resolver = new api.InMemorySymbolResolver(api.builtInSymbols);
  let project = api.model.createEmptyProject('p-split-xdoc', 'Split Cross Doc');
  const docA = project.documents[0].id;
  const docB = 'doc-unobserved-b';
  project = {
    ...project,
    documents: [...project.documents, api.model.createEmptyDocument(docB, 'Unobserved B')],
  };

  const host = {
    getDocument: id => project.documents.find(doc => doc.id === id),
    getProject: () => project,
    getResolver: () => resolver,
    dispatchTransaction(tx) {
      const { expectedStructureRevision: _s, ...docTx } = tx;
      const doc = host.getDocument(tx.documentId);
      const res = api.executeTransaction(doc, docTx, { symbolResolver: resolver });
      if (res.ok && res.applied && !tx.dryRun) {
        project = { ...project, documents: project.documents.map(d => (d.id === doc.id ? res.document : d)) };
      }
      return res;
    },
    dispatchProjectTransaction(tx) {
      const res = api.executeProjectTransaction(project, tx);
      if (res.ok && res.applied && !tx.dryRun) project = res.project;
      return res;
    },
    planAuthoringCommand(_docId, command) {
      if (command.kind === 'place-components') {
        return {
          edits: command.instances.map(item => ({
            kind: 'add_instance',
            instance: {
              id: item.id, symbolId: item.symbolId, reference: item.reference,
              placement: { position: item.placement.position, rotation: item.placement.rotation ?? 0, mirror: item.placement.mirror ?? 'none' },
            },
          })),
        };
      }
      if (command.kind === 'delete-cell') {
        return { structureEdits: [{ kind: 'remove_document', documentId: command.id }] };
      }
      throw new Error(`Unexpected command ${command.kind}`);
    },
    atomically(run, shouldCommit) {
      const snap = structuredClone(project);
      const result = run();
      if (!shouldCommit(result)) project = snap;
      return result;
    },
  };
  const service = api.agentAdapter.createAgentCircuitService({
    agentId: 'split-xdoc-test',
    permissions: { snapshot: true, render: true, sourceSpans: false, semanticControl: false,
      edit: { geometry: true, connectivity: true, presentation: true } },
    host,
  });

  // Two-part split batch: Part 1 places R1 on docA (advancing docA 0 -> 1), Part 2 runs delete-cell(docB)
  const actions = [
    { kind: 'place-component', symbol: 'resistor', id: 'R1', reference: 'R1', position: { x: 200, y: 120 } },
    { kind: 'delete-cell', id: docB },
  ];
  const base = (txId, expectedDocumentRevisions) => ({
    apiVersion: api.agentAdapter.AGENT_API_VERSION,
    requestId: crypto.randomUUID(),
    operation: 'transact',
    documentId: docA,
    transactionId: txId,
    expectedRevision: 0,
    expectedStructureRevision: 0,
    expectedDocumentRevisions,
    actions,
  });

  // Part 2 targets unobserved docB -> rejected with STALE_REVISION and Part 1 is rolled back!
  const refused = service.handle(base('tx-split-unobserved', { [docA]: 0 }));
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'STALE_REVISION');
  assert.equal(project.documents[0].revision, 0);
  assert.equal(project.documents.length, 2);

  // When both docA and docB are observed, Part 1 advances docA (evolved 0 -> 1) and Part 2 succeeds cleanly!
  const accepted = service.handle(base('tx-split-observed', { [docA]: 0, [docB]: 0 }));
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(project.documents.length, 1);
  assert.equal(project.documents[0].instances.length, 1);
});
