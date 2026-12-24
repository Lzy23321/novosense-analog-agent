import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'

const [phase, cli, ...users] = process.argv.slice(2)
const user = userInfo().username
const isAdmin = user === users[0]
const login = new URL(execFileSync(cli, ['url'], { encoding: 'utf8' }).trim())
const origin = login.origin
const request = (url, init = {}) => fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000), ...init })
const session = await request(login)
const cookie = session.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
assert.ok(cookie, 'DSH owner sign-in for skill-hub')

const getJson = async (p, status = 200) => {
  const res = await request(origin + p, { headers: { cookie } })
  const text = await res.text()
  assert.equal(res.status, status, p + ' -> HTTP ' + res.status + ': ' + text.slice(0, 200))
  return JSON.parse(text)
}
const postJson = async (p, body = {}, status = 200) => {
  const res = await request(origin + p, {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  assert.equal(res.status, status, p + ' -> HTTP ' + res.status + ': ' + text.slice(0, 200))
  return JSON.parse(text)
}

if (phase === 'skill-submit') {
  const skillDir = join(process.env.DSH_HOME, 'skills', 'my-bandgap-cold-start')
  mkdirSync(join(skillDir, 'references'), { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), [
    '---',
    'name: my-bandgap-cold-start',
    'description: 低温 -40℃ Bandgap 启动失败排查与零电流简并点验证流程，适用于前仿上电启动检查。',
    'metadata:',
    '  title: 带隙基准低温启动排查',
    '  category: circuit-design',
    '---',
    '# 带隙基准低温启动排查',
    '',
    '1. 断开启动支路做 DC 扫描定位零电流简并点；',
    '2. 覆盖 10us 与 10ms 电源斜坡验证低温 corner 启动；',
    '3. 详细判据见 references/startup-checklist.md。',
    '',
  ].join('\n'), 'utf8')
  writeFileSync(join(skillDir, 'references', 'startup-checklist.md'), '# 启动判据\n- 低温 -40℃ 需在 200us 内脱离零电流点。\n', 'utf8')

  const snap = await getJson('/api/novosense-skill-hub/snapshot')
  assert.equal(snap.identity.username, user)
  assert.equal(snap.identity.isCorporateAdmin, isAdmin)
  assert.ok(snap.skills.some(s => s.name === 'ns-skill-creator-lite' && s.scope === 'corporate'), 'missing builtin ns-skill-creator-lite')
  assert.ok(snap.skills.some(s => s.name === 'ns-skill-creator' && s.scope === 'corporate'), 'missing builtin ns-skill-creator')
  assert.ok(snap.skills.some(s => s.name === 'ns-index' && s.scope === 'corporate'), 'missing auto ns-index')
  const mine = snap.skills.find(s => s.name === 'my-bandgap-cold-start' && s.scope === 'global-personal')
  assert.ok(mine && mine.title === '带隙基准低温启动排查', 'personal skill with Chinese title missing')

  // Per-skill toggle off -> on
  const off = await postJson('/api/novosense-skill-hub/toggle', { scope: 'global-personal', name: 'my-bandgap-cold-start', enabled: false })
  assert.equal(off.enabled, false)
  const snapOff = await getJson('/api/novosense-skill-hub/snapshot')
  assert.equal(snapOff.skills.find(s => s.name === 'my-bandgap-cold-start')?.enabled, false)
  const on = await postJson('/api/novosense-skill-hub/toggle', { scope: 'global-personal', name: 'my-bandgap-cold-start', enabled: true })
  assert.equal(on.enabled, true)

  // Submit to corporate review queue
  const sub = await postJson('/api/novosense-skill-hub/submit', {
    sourceScope: 'global-personal',
    name: 'my-bandgap-cold-start',
    targetScope: 'corporate',
    targetName: 'ns-bandgap-cold-start',
    category: 'circuit-design',
    note: '双账号验收提交：低温启动排查流程',
  })
  assert.equal(sub.ok, true)
  assert.equal(sub.submission.targetName, 'ns-bandgap-cold-start')

  // Non-admin must receive 403 when attempting approval
  if (!isAdmin) {
    await postJson('/api/novosense-skill-hub/review/approve', { id: sub.submission.id, targetScope: 'corporate' }, 403)
  }
  console.log('PASS：' + user + ' Skill 个人启停、中文标题、提报与越权 403 校验通过')
} else if (phase === 'skill-verify') {
  let snap = await getJson('/api/novosense-skill-hub/snapshot')
  if (isAdmin) {
    const pending = snap.pendingReviews.find(r => r.targetName === 'ns-bandgap-cold-start')
    if (pending) {
      const approved = await postJson('/api/novosense-skill-hub/review/approve', {
        id: pending.id,
        targetScope: 'corporate',
        tier: 'catalog',
      })
      assert.equal(approved.ok, true)
      snap = await getJson('/api/novosense-skill-hub/snapshot')
    }
  }
  const corp = snap.skills.find(s => s.name === 'ns-bandgap-cold-start' && s.scope === 'corporate')
  assert.ok(corp && corp.title === '带隙基准低温启动排查' && corp.tier === 'catalog', 'published corporate skill missing for ' + user)
  const idxDetail = await getJson('/api/novosense-skill-hub/detail?scope=corporate&name=ns-index')
  assert.ok(idxDetail.body.includes('ns-bandgap-cold-start'), 'ns-index missing published catalog skill')
  assert.ok(idxDetail.body.includes('SKILL.md'), 'ns-index missing read-only SKILL.md path')
  if (!isAdmin) {
    const mine = snap.skills.find(s => s.name === 'my-bandgap-cold-start' && s.scope === 'global-personal')
    assert.equal(mine?.submission?.status, 'approved', 'submitter did not sync approved receipt')
    assert.equal(mine.submission.publicationState, 'published', 'shared publication did not match the approved receipt')
  }
  console.log('PASS：' + user + ' Skill 公司发布、ns-index 总目录只读路径与跨用户同步校验通过')
} else {
  throw new Error('Unknown skill-hub acceptance phase: ' + phase)
}
