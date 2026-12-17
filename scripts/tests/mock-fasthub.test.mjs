import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { baseDir, hasFixtures } from './test-environment.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '..', 'novosense-mock-fasthub');
const CSRF_HEADER = { 'X-Requested-With': 'novosense-mock-fasthub' };

function startMockFastHub(stateDir, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      SCRIPT_PATH,
      ['--host', '127.0.0.1', '--port', '0', '--state-dir', stateDir, ...extraArgs],
      {
        env: { ...process.env, NOVOSENSE_MOCK_FASTHUB_READY_JSON: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`Timeout waiting for mock fastHub. stdout=${stdout} stderr=${stderr}`));
      }
    }, 10000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const m = /READY_JSON:(\{.*\})/.exec(stdout);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        const info = JSON.parse(m[1]);
        resolve({
          ...info,
          adminToken: fs.readFileSync(path.join(stateDir, 'admin.token'), 'utf8').trim(),
          child,
          getOutput: () => ({ stdout, stderr }),
          stop: () =>
            new Promise((done) => {
              if (child.exitCode !== null) {
                done();
                return;
              }
              child.once('exit', () => done());
              child.kill('SIGTERM');
              setTimeout(() => {
                if (child.exitCode === null) child.kill('SIGKILL');
              }, 3000).unref();
            }),
        });
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`mock fastHub exited early (${code}). stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
}

function startFakeUpstream(expectedSecret) {
  const recorded = [];
  let forceErrorWithSecret = false;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : {};
    const auth = req.headers.authorization || '';

    recorded.push({
      method: req.method,
      url: req.url,
      auth,
      body,
    });

    if (auth !== `Bearer ${expectedSecret}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Bad upstream key' } }));
      return;
    }

    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'real-deepseek-chat' }, { id: 'real-gpt-4o' }] }));
      return;
    }

    if (forceErrorWithSecret) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Upstream exploded for key ${expectedSecret}` } }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'up-stream-1',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta: { role: 'assistant', content: '真实上游' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'up-stream-1',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta: { content: '流式回复OK' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'up-stream-1',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'up-stream-1',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [],
            usage: {
              prompt_tokens: 10000,
              completion_tokens: 5000,
              total_tokens: 15000,
              prompt_tokens_details: { cached_tokens: 4000 },
            },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'up-json-1',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: `来自真实上游(${body.model})` }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 20000,
            completion_tokens: 10000,
            total_tokens: 30000,
            prompt_tokens_details: { cached_tokens: 10000 },
          },
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not found' } }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        recorded,
        setForceErrorWithSecret: (v) => { forceErrorWithSecret = v; },
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function adminApi({ origin, adminToken }, p, method = 'GET', body) {
  const headers = { ...CSRF_HEADER, 'X-Admin-Token': adminToken };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${origin}${p}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('1. 预置账号、模型清单、余额契约、鉴权拒绝与安全文件权限', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-fh-t1-'));
  const stateDir = path.join(tmpDir, 'state');
  const gw = await startMockFastHub(stateDir);
  t.after(async () => {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Verify 0700 state dir and 0600 state.json
  const dirMode = fs.statSync(stateDir).mode & 0o777;
  const fileMode = fs.statSync(path.join(stateDir, 'state.json')).mode & 0o777;
  assert.equal(dirMode, 0o700);
  assert.equal(fileMode, 0o600);
  assert.equal(fs.statSync(path.join(stateDir, 'admin.token')).mode & 0o777, 0o600);
  const anonymous = await fetch(gw.origin + '/admin/api/state');
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).accounts, undefined);
  const denied = await adminApi({ ...gw, adminToken: 'incorrect' }, '/admin/api/logs/clear', 'POST', {});
  assert.equal(denied.status, 401);
  const page = await fetch(gw.origin + '/admin');
  assert.equal(page.status, 401);
  assert.match(page.headers.get('www-authenticate'), /^Basic /);
  assert.ok(!(await page.text()).includes(gw.adminToken));
  assert.ok(!gw.getOutput().stdout.includes(gw.adminToken));

  const { status: stStatus, json: state } = await adminApi(gw, '/admin/api/state');
  assert.equal(stStatus, 200);
  assert.deepEqual(
    state.accounts.map((a) => a.username),
    ['mortal', 'colleague1', 'colleague2', 'ns503'],
  );
  for (const acc of state.accounts) {
    assert.match(acc.apiKey, /^sk-fh-oat-/);
    assert.equal(acc.credits, 2486000);
    assert.equal(acc.enabled, true);
  }

  const mortalKey = state.accounts[0].apiKey;

  const pricing = await fetch(`${gw.origin}/api/v1/public/pricing`);
  assert.equal(pricing.status, 200);
  assert.deepEqual(await pricing.json(), {
    analytics_max_query_days: 90, credit_rate: 10000, currency: 'CNY', deploy_mode: 'self_hosted',
    display_mode: 'currency', edition: 'enterprise', payment_enabled: false, referral_enabled: false,
    symbol: '¥', videos_enabled: false,
  });

  // Public models without auth
  const pubRes = await fetch(`${gw.origin}/api/v1/public/models`);
  assert.equal(pubRes.status, 200);
  assert.ok(pubRes.headers.get('fh-ray'));
  assert.ok(pubRes.headers.get('x-request-id'));
  assert.equal(pubRes.headers.get('x-ratelimit-limit-requests'), '1860');
  const pubJson = await pubRes.json();
  assert.ok(pubJson.some((m) => m.canonical_id === 'deepseek/deepseek-v4-pro'));
  assert.ok(pubJson.some((m) => m.canonical_id === 'anthropic/claude-opus-5'));
  assert.ok(pubJson.some((m) => m.canonical_id === 'openai/gpt-6-sol'));
  assert.ok(pubJson.some((m) => m.canonical_id === 'google/gemini-4-neon'));
  assert.ok(Array.isArray(pubJson));
  assert.deepEqual(pubJson.map(m => m.canonical_id), state.models.map(m => m.id));
  const tiered = pubJson.find(m => m.canonical_id === 'openai/gpt-6-sol');
  assert.equal(tiered.org, 'openai');
  assert.deepEqual(tiered.aliases, [tiered.display_name]);
  assert.equal(tiered.status, 'active');
  assert.deepEqual([tiered.pricing_input_per_1m, tiered.pricing_output_per_1m, tiered.pricing_cache_read_per_1m,
    tiered.pricing_cache_write_per_1m, tiered.pricing_cache_write_1h_per_1m, tiered.pricing_cache_write_12h_per_1m],
    [20, 80, 2, 25, null, 50]);
  assert.deepEqual(tiered.request_pricing_tiers, [{ above_input_tokens: 272000, input_per_1m: 40,
    output_per_1m: 120, cache_read_per_1m: 4, cache_write_per_1m: 50, cache_write_12h_per_1m: 100 }]);
  assert.ok(pubJson[0].contracts.includes('openai_chat_completions'));

  // /v1/models requires auth, accepts both Authorization Bearer and X-Api-Key
  const noAuthRes = await fetch(`${gw.origin}/v1/models`);
  assert.equal(noAuthRes.status, 401);
  assert.equal((await noAuthRes.json()).error.type, 'authentication');

  const bearerModels = await fetch(`${gw.origin}/v1/models`, {
    headers: { Authorization: `Bearer ${mortalKey}` },
  });
  assert.equal(bearerModels.status, 200);
  assert.ok(Array.isArray((await bearerModels.json()).data));

  const xKeyModels = await fetch(`${gw.origin}/v1/models`, {
    headers: { 'X-Api-Key': mortalKey },
  });
  assert.equal(xKeyModels.status, 200);

  // /api/v1/balances/current exact production contract
  const balRes = await fetch(`${gw.origin}/api/v1/balances/current`, {
    headers: { Authorization: `Bearer ${mortalKey}` },
  });
  assert.equal(balRes.status, 200);
  const bal = await balRes.json();
  assert.equal(bal.balance, 2486000);
  assert.equal(bal.available_credits, 2486000);
  assert.equal(bal.credit_rate, 10000);
  assert.equal(bal.currency, 'CNY');
  assert.equal(bal.symbol, '¥');
  assert.equal(bal.display_mode, 'currency');
  assert.equal(bal.held, 0);
  assert.equal(bal.credit_limit, 0);
  assert.equal(bal.credit_cap, -1);
  assert.equal(bal.subscription_type, 'on_demand');
  assert.equal(bal.status, 'active');
  assert.equal(bal.tenant_id, 'novosense-local');
  assert.equal(bal.billing_account_id, 'ba-novosense-mortal');

  // Invalid key -> 401
  const badRes = await fetch(`${gw.origin}/api/v1/balances/current`, {
    headers: { Authorization: 'Bearer sk-fh-oat-nonexistent' },
  });
  assert.equal(badRes.status, 401);
  assert.equal((await badRes.json()).error.type, 'authentication');

  // Disabled key -> 401, re-enable -> 200
  const tog1 = await adminApi(gw, '/admin/api/accounts/mortal/toggle', 'POST', {});
  assert.equal(tog1.status, 200);
  assert.equal(tog1.json.account.enabled, false);
  const disabledRes = await fetch(`${gw.origin}/api/v1/balances/current`, {
    headers: { Authorization: `Bearer ${mortalKey}` },
  });
  assert.equal(disabledRes.status, 401);

  await adminApi(gw, '/admin/api/accounts/mortal/toggle', 'POST', {});
  const reenabledRes = await fetch(`${gw.origin}/api/v1/balances/current`, {
    headers: { Authorization: `Bearer ${mortalKey}` },
  });
  assert.equal(reenabledRes.status, 200);
});

test('2. 本地模拟模式：三协议流式与非流式回复、标准缓存 usage 与实时扣费', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-fh-t2-'));
  const gw = await startMockFastHub(path.join(tmpDir, 'state'));
  t.after(async () => {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const state0 = (await adminApi(gw, '/admin/api/state')).json;
  const key = state0.accounts[0].apiKey;

  const getCredits = async () => {
    const res = await fetch(`${gw.origin}/api/v1/balances/current`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    return (await res.json()).available_credits;
  };

  let prevCredits = await getCredits();

  // 2.1 OpenAI Chat Completions (non-stream)
  const chatRes = await fetch(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek/deepseek-v4-pro',
      messages: [{ role: 'user', content: '分析一下两级运放的密勒补偿零点' }],
    }),
  });
  assert.equal(chatRes.status, 200);
  const chatJson = await chatRes.json();
  assert.equal(chatJson.object, 'chat.completion');
  assert.ok(chatJson.choices[0].message.content.includes('deepseek/deepseek-v4-pro'));
  assert.ok(chatJson.usage.prompt_tokens > 0);
  assert.ok(chatJson.usage.completion_tokens > 0);
  assert.ok(chatJson.usage.prompt_tokens_details.cached_tokens > 0);
  assert.ok(chatJson.usage.completion_tokens_details.reasoning_tokens > 0);
  const creditsAfterChat = await getCredits();
  assert.ok(creditsAfterChat < prevCredits);
  prevCredits = creditsAfterChat;

  // 2.2 OpenAI Chat Completions (stream SSE)
  const chatStreamRes = await fetch(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash', // unprefixed alias test
      stream: true,
      messages: [{ role: 'user', content: '测试流式输出' }],
    }),
  });
  assert.equal(chatStreamRes.status, 200);
  assert.match(chatStreamRes.headers.get('content-type') || '', /text\/event-stream/);
  const chatSse = await chatStreamRes.text();
  assert.ok(chatSse.includes('data: [DONE]'));
  assert.ok(chatSse.includes('"cached_tokens"'));
  const creditsAfterChatStream = await getCredits();
  assert.ok(creditsAfterChatStream < prevCredits);
  prevCredits = creditsAfterChatStream;

  // 2.3 OpenAI Responses (non-stream + stream SSE)
  const respRes = await fetch(`${gw.origin}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'openai/gpt-6-sol',
      input: '检查带隙基准温漂公式',
    }),
  });
  assert.equal(respRes.status, 200);
  const respJson = await respRes.json();
  assert.equal(respJson.object, 'response');
  assert.equal(respJson.status, 'completed');
  assert.ok(respJson.output_text.length > 0);
  assert.ok(respJson.usage.input_tokens_details.cached_tokens > 0);
  const creditsAfterResp = await getCredits();
  assert.ok(creditsAfterResp < prevCredits);
  prevCredits = creditsAfterResp;

  const respStreamRes = await fetch(`${gw.origin}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'openai/gpt-6-sol',
      stream: true,
      input: '流式 Responses 测试',
    }),
  });
  assert.equal(respStreamRes.status, 200);
  const respSse = await respStreamRes.text();
  assert.ok(respSse.includes('event: response.output_text.delta'));
  assert.ok(respSse.includes('event: response.completed'));
  const creditsAfterRespStream = await getCredits();
  assert.ok(creditsAfterRespStream < prevCredits);
  prevCredits = creditsAfterRespStream;

  // 2.4 Anthropic Messages (non-stream + stream SSE via X-Api-Key)
  const anthRes = await fetch(`${gw.origin}/v1/messages`, {
    method: 'POST',
    headers: { 'X-Api-Key': key, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'anthropic/claude-opus-5',
      max_tokens: 512,
      messages: [{ role: 'user', content: '解释共源共栅电流镜的输出阻抗' }],
    }),
  });
  assert.equal(anthRes.status, 200);
  const anthJson = await anthRes.json();
  assert.equal(anthJson.type, 'message');
  assert.ok(anthJson.content[0].text.includes('anthropic/claude-opus-5'));
  assert.ok(anthJson.usage.cache_read_input_tokens > 0);
  assert.ok(anthJson.usage.output_tokens > 0);
  const creditsAfterAnth = await getCredits();
  assert.ok(creditsAfterAnth < prevCredits);
  prevCredits = creditsAfterAnth;

  const anthStreamRes = await fetch(`${gw.origin}/v1/messages`, {
    method: 'POST',
    headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'anthropic/claude-opus-5',
      max_tokens: 512,
      stream: true,
      messages: [{ role: 'user', content: '流式 Anthropic 测试' }],
    }),
  });
  assert.equal(anthStreamRes.status, 200);
  const anthSse = await anthStreamRes.text();
  assert.ok(anthSse.includes('event: message_start'));
  assert.ok(anthSse.includes('event: content_block_delta'));
  assert.ok(anthSse.includes('event: message_stop'));
  const creditsAfterAnthStream = await getCredits();
  assert.ok(creditsAfterAnthStream < prevCredits);

  // Unknown model -> 404
  const notFoundRes = await fetch(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'unknown/model-999', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(notFoundRes.status, 404);
  assert.equal((await notFoundRes.json()).error.type, 'not_found_error');
});

test('3. 余额清零返 429、充值立即恢复 200、新增员工与自定义模型', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-fh-t3-'));
  const gw = await startMockFastHub(path.join(tmpDir, 'state'));
  t.after(async () => {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const state0 = (await adminApi(gw, '/admin/api/state')).json;
  const col1Key = state0.accounts.find((a) => a.username === 'colleague1').apiKey;

  // Zero credits
  const zRes = await adminApi(gw, '/admin/api/accounts/colleague1/zero', 'POST', {});
  assert.equal(zRes.status, 200);
  assert.equal(zRes.json.account.credits, 0);

  const balZero = await (await fetch(`${gw.origin}/api/v1/balances/current`, {
    headers: { Authorization: `Bearer ${col1Key}` },
  })).json();
  assert.equal(balZero.available_credits, 0);
  assert.equal(balZero.status, 'exhausted');

  // Inference must fail with 429
  const res429 = await fetch(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${col1Key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', messages: [{ role: 'user', content: 'test' }] }),
  });
  assert.equal(res429.status, 429);
  const err429 = await res429.json();
  assert.equal(err429.error.type, 'rate_limit_error');
  assert.equal(err429.error.message, 'insufficient credits');

  // Recharge +100 CNY -> immediately returns 200
  const rRes = await adminApi(gw, '/admin/api/accounts/colleague1/recharge', 'POST', { amountCny: 100 });
  assert.equal(rRes.status, 200);
  assert.equal(rRes.json.account.credits, 1000000);

  const res200 = await fetch(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${col1Key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', messages: [{ role: 'user', content: '恢复测试' }] }),
  });
  assert.equal(res200.status, 200);

  // Add new employee and custom model
  const addAcc = await adminApi(gw, '/admin/api/accounts', 'POST', { username: 'ns888', balanceCny: 50 });
  assert.equal(addAcc.status, 201);
  assert.match(addAcc.json.account.apiKey, /^sk-fh-oat-ns888-/);
  assert.equal(addAcc.json.account.credits, 500000);

  const addModel = await adminApi(gw, '/admin/api/models', 'POST', { id: 'novosense/analog-expert-1' });
  assert.equal(addModel.status, 201);
  const modelsRes = await (await fetch(`${gw.origin}/v1/models`, {
    headers: { Authorization: `Bearer ${addAcc.json.account.apiKey}` },
  })).json();
  assert.ok(modelsRes.data.some((m) => m.id === 'novosense/analog-expert-1'));
});

test('4. 真实上游代理模式（非流式/流式 SSE/跨协议/真实 usage 扣费）与密钥防泄露审计', async (t) => {
  const REAL_UPSTREAM_SECRET = 'sk-real-upstream-topsecret-998877665544';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-fh-t4-'));
  const upstream = await startFakeUpstream(REAL_UPSTREAM_SECRET);
  const gw = await startMockFastHub(path.join(tmpDir, 'state'));
  t.after(async () => {
    await gw.stop();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // CSRF check: missing X-Requested-With or cross-site origin must be rejected (403)
  const noCsrf = await fetch(`${gw.origin}/admin/api/upstream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Token': gw.adminToken },
    body: JSON.stringify({ mode: 'proxy' }),
  });
  assert.equal(noCsrf.status, 403);

  const evilOrigin = await fetch(`${gw.origin}/admin/api/upstream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', ...CSRF_HEADER, 'X-Admin-Token': gw.adminToken },
    body: JSON.stringify({ mode: 'proxy' }),
  });
  assert.equal(evilOrigin.status, 403);

  // Configure real upstream proxy
  const saveRes = await adminApi(gw, '/admin/api/upstream', 'POST', {
    mode: 'proxy',
    protocol: 'openai-completions',
    baseUrl: `${upstream.origin}/v1`,
    apiKey: REAL_UPSTREAM_SECRET,
    defaultModel: 'real-deepseek-chat',
    priceMultiplier: 1.0,
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.json.upstream.apiKeyConfigured, true);
  assert.equal(saveRes.json.upstream.apiKeyTail, '5544');
  assert.equal('apiKey' in saveRes.json.upstream, false);
  assert.equal(JSON.stringify(saveRes.json).includes(REAL_UPSTREAM_SECRET), false);

  // A saved key is bound to its exact upstream URL, including its path.
  const previousCalls = upstream.recorded.length;
  for (const route of ['/admin/api/upstream/test', '/admin/api/upstream']) {
    const changed = await adminApi(gw, route, 'POST', { baseUrl: upstream.origin + '/different', apiKey: ' ' });
    assert.equal(changed.status, 400);
    assert.match(changed.json.error.message, /重新填写 API Key/);
  }
  assert.equal(upstream.recorded.length, previousCalls);
  const explicitKey = await adminApi(gw, '/admin/api/upstream/test', 'POST', {
    baseUrl: upstream.origin + '/v1/models', apiKey: REAL_UPSTREAM_SECRET,
  });
  assert.equal(explicitKey.json.ok, true);

  // Test connectivity endpoint
  const testConn = await adminApi(gw, '/admin/api/upstream/test', 'POST', {});
  assert.equal(testConn.status, 200);
  assert.equal(testConn.json.ok, true);
  assert.equal(testConn.json.modelsCount, 2);
  assert.equal(JSON.stringify(testConn.json).includes(REAL_UPSTREAM_SECRET), false);

  const stateBefore = (await adminApi(gw, '/admin/api/state')).json;
  assert.equal(JSON.stringify(stateBefore).includes(REAL_UPSTREAM_SECRET), false);
  const empKey = stateBefore.accounts[0].apiKey;
  const credits0 = stateBefore.accounts[0].credits;

  // 4.1 Non-stream proxy call
  const p1 = await fetch(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${empKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek/deepseek-v4-pro',
      messages: [{ role: 'user', content: '代理非流式测试' }],
    }),
  });
  assert.equal(p1.status, 200);
  const p1Json = await p1.json();
  assert.equal(p1Json.choices[0].message.content, '来自真实上游(real-deepseek-chat)');
  const lastUpstreamCall1 = upstream.recorded.at(-1);
  assert.equal(lastUpstreamCall1.auth, `Bearer ${REAL_UPSTREAM_SECRET}`);
  assert.equal(lastUpstreamCall1.body.model, 'real-deepseek-chat');

  // Verify billing from real usage:
  // deepseek-v4-pro: uncached 10k @ ¥4/M (0.04) + cached 10k @ ¥0.4/M (0.004) + output 10k @ ¥16/M (0.16) = ¥0.204 -> 2040 credits
  const bal1 = await (await fetch(`${gw.origin}/api/v1/balances/current`, {
    headers: { Authorization: `Bearer ${empKey}` },
  })).json();
  assert.equal(credits0 - bal1.available_credits, 2040);

  // 4.2 Stream SSE proxy call
  const p2 = await fetch(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${empKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek/deepseek-v4-pro',
      stream: true,
      messages: [{ role: 'user', content: '代理流式测试' }],
    }),
  });
  assert.equal(p2.status, 200);
  const p2Text = await p2.text();
  assert.ok(p2Text.includes('真实上游'));
  assert.ok(p2Text.includes('流式回复OK'));
  assert.ok(p2Text.includes('data: [DONE]'));
  const lastUpstreamCall2 = upstream.recorded.at(-1);
  assert.equal(lastUpstreamCall2.body.stream_options?.include_usage, true);

  // Verify billing from real SSE usage:
  // uncached 6k @ ¥4/M (0.024) + cached 4k @ ¥0.4/M (0.0016) + output 5k @ ¥16/M (0.08) = ¥0.1056 -> 1056 credits
  const bal2 = await (await fetch(`${gw.origin}/api/v1/balances/current`, {
    headers: { Authorization: `Bearer ${empKey}` },
  })).json();
  assert.equal(bal1.available_credits - bal2.available_credits, 1056);

  // 4.3 Cross-protocol proxy: Anthropic Messages -> OpenAI Chat upstream (stream SSE)
  const p3 = await fetch(`${gw.origin}/v1/messages`, {
    method: 'POST',
    headers: { 'X-Api-Key': empKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'anthropic/claude-opus-5',
      max_tokens: 256,
      stream: true,
      messages: [{ role: 'user', content: '跨协议流式测试' }],
    }),
  });
  assert.equal(p3.status, 200);
  const p3Text = await p3.text();
  assert.ok(p3Text.includes('event: content_block_delta'));
  assert.ok(p3Text.includes('真实上游'));
  assert.ok(p3Text.includes('event: message_stop'));

  // 4.4 Upstream error containing secret must be redacted before returning to caller
  upstream.setForceErrorWithSecret(true);
  const errRes = await fetch(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${empKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', messages: [{ role: 'user', content: 'error test' }] }),
  });
  assert.equal(errRes.status, 500);
  const errBody = await errRes.text();
  assert.equal(errBody.includes(REAL_UPSTREAM_SECRET), false);
  assert.ok(errBody.includes('[REDACTED]'));

  // 4.5 Final leak audit across state API, portal HTML, and process stdout/stderr
  const stateAfter = (await adminApi(gw, '/admin/api/state')).json;
  assert.equal(JSON.stringify(stateAfter).includes(REAL_UPSTREAM_SECRET), false);
  assert.equal(stateAfter.logs.some((l) => l.mode === 'proxy' && l.upstreamModel === 'real-deepseek-chat'), true);
  const htmlBalance = await (await fetch(`${gw.origin}/balance`)).text();
  assert.equal(htmlBalance.includes(REAL_UPSTREAM_SECRET), false);
  const htmlAdmin = await (await fetch(`${gw.origin}/admin`, { headers: { Authorization: 'Basic ' + Buffer.from('admin:' + gw.adminToken).toString('base64') } })).text();
  assert.equal(htmlAdmin.includes(REAL_UPSTREAM_SECRET), false);
  const { stdout, stderr } = gw.getOutput();
  assert.equal(stdout.includes(REAL_UPSTREAM_SECRET), false);
  assert.equal(stderr.includes(REAL_UPSTREAM_SECRET), false);
});

function assertInlineScriptSyntax(html, label) {
  const match = /<script>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(match, `${label} 应包含内联 script`);
  assert.doesNotThrow(() => new Function(match[1]), `${label} 内联脚本语法必须合法`);
}

test('5. 页面角色彻底拆分：GET / 重定向 /balance，/balance 纯员工零管理泄漏，/admin 完整可用', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-fh-t5-'));
  const stateDir = path.join(tmpDir, 'state');
  const sharedDir = path.join(tmpDir, 'shared');
  const gw = await startMockFastHub(stateDir, ['--shared-dir', sharedDir]);
  t.after(async () => {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 5.1 GET / and /en 302 redirect to /balance
  for (const route of ['/', '/en', '/en/']) {
    const res = await fetch(`${gw.origin}${route}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/balance');
  }

  // 5.2 GET /balance is pure employee self-service page with zero admin leakage
  const balRes = await fetch(`${gw.origin}/balance`);
  assert.equal(balRes.status, 200);
  assert.match(balRes.headers.get('content-type') || '', /text\/html/);
  const balHtml = await balRes.text();
  assertInlineScriptSyntax(balHtml, '/balance');
  assert.ok(balHtml.includes('速石 fastHub · 个人余额'));
  assert.ok(balHtml.includes('登录查看'));
  assert.ok(balHtml.includes('退出 / 切换账号'));
  assert.ok(balHtml.includes('/api/v1/balances/current'));
  assert.ok(balHtml.includes('/api/v1/self/usage'));
  assert.ok(balHtml.includes('sessionStorage'));
  assert.ok(balHtml.includes('M0 307 175 15 348 307'));
  // Zero external CDN
  assert.doesNotMatch(balHtml, /<(script|link|img)[^>]*(src|href)=["']https?:\/\//i);
  assert.doesNotMatch(balHtml, /cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|fonts\.googleapis/i);
  // Zero admin leakage on /balance
  for (const forbidden of [
    '/admin',
    '员工 API Key 与余额',
    '真实上游大模型通道',
    '真实上游',
    '新增员工 Key',
    '+¥100',
    '清零',
    '禁用',
    'novosense-mock-fasthub',
    'colleague1',
    'colleague2',
    'ns503',
  ]) {
    assert.equal(balHtml.includes(forbidden), false, `/balance 不得泄露管理内容：${forbidden}`);
  }

  // 5.3 GET /admin has full admin controls and quick copy buttons
  const adminRes = await fetch(`${gw.origin}/admin`, { headers: { Authorization: 'Basic ' + Buffer.from('admin:' + gw.adminToken).toString('base64') } });
  assert.equal(adminRes.status, 200);
  assert.match(adminRes.headers.get('content-type') || '', /text\/html/);
  const adminHtml = await adminRes.text();
  assertInlineScriptSyntax(adminHtml, '/admin');
  assert.ok(adminHtml.includes('模拟速石 fastHub · 管理员控制台'));
  assert.ok(adminHtml.includes('员工 API Key 与余额'));
  assert.ok(adminHtml.includes('真实上游大模型通道'));
  assert.ok(adminHtml.includes('模型映射'));
  assert.ok(adminHtml.includes('实时调用流水与全员扣费账单'));
  assert.ok(adminHtml.includes('复制管理员启动命令'));
  assert.ok(adminHtml.includes('复制员工启动命令'));
  assert.ok(adminHtml.includes('/balance'));
  assert.ok(adminHtml.includes('/admin'));
  assert.ok(adminHtml.includes('M0 307 175 15 348 307'));
  assert.doesNotMatch(adminHtml, /<(script|link|img)[^>]*(src|href)=["']https?:\/\//i);
  assert.doesNotMatch(adminHtml, /cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|fonts\.googleapis/i);

  const favRes = await fetch(`${gw.origin}/favicon.svg`);
  assert.equal(favRes.status, 200);
  assert.match(favRes.headers.get('content-type') || '', /image\/svg\+xml/);
});

test('6. /api/v1/self/usage 严格按个人 API Key 隔离，仅返回本人流水，无效或禁用 Key 返 401', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-fh-t6-'));
  const stateDir = path.join(tmpDir, 'state');
  const sharedDir = path.join(tmpDir, 'shared');
  const gw = await startMockFastHub(stateDir, ['--shared-dir', sharedDir]);
  t.after(async () => {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const state0 = (await adminApi(gw, '/admin/api/state')).json;
  const mortalKey = state0.accounts.find((a) => a.username === 'mortal').apiKey;
  const col1Key = state0.accounts.find((a) => a.username === 'colleague1').apiKey;
  const col2Key = state0.accounts.find((a) => a.username === 'colleague2').apiKey;

  // Missing or invalid key -> 401
  assert.equal((await fetch(`${gw.origin}/api/v1/self/usage`)).status, 401);
  assert.equal(
    (await fetch(`${gw.origin}/api/v1/self/usage`, { headers: { Authorization: 'Bearer sk-fh-oat-invalid' } })).status,
    401,
  );

  // mortal calls deepseek/deepseek-v4-pro; colleague1 calls anthropic/claude-opus-5
  const r1 = await fetch(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${mortalKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', messages: [{ role: 'user', content: 'mortal call' }] }),
  });
  assert.equal(r1.status, 200);

  const r2 = await fetch(`${gw.origin}/v1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${col1Key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'anthropic/claude-opus-5',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'colleague1 call' }],
    }),
  });
  assert.equal(r2.status, 200);

  // mortal sees ONLY mortal's call
  const mRes = await fetch(`${gw.origin}/api/v1/self/usage`, {
    headers: { Authorization: `Bearer ${mortalKey}` },
  });
  assert.equal(mRes.status, 200);
  const mJson = await mRes.json();
  assert.equal(mJson.account.username, 'mortal');
  assert.equal(mJson.summary.totalCalls, 1);
  assert.equal(mJson.logs.length, 1);
  assert.equal(mJson.logs[0].model, 'deepseek/deepseek-v4-pro');
  assert.equal('upstreamModel' in mJson.logs[0], false);
  assert.equal('mode' in mJson.logs[0], false);
  const mRaw = JSON.stringify(mJson);
  assert.equal(mRaw.includes('colleague1'), false);
  assert.equal(mRaw.includes('anthropic/claude-opus-5'), false);
  assert.equal(mRaw.includes(col1Key), false);
  assert.equal(mRaw.includes(mortalKey), false);

  // colleague1 sees ONLY colleague1's call
  const c1Res = await fetch(`${gw.origin}/api/v1/self/usage`, {
    headers: { Authorization: `Bearer ${col1Key}` },
  });
  assert.equal(c1Res.status, 200);
  const c1Json = await c1Res.json();
  assert.equal(c1Json.account.username, 'colleague1');
  assert.equal(c1Json.summary.totalCalls, 1);
  assert.equal(c1Json.logs.length, 1);
  assert.equal(c1Json.logs[0].model, 'anthropic/claude-opus-5');
  const c1Raw = JSON.stringify(c1Json);
  assert.equal(c1Raw.includes('mortal'), false);
  assert.equal(c1Raw.includes('deepseek/deepseek-v4-pro'), false);
  assert.equal(c1Raw.includes(mortalKey), false);

  // colleague2 with no calls sees empty logs
  const c2Res = await fetch(`${gw.origin}/api/v1/self/usage`, {
    headers: { Authorization: `Bearer ${col2Key}` },
  });
  assert.equal(c2Res.status, 200);
  const c2Json = await c2Res.json();
  assert.equal(c2Json.account.username, 'colleague2');
  assert.equal(c2Json.summary.totalCalls, 0);
  assert.equal(c2Json.logs.length, 0);

  // Disabled account gets 401 on /api/v1/self/usage
  await adminApi(gw, '/admin/api/accounts/colleague1/toggle', 'POST', {});
  const disabledRes = await fetch(`${gw.origin}/api/v1/self/usage`, {
    headers: { Authorization: `Bearer ${col1Key}` },
  });
  assert.equal(disabledRes.status, 401);
});

test('7. --write-dev-config 生成共享测试目录与默认模型补丁', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-fh-t7-'));
  const stateDir = path.join(tmpDir, 'state');
  const sharedDir = path.join(tmpDir, 'shared');
  const gw = await startMockFastHub(stateDir, ['--write-dev-config', '--shared-dir', sharedDir]);
  t.after(async () => {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Private stateDir keeps 0700 and state.json keeps 0600, without public patch leaked into it
  assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(stateDir, 'state.json')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(stateDir, 'dev-models.patch.yml')), false);

  // Shared dir permissions: dir 0755, patch 0644, telemetry 1777
  const patchPath = path.join(sharedDir, 'dev-models.patch.yml');
  const telemetryDir = path.join(sharedDir, 'telemetry');
  assert.equal(fs.existsSync(patchPath), true);
  assert.equal(fs.existsSync(telemetryDir), true);
  assert.equal(fs.statSync(sharedDir).mode & 0o777, 0o755);
  assert.equal(fs.statSync(patchPath).mode & 0o777, 0o644);
  assert.equal(fs.statSync(telemetryDir).mode & 0o7777, 0o1777);

  // Patch YAML switches default model to novosense-fasthub-chat + deepseek/deepseek-v4-pro & disables official deepseek
  const yaml = fs.readFileSync(patchPath, 'utf8');
  assert.ok(yaml.includes('- id: agent-default-model'));
  assert.ok(yaml.includes('provider: novosense-fasthub-chat'));
  assert.ok(yaml.includes('model: deepseek/deepseek-v4-pro'));
  assert.ok(yaml.includes('- id: llm-deepseek\n  disabled: true'));
  assert.ok(yaml.includes('- id: llm-deepseek-account\n  disabled: true'));
  assert.ok(yaml.includes(`baseURL: ${gw.origin}/v1`));
  assert.ok(yaml.includes(`baseURL: ${gw.origin}\n`));
  assert.ok(yaml.includes('api: openai-completions'));
  assert.ok(yaml.includes('api: openai-responses'));
  assert.ok(yaml.includes('api: anthropic-messages'));
  assert.ok(yaml.includes('apiKeyEnv: NOVOSENSE_GATEWAY_KEY'));
  assert.ok(yaml.includes('"deepseek/deepseek-v4-pro"'));
  assert.ok(yaml.includes('"anthropic/claude-opus-5"'));
  assert.ok(yaml.includes('"openai/gpt-6-sol"'));
  assert.ok(yaml.includes('"google/gemini-4-neon"'));
  // Zero secrets in shared patch
  assert.equal(yaml.includes('sk-fh-oat-'), false);

  // Startup output contains clean single-line env commands without single quotes
  const { stdout } = gw.getOutput();
  assert.ok(stdout.includes(`${gw.origin}/balance`));
  assert.ok(stdout.includes(`${gw.origin}/admin`));
  assert.ok(stdout.includes('env NOVOSENSE_FASTHUB_URL='));
  assert.ok(stdout.includes('wsl -d Rocky-8.10 -u colleague1 -- env NOVOSENSE_FASTHUB_URL='));
  assert.ok(stdout.includes('novalab url'));

  const stateJson = (await adminApi(gw, '/admin/api/state')).json;
  assert.equal(stateJson.server.balanceUrl, `${gw.origin}/balance`);
  assert.equal(stateJson.server.adminUrl, `${gw.origin}/admin`);
  assert.equal(stateJson.server.sharedDir, sharedDir);
  assert.equal(stateJson.server.adminCommand.includes("'"), false);
  assert.equal(stateJson.server.adminCommand.includes('\n'), false);
  assert.equal(stateJson.server.colleagueCommand.includes("'"), false);
  assert.equal(stateJson.server.colleagueCommand.includes('\n'), false);
  assert.ok(stateJson.server.colleagueCommand.startsWith('wsl -d Rocky-8.10 -u colleague1 -- env '));

  // Verify with real DSH base: dsh web --patch <dev-models.patch.yml> --dump-config
  const dshBin = path.join(baseDir, 'dsh/node_modules/.bin/dsh');
  const nodeBinDir = path.join(baseDir, 'runtime/node/bin');
  await t.test('真实 dsh --dump-config 验证', context => {
    if (!hasFixtures(context, dshBin, path.join(nodeBinDir, 'node'))) return;
    const cleanEnv = { ...process.env };
    delete cleanEnv.LD_LIBRARY_PATH;
    delete cleanEnv.LD_PRELOAD;
    cleanEnv.PATH = `${nodeBinDir}:${cleanEnv.PATH || ''}`;
    const dumpRes = spawnSync(dshBin, ['web', '--patch', patchPath, '--dump-config'], {
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(dumpRes.status, 0, `dsh --dump-config 失败：${dumpRes.stderr || dumpRes.stdout}`);
    const dumped = dumpRes.stdout;
    assert.match(dumped, /- id: agent-default-model[\s\S]*?provider: novosense-fasthub-chat[\s\S]*?model: deepseek\/deepseek-v4-pro/);
    assert.match(dumped, /- id: llm-deepseek[\s\S]*?disabled: true/);
    assert.match(dumped, /- id: llm-deepseek-account[\s\S]*?disabled: true/);
    assert.ok(dumped.includes('id: llm-pi-ai-novosense-openai-chat'));
    assert.ok(dumped.includes('id: llm-pi-ai-novosense-openai-responses'));
    assert.ok(dumped.includes('id: llm-pi-ai-novosense-anthropic'));
  });
});

test('8. 缓存写不重复计费、超 272K 阶梯价一致、跨 chunk 密钥流式脱敏', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'novosense-mock-fasthub-r1-'));
  const gw = await startMockFastHub(path.join(tempRoot, 'state'));
  const upstreamSecret = 'sk-split-secret-ABCDEF123456';
  let mode = 'responses-cache';
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (mode === 'responses-cache') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'resp_1', object: 'response', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: {
          input_tokens: 1000,
          input_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 },
          output_tokens: 50,
          total_tokens: 1050,
        },
      }));
      return;
    }
    if (mode === 'tiered-sol') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'resp_tier', object: 'response', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'tiered' }] }],
        usage: {
          input_tokens: 300000,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: 10000,
          total_tokens: 310000,
        },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const half = Math.floor(upstreamSecret.length / 2);
    const p1 = upstreamSecret.slice(0, half);
    const p2 = upstreamSecret.slice(half);
    if (mode === 'split-wire') {
      const line = `data: ${JSON.stringify({ id: 'c0', choices: [{ index: 0, delta: { content: 'raw-' + upstreamSecret + '-end' }, finish_reason: 'stop' }] })}\n\n`;
      const cut = line.indexOf(upstreamSecret) + half;
      res.write(line.slice(0, cut));
      setTimeout(() => {
        res.write(line.slice(cut));
        res.write('data: [DONE]\n\n');
        res.end();
      }, 15);
      return;
    }
    if (mode === 'split-chat-role-and-field') {
      res.write(`data: ${JSON.stringify({ id: 'id-' + upstreamSecret, choices: [{ index: 0, delta: { role: 'assistant', content: 'prefix-' + p1 }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'c2', choices: [{ index: 0, delta: { content: p2 + '-suffix' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (mode === 'split-responses-nospace') {
      res.write(`event:response.output_text.delta\ndata:${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 1, delta: 'r1-' + p1 })}\n\n`);
      res.write(`event:response.output_text.delta\ndata:${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 2, delta: p2 + '-r2' })}\n\n`);
      res.write(`event:response.completed\ndata:${JSON.stringify({ type: 'response.completed', sequence_number: 3, response: { id: 'resp_done', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}\n\n`);
      res.end();
      return;
    }
    if (mode === 'split-chat-empty-and-multichoice') {
      res.write(`data: ${JSON.stringify({ id: 'm1', choices: [{ index: 0, delta: { content: 'c0-' + p1 }, finish_reason: null }, { index: 1, delta: { content: 'c1-' + p1 }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'm2', choices: [{ index: 0, delta: {}, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'm3', choices: [{ index: 0, delta: { content: p2 + '-end0' }, finish_reason: 'stop' }, { index: 1, delta: { content: p2 + '-end1' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (mode === 'split-responses-annotation-exact') {
      res.write(`event:response.output_text.delta\ndata:${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 1, delta: 'r1-' + p1 })}\n\n`);
      res.write(`event:response.output_text.annotation.added\ndata:${JSON.stringify({ type: 'response.output_text.annotation.added', sequence_number: 2, annotation: { type: 'note' } })}\n\n`);
      res.write(`event:response.output_text.delta\ndata:${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 3, delta: p2 })}\n\n`);
      res.write(`event:response.completed\ndata:${JSON.stringify({ type: 'response.completed', sequence_number: 4, response: { id: 'resp_done2', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}\n\n`);
      res.end();
      return;
    }
    if (mode === 'split-anthropic-nospace') {
      res.write(`event:content_block_delta\ndata:${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'a1-' + p1 } })}\n\n`);
      res.write(`event:ping\ndata:${JSON.stringify({ type: 'ping' })}\n\n`);
      res.write(`event:content_block_delta\ndata:${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p2 + '-a2' } })}\n\n`);
      res.write(`event:message_stop\ndata:${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
      return;
    }
    res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: 'prefix-' + p1 }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'c2', choices: [{ index: 0, delta: { content: p2 + '-suffix' }, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  t.after(async () => {
    await gw.stop();
    await new Promise((r) => { upstream.closeAllConnections?.(); upstream.close(r); });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const httpRequest = async (url, init) => {
    const res = await fetch(url, init);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, text, json };
  };
  const state0 = (await adminApi(gw, '/admin/api/state')).json;
  const apiKey = state0.accounts[0].apiKey;

  // (a) Mock usage accounting: Anthropic & Chat both report cacheWrite and uncached + cached + cacheWrite === inputTokens
  const mockChat = await httpRequest(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(mockChat.status, 200);
  assert.ok(mockChat.json.usage.prompt_tokens_details.cache_write_tokens > 0);

  const mockAnthropic = await httpRequest(`${gw.origin}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: state0.models.find((m) => m.id.startsWith('anthropic/')).id, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(mockAnthropic.status, 200);
  const uA = mockAnthropic.json.usage;
  assert.ok(uA.input_tokens > 0 && uA.cache_read_input_tokens > 0 && uA.cache_creation_input_tokens > 0);
  const histMock = (await adminApi(gw, '/admin/api/state')).json.logs[0];
  assert.equal(histMock.inputTokens, uA.input_tokens + uA.cache_read_input_tokens + uA.cache_creation_input_tokens);

  // Fetch public pricing for openai/gpt-6-sol
  const pubPricing = (await httpRequest(`${gw.origin}/api/v1/public/pricing`)).json;
  const creditRate = pubPricing.credit_rate;
  const pubModels = (await httpRequest(`${gw.origin}/api/v1/public/models`)).json;
  const solPub = pubModels.find((m) => m.canonical_id === 'openai/gpt-6-sol');
  assert.ok(solPub && solPub.request_pricing_tiers.length === 1);

  // Switch gateway to real upstream proxy (openai-responses for M5 & M6)
  const up1 = await adminApi(gw, '/admin/api/upstream', 'POST', {
    mode: 'proxy',
    protocol: 'openai-responses',
    baseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKey: upstreamSecret,
    defaultModel: 'openai/gpt-6-sol',
    priceMultiplier: 1.0,
  });
  assert.equal(up1.status, 200);

  // Test M5: 1000 input (200 cached, 100 cache_write -> 700 uncached, NOT 800!), and translated Chat preserves cache_write_tokens
  mode = 'responses-cache';
  const rCacheChat = await httpRequest(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'openai/gpt-6-sol', messages: [{ role: 'user', content: 'test' }] }),
  });
  assert.equal(rCacheChat.status, 200);
  assert.equal(rCacheChat.json.usage.prompt_tokens, 1000);
  assert.equal(rCacheChat.json.usage.prompt_tokens_details.cached_tokens, 200);
  assert.equal(rCacheChat.json.usage.prompt_tokens_details.cache_write_tokens, 100);

  const rCache = await httpRequest(`${gw.origin}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'openai/gpt-6-sol', input: 'test' }),
  });
  assert.equal(rCache.status, 200);
  const hCache = (await adminApi(gw, '/admin/api/state')).json.logs[0];
  const expectedBaseCost = (
    700 * solPub.pricing_input_per_1m +
    200 * solPub.pricing_cache_read_per_1m +
    100 * solPub.pricing_cache_write_per_1m +
    50 * solPub.pricing_output_per_1m
  ) / 1_000_000;
  assert.equal(hCache.creditsDeducted, Math.max(1, Math.round(expectedBaseCost * creditRate)));

  // Test M6: >272K input triggers request_pricing_tiers (2x input, 1.5x output)
  mode = 'tiered-sol';
  const rTier = await httpRequest(`${gw.origin}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'openai/gpt-6-sol', input: 'long' }),
  });
  assert.equal(rTier.status, 200);
  const hTier = (await adminApi(gw, '/admin/api/state')).json.logs[0];
  const tier = solPub.request_pricing_tiers[0];
  const expectedTierCost = (300000 * tier.input_per_1m + 10000 * tier.output_per_1m) / 1_000_000;
  assert.equal(hTier.creditsDeducted, Math.max(1, Math.round(expectedTierCost * creditRate)));

  // Test M8: cross-chunk streaming secret redaction (pass-through & cross-protocol)
  const up2 = await adminApi(gw, '/admin/api/upstream', 'POST', {
    mode: 'proxy',
    protocol: 'openai-completions',
    baseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKey: upstreamSecret,
    defaultModel: 'deepseek/deepseek-v4-pro',
    priceMultiplier: 1.0,
  });
  assert.equal(up2.status, 200);

  mode = 'split-wire';
  const sPass = await httpRequest(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(sPass.status, 200);
  assert.equal(sPass.text.includes(upstreamSecret), false);
  assert.ok(sPass.text.includes('[REDACTED]'));

  // Same-protocol split across TWO SSE delta.content events (M8 Blocker regression)
  mode = 'split-stream';
  const sSameSplit = await httpRequest(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(sSameSplit.status, 200);
  assert.equal(sSameSplit.text.includes(upstreamSecret), false);
  const reassembledSame = sSameSplit.text
    .split('\n')
    .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
    .map((l) => { try { return JSON.parse(l.slice(6)).choices?.[0]?.delta?.content || ''; } catch { return ''; } })
    .join('');
  assert.equal(reassembledSame.includes(upstreamSecret), false);
  assert.ok(reassembledSame.includes('[REDACTED]'));
  assert.ok(reassembledSame.includes('prefix-') && reassembledSame.includes('-suffix'));

  // Same-protocol Chat: first delta has role:"assistant" + secret part 1, template id also has secret -> role before content, zero leak
  mode = 'split-chat-role-and-field';
  const sRole = await httpRequest(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(sRole.status, 200);
  assert.equal(sRole.text.includes(upstreamSecret), false);
  const roleEvents = sRole.text
    .split('\n')
    .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
    .map((l) => JSON.parse(l.slice(6)));
  const firstRoleIdx = roleEvents.findIndex((e) => e.choices?.[0]?.delta?.role === 'assistant');
  const firstContentIdx = roleEvents.findIndex((e) => Boolean(e.choices?.[0]?.delta?.content));
  assert.ok(firstRoleIdx !== -1 && firstContentIdx !== -1 && firstRoleIdx <= firstContentIdx);
  const roleText = roleEvents.map((e) => e.choices?.[0]?.delta?.content || '').join('');
  assert.equal(roleText.includes(upstreamSecret), false);
  assert.equal(roleText, 'prefix-[REDACTED]-suffix');

  // Same-protocol Chat: empty delta between halves + multi-choice (choice 0 & choice 1 both redacted)
  mode = 'split-chat-empty-and-multichoice';
  const sMulti = await httpRequest(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(sMulti.status, 200);
  assert.equal(sMulti.text.includes(upstreamSecret), false);
  const multiEvents = sMulti.text
    .split('\n')
    .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
    .map((l) => JSON.parse(l.slice(6)));
  const c0Text = multiEvents.flatMap((e) => e.choices || []).filter((c) => c.index === 0).map((c) => c.delta?.content || '').join('');
  const c1Text = multiEvents.flatMap((e) => e.choices || []).filter((c) => c.index === 1).map((c) => c.delta?.content || '').join('');
  assert.equal(c0Text, 'c0-[REDACTED]-end0');
  assert.equal(c1Text, 'c1-[REDACTED]-end1');

  // Same-protocol Responses: no-space `event:response.output_text.delta` + preserves sequence_number [1, 2]
  await adminApi(gw, '/admin/api/upstream', 'POST', {
    mode: 'proxy',
    protocol: 'openai-responses',
    baseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKey: upstreamSecret,
    defaultModel: 'openai/gpt-6-sol',
    priceMultiplier: 1.0,
  });
  mode = 'split-responses-nospace';
  const sResp = await httpRequest(`${gw.origin}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'openai/gpt-6-sol', stream: true, input: 'hi' }),
  });
  assert.equal(sResp.status, 200);
  assert.equal(sResp.text.includes(upstreamSecret), false);
  const respDeltas = sResp.text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)))
    .filter((e) => e.type === 'response.output_text.delta');
  assert.deepEqual(respDeltas.map((e) => e.sequence_number), [1, 2]);
  assert.equal(respDeltas.map((e) => e.delta).join(''), 'r1-[REDACTED]-r2');

  // Same-protocol Responses: annotation between halves + second delta only has secret tail -> preserves seq [1,2,3,4], zero leak
  mode = 'split-responses-annotation-exact';
  const sRespAnn = await httpRequest(`${gw.origin}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'openai/gpt-6-sol', stream: true, input: 'hi' }),
  });
  assert.equal(sRespAnn.status, 200);
  assert.equal(sRespAnn.text.includes(upstreamSecret), false);
  const respAnnEvents = sRespAnn.text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));
  assert.deepEqual(respAnnEvents.map((e) => e.sequence_number), [1, 2, 3, 4]);
  assert.equal(respAnnEvents.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta).join(''), 'r1-[REDACTED]');

  // Same-protocol Anthropic: no-space `event:content_block_delta`
  await adminApi(gw, '/admin/api/upstream', 'POST', {
    mode: 'proxy',
    protocol: 'anthropic-messages',
    baseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKey: upstreamSecret,
    defaultModel: state0.models.find((m) => m.id.startsWith('anthropic/')).id,
    priceMultiplier: 1.0,
  });
  mode = 'split-anthropic-nospace';
  const sAnth = await httpRequest(`${gw.origin}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: state0.models.find((m) => m.id.startsWith('anthropic/')).id, stream: true, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(sAnth.status, 200);
  assert.equal(sAnth.text.includes(upstreamSecret), false);
  const anthEvents = sAnth.text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));
  assert.deepEqual(anthEvents.map((e) => e.type), ['content_block_delta', 'ping', 'content_block_delta', 'message_stop']);
  const anthText = anthEvents
    .filter((e) => e.type === 'content_block_delta')
    .map((e) => e.delta?.text || '')
    .join('');
  assert.equal(anthText, 'a1-[REDACTED]-a2');

  // Cross-protocol split across TWO SSE delta.content events
  await adminApi(gw, '/admin/api/upstream', 'POST', {
    mode: 'proxy',
    protocol: 'openai-completions',
    baseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKey: upstreamSecret,
    defaultModel: 'deepseek/deepseek-v4-pro',
    priceMultiplier: 1.0,
  });
  mode = 'split-stream';
  const sCross = await httpRequest(`${gw.origin}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', stream: true, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(sCross.status, 200);
  assert.equal(sCross.text.includes(upstreamSecret), false);
  assert.ok(sCross.text.includes('[REDACTED]'));
});
