import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as processes from '../src/process.ts'
import { createScreenshotTool } from '../src/screenshot.ts'
import { readCurrentBootId, readProcStartTicks } from '../src/virtuoso-registry.ts'

const base = process.env.NOVOSENSE_BASE_DIR || '/var/tmp/novosense-analog-agent-base'
const python = join(base, 'runtime/python/bin/python3.11')
const firefox = join(base, 'runtime/firefox/firefox')
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90" viewBox="0 0 160 90"><rect x="50" y="20" width="60" height="50" fill="red"/></svg>'
let root: string, workspace: string, sim: string, env: NodeJS.ProcessEnv

beforeEach(() => {
  root = mkdtempSync('/tmp/novosense-screenshot-test-')
  workspace = join(root, '项目 files')
  sim = join(root, 'sim')
  mkdirSync(workspace)
  mkdirSync(sim)
  writeFileSync(join(workspace, '图 #1.svg'), svg)
  env = {
    HOME: root, PATH: process.env.PATH, LANG: 'C.UTF-8', NOVOSENSE_BASE_DIR: base,
    NOVOSENSE_VIRTUOSO_REGISTRY_DIR: root, DISPLAY: ':65533', WAYLAND_DISPLAY: 'invalid',
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

function execution(signal = new AbortController().signal, routed = true) {
  const config = { provider: 'session-provider', model: 'session-model' }
  const agent = {
    options: { provider: 'default-provider', model: 'default-model' },
    session: { id: 'test', requestHeader: () => routed ? { config } : undefined },
  }
  return { signal, agent } as ToolRunContext
}

const svgArgs = { source: 'svg', svg_path: '图 #1.svg' }

function fixture(
  modalities = ['text'],
  svgLibrary?: string,
  store = true,
  getSessionInstanceIds?: (sessionId: string) => readonly string[],
) {
  const resolveModelInfo = vi.fn(async () => ({ inputModalities: modalities }))
  const ref = {
    attachmentId: 'a'.repeat(64), mediaType: 'image/png' as const, bytes: 123, name: 'shot.png',
    width: 80, height: 45, originalDimensions: { width: 160, height: 90 },
  }
  const saveImage = vi.fn(async () => ref)
  function get(name: 'llm'): { resolveModelInfo: typeof resolveModelInfo }
  function get(name: 'attachments'): { saveImage: typeof saveImage } | undefined
  function get(name: string) { return name === 'llm' ? { resolveModelInfo } : store ? { saveImage } : undefined }
  const tool = createScreenshotTool({ get }, {
    userSimDir: sim, getWorkspaceDir: () => workspace, getSessionInstanceIds, svgLibrary, env,
  })
  return { tool, resolveModelInfo, saveImage, ref }
}

function registerInstance(
  display: string,
  log = '',
  opts: { kind?: 'gui' | 'managed_xvfb'; pid?: number; port?: number } = {},
) {
  const kind = opts.kind ?? (log ? 'managed_xvfb' : 'gui')
  const pid = opts.pid ?? process.pid
  const port = opts.port ?? 29282
  const start = readProcStartTicks(pid)
  const instance_id = `${kind}-${pid}-${start}`
  const now = new Date().toISOString()
  writeFileSync(join(root, `${pid}.json`), JSON.stringify({
    schema_version: 1, instance_id, kind, pid, start_ticks: start, boot_id: readCurrentBootId(),
    host: '127.0.0.1', port, display, cwd: workspace, cds_lib_path: join(workspace, 'cds.lib'),
    cds_log_path: log, identity_path: join(root, 'identity'), log_path: '', started_at: now, updated_at: now,
  }), { mode: 0o600 })
  return instance_id
}

const windowFixture = String.raw`
import ctypes as ct, time
lib = ct.CDLL('libX11.so.6')
lib.XOpenDisplay.restype = ct.c_void_p
display = ct.c_void_p(lib.XOpenDisplay(None))
root = lib.XDefaultRootWindow(display)
def create(parent, title, width, height):
    window = lib.XCreateSimpleWindow(display, parent, 0, 0, width, height, 0, 0, 0xff0000)
    if title:
        lib.XStoreName(display, window, title.encode())
    lib.XMapWindow(display, window)
    return window
for index in range(24):
    create(root, 'Frame ' + str(index), 24, 24)
create(root, 'Schematic Editor', 150, 90)
frame = create(root, '', 220, 120)
window = create(frame, 'Fallback name', 180, 100)
title = 'ViVA 波形'.encode()
name = lib.XInternAtom(display, b'_NET_WM_NAME', 0)
utf8 = lib.XInternAtom(display, b'UTF8_STRING', 0)
lib.XChangeProperty(display, window, name, utf8, 8, 0, title, len(title))
lib.XSync(display, 0)
print(window, flush=True)
time.sleep(15)
`

async function withFixtureProcess(command: string, argv: string[], run: (line: string) => Promise<void>) {
  const child = spawn(command, argv, { cwd: root, env, timeout: 20_000, stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = once(child, 'close')
  try {
    const line = await Promise.race([
      once(child.stdout, 'data').then(([data]) => String(data).trim()),
      closed.then(() => { throw new Error(`${command} exited before ready`) }),
    ])
    await run(line)
  } finally {
    child.kill()
    await closed
  }
}

describe('capture_screenshot', () => {
  it.each(['librsvg', 'firefox'])('renders a real, scaled PNG offline with %s and cleans the profile', async renderer => {
    const fallback = renderer === 'firefox'
    const { tool } = fixture([], fallback ? join(root, 'missing.so') : undefined)
    const spawnSpy = vi.spyOn(processes, 'spawnManaged')
    const started = performance.now()
    const result = await tool.execute({ ...svgArgs, width: 320, scale: 2, ...(fallback ? { background: '#def' } : {}) }, execution())
    const elapsed = Math.round(performance.now() - started)
    expect(result).toMatchObject({ ok: true, width: 640, height: 360, imageAttached: false })
    const parent = join(sim, 'screenshots')
    expect(statSync(parent).mode & 0o777).toBe(0o700)
    const [file] = readdirSync(parent)
    expect(file).toMatch(/^svg-\d+-[\da-f]+\.png$/)
    const path = join(parent, file)
    const png = readFileSync(path)
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(png.readUInt32BE(16)).toBe(640)
    expect(png.readUInt32BE(20)).toBe(360)
    expect(result).toMatchObject({ path, bytes: png.length })
    expect(spawnSpy.mock.calls.map(call => call[0])).toEqual(fallback ? [python, firefox] : [python])
    expect(existsSync(spawnSpy.mock.calls[0][2].cwd)).toBe(false)
    if (fallback) {
      const [, argv, options] = spawnSpy.mock.calls[1]
      expect(argv).toContain('--window-size=640,360')
      expect(argv.at(-1)).toMatch(/^file:\/\/\/tmp\/novosense-capture-.*\.svg$/)
      expect(existsSync(argv[argv.indexOf('--profile') + 1])).toBe(false)
      expect(options.env).not.toHaveProperty('DISPLAY')
      expect(options.env).not.toHaveProperty('WAYLAND_DISPLAY')
    }
    const pixels = await processes.spawnManaged(python, ['-I', '-B', '-c',
      'from PIL import Image; import sys; image=Image.open(sys.argv[1]).convert("RGB"); print(image.getpixel((0,0)), image.getpixel((320,180)))', path],
    { cwd: root, env, maxWallTimeoutMs: 3000 }).promise
    expect(pixels.exitCode).toBe(0)
    expect(pixels.stdoutTail.trim()).toBe(`${fallback ? '(221, 238, 255)' : '(255, 255, 255)'} (255, 0, 0)`)
    console.info(`${renderer}: ${elapsed} ms, ${png.length} bytes, ${path}`)
  }, 40_000)

  it('prefers the active session route and renders the durable attachment alongside on-disk metadata', async () => {
    const { tool, saveImage, resolveModelInfo, ref } = fixture(['text', 'image'])
    const exec = execution()
    const args = { ...svgArgs, output_path: 'nested/shot.png' }
    const result = await tool.execute(args, exec)
    const path = join(workspace, args.output_path)
    expect(resolveModelInfo).toHaveBeenCalledWith('session-provider', 'session-model', exec.signal)
    expect(saveImage).toHaveBeenCalledWith({ data: readFileSync(path), mediaType: 'image/png', name: basename(path) })
    expect(result).toMatchObject({ ok: true, path, width: 160, height: 90, imageAttached: true, image: ref })
    expect(tool.output.render(args, JSON.parse(JSON.stringify(result)))).toEqual([
      { type: 'text', text: expect.stringContaining(path) }, { type: 'image', attachment: ref },
    ])
  })

  it('falls back to agent options for text models and saves even without attachment services', async () => {
    const { tool, saveImage, resolveModelInfo } = fixture()
    const exec = execution(undefined, false)
    const output_path = join(sim, 'plain.png')
    const result = await tool.execute({ ...svgArgs, output_path }, exec)
    expect(resolveModelInfo).toHaveBeenCalledWith('default-provider', 'default-model', exec.signal)
    expect(result).toMatchObject({ ok: true, path: output_path, imageAttached: false, note: expect.stringContaining('read_image') })
    expect(tool.output.render(svgArgs, JSON.parse(JSON.stringify(result)))).toEqual([{ type: 'text', text: JSON.stringify(result) }])
    expect(saveImage).not.toHaveBeenCalled()
    const noStore = fixture(['image'], undefined, false)
    await expect(noStore.tool.execute(svgArgs, exec)).resolves.toMatchObject({ ok: true, imageAttached: false })
    const disabled = fixture(['image'])
    await expect(disabled.tool.execute({ ...svgArgs, attach_image: false }, exec)).resolves.toMatchObject({ ok: true, imageAttached: false })
    expect(disabled.resolveModelInfo).not.toHaveBeenCalled()
    disabled.saveImage.mockRejectedValueOnce(new Error('limit'))
    await expect(disabled.tool.execute(svgArgs, exec)).resolves.toMatchObject({ ok: true, imageAttached: false, note: expect.stringContaining('未能附图') })
  })

  it('blocks escapes before reading files or creating any out-of-scope directories and preserves existing files on failure', async () => {
    const { tool } = fixture()
    const outside = join(root, 'outside.svg')
    writeFileSync(outside, svg)
    symlinkSync(outside, join(workspace, 'link.svg'))
    symlinkSync(root, join(workspace, 'link'))
    symlinkSync(outside, join(sim, 'link.png'))
    for (const svg_path of ['/etc/passwd', outside, 'link.svg', '../outside.svg']) {
      await expect(tool.execute({ ...svgArgs, svg_path }, execution())).resolves.toMatchObject({ ok: false, code: 'INVALID_PATH' })
    }
    for (const output_path of ['/etc/shot.png', '../sim/shot.png', '../shot.png', 'link/escape/shot.png', join(sim, 'link.png'), 'replace.svg']) {
      await expect(tool.execute({ ...svgArgs, output_path }, execution())).resolves.toMatchObject({ ok: false, code: 'INVALID_PATH' })
    }
    expect(existsSync(join(root, 'escape'))).toBe(false)
    expect(readFileSync(outside, 'utf8')).toBe(svg)
    writeFileSync(join(sim, 'broken.svg'), '<svg>')
    writeFileSync(join(workspace, 'keep.png'), 'old')
    await expect(tool.execute({ source: 'svg', svg_path: join(sim, 'broken.svg'), output_path: 'keep.png' }, execution()))
      .resolves.toMatchObject({ ok: false, code: 'INVALID_SVG' })
    expect(readFileSync(join(workspace, 'keep.png'), 'utf8')).toBe('old')
  })

  it('rejects invalid arguments and unknown instances before starting any subprocess', async () => {
    const { tool } = fixture()
    const spy = vi.spyOn(processes, 'spawnManaged')
    for (const args of [
      { source: 'window' }, { source: 'window', window_title: '   ' }, { source: 'window', window_title: 'abc', window_id: 42 },
      { source: 'window', window_id: '0xg' }, { source: 'window', window_id: 0 }, { source: 'screen', display: 'bad:0' },
      { source: 'screen', window_title: 'unrelated' }, { source: 'screen', region: 'entire_design' },
      { source: 'virtuoso', target: -1 }, { source: 'virtuoso', target: 'viva', region: 'entire_design' }, { source: 'svg' },
      { ...svgArgs, width: 0 }, { ...svgArgs, scale: -1 }, { ...svgArgs, background: 'url(http://example.org)' },
    ]) await expect(tool.execute(args, execution())).resolves.toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    await expect(tool.execute({ source: 'virtuoso', target: 'layout', region: 'bad' as never }, execution())).rejects.toThrow(/region/)
    await expect(tool.execute({ source: 'virtuoso', instance_id: 'other' }, execution())).resolves.toMatchObject({ ok: false, code: 'INSTANCE_UNAVAILABLE' })
    expect(spy).not.toHaveBeenCalled()
  })

  it('passes instance identity and integer target to the managed bridge command and reports structured failures', async () => {
    const { tool } = fixture()
    const instance_id = registerInstance(':108')
    const spy = vi.spyOn(processes, 'spawnManaged').mockReturnValue({
      pid: undefined, cancel: vi.fn(), promise: Promise.resolve({
        exitCode: 1, exitSignal: null, stdoutTail: '{"code":"BRIDGE_ERROR","error":"offline"}', stderrTail: '', elapsedMs: 1,
      }),
    })
    const exec = execution()
    await expect(tool.execute({ source: 'virtuoso', target: 7, instance_id }, exec)).resolves.toMatchObject({ ok: false, code: 'BRIDGE_ERROR', error: 'offline' })
    const [command, argv, opts] = spy.mock.calls[0]
    expect(command).toBe(python)
    expect(argv[3]).toContain('client.screenshot(output, **shot_kwargs)')
    expect(JSON.parse(argv[4])).toMatchObject({ target: 7, region: 'auto', pid: process.pid, port: 29282 })
    expect(opts.env).toMatchObject({ DISPLAY: ':108', VB_LOCAL_PORT: '29282', RB_IDENTITY_PATH: join(root, 'identity') })
    expect(opts.signal).toBe(exec.signal)
    expect(opts.maxWallTimeoutMs).toBeLessThanOrEqual(30_000)
    expect(existsSync(opts.cwd)).toBe(false)
  })

  it('selects the private Xauthority for managed screenshots only and blocks cross-session managed access', async () => {
    const dir = join(root, 'managed-virtuoso', 'worker-test')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const auth = join(dir, 'Xauthority')
    writeFileSync(auth, '', { mode: 0o600 })
    const instance_id = registerInstance(':108', join(dir, 'CDS.log'))
    const { tool: otherTool } = fixture(['text'], undefined, true, () => [])
    const { tool } = fixture(['text'], undefined, true, () => [instance_id])
    const spy = vi.spyOn(processes, 'spawnManaged').mockReturnValue({
      pid: undefined, cancel: vi.fn(), promise: Promise.resolve({
        exitCode: 1, exitSignal: null, stdoutTail: '', stderrTail: 'offline', elapsedMs: 1,
      }),
    })
    // Cross-session explicit instance_id targeting another session's managed worker MUST be blocked.
    const crossSession = await otherTool.execute({ source: 'virtuoso', instance_id }, execution())
    expect(crossSession).toMatchObject({ ok: false, code: 'INSTANCE_UNAVAILABLE' })
    const crossDisplay = await otherTool.execute({ source: 'screen', display: ':108.0' }, execution())
    expect(crossDisplay).toMatchObject({ ok: false, code: 'INSTANCE_UNAVAILABLE' })
    expect(spy).not.toHaveBeenCalled()
    await tool.execute({ source: 'virtuoso', instance_id }, execution())
    await tool.execute({ source: 'screen', display: ':108.0' }, execution())
    await tool.execute({ source: 'screen', display: ':109' }, execution())
    expect(spy.mock.calls.map(([, , opts]) => opts.env?.XAUTHORITY)).toEqual([auth, auth, undefined])
  })

  it('gracefully reports an unreachable X11 server for screen and window requests', async () => {
    const { tool } = fixture()
    await expect(tool.execute({ source: 'screen', display: ':65534' }, execution())).resolves.toMatchObject({
      ok: false, code: 'DISPLAY_UNAVAILABLE', error: expect.stringContaining(':65534'),
    })
    await expect(tool.execute({ source: 'window', window_id: '0x40' }, execution())).resolves.toMatchObject({
      ok: false, code: 'DISPLAY_UNAVAILABLE', error: expect.stringContaining(':65533'),
    })
  })

  it('captures an isolated X11 screen, nested UTF-8 windows, ViVA and a missing bridge view by title', async () => {
    await withFixtureProcess('Xvfb', ['-displayfd', '1', '-nolisten', 'tcp', '-screen', '0', '640x480x24'], async number => {
      const display = `:${number}`
      env.DISPLAY = display
      await withFixtureProcess(python, ['-I', '-B', '-c', windowFixture], async id => {
        env.DISPLAY = ':65533'
        const instance_id = registerInstance(display)
        const { tool } = fixture()
        const capture = (args: object) => tool.execute(args, execution())
        await expect(capture({ source: 'screen', display })).resolves.toMatchObject({ ok: true, width: 640, height: 480 })
        for (const selector of [{ window_title: 'viVa 波' }, { window_id: Number(id) }, { window_id: `0x${Number(id).toString(16)}` }]) {
          await expect(capture({ source: 'window', display, ...selector })).resolves.toMatchObject({ ok: true, width: 180, height: 100 })
        }
        await expect(capture({ source: 'virtuoso', target: 'viva', instance_id })).resolves.toMatchObject({ ok: true, width: 180, height: 100 })
        const missing = await capture({ source: 'window', display, window_title: 'not present' })
        expect(missing).toMatchObject({ ok: false, code: 'WINDOW_NOT_FOUND', titles: expect.arrayContaining(['ViVA 波形', 'Schematic Editor']) })
        expect(missing).toHaveProperty('titles.length', 20)
        const start = processes.spawnManaged
        vi.spyOn(processes, 'spawnManaged').mockImplementation((command, argv, options) => {
          const stub = `
from types import SimpleNamespace
from virtuoso_bridge import VirtuosoClient
from virtuoso_bridge.models import ExecutionStatus
VirtuosoClient.local = lambda **kwargs: SimpleNamespace(
    _ensure_daemon_capabilities=lambda deadline: {},
    screenshot=lambda output, target, region='window', max_dimension=1600: SimpleNamespace(status=ExecutionStatus.ERROR, errors=['Window not found: ' + target]))
`
          return start(command, [...argv.slice(0, 3), stub + argv[3], ...argv.slice(4)], options)
        })
        // Design views (schematic/layout/symbol) must NOT silently fall back to unrelated X11 title matches.
        await expect(capture({ source: 'virtuoso', target: 'schematic', instance_id })).resolves.toMatchObject({ ok: false, code: 'BRIDGE_ERROR' })
        await expect(capture({ source: 'virtuoso', target: 'symbol', region: 'visible_area', instance_id })).resolves.toMatchObject({ ok: false, code: 'BRIDGE_ERROR' })
      })
    })
  }, 25_000)

  it('cancels an active subprocess group, cleans up and never publishes a partial file', async () => {
    const { tool } = fixture()
    const controller = new AbortController()
    const start = processes.spawnManaged
    const spy = vi.spyOn(processes, 'spawnManaged').mockImplementation((command, _argv, options) => {
      const handle = start(command, ['-I', '-c', 'import time; time.sleep(10)'], options)
      controller.abort(new Error('cancelled by test'))
      return handle
    })
    await expect(tool.execute(svgArgs, execution(controller.signal))).rejects.toThrow('cancelled by test')
    expect(existsSync(spy.mock.calls[0][2].cwd)).toBe(false)
    expect(readdirSync(sim)).toEqual([])
  })

  it('enforces session isolation and refuses unsolicited user GUI or cross-session managed fallback without explicit instance_id', async () => {
    const guiId = registerInstance(':0', '', { kind: 'gui', pid: process.pid, port: 65003 })
    const managedId = registerInstance(':108', '', { kind: 'managed_xvfb', pid: process.ppid, port: 29282 })
    const spy = vi.spyOn(processes, 'spawnManaged').mockReturnValue({
      pid: undefined, cancel: vi.fn(), promise: Promise.resolve({
        exitCode: 1, exitSignal: null, stdoutTail: '{"code":"BRIDGE_ERROR","error":"offline"}', stderrTail: '', elapsedMs: 1,
      }),
    })

    // 1. Without instance_id and with no leased worker for this session -> MUST fail closed (never touch GUI or other session's worker!).
    const unleased = fixture(['text'], undefined, true, () => [])
    await expect(unleased.tool.execute({ source: 'virtuoso' }, execution())).resolves.toMatchObject({
      ok: false, code: 'INSTANCE_UNAVAILABLE',
    })
    expect(spy).not.toHaveBeenCalled()

    // 2. Without instance_id when this session owns managedId -> routes strictly to managedId!
    const leased = fixture(['text'], undefined, true, () => [managedId])
    await leased.tool.execute({ source: 'virtuoso' }, execution())
    expect(spy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(spy.mock.calls[0][1][4])).toMatchObject({ port: 29282, pid: process.ppid })

    // 3. Explicit instance_id targeting desktop GUI on port 65003 is honored!
    await unleased.tool.execute({ source: 'virtuoso', instance_id: guiId }, execution())
    expect(spy).toHaveBeenCalledTimes(2)
    expect(JSON.parse(spy.mock.calls[1][1][4])).toMatchObject({ port: 65003, pid: process.pid })

    // 4. Conflicting explicit instance_id + forced RB_PORT_OVERRIDE is rejected before spawning!
    env.RB_PORT_OVERRIDE = '27000'
    const conflict = fixture(['text'], undefined, true, () => [])
    await expect(conflict.tool.execute({ source: 'virtuoso', instance_id: guiId }, execution())).resolves.toMatchObject({
      ok: false, code: 'INSTANCE_UNAVAILABLE', error: expect.stringContaining('冲突'),
    })
    expect(spy).toHaveBeenCalledTimes(2)
  })
  it('exercises auto degradation, rejects explicit design regions on legacy bridges, and forwards region/max_dimension independently', async () => {
    const { tool } = fixture(['text', 'image'])
    const instance_id = registerInstance(':108')
    const start = processes.spawnManaged

    // 1. Auto mode surfaces degraded canvas fallback metadata cleanly
    const spy = vi.spyOn(processes, 'spawnManaged').mockImplementation((command, argv, options) => {
      const stub = `
from types import SimpleNamespace
from PIL import Image
from virtuoso_bridge import VirtuosoClient
from virtuoso_bridge.models import ExecutionStatus
def _fake_shot(output, target='ciw', region='window', max_dimension=1600):
    assert target == 'symbol' and region == 'auto' and max_dimension == 1600
    Image.new('RGB', (320, 240), (10, 20, 30)).save(output)
    return SimpleNamespace(status=ExecutionStatus.SUCCESS, metadata={'capture_mode': 'window_canvas_degraded', 'degraded': True}, errors=[])
VirtuosoClient.local = lambda **kwargs: SimpleNamespace(
    _ensure_daemon_capabilities=lambda deadline: {'virtuoso_pid': ${process.pid}},
    screenshot=_fake_shot)
`
      return start(command, [...argv.slice(0, 3), stub + argv[3], ...argv.slice(4)], options)
    })
    const autoRes = await tool.execute({ source: 'virtuoso', target: 'symbol', instance_id }, execution())
    expect(autoRes).toMatchObject({
      ok: true,
      width: 320,
      height: 240,
      captureMode: 'window_canvas_degraded',
      degraded: true,
      note: expect.stringContaining('已降级'),
    })

    // 2. Legacy bridge without region parameter must reject explicit entire_design/visible_area instead of silently capturing a window
    spy.mockImplementation((command, argv, options) => {
      const stub = `
from types import SimpleNamespace
from PIL import Image
from virtuoso_bridge import VirtuosoClient
from virtuoso_bridge.models import ExecutionStatus
def _legacy_shot(output, target='ciw'):
    Image.new('RGB', (120, 80), (1, 2, 3)).save(output)
    return SimpleNamespace(status=ExecutionStatus.SUCCESS, errors=[])
VirtuosoClient.local = lambda **kwargs: SimpleNamespace(
    _ensure_daemon_capabilities=lambda deadline: {'virtuoso_pid': ${process.pid}},
    screenshot=_legacy_shot)
`
      return start(command, [...argv.slice(0, 3), stub + argv[3], ...argv.slice(4)], options)
    })
    await expect(tool.execute({ source: 'virtuoso', target: 'layout', region: 'entire_design', instance_id }, execution())).resolves.toMatchObject({
      ok: false,
      code: 'UNSUPPORTED_REGION',
    })
    await expect(tool.execute({ source: 'virtuoso', target: 'layout', region: 'window', instance_id }, execution())).resolves.toMatchObject({
      ok: true,
      width: 120,
      height: 80,
    })

    // 3. Bridge accepting region (without max_dimension) still receives explicit region and propagates export error cleanly
    spy.mockImplementation((command, argv, options) => {
      const stub = `
from types import SimpleNamespace
from virtuoso_bridge import VirtuosoClient
from virtuoso_bridge.models import ExecutionStatus
def _region_only(output, target='ciw', region='window'):
    assert target == 'maestro' and region == 'entire_design'
    return SimpleNamespace(status=ExecutionStatus.ERROR, errors=['Window not found: maestro'])
VirtuosoClient.local = lambda **kwargs: SimpleNamespace(
    _ensure_daemon_capabilities=lambda deadline: {'virtuoso_pid': ${process.pid}},
    screenshot=_region_only)
`
      return start(command, [...argv.slice(0, 3), stub + argv[3], ...argv.slice(4)], options)
    })
    await expect(tool.execute({ source: 'virtuoso', target: 'maestro', region: 'entire_design', instance_id }, execution())).resolves.toMatchObject({
      ok: false,
      code: 'BRIDGE_ERROR',
    })
  })

})
