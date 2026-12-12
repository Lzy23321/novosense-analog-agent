import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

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
