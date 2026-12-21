import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CANVAS_RIGHT_GUIDE_ENTRY_SELECTOR,
  GUIDE_MORE_SELECTOR,
  SIDEBAR_SETTINGS_SELECTOR,
  hasRegisteredCanvasTab,
  selectCanvasRightGuideButton,
} from '../acceptance/firefox.mjs'

const firefox = join(import.meta.dirname, '../acceptance/firefox.mjs')
const acceptance = join(import.meta.dirname, '../accept-colleagues.sh')

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'ns firefox-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const output = join(root, 'screenshots with spaces')
  mkdirSync(output)
  const session = (username, screenshot, status = 'PASS') => {
    const directory = join(root, 'firefox-' + username)
    mkdirSync(directory)
    writeFileSync(join(directory, 'session.json'), JSON.stringify({ username, status, screenshots: [screenshot] }))
    return directory
  }
  const archive = (code, ...users) => spawnSync(process.execPath, [firefox, '--archive', root, output, 'a6be91d', code, ...users], { encoding: 'utf8' })
  const report = () => JSON.parse(readFileSync(join(output, 'report.json'), 'utf8'))
  return { root, output, session, archive, report }
}

test('Firefox 归档按账号汇总截图，普通用户可读取，重复执行不覆盖旧证据', context => {
  const { output, session, archive, report } = fixture(context)
  for (const [user, name] of [['first', 'design-sidebar-dark-390.png'], ['second', 'member-home-light.png']]) {
    writeFileSync(join(session(user, name), name), user, { mode: 0o600 })
  }
  const result = archive('0', 'first', 'second')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report().status, 'PASS')
  assert.deepEqual(report().sessions.map(item => item.username), ['first', 'second'])
  for (const { username, screenshots } of report().sessions) {
    const path = join(output, screenshots[0])
    assert.equal(readFileSync(path, 'utf8'), username)
    assert.equal(statSync(path).mode & 0o777, 0o644)
  }
  assert.equal(statSync(join(output, 'report.json')).mode & 0o777, 0o644)
  assert.match(archive('0', 'first', 'second').stderr, /EEXIST/)
})

test('中途失败保留已完成截图，未运行的普通同事不能记为通过', context => {
  const { session, archive, report, output } = fixture(context)
  writeFileSync(join(session('first', 'company-light.png', 'FAIL'), 'company-light.png'), 'partial')
  assert.equal(archive('5', 'first', 'second').status, 0)
  assert.equal(report().status, 'FAIL')
  assert.deepEqual(report().sessions.map(item => item.status), ['FAIL', 'NOT_COMPLETED'])
  assert.equal(readFileSync(join(output, 'company-light.png'), 'utf8'), 'partial')
})

test('归档拒绝同事目录中的路径穿越和截图软链', context => {
  const { session, archive } = fixture(context)
  session('first', '../other.png')
  assert.match(archive('0', 'first').stderr, /无效的 Firefox 截图文件名/)
  const directory = session('second', 'outside.png')
  symlinkSync('session.json', join(directory, 'outside.png'))
  assert.match(archive('0', 'second').stderr, /ELOOP/)
})

test('Firefox 参数校验先于共享底座和服务操作', () => {
  const reject = (...args) => spawnSync('bash', [acceptance, ...args], { encoding: 'utf8' })
  assert.equal(reject('--firefox', '--screenshots-dir').status, 2)
  assert.match(reject('--screenshots-dir', 'target').stderr, /需要同时启用 --firefox/)
  assert.match(reject('--firefox-esr140', '/no-such-firefox').stderr, /不可执行/)
})

function createMiniDom(root) {
  function attach(node, parent = null) {
    node.parent = parent
    node.children = node.children ?? []
    for (const child of node.children) attach(child, node)
    return node
  }
  attach(root)
  function matchesSimple(el, sel) {
    if (sel === 'button') return el.tag === 'button'
    const attrEq = sel.match(/^\[([a-z0-9-]+)="([^"]+)"\]$/)
    if (attrEq) return el.attrs?.[attrEq[1]] === attrEq[2]
    const attrHas = sel.match(/^\[([a-z0-9-]+)\]$/)
    if (attrHas) return Object.prototype.hasOwnProperty.call(el.attrs ?? {}, attrHas[1])
    throw new Error('unsupported selector segment: ' + sel)
  }
  function hasAncestor(el, sel) {
    for (let cur = el.parent; cur; cur = cur.parent) {
      if (matchesSimple(cur, sel)) return true
    }
    return false
  }
  function querySelector(selector) {
    const parts = selector.trim().split(/\s+/)
    const stack = [root]
    while (stack.length) {
      const node = stack.shift()
      if (parts.length === 4 && parts[2] === '>') {
        if (matchesSimple(node, parts[3]) && node.parent && matchesSimple(node.parent, parts[1]) && hasAncestor(node.parent, parts[0])) {
          return node
        }
      } else if (parts.length === 2) {
        if (matchesSimple(node, parts[1]) && hasAncestor(node, parts[0])) return node
      } else if (parts.length === 1) {
        if (matchesSimple(node, parts[0])) return node
      } else {
        throw new Error('unsupported selector: ' + selector)
      }
      for (const child of node.children) stack.push(child)
    }
    return null
  }
  return { querySelector }
}

test('canvasSmoke 选择器拒绝仅有左侧导航按钮、缺少右侧开始页卡片的 DOM', () => {
  assert.equal(
    CANVAS_RIGHT_GUIDE_ENTRY_SELECTOR,
    '[data-sidebar-right-guide] [data-sidebar-right-guide-entry="novosense-analog-canvas"] > button',
  )
  assert.equal(GUIDE_MORE_SELECTOR, '[data-sidebar-right-guide] [data-guide-more]')
  assert.equal(SIDEBAR_SETTINGS_SELECTOR, '[data-sidebar-settings]')

  const leftOnlyDom = createMiniDom({
    tag: 'body',
    children: [
      {
        tag: 'nav',
        attrs: { 'data-sidebar-left': '' },
        children: [{ tag: 'button', innerText: '模拟电路画布', offsetWidth: 120, disabled: false }],
      },
      {
        tag: 'div',
        attrs: { 'data-sidebar-right-guide': '' },
        children: [
          {
            tag: 'div',
            attrs: { 'data-sidebar-right-guide-entry': 'novosense-design-library' },
            children: [{ tag: 'button', innerText: '设计库', offsetWidth: 200, disabled: false }],
          },
        ],
      },
    ],
  })
  assert.equal(selectCanvasRightGuideButton(leftOnlyDom), null)

  const outsideGuideDom = createMiniDom({
    tag: 'body',
    children: [
      {
        tag: 'div',
        attrs: { 'data-sidebar-right-guide-entry': 'novosense-analog-canvas' },
        children: [{ tag: 'button', innerText: '模拟电路画布', offsetWidth: 200, disabled: false }],
      },
    ],
  })
  assert.equal(selectCanvasRightGuideButton(outsideGuideDom), null)

  const hiddenCardDom = createMiniDom({
    tag: 'body',
    children: [
      {
        tag: 'div',
        attrs: { 'data-sidebar-right-guide': '' },
        children: [
          {
            tag: 'div',
            attrs: { 'data-sidebar-right-guide-entry': 'novosense-analog-canvas' },
            children: [{ tag: 'button', innerText: '模拟电路画布', offsetWidth: 0, disabled: false }],
          },
        ],
      },
    ],
  })
  assert.equal(selectCanvasRightGuideButton(hiddenCardDom), null)

  const rightCardButton = { tag: 'button', innerText: '模拟电路画布\n独立打开或随会话同步模拟电路画布', offsetWidth: 220, disabled: false }
  const bothSidesDom = createMiniDom({
    tag: 'body',
    children: [
      {
        tag: 'nav',
        attrs: { 'data-sidebar-left': '' },
        children: [{ tag: 'button', innerText: '模拟电路画布', offsetWidth: 120, disabled: false }],
      },
      {
        tag: 'div',
        attrs: { 'data-sidebar-right-guide': '' },
        children: [
          {
            tag: 'div',
            attrs: { 'data-sidebar-right-guide-entry': 'novosense-analog-canvas' },
            children: [rightCardButton],
          },
        ],
      },
    ],
  })
  assert.equal(selectCanvasRightGuideButton(bothSidesDom), rightCardButton)
})

test('canvasSmoke 通过 data-settings-row 核验侧边栏设置「标签页」的模拟电路画布行，且禁止全局扫描 button', () => {
  const validSettingsDom = createMiniDom({
    tag: 'div',
    attrs: { 'data-sidebar-settings': '' },
    children: [
      {
        tag: 'div',
        attrs: { 'data-settings-row': 'tab:novosense-analog-canvas' },
        innerText: '模拟电路画布\n独立打开或随会话同步模拟电路画布',
        offsetWidth: 320,
      },
    ],
  })
  const wrongTitleDom = createMiniDom({
    tag: 'div',
    attrs: { 'data-sidebar-settings': '' },
    children: [
      {
        tag: 'div',
        attrs: { 'data-settings-row': 'tab:novosense-analog-canvas' },
        innerText: '其他插件',
        offsetWidth: 320,
      },
    ],
  })
  const wrongIdDom = createMiniDom({
    tag: 'div',
    attrs: { 'data-sidebar-settings': '' },
    children: [
      {
        tag: 'div',
        attrs: { 'data-settings-row': 'tab:other-plugin' },
        innerText: '模拟电路画布',
        offsetWidth: 320,
      },
    ],
  })
  assert.equal(hasRegisteredCanvasTab(validSettingsDom), true)
  assert.equal(hasRegisteredCanvasTab(wrongTitleDom), false)
  assert.equal(hasRegisteredCanvasTab(wrongIdDom), false)
  assert.equal(hasRegisteredCanvasTab(null), false)

  const source = readFileSync(firefox, 'utf8')
  const smokeMatch = source.match(/async function canvasSmoke\(theme\) \{[\s\S]*?\n  \}/)
  assert.ok(smokeMatch, '应存在 canvasSmoke 函数')
  const smokeBody = smokeMatch[0]
  assert.doesNotMatch(smokeBody, /querySelectorAll\(['"]button['"]\)/)
  assert.doesNotMatch(smokeBody, /\bbutton\(entry\)/)
  assert.match(smokeBody, /CANVAS_RIGHT_GUIDE_ENTRY_SELECTOR/)
  assert.match(smokeBody, /CANVAS_SETTINGS_TAB_ROW_SELECTOR/)
  assert.match(smokeBody, /GUIDE_MORE_SELECTOR/)
  assert.match(smokeBody, /侧边栏设置/)
  assert.match(smokeBody, /标签页/)
  assert.match(smokeBody, /模拟电路画布/)
})
