import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createVirtuosoPreflightTool,
  forkSideBySideCellView,
  preflightCellViewMutation,
  queryGuiCellViewState,
  resolveLibraryDirFromCdsLib,
  scanCellViewLocks,
  verifyOriginalUnchanged,
} from '../src/cellview-preflight.ts'
import { readCurrentBootId, readProcStartTicks, type VirtuosoInstanceRecord } from '../src/virtuoso-registry.ts'

const original = { lib: 'analog', cell: 'amp', view: 'schematic' }
const binary = Buffer.from([0, 255, 75, 1, 12, 0])
const sha = createHash('sha256').update(binary).digest('hex')
let root: string
let cdsLibPath: string
let libDir: string
let cellDir: string
let viewDir: string
let registry: string

beforeEach(() => {
  root = mkdtempSync('/tmp/novosense-preflight-')
  registry = join(root, 'registry')
  mkdirSync(registry, { mode: 0o700 })
  vi.stubEnv('NOVOSENSE_VIRTUOSO_REGISTRY_DIR', registry)
  cdsLibPath = join(root, 'cds.lib')
  libDir = join(root, 'lib')
  cellDir = join(libDir, original.cell)
  viewDir = join(cellDir, original.view)
  mkdirSync(viewDir, { recursive: true })
  writeFileSync(cdsLibPath, 'DEFINE analog lib\n')
  writeFileSync(join(viewDir, 'sch.oa'), binary)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function register(pid = process.pid, kind: VirtuosoInstanceRecord['kind'] = 'gui', path = cdsLibPath) {
  const ticks = readProcStartTicks(pid)
  if (!ticks) throw new Error('Test process not alive')
  const record: VirtuosoInstanceRecord = {
    schema_version: 1, instance_id: `${kind}-${pid}-${ticks}`, pid, kind, start_ticks: ticks,
    boot_id: readCurrentBootId(), cwd: root, host: '127.0.0.1', port: pid === process.pid ? 27741 : 27742,
    cds_lib_path: path, display: ':7', cds_log_path: '', identity_path: '', log_path: '',
    started_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }
  writeFileSync(join(registry, `${pid}.json`), JSON.stringify(record), { mode: 0o600 })
  return record
}

describe('cds.lib discovery', () => {
  it('resolves quoted relative includes, environment variables, comments and canonical cycles', async () => {
    const nested = join(root, 'sub dir')
    mkdirSync(nested)
    symlinkSync(cdsLibPath, join(nested, 'again.lib'))
    writeFileSync(cdsLibPath, '# header\nSOFTINCLUDE absent\nINCLUDE "$SUB/map.lib" -- note\n')
    writeFileSync(join(nested, 'map.lib'), "include again.lib\nsoftinclude 'defs.lib' # inline\n")
    writeFileSync(join(nested, 'defs.lib'), 'DEFINE "analog" "../${NAME} # -- lib" -- ignored')
    expect(await resolveLibraryDirFromCdsLib(cdsLibPath, 'analog', { SUB: 'sub dir', NAME: 'test' }))
      .toBe(join(root, 'test # -- lib'))
    await expect(resolveLibraryDirFromCdsLib(cdsLibPath, 'analog', {})).rejects.toThrow(/Unresolved/)
  })

  it('does not silently use a partial mapping beyond 16 include levels', async () => {
    writeFileSync(cdsLibPath, 'DEFINE analog lib\nINCLUDE 1')
    for (let depth = 1; depth <= 17; depth++) writeFileSync(join(root, String(depth)), `INCLUDE ${depth + 1}`)
    await expect(resolveLibraryDirFromCdsLib(cdsLibPath, 'analog')).rejects.toThrow(/limit/)
  })
})

describe('read-only lock-safe preflight', () => {
  it('returns direct without writing when closed, ignoring symlinks and unrelated views', async () => {
    mkdirSync(join(cellDir, 'layout'))
    writeFileSync(join(cellDir, 'layout/layout.oa.cdslck'), '')
    symlinkSync(join(cellDir, 'layout'), join(viewDir, 'alias'))
    symlinkSync(join(viewDir, 'sch.oa'), join(cellDir, 'sym.lck'))
    expect(await preflightCellViewMutation({ ...original, cdsLibPath })).toEqual({
      conflict: false, action: 'direct', original, target: original, conflict_reasons: [], lock_files: [], gui_state: 'closed',
    })
    expect(readdirSync(libDir)).toEqual(['amp'])
  })

  it('treats confirmed dead local stale locks as non-conflicts without creating any draft', async () => {
    writeFileSync(
      join(viewDir, 'sch.oa.cdslck'),
      [
        'LockStakeVersion 1.1',
        'HostName localbox',
        'LoginName mortal',
        'ProcessIdentifier 999999',
        'ProcessCreationTime_UTC 1700001234',
        'TimeEditLocked today',
      ].join('\n'),
    )
    const result = await preflightCellViewMutation(
      { ...original, cdsLibPath },
      {
        cdslckOptions: {
          localHostname: 'localbox',
          procReader: {
            readProcStat: () => ({ kind: 'not_found' }),
            readBootTimeSec: () => 1_700_000_000,
            getClockTicksPerSec: () => 100,
          },
        },
      },
    )
    expect(result.conflict).toBe(false)
    expect(result.action).toBe('direct')
    expect(result.target).toEqual(original)
    expect(result.lock_files[0]?.status).toBe('stale')
    expect(result.engineer_notice).toContain('遗留锁')
    expect(readdirSync(libDir)).toEqual(['amp'])
  })

  it('reports conflict read-only without auto-forking on remote, alive, or unknown locks', async () => {
    writeFileSync(
      join(viewDir, 'sch.oa.cdslck'),
      [
        'LockStakeVersion 1.1',
        'HostName remote-cad-01',
        'LoginName dev',
        'ProcessIdentifier 101',
        'ProcessCreationTime_UTC 1700001234',
        'TimeEditLocked today',
      ].join('\n'),
    )
    const result = await preflightCellViewMutation(
      { ...original, cdsLibPath },
      { cdslckOptions: { localHostname: 'localbox' } },
    )
    expect(result.conflict).toBe(true)
    expect(result.action).toBe('conflict')
    expect(result.target).toEqual(original)
    expect(result.lock_files[0]?.status).toBe('remote_host')
    expect(result.lock_files[0]?.process_creation_time_utc).toBe(1700001234)
    expect(result.lock_files[0]?.time).toBe('today')
    expect(result.engineer_notice).toContain('未自动创建草稿')
    expect(readdirSync(libDir)).toEqual(['amp'])
  })

  it('reports conflict read-only on malformed/ambiguous locks', async () => {
    writeFileSync(
      join(viewDir, 'sch.oa.cdslck'),
      'LockStakeVersion 1.1\nHostName h1\nHostName h2\nProcessIdentifier 101\n',
    )
    const result = await preflightCellViewMutation({ ...original, cdsLibPath })
    expect(result.action).toBe('conflict')
    expect(result.conflict).toBe(true)
    expect(result.lock_files[0]?.status).toBe('unknown')
    expect(readdirSync(libDir)).toEqual(['amp'])
  })

  it('explicit opt-in forkSideBySideCellView copies safely, hashes OA, and prevents overwrite/traversal', async () => {
    writeFileSync(join(cellDir, 'data.dm'), binary)
    const fork = await forkSideBySideCellView({ ...original, cdsLibPath, draftCell: 'amp_copy' }, ['manual'])
    expect(fork.target).toEqual({ lib: 'analog', cell: 'amp_copy', view: 'schematic' })
    expect(readFileSync(join(fork.draft_dir, 'schematic/sch.oa'))).toEqual(binary)
    expect(await verifyOriginalUnchanged(viewDir, fork.source_oa_sha256)).toBe(true)
    expect(fork.source_oa_sha256).toBe(sha)
    await expect(forkSideBySideCellView({ ...original, cdsLibPath, draftCell: 'amp_copy' }, ['dup'])).rejects.toThrow(/EEXIST/)
    expect(await scanCellViewLocks(join(fork.draft_dir, 'schematic'))).toEqual([])
  })

  it.each(['lib', 'cell', 'view', 'draftLib', 'draftCell'])('rejects traversal via %s', async field => {
    for (const invalid of ['../evil', 'a/b', 'a\\b', '..', 'a\0b', 'x"()']) {
      await expect(preflightCellViewMutation({ ...original, cdsLibPath, [field]: invalid })).rejects.toThrow(/Invalid/)
    }
  })

  it('allows only one concurrent writer for explicit forkSideBySideCellView with the same draft name', async () => {
    const input = { ...original, cdsLibPath, draftCell: 'shared_draft' }
    const writes = await Promise.allSettled([
      forkSideBySideCellView(input, ['manual']),
      forkSideBySideCellView(input, ['manual']),
    ])
    expect(writes.map(write => write.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(writes).toContainEqual(expect.objectContaining({ reason: expect.objectContaining({ code: 'EEXIST' }) }))
    expect(existsSync(join(libDir, 'shared_draft/schematic/sch.oa'))).toBe(true)
  })
})

describe('GUI preflight policy (no unsolicited desktop GUI probing)', () => {
  it('never executes SKILL on an unsolicited user desktop GUI and reports conflict without auto-forking', async () => {
    const alias = join(root, 'alias.lib')
    symlinkSync(cdsLibPath, alias)
    register(process.pid, 'gui', alias)
    register(process.ppid, 'managed_xvfb', cdsLibPath)
    const probeGui = vi.fn(async () => 'closed' as const)

    const result = await preflightCellViewMutation({ ...original, cdsLibPath }, { probeGui })
    expect(probeGui).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      conflict: true,
      action: 'conflict',
      lock_files: [],
      gui_state: 'unknown_busy',
      target: original,
    })
    expect(result.conflict_reasons[0]).toContain('不主动探测')
    expect(readdirSync(libDir)).toEqual(['amp'])
  })

  it('allows direct edit when only a managed_xvfb instance is registered and no disk locks exist', async () => {
    register(process.pid, 'managed_xvfb', cdsLibPath)
    const probeGui = vi.fn(async () => 'open_edit' as const)
    const result = await preflightCellViewMutation({ ...original, cdsLibPath }, { probeGui })
    expect(probeGui).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      conflict: false,
      action: 'direct',
      target: original,
      gui_state: 'closed',
    })
  })

  it('does not probe an unrelated desktop GUI on a different cds.lib', async () => {
    register(process.pid, 'gui', join(root, 'other.lib'))
    const probeGui = vi.fn(async () => 'open_edit' as const)
    expect(await queryGuiCellViewState({ ...original, cdsLibPath }, { probeGui })).toBe('closed')
    expect(probeGui).not.toHaveBeenCalled()
  })

  it('probes an explicitly requested instanceId and respects cancellation', async () => {
    const gui = register()
    const controller = new AbortController()
    const probeGui = async () => {
      controller.abort(new Error('cancelled'))
      return 'unknown_busy' as const
    }
    await expect(
      preflightCellViewMutation({ ...original, cdsLibPath, instanceId: gui.instance_id }, { signal: controller.signal, probeGui }),
    ).rejects.toThrow('cancelled')
    expect(readdirSync(libDir)).toEqual(['amp'])
  })

  it.each(['open_readonly', 'open_edit', 'open_unsaved', 'ciw_busy', 'unknown_busy'] as const)(
    'reports conflict read-only for explicit instanceId state %s',
    async state => {
      const alias = join(root, 'alias.lib')
      symlinkSync(cdsLibPath, alias)
      const gui = register(process.pid, 'gui', alias)
      register(process.ppid, 'managed_xvfb')
      const probeGui = vi.fn(async () => state)
      const result = await preflightCellViewMutation({ ...original, cdsLibPath, instanceId: gui.instance_id }, { probeGui })
      expect(probeGui).toHaveBeenCalledExactlyOnceWith(gui, original, expect.any(AbortSignal))
      expect(result).toMatchObject({
        conflict: true,
        action: 'conflict',
        lock_files: [],
        gui_state: state === 'ciw_busy' ? 'unknown_busy' : state,
        target: original,
      })
      expect(readdirSync(libDir)).toEqual(['amp'])
    },
  )

  it('returns unknown_busy when an explicit instanceId is missing or unreachable', async () => {
    const gui = register()
    const probeGui = vi.fn(async () => {
      throw new Error('unreachable')
    })
    expect(await queryGuiCellViewState({ ...original, cdsLibPath, instanceId: gui.instance_id }, { probeGui })).toBe('unknown_busy')
    expect(probeGui).toHaveBeenCalledTimes(1)
    expect(await queryGuiCellViewState({ ...original, cdsLibPath, instanceId: 'gui-999999-1' }, { probeGui })).toBe('unknown_busy')
    expect(probeGui).toHaveBeenCalledTimes(1)
  })

  it('rejects a foreign session managed_xvfb instanceId before probing SKILL', async () => {
    const foreign = register(process.pid, 'managed_xvfb', cdsLibPath)
    const probeGui = vi.fn(async () => 'closed' as const)
    expect(await queryGuiCellViewState(
      { ...original, cdsLibPath, instanceId: foreign.instance_id },
      { probeGui, allowedManagedIds: new Set(['managed-other-session']) },
    )).toBe('unknown_busy')
    expect(probeGui).not.toHaveBeenCalled()
    expect(await queryGuiCellViewState(
      { ...original, cdsLibPath, instanceId: foreign.instance_id },
      { probeGui, allowedManagedIds: new Set([foreign.instance_id]) },
    )).toBe('closed')
    expect(probeGui).toHaveBeenCalledTimes(1)
  })

  it('uses the registered endpoint, checks PID and rejects unknown responses in Python probe', async () => {
    const gui = register()
    writeFileSync(join(root, 'virtuoso_bridge.py'), `
from types import SimpleNamespace
import os
class VirtuosoClient:
    @classmethod
    def local(cls, host, port, timeout):
        assert host == '127.0.0.1' and port == ${gui.port} and timeout <= 2
        return cls()
    def _ensure_daemon_capabilities(self, deadline):
        return dict(virtuoso_pid=int(os.environ['TEST_PID']))
    def execute_skill(self, skill, timeout, retry_connect):
        assert 'dbGetOpenCellViews()' in skill and 'modifiedButNotSaved' in skill
        assert 'cv~>cellName=="amp"' in skill and not retry_connect
        return SimpleNamespace(ok=True, output=os.environ['TEST_OUTPUT'])
`)
    const env = { ...process.env, NOVOSENSE_BASE_DIR: '', PYTHONPATH: root, TEST_PID: String(gui.pid), TEST_OUTPUT: '"open_unsaved"' }
    const input = { ...original, cdsLibPath, instanceId: gui.instance_id }
    expect(await queryGuiCellViewState(input, { env })).toBe('open_unsaved')
    env.TEST_OUTPUT = 'nil'
    expect(await queryGuiCellViewState(input, { env })).toBe('unknown_busy')
    env.TEST_PID = '1'
    env.TEST_OUTPUT = 'closed'
    expect(await queryGuiCellViewState(input, { env })).toBe('unknown_busy')
  })
})

it('still reports conflict when a stale lock coexists with an active alive lock', async () => {
  writeFileSync(join(viewDir, 'sch.oa.cdslck'), 'LockStakeVersion 1.1\nHostName localbox\nProcessIdentifier 999999\n')
  writeFileSync(join(cellDir, 'data.dm.cdslck'), 'LockStakeVersion 1.1\nHostName localbox\nProcessIdentifier 101\nProcessCreationTime_UTC 1700001000\n')
  const result = await preflightCellViewMutation(
    { ...original, cdsLibPath },
    {
      cdslckOptions: {
        localHostname: 'localbox',
        procReader: {
          readProcStat: pid => (pid === 101 ? { kind: 'ok', state: 'S', startTicks: 100_000 } : { kind: 'not_found' }),
          readBootTimeSec: () => 1_700_000_000,
          getClockTicksPerSec: () => 100,
        },
      },
    },
  )
  expect(result.conflict).toBe(true)
  expect(result.action).toBe('conflict')
  expect(result.conflict_reasons).toEqual(['检测到活动 Cadence 锁文件'])
  expect(readdirSync(libDir)).toEqual(['amp'])
})

it('discovers session cds.lib and returns read-only conflict notice without creating files', async () => {
  writeFileSync(join(viewDir, 'sch.oa.cdslck'), 'User test')
  const tool = createVirtuosoPreflightTool({ getWorkspaceDir: () => cellDir })
  expect(tool.name).toBe('virtuoso_preflight_cellview')
  expect(tool.isConcurrencySafe?.(original)).toBe(true)
  expect(Object.hasOwn(tool.parameters.properties ?? {}, 'draft_lib')).toBe(false)
  expect(Object.hasOwn(tool.parameters.properties ?? {}, 'draft_cell')).toBe(false)
  const exec = { signal: new AbortController().signal } as ToolRunContext
  const result = await tool.execute({ ...original }, exec)
  expect(result).toMatchObject({ action: 'conflict', conflict: true, target: original })
  const text = tool.output.render(original, JSON.parse(JSON.stringify(result)))
  expect(text).toEqual([{ type: 'text', text: expect.stringMatching(/未自动创建草稿/) }])
  expect(readdirSync(libDir)).toEqual(['amp'])
})
