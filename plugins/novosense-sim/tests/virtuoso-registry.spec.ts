import { userInfo } from 'node:os'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  findCdsLibNear, listRegisteredVirtuosoInstances, readCurrentBootId, readProcStartTicks,
  resolveVirtuosoRegistryDir, selectVirtuosoInstance, type VirtuosoInstanceRecord,
} from '../src/virtuoso-registry.ts'

describe('Virtuoso instance registry', () => {
  let root: string
  let env: NodeJS.ProcessEnv
  beforeEach(() => {
    root = mkdtempSync('/tmp/novosense-registry-')
    env = { NOVOSENSE_VIRTUOSO_REGISTRY_DIR: root }
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  function record(
    pid: number,
    project = `project-${pid}`,
    kind: VirtuosoInstanceRecord['kind'] = 'gui',
    port = 26000 + pid,
  ): VirtuosoInstanceRecord {
    const cwd = join(root, project)
    return {
      schema_version: 1, instance_id: `${kind}-${pid}-120`, kind, pid, start_ticks: 120, boot_id: 'current',
      host: '127.0.0.1', port, cwd, cds_lib_path: join(cwd, 'cds.lib'), display: `:${pid}`,
      cds_log_path: join(cwd, 'CDS.log'), identity_path: join(cwd, 'identity.txt'), log_path: join(cwd, 'bridge.log'),
      started_at: '2026-12-08T12:00:00Z', updated_at: '2026-12-08T12:01:00Z',
    }
  }

  function write(entry: VirtuosoInstanceRecord) {
    const file = join(root, `${entry.pid}.json`)
    writeFileSync(file, JSON.stringify(entry), { mode: 0o600 })
    return file
  }

  it('resolves a per-user default, the direct override and live proc identity', () => {
    const defaultDir = `/tmp/novalab-${userInfo().username}/virtuoso-instances`
    expect(resolveVirtuosoRegistryDir({})).toBe(defaultDir)
    expect(resolveVirtuosoRegistryDir({ USER: 'forged-user' })).toBe(defaultDir)
    expect(resolveVirtuosoRegistryDir(env)).toBe(root)
    expect(readCurrentBootId()).toMatch(/^[a-f0-9-]{36}$/)
    expect(readProcStartTicks(process.pid)).toBeGreaterThan(0)
    expect(readProcStartTicks(99999999)).toBeNull()
  })

  it('prunes previous boots, dead PIDs and reused PIDs only when enabled; orders live records', () => {
    const stale = [write({ ...record(1), boot_id: 'old' }), write(record(2)), write(record(3))]
    const managed = record(4, 'mixed', 'managed_xvfb')
    const later = { ...record(5), started_at: '2026-12-08T12:00:30Z' }
    const first = record(6)
    for (const item of [managed, later, first]) write(item)
    const options = { env, bootId: 'current', readStartTicks: (pid: number) => pid === 2 ? null : pid === 3 ? 121 : 120 }
    expect(listRegisteredVirtuosoInstances({ ...options, pruneStale: false })).toEqual([first, later, managed])
    expect(stale.every(path => existsSync(path))).toBe(true)
    expect(listRegisteredVirtuosoInstances(options)).toEqual([first, later, managed])
    expect(stale.some(path => existsSync(path))).toBe(false)
  })

  it('allows high unprivileged discovery ports (e.g. 65003) for local GUI while keeping managed_xvfb within 1024..32767', () => {
    const options = { env, bootId: 'current', readStartTicks: () => 120 }
    const target = join(root, 'other')
    writeFileSync(target, JSON.stringify(record(1)), { mode: 0o600 })
    symlinkSync(target, join(root, '1.json'))
    chmodSync(write(record(2)), 0o644)
    write({ ...record(3), host: '192.0.2.1' })
    write(record(4, 'managed-high', 'managed_xvfb', 32768))
    write(record(8, 'managed-65003', 'managed_xvfb', 65003))
    write(record(9, 'gui-overflow', 'gui', 65536))
    write(record(10, 'gui-low', 'gui', 1023))
    write({ ...record(5), instance_id: 'other' })
    writeFileSync(join(root, '6.json'), '{', { mode: 0o600 })
    const valid = record(7)
    const highGui = record(11, 'gui-65003', 'gui', 65003)
    const maxGui = record(12, 'gui-65535', 'gui', 65535)
    write(valid)
    write(highGui)
    write(maxGui)
    expect(listRegisteredVirtuosoInstances(options)).toEqual([valid, highGui, maxGui])
    const alias = join(root, 'alias')
    symlinkSync(root, alias)
    expect(listRegisteredVirtuosoInstances({ ...options, env: { NOVOSENSE_VIRTUOSO_REGISTRY_DIR: alias } })).toEqual([])
    expect(existsSync(target)).toBe(true)
    chmodSync(root, 0o770)
    expect(listRegisteredVirtuosoInstances(options)).toEqual([])
  })

  it('prioritizes explicit ID, canonical cds.lib and workspace, and refuses unrelated-project GUI fallback', () => {
    const first = record(1)
    const second = record(2)
    const both = [first, second]
    mkdirSync(first.cwd)
    writeFileSync(first.cds_lib_path, '')
    const link = join(root, 'alias.lib')
    symlinkSync(first.cds_lib_path, link)
    const criteria = { cdsLibPath: link, workspaceDir: second.cwd }
    expect(selectVirtuosoInstance(both, { ...criteria, instanceId: second.instance_id }).instance).toBe(second)
    expect(selectVirtuosoInstance(both, criteria).instance).toBe(first)
    expect(selectVirtuosoInstance(both, { workspaceDir: second.cwd }).instance).toBe(second)
    expect(selectVirtuosoInstance(both, { workspaceDir: join(second.cwd, 'sub') }).instance).toBe(second)
    expect(selectVirtuosoInstance([first, record(3, 'project-3/sub')], { workspaceDir: join(root, 'project-3') }).instance?.pid).toBe(3)
    // Unrelated workspace or cds.lib must NEVER grab an unrelated project's GUI (even if only 1 exists).
    expect(selectVirtuosoInstance(both, { workspaceDir: second.cwd + '0' })).toMatchObject({ status: 'none', candidates: [], matchReason: 'not_found' })
    expect(selectVirtuosoInstance([first], { workspaceDir: join(root, 'unrelated') })).toMatchObject({ status: 'none', candidates: [], matchReason: 'not_found' })
    expect(selectVirtuosoInstance([first], { cdsLibPath: join(root, 'unrelated', 'cds.lib') })).toMatchObject({ status: 'none', candidates: [], matchReason: 'not_found' })
    expect(selectVirtuosoInstance([first], { instanceId: 'missing' }).status).toBe('none')
    expect(selectVirtuosoInstance([first], {}).instance).toBe(first)
    expect(selectVirtuosoInstance(both, {})).toMatchObject({ status: 'ambiguous', candidates: both })
    expect(selectVirtuosoInstance([], {}).status).toBe('none')
  })

  it('finds cds.lib up to four parents and reports ambiguity instead of implicitly preferring GUI over managed_xvfb', () => {
    const gui = record(1, 'shared')
    const managed = record(2, 'shared', 'managed_xvfb')
    const otherGui = record(3, 'shared')
    const workspaceDir = join(gui.cwd, 'a/b/c/d')
    mkdirSync(join(workspaceDir, 'extra'), { recursive: true })
    writeFileSync(gui.cds_lib_path, '')
    expect(findCdsLibNear(gui.cwd)).toBe(gui.cds_lib_path)
    expect(findCdsLibNear(workspaceDir)).toBe(gui.cds_lib_path)
    expect(findCdsLibNear(join(workspaceDir, 'extra'))).toBeUndefined()
    // No implicit GUI-first when both gui and managed_xvfb share the same cds.lib.
    expect(selectVirtuosoInstance([managed, gui], { workspaceDir })).toMatchObject({
      status: 'ambiguous', candidates: [managed, gui], matchReason: 'cds_lib_path',
    })
    expect(selectVirtuosoInstance([managed, gui], { instanceId: managed.instance_id, workspaceDir }).instance).toBe(managed)
    expect(selectVirtuosoInstance([managed, gui], { instanceId: gui.instance_id, workspaceDir }).instance).toBe(gui)
    expect(selectVirtuosoInstance([managed, gui, otherGui], { cdsLibPath: gui.cds_lib_path })).toMatchObject({
      status: 'ambiguous', candidates: [managed, gui, otherGui],
    })
  })
})
