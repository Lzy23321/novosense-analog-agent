import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('patch the locked market client, reject version, missing/duplicate anchors and invalid syntax before writing', t => {
  const dir = mkdtempSync(join(tmpdir(), 'novalab-market-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'client'))
  const manifest = join(dir, 'package.json')
  const client = join(dir, 'client/client.js')
  const original = readFileSync(new URL('../../upstream/dsh-market/client/client.js', import.meta.url), 'utf8')
  const run = () => spawnSync(process.execPath, [fileURLToPath(new URL('./patch-dshmarket-branding.mjs', import.meta.url)), dir], { encoding: 'utf8' })
  writeFileSync(client, original)
  writeFileSync(manifest, JSON.stringify({ name: 'dshmarket', version: '1.87.0' }))
  assert.equal(run().status, 1)
  assert.equal(readFileSync(client, 'utf8'), original)
  writeFileSync(manifest, JSON.stringify({ name: 'dshmarket', version: '1.86.0' }))
  const ok = run()
  assert.equal(ok.status, 0, ok.stderr)
  const patched = readFileSync(client, 'utf8')
  assert.doesNotMatch(patched, /DeepSeek Harness|dsh-market · GitHub|children: \["v", version\]/)
  assert.match(patched, /发现适用于 纳芯智研 · NovaLab 的离线插件/)
  assert.match(patched, /Discover offline plugins for NovaLab/)
  assert.match(patched, /重启 纳芯智研 · NovaLab 后生效/)
  for (const invalid of [original.replace('dsh-market · GitHub', 'drift'), original + original, original + '\n)']) {
    writeFileSync(client, invalid)
    assert.equal(run().status, 1)
    assert.equal(readFileSync(client, 'utf8'), invalid)
  }
})
