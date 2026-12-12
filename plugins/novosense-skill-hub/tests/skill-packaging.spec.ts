import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readTree } from '../src/host/files'
import { lintTree } from '../src/host/linter'
import { unpack } from '../src/host/tarball'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const builtin = join(root, 'plugins/novosense-skill-hub/skills-builtin')
const packer = join(root, 'scripts/pack-corporate-skills.mjs')
const validator = join(builtin, 'ns-skill-creator/scripts/validate_skill.py')
const bundledPython = join(process.env.NOVOSENSE_BASE_DIR || join(root, '.runtime/base-dist'), 'runtime/python/bin/python3.11')
const python = existsSync(bundledPython) ? bundledPython : 'python3.11'
const samples = ['ghp_' + 'x'.repeat(20), 'api_key=' + 'x'.repeat(12),
  'password=' + 'x'.repeat(12), 'sk-' + 'x'.repeat(14)]
const name = 'ns-test'
const raw = ['---', 'name: ns-test', 'description: >', '  gain < 2', '  or > 10',
  'user-invocable: true', 'metadata: {title: "A: B", category: eda-tool}', '---', '正文'].join('\n')
const run = (args: string[], env?: NodeJS.ProcessEnv) => execFileSync(process.execPath, [packer, ...args], {
  stdio: 'pipe',
  timeout: 15000,
  env: env ? { ...process.env, ...env } : process.env,
})

let tmp: string, src: string, skill: string, out: string
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'ns-pack-test-'))
  src = join(tmp, 'src')
  skill = join(src, name)
  out = join(tmp, 'out')
  await mkdir(skill, { recursive: true })
  await writeFile(join(skill, 'SKILL.md'), raw)
})
afterEach(async () => { await rm(tmp, { recursive: true, force: true }) })

describe('内置技能与离线打包', () => {
  it('逐棵读取所有内置技能，零二进制、零不安全文件、零警告，归档保留许可', async () => {
    const entries = await readdir(builtin, { withFileTypes: true })
    expect(entries.map(entry => entry.name)).toEqual(expect.arrayContaining(['ns-skill-creator', 'ns-skill-creator-lite']))
    run(['--src', builtin, '--out', out])
    for (const entry of entries) {
      expect(entry.isDirectory()).toBe(true)
      const tree = await readTree(join(builtin, entry.name))
      expect([...tree.keys()].some(path => path.split('/').includes('__pycache__') || path.endsWith('.pyc'))).toBe(false)
      expect(lintTree(tree, 'corporate', entry.name).issues).toEqual([])
      const archived = unpack((await readFile(join(out, entry.name + '.novosense-skill.tgz'))).toString('base64'))
      expect(archived).toEqual(tree)
    }
    expect(await readFile(join(builtin, 'ns-skill-creator/THIRD_PARTY_LICENSES.txt'), 'utf8')).toContain('Anthropic, PBC.')
  })

  it('与 Hub 共用折叠 YAML、内联映射和布尔校验；失败不改动上一次打包', async () => {
    run(['--src', src, '--out', out])
    const original = await readFile(join(out, 'manifest.json'), 'utf8')
    const archive = join(out, name + '.novosense-skill.tgz')
    const bytes = await readFile(archive)
    expect(JSON.parse(original).skills[0]).toMatchObject({
      title: 'A: B', descriptionChars: 'gain < 2 or > 10\n'.length,
    })
    const late = join(src, 'ns-z')
    await mkdir(late)
    await writeFile(join(late, 'SKILL.md'), raw.replace(name, 'ns-z').replace('invocable: true', 'invocable: invalid'))
    expect(() => run(['--src', src, '--out', out])).toThrow(/user-invocable/)
    expect(await readFile(join(out, 'manifest.json'), 'utf8')).toBe(original)
    expect(await readFile(archive)).toEqual(bytes)
    expect((await readdir(tmp)).sort()).toEqual(['out', 'src'])

    await writeFile(join(late, 'SKILL.md'), raw.replace(name, 'ns-z'))
    await writeFile(join(out, 'obsolete'), 'old build')
    run(['--src', src, '--out', out])
    expect(JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8')).count).toBe(2)
    expect(await readdir(out)).not.toContain('obsolete')
  })

  it('在不支持 renameat2 的文件系统（如 NFSv3）上自动回退两步可逆切换且无残留', async () => {
    run(['--src', src, '--out', out])
    await writeFile(join(out, 'stale.txt'), 'old')
    const second = join(src, 'ns-second')
    await mkdir(second)
    await writeFile(join(second, 'SKILL.md'), raw.replace(name, 'ns-second'))
    run(['--src', src, '--out', out], { NOVOSENSE_PACK_SKIP_RENAMEAT2: '1' })
    expect(JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8')).count).toBe(2)
    expect(await readdir(out)).not.toContain('stale.txt')
    expect((await readdir(tmp)).sort()).toEqual(['out', 'src'])
  })

  it('两步切换与回滚都失败时同时报告两个错误和保留下来的备份', async () => {
    run(['--src', src, '--out', out])
    const manifest = await readFile(join(out, 'manifest.json'), 'utf8')
    const preload = join(tmp, 'rename-errors.mjs')
    await writeFile(preload, [
      "import fs from 'node:fs/promises'",
      "import { syncBuiltinESMExports } from 'node:module'",
      'const rename = fs.rename',
      'let backedUp = false',
      'fs.rename = async (from, to) => {',
      "  if (backedUp) throw new Error(from.includes('.prev.') ? 'rollback denied' : 'swap denied')",
      '  await rename(from, to)',
      "  if (to.includes('.prev.')) backedUp = true",
      '}',
      'syncBuiltinESMExports()',
    ].join('\n'))
    const result = spawnSync(process.execPath, ['--import', preload, packer, '--src', src, '--out', out], {
      encoding: 'utf8', timeout: 15000, env: { ...process.env, NOVOSENSE_PACK_SKIP_RENAMEAT2: '1' },
    })
    expect(result.status).toBe(1)
    const backup = out + '.prev.' + result.pid
    expect(result.stderr).toContain('swap denied')
    expect(result.stderr).toContain('rollback denied')
    expect(result.stderr).toContain(backup)
    expect(await readFile(join(backup, 'manifest.json'), 'utf8')).toEqual(manifest)
  })

  it('拒绝重叠路径、经符号链接重叠的路径、根目录和缺值参数', async () => {
    const alias = join(tmp, 'alias')
    await symlink(src, alias)
    // Check-only exercises the same guard without putting a real directory at risk.
    for (const target of ['/', tmp, src, skill, alias, join(alias, 'future', 'out')])
      expect(() => run(['--check-only', '--src', src, '--out', target])).toThrow(/目录/)
    for (const args of [['--out'], ['--src'], ['--out', '--check-only'], ['--src', '']])
      expect(() => run(args)).toThrow(/requires a directory path/)
  })
})

describe('创作脚本的质检边界', () => {
  beforeEach(({ skip }) => {
    if (python === bundledPython) return
    if (process.env.NOVOSENSE_TEST_MODE === 'release') throw new Error(`缺少底座 Python：${bundledPython}`)
    const check = spawnSync(python, ['-c', 'import yaml'], { encoding: 'utf8', timeout: 5000 })
    if (check.error) throw check.error
    if (check.stderr.includes("ModuleNotFoundError: No module named 'yaml'")) {
      const reason = '缺少底座 Python 且开发机 python3.11 未安装 PyYAML'
      console.warn(`SKIPPED(dev): ${reason}`)
      // skip-reason: 开发机没有底座 Python 且未安装 PyYAML 时无法运行创作脚本，release 模式必须提供底座。
      skip(reason)
    }
  })
  const validate = () => {
    const result = spawnSync(python, [validator, skill, '--scope', 'corporate', '--json'], { encoding: 'utf8', timeout: 15000 })
    if (result.error) throw result.error
    expect(result.stderr).toBe('')
    const report = JSON.parse(result.stdout)
    expect(result.status).toBe(report.ok ? 0 : 1)
    return report
  }

  it('接受 user-invocable 和含不等号的折叠简介，拒绝无效布尔值', async () => {
    expect(validate()).toMatchObject({ ok: true, warnings: [], description_chars: 'gain < 2 or > 10\n'.length })
    await writeFile(join(skill, 'SKILL.md'), raw.replace('invocable: true', 'invocable: maybe'))
    expect(validate().errors.join(' ')).toContain('user-invocable')
  })

  it.each(samples)('Python 在附带文件中检出 %s', async sample => {
    await writeFile(join(skill, 'example.txt'), sample)
    expect(validate().errors).toContain('Potential secret/key detected in example.txt')
  })
})

describe('Hub 的质检边界', () => {
  it.each(samples)('Hub 在附带文件中检出 %s', async sample => {
    await writeFile(join(skill, 'example.txt'), sample)
    expect(lintTree(await readTree(skill), 'corporate', name).issues).toEqual([
      expect.objectContaining({ file: 'example.txt', code: 'secret' }),
    ])
  })
})
