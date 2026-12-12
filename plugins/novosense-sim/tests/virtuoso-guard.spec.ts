import { createServer } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readCurrentBootId, readProcStartTicks, type VirtuosoInstanceRecord } from '../src/virtuoso-registry.ts'
import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PreToolDecision, ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools'

vi.mock('react', () => ({
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: { ...(props ?? {}), children },
  }),
  useState: <T,>(initial: T | (() => T)) => [typeof initial === 'function' ? (initial as () => T)() : initial, vi.fn()],
}))
import {
  createVirtuosoCheckTool,
  createVirtuosoDismissDialogTool,
  createVirtuosoListInstancesTool,
  dismissVirtuosoDialog,
  detectDirectVirtuosoCommand,
  installVirtuosoBashApprovalHook,
  probeVirtuosoConnection,
  formatVirtuosoProbeMessage,
  resolveBridgePortFromEnv,
  VIRTUOSO_CHECK_META_KIND,
  type BashApprovalHookContext,
} from '../src/virtuoso-guard.ts'
import {
  buildCardModel,
  copyText,
  isVirtuosoCheckMeta,
  VIRTUOSO_GUARD_TURN_KEY,
  virtuosoGuardTurnDefinition,
  VirtuosoStatusTail,
  type VirtuosoCheckMeta,
} from '../src/client.ts'

describe('detectDirectVirtuosoCommand', () => {
  it('detects direct virtuoso / icfb / layoutPlus invocations including wrappers and paths', () => {
    const positives = [
      ['virtuoso -nograph -restore dump.il', 'virtuoso'],
      ['cd /tmp && RB_PORT=27000 virtuoso &', 'virtuoso'],
      ['timeout 60 /eda/cadence/IC261/bin/virtuoso -nograph', 'virtuoso'],
      ['env FOO=1 nohup icfb -nograph', 'icfb'],
      ['(layoutPlus -nograph -replay test.il)', 'layoutPlus'],
      ['if true; then nice -n 5 virtuoso -nograph; fi', 'virtuoso'],
    ] as const

    for (const [cmd, expectedBin] of positives) {
      const hit = detectDirectVirtuosoCommand(cmd)
      expect(hit.matched, cmd).toBe(true)
      if (hit.matched) {
        expect(hit.executable).toBe(expectedBin)
      }
    }
  })

  it('does not false-positive on virtuoso-bridge, ocean, args, quotes, comments, version checks, or heredocs', () => {
    const negatives = [
      'virtuoso-bridge status',
      'virtuoso-bridge skill-find schCreateSymbolPin',
      'virtuoso-bridge skill-info schCreateSymbolPin',
      'which virtuoso',
      'ls -la /eda/cadence/IC261/tools.lnx86/dfII/bin/64bit/virtuoso',
      'grep "virtuoso -nograph" run.log',
      'echo "please run RB_PORT=27000 virtuoso &"',
      '# virtuoso -nograph -restore dump.il',
      'ocean -nograph < export.ocn',
      'python3 -c "import virtuoso_bridge; print(1)"',
      'virtuoso -W',
      'virtuoso -version',
      'virtuoso --help',
      "cat <<'EOF' > /tmp/note.txt\nvirtuoso -nograph -restore dump.il\nEOF\necho done",
      "python3 - <<'PY'\n# virtuoso -nograph\nprint('virtuoso')\nPY",
    ]

    for (const cmd of negatives) {
      const hit = detectDirectVirtuosoCommand(cmd)
      expect(hit.matched, `unexpected match for: ${cmd}`).toBe(false)
    }
  })
})

describe('createVirtuosoCheckTool', () => {
  const SETUP_PATH = '/home/mortal/.local/state/virtuoso_bridge/local/virtuoso_setup.il'

  function makeExec() {
    const concludeTurn = vi.fn()
    const exec = {
      signal: new AbortController().signal,
      callId: 'call-1',
      rootCallId: 'call-1',
      name: 'virtuoso_check_connection',
      arguments: {},
      deferContext: vi.fn(),
      concludeTurn,
      agent: { session: { id: 'sess-1' } },
    } as unknown as ToolRunContext
    return { exec, concludeTurn }
  }

  describe('local instance routing', () => {
    let root: string
    afterEach(() => {
      vi.unstubAllEnvs()
      if (root) rmSync(root, { recursive: true, force: true })
    })

    function fixture() {
      root = mkdtempSync('/tmp/novosense-guard-')
      function register(pid: number, port: number, kind: VirtuosoInstanceRecord['kind']) {
        const ticks = readProcStartTicks(pid)
        if (ticks === null) throw new Error('Missing test PID')
        const cwd = resolve(root, String(port))
        mkdirSync(cwd)
        const record: VirtuosoInstanceRecord = {
          schema_version: 1, instance_id: `${kind}-${pid}-${ticks}`, pid, start_ticks: ticks, kind,
          host: '127.0.0.1', port, boot_id: readCurrentBootId(), display: `:${port}`, cwd,
          cds_lib_path: resolve(cwd, 'cds.lib'), cds_log_path: resolve(cwd, 'CDS.log'),
          identity_path: resolve(cwd, 'identity.txt'), log_path: resolve(cwd, 'bridge.log'),
          started_at: '2026-12-08T12:00:00Z', updated_at: '2026-12-08T12:01:00Z',
        }
        writeFileSync(record.cds_lib_path, '')
        writeFileSync(record.cds_log_path, `log for ${port}`)
        writeFileSync(resolve(root, `${pid}.json`), JSON.stringify(record), { mode: 0o600 })
        return record
      }
      const first = register(process.pid, 27001, 'gui')
      const second = register(process.ppid, 27002, 'managed_xvfb')
      const env = { NOVOSENSE_VIRTUOSO_REGISTRY_DIR: root, PYTHONPATH: root, DISPLAY: ':wrong', CDS_LOG: first.cds_log_path }
      const pythonBin = 'python3.11'
      const bridge = resolve(root, 'virtuoso_bridge')
      mkdirSync(resolve(bridge, 'virtuoso'), { recursive: true })
      writeFileSync(resolve(bridge, '__init__.py'), `
import os
class daemon_auth:
    DaemonAuthError = PermissionError
class VirtuosoClient:
    @classmethod
    def local(cls, host, port, timeout):
        assert host == '127.0.0.1'
        assert all(os.environ[key] == str(port) for key in ('RB_PORT_OVERRIDE', 'VB_LOCAL_PORT', 'VB_REMOTE_PORT'))
        raise RuntimeError('IPC lane is busy')
    @classmethod
    def from_env(cls, timeout):
        raise RuntimeError('IPC lane is busy')
`)
      writeFileSync(resolve(bridge, 'models.py'), 'class ExecutionStatus: pass')
      writeFileSync(resolve(bridge, 'virtuoso/dialogs.py'), `
from types import SimpleNamespace as DialogTarget
def parse_inspection(payload, target):
    return DialogTarget(status='blocked', dialogs=payload)
`)
      writeFileSync(resolve(bridge, 'virtuoso/x11.py'), `
import os
def inspect_dialogs(*args, pid, display, **kwargs):
    assert str(pid) == os.environ['RB_VIRTUOSO_PID']
    return [dict(window_id='0x123', title=f'{pid} on {display}')]
def dismiss_window(*args, pid, display, **kwargs):
    assert display == ':' + os.environ['VB_LOCAL_PORT']
    assert str(pid) == os.environ['RB_VIRTUOSO_PID']
    return [dict(status='closed', closure_confirmed=True, still_mapped=False)]
`)
      return { first, second, env, pythonBin }
    }

    it('routes by session even with a launcher-derived override; preserves forced ports', async () => {
      const { first, second, env, pythonBin } = fixture()
      const derived = { ...env, RB_PORT_OVERRIDE: '28000', NOVOSENSE_BRIDGE_PORT: '28000', NOVOSENSE_BRIDGE_PORT_SOURCE: 'derived' }
      const tool = createVirtuosoCheckTool({
        getWorkspaceDir: id => id === 'sess-1' ? second.cwd : first.cwd,
        probeFn: options => probeVirtuosoConnection({ ...options, env: derived, pythonBin }),
      })
      const { exec } = makeExec()
      expect(await tool.execute({}, exec)).toMatchObject({
        status: 'ciw_busy', instance_id: second.instance_id, port: second.port, virtuoso_pid: second.pid,
        cds_log_tail: 'log for 27002', dialogs: [{ title: `${second.pid} on ${second.display}` }],
      })
      expect(await tool.execute({ instance_id: first.instance_id }, exec)).toMatchObject({ port: first.port })
      expect(await probeVirtuosoConnection({ env: { ...env, RB_PORT_OVERRIDE: '28000' }, pythonBin })).toMatchObject({
        status: 'ciw_busy', port: 28000, virtuoso_pid: null,
      })
      expect(await probeVirtuosoConnection({ env, pythonBin, targetPort: 28001, targetCdsLogPath: second.cds_log_path })).toMatchObject({
        status: 'ciw_busy', port: 28001, cds_log_tail: 'log for 27002',
      })
    })

    it('renders copyable candidates without probing, leaking identity paths or choosing a port', async () => {
      const { first, second, env } = fixture()
      const tool = createVirtuosoCheckTool({ probeFn: () => probeVirtuosoConnection({ env, pythonBin: '/must/not/run' }) })
      const { exec, concludeTurn } = makeExec()
      const value = await tool.execute({}, exec)
      expect(value).toMatchObject({ status: 'ambiguous', connected: false, message: expect.stringContaining('instance_id') })
      expect(concludeTurn).toHaveBeenCalledTimes(1)
      const meta = tool.output.presentationMeta?.({}, JSON.parse(JSON.stringify(value)))
      if (!isVirtuosoCheckMeta(meta)) throw new Error('Missing status card')
      expect(buildCardModel(meta).steps.map(step => step.command)).toEqual([first.instance_id, second.instance_id])
      const rendered = JSON.stringify(VirtuosoStatusTail({ turn: { data: new Map([[VIRTUOSO_GUARD_TURN_KEY, meta]]) } }))
      for (const entry of [first, second]) {
        expect(rendered).toContain(entry.instance_id)
        expect(rendered).toContain(entry.cds_lib_path)
        expect(rendered).toContain(entry.kind)
        expect(rendered).not.toContain(entry.identity_path)
      }
    })

    it('lists only public instance fields and identifies the session workspace', async () => {
      const { second } = fixture()
      vi.stubEnv('NOVOSENSE_VIRTUOSO_REGISTRY_DIR', root)
      const tool = createVirtuosoListInstancesTool({ getWorkspaceDir: () => second.cwd })
      expect(tool.name).toBe('virtuoso_list_instances')
      expect(tool.isConcurrencySafe?.({})).toBe(true)
      const value = await tool.execute({}, makeExec().exec)
      expect(value).toMatchObject({ status: 'matched', matched_instance_id: second.instance_id,
        instances: [expect.objectContaining({ kind: 'gui' }), expect.objectContaining({ display: second.display, cwd: second.cwd })] })
      expect(JSON.stringify(value)).not.toContain('identity_path')
      expect(JSON.stringify(value)).not.toContain('log_path')
      const detached = createVirtuosoListInstancesTool({ getWorkspaceDir: () => { throw new Error('No workspace') } })
      expect(await detached.execute({}, makeExec().exec)).toMatchObject({ status: 'ambiguous' })
    })

    it('dismisses only on the requested PID and display, reading only its own log', async () => {
      const { first, second, pythonBin, env } = fixture()
      const tool = createVirtuosoDismissDialogTool({
        getWorkspaceDir: () => first.cwd,
        dismissFn: options => dismissVirtuosoDialog({ ...options, env, pythonBin }),
      })
      const args = { window_id: '0x123', expected_title: `${second.pid} on ${second.display}`, instance_id: second.instance_id }
      expect(await tool.execute(args, makeExec().exec)).toMatchObject({
        dismissed: true, virtuoso_pid: second.pid, matched_title: args.expected_title, cds_log_tail: 'log for 27002',
      })
      expect(await tool.execute({ ...args, instance_id: 'missing' }, makeExec().exec)).toMatchObject({ dismissed: false })
      const ambiguous = await dismissVirtuosoDialog({ env, windowId: args.window_id, expectedTitle: args.expected_title, pythonBin: '/must/not/run' })
      expect(ambiguous.dismissed).toBe(false)
      expect(ambiguous.detail).toContain('instance_id')
    })

    it('offers a one-time hook command and retains the manual fallback on disconnected cards', async () => {
      const tool = createVirtuosoCheckTool({ probeFn: async () => ({
        connected: false, status: 'not_running', host: '127.0.0.1', port: 27000, virtuoso_pid: null,
        elapsed_ms: 1, setup_path: SETUP_PATH, setup_exists: true, detail: 'refused',
      }) })
      const value = await tool.execute({}, makeExec().exec)
      const command = 'novosense-dsh virtuoso-hook install'
      expect(value).toMatchObject({ message: expect.stringContaining(command) })
      const meta = tool.output.presentationMeta?.({}, JSON.parse(JSON.stringify(value)))
      if (!isVirtuosoCheckMeta(meta)) throw new Error('Missing status card')
      expect(meta.hookCommand).toBe(command)
      expect(buildCardModel(meta).steps.map(step => step.command)).toEqual([command, 'RB_PORT=27000 virtuoso &', `load("${SETUP_PATH}")`])
    })
  })

  it('concludes turn and emits 3-step setup+launch+load commands with cds.lib dir when setup.il does not exist', async () => {
    const tool = createVirtuosoCheckTool({
      resolveLaunchDir: async () => '/home/mortal/Workspace_IC261/virtuoso_workspace_test',
      probeFn: async () => ({
        connected: false,
        status: 'not_running',
        host: '127.0.0.1',
        port: 27000,
        virtuoso_pid: null,
        elapsed_ms: 12,
        setup_path: SETUP_PATH,
        setup_exists: false,
        detail: 'Connection refused',
      }),
    })
    const { exec, concludeTurn } = makeExec()
    const res = await tool.execute({ action_summary: '新建 ai_test_inv 原理图' }, exec) as Record<string, unknown>
    expect(concludeTurn).toHaveBeenCalledTimes(1)
    expect(res.connected).toBe(false)
    expect(String(res.message)).toContain('VB_REMOTE_HOST=localhost VB_REMOTE_PORT=27000 virtuoso-bridge start')
    expect(String(res.message)).toContain('cd /home/mortal/Workspace_IC261/virtuoso_workspace_test && RB_PORT=27000 virtuoso &')
    expect(String(res.message)).toContain(`load("${SETUP_PATH}")`)
  })

  it('concludes turn and omits virtuoso-bridge start when setup.il already exists', async () => {
    const tool = createVirtuosoCheckTool({
      probeFn: async () => ({
        connected: false,
        status: 'not_running',
        host: '127.0.0.1',
        port: 27000,
        virtuoso_pid: null,
        elapsed_ms: 10,
        setup_path: SETUP_PATH,
        setup_exists: true,
        detail: 'Connection refused',
      }),
    })
    const { exec, concludeTurn } = makeExec()
    const res = await tool.execute({}, exec) as Record<string, unknown>
    expect(concludeTurn).toHaveBeenCalledTimes(1)
    expect(String(res.message)).not.toContain('virtuoso-bridge start')
    expect(String(res.message)).toContain('RB_PORT=27000 virtuoso &')
    expect(String(res.message)).toContain(`load("${SETUP_PATH}")`)
  })

  it('does NOT concludeTurn on CIW busy so the agent can read dialogs/CDS.log and self-heal via virtuoso_dismiss_dialog', async () => {
    const tool = createVirtuosoCheckTool({
      probeFn: async () => ({
        connected: false,
        status: 'ciw_busy',
        host: '127.0.0.1',
        port: 27000,
        virtuoso_pid: 12345,
        elapsed_ms: 420,
        setup_path: SETUP_PATH,
        setup_exists: true,
        dialog_status: 'blocked',
        dialogs: [{ window_id: '0x280472a', title: 'Not Found', suggested_action: 'enter' }],
        cds_log_tail: '\\# Displaying modal dbox "deDBox", title "Not Found"',
        detail: 'IPC lane is busy | 检测到阻塞弹窗: Not Found',
      }),
    })
    const { exec, concludeTurn } = makeExec()
    const res = await tool.execute({}, exec) as Record<string, unknown>
    expect(concludeTurn).not.toHaveBeenCalled()
    expect(res.connected).toBe(false)
    expect(res.cds_log_tail).toContain('Not Found')
    expect(String(res.message)).toContain('virtuoso_dismiss_dialog')
    expect(String(res.message)).toContain('Not Found (0x280472a)')
    expect(String(res.message)).not.toContain('RB_PORT=27000 virtuoso &')
  })

  it('does not concludeTurn when Virtuoso Bridge is healthy', async () => {
    const tool = createVirtuosoCheckTool({
      probeFn: async () => ({
        connected: true,
        status: 'connected',
        host: '127.0.0.1',
        port: 27000,
        virtuoso_pid: 43210,
        elapsed_ms: 45,
        setup_path: SETUP_PATH,
        setup_exists: true,
        detail: 'ok',
      }),
    })
    const { exec, concludeTurn } = makeExec()
    const res = await tool.execute({}, exec) as Record<string, unknown>
    expect(concludeTurn).not.toHaveBeenCalled()
    expect(res.connected).toBe(true)
    expect(String(res.message)).toContain('PID=43210')
  })
})

describe('installVirtuosoBashApprovalHook', () => {
  it('uses pure one-shot native ask approval showing original command without session bypass', async () => {
    let preListener: ((exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>) | undefined
    const ctx: BashApprovalHookContext = {
      on(event: string, listener: unknown) {
        if (event === 'tools/pre-execute') preListener = listener as typeof preListener
        return () => {}
      },
    }
    const hook = installVirtuosoBashApprovalHook(ctx)
    const runPre = (callId: string, command: string) =>
      preListener!(
        {
          callId,
          name: 'bash',
          arguments: { command },
          agent: { session: { id: 's1' } },
        } as unknown as ToolExecution,
        () => Promise.resolve<PreToolDecision>({ kind: 'allow' }),
      )

    expect(await runPre('c0', 'virtuoso-bridge status')).toEqual({ kind: 'allow' })
    expect(await runPre('c1', 'ocean -nograph < run.ocn')).toEqual({ kind: 'allow' })

    const cmd = 'cd /work && virtuoso -nograph -restore dump.il'
    for (const decision of [{ kind: 'deny', reason: 'site policy' }, { kind: 'ask', reason: 'workspace review' }, { kind: 'cancel' }] as const) {
      const next = vi.fn(async () => decision)
      expect(await preListener!({ name: 'bash', arguments: { command: cmd } } as ToolExecution, next)).toBe(decision)
      expect(next).toHaveBeenCalledOnce()
    }
    const first = await runPre('c2', cmd)
    expect(first.kind).toBe('ask')
    if (first.kind === 'ask') {
      expect(first.displayReason?.zh).toContain(cmd)
      expect(first.displayReason?.zh).toContain('允许')
      expect(first.displayReason?.zh).toContain('拒绝')
    }
    // Pure one-shot: subsequent direct virtuoso call still asks.
    expect((await runPre('c3', cmd)).kind).toBe('ask')
    hook.dispose()
  })
})

describe('turnTail client reducer and card model', () => {
  afterEach(() => vi.unstubAllGlobals())

  const disconnectedMeta: VirtuosoCheckMeta = {
    kind: VIRTUOSO_CHECK_META_KIND,
    connected: false,
    status: 'not_running',
    host: '127.0.0.1',
    port: 27000,
    setupPath: '/home/mortal/.local/state/virtuoso_bridge/local/virtuoso_setup.il',
    setupExists: false,
    launchDir: '/home/mortal/Workspace_IC261/virtuoso_workspace_test',
    actionSummary: '新建 ai_test_inv 原理图',
    detail: 'Connection refused',
  }

  it('reports copy success only when a clipboard operation succeeds', async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('denied'))
    const execCommand = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    const area = { style: {}, select: vi.fn(), remove: vi.fn() }
    const prompt = vi.fn()
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    vi.stubGlobal('document', { createElement: () => area, body: { appendChild: vi.fn() }, execCommand })
    vi.stubGlobal('window', { prompt })
    expect(await copyText('command', 'Copy manually')).toBe(true)
    expect(execCommand).not.toHaveBeenCalled()
    expect(await copyText('command', 'Copy manually')).toBe(true)
    expect(prompt).not.toHaveBeenCalled()
    expect(await copyText('command', 'Copy manually')).toBe(false)
    expect(execCommand).toHaveBeenCalledWith('copy')
    expect(area.remove).toHaveBeenCalledTimes(2)
    expect(prompt).toHaveBeenCalledWith('Copy manually', 'command')
  })

  it('accumulates disconnected check metadata per turn and clears if a later check succeeds', () => {
    const startMatch = virtuosoGuardTurnDefinition.match({ type: 'turn/start', data: { turn: 1 } })
    expect(startMatch).toEqual({ id: '1', role: 'start' })

    const s0 = virtuosoGuardTurnDefinition.start({ state: undefined }, { event: { type: 'turn/start', data: { turn: 1 } } })
    const s1 = virtuosoGuardTurnDefinition.update(
      { state: s0 },
      { event: { type: 'tool/result', surfaceOp: 'append', data: { turn: 1, meta: disconnectedMeta } } },
    )
    const loc1 = virtuosoGuardTurnDefinition.buildLocationData({ state: s1 }, 'turn')
    expect(loc1?.key).toBe(VIRTUOSO_GUARD_TURN_KEY)
    expect(loc1?.value).toEqual(disconnectedMeta)

    // Referential stability when unchanged.
    expect(virtuosoGuardTurnDefinition.buildLocationData({ state: s1 }, 'turn', loc1!)).toBe(loc1)

    // Subsequent connected check clears the card.
    const s2 = virtuosoGuardTurnDefinition.update(
      { state: s1 },
      { event: { type: 'tool/result', surfaceOp: 'append', data: { turn: 1, meta: { ...disconnectedMeta, connected: true, status: 'connected' } } } },
    )
    expect(virtuosoGuardTurnDefinition.buildLocationData({ state: s2 }, 'turn')?.value).toBeNull()
  })

  it('builds complete copyable commands for setupExists=false, setupExists=true, and ciw_busy', () => {
    const m3 = buildCardModel(disconnectedMeta)
    expect(m3.steps).toHaveLength(3)
    expect(m3.steps[0]!.command).toBe('VB_REMOTE_HOST=localhost VB_REMOTE_PORT=27000 virtuoso-bridge start')
    expect(m3.steps[1]!.command).toBe('cd /home/mortal/Workspace_IC261/virtuoso_workspace_test && RB_PORT=27000 virtuoso &')
    expect(m3.steps[2]!.command).toBe('load("/home/mortal/.local/state/virtuoso_bridge/local/virtuoso_setup.il")')

    const m2 = buildCardModel({ ...disconnectedMeta, setupExists: true })
    expect(m2.steps).toHaveLength(2)
    expect(m2.steps[0]!.command).toBe('cd /home/mortal/Workspace_IC261/virtuoso_workspace_test && RB_PORT=27000 virtuoso &')
    expect(m2.steps[1]!.command).toBe('load("/home/mortal/.local/state/virtuoso_bridge/local/virtuoso_setup.il")')

    vi.stubGlobal('navigator', { language: 'en-US' })
    expect(buildCardModel(disconnectedMeta).title).toBe('Virtuoso Bridge disconnected (port 27000)')
    vi.stubGlobal('navigator', { language: 'zh-CN' })
    const busy = buildCardModel({ ...disconnectedMeta, status: 'ciw_busy', detail: 'timeout' })
    expect(busy.title).toContain('CIW 阻塞或繁忙')
    expect(busy.steps).toHaveLength(0)
    expect(busy.description).toContain('不要再新开一个 Virtuoso')

    // VirtuosoStatusTail renders a card for disconnected meta and null when connected/absent.
    const rendered = VirtuosoStatusTail({ turn: { data: new Map([[VIRTUOSO_GUARD_TURN_KEY, disconnectedMeta]]) } }) as {
      type: string
      props: Record<string, unknown>
    }
    expect(rendered.type).toBe('div')
    expect(rendered.props.className).toBe('nsvg-card')
    expect(rendered.props['data-status']).toBe('not_running')
    expect(VirtuosoStatusTail({ turn: { data: new Map([[VIRTUOSO_GUARD_TURN_KEY, { ...disconnectedMeta, connected: true }]]) } })).toBeNull()
    expect(VirtuosoStatusTail({ turn: { data: new Map() } })).toBeNull()
  })
})

async function listenInBridgeRange(server: ReturnType<typeof createServer>) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = randomInt(26000, 32000)
    try {
      server.listen(port, '127.0.0.1')
      await once(server, 'listening')
      return port
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    }
  }
  throw new Error('没有找到空闲的 Bridge 测试端口')
}

describe('probeVirtuosoConnection (live socket checks)', () => {
  it('returns not_running rapidly when port is closed and ciw_busy when server hangs', async ({ skip }) => {
    const pythonBin = resolve(process.env.NOVOSENSE_BASE_DIR || '../../.runtime/base-dist', 'runtime/python/bin/python3')
    if (!existsSync(pythonBin)) {
      const reason = `缺少 Bridge 测试所需的底座 Python：${pythonBin}`
      if (process.env.NOVOSENSE_TEST_MODE === 'release') throw new Error(reason)
      console.warn(`SKIPPED(dev): ${reason}`)
      // skip-reason: Bridge 探测依赖底座 Python，开发机可缺省，release 模式必须提供。
      skip(reason)
    }

    const temporary = createServer()
    const unusedPort = await listenInBridgeRange(temporary)
    await new Promise<void>((resolve, reject) => temporary.close(error => error ? reject(error) : resolve()))

    const closed = await probeVirtuosoConnection({
      pythonBin,
      timeoutSec: 0.6,
      env: {
        ...process.env,
        VB_REMOTE_HOST: 'localhost',
        VB_REMOTE_PORT: '65476',
        VB_LOCAL_PORT: '65476',
        RB_PORT: '65476',
        RB_PORT_OVERRIDE: String(unusedPort),
        NOVOSENSE_BRIDGE_PORT: '65476',
      },
    })
    expect(closed.connected).toBe(false)
    expect(closed.status).toBe('not_running')
    expect(closed.port).toBe(unusedPort)
    expect(closed.setup_path).toContain('virtuoso_setup.il')

    const hungServer = createServer(socket => {
      socket.on('error', () => {})
    })
    const hungPort = await listenInBridgeRange(hungServer)
    try {
      const hung = await probeVirtuosoConnection({
        pythonBin,
        timeoutSec: 0.5,
        env: {
          ...process.env,
          VB_REMOTE_HOST: 'localhost',
          VB_REMOTE_PORT: String(hungPort),
          VB_LOCAL_PORT: String(hungPort),
          RB_PORT: String(hungPort),
          RB_PORT_OVERRIDE: String(hungPort),
          NOVOSENSE_BRIDGE_PORT: String(hungPort),
        },
      })
      expect(hung.connected).toBe(false)
      expect(hung.status).toBe('ciw_busy')
      expect(hung.port).toBe(hungPort)
    } finally {
      hungServer.close()
    }
  })

  it('resolveBridgePortFromEnv matches novosense-dsh 26000-31999 port allocation', () => {
    expect(resolveBridgePortFromEnv({ USER: 'ns503' })).toBe(26503)
    expect(resolveBridgePortFromEnv({ USER: 'ns12503' })).toBe(26000 + (12503 % 6000))
    expect(resolveBridgePortFromEnv({ USER: 'ns503', NOVOSENSE_BRIDGE_PORT_BASE: '27000', NOVOSENSE_BRIDGE_PORT_SPAN: '2000' })).toBe(27503)
    expect(() => resolveBridgePortFromEnv({ USER: 'ns503', NOVOSENSE_BRIDGE_PORT_BASE: '10000', NOVOSENSE_BRIDGE_PORT_SPAN: '99999' })).toThrow(/E_PORT_CONTRACT/)
    const uid = process.getuid ? process.getuid() : 1000
    expect(resolveBridgePortFromEnv({ USER: 'colleague1' })).toBe(26000 + (uid % 6000))
    expect(resolveBridgePortFromEnv({ USER: 'ns503', RB_PORT_OVERRIDE: '28888' })).toBe(28888)
  })

  const vectors: Array<{ env: NodeJS.ProcessEnv, port: number | null }> = JSON.parse(
    readFileSync(new URL('../../../scripts/tests/bridge-ports.json', import.meta.url), 'utf8'),
  )
  it.each(vectors)('E_PORT_CONTRACT: shared local inputs $env', ({ env, port }) => {
    const resolvePort = () => resolveBridgePortFromEnv({ USER: 'ns5999', ...env })
    if (port === null) expect(resolvePort).toThrow(/E_PORT_CONTRACT/)
    else expect(resolvePort()).toBe(port)
  })

  it('keeps remote tunnel ports independent from the local allocation', () => {
    const env = { VB_DAEMON_HOST: 'example.invalid', VB_REMOTE_PORT: '65476', NOVOSENSE_BRIDGE_PORT: '27001' }
    expect(resolveBridgePortFromEnv(env)).toBe(65476)
    expect(resolveBridgePortFromEnv({ ...env, VB_LOCAL_PORT: '28002' })).toBe(28002)
    expect(() => resolveBridgePortFromEnv({ ...env, VB_LOCAL_PORT: '65536' })).toThrow(/E_PORT_CONTRACT/)
  })

  it('formatVirtuosoProbeMessage includes host-detected blocking dialog titles when ciw_busy', () => {
    const msg = formatVirtuosoProbeMessage({
      connected: false,
      status: 'ciw_busy',
      host: '127.0.0.1',
      port: 27000,
      virtuoso_pid: 226477,
      elapsed_ms: 420,
      setup_path: '/home/u/.local/state/virtuoso_bridge/local/virtuoso_setup.il',
      setup_exists: true,
      dialog_status: 'blocked',
      dialogs: [{ window_id: '0x2801234', title: 'ADE Explorer Message 2310' }],
      detail: 'IPC lane is busy | 检测到阻塞弹窗: ADE Explorer Message 2310',
    })
    expect(msg).toContain('宿主机侧检测到当前阻塞弹窗')
    expect(msg).toContain('ADE Explorer Message 2310 (0x2801234)')
  })

  it('virtuoso_dismiss_dialog rejects invalid window_id/empty title and reports recovery cleanly', async () => {
    const bad = await dismissVirtuosoDialog({ windowId: 'not-hex', expectedTitle: 'Not Found' })
    expect(bad.dismissed).toBe(false)
    expect(bad.detail).toContain('window_id')

    const emptyTitle = await dismissVirtuosoDialog({ windowId: '0x280472a', expectedTitle: '   ' })
    expect(emptyTitle.dismissed).toBe(false)
    expect(emptyTitle.detail).toContain('expected_title')

    const tool = createVirtuosoDismissDialogTool({
      dismissFn: async opts => ({
        dismissed: true,
        ciw_recovered: true,
        window_id: opts.windowId,
        expected_title: opts.expectedTitle,
        matched_title: opts.expectedTitle,
        action: opts.action ?? 'escape',
        virtuoso_pid: 226477,
        host: 'localhost',
        port: 27000,
        detail: 'ok',
      }),
    })
    const exec = { signal: new AbortController().signal, concludeTurn: vi.fn() } as unknown as ToolRunContext
    const out = await tool.execute({ window_id: '0x280472a', expected_title: 'Not Found', action: 'enter' }, exec) as Record<string, unknown>
    expect(out.dismissed).toBe(true)
    expect(out.ciw_recovered).toBe(true)
    expect(String(out.message)).toContain('CIW 已恢复响应')
  })
})
