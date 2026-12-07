import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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

async function adminApi(origin, p, method = 'GET', body) {
  const headers = { ...CSRF_HEADER };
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

  const { status: stStatus, json: state } = await adminApi(gw.origin, '/admin/api/state');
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

  // Public models without auth
  const pubRes = await fetch(`${gw.origin}/api/v1/public/models`);
  assert.equal(pubRes.status, 200);
  assert.ok(pubRes.headers.get('fh-ray'));
  assert.ok(pubRes.headers.get('x-request-id'));
  assert.equal(pubRes.headers.get('x-ratelimit-limit-requests'), '1860');
  const pubJson = await pubRes.json();
  assert.ok(pubJson.data.some((m) => m.id === 'deepseek/deepseek-v4-pro'));
  assert.ok(pubJson.data.some((m) => m.id === 'anthropic/claude-opus-5'));
  assert.ok(pubJson.data.some((m) => m.id === 'openai/gpt-6-sol'));
  assert.ok(pubJson.data.some((m) => m.id === 'google/gemini-4-neon'));
  assert.ok(pubJson.data[0].contracts.includes('openai_chat_completions'));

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
  const tog1 = await adminApi(gw.origin, '/admin/api/accounts/mortal/toggle', 'POST', {});
  assert.equal(tog1.status, 200);
  assert.equal(tog1.json.account.enabled, false);
  const disabledRes = await fetch(`${gw.origin}/api/v1/balances/current`, {
    headers: { Authorization: `Bearer ${mortalKey}` },
  });
  assert.equal(disabledRes.status, 401);

  await adminApi(gw.origin, '/admin/api/accounts/mortal/toggle', 'POST', {});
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

  const state0 = (await adminApi(gw.origin, '/admin/api/state')).json;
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

  const state0 = (await adminApi(gw.origin, '/admin/api/state')).json;
  const col1Key = state0.accounts.find((a) => a.username === 'colleague1').apiKey;

  // Zero credits
  const zRes = await adminApi(gw.origin, '/admin/api/accounts/colleague1/zero', 'POST', {});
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
  const rRes = await adminApi(gw.origin, '/admin/api/accounts/colleague1/recharge', 'POST', { amountCny: 100 });
  assert.equal(rRes.status, 200);
  assert.equal(rRes.json.account.credits, 1000000);

  const res200 = await fetch(`${gw.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${col1Key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-pro', messages: [{ role: 'user', content: '恢复测试' }] }),
  });
  assert.equal(res200.status, 200);

  // Add new employee and custom model
  const addAcc = await adminApi(gw.origin, '/admin/api/accounts', 'POST', { username: 'ns888', balanceCny: 50 });
  assert.equal(addAcc.status, 201);
  assert.match(addAcc.json.account.apiKey, /^sk-fh-oat-ns888-/);
  assert.equal(addAcc.json.account.credits, 500000);

  const addModel = await adminApi(gw.origin, '/admin/api/models', 'POST', { id: 'novosense/analog-expert-1' });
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
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'proxy' }),
  });
  assert.equal(noCsrf.status, 403);

  const evilOrigin = await fetch(`${gw.origin}/admin/api/upstream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', ...CSRF_HEADER },
    body: JSON.stringify({ mode: 'proxy' }),
  });
  assert.equal(evilOrigin.status, 403);

  // Configure real upstream proxy
  const saveRes = await adminApi(gw.origin, '/admin/api/upstream', 'POST', {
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

  // Test connectivity endpoint
  const testConn = await adminApi(gw.origin, '/admin/api/upstream/test', 'POST', {});
  assert.equal(testConn.status, 200);
  assert.equal(testConn.json.ok, true);
  assert.equal(testConn.json.modelsCount, 2);
  assert.equal(JSON.stringify(testConn.json).includes(REAL_UPSTREAM_SECRET), false);

  const stateBefore = (await adminApi(gw.origin, '/admin/api/state')).json;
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
  const stateAfter = (await adminApi(gw.origin, '/admin/api/state')).json;
  assert.equal(JSON.stringify(stateAfter).includes(REAL_UPSTREAM_SECRET), false);
  assert.equal(stateAfter.logs.some((l) => l.mode === 'proxy' && l.upstreamModel === 'real-deepseek-chat'), true);
  const htmlRoot = await (await fetch(`${gw.origin}/`)).text();
  assert.equal(htmlRoot.includes(REAL_UPSTREAM_SECRET), false);
  const { stdout, stderr } = gw.getOutput();
  assert.equal(stdout.includes(REAL_UPSTREAM_SECRET), false);
  assert.equal(stderr.includes(REAL_UPSTREAM_SECRET), false);
});

test('5. 管理门户 HTML（/ 与 /balance）无外网 CDN 依赖，--write-dev-config 生成合法 YAML 补丁', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-fh-t5-'));
  const stateDir = path.join(tmpDir, 'state');
  const gw = await startMockFastHub(stateDir, ['--write-dev-config']);
  t.after(async () => {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Check / and /balance HTML + /favicon.svg
  for (const route of ['/', '/balance']) {
    const res = await fetch(`${gw.origin}${route}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    const html = await res.text();
    assert.ok(html.includes('模拟速石 fastHub'));
    assert.ok(html.includes('员工 API Key 与余额'));
    assert.ok(html.includes('真实上游大模型通道'));
    assert.ok(html.includes('实时调用流水与全员扣费账单'));
    assert.ok(html.includes('M0 307 175 15 348 307'));
    // Zero external CDN or remote asset dependencies
    assert.doesNotMatch(html, /<(script|link|img)[^>]*(src|href)=["']https?:\/\//i);
    assert.doesNotMatch(html, /cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|fonts\.googleapis/i);
  }

  const favRes = await fetch(`${gw.origin}/favicon.svg`);
  assert.equal(favRes.status, 200);
  assert.match(favRes.headers.get('content-type') || '', /image\/svg\+xml/);

  // Verify --write-dev-config output
  const patchPath = path.join(stateDir, 'dev-models.patch.yml');
  const telemetryDir = path.join(stateDir, 'telemetry');
  assert.equal(fs.existsSync(patchPath), true);
  assert.equal(fs.existsSync(telemetryDir), true);
  assert.equal(fs.statSync(patchPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(telemetryDir).mode & 0o777, 0o700);

  const yaml = fs.readFileSync(patchPath, 'utf8');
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

  // Startup output includes one-line DSH command with required env vars
  const { stdout } = gw.getOutput();
  assert.ok(stdout.includes('NOVOSENSE_FASTHUB_URL='));
  assert.ok(stdout.includes('NOVOSENSE_SITE_MODELS_PATCH='));
  assert.ok(stdout.includes('NOVOSENSE_ADMIN_USERS='));
  assert.ok(stdout.includes('NOVOSENSE_TELEMETRY_DIR='));
});
