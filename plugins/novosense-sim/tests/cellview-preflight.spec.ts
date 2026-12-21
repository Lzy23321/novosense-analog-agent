import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createVirtuosoPreflightTool, preflightCellViewMutation, queryGuiCellViewState,
  resolveLibraryDirFromCdsLib, scanCellViewLocks, verifyOriginalUnchanged,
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

describe('lock-safe preflight', () => {
  it('returns the original without writing when closed, ignoring symlinks and unrelated views', async () => {
    mkdirSync(join(cellDir, 'layout'))
    writeFileSync(join(cellDir, 'layout/layout.oa.cdslck'), '')
    symlinkSync(join(cellDir, 'layout'), join(viewDir, 'alias'))
    symlinkSync(join(viewDir, 'sch.oa'), join(cellDir, 'sym.lck'))
    expect(await preflightCellViewMutation({ ...original, cdsLibPath })).toEqual({
      conflict: false, action: 'direct', original, target: original, conflict_reasons: [], lock_files: [], gui_state: 'closed',
    })
    expect(readdirSync(libDir)).toEqual(['amp'])
  })

  it('parses Cadence lock stakes via shared cdslck parser, separates ProcessCreationTime_UTC from TimeEditLocked, and tracks the saved source', async () => {
    writeFileSync(join(cellDir, 'data.dm'), binary)
    writeFileSync(join(cellDir, 'data.dm.lck'), 'Host: local\nUser=me\nPid 42\nTime yesterday')
    writeFileSync(
      join(viewDir, 'sch.oa.cdslck'),
      [
        'LockStakeVersion 1.1',
        'HostName cad',
        'LoginName dev',
        'ProcessIdentifier 101',
        'ProcessCreationTime_UTC 1700001234',
        'TimeEditLocked today',
        '',
        '# Previous Edit Lock Owner',
        'LockStakeVersion 1.1',
        'HostName oldhost',
        'LoginName olduser',
        'ProcessIdentifier 888',
      ].join('\n'),
    )
    writeFileSync(join(viewDir, 'sch.oa.cdslck.host.101'), binary)
    mkdirSync(join(viewDir, 'sub'))
    writeFileSync(join(viewDir, 'sub/keep'), 'keep')
    writeFileSync(join(viewDir, 'sub/drop.lck'), 'host:user:99:session')
    symlinkSync(join(root, 'cds.lib'), join(viewDir, 'sub/link'))
    const result = await preflightCellViewMutation(
      { ...original, cdsLibPath },
      { cdslckOptions: { localHostname: 'myhost', procReader: { readProcStat: () => ({ kind: 'not_found' }), readBootTimeSec: () => 1_700_000_000 } } },
    )
    expect(result).toMatchObject({ action: 'draft_fork', conflict: true, original, gui_state: 'closed', source_oa_sha256: sha })
    expect(result.lock_files).toHaveLength(4)
    expect(result.lock_files).toEqual(expect.arrayContaining([
      expect.objectContaining({ host: 'local', user: 'me', pid: 42, time: 'yesterday', status: 'remote_host' }),
      expect.objectContaining({
        host: 'cad', user: 'dev', pid: 101, time: 'today',
        process_creation_time_utc: 1700001234, status: 'remote_host',
      }),
      expect.objectContaining({ host: 'host', user: 'user', pid: 99, status: 'remote_host' }),
      expect.objectContaining({ path: join(viewDir, 'sch.oa.cdslck.host.101'), status: 'unknown' }),
    ]))
    expect(result.target.cell).toMatch(/^amp__ai_draft_[a-f0-9]{6}$/)
    expect(result.engineer_notice).toContain(`analog/${result.target.cell}/schematic`)
    expect(result.engineer_notice).toMatch(/锁文件.*验证.*确认.*合并/)
    const draft = join(libDir, result.target.cell)
    expect(result.draft_dir).toBe(draft)
    expect(readFileSync(join(draft, 'data.dm'))).toEqual(binary)
    expect(readFileSync(join(draft, 'schematic/sch.oa'))).toEqual(binary)
    expect(readdirSync(join(draft, 'schematic/sub'))).toEqual(['keep'])
    expect(await scanCellViewLocks(join(draft, 'schematic'))).toEqual([])
    expect(JSON.parse(readFileSync(join(draft, '.novosense-draft.json'), 'utf8'))).toEqual({
      original, draft: result.target, source_oa_sha256: sha, reasons: result.conflict_reasons, created_at: expect.any(String),
    })
    expect(await verifyOriginalUnchanged(viewDir, sha)).toBe(true)
    writeFileSync(join(viewDir, 'sch.oa'), 'new save')
    expect(await verifyOriginalUnchanged(viewDir, sha)).toBe(false)
    expect(readFileSync(join(draft, 'schematic/sch.oa'))).toEqual(binary)
  })

  it('conservatively chooses draft_fork on uncertain, conflicting, or remote locks', async () => {
    writeFileSync(
      join(viewDir, 'sch.oa.cdslck'),
      'LockStakeVersion 1.1\nHostName h1\nHostName h2\nProcessIdentifier 101\n',
    )
    const result = await preflightCellViewMutation({ ...original, cdsLibPath })
    expect(result.action).toBe('draft_fork')
    expect(result.conflict).toBe(true)
    expect(result.lock_files[0]?.status).toBe('unknown')
  })

  it('detects an isolated cell-level binary lock and hashes every OA in nonstandard views', async () => {
    writeFileSync(join(cellDir, 'data.dm.lck'), binary)
    const custom = join(cellDir, 'custom')
    mkdirSync(custom)
    writeFileSync(join(custom, 'second.oa'), binary)
    writeFileSync(join(custom, 'first.oa'), 'first')
    const result = await preflightCellViewMutation({ ...original, cdsLibPath, view: 'custom' })
    expect(result.action).toBe('draft_fork')
    const hash = result.source_oa_sha256 ?? ''
    expect(await verifyOriginalUnchanged(custom, hash)).toBe(true)
    writeFileSync(join(custom, 'second.oa'), 'second')
    expect(await verifyOriginalUnchanged(custom, hash)).toBe(false)
  })

  it.each(['lib', 'cell', 'view', 'draftLib', 'draftCell'])('rejects traversal via %s even without a conflict', async field => {
    for (const invalid of ['../evil', 'a/b', 'a\\b', '..', 'a\0b', 'x"()']) {
      await expect(preflightCellViewMutation({ ...original, cdsLibPath, [field]: invalid })).rejects.toThrow(/Invalid/)
    }
  })

  it('never overwrites existing drafts, follows linked directories or leaves failed copies', async () => {
    writeFileSync(join(viewDir, 'sch.oa.cdslck'), '')
    const input = { ...original, cdsLibPath, draftCell: 'amp' }
    await expect(preflightCellViewMutation(input)).rejects.toThrow(/EEXIST/)
    expect(readFileSync(join(viewDir, 'sch.oa'))).toEqual(binary)
    symlinkSync(libDir, join(root, 'alias'))
    writeFileSync(cdsLibPath, 'DEFINE analog lib\nDEFINE other alias')
    await expect(preflightCellViewMutation({ ...input, draftLib: 'other', draftCell: 'new' })).rejects.toThrow(/symlinks/)
    rmSync(join(viewDir, 'sch.oa'))
    symlinkSync(cdsLibPath, join(viewDir, 'sch.oa'))
    await expect(preflightCellViewMutation({ ...input, draftCell: 'new' })).rejects.toThrow(/OA file missing/)
    expect(existsSync(join(libDir, 'new'))).toBe(false)
  })

  it('allows only one concurrent writer for an explicitly requested draft name', async () => {
    writeFileSync(join(viewDir, 'sch.oa.cdslck'), '')
    const input = { ...original, cdsLibPath, draftCell: 'shared_draft' }
    const writes = await Promise.allSettled([preflightCellViewMutation(input), preflightCellViewMutation(input)])
    expect(writes.map(write => write.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(writes).toContainEqual(expect.objectContaining({ reason: expect.objectContaining({ code: 'EEXIST' }) }))
    expect(readFileSync(join(libDir, 'shared_draft/schematic/sch.oa'))).toEqual(binary)
    expect(readFileSync(join(viewDir, 'sch.oa'))).toEqual(binary)
  })
})

describe('GUI preflight policy (no unsolicited desktop GUI probing)', () => {
  it('never executes SKILL on an unsolicited user desktop GUI and conservatively forks a draft', async () => {
    const alias = join(root, 'alias.lib')
    symlinkSync(cdsLibPath, alias)
    register(process.pid, 'gui', alias)
    register(process.ppid, 'managed_xvfb', cdsLibPath)
    const probeGui = vi.fn(async () => 'closed' as const)

    const result = await preflightCellViewMutation({ ...original, cdsLibPath }, { probeGui })
    expect(probeGui).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      conflict: true,
      action: 'draft_fork',
      lock_files: [],
      gui_state: 'unknown_busy',
    })
    expect(result.conflict_reasons[0]).toContain('不主动探测')
    expect(result.target.cell).not.toBe(original.cell)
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

  it('probes an explicitly requested instanceId and respects cancellation without creating a draft', async () => {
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
    'forks for explicit instanceId state %s even without disk locks',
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
        action: 'draft_fork',
        lock_files: [],
        gui_state: state === 'ciw_busy' ? 'unknown_busy' : state,
      })
      expect(result.target.cell).not.toBe(original.cell)
    },
  )

  it('returns unknown_busy (never closed) when an explicit instanceId is missing or unreachable', async () => {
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

  it('uses the registered endpoint, checks PID and rejects unknown responses in the Python probe when instanceId is explicit', async () => {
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

it('discovers the session cds.lib and renders a custom draft target with the engineer notice', async () => {
  mkdirSync(join(root, 'scratch'))
  writeFileSync(cdsLibPath, 'DEFINE analog lib\nDEFINE scratch scratch')
  writeFileSync(join(viewDir, 'sch.oa.cdslck'), 'User test')
  const tool = createVirtuosoPreflightTool({ getWorkspaceDir: () => cellDir })
  expect(tool.name).toBe('virtuoso_preflight_cellview')
  const args = { ...original, draft_lib: 'scratch', draft_cell: 'review' }
  const exec = { signal: new AbortController().signal } as ToolRunContext
  const result = await tool.execute(args, exec)
  expect(result).toMatchObject({ action: 'draft_fork', target: { lib: 'scratch', cell: 'review', view: 'schematic' } })
  const text = tool.output.render(args, JSON.parse(JSON.stringify(result)))
  expect(text).toEqual([{ type: 'text', text: expect.stringMatching(/scratch\/review\/schematic.*确认是否合并/) }])
  expect(readFileSync(join(root, 'scratch/review/schematic/sch.oa'))).toEqual(binary)
})
