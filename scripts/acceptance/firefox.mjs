// Run inside the acceptance worker, with its fresh HOME, mock and authenticated DSH.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { constants, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { userInfo } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export const CANVAS_RIGHT_GUIDE_ENTRY_SELECTOR =
  '[data-sidebar-right-guide] [data-sidebar-right-guide-entry="novosense-analog-canvas"] > button'
export const GUIDE_MORE_SELECTOR = '[data-sidebar-right-guide] [data-guide-more]'
export const SIDEBAR_SETTINGS_SELECTOR = '[data-sidebar-settings]'
export const CANVAS_SETTINGS_TAB_ROW_SELECTOR = '[data-sidebar-settings] [data-settings-row="tab:novosense-analog-canvas"]'
export const SIDEBAR_SETTINGS_TABS_SELECTOR = '[data-sidebar-settings] [role="tab"], [data-sidebar-settings] button'
export const SIDEBAR_SETTINGS_GROUP_SELECT_SELECTOR = '[data-sidebar-settings] button[aria-label="设置分组"]'

export function selectCanvasRightGuideButton(root) {
  const target = root?.querySelector?.(CANVAS_RIGHT_GUIDE_ENTRY_SELECTOR) ?? null
  if (!target || !target.offsetWidth || target.disabled) return null
  return target
}

export function hasRegisteredCanvasTab(root) {
  if (!root || typeof root.querySelector !== 'function') return false
  const row = root.querySelector(CANVAS_SETTINGS_TAB_ROW_SELECTOR)
    ?? root.querySelector('[data-settings-row="tab:novosense-analog-canvas"]')
  if (!row || !row.offsetWidth) return false
  const text = row.innerText ?? row.textContent ?? ''
  return text.includes('模拟电路画布')
}

async function archive(staging, destination, gitSha, exitCode, ...accounts) {
  const sessions = []
  const flag = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  for (const username of accounts) {
    const directory = join(staging, 'firefox-' + username)
    let session
    try {
      session = JSON.parse(await readFile(join(directory, 'session.json'), { flag, encoding: 'utf8' }))
    } catch (error) {
      if (error.code !== 'ENOENT' || exitCode === '0') throw error
      session = { username, status: 'NOT_COMPLETED', screenshots: [] }
    }
    assert.equal(session.username, username)
    if (exitCode === '0') {
      assert.equal(session.status, 'PASS')
      assert.ok(session.screenshots.length, username + ' 未生成 Firefox 截图')
    }
    for (const file of session.screenshots) {
      assert.match(file, /^[a-z0-9-]+\.png$/, '无效的 Firefox 截图文件名')
      const image = await readFile(join(directory, file), { flag })
      await writeFile(join(destination, file), image, { flag: 'wx', mode: 0o644 })
    }
    sessions.push(session)
  }
  const summary = { gitSha, finishedAt: new Date().toISOString(), status: exitCode === '0' ? 'PASS' : 'FAIL', sessions }
  await writeFile(join(destination, 'report.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx', mode: 0o644 })
}

async function main() {
if (process.argv[2] === '--archive') {
  await archive(...process.argv.slice(3))
  process.exit(0)
}

const [base, output, ...users] = process.argv.slice(2)
const username = userInfo().username
const admin = username === users[0]
const esr140 = process.env.NOVOSENSE_ACCEPT_ESR140
const binary = esr140 || join(base, 'runtime/firefox/firefox')
const release = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 30000 }).trim()
if (esr140) {
  assert.match(release, /^Mozilla Firefox 140(?:\.\d+)+esr$/i, '--firefox-esr140 必须指向 Firefox ESR 140')
} else {
  const manifest = await readFile(join(base, 'manifest/versions.lock.yaml'), 'utf8')
  const versions = [...manifest.matchAll(/^firefox: "([^"\n]+)"$/gm)]
  assert.equal(versions.length, 1, '交付清单必须声明唯一的 Firefox 版本')
  assert.equal(release, `Mozilla Firefox ${versions[0][1]}`)
}
const report = { username, role: admin ? 'admin' : 'member', release, status: 'FAIL', focus: [], screenshots: [] }
await mkdir(output, { recursive: true })
const project = 'NovaLab-acceptance'
const workspace = join(process.env.HOME, project)
await mkdir(workspace)
if (admin) {
  await mkdir(join(workspace, 'demo'))
  await writeFile(join(workspace, 'cds.lib'), 'DEFINE demo ./demo\n')
}
const profile = await mkdtemp(join(process.env.TMPDIR || '/tmp', 'novalab-firefox-'))
const browser = spawn(binary, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0', 'about:blank#focus-content'], {
  stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, XDG_RUNTIME_DIR: profile },
})
const exited = once(browser, 'exit')
let socket
const errors = [], external = new Set()
try {
  await verifyBrowser()
  assert.deepEqual(errors, [], 'Firefox 控制台错误')
  assert.deepEqual([...external], [], '页面尝试外联')
  report.status = 'PASS'
  console.log(`PASS：${username} ${release}，${admin ? '管理员双主题、390px 窄屏和输入框聚焦' : '普通同事无管理入口，管理 API 拒绝访问'}，控制台错误 0，页面外联 0`)
} catch (error) {
  report.error = error.message.split('\n')[0].replace(/(token|ticket)=[^\s&]+/g, '$1=…')
  throw error
} finally {
  socket?.close()
  if (browser.exitCode === null && browser.signalCode === null) {
    browser.kill('SIGTERM')
    const force = setTimeout(() => browser.kill('SIGKILL'), 5000)
    try { await exited } finally { clearTimeout(force) }
  }
  await rm(profile, { recursive: true, force: true })
  report.consoleErrors = errors.length
  report.externalOrigins = external.size
  await writeFile(join(output, 'session.json'), JSON.stringify(report))
}

async function verifyBrowser() {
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
  const pending = new Map()
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data)
    if (pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id)
      if (m.error) reject(new Error(m.error + ': ' + m.message))
      else resolve(m.result)
    } else if (m.method === 'log.entryAdded' && (m.params.level === 'error' || /slot entry crashed/i.test(m.params.text))) {
      errors.push((m.params.text || m.params.type).replace(/(token|ticket)=[^\s&]+/g, '$1=…'))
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
    report.screenshots.push(name + '.png')
  }
  async function evaluate(expression, targetContext = context) {
    const result = await call('script.evaluate', { target: { context: targetContext }, expression: `Promise.resolve(${expression}).then(value => JSON.stringify(value))`, awaitPromise: true })
    if (result.type === 'exception') throw new Error(result.exceptionDetails.text)
    return result.result.value === undefined ? null : JSON.parse(result.result.value)
  }
  const visibleText = text => until(text, () => evaluate('document.body.innerText.includes(' + JSON.stringify(text) + ')'))
  const pointer = (x, y) => call('input.performActions', { context, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
    actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] })
  async function click(selector, label) {
    const locate = () => evaluate(`(() => {
      const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})]
      for (const el of nodes) {
        if (!el.offsetWidth || el.disabled || (${JSON.stringify(label ?? '')} && el.innerText.trim() !== ${JSON.stringify(label ?? '')})) continue
        el.scrollIntoView({block:'nearest',inline:'nearest'})
        const r = el.getBoundingClientRect(), x = Math.floor(r.x + r.width / 2), y = Math.floor(r.y + r.height / 2)
        if (el.contains(document.elementFromPoint(x,y))) return [x,y]
      }
      return null
    })()`)
    let previous
    const point = await until(label || selector, async () => {
      const current = await locate()
      if (current && current[0] === previous?.[0] && current[1] === previous[1]) return current
      previous = current
    })
    await pointer(...point)
  }
  const button = label => click('button,[role="menuitem"]', label)
  async function focusInput(selector) {
    await click(selector)
    const style = await until('输入框实际进入 :focus-visible ' + selector, () => evaluate(`(() => {
      const input = document.activeElement
      if (!document.hasFocus() || !input.matches(${JSON.stringify(selector + ':focus-visible')}) || !input.getClientRects().length) return null
      const { outlineStyle, outlineWidth } = getComputedStyle(input)
      return { outlineStyle, outlineWidth, width: innerWidth, theme: getComputedStyle(document.body).colorScheme }
    })()`))
    report.focus.push({ selector, ...style })
    assert.ok(style.outlineStyle === 'none' || style.outlineWidth === '0px',
      `${selector} 聚焦时出现外扩轮廓：${style.outlineWidth} ${style.outlineStyle}，请改用圆角边框高亮`)
  }
  const textInput = value => call('input.performActions', { context, actions: [{ type: 'key', id: 'keyboard',
    actions: [...value].flatMap(value => [{ type: 'keyDown', value }, { type: 'keyUp', value }]) }] })
  const widthCheck = async selector => {
    // Resizing animates the DSH sidebar before the panel takes its final width.
    await until('布局稳定且无横向溢出 ' + selector, async () => {
      const dims = await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});return [innerWidth,document.documentElement.scrollWidth,e.clientWidth,e.scrollWidth]})()`)
      return dims[1] <= dims[0] && dims[2] > 0 && dims[3] <= dims[2] + 1
    }, 3000)
  }
  const cli = existsSync(join(base, 'bin/novalab')) ? join(base, 'bin/novalab') : join(base, 'bin/novosense-dsh')
  const login = execFileSync(cli, ['url'], { encoding: 'utf8' }).trim()
  const skillHub = '技能中心\n管理公司、项目与个人 Skill，支持单条启停、提报审核与一键引用'
  async function openRightSidebarGuide() {
    const hasGuide = await evaluate(`!!document.querySelector(${JSON.stringify(CANVAS_RIGHT_GUIDE_ENTRY_SELECTOR)})?.offsetWidth`)
    if (hasGuide) return
    const hasStartTab = await evaluate(`[...document.querySelectorAll('[role="tab"]')].some(el => el.offsetWidth && el.innerText.trim() === '开始')`)
    if (hasStartTab) {
      await click('[role="tab"]', '开始')
    } else {
      await click('button[aria-label="新标签页"]')
    }
  }
  async function canvasSmoke(theme) {
    await viewport(1440, 900)
    await openRightSidebarGuide()
    await until('右侧边栏开始页的模拟电路画布卡片', () => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(CANVAS_RIGHT_GUIDE_ENTRY_SELECTOR)})
      return !!(el && el.offsetWidth && !el.disabled)
    })()`))
    await click(GUIDE_MORE_SELECTOR)
    await click('[role="menuitem"]', '侧边栏设置')
    await until('侧边栏设置面板', () => evaluate(`!!document.querySelector(${JSON.stringify(SIDEBAR_SETTINGS_SELECTOR)})?.offsetWidth`))
    const hasTabsRail = await evaluate(`
      [...document.querySelectorAll(${JSON.stringify(SIDEBAR_SETTINGS_TABS_SELECTOR)})]
        .some(el => el.offsetWidth && !el.disabled && el.innerText.trim() === '标签页')
    `)
    if (hasTabsRail) {
      await click(SIDEBAR_SETTINGS_TABS_SELECTOR, '标签页')
    } else {
      await click(SIDEBAR_SETTINGS_GROUP_SELECT_SELECTOR)
      await click('[role="menuitem"]', '标签页')
    }
    await until('侧边栏设置「标签页」包含模拟电路画布（tab:novosense-analog-canvas）', () => evaluate(`(() => {
      const row = document.querySelector(${JSON.stringify(CANVAS_SETTINGS_TAB_ROW_SELECTOR)})
      return !!(row && row.offsetWidth && (row.innerText || '').includes('模拟电路画布'))
    })()`))
    await openRightSidebarGuide()
    await click(CANVAS_RIGHT_GUIDE_ENTRY_SELECTOR)
    const editor = await until('Analog Canvas 离线编辑器', async () => {
      const origin = await evaluate(`(() => {
        const frame = document.querySelector('.ns-canvas-panel iframe.ns-canvas-frame')
        return frame?.offsetWidth && frame.offsetHeight && new URL(frame.src).origin
      })()`)
      if (!origin) return false
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
      const { contexts } = await call('browsingContext.getTree', { root: context, maxDepth: 1 })
      return contexts[0].children?.find(child => child.url.startsWith(origin + '/editor?'))?.context
    }, 20000)
    for (const width of [1440, 390]) {
      if (width === 390) await viewport(390, 844)
      await widthCheck('.ns-canvas-panel')
      await until(`Analog Canvas ${theme} ${width}px`, async () => {
        const ready = await evaluate(`!!document.querySelector('#root main.app-shell')?.offsetHeight &&
          document.documentElement.classList.contains('light') === ${theme === 'light'} &&
          document.documentElement.scrollWidth <= innerWidth`, editor)
        const editorClean = await evaluate(`!document.querySelector('dialog[open]') &&
          !/Presented by|TokenZhang|Local projects|Desktop preview/i.test(document.body.innerText) &&
          document.body.innerText.includes('File') && document.body.innerText.includes('Edit Circuit Info')`, editor)
        return ready && editorClean && await evaluate(`innerWidth === ${width} && getComputedStyle(document.body).colorScheme === '${theme}' &&
          !!document.querySelector('.ns-canvas-status-path')?.offsetWidth &&
          !!document.querySelector('.ns-canvas-frame')?.offsetHeight`)
      })
      assert.doesNotMatch(await evaluate('document.body.innerText'), /slot entry crashed/i)
      assert.equal(await evaluate(`!!document.querySelector('.ns-canvas-panel [role="alert"]')`), false)
      await screenshot(`${admin ? '' : 'member-'}analog-canvas-${theme}${width === 390 ? '-390' : ''}`)
    }
  }
  async function openWorkspace() {
    await until('工作区或输入栏就绪', () => evaluate(`!!document.querySelector('button[aria-label="引用电路"]') || document.body.innerText.includes('选择一个工作区开始')`))
    if (!await evaluate(`!!document.querySelector('button[aria-label="引用电路"]')`)) {
      await click('button[aria-label="选择工作区"]')
      await button(project)
      await button('打开')
    }
    await visibleText('引用电路')
    await visibleText('创建 Skill')
    await until('输入框右下角 bug 按钮可见', () => evaluate(`!!document.querySelector(${JSON.stringify('button.nfb-composer-bug[aria-label="提交 BUG (/feedback)"]')})?.offsetWidth`))
    assert.equal(await evaluate("document.querySelectorAll('[data-testid=ns-polish-prompt],.npp-trigger,.npp-menu').length"), 0)
    if (admin) {
      await viewport(390, 844)
      await widthCheck('button[aria-label="创建 Skill"]')
      await screenshot('composer-390')
      await viewport(1440, 900)
    }
  }
  await viewport(1440, 900)
  await call('browsingContext.navigate', { context, url: login, wait: 'complete' })
  if (!admin) {
    await visibleText('探寻未见之微')
    await visibleText('上下文洞察')
    const account = method => evaluate(`(async () => {
      const response = await fetch('/novosense-account-admin/api/${method}', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', redirect: 'error'
      })
      const { data, error } = await response.json()
      return { status: response.status, userId: data?.userId, isAdmin: data?.isAdmin, bound: data?.bound, code: error?.code }
    })()`)
    assert.deepEqual(await account('getStatus'), { status: 200, userId: username, isAdmin: false, bound: true }, '普通同事必须登录自己的已绑定实例')
    const overview = await account('getCompanyOverview')
    assert.deepEqual(overview, { status: 403, code: 'forbidden' }, '普通同事不应能读取全公司用量')
    report.overviewStatus = overview.status
    await button('继续')
    await openWorkspace()
    await screenshot('member-home-light')
    const entries = await evaluate(`[...document.querySelectorAll('button, a, [role="menuitem"], [role="tab"]')]
      .filter(el => el.getClientRects().length).map(el => [el.innerText, el.getAttribute('aria-label'), el.title].join(' ')).join(' ')`)
    assert.doesNotMatch(entries, /公司用量|管理员管理|审核台|反馈与 BUG 管理/, '普通同事页面不应显示管理员入口')
    const fbDenied = await evaluate(`(async () => {
      const r = await fetch('/api/novosense-feedback/admin/list', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', redirect: 'error'
      })
      const payload = await r.json()
      return { status: r.status, code: payload?.error?.code }
    })()`)
    assert.deepEqual(fbDenied, { status: 403, code: 'errForbidden' }, '普通同事不应能访问反馈管理接口')
    await click('button[aria-label="提交 BUG (/feedback)"]')
    await visibleText('提交 BUG')
    await visibleText('在当前会话中 AI 分析后提交')
    await visibleText('新建独立诊断会话')
    await visibleText('跳过 AI 直接提交')
    await call('input.performActions', { context, actions: [{ type: 'key', id: 'keyboard', actions: [{ type: 'keyDown', value: '\uE00C' }, { type: 'keyUp', value: '\uE00C' }] }] })
    await until('按 Esc 关闭提交 BUG 弹窗', () => evaluate('!document.querySelector(".nfb-modal")'))
    await click('button.nfb-launcher-trigger[aria-label="更多"]')
    await until('更多菜单展开', () => evaluate('!!document.querySelector(".nfb-menu")?.offsetWidth'))
    const memberMoreText = await evaluate('document.querySelector(".nfb-menu")?.innerText || ""')
    assert.ok(memberMoreText.includes('设置') && memberMoreText.includes('意见反馈') && memberMoreText.includes('我的提报'), memberMoreText)
    assert.doesNotMatch(memberMoreText, /登录 DeepSeek/)
    await button('我的提报')
    await visibleText('Spectre Monte Carlo 启动异常')
    await visibleText('处理中')
    await visibleText('已复现，正在修复')
    await screenshot('member-feedback-reports-light')
    await click('.nfb-modal button[aria-label="关闭"]')
    await until('关闭我的提报弹窗', () => evaluate('!document.querySelector(".nfb-modal")'))
    assert.equal(await evaluate('!!document.querySelector(".naa-page, .naa-dialog[open]")'), false, '普通同事首页不应出现管理页或绑定弹窗')
    await click('button[aria-label="打开右侧边栏"]')
    await button(skillHub)
    await visibleText('ns skill creator lite')
    assert.doesNotMatch(await evaluate('document.querySelector(".nsh-panel").innerText'), /审核台/, '普通同事不应看到技能审核台')
    await screenshot('member-skill-hub-light')
    await click('.nsh-panel [role="tab"][id$="-personal"]')
    await visibleText('审核已通过 · 已发布')
    await widthCheck('.nsh-card-meta .nsh-status-published')
    await screenshot('member-skill-publication')
    await viewport(390, 844)
    await widthCheck('.nsh-card-meta .nsh-status-published')
    await widthCheck('.nsh-panel')
    await screenshot('member-skill-publication-390')
    await click('.nsh-card .nsh-card-btn', '提报')
    await visibleText('当前工作区未关联项目')
    await widthCheck('.nsh-dialog[open] .nsh-targets')
    assert.ok(await evaluate(`document.querySelector('.nsh-targets input[value="corporate"]')?.checked &&
      document.querySelector('.nsh-targets input[value="project"]')?.disabled`), '未绑定项目时保留两个选项并禁用项目提报')
    await screenshot('member-skill-targets-390')
    await click('.nsh-dialog[open] .nsh-header button')
    await click('.nsh-card .nsh-card-btn', '详情')
    await until('详情显示已发布', () => evaluate('document.querySelector(".nsh-drawer .nsh-badge")?.innerText.includes("已发布")'))
    await widthCheck('.nsh-drawer')
    await screenshot('member-skill-publication-detail-390')
    await click('.nsh-drawer-bar button')
    await viewport(1440, 900)
    await canvasSmoke('light')
    await call('session.end', {})
    return
  }
  await visibleText('绑定 API Key')
  await widthCheck('.naa-dialog')
  await viewport(390, 844)
  await widthCheck('.naa-dialog')
  await focusInput('#naa-key')
  await screenshot('onboarding-390')
  await textInput('mock-acceptance-' + username)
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
  const names = ['@changfenhuang/dsh-genui', 'dsh-better-sidebar', 'dsh-context', 'novosense-analog-canvas', 'novosense-design-library', 'novosense-sim', 'novosense-skill-hub', 'novosense-svg-preview']
  assert.equal(count, 8)
  assert.deepEqual(plugins.map(p => p.name).sort(), names)
  assert.deepEqual(installed.map(p => p.name).sort(), [...names, 'dshmarket', 'novosense-account-admin', 'novosense-brand', 'novosense-feedback'].sort())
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
  assert.doesNotMatch(await evaluate('document.body.innerText'), /没能加载|没有可用的插件|novosense-brand|novosense-account-admin|novosense-feedback|dshmarket|DeepSeek Harness|dsh-market|v1\.86\.0/)
  await screenshot('market-light')
  await click('button,[role="tab"]', `已安装 (${count})`)
  await visibleText('更新检查')
  const marketInstalledText = await evaluate('document.body.innerText')
  for (const visible of names) assert.ok(marketInstalledText.includes(visible), '插件市场已安装页缺少：' + visible)
  assert.doesNotMatch(marketInstalledText, /novosense-brand|novosense-account-admin|novosense-feedback|dshmarket/)
  await button('插件')
  for (const { description } of plugins) await visibleText(description.zh)
  const hiddenInstalled = installed.filter(p => !names.includes(p.name))
  assert.equal(hiddenInstalled.length, 4)
  const installedPageText = await evaluate('document.body.innerText')
  for (const hidden of hiddenInstalled) {
    assert.equal(installedPageText.includes(hidden.description.zh), false, '核心底座插件不应出现在已安装插件列表中：' + hidden.name)
  }
  await screenshot('plugins-light')
  await call('browsingContext.navigate', { context, url: login, wait: 'complete' })
  await visibleText('探寻未见之微')
  await openWorkspace()
  await until('新会话默认选中公司 fastHub Chat 的 DeepSeek V4 Pro', () => evaluate(
    `!!document.querySelector('button[aria-label^="选择模型"] [data-provider-id="novosense-fasthub-chat"][data-model-id="deepseek/deepseek-v4-pro"]')?.getClientRects().length`))
  await click('button[aria-label="打开右侧边栏"]')
  await button('设计库\n浏览 Virtuoso 设计库、Cell 与 View，并快速引用到对话')
  await visibleText('工程设计库')
  await button('绑定此 cds.lib')
  await focusInput('.ndl-panel .ndl-search-box__input')
  await screenshot('design-sidebar')
  await click('button[aria-label="新标签页"]')
  await button(skillHub)
  await visibleText('默认对 AI 可见')
  await visibleText('ns skill creator lite')
  await visibleText('ns skill creator')
  await focusInput('.nsh-search input')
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
    await widthCheck('.nsh-review-scopes')
    assert.doesNotMatch(await evaluate('document.querySelector(".nsh-review-scopes").innerText'), /项目共享/)
    await click('.nsh-review-scopes button:last-child')
    await screenshot('skill-hub-review-filter')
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
  await focusInput('.naa-filters input')
  await screenshot('company-light')
  await button('反馈与 BUG 管理')
  await until('管理员面板加载', () => evaluate('!!document.querySelector(".nfb-admin")?.offsetWidth'))
  await focusInput('.nfb-filter-input')
  if (users.length >= 2) {
    await visibleText('Spectre Monte Carlo 启动异常')
    await evaluate(`(() => {
      const sel = document.querySelector('.nfb-triage-form select')
      if (sel) {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
        setter.call(sel, 'in_progress')
        sel.dispatchEvent(new Event('change', { bubbles: true }))
      }
      const area = document.querySelector('.nfb-triage-form textarea')
      if (area) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
        setter.call(area, '已复现，正在修复')
        area.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })()`)
    await click('.nfb-triage-form button[type="submit"]')
    await visibleText('已保存')
  }
  await screenshot('feedback-admin-light')
  await click('.nfb-admin-actions button', '导出 Markdown')
  await visibleText('导出汇总')
  await call('input.performActions', { context, actions: [{ type: 'key', id: 'keyboard', actions: [{ type: 'keyDown', value: '\uE00C' }, { type: 'keyUp', value: '\uE00C' }] }] })
  await until('按 Esc 关闭导出弹窗', () => evaluate('!document.querySelector(".nfb-modal")'))
  await click('button.nfb-launcher-trigger[aria-label="更多"]')
    await until('更多菜单展开', () => evaluate('!!document.querySelector(".nfb-menu")?.offsetWidth'))
  const adminMoreText = await evaluate('document.querySelector(".nfb-menu")?.innerText || ""')
  assert.ok(adminMoreText.includes('设置') && adminMoreText.includes('意见反馈') && adminMoreText.includes('我的提报'), adminMoreText)
  assert.doesNotMatch(adminMoreText, /登录 DeepSeek/)
  await button('设置')
  await button('深色')
  await button('关闭')
  await until('深色主题', () => evaluate('getComputedStyle(document.body).colorScheme === "dark"'))
  await viewport(390,844)
  await widthCheck('.nfb-admin')
  await focusInput('.nfb-filter-input')
  await screenshot('feedback-admin-dark-390')
  await viewport(1440,900)
  await button('全公司用量')
  await viewport(390,844)
  await widthCheck('.naa-page')
  await focusInput('.naa-filters input')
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
  await focusInput('#naa-key')
  await screenshot('rebind-dark-390')
  await button('稍后配置')
  await viewport(1440, 900)
  await call('browsingContext.navigate', { context, url: login, wait: 'complete' })
  await visibleText('创建 Skill')
  if (await evaluate(`!!document.querySelector('button[aria-label="打开右侧边栏"]')?.offsetWidth`)) await click('button[aria-label="打开右侧边栏"]')
  await click('[role="tab"]', '技能中心')
  await visibleText('默认对 AI 可见')
  await viewport(390, 844)
  await widthCheck('.nsh-panel')
  await focusInput('.nsh-search input')
  await screenshot('skill-hub-dark-390')
  await click('[role="tab"]', '设计库')
  await visibleText('工程设计库')
  await widthCheck('.ndl-panel')
  await focusInput('.ndl-panel .ndl-search-box__input')
  await screenshot('design-sidebar-dark-390')
  assert.deepEqual(await evaluate('[innerWidth, innerHeight, getComputedStyle(document.body).colorScheme]'), [390, 844, 'dark'], '设计库深色窄屏视口')
  assert.ok(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), '设计库 390px 整页横向溢出')
  await canvasSmoke('dark')
  await call('session.end', {})
}
}

const isMain = Boolean(process.argv[1]) && existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
if (isMain) await main()
