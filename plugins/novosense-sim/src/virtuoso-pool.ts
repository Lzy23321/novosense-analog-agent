import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import { promisify } from 'node:util'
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

type StopReason = 'idle' | 'evicted' | 'memory_limit' | 'disposed' | 'startup_failed' | 'exited' | 'lease_timeout'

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
  checkGuiBusy?: (instance: VirtuosoInstanceRecord, signal: AbortSignal) => Promise<GuiBusyCheck>
  useSystemd?: boolean
  readRssMb?: (pid: number) => number
  rssIntervalMs?: number
}

export interface GuiBusyCheck {
  readonly busy: boolean
  readonly reason?: string
}

export interface VirtuosoAcquireOptions {
  /** With a session, ownership lasts until releaseSession; standalone callers release explicitly. */
  sessionId?: string
  workspaceDir?: string
  cdsLibPath?: string
  boundCdsLibPath?: string
  edaEnvScript?: string
  signal?: AbortSignal
}

export interface VirtuosoLease {
  readonly instance: VirtuosoInstanceRecord
  readonly source: 'user_gui' | 'managed_reused' | 'managed_spawned'
  readonly notice?: string
  readonly terminationReason?: StopReason
  release(): Promise<void>
}

interface TurnReservation {
  controller: AbortController
  pending: Promise<VirtuosoLease>
  lease?: VirtuosoLease
  timer?: NodeJS.Timeout
}

// A lost turn/end must not hold a license forever. This is independent of the idle clock.
const TURN_LEASE_LIMIT_MS = 6 * 60 * 60 * 1000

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

const execFileAsync = promisify(execFile)
const simChildPattern = /^(?:spectre|aps|xrun|icrp|mmsim)/i

export function hasActiveSimulationChild(rootPid: number): boolean {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return false
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch (error) {
    if (error instanceof Error && 'code' in error) return false
    throw error
  }
  const children = new Map<number, Array<{ pid: number; comm: string; state: string }>>()
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    try {
      const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const open = raw.indexOf('(')
      const close = raw.lastIndexOf(')')
      if (open < 0 || close <= open) continue
      const comm = raw.slice(open + 1, close)
      const rest = raw.slice(close + 2).split(' ')
      const state = rest[0] ?? ''
      const ppid = Number(rest[1])
      if (!Number.isSafeInteger(ppid) || ppid <= 0) continue
      const list = children.get(ppid) ?? []
      list.push({ pid, comm, state })
      children.set(ppid, list)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH' || error.code === 'EACCES'))) throw error
    }
  }
  const queue: Array<{ pid: number; depth: number }> = [{ pid: rootPid, depth: 0 }]
  const visited = new Set<number>([rootPid])
  while (queue.length) {
    const current = queue.shift()!
    if (current.depth >= 6) continue
    for (const child of children.get(current.pid) ?? []) {
      if (visited.has(child.pid)) continue
      visited.add(child.pid)
      if (child.state !== 'Z' && simChildPattern.test(child.comm)) return true
      queue.push({ pid: child.pid, depth: current.depth + 1 })
    }
  }
  return false
}

const adeBusyProbeScript = `
import json, sys
from virtuoso_bridge import VirtuosoClient
host, port = sys.argv[1], int(sys.argv[2])
skill = """(let ((busy nil))
  (when (and (isCallable 'hiGetWindowList) (isCallable 'axlGetWindowSession) (isCallable 'axlGetRunStatus))
    (foreach win (hiGetWindowList)
      (let ((sess (errset (axlGetWindowSession win))))
        (when (and (listp sess) (car sess))
          (let ((st (errset (axlGetRunStatus (car sess)))))
            (when (and (listp st) (car st))
              (setq busy t)))))))
  busy)"""
client = VirtuosoClient.local(host=host, port=port, timeout=2.5)
try:
    res = client.execute_skill(skill, timeout=2.5)
    if not getattr(res, 'ok', False):
        print(json.dumps({'busy': True, 'reason': 'CIW 执行探活失败或繁忙'}))
    elif getattr(res, 'is_nil', False):
        print(json.dumps({'busy': False}))
    else:
        out = (getattr(res, 'output', '') or '').strip().strip('"').lower()
        busy = out not in ('', 'nil', 'false', '0')
        print(json.dumps({'busy': busy}))
finally:
    client.close()
`

async function defaultCheckGuiBusy(
  instance: VirtuosoInstanceRecord,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<GuiBusyCheck> {
  if (hasActiveSimulationChild(instance.pid)) {
    return { busy: true, reason: '存在正在运行的仿真子进程' }
  }
  if (!instance.identity_path || !existsSync(instance.identity_path) || !instance.port) {
    return { busy: false }
  }
  try {
    const probe = await probeVirtuosoConnection({ env, instanceId: instance.instance_id, signal })
    if (!probe.connected) {
      if (probe.dialog_status === 'blocked' || probe.dialogs?.length) return { busy: true, reason: '存在阻塞弹窗' }
      return { busy: true, reason: probe.detail || 'CIW 繁忙或 Bridge 暂不可达' }
    }
  } catch (error) {
    if (signal.aborted) throw error
    return { busy: true, reason: 'CIW 探活失败或繁忙' }
  }
  const basePython = env.NOVOSENSE_BASE_DIR ? join(env.NOVOSENSE_BASE_DIR, 'runtime/python/bin/python3') : ''
  const python = basePython && existsSync(basePython) ? basePython : 'python3'
  try {
    const { stdout } = await execFileAsync(python, ['-I', '-B', '-c', adeBusyProbeScript, instance.host || '127.0.0.1', String(instance.port)], {
      env: { ...env, RB_IDENTITY_PATH: instance.identity_path, RB_VIRTUOSO_PID: String(instance.pid) },
      timeout: 3500,
      signal,
    })
    const parsed = JSON.parse(stdout.trim().split('\n').at(-1) || '{}') as { busy?: boolean; reason?: string }
    if (parsed.busy) return { busy: true, reason: parsed.reason || 'ADE/Maestro 正在运行仿真' }
    return { busy: false }
  } catch (error) {
    if (signal.aborted) throw error
    return { busy: true, reason: 'CIW/ADE 状态探测异常或繁忙，保守跳过' }
  }
}

function isInsideDir(parentDir: string, childPath: string): boolean {
  try {
    const parent = realpathSync(parentDir)
    const child = realpathSync(childPath)
    return child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`)
  } catch (error) {
    if (error instanceof Error && 'code' in error) return false
    throw error
  }
}

function libraryFor(options: VirtuosoAcquireOptions, gui: VirtuosoInstanceRecord[]) {
  const workspace = options.workspaceDir ?? process.cwd()
  let safeBound: string | undefined
  if (options.boundCdsLibPath) {
    const candidate = resolve(workspace, options.boundCdsLibPath)
    if (isInsideDir(workspace, candidate)) safeBound = candidate
  }
  const path = options.cdsLibPath !== undefined
    ? resolve(workspace, options.cdsLibPath)
    : safeBound ?? findCdsLibNear(workspace)
  const library = canonicalLibrary(path)
  if (!library || basename(library) !== 'cds.lib') {
    if (options.cdsLibPath === undefined && gui.length > 0) {
      const candidates = gui.map(record => `${record.cds_lib_path}（PID ${record.pid}，${record.instance_id}）`).join('；')
      throw new Error(`当前目录未找到 cds.lib，为防跨工程串库未自动连接。检测到本机已打开的 Virtuoso 工程：${candidates}。请确认要操作的工程，或显式指定 cds_lib_path。`)
    }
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

// Xauthority wire format: FamilyLocal, hostname, display number, protocol, cookie.
// Write it directly so offline hosts do not need xauth or expose the cookie in argv.
function createXAuthority(dir: string, display: string) {
  const path = join(dir, 'Xauthority')
  const fields = [Buffer.from(hostname()), Buffer.from(display.slice(1)), Buffer.from('MIT-MAGIC-COOKIE-1'), randomBytes(16)]
  const record = [Buffer.from([1, 0])] // FamilyLocal = 256, big endian
  for (const field of fields) {
    const size = Buffer.alloc(2)
    size.writeUInt16BE(field.length)
    record.push(size, field)
  }
  writeFileSync(path, Buffer.concat(record), { flag: 'wx', mode: 0o600 })
  return path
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
  private readonly reservations = new Map<string, Map<string, TurnReservation>>()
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
    const registeredGuis = this.registered().filter(record => record.kind === 'gui' && record.cds_lib_path)
    const cdsLibPath = libraryFor(options, registeredGuis)
    const matchingGuis = registeredGuis.filter(record => canonicalLibrary(record.cds_lib_path) === cdsLibPath)
    const { sessionId } = options
    if (!sessionId) return this.acquireWorker(options, signal, cdsLibPath, matchingGuis)

    // Reserve before awaiting startup so concurrent calls share a single worker.
    const turn = this.reservations.get(sessionId) ?? new Map<string, TurnReservation>()
    const current = turn.get(cdsLibPath)
    if (current && !current.lease?.terminationReason) return current.pending
    clearTimeout(current?.timer)
    const controller = new AbortController()
    const active = AbortSignal.any([signal, controller.signal])
    const forget = () => {
      if (turn.get(cdsLibPath) !== slot) return
      turn.delete(cdsLibPath)
      if (!turn.size && this.reservations.get(sessionId) === turn) this.reservations.delete(sessionId)
      clearTimeout(slot.timer)
    }
    const pending = this.acquireWorker(options, active, cdsLibPath, matchingGuis).then(async lease => {
      if (active.aborted) {
        await lease.release()
        active.throwIfAborted()
      }
      if (lease.source === 'user_gui') {
        forget()
        return lease
      }
      const held: VirtuosoLease = {
        ...lease,
        get terminationReason() { return lease.terminationReason },
        release() {
          forget()
          return lease.release()
        },
      }
      slot.lease = held
      slot.timer = setTimeout(() => {
        forget()
        const worker = [...this.workers].find(w => w.instance?.instance_id === lease.instance.instance_id)
        if (worker) this.retire(worker, 'lease_timeout')
        else void lease.release().catch(error => console.error('[novosense-sim] Virtuoso lease timeout:', error))
      }, TURN_LEASE_LIMIT_MS).unref()
      return held
    }).catch(error => {
      forget()
      throw error
    })
    const slot: TurnReservation = { controller, pending }
    turn.set(cdsLibPath, slot)
    this.reservations.set(sessionId, turn)
    return pending
  }

  async releaseSession(sessionId: string): Promise<void> {
    const turn = this.reservations.get(sessionId)
    if (!turn) return
    this.reservations.delete(sessionId)
    await Promise.all([...turn.values()].map(async slot => {
      clearTimeout(slot.timer)
      slot.controller.abort()
      if (slot.lease) await slot.lease.release()
      else await Promise.allSettled([slot.pending])
    }))
  }

  private async acquireWorker(options: VirtuosoAcquireOptions, signal: AbortSignal, cdsLibPath: string,
    matchingGuis: VirtuosoInstanceRecord[]): Promise<VirtuosoLease> {
    let busyFallbackNotice: string | undefined
    if (matchingGuis.length > 0) {
      const checker = this.options.checkGuiBusy ?? ((inst, sig) => defaultCheckGuiBusy(inst, this.env, sig))
      const idleGuis: VirtuosoInstanceRecord[] = []
      const busyGuis: Array<{ instance: VirtuosoInstanceRecord; reason?: string }> = []
      for (const candidate of matchingGuis) {
        signal.throwIfAborted()
        const status = await checker(candidate, signal)
        if (status.busy) busyGuis.push({ instance: candidate, reason: status.reason })
        else idleGuis.push(candidate)
      }
      if (idleGuis.length > 0) {
        const chosen = idleGuis[0]
        let notice: string | undefined
        if (busyGuis.length > 0) {
          const skipped = busyGuis.map(b => `${b.instance.instance_id}${b.reason ? `（${b.reason}）` : ''}`).join('、')
          notice = `已跳过忙碌/仿真中的窗口（${skipped}），自动选用空闲 Virtuoso：${chosen.instance_id}（PID ${chosen.pid}，端口 ${chosen.port}）。`
        } else if (idleGuis.length > 1) {
          notice = `检测到同工程有 ${idleGuis.length} 个空闲 Virtuoso，已按顺序选用 ${chosen.instance_id}（PID ${chosen.pid}，端口 ${chosen.port}），如需切换请告知。`
        }
        return { instance: chosen, source: 'user_gui', notice, async release() {} }
      }
      if (this.maxManaged === 0) {
        const reasons = busyGuis.map(b => `${b.instance.instance_id}${b.reason ? `（${b.reason}）` : ''}`).join('、')
        throw new Error(`同工程的 ${busyGuis.length} 个用户 Virtuoso 均正在忙碌/仿真中（${reasons}），且当前禁用了后台受管 Virtuoso，请稍后再试`)
      }
      busyFallbackNotice = `检测到同工程的 ${busyGuis.length} 个用户 Virtuoso 均正在忙碌/仿真中，已自动启用隔离后台 Virtuoso 以避免干扰。`
    }

    if (this.maxManaged === 0) {
      throw Object.assign(new Error('MANAGED_DISABLED：后台受管 Virtuoso 已禁用。请用户在目标工程的 cds.lib 目录启动 GUI 并连接 Bridge，随后调用 virtuoso_check_connection。不要重试或修改站点配置。'), {
        code: 'MANAGED_DISABLED',
      })
    }

    const root = privateDir(this.root)
    const deadline = performance.now() + this.acquireTimeoutMs
    for (;;) {
      signal.throwIfAborted()
      const decision = withAdmissionLock(root, () => this.admit(cdsLibPath, true))
      if (decision && 'lease' in decision) {
        return busyFallbackNotice ? Object.assign(decision.lease, { notice: busyFallbackNotice }) : decision.lease
      }
      if (decision && 'start' in decision) {
        const started = await this.start(decision.start, options, signal)
        return busyFallbackNotice ? Object.assign(started, { notice: busyFallbackNotice }) : started
      }
      if (decision && 'evict' in decision) {
        await this.stop(decision.evict, 'evicted')
        continue
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) {
        if (!decision) throw new Error('等待后台 Virtuoso 准入锁超时，请稍后再试')
        throw new Error(`后台 Virtuoso 通道已满（${decision.count}/${this.maxManaged} 忙碌中），请等待其他会话结束或请用户打开目标工程 GUI`)
      }
      await delay(Math.min(remaining, 100), undefined, { signal })
    }
  }

  private admit(cdsLibPath: string, skipUserGui = false): { lease: VirtuosoLease } | { start: Worker } | { evict: Worker } | { count: number } {
    const records = this.registered()
    if (!skipUserGui) {
      const gui = records.find(record => record.kind === 'gui' && canonicalLibrary(record.cds_lib_path) === cdsLibPath)
      if (gui) return { lease: { instance: gui, source: 'user_gui', async release() {} } }
    }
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
      env.XAUTHORITY = createXAuthority(dir, display)
      const args = basename(server) === 'Xvfb' ? ['-screen', '0', '1280x1024x24'] : ['-geometry', '1280x1024', '-rfbport', '-1']
      worker.server = this.launch(worker, {
        cmd: server, args: [display, '-nolisten', 'tcp', '-auth', env.XAUTHORITY, ...args], cwd: dir, env: { ...env, TMPDIR: tmp }, log: join(dir, 'xvfb.log'),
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
    await Promise.all([...this.reservations.keys()].map(id => this.releaseSession(id)))
    await Promise.all([...this.workers].map(worker => this.stop(worker, 'disposed')))
  }
}

export function createVirtuosoEnsureSessionTool(options: {
  pool: VirtuosoPool
  getWorkspaceDir?: (sessionId: string, session?: { id: string }) => string | undefined
  resolveBoundCdsLib?: (sessionId: string, signal: AbortSignal, session?: { id: string }) => Promise<string | undefined>
}): ToolDefinition {
  return defineTool({
    name: 'virtuoso_ensure_session',
    description: '目标 GUI 未打开、状态未知或用户明确允许后台执行时调用一次。优先复用同一 cds.lib 的空闲 GUI，否则在独立 Xvfb 中启动托管 Virtuoso，本轮独占，轮次结束后才开始空闲回收。沿用返回的 instance_id 和端口。',
    isConcurrencySafe: () => false,
    parameters: { cds_lib_path: { type: 'string', description: '目标工程的 cds.lib 路径。省略时优先使用工作区内绑定的 cds.lib，再就近查找。' } },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          instance_id: { type: 'string', required: true }, kind: { type: 'string', required: true },
          source: { type: 'string', required: true }, host: { type: 'string', required: true },
          port: { type: 'number', required: true }, pid: { type: 'number', required: true },
          cds_lib_path: { type: 'string', required: true }, display: { type: 'string', required: true },
          notice: { type: 'string' },
          message: { type: 'string', required: true },
        },
      },
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
    },
    async execute(args, exec: ToolRunContext) {
      const session = exec.agent?.session
      const realSessionId = session?.id
      const lookupId = realSessionId ?? 'default'
      const workspaceDir = options.getWorkspaceDir?.(lookupId, session)
      let boundCdsLibPath: string | undefined
      if (!args.cds_lib_path && options.resolveBoundCdsLib) {
        try {
          boundCdsLibPath = await options.resolveBoundCdsLib(lookupId, exec.signal, session)
        } catch {
          boundCdsLibPath = undefined
        }
      }
      const lease = await options.pool.acquire({
        sessionId: realSessionId, workspaceDir, cdsLibPath: args.cds_lib_path, boundCdsLibPath, signal: exec.signal,
      })
      try {
        const { instance_id, kind, host, port, pid, cds_lib_path, display } = lease.instance
        const message = lease.notice ? `Virtuoso 已就绪：${instance_id}（${lease.notice}）` : `Virtuoso 已就绪：${instance_id}`
        return {
          instance_id, kind, source: lease.source, host, port, pid, cds_lib_path, display,
          ...(lease.notice ? { notice: lease.notice } : {}),
          message,
        }
      } finally {
        if (!realSessionId) await lease.release()
      }
    },
  })
}
