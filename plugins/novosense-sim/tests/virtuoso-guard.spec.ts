import { createServer } from 'node:net'
import { inspectMaestro } from '../src/maestro-inspect.ts'
import { existsSync, readFileSync } from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { readCurrentBootId, readProcStartTicks, type VirtuosoInstanceRecord } from '../src/virtuoso-registry.ts'
import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PreToolDecision, ToolExecution, ToolGuard, ToolRunContext } from '@deepseek-ai/dsh-tools'

vi.mock('react', () => ({
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
    type,
    props: { ...(props ?? {}), children },
  }),
  useState: <T,>(initial: T | (() => T)) => [typeof initial === 'function' ? (initial as () => T)() : initial, vi.fn()],
}))
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createVirtuosoCheckLocksTool,
  createVirtuosoCheckTool,
  createVirtuosoDismissDialogTool,
  createVirtuosoListInstancesTool,
  dismissVirtuosoDialog,
  detectDirectVirtuosoCommand,
  installVirtuosoBashApprovalHook,
  probeVirtuosoConnection,
  parseVirtuosoVersion,
  formatVirtuosoProbeMessage,
  inspectVirtuosoHook,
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

  it('follows literal shell, Python and same-command script launches', () => {
    for (const cmd of [
      '</dev/null virtuoso -nograph',
      '2>/dev/null virtuoso -nograph',
      'FOO=1 2>&1 xvfb-run -a -s "-screen 0 1024x768x24" /opt/icfb',
      'xvfb-run --server-num 105 layoutPlus',
      ...['bash', 'sh', 'csh', 'tcsh', 'zsh', 'ksh', 'dash'].flatMap(shell =>
        ['-c', '-lc', '-ec'].map(flag => shell + ' ' + flag + ' "exec /opt/virtuoso -nograph"')),
      "script -q -c 'virtuoso -nograph' /dev/null",
      "eval 'env FOO=1 virtuoso' '-nograph'",
      'echo "$(virtuoso -nograph)"',
      'x=$(echo "$(icfb)")',
      'echo "\x60layoutPlus -nograph\x60"',
      'python -c \'import subprocess; subprocess.Popen(["/eda/virtuoso", "-nograph"])\'',
      'python3 -c \'import os; os.popen("icfb -nograph")\'',
      'python3 -c \'import subprocess; subprocess.check_output(["bash","-lc","virtuoso -nograph"])\'',
      "python3 - <<'PY'\nimport os\nos.system('xvfb-run -a virtuoso -nograph')\nPY",
      "python3 <<'PY'\nimport pty\npty.spawn(['layoutPlus', '-nograph'])\nPY",
      "python3 <<'PY'\nsubprocess.run(args=['/opt/virtuoso', '-nograph'])\nPY",
      "python3 -c 'subprocess.call(\"virtuoso -nograph\", shell=True)'",
      "cat <<EOF > run.sh\n#!/bin/sh\nvirtuoso -nograph\nEOF\nbash run.sh",
      "cat >'run.sh' <<'EOF'\nicfb -nograph\nEOF\nchmod +x run.sh && ./run.sh",
      "cat <<-EOF > /tmp/run.py\n\tos.system('layoutPlus')\n\tEOF\npython3 /tmp/run.py",
    ]) expect(detectDirectVirtuosoCommand(cmd).matched, cmd).toBe(true)
  })

  it('fails closed when oversized, over-deep, or budget-exhausted commands mention Virtuoso', () => {
    expect(detectDirectVirtuosoCommand('eval '.repeat(10000) + 'echo ok').matched).toBe(false)
    expect(detectDirectVirtuosoCommand('echo ' + 'x'.repeat(500000)).matched).toBe(false)
    expect(detectDirectVirtuosoCommand('#' + 'x'.repeat(132000) + '\nvirtuoso -nograph').matched).toBe(true)
    expect(detectDirectVirtuosoCommand('$('.repeat(10) + 'virtuoso -nograph' + ')'.repeat(10)).matched).toBe(true)
    const pad = '#'.repeat(60000)
    const budgetBomb = `cat <<'EOF' > a.sh\n${pad}\nEOF\n` + 'bash a.sh\n'.repeat(18) + `bash -c '${pad} virtuoso -nograph'`
    expect(detectDirectVirtuosoCommand(budgetBomb).matched).toBe(true)
  })

  it('catches shell pipe, stdin redirect, source, non-cat script writers, lookup substitution, and Python import aliases', () => {
    for (const cmd of [
      "echo 'virtuoso -nograph' | bash",
      "cat <<'EOF' | sh\nvirtuoso -nograph\nEOF",
      "cat <<'EOF' > a.sh\nvirtuoso -nograph\nEOF\nbash < a.sh",
      "cat <<'EOF' > a.sh\nvirtuoso -nograph\nEOF\nsource a.sh",
      "cat <<'EOF' > a.sh\nvirtuoso -nograph\nEOF\n. a.sh",
      "echo 'virtuoso -nograph' > a.sh && bash a.sh",
      "printf '%s\n' 'icfb -nograph' > a.sh && sh a.sh",
      "tee a.sh <<'EOF'\nlayoutPlus -nograph\nEOF\nbash a.sh",
      '$(which virtuoso) -nograph',
      '`command -v virtuoso` -nograph',
      'exec -a custom virtuoso -nograph',
      'function f { virtuoso -nograph; }',
      `python3 -c 'from subprocess import run; run(["virtuoso", "-nograph"])'`,
      `python3 -c 'import subprocess as sp; sp.Popen(["icfb", "-nograph"])'`,
      `python3 -c 'import os; os.execvp("virtuoso", ["virtuoso", "-nograph"])'`,
      'case $(virtuoso -nograph) in *) ;; esac',
      'case x in $(virtuoso -nograph)) ;; esac',
      'echo "virtuoso -nograph" > s.sh; echo true >> s.sh; bash s.sh',
      'echo "virtuoso -nograph" > s.sh; echo true | tee -a s.sh; bash s.sh',
      `python3 -c 'import subprocess; subprocess.run(f"virtuoso -nograph", shell=True)'`,
      `python3 -c 'import os; os.system(rb"virtuoso -nograph")'`,
    ]) expect(detectDirectVirtuosoCommand(cmd).matched, cmd).toBe(true)
    expect(detectDirectVirtuosoCommand('case "$t" in\n  virtuoso|icfb) echo gui ;;\nesac').matched).toBe(false)
  })

  it('parses 128 KiB adversarial Python strings in linear time (< 100ms)', () => {
    const adversarial = `python3 -c '${'"\\'.repeat(60000)}'`
    const t0 = performance.now()
    const res = detectDirectVirtuosoCommand(adversarial)
    const elapsed = performance.now() - t0
    expect(res.matched).toBe(false)
    expect(elapsed).toBeLessThan(100)
  })

  it('does not false-positive on virtuoso-bridge, ocean, args, quotes, comments, version checks, or heredocs', () => {
    const negatives = [
      'virtuoso-bridge status',
      'virtuoso-bridge skill-find schCreateSymbolPin',
      'virtuoso-bridge skill-info schCreateSymbolPin',
      'which virtuoso',
      'command -v virtuoso',
      'command -V icfb',
      'echo \'$(virtuoso -nograph)\'',
      'echo \x27\x60virtuoso\x60\x27',
      'echo "\\$(virtuoso -nograph)"',
      'echo "$(virtuoso-bridge status)"',
      'bash -c "echo virtuoso -nograph"',
      'bash -n -c "virtuoso -nograph"',
      'bash script.sh -c "virtuoso -nograph"',
      'xvfb-run -a /opt/virtuoso --version 2>&1',
      'icfb -V > /tmp/log',
      'layoutPlus -h',
      'script -c "virtuoso -W" /dev/null',
      'eval "echo virtuoso -nograph"',
      'python3 -c \'import subprocess; subprocess.run(["virtuoso-bridge","status"])\'',
      'python -c \'import os; os.system("echo virtuoso -nograph")\'',
      'python3 -c \'import pty; pty.spawn(["virtuoso", "-W"])\'',
      'python3 -c \'print("os.system(\\\"virtuoso -nograph\\\")")\'',
      "python3 - <<'PY'\n# subprocess.run(['virtuoso'])\nprint('''os.popen('icfb')''')\nPY",
      "python3 <<'PY'\nimport virtuoso_bridge\nsubprocess.run(['echo', 'virtuoso'])\nPY",
      "cat <<EOF > note.txt\nvirtuoso -nograph\nEOF\ncat note.txt",
      "cat <<'EOF' > run.sh\nvirtuoso -nograph\nEOF\nbash other.sh",
      "cat <<'EOF' > run.sh\necho 'virtuoso -nograph'\nEOF\n./run.sh",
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

    it('fails closed when explicit cdsLibPath does not match any registered GUI instance instead of probing default port', async () => {
      const { first, env } = fixture()
      const otherDir = join(first.cwd, '..', 'other-project')
      mkdirSync(otherDir, { recursive: true })
      const otherCdsLib = join(otherDir, 'cds.lib')
      writeFileSync(otherCdsLib, 'DEFINE analog ./analog\n')
      const res = await probeVirtuosoConnection({
        env,
        cdsLibPath: otherCdsLib,
        pythonBin: '/must/not/run',
      })
      expect(res.connected).toBe(false)
      expect(res.status).toBe('runtime_error')
      expect(res.detail).toContain('cds.lib')
      expect(res.detail).toContain('已拒绝回退到默认端口')
    })

    it('offers a one-time hook command and retains the manual fallback on disconnected cards', async () => {
      const tool = createVirtuosoCheckTool({ probeFn: async () => ({
        connected: false, status: 'not_running', host: '127.0.0.1', port: 27000, virtuoso_pid: null,
        elapsed_ms: 1, setup_path: SETUP_PATH, setup_exists: true, detail: 'refused',
      }) })
      const value = await tool.execute({}, makeExec().exec)
      const command = 'novalab virtuoso-hook install'
      expect(value).toMatchObject({ message: expect.stringContaining(command) })
      const meta = tool.output.presentationMeta?.({}, JSON.parse(JSON.stringify(value)))
      if (!isVirtuosoCheckMeta(meta)) throw new Error('Missing status card')
      expect(meta.hookCommand).toBe(command)
      expect(buildCardModel(meta).steps.map(step => step.command)).toEqual([command, 'RB_PORT=27000 virtuoso &', `load("${SETUP_PATH}")`])
    })

    it('omits hookCommand and renders two direct auto-hook options when ~/.cdsinit hook is already installed', async () => {
      const autoload = '/opt/novalab/runtime/virtuoso/novosense_bridge_autoload.il'
      const tool = createVirtuosoCheckTool({
        resolveLaunchDir: async () => '/home/mortal/proj/cds',
        probeFn: async () => ({
          connected: false, status: 'not_running', host: '127.0.0.1', port: 27000, virtuoso_pid: null,
          elapsed_ms: 1, setup_path: SETUP_PATH, setup_exists: false,
          hook_installed: true, hook_autoload_path: autoload, detail: 'refused',
        }),
      })
      const value = await tool.execute({ action_summary: '查看顶层原理图' }, makeExec().exec)
      expect(value).toMatchObject({
        hook_installed: true,
        hook_autoload_path: autoload,
        message: expect.stringContaining(`load("${autoload}")`),
      })
      expect(String((value as { message: string }).message)).not.toContain('novalab virtuoso-hook install')
      expect(String((value as { message: string }).message)).toContain('cd /home/mortal/proj/cds && virtuoso &')
      const meta = tool.output.presentationMeta?.({ action_summary: '查看顶层原理图' }, JSON.parse(JSON.stringify(value)))
      if (!isVirtuosoCheckMeta(meta)) throw new Error('Missing status card')
      expect(meta.hookInstalled).toBe(true)
      expect(meta.autoloadPath).toBe(autoload)
      expect(meta.hookCommand).toBeUndefined()
      const card = buildCardModel(meta)
      expect(card.description).toContain('~/.cdsinit')
      expect(card.steps.map(step => step.command)).toEqual([
        'cd /home/mortal/proj/cds && virtuoso &',
        `load("${autoload}")`,
      ])
    })

    it('preserves port-specific recovery commands when caller explicitly pins a port even if hook is installed', async () => {
      const autoload = '/opt/novalab/runtime/virtuoso/novosense_bridge_autoload.il'
      const tool = createVirtuosoCheckTool({
        resolveLaunchDir: async () => '/home/mortal/proj/cds',
        probeFn: async () => ({
          connected: false, status: 'not_running', host: '127.0.0.1', port: 65003, virtuoso_pid: null,
          elapsed_ms: 1, setup_path: SETUP_PATH, setup_exists: true,
          hook_installed: true, hook_autoload_path: autoload, detail: 'refused',
        }),
      })
      const value = await tool.execute({ port: 65003 }, makeExec().exec) as Record<string, unknown>
      expect(value.hook_installed).toBeUndefined()
      expect(String(value.message)).toContain('cd /home/mortal/proj/cds && RB_PORT=65003 virtuoso &')
      const meta = tool.output.presentationMeta?.({ port: 65003 }, JSON.parse(JSON.stringify(value)))
      if (!isVirtuosoCheckMeta(meta)) throw new Error('Missing status card')
      expect(meta.hookInstalled).toBeUndefined()
      expect(buildCardModel(meta).steps.map(step => step.command)).toContain('cd /home/mortal/proj/cds && RB_PORT=65003 virtuoso &')
    })

    it('inspectVirtuosoHook validates managed ~/.cdsinit block, autoload existence, and rejects symlinks or stale paths', () => {
      const tmpHome = mkdtempSync(join(tmpdir(), 'ns-hook-inspect-'))
      try {
        expect(inspectVirtuosoHook({ HOME: tmpHome })).toEqual({ installed: false })
        const autoload = join(tmpHome, 'runtime/virtuoso/novosense_bridge_autoload.il')
        mkdirSync(join(tmpHome, 'runtime/virtuoso'), { recursive: true })
        writeFileSync(autoload, '; ok\n')
        const cdsinit = join(tmpHome, '.cdsinit')
        writeFileSync(cdsinit, [
          '; user line',
          '; BEGIN NOVOSENSE VIRTUOSO BRIDGE',
          '; Managed by novosense-dsh virtuoso-hook — do not edit inside this block.',
          `when(isFile(${JSON.stringify(autoload)}) errset(load(${JSON.stringify(autoload)})))`,
          '; END NOVOSENSE VIRTUOSO BRIDGE',
          '',
        ].join('\n'))
        expect(inspectVirtuosoHook({ HOME: tmpHome, NOVOSENSE_BASE_DIR: tmpHome })).toEqual({ installed: true, autoloadPath: autoload })

        // Different NOVOSENSE_BASE_DIR invalidates stale base hook
        const otherBase = join(tmpHome, 'other-base')
        mkdirSync(join(otherBase, 'runtime/virtuoso'), { recursive: true })
        writeFileSync(join(otherBase, 'runtime/virtuoso/novosense_bridge_autoload.il'), '; v2\n')
        expect(inspectVirtuosoHook({ HOME: tmpHome, NOVOSENSE_BASE_DIR: otherBase })).toEqual({ installed: false })

        // Symlinked autoload target is rejected
        const realAutoload = join(tmpHome, 'real-autoload.il')
        writeFileSync(realAutoload, '; real\n')
        rmSync(autoload)
        symlinkSync(realAutoload, autoload)
        expect(inspectVirtuosoHook({ HOME: tmpHome, NOVOSENSE_BASE_DIR: tmpHome })).toEqual({ installed: false })
        rmSync(autoload)

        // Missing autoload target invalidates hook so UI prompts repair
        expect(inspectVirtuosoHook({ HOME: tmpHome })).toEqual({ installed: false })

        // Tampered block or arbitrary non-autoload file is rejected
        writeFileSync(autoload, '; ok\n')
        const arbitrary = join(tmpHome, 'arbitrary.il')
        writeFileSync(arbitrary, '; arbitrary\n')
        writeFileSync(cdsinit, [
          '; BEGIN NOVOSENSE VIRTUOSO BRIDGE',
          '; Managed by novosense-dsh virtuoso-hook — do not edit inside this block.',
          `when(isFile(${JSON.stringify(arbitrary)}) errset(load(${JSON.stringify(arbitrary)})))`,
          '; END NOVOSENSE VIRTUOSO BRIDGE',
          '',
        ].join('\n'))
        expect(inspectVirtuosoHook({ HOME: tmpHome })).toEqual({ installed: false })

        writeFileSync(cdsinit, [
          '; BEGIN NOVOSENSE VIRTUOSO BRIDGE',
          '; Managed by novosense-dsh virtuoso-hook — do not edit inside this block.',
          'evilExtra()',
          `when(isFile(${JSON.stringify(autoload)}) errset(load(${JSON.stringify(autoload)})))`,
          '; END NOVOSENSE VIRTUOSO BRIDGE',
          '',
        ].join('\n'))
        expect(inspectVirtuosoHook({ HOME: tmpHome })).toEqual({ installed: false })

        // Symlinked .cdsinit is rejected
        const real = join(tmpHome, 'real.cdsinit')
        writeFileSync(real, [
          '; BEGIN NOVOSENSE VIRTUOSO BRIDGE',
          '; Managed by novosense-dsh virtuoso-hook — do not edit inside this block.',
          `when(isFile(${JSON.stringify(autoload)}) errset(load(${JSON.stringify(autoload)})))`,
          '; END NOVOSENSE VIRTUOSO BRIDGE',
          '',
        ].join('\n'))
        rmSync(cdsinit)
        symlinkSync(real, cdsinit)
        expect(inspectVirtuosoHook({ HOME: tmpHome })).toEqual({ installed: false })
      } finally {
        rmSync(tmpHome, { recursive: true, force: true })
      }
    })

    it('preserves trailing spaces in launchDir and safely JSON-encodes setupPath with quotes in fallback cards', () => {
      const trickyDir = '/tmp/cds dir '
      const trickySetup = '/tmp/a"b\\setup.il'
      const msg = formatVirtuosoProbeMessage({
        connected: false, status: 'not_running', host: '127.0.0.1', port: 27000, virtuoso_pid: null,
        elapsed_ms: 1, setup_path: trickySetup, setup_exists: true, launch_dir: trickyDir, detail: 'refused',
      })
      expect(msg).toContain(`cd '${trickyDir}' && RB_PORT=27000 virtuoso &`)
      expect(msg).toContain(`load(${JSON.stringify(trickySetup)})`)
      const card = buildCardModel({
        kind: VIRTUOSO_CHECK_META_KIND, connected: false, status: 'not_running', host: '127.0.0.1', port: 27000,
        setupPath: trickySetup, setupExists: true, launchDir: trickyDir, actionSummary: '', detail: 'refused',
      })
      expect(card.steps.map(s => s.command)).toEqual([
        `cd '${trickyDir}' && RB_PORT=27000 virtuoso &`,
        `load(${JSON.stringify(trickySetup)})`,
      ])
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
        observed: { version: 'IC25.1-64b.500', ic: 'IC251', isr: null, installRoot: '/apps/cds', functions: [] },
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
    expect(res).toMatchObject({ version: 'IC25.1-64b.500', ic: 'IC251', isr: null, installRoot: '/apps/cds' })
    expect(String(res.message)).toContain('IC25.1-64b.500')
  })
})

describe('installVirtuosoBashApprovalHook', () => {
  it('denies before interactive approval and independently guards final dispatch without disclosing arguments', async () => {
    let pre!: Parameters<BashApprovalHookContext['on']>[1]
    let guard!: ToolGuard
    const offPre = vi.fn()
    const offGuard = vi.fn()
    const hook = installVirtuosoBashApprovalHook({
      on(event, listener, options) {
        expect(event).toBe('tools/pre-execute')
        expect(options).toEqual({ prepend: true })
        pre = listener
        return offPre
      },
      tools: { guard(fn) { guard = fn; return offGuard } },
    })
    const cmd = 'cd /secret && TOKEN=private virtuoso -nograph -restore dump.il'
    const exec = (command: string, name = 'bash') => ({ name, arguments: { command } }) as ToolExecution
    const next = vi.fn(async (): Promise<PreToolDecision> => ({ kind: 'ask', reason: 'interactive approval' }))
    const refusal = await pre(exec(cmd), next)
    expect(next).not.toHaveBeenCalled()
    expect(refusal).toMatchObject({
      kind: 'deny', info: { name: 'VirtuosoGuardError', code: 'DIRECT_VIRTUOSO_LAUNCH_DENIED' },
    })
    if (refusal.kind !== 'deny') throw new Error('expected denial')
    expect(guard(exec(cmd))).toEqual({ info: refusal.info, reason: refusal.reason })
    expect(refusal.reason).not.toMatch(/secret|private|dump.il/)
    for (const keyword of ['不要重试', 'Shell', 'Python', '临时脚本', 'pdk_netlist_gen', 'spectre_run',
      'virtuoso_check_connection', 'virtuoso_ensure_session', 'Xvfb', 'instance_id', '端口', '禁用', '启动失败']) {
      expect(refusal.reason).toContain(keyword)
    }
    for (const safe of [exec('virtuoso-bridge status'), exec('ocean -nograph'), exec(cmd, 'other'), exec('virtuoso -W')]) {
      expect(guard(safe)).toBeUndefined()
      expect((await pre(safe, next)).kind).toBe('ask')
    }
    hook.dispose()
    expect(offPre).toHaveBeenCalledOnce()
    expect(offGuard).toHaveBeenCalledOnce()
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

  it('resolveBridgePortFromEnv matches novalab 26000-31999 port allocation', () => {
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


describe('virtuoso_check_locks and bash .cdslck guardrails', () => {
  let root: string
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
  })

  function lockStakeContent(opts: { host: string; user?: string; pid: number; creationUtc?: number }) {
    return [
      'LockStakeVersion               1.1',
      `HostName                       ${opts.host}`,
      `UserName                       ${opts.user ?? 'mortal'}`,
      `ProcessIdentifier              ${opts.pid}`,
      `ProcessCreationTime_UTC        ${opts.creationUtc ?? 1700000000}`,
      'AppIdentifier                  /eda/cadence/virtuoso',
      'OSType                         lnx86',
      'ReasonForPlacingEditLock       Locking file for editing',
      'FilePathUsedToEditLock         /work/lib/cell/schematic/sch.oa',
      'TimeEditLocked                 Mon Dec 21 10:00:00 2026 CST',
      '',
    ].join('\n')
  }

  function makeExec(workspaceDir?: string) {
    return {
      signal: new AbortController().signal,
      callId: 'call-locks',
      rootCallId: 'call-locks',
      name: 'virtuoso_check_locks',
      arguments: {},
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
      agent: { session: { id: 'sess-locks', ...(workspaceDir ? { workingDirectory: { get: () => workspaceDir } } : {}) } },
    } as unknown as ToolRunContext
  }

  it('virtuoso_check_locks classifies alive, stale, remote_host and unknown locks and blocks workspace escapes', async () => {
    root = mkdtempSync('/tmp/novosense-locks-')
    const ws = join(root, 'ws')
    const sub = join(ws, 'lib', 'cell', 'schematic')
    mkdirSync(sub, { recursive: true })
    const host = hostname()

    const aliveLock = join(sub, 'alive.oa.cdslck')
    const staleLock = join(sub, 'stale.oa.cdslck')
    const remoteLock = join(sub, 'remote.oa.cdslck')
    const unknownLock = join(sub, 'corrupt.oa.cdslck')
    const outsideLock = join(root, 'outside.oa.cdslck')

    // Alive lock: current PID with creation time matching current boot/process (use short format so no UTC skew)
    writeFileSync(aliveLock, `${host}:mortal:${process.pid}:virtuoso\n`)
    writeFileSync(staleLock, `${host}:mortal:9999999:virtuoso\n`)
    writeFileSync(remoteLock, lockStakeContent({ host: 'other-eda-server.internal', pid: 4242 }))
    writeFileSync(unknownLock, 'not a valid cadence lock file\n')
    writeFileSync(outsideLock, `${host}:mortal:9999999:virtuoso\n`)

    const tool = createVirtuosoCheckLocksTool({ getWorkspaceDir: () => ws })
    expect(tool.name).toBe('virtuoso_check_locks')
    expect(tool.isConcurrencySafe?.({})).toBe(true)

    const scan = await tool.execute({}, makeExec(ws)) as {
      counts: { alive: number; stale: number; remote_host: number; unknown: number }
      locks: Array<{ path: string; status: string }>
      message: string
    }
    expect(scan.counts).toEqual({ alive: 1, stale: 1, remote_host: 1, unknown: 1 })
    expect(scan.locks).toHaveLength(4)
    expect(scan.message).toContain('alive: 1')
    expect(scan.message).toContain('stale: 1')
    expect(scan.message).toContain('remote_host: 1')
    expect(scan.message).toContain('unknown: 1')

    const single = await tool.execute({ path: 'lib/cell/schematic/stale.oa.cdslck' }, makeExec(ws)) as {
      counts: { alive: number; stale: number; remote_host: number; unknown: number }
      locks: Array<{ status: string }>
    }
    expect(single.counts).toEqual({ alive: 0, stale: 1, remote_host: 0, unknown: 0 })
    expect(single.locks[0].status).toBe('stale')

    await expect(tool.execute({ path: '../outside.oa.cdslck' }, makeExec(ws))).rejects.toThrow(/超出当前工作区边界/)
    await expect(tool.execute({ path: '/etc/passwd' }, makeExec(ws))).rejects.toThrow(/超出当前工作区边界/)
    await expect(tool.execute({ max_depth: 99 }, makeExec(ws))).rejects.toThrow(/max_depth/)
  })

  it('installVirtuosoBashApprovalHook blocks live/remote/unknown .cdslck mutations before approval, allows proven local stale locks, and never caches lock state', async () => {
    root = mkdtempSync('/tmp/novosense-lock-guard-')
    const ws = join(root, 'ws')
    const sub = join(ws, 'sub')
    const aliveDir = join(ws, 'alive-dir')
    mkdirSync(sub, { recursive: true })
    mkdirSync(aliveDir, { recursive: true })
    const host = hostname()

    const aliveFile = join(ws, 'alive.oa.cdslck')
    const staleFile = join(ws, 'stale.oa.cdslck')
    const remoteFile = join(ws, 'remote.oa.cdslck')
    const subStaleFile = join(sub, 'local.oa.cdslck')
    writeFileSync(aliveFile, `${host}:mortal:${process.pid}:virtuoso\n`)
    writeFileSync(join(aliveDir, 'nested.oa.cdslck'), `${host}:mortal:${process.pid}:virtuoso\n`)
    writeFileSync(staleFile, `${host}:mortal:9999999:virtuoso\n`)
    writeFileSync(remoteFile, `remote-box.corp:mortal:9999999:virtuoso\n`)
    writeFileSync(subStaleFile, `${host}:mortal:9999999:virtuoso\n`)

    let pre!: Parameters<BashApprovalHookContext['on']>[1]
    let guard!: ToolGuard
    const hook = installVirtuosoBashApprovalHook(
      {
        on(_event, listener) { pre = listener; return () => {} },
        tools: { guard(fn) { guard = fn; return () => {} } },
      },
      { getWorkspaceDir: () => ws },
    )

    const bashExec = (command: string, workdir?: string) => ({
      name: 'bash',
      arguments: workdir ? { command, workdir } : { command },
      signal: new AbortController().signal,
      agent: { session: { id: 's1' } },
    }) as unknown as ToolExecution
    const next = vi.fn(async (): Promise<PreToolDecision> => ({ kind: 'ask', reason: 'approval' }))

    // Alive locks are HARD-DENIED before interactive approval!
    for (const cmd of ['rm alive.oa.cdslck', 'rm -rf alive-dir']) {
      next.mockClear()
      const decision = await pre(bashExec(cmd), next)
      expect(next).not.toHaveBeenCalled()
      expect(decision).toMatchObject({ kind: 'deny', info: { code: 'CDSLCK_MUTATION_DENIED' } })
    }

    // Remote host locks prompt for explicit human confirmation with Host/PID/User details, then pass sync guard once approved.
    next.mockClear()
    const remoteExec = bashExec('rm -f remote.oa.cdslck')
    const remoteDecision = await pre(remoteExec, next)
    expect(next).toHaveBeenCalledOnce()
    expect(remoteDecision.kind).toBe('ask')
    if (remoteDecision.kind === 'ask') {
      expect(remoteDecision.displayReason?.zh).toContain('remote-box.corp')
      expect(remoteDecision.displayReason?.zh).toContain('9999999')
      expect(remoteDecision.displayReason?.zh).toContain('mortal')
    }
    expect(guard(remoteExec)).toBeUndefined()
    // Unapproved fresh execution of the same remote lock command is still blocked by sync guard!
    expect(guard(bashExec('rm -f remote.oa.cdslck'))).toMatchObject({ info: { code: 'CDSLCK_MUTATION_DENIED' } })

    // Proven local stale lock is ALLOWED (both from workspace root and via arguments.workdir inside workspace).
    next.mockClear()
    expect((await pre(bashExec('rm -f stale.oa.cdslck'), next)).kind).toBe('ask')
    expect(next).toHaveBeenCalledOnce()

    next.mockClear()
    expect((await pre(bashExec('rm -f local.oa.cdslck', 'sub'), next)).kind).toBe('ask')
    expect(next).toHaveBeenCalledOnce()

    // NEVER cache stale lock allowance across commands: if the same file becomes alive, the next command is DENIED!
    writeFileSync(staleFile, `${host}:mortal:${process.pid}:virtuoso\n`)
    next.mockClear()
    const recheck = await pre(bashExec('rm -f stale.oa.cdslck'), next)
    expect(next).not.toHaveBeenCalled()
    expect(recheck).toMatchObject({ kind: 'deny', info: { code: 'CDSLCK_MUTATION_DENIED' } })

    // Sync guard catches high-risk/unresolved lock mutations (glob / dynamic / recursive).
    expect(guard(bashExec('rm -f *.cdslck'))).toMatchObject({ info: { code: 'CDSLCK_MUTATION_DENIED' } })
    expect(guard(bashExec('find . -name "*.cdslck" -delete'))).toMatchObject({ info: { code: 'CDSLCK_MUTATION_DENIED' } })
    expect(guard(bashExec('echo hello'))).toBeUndefined()

    hook.dispose()
  })
})

describe('virtuoso_check_connection port 65003 discovery, conflict rejection and strict PID verification', () => {
  let root: string
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
  })

  afterEach(() => vi.unstubAllEnvs())

  function setupStub(pidToReturn: string) {
    root = mkdtempSync('/tmp/novosense-guard-strict-')
    const cwd = resolve(root, 'proj')
    mkdirSync(cwd)
    const ticks = readProcStartTicks(process.pid)!
    const gui: VirtuosoInstanceRecord = {
      schema_version: 1,
      instance_id: `gui-${process.pid}-${ticks}`,
      kind: 'gui',
      pid: process.pid,
      start_ticks: ticks,
      boot_id: readCurrentBootId(),
      host: '127.0.0.1',
      port: 65003,
      display: ':0',
      cwd,
      cds_lib_path: resolve(cwd, 'cds.lib'),
      cds_log_path: resolve(cwd, 'CDS.log'),
      identity_path: resolve(cwd, 'identity.txt'),
      log_path: resolve(cwd, 'bridge.log'),
      started_at: '2026-12-08T12:00:00Z',
      updated_at: '2026-12-08T12:01:00Z',
    }
    const managedTicks = readProcStartTicks(process.ppid)!
    const managed: VirtuosoInstanceRecord = {
      ...gui,
      instance_id: `managed_xvfb-${process.ppid}-${managedTicks}`,
      kind: 'managed_xvfb',
      pid: process.ppid,
      start_ticks: managedTicks,
      port: 29450,
    }
    writeFileSync(gui.cds_lib_path, '')
    writeFileSync(resolve(root, `${gui.pid}.json`), JSON.stringify(gui), { mode: 0o600 })
    writeFileSync(resolve(root, `${managed.pid}.json`), JSON.stringify(managed), { mode: 0o600 })

    const bridge = resolve(root, 'virtuoso_bridge')
    mkdirSync(bridge, { recursive: true })
    writeFileSync(resolve(bridge, '__init__.py'), `
import os
from types import SimpleNamespace
class daemon_auth:
    DaemonAuthError = PermissionError
class VirtuosoClient:
    def __init__(self, host, port):
        self.host = host
        self.port = port
    @classmethod
    def local(cls, host, port, timeout):
        return cls(host, port)
    @classmethod
    def from_env(cls, timeout):
        return cls('127.0.0.1', int(os.environ.get('RB_PORT', '0')))
    def _ensure_daemon_capabilities(self, deadline):
        raw = os.environ.get('STUB_VPID', '')
        if raw == 'NONE':
            return {}
        return {'virtuoso_pid': int(raw)}
    def execute_skill(self, skill, timeout=2.0, retry_connect=False):
        assert not retry_connect
        if os.environ.get('STUB_UNREGISTER'):
            os.unlink(os.path.join(os.environ['NOVOSENSE_VIRTUOSO_REGISTRY_DIR'], os.environ['STUB_VPID'] + '.json'))
        assert 'ipcGetPid()' in skill and 'getVersion(t)' in skill and 'cdsGetInstPath()' in skill
        assert 'isCallable(' in skill
        if 'STUB_MAESTRO' in os.environ:
            assert 'nsPid==' + os.environ['STUB_VPID'] in skill
            assert 'maeGetSessions()' in skill and 'nsSession="session0"' in skill
            assert 'maeGetSetup(?session nsSession ?typeName "tests"' in skill
            assert 'maeGetJobPolicy(?session nsSession ?testName nsTest ?jobType nsType)' in skill
            assert 'maeGetJobPolicy(?session nsSession ?jobType nsType)' in skill
            assert 'list("simulation" "netlisting")' in skill
            assert 'nsPolicy->maxjobs' in skill and 'nsPolicy->defaultcpuvalue' in skill
            assert not any(fn+'(' in skill for fn in ('maeSetJobPolicy','maeOpenSetup','maeRunSimulation','maeStopSimulation'))
        else:
            assert 'maeGetSessions()' not in skill
        return SimpleNamespace(status='SUCCESS', output='(stub)', errors=[])
`)
    mkdirSync(resolve(bridge, 'virtuoso'))
    writeFileSync(resolve(bridge, 'virtuoso/skill_output.py'), `
import json, os
def is_single_complete_skill_list(raw):
    return raw == '(stub)'
def parse_sexpr(raw):
    pid = os.environ.get('STUB_CIW_PID') or os.environ['STUB_VPID']
    return [pid, 'sub-version  IC26.1-64b.42 ', '/eda/cds', ['maeGetJobPolicy','maeGetSetup'], json.loads(os.environ.get('STUB_MAESTRO','null'))]
`)
    writeFileSync(resolve(bridge, 'models.py'), `
class ExecutionStatus:
    SUCCESS = 'SUCCESS'
`)
    const env: NodeJS.ProcessEnv = {
      NOVOSENSE_VIRTUOSO_REGISTRY_DIR: root,
      PYTHONPATH: root,
      STUB_VPID: pidToReturn,
    }
    return { gui, managed, env, pythonBin: 'python3.11' }
  }

  it('normalizes only explicit IC and ISR labels and never guesses from build suffixes', () => {
    expect(parseVirtuosoVersion('sub-version  IC6.1.8-64b.500.32 ')).toEqual({ ic: 'IC618', isr: null })
    expect(parseVirtuosoVersion('IC23.1-64b.100 ISR 12')).toEqual({ ic: 'IC231', isr: 'ISR12' })
    expect(parseVirtuosoVersion('IC251 ISR4')).toEqual({ ic: 'IC251', isr: 'ISR4' })
    expect(parseVirtuosoVersion('unknown build 26.1.42')).toEqual({ ic: null, isr: null })
    expect(parseVirtuosoVersion('IC261 ISR3 / ISR4')).toEqual({ ic: 'IC261', isr: null })
  })

  it('inspects only an existing authorized instance and requires every global and Test policy per job type', async () => {
    const { managed, env } = setupStub(String(process.ppid))
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
    const bin = resolve(root, 'runtime/python/bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(resolve(bin, 'python3'), '#!/bin/sh\nexec python3.11 "$@"\n', { mode: 0o700 })
    vi.stubEnv('NOVOSENSE_BASE_DIR', root)
    vi.stubEnv('VB_DAEMON_HOST', '127.0.0.1')
    const options = { instanceId: managed.instance_id, session: 'session0', allowedManagedIds: new Set<string>() }
    await expect(inspectMaestro(options)).rejects.toThrow('未由当前会话租用')
    await expect(inspectMaestro({ ...options, instanceId: 'stale' })).rejects.toThrow('未找到')
    await expect(inspectMaestro({ ...options, signal: AbortSignal.abort() })).rejects.toThrow()
    options.allowedManagedIds.add(managed.instance_id)
    await expect(inspectMaestro({ ...options, session: 'x") exit()' })).rejects.toThrow('无效')
    const tests = ['AC', 'Transient']
    const rows = [null, ...tests].flatMap(test => ['simulation','netlisting'].map(kind =>
      [test, kind, 'Policy 1', test === 'Transient' ? 'queue_b' : 'queue_a', 'LBS', '2', 4]))
    const query = (policies: unknown, access: unknown = [null], mode = 'LSCS', names: unknown = tests) => {
      vi.stubEnv('STUB_MAESTRO', JSON.stringify(['session0', access, mode, names, policies]))
      return inspectMaestro(options)
    }
    const full = await query(rows)
    expect(full).toMatchObject({ ic: 'IC261', isr: null, mode: 'LSCS', complete: true, editing: true })
    expect(full.policies).toHaveLength(6)
    expect(full.policies.at(-1)).toEqual({
      test: 'Transient', jobType: 'netlisting', name: 'Policy 1', queue: 'queue_b', method: 'LBS', maxJobs: 2, cpuPerJob: 4,
    })
    for (const incomplete of [rows.slice(1), rows.slice(0,-1), [...rows, rows[1]], [rows[0], ...rows.slice(2), rows[0]],
      [...rows.slice(1), [null, 'simulation', 'Policy 1', null, 'LBS']]]) {
      expect((await query(incomplete)).complete).toBe(false)
    }
    expect((await query(rows, [true])).complete).toBe(false)
    expect((await query(rows, null)).complete).toBe(false)
    expect((await query(rows, [null], 'Local')).complete).toBe(false)
    expect((await query(rows.slice(0,2), [null], 'LSCS', null)).complete).toBe(false)
    vi.stubEnv('STUB_MAESTRO', 'null')
    expect(await inspectMaestro(options)).toMatchObject({ mode: null, complete: false, policies: [] })
    vi.stubEnv('STUB_MAESTRO', JSON.stringify(['other', [null], 'LSCS', tests, rows]))
    await expect(inspectMaestro(options)).rejects.toThrow('指定会话不符')
    vi.stubEnv('STUB_UNREGISTER', '1')
    await expect(query(rows)).rejects.toThrow('实例身份、端口或租约发生变化')
  })

  it('discovers and connects to local GUI on port 65003, rejects conflicting port vs instance_id, and enforces verified handshake PID', async () => {
    const { gui, managed, env, pythonBin } = setupStub(String(process.pid))

    // 1. Discovered GUI on port 65003 connects cleanly with verified PID.
    const ok = await probeVirtuosoConnection({ env, pythonBin, instanceId: gui.instance_id })
    expect(ok).toMatchObject({ connected: true, status: 'connected', port: 65003, virtuoso_pid: process.pid })

    expect(ok.observed).toEqual({
      version: 'sub-version  IC26.1-64b.42 ', ic: 'IC261', isr: null, installRoot: '/eda/cds',
      functions: ['maeGetSetup', 'maeGetJobPolicy'],
    })
    const drifted = await probeVirtuosoConnection({ env: { ...env, STUB_CIW_PID: '1' }, pythonBin, instanceId: gui.instance_id })
    expect(drifted).toMatchObject({ connected: false, detail: expect.stringContaining('CIW PID') })

    // 2. Explicit matching port 65003 + instanceId succeeds; explicit port 65003 alone succeeds.
    const matching = await probeVirtuosoConnection({ env, pythonBin, instanceId: gui.instance_id, targetPort: 65003 })
    expect(matching).toMatchObject({ connected: true, port: 65003 })
    const portOnly = await probeVirtuosoConnection({ env, pythonBin, targetPort: 65003 })
    expect(portOnly).toMatchObject({ connected: true, port: 65003, virtuoso_pid: process.pid })

    // 3. Conflicting explicit port vs instance_id is rejected (never silently switches!).
    const conflict = await probeVirtuosoConnection({ env, pythonBin: '/must/not/run', instanceId: gui.instance_id, targetPort: 27000 })
    expect(conflict).toMatchObject({ connected: false, status: 'runtime_error', detail: expect.stringContaining('冲突') })

    // 4. Managed worker internal probe binds its own port even when user pinned RB_PORT_OVERRIDE / NOVOSENSE_BRIDGE_PORT.
    const managedOk = await probeVirtuosoConnection({
      env: { ...env, STUB_VPID: String(managed.pid), NOVOSENSE_BRIDGE_PORT: '27777', RB_PORT_OVERRIDE: '27777' },
      pythonBin,
      instanceId: managed.instance_id,
    })
    expect(managedOk).toMatchObject({ connected: true, port: 29450, virtuoso_pid: managed.pid })

    // 5. Tightened handshake PID verification: missing (None) or wrong PID must FAIL (never blindly continue!).
    const missingPid = await probeVirtuosoConnection({ env: { ...env, STUB_VPID: 'NONE' }, pythonBin, instanceId: gui.instance_id })
    expect(missingPid).toMatchObject({ connected: false, status: 'runtime_error', detail: expect.stringContaining('PID') })

    const missingPidDirect = await probeVirtuosoConnection({ env: { ...env, STUB_VPID: 'NONE' }, pythonBin, targetPort: 65003 })
    expect(missingPidDirect).toMatchObject({ connected: false, status: 'runtime_error', detail: expect.stringContaining('virtuoso_pid') })

    const wrongPid = await probeVirtuosoConnection({ env: { ...env, STUB_VPID: '1' }, pythonBin, instanceId: gui.instance_id })
    expect(wrongPid).toMatchObject({ connected: false, status: 'runtime_error', detail: expect.stringContaining('PID') })
  })
})
