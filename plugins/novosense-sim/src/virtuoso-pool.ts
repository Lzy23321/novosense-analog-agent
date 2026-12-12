import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { buildEdaCommand, buildScrubbedEdaEnv, resolveEdaEnvScript } from './paths.ts'
import { probeVirtuosoConnection } from './virtuoso-guard.ts'
import {
  findCdsLibNear, listRegisteredVirtuosoInstances, readProcStartTicks, resolveVirtuosoRegistryDir,
  type VirtuosoInstanceRecord,
} from './virtuoso-registry.ts'

type StopReason = 'idle' | 'evicted' | 'memory_limit' | 'disposed' | 'startup_failed' | 'exited'

interface Launch {
  cmd: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  log: string
}

export interface VirtuosoPoolOptions {
  env?: NodeJS.ProcessEnv
  maxManaged?: number
  idleTtlSec?: number
  memMaxMb?: number
  acquireTimeoutMs?: number
  startupTimeoutMs?: number
  edaEnvScript?: string
  autoloadIlPath?: string
  spawnProcess?: (launch: Launch) => ChildProcess
  displayReady?: (display: string) => boolean
  probe?: (instance: VirtuosoInstanceRecord, signal: AbortSignal) => Promise<boolean>
  useSystemd?: boolean
  readRssMb?: (pid: number) => number
  rssIntervalMs?: number
}

export interface VirtuosoAcquireOptions {
  workspaceDir?: string
  cdsLibPath?: string
  edaEnvScript?: string
  signal?: AbortSignal
}

export interface VirtuosoLease {
  readonly instance: VirtuosoInstanceRecord
  readonly source: 'user_gui' | 'managed_reused' | 'managed_spawned'
  readonly terminationReason?: StopReason
  release(): Promise<void>
}

interface OwnedProcess {
  pid: number
  ticks: number
  exited: Promise<void>
}

interface Worker {
  dir: string
  display: string
  cdsLibPath: string
  server?: OwnedProcess
  virtuoso?: OwnedProcess
  instance?: VirtuosoInstanceRecord
  idleSince?: number
  timer?: NodeJS.Timeout
  monitor?: NodeJS.Timeout
  reason?: StopReason
  closing?: Promise<void>
}

function setting(value: string | number | undefined, fallback: number, max = 2_147_483_647): number {
  if (value === undefined || value === '') return fallback
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 0 || number > max) throw new Error(`无效的 Virtuoso 资源限制：${value}`)
  return number
}

function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (!path.startsWith('/tmp/') || realpathSync(path) !== path || !stat.isDirectory()
    || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new Error(`Virtuoso 运行目录必须是本用户的私有目录（0700）：${path}`)
  }
  return path
}

function canonicalLibrary(path: string | undefined): string | undefined {
  if (!path) return
  try {
    accessSync(path, constants.R_OK)
    if (statSync(path).isFile()) return realpathSync(path)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error)) throw error
  }
}

function libraryFor(options: VirtuosoAcquireOptions, gui: VirtuosoInstanceRecord[]) {
  const workspace = options.workspaceDir ?? process.cwd()
  const path = options.cdsLibPath !== undefined ? resolve(workspace, options.cdsLibPath)
    : findCdsLibNear(workspace) ?? (gui.length === 1 ? gui[0].cds_lib_path : undefined)
  const library = canonicalLibrary(path)
  if (!library || basename(library) !== 'cds.lib') {
    throw new Error('当前目录未找到 cds.lib，请指定目标工程的 cds.lib 路径后再操作')
  }
  return library
}

export function resolveVirtualDisplayServer(env: NodeJS.ProcessEnv): string {
  const dirs = [...(env.PATH ?? '').split(':').filter(dir => dir.startsWith('/')), '/usr/bin']
  const candidates = ['Xvfb', 'Xvnc'].flatMap(name => dirs.map(dir => join(dir, name)))
  if (env.NOVOSENSE_BASE_DIR) candidates.unshift(join(env.NOVOSENSE_BASE_DIR, 'runtime/xvfb/bin/Xvfb'))
  for (const path of candidates) {
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch (error) {
      if (!(error instanceof Error && 'code' in error)) throw error
    }
  }
  throw new Error('未找到可执行的 Xvfb 或 Xvnc，请联系管理员运行 dnf install -y xorg-x11-server-Xvfb')
}

function spawnProcess({ cmd, args, cwd, env, log }: Launch) {
  const fd = openSync(log, 'a', 0o600)
  try {
    return spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd] })
  } finally {
    closeSync(fd)
  }
}

function alive(child: OwnedProcess) {
  return readProcStartTicks(child.pid) === child.ticks
}

async function stopOwned(child?: OwnedProcess) {
  if (!child || !alive(child)) return
  function signalGroup(signal: NodeJS.Signals, pid: number) {
    try {
      process.kill(-pid, signal)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
    }
  }
  signalGroup('SIGTERM', child.pid)
  await Promise.race([child.exited, delay(1500, undefined, { ref: false })])
  if (alive(child)) signalGroup('SIGKILL', child.pid)
  await child.exited
}

function readRssMb(pid: number) {
  const match = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))
  if (!match) throw new Error(`无法读取 Virtuoso 内存用量：${pid}`)
  return Number(match[1]) / 1024
}

function displayReady(display: string, pid: number) {
  const number = display.slice(1)
  if (!statSync(`/tmp/.X11-unix/X${number}`, { throwIfNoEntry: false })?.isSocket()) return false
  if (Number(readFileSync(`/tmp/.X${number}-lock`, 'utf8').trim()) !== pid) {
    throw new Error(`X 显示号 ${display} 已被其他进程占用`)
  }
  return true
}

async function boundedProbe(probe: Promise<boolean>, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<boolean>((resolveProbe, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    void probe.then(resolveProbe, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

function stamp(pid: number, display = '') {
  return `${pid} ${readProcStartTicks(pid)} ${display}`
}

function liveStamp(path: string) {
  try {
    const [pid, ticks, display] = readFileSync(path, 'utf8').split(' ')
    if (readProcStartTicks(Number(pid)) === Number(ticks)) return { pid: Number(pid), display }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
}

function withAdmissionLock<Result>(root: string, decide: () => Result): Result | undefined {
  const directory = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const path = join(root, 'managed-pool.lock')
  try {
    const guard = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', directory], timeout: 1000 })
    if (guard.status === 1) return
    if (guard.status !== 0) throw guard.error ?? new Error('Virtuoso 准入锁不可用')
    if (liveStamp(path)) return
    rmSync(path, { force: true })
    writeFileSync(path, stamp(process.pid), { flag: 'wx', mode: 0o600 })
    try {
      return decide()
    } finally {
      rmSync(path, { force: true })
    }
  } finally {
    closeSync(directory)
  }
}

function reserve(worker: Worker, pid: number) {
  const temp = join(worker.dir, 'starting')
  writeFileSync(temp, stamp(pid, worker.display), { mode: 0o600 })
  renameSync(temp, join(worker.dir, 'owner'))
}

export class VirtuosoPool {
  private readonly options: VirtuosoPoolOptions
  private readonly env: NodeJS.ProcessEnv
  private readonly root: string
  private readonly workers = new Set<Worker>()
  private readonly shutdown = new AbortController()
  private systemd?: boolean
  readonly maxManaged: number
  readonly idleTtlSec: number
  readonly memMaxMb: number
  readonly acquireTimeoutMs: number
  readonly startupTimeoutMs: number

  constructor(options: VirtuosoPoolOptions = {}) {
    this.options = options
    this.env = buildScrubbedEdaEnv(options.env ?? process.env)
    const registry = resolveVirtuosoRegistryDir(this.env)
    this.root = basename(registry) === 'virtuoso-instances' ? dirname(registry) : registry
    this.maxManaged = setting(options.maxManaged ?? this.env.NOVOSENSE_MANAGED_VIRTUOSO_MAX, 2, 20)
    this.idleTtlSec = setting(options.idleTtlSec ?? this.env.NOVOSENSE_MANAGED_VIRTUOSO_IDLE_TTL_SEC, 300, 2_147_483)
    this.memMaxMb = setting(options.memMaxMb ?? this.env.NOVOSENSE_MANAGED_VIRTUOSO_MEM_MAX_MB, 8192)
    this.acquireTimeoutMs = setting(options.acquireTimeoutMs, 15_000)
    this.startupTimeoutMs = setting(options.startupTimeoutMs, 90_000)
    this.systemd = options.useSystemd
  }

  private registered() {
    return listRegisteredVirtuosoInstances({ env: this.env, pruneStale: true })
  }

  async acquire(options: VirtuosoAcquireOptions = {}): Promise<VirtuosoLease> {
    const signal = options.signal ? AbortSignal.any([options.signal, this.shutdown.signal]) : this.shutdown.signal
    signal.throwIfAborted()
    const cdsLibPath = libraryFor(options, this.registered().filter(record => record.kind === 'gui' && record.cds_lib_path))
    const root = privateDir(this.root)
    const deadline = performance.now() + this.acquireTimeoutMs
    for (;;) {
      signal.throwIfAborted()
      const decision = withAdmissionLock(root, () => this.admit(cdsLibPath))
      if (decision && 'lease' in decision) return decision.lease
      if (decision && 'start' in decision) return this.start(decision.start, options, signal)
      if (decision && 'evict' in decision) {
        await this.stop(decision.evict, 'evicted')
        continue
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0 || this.maxManaged === 0) {
        if (!decision) throw new Error('等待后台 Virtuoso 准入锁超时，请稍后再试')
        throw new Error(`后台 Virtuoso 通道已满（${decision.count}/${this.maxManaged} 忙碌中），请稍后再试或调大 NOVOSENSE_MANAGED_VIRTUOSO_MAX`)
      }
      await delay(Math.min(remaining, 100), undefined, { signal })
    }
  }

  private admit(cdsLibPath: string): { lease: VirtuosoLease } | { start: Worker } | { evict: Worker } | { count: number } {
    const records = this.registered()
    const gui = records.find(record => record.kind === 'gui' && canonicalLibrary(record.cds_lib_path) === cdsLibPath)
    if (gui) return { lease: { instance: gui, source: 'user_gui', async release() {} } }
    const idle = [...this.workers].filter(worker => worker.idleSince !== undefined && !worker.reason)
    const same = idle.find(worker => worker.cdsLibPath === cdsLibPath && worker.virtuoso && alive(worker.virtuoso)
      && worker.server && alive(worker.server) && records.some(record => record.instance_id === worker.instance?.instance_id))
    if (same) return { lease: this.lease(same, 'managed_reused') }

    const base = privateDir(join(this.root, 'managed-virtuoso'))
    const managed = records.filter(record => record.kind === 'managed_xvfb')
    const displays = new Set(records.map(record => record.display))
    let count = managed.length
    for (const name of readdirSync(base)) {
      const owner = liveStamp(join(base, name, 'owner'))
      if (!owner) continue
      displays.add(owner.display)
      if (!managed.some(record => record.pid === owner.pid && record.display === owner.display)) count++
    }
    if (count >= this.maxManaged) {
      const oldest = idle.sort((left, right) => Number(left.idleSince) - Number(right.idleSince))[0]
      return oldest && this.maxManaged ? { evict: oldest } : { count }
    }
    for (let number = 99; number <= 299; number++) {
      const display = `:${number}`
      if (displays.has(display) || existsSync(`/tmp/.X11-unix/X${number}`) || existsSync(`/tmp/.X${number}-lock`)) continue
      const worker: Worker = { dir: mkdtempSync(join(base, 'worker-')), display, cdsLibPath }
      reserve(worker, process.pid)
      this.workers.add(worker)
      return { start: worker }
    }
    throw new Error('无空闲 X 显示号（:99–:299）')
  }

  private launch(worker: Worker, launch: Launch): OwnedProcess {
    const child = (this.options.spawnProcess ?? spawnProcess)(launch)
    const exited = new Promise<void>(resolveExit => {
      child.once('error', error => {
        console.warn('[novosense-sim] Virtuoso child error:', error.message)
        resolveExit()
      })
      child.once('exit', () => resolveExit())
    })
    const pid = child.pid
    const ticks = pid && readProcStartTicks(pid)
    if (!pid || ticks == null) throw new Error(`无法启动 ${launch.cmd}`)
    void exited.then(() => this.stop(worker, 'exited')).catch(error => console.error('[novosense-sim]', error))
    return { pid, ticks, exited }
  }

  private async start(worker: Worker, options: VirtuosoAcquireOptions, parent: AbortSignal): Promise<VirtuosoLease> {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(this.startupTimeoutMs)])
    const { dir, display, cdsLibPath } = worker
    const env = { ...this.env }
    const check = () => {
      signal.throwIfAborted()
      if (worker.reason || !worker.server || !alive(worker.server) || (worker.virtuoso && !alive(worker.virtuoso))) {
        throw new Error(`后台 Virtuoso 启动失败：${worker.reason ?? 'exited'}`)
      }
    }
    try {
      const base = env.NOVOSENSE_BASE_DIR ?? fileURLToPath(new URL('../../../', import.meta.url))
      const autoload = this.options.autoloadIlPath ?? join(base, 'runtime/virtuoso/novosense_bridge_autoload.il')
      accessSync(autoload, constants.R_OK)
      const script = resolveEdaEnvScript(options.edaEnvScript ?? this.options.edaEnvScript, env)
      const server = resolveVirtualDisplayServer(env)
      const tmp = privateDir(join(dir, 'tmp'))
      const log = join(dir, 'CDS.log')
      writeFileSync(join(dir, '.cdsenv'), 'license useNextLicense string "never"\n', { mode: 0o600 })
      const args = basename(server) === 'Xvfb' ? ['-screen', '0', '1280x1024x24'] : ['-geometry', '1280x1024', '-rfbport', '-1']
      worker.server = this.launch(worker, {
        cmd: server, args: [display, '-nolisten', 'tcp', ...args], cwd: dir, env: { ...env, TMPDIR: tmp }, log: join(dir, 'xvfb.log'),
      })
      const ready = this.options.displayReady ?? displayReady
      while (!ready(display, worker.server.pid)) {
        check()
        await delay(40, undefined, { signal })
      }
      check()
      Object.assign(env, {
        TMPDIR: tmp, CDS_LOG: log, DISPLAY: display, CDS_NOGRAPH_DISPLAY: display, CDS_LOAD_ENV: 'CSF', CDS_WORKAREA: dir,
        RB_INSTANCE_KIND: 'managed_xvfb', RB_LOG_ENABLED: '0', VB_DAEMON_HOST: '127.0.0.1', VB_REMOTE_HOST: '127.0.0.1',
      })
      delete env.RB_PORT_OVERRIDE
      const command = buildEdaCommand('virtuoso', ['-log', log, '-restore', resolve(autoload)], script)
      const scope = ['--user', '--scope', '-p', `MemoryMax=${this.memMaxMb}M`, '-p', 'MemorySwapMax=0', '--']
      if (this.memMaxMb) this.systemd ??= spawnSync('systemd-run', [...scope, 'true'], { env, stdio: 'ignore', timeout: 2000 }).status === 0
      const wrapped = this.memMaxMb && this.systemd ? { cmd: 'systemd-run', args: [...scope, command.cmd, ...command.args] } : command
      const child = this.launch(worker, { ...wrapped, cwd: dirname(cdsLibPath), env, log: join(dir, 'startup.log') })
      worker.virtuoso = child
      reserve(worker, child.pid)
      if (this.memMaxMb && !this.systemd) {
        worker.monitor = setInterval(() => {
          try {
            if (alive(child) && (this.options.readRssMb ?? readRssMb)(child.pid) > this.memMaxMb) this.retire(worker, 'memory_limit')
          } catch (error) {
            console.warn('[novosense-sim] Virtuoso RSS:', error)
          }
        }, this.options.rssIntervalMs ?? 5000).unref()
      }
      for (;;) {
        check()
        const instance = this.registered().find(record => record.kind === 'managed_xvfb' && record.pid === child.pid
          && record.start_ticks === child.ticks && record.display === display && record.cds_lib_path === cdsLibPath)
        if (instance) {
          const probe = this.options.probe ? this.options.probe(instance, signal)
            : probeVirtuosoConnection({ env, instanceId: instance.instance_id, signal }).then(result => result.connected)
          const connected = await boundedProbe(probe, signal)
          check()
          if (connected) {
            worker.instance = instance
            return this.lease(worker, 'managed_spawned')
          }
        }
        await delay(100, undefined, { signal })
      }
    } catch (error) {
      await this.stop(worker, 'startup_failed')
      if (signal.aborted && !parent.aborted) throw new Error('后台 Virtuoso 启动超时，请检查环境配置或模态对话框', { cause: error })
      throw error
    }
  }

  private lease(worker: Worker, source: 'managed_reused' | 'managed_spawned'): VirtuosoLease {
    if (worker.instance?.kind !== 'managed_xvfb') throw new Error('Invalid managed worker')
    clearTimeout(worker.timer)
    worker.idleSince = undefined
    let released = false
    return {
      instance: worker.instance, source,
      get terminationReason() { return worker.reason },
      release: async () => {
        if (released || worker.reason) return
        released = true
        if (!this.idleTtlSec) return this.stop(worker, 'idle')
        worker.idleSince = performance.now()
        worker.timer = setTimeout(() => this.retire(worker, 'idle'), this.idleTtlSec * 1000).unref()
      },
    }
  }

  private retire(worker: Worker, reason: StopReason) {
    void this.stop(worker, reason).catch(error => console.error('[novosense-sim] Virtuoso cleanup:', error))
  }

  private stop(worker: Worker, reason: StopReason) {
    if (worker.closing) return worker.closing
    worker.reason = reason
    clearTimeout(worker.timer)
    clearInterval(worker.monitor)
    worker.closing = (async () => {
      try {
        await stopOwned(worker.virtuoso)
      } finally {
        await stopOwned(worker.server)
        this.registered()
        const child = worker.virtuoso
        if (child && readProcStartTicks(child.pid) === null) {
          const bridge = join(this.root, 'bridge', String(child.pid))
          if (existsSync(bridge) && realpathSync(bridge) === bridge) rmSync(bridge, { recursive: true, force: true })
        }
        rmSync(worker.dir, { recursive: true, force: true })
        this.workers.delete(worker)
      }
    })()
    return worker.closing
  }

  async dispose() {
    this.shutdown.abort(new Error('VirtuosoPool 已关闭'))
    await Promise.all([...this.workers].map(worker => this.stop(worker, 'disposed')))
  }
}

export function createVirtuosoEnsureSessionTool(options: {
  pool: VirtuosoPool
  getWorkspaceDir?: (sessionId: string, session?: { id: string }) => string | undefined
}): ToolDefinition {
  return defineTool({
    name: 'virtuoso_ensure_session',
    description: '复用目标 cds.lib 对应的用户 GUI，或启动隔离的后台 Virtuoso。返回可用于后续操作的 instance_id。',
    isConcurrencySafe: () => false,
    parameters: { cds_lib_path: { type: 'string', description: '目标工程的 cds.lib 路径' } },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          instance_id: { type: 'string', required: true }, kind: { type: 'string', required: true },
          source: { type: 'string', required: true }, host: { type: 'string', required: true },
          port: { type: 'number', required: true }, pid: { type: 'number', required: true },
          cds_lib_path: { type: 'string', required: true }, display: { type: 'string', required: true },
          message: { type: 'string', required: true },
        },
      },
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
    },
    async execute(args, exec: ToolRunContext) {
      const session = exec.agent?.session
      const lease = await options.pool.acquire({
        workspaceDir: options.getWorkspaceDir?.(session?.id ?? 'default', session), cdsLibPath: args.cds_lib_path, signal: exec.signal,
      })
      try {
        const { instance_id, kind, host, port, pid, cds_lib_path, display } = lease.instance
        return { instance_id, kind, source: lease.source, host, port, pid, cds_lib_path, display, message: `Virtuoso 已就绪：${instance_id}` }
      } finally {
        await lease.release()
      }
    },
  })
}
