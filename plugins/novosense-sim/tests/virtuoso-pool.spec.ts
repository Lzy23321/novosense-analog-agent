import { ChildProcess, spawn } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  createVirtuosoEnsureSessionTool,
  DEFAULT_IDLE_TTL_SEC,
  inspectSimulationChildren,
  probeWorkerActivity,
  VirtuosoPool,
  type VirtuosoPoolOptions,
  type WorkerActivityProbeResult,
} from '../src/virtuoso-pool.ts'
import { readCurrentBootId, readProcStartTicks, type VirtuosoInstanceRecord } from '../src/virtuoso-registry.ts'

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
    env = { HOME: root, PATH: root, TMPDIR: root, NOVOSENSE_VIRTUOSO_REGISTRY_DIR: registry, DSH_TOKEN: 'private' }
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
    mkdirSync(workspaceDir, { recursive: true })
    writeFileSync(join(workspaceDir, 'cds.lib'), '')
    return { workspaceDir }
  }

  function register(cwd: string, pid = process.pid, display = ':0', port = 28000, log = ''): VirtuosoInstanceRecord {
    const kind = pid === process.pid ? 'gui' : 'managed_xvfb'
    const identity = kind === 'managed_xvfb' ? join(root, 'bridge', String(pid), 'identity.txt') : ''
    if (identity) {
      mkdirSync(dirname(identity), { mode: 0o700, recursive: true })
      writeFileSync(identity, 'test', { mode: 0o600 })
    }
    const ticks = readProcStartTicks(pid)!
    const record: VirtuosoInstanceRecord = {
      schema_version: 1,
      instance_id: `${kind}-${pid}-${ticks}`,
      kind,
      pid,
      start_ticks: ticks,
      boot_id: readCurrentBootId(),
      host: '127.0.0.1',
      port,
      cwd,
      display,
      cds_lib_path: join(cwd, 'cds.lib'),
      cds_log_path: log,
      identity_path: identity,
      log_path: '',
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
    const file = join(registry, `${pid}.json`)
    writeFileSync(file, JSON.stringify(record), { mode: 0o600 })
    return record
  }

  function create(options: VirtuosoPoolOptions = {}) {
    let nextPort = 29100
    const pool = new VirtuosoPool({
      env,
      useSystemd: false,
      displayReady: () => true,
      probe: async () => true,
      probeActivity: async () => ({ state: 'idle' }),
      spawnProcess(launch) {
        launches.push(launch)
        const child = spawn('/bin/sleep', ['20'], { detached: true, stdio: 'ignore', env: launch.env })
        if (!child.pid) throw new Error('sleep failed')
        pids.push(child.pid)
        if (launch.env.RB_INSTANCE_KIND) register(launch.cwd, child.pid, launch.env.DISPLAY, nextPort++, launch.env.CDS_LOG)
        return child
      },
      acquireTimeoutMs: 60,
      startupTimeoutMs: 500,
      ...options,
    })
    pools.push(pool)
    return pool
  }

  it('is pure managed-first: never probes or attaches to user desktop GUI and fails with MANAGED_DISABLED when maxManaged=0', async () => {
    const first = project('first')
    const gui = register(first.workspaceDir, process.pid, ':0', 65003)
    const probedInstances: string[] = []
    const pool = create({
      maxManaged: 1,
      probeActivity: async inst => {
        probedInstances.push(inst.instance_id)
        return { state: 'idle' }
      },
    })
    const lease = await pool.acquire(first)
    expect(lease.source).toBe('managed_spawned')
    expect(lease.instance.kind).toBe('managed_xvfb')
    expect(lease.instance.pid).not.toBe(gui.pid)
    expect(probedInstances).not.toContain(gui.instance_id)
    expect(existsSync(join(registry, `${gui.pid}.json`))).toBe(true)

    const disabled = create({ maxManaged: 0 })
    await expect(disabled.acquire(first)).rejects.toMatchObject({
      code: 'MANAGED_DISABLED',
      message: expect.stringMatching(/MANAGED_DISABLED.*virtuoso_check_connection/),
    })
    expect(launches).toHaveLength(2) // Only Xvfb + Virtuoso for `pool`, zero for `disabled`
  })

  it('defaults idle TTL to 1800s (30 minutes)', () => {
    const pool = create()
    expect(DEFAULT_IDLE_TTL_SEC).toBe(1800)
    expect(pool.idleTtlSec).toBe(1800)
  })

  it('isolates reservations and idle worker reuse by (cdsLib, edaProfile), guards managed env vars after sourcing profile, and reports eda_profile', async () => {
    const first = project('first')
    const script618 = join(root, 'ic618.sh')
    const script251 = join(root, 'ic251.sh')
    writeFileSync(script618, 'export DISPLAY=:0\nexport RB_PORT_OVERRIDE=65003\n', { mode: 0o644 })
    writeFileSync(script251, 'export DISPLAY=:1\nexport NOVOSENSE_BRIDGE_PORT=27000\n', { mode: 0o644 })
    env.NOVOSENSE_EDA_PROFILES = `ic618=${script618},ic251=${script251}`
    env.RB_PORT_OVERRIDE = '27777'
    env.NOVOSENSE_BRIDGE_PORT = '27777'

    const observed = {
      version: 'sub-version IC26.1-64b.42', ic: 'IC261', isr: null, installRoot: '/eda/cds', functions: ['maeGetJobPolicy'],
    }
    const pool = create({
      maxManaged: 2,
      probe: async inst => ({
        connected: true, status: 'connected', host: inst.host, port: inst.port, virtuoso_pid: inst.pid,
        elapsed_ms: 2, setup_path: '', setup_exists: false, detail: 'ok', observed,
      }),
      probeActivity: async () => ({ state: 'idle', observed: { ...observed, version: 'IC26.1 ISR3', isr: 'ISR3' } }),
    })
    const tool = createVirtuosoEnsureSessionTool({ pool, getWorkspaceDir: () => first.workspaceDir })
    const runTool = (id: string, eda_profile?: string) => tool.execute(
      eda_profile ? { eda_profile } : {},
      { signal: new AbortController().signal, agent: { session: { id } } } as unknown as ToolRunContext,
    ) as Promise<Record<string, unknown>>

    const res618 = await runTool('sess-1', 'ic618')
    const res251 = await runTool('sess-1', 'ic251')
    expect(res618.eda_profile).toBe('ic618')
    expect(res618).toMatchObject(observed)
    expect(res618.eda_profile_source).toBe('explicit_param')
    expect(res251.eda_profile).toBe('ic251')
    expect(res251.eda_profile_source).toBe('explicit_param')
    expect(res618.instance_id).not.toBe(res251.instance_id)
    expect(pool.getSessionInstanceIds('sess-1').sort()).toEqual([res618.instance_id, res251.instance_id].sort())

    // Verify /usr/bin/env guards managed isolation vars AFTER sourcing each profile script.
    const virtuosoLaunches = launches.filter(l => l.env.RB_INSTANCE_KIND === 'managed_xvfb')
    expect(virtuosoLaunches).toHaveLength(2)
    expect(virtuosoLaunches[0].cmd).toBe('bash')
    expect(virtuosoLaunches[0].args).toContain(script618)
    expect(virtuosoLaunches[0].args).toContain('/usr/bin/env')
    expect(virtuosoLaunches[0].args).toContain('RB_INSTANCE_KIND=managed_xvfb')
    expect(virtuosoLaunches[0].args).toContain(`DISPLAY=${res618.display}`)
    expect(virtuosoLaunches[0].args).toContain('-u')
    expect(virtuosoLaunches[0].args).toContain('RB_PORT_OVERRIDE')
    expect(virtuosoLaunches[0].args).toContain('TMPDIR')
    expect(virtuosoLaunches[0].env.TMPDIR).toBeUndefined()
    expect(virtuosoLaunches[0].env.RB_PORT_OVERRIDE).toBeUndefined()
    expect(virtuosoLaunches[0].env.NOVOSENSE_BRIDGE_PORT).toBeUndefined()

    // Re-acquiring the same profile in the same turn reuses the reservation; releasing and re-acquiring reuses only matching profile.
    expect(await runTool('sess-1', 'ic618')).toEqual(res618)
    await pool.releaseSession('sess-1')

    // Write project .novalab/eda-profile -> ic251 and ensure default call picks the ic251 idle worker, NOT ic618!
    mkdirSync(join(first.workspaceDir, '.novalab'), { mode: 0o700 })
    writeFileSync(join(first.workspaceDir, '.novalab', 'eda-profile'), 'ic251\n', { mode: 0o600 })
    const reused251 = await runTool('sess-2')
    expect(reused251.source).toBe('managed_reused')
    expect(reused251.instance_id).toBe(res251.instance_id)
    expect(reused251.eda_profile).toBe('ic251')
    expect(reused251).toMatchObject({ version: 'IC26.1 ISR3', ic: 'IC261', isr: 'ISR3' })
    expect(reused251.eda_profile_source).toBe('project_file')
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
    expect(dirname(launches[0].env.TMPDIR ?? '')).toBe(launches[0].cwd)
    expect(launches[1].env.TMPDIR).toBeUndefined()
    await lease.release()
    const reused = await pool.acquire(first)
    await lease.release()
    expect(reused.source).toBe('managed_reused')
    expect(reused.instance).toEqual(lease.instance)
    await expect(pool.acquire(first)).rejects.toThrow('1/1 忙碌中')
    expect(launches).toHaveLength(2)
  })

  it('keeps one tool lease per canonical (cdsLib, profile) for a full turn and refuses cross-session reuse or eviction', async () => {
    const first = project('first')
    const other = project('other')
    const alias = join(root, 'alias')
    symlinkSync(join(first.workspaceDir, 'cds.lib'), alias)
    const pool = create({ maxManaged: 1 })
    const tool = createVirtuosoEnsureSessionTool({ pool, getWorkspaceDir: () => first.workspaceDir })
    const ensure = (id: string, path?: string) => tool.execute(path ? { cds_lib_path: path } : {}, {
      signal: new AbortController().signal, agent: { session: { id } },
    } as unknown as ToolRunContext)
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

  it('requires the live managed lease and reserves each Maestro run for one instance', async () => {
    const first = project('first')
    const gui = register(first.workspaceDir)
    const pool = create()
    const a = await pool.acquire({ ...first, sessionId: 'a' })
    const b = await pool.acquire({ ...project('other'), sessionId: 'b' })
    const id = a.instance.instance_id
    expect(() => pool.pinMaestro('a', gui.instance_id, 'gui')).toThrow(/有效租约/)
    expect(() => pool.pinMaestro('b', id, 'wrong')).toThrow(/有效租约/)
    expect(() => pool.pinMaestro('a', id, ' ')).toThrow(/runId/)
    pool.pinMaestro('a', id, 'run')
    try {
      pool.pinMaestro('a', id, 'run')
      expect(() => pool.pinMaestro('b', b.instance.instance_id, 'run')).toThrow(/已绑定/)
    } finally {
      await pool.unpinMaestro('run')
    }
    expect(pool.getSessionInstanceIds('a')).toEqual([id])
    await a.release()
    expect(() => pool.pinMaestro('a', id, 'late')).toThrow(/有效租约/)
    expect((await pool.acquire(first)).instance.instance_id).toBe(id)
  })

  it('protects active and unknown Maestro runs across turn/end, TTL, reuse and eviction until the last unpin', async () => {
    const probeActivity = vi.fn(async () => ({ state: 'idle' as const }))
    const pool = create({ maxManaged: 1, idleTtlSec: 1, probeActivity })
    const first = project('first')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const lease = await pool.acquire({ ...first, sessionId: 'a' })
    const id = lease.instance.instance_id
    pool.pinMaestro('a', id, 'active')
    pool.pinMaestro('a', id, 'unknown')
    try {
      await pool.releaseSession('a')
      expect(pool.getSessionInstanceIds('a')).toEqual([])
      expect(() => pool.pinMaestro('a', id, 'late')).toThrow(/有效租约/)
      await pool.unpinMaestro('active')
      await pool.unpinMaestro('active')
      await vi.advanceTimersByTimeAsync(6000)
      await expect(pool.acquire({ ...first, sessionId: 'b' })).rejects.toThrow('1/1 忙碌中')
      await expect(pool.acquire(project('other'))).rejects.toThrow('1/1 忙碌中')
      expect(probeActivity).not.toHaveBeenCalled()
      expect(lease.terminationReason).toBeUndefined()
    } finally {
      await pool.unpinMaestro('active')
      await pool.unpinMaestro('unknown')
    }
    await vi.advanceTimersByTimeAsync(999)
    expect(probeActivity).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(probeActivity).toHaveBeenCalledTimes(1)
    expect(lease.terminationReason).toBe('idle')
  })

  it('defers a six-hour Maestro lease timeout and resumes the protected probe on final unpin', async () => {
    const probeActivity = vi.fn(async () => ({ state: 'idle' as const }))
    const pool = create({ probeActivity })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const lease = await pool.acquire({ ...project('first'), sessionId: 'a' })
    pool.pinMaestro('a', lease.instance.instance_id, 'unknown')
    try {
      await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000)
      expect(pool.getSessionInstanceIds('a')).toEqual([])
      await lease.release()
      expect(probeActivity).not.toHaveBeenCalled()
      expect(lease.terminationReason).toBeUndefined()
    } finally {
      await pool.unpinMaestro('unknown')
    }
    expect(lease.terminationReason).toBe('lease_timeout')
  })

  it('keeps a deferred timeout authoritative while a stale reservation still references the worker', async () => {
    const pool = create()
    const lease = await pool.acquire({ ...project('first'), sessionId: 'a' })
    const id = lease.instance.instance_id
    pool.pinMaestro('a', id, 'run')
    try {
      const [worker] = pool['workers']
      await pool['releaseWorker'](worker, 'lease_timeout')
      expect(() => pool.pinMaestro('a', id, 'late')).toThrow(/有效租约/)
      await lease.release()
    } finally {
      await pool.unpinMaestro('run')
    }
    expect(lease.terminationReason).toBe('lease_timeout')
  })

  it('preserves configured memory limits even when a Maestro job is active', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const pool = create({ memMaxMb: 1, rssIntervalMs: 5, readRssMb: () => 2 })
    const lease = await pool.acquire({ ...project('first'), sessionId: 'a' })
    pool.pinMaestro('a', lease.instance.instance_id, 'run')
    await vi.advanceTimersByTimeAsync(20)
    expect(lease.terminationReason).toBe('memory_limit')
    await pool.unpinMaestro('run')
  })

  it('does not relax the managed systemd scope during Maestro runs', async () => {
    const pool = create({ useSystemd: true, memMaxMb: 512 })
    const lease = await pool.acquire({ ...project('first'), sessionId: 'a' })
    expect(launches[1].args).toContain('MemoryMax=512M')
    pool.pinMaestro('a', lease.instance.instance_id, 'one')
    await pool.unpinMaestro('one')
  })

  it('detaches both Maestro processes at disposal without timers and preserves registry admission after restart', async () => {
    const first = project('first')
    const pool = create({ maxManaged: 2, idleTtlSec: 0 })
    const unref = vi.spyOn(ChildProcess.prototype, 'unref')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const lease = await pool.acquire({ ...first, sessionId: 'a' })
    const ordinary = await pool.acquire({ ...project('ordinary'), sessionId: 'b' })
    pool.pinMaestro('a', lease.instance.instance_id, 'run')
    try {
      await pool.dispose()
      expect(ordinary.terminationReason).toBe('disposed')
      expect(vi.getTimerCount()).toBe(0)
      expect(unref).toHaveBeenCalledTimes(2)
      expect(lease.terminationReason).toBeUndefined()
      expect(pids.slice(0, 2).every(pid => readProcStartTicks(pid) !== null)).toBe(true)
      expect(existsSync(join(registry, `${lease.instance.pid}.json`))).toBe(true)
      expect(existsSync(join(launches[0].cwd, 'Xauthority'))).toBe(true)
      expect(existsSync(join(launches[0].cwd, 'owner'))).toBe(true)
      expect(() => pool.pinMaestro('a', lease.instance.instance_id, 'late')).toThrow(/已关闭/)
      await expect(create({ maxManaged: 1 }).acquire(first)).rejects.toThrow('1/1 忙碌中')
    } finally {
      vi.useRealTimers()
      await pool.unpinMaestro('run')
    }
    expect(lease.terminationReason).toBe('disposed')
  })

  it('holds an exclusive Host lock through pin and allows just one restarted pool to reclaim both children', async () => {
    const probeActivity = vi.fn(async () => ({ state: 'idle' as const }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const host = create({ probeActivity, useSystemd: true })
    const first = project('first')
    const { instance } = await host.acquire({ ...first, sessionId: 'a' })
    const { instance_id: id, boot_id: boot } = instance
    const dir = launches[0].cwd
    const proof = join(dir, 'maestro.json')
    const restarted = create({ maxManaged: 1, probeActivity })
    const competing = create({ probeActivity })
    host.pinMaestro('a', id, 'finished')
    host.pinMaestro('a', id, 'last')
    await host.unpinMaestro('finished')
    await host.releaseSession('a')
    expect(statSync(proof).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(proof, 'utf8')).runs).toEqual(['last'])
    await host.reclaimMaestro(id, boot, 'last')
    await restarted.reclaimMaestro(id, boot, 'last')
    expect(warn).toHaveBeenCalledWith(expect.any(String), id, expect.stringContaining('其他 Host'))
    expect(probeActivity).not.toHaveBeenCalled()
    await host.dispose()
    await restarted.unpinMaestro('last')
    await restarted.reclaimMaestro(id, boot, 'finished')
    await restarted.reclaimMaestro(id, 'wrong-boot', 'last')
    expect(probeActivity).not.toHaveBeenCalled()
    expect(pids.every(pid => readProcStartTicks(pid) !== null)).toBe(true)
    await Promise.all([restarted.reclaimMaestro(id, boot, 'last'), competing.reclaimMaestro(id, boot, 'last')])
    expect(probeActivity).toHaveBeenCalledTimes(1)
    expect(pids.map(readProcStartTicks)).toEqual([null, null])
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(dirname(instance.identity_path))).toBe(false)
    expect(readdirSync(registry)).toEqual([])
    expect((await restarted.acquire(first)).source).toBe('managed_spawned')
  })

  it('requires private ownership, exact process evidence and a current managed registry before probing', async () => {
    const host = create()
    const first = project('first')
    const gui = register(first.workspaceDir)
    const { instance } = await host.acquire({ ...first, sessionId: 'a' })
    const { instance_id: id, boot_id: boot } = instance
    host.pinMaestro('a', id, 'run')
    await host.dispose()
    const probeActivity = vi.fn(async () => ({ state: 'idle' as const }))
    const restarted = create({ probeActivity })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dir = launches[0].cwd
    const path = join(dir, 'maestro.json')
    const record = join(registry, String(instance.pid) + '.json')
    const owner = join(dir, 'owner')
    const stamp = readFileSync(owner)
    const data = readFileSync(path)
    const proof = JSON.parse(data.toString())
    const refuse = async (instanceId = id) => {
      warn.mockClear()
      await restarted.reclaimMaestro(instanceId, boot, 'run')
      expect(warn).toHaveBeenCalledOnce()
      expect(probeActivity).not.toHaveBeenCalled()
      expect(pids.every(pid => readProcStartTicks(pid) !== null)).toBe(true)
    }
    try {
      await refuse(gui.instance_id)
      const moved = join(root, 'moved')
      renameSync(dir, moved)
      try {
        cpSync(moved, dir, { recursive: true })
        await refuse()
      } finally {
        rmSync(dir, { recursive: true, force: true })
        renameSync(moved, dir)
      }
      chmodSync(dir, 0o755)
      await refuse()
      chmodSync(dir, 0o700)
      chmodSync(path, 0o644)
      await refuse()
      rmSync(path)
      await refuse()
      const copy = join(root, 'copy')
      writeFileSync(copy, data, { mode: 0o600 })
      symlinkSync(copy, path)
      await refuse()
      rmSync(path)
      for (const changed of [
        { boot_id: 'another-boot' }, { instance_id: gui.instance_id }, { runs: ['wrong'] },
        { virtuoso: { ...proof.virtuoso, ticks: instance.start_ticks + 1 } },
        { server: { ...proof.server, ticks: proof.server.ticks + 1 } },
        { server: { ...proof.server, pid: process.pid, ticks: readProcStartTicks(process.pid) } },
        { server: { ...proof.server, executable: 'changed' } },
      ]) {
        writeFileSync(path, JSON.stringify({ ...proof, ...changed }), { mode: 0o600 })
        await refuse()
      }
      writeFileSync(path, data)
      writeFileSync(owner, '0 0 :99')
      await refuse()
      writeFileSync(owner, stamp)
      for (const changed of [{ port: instance.port + 1 }, { cds_log_path: join(root, 'CDS.log') }, { display: ':0' }]) {
        writeFileSync(record, JSON.stringify({ ...instance, ...changed }))
        await refuse()
      }
    } finally {
      chmodSync(dir, 0o700)
      rmSync(path, { force: true })
      writeFileSync(path, data, { mode: 0o600 })
      writeFileSync(owner, stamp)
      writeFileSync(record, JSON.stringify(instance))
      await restarted.reclaimMaestro(id, boot, 'run')
    }
    expect(probeActivity).toHaveBeenCalledOnce()
    expect(readdirSync(registry)).toEqual([String(gui.pid) + '.json'])
  })

  it('refuses busy, unknown, hanging or changed detached workers and releases the lock for retry', async () => {
    const host = create()
    const { instance } = await host.acquire({ ...project('first'), sessionId: 'a' })
    const { instance_id: id, boot_id: boot } = instance
    host.pinMaestro('a', id, 'run1')
    host.pinMaestro('a', id, 'run2')
    await host.dispose()
    const record = join(registry, String(instance.pid) + '.json')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const probeActivity = vi.fn<NonNullable<VirtuosoPoolOptions['probeActivity']>>()
      .mockResolvedValueOnce({ state: 'busy' })
      .mockResolvedValueOnce({ state: 'unknown' })
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(async () => {
        writeFileSync(record, JSON.stringify({ ...instance, port: instance.port + 1 }))
        return { state: 'idle' }
      })
      .mockResolvedValue({ state: 'idle' })
    const restarted = create({ probeActivity, activityProbeTimeoutMs: 50 })
    for (let attempt = 1; attempt <= 4; attempt++) {
      await restarted.reclaimMaestro(id, boot, 'run2')
      expect(warn).toHaveBeenCalledTimes(attempt)
      expect(probeActivity).toHaveBeenCalledTimes(attempt)
      expect(pids.every(pid => readProcStartTicks(pid) !== null)).toBe(true)
    }
    expect(probeActivity.mock.calls[2][1].aborted).toBe(true)
    writeFileSync(record, JSON.stringify(instance))
    const otherDisplay = create({ displayReady: () => false })
    await otherDisplay.reclaimMaestro(id, boot, 'run2')
    expect(warn).toHaveBeenCalledTimes(5)
    const missingHelper = create({ env: { ...env, NOVOSENSE_BASE_DIR: join(root, 'missing') } })
    const kill = vi.spyOn(process, 'kill')
    await missingHelper.reclaimMaestro(id, boot, 'run2')
    expect(warn).toHaveBeenCalledTimes(6)
    expect(kill).not.toHaveBeenCalled()
    expect(pids.every(pid => readProcStartTicks(pid) !== null)).toBe(true)
    await restarted.reclaimMaestro(id, boot, 'run2')
    expect(pids.map(readProcStartTicks)).toEqual([null, null])
  })

  it('bounds a refused SIGTERM and leaves the display and ownership intact while Virtuoso is alive', async () => {
    const children: ChildProcess[] = []
    const host = create({
      spawnProcess(launch) {
        const child = spawn('/bin/bash', ['-c', 'trap "" TERM; exec /bin/sleep 15'], {
          env: launch.env, detached: true, stdio: 'ignore',
        })
        children.push(child)
        pids.push(child.pid!)
        if (launch.env.RB_INSTANCE_KIND) register(launch.cwd, child.pid, launch.env.DISPLAY, 29100, launch.env.CDS_LOG)
        return child
      },
    })
    const { instance } = await host.acquire({ ...project('first'), sessionId: 'a' })
    const { instance_id: id, boot_id: boot } = instance
    try {
      await vi.waitFor(() => expect(pids.every(pid => readFileSync('/proc/' + pid + '/comm', 'utf8').trim() === 'sleep')).toBe(true))
      host.pinMaestro('a', id, 'run')
      await host.dispose()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const restarted = create()
      let elapsed = 0
      const time = vi.spyOn(performance, 'now').mockImplementation(() => elapsed += 6000)
      await restarted.reclaimMaestro(id, boot, 'run')
      time.mockRestore()
      expect(warn).toHaveBeenCalledWith(expect.any(String), id, expect.stringContaining('退出超时'))
      expect(pids.every(pid => readProcStartTicks(pid) !== null)).toBe(true)
      expect(existsSync(join(dirname(instance.cds_log_path), 'maestro.json'))).toBe(true)
    } finally {
      await Promise.all(children.map(child => new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve()
        child.ref()
        child.once('exit', () => resolve())
        child.kill('SIGKILL')
      })))
    }
  })

  it('protects busy or unknown workers on idle TTL expiry with 60s -> 120s -> 240s -> 300s backoff and only retires on confirmed idle', async () => {
    const outcomes: WorkerActivityProbeResult[] = [
      { state: 'busy', reason: 'Spectre running' },
      { state: 'unknown', reason: 'Bridge temporarily unreachable' },
      { state: 'busy', reason: 'ADE still running' },
      { state: 'unknown', reason: 'Unparseable status' },
      { state: 'idle' },
    ]
    const probedAt: number[] = []
    let fakeNow = 0
    const pool = create({
      idleTtlSec: 10,
      probeActivity: async () => {
        probedAt.push(fakeNow)
        return outcomes.shift() ?? { state: 'idle' }
      },
    })
    const first = project('first')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const lease = await pool.acquire(first)
    await lease.release()

    const step = async (ms: number) => {
      fakeNow += ms
      await vi.advanceTimersByTimeAsync(ms)
    }

    // 10s idle TTL -> probe #1 returns busy -> protected, next retry in 60s
    await step(10_000)
    expect(probedAt).toEqual([10_000])
    expect(lease.terminationReason).toBeUndefined()

    // +59.9s -> still not re-probed
    await step(59_999)
    expect(probedAt).toEqual([10_000])
    // +1ms (total +60s) -> probe #2 returns unknown -> protected, next retry in 120s
    await step(1)
    expect(probedAt).toEqual([10_000, 70_000])
    expect(lease.terminationReason).toBeUndefined()

    // +120s -> probe #3 returns busy -> protected, next retry in 240s
    await step(120_000)
    expect(probedAt).toEqual([10_000, 70_000, 190_000])
    expect(lease.terminationReason).toBeUndefined()

    // +240s -> probe #4 returns unknown -> protected, next retry capped at 300s
    await step(240_000)
    expect(probedAt).toEqual([10_000, 70_000, 190_000, 430_000])
    expect(lease.terminationReason).toBeUndefined()

    // +300s -> probe #5 returns idle -> finally retired!
    await step(300_000)
    expect(probedAt).toEqual([10_000, 70_000, 190_000, 430_000, 730_000])
    expect(lease.terminationReason).toBe('idle')
    vi.useRealTimers()
  })

  it('probes before stopping when idleTtlSec === 0 and protects busy/unknown workers', async () => {
    let state: WorkerActivityProbeResult = { state: 'busy', reason: 'background sim' }
    const pool = create({ idleTtlSec: 0, probeActivity: async () => state })
    const lease = await pool.acquire(project('first'))
    await lease.release()
    expect(lease.terminationReason).toBeUndefined()
    expect(existsSync(join(registry, `${lease.instance.pid}.json`))).toBe(true)

    // When idleTtlSec === 0 and probe confirms idle, it retires immediately.
    state = { state: 'idle' }
    const pool2 = create({ idleTtlSec: 0, probeActivity: async () => ({ state: 'idle' }) })
    const lease2 = await pool2.acquire(project('second'))
    await lease2.release()
    expect(lease2.terminationReason).toBe('idle')
    expect(existsSync(join(registry, `${lease2.instance.pid}.json`))).toBe(false)
  })

  it('handles acquisition during probing without double-probing or retiring a newly leased worker', async () => {
    let releaseProbe!: (value: WorkerActivityProbeResult) => void
    let probeCalls = 0
    const pool = create({
      maxManaged: 1,
      idleTtlSec: 1,
      acquireTimeoutMs: 500,
      probeActivity: async () => {
        probeCalls++
        if (probeCalls === 1) {
          return new Promise<WorkerActivityProbeResult>(resolve => {
            releaseProbe = resolve
          })
        }
        return { state: 'idle' }
      },
    })
    const first = project('first')
    const lease1 = await pool.acquire(first)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await lease1.release()
    // Fire idle TTL -> worker enters 'probing' synchronously, awaiting releaseProbe.
    vi.advanceTimersByTime(1000)
    vi.useRealTimers()
    expect(probeCalls).toBe(1)

    // Acquire while worker is in 'probing': must NOT double-probe or steal the probing worker.
    const acquirePromise = pool.acquire(first)
    await new Promise(r => setTimeout(r, 40))
    expect(probeCalls).toBe(1)

    // Finish probe as 'idle' -> old worker retires, pending acquire spawns a fresh worker!
    releaseProbe({ state: 'idle' })
    const lease2 = await acquirePromise
    expect(lease1.terminationReason).toBe('idle')
    expect(lease2.source).toBe('managed_spawned')
    expect(lease2.instance.pid).not.toBe(lease1.instance.pid)
    expect(lease2.terminationReason).toBeUndefined()
  })

  it('does not hand a busy simulating idle worker to a new turn on same-lib reuse', async () => {
    const first = project('first')
    const busyPids = new Set<number>()
    const pool = create({
      maxManaged: 2,
      probeActivity: async inst => busyPids.has(inst.pid) ? { state: 'busy', reason: 'simulating' } : { state: 'idle' },
    })
    const lease1 = await pool.acquire(first)
    await lease1.release()
    busyPids.add(lease1.instance.pid)

    // Same workspace, but lease1 is actively simulating -> pool protects lease1 and spawns a second worker!
    const lease2 = await pool.acquire(first)
    expect(lease2.source).toBe('managed_spawned')
    expect(lease2.instance.pid).not.toBe(lease1.instance.pid)
    expect(lease1.terminationReason).toBeUndefined()
  })

  it('skips busy/protected workers during LRU eviction and fails with capacity error if all idle workers are busy', async () => {
    const busyPids = new Set<number>()
    const pool = create({
      maxManaged: 2,
      acquireTimeoutMs: 80,
      probeActivity: async inst => busyPids.has(inst.pid) ? { state: 'busy', reason: 'simulating' } : { state: 'idle' },
    })
    const first = await pool.acquire(project('first'))
    const second = await pool.acquire(project('second'))
    await first.release()
    await second.release()
    // Mark oldest (first) as busy -> LRU must skip first and evict second!
    busyPids.add(first.instance.pid)
    const third = await pool.acquire(project('third'))
    expect(first.terminationReason).toBeUndefined()
    expect(second.terminationReason).toBe('evicted')
    expect(third.source).toBe('managed_spawned')

    // Now mark BOTH remaining workers busy and release third -> pool must refuse eviction and throw capacity error!
    busyPids.add(third.instance.pid)
    await third.release()
    await expect(pool.acquire(project('fourth'))).rejects.toThrow(/2\/2 忙碌中/)
    expect(first.terminationReason).toBeUndefined()
    expect(third.terminationReason).toBeUndefined()
  })

  it('transitions 6h lease timeout into protected probe cycle instead of blind instant kill', async () => {
    const busyPids = new Set<number>()
    const pool = create({
      maxManaged: 2,
      idleTtlSec: 600,
      probeActivity: async inst => busyPids.has(inst.pid) ? { state: 'busy', reason: 'long sim' } : { state: 'idle' },
    })
    const first = project('first')
    const second = project('second')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const busyOrphan = await pool.acquire({ sessionId: 'a', ...first })
    const idleOrphan = await pool.acquire({ sessionId: 'b', ...second })
    busyPids.add(busyOrphan.instance.pid)

    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000)
    // Idle orphan retired with 'lease_timeout', busy orphan PROTECTED!
    expect(idleOrphan.terminationReason).toBe('lease_timeout')
    expect(busyOrphan.terminationReason).toBeUndefined()

    // Once simulation finishes and backoff fires (60s), busyOrphan is cleanly retired.
    busyPids.delete(busyOrphan.instance.pid)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(busyOrphan.terminationReason).toBe('idle')
    vi.useRealTimers()
  })

  it('bounds a hanging activity probe (ignoring AbortSignal) and never hangs dispose()', async () => {
    const pool = create({
      idleTtlSec: 0,
      activityProbeTimeoutMs: 40,
      probeActivity: () => new Promise(() => {}),
    })
    const lease = await pool.acquire(project('hang-activity'))
    // Release triggers immediate probe; hard timeout settles it as 'unknown' (protected) within ~40ms.
    await lease.release()
    expect(lease.terminationReason).toBeUndefined()

    // Also test dispose() while a probe is actively hanging: must finish promptly!
    const pool2 = create({
      idleTtlSec: 1,
      activityProbeTimeoutMs: 30_000,
      probeActivity: () => new Promise(() => {}),
    })
    const lease2 = await pool2.acquire(project('hang-dispose'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await lease2.release()
    vi.advanceTimersByTime(1000)
    vi.useRealTimers()
    const t0 = performance.now()
    await pool2.dispose()
    expect(performance.now() - t0).toBeLessThan(2000)
    expect(lease2.terminationReason).toBe('disposed')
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
    await vi.advanceTimersByTimeAsync(1001)
    vi.useRealTimers()
    await vi.waitFor(() => expect(existsSync(join(registry, `${busy.instance.pid}.json`))).toBe(false), { interval: 10 })
    expect(busy.terminationReason).toBe('idle')
    await expect(create({ startupTimeoutMs: 10, probe: async () => false }).acquire(project('timeout'))).rejects.toThrow(/启动超时/)
    await pool.acquire(project('dispose'))
    await pool.dispose()
    expect(kill).toHaveBeenCalled()
    expect(kill.mock.calls.every(([pid]) => pid < 0 && pids.includes(-pid))).toBe(true)
    expect(existsSync(join(registry, `${gui.pid}.json`))).toBe(true)
    expect(readdirSync(registry)).toEqual([`${process.pid}.json`])
  })

  it('bounds an unresponsive startup probe and reaps both groups even if the probe ignores abort', async () => {
    const pool = create({ startupTimeoutMs: 40, probe: () => new Promise(() => {}) })
    await expect(pool.acquire(project('hang'))).rejects.toThrow('启动超时')
    expect(launches).toHaveLength(2)
    expect(readdirSync(registry)).toEqual([])
  })

  it('probeWorkerActivity & inspectSimulationChildren implement strict three-state fail-safe semantics', async () => {
    // 1. Deep /proc walk (> 6 levels) + cycle protection + zombie ignored + read error -> unknown
    const deepEntries = [
      { pid: 101, ppid: 100, comm: 'sh', state: 'S' },
      { pid: 102, ppid: 101, comm: 'sh', state: 'S' },
      { pid: 103, ppid: 102, comm: 'sh', state: 'S' },
      { pid: 104, ppid: 103, comm: 'sh', state: 'S' },
      { pid: 105, ppid: 104, comm: 'sh', state: 'S' },
      { pid: 106, ppid: 105, comm: 'sh', state: 'S' },
      { pid: 107, ppid: 106, comm: 'sh', state: 'S' },
      { pid: 108, ppid: 107, comm: 'spectre', state: 'R' },
      // Cycle edge back to 101 must not loop forever
      { pid: 101, ppid: 107, comm: 'sh', state: 'S' },
    ]
    expect(inspectSimulationChildren(100, () => deepEntries).state).toBe('busy')
    expect(inspectSimulationChildren(100, () => deepEntries.map(e => e.pid === 108 ? { ...e, state: 'Z' } : e)).state).toBe('idle')
    expect(inspectSimulationChildren(100, () => { throw new Error('EACCES') }).state).toBe('unknown')
    expect(inspectSimulationChildren(0).state).toBe('unknown')

    // 2. Missing identity_path or port -> 'unknown' (NEVER 'idle'!)
    const proj = project('probe-unit')
    const missingIdentity = register(proj.workspaceDir, process.pid, ':99', 29500)
    const ac = new AbortController()
    const missingRes = await probeWorkerActivity(missingIdentity, env, ac.signal)
    expect(missingRes.state).toBe('unknown')

    // 3. Real Python SKILL probe with stubbed virtuoso_bridge verifying IDLE / BUSY / UNKNOWN and env isolation
    const stubDir = join(root, 'stub-vb')
    mkdirSync(join(stubDir, 'virtuoso_bridge'), { recursive: true })
    writeFileSync(join(stubDir, 'virtuoso_bridge', '__init__.py'), `
import os
from types import SimpleNamespace
class daemon_auth:
    DaemonAuthError = PermissionError
class VirtuosoClient:
    def __init__(self, host, port):
        self.host = host
        self.port = port
    @classmethod
    def local(cls, host, port, timeout=2.5):
        return cls(host, port)
    @classmethod
    def from_env(cls, timeout=2.5):
        return cls('127.0.0.1', int(os.environ.get('RB_PORT', '0')))
    def _ensure_daemon_capabilities(self, deadline):
        return {'virtuoso_pid': ${process.pid}}
    def execute_skill(self, skill, timeout=2.5, retry_connect=False):
        if 'getVersion(t)' in skill:
            return SimpleNamespace(status='SUCCESS', ok=True, output='(stub)')
        assert '(errset (sevSession win))' in skill and '((null sev) (setq unknown t))' in skill
        assert skill.index('((null (car sev)) nil)') < skill.index('(asiGetSession win)')
        assert '(asiIsSimRunning (car asess))' in skill
        assert 'axlGetRunStatus' in skill and 'lessp (caar st) (cadar st)' in skill
        return SimpleNamespace(ok=os.environ.get('TEST_OK', '1') == '1', output=os.environ.get('TEST_OUT', '"IDLE"'), errors=[])
    def handshake_virtuoso_pid(self, timeout=5):
        return int(os.environ.get('TEST_HANDSHAKE_PID', os.environ.get('RB_VIRTUOSO_PID', '0')))
    def close(self):
        pass
`)
    writeFileSync(join(stubDir, 'virtuoso_bridge', 'models.py'), `
class ExecutionStatus:
    SUCCESS = 'SUCCESS'
`)
    mkdirSync(join(stubDir, 'virtuoso_bridge/virtuoso'))
    writeFileSync(join(stubDir, 'virtuoso_bridge/virtuoso/skill_output.py'), `
def is_single_complete_skill_list(raw):
    return raw == '(stub)'
def parse_sexpr(raw):
    return ['${process.pid}', 'IC26.1-64b.42', '/eda/IC261', [], None]
`)
    const idFile = join(proj.workspaceDir, 'identity.txt')
    writeFileSync(idFile, 'pid=1\n', { mode: 0o600 })
    const liveRec: VirtuosoInstanceRecord = {
      ...missingIdentity,
      kind: 'managed_xvfb',
      instance_id: `managed_xvfb-${process.pid}-${missingIdentity.start_ticks}`,
      identity_path: idFile,
    }
    writeFileSync(join(registry, `${process.pid}.json`), JSON.stringify(liveRec), { mode: 0o600 })
    const fakeBase = join(root, 'fake-base')
    const fakePyBin = join(fakeBase, 'runtime', 'python', 'bin')
    mkdirSync(fakePyBin, { recursive: true })
    const fakePy = join(fakePyBin, 'python3')
    writeFileSync(fakePy, `#!/usr/bin/env python3.11
import os, sys
sys.path.insert(0, ${JSON.stringify(stubDir)})
args = [a for a in sys.argv[1:] if a not in ('-I', '-B')]
assert args[0] == '-c'
code = args[1]
sys.argv = ['-c', *args[2:]]
exec(compile(code, '<probe>', 'exec'), {'__name__': '__main__'})
`, { mode: 0o755 })
    const pyEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NOVOSENSE_BASE_DIR: fakeBase,
      NOVOSENSE_VIRTUOSO_REGISTRY_DIR: registry,
      // Pinned user port must NOT override internal managed worker probe!
      NOVOSENSE_BRIDGE_PORT: '27777',
      RB_PORT_OVERRIDE: '27777',
      TEST_OK: '1',
      TEST_OUT: '"IDLE"',
    }
    expect(await probeWorkerActivity(liveRec, pyEnv, ac.signal)).toMatchObject({ state: 'idle', observed: { ic: 'IC261' } })
    expect((await probeWorkerActivity(liveRec, { ...pyEnv, TEST_HANDSHAKE_PID: String(process.pid + 1) }, ac.signal)).state).toBe('unknown')
    expect((await probeWorkerActivity(liveRec, { ...pyEnv, TEST_OUT: '"BUSY"' }, ac.signal)).state).toBe('busy')
    expect((await probeWorkerActivity(liveRec, { ...pyEnv, TEST_OUT: '"UNKNOWN"' }, ac.signal)).state).toBe('unknown')
    expect((await probeWorkerActivity(liveRec, { ...pyEnv, TEST_OUT: 'garbage' }, ac.signal)).state).toBe('unknown')
    expect((await probeWorkerActivity(liveRec, { ...pyEnv, TEST_OK: '0' }, ac.signal)).state).toBe('unknown')
  })

  it('captures unexpected Virtuoso SIGSEGV and CDS.log crash report path and surfaces notice on next acquire', async () => {
    const proj = project('crash-notice')
    const pool = create()
    const first = await pool.acquire({ workspaceDir: proj.workspaceDir })
    const cdsLogPath = first.instance.cds_log_path
    writeFileSync(
      cdsLogPath,
      '\w *WARNING* Process was terminated with SIGSEGV signal received by TID 999\n'
      + '\o A crash report file for this error can be found at: /tmp/crashReport_test_IC26.1.log\n',
    )
    process.kill(first.instance.pid, 'SIGSEGV')
    const deadline = Date.now() + 3000
    while (!first.terminationReason && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25))
    }
    expect(first.terminationReason).toBe('exited')
    const second = await pool.acquire({ workspaceDir: proj.workspaceDir })
    expect(second.source).toBe('managed_spawned')
    expect(second.notice).toContain('SIGSEGV')
    expect(second.notice).toContain('/tmp/crashReport_test_IC26.1.log')
    await second.release()
  })
})
