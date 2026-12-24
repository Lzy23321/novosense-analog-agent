import { access, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { OceanPool } from './ocean-pool.ts'
import { resolveEdaProfile } from './eda-profile.ts'
import { buildEdaCommand, buildScrubbedEdaEnv, generateRunId, projectKey, removeScratchDirectory, withRunDirectory } from './paths.ts'
import { spawnManaged } from './process.ts'
import { checkedSkill } from './skill-source.ts'

export interface PdkDeviceInput {
  instance_name: string
  lib: string
  cell: string
  view?: string
  params?: Record<string, string | number | boolean>
  pin_nets?: Record<string, string>
}

export interface PdkNetlistInput {
  cds_lib?: string
  eda_profile?: string
  devices: PdkDeviceInput[]
  timeout_sec?: number
  keep_scratch_lib?: boolean
}

export interface ClampedParam {
  instance_name: string
  param: string
  requested: string
  actual: string
  numeric_clamped: boolean
}

export interface DeviceNetlistSummary {
  instance_name: string
  lib: string
  cell: string
  view: string
  netlist_line: string
  readback_params: Record<string, string>
  changed_params: Record<string, { before: string; after: string }>
}

export interface PdkNetlistResult {
  ok: boolean
  run_id: string
  cds_lib: string
  eda_profile?: string
  netlist_path: string
  report_path: string
  elapsed_ms: number
  devices: DeviceNetlistSummary[]
  clamped_params: ClampedParam[]
  netlist_excerpt: string
  truncated: boolean
  device_count: number
  clamped_param_count: number
}

export interface ClvCatalogLike {
  getWorkspaceStatus(
    request: { sessionId: string; signal?: AbortSignal },
    options?: { discover?: boolean; startIndex?: boolean },
  ): Promise<{ binding?: { cdsLibPath: string } | null }>
}

const MAX_DEVICES_PER_CALL = 50
const MAX_RENDER_CHARS = 12_000

/** Keep complete rows so a partial CDF result is never presented as a full device. */
function summaryRows<T>(rows: T[], budget: number): T[] {
  const sample: T[] = []
  for (const row of rows) {
    budget -= JSON.stringify(row).length + 1
    if (budget < 0) break
    sample.push(row)
  }
  return sample
}

const SPICE_SCALE: Record<string, number> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  k: 1e3,
  meg: 1e6,
  g: 1e9,
  t: 1e12,
}

export function parseSpiceNumber(raw: string): number | null {
  const s = raw.trim()
  if (!s) return null
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(meg|[fpnumkgt])?(?:[a-zA-ZΩ]*)?$/i.exec(s)
  if (!match) return null
  const base = Number(match[1])
  if (!Number.isFinite(base)) return null
  const suffix = match[2]?.toLowerCase()
  if (!suffix) return base
  const scale = SPICE_SCALE[suffix]
  return scale === undefined ? null : base * scale
}

export function detectClampedParams(
  instanceName: string,
  requested: Record<string, string>,
  readback: Record<string, string>,
): ClampedParam[] {
  const clamped: ClampedParam[] = []
  for (const [param, reqRaw] of Object.entries(requested)) {
    const actRaw = readback[param]
    if (actRaw === undefined || actRaw === '') continue
    const reqNum = parseSpiceNumber(reqRaw)
    const actNum = parseSpiceNumber(actRaw)
    if (reqNum !== null && actNum !== null) {
      const denom = Math.max(Math.abs(reqNum), Math.abs(actNum), 1e-18)
      if (Math.abs(reqNum - actNum) / denom > 1e-4 && Math.abs(reqNum - actNum) > 1e-18) {
        clamped.push({
          instance_name: instanceName,
          param,
          requested: reqRaw,
          actual: actRaw,
          numeric_clamped: true,
        })
      }
    } else if (reqRaw.trim() !== actRaw.trim()) {
      clamped.push({
        instance_name: instanceName,
        param,
        requested: reqRaw,
        actual: actRaw,
        numeric_clamped: false,
      })
    }
  }
  return clamped
}

export function extractInstanceLines(netlistText: string, instanceNames: readonly string[]): Record<string, string> {
  const rawLines = netlistText.split(/\r?\n/)
  const unfolded: string[] = []
  let pending = ''
  for (const raw of rawLines) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) {
      if (pending) {
        unfolded.push(pending.trim())
        pending = ''
      }
      continue
    }
    if (pending) {
      pending += ' ' + (trimmed.startsWith('+') ? trimmed.slice(1).trim() : trimmed)
    } else if (trimmed.startsWith('+') && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += ' ' + trimmed.slice(1).trim()
      continue
    } else {
      pending = trimmed
    }
    if (pending.endsWith('\\')) {
      pending = pending.slice(0, -1).trimEnd()
    } else {
      unfolded.push(pending.trim())
      pending = ''
    }
  }
  if (pending) unfolded.push(pending.trim())

  const found: Record<string, string> = {}
  const lowerMap = new Map<string, string>()
  for (const line of unfolded) {
    const firstToken = line.split(/[\s(]+/, 1)[0]
    if (!firstToken) continue
    lowerMap.set(firstToken.toLowerCase(), line)
    if (instanceNames.includes(firstToken)) found[firstToken] = line
  }
  for (const name of instanceNames) {
    if (!found[name]) {
      const ci = lowerMap.get(name.toLowerCase())
      if (ci) found[name] = ci
    }
  }
  return found
}

function escapeSkill(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r\n|[\r\n]/g, ' ')
}

function renderDevice(dev: PdkDeviceInput, index: number): string {
  const field = (name: string, value: string) =>
    escapeSkill(checkedSkill(value, `devices[${index}].${name}`, 'string'))
  const instance = field('instance_name', dev.instance_name)
  const lib = field('lib', dev.lib)
  const cell = field('cell', dev.cell)
  const view = field('view', dev.view ?? '').trim() || 'symbol'
  const pairs = (name: 'params' | 'pin_nets') => Object.entries(dev[name] ?? {})
    .map(([k, v], i) => {
      const key = field(`${name}[${i}].key`, k)
      const value = field(`${name}[${i}].value`, String(v))
      return `("${key}" "${value}")`
    })
    .join(' ')
  return `("${instance}" "${lib}" "${cell}" "${view}" (${pairs('params')}) (${pairs('pin_nets')}))`
}

function renderSkillJobFile(opts: {
  libName: string
  libPath: string
  cellName: string
  devForms: string[]
  reportFile: string
  token: string
}): string {
  return [
    `nsPdkRunJob(`,
    `  "${escapeSkill(opts.libName)}"`,
    `  "${escapeSkill(opts.libPath)}"`,
    `  "${escapeSkill(opts.cellName)}"`,
    `  '(${opts.devForms.join('\n    ')})`,
    `  "${escapeSkill(opts.reportFile)}"`,
    `  "${escapeSkill(opts.token)}"`,
    `)`,
    '',
  ].join('\n')
}

function renderSiEnv(libName: string, cellName: string): string {
  return [
    `simLibName = "${escapeSkill(libName)}"`,
    `simCellName = "${escapeSkill(cellName)}"`,
    `simViewName = "schematic"`,
    `simSimulator = "spectre"`,
    `simNotIncremental = 't`,
    `simReNetlistAll = nil`,
    `simViewList = '("spectre" "cmos_sch" "cmos.sch" "schematic" "veriloga")`,
    `simStopList = '("spectre")`,
    `simNetlistHier = 't`,
    `nlFormatterClass = 'spectreFormatter`,
    `nlCreateAmap = 't`,
    `nlDesignVarNameList = nil`,
    '',
  ].join('\n')
}

function parseCdfReport(text: string): {
  readback: Record<string, Record<string, string>>
  changed: Record<string, Record<string, { before: string; after: string }>>
} {
  const readback: Record<string, Record<string, string>> = Object.create(null)
  const changed: Record<string, Record<string, { before: string; after: string }>> = Object.create(null)
  for (const line of text.split(/\r?\n/)) {
    const parts = line.split('\t')
    if (line.startsWith('DEV\t') && parts.length >= 5) {
      const [, instName, paramName, , value] = parts
      if (!readback[instName]) readback[instName] = Object.create(null)
      readback[instName][paramName] = value
    } else if (line.startsWith('CHG\t') && parts.length >= 5) {
      const [, instName, paramName, before, after] = parts
      if (!changed[instName]) changed[instName] = Object.create(null)
      changed[instName][paramName] = { before, after }
    }
  }
  return { readback, changed }
}

async function fileReadable(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}

export interface PdkNetlistServiceOptions {
  userSimDir: string
  oceanPool: OceanPool
  siBin?: string
  edaProfile?: string
  edaEnvScript?: string
  defaultTimeoutSec?: number
}

export class PdkNetlistService {
  private readonly siBin: string
  private readonly defaultTimeoutSec: number

  constructor(private readonly opts: PdkNetlistServiceOptions) {
    this.siBin = opts.siBin ?? 'si'
    this.defaultTimeoutSec = opts.defaultTimeoutSec ?? 60
  }

  async resolveCdsLib(
    explicit: string | undefined,
    ctx: { sessionId: string; workspaceDir: string; clvCatalog?: ClvCatalogLike; signal?: AbortSignal },
  ): Promise<string> {
    if (explicit?.trim()) {
      const target = isAbsolute(explicit.trim()) ? explicit.trim() : resolve(ctx.workspaceDir, explicit.trim())
      if (!(await fileReadable(target))) throw new Error(`Specified cds.lib is not readable: ${target}`)
      return target
    }

    if (ctx.clvCatalog) {
      const status = await ctx.clvCatalog.getWorkspaceStatus(
        { sessionId: ctx.sessionId, signal: ctx.signal },
        { discover: false, startIndex: false },
      )
      if (status.binding?.cdsLibPath) {
        if (!(await fileReadable(status.binding.cdsLibPath))) {
          throw new Error(`Bound design library cds.lib is no longer readable: ${status.binding.cdsLibPath}`)
        }
        return status.binding.cdsLibPath
      }
    }

    const fallback = join(ctx.workspaceDir, 'cds.lib')
    if (await fileReadable(fallback)) return fallback
    throw new Error('No cds.lib found: pass cds_lib explicitly or bind a cds.lib in Design Library.')
  }

  async generate(
    input: PdkNetlistInput,
    ctx: { sessionId: string; workspaceDir: string; clvCatalog?: ClvCatalogLike; signal?: AbortSignal },
  ): Promise<PdkNetlistResult> {
    if (!Array.isArray(input.devices) || input.devices.length === 0) {
      throw new Error('pdk_netlist_gen requires at least one device in devices[]')
    }
    if (input.devices.length > MAX_DEVICES_PER_CALL) {
      throw new Error('pdk_netlist_gen accepts at most ' + MAX_DEVICES_PER_CALL + ' devices per call. Split this request into smaller batches.')
    }
    // Freeze the checked SKILL fragments before requesting a worker or a license.
    const devForms = input.devices.map(renderDevice)
    const seenInst = new Set<string>()
    for (const dev of input.devices) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(dev.instance_name)) {
        throw new Error(`Invalid instance_name: ${dev.instance_name}`)
      }
      if (seenInst.has(dev.instance_name)) {
        throw new Error(`Duplicate instance_name in batch: ${dev.instance_name}`)
      }
      seenInst.add(dev.instance_name)
    }

    const startMs = performance.now()
    const timeoutSec = input.timeout_sec ?? this.defaultTimeoutSec
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      throw new Error('timeout_sec must be a positive number')
    }

    const cdsLibPath = await this.resolveCdsLib(input.cds_lib, ctx)
    const edaProfile = resolveEdaProfile({
      profileName: input.eda_profile ?? this.opts.edaProfile,
      explicitScript: this.opts.edaEnvScript,
      workspaceDir: ctx.workspaceDir,
    })
    const edaEnvScript = edaProfile.scriptPath
    const runId = generateRunId()
    const project = projectKey(ctx.workspaceDir)
    const resultDir = join(this.opts.userSimDir, project, runId)
    const cellName = `sch_${runId.replace(/[^A-Za-z0-9]/g, '_')}`
    const reportPath = join(resultDir, 'cdf_report.tsv')
    const outNetlistPath = join(resultDir, 'netlist.scs')

    const { netlist, reportText } = await this.opts.oceanPool.runJob({
      sessionId: ctx.sessionId,
      cdsLibPath,
      edaProfile,
      edaEnvScript,
      timeoutMs: timeoutSec * 1000,
      signal: ctx.signal,
      buildJobSkill: async (workerCtx, token) => {
        const jobDir = join(workerCtx.workerDir, runId)
        await mkdir(jobDir, { mode: 0o700 })
        const jobIlPath = join(jobDir, 'job.il')
        const skill = renderSkillJobFile({
          libName: 'AI_SCRATCH_LIB',
          libPath: workerCtx.scratchLibPath,
          cellName,
          devForms,
          reportFile: join(jobDir, 'cdf_report.tsv'),
          token,
        })
        await writeFile(jobIlPath, checkedSkill(skill, 'job.il'), { encoding: 'utf8', mode: 0o600 })
        return { jobIlPath }
      },
      afterOcean: async (workerCtx, remainingMs, signal) => {
        if (remainingMs <= 0) throw new Error('PDK job deadline expired before si netlisting')
        const siSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, remainingMs))])
        const jobDir = join(workerCtx.workerDir, runId)
        const reportFile = join(jobDir, 'cdf_report.tsv')
        let reportText: string
        try {
          reportText = await readFile(reportFile, 'utf8')
        } catch (err) {
          throw new Error(`CDF readback report missing or unreadable: ${String(err)}`, { cause: err })
        }
        if (!reportText.trim()) {
          throw new Error('CDF readback report is empty')
        }
        const siDir = join(jobDir, 'si_run')
        await mkdir(siDir, { recursive: true, mode: 0o700 })
        await writeFile(join(siDir, 'si.env'), renderSiEnv('AI_SCRATCH_LIB', cellName), { encoding: 'utf8', mode: 0o600 })

        const releaseSi = await this.opts.oceanPool.acquireSiSlot(siSignal)
        try {
          const { cmd, args } = buildEdaCommand(
            this.siBin,
            ['-batch', '-cdslib', workerCtx.cdsLibPath, '-command', 'nl'],
            edaEnvScript,
          )
          const handle = spawnManaged(cmd, args, {
            cwd: siDir,
            signal: siSignal,
            env: buildScrubbedEdaEnv(),
          })
          const res = await handle.promise
          if (res.stopReason) {
            throw new Error(`si netlister terminated (${res.stopReason}): ${res.stderrTail.slice(-300)}`)
          }
          if (res.exitCode !== 0) {
            throw new Error(`si netlister failed (exit=${res.exitCode}): ${(res.stderrTail || res.stdoutTail).slice(-500)}`)
          }
          return { netlist: await readFile(join(siDir, 'netlist'), 'utf8'), reportText }
        } finally {
          releaseSi()
          await rm(jobDir, { recursive: true, force: true })
          if (!input.keep_scratch_lib) {
            await removeScratchDirectory(join(workerCtx.scratchLibPath, cellName))
          }
        }
      },
    })

    const parsedReport = parseCdfReport(reportText)
    const instNames = input.devices.map(d => d.instance_name)
    const extracted = extractInstanceLines(netlist, instNames)

    const devices: DeviceNetlistSummary[] = []
    const clampedParams: ClampedParam[] = []
    for (const dev of input.devices) {
      const readback = parsedReport.readback[dev.instance_name] ?? {}
      const changed = parsedReport.changed[dev.instance_name] ?? {}
      const requestedStrings = Object.fromEntries(
        Object.entries(dev.params ?? {}).map(([k, v]) => [k, String(v)]),
      )
      if (!Object.keys(readback).length) {
        throw new Error(`CDF readback missing for ${dev.instance_name}`)
      }
      const missingParams = Object.keys(requestedStrings).filter(k => !Object.hasOwn(readback, k) || !readback[k].trim())
      if (missingParams.length) {
        throw new Error(`CDF readback incomplete for ${dev.instance_name}: missing ${missingParams.join(', ')}`)
      }
      clampedParams.push(...detectClampedParams(dev.instance_name, requestedStrings, readback))
      devices.push({
        instance_name: dev.instance_name,
        lib: dev.lib,
        cell: dev.cell,
        view: dev.view?.trim() || 'symbol',
        netlist_line: extracted[dev.instance_name] ?? '',
        readback_params: readback,
        changed_params: changed,
      })
    }

    const missing = devices.filter(d => !d.netlist_line).map(d => d.instance_name)
    if (missing.length > 0) {
      throw new Error(`si succeeded but did not emit instance line(s) for: ${missing.join(', ')}`)
    }

    // Only completed output data is published to the session's project directory.
    await mkdir(this.opts.userSimDir, { recursive: true, mode: 0o700 })
    await withRunDirectory(await realpath(this.opts.userSimDir), [project], runId, true, async dir => {
      await writeFile(join(dir, 'netlist.scs'), netlist, { flag: 'wx', mode: 0o600 })
      await writeFile(join(dir, 'cdf_report.tsv'), reportText, { flag: 'wx', mode: 0o600 })
    })
    const excerptLines = netlist.split(/\r?\n/).slice(0, 60).join('\n').slice(0, 6000)
    const deviceSample = summaryRows(devices, MAX_RENDER_CHARS / 2)
    const clampSample = summaryRows(clampedParams, MAX_RENDER_CHARS / 4)
    return {
      ok: true,
      run_id: runId,
      cds_lib: cdsLibPath,
      ...(edaProfile.name ? { eda_profile: edaProfile.name } : {}),
      netlist_path: outNetlistPath,
      report_path: reportPath,
      elapsed_ms: Math.round(performance.now() - startMs),
      devices: deviceSample,
      clamped_params: clampSample,
      device_count: devices.length,
      clamped_param_count: clampedParams.length,
      truncated: deviceSample.length < devices.length || clampSample.length < clampedParams.length,
      netlist_excerpt: excerptLines,
    }
  }
}

function hasOnlyValues<T>(
  record: Record<string, unknown>,
  accepts: (value: unknown) => value is T,
): record is Record<string, T> {
  return Object.values(record).every(accepts)
}

export function createPdkNetlistTool(
  service: PdkNetlistService,
  resolveContext: (sessionId: string, session?: { id: string }) => { workspaceDir: string; clvCatalog?: ClvCatalogLike },
): ToolDefinition {
  return defineTool({
    name: 'pdk_netlist_gen',
    description:
      '为当前 cds.lib 中任意 PDK 有源或无源器件（MOS、BJT、电阻、电容、二极管、电感等）生成真实 Spectre 实例行。在隔离的临时库中用无界面 OCEAN 执行完整 CDF 回调并检查参数钳位，用 si -batch 导出网表，不修改用户设计库。',
    isConcurrencySafe: () => true,
    parameters: {
      cds_lib: {
        type: 'string',
        description: 'cds.lib 路径，默认使用会话绑定的设计库配置，未绑定时使用工作区的 ./cds.lib。',
      },
      eda_profile: {
        type: 'string',
        description: '可选：指定站点 NOVOSENSE_EDA_PROFILES 中已配置的命名 EDA 环境（如 ic618、ic251），优先于项目 .novalab/eda-profile 与默认环境。',
      },
      devices: {
        type: 'array',
        required: true,
        description: `一次无界面 OCEAN 调用处理的 PDK 器件列表，每批 1 至 ${MAX_DEVICES_PER_CALL} 个。器件字段、参数和引脚映射会写入 SKILL，只允许可打印 ASCII 字符及 TAB、CR、LF。`,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            instance_name: { type: 'string', required: true, description: '批内唯一的实例名，以英文字母开头，仅含英文字母、数字和下划线。' },
            lib: { type: 'string', required: true, description: '当前 cds.lib 中定义的 PDK 库名。' },
            cell: { type: 'string', required: true, description: '该库中器件的实际 Cell 名。' },
            view: { type: 'string', default: 'symbol', description: '器件主视图名，默认 symbol。' },
            params: {
              type: 'object',
              additionalProperties: true,
              description: '按给定顺序设置的 CDF 参数，值可为字符串、数值或布尔值。依次执行 formInitProc、逐参数回调和 doneProc。',
            },
            pin_nets: {
              type: 'object',
              additionalProperties: true,
              description: '器件引脚名到网络名的映射。未指定的引脚各用独立的占位网络。',
            },
          },
        },
      },
      timeout_sec: {
        type: 'number',
        default: 60,
        description: 'OCEAN 启动、CDF 回调和 si 网表导出的总超时（秒），须为正数，默认 60。',
      },
      keep_scratch_lib: {
        type: 'boolean',
        default: false,
        description: '是否在 AI_SCRATCH_LIB 中保留临时 Cell 供调试，默认 false。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          run_id: { type: 'string', required: true },
          cds_lib: { type: 'string', required: true },
          eda_profile: { type: 'string' },
          netlist_path: { type: 'string', required: true },
          report_path: { type: 'string', required: true },
          elapsed_ms: { type: 'integer', required: true },
          devices: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                instance_name: { type: 'string', required: true },
                lib: { type: 'string', required: true },
                cell: { type: 'string', required: true },
                view: { type: 'string', required: true },
                netlist_line: { type: 'string', required: true },
                readback_params: { type: 'object', additionalProperties: true, required: true },
                changed_params: { type: 'object', additionalProperties: true, required: true },
              },
            },
          },
          clamped_params: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                instance_name: { type: 'string', required: true },
                param: { type: 'string', required: true },
                requested: { type: 'string', required: true },
                actual: { type: 'string', required: true },
                numeric_clamped: { type: 'boolean', required: true },
              },
            },
          },
          device_count: { type: 'integer' },
          clamped_param_count: { type: 'integer' },
          truncated: { type: 'boolean' },
          netlist_excerpt: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        const lines = [
          `netlist_path: ${value.netlist_path}`,
          `report_path: ${value.report_path}`,
          `run_id: ${value.run_id}  elapsed: ${value.elapsed_ms}ms  cds_lib: ${value.cds_lib}${value.eda_profile ? `  eda_profile: ${value.eda_profile}` : ''}`,
          `instances (${value.device_count ?? value.devices.length}):`,
          ...value.devices.map(d => `  ${d.netlist_line}`),
        ]
        if ((value.clamped_param_count ?? value.clamped_params.length) > 0) {
          lines.push(`clamped_params (${value.clamped_param_count ?? value.clamped_params.length}):`)
          for (const c of value.clamped_params) {
            lines.push(`  - ${c.instance_name}.${c.param}: requested=${c.requested} -> actual=${c.actual}${c.numeric_clamped ? ' [CLAMPED]' : ' [CHANGED]'}`)
          }
        }
        const summary = lines.join('\n')
        const notice = '\nSummary truncated. See netlist_path and report_path above for the full netlist and CDF report.'
        const text = value.truncated || summary.length > MAX_RENDER_CHARS
          ? summary.slice(0, MAX_RENDER_CHARS - notice.length) + notice
          : summary
        return [{ type: 'text', text }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (Object.hasOwn(args, 'eda_env_script')) throw new Error('EDA environment scripts are configured by the host')
      const sessionId = exec.agent?.session.id ?? 'default'
      const { workspaceDir, clvCatalog } = resolveContext(sessionId, exec.agent?.session)
      const devices = args.devices.map(({ params, pin_nets, ...device }): PdkDeviceInput => {
        if (params && !hasOnlyValues(params, v => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
          throw new Error(`${device.instance_name}.params values must be strings, numbers, or booleans`)
        }
        if (pin_nets && !hasOnlyValues(pin_nets, v => typeof v === 'string')) {
          throw new Error(`${device.instance_name}.pin_nets values must be strings`)
        }
        return { ...device, params, pin_nets }
      })
      return await service.generate({ ...args, devices }, {
        sessionId,
        workspaceDir,
        clvCatalog,
        signal: exec.signal,
      })
    },
  })
}
