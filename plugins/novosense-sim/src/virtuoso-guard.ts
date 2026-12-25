import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import {
  defineTool,
  type PreToolDecision,
  type ToolDefinition,
  type ToolExecution,
  type ToolGuard,
  type ToolGuardDenial,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import {
  inspectCdslckFile,
  isPathWithinRoots,
  scanDirectoryCdslcks,
  type CdslckInspection,
} from './cdslck.ts'
import {
  analyzeCdslckBashCommand,
  captureCdslckSnapshots,
  CDSLCK_MUTATION_DENIED_CODE,
  evaluateCdslckBashCommand,
  evaluateCdslckBashCommandSync,
  formatCdslckConfirmPrompt,
  isConfirmableCdslckTargets,
  matchesConfirmedCdslckSnapshots,
  mergeAskDecisions,
  toCdslckGuardDenial,
  type CdslckBlockedTarget,
  type ConfirmedCdslckSnapshot,
} from './cdslck-command.ts'
import { spawnManaged } from './process.ts'
import { detectDirectVirtuosoCommand } from './virtuoso-command.ts'
import {
  applyManagedXAuthority, listRegisteredVirtuosoInstances, selectVirtuosoInstance,
  type VirtuosoInstanceRecord, type VirtuosoSelectionCriteria,
} from './virtuoso-registry.ts'

export { detectDirectVirtuosoCommand, type DirectVirtuosoDetection, type DirectVirtuosoMatch } from './virtuoso-command.ts'

export const VIRTUOSO_CHECK_META_KIND = 'novosense-virtuoso-check'

export type VirtuosoProbeStatus =
  | 'connected'
  | 'ambiguous'
  | 'not_running'
  | 'ciw_busy'
  | 'auth_error'
  | 'runtime_error'

export interface VirtuosoDialogInfo {
  readonly window_id?: string
  readonly title?: string
  readonly suggested_action?: string | null
}

export interface VirtuosoVersion {
  version: string
  ic: string | null
  isr: string | null
  installRoot: string
  functions: string[]
}

const nullableString = { oneOf: [{ type: 'string' }, { type: 'null' }] } as const
export const virtuosoVersionSchema = {
  version: { type: 'string' }, ic: nullableString, isr: nullableString,
  installRoot: { type: 'string' }, functions: { type: 'array', items: { type: 'string' } },
} as const

const capabilities = [
  'maeGetSessions', 'maeGetSetup', 'axlIsSessionReadOnly', 'maeGetJobControlMode',
  'maeGetJobPolicy', 'maeGetJobPolicyByName', 'maeHasTestJobPolicy', 'maeGetAllJobPolicies',
  'axlGetSessionLibName', 'axlGetSessionCellName', 'axlGetSessionViewName', 'axlGetMainSetupDB',
  'axlGetResultsLocation', 'maeGetTestSession', 'asiGetHighPerformanceOptionVal', 'asiSetHighPerformanceOptionVal',
  'maeExportOutputView', 'axlGetRunStatus', 'maeSetJobPolicy', 'maeRunSimulation', 'maeStopSimulation', 'maeGetMappingForJobAndPoint',
]

export function parseVirtuosoVersion(version: string) {
  // IC6.1.8-64b.500.32 and IC26.1-64b.42 are builds. Neither suffix identifies an ISR.
  const tags = new Set(Array.from(version.matchAll(/\bIC(6\.\d\.\d|\d{2}\.\d|\d{3})\b/gi), m => 'IC' + m[1].replaceAll('.', '')))
  const patches = new Set(Array.from(version.matchAll(/\bISR[ ._-]?(\d+)\b/gi), m => 'ISR' + m[1]))
  return { ic: tags.size === 1 ? [...tags][0] : null, isr: patches.size === 1 ? [...patches][0] : null }
}

// Match the run snapshot. Inheritance requires an explicit negative maeHasTestJobPolicy result.
function policyQuery(session?: string) {
  if (session !== undefined && (typeof session !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(session))) {
    throw new Error('无效的 Maestro 会话名')
  }
  const selected = session === undefined ? 'when(length(nsSessions)==1 car(nsSessions))' : JSON.stringify(session)
  return `let((nsSessions nsSession nsMode nsEditing nsTests nsRows nsPolicy)
    nsSessions=when(isCallable('maeGetSessions) maeGetSessions())
    nsSession=${selected}
    when(nsSession && member(nsSession nsSessions)
      nsEditing=when(isCallable('axlIsSessionReadOnly) errset(axlIsSessionReadOnly(nsSession) nil))
      nsMode=when(isCallable('maeGetJobControlMode) car(errset(maeGetJobControlMode(?session nsSession) nil)))
      nsTests=when(isCallable('maeGetSetup)
        car(errset(maeGetSetup(?session nsSession ?typeName "tests" ?enabled t) nil)))
      when(length(nsTests)>128 nsTests=nil)
      foreach(nsTest when(isCallable('maeGetJobPolicy) cons(nil nsTests))
        foreach(nsType list("simulation" "netlisting")
          nsPolicy=car(errset(if(nsTest && maeHasTestJobPolicy(nsTest ?session nsSession) then
            maeGetJobPolicy(?session nsSession ?testName nsTest ?jobType nsType)
          else
            maeGetJobPolicy(?session nsSession ?jobType nsType)) nil))
          when(nsPolicy
            nsRows=cons(list(nsTest nsType nsPolicy->name nsPolicy->jobqueue nsPolicy->distributionmethod
              nsPolicy->maxjobs nsPolicy->defaultcpuvalue) nsRows))))
      list(nsSession nsEditing nsMode nsTests reverse(nsRows))))`
}

function probeSkill(pid: number | undefined, maestro?: { session?: string }) {
  const query = maestro ? `car(errset(${policyQuery(maestro.session)} nil))` : 'nil'
  return `let((nsPid nsFunctions)
    nsPid=ipcGetPid()
    when(${pid ? `nsPid==${pid}` : 't'}
      foreach(nsFn '(${capabilities.join(' ')})
        when(isCallable(nsFn) nsFunctions=cons(symbolToString(nsFn) nsFunctions)))
      list(nsPid getVersion(t) cdsGetInstPath() reverse(nsFunctions) ${query})))`
}

export interface VirtuosoProbeResult {
  readonly observed?: VirtuosoVersion
  readonly maestro?: unknown
  readonly connected: boolean
  readonly instance_id?: string
  readonly candidates?: readonly VirtuosoInstanceSummary[]
  readonly status: VirtuosoProbeStatus
  readonly host: string
  readonly port: number
  readonly virtuoso_pid: number | null
  readonly elapsed_ms: number
  readonly setup_path: string
  readonly setup_exists: boolean
  readonly hook_installed?: boolean
  readonly hook_autoload_path?: string
  readonly launch_dir?: string
  readonly dialog_status?: 'clear' | 'blocked' | 'indeterminate'
  readonly dialogs?: readonly VirtuosoDialogInfo[]
  readonly cds_log_tail?: string
  readonly detail: string
}

export type VirtuosoDialogAction = 'escape' | 'enter' | 'ok' | 'yes' | 'no'

export interface VirtuosoDismissOptions extends VirtuosoSelectionCriteria {
  readonly allowedManagedIds?: ReadonlySet<string>
  readonly windowId: string
  readonly expectedTitle: string
  readonly action?: VirtuosoDialogAction
  readonly timeoutSec?: number
  readonly pythonBin?: string
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
}

export interface VirtuosoDismissResult {
  readonly dismissed: boolean
  readonly ciw_recovered: boolean
  readonly window_id: string
  readonly expected_title: string
  readonly matched_title?: string
  readonly action: VirtuosoDialogAction
  readonly virtuoso_pid: number | null
  readonly host: string
  readonly port: number
  readonly remaining_dialogs?: readonly VirtuosoDialogInfo[]
  readonly cds_log_tail?: string
  readonly detail: string
}

export interface VirtuosoProbeOptions extends VirtuosoSelectionCriteria {
  readonly maestro?: { session?: string }
  readonly allowedManagedIds?: ReadonlySet<string>
  readonly targetPort?: number
  readonly targetDisplay?: string
  readonly targetCdsLogPath?: string
  readonly timeoutSec?: number
  readonly pythonBin?: string
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
}

function isLocalBridge(env: NodeJS.ProcessEnv): boolean {
  return ['localhost', '127.0.0.1', '::1'].includes(env.VB_DAEMON_HOST || env.VB_REMOTE_HOST || 'localhost')
}

function bridgeNumber(raw: string, min: number, max: number): number {
  const value = Number(raw)
  if (!/^[0-9]{1,5}$/.test(raw) || value < min || value > max) {
    throw new RangeError(`E_PORT_CONTRACT: Bridge 端口或范围参数须为 ${min} 至 ${max} 的十进制整数`)
  }
  return value
}

function bridgeChildEnv(env: NodeJS.ProcessEnv, port: number): NodeJS.ProcessEnv {
  const child = { ...env }
  delete child.LD_LIBRARY_PATH
  delete child.LD_PRELOAD
  if (isLocalBridge(env)) {
    if (!child.VB_DAEMON_HOST && !child.VB_REMOTE_HOST) child.VB_REMOTE_HOST = 'localhost'
    child.VB_LOCAL_PORT = child.VB_REMOTE_PORT = String(port)
    child.RB_PORT = child.RB_PORT_OVERRIDE = child.NOVOSENSE_BRIDGE_PORT = String(port)
  }
  return child
}

const HOOK_COMMAND = 'novalab virtuoso-hook install'

export interface VirtuosoHookInspection {
  readonly installed: boolean
  readonly autoloadPath?: string
}

const AUTOLOAD_RELATIVE_SUFFIX = '/runtime/virtuoso/novosense_bridge_autoload.il'
const MANAGED_HOOK_BLOCK_RE = /^; BEGIN NOVOSENSE VIRTUOSO BRIDGE\r?\n; Managed by novosense-dsh virtuoso-hook — do not edit inside this block\.\r?\nwhen\(isFile\(("(?:\\.|[^"\\])*")\) errset\(load\(\1\)\)\)\r?\n; END NOVOSENSE VIRTUOSO BRIDGE\r?(?:\n|$)$/

export function inspectVirtuosoHook(env: NodeJS.ProcessEnv = process.env): VirtuosoHookInspection {
  const home = env.HOME?.trim() || homedir()
  if (!home) return { installed: false }
  const cdsinitPath = join(home, '.cdsinit')
  let fd: number | undefined
  try {
    fd = openSync(cdsinitPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (!st.isFile() || (uid !== undefined && st.uid !== uid) || st.size > 262_144) {
      return { installed: false }
    }
    const source = readFileSync(fd, 'latin1')
    const markers = [...source.matchAll(/^; (BEGIN|END) NOVOSENSE VIRTUOSO BRIDGE\r?(?:\n|$)/gm)]
    if (markers.length !== 2 || markers[0]?.[1] !== 'BEGIN' || markers[1]?.[1] !== 'END') {
      return { installed: false }
    }
    const start = markers[0].index ?? 0
    const end = (markers[1].index ?? 0) + markers[1][0].length
    const block = Buffer.from(source.slice(start, end), 'latin1').toString('utf8')
    const match = block.match(MANAGED_HOOK_BLOCK_RE)
    if (!match?.[1]) return { installed: false }
    const configured = JSON.parse(match[1]) as unknown
    if (typeof configured !== 'string' || !isAbsolute(configured) || /[\r\n\0]/.test(configured)) {
      return { installed: false }
    }
    if (!configured.endsWith(AUTOLOAD_RELATIVE_SUFFIX)) {
      return { installed: false }
    }
    const autoloadStat = lstatSync(configured)
    if (autoloadStat.isSymbolicLink() || !autoloadStat.isFile()) {
      return { installed: false }
    }
    accessSync(configured, constants.R_OK)
    const baseDir = env.NOVOSENSE_BASE_DIR?.trim()
    if (baseDir) {
      const expected = resolve(baseDir, 'runtime/virtuoso/novosense_bridge_autoload.il')
      const expectedStat = lstatSync(expected)
      if (expectedStat.isSymbolicLink() || !expectedStat.isFile() || realpathSync(configured) !== realpathSync(expected)) {
        return { installed: false }
      }
    }
    return { installed: true, autoloadPath: configured }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code && !['ENOENT', 'ELOOP', 'EACCES', 'ENOTDIR'].includes(code)) {
      console.warn(`[novosense-sim] inspectVirtuosoHook skipped (${code})`)
    }
    return { installed: false }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function instanceSummary({ instance_id, kind, pid, port, cds_lib_path, cwd, display }: VirtuosoInstanceRecord) {
  return { instance_id, kind, pid, port, cds_lib_path, cwd, display }
}

type VirtuosoInstanceSummary = ReturnType<typeof instanceSummary>

function formatInstances(instances: readonly VirtuosoInstanceSummary[]): string {
  return instances.map(item => `- ${item.instance_id} · ${item.kind} · 127.0.0.1:${item.port} · ${item.cds_lib_path || item.cwd}`).join('\n')
}

function resolveBridgeTarget(options: VirtuosoProbeOptions) {
  const env = options.env ?? process.env
  const source = env.NOVOSENSE_BRIDGE_PORT_SOURCE
  const local = isLocalBridge(env)
  const forcedEnvOverride = Boolean(env.RB_PORT_OVERRIDE)
    && (source !== 'derived' || env.RB_PORT_OVERRIDE !== env.NOVOSENSE_BRIDGE_PORT)
  const explicitTargetPort = options.targetPort !== undefined
    ? bridgeNumber(String(options.targetPort), 1024, 65535)
    : undefined

  let instance: VirtuosoInstanceRecord | undefined
  let candidates: VirtuosoInstanceSummary[] | undefined
  let error: string | undefined

  if (options.instanceId !== undefined) {
    if (!local) {
      error = '当前远程主机已固定，无法按 instance_id 选择本机实例。'
    } else {
      const instances = listRegisteredVirtuosoInstances({ env, pruneStale: false })
      const selection = selectVirtuosoInstance(instances, { instanceId: options.instanceId })
      instance = selection.instance
      if (!instance) {
        error = `未找到运行中的实例 ${options.instanceId}，请调用 virtuoso_list_instances 重新选择。`
      } else if (explicitTargetPort !== undefined && explicitTargetPort !== instance.port) {
        error = `显式指定的端口 ${explicitTargetPort} 与实例 ${instance.instance_id} 监听端口 ${instance.port} 冲突，已拒绝静默切换。请只指定其中一个，或确认两者一致。`
        instance = undefined
      } else if (forcedEnvOverride && explicitTargetPort === undefined && instance.kind === 'gui' && Number(env.RB_PORT_OVERRIDE) !== instance.port) {
        error = `环境变量 RB_PORT_OVERRIDE=${env.RB_PORT_OVERRIDE} 与实例 ${instance.instance_id} 监听端口 ${instance.port} 冲突，已拒绝静默切换。`
        instance = undefined
      }
    }
  } else if (explicitTargetPort === undefined && !forcedEnvOverride && local) {
    const instances = listRegisteredVirtuosoInstances({ env, pruneStale: false })
    const selection = selectVirtuosoInstance(instances, options)
    instance = selection.instance
    if (selection.status === 'ambiguous') {
      candidates = selection.candidates.map(instanceSummary)
      error = `检测到多个 Virtuoso 实例，请指定 instance_id：\n${formatInstances(candidates)}`
    } else if (selection.status === 'none' && options.cdsLibPath !== undefined) {
      error = `未找到与指定 cds.lib（${options.cdsLibPath}）匹配的运行中 Virtuoso 实例，已拒绝回退到默认端口。请调用 virtuoso_list_instances 查看运行中的实例。`
    }
  }

  const host = instance?.host ?? (env.VB_DAEMON_HOST?.trim() || env.VB_REMOTE_HOST?.trim() || 'localhost')
  const port = instance?.port ?? (explicitTargetPort !== undefined ? explicitTargetPort : resolveBridgePortFromEnv(env))
  const child = bridgeChildEnv(env, port)
  if (!error && options.allowedManagedIds !== undefined && local) {
    let managedTarget = instance?.kind === 'managed_xvfb' ? instance : undefined
    if (!managedTarget) {
      const registeredAll = listRegisteredVirtuosoInstances({ env, pruneStale: false })
      managedTarget = registeredAll.find(record => record.kind === 'managed_xvfb' && record.port === port)
    }
    if (managedTarget && !options.allowedManagedIds.has(managedTarget.instance_id)) {
      error = `托管 Virtuoso 实例 ${managedTarget.instance_id}（端口 ${managedTarget.port}）未由当前会话租用，已拒绝跨会话访问。`
      instance = undefined
    }
  }
  if (instance) {
    child.VB_DAEMON_HOST = child.VB_REMOTE_HOST = instance.host
    child.RB_VIRTUOSO_PID = String(instance.pid)
    child.RB_IDENTITY_PATH = instance.identity_path
    applyManagedXAuthority(child, instance)
  }
  const display = instance?.display ?? options.targetDisplay
  const log = instance?.cds_log_path ?? options.targetCdsLogPath
  if (display !== undefined) child.DISPLAY = display
  if (log !== undefined) child.CDS_LOG = log
  const explicitEnvPin = source !== 'derived' && Boolean(
    env.RB_PORT_OVERRIDE || env.RB_PORT || env.NOVOSENSE_BRIDGE_PORT || env.VB_LOCAL_PORT || env.VB_REMOTE_PORT,
  )
  const portPinned = explicitTargetPort !== undefined || forcedEnvOverride || explicitEnvPin || (Boolean(source) && source !== 'derived')
  return { host, port, child, instance, candidates, error, portPinned }
}

function safeUsername(): string {
  try {
    return userInfo().username || ''
  } catch {
    return ''
  }
}

export function resolveBridgePortFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const transportPort = env.VB_LOCAL_PORT || env.VB_REMOTE_PORT
  if (!isLocalBridge(env) && transportPort) return bridgeNumber(transportPort, 1, 65535)
  const explicit = env.RB_PORT_OVERRIDE || env.RB_PORT || env.NOVOSENSE_BRIDGE_PORT || transportPort
  if (explicit) return bridgeNumber(explicit, 1024, 32767)
  const base = bridgeNumber(env.NOVOSENSE_BRIDGE_PORT_BASE || '26000', 26000, 31999)
  const span = bridgeNumber(env.NOVOSENSE_BRIDGE_PORT_SPAN || '6000', 1, 6000)
  if (base + span - 1 > 31999) throw new RangeError('E_PORT_CONTRACT: Bridge 自动端口段必须位于 26000 至 31999 之间')
  const userKey = (env.USER !== undefined ? env.USER : safeUsername()).trim()
  const nsMatch = /^ns([0-9]+)$/.exec(userKey)
  if (nsMatch) {
    const offset = Number(BigInt(nsMatch[1]) % BigInt(span))
    return base + offset
  }
  const uid = process.getuid ? process.getuid() : 1000
  return base + (uid % span)
}

export function resolveLocalSetupIlPath(env: NodeJS.ProcessEnv = process.env): {
  setupPath: string
  setupExists: boolean
} {
  const explicit = env.EDA_BRIDGE_SETUP?.trim()
  const stateRoot = env.VB_STATE_DIR?.trim()
    || join(env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.local', 'state'), 'virtuoso_bridge')
  const setupPath = explicit || join(stateRoot, 'local', 'virtuoso_setup.il')
  let setupExists = false
  try {
    accessSync(setupPath, constants.R_OK)
    setupExists = true
  } catch {
    setupExists = false
  }
  return { setupPath, setupExists }
}

function resolveStandalonePython(env: NodeJS.ProcessEnv): string {
  const baseDir = env.NOVOSENSE_BASE_DIR?.trim()
  if (baseDir) {
    const candidate = join(baseDir, 'runtime', 'python', 'bin', 'python3')
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // allow-silent-catch: If the bundled interpreter cannot be executed, run python3 from PATH.
    }
  }
  return 'python3'
}

const PY_PROBE_SCRIPT = [
  'import getpass, json, os, socket, sys, time',
  'from pathlib import Path',
  'timeout = float(sys.argv[1])',
  'target_pid = int(sys.argv[2]) or None',
  't0 = time.monotonic()',
  'out = {"connected": False, "status": "runtime_error", "host": "127.0.0.1", "port": 0, "virtuoso_pid": None, "detail": ""}',
  'def _read_proc_env(pid, key):',
  '    try:',
  '        prefix = (key + "=").encode()',
  '        for item in Path(f"/proc/{pid}/environ").read_bytes().split(b"\\0"):',
  '            if item.startswith(prefix):',
  '                return item[len(prefix):].decode("utf-8", "ignore")',
  '    except Exception:',
  '        pass',
  '    return None',
  'def _resolve_local_vpid(target_port):',
  '    if target_pid: return target_pid',
  '    if isinstance(out.get("virtuoso_pid"), int) and out["virtuoso_pid"] > 0:',
  '        return out["virtuoso_pid"]',
  '    state_root = os.environ.get("VB_STATE_DIR", "").strip() or os.path.join(os.environ.get("XDG_STATE_HOME", "").strip() or os.path.join(os.path.expanduser("~"), ".local", "state"), "virtuoso_bridge")',
  '    ident = Path(state_root) / "local" / "daemon_identity.txt"',
  '    try:',
  '        kv = dict(line.split("=", 1) for line in ident.read_text(encoding="utf-8", errors="ignore").splitlines() if "=" in line)',
  '        bind = kv.get("bind", "")',
  '        if target_port and bind and not bind.endswith(f":{target_port}"):',
  '            return None',
  '        dpid = int(kv.get("pid", "0"))',
  '        if dpid <= 0:',
  '            return None',
  '        raw_vpid = _read_proc_env(dpid, "RB_VIRTUOSO_PID")',
  '        if raw_vpid and raw_vpid.isdigit():',
  '            return int(raw_vpid)',
  '        cur = dpid',
  '        for _ in range(3):',
  '            status = Path(f"/proc/{cur}/status").read_text(encoding="utf-8", errors="ignore")',
  '            ppid = next((int(l.split()[1]) for l in status.splitlines() if l.startswith("PPid:")), 0)',
  '            if ppid <= 1: break',
  '            comm = Path(f"/proc/{ppid}/comm").read_text(encoding="utf-8", errors="ignore").strip()',
  '            if comm == "virtuoso": return ppid',
  '            cur = ppid',
  '    except Exception:',
  '        pass',
  '    return None',
  'def _read_cds_log_tail(max_lines=30, max_chars=2400):',
  '    candidates = [os.environ.get("CDS_LOG", "")]',
  '    if not int(sys.argv[3]): candidates.append(os.path.expanduser("~/CDS.log"))',
  '    for p in candidates:',
  '        if not p: continue',
  '        try:',
  '            path = Path(p)',
  '            if not path.is_file(): continue',
  '            size = path.stat().st_size',
  '            with path.open("rb") as fh:',
  '                if size > 32768: fh.seek(size - 32768)',
  '                chunk = fh.read().decode("utf-8", "replace")',
  '            lines = [ln for ln in chunk.splitlines() if ln.strip()][-max_lines:]',
  '            tail = "\\n".join(lines)',
  '            return tail[-max_chars:] if len(tail) > max_chars else tail',
  '        except Exception:',
  '            continue',
  '    return ""',
  'def _inspect_blocking_dialogs():',
  '    tail = _read_cds_log_tail()',
  '    if tail:',
  '        out["cds_log_tail"] = tail',
  '    vpid = _resolve_local_vpid(out.get("port") or 0)',
  '    if not vpid:',
  '        return',
  '    out["virtuoso_pid"] = vpid',
  '    try:',
  '        from virtuoso_bridge.virtuoso import x11',
  '        from virtuoso_bridge.virtuoso.dialogs import DialogTarget, parse_inspection',
  '        disp = os.environ.get("DISPLAY", "").strip() or _read_proc_env(vpid, "DISPLAY")',
  '        payload = x11.inspect_dialogs(None, getpass.getuser(), pid=vpid, display=disp, timeout=2.5, deploy_helper=False)',
  '        report = parse_inspection(payload, DialogTarget(pid=vpid, display=disp))',
  '        out["dialog_status"] = report.status',
  '        dialogs = [{"window_id": str(d.get("window_id") or ""), "title": str(d.get("title") or "(untitled)"), "suggested_action": d.get("suggested_action")} for d in (report.dialogs or [])[:8]]',
  '        out["dialogs"] = dialogs',
  '        if dialogs:',
  '            titles = ", ".join(d["title"] for d in dialogs)',
  '            out["detail"] = (out["detail"] + f" | 检测到阻塞弹窗: {titles}").strip(" |")',
  '    except Exception:',
  '        pass',
  'try:',
  '    from virtuoso_bridge import VirtuosoClient',
  '    from virtuoso_bridge import daemon_auth',
  '    from virtuoso_bridge.models import ExecutionStatus',
  '    try:',
  '        client = VirtuosoClient.local(host="127.0.0.1", port=int(sys.argv[4]), timeout=timeout) if int(sys.argv[4]) else VirtuosoClient.from_env(timeout=timeout)',
  '    except Exception as exc:',
  '        msg = str(exc)',
  '        if "IPC lane is busy" in msg or "BusyError" in msg or "daemon is busy" in msg:',
  '            out["status"] = "ciw_busy"',
  '            out["detail"] = msg',
  '        else:',
  '            raise',
  '    else:',
  '        out["host"] = str(client.host)',
  '        out["port"] = int(client.port)',
  '        try:',
  '            caps = client._ensure_daemon_capabilities(time.monotonic() + timeout)',
  '            pid = caps.get("virtuoso_pid") if isinstance(caps, dict) else None',
  '            valid_pid = isinstance(pid, int) and not isinstance(pid, bool) and pid > 0',
  '            if target_pid:',
  '                if not valid_pid or pid != target_pid:',
  '                    raise RuntimeError(f"Bridge PID does not match the selected instance: expected {target_pid}, got {pid!r}")',
  '            elif str(client.host) in ("127.0.0.1", "localhost", "::1") and not valid_pid:',
  '                raise RuntimeError(f"Local Bridge handshake did not report a valid virtuoso_pid (got {pid!r})")',
  '            if valid_pid: out["virtuoso_pid"] = pid',
  '        except daemon_auth.DaemonAuthError as exc:',
  '            out["status"] = "auth_error"',
  '            out["detail"] = str(exc)',
  '        except (ConnectionRefusedError, FileNotFoundError) as exc:',
  '            out["status"] = "not_running"',
  '            out["detail"] = str(exc)',
  '        except (TimeoutError, socket.timeout) as exc:',
  '            out["status"] = "ciw_busy"',
  '            out["detail"] = f"Bridge handshake timed out after {timeout:.1f}s: {exc}"',
  '        except OSError as exc:',
  '            out["status"] = "not_running"',
  '            out["detail"] = str(exc)',
  '        else:',
  '            res = client.execute_skill(sys.argv[5], timeout=timeout, retry_connect=False)',
  '            if res.status == ExecutionStatus.SUCCESS:',
  '                from virtuoso_bridge.virtuoso.skill_output import is_single_complete_skill_list, parse_sexpr',
  '                raw = (res.output or "").strip()',
  '                if not is_single_complete_skill_list(raw) or getattr(res, "errors", None):',
  '                    raise RuntimeError("Invalid CIW instance response")',
  '                actual, version, root, functions, policy = parse_sexpr(raw)',
  '                if valid_pid and actual != str(pid):',
  '                    raise RuntimeError("CIW PID does not match the Bridge handshake")',
  '                if not isinstance(version, str) or not version.strip() or len(version) > 512:',
  '                    raise RuntimeError("Invalid CIW version")',
  '                if not isinstance(root, str) or not os.path.isabs(root) or len(root) > 4096:',
  '                    raise RuntimeError("Invalid CIW install root")',
  '                if functions is not None and not isinstance(functions, list):',
  '                    raise RuntimeError("Invalid CIW capabilities")',
  '                out.update(version=version, installRoot=root, functions=functions or [])',
  '                if len(json.dumps(policy).encode()) < 24000: out["maestro"] = policy',
  '                out["connected"] = True',
  '                out["status"] = "connected"',
  '                out["detail"] = "ok"',
  '            else:',
  '                out["status"] = "ciw_busy"',
  '                errs = "; ".join(res.errors) if res.errors else str(res.status)',
  '                out["detail"] = f"Bridge reachable, but CIW did not answer the instance query within {timeout:.1f}s: {errs}"',
  'except Exception as exc:',
  '    out["status"] = "runtime_error"',
  '    out["detail"] = f"{type(exc).__name__}: {exc}"',
  'if out["status"] == "ciw_busy":',
  '    _inspect_blocking_dialogs()',
  'out["elapsed_ms"] = int((time.monotonic() - t0) * 1000)',
  'print(json.dumps(out, ensure_ascii=False))',
].join('\n')

export async function probeVirtuosoConnection(
  options: VirtuosoProbeOptions = {},
): Promise<VirtuosoProbeResult> {
  options.signal?.throwIfAborted()
  if (options.maestro && (!options.instanceId || !options.allowedManagedIds)) {
    throw new Error('检查 Maestro 必须指定实例和当前会话租约范围')
  }
  const env = options.env ?? process.env
  const timeoutSec = Math.min(Math.max(options.timeoutSec ?? 2, 0.5), 10)
  const { host: fallbackHost, port: fallbackPort, child, instance, candidates, error, portPinned } = resolveBridgeTarget(options)
  const { setupPath, setupExists } = resolveLocalSetupIlPath(env)
  if (error) {
    return {
      connected: false, status: candidates ? 'ambiguous' : 'runtime_error', candidates,
      host: fallbackHost, port: fallbackPort, virtuoso_pid: null, elapsed_ms: 0,
      setup_path: setupPath, setup_exists: setupExists, detail: error,
    }
  }
  const pythonBin = options.pythonBin ?? resolveStandalonePython(env)

  const started = Date.now()
  const args = ['-c', PY_PROBE_SCRIPT, String(timeoutSec), String(instance?.pid ?? 0),
    instance || options.targetCdsLogPath ? '1' : '0', String(instance?.port ?? options.targetPort ?? 0),
    probeSkill(instance?.pid, options.maestro)]
  const handle = spawnManaged(pythonBin, args, {
    cwd: process.cwd(),
    env: child,
    signal: options.signal,
    maxWallTimeoutMs: Math.round(timeoutSec * 1000) + 5500,
    stallTimeoutMs: 0,
    graceMs: 500,
  })
  const res = await handle.promise
  options.signal?.throwIfAborted()
  const elapsedMs = Date.now() - started

  if (res.stopReason === 'timed_out') {
    return {
      connected: false,
      status: 'ciw_busy',
      host: fallbackHost,
      port: fallbackPort,
      instance_id: instance?.instance_id,
      virtuoso_pid: instance?.pid ?? null,
      elapsed_ms: elapsedMs,
      setup_path: setupPath,
      setup_exists: setupExists,
      detail: `探活进程在 ${timeoutSec}s 内未返回，请检查 Virtuoso CIW 是否卡在弹窗或繁忙任务中。`,
    }
  }

  const lines = res.stdoutTail.trim().split(/\r?\n/).filter(Boolean)
  const lastLine = lines.at(-1)
  if (lastLine) {
    try {
      const parsed = JSON.parse(lastLine) as Partial<VirtuosoProbeResult & VirtuosoVersion>
      if (instance && parsed.connected) {
        const current = listRegisteredVirtuosoInstances({ env, pruneStale: false })
          .find(item => item.instance_id === instance.instance_id)
        if (parsed.virtuoso_pid !== instance.pid || parsed.port !== instance.port || parsed.host !== instance.host
          || current?.boot_id !== instance.boot_id || current.port !== instance.port
          || (instance.kind === 'managed_xvfb' && options.allowedManagedIds && !options.allowedManagedIds.has(instance.instance_id))) {
          return {
            connected: false, status: 'runtime_error', host: instance.host, port: instance.port,
            virtuoso_pid: null, elapsed_ms: elapsedMs, setup_path: setupPath, setup_exists: setupExists,
            detail: '检查期间 Virtuoso 实例身份、端口或租约发生变化。',
          }
        }
      }
      const functions = parsed.functions
      const observed = parsed.connected && typeof parsed.version === 'string' && parsed.version.trim()
        && typeof parsed.installRoot === 'string' && parsed.installRoot.startsWith('/')
        && Array.isArray(functions)
        ? {
            version: parsed.version, ...parseVirtuosoVersion(parsed.version), installRoot: parsed.installRoot,
            functions: capabilities.filter(name => functions.includes(name)),
          }
        : undefined
      const port = typeof parsed.port === 'number' && parsed.port > 0 ? parsed.port : fallbackPort
      const dialogs = Array.isArray(parsed.dialogs)
        ? parsed.dialogs
            .filter((d): d is VirtuosoDialogInfo => Boolean(d && typeof d === 'object'))
            .map(d => ({
              ...(typeof d.window_id === 'string' && d.window_id ? { window_id: d.window_id } : {}),
              ...(typeof d.title === 'string' && d.title ? { title: d.title } : {}),
              ...(typeof d.suggested_action === 'string' || d.suggested_action === null ? { suggested_action: d.suggested_action } : {}),
            }))
        : undefined
      const dialogStatus = parsed.dialog_status === 'clear' || parsed.dialog_status === 'blocked' || parsed.dialog_status === 'indeterminate'
        ? parsed.dialog_status
        : undefined
      const cdsLogTail = typeof parsed.cds_log_tail === 'string' && parsed.cds_log_tail.trim()
        ? parsed.cds_log_tail
        : undefined
      const status = parsed.status ?? 'runtime_error'
      const hook = status === 'not_running' && isLocalBridge(env) && !portPinned ? inspectVirtuosoHook(env) : undefined
      return {
        connected: parsed.connected === true,
        observed,
        ...(options.maestro ? { maestro: parsed.maestro } : {}),
        status,
        instance_id: instance?.instance_id,
        host: instance?.host ?? (typeof parsed.host === 'string' && parsed.host ? parsed.host : fallbackHost),
        port: instance?.port ?? port,
        virtuoso_pid: instance?.pid ?? (typeof parsed.virtuoso_pid === 'number' ? parsed.virtuoso_pid : null),
        elapsed_ms: typeof parsed.elapsed_ms === 'number' ? parsed.elapsed_ms : elapsedMs,
        setup_path: setupPath,
        setup_exists: setupExists,
        ...(hook ? { hook_installed: hook.installed, ...(hook.autoloadPath ? { hook_autoload_path: hook.autoloadPath } : {}) } : {}),
        ...(dialogStatus ? { dialog_status: dialogStatus } : {}),
        ...(dialogs ? { dialogs } : {}),
        ...(cdsLogTail ? { cds_log_tail: cdsLogTail } : {}),
        detail: typeof parsed.detail === 'string' ? parsed.detail : '',
      }
    } catch {
      // allow-silent-catch: Malformed helper output yields the runtime_error result below with the original process diagnostics.
    }
  }

  return {
    connected: false,
    status: 'runtime_error',
    host: fallbackHost,
    port: fallbackPort,
    instance_id: instance?.instance_id,
    virtuoso_pid: instance?.pid ?? null,
    elapsed_ms: elapsedMs,
    setup_path: setupPath,
    setup_exists: setupExists,
    detail: (res.stderrTail || res.stdoutTail || `probe exited with code ${res.exitCode ?? 'null'}`).trim(),
  }
}

function shellQuoteIfNeeded(dirPath: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(dirPath) ? dirPath : `'${dirPath.replace(/'/g, `'\\''`)}'`
}

export function formatLaunchVirtuosoCommand(port: number, launchDir?: string): string {
  const base = `RB_PORT=${port} virtuoso &`
  return launchDir && launchDir.trim() ? `cd ${shellQuoteIfNeeded(launchDir)} && ${base}` : base
}

export function formatPlainLaunchVirtuosoCommand(launchDir?: string): string {
  return launchDir && launchDir.trim() ? `cd ${shellQuoteIfNeeded(launchDir)} && virtuoso &` : 'virtuoso &'
}

export function formatVirtuosoProbeMessage(result: VirtuosoProbeResult, actionSummary?: string): string {
  const actionNote = actionSummary?.trim() ? `（计划执行：${actionSummary.trim()}）` : ''
  if (result.status === 'ambiguous') {
    return `检测到多个 Virtuoso 实例${actionNote}，请指定 instance_id 后再检查连接：\n${formatInstances(result.candidates ?? [])}`
  }
  const instanceNote = result.instance_id ? `（instance_id=${result.instance_id}）` : ''
  if (result.connected) {
    const pidPart = result.virtuoso_pid !== null ? `，Virtuoso PID=${result.virtuoso_pid}` : ''
    const actual = result.observed
    const version = actual ? ` 实测版本 ${actual.version}（${actual.ic ?? 'IC 未知'}，${actual.isr ?? 'ISR 未知'}），安装目录 ${actual.installRoot}。` : ''
    return `Virtuoso Bridge 已连通（${result.host}:${result.port}${pidPart}，耗时 ${result.elapsed_ms} ms）${instanceNote}，可以继续通过 virtuoso_bridge 操作。${version}`
  }

  const loadCmd = `load(${JSON.stringify(result.setup_path)})`
  const startBridgeCmd = `VB_REMOTE_HOST=localhost VB_REMOTE_PORT=${result.port} virtuoso-bridge start`
  const launchVirtuosoCmd = formatLaunchVirtuosoCommand(result.port, result.launch_dir)

  if (result.status === 'not_running') {
    if (result.hook_installed && result.hook_autoload_path) {
      const plainLaunchCmd = formatPlainLaunchVirtuosoCommand(result.launch_dir)
      const autoloadCmd = `load(${JSON.stringify(result.hook_autoload_path)})`
      return [
        `当前未检测到运行中的 Virtuoso Bridge（端口 ${result.host}:${result.port} 未监听）${actionNote}，已结束本轮，不会私自启动无头 Virtuoso。`,
        '你的 `~/.cdsinit` 已配置 NovaLab 自动连接钩子，无需再手动配置端口或安装钩子，按当前情况二选一即可：',
        '',
        '方式一（尚未打开 Virtuoso）：进入 cds.lib 所在目录正常启动 Virtuoso，启动后将自动连接并注册实例：',
        '```bash',
        plainLaunchCmd,
        '```',
        '',
        '方式二（Virtuoso 窗口此前已打开，未自动连接）：无需重启，直接在当前 Virtuoso CIW 命令行执行一行立即连接：',
        '```scheme',
        autoloadCmd,
        '```',
        '',
        '启动或加载完成后，直接在本对话回复“好了”或“继续”。',
      ].join('\n')
    }
    const lines = [
      `当前未检测到运行中的 Virtuoso Bridge（端口 ${result.host}:${result.port} 未监听）${actionNote}，已结束本轮，不会私自启动无头 Virtuoso。`,
      '',
    ]
    if (!result.setup_exists) {
      lines.push(
        '请按以下 3 步初始化并启动（首次使用需生成本地桥接脚本）：',
        '1. 在终端生成个人专属桥接脚本：',
        '```bash',
        startBridgeCmd,
        '```',
        '2. 进入 cds.lib 所在目录，用你的专属端口启动 Virtuoso：',
        '```bash',
        launchVirtuosoCmd,
        '```',
        '3. 在 Virtuoso CIW 命令行加载桥接脚本：',
        '```scheme',
        loadCmd,
        '```',
      )
    } else {
      lines.push(
        '请按以下 2 步启动你的 Virtuoso 并加载桥接脚本：',
        '1. 进入 cds.lib 所在目录，用你的专属端口启动 Virtuoso：',
        '```bash',
        launchVirtuosoCmd,
        '```',
        '2. 若 `.cdsinit` 未自动加载，请在 Virtuoso CIW 命令行执行：',
        '```scheme',
        loadCmd,
        '```',
      )
    }
    lines.push('', `新版 novalab 初始化与启动默认自动配置 ~/.cdsinit 钩子；如未生效或曾卸载，可在终端执行一次 \`${HOOK_COMMAND}\` 开启后续自动连接。完成后直接在本对话回复“好了”或“继续”。`)
    return lines.join('\n')
  }

  if (result.status === 'ciw_busy') {
    const lines = [
      `Virtuoso Bridge 端口（${result.host}:${result.port}）已连通${instanceNote}，但 CIW 当前繁忙或被弹窗阻塞${actionNote}。`,
      `原因：${result.detail || 'CIW 繁忙或被弹窗阻塞'}`,
    ]
    if (result.dialogs && result.dialogs.length > 0) {
      lines.push('', '宿主机侧检测到当前阻塞弹窗：')
      for (const dlg of result.dialogs) {
        const title = dlg.title || '(未命名弹窗)'
        const wid = dlg.window_id ? ` (${dlg.window_id})` : ''
        const act = dlg.suggested_action ? ` [建议动作: ${dlg.suggested_action}]` : ''
        lines.push(`- ${title}${wid}${act}`)
      }
      lines.push(
        '',
        '可结合下方 CDS.log 上下文判断原因后，直接调用 `virtuoso_dismiss_dialog(window_id, expected_title, action)` 精准关闭该弹窗解锁 CIW，再修正触发原因继续执行。',
      )
    } else {
      lines.push(
        '',
        '宿主机侧未检测到明确的模态阻塞弹窗（可能正在执行长耗时任务，或窗口尚未映射到 X11）。请先结合下方 CDS.log 判断状态；若确认被未关闭的弹窗或人工任务阻挡，再请用户切回已打开的 Virtuoso 窗口处理（不要新开第二个 Virtuoso）。',
      )
    }
    if (result.cds_log_tail) {
      lines.push('', '最近 CDS.log 上下文：', '```text', result.cds_log_tail, '```')
    }
    return lines.join('\n')
  }

  if (result.status === 'auth_error') {
    return [
      `端口 ${result.host}:${result.port} 握手认证失败${actionNote}，已结束本轮操作。`,
      `详情：${result.detail}`,
      '',
      '若该端口是旧 Virtuoso 残留的 daemon，请在 Virtuoso CIW 中执行重置并重新加载：',
      '```scheme',
      'RBStop()',
      loadCmd,
      '```',
      `若被其他程序占用，请先释放端口 ${result.port} 再重启 Virtuoso。处理后直接回复“继续”。`,
    ].join('\n')
  }

  return [
    `检查 Virtuoso Bridge（${result.host}:${result.port}）时发生异常${actionNote}，已结束本轮操作。`,
    `详情：${result.detail}`,
  ].join('\n')
}

const instanceArraySchema = {
  type: 'array',
  items: {
    type: 'object', additionalProperties: false,
    properties: {
      instance_id: { type: 'string', required: true }, kind: { type: 'string', required: true },
      pid: { type: 'integer', required: true }, port: { type: 'integer', required: true },
      cds_lib_path: { type: 'string', required: true }, cwd: { type: 'string', required: true },
      display: { type: 'string', required: true },
    },
  },
} as const

interface WorkspaceOptions {
  getWorkspaceDir?: (sessionId: string, session?: { id: string }) => string | undefined
}

function sessionWorkspace(options: WorkspaceOptions, exec: ToolRunContext): string | undefined {
  const session = exec.agent?.session
  try {
    return options.getWorkspaceDir?.(session?.id ?? 'default', session)
  } catch {
    return undefined
  }
}

export function createVirtuosoListInstancesTool(options: WorkspaceOptions = {}): ToolDefinition {
  return defineTool({
    name: 'virtuoso_list_instances',
    description: '列出本机运行中的 Virtuoso 实例及其与当前工作区的匹配结果，无需访问 CIW。无法区分时请用户选择 instance_id，后续沿用同一 ID。',
    isConcurrencySafe: () => true,
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          instances: { ...instanceArraySchema, required: true },
          status: { type: 'string', required: true },
          matched_instance_id: { type: 'string' },
          match_reason: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(_args, exec: ToolRunContext) {
      exec.signal.throwIfAborted()
      const instances = listRegisteredVirtuosoInstances()
      const selection = selectVirtuosoInstance(instances, { workspaceDir: sessionWorkspace(options, exec) })
      return {
        instances: instances.map(instanceSummary), status: selection.status, match_reason: selection.matchReason,
        ...(selection.instance ? { matched_instance_id: selection.instance.instance_id } : {}),
      }
    },
  })
}

export function createVirtuosoCheckTool(
  options: WorkspaceOptions & {
    probeFn?: (options: VirtuosoProbeOptions) => Promise<VirtuosoProbeResult>
    resolveLaunchDir?: (sessionId: string, signal: AbortSignal, session?: { id: string }) => Promise<string | undefined>
    getSessionInstanceIds?: (sessionId: string) => readonly string[]
  } = {},
): ToolDefinition {
  const probeFn = options.probeFn ?? probeVirtuosoConnection
  const resolveLaunchDir = options.resolveLaunchDir
  return defineTool({
    name: 'virtuoso_check_connection',
    description:
      '首次操作用户已打开的 Virtuoso GUI 前，在宿主机检查 Bridge 连接和 CIW 响应。CIW 超时或报 IPC lane is busy 时重查，读取阻塞的 X11 弹窗和对应的 CDS.log 尾部。ciw_busy 时可继续排障，其他连接失败会结束当前轮次。',
    isConcurrencySafe: () => true,
    parameters: {
      instance_id: { type: 'string', description: '已选定的 instance_id。存在多个实例且无法判断应连接哪一个时，先用 virtuoso_list_instances 请用户选择。' },
      port: { type: 'integer', description: '可选：显式指定本机 Virtuoso GUI Bridge 端口（1024 至 65535，例如 65003），不得与 instance_id 冲突。' },
      cds_lib_path: { type: 'string', description: '用于匹配实例的 cds.lib 绝对路径。' },
      timeout_sec: {
        type: 'number',
        description: '握手超时（秒），范围 0.5 至 10，默认 2。',
      },
      action_summary: {
        type: 'string',
        description: '即将执行的 Virtuoso GUI 任务摘要。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          connected: { type: 'boolean', required: true },
          status: { type: 'string', enum: ['connected', 'ambiguous', 'not_running', 'ciw_busy', 'auth_error', 'runtime_error'], required: true },
          instance_id: { type: 'string' },
          candidates: instanceArraySchema,
          host: { type: 'string', required: true },
          port: { type: 'integer', required: true },
          virtuoso_pid: { type: 'integer' },
          ...virtuosoVersionSchema,
          elapsed_ms: { type: 'integer', required: true },
          setup_path: { type: 'string', required: true },
          setup_exists: { type: 'boolean', required: true },
          hook_installed: { type: 'boolean' },
          hook_autoload_path: { type: 'string' },
          launch_dir: { type: 'string' },
          dialog_status: { type: 'string' },
          dialogs: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                window_id: { type: 'string' },
                title: { type: 'string' },
                suggested_action: { type: 'string' },
              },
            },
          },
          cds_log_tail: { type: 'string' },
          detail: { type: 'string', required: true },
          message: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.message }]
      },
      presentationMeta(args, value) {
        const autoloadPath = value.status === 'not_running'
          && value.hook_installed === true
          && typeof value.hook_autoload_path === 'string'
          && value.hook_autoload_path.length > 0
          ? value.hook_autoload_path
          : undefined
        return {
          kind: VIRTUOSO_CHECK_META_KIND,
          connected: value.connected,
          status: value.status,
          host: value.host,
          port: value.port,
          setupPath: value.setup_path,
          setupExists: value.setup_exists,
          launchDir: value.launch_dir ?? '',
          actionSummary: args.action_summary ?? '',
          ...(autoloadPath
            ? { hookInstalled: true, autoloadPath }
            : value.status === 'not_running'
              ? { hookCommand: HOOK_COMMAND }
              : {}),
          ...(value.candidates ? { instances: value.candidates } : {}),
          detail: value.detail,
        }
      },
    },
    async execute(args, exec: ToolRunContext) {
      exec.signal.throwIfAborted()
      const rawProbe = await probeFn({
        instanceId: args.instance_id,
        targetPort: args.port,
        cdsLibPath: args.cds_lib_path,
        workspaceDir: sessionWorkspace(options, exec),
        ...(options.getSessionInstanceIds ? { allowedManagedIds: new Set(options.getSessionInstanceIds(exec.agent?.session?.id ?? 'default')) } : {}),
        timeoutSec: args.timeout_sec ?? 2,
        signal: exec.signal,
      })
      let launchDir = rawProbe.launch_dir
      if (rawProbe.status === 'not_running' && !launchDir && resolveLaunchDir) {
        try {
          launchDir = await resolveLaunchDir(exec.agent?.session?.id ?? 'default', exec.signal, exec.agent?.session)
        } catch {
          // allow-silent-catch: Without a cds.lib directory, the probe still reports connection status and offers the launch command without cd.
        }
      }
      const scopedProbe: VirtuosoProbeResult = args.port !== undefined
        ? { ...rawProbe, hook_installed: undefined, hook_autoload_path: undefined }
        : rawProbe
      const probe: VirtuosoProbeResult = launchDir ? { ...scopedProbe, launch_dir: launchDir } : scopedProbe
      const message = formatVirtuosoProbeMessage(probe, args.action_summary)
      if (!probe.connected && probe.status !== 'ciw_busy') {
        exec.concludeTurn()
      }
      return {
        connected: probe.connected,
        ...probe.observed,
        status: probe.status,
        ...(probe.instance_id ? { instance_id: probe.instance_id } : {}),
        ...(probe.candidates ? { candidates: [...probe.candidates] } : {}),
        host: probe.host,
        port: probe.port,
        ...(probe.virtuoso_pid !== null ? { virtuoso_pid: probe.virtuoso_pid } : {}),
        elapsed_ms: probe.elapsed_ms,
        setup_path: probe.setup_path,
        setup_exists: probe.setup_exists,
        ...(probe.hook_installed !== undefined ? { hook_installed: probe.hook_installed } : {}),
        ...(probe.hook_autoload_path ? { hook_autoload_path: probe.hook_autoload_path } : {}),
        ...(probe.launch_dir ? { launch_dir: probe.launch_dir } : {}),
        ...(probe.dialog_status ? { dialog_status: probe.dialog_status } : {}),
        ...(probe.dialogs ? {
          dialogs: probe.dialogs.map(d => ({
            ...(d.window_id ? { window_id: d.window_id } : {}),
            ...(d.title ? { title: d.title } : {}),
            ...(typeof d.suggested_action === 'string' ? { suggested_action: d.suggested_action } : {}),
          })),
        } : {}),
        ...(probe.cds_log_tail ? { cds_log_tail: probe.cds_log_tail } : {}),
        detail: probe.detail,
        message,
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: args.action_summary ? `检查 Virtuoso 连接：${args.action_summary}` : '检查 Virtuoso 连接',
      kind: 'other',
    }),
    presentResult: (_args, result) => {
      const firstBlock = result.content[0]
      const text = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''
      const title = text.includes('已连通（')
        ? 'Virtuoso Bridge 已连通'
        : text.includes('CIW 当前繁忙或被弹窗阻塞')
          ? 'Virtuoso CIW 阻塞或繁忙'
          : 'Virtuoso 未连接'
      return {
        card: 'generic',
        title,
        content: result.content,
      }
    },
  })
}


const VALID_DIALOG_ACTIONS = new Set<VirtuosoDialogAction>(['escape', 'enter', 'ok', 'yes', 'no'])

const PY_DISMISS_DIALOG_SCRIPT = [
  'import getpass, json, os, sys, time',
  'from pathlib import Path',
  'window_id = sys.argv[1].strip()',
  'expected_title = sys.argv[2].strip()',
  'action = sys.argv[3].strip().lower()',
  'timeout = float(sys.argv[4])',
  'target_port = int(sys.argv[5])',
  'target_pid = int(sys.argv[6]) or None',
  'out = {"dismissed": False, "ciw_recovered": False, "window_id": window_id, "expected_title": expected_title, "action": action, "virtuoso_pid": None, "detail": ""}',
  'def _read_proc_env(pid, key):',
  '    try:',
  '        prefix = (key + "=").encode()',
  '        for item in Path(f"/proc/{pid}/environ").read_bytes().split(b"\\0"):',
  '            if item.startswith(prefix):',
  '                return item[len(prefix):].decode("utf-8", "ignore")',
  '    except Exception:',
  '        pass',
  '    return None',
  'def _read_cds_log_tail(max_lines=25, max_chars=2000):',
  '    candidates = [os.environ.get("CDS_LOG", "")]',
  '    if not target_pid: candidates.append(os.path.expanduser("~/CDS.log"))',
  '    for p in candidates:',
  '        if not p: continue',
  '        try:',
  '            path = Path(p)',
  '            if not path.is_file(): continue',
  '            size = path.stat().st_size',
  '            with path.open("rb") as fh:',
  '                if size > 32768: fh.seek(size - 32768)',
  '                chunk = fh.read().decode("utf-8", "replace")',
  '            lines = [ln for ln in chunk.splitlines() if ln.strip()][-max_lines:]',
  '            tail = "\\n".join(lines)',
  '            return tail[-max_chars:] if len(tail) > max_chars else tail',
  '        except Exception:',
  '            continue',
  '    return ""',
  'def _resolve_local_vpid():',
  '    state_root = os.environ.get("VB_STATE_DIR", "").strip() or os.path.join(os.environ.get("XDG_STATE_HOME", "").strip() or os.path.join(os.path.expanduser("~"), ".local", "state"), "virtuoso_bridge")',
  '    ident = Path(state_root) / "local" / "daemon_identity.txt"',
  '    try:',
  '        kv = dict(line.split("=", 1) for line in ident.read_text(encoding="utf-8", errors="ignore").splitlines() if "=" in line)',
  '        bind = kv.get("bind", "")',
  '        if target_port and bind and not bind.endswith(f":{target_port}"):',
  '            return None',
  '        dpid = int(kv.get("pid", "0"))',
  '        if dpid <= 0: return None',
  '        raw_vpid = _read_proc_env(dpid, "RB_VIRTUOSO_PID")',
  '        if raw_vpid and raw_vpid.isdigit(): return int(raw_vpid)',
  '        cur = dpid',
  '        for _ in range(3):',
  '            status = Path(f"/proc/{cur}/status").read_text(encoding="utf-8", errors="ignore")',
  '            ppid = next((int(l.split()[1]) for l in status.splitlines() if l.startswith("PPid:")), 0)',
  '            if ppid <= 1: break',
  '            comm = Path(f"/proc/{ppid}/comm").read_text(encoding="utf-8", errors="ignore").strip()',
  '            if comm == "virtuoso": return ppid',
  '            cur = ppid',
  '    except Exception:',
  '        pass',
  '    return None',
  'try:',
  '    from virtuoso_bridge import VirtuosoClient',
  '    from virtuoso_bridge.models import ExecutionStatus',
  '    from virtuoso_bridge.virtuoso import x11',
  '    from virtuoso_bridge.virtuoso.dialogs import DialogTarget, parse_inspection',
  '    vpid = target_pid or _resolve_local_vpid()',
  '    if not vpid:',
  '        out["detail"] = f"无法定位端口 {target_port} 对应的本机 Virtuoso 进程"',
  '    else:',
  '        out["virtuoso_pid"] = vpid',
  '        user = getpass.getuser()',
  '        disp = os.environ.get("DISPLAY", "").strip() or _read_proc_env(vpid, "DISPLAY")',
  '        payload = x11.inspect_dialogs(None, user, pid=vpid, display=disp, timeout=min(timeout, 3.0), deploy_helper=False)',
  '        report = parse_inspection(payload, DialogTarget(pid=vpid, display=disp))',
  '        matched = next((d for d in (report.dialogs or []) if str(d.get("window_id") or "").strip().lower() == window_id.lower()), None)',
  '        if matched is None:',
  '            out["remaining_dialogs"] = [{"window_id": str(d.get("window_id") or ""), "title": str(d.get("title") or "(untitled)"), "suggested_action": d.get("suggested_action")} for d in (report.dialogs or [])[:8]]',
  '            out["detail"] = f"未在 Virtuoso (PID={vpid}) 下找到窗口 {window_id}（可能已被关闭或不属于当前 Virtuoso）"',
  '        else:',
  '            actual_title = str(matched.get("title") or "").strip()',
  '            out["matched_title"] = actual_title',
  '            if expected_title and actual_title != expected_title:',
  '                out["detail"] = f"窗口标题不匹配，已拒绝关闭：期望 {expected_title!r}，实际 {actual_title!r}"',
  '            else:',
  '                results = x11.dismiss_window(None, user, str(matched.get("window_id")), action=action, display=disp, pid=vpid)',
  '                closed = any((r.get("status") == "closed" and r.get("closure_confirmed") is True and r.get("still_mapped") is False) for r in (results or []) if isinstance(r, dict))',
  '                out["dismissed"] = closed',
  '                if not closed:',
  '                    out["detail"] = f"已发送按键 {action} 但窗口尚未确认关闭: {results}"',
  '                time.sleep(0.3)',
  '                post = parse_inspection(x11.inspect_dialogs(None, user, pid=vpid, display=disp, timeout=2.0, deploy_helper=False), DialogTarget(pid=vpid, display=disp))',
  '                out["remaining_dialogs"] = [{"window_id": str(d.get("window_id") or ""), "title": str(d.get("title") or "(untitled)"), "suggested_action": d.get("suggested_action")} for d in (post.dialogs or [])[:8]]',
  '                try:',
  '                    client = VirtuosoClient.local(host="127.0.0.1", port=target_port, timeout=min(timeout, 2.5)) if target_pid else VirtuosoClient.from_env(timeout=min(timeout, 2.5))',
  '                    res = client.execute_skill("1+1", timeout=min(timeout, 2.5), retry_connect=False)',
  '                    if res.status == ExecutionStatus.SUCCESS:',
  '                        out["ciw_recovered"] = True',
  '                        if closed: out["detail"] = "ok"',
  '                except Exception as exc:',
  '                    if not out["detail"]:',
  '                        out["detail"] = f"弹窗已处理，但 CIW 尚未恢复响应: {exc}"',
  'except Exception as exc:',
  '    out["detail"] = f"{type(exc).__name__}: {exc}"',
  'if not out["ciw_recovered"]:',
  '    tail = _read_cds_log_tail()',
  '    if tail: out["cds_log_tail"] = tail',
  'print(json.dumps(out, ensure_ascii=False))',
].join('\n')

export async function dismissVirtuosoDialog(
  options: VirtuosoDismissOptions,
): Promise<VirtuosoDismissResult> {
  const env = options.env ?? process.env
  const { host, port, child, instance, error } = resolveBridgeTarget(options)
  const windowId = options.windowId.trim()
  const expectedTitle = options.expectedTitle.trim()
  const action: VirtuosoDialogAction = options.action && VALID_DIALOG_ACTIONS.has(options.action)
    ? options.action
    : 'escape'
  const timeoutSec = Math.min(Math.max(options.timeoutSec ?? 5, 1), 15)

  if (!/^0x[0-9a-fA-F]+$/.test(windowId)) {
    return {
      dismissed: false, ciw_recovered: false, window_id: windowId, expected_title: expectedTitle,
      action, virtuoso_pid: null, host, port,
      detail: `window_id 格式无效（应为十六进制 X11 窗口 ID，例如 0x280472a）：${windowId}`,
    }
  }
  if (!expectedTitle) {
    return {
      dismissed: false, ciw_recovered: false, window_id: windowId, expected_title: expectedTitle,
      action, virtuoso_pid: null, host, port,
      detail: '必须提供 expected_title 以精确核对要关闭的 Virtuoso 弹窗标题',
    }
  }

  if (error) {
    return {
      dismissed: false, ciw_recovered: false, window_id: windowId, expected_title: expectedTitle,
      action, virtuoso_pid: null, host, port, detail: error,
    }
  }
  const pythonBin = options.pythonBin ?? resolveStandalonePython(env)
  const handle = spawnManaged(
    pythonBin,
    ['-c', PY_DISMISS_DIALOG_SCRIPT, windowId, expectedTitle, action, String(timeoutSec), String(port), String(instance?.pid ?? 0)],
    {
      cwd: process.cwd(), env: child, signal: options.signal,
      maxWallTimeoutMs: Math.round(timeoutSec * 1000) + 6000, stallTimeoutMs: 0, graceMs: 500,
    },
  )
  const res = await handle.promise
  const lastLine = res.stdoutTail.trim().split(/\r?\n/).filter(Boolean).at(-1)
  if (lastLine) {
    try {
      const parsed = JSON.parse(lastLine) as Partial<VirtuosoDismissResult>
      const remaining = Array.isArray(parsed.remaining_dialogs)
        ? parsed.remaining_dialogs
            .filter((d): d is VirtuosoDialogInfo => Boolean(d && typeof d === 'object'))
            .map(d => ({
              ...(typeof d.window_id === 'string' && d.window_id ? { window_id: d.window_id } : {}),
              ...(typeof d.title === 'string' && d.title ? { title: d.title } : {}),
              ...(typeof d.suggested_action === 'string' || d.suggested_action === null ? { suggested_action: d.suggested_action } : {}),
            }))
        : undefined
      return {
        dismissed: parsed.dismissed === true,
        ciw_recovered: parsed.ciw_recovered === true,
        window_id: windowId, expected_title: expectedTitle,
        ...(typeof parsed.matched_title === 'string' ? { matched_title: parsed.matched_title } : {}),
        action,
        virtuoso_pid: instance?.pid ?? (typeof parsed.virtuoso_pid === 'number' ? parsed.virtuoso_pid : null),
        host, port,
        ...(remaining ? { remaining_dialogs: remaining } : {}),
        ...(typeof parsed.cds_log_tail === 'string' && parsed.cds_log_tail ? { cds_log_tail: parsed.cds_log_tail } : {}),
        detail: typeof parsed.detail === 'string' ? parsed.detail : '',
      }
    } catch {
      // allow-silent-catch: Invalid helper output yields the dismissal failure below with the original process diagnostics.
    }
  }
  return {
    dismissed: false, ciw_recovered: false, window_id: windowId, expected_title: expectedTitle,
    action, virtuoso_pid: null, host, port,
    detail: (res.stderrTail || res.stdoutTail || `dismiss helper exited with code ${res.exitCode ?? 'null'}`).trim(),
  }
}

export function createVirtuosoDismissDialogTool(
  options: WorkspaceOptions & {
    dismissFn?: (options: VirtuosoDismissOptions) => Promise<VirtuosoDismissResult>
    getSessionInstanceIds?: (sessionId: string) => readonly string[]
  } = {},
): ToolDefinition {
  const dismissFn = options.dismissFn ?? dismissVirtuosoDialog
  return defineTool({
    name: 'virtuoso_dismiss_dialog',
    description:
      '通过宿主机 X11 关闭指定的 Virtuoso 阻塞弹窗。先用 virtuoso_check_connection 获取并核对实例、窗口 ID 和完整标题。关窗后自动检查 CIW 是否恢复。',
    isConcurrencySafe: () => false,
    parameters: {
      instance_id: { type: 'string', description: '沿用 virtuoso_check_connection 返回的 instance_id。' },
      window_id: { type: 'string', required: true, description: 'virtuoso_check_connection 返回的十六进制 X11 窗口 ID，如 0x280472a。' },
      expected_title: { type: 'string', required: true, description: '必须与 virtuoso_check_connection 返回的弹窗标题完全一致。' },
      action: { type: 'string', enum: ['escape', 'enter', 'ok', 'yes', 'no'], description: '发送给弹窗的按键动作，默认 escape。' },
      timeout_sec: { type: 'number', description: '操作超时（秒），范围 1 至 15，默认 5。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dismissed: { type: 'boolean', required: true },
          ciw_recovered: { type: 'boolean', required: true },
          window_id: { type: 'string', required: true },
          expected_title: { type: 'string', required: true },
          matched_title: { type: 'string' },
          action: { type: 'string', required: true },
          virtuoso_pid: { type: 'integer' },
          remaining_dialogs: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { window_id: { type: 'string' }, title: { type: 'string' }, suggested_action: { type: 'string' } },
            },
          },
          cds_log_tail: { type: 'string' },
          detail: { type: 'string', required: true },
          message: { type: 'string', required: true },
        },
      },
      render(_args, value) { return [{ type: 'text', text: value.message }] },
      presentationMeta(_args, value) {
        if (!value.ciw_recovered) return null
        return {
          kind: VIRTUOSO_CHECK_META_KIND, connected: true, status: 'connected',
          host: 'localhost', port: 0, setupPath: '', setupExists: true, launchDir: '', actionSummary: '', detail: 'ok',
        }
      },
    },
    async execute(args, exec: ToolRunContext) {
      exec.signal.throwIfAborted()
      const res = await dismissFn({
        instanceId: args.instance_id, workspaceDir: sessionWorkspace(options, exec),
        ...(options.getSessionInstanceIds ? { allowedManagedIds: new Set(options.getSessionInstanceIds(exec.agent?.session?.id ?? 'default')) } : {}),
        windowId: args.window_id, expectedTitle: args.expected_title,
        action: args.action as VirtuosoDialogAction | undefined, timeoutSec: args.timeout_sec, signal: exec.signal,
      })
      const lines: string[] = []
      if (res.dismissed && res.ciw_recovered) {
        lines.push(`已关闭 Virtuoso 弹窗「${res.matched_title || res.expected_title}」（${res.window_id}，动作：${res.action}），CIW 已恢复响应，可修正触发原因后继续。`)
      } else if (res.dismissed) {
        lines.push(`弹窗「${res.matched_title || res.expected_title}」（${res.window_id}）已关闭，但 CIW 尚未完全恢复空闲。详情：${res.detail || '请检查是否还有其他弹窗或长任务'}`)
      } else {
        lines.push(`未能关闭弹窗「${res.expected_title}」（${res.window_id}）。原因：${res.detail || '未知原因'}`)
      }
      if (res.remaining_dialogs && res.remaining_dialogs.length > 0) {
        lines.push('当前剩余阻塞弹窗：')
        for (const d of res.remaining_dialogs) {
          const act = d.suggested_action ? ` [建议动作: ${d.suggested_action}]` : ''
          lines.push(`- ${d.title || '(未命名弹窗)'} (${d.window_id || '?'})${act}`)
        }
      }
      if (res.cds_log_tail && !res.ciw_recovered) {
        lines.push('', '最近 CDS.log 上下文：', '```text', res.cds_log_tail, '```')
      }
      return {
        dismissed: res.dismissed, ciw_recovered: res.ciw_recovered, window_id: res.window_id,
        expected_title: res.expected_title, ...(res.matched_title ? { matched_title: res.matched_title } : {}),
        action: res.action, ...(res.virtuoso_pid !== null ? { virtuoso_pid: res.virtuoso_pid } : {}),
        ...(res.remaining_dialogs ? { remaining_dialogs: res.remaining_dialogs.map(d => ({ ...(d.window_id ? { window_id: d.window_id } : {}), ...(d.title ? { title: d.title } : {}), ...(typeof d.suggested_action === 'string' ? { suggested_action: d.suggested_action } : {}) })) } : {}),
        ...(res.cds_log_tail ? { cds_log_tail: res.cds_log_tail } : {}),
        detail: res.detail, message: lines.join('\n'),
      }
    },
    presentCall: args => ({ card: 'generic', title: `关闭 Virtuoso 弹窗：${args.expected_title} (${args.action || 'escape'})`, kind: 'other' }),
    presentResult: (_args, result) => {
      const firstBlock = result.content[0]
      const text = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''
      const title = text.includes('CIW 已恢复响应') ? '已关闭弹窗并恢复 CIW' : text.includes('已关闭，但 CIW') ? '弹窗已关闭（CIW 仍繁忙）' : '关闭弹窗失败'
      return { card: 'generic', title, content: result.content }
    },
  })
}

function formatLockEntry(item: CdslckInspection) {
  return {
    path: item.path,
    status: item.status,
    reason: item.reason,
    local_host: item.localHost,
    ...(item.parsed.host ? { host: item.parsed.host } : {}),
    ...(item.parsed.user ? { user: item.parsed.user } : {}),
    ...(item.parsed.pid !== undefined ? { pid: item.parsed.pid } : {}),
    ...(item.parsed.appIdentifier ? { app_identifier: item.parsed.appIdentifier } : {}),
    ...(item.parsed.filePath ? { file_path: item.parsed.filePath } : {}),
    ...(item.parsed.timeEditLocked ? { time_edit_locked: item.parsed.timeEditLocked } : {}),
    ...(item.procState ? { proc_state: item.procState } : {}),
  }
}

function formatLocksMessage(
  root: string,
  locks: readonly CdslckInspection[],
  counts: { alive: number; stale: number; remote_host: number; unknown: number },
  truncated: boolean,
  truncatedReason?: string,
): string {
  if (locks.length === 0) {
    return `在 ${root} 下未发现 .cdslck 锁文件。`
  }
  const lines = [
    `宿主机 .cdslck 锁检查结果（${root}）：共 ${locks.length} 个`
      + `（活动 alive: ${counts.alive}，本机陈旧 stale: ${counts.stale}，远程主机 remote_host: ${counts.remote_host}，状态不明 unknown: ${counts.unknown}）。`,
  ]
  for (const item of locks.slice(0, 20)) {
    const owner = [item.parsed.host, item.parsed.user, item.parsed.pid !== undefined ? `PID=${item.parsed.pid}` : undefined]
      .filter(Boolean)
      .join(' / ')
    lines.push(`- [${item.status}] ${item.path}${owner ? ` (${owner})` : ''}：${item.reason}`)
  }
  if (locks.length > 20) {
    lines.push(`… 其余 ${locks.length - 20} 条已省略。`)
  }
  if (truncated) {
    lines.push(`注意：扫描已截断（${truncatedReason || '达到安全上限'}），可能存在未检查的锁文件。`)
  }
  if (counts.alive > 0 || counts.remote_host > 0 || counts.unknown > 0) {
    lines.push('安全提示：仅状态为 stale 的本机死锁允许清理；alive、remote_host 和 unknown 状态的锁禁止手工删除，应交由 Cadence CLS 恢复或由用户确认。')
  }
  return lines.join('\n')
}

export function createVirtuosoCheckLocksTool(options: WorkspaceOptions = {}): ToolDefinition {
  return defineTool({
    name: 'virtuoso_check_locks',
    description: '在宿主机只读核验工作区内的 Cadence .cdslck 锁文件归属与存活状态（alive / stale / remote_host / unknown），避免在沙盒中误用 ps 判断宿主机锁。',
    isConcurrencySafe: () => true,
    parameters: {
      path: { type: 'string', description: '可选：工作区内的目录或单个 .cdslck 文件路径（相对或绝对路径），省略时扫描当前工作区根目录。' },
      max_depth: { type: 'integer', description: '可选：扫描目录的最大递归深度（0 至 12，默认 6）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root: { type: 'string', required: true },
          locks: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                status: { type: 'string', enum: ['alive', 'stale', 'remote_host', 'unknown'], required: true },
                reason: { type: 'string', required: true },
                local_host: { type: 'string', required: true },
                host: { type: 'string' },
                user: { type: 'string' },
                pid: { type: 'integer' },
                app_identifier: { type: 'string' },
                file_path: { type: 'string' },
                time_edit_locked: { type: 'string' },
                proc_state: { type: 'string' },
              },
            },
          },
          counts: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              alive: { type: 'integer', required: true },
              stale: { type: 'integer', required: true },
              remote_host: { type: 'integer', required: true },
              unknown: { type: 'integer', required: true },
            },
          },
          truncated: { type: 'boolean', required: true },
          truncated_reason: { type: 'string' },
          message: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.message }]
      },
    },
    async execute(args, exec: ToolRunContext) {
      exec.signal.throwIfAborted()
      const workspaceDir = sessionWorkspace(options, exec)
      if (!workspaceDir) {
        throw new Error('无法解析当前会话的工作区路径，无法执行 .cdslck 锁核验。')
      }
      const maxDepth = args.max_depth ?? 6
      if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > 12) {
        throw new Error('max_depth 必须为 0 至 12 之间的整数。')
      }
      const requested = args.path?.trim() ? resolve(workspaceDir, args.path.trim()) : workspaceDir
      const boundary = await isPathWithinRoots(requested, [workspaceDir])
      if (!boundary.allowed || !boundary.canonicalPath) {
        throw new Error(`路径超出当前工作区边界，已拒绝读取：${boundary.reason ?? requested}`)
      }
      const target = boundary.canonicalPath
      const st = await lstat(target)
      if (st.isDirectory()) {
        const scan = await scanDirectoryCdslcks(target, {
          allowedRoots: [workspaceDir],
          maxDepth,
          signal: exec.signal,
        })
        const counts = { ...scan.counts }
        return {
          root: scan.rootDir,
          locks: scan.locks.map(formatLockEntry),
          counts,
          truncated: scan.truncated,
          ...(scan.truncatedReason ? { truncated_reason: scan.truncatedReason } : {}),
          message: formatLocksMessage(scan.rootDir, scan.locks, counts, scan.truncated, scan.truncatedReason),
        }
      }
      const inspection = await inspectCdslckFile(target, {
        allowedRoots: [workspaceDir],
        signal: exec.signal,
      })
      const locks = inspection.exists ? [inspection] : []
      const counts = {
        alive: locks.filter(item => item.status === 'alive').length,
        stale: locks.filter(item => item.status === 'stale').length,
        remote_host: locks.filter(item => item.status === 'remote_host').length,
        unknown: locks.filter(item => item.status === 'unknown').length,
      }
      return {
        root: target,
        locks: locks.map(formatLockEntry),
        counts,
        truncated: false,
        message: formatLocksMessage(target, locks, counts, false),
      }
    },
  })
}

export interface BashApprovalHookContext {
  tools: { guard(guard: ToolGuard): () => void }
  on(
    event: 'tools/pre-execute',
    listener: (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>,
    options: { prepend: true },
  ): () => void
}

export interface BashApprovalHookOptions {
  readonly getWorkspaceDir?: (
    sessionId: string,
    session?: { id: string; workingDirectory?: { get(): string } },
  ) => string | undefined
  readonly getAllowedRoots?: (
    sessionId: string,
    session?: { id: string; workingDirectory?: { get(): string } },
  ) => readonly string[]
  readonly extraGuard?: (exec: Readonly<ToolExecution>) => ToolGuardDenial | undefined
}

const directLaunchCache = new WeakMap<object, { command: string; denial: ToolGuardDenial | null }>()

function directLaunchDenial(exec: Readonly<ToolExecution>): ToolGuardDenial | undefined {
  if (exec.name !== 'bash') return
  const command = (exec.arguments as { command?: unknown } | undefined)?.command
  if (typeof command !== 'string') return
  const cached = directLaunchCache.get(exec)
  if (cached && cached.command === command) return cached.denial ?? undefined
  if (!detectDirectVirtuosoCommand(command).matched) {
    directLaunchCache.set(exec, { command, denial: null })
    return
  }
  const denial: ToolGuardDenial = {
    info: { name: 'VirtuosoGuardError', code: 'DIRECT_VIRTUOSO_LAUNCH_DENIED' },
    reason: '已阻止直接启动 Virtuoso。不要重试原命令，也不要改用其他 Shell、Python 或临时脚本启动。'
      + '独立 PDK 器件网表用 pdk_netlist_gen，独立仿真用 spectre_run。'
      + '明确操作用户已打开的桌面 GUI 时，首次调用 virtuoso_check_connection。'
      + '默认需要 Virtuoso 会话时，调用一次 virtuoso_ensure_session 在独立后台 Xvfb 中启动或复用托管实例（绝不打扰用户桌面 GUI），沿用返回的 instance_id 和端口。'
      + '若后台池已禁用或启动失败，向用户说明具体原因和下一步，停止重复尝试。',
  }
  directLaunchCache.set(exec, { command, denial })
  return denial
}

function resolveSessionWorkspaceForHook(
  exec: Readonly<ToolExecution>,
  options: BashApprovalHookOptions,
): { workspaceDir?: string; allowedRoots: readonly string[] } {
  const session = exec.agent?.session as { id: string; workingDirectory?: { get(): string } } | undefined
  const sessionId = session?.id ?? 'default'
  let workspaceDir: string | undefined
  if (options.getWorkspaceDir) {
    try {
      workspaceDir = options.getWorkspaceDir(sessionId, session)
    } catch (error) {
      console.warn('[novosense-sim] Failed to resolve workspace for bash guard:', error instanceof Error ? error.message : String(error))
      workspaceDir = undefined
    }
  } else {
    const direct = session?.workingDirectory?.get()
    if (direct) workspaceDir = direct
  }
  let allowedRoots: readonly string[]
  if (options.getAllowedRoots) {
    try {
      allowedRoots = options.getAllowedRoots(sessionId, session)
    } catch (error) {
      console.warn('[novosense-sim] Failed to resolve allowedRoots for bash guard:', error instanceof Error ? error.message : String(error))
      allowedRoots = workspaceDir ? [workspaceDir] : []
    }
  } else {
    allowedRoots = workspaceDir ? [workspaceDir] : []
  }
  return { workspaceDir, allowedRoots }
}

async function resolveEffectiveWorkdirAsync(
  exec: Readonly<ToolExecution>,
  workspaceDir: string | undefined,
  allowedRoots: readonly string[],
): Promise<string> {
  const rawWorkdir = (exec.arguments as { workdir?: unknown } | undefined)?.workdir
  const base = workspaceDir ?? process.cwd()
  if (typeof rawWorkdir !== 'string' || !rawWorkdir.trim() || allowedRoots.length === 0) {
    return base
  }
  const candidate = resolve(base, rawWorkdir.trim())
  const boundary = await isPathWithinRoots(candidate, allowedRoots)
  return boundary.allowed && boundary.canonicalPath ? boundary.canonicalPath : base
}

function resolveEffectiveWorkdirSync(
  exec: Readonly<ToolExecution>,
  workspaceDir: string | undefined,
): string {
  const rawWorkdir = (exec.arguments as { workdir?: unknown } | undefined)?.workdir
  const base = workspaceDir ?? process.cwd()
  if (typeof rawWorkdir !== 'string' || !rawWorkdir.trim() || !workspaceDir) {
    return base
  }
  return resolve(base, rawWorkdir.trim())
}

// DSH resolves an ask before running the monotonic guards. Short-circuit before any approval listener.
export function installVirtuosoBashApprovalHook(
  ctx: BashApprovalHookContext,
  options: BashApprovalHookOptions = {},
): {
  getPendingCdslckConfirmTargets(exec: Readonly<ToolExecution>): readonly CdslckBlockedTarget[] | undefined
  markCdslckPromptMerged(exec: Readonly<ToolExecution>): void
  dispose(): void
} {
  // Per-execution handoff so downstream review policy skips LLM judge and merges risk prompts.
  const pendingCdslckConfirmTargets = new WeakMap<Readonly<ToolExecution>, readonly CdslckBlockedTarget[]>()
  // Structural marker set ONLY when downstream reviewGuard merged these exact .cdslck details into its ask prompt.
  const reviewMergedCdslckPrompt = new WeakSet<Readonly<ToolExecution>>()
  // Per-execution snapshot of the exact remote_host/unknown .cdslck files approved by the user.
  // Re-verified fresh in sync guard with 1:1 bijection so any drift (added/removed/stale/alive/owner/inode) denies.
  const confirmedCdslckSnapshots = new WeakMap<Readonly<ToolExecution>, readonly ConfirmedCdslckSnapshot[]>()

  const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
    const directDenial = directLaunchDenial(exec)
    if (directDenial) return { kind: 'deny', info: directDenial.info, reason: directDenial.reason ?? '已阻止直接启动 Virtuoso。' }

    if (exec.name === 'bash') {
      const command = (exec.arguments as { command?: unknown } | undefined)?.command
      if (typeof command === 'string' && analyzeCdslckBashCommand(command).risk !== 'none') {
        // Never cache .cdslck liveness across commands; evaluate fresh on every bash invocation.
        const { workspaceDir, allowedRoots } = resolveSessionWorkspaceForHook(exec, options)
        const effectiveWorkdir = await resolveEffectiveWorkdirAsync(exec, workspaceDir, allowedRoots)
        let decision
        try {
          decision = await evaluateCdslckBashCommand(command, {
            effectiveWorkdir,
            allowedRoots,
            signal: exec.signal,
          })
        } catch (error) {
          if (exec.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
          return {
            kind: 'deny',
            info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
            reason: '检查 .cdslck 锁文件时发生 I/O 读取异常，为防误删活跃锁已拒绝执行。',
          }
        }
        if (!decision.allowed) {
          if (isConfirmableCdslckTargets(decision.blockedTargets)) {
            pendingCdslckConfirmTargets.set(exec, decision.blockedTargets)
            let downstream: PreToolDecision
            try {
              downstream = await next()
            } finally {
              pendingCdslckConfirmTargets.delete(exec)
            }
            if (downstream.kind === 'deny' || downstream.kind === 'cancel') return downstream
            confirmedCdslckSnapshots.set(exec, captureCdslckSnapshots(decision.blockedTargets))
            const prompt = formatCdslckConfirmPrompt(decision.blockedTargets, workspaceDir)
            const lockAsk: Extract<PreToolDecision, { kind: 'ask' }> = {
              kind: 'ask',
              reason: prompt.reason,
              displayReason: prompt.displayReason,
            }
            if (downstream.kind === 'ask') {
              if (reviewMergedCdslckPrompt.has(exec)) return downstream
              return mergeAskDecisions(lockAsk, downstream)
            }
            return lockAsk
          }
          const lockDenial = toCdslckGuardDenial(decision)
          return { kind: 'deny', info: lockDenial?.info, reason: lockDenial?.reason ?? decision.reason }
        }
      }
    }
    return next()
  }, { prepend: true })

  const offGuard = ctx.tools.guard(exec => {
    const directDenial = directLaunchDenial(exec)
    if (directDenial) return directDenial

    if (exec.name === 'bash') {
      const command = (exec.arguments as { command?: unknown } | undefined)?.command
      if (typeof command === 'string' && analyzeCdslckBashCommand(command).risk !== 'none') {
        const { workspaceDir, allowedRoots } = resolveSessionWorkspaceForHook(exec, options)
        const effectiveWorkdir = resolveEffectiveWorkdirSync(exec, workspaceDir)
        let syncDecision
        try {
          syncDecision = evaluateCdslckBashCommandSync(command, {
            effectiveWorkdir,
            allowedRoots,
          })
        } catch {
          return {
            info: { name: 'CdslckGuardError', code: CDSLCK_MUTATION_DENIED_CODE },
            reason: '执行前复核 .cdslck 锁文件时发生 I/O 读取异常，已中止执行。',
          }
        }
        if (!syncDecision.allowed) {
          const snapshots = confirmedCdslckSnapshots.get(exec)
          if (snapshots && matchesConfirmedCdslckSnapshots(syncDecision.blockedTargets, snapshots)) {
            return options.extraGuard?.(exec)
          }
          return toCdslckGuardDenial(syncDecision)
        }
      }
    }
    return options.extraGuard?.(exec)
  })

  return {
    getPendingCdslckConfirmTargets(exec: Readonly<ToolExecution>) {
      return pendingCdslckConfirmTargets.get(exec)
    },
    markCdslckPromptMerged(exec: Readonly<ToolExecution>) {
      reviewMergedCdslckPrompt.add(exec)
    },
    dispose() {
      offPre()
      offGuard()
    },
  }
}
