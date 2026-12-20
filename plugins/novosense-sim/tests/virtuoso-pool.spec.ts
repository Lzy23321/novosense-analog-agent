import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createVirtuosoEnsureSessionTool, VirtuosoPool, type VirtuosoPoolOptions } from '../src/virtuoso-pool.ts'
import { readCurrentBootId, readProcStartTicks } from '../src/virtuoso-registry.ts'

describe('VirtuosoPool managed child ownership', () => {
  let root: string
  let registry: string
  let env: NodeJS.ProcessEnv
  const pools: VirtuosoPool[] = []
  const pids: number[] = []
  const launches: Parameters<NonNullable<VirtuosoPoolOptions['spawnProcess']>>[0][] = []

  beforeEach(() => {
    root = mkdtempSync('/tmp/novosense-pool-test-')
    registry = join(root, 'virtuoso-instances')
    mkdirSync(registry, { mode: 0o700 })
    symlinkSync('/bin/sleep', join(root, 'Xvfb'))
    env = { HOME: root, PATH: root, NOVOSENSE_VIRTUOSO_REGISTRY_DIR: registry, DSH_TOKEN: 'private' }
  })

  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all(pools.splice(0).map(pool => pool.dispose()))
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
    launches.length = 0
    expect(pids.splice(0).map(readProcStartTicks).every(value => value === null)).toBe(true)
  })

  function project(name: string) {
    const workspaceDir = join(root, name)
    mkdirSync(workspaceDir)
    writeFileSync(join(workspaceDir, 'cds.lib'), '')
    return { workspaceDir }
  }

  function register(cwd: string, pid = process.pid, display = ':0') {
    const kind = pid === process.pid ? 'gui' : 'managed_xvfb'
    const ticks = readProcStartTicks(pid)
    const file = join(registry, `${pid}.json`)
    writeFileSync(file, JSON.stringify({
      schema_version: 1, instance_id: `${kind}-${pid}-${ticks}`, kind, pid, start_ticks: ticks,
      boot_id: readCurrentBootId(), host: '127.0.0.1', port: 28000, cwd, display, cds_lib_path: join(cwd, 'cds.lib'),
      cds_log_path: '', identity_path: '', log_path: '', started_at: new Date(), updated_at: new Date(),
    }), { mode: 0o600 })
    return file
  }

  function create(options: VirtuosoPoolOptions = {}) {
    const pool = new VirtuosoPool({
      env, useSystemd: false, displayReady: () => true, probe: async () => true,
      spawnProcess(launch) {
        launches.push(launch)
        const child = spawn('/bin/sleep', ['10'], { detached: true, stdio: 'ignore' })
        if (!child.pid) throw new Error('sleep failed')
        pids.push(child.pid)
        if (launch.env.RB_INSTANCE_KIND) register(launch.cwd, child.pid, launch.env.DISPLAY)
        return child
      },
      acquireTimeoutMs: 20, startupTimeoutMs: 500, ...options,
    })
    pools.push(pool)
    return pool
  }

  it('reuses canonical or bound GUI without silently falling back from an empty directory', async () => {
    const first = project('first')
    register(first.workspaceDir)
    const alias = join(root, 'alias')
    symlinkSync(join(first.workspaceDir, 'cds.lib'), alias)
    env.NOVOSENSE_MANAGED_VIRTUOSO_MAX = '0'
    const pool = create()
    expect((await pool.acquire({ cdsLibPath: alias })).source).toBe('user_gui')
    expect((await pool.acquire({ workspaceDir: root, boundCdsLibPath: join(first.workspaceDir, 'cds.lib') })).instance.pid).toBe(process.pid)
    await expect(pool.acquire({ workspaceDir: root })).rejects.toThrow(/防跨工程串库/)
    await expect(pool.acquire({ workspaceDir: root })).rejects.toThrow(join(first.workspaceDir, 'cds.lib'))
    await expect(pool.acquire(project('second'))).rejects.toMatchObject({
      code: 'MANAGED_DISABLED',
      message: expect.stringMatching(/MANAGED_DISABLED.*目标工程.*启动 GUI.*virtuoso_check_connection/),
    })
    expect(launches).toHaveLength(0)
  })

  it('skips busy simulating GUIs, picks first idle GUI in order, and falls back to managed Xvfb when all GUIs are busy', async () => {
    const proj = project('multi-gui')
    const dummy1 = spawn('/bin/sleep', ['10'], { detached: true, stdio: 'ignore' })
    const dummy2 = spawn('/bin/sleep', ['10'], { detached: true, stdio: 'ignore' })
    if (!dummy1.pid || !dummy2.pid) throw new Error('sleep failed')
    try {
    const writeGui = (pid: number, port: number, display: string) => {
      const ticks = readProcStartTicks(pid)
      writeFileSync(join(registry, `${pid}.json`), JSON.stringify({
        schema_version: 1, instance_id: `gui-${pid}-${ticks}`, kind: 'gui', pid, start_ticks: ticks,
        boot_id: readCurrentBootId(), host: '127.0.0.1', port, cwd: proj.workspaceDir, display,
        cds_lib_path: join(proj.workspaceDir, 'cds.lib'),
        cds_log_path: '', identity_path: '', log_path: '', started_at: new Date(), updated_at: new Date(),
      }), { mode: 0o600 })
    }
    writeGui(dummy1.pid, 28101, ':1')
    writeGui(dummy2.pid, 28102, ':2')

    const busyPids = new Set<number>([dummy1.pid])
    const pool = create({
      checkGuiBusy: async inst => busyPids.has(inst.pid) ? { busy: true, reason: 'ADE/Maestro 正在运行仿真' } : { busy: false },
    })

    // First GUI busy, second idle -> picks second idle GUI with notice
    const picked = await pool.acquire(proj)
    expect(picked.source).toBe('user_gui')
    expect(picked.instance.pid).toBe(dummy2.pid)
    expect(picked.notice).toContain('已跳过忙碌/仿真中的窗口')
    expect(launches).toHaveLength(0)

    // Both idle -> picks first in order with notice
    busyPids.clear()
    const ordered = await pool.acquire(proj)
    expect(ordered.source).toBe('user_gui')
    expect(ordered.notice).toContain('已按顺序选用')

    // Both busy -> falls back to managed Xvfb without intruding on busy GUIs
    busyPids.add(dummy1.pid)
    busyPids.add(dummy2.pid)
    const managed = await pool.acquire(proj)
    expect(managed.source).toBe('managed_spawned')
    expect(managed.notice).toContain('均正在忙碌/仿真中')
    await managed.release()

    // Both busy with maxManaged=0 -> clear busy error
    const noManaged = create({
      maxManaged: 0,
      checkGuiBusy: async () => ({ busy: true, reason: '存在正在运行的仿真子进程' }),
    })
    await expect(noManaged.acquire(proj)).rejects.toThrow(/均正在忙碌\/仿真中/)
    } finally {
      for (const child of [dummy1, dummy2]) {
        try { process.kill(-child.pid!, 'SIGKILL') } catch {}
      }
    }
  })

  it('fails closed on missing, unreadable or non-file cds.lib without directory pollution', async () => {
    const pool = create()
    const before = readdirSync(root)
    for (const cdsLibPath of [undefined, root, 'missing/cds.lib']) {
      await expect(pool.acquire({ workspaceDir: root, cdsLibPath })).rejects.toThrow('当前目录未找到 cds.lib')
    }
    expect(readdirSync(root)).toEqual(before)
    expect(launches).toHaveLength(0)
    for (const maxManaged of [-1, 21, 1.5]) expect(() => create({ maxManaged })).toThrow(/无效/)
  })

  it('isolates worker environment, reuses only idle instances and ignores duplicate release', async () => {
    const first = project('first')
    const pool = create({ maxManaged: 1 })
    const lease = await pool.acquire(first)
    expect(lease.source).toBe('managed_spawned')
    expect(launches[1].env).toMatchObject({ HOME: root, RB_INSTANCE_KIND: 'managed_xvfb', RB_LOG_ENABLED: '0', DISPLAY: lease.instance.display })
    expect(launches[1].env.DSH_TOKEN).toBeUndefined()
    const auth = join(launches[0].cwd, 'Xauthority')
    expect(launches[0].args).toContain('-nolisten')
    expect(launches[0].args).toContain('-auth')
    expect(launches[0].args[launches[0].args.indexOf('-auth') + 1]).toBe(auth)
    expect(launches[1].env.XAUTHORITY).toBe(auth)
    expect(statSync(auth).mode & 0o777).toBe(0o600)
    expect(readFileSync(auth).includes('MIT-MAGIC-COOKIE-1')).toBe(true)
    expect(dirname(launches[1].env.TMPDIR ?? '')).toBe(launches[0].cwd)
    await lease.release()
    const reused = await pool.acquire(first)
    await lease.release()
    expect(reused.source).toBe('managed_reused')
    expect(reused.instance).toEqual(lease.instance)
    await expect(pool.acquire(first)).rejects.toThrow('1/1 忙碌中')
    expect(launches).toHaveLength(2)
  })

  it('keeps one tool lease per canonical library for a full turn and refuses cross-session reuse or eviction', async () => {
    const first = project('first')
    const other = project('other')
    const alias = join(root, 'alias')
    symlinkSync(join(first.workspaceDir, 'cds.lib'), alias)
    const pool = create({ maxManaged: 1 })
    const tool = createVirtuosoEnsureSessionTool({ pool, getWorkspaceDir: () => first.workspaceDir })
    const ensure = (id: string, path?: string) => tool.execute(path ? { cds_lib_path: path } : {}, {
      signal: new AbortController().signal, agent: { session: { id } },
    } as unknown as ToolRunContext)
    expect(pool.idleTtlSec).toBe(300)
    const [initial, concurrent] = await Promise.all([ensure('a'), ensure('a', alias)])
    expect(concurrent).toEqual(initial)
    expect(await ensure('a')).toEqual(initial)
    await pool.releaseSession('b')
    await expect(ensure('b')).rejects.toThrow('1/1 忙碌中')
    await expect(pool.acquire({ sessionId: 'b', ...other })).rejects.toThrow('1/1 忙碌中')
    expect(launches).toHaveLength(2)
    await pool.releaseSession('a')
    const reused = await pool.acquire({ sessionId: 'b', ...first })
    expect(reused.source).toBe('managed_reused')
    expect(reused.instance.pid).toBe(pids[1])
    await pool.releaseSession('a')
    await expect(ensure('a')).rejects.toThrow('1/1 忙碌中')
  })

  it('starts the idle clock only on release and bounds abandoned turns', async () => {
    const pool = create({ idleTtlSec: 1 })
    const first = project('first')
    const other = project('other')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const held = await pool.acquire({ sessionId: 'a', ...first })
    const orphan = await pool.acquire({ sessionId: 'b', ...other })
    vi.advanceTimersByTime(301000)
    expect(held.terminationReason).toBeUndefined()
    await pool.releaseSession('a')
    vi.advanceTimersByTime(999)
    expect(held.terminationReason).toBeUndefined()
    vi.advanceTimersByTime(1)
    expect(held.terminationReason).toBe('idle')
    expect(orphan.terminationReason).toBeUndefined()
    vi.advanceTimersByTime(6 * 60 * 60 * 1000)
    expect(orphan.terminationReason).toBe('lease_timeout')
    vi.useRealTimers()
  })

  it('cancels pending startup, releases every library in the session and never retains a GUI', async () => {
    const first = project('first')
    const other = project('other')
    const pool = create({ idleTtlSec: 0 })
    const stalled = create({ displayReady: () => false })
    const pending = stalled.acquire({ sessionId: 'a', ...first })
    const rejected = expect(pending).rejects.toThrow(/abort/i)
    await stalled.releaseSession('a')
    await rejected
    const a = await pool.acquire({ sessionId: 'a', ...first })
    const b = await pool.acquire({ sessionId: 'a', ...other })
    expect(a.instance.pid).not.toBe(b.instance.pid)
    await pool.releaseSession('a')
    expect([a.terminationReason, b.terminationReason]).toEqual(['idle', 'idle'])
    const gui = register(first.workspaceDir)
    expect((await pool.acquire({ sessionId: 'a', ...first })).source).toBe('user_gui')
    await pool.releaseSession('a')
    expect(existsSync(gui)).toBe(true)
  })

  it('counts in-flight reservations across pools and recovers a stale PID/ticks lock', async () => {
    const first = project('first')
    const lock = join(root, 'managed-pool.lock')
    writeFileSync(lock, `${process.pid} 0`)
    const pool = create({ maxManaged: 1, displayReady: () => false })
    const controller = new AbortController()
    const pending = pool.acquire({ ...first, signal: controller.signal })
    const other = create({ maxManaged: 1 })
    await expect(other.acquire(first)).rejects.toThrow('1/1 忙碌中')
    expect(launches).toHaveLength(1)
    controller.abort()
    await expect(pending).rejects.toThrow(/abort/i)
    const active = await other.acquire(first)
    await expect(pool.acquire(first)).rejects.toThrow('1/1 忙碌中')
    expect(readProcStartTicks(active.instance.pid)).toBe(active.instance.start_ticks)
    writeFileSync(lock, `${process.pid} ${readProcStartTicks(process.pid)}`)
    await expect(other.acquire(first)).rejects.toThrow('准入锁超时')
    expect(existsSync(lock)).toBe(true)
  })

  it('evicts only the least recently released worker and unregisters it', async () => {
    const pool = create()
    const first = await pool.acquire(project('first'))
    const second = await pool.acquire(project('second'))
    await second.release()
    await first.release()
    await pool.acquire(project('third'))
    expect(second.terminationReason).toBe('evicted')
    expect(existsSync(join(registry, `${second.instance.pid}.json`))).toBe(false)
    expect(readProcStartTicks(first.instance.pid)).toBe(first.instance.start_ticks)
  })

  it('never signals GUI on LRU eviction, RSS, idle expiry, abort, timeout or disposal', async () => {
    const originalKill = process.kill.bind(process)
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (!pids.includes(Math.abs(pid))) throw new Error(`Unowned PID ${pid}`)
      return originalKill(pid, signal)
    })
    const user = project('user')
    const gui = register(user.workspaceDir)
    let overLimit = 0
    const rss = vi.fn((pid: number) => pid === overLimit ? 51 : 50)
    const pool = create({ maxManaged: 2, idleTtlSec: 1, memMaxMb: 50, readRssMb: rss, rssIntervalMs: 5 })
    const controller = new AbortController()
    const lease = await pool.acquire({ ...user, signal: controller.signal })
    controller.abort()
    await lease.release()
    const first = await pool.acquire(project('first'))
    const busy = await pool.acquire(project('busy'))
    await first.release()
    const third = await pool.acquire(project('third'))
    expect(first.terminationReason).toBe('evicted')
    overLimit = third.instance.pid
    await vi.waitFor(() => expect(existsSync(join(registry, `${overLimit}.json`))).toBe(false), { interval: 10 })
    expect(third.terminationReason).toBe('memory_limit')
    expect(busy.terminationReason).toBeUndefined()
    expect(rss).not.toHaveBeenCalledWith(process.pid)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await busy.release()
    vi.advanceTimersByTime(1001)
    vi.useRealTimers()
    await vi.waitFor(() => expect(existsSync(join(registry, `${busy.instance.pid}.json`))).toBe(false), { interval: 10 })
    expect(busy.terminationReason).toBe('idle')
    await expect(create({ startupTimeoutMs: 10, probe: async () => false }).acquire(project('timeout'))).rejects.toThrow(/启动超时/)
    await pool.acquire(project('dispose'))
    await pool.dispose()
    expect(kill).toHaveBeenCalled()
    expect(kill.mock.calls.every(([pid]) => pid < 0 && pids.includes(-pid))).toBe(true)
    expect(existsSync(gui)).toBe(true)
    expect(readdirSync(registry)).toEqual([`${process.pid}.json`])
  })

  it('reclaims immediately on release when idle TTL is zero', async () => {
    const lease = await create({ idleTtlSec: 0 }).acquire(project('first'))
    await lease.release()
    expect(lease.terminationReason).toBe('idle')
    expect(readdirSync(registry)).toEqual([])
  })

  it('bounds an unresponsive probe and reaps both groups even if the probe ignores abort', async () => {
    const pool = create({ startupTimeoutMs: 40, probe: () => new Promise(() => {}) })
    await expect(pool.acquire(project('hang'))).rejects.toThrow('启动超时')
    expect(launches).toHaveLength(2)
    expect(readdirSync(registry)).toEqual([])
  })
})
