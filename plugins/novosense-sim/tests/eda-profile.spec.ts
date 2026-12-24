import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  describeEdaProfile,
  listConfiguredEdaProfiles,
  parseEdaProfilesMap,
  readProjectEdaProfileName,
  resolveEdaProfile,
} from '../src/eda-profile.ts'
import { buildEdaCommand } from '../src/paths.ts'

const temps: string[] = []
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ns-eda-prof-'))
  temps.push(dir)
  return dir
}

function writeSafeScript(dir: string, name: string, content: string): string {
  const file = join(dir, name)
  writeFileSync(file, content, { encoding: 'utf8', mode: 0o644 })
  chmodSync(file, 0o644)
  return file
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of temps.splice(0)) {
    try {
      chmodSync(dir, 0o700)
    } catch {
      // allow-silent-catch: Temporary directory may already be removable or deleted.
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('eda-profile parsing and validation', () => {
  it('parses valid NOVOSENSE_EDA_PROFILES map and lists configured profiles', () => {
    const raw = 'ic618=/apps/eda/env/ic618.csh, ic251=/apps/eda/env/ic251.sh ,ic_26.1-a=/opt/ic261.csh'
    const map = parseEdaProfilesMap(raw)
    expect([...map.entries()]).toEqual([
      ['ic618', '/apps/eda/env/ic618.csh'],
      ['ic251', '/apps/eda/env/ic251.sh'],
      ['ic_26.1-a', '/opt/ic261.csh'],
    ])
    expect(listConfiguredEdaProfiles({ NOVOSENSE_EDA_PROFILES: raw })).toEqual(['ic618', 'ic251', 'ic_26.1-a'])
    expect(parseEdaProfilesMap(undefined).size).toBe(0)
    expect(parseEdaProfilesMap('   ').size).toBe(0)
  })

  it('rejects duplicate names, invalid names, relative paths, and shell metacharacters', () => {
    expect(() => parseEdaProfilesMap('ic618=/a.sh,ic618=/b.sh')).toThrow(/Duplicate/)
    expect(() => parseEdaProfilesMap('bad_entry_no_eq')).toThrow(/expected "name=\/abs\/path"/)
    for (const badName of ['-ic618', '.ic618', 'ic 618', 'ic/618', 'a'.repeat(33), '中文']) {
      expect(() => parseEdaProfilesMap(`${badName}=/apps/env.sh`), badName).toThrow(/Invalid EDA profile name/)
    }
    for (const badPath of [
      'relative/ic618.sh',
      '$HOME/ic618.sh',
      '/apps/`id`/ic618.sh',
      '/apps/a;id.sh',
      '/apps/a\nid.sh',
      '/apps/$(whoami).sh',
    ]) {
      expect(() => parseEdaProfilesMap(`ic618=${badPath}`), badPath).toThrow(/Invalid EDA profile script path/)
    }
  })

  it('follows the exact priority chain: explicit_param > project_file > env_profile > legacy_script > auto_detect/none', () => {
    const dir = makeTemp()
    const ws = join(dir, 'ws')
    mkdirSync(join(ws, '.novalab'), { recursive: true, mode: 0o700 })
    const ic618 = writeSafeScript(dir, 'ic618.sh', 'export VER=618\n')
    const ic251 = writeSafeScript(dir, 'ic251.sh', 'export VER=251\n')
    const ic261 = writeSafeScript(dir, 'ic261.sh', 'export VER=261\n')
    const legacy = writeSafeScript(dir, 'legacy.sh', 'export VER=legacy\n')
    const envLegacy = writeSafeScript(dir, 'env-legacy.sh', 'export VER=env-legacy\n')
    const profiles = `ic618=${ic618},ic251=${ic251},ic261=${ic261}`

    writeFileSync(join(ws, '.novalab', 'eda-profile'), 'ic251\n', { mode: 0o644 })

    // 1. explicit_param beats project_file, env_profile, legacy_script
    const r1 = resolveEdaProfile({
      profileName: 'ic618',
      explicitScript: legacy,
      workspaceDir: ws,
      env: { NOVOSENSE_EDA_PROFILES: profiles, NOVOSENSE_EDA_PROFILE: 'ic261', NOVOSENSE_EDA_ENV_SCRIPT: envLegacy },
    })
    expect(r1).toEqual({
      name: 'ic618',
      scriptPath: realpathSync(ic618),
      key: `profile:ic618:${realpathSync(ic618)}`,
      source: 'explicit_param',
    })

    // 2. project_file beats env_profile, legacy_script
    const r2 = resolveEdaProfile({
      explicitScript: legacy,
      workspaceDir: ws,
      env: { NOVOSENSE_EDA_PROFILES: profiles, NOVOSENSE_EDA_PROFILE: 'ic261', NOVOSENSE_EDA_ENV_SCRIPT: envLegacy },
    })
    expect(r2).toEqual({
      name: 'ic251',
      scriptPath: realpathSync(ic251),
      key: `profile:ic251:${realpathSync(ic251)}`,
      source: 'project_file',
    })

    // 3. env_profile beats legacy_script when no project file
    const emptyWs = join(dir, 'empty-ws')
    mkdirSync(emptyWs, { mode: 0o700 })
    const r3 = resolveEdaProfile({
      explicitScript: legacy,
      workspaceDir: emptyWs,
      env: { NOVOSENSE_EDA_PROFILES: profiles, NOVOSENSE_EDA_PROFILE: 'ic261', NOVOSENSE_EDA_ENV_SCRIPT: envLegacy },
    })
    expect(r3).toEqual({
      name: 'ic261',
      scriptPath: realpathSync(ic261),
      key: `profile:ic261:${realpathSync(ic261)}`,
      source: 'env_profile',
    })

    // 4a. explicitScript when no named profile requested
    const r4a = resolveEdaProfile({
      explicitScript: legacy,
      workspaceDir: emptyWs,
      env: { NOVOSENSE_EDA_PROFILES: profiles, NOVOSENSE_EDA_ENV_SCRIPT: envLegacy },
    })
    expect(r4a).toEqual({
      scriptPath: realpathSync(legacy),
      key: `script:${realpathSync(legacy)}`,
      source: 'legacy_script',
    })

    // 4b. NOVOSENSE_EDA_ENV_SCRIPT when no named profile or explicitScript
    const r4b = resolveEdaProfile({
      workspaceDir: emptyWs,
      env: { NOVOSENSE_EDA_PROFILES: profiles, NOVOSENSE_EDA_ENV_SCRIPT: envLegacy },
    })
    expect(r4b).toEqual({
      scriptPath: realpathSync(envLegacy),
      key: `script:${realpathSync(envLegacy)}`,
      source: 'legacy_script',
    })
  })

  it('fails fast on unknown, unconfigured, missing, non-regular, world-writable, or unsafe-parent profile scripts without falling back', () => {
    const dir = makeTemp()
    const valid = writeSafeScript(dir, 'valid.sh', 'export VER=1\n')
    const legacy = writeSafeScript(dir, 'legacy.sh', 'export VER=legacy\n')

    // Empty NOVOSENSE_EDA_PROFILES -> throws even when legacy script is valid
    expect(() => resolveEdaProfile({
      profileName: 'ic618',
      explicitScript: legacy,
      env: { NOVOSENSE_EDA_ENV_SCRIPT: legacy },
    })).toThrow(/NOVOSENSE_EDA_PROFILES is not configured/)

    // Unknown profile -> throws and lists available profiles, never falls back to legacy
    expect(() => resolveEdaProfile({
      profileName: 'ic999',
      explicitScript: legacy,
      env: { NOVOSENSE_EDA_PROFILES: `ic618=${valid}`, NOVOSENSE_EDA_ENV_SCRIPT: legacy },
    })).toThrow(/Unknown EDA profile "ic999".*Configured profiles: ic618/)

    // Missing script file
    expect(() => resolveEdaProfile({
      profileName: 'ic618',
      env: { NOVOSENSE_EDA_PROFILES: `ic618=${join(dir, 'does-not-exist.csh')}`, NOVOSENSE_EDA_ENV_SCRIPT: legacy },
    })).toThrow(/does not exist/)

    // Directory instead of regular file
    const subDir = join(dir, 'as-dir')
    mkdirSync(subDir, { mode: 0o755 })
    expect(() => resolveEdaProfile({
      profileName: 'ic618',
      env: { NOVOSENSE_EDA_PROFILES: `ic618=${subDir}` },
    })).toThrow(/regular file/)

    // World-writable script file (0666)
    const wwFile = join(dir, 'world-writable.sh')
    writeFileSync(wwFile, 'export X=1\n')
    chmodSync(wwFile, 0o666)
    expect(() => resolveEdaProfile({
      profileName: 'ic618',
      env: { NOVOSENSE_EDA_PROFILES: `ic618=${wwFile}` },
    })).toThrow(/world-writable/)

    // World-writable parent directory WITHOUT sticky bit (0777)
    const wwParent = join(dir, 'ww-parent')
    mkdirSync(wwParent)
    chmodSync(wwParent, 0o777)
    const nested = writeSafeScript(wwParent, 'env.sh', 'export X=1\n')
    expect(() => resolveEdaProfile({
      profileName: 'ic618',
      env: { NOVOSENSE_EDA_PROFILES: `ic618=${nested}` },
    })).toThrow(/world-writable without sticky bit/)

    // Unreadable script (only meaningful when not root)
    if (process.getuid?.() !== 0) {
      const noRead = writeSafeScript(dir, 'unreadable.sh', 'export X=1\n')
      chmodSync(noRead, 0o000)
      expect(() => resolveEdaProfile({
        profileName: 'ic618',
        env: { NOVOSENSE_EDA_PROFILES: `ic618=${noRead}`, NOVOSENSE_EDA_ENV_SCRIPT: legacy },
      })).toThrow(/not readable/)
      chmodSync(noRead, 0o644)
    }
  })

  it('strictly validates workspace .novalab/eda-profile: rejects symlinks, oversize, multi-line, paths, and never walks parents', () => {
    const dir = makeTemp()
    const parentWs = join(dir, 'parent')
    const childWs = join(parentWs, 'child')
    mkdirSync(join(parentWs, '.novalab'), { recursive: true, mode: 0o700 })
    mkdirSync(childWs, { recursive: true, mode: 0o700 })
    writeFileSync(join(parentWs, '.novalab', 'eda-profile'), 'ic618\n')

    // Never walks parent directories
    expect(readProjectEdaProfileName(childWs)).toBeUndefined()
    expect(readProjectEdaProfileName(parentWs)).toBe('ic618')

    // Symlink .novalab directory rejected
    const symDirWs = join(dir, 'sym-dir-ws')
    mkdirSync(symDirWs, { mode: 0o700 })
    symlinkSync(join(parentWs, '.novalab'), join(symDirWs, '.novalab'))
    expect(() => readProjectEdaProfileName(symDirWs)).toThrow(/symlink/i)

    // Symlink .novalab/eda-profile file rejected
    const symFileWs = join(dir, 'sym-file-ws')
    mkdirSync(join(symFileWs, '.novalab'), { recursive: true, mode: 0o700 })
    symlinkSync(join(parentWs, '.novalab', 'eda-profile'), join(symFileWs, '.novalab', 'eda-profile'))
    expect(() => readProjectEdaProfileName(symFileWs)).toThrow(/symlink/i)

    // Oversize (>256 bytes) rejected
    const bigWs = join(dir, 'big-ws')
    mkdirSync(join(bigWs, '.novalab'), { recursive: true, mode: 0o700 })
    writeFileSync(join(bigWs, '.novalab', 'eda-profile'), 'a'.repeat(257))
    expect(() => readProjectEdaProfileName(bigWs)).toThrow(/exceeds 256 bytes/)

    // Empty, multi-line, and script path content rejected
    const badWs = join(dir, 'bad-ws')
    mkdirSync(join(badWs, '.novalab'), { recursive: true, mode: 0o700 })
    const pf = join(badWs, '.novalab', 'eda-profile')
    writeFileSync(pf, '   \n')
    expect(() => readProjectEdaProfileName(badWs)).toThrow(/empty/)
    writeFileSync(pf, 'ic618\nic251\n')
    expect(() => readProjectEdaProfileName(badWs)).toThrow(/single profile name/)
    writeFileSync(pf, '/apps/eda/env/ic618.csh\n')
    expect(() => readProjectEdaProfileName(badWs)).toThrow(/Invalid EDA profile name/)
  })

  it('fails fast in csh and bash buildEdaCommand wrappers when sourcing fails', () => {
    const dir = makeTemp()
    const marker = join(dir, 'should-not-exist')
    const okCsh = writeSafeScript(dir, 'ok.csh', 'echo noisy_banner\nsetenv NS_TEST_CSH from_csh\n')
    const failExitCsh = writeSafeScript(dir, 'fail-exit.csh', 'exit 7\n')
    const failCmdCsh = writeSafeScript(dir, 'fail-cmd.csh', 'false\n')
    const missingCsh = join(dir, 'missing.csh')
    const failSh = writeSafeScript(dir, 'fail.sh', 'return 9\n')

    const okSpec = buildEdaCommand('bash', ['-c', 'printf "%s|%s" "$NS_TEST_CSH" "$1"', '_', 'arg with space'], okCsh)
    const okRes = spawnSync(okSpec.cmd, okSpec.args, { encoding: 'utf8' })
    expect(okRes.status).toBe(0)
    expect(okRes.stdout).toBe('from_csh|arg with space')

    for (const [scriptPath, expectedCode] of [[failExitCsh, 7], [failCmdCsh, 1], [missingCsh, 1]] as const) {
      const spec = buildEdaCommand('bash', ['-c', `touch "${marker}"`], scriptPath)
      const res = spawnSync(spec.cmd, spec.args, { encoding: 'utf8' })
      expect(res.status, scriptPath).toBe(expectedCode)
    }

    const shSpec = buildEdaCommand('bash', ['-c', `touch "${marker}"`], failSh)
    const shRes = spawnSync(shSpec.cmd, shSpec.args, { encoding: 'utf8' })
    expect(shRes.status).toBe(9)

    // None of the failing wrappers ever executed the target binary
    expect(spawnSync('test', ['-e', marker]).status).not.toBe(0)
  })

  it('bash wrapper preserves set -e inside sourced script and aborts before exec', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eda-bash-sete-'))
    try {
      const script = join(dir, 'fail-midway.sh')
      writeFileSync(script, 'set -e\nfalse\nexport VER=bad\n', { mode: 0o644 })
      const cmd = buildEdaCommand('echo', ['SHOULD_NOT_RUN'], script)
      const res = spawnSync(cmd.cmd, cmd.args, { encoding: 'utf8' })
      expect(res.status).not.toBe(0)
      expect(res.stdout).not.toContain('SHOULD_NOT_RUN')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects intermediate symlink residing in a world-writable non-sticky directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eda-hop-'))
    try {
      const safeDir = join(dir, 'safe')
      const wwDir = join(dir, 'world-writable')
      mkdirSync(safeDir, { mode: 0o755 })
      mkdirSync(wwDir, { mode: 0o777 })
      chmodSync(wwDir, 0o777)
      const target = join(safeDir, 'real.sh')
      writeFileSync(target, 'export IC_VER=618\n', { mode: 0o644 })
      const midLink = join(wwDir, 'mid.sh')
      symlinkSync(target, midLink)
      const entryLink = join(safeDir, 'entry.sh')
      symlinkSync(midLink, entryLink)
      expect(() => resolveEdaProfile({
        profileName: 'ic618',
        env: { NOVOSENSE_EDA_PROFILES: `ic618=${entryLink}` },
      })).toThrow(/world-writable/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a parent directory symlink traversing a world-writable non-sticky directory (A-P1-4)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eda-parent-hop-'))
    try {
      const safeDir = join(dir, 'safe')
      const wwDir = join(dir, 'world-writable')
      const targetDir = join(safeDir, 'real-env')
      mkdirSync(targetDir, { recursive: true, mode: 0o755 })
      mkdirSync(wwDir, { mode: 0o777 })
      chmodSync(wwDir, 0o777)
      const target = join(targetDir, 'ic618.sh')
      writeFileSync(target, 'export IC_VER=618\n', { mode: 0o644 })
      const midDirLink = join(wwDir, 'link-dir')
      symlinkSync(targetDir, midDirLink)
      const parentLink = join(safeDir, 'env-link')
      symlinkSync(midDirLink, parentLink)
      expect(() => resolveEdaProfile({
        profileName: 'ic618',
        env: { NOVOSENSE_EDA_PROFILES: `ic618=${join(parentLink, 'ic618.sh')}` },
      })).toThrow(/world-writable/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})


describe('EDA environment hints at tool registration', () => {
  it('presents only configured names and leaves the project choice to execution', () => {
    const hint = describeEdaProfile({ NOVOSENSE_EDA_PROFILES: 'lab-1=/missing/first.sh,lab.2=/missing/second.sh' })
    expect(hint).toContain('lab-1、lab.2')
    expect(hint).toContain('未设置进程默认名称')
    expect(hint).toContain('.novalab/eda-profile')
    expect(hint).not.toContain('/missing/')
    expect(describeEdaProfile({})).toMatch(/未配置.*省略.*默认初始化脚本/)
  })

  it('does not advertise an invalid default or publish unparsed site values', () => {
    const env = { NOVOSENSE_EDA_PROFILE: 'unknown', NOVOSENSE_EDA_PROFILES: 'lab=/opt/test.sh' }
    expect(describeEdaProfile(env)).toMatch(/lab.*不在列表/)
    expect(describeEdaProfile(env)).not.toContain('unknown')
    expect(describeEdaProfile({ NOVOSENSE_EDA_PROFILE: 'missing' })).toContain('无对应配置')
    const malformed = { NOVOSENSE_EDA_PROFILES: 'broken=/private/a.sh,broken=/private/b.sh' }
    expect(describeEdaProfile(malformed)).toContain('格式错误')
    expect(describeEdaProfile(malformed)).not.toContain('private')
    expect(() => resolveEdaProfile({ env: malformed })).toThrow(/Duplicate/)
  })
})
