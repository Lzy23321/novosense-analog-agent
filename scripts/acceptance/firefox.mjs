// Run inside the acceptance worker, with its fresh HOME, mock and authenticated DSH.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { userInfo } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

const [base, output, ...users] = process.argv.slice(2)
const binary = join(base, 'runtime/firefox/firefox')
const manifest = await readFile(join(base, 'manifest/versions.lock.yaml'), 'utf8')
const versions = [...manifest.matchAll(/^firefox: "([^"\n]+)"$/gm)]
assert.equal(versions.length, 1, '交付清单必须声明唯一的 Firefox 版本')
const release = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 30000 }).trim()
assert.equal(release, `Mozilla Firefox ${versions[0][1]}`)
const profile = await mkdtemp(join(process.env.TMPDIR || '/tmp', 'novalab-firefox-'))
await mkdir(output, { recursive: true })
const project = 'NovaLab-acceptance'
await mkdir(join(process.env.HOME, project))
const browser = spawn(binary, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0', 'about:blank'], {
  stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, XDG_RUNTIME_DIR: profile },
})
const exited = once(browser, 'exit')
let socket
try {
  let startup = ''
  browser.stderr.setEncoding('utf8')
  browser.stderr.on('data', chunk => { startup = (startup + chunk).slice(-16000) })
  async function until(description, read, ms = 12000) {
    const end = Date.now() + ms
    do {
      const result = await read()
      if (result) return result
      await delay(80)
    } while (Date.now() < end)
    const visible = socket && description !== 'Firefox WebDriver BiDi'
      ? await evaluate('document.body.innerText.slice(0, 900)') : ''
    throw new Error('等待超时：' + description + '\n' + visible)
  }
  const endpoint = await until('Firefox WebDriver BiDi', () => startup.match(/WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)/)?.[1])
  socket = new WebSocket(endpoint + '/session')
  await once(socket, 'open', { signal: AbortSignal.timeout(8000) })
  let nextId = 0
  const pending = new Map(), errors = [], external = new Set()
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data)
    if (pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id)
      if (m.error) reject(new Error(m.error + ': ' + m.message))
      else resolve(m.result)
    } else if (m.method === 'log.entryAdded' && m.params.level === 'error') {
      errors.push((m.params.text || m.params.type).replace(/token=[^\s&]+/g, 'token=…'))
    } else if (m.method === 'network.beforeRequestSent' && /^https?:/.test(m.params.request.url)) {
      const url = new URL(m.params.request.url)
      if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') external.add(url.origin)
    }
  }
  async function call(method, params) {
    const id = ++nextId
    let timer
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Firefox timeout: ' + method)), 15000)
        pending.set(id, { resolve, reject })
        socket.send(JSON.stringify({ id, method, params }))
      })
    } finally { clearTimeout(timer); pending.delete(id) }
  }
  await call('session.new', { capabilities: { alwaysMatch: {} } })
  const { contexts: [{ context }] } = await call('browsingContext.getTree', {})
  await call('session.subscribe', { events: ['log.entryAdded', 'network.beforeRequestSent'] })
  const viewport = (width, height) => call('browsingContext.setViewport', { context, viewport: { width, height }, devicePixelRatio: 1 })
  const screenshot = async name => {
    // Capture the settled workspace after the transient notices and panel slides.
    await until('启动提示收起', () => evaluate('!document.body.innerText.includes("无法创建默认工作区")'))
    await delay(450)
    const { data } = await call('browsingContext.captureScreenshot', { context, origin: 'viewport' })
    await writeFile(join(output, name + '.png'), Buffer.from(data, 'base64'))
    if (process.env.NOVOSENSE_ACCEPT_SCREENSHOT_DIR) {
      await mkdir(process.env.NOVOSENSE_ACCEPT_SCREENSHOT_DIR, { recursive: true })
      await writeFile(join(process.env.NOVOSENSE_ACCEPT_SCREENSHOT_DIR, name + '.png'), Buffer.from(data, 'base64'))
    }
  }
  async function evaluate(expression) {
    const result = await call('script.evaluate', { target: { context }, expression: 'JSON.stringify(' + expression + ')', awaitPromise: false })
    if (result.type === 'exception') throw new Error(result.exceptionDetails.text)
    return result.result.value === undefined ? null : JSON.parse(result.result.value)
  }
  const visibleText = text => until(text, () => evaluate('document.body.innerText.includes(' + JSON.stringify(text) + ')'))
  const pointer = (x, y) => call('input.performActions', { context, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
    actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] })
  async function click(selector, label) {
    const point = await until(label || selector, () => evaluate(`(() => {
      const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})]
      for (const el of nodes) {
        if (!el.offsetWidth || el.disabled || (${JSON.stringify(label ?? '')} && el.innerText.trim() !== ${JSON.stringify(label ?? '')})) continue
        el.scrollIntoView({block:'nearest',inline:'nearest'})
        const r = el.getBoundingClientRect(), x = Math.floor(r.x + r.width / 2), y = Math.floor(r.y + r.height / 2)
        if (el.contains(document.elementFromPoint(x,y))) return [x,y]
      }
      return null
    })()`))
    await pointer(...point)
  }
  const button = label => click('button,[role="menuitem"]', label)
  const textInput = value => call('input.performActions', { context, actions: [{ type: 'key', id: 'keyboard',
    actions: [...value].flatMap(value => [{ type: 'keyDown', value }, { type: 'keyUp', value }]) }] })
  const widthCheck = async selector => {
    // Resizing animates the DSH sidebar before the panel takes its final width.
    await until('布局稳定且无横向溢出 ' + selector, async () => {
      const dims = await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});return [innerWidth,document.documentElement.scrollWidth,e.clientWidth,e.scrollWidth]})()`)
      return dims[0] === dims[1] && dims[2] > 0 && dims[3] <= dims[2] + 1
    }, 3000)
  }
  const login = execFileSync(join(base, 'bin/novosense-dsh'), ['url'], { encoding: 'utf8' }).trim()
  await viewport(1440, 900)
  await call('browsingContext.navigate', { context, url: login, wait: 'complete' })
  await visibleText('绑定 API Key')
  await widthCheck('.naa-dialog')
  await viewport(390, 844)
  await widthCheck('.naa-dialog')
  await screenshot('onboarding-390')
  await click('#naa-key')
  await textInput('mock-acceptance-' + userInfo().username)
  await button('验证并进入')
  await visibleText('API Key 已绑定')
  await viewport(1440, 900)
  if (await evaluate('[...document.querySelectorAll("button")].some(b => b.innerText === "继续")')) await button('继续')
  await call('browsingContext.reload', { context, wait: 'complete' })
  await visibleText('全公司用量')
  assert.equal(await evaluate('document.title'), '纳芯智研 · NovaLab')
  assert.equal(await evaluate('!!document.querySelector(".naa-dialog[open],canvas[data-home-whale]")'), false)
  const art = await evaluate('[...document.images].filter(i=>i.offsetWidth && i.complete && i.naturalWidth && i.src.startsWith("data:image/svg")).map(i=>decodeURIComponent(i.src))')
  for (const box of ['0 0 24 24', '0 0 92 24', '0 0 48 48']) assert.ok(art.some(svg => svg.includes('viewBox="' + box + '"') && svg.includes('NovaLab')), box)
  if (await evaluate('[...document.querySelectorAll("button")].some(b => b.innerText === "继续")')) await button('继续')
  await visibleText('探寻未见之微')
  assert.equal(await evaluate('document.body.innerText.includes("探索未至之境") || document.body.innerText.includes("预览版")'), false)
  await screenshot('home-light')
  const readManifest = async file => JSON.parse(await readFile(join(base, 'plugins-offline', file), 'utf8'))
  const { plugins, count } = await readManifest('plugins.json')
  const { plugins: installed } = await readManifest('installed-manifest.json')
  const names = ['dsh-better-sidebar', 'dsh-context', 'novosense-design-library', 'novosense-sim', 'novosense-skill-hub']
  assert.equal(count, 5)
  assert.deepEqual(plugins.map(p => p.name).sort(), names)
  assert.deepEqual(installed.map(p => p.name).sort(), [...names, 'dshmarket', 'novosense-account-admin', 'novosense-brand'].sort())
  for (const { description } of plugins) assert.match(description.zh, /\p{Script=Han}/u)
  await button('插件市场')
  await visibleText('发现适用于 纳芯智研 · NovaLab 的离线插件')
  await click('button,[role="tab"]', '发现')
  await visibleText(`全部 (${count})`)
  const cards = await until(`发现页的 ${count} 张中文插件卡片`, async () => {
    const visible = await evaluate(`[...document.querySelectorAll('div[class$="_card"]')].filter(el => el.offsetWidth)
      .map(el => ({ name: el.querySelector('button[title]')?.title, text: el.innerText }))`)
    return visible.length && plugins.every(p => visible.some(card => card.name === p.name && card.text.includes(p.description.zh))) && visible
  })
  assert.deepEqual(cards.map(card => card.name).sort(), names)
  assert.doesNotMatch(await evaluate('document.body.innerText'), /没能加载|没有可用的插件|novosense-brand|novosense-account-admin|dshmarket|DeepSeek Harness|dsh-market|v1\.86\.0/)
  await screenshot('market-light')
  await click('button,[role="tab"]', `已安装 (${count})`)
  await visibleText('更新检查')
  const marketInstalledText = await evaluate('document.body.innerText')
  for (const visible of names) assert.ok(marketInstalledText.includes(visible), '插件市场已安装页缺少：' + visible)
  assert.doesNotMatch(marketInstalledText, /novosense-brand|novosense-account-admin|dshmarket/)
  await button('插件')
  for (const { description } of plugins) await visibleText(description.zh)
  const hiddenInstalled = installed.filter(p => !names.includes(p.name))
  assert.equal(hiddenInstalled.length, 3)
  const installedPageText = await evaluate('document.body.innerText')
  for (const hidden of hiddenInstalled) {
    assert.equal(installedPageText.includes(hidden.description.zh), false, '核心底座插件不应出现在已安装插件列表中：' + hidden.name)
  }
  await screenshot('plugins-light')
  await call('browsingContext.navigate', { context, url: login, wait: 'complete' })
  await visibleText('探寻未见之微')
  await until('工作区或输入栏就绪', () => evaluate(`!!document.querySelector('button[aria-label="引用电路"]') || document.body.innerText.includes('选择一个工作区开始')`))
  if (!await evaluate(`!!document.querySelector('button[aria-label="引用电路"]')`)) {
    await click('button[aria-label="选择工作区"]')
    await button(project)
    await button('打开')
  }
  await visibleText('引用电路')
  await visibleText('创建 Skill')
  await until('新会话默认选中公司 fastHub Chat 的 DeepSeek V4 Pro', () => evaluate(
    `!!document.querySelector('button[aria-label^="选择模型"] [data-provider-id="novosense-fasthub-chat"][data-model-id="deepseek/deepseek-v4-pro"]')?.getClientRects().length`))
  await click('button[aria-label="打开右侧边栏"]')
  await button('设计库\n浏览 Virtuoso 设计库、Cell 与 View，并快速引用到对话')
  await visibleText('工程设计库')
  await screenshot('design-sidebar')
  await until('打开右侧主栏新建标签页', () => evaluate(`(() => {
    const btns = [...document.querySelectorAll('button[title="新建标签页"], button[aria-label="新建标签页"]')].filter(b => b.offsetWidth)
    const btn = btns.find(b => b.getBoundingClientRect().left > window.innerWidth * 0.45) || btns[0]
    if (!btn) return false
    btn.click()
    return true
  })()`))
  await until('打开技能中心标签页', () => evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find(el => el.offsetWidth && el.innerText.includes('技能中心'))
    if (!btn) return false
    btn.click()
    return true
  })()`))
  await visibleText('默认对 AI 可见')
  await visibleText('ns skill creator lite')
  await visibleText('ns skill creator')
  await screenshot('skill-hub-light')
  await click('button[aria-label="创建 Skill"]')
  await until('点击创建 Skill 插入引导句', () => evaluate(`document.body.innerText.includes('/ns-skill-creator-lite')`))
  if (users.length >= 2) {
    await until('审核台标签页', () => evaluate(`(() => {
      const btn = [...document.querySelectorAll('.nsh-panel [role="tab"]')].find(el => el.innerText.includes('审核台'))
      if (!btn) return false
      btn.click()
      return true
    })()`))
    await visibleText('ns bandgap cold start')
    await until('打开审核详情', () => evaluate(`(() => {
      const btn = [...document.querySelectorAll('.nsh-list button')].find(el => el.innerText.includes('ns bandgap cold start'))
      if (!btn) return false
      btn.click()
      return true
    })()`))
    await visibleText('/ns-bandgap-cold-start')
    await screenshot('skill-hub-review-light')
    await click('.nsh-govern button.nsh-primary')
    await until('审核发布完成', () => evaluate(`!document.querySelector('.nsh-govern button.nsh-primary')`))
    await until('切回公司共享查看收录', () => evaluate(`(() => {
      const btn = [...document.querySelectorAll('.nsh-panel [role="tab"]')].find(el => el.innerText.includes('公司共享'))
      if (!btn) return false
      btn.click()
      return true
    })()`))
    await visibleText('ns bandgap cold start')
    await screenshot('skill-hub-published-light')
  }
  await button('上下文洞察')
  await visibleText('¥ 248.60')
  async function balance() {
    const text = await evaluate('document.querySelector(".lc-bal")?.innerText')
    for (const label of ['速石余额', '¥ 248.60', '正常', '刷新', '更换 Key', '速石明细 ↗']) assert.ok(text.includes(label), label)
    assert.equal(await evaluate('document.querySelector(".lc-bal a").href'), process.env.NOVOSENSE_FASTHUB_URL + '/balance')
  }
  await balance()
  await click('.lc-bal button','刷新')
  await until('余额刷新完成', () => evaluate('!document.querySelector(".lc-bal button").disabled'))
  await screenshot('balance-light')
  await click('.lc-bal button','更换 Key')
  await visibleText('更换 API Key')
  await button('稍后配置')
  await button('全公司用量')
  for (const user of users) await visibleText(user)
  const rows = await evaluate('[...document.querySelectorAll(".naa-row")].map(r=>[...r.cells].map(c=>c.innerText.trim()))')
  for (const user of users) {
    const row = rows.find(r=>r[0] === user)
    assert.ok(row && row[1] && row[2] === '已绑定' && row[4] === '0' && row[5].includes('分钟'), user + ' 用量记录')
  }
  await screenshot('company-light')
  await click('button[aria-label="账号菜单"]')
  await button('设置')
  await button('深色')
  await button('关闭')
  await until('深色主题', () => evaluate('getComputedStyle(document.body).colorScheme === "dark"'))
  await viewport(390,844)
  await widthCheck('.naa-page')
  await screenshot('company-dark-390')
  await viewport(1440,900)
  await button('上下文洞察')
  await visibleText('¥ 248.60')
  await viewport(390,844)
  await widthCheck('.lc-bal')
  await balance()
  await screenshot('balance-dark-390')
  await click('.lc-bal button','更换 Key')
  await visibleText('更换 API Key')
  await widthCheck('.naa-dialog')
  await screenshot('rebind-dark-390')
  await button('稍后配置')
  await viewport(1440, 900)
  await call('browsingContext.navigate', { context, url: login, wait: 'complete' })
  await visibleText('创建 Skill')
  if (!await evaluate(`!!document.querySelector('.nsh-panel')`)) {
    const toggle = await evaluate(`!!document.querySelector('button[aria-label="打开右侧边栏"]')`)
    if (toggle) await click('button[aria-label="打开右侧边栏"]')
    await until('切换到技能中心', () => evaluate(`(() => {
      if (document.querySelector('.nsh-panel')) return true
      const tab = [...document.querySelectorAll('button')].find(el => el.offsetWidth && el.innerText.includes('技能中心'))
      if (tab) { tab.click(); return true }
      const adds = [...document.querySelectorAll('button[title="新建标签页"], button[aria-label="新建标签页"]')].filter(b => b.offsetWidth)
      const add = adds.find(b => b.getBoundingClientRect().left > window.innerWidth * 0.45) || adds[0]
      if (add) add.click()
      return false
    })()`))
  }
  await visibleText('默认对 AI 可见')
  await viewport(390, 844)
  await widthCheck('.nsh-panel')
  await screenshot('skill-hub-dark-390')
  assert.deepEqual(errors, [], 'Firefox 控制台错误')
  assert.deepEqual([...external], [], '页面尝试外联')
  console.log(`PASS：${release} 品牌与双主题、首次绑定、fastHub 默认模型、刷新、换绑弹窗、侧栏设计库、${cards.length} 张离线市场卡片与 ${names.length} 个可见已装插件、技能中心双分区/审核台/创建 Skill 按钮（隐藏 ${hiddenInstalled.length} 个核心底座插件）、全公司用量；390px 无横向溢出，控制台错误 0，页面外联 0`)
  await call('session.end', {})
} finally {
  socket?.close()
  if (browser.exitCode === null && browser.signalCode === null) {
    browser.kill('SIGTERM')
    const force = setTimeout(() => browser.kill('SIGKILL'), 5000)
    try { await exited } finally { clearTimeout(force) }
  }
  await rm(profile, { recursive: true, force: true })
}
