import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import { isDeepStrictEqual, promisify } from 'node:util'
import {
  accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { describeEdaProfile, resolveEdaProfile, type EdaProfileSource, type ResolvedEdaProfile } from './eda-profile.ts'
import { buildEdaCommand, buildScrubbedEdaEnv } from './paths.ts'
import { probeVirtuosoConnection, virtuosoVersionSchema, type VirtuosoProbeResult, type VirtuosoVersion } from './virtuoso-guard.ts'
import {
  findCdsLibNear, listRegisteredVirtuosoInstances, readCurrentBootId, readProcStartTicks, resolveVirtuosoRegistryDir,
  type VirtuosoInstanceRecord,
} from './virtuoso-registry.ts'

export const DEFAULT_IDLE_TTL_SEC = 1800

type StopReason = 'idle' | 'evicted' | 'memory_limit' | 'disposed' | 'startup_failed' | 'exited' | 'lease_timeout'
type WorkerState = 'starting' | 'leased' | 'idle' | 'probing' | 'stopping'

export type WorkerActivityState = 'idle' | 'busy' | 'unknown'

export interface WorkerActivityProbeResult {
  readonly observed?: VirtuosoVersion
  readonly state: WorkerActivityState
  readonly reason?: string
}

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
  edaProfile?: string
  edaEnvScript?: string
  autoloadIlPath?: string
  spawnProcess?: (launch: Launch) => ChildProcess
  displayReady?: (display: string, pid: number) => boolean
  probe?: (instance: VirtuosoInstanceRecord, signal: AbortSignal) => Promise<boolean | VirtuosoProbeResult>
  probeActivity?: (instance: VirtuosoInstanceRecord, signal: AbortSignal) => Promise<WorkerActivityProbeResult>
  activityProbeTimeoutMs?: number
  busyBackoffInitialMs?: number
  busyBackoffMaxMs?: number
  useSystemd?: boolean
  readRssMb?: (pid: number) => number
  rssIntervalMs?: number
}

export interface VirtuosoAcquireOptions {
  /** With a session, ownership lasts until releaseSession; standalone callers release explicitly. */
  sessionId?: string
  workspaceDir?: string
  cdsLibPath?: string
  boundCdsLibPath?: string
  edaProfile?: string
  edaEnvScript?: string
  signal?: AbortSignal
}

export interface VirtuosoLease {
  readonly observed?: VirtuosoVersion
  readonly instance: VirtuosoInstanceRecord
  readonly source: 'managed_reused' | 'managed_spawned'
  readonly edaProfile?: {
    readonly name?: string
    readonly source: EdaProfileSource
  }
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
const DEFAULT_ACTIVITY_PROBE_TIMEOUT_MS = 10_000
const DEFAULT_BUSY_BACKOFF_INITIAL_MS = 60_000
const DEFAULT_BUSY_BACKOFF_MAX_MS = 300_000

interface OwnedProcess {
  pid: number
  ticks: number
  exited: Promise<void>
  detach(): void
}

interface Worker {
  readonly dir: string
  readonly display: string
  readonly cdsLibPath: string
  readonly profileKey: string
  readonly slotKey: string
  readonly edaProfile: ResolvedEdaProfile
  readonly maestroRuns: Set<string>
  maestroLock?: number
  maestroIdentity?: ReturnType<typeof maestroProof>
  detached?: boolean
  deferredRelease?: 'idle' | 'lease_timeout'
  state: WorkerState
  generation: number
  busyBackoffMs: number
  nextProbeAt?: number
  server?: OwnedProcess
  virtuoso?: OwnedProcess
  instance?: VirtuosoInstanceRecord
  idleSince?: number
  timer?: NodeJS.Timeout
  monitor?: NodeJS.Timeout
  probeAbort?: AbortController
  probePromise?: Promise<string>
  reason?: StopReason
  exitSummary?: string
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
  return checkPrivateDir(path)
}

function checkPrivateDir(path: string) {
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
const simChildPattern = /^(?:spectre|aps|xrun|icrp|mmsim|ultrasim|amsd|hspice|ocean)/i

export interface ProcEntry {
  readonly pid: number
  readonly ppid: number
  readonly comm: string
  readonly state: string
}

export function inspectSimulationChildren(
  rootPid: number,
  readProcEntries?: () => ProcEntry[],
): WorkerActivityProbeResult {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) {
    return { state: 'unknown', reason: '缺少有效的 Virtuoso PID' }
  }
  let entries: ProcEntry[]
  if (readProcEntries) {
    try {
      entries = readProcEntries()
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { state: 'unknown', reason: `读取进程树失败：${msg}` }
    }
  } else {
    try {
      readFileSync(`/proc/${rootPid}/stat`, 'utf8')
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : 'ERR'
      return { state: 'unknown', reason: `无法读取目标 Virtuoso 进程状态（/proc/${rootPid}/stat: ${code}）` }
    }
    let names: string[]
    try {
      names = readdirSync('/proc')
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : 'ERR'
      return { state: 'unknown', reason: `无法读取 /proc 进程表（${code}）` }
    }
    entries = []
    for (const name of names) {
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
        entries.push({ pid, ppid, comm, state })
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? String(error.code) : ''
        if (code === 'ENOENT' || code === 'ESRCH') continue
        return { state: 'unknown', reason: `无法读取 /proc/${pid}/stat（${code || 'ERR'}），保守跳过回收` }
      }
    }
  }

  const children = new Map<number, ProcEntry[]>()
  for (const item of entries) {
    const list = children.get(item.ppid) ?? []
    list.push(item)
    children.set(item.ppid, list)
  }

  // Deep BFS across the entire descendant subtree with cycle protection (no fixed depth cutoff).
  const queue: number[] = [rootPid]
  const visited = new Set<number>([rootPid])
  while (queue.length > 0) {
    const currentPid = queue.shift()!
    for (const child of children.get(currentPid) ?? []) {
      if (visited.has(child.pid)) continue
      visited.add(child.pid)
      if (child.state !== 'Z' && child.state !== 'X' && simChildPattern.test(child.comm)) {
        return { state: 'busy', reason: `存在正在运行的仿真子进程（${child.comm}，PID=${child.pid}）` }
      }
      queue.push(child.pid)
    }
  }
  return { state: 'idle' }
}

export function hasActiveSimulationChild(rootPid: number): boolean {
  return inspectSimulationChildren(rootPid).state === 'busy'
}

const adeBusyProbeScript = `
import json, sys
from virtuoso_bridge import VirtuosoClient
host, port, expected_pid = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
skill = """(let ((busy nil) (unknown nil) (checkedHeadlessAxl nil) (seenSessions nil))
  (defun _nsCheckAxlSession (s)
    (when (and s (null (member s seenSessions)))
      (setq seenSessions (cons s seenSessions))
      (if (isCallable 'axlGetRunStatus)
        (let ((st (errset (axlGetRunStatus s))))
          (cond
            ((null st) (setq unknown t))
            ((null (car st)) nil)
            ((and (listp (car st)) (fixp (caar st)) (fixp (cadar st)))
              (when (lessp (caar st) (cadar st))
                (setq busy t)))
            (t (setq unknown t))))
        (setq unknown t))))
  ;; 1. Enumerate headless + GUI Maestro/ADE-XL sessions first (covers non-windowed maeOpenSetup sessions).
  (when (isCallable 'maeGetSessions)
    (setq checkedHeadlessAxl t)
    (let ((ms (errset (maeGetSessions))))
      (if (null ms)
        (setq unknown t)
        (foreach s (car ms) (_nsCheckAxlSession s)))))
  (when (isCallable 'axlGetSessions)
    (setq checkedHeadlessAxl t)
    (let ((xs (errset (axlGetSessions))))
      (if (null xs)
        (setq unknown t)
        (foreach s (car xs) (_nsCheckAxlSession s)))))
  ;; 2. Enumerate GUI windows for ADE-L / Maestro sessions.
  (if (isCallable 'hiGetWindowList)
    (let ((wins (errset (hiGetWindowList))))
      (if (null wins)
        (setq unknown t)
        (foreach win (car wins)
          (when (isCallable 'axlGetWindowSession)
            (let ((sess (errset (axlGetWindowSession win))))
              (cond
                ((null sess) (setq unknown t))
                ((car sess) (_nsCheckAxlSession (car sess))))))
          ;; IC26.1 asiGetSession can return the default session for every window.
          ;; Only a successful nil from sevSession rules out an ADE-L window.
          (let ((sev (if (isCallable 'sevSession) (errset (sevSession win)) (list t))))
            (cond
              ((null sev) (setq unknown t))
              ((null (car sev)) nil)
              ((isCallable 'asiGetSession)
                (let ((asess (errset (asiGetSession win))))
                  (cond
                    ((null asess) (setq unknown t))
                    ((car asess)
                      (if (isCallable 'asiIsSimRunning)
                        (let ((running (errset (asiIsSimRunning (car asess)))))
                          (cond
                            ((null running) (setq unknown t))
                            ((car running) (setq busy t))))
                        (setq unknown t)))
                    ((isCallable 'sevSession) (setq unknown t)))))
              ((isCallable 'sevSession) (setq unknown t)))))))
    (setq unknown t))
  (cond
    (busy "BUSY")
    (unknown "UNKNOWN")
    ((null checkedHeadlessAxl) "UNKNOWN")
    (t "IDLE")))"""
client = VirtuosoClient.local(host=host, port=port, timeout=2.5)
try:
    if not hasattr(client, 'handshake_virtuoso_pid'):
        print(json.dumps({'state': 'unknown', 'reason': 'Bridge 客户端缺少 handshake_virtuoso_pid，无法核验目标 PID'}))
        raise SystemExit(0)
    remote_pid = client.handshake_virtuoso_pid(timeout=2.0)
    if remote_pid is None or int(remote_pid) != expected_pid:
        print(json.dumps({'state': 'unknown', 'reason': f'Bridge 实际 PID({remote_pid}) 与托管实例 PID({expected_pid}) 不一致，保守跳过回收'}))
        raise SystemExit(0)
    res = client.execute_skill(skill, timeout=2.5, retry_connect=False)
    if not getattr(res, 'ok', False):
        errs = '; '.join(map(str, getattr(res, 'errors', None) or []))
        if 'IPC lane is busy' in errs or 'BusyError' in errs or 'daemon is busy' in errs:
            print(json.dumps({'state': 'busy', 'reason': errs or 'CIW 繁忙'}))
        else:
            print(json.dumps({'state': 'unknown', 'reason': errs or 'CIW 活动探测失败'}))
    else:
        out = (getattr(res, 'output', '') or '').strip().strip('"').upper()
        if out == 'BUSY':
            print(json.dumps({'state': 'busy', 'reason': 'ADE/Maestro 正在运行仿真'}))
        elif out == 'IDLE':
            print(json.dumps({'state': 'idle'}))
        else:
            print(json.dumps({'state': 'unknown', 'reason': f'无法确认 ADE/Maestro 状态（输出：{out or "empty"}）'}))
finally:
    client.close()
`

function isolatedManagedProbeEnv(env: NodeJS.ProcessEnv, instance: VirtuosoInstanceRecord): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env }
  delete clean.LD_LIBRARY_PATH
  delete clean.LD_PRELOAD
  delete clean.RB_PORT_OVERRIDE
  delete clean.RB_PORT
  delete clean.NOVOSENSE_BRIDGE_PORT
  delete clean.NOVOSENSE_BRIDGE_PORT_SOURCE
  delete clean.VB_LOCAL_PORT
  delete clean.VB_REMOTE_PORT
  clean.VB_DAEMON_HOST = '127.0.0.1'
  clean.VB_REMOTE_HOST = '127.0.0.1'
  clean.RB_IDENTITY_PATH = instance.identity_path
  clean.RB_VIRTUOSO_PID = String(instance.pid)
  return clean
}

export async function probeWorkerActivity(
  instance: VirtuosoInstanceRecord,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<WorkerActivityProbeResult> {
  const childCheck = inspectSimulationChildren(instance.pid)
  if (childCheck.state !== 'idle') {
    return childCheck
  }
  if (!instance.identity_path || !existsSync(instance.identity_path) || !instance.port) {
    return { state: 'unknown', reason: '缺少 Bridge 身份文件或监听端口，无法确认空闲' }
  }
  const probeEnv = isolatedManagedProbeEnv(env, instance)
  let observed: VirtuosoVersion | undefined
  try {
    const probe = await probeVirtuosoConnection({ env: probeEnv, instanceId: instance.instance_id, signal })
    observed = probe.observed
    if (!probe.connected) {
      if (probe.dialog_status === 'blocked' || probe.dialogs?.length) {
        return { state: 'busy', reason: '存在阻塞弹窗' }
      }
      if (probe.status === 'ciw_busy') {
        return { state: 'busy', reason: probe.detail || 'CIW 繁忙' }
      }
      return { state: 'unknown', reason: probe.detail || 'Bridge 不可达，无法确认空闲' }
    }
    if (probe.port !== instance.port || (probe.virtuoso_pid !== null && probe.virtuoso_pid !== instance.pid)) {
      return {
        state: 'unknown',
        reason: `托管实例端点漂移（期望 PID ${instance.pid} / 端口 ${instance.port}，实测 PID ${probe.virtuoso_pid ?? 'unknown'} / 端口 ${probe.port}），保守跳过回收`,
      }
    }
  } catch (error) {
    if (signal.aborted) throw error
    return { state: 'unknown', reason: `CIW 连通性探活异常：${error instanceof Error ? error.message : String(error)}` }
  }
  const basePython = env.NOVOSENSE_BASE_DIR ? join(env.NOVOSENSE_BASE_DIR, 'runtime/python/bin/python3') : ''
  const python = basePython && existsSync(basePython) ? basePython : 'python3'
  try {
    const { stdout } = await execFileAsync(
      python,
      ['-I', '-B', '-c', adeBusyProbeScript, instance.host || '127.0.0.1', String(instance.port), String(instance.pid)],
      { env: probeEnv, timeout: 3500, signal },
    )
    const lastLine = stdout.trim().split(/\r?\n/).at(-1) || ''
    if (!lastLine) return { state: 'unknown', reason: 'ADE/Maestro 探测无输出' }
    const parsed = JSON.parse(lastLine) as { state?: string; reason?: string }
    if (parsed.state === 'idle') return { state: 'idle', observed }
    if (parsed.state === 'busy') return { state: 'busy', reason: parsed.reason || 'ADE/Maestro 正在运行仿真' }
    return { state: 'unknown', reason: parsed.reason || '无法确认 ADE/Maestro 运行状态' }
  } catch (error) {
    if (signal.aborted) throw error
    return { state: 'unknown', reason: `CIW/ADE 状态探测异常，保守保护实例：${error instanceof Error ? error.message : String(error)}` }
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

function libraryFor(options: VirtuosoAcquireOptions): string {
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
  async function waitForExit(exited: Promise<void>, ms: number) {
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([exited, new Promise<void>(resolve => { timer = setTimeout(resolve, ms) })])
    } finally {
      clearTimeout(timer)
    }
  }
  signalGroup('SIGTERM', child.pid)
  await waitForExit(child.exited, 5000)
  if (alive(child)) {
    signalGroup('SIGKILL', child.pid)
    await waitForExit(child.exited, 1000)
  }
}

function readRssMb(pid: number) {
  const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))
  if (!match) throw new Error(`Missing VmRSS for PID ${pid}`)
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

async function boundedProbe<T>(probe: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<T>((resolveProbe, reject) => {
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

// flock is attached to the open file description, shared with the short-lived
// helper. The kernel releases it on Host crash, even without dispose().
function tryLock(directory: number) {
  const guard = spawnSync('/usr/bin/flock', ['-n', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', directory], timeout: 1000, killSignal: 'SIGKILL',
  })
  if (guard.status === 1) return false
  if (guard.status !== 0) throw guard.error ?? new Error('Virtuoso 目录锁不可用')
  return true
}

function withAdmissionLock<Result>(root: string, decide: () => Result): Result | undefined {
  const directory = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const path = join(root, 'managed-pool.lock')
  try {
    if (!tryLock(directory)) return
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

function lockWorker(root: string, dir: string) {
  const base = join(checkPrivateDir(root), 'managed-virtuoso')
  if (dirname(dir) !== checkPrivateDir(base) || !/^worker-[A-Za-z0-9]{6}$/.test(basename(dir))) {
    throw new Error('非法 Virtuoso 托管目录')
  }
  const fd = openSync(checkPrivateDir(dir), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (!tryLock(fd)) throw new Error('其他 Host 仍持有该托管实例')
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function unlockWorker(worker: Worker) {
  if (worker.maestroLock !== undefined) closeSync(worker.maestroLock)
  worker.maestroLock = undefined
}

function privateFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o600
      || st.size > 65536) throw new Error('无效的托管实例私有文件')
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function fileIdentity(path: string) {
  const { dev, ino } = statSync(path, { bigint: true })
  return String(dev) + '/' + String(ino)
}

function checkWorkerDir(fd: number, dir: string, instance: VirtuosoInstanceRecord) {
  checkPrivateDir(dirname(dirname(dir)))
  checkPrivateDir(dirname(dir))
  const pinned = fstatSync(fd)
  const current = lstatSync(checkPrivateDir(dir))
  if (current.dev !== pinned.dev || current.ino !== pinned.ino || instance.kind !== 'managed_xvfb'
    || !/^:(?:99|[12]\d\d)$/.test(instance.display)
    || instance.cds_log_path !== join(dir, 'CDS.log') || instance.boot_id !== readCurrentBootId()
    || privateFile(join(dir, 'owner')) !== [instance.pid, instance.start_ticks, instance.display].join(' ')
    || !privateFile(join(dir, 'Xauthority'))) throw new Error('托管实例目录或归属已变化')
}

function processIdentity(pid: number, ticks: number, dir: string, instance?: VirtuosoInstanceRecord) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || !Number.isSafeInteger(ticks)
    || readProcStartTicks(pid) !== ticks) throw new Error('托管进程启动身份不符')
  const proc = '/proc/' + pid
  const stat = readFileSync(join(proc, 'stat'), 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  const env = readFileSync(join(proc, 'environ'), 'utf8').split('\0')
  // Both children are detached session leaders. Never persist the environment.
  if (statSync(proc).uid !== process.getuid?.() || Number(fields[2]) !== pid || Number(fields[3]) !== pid
    || !env.includes('XAUTHORITY=' + join(dir, 'Xauthority'))
    || (instance && (!env.includes('RB_INSTANCE_KIND=managed_xvfb') || !env.includes('DISPLAY=' + instance.display)
      || !env.includes('CDS_LOG=' + instance.cds_log_path)))) throw new Error('托管进程归属不符')
  return { pid, ticks, executable: fileIdentity(join(proc, 'exe')) }
}

function maestroProof(instance: VirtuosoInstanceRecord, dir: string, server: Pick<OwnedProcess, 'pid' | 'ticks'>, runs: string[]) {
  const { instance_id, boot_id, port, display, cds_lib_path, cds_log_path, identity_path } = instance
  const bridge = join(dirname(dirname(dir)), 'bridge', String(instance.pid))
  if (identity_path !== join(bridge, 'identity.txt') || !lstatSync(identity_path).isFile()) {
    throw new Error('托管 Bridge 身份路径不符')
  }
  if (server.pid === instance.pid) throw new Error('托管显示进程与 Virtuoso 进程冲突')
  return {
    instance_id, boot_id, port, display, cds_lib_path, cds_log_path, identity_path, runs,
    directory: fileIdentity(dir), authority: fileIdentity(join(dir, 'Xauthority')),
    bridge: fileIdentity(checkPrivateDir(bridge)),
    virtuoso: processIdentity(instance.pid, instance.start_ticks, dir, instance),
    server: processIdentity(server.pid, server.ticks, dir),
  }
}

function saveMaestroProof(worker: Worker, runs: string[]) {
  const path = join(worker.dir, 'maestro.json')
  if (!runs.length) {
    rmSync(path, { force: true })
    return
  }
  const proof = maestroProof(worker.instance!, worker.dir, worker.server!, runs)
  if (worker.maestroIdentity && !isDeepStrictEqual({ ...worker.maestroIdentity, runs }, proof)) {
    throw new Error('托管实例与首次持有时的身份不符')
  }
  const data = JSON.stringify(proof)
  if (Buffer.byteLength(data) > 65536) throw new Error('托管实例的作业记录过大')
  const temp = path + '.' + randomBytes(8).toString('hex')
  writeFileSync(temp, data, { mode: 0o600, flag: 'wx' })
  try {
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  worker.maestroIdentity ??= proof
}

// A /proc/<pid> directory fd is a stable Linux process handle for pidfd_send_signal.
// On unsupported kernels fail closed. Never fall back to a numeric PID or group kill.
async function terminateDetached(python: string, pid: number, ticks: number, verify: () => void) {
  const fd = openSync('/proc/' + pid, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    verify()
    const result = spawnSync(python, ['-I', '-B', '-S', '-c', 'import signal; signal.pidfd_send_signal(3, signal.SIGTERM)'], {
      stdio: ['ignore', 'ignore', 'ignore', fd], env: { PATH: '/usr/bin:/bin' }, timeout: 1500, killSignal: 'SIGKILL',
    })
    if (result.status !== 0) throw result.error ?? new Error('内核或 Python 无法通过 pidfd 安全终止托管进程')
  } finally {
    closeSync(fd)
  }
  const deadline = performance.now() + 5000
  while (readProcStartTicks(pid) === ticks) {
    if (performance.now() >= deadline) throw new Error('等待托管进程退出超时')
    await delay(40)
  }
}

function profileMeta(profile: ResolvedEdaProfile): { readonly name?: string; readonly source: EdaProfileSource } {
  return {
    ...(profile.name ? { name: profile.name } : {}),
    source: profile.source,
  }
}

export class VirtuosoPool {
  private readonly options: VirtuosoPoolOptions
  private readonly env: NodeJS.ProcessEnv
  private readonly root: string
  private readonly workers = new Set<Worker>()
  private readonly reservations = new Map<string, Map<string, TurnReservation>>()
  private readonly lastCrashBySlot = new Map<string, string>()
  private readonly shutdown = new AbortController()
  private systemd?: boolean
  readonly maxManaged: number
  readonly idleTtlSec: number
  readonly memMaxMb: number
  readonly acquireTimeoutMs: number
  readonly startupTimeoutMs: number
  private readonly activityProbeTimeoutMs: number
  private readonly busyBackoffInitialMs: number
  private readonly busyBackoffMaxMs: number

  constructor(options: VirtuosoPoolOptions = {}) {
    this.options = options
    this.env = buildScrubbedEdaEnv(options.env ?? process.env)
    const registry = resolveVirtuosoRegistryDir(this.env)
    this.root = basename(registry) === 'virtuoso-instances' ? dirname(registry) : registry
    this.maxManaged = setting(options.maxManaged ?? this.env.NOVOSENSE_MANAGED_VIRTUOSO_MAX, 2, 20)
    this.idleTtlSec = setting(options.idleTtlSec ?? this.env.NOVOSENSE_MANAGED_VIRTUOSO_IDLE_TTL_SEC, DEFAULT_IDLE_TTL_SEC, 2_147_483)
    this.memMaxMb = setting(options.memMaxMb ?? this.env.NOVOSENSE_MANAGED_VIRTUOSO_MEM_MAX_MB, 8192)
    this.acquireTimeoutMs = setting(options.acquireTimeoutMs, 15_000)
    this.startupTimeoutMs = setting(options.startupTimeoutMs, 90_000)
    this.activityProbeTimeoutMs = setting(options.activityProbeTimeoutMs, DEFAULT_ACTIVITY_PROBE_TIMEOUT_MS)
    this.busyBackoffInitialMs = setting(options.busyBackoffInitialMs, DEFAULT_BUSY_BACKOFF_INITIAL_MS)
    this.busyBackoffMaxMs = setting(options.busyBackoffMaxMs, DEFAULT_BUSY_BACKOFF_MAX_MS)
    this.systemd = options.useSystemd
  }

  private registered() {
    return listRegisteredVirtuosoInstances({ env: this.env, pruneStale: true })
  }

  getSessionInstanceIds(sessionId: string): string[] {
    const turn = this.reservations.get(sessionId)
    if (!turn) return []
    const ids: string[] = []
    for (const slot of turn.values()) {
      if (slot.lease && !slot.lease.terminationReason) {
        ids.push(slot.lease.instance.instance_id)
      }
    }
    return ids
  }

  // A pin outlives its turn, but never grants a new turn access to the instance.
  pinMaestro(sessionId: string, instanceId: string, runId: string): void {
    this.shutdown.signal.throwIfAborted()
    if (!runId.trim()) throw new Error('Maestro runId 不能为空')
    const worker = [...this.workers].find(w => w.instance?.instance_id === instanceId)
    const slot = worker && this.reservations.get(sessionId)?.get(worker.slotKey)
    if (!worker || worker.state !== 'leased' || worker.deferredRelease || worker.instance?.kind !== 'managed_xvfb'
      || slot?.lease?.instance !== worker.instance || slot.lease.terminationReason
      || !worker.server || !alive(worker.server) || !worker.virtuoso || !alive(worker.virtuoso)
      || !this.registered().some(record => record.instance_id === instanceId && record.port === worker.instance?.port
        && record.identity_path === worker.instance.identity_path
        && record.cds_log_path === worker.instance.cds_log_path && record.display === worker.display
        && record.cds_lib_path === worker.cdsLibPath && record.pid === worker.virtuoso?.pid
        && record.start_ticks === worker.virtuoso.ticks)) {
      throw new Error('当前会话没有该托管 Virtuoso 实例的有效租约')
    }
    if (worker.maestroRuns.has(runId)) return
    if ([...this.workers].some(w => w.maestroRuns.has(runId))) {
      throw new Error('Maestro runId 已绑定其他托管实例')
    }
    worker.maestroLock ??= lockWorker(this.root, worker.dir)
    checkWorkerDir(worker.maestroLock, worker.dir, worker.instance)
    saveMaestroProof(worker, [...worker.maestroRuns, runId])
    worker.maestroRuns.add(runId)
  }

  async unpinMaestro(runId: string): Promise<void> {
    const worker = [...this.workers].find(w => w.maestroRuns.has(runId))
    if (!worker) return
    worker.maestroRuns.delete(runId)
    if (worker.closing) return
    if (worker.detached) {
      if (worker.maestroRuns.size) return
      this.workers.delete(worker)
      const { instance_id, boot_id } = worker.instance!
      if (await this.reclaimDetached(instance_id, boot_id, runId, new AbortController().signal)) worker.reason = 'disposed'
      return
    }
    try {
      checkWorkerDir(worker.maestroLock!, worker.dir, worker.instance!)
      saveMaestroProof(worker, [...worker.maestroRuns])
    } catch (error) {
      console.warn('[novosense-sim] 无法更新 Maestro 持有记录', error)
    }
    if (worker.maestroRuns.size) return
    if (this.shutdown.signal.aborted) return this.stop(worker, 'disposed')
    if (worker.deferredRelease) await this.releaseWorker(worker, worker.deferredRelease)
  }

  // MaestroJobs checks that this is the last finished run (including restoration)
  // across restarts. The local proof only attests which runs were pinned at detach.
  async reclaimMaestro(instanceId: string, bootId: string, runId: string): Promise<boolean> {
    if ([...this.workers].some(w => w.instance?.instance_id === instanceId && !w.detached)) return true
    const identity = /^managed_xvfb-(\d+)-(\d+)$/.exec(instanceId)
    if (identity && (bootId !== readCurrentBootId() || readProcStartTicks(Number(identity[1])) !== Number(identity[2]))) return true
    return this.reclaimDetached(instanceId, bootId, runId, this.shutdown.signal)
  }

  private async reclaimDetached(instanceId: string, bootId: string, runId: string, signal: AbortSignal) {
    let lock: number | undefined
    try {
      signal.throwIfAborted()
      if (!runId.trim() || bootId !== readCurrentBootId()) throw new Error('作业或启动标识不符')
      const records = () => listRegisteredVirtuosoInstances({ env: this.env, pruneStale: false })
      const instance = records().find(item => item.kind === 'managed_xvfb' && item.instance_id === instanceId)
      if (!instance || instance.boot_id !== bootId) throw new Error('无法确认原托管实例')
      const dir = dirname(instance.cds_log_path)
      lock = lockWorker(this.root, dir)
      const path = join(dir, 'maestro.json')
      const data = privateFile(path)
      const proof = JSON.parse(data) as ReturnType<typeof maestroProof>
      if (!Array.isArray(proof.runs) || !proof.runs.includes(runId)
        || !proof.runs.every(id => typeof id === 'string' && id.trim())) throw new Error('原实例未持有该作业')
      const server = proof.server
      const checkDirectory = () => {
        checkWorkerDir(lock!, dir, instance)
        if (privateFile(path) !== data || proof.directory !== fileIdentity(dir)
          || proof.authority !== fileIdentity(join(dir, 'Xauthority'))) throw new Error('Maestro 持有记录已变化')
      }
      const checkDisplay = () => {
        checkDirectory()
        const current = records()
        if (!isDeepStrictEqual(processIdentity(server.pid, server.ticks, dir), server)
          || !(this.options.displayReady ?? displayReady)(instance.display, server.pid)
          || current.some(r => r.instance_id !== instanceId && (r.display === instance.display || r.cds_log_path === instance.cds_log_path))) {
          throw new Error('托管显示进程或显示号已变化')
        }
        return current
      }
      const checkBoth = () => {
        signal.throwIfAborted()
        const live = checkDisplay().find(item => item.kind === 'managed_xvfb' && item.instance_id === instanceId)
        if (!live || live.port !== instance.port || live.identity_path !== instance.identity_path
          || live.cds_log_path !== instance.cds_log_path || live.display !== instance.display
          || !isDeepStrictEqual(maestroProof(live, dir, server, proof.runs), proof)
          || inspectSimulationChildren(instance.pid).state !== 'idle') throw new Error('托管进程身份或空闲状态无法核实')
      }
      checkBoth()
      const result = await this.runBoundedActivityProbe({ instance }, signal)
      if (result.state !== 'idle') throw new Error(result.reason || '无法确认 Maestro 空闲')
      const python = this.env.NOVOSENSE_BASE_DIR
        ? join(this.env.NOVOSENSE_BASE_DIR, 'runtime/python/bin/python3') : '/usr/bin/python3.11'
      await terminateDetached(python, instance.pid, instance.start_ticks, checkBoth)
      await terminateDetached(python, server.pid, server.ticks, checkDisplay)
      checkDirectory()
      this.registered()
      const bridge = dirname(instance.identity_path)
      if (readProcStartTicks(instance.pid) === null && existsSync(bridge)
        && fileIdentity(checkPrivateDir(bridge)) === proof.bridge) rmSync(bridge, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
      return true
    } catch (error) {
      const reason = error instanceof SyntaxError ? '持有记录格式错误' : error instanceof Error ? error.message : String(error)
      console.warn('[novosense-sim] 跳过 Maestro 托管实例回收', instanceId, reason)
      return false
    } finally {
      if (lock !== undefined) closeSync(lock)
    }
  }

  async acquire(options: VirtuosoAcquireOptions = {}): Promise<VirtuosoLease> {
    const signal = options.signal ? AbortSignal.any([options.signal, this.shutdown.signal]) : this.shutdown.signal
    signal.throwIfAborted()
    if (this.maxManaged === 0) {
      throw Object.assign(
        new Error('MANAGED_DISABLED：后台托管 Virtuoso 池已禁用（NOVOSENSE_MANAGED_VIRTUOSO_MAX=0）。如需操作用户已打开的桌面 GUI，请明确告知并调用 virtuoso_check_connection。'),
        { code: 'MANAGED_DISABLED' },
      )
    }
    const cdsLibPath = libraryFor(options)
    const resolvedProfile = resolveEdaProfile({
      profileName: options.edaProfile ?? this.options.edaProfile,
      explicitScript: options.edaEnvScript ?? this.options.edaEnvScript,
      workspaceDir: options.workspaceDir,
      env: this.env,
    })
    const slotKey = JSON.stringify([cdsLibPath, resolvedProfile.key])
    const { sessionId } = options
    if (!sessionId) return this.acquireWorker(options, signal, cdsLibPath, resolvedProfile, slotKey)

    // Reserve before awaiting startup so concurrent calls for the same (cdsLib, profile) share a single worker.
    const turn = this.reservations.get(sessionId) ?? new Map<string, TurnReservation>()
    const current = turn.get(slotKey)
    if (current && !current.lease?.terminationReason) return current.pending
    clearTimeout(current?.timer)
    const controller = new AbortController()
    const active = AbortSignal.any([signal, controller.signal])
    const forget = () => {
      if (turn.get(slotKey) !== slot) return
      turn.delete(slotKey)
      if (!turn.size && this.reservations.get(sessionId) === turn) this.reservations.delete(sessionId)
      clearTimeout(slot.timer)
    }
    const pending = this.acquireWorker(options, active, cdsLibPath, resolvedProfile, slotKey).then(async lease => {
      if (active.aborted) {
        await lease.release()
        active.throwIfAborted()
      }
      let releasedByTimer = false
      const held: VirtuosoLease = {
        ...lease,
        get terminationReason() { return lease.terminationReason },
        release() {
          forget()
          if (releasedByTimer) return Promise.resolve()
          return lease.release()
        },
      }
      slot.lease = held
      slot.timer = setTimeout(() => {
        forget()
        releasedByTimer = true
        const worker = [...this.workers].find(w => w.instance?.instance_id === lease.instance.instance_id)
        if (worker) {
          void this.releaseWorker(worker, 'lease_timeout').catch(error => console.error('[novosense-sim] Virtuoso lease timeout:', error))
        } else {
          void lease.release().catch(error => console.error('[novosense-sim] Virtuoso lease timeout:', error))
        }
      }, TURN_LEASE_LIMIT_MS).unref()
      return held
    }).catch(error => {
      forget()
      throw error
    })
    const slot: TurnReservation = { controller, pending }
    turn.set(slotKey, slot)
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

  private async acquireWorker(
    options: VirtuosoAcquireOptions,
    signal: AbortSignal,
    cdsLibPath: string,
    resolvedProfile: ResolvedEdaProfile,
    slotKey: string,
  ): Promise<VirtuosoLease> {
    if (this.maxManaged === 0) {
      throw Object.assign(
        new Error('MANAGED_DISABLED：后台托管 Virtuoso 池已禁用（NOVOSENSE_MANAGED_VIRTUOSO_MAX=0）。如需操作用户已打开的桌面 GUI，请明确告知并调用 virtuoso_check_connection。'),
        { code: 'MANAGED_DISABLED' },
      )
    }
    const root = privateDir(this.root)
    const deadline = performance.now() + this.acquireTimeoutMs
    const skipWorkers = new Set<Worker>()
    let lastBusyCount: number | undefined
    let sawDecision = false

    for (;;) {
      signal.throwIfAborted()
      const preRemaining = deadline - performance.now()
      if (preRemaining <= 0) {
        if (!sawDecision) throw new Error('等待后台 Virtuoso 准入锁超时，请稍后再试')
        const count = lastBusyCount ?? this.workers.size
        const busyNote = skipWorkers.size > 0 ? '（包含仍在后台仿真/受保护的托管实例，已拒绝强杀）' : ''
        throw new Error(`后台 Virtuoso 通道已满（${count}/${this.maxManaged} 忙碌中）${busyNote}，请等待其他会话或后台仿真结束后重试`)
      }
      const decision = withAdmissionLock(root, () => this.admit(cdsLibPath, resolvedProfile, slotKey, skipWorkers))
      if (decision) sawDecision = true
      if (decision && 'count' in decision) lastBusyCount = decision.count
      if (decision && 'start' in decision) {
        return this.start(decision.start, signal)
      }
      if (decision && 'probeForReuse' in decision) {
        const worker = decision.probeForReuse
        const expectedGen = worker.generation
        const expectedInstanceId = worker.instance?.instance_id
        const expectedPid = worker.virtuoso?.pid
        const expectedTicks = worker.virtuoso?.ticks
        const probeAbort = worker.probeAbort!
        const onCallerAbort = () => probeAbort.abort(signal.reason)
        signal.addEventListener('abort', onCallerAbort, { once: true })
        let outcome: WorkerActivityProbeResult
        try {
          const budget = Math.max(1, Math.min(this.activityProbeTimeoutMs, deadline - performance.now()))
          outcome = await this.runBoundedActivityProbe(worker, probeAbort.signal, budget)
        } finally {
          signal.removeEventListener('abort', onCallerAbort)
          if (worker.probeAbort === probeAbort) worker.probeAbort = undefined
        }
        const stillValid = !this.shutdown.signal.aborted
          && this.workers.has(worker)
          && !worker.closing
          && !worker.reason
          && worker.state === 'probing'
          && worker.generation === expectedGen
          && worker.instance?.instance_id === expectedInstanceId
          && worker.virtuoso?.pid === expectedPid
          && worker.virtuoso?.ticks === expectedTicks
        if (signal.aborted) {
          if (stillValid) this.restoreIdleSchedule(worker)
          signal.throwIfAborted()
        }
        if (!stillValid) continue
        if (outcome.state === 'idle') {
          return this.lease(worker, 'managed_reused', outcome.observed, resolvedProfile)
        }
        this.markProtectedBackoff(worker)
        skipWorkers.add(worker)
        continue
      }
      if (decision && 'evict' in decision) {
        const worker = decision.evict
        const expectedGen = worker.generation
        const expectedInstanceId = worker.instance?.instance_id
        const expectedPid = worker.virtuoso?.pid
        const expectedTicks = worker.virtuoso?.ticks
        const probeAbort = worker.probeAbort!
        const onCallerAbort = () => probeAbort.abort(signal.reason)
        signal.addEventListener('abort', onCallerAbort, { once: true })
        let outcome: WorkerActivityProbeResult
        try {
          const budget = Math.max(1, Math.min(this.activityProbeTimeoutMs, deadline - performance.now()))
          outcome = await this.runBoundedActivityProbe(worker, probeAbort.signal, budget)
        } finally {
          signal.removeEventListener('abort', onCallerAbort)
          if (worker.probeAbort === probeAbort) worker.probeAbort = undefined
        }
        const stillValid = !this.shutdown.signal.aborted
          && this.workers.has(worker)
          && !worker.closing
          && !worker.reason
          && worker.state === 'probing'
          && worker.generation === expectedGen
          && worker.instance?.instance_id === expectedInstanceId
          && worker.virtuoso?.pid === expectedPid
          && worker.virtuoso?.ticks === expectedTicks
        if (signal.aborted) {
          if (stillValid) this.restoreIdleSchedule(worker)
          signal.throwIfAborted()
        }
        if (!stillValid) continue
        if (outcome.state === 'idle') {
          await this.stop(worker, 'evicted')
          continue
        }
        this.markProtectedBackoff(worker)
        skipWorkers.add(worker)
        continue
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) {
        if (!decision) throw new Error('等待后台 Virtuoso 准入锁超时，请稍后再试')
        const busyNote = skipWorkers.size > 0 ? '（包含仍在后台仿真/受保护的托管实例，已拒绝强杀）' : ''
        throw new Error(`后台 Virtuoso 通道已满（${decision.count}/${this.maxManaged} 忙碌中）${busyNote}，请等待其他会话或后台仿真结束后重试`)
      }
      await delay(Math.min(remaining, 100), undefined, { signal })
    }
  }

  private admit(
    cdsLibPath: string,
    resolvedProfile: ResolvedEdaProfile,
    slotKey: string,
    skipWorkers: ReadonlySet<Worker>,
  ): { probeForReuse: Worker } | { start: Worker } | { evict: Worker } | { count: number } {
    const records = this.registered()
    const now = performance.now()
    const idle = [...this.workers].filter(
      worker => worker.state === 'idle' && !worker.reason && !worker.closing && !skipWorkers.has(worker)
        && (worker.nextProbeAt === undefined || worker.nextProbeAt <= now),
    )
    const same = idle.find(worker => worker.slotKey === slotKey && worker.virtuoso && alive(worker.virtuoso)
      && worker.server && alive(worker.server) && records.some(record => record.instance_id === worker.instance?.instance_id))
    if (same) {
      this.enterProbing(same)
      return { probeForReuse: same }
    }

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
      const oldest = idle.sort((left, right) => Number(left.idleSince ?? 0) - Number(right.idleSince ?? 0))[0]
      if (oldest && this.maxManaged) {
        this.enterProbing(oldest)
        return { evict: oldest }
      }
      return { count }
    }
    for (let number = 99; number <= 299; number++) {
      const display = `:${number}`
      if (displays.has(display) || existsSync(`/tmp/.X11-unix/X${number}`) || existsSync(`/tmp/.X${number}-lock`)) continue
      const worker: Worker = {
        dir: mkdtempSync(join(base, 'worker-')),
        display,
        cdsLibPath,
        profileKey: resolvedProfile.key,
        slotKey,
        edaProfile: resolvedProfile,
        maestroRuns: new Set(),
        state: 'starting',
        generation: 1,
        busyBackoffMs: 0,
      }
      reserve(worker, process.pid)
      this.workers.add(worker)
      return { start: worker }
    }
    throw new Error('无空闲 X 显示号（:99–:299）')
  }

  private enterProbing(worker: Worker) {
    if (worker.timer) {
      clearTimeout(worker.timer)
      worker.timer = undefined
    }
    worker.state = 'probing'
    worker.probeAbort = new AbortController()
  }

  private restoreIdleSchedule(worker: Worker) {
    if (this.shutdown.signal.aborted || !this.workers.has(worker) || worker.closing || worker.reason) return
    worker.state = 'idle'
    if (worker.timer) {
      clearTimeout(worker.timer)
      worker.timer = undefined
    }
    const waitMs = worker.busyBackoffMs > 0
      ? worker.busyBackoffMs
      : (this.idleTtlSec > 0 ? this.idleTtlSec * 1000 : this.busyBackoffInitialMs)
    worker.timer = setTimeout(() => {
      void this.probeAndMaybeRetire(worker, 'idle')
    }, waitMs).unref()
  }

  private markProtectedBackoff(worker: Worker) {
    if (this.shutdown.signal.aborted || !this.workers.has(worker) || worker.closing || worker.reason) return
    const nextDelay = worker.busyBackoffMs > 0
      ? Math.min(worker.busyBackoffMs * 2, this.busyBackoffMaxMs)
      : this.busyBackoffInitialMs
    worker.busyBackoffMs = nextDelay
    worker.nextProbeAt = performance.now() + nextDelay
    worker.state = 'idle'
    if (worker.timer) {
      clearTimeout(worker.timer)
      worker.timer = undefined
    }
    worker.timer = setTimeout(() => {
      void this.probeAndMaybeRetire(worker, 'idle')
    }, nextDelay).unref()
  }

  private async releaseWorker(worker: Worker, reason: 'idle' | 'lease_timeout') {
    if (this.shutdown.signal.aborted || !this.workers.has(worker) || worker.state !== 'leased') return
    if (worker.maestroRuns.size) {
      // Stay leased for admission purposes even after the turn reservation is gone.
      if (worker.deferredRelease !== 'lease_timeout') worker.deferredRelease = reason
      return
    }
    worker.deferredRelease = undefined
    worker.idleSince = performance.now()
    if (reason === 'idle' && this.idleTtlSec) {
      this.restoreIdleSchedule(worker)
      return
    }
    worker.state = 'idle'
    await this.probeAndMaybeRetire(worker, reason)
  }

  private async runBoundedActivityProbe(worker: Pick<Worker, 'instance'>, probeSignal: AbortSignal, budgetMs = this.activityProbeTimeoutMs): Promise<WorkerActivityProbeResult> {
    const instance = worker.instance
    if (!instance) return { state: 'unknown', reason: '缺少托管实例元数据' }
    const timeoutController = new AbortController()
    // Pool probes are aborted via worker.probeAbort on dispose. A late unpin
    // of an already detached worker has its own lifetime and the same timeout.
    const combined = AbortSignal.any([probeSignal, timeoutController.signal])
    const timeoutMs = Math.max(1, Math.min(this.activityProbeTimeoutMs, budgetMs))
    const probeFn = this.options.probeActivity ?? ((inst, sig) => probeWorkerActivity(inst, this.env, sig))

    return new Promise<WorkerActivityProbeResult>(resolveOutcome => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const finish = (result: WorkerActivityProbeResult) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        combined.removeEventListener('abort', onAbort)
        resolveOutcome(result)
      }
      const onAbort = () => {
        finish({ state: 'unknown', reason: '活动探测已取消' })
      }
      if (combined.aborted) {
        onAbort()
        return
      }
      combined.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        timeoutController.abort(new Error('活动探测超时'))
        finish({ state: 'unknown', reason: '活动探测超时，保守保护实例' })
      }, timeoutMs)
      timer.unref()
      let invocation: Promise<WorkerActivityProbeResult>
      try {
        invocation = Promise.resolve(probeFn(instance, combined))
      } catch (error) {
        invocation = Promise.reject(error)
      }
      invocation
        .then(
          result => {
            if (result && (result.state === 'idle' || result.state === 'busy' || result.state === 'unknown')) {
              finish(result)
            } else {
              finish({ state: 'unknown', reason: '活动探测返回未知结果' })
            }
          },
          error => {
            const msg = error instanceof Error ? error.message : String(error)
            finish({ state: 'unknown', reason: `活动探测异常：${msg}` })
          },
        )
    })
  }

  private probeAndMaybeRetire(worker: Worker, reason: StopReason): Promise<'retired' | 'protected' | 'aborted' | 'skipped'> {
    if (this.shutdown.signal.aborted || !this.workers.has(worker) || worker.closing || worker.reason || worker.state !== 'idle') {
      return Promise.resolve('skipped')
    }
    const expectedGen = worker.generation
    const expectedInstanceId = worker.instance?.instance_id
    const expectedPid = worker.virtuoso?.pid
    const expectedTicks = worker.virtuoso?.ticks
    this.enterProbing(worker)
    const probeAbort = worker.probeAbort!

    let task: Promise<'retired' | 'protected' | 'aborted'> | undefined
    task = (async (): Promise<'retired' | 'protected' | 'aborted'> => {
      try {
        const outcome = await this.runBoundedActivityProbe(worker, probeAbort.signal)
        if (
          this.shutdown.signal.aborted
          || !this.workers.has(worker)
          || worker.closing
          || worker.reason
          || worker.state !== 'probing'
          || worker.generation !== expectedGen
          || worker.instance?.instance_id !== expectedInstanceId
          || worker.virtuoso?.pid !== expectedPid
          || worker.virtuoso?.ticks !== expectedTicks
        ) {
          return 'aborted'
        }
        if (outcome.state === 'idle') {
          await this.stop(worker, reason)
          return 'retired'
        }
        this.markProtectedBackoff(worker)
        return 'protected'
      } finally {
        if (worker.probeAbort === probeAbort) worker.probeAbort = undefined
        if (worker.probePromise === task) worker.probePromise = undefined
      }
    })()

    worker.probePromise = task
    return task
  }

  private recordCrashSummary(slotKey: string, summary: string): void {
    this.lastCrashBySlot.delete(slotKey)
    this.lastCrashBySlot.set(slotKey, summary)
    while (this.lastCrashBySlot.size > 16) {
      const oldest = this.lastCrashBySlot.keys().next().value
      if (oldest !== undefined) this.lastCrashBySlot.delete(oldest)
      else break
    }
  }

  private captureExitDiagnostic(worker: Worker, pid: number, code: number | null, signal: NodeJS.Signals | null): string {
    const exitDetail = signal
      ? `signal=${signal}`
      : (code === 139 ? 'exit=139/SIGSEGV' : `exit=${code ?? 'unknown'}`)
    let crashReport: string | undefined
    let crashHint: string | undefined
    let fd: number | undefined
    try {
      const cdsLogPath = join(worker.dir, 'CDS.log')
      fd = openSync(cdsLogPath, constants.O_RDONLY | constants.O_NOFOLLOW)
      const stat = fstatSync(fd)
      if (stat.isFile() && stat.size > 0) {
        const len = Math.min(4096, stat.size)
        const buf = Buffer.allocUnsafe(len)
        const read = readSync(fd, buf, 0, len, stat.size - len)
        const tail = buf.subarray(0, read).toString('utf8')
        const reportMatch = /crash report file[^\n]*?:\s*(\/[^\s\n]+)/i.exec(tail)
        if (reportMatch?.[1]) crashReport = reportMatch[1]
        const sigMatch = /terminated with (SIG[A-Z0-9]+)/i.exec(tail)
        if (sigMatch?.[1]) crashHint = sigMatch[1]
      }
    } catch (error) {
      const errCode = (error as NodeJS.ErrnoException | undefined)?.code
      if (errCode !== 'ENOENT') {
        console.warn('[novosense-sim] Virtuoso crash log read:', error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    const cause = crashHint && !exitDetail.includes(crashHint) ? `${exitDetail} (${crashHint})` : exitDetail
    return crashReport
      ? `上次托管 Virtuoso（PID ${pid}）异常退出（${cause}），崩溃报告：${crashReport}`
      : `上次托管 Virtuoso（PID ${pid}）异常退出（${cause}）`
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
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (!worker.closing && !worker.reason && worker.virtuoso?.pid === pid) {
        const summary = this.captureExitDiagnostic(worker, pid, code, signal)
        worker.exitSummary = summary
        this.recordCrashSummary(worker.slotKey, summary)
      }
      this.retire(worker, 'exited')
    }
    const onError = () => this.retire(worker, 'exited')
    child.once('exit', onExit)
    child.once('error', onError)
    return {
      pid, ticks, exited,
      detach() {
        child.off('exit', onExit)
        child.off('error', onError)
        child.unref()
      },
    }
  }

  private async start(worker: Worker, parent: AbortSignal): Promise<VirtuosoLease> {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(this.startupTimeoutMs)])
    const { dir, display, cdsLibPath, edaProfile } = worker
    const env = { ...this.env }
    const check = () => {
      signal.throwIfAborted()
      if (worker.reason || !worker.server || !alive(worker.server) || (worker.virtuoso && !alive(worker.virtuoso))) {
        throw new Error(`后台 Virtuoso 启动失败：${worker.exitSummary ?? worker.reason ?? 'exited'}`)
      }
    }
    try {
      const base = env.NOVOSENSE_BASE_DIR ?? fileURLToPath(new URL('../../../', import.meta.url))
      const autoload = this.options.autoloadIlPath ?? join(base, 'runtime/virtuoso/novosense_bridge_autoload.il')
      accessSync(autoload, constants.R_OK)
      const server = resolveVirtualDisplayServer(env)
      const tmp = privateDir(join(dir, 'tmp'))
      const log = join(dir, 'CDS.log')
      writeFileSync(join(dir, '.cdsenv'), 'license useNextLicense string "never"\n', { mode: 0o600 })
      const xauthority = createXAuthority(dir, display)
      env.XAUTHORITY = xauthority
      const args = basename(server) === 'Xvfb' ? ['-screen', '0', '1920x1080x24'] : ['-geometry', '1920x1080', '-rfbport', '-1']
      worker.server = this.launch(worker, {
        cmd: server, args: [display, '-nolisten', 'tcp', '-auth', xauthority, ...args], cwd: dir, env: { ...env, TMPDIR: tmp }, log: join(dir, 'xvfb.log'),
      })
      const ready = this.options.displayReady ?? displayReady
      while (!ready(display, worker.server.pid)) {
        check()
        await delay(40, undefined, { signal })
      }
      check()
      // IC26.1 LSCS netlisting removes the first /tmp component of a job's
      // temporary path on exit. Let Cadence allocate /tmp/<job UUID> itself.
      // The X server, registry, ownership proof and Bridge remain private.
      delete env.TMPDIR
      const managedEnv: Record<string, string> = {
        CDS_LOG: log,
        DISPLAY: display,
        XAUTHORITY: xauthority,
        CDS_NOGRAPH_DISPLAY: display,
        CDS_LOAD_ENV: 'CSF',
        CDS_WORKAREA: dir,
        RB_INSTANCE_KIND: 'managed_xvfb',
        RB_LOG_ENABLED: '0',
        VB_DAEMON_HOST: '127.0.0.1',
        VB_REMOTE_HOST: '127.0.0.1',
      }
      Object.assign(env, managedEnv)
      for (const portKey of ['RB_PORT_OVERRIDE', 'RB_PORT', 'NOVOSENSE_BRIDGE_PORT', 'NOVOSENSE_BRIDGE_PORT_SOURCE', 'VB_LOCAL_PORT', 'VB_REMOTE_PORT']) {
        delete env[portKey]
      }
      // Guard managed isolation env vars via /usr/bin/env AFTER sourcing the EDA profile script
      // so a site profile exporting DISPLAY/RB_PORT_OVERRIDE/CDS_LOG cannot clobber managed Xvfb isolation.
      const envGuardArgs = [
        '-u', 'TMPDIR',
        '-u', 'RB_PORT_OVERRIDE',
        '-u', 'RB_PORT',
        '-u', 'NOVOSENSE_BRIDGE_PORT',
        '-u', 'NOVOSENSE_BRIDGE_PORT_SOURCE',
        '-u', 'VB_LOCAL_PORT',
        '-u', 'VB_REMOTE_PORT',
        ...Object.entries(managedEnv).map(([k, v]) => `${k}=${v}`),
        'virtuoso',
        '-log', log,
        '-restore', resolve(autoload),
      ]
      const command = edaProfile.scriptPath
        ? buildEdaCommand('/usr/bin/env', envGuardArgs, edaProfile.scriptPath)
        : buildEdaCommand('virtuoso', ['-log', log, '-restore', resolve(autoload)], undefined)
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
          const probeEnv = isolatedManagedProbeEnv(env, instance)
          const probe = this.options.probe ? this.options.probe(instance, signal)
            : probeVirtuosoConnection({ env: probeEnv, instanceId: instance.instance_id, signal })
          const result = await boundedProbe(probe, signal)
          check()
          if (typeof result === 'boolean' ? result : result.connected) {
            worker.instance = instance
            return this.lease(worker, 'managed_spawned', typeof result === 'boolean' ? undefined : result.observed)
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

  private lease(
    worker: Worker,
    source: 'managed_reused' | 'managed_spawned',
    observed: VirtuosoVersion | undefined,
    resolvedProfile: ResolvedEdaProfile = worker.edaProfile,
  ): VirtuosoLease {
    if (worker.instance?.kind !== 'managed_xvfb') throw new Error('Invalid managed worker')
    if (worker.timer) {
      clearTimeout(worker.timer)
      worker.timer = undefined
    }
    worker.state = 'leased'
    worker.generation++
    const leaseGeneration = worker.generation
    worker.busyBackoffMs = 0
    worker.nextProbeAt = undefined
    worker.idleSince = undefined
    let released = false
    const edaProfile = profileMeta(resolvedProfile)
    let notice: string | undefined
    const prevCrash = this.lastCrashBySlot.get(worker.slotKey)
    if (prevCrash) {
      this.lastCrashBySlot.delete(worker.slotKey)
      notice = source === 'managed_spawned'
        ? `${prevCrash}；已重新启动新托管实例`
        : `${prevCrash}；已切换复用同工程托管实例`
    }
    return {
      instance: worker.instance,
      observed,
      source,
      edaProfile,
      ...(notice ? { notice } : {}),
      get terminationReason() { return worker.reason },
      release: async () => {
        if (released) return
        released = true
        if (worker.generation === leaseGeneration) await this.releaseWorker(worker, 'idle')
      },
    }
  }

  private retire(worker: Worker, reason: StopReason) {
    void this.stop(worker, reason).catch(error => console.error('[novosense-sim] Virtuoso cleanup:', error))
  }

  private stop(worker: Worker, reason: StopReason) {
    if (worker.closing) return worker.closing
    worker.state = 'stopping'
    worker.reason = reason
    worker.generation++
    if (worker.timer) {
      clearTimeout(worker.timer)
      worker.timer = undefined
    }
    if (worker.monitor) {
      clearInterval(worker.monitor)
      worker.monitor = undefined
    }
    worker.probeAbort?.abort(new Error(`Virtuoso worker stopping: ${reason}`))
    worker.probeAbort = undefined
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
    })().finally(() => unlockWorker(worker))
    return worker.closing
  }

  async dispose() {
    this.lastCrashBySlot.clear()
    this.shutdown.abort(new Error('VirtuosoPool 已关闭'))
    for (const worker of this.workers) {
      if (worker.timer) {
        clearTimeout(worker.timer)
        worker.timer = undefined
      }
      worker.probeAbort?.abort(new Error('VirtuosoPool 已关闭'))
    }
    await Promise.all([...this.reservations.keys()].map(id => this.releaseSession(id)))
    await Promise.all([...this.workers].map(worker => {
      if (!worker.maestroRuns.size || worker.closing) return this.stop(worker, 'disposed')
      clearInterval(worker.monitor)
      worker.monitor = undefined
      // Keep the owner stamp, registry and Xauthority for identity checks after restart.
      worker.virtuoso?.detach()
      worker.server?.detach()
      worker.detached = true
      unlockWorker(worker)
    }))
  }
}

export function createVirtuosoEnsureSessionTool(options: {
  pool: VirtuosoPool
  getWorkspaceDir?: (sessionId: string, session?: { id: string }) => string | undefined
  resolveBoundCdsLib?: (sessionId: string, signal: AbortSignal, session?: { id: string }) => Promise<string | undefined>
}): ToolDefinition {
  return defineTool({
    name: 'virtuoso_ensure_session',
    description: '默认静默获取后台托管 Xvfb Virtuoso 会话（仅复用或启动托管 managed_xvfb 实例，绝不探测或附着用户桌面 GUI）。本轮独占，轮次结束后按空闲 TTL 与活跃仿真保护机制回收。沿用返回的 instance_id 和端口。',
    isConcurrencySafe: () => false,
    parameters: {
      cds_lib_path: { type: 'string', description: '目标工程的 cds.lib 路径。省略时优先使用工作区内绑定的 cds.lib，再就近查找。' },
      eda_profile: { type: 'string', description: describeEdaProfile() },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          instance_id: { type: 'string', required: true }, kind: { type: 'string', required: true },
          source: { type: 'string', required: true }, host: { type: 'string', required: true },
          port: { type: 'number', required: true }, pid: { type: 'number', required: true },
          cds_lib_path: { type: 'string', required: true }, display: { type: 'string', required: true },
          ...virtuosoVersionSchema,
          eda_profile: { type: 'string' },
          eda_profile_source: { type: 'string' },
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
        } catch (error) {
          console.warn('[novosense-sim] resolveBoundCdsLib fallback:', error instanceof Error ? error.message : String(error))
          boundCdsLibPath = undefined
        }
      }
      const lease = await options.pool.acquire({
        sessionId: realSessionId,
        workspaceDir,
        cdsLibPath: args.cds_lib_path,
        boundCdsLibPath,
        edaProfile: args.eda_profile,
        signal: exec.signal,
      })
      try {
        const { instance_id, kind, host, port, pid, cds_lib_path, display } = lease.instance
        const profilePart = lease.edaProfile?.name ? `，EDA=${lease.edaProfile.name}` : ''
        const message = lease.notice
          ? `Virtuoso 已就绪：${instance_id}${profilePart}（${lease.notice}）`
          : `Virtuoso 已就绪：${instance_id}${profilePart}`
        return {
          instance_id, kind, source: lease.source, host, port, pid, cds_lib_path, display,
          ...lease.observed,
          ...(lease.edaProfile?.name ? { eda_profile: lease.edaProfile.name } : {}),
          ...(lease.edaProfile?.source ? { eda_profile_source: lease.edaProfile.source } : {}),
          ...(lease.notice ? { notice: lease.notice } : {}),
          message,
        }
      } finally {
        if (!realSessionId) await lease.release()
      }
    },
  })
}
