#!/usr/bin/env node
/**
 * End-to-end automated verifier for the offline fastHub-integrated dsh-context@0.90.1 package.
 *
 * Runs entirely in an isolated /tmp sandbox (cleaned up in finally):
 *   1. Invokes build-offline-dsh-context.mjs to build the self-contained .tgz.
 *   2. Verifies package.json compliance (no lifecycle scripts, no cordis peerDep,
 *      bundledDependencies: ["zod"], bundled node_modules/zod, engines.dsh compat, zero symlinks,
 *      `node --check`, static zero-external-domain audit).
 *   3. Installs the .tgz offline with an empty HOME and empty pnpm cache using the base
 *      `dsh plugin --profile web add --offline --ignore-scripts <tgz>` and asserts exit code 0.
 *   4. Installs a global `fetch` circuit-breaker blocking any non-127.0.0.1 host, imports the
 *      installed Host bundle, replays realistic session events through contextTimeline &
 *      contextActivity projections, and asserts externalFetchAttempts === 0 + accurate token
 *      & cache-hit stats + preserved raw per-model usage buckets.
 *   5. Starts a local mock fastHub HTTP server on 127.0.0.1 (/api/v1/balances/current), invokes
 *      the fused /api/dsh-context/balance route (unbound, active ¥ 248.60, and 401 unauthorized),
 *      and asserts exact formatting, zero key leakage, and externalFetchAttempts === 0.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILD_SCRIPT = path.join(__dirname, 'build-offline-dsh-context.mjs');
const DEFAULT_BASE_DIR = '/var/tmp/novosense-analog-agent-base';

const LIFECYCLE_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preuninstall',
  'uninstall',
  'postuninstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
  'prepack',
  'postpack',
  'prepublishOnly',
  'publish',
  'postpublish',
  'dependencies',
];

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.LD_LIBRARY_PATH;
  delete env.LD_PRELOAD;
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return env;
}

function checkNoSymlinks(dir) {
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      assert.ok(!entry.isSymbolicLink(), `Archive must not contain symlink: ${full}`);
      if (entry.isDirectory()) stack.push(full);
    }
  }
}

function startMockFastHubServer(expectedKey) {
  let mode = 'active';
  let requestCount = 0;
  let lastAuth = null;

  const server = http.createServer((req, res) => {
    requestCount += 1;
    lastAuth = req.headers.authorization ?? null;

    if (req.method !== 'GET' || req.url !== '/api/v1/balances/current') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    if (mode === 'unauthorized' || req.headers.authorization !== `Bearer ${expectedKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid api key' }));
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      available_credits: 2486000,
      credit_rate: 10000,
      currency: 'CNY',
      symbol: '¥',
      status: 'active',
    }));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object', 'Mock fastHub server failed to bind');
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        setMode(next) { mode = next; },
        stats() { return { requestCount, lastAuth }; },
        close() {
          return new Promise((done, fail) => server.close(error => error ? fail(error) : done()));
        },
      });
    });
  });
}

async function main() {
  const startedAt = Date.now();
  const baseDir = process.env.NOVOSENSE_BASE_DIR || DEFAULT_BASE_DIR;
  const baseDshDir = path.join(baseDir, 'dsh');
  const dshBin = path.join(baseDshDir, 'node_modules', '.bin', 'dsh');
  const baseNodeBinDir = path.join(baseDir, 'runtime', 'node', 'bin');
  const basePnpmBinDir = path.join(baseDir, 'runtime', 'pnpm', 'bin');

  assert.ok(fs.existsSync(dshBin), `Base DSH CLI not found at ${dshBin}`);

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-verify-'));
  const tgzPath = path.join(sandbox, 'dsh-context-0.90.1.tgz');
  const unpackedDir = path.join(sandbox, 'unpacked');

  const originalFetch = globalThis.fetch;
  const originalFastHubUrl = process.env.NOVOSENSE_FASTHUB_URL;
  let mockServer = null;
  const disposers = [];

  try {
    // -------------------------------------------------------------------------
    // Step 1: Build offline .tgz
    // -------------------------------------------------------------------------
    console.log('[1/5] Building offline dsh-context@0.90.1 tarball...');
    const buildStdout = execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--out', tgzPath, '--base-dsh-dir', baseDshDir],
      { env: cleanEnv({ npm_config_offline: 'true' }), encoding: 'utf8', timeout: 120_000 },
    );
    const buildResult = JSON.parse(buildStdout);
    assert.equal(buildResult.ok, true);
    assert.ok(fs.existsSync(tgzPath), 'Built tarball does not exist');
    assert.ok(buildResult.bytes > 100_000, 'Built tarball unexpectedly small');
    assert.match(buildResult.sha256, /^[a-f0-9]{64}$/);
    console.log(`      PASS: ${buildResult.fileCount} files, ${buildResult.sizeKiB} KiB, sha256=${buildResult.sha256.slice(0, 16)}... (${buildResult.elapsedMs}ms)`);

    // -------------------------------------------------------------------------
    // Step 2: Verify .tgz manifest, bundled zod, syntax, and static zero-ext-net
    // -------------------------------------------------------------------------
    console.log('[2/5] Verifying .tgz manifest, bundled zod, syntax, and offline purity...');
    fs.mkdirSync(unpackedDir, { recursive: true });
    execFileSync('tar', ['-xzf', tgzPath, '--no-same-owner', '-C', unpackedDir], {
      env: cleanEnv(),
      stdio: 'inherit',
      timeout: 30_000,
    });
    const pkgDir = path.join(unpackedDir, 'package');
    checkNoSymlinks(pkgDir);

    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'dsh-context');
    assert.equal(pkg.version, '0.90.1');
    assert.equal(pkg.peerDependencies, undefined);
    assert.equal(pkg.peerDependenciesMeta, undefined);
    const zh = JSON.parse(fs.readFileSync(path.join(pkgDir, 'locale/zh.json'), 'utf8'));
    assert.equal(zh.meta.title, '上下文洞察');
    assert.equal(zh.meta.description, pkg.description);
    for (const hook of LIFECYCLE_SCRIPTS) {
      assert.equal(Object.hasOwn(pkg.scripts ?? {}, hook), false, `Lifecycle script must be absent: ${hook}`);
    }
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const dep of Object.keys(pkg[field] ?? {})) {
        assert.ok(dep !== 'cordis' && !dep.endsWith('/cordis'), `cordis must be absent in ${field}: ${dep}`);
      }
    }
    assert.ok(Array.isArray(pkg.bundledDependencies) && pkg.bundledDependencies.includes('zod'), 'bundledDependencies must include zod');
    assert.ok(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.includes('0.2.3-alpha.3'), 'engines.dsh must support 0.2.3-alpha.3');

    const bundledZodPkgPath = path.join(pkgDir, 'node_modules', 'zod', 'package.json');
    assert.ok(fs.existsSync(bundledZodPkgPath), 'package/node_modules/zod/package.json missing');
    const bundledZodPkg = JSON.parse(fs.readFileSync(bundledZodPkgPath, 'utf8'));
    assert.equal(bundledZodPkg.name, 'zod');

    const hostFile = path.join(pkgDir, 'lib', 'index.js');
    const clientFile = path.join(pkgDir, 'lib', 'client.js');
    execFileSync(process.execPath, ['--check', hostFile], { env: cleanEnv() });
    execFileSync(process.execPath, ['--check', clientFile], { env: cleanEnv() });

    const clientSource = fs.readFileSync(clientFile, 'utf8');
    assert.ok(clientSource.includes('novosense:open-rebind'), 'Client must dispatch novosense:open-rebind');
    assert.ok(!clientSource.includes('cdn.simpleicons.org'), 'Client must not reference cdn.simpleicons.org');
    assert.ok(!clientSource.includes('platform.deepseek.com'), 'Client must not reference platform.deepseek.com');
    console.log(`      PASS: manifest clean, bundled zod@${bundledZodPkg.version}, node --check green`);

    // -------------------------------------------------------------------------
    // Step 3: Real offline install with empty HOME and empty pnpm cache
    // -------------------------------------------------------------------------
    console.log('[3/5] Testing offline `dsh plugin --profile web add --offline --ignore-scripts` in empty HOME...');
    const offlineHome = path.join(sandbox, 'empty-home');
    const dshHome = path.join(sandbox, 'dsh-home');
    const pnpmStore = path.join(sandbox, 'pnpm-store');
    const pnpmCache = path.join(sandbox, 'pnpm-cache');
    const xdgCache = path.join(sandbox, 'xdg-cache');
    const xdgConfig = path.join(sandbox, 'xdg-config');
    for (const d of [offlineHome, dshHome, pnpmStore, pnpmCache, xdgCache, xdgConfig]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const offlineEnv = cleanEnv({
      HOME: offlineHome,
      DSH_HOME: dshHome,
      PNPM_CONFIG_STORE_DIR: pnpmStore,
      PNPM_CONFIG_CACHE_DIR: pnpmCache,
      XDG_CACHE_HOME: xdgCache,
      XDG_CONFIG_HOME: xdgConfig,
      PATH: `${baseNodeBinDir}:${basePnpmBinDir}:/usr/bin:/bin`,
      DSH_TELEMETRY_MODE: 'DISABLED',
      DSH_TELEMETRY_DISABLED: '1',
      http_proxy: '',
      https_proxy: '',
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      all_proxy: '',
    });

    execFileSync(
      dshBin,
      ['plugin', '--profile', 'web', 'add', '--offline', '--ignore-scripts', tgzPath],
      { cwd: dshHome, env: offlineEnv, stdio: 'pipe', timeout: 120_000 },
    );

    const installedPluginDir = path.join(dshHome, 'profiles', 'web', 'node_modules', 'dsh-context');
    const installedHostPath = path.join(installedPluginDir, 'lib', 'index.js');
    assert.ok(fs.existsSync(path.join(installedPluginDir, 'package.json')), 'Installed plugin package.json missing');
    assert.ok(fs.existsSync(installedHostPath), 'Installed plugin lib/index.js missing');
    assert.ok(fs.existsSync(path.join(installedPluginDir, 'lib', 'client.js')), 'Installed plugin lib/client.js missing');
    assert.ok(fs.existsSync(path.join(installedPluginDir, 'node_modules', 'zod', 'package.json')), 'Installed plugin bundled zod missing');
    console.log('      PASS: offline install exited 0 with bundled zod intact');

    // -------------------------------------------------------------------------
    // Step 4: Global fetch circuit-breaker + Host load + real session event replay
    // -------------------------------------------------------------------------
    console.log('[4/5] Loading installed Host under external-network circuit-breaker & replaying session events...');
    let externalFetchAttempts = 0;
    const blockedUrls = [];
    globalThis.fetch = async (input, init) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
      const parsed = new URL(String(rawUrl));
      if (parsed.hostname !== '127.0.0.1') {
        externalFetchAttempts += 1;
        blockedUrls.push(parsed.href);
        throw new Error(`BLOCKED EXTERNAL FETCH: ${parsed.href}`);
      }
      return originalFetch(input, init);
    };

    // Resolve @deepseek-ai/* peer dependencies from base DSH runtime; zod resolves naturally from bundled node_modules/zod.
    const baseDshNodeModules = path.join(baseDshDir, 'node_modules');
    const resolvePeerHook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.startsWith('@deepseek-ai/')) {
          const fakeParent = pathToFileURL(path.join(baseDshNodeModules, '__anchor__.mjs')).href;
          return nextResolve(specifier, { ...context, parentURL: fakeParent });
        }
        return nextResolve(specifier, context);
      },
    });
    disposers.push(() => resolvePeerHook.deregister());

    const hostMod = await import(pathToFileURL(installedHostPath).href);
    assert.equal(hostMod.name, 'dsh-context');
    assert.equal(typeof hostMod.apply, 'function');

    const projections = new Map();
    const routes = new Map();
    let currentKey = '';

    const mockServices = {
      connection: {
        fetch: {
          register(entry) {
            routes.set(entry.path, entry.fetch);
            return () => { routes.delete(entry.path); };
          },
        },
      },
      credentials: {
        async resolve(name) {
          assert.equal(name, 'NOVOSENSE_GATEWAY_KEY');
          return currentKey ? { value: currentKey } : null;
        },
      },
      dshHomePath: (...parts) => path.join(dshHome, ...parts),
    };

    const mockCtx = {
      fiber: { name: 'dsh-context' },
      logger: {
        info() {},
        warn() {},
        error() {},
        debug() {},
      },
      sessionProjections: {
        register(def) {
          projections.set(def.key, def);
          return { [Symbol.dispose]() {} };
        },
      },
      effect(fn) {
        const cleanup = fn();
        if (typeof cleanup === 'function') disposers.push(cleanup);
        return () => {};
      },
      get(name) {
        return mockServices[name];
      },
      inject(deps, cb) {
        if (deps.every((d) => mockServices[d] !== undefined)) {
          const cleanup = cb(mockCtx);
          if (typeof cleanup === 'function') disposers.push(cleanup);
        }
      },
      on() {
        return () => {};
      },
    };

    hostMod.apply(mockCtx, {});

    assert.ok(projections.has('contextTimeline'), 'contextTimeline projection not registered');
    assert.ok(projections.has('contextActivity'), 'contextActivity projection not registered');
    assert.ok(routes.has('/api/dsh-context/balance'), '/api/dsh-context/balance route not registered');
    assert.ok(routes.has('/api/dsh-context/version'), '/api/dsh-context/version route not registered');
    assert.ok(routes.has('/api/dsh-context/recom'), '/api/dsh-context/recom route not registered');

    // Invoke offline-disabled routes and verify 0 external calls
    const verResp = await routes.get('/api/dsh-context/version')(new Request('http://127.0.0.1/api/dsh-context/version', { method: 'POST', body: '{}' }));
    const verJson = await verResp.json();
    assert.equal(verJson.ok, true);
    assert.equal(verJson.value.ready, false);

    const recomResp = await routes.get('/api/dsh-context/recom')(new Request('http://127.0.0.1/api/dsh-context/recom', { method: 'POST', body: '{}' }));
    const recomJson = await recomResp.json();
    assert.equal(recomJson.ok, true);
    assert.deepEqual(recomJson.value, []);

    // Replay realistic multi-step session events
    const baseTs = Date.UTC(2026, 11, 7, 2, 0, 0); // 2026-12-07 10:00 Beijing time
    const events = [
      {
        seq: 1,
        time: baseTs,
        type: 'request/header',
        data: {
          header: {
            config: {
              provider: 'novosense-fasthub-chat',
              model: 'deepseek/deepseek-v4-pro',
              contextWindow: 1048576,
            },
          },
        },
      },
      {
        seq: 2,
        time: baseTs + 100,
        type: 'turn/start',
        data: { turn: 1 },
      },
      {
        seq: 3,
        time: baseTs + 150,
        type: 'user/message',
        data: {
          source: { kind: 'user' },
          message: { role: 'user', content: 'Analyze OPA gain margin.' },
        },
      },
      {
        seq: 4,
        time: baseTs + 200,
        type: 'step/start',
        data: {},
      },
      {
        seq: 5,
        time: baseTs + 1200,
        type: 'assistant/message',
        data: {
          turn: 1,
          usage: {
            inputTokens: 1200,
            cacheReadTokens: 4800,
            cacheWriteTokens: 0,
            outputTokens: 600,
          },
          message: { role: 'assistant', content: [{ type: 'text', text: 'Checking netlist...' }] },
        },
      },
      {
        seq: 6,
        time: baseTs + 1300,
        type: 'tool/call',
        data: { callId: 'call_read_1', name: 'read', arguments: { path: 'opa.scs' } },
      },
      {
        seq: 7,
        time: baseTs + 1500,
        type: 'tool/result',
        data: { message: { role: 'tool', toolCallId: 'call_read_1', content: 'R1 a b 1k' } },
      },
      {
        seq: 8,
        time: baseTs + 1600,
        type: 'step/end',
        data: {},
      },
      {
        seq: 9,
        time: baseTs + 1700,
        type: 'step/start',
        data: {},
      },
      {
        seq: 10,
        time: baseTs + 2700,
        type: 'assistant/message',
        data: {
          turn: 1,
          usage: {
            inputTokens: 800,
            cacheReadTokens: 7200,
            cacheWriteTokens: 0,
            outputTokens: 400,
          },
          message: { role: 'assistant', content: [{ type: 'text', text: 'Gain margin is 14 dB.' }] },
        },
      },
      {
        seq: 11,
        time: baseTs + 2800,
        type: 'step/end',
        data: {},
      },
      {
        seq: 12,
        time: baseTs + 2900,
        type: 'turn/end',
        data: { turn: 1 },
      },
    ];

    const timelineProj = projections.get('contextTimeline');
    const activityProj = projections.get('contextActivity');
    let timelineState = timelineProj.init();
    let activityState = activityProj.init();
    for (const ev of events) {
      timelineState = timelineProj.apply(timelineState, ev);
      activityState = activityProj.apply(activityState, ev);
    }

    const timelineView = timelineProj.wire.viewSchema.parse(timelineProj.wire.view(timelineState));
    const activityView = activityProj.wire.viewSchema.parse(activityProj.wire.view(activityState));

    // Verify daily tokens and preserved raw cost token buckets
    const dayKeys = Object.keys(activityView.days);
    assert.equal(dayKeys.length, 1, 'Expected exactly 1 activity day bucket');
    const dayEntry = activityView.days[dayKeys[0]];
    assert.equal(dayEntry.tokens, 15000, 'Expected exact total tokens (1200+4800+600 + 800+7200+400)');
    assert.equal(dayEntry.requests, 2, 'Expected 2 LLM requests');
    assert.equal(dayEntry.toolCalls, 1, 'Expected 1 tool call');
    assert.ok(dayEntry.cost && Object.keys(dayEntry.cost).length === 1, 'Raw per-model usage bucket must be preserved');

    const providerBucket = dayEntry.cost?.['novosense-fasthub-chat'];
    assert.ok(providerBucket, 'Raw provider usage bucket must be preserved');
    const rawBucket = providerBucket['deepseek/deepseek-v4-pro'];
    assert.ok(rawBucket, 'Raw model usage bucket must be preserved');
    const totalUncached = (rawBucket.off?.uncached ?? 0) + (rawBucket.peak?.uncached ?? 0);
    const totalCacheRead = (rawBucket.off?.cacheRead ?? 0) + (rawBucket.peak?.cacheRead ?? 0);
    const totalOutput = (rawBucket.off?.output ?? 0) + (rawBucket.peak?.output ?? 0);
    assert.equal(totalUncached, 2000, 'Expected 2000 uncached input tokens');
    assert.equal(totalCacheRead, 12000, 'Expected 12000 cacheRead tokens');
    assert.equal(totalOutput, 1000, 'Expected 1000 output tokens');

    const cacheHitPct = Math.round((totalCacheRead / (totalCacheRead + totalUncached)) * 100);
    assert.equal(cacheHitPct, 86, 'Expected 86% cache hit rate (12000 / 14000)');
    assert.ok(
      timelineView.cost?.['novosense-fasthub-chat']?.['deepseek/deepseek-v4-pro'],
      'Timeline raw usage bucket must be preserved',
    );
    assert.equal(timelineView.costRead?.usd, null, 'Offline price book must short-circuit USD pricing to null');
    assert.equal(timelineView.costRead?.ready, false, 'Offline price book must report ready=false without network');
    assert.equal(externalFetchAttempts, 0, `Expected 0 external fetches, got: ${blockedUrls.join(', ')}`);
    console.log(`      PASS: externalFetchAttempts=0, tokens=${dayEntry.tokens}, cacheRead=${totalCacheRead}, cacheHit=${cacheHitPct}%, modelBucket=novosense-fasthub-chat/deepseek/deepseek-v4-pro`);

    // -------------------------------------------------------------------------
    // Step 5: Mock local fastHub server + balance route + zero key leakage
    // -------------------------------------------------------------------------
    console.log('[5/5] Testing fused /api/dsh-context/balance against local 127.0.0.1 mock fastHub...');
    const SECRET_TEST_KEY = 'sk-novosense-secret-verify-9f8e7d6c5b4a';
    mockServer = await startMockFastHubServer(SECRET_TEST_KEY);
    process.env.NOVOSENSE_FASTHUB_URL = mockServer.url;

    const balanceHandler = routes.get('/api/dsh-context/balance');

    // 5a: Unbound key
    currentKey = '';
    const unboundResp = await balanceHandler(new Request('http://127.0.0.1/api/dsh-context/balance', { method: 'POST', body: '{}' }));
    const unboundText = await unboundResp.text();
    const unboundJson = JSON.parse(unboundText);
    assert.equal(unboundJson.ok, true);
    assert.equal(unboundJson.value.bound, false);
    assert.equal(unboundJson.value.status, 'unbound');
    assert.equal(unboundJson.value.balanceUrl, `${mockServer.url}/balance`);
    assert.equal(mockServer.stats().requestCount, 0, 'Unbound key must not call fastHub');

    // 5b: Active bound key -> ¥ 248.60
    currentKey = SECRET_TEST_KEY;
    const activeResp = await balanceHandler(new Request('http://127.0.0.1/api/dsh-context/balance', { method: 'POST', body: '{}' }));
    const activeText = await activeResp.text();
    assert.equal(activeText.includes(SECRET_TEST_KEY), false, 'Response MUST NOT leak API key!');
    const activeJson = JSON.parse(activeText);
    assert.equal(activeJson.ok, true);
    assert.equal(activeJson.value.bound, true);
    assert.equal(activeJson.value.formatted, '¥ 248.60');
    assert.equal(activeJson.value.amount, 248.6);
    assert.equal(activeJson.value.availableCredits, 2486000);
    assert.equal(activeJson.value.creditRate, 10000);
    assert.equal(activeJson.value.currency, 'CNY');
    assert.equal(activeJson.value.symbol, '¥');
    assert.equal(activeJson.value.status, 'active');
    assert.equal(activeJson.value.balanceUrl, `${mockServer.url}/balance`);
    assert.equal(mockServer.stats().requestCount, 1);
    assert.equal(mockServer.stats().lastAuth, `Bearer ${SECRET_TEST_KEY}`);

    // 5c: Unauthorized 401 -> clean unauthorized status & zero key leakage
    mockServer.setMode('unauthorized');
    const unauthResp = await balanceHandler(new Request('http://127.0.0.1/api/dsh-context/balance', { method: 'POST', body: '{}' }));
    const unauthText = await unauthResp.text();
    assert.equal(unauthText.includes(SECRET_TEST_KEY), false, '401 error response MUST NOT leak API key!');
    const unauthJson = JSON.parse(unauthText);
    assert.equal(unauthJson.ok, true);
    assert.equal(unauthJson.value.bound, true);
    assert.equal(unauthJson.value.status, 'unauthorized');

    assert.equal(externalFetchAttempts, 0, `Expected 0 external fetches overall, got: ${blockedUrls.join(', ')}`);
    console.log(`      PASS: unbound clean, active=${activeJson.value.formatted} (${activeJson.value.status}), 401 clean, keyLeak=false, externalFetches=0`);

  } finally {
    globalThis.fetch = originalFetch;
    if (originalFastHubUrl === undefined) delete process.env.NOVOSENSE_FASTHUB_URL;
    else process.env.NOVOSENSE_FASTHUB_URL = originalFastHubUrl;

    const cleanup = disposers.reverse();
    if (mockServer) cleanup.push(() => mockServer.close());
    cleanup.push(() => fs.rmSync(sandbox, { recursive: true, force: true }));
    for (const dispose of cleanup) {
      try {
        await dispose();
      } catch (error) {
        console.error('[verify] Cleanup failed:', error);
        process.exitCode = 1;
      }
    }
  }
  if (!process.exitCode) console.log(`\nALL 5/5 VERIFICATION CHECKS PASSED in ${Date.now() - startedAt}ms.`);
}

main().catch((err) => {
  console.error('[verify] FAILED:', err);
  process.exit(1);
});
