import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { userInfo } from 'node:os'

const [phase, ...args] = process.argv.slice(2)
const testKey = name => 'mock-acceptance-' + name
if (phase === 'mock') {
  const [portFile, ...users] = args
  const keys = new Set(users.map(user => 'Bearer ' + testKey(user)))
  const server = createServer((req, res) => {
    const models = req.url === '/v1/models'
    const balance = req.url === '/api/v1/balances/current'
    res.setHeader('content-type', 'application/json')
    if (req.method !== 'GET' || !keys.has(req.headers.authorization) || !(models || balance)) {
      res.writeHead(403).end('{}')
      return
    }
    const data = models ? [{ id: 'novalab-test' }] : {
      balance: 248.6, available_credits: 2486000, credit_rate: 10000, currency: 'CNY', symbol: '¥', status: 'active',
    }
    res.end(JSON.stringify({ data }))
  })
  server.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(server.address().port)))
} else {
  const [cli, ...users] = args
  const user = userInfo().username
  const login = new URL(execFileSync(cli, ['url'], { encoding: 'utf8' }).trim())
  const origin = login.origin
  const request = (url, init = {}) => fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000), ...init })
  const session = await request(login)
  const cookie = session.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  assert.ok(cookie, 'DSH owner sign-in')
  const get = async path => {
    const res = await request(origin + path, { headers: { cookie } })
    assert.equal(res.status, 200, path)
    return res.text()
  }
  const post = async (path, data = {}, status = 200) => {
    const res = await request(origin + path, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify(data) })
    assert.equal(res.status, status, path)
    return res.json()
  }
  const account = (name, ...params) => post('/novosense-account-admin/api/' + name, ...params)
  const state = (await account('getStatus')).data
  assert.equal(state.userId, user)
  assert.equal(state.isAdmin, user === users[0])
  assert.equal(state.fastHubUrl, process.env.NOVOSENSE_FASTHUB_URL)
  if (phase === 'bind') {
    const html = await get('/')
    assert.match(html, /<title>纳芯智研 · NovaLab<\/title>/u)
    for (const [scheme, icon] of [['light', 'favicon.svg'], ['dark', 'favicon-dark.svg']]) {
      const path = '/novosense-brand/' + icon
      assert.ok(html.includes('href="' + path + '" media="(prefers-color-scheme: ' + scheme + ')"'))
      assert.match(await get(path), /<svg/)
    }
    assert.match(await get('/favicon.svg'), /<svg/)
    assert.equal(state.bound, false)
    assert.equal((await account('verifyAndBind', { apiKey: testKey(user) })).data.ok, true)
    const fbStatus = (await post('/api/novosense-feedback/getStatus')).data
    assert.equal(fbStatus.username, user)
    assert.equal(fbStatus.isAdmin, state.isAdmin)
    assert.equal(fbStatus.configured, true)
    if (!state.isAdmin) {
      const denied = await post('/api/novosense-feedback/admin/list', {}, 403)
      assert.equal(denied.error.code, 'errForbidden')
      const created = await post('/api/novosense-feedback/submit', {
        type: 'bug_direct',
        category: 'eda_sim',
        title: 'Spectre Monte Carlo 启动异常',
        body: '扫角阶段子进程退出码 134，请求排查环境配置。',
      })
      assert.equal(created.ok, true)
      assert.equal(created.data.ticket.reporter, user)
    }
  } else {
    assert.equal(state.bound, true)
    assert.equal(state.keyTail, testKey(user).slice(-4))
    const overview = await account('getCompanyOverview', {}, state.isAdmin ? 200 : 403)
    if (state.isAdmin) {
      assert.deepEqual(overview.data.members.map(m => m.userId).sort(), [...users].sort())
      assert.ok(overview.data.members.every(m => m.bound && m.displayName && Number.isFinite(m.totalTokens) && Number.isFinite(m.activeMinutes)))
    } else assert.equal(overview.error.code, 'forbidden')
    console.log(user + (state.isAdmin ? ' 总览成员 ' + users.join(', ') : ' 总览 HTTP 403'))
  }
  const result = await post('/api/dsh-context/balance')
  assert.equal(result.value.formatted, '¥ 248.60')
  assert.equal(result.value.status, 'active')
  assert.equal(result.value.balanceUrl, state.fastHubUrl + '/balance')
  console.log('PASS：' + user + ' ' + phase + '，速石余额 ' + result.value.formatted)
}
