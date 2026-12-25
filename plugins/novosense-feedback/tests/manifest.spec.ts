import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'
import { DIAGNOSE_SKILL_NAME, PLUGIN_ID } from '../src/shared/constants.ts'

const root = fileURLToPath(new URL('..', import.meta.url))

describe('novosense-feedback manifest and package contract', () => {
  it('declares valid DSH plugin metadata without cordis deps or install hooks', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    expect(pkg.name).toBe(PLUGIN_ID)
    expect(pkg.version).toBe('0.1.0')
    expect(pkg.engines?.dsh).toBe('^0.2.3-alpha.4')
    expect(pkg.main).toBe('./lib/index.js')
    expect(pkg.dsh?.client?.platform).toBe('web')
    expect(pkg.exports?.['./client']).toBe('./lib/client.js')
    expect(pkg.dsh?.icon ?? 'icon.svg').toBe('icon.svg')
    expect(pkg.dependencies ?? {}).not.toHaveProperty('cordis')
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
      expect(pkg.scripts ?? {}).not.toHaveProperty(hook)
    }
    for (const required of ['lib/index.js', 'lib/client.js', 'locale/*.json', 'skills-builtin/ns-bug-diagnose/**/*', 'icon.svg', 'cordis.patch.yml', 'docs/DETAIL.md']) {
      expect(pkg.files).toContain(required)
    }
  })

  it('keeps zh and en locale dictionaries synchronized with docs/DETAIL.md present', () => {
    const zh = JSON.parse(readFileSync(join(root, 'locale/zh.json'), 'utf8'))
    const en = JSON.parse(readFileSync(join(root, 'locale/en.json'), 'utf8'))
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    expect(Object.keys(zh.meta).sort()).toEqual(Object.keys(en.meta).sort())
    for (const [key, val] of Object.entries(zh)) {
      if (key === 'meta') continue
      expect(typeof val).toBe('string')
      expect((val as string).trim().length).toBeGreaterThan(0)
      expect((en[key] as string).trim().length).toBeGreaterThan(0)
    }
    expect(existsSync(join(root, zh.meta.detail))).toBe(true)
    expect(existsSync(join(root, 'icon.svg'))).toBe(true)
  })

  it('disables built-in DSH command-feedback and ui-message-feedback in cordis.patch.yml', () => {
    const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
    expect(patch).toContain('id: novosense-feedback')
    expect(patch).toContain('name: novosense-feedback')
    expect(patch).toMatch(/id:\s*command-feedback[\s\S]*?disabled:\s*true/)
    expect(patch).toMatch(/id:\s*ui-message-feedback[\s\S]*?disabled:\s*true/)
  })

  it('ships built-in ns-bug-diagnose SKILL.md documenting both tools and four quadrants', () => {
    const skillPath = join(root, 'skills-builtin', DIAGNOSE_SKILL_NAME, 'SKILL.md')
    expect(existsSync(skillPath)).toBe(true)
    const text = readFileSync(skillPath, 'utf8')
    expect(text).toContain('name: ns-bug-diagnose')
    expect(text).toContain('feedback_collect_diagnostics')
    expect(text).toContain('feedback_prepare_report')
    for (const quad of ['base_bug', 'skill_prompt', 'env_config', 'external_eda']) {
      expect(text).toContain(quad)
    }
  })

  it('does not expose user-overridable feedbackDir in Cordis Config schema', () => {
    expect(Config.dict ?? {}).not.toHaveProperty('feedbackDir')
  })
})
