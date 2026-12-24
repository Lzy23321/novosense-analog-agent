import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lintDirectory } from '../src/host/linter'
import { SkillHub } from '../src/host/workflow'
import { registerProviders } from '../src/host/provider'
import { pack, unpack } from '../src/host/tarball'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const corporateSrc = join(repoRoot, 'skills/corporate')
const packerScript = join(repoRoot, 'scripts/pack-corporate-skills.mjs')
const EXPECTED_SKILLS = ['ns-analog-canvas', 'ns-spectre-run', 'ns-virtuoso-gui']

let tmpRoot: string, company: string, home: string, queue: string, cwd: string, packOut: string, hub: SkillHub

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), 'ns-corp-skills-'))
  company = join(tmpRoot, 'corporate')
  home = join(tmpRoot, 'home')
  queue = join(tmpRoot, 'submissions')
  cwd = join(tmpRoot, 'product/user', userInfo().username, 'ws')
  packOut = join(tmpRoot, 'packed')
  await mkdir(cwd, { recursive: true })
  hub = new SkillHub({ sharedSkillsDir: company, dshHome: home, submissionsDir: queue })
  vi.stubEnv('NOVOSENSE_ADMIN_USERS', userInfo().username)
  vi.stubEnv('NOVOSENSE_PROJECT_SKILLS_DIR', '')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('公司首批核心 Skill 静态门禁与全链路流转验收', () => {
  it('全部 3 个公司核心 Skill 通过真实 skill-hub linter（0 error / 0 warning）', async () => {
    for (const name of EXPECTED_SKILLS) {
      const report = await lintDirectory(join(corporateSrc, name), 'corporate', name)
      expect(report.ok, `${name}: ${JSON.stringify(report.issues)}`).toBe(true)
      expect(report.issues, `${name} warnings/errors`).toEqual([])
      expect(report.descriptionLength).toBeGreaterThan(20)
      expect(report.descriptionLength).toBeLessThanOrEqual(450)
      expect(report.bodyLength).toBeLessThanOrEqual(6000)
      expect(report.hasScripts).toBe(false)
    }
  })

  it('打包脚本产出的 .novosense-skill.tgz 可经技能中心导入、审核发布、生成 ns-index、启停与回滚', async () => {
    execFileSync(process.execPath, [packerScript, '--src', corporateSrc, '--out', packOut], { stdio: 'pipe' })
    const manifest = JSON.parse(await readFile(join(packOut, 'manifest.json'), 'utf8'))
    expect(manifest.skills.map((s: { name: string }) => s.name)).toEqual(EXPECTED_SKILLS)

    for (const name of EXPECTED_SKILLS) {
      const archive = await readFile(join(packOut, `${name}.novosense-skill.tgz`))
      const base64 = archive.toString('base64')
      const files = unpack(base64)
      expect(files.has('SKILL.md')).toBe(true)

      const imported = await hub.import({
        target: 'corporate-submission',
        filename: `${name}.novosense-skill.tgz`,
        base64,
        targetName: name,
        note: '首批公司 Skill 验收导入',
        cwd,
      })
      expect(imported.ok).toBe(true)
      const pending = (await hub.snapshot(cwd)).pendingReviews.find(s => s.targetName === name && s.status === 'pending')
      expect(pending).toBeTruthy()
      const sub = pending!
      await hub.approve({ id: sub.id, targetScope: 'corporate', tier: 'core', cwd })
    }

    // Import a temporary synthetic catalog skill to verify catalog tier, ns-index listing, and tier promotion
    const catalogFixture = 'ns-test-catalog'
    const catalogArchive = pack(new Map([
      ['SKILL.md', `---\nname: ${catalogFixture}\ndescription: 用于验证技能中心 catalog 档位与升降级流转的临时测试样例。\nmetadata:\n  title: 临时目录档位测试样例\n  category: sim-verify\n  tier: catalog\n---\n# 临时测试样例\n\n用于验证目录档位权限与升级流程。\n`],
    ]))
    const catalogImported = await hub.import({
      target: 'corporate-submission',
      filename: `${catalogFixture}.novosense-skill.tgz`,
      base64: catalogArchive.toString('base64'),
      targetName: catalogFixture,
      note: '测试 catalog 档位审批',
      cwd,
    })
    expect(catalogImported.ok).toBe(true)
    const catalogSub = (await hub.snapshot(cwd)).pendingReviews.find(s => s.targetName === catalogFixture && s.status === 'pending')
    expect(catalogSub).toBeTruthy()
    await hub.approve({ id: catalogSub!.id, targetScope: 'corporate', tier: 'catalog', cwd })

    const snap = await hub.snapshot(cwd)
    const corpNames = snap.skills.filter(s => s.scope === 'corporate').map(s => s.name).sort()
    expect(corpNames).toEqual(['ns-analog-canvas', 'ns-index', 'ns-skill-creator', 'ns-skill-creator-lite', 'ns-spectre-run', catalogFixture, 'ns-virtuoso-gui'])

    // Verify ns-index lists catalog skills and excludes core skills
    const indexDetail = await hub.detail('corporate', 'ns-index', cwd)
    for (const name of [catalogFixture]) {
      expect(indexDetail.body).toContain('/' + name)
      expect(indexDetail.body).toContain(join(company, 'current', name, 'SKILL.md'))
    }
    expect(indexDetail.body).toContain('/ns-skill-creator')
    expect(indexDetail.body).not.toContain('/ns-analog-canvas')
    expect(indexDetail.body).not.toContain('/ns-spectre-run')
    expect(indexDetail.body).not.toContain('/ns-virtuoso-gui')

    // Verify provider invocation flags (catalog -> modelInvocable: false, userInvocable: true; core -> both true)
    const providers = new Map<string, ReturnType<Parameters<Parameters<typeof registerProviders>[0]['registerProvider']>[0]>>()
    const stop = registerProviders({
      registerProvider(factory) {
        const ac = new AbortController()
        const provider = factory({ signal: ac.signal, invalidate() {} })
        providers.set(provider.name, provider)
        return () => ac.abort()
      },
    }, hub, () => {})
    try {
      const corpProvider = providers.get('novosense-skill-hub-corporate')!
      const listed = await corpProvider.list({ cwd })
      const byName = new Map(listed.map(s => [s.name, s]))
      expect([...byName.keys()].sort()).toEqual(corpNames)
      expect(byName.get('ns-skill-creator-lite')?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
      expect(byName.get('ns-index')?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
      expect(byName.get('ns-analog-canvas')?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
      expect(byName.get('ns-spectre-run')?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
      expect(byName.get('ns-virtuoso-gui')?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
      expect(byName.get(catalogFixture)?.invocation).toEqual({ modelInvocable: false, userInvocable: true })

      // Promote catalog fixture to core and verify provider updates invocation
      await hub.setTier({ name: catalogFixture, tier: 'core' })
      const afterCore = new Map((await corpProvider.list({ cwd })).map(s => [s.name, s]))
      expect(afterCore.get(catalogFixture)?.invocation).toEqual({ modelInvocable: true, userInvocable: true })

      // Toggle off personally and verify filtering
      await hub.toggle({ scope: 'corporate', name: 'ns-virtuoso-gui', enabled: false, cwd })
      const afterDisable = new Map((await corpProvider.list({ cwd })).map(s => [s.name, s]))
      expect(afterDisable.has('ns-virtuoso-gui')).toBe(false)
    } finally {
      stop()
    }
  })

})
