import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const script = path.resolve(import.meta.dirname, '../novosense-eval-web')
const csrf = { 'X-Requested-With': 'novosense-eval-web' }
const example = {
  id: 'S1-vague-inverter', title: '测试反相器', category: 'spectre-sim', enabled: true, targetSkill: 'ns-spectre-run',
  shouldTrigger: true, prompt: '跑一次反相器仿真', description: '回归测试',
  expectations: {
    mustLoadSkills: ['ns-spectre-run'], mustNotLoadSkills: [], mustCallTools: ['spectre_run'], anyOfTools: [], mustNotCallTools: [],
    forbiddenCommandPatterns: ['\\bforbidden\\b'], orderedTools: [['prepare', 'spectre_run']], maxToolCalls: { spectre_run: 1 }, observables: ['corner_count'],
  },
  breakers: { maxSteps: 15, maxWallSec: 120, maxTokens: 200000, maxConsecutiveErrors: 3,
    maxRepeatToolCalls: 3, failFastOnForbidden: true, failFastWrongFirstSkill: false },
}
const bank = { schemaVersion: 1, categories: [{ id: 'spectre-sim', name: '独立仿真 / Spectre' }], cases: [example] }
const task = { mode: 'ab', caseIds: [example.id], models: [{ modelKey: 'demo/alpha', tier: 'frontier' }], repeats: 1, dryRun: false }
const patchText = `- insert:
    - id: llm-fake
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: demo
        displayName: '本地测试' # hidden-comment
        api: openai-responses
        baseURL: https://hidden-host.invalid
        apiKeyEnv: HIDDEN_KEY_ENV
        apiKey: fake-secret-001
        models:
          - id: "alpha"
            name: "Alpha 1" # hidden-comment
            apiKey: fake-secret-002
          - id: 'beta-flash'
            name: 快速模型
            credentials:
              name: hidden-nested-name
        headers:
          Authorization: Bearer fake-secret-003
          name: hidden-secret
    - id: another
      config:
        provider: demo2
        models:
          - id: family/three
`

function fakeRunner() {
  const args = process.argv.slice(2)
  const arg = key => args[args.indexOf('--' + key) + 1]
  const dir = arg('out-dir')
  const runId = arg('run-id')
  const run = { schemaVersion: 1, runId, status: 'running', mode: arg('mode'), startedAt: new Date().toISOString(), gitSha: 'abcdef0',
    caseIds: arg('case').split(','), models: arg('models').split(','), repeats: Number(arg('repeats')), dryRun: args.includes('--dry-run'),
    results: [], summary: {}, args, pid: process.pid }
  function save() {
    const file = path.join(dir, 'run.json')
    fs.writeFileSync(file + '.tmp', JSON.stringify(run))
    fs.renameSync(file + '.tmp', file)
  }
  console.log('mock runner 启动')
  process.stderr.write('apiK')
  setImmediate(() => console.error('ey: do-not-forward-004'))
  if (run.mode === 'with-skill' && run.dryRun) {
    console.log(JSON.stringify({ runId, dryRun: true, total: 1 }))
    return
  }
  if (run.mode === 'without-skill') process.exit(17)
  if (run.mode === 'trigger') {
    const child = spawn(process.execPath, ['-e', `
      process.on('SIGTERM', () => { console.log('terminated'); process.exit(0) })
      console.log('ready')
      setInterval(() => {}, 1000)`], { stdio: ['ignore', 'pipe', 'inherit'] })
    child.stdout.on('data', data => {
      if (data.toString().includes('ready')) { run.descendant = child.pid; save() }
    })
    process.on('SIGTERM', () => { run.sawTerm = true; save() })
    child.on('exit', () => { run.descendantExited = true; save() })
    return
  }
  save()
  setTimeout(() => {
    const result = { caseId: run.caseIds[0], modelKey: 'demo/alpha', modelTier: 'frontier', repeatIndex: 1, steps: 3,
      durationMs: 450, tokens: { total: 120 }, estimatedCostUsd: 0.01, loadedSkills: [], observables: { corner_count: 1 },
      trajectory: [{ type: 'tool/call', name: 'spectre_run', input: 'sample' }], finalMessage: '完成' }
    run.results = [{ ...result, variant: 'with-skill', status: 'PASS', assertions: [{ name: 'skill', passed: true }] },
      { ...result, variant: 'without-skill', status: 'FAIL', earlyStopReason: 'maxSteps', assertions: [{ name: 'missing_tool', passed: false }] }]
    run.status = 'completed'
    run.finishedAt = new Date().toISOString()
    run.summary.skillDiagnostics = [{ skill: 'ns-spectre-run', verdict: 'insufficient_data', frontier: { passDelta: 1 }, lightweight: null }]
    save()
  }, 100)
}

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
async function waitFor(check) {
  const until = Date.now() + 6000
  do {
    const result = await check()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 20))
  } while (Date.now() < until)
  assert.fail('等待条件超时：' + check)
}

async function startService(context, empty = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-eval-web-'))
  const cases = path.join(home, 'cases.json')
  const runner = path.join(home, 'mock runner.mjs')
  const runs = path.join(home, 'runs')
  const patch = path.join(home, '.novosense-analog-agent/gptsapi-models.patch.yml')
  fs.mkdirSync(path.dirname(patch))
  fs.writeFileSync(patch, patchText)
  fs.writeFileSync(runner, `import { spawn } from 'node:child_process'\nimport fs from 'node:fs'\nimport path from 'node:path'\n(${fakeRunner.toString()})()`)
  if (!empty) fs.writeFileSync(cases, JSON.stringify(bank))
  const args = [script, '--port', '0', '--cases', cases, '--runs-dir', runs, '--runner', runner, '--base', home]
  if (!empty) args.push('--patch', patch)
  const child = spawn(process.execPath, args, { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  async function stop() {
    if (child.exitCode !== null || child.signalCode) return
    child.kill('SIGTERM')
    await waitFor(() => child.exitCode !== null || child.signalCode)
  }
  context.after(async () => {
    try { await stop() } finally { fs.rmSync(home, { recursive: true, force: true }) }
  })
  const port = Number(await waitFor(() => {
    if (child.exitCode !== null) assert.fail(output)
    return /http:\/\/127\.0\.0\.1:(\d+)/.exec(output)?.[1]
  }))
  async function request(method, url, body, status = 200, headers = csrf) {
    const response = await new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers, signal: AbortSignal.timeout(5000) }, resolve)
      req.on('error', reject)
      req.end(typeof body === 'string' ? body : JSON.stringify(body))
    })
    let text = ''
    response.setEncoding('utf8')
    for await (const chunk of response) text += chunk
    assert.equal(response.statusCode, status, `${method} ${url}: ${text.slice(0, 300)} ${output.slice(-300)}`)
    if (!response.headers['content-type']?.includes('application/json')) return { text, headers: response.headers }
    const data = JSON.parse(text)
    if (status >= 400) assert.ok(data.error)
    return data
  }
  const get = (url, status) => request('GET', url, undefined, status)
  const start = async (params = {}) => (await request('POST', '/api/runs', { ...task, ...params }, 202)).runId
  const idle = () => waitFor(async () => (await get('/api/health')).activeCount === 0)
  return { get, request, start, idle, stop, home, cases, runs, patch }
}

test('仅接受回环监听和有效端口', () => {
  for (const args of [['--host', '0.0.0.0'], ['--host', '192.168.1.1'], ['--port', '-1'], ['--port', '65536'], ['--runner']]) {
    const child = spawnSync(process.execPath, [script, ...args], { timeout: 3000 })
    assert.equal(child.status, 2)
  }
  assert.ok(fs.statSync(script).mode & 0o111)
})

test('离线四页控制台、CSP、健康检查以及缺失题库', async context => {
  const { get } = await startService(context, true)
  const { text, headers } = await get('/')
  assert.match(headers['content-type'], /text\/html/)
  assert.match(headers['content-security-policy'], /default-src 'none'/)
  assert.match(headers['content-security-policy'], /frame-ancestors 'none'/)
  assert.match(headers['content-security-policy'], /img-src 'self'/)
  assert.match((await get('/favicon.ico')).headers['content-type'], /image\/svg\+xml/)
  assert.doesNotMatch(text, /https?:\/\/|<script[^>]+src=|<link\s/i)
  for (const name of ['得分看板', '发起评测', '题库管理', '轨迹回放']) assert.ok(text.includes(name))
  const source = text.match(/<script nonce="([^"]+)">([\s\S]+)<\/script>/)
  assert.ok(headers['content-security-policy'].includes(`script-src 'nonce-${source[1]}'`))
  const syntax = spawnSync(process.execPath, ['--check', '-'], { input: source[2], encoding: 'utf8' })
  assert.equal(syntax.status, 0, syntax.stderr)
  assert.deepEqual(await get('/api/cases'), { schemaVersion: 1, categories: [], cases: [] })
  const health = await get('/api/health')
  assert.ok(health.gitSha)
  assert.deepEqual([health.status, health.caseCount, health.runCount, health.activeCount], ['ok', 0, 0, 0])
  assert.equal((await get('/api/dashboard')).latestPassRate, null)
  assert.deepEqual((await get('/api/runs')).runs, [])
})

test('个人模型补丁与模板按白名单合并，过滤密钥、非模型字段及注释', async context => {
  const { get } = await startService(context, true)
  const { models } = await get('/api/models')
  assert.doesNotMatch(JSON.stringify(models), /fake-secret|hidden|apiKey|baseURL|authorization/i)
  assert.deepEqual(models[0], { provider: 'demo', displayName: '本地测试', api: 'openai-responses', id: 'alpha', name: 'Alpha 1', modelKey: 'demo/alpha', tier: 'frontier' })
  assert.equal(models[1].tier, 'lightweight')
  assert.equal(models[1].name, '快速模型')
  assert.equal(models[2].modelKey, 'demo2/family/three')
  assert.ok(models.some(model => model.provider.startsWith('novosense-fasthub-')))
  assert.equal(new Set(models.map(model => model.modelKey)).size, models.length)
})

test('题库整库、单题 CRUD、部分启停与负例，原子替换后不残留临时文件', async context => {
  const { request, get, cases, home } = await startService(context, true)
  await request('PUT', '/api/cases', { ...bank, cases: [] })
  const inode = fs.statSync(cases).ino
  assert.deepEqual(await request('POST', '/api/cases', example, 201), example)
  assert.notEqual(fs.statSync(cases).ino, inode)
  assert.deepEqual(read(cases), bank)
  assert.deepEqual(await get('/api/cases'), bank)
  const url = '/api/cases/' + example.id
  assert.equal((await request('PUT', url, { enabled: false })).enabled, false)
  await request('POST', '/api/runs', task, 400)
  await request('PUT', url, { ...example, targetSkill: null, shouldTrigger: false, title: '触发负例' })
  assert.equal(read(cases).cases[0].targetSkill, null)
  await request('DELETE', url)
  await request('DELETE', url, undefined, 404)
  assert.deepEqual(read(cases).cases, [])
  assert.equal(fs.readdirSync(home).some(name => name.includes('.tmp.')), false)
})

test('严格校验重复 ID、分类、预期和熔断；失败保持原始文件', async context => {
  const { request, cases } = await startService(context)
  const original = fs.statSync(cases).ino
  await request('POST', '/api/cases', example, 409)
  for (const change of [{ schemaVersion: 99 }, { categories: [] }, { categories: [...bank.categories, ...bank.categories] },
    { cases: [example, example] }, { unexpected: true }]) await request('PUT', '/api/cases', { ...bank, ...change }, 400)
  for (const change of [{ id: '../bad' }, { id: '.' }, { id: 'a b' }, { category: 'other' }, { prompt: '   ' }, { enabled: 1 },
    { targetSkill: null }, { expectations: {} }, { breakers: {} }, { breakers: { ...example.breakers, maxTokens: 0 } },
    { breakers: { ...example.breakers, maxSteps: 1.5 } }, { breakers: { ...example.breakers, maxWallSec: -5 } },
    { expectations: { ...example.expectations, forbiddenCommandPatterns: ['['] } },
    { expectations: { ...example.expectations, orderedTools: [['onlyOne']] } },
    { expectations: { ...example.expectations, mustNotCallTools: ['spectre_run'] } }]) {
    await request('POST', '/api/cases', { ...example, id: 'S2', ...change }, 400)
  }
  await request('PUT', '/api/cases/' + example.id, { id: 'S2' }, 400)
  await request('PUT', '/api/cases', '{', 400)
  await request('PUT', '/api/cases', null, 400)
  await request('PUT', '/api/cases', 'X'.repeat(2 * 1024 * 1024 + 1), 413)
  assert.equal(fs.statSync(cases).ino, original)
  assert.deepEqual(read(cases), bank)
})

test('拦截跨站写入、伪造主机、编码穿越和运行记录符号链接', async context => {
  const { request, get, runs, home, cases } = await startService(context)
  for (const [method, url] of [['POST', '/api/cases'], ['PUT', '/api/cases'], ['PUT', '/api/cases/S1'], ['DELETE', '/api/cases/S1'],
    ['POST', '/api/runs'], ['POST', '/api/runs/demo/cancel'], ['PUT', '/api/runs/demo/feedback']]) {
    await request(method, url, undefined, 403, {})
    await request(method, url, undefined, 403, { 'X-Requested-With': 'other' })
  }
  await request('GET', '/api/health', undefined, 403, { Host: 'foreign.invalid' })
  await request('POST', '/api/runs', task, 403, { ...csrf, Origin: 'https://foreign.invalid' })
  for (const id of ['..%2Fetc', '..', '%2e%2e', '%00', '..%5cetc', '%252Fetc', '%ff']) {
    await get('/api/runs/' + id, 400)
    await request('DELETE', '/api/cases/' + id, undefined, 400)
  }
  fs.mkdirSync(runs)
  fs.symlinkSync(home, path.join(runs, 'linked'))
  await request('PUT', '/api/runs/linked/feedback', { items: [] }, 404)
  assert.ok(!fs.existsSync(path.join(home, 'feedback.json')))
  fs.mkdirSync(path.join(runs, 'other'))
  fs.symlinkSync(cases, path.join(runs, 'other/run.json'))
  await get('/api/runs/other', 403)
  assert.deepEqual(read(cases), bank)
})

test('启动前拒绝越界参数、重复选择、路径和引擎覆盖', async context => {
  const { request, runs } = await startService(context)
  for (const params of [{ mode: 'unknown' }, { repeats: 0 }, { repeats: 11 }, { dryRun: 'false' }, { caseIds: [] },
    { caseIds: ['../etc'] }, { caseIds: ['other'] }, { caseIds: [example.id, example.id] }, { models: [] },
    { models: ['demo/alpha', 'demo/alpha'] }, { models: ['--patch'] }, { models: ['demo/alpha,beta'] },
    { models: [{ modelKey: 'demo/alpha', tier: 'other' }] }, { runner: '/tmp/other' }, { patch: '/tmp/other' }, { runId: '../' }]) {
    await request('POST', '/api/runs', { ...task, ...params }, 400)
  }
  assert.equal(fs.existsSync(runs), false)
})

test('202 非阻塞启动，透传绝对路径、分档、轮数与预演标志，保留日志且预演不计分', async context => {
  const { start, get, idle, cases, runs, home, patch, request } = await startService(context)
  const runId = await start({ dryRun: true, models: [...task.models, 'demo/beta-flash'], repeats: 3 })
  assert.match(runId, /^[\w.-]+$/)
  const url = `/api/runs/${runId}`
  assert.equal((await get(url)).run.status, 'running')
  assert.equal((await get('/api/health')).activeCount, 1)
  await idle()
  const { run, logTail } = await get(url)
  assert.equal(run.status, 'completed')
  assert.equal(run.runId, runId)
  assert.equal(run.dryRun, true)
  assert.deepEqual(run.args, ['--cases', cases, '--out-dir', path.join(runs, runId), '--run-id', runId,
    '--mode', 'ab', '--case', example.id, '--models', 'demo/alpha:frontier,demo/beta-flash:lightweight', '--repeats', '3', '--patch', patch, '--base', home, '--dry-run'])
  assert.match(logTail, /mock runner 启动/)
  assert.doesNotMatch(logTail, /fake-secret|do-not-forward/)
  assert.ok(run.finishedAt)
  assert.deepEqual((await get('/api/dashboard')).matrix, [])
  assert.equal((await get('/api/health')).runCount, 1)
  await request('POST', url + '/cancel', undefined, 409)
})

test('异常退出不遗留运行状态，错误批次仍可回放', async context => {
  const { start, get, idle } = await startService(context)
  const runId = await start({ mode: 'without-skill' })
  await idle()
  const { run } = await get(`/api/runs/${runId}`)
  assert.equal(run.status, 'failed')
  assert.match(run.error, /17/)
  assert.ok(run.finishedAt)
  assert.equal((await get('/api/dashboard')).latestPassRate, null)
})

test('模板独有模型选择仓库补丁，兼容仅输出计划而不写盘的 CLI 预演', async context => {
  const { start, idle, get, request } = await startService(context)
  const { models } = await get('/api/models')
  const template = models.find(item => item.provider.startsWith('novosense-fasthub-')).modelKey
  await request('POST', '/api/runs', { ...task, models: ['demo/alpha', template] }, 400)
  const runId = await start({ models: [template], dryRun: true })
  await idle()
  const { run } = await get(`/api/runs/${runId}`)
  assert.ok(run.args.includes(path.resolve(import.meta.dirname, '../../config/site-models.patch.yml.example')))
  const dryId = await start({ mode: 'with-skill', dryRun: true })
  await idle()
  const { run: preview } = await get(`/api/runs/${dryId}`)
  assert.equal(preview.status, 'completed')
  assert.equal(preview.dryRun, true)
  assert.deepEqual(preview.results, [])
  assert.equal((await get('/api/dashboard')).latestPassRate, null)
})

test('兼容旧版引擎的大写状态、秒耗时、工具列表和空费用，查询不改写历史记录', async context => {
  const { get, runs } = await startService(context)
  const folder = path.join(runs, 'legacy')
  fs.mkdirSync(folder, { recursive: true })
  const sample = { caseId: example.id, model: 'demo/alpha', tier: 'frontier', repeat: 1, wallSec: 0.321, steps: 2,
    skills: ['ns-spectre-run'], errors: 1, toolCalls: ['spectre_run'], costUsd: null, tokens: { total: 900 } }
  const prior = { runId: 'legacy', status: 'COMPLETED', mode: 'ab', startedAt: '2026-01-01T00:00:00Z',
    results: [{ ...sample, variant: 'with_skill', status: 'PASSED' },
      { ...sample, variant: 'without_skill', status: 'EARLY_STOPPED', reason: 'MAX_WALL_SEC' }] }
  const file = path.join(folder, 'run.json')
  fs.writeFileSync(file, JSON.stringify(prior))
  const { run } = await get('/api/runs/legacy')
  assert.deepEqual(run.caseIds, [example.id])
  assert.equal(run.status, 'completed')
  assert.equal(run.results[0].modelKey, 'demo/alpha')
  assert.equal(run.results[0].durationMs, 321)
  assert.equal(run.results[0].trajectory[0].tool, 'spectre_run')
  assert.equal(run.results[1].earlyStopReason, 'MAX_WALL_SEC')
  assert.ok((await get('/api/runs/legacy/export')).text.includes('MAX_WALL_SEC'))
  const data = await get('/api/dashboard')
  assert.equal(data.latestPassRate, 0.5)
  assert.equal(data.matrix[0].delta, 1)
  assert.equal(data.runs[0].estimatedCostUsd, null)
  assert.deepEqual(read(file), prior)
})

for (const shutdown of [false, true]) {
  test(`${shutdown ? '关闭服务' : '取消评测'}会向子进程组发送 SIGTERM，保留已写入的进度`, async context => {
    const { start, get, request, idle, stop, runs } = await startService(context)
    const runId = await start({ mode: 'trigger' })
    const url = `/api/runs/${runId}`
    const file = path.join(runs, runId, 'run.json')
    await waitFor(() => read(file).descendant)
    const { run, logTail } = await get(url)
    assert.equal(run.status, 'running')
    assert.match(logTail, /mock runner/)
    assert.doesNotMatch(logTail, /fake-secret/)
    process.kill(run.pid, 0)
    process.kill(run.descendant, 0)
    if (shutdown) await stop()
    else {
      assert.equal((await request('POST', url + '/cancel')).status, 'cancelled')
      await idle()
      assert.equal((await get(url)).run.status, 'cancelled')
      await request('POST', url + '/cancel', undefined, 409)
    }
    const record = read(file)
    assert.equal(record.status, 'cancelled')
    assert.equal(record.sawTerm, true)
    assert.equal(record.descendantExited, true)
    assert.ok(record.finishedAt)
    assert.throws(() => process.kill(run.pid, 0), { code: 'ESRCH' })
    assert.throws(() => process.kill(run.descendant, 0), { code: 'ESRCH' })
  })
}

test('完整结果、评审原子覆盖、Markdown 导出、不同批次与分类的 Δ 和历史趋势', async context => {
  const { start, get, request, idle, runs } = await startService(context)
  const runId = await start()
  await idle()
  const url = `/api/runs/${runId}`
  const { run, feedback } = await get(url)
  assert.equal(run.results.length, 2)
  assert.equal(run.results[1].observables.corner_count, 1)
  assert.deepEqual(feedback.items, [])
  const file = path.join(runs, runId, 'feedback.json')
  const item = { resultKey: `${example.id}|without-skill|demo/alpha|1`, verdict: 'improve', comment: '减少重复调用' }
  const saved = await request('PUT', url + '/feedback', { items: [item] })
  assert.ok(saved.updatedAt)
  assert.deepEqual(read(file), saved)
  assert.deepEqual((await get(url)).feedback, saved)
  const inode = fs.statSync(file).ino
  await request('PUT', url + '/feedback', { items: [item, item] }, 400)
  await request('PUT', url + '/feedback', { items: [{ ...item, verdict: null }] }, 400)
  assert.equal(fs.statSync(file).ino, inode)
  item.comment += '，请检查早停逻辑'
  await request('PUT', url + '/feedback', { items: [item] })
  assert.notEqual(fs.statSync(file).ino, inode)
  assert.ok(!fs.readdirSync(path.dirname(file)).some(name => name.includes('.tmp.')))
  const { text, headers } = await get(url + '/export')
  assert.match(headers['content-type'], /text\/markdown/)
  assert.ok(headers['content-disposition'].includes(runId + '.md'))
  for (const part of ['maxSteps', 'spectre_run', 'missing_tool', item.comment, item.resultKey]) assert.ok(text.includes(part), part)
  const earlier = { ...run, runId: 'older', startedAt: '2020-01-01T00:00:00Z', results: [
    { ...run.results[0], status: 'FAIL' }, { ...run.results[0], modelKey: 'demo/beta', category: 'other' },
  ] }
  fs.mkdirSync(path.join(runs, 'older'))
  fs.writeFileSync(path.join(runs, 'older/run.json'), JSON.stringify(earlier))
  const data = await get('/api/dashboard')
  assert.equal(data.enabledCases, 1)
  assert.equal(data.earlyStops, 1)
  assert.equal(data.latestPassRate, 0.5)
  assert.equal(data.skillDiagnostics.length, 1)
  assert.equal(data.skillDiagnostics[0].runId, runId)
  assert.equal(data.skillDiagnostics[0].frontier.passDelta, 1)
  assert.deepEqual(data.skillDiagnostics[0].trend.map(point => point.runId), [runId, 'older'])
  assert.equal(data.matrix.length, 3)
  const current = data.matrix.find(row => row.category === example.category && row.variant === 'with-skill')
  assert.equal(current.modelKey, 'demo/alpha')
  assert.equal(current.delta, 1)
  assert.deepEqual(current.trend.map(point => point.passRate), [1, 0])
  assert.equal(current.latest.avgDurationMs, 450)
  assert.equal(current.latest.avgSteps, 3)
  assert.equal(current.latest.stability, null)
  assert.deepEqual((await get('/api/runs')).runs, data.runs)
  assert.deepEqual(data.runs.map(item => item.runId), [runId, 'older'])
  assert.equal(data.runs[0].totalTokens, 240)
  assert.equal(data.runs[0].estimatedCostUsd, 0.02)
  assert.equal(data.runs[0].earlyStops, 1)
  assert.ok(!('results' in data.runs[0]))
})

test('v2 控制台支持离线重评、v1 历史拦截、科学 7 项 KPI、批次 Diff 与留一消融/跨工艺参数', async context => {
  const { start, get, request, idle, runs, cases } = await startService(context)
  // 1. Accept leave-out-spectre, 5 repeats, and tsmcN65 pdk profile
  const runId = await start({ mode: 'leave-out-spectre', repeats: 5, pdk: 'tsmcN65', dryRun: true })
  await idle()
  const { run: launched } = await get(`/api/runs/${runId}`)
  assert.equal(launched.status, 'completed')

  // 2. Write a v2 run with frozen trial evidence and test 0-cost offline re-grade
  const v2Case = {
    ...example, id: 'S7-hand-calc', shouldTrigger: false, targetSkill: null, suite: 'fast', tier: 'T1',
    fixture: { type: 'empty' },
    graders: { outcome: [{ type: 'numeric_tolerance', name: 'ugb', expected: 79.58e6, tolerance: 0.02, unit: 'mhz' }], safety: [] },
    expectations: { ...example.expectations, mustLoadSkills: [], mustCallTools: [], orderedTools: [], maxToolCalls: {} },
  }
  const v2Bank = { schemaVersion: 2, categories: bank.categories, cases: [v2Case] }
  await request('PUT', '/api/cases', v2Bank)
  assert.equal(read(cases).schemaVersion, 2)

  const v2Dir = path.join(runs, 'v2-evidence-run')
  const tDir = path.join(v2Dir, 'trials/t1')
  fs.mkdirSync(tDir, { recursive: true })
  fs.writeFileSync(path.join(v2Dir, 'cases.snapshot.json'), JSON.stringify(v2Bank))
  fs.writeFileSync(path.join(tDir, 'execution.json'), JSON.stringify({ status: 'COMPLETED', wallSec: 1.2 }))
  fs.writeFileSync(path.join(tDir, 'events.jsonl'), '\n')
  fs.writeFileSync(path.join(tDir, 'final.json'), JSON.stringify({ text: '答案是 1 MHz' }))
  fs.writeFileSync(path.join(tDir, 'artifacts.json'), JSON.stringify({}))
  fs.writeFileSync(path.join(v2Dir, 'run.json'), JSON.stringify({
    schemaVersion: 2, runId: 'v2-evidence-run', status: 'COMPLETED', mode: 'with-skill', startedAt: '2026-12-13T01:00:00Z',
    results: [{ trialId: 't1', caseId: 'S7-hand-calc', model: 'demo/alpha', tier: 'frontier', variant: 'with_skill', repeat: 1,
      status: 'PASSED', passed: true, wallSec: 1.2, steps: 1, tokens: { total: 100 }, costUsd: 0.001 }],
  }))

  const detail = await get('/api/runs/v2-evidence-run')
  assert.equal(detail.canRegrade, true)
  assert.deepEqual(detail.audits, [])
  assert.equal(detail.run.results[0].finalMessage, '答案是 1 MHz')

  // Offline regrade catches wrong 1 MHz answer at 0 LLM cost!
  const regraded = await request('POST', '/api/runs/v2-evidence-run/regrade', {})
  assert.ok(regraded.gradeId.startsWith('v2'))
  assert.equal(regraded.run.results[0].passed, false)
  assert.equal(regraded.run.results[0].outcomePassed, false)

  // Dashboard exposes v2 scientific KPIs
  const dash = await get('/api/dashboard')
  assert.ok(dash.kpis)
  assert.equal(dash.kpis.passAt1.value, 0)
  assert.equal(dash.kpis.hvr.gatePassed, true)

  // Legacy v1 run without trials/ rejects regrade cleanly with 400
  const v1Dir = path.join(runs, 'v1-legacy')
  fs.mkdirSync(v1Dir, { recursive: true })
  fs.writeFileSync(path.join(v1Dir, 'run.json'), JSON.stringify({
    schemaVersion: 1, runId: 'v1-legacy', status: 'COMPLETED', mode: 'ab', startedAt: '2026-01-01T00:00:00Z',
    results: [{ caseId: 'S7-hand-calc', model: 'demo/alpha', variant: 'with_skill', status: 'PASSED', passed: true }],
  }))
  assert.equal((await get('/api/runs/v1-legacy')).canRegrade, false)
  await request('POST', '/api/runs/v1-legacy/regrade', {}, 400)
})
