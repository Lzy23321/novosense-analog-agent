import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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
