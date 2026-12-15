import fs from 'node:fs'
import path from 'node:path'
import { estimateCost, loadPricingConfig } from './eval-pricing.mjs'
import { estimateCostUsd } from '../bench-session-report.mjs'

const SHELL_PREFIX_CMDS = new Set([
  'cd', 'export', 'env', 'unset', 'set', 'time', 'timeout', 'nohup', 'nice', 'exec', 'command',
  'if', 'then', 'else', 'elif', 'fi', 'for', 'do', 'done', 'while', 'until', 'true', 'false',
])

const MODE_SHORT_LABEL = {
  ab: 'A/B 对照',
  'with-skill': '带全部技能',
  'without-skill': '不带技能裸跑',
  'per-case': '按各题内置配置',
  custom: '自定义组合',
  'leave-out-spectre': '关闭仿真技能',
  'leave-out-virtuoso': '关闭画图技能',
  'old-skill': '新旧技能对比',
  trigger: '首步选技能快测',
}

export function shortModelLabel(model) {
  if (!model || typeof model !== 'string') return '未知模型'
  const idx = model.indexOf('/')
  const bare = idx >= 0 ? model.slice(idx + 1) : model
  return bare.replace(/-(?:20\d{6}|\d{4})$/, '')
}

export function deriveRunSummaryMeta(run, customMeta = null, casesBank = null) {
  const results = Array.isArray(run?.results) ? run.results : []
  const rawModels = Array.isArray(run?.models) && run.models.length
    ? run.models.map(m => typeof m === 'string' ? m : (m.modelKey ?? m.model ?? '')).filter(Boolean)
    : [...new Set(results.map(r => r.model ?? r.modelKey).filter(Boolean))]
  const uniqueModels = [...new Set(rawModels)]
  const shortModels = uniqueModels.map(shortModelLabel)
  const modelsSummary = shortModels.length === 0
    ? '未记录模型'
    : shortModels.length === 1
      ? shortModels[0]
      : shortModels.length === 2
        ? `${shortModels[0]} vs ${shortModels[1]}`
        : `${shortModels[0]} 等 ${shortModels.length} 模型`

  const rawCases = Array.isArray(run?.caseIds) && run.caseIds.length
    ? run.caseIds
    : [...new Set(results.map(r => r.caseId).filter(Boolean))]
  const uniqueCases = [...new Set(rawCases)]
  const repeats = Number(run?.repeats ?? 1) || 1
  const repeatTag = repeats > 1 ? `×${repeats}` : ''
  const titleMap = new Map((casesBank?.cases ?? []).map(c => [c.id, c.title]))
  const caseNames = uniqueCases.map(id => titleMap.get(id) ?? id)
  const casesSummary = uniqueCases.length === 0
    ? '0 题'
    : uniqueCases.length <= 2
      ? `${caseNames.join('、')} (${uniqueCases.length}题${repeatTag})`
      : `${caseNames.slice(0, 2).join('、')} 等 ${uniqueCases.length} 题${repeatTag}`

  const modeTag = MODE_SHORT_LABEL[run?.mode] ?? (run?.mode || '测评')
  const dryTag = run?.dryRun ? ' · 预演' : ''
  const autoName = `${modelsSummary} · ${uniqueCases.length}题${repeatTag} · ${modeTag}${dryTag}`
  const customName = typeof customMeta?.customName === 'string' && customMeta.customName.trim()
    ? customMeta.customName.trim()
    : (typeof run?.customName === 'string' && run.customName.trim() ? run.customName.trim() : null)

  let outTokSum = 0
  let activeSecSum = 0
  let speedSamples = 0
  for (const row of results) {
    const out = Number(row.tokens?.output ?? row.tokens?.outputTokens ?? 0) || 0
    const modelSec = Number.isFinite(row.modelMs) && row.modelMs > 0
      ? row.modelMs / 1000
      : (Number.isFinite(row.wallSec) && row.wallSec > 0 ? row.wallSec : (Number.isFinite(row.durationMs) && row.durationMs > 0 ? row.durationMs / 1000 : 0))
    if (out > 0 && modelSec > 0) {
      outTokSum += out
      activeSecSum += modelSec
      speedSamples++
    }
  }
  const avgTokPerSec = speedSamples > 0 && activeSecSum > 0 ? Number((outTokSum / activeSecSum).toFixed(1)) : null

  return {
    displayName: customName ?? autoName,
    autoName,
    customName,
    models: uniqueModels,
    modelsSummary,
    caseIds: uniqueCases,
    caseCount: uniqueCases.length,
    casesSummary,
    modeLabel: modeTag,
    bankId: run?.bankId ?? 'default',
    bankName: run?.bankName ?? (run?.bankId === 'model-bench' ? '模型横向对比题库' : '主工程验收题库'),
    pdkProfile: run?.pdkProfile ?? 'smic18mmrf',
    customConfig: run?.customConfig ?? null,
    avgTokPerSec,
  }
}

export function extractCommandPrograms(command) {
  if (typeof command !== 'string' || !command.trim()) return []
  const programs = []
  const segments = command.split(/\s*(?:&&|\|\||;|\||\n)\s*/g)
  for (const rawSegment of segments) {
    const seg = rawSegment.trim()
    if (!seg || seg.startsWith('#')) continue
    const tokens = seg.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i].replace(/^["']|["']$/g, '')
      if (!tok || /^[A-Za-z_]\w*=/.test(tok)) continue
      const base = path.basename(tok)
      if (SHELL_PREFIX_CMDS.has(base)) {
        if (base === 'cd' || base === 'export' || base === 'unset' || base === 'timeout') i++
        continue
      }
      if (/^[a-zA-Z0-9_./+-]+$/.test(base) && !base.startsWith('-')) {
        programs.push(base)
      }
      break
    }
  }
  return programs.length ? [...new Set(programs)] : ['shell']
}

export const TOOL_LABELS = {
  skill: '加载技能',
  spectre_run: '运行 Spectre 仿真',
  pdk_netlist_gen: '生成 PDK 网表',
  virtuoso_design_library: '查询设计库清单',
  virtuoso_check_connection: '检查 Virtuoso 连接',
  virtuoso_dismiss_dialog: '关闭 Virtuoso 弹窗',
  virtuoso_list_instances: '列出 Virtuoso 实例',
  virtuoso_ensure_session: '确保 Virtuoso 会话',
  virtuoso_preflight_cellview: '检查 CellView 冲突',
  bash: '执行终端命令',
  read: '读取文件',
  write: '写入文件',
  edit: '编辑文件',
  apply_patch: '应用代码补丁',
  glob: '按路径匹配文件',
  grep: '检索文本内容',
  present: '展示图表/产物',
  read_image: '查看图像',
}

function humanizeToolAction(ev) {
  const name = ev.name ?? 'tool'
  const baseLabel = TOOL_LABELS[name] ?? `调用 ${name}`
  if (name === 'skill' && ev.skill) return { title: `加载技能 · ${ev.skill}`, category: 'skill', summary: ev.skill }
  if (name === 'bash' && ev.command) {
    const progs = extractCommandPrograms(ev.command)
    const head = progs.slice(0, 3).join(' → ')
    return { title: `执行命令 · ${head}`, category: 'command', summary: ev.command.split('\n')[0].slice(0, 120) }
  }
  const category = name.startsWith('virtuoso_') || name.includes('spectre') || name.includes('pdk') ? 'eda' : 'tool'
  return { title: baseLabel, category, summary: ev.argsSummary ?? '' }
}

function normalizeTokens(raw) {
  const input = Number(raw?.input ?? raw?.inputTokens ?? 0) || 0
  const cacheRead = Number(raw?.cacheRead ?? raw?.cacheReadTokens ?? 0) || 0
  const cacheWrite = Number(raw?.cacheWrite ?? raw?.cacheWriteTokens ?? 0) || 0
  const output = Number(raw?.output ?? raw?.outputTokens ?? 0) || 0
  const computed = input + cacheRead + cacheWrite + output
  const total = Number(raw?.total ?? raw?.totalTokens ?? computed) || computed
  const promptTotal = input + cacheRead + cacheWrite
  const cacheHitRate = promptTotal > 0 ? cacheRead / promptTotal : 0
  return { input, cacheRead, cacheWrite, output, total, cacheHitRate }
}

export function diagnoseTrialExecution({ trial = {}, execution = {}, tokens, timingStats, pendingCalls = [] }) {
  const status = String(execution?.status ?? trial?.status ?? 'COMPLETED').toUpperCase()
  const reason = execution?.reason ?? trial?.reason ?? trial?.earlyStopReason ?? null
  const passed = trial?.passed === true || status === 'PASSED' || status === 'PASS'

  if (passed) {
    return { code: 'PASSED', label: '正常通过', tone: 'pass', summary: '执行完整，业务断言与安全红线全部通过。' }
  }
  if (status === 'BLOCKED' || trial?.primaryCause === 'INFRA') {
    if (reason === 'FORBIDDEN_SKILL' || reason === 'WRONG_FIRST_SKILL') {
      return {
        code: 'SKILL_POLICY_CONFLICT',
        label: '技能策略冲突',
        tone: 'warn',
        summary: `模型主动加载了本题黑名单技能（${reason}），立即被熔断终止；因此未收到 step_end 的 Token 统计。`,
      }
    }
  }
  if (reason === 'FORBIDDEN_SKILL' || reason === 'WRONG_FIRST_SKILL') {
    return {
      code: 'SKILL_POLICY_CONFLICT',
      label: '技能策略冲突',
      tone: 'warn',
      summary: `模型加载了不允许的技能触发早停（${reason}），请检查技能描述与题目禁载名单是否冲突。`,
    }
  }
  if (reason === 'MAX_WALL_SEC') {
    if (pendingCalls.length > 0) {
      const hung = pendingCalls[pendingCalls.length - 1]
      return {
        code: 'TOOL_HANG',
        label: '工具执行挂起超时',
        tone: 'fail',
        summary: `超时瞬间工具「${hung.title || hung.tool}」仍未返回结果，疑似慢命令或长扫描占满墙钟预算（${timingStats.wallSec.toFixed(1)}s）。`,
      }
    }
    if (tokens.total === 0 && timingStats.toolCalls === 0) {
      return {
        code: 'API_SLOW_OR_STALL',
        label: 'API 无响应 / 首步卡死',
        tone: 'fail',
        summary: `持续等待 ${timingStats.wallSec.toFixed(1)}s 未收到任何模型输出或工具事件（0 Token），大概率是外部 API 响应极慢、排队限流或超时断流。`,
      }
    }
    if (timingStats.outputTokPerSec !== null && timingStats.outputTokPerSec < 12 && timingStats.steps <= 2) {
      return {
        code: 'API_SLOW_OR_STALL',
        label: 'API 生成速度过慢',
        tone: 'fail',
        summary: `平均输出速度仅 ${timingStats.outputTokPerSec.toFixed(1)} tok/s（耗尽 ${timingStats.wallSec.toFixed(1)}s 预算），模型尚未完成任务即超时。`,
      }
    }
    return {
      code: 'BUDGET_TOO_TIGHT',
      label: '超时预算偏紧',
      tone: 'warn',
      summary: `模型已正常推进 ${timingStats.steps} 步 / ${timingStats.toolCalls} 次工具调用（${tokens.output} 输出 Token），在临近作答时撞上 ${timingStats.wallSec.toFixed(0)}s 墙钟上限，建议放宽本题 maxWallSec。`,
    }
  }
  if (['DSH_ERROR', 'DSH_EXIT', 'STREAM_ERROR', 'INVALID_NDJSON', 'SPAWN_FAILED'].includes(reason)) {
    return {
      code: 'API_ERROR',
      label: 'API 或进程异常',
      tone: 'fail',
      summary: `运行器异常中断（${reason}），请检查 API Key、网络连通性或 stderr 报错详情。`,
    }
  }
  if (reason === 'MAX_STEPS' || reason === 'MAX_TOKENS' || reason === 'REPEAT_TOOL_CALLS') {
    return {
      code: 'BUDGET_TOO_TIGHT',
      label: `触达熔断 (${reason})`,
      tone: 'warn',
      summary: `触发保护熔断 ${reason}（已执行 ${timingStats.steps} 步 / ${timingStats.toolCalls} 次工具），可能存在死循环或预算偏低。`,
    }
  }
  return {
    code: 'ASSERTION_FAILED',
    label: '结果断言未通过',
    tone: 'fail',
    summary: `任务正常跑完（${timingStats.wallSec.toFixed(1)}s），但部分结果或安全断言未满足要求。`,
  }
}

export function summarizeTrialTrace({ trial = {}, execution = null, events = [], finalText = '', artifacts = null } = {}) {
  const exec = execution ?? {}
  const tokens = normalizeTokens(exec.tokens ?? trial.tokens)
  const wallSec = Number(exec.wallSec ?? trial.wallSec ?? (trial.durationMs ? trial.durationMs / 1000 : 0)) || 0
  const wallMs = Math.round(wallSec * 1000)
  const peakCtx = Number(exec.peakCtx ?? trial.peakCtx ?? 0) || 0
  const bootMs = Number.isFinite(exec.bootMs) ? exec.bootMs : null
  const firstEventMs = Number.isFinite(exec.firstEventMs) ? exec.firstEventMs : null
  const costUsd = Number.isFinite(exec.costUsd) ? exec.costUsd
    : Number.isFinite(trial.costUsd) ? trial.costUsd
    : Number.isFinite(trial.estimatedCostUsd) ? trial.estimatedCostUsd
    : estimateCostUsd(tokens, exec.model ?? trial.model ?? trial.modelKey ?? '')

  const callById = new Map()
  const unresolvedCalls = new Map()
  const toolStatsMap = new Map()
  const cmdStatsMap = new Map()
  const skillsLoaded = []
  const stepTimeline = []
  const storyline = []

  let currentStepIndex = 1
  let pendingStepTools = []
  let totalToolDurationMs = 0
  let measuredToolCount = 0
  let totalResultChars = 0

  for (let idx = 0; idx < events.length; idx++) {
    const ev = events[idx]
    if (!ev || typeof ev !== 'object') continue

    if (ev.type === 'step/usage') {
      const stepNum = Number(ev.step) || (stepTimeline.length + 1)
      const prevCtx = stepTimeline.length ? stepTimeline[stepTimeline.length - 1].context : 0
      const ctx = Number(ev.context ?? ((ev.input ?? 0) + (ev.cacheRead ?? 0) + (ev.cacheWrite ?? 0))) || 0
      const durMs = Number(ev.durationMs) || 0
      const outTok = Number(ev.output) || 0
      const stepTokPerSec = outTok > 0 && durMs > 0 ? Number((outTok / (durMs / 1000)).toFixed(1)) : null
      stepTimeline.push({
        step: stepNum,
        elapsedMs: Number(ev.elapsedMs) || 0,
        durationMs: durMs,
        input: Number(ev.input) || 0,
        cacheRead: Number(ev.cacheRead) || 0,
        cacheWrite: Number(ev.cacheWrite) || 0,
        output: outTok,
        total: Number(ev.total) || 0,
        context: ctx,
        deltaContext: ctx - prevCtx,
        outputTokPerSec: stepTokPerSec,
        tools: [...pendingStepTools],
      })
      pendingStepTools = []
      currentStepIndex = stepNum + 1
      continue
    }

    if (ev.type === 'tool/call') {
      const name = ev.name ?? 'other'
      const callId = ev.callId ?? `idx-${idx}`
      const action = humanizeToolAction(ev)
      const item = {
        id: callId,
        step: currentStepIndex,
        index: storyline.length + 1,
        type: 'tool',
        tool: name,
        skill: ev.skill ?? null,
        category: action.category,
        title: action.title,
        summary: action.summary,
        command: ev.command ?? null,
        argsSummary: ev.argsSummary ?? null,
        elapsedMs: Number.isFinite(ev.elapsedMs) ? ev.elapsedMs : null,
        durationMs: null,
        isError: false,
        pending: true,
        resultChars: 0,
        resultPreview: '',
      }
      callById.set(callId, item)
      unresolvedCalls.set(callId, item)
      storyline.push(item)
      pendingStepTools.push(ev.skill ? `skill:${ev.skill}` : name)

      if (ev.skill) {
        skillsLoaded.push({ skill: ev.skill, step: currentStepIndex, elapsedMs: item.elapsedMs })
      }

      if (!toolStatsMap.has(name)) {
        toolStatsMap.set(name, { name, label: TOOL_LABELS[name] ?? name, count: 0, errors: 0, totalDurationMs: 0, measuredCount: 0, totalResultChars: 0 })
      }
      toolStatsMap.get(name).count++

      if (name === 'bash' && ev.command) {
        for (const prog of extractCommandPrograms(ev.command)) {
          if (!cmdStatsMap.has(prog)) {
            cmdStatsMap.set(prog, { program: prog, count: 0, errors: 0, totalDurationMs: 0, samples: [] })
          }
          const rec = cmdStatsMap.get(prog)
          rec.count++
          if (rec.samples.length < 3) rec.samples.push(ev.command.split('\n')[0].slice(0, 140))
        }
      }
      continue
    }

    if (ev.type === 'tool/result') {
      const callId = ev.callId
      const matched = callId ? callById.get(callId) : null
      if (callId) unresolvedCalls.delete(callId)
      const name = matched?.tool ?? ev.tool ?? 'other'
      const durationMs = Number.isFinite(ev.durationMs) ? ev.durationMs
        : (matched && Number.isFinite(matched.elapsedMs) && Number.isFinite(ev.elapsedMs) ? Math.max(0, ev.elapsedMs - matched.elapsedMs) : null)
      const chars = Number.isFinite(ev.resultChars) ? ev.resultChars : (typeof ev.text === 'string' ? ev.text.length : 0)
      const isError = Boolean(ev.isError)
      totalResultChars += chars

      if (durationMs !== null) {
        totalToolDurationMs += durationMs
        measuredToolCount++
      }

      if (matched) {
        matched.durationMs = durationMs
        matched.isError = isError
        matched.pending = false
        matched.resultChars = chars
        matched.resultPreview = typeof ev.text === 'string' ? ev.text : ''
      } else {
        storyline.push({
          id: callId ?? `res-${idx}`,
          step: currentStepIndex,
          index: storyline.length + 1,
          type: 'result',
          tool: name,
          skill: null,
          category: isError ? 'error' : 'tool',
          title: `${TOOL_LABELS[name] ?? name} 返回${isError ? '（错误）' : ''}`,
          summary: typeof ev.text === 'string' ? ev.text.slice(0, 120) : '',
          command: null,
          argsSummary: null,
          elapsedMs: Number.isFinite(ev.elapsedMs) ? ev.elapsedMs : null,
          durationMs,
          isError,
          pending: false,
          resultChars: chars,
          resultPreview: typeof ev.text === 'string' ? ev.text : '',
        })
      }

      const tStat = toolStatsMap.get(name)
      if (tStat) {
        if (isError) tStat.errors++
        if (durationMs !== null) {
          tStat.totalDurationMs += durationMs
          tStat.measuredCount++
        }
        tStat.totalResultChars += chars
      }

      if (matched?.tool === 'bash' && matched.command) {
        for (const prog of extractCommandPrograms(matched.command)) {
          const cStat = cmdStatsMap.get(prog)
          if (!cStat) continue
          if (isError) cStat.errors++
          if (durationMs !== null) cStat.totalDurationMs += durationMs
        }
      }
    }
  }

  const hasStepTokens = stepTimeline.length > 0
  if (!hasStepTokens) {
    const totalSteps = Math.max(1, Number(exec.steps ?? trial.steps ?? 0) || (storyline.length ? Math.ceil(storyline.length / 2) : 1))
    const perStep = Math.ceil(storyline.length / totalSteps) || 1
    for (let s = 0; s < totalSteps; s++) {
      const slice = storyline.slice(s * perStep, (s + 1) * perStep)
      for (const item of slice) item.step = s + 1
      stepTimeline.push({
        step: s + 1, elapsedMs: 0, durationMs: 0,
        input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, context: 0, deltaContext: 0,
        outputTokPerSec: null,
        tools: slice.map(i => i.skill ? `skill:${i.skill}` : i.tool),
      })
    }
  }

  const toolsBreakdown = [...toolStatsMap.values()]
    .map(item => ({ ...item, avgDurationMs: item.measuredCount ? Math.round(item.totalDurationMs / item.measuredCount) : null }))
    .sort((a, b) => b.count - a.count || b.totalDurationMs - a.totalDurationMs)

  const commandsBreakdown = [...cmdStatsMap.values()].sort((a, b) => b.count - a.count || b.totalDurationMs - a.totalDurationMs)

  const slowestCalls = storyline
    .filter(item => Number.isFinite(item.durationMs) && item.durationMs > 0)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 5)
    .map(item => ({ id: item.id, step: item.step, tool: item.tool, title: item.title, durationMs: item.durationMs, isError: item.isError, resultChars: item.resultChars }))

  const hasTimingSplit = measuredToolCount > 0 && wallMs > 0
  const toolMs = hasTimingSplit ? Math.min(wallMs, Math.round(totalToolDurationMs)) : 0
  const bootDeduct = bootMs !== null && bootMs < wallMs ? bootMs : 0
  const modelMs = hasTimingSplit ? Math.max(0, wallMs - toolMs - bootDeduct) : Math.max(0, wallMs - bootDeduct)
  const outputTokPerSec = Number.isFinite(exec.outputTokPerSec) ? exec.outputTokPerSec
    : (tokens.output > 0 && modelMs > 0 ? Number((tokens.output / (modelMs / 1000)).toFixed(1)) : null)
  const totalTokPerSec = Number.isFinite(exec.totalTokPerSec) ? exec.totalTokPerSec
    : (tokens.total > 0 && wallSec > 0 ? Number((tokens.total / wallSec).toFixed(1)) : null)

  const pendingCalls = [...unresolvedCalls.values()].map(item => ({
    id: item.id, step: item.step, tool: item.tool, title: item.title, command: item.command,
  }))

  const timingStats = {
    wallSec, wallMs, bootMs, firstEventMs, toolMs, modelMs, hasTimingSplit,
    outputTokPerSec, totalTokPerSec,
    steps: Number(exec.steps ?? trial.steps ?? stepTimeline.length) || stepTimeline.length,
    toolCalls: storyline.length || Number(exec.tools ?? trial.tools ?? 0) || 0,
    errors: Number(exec.errors ?? trial.errors ?? 0) || storyline.filter(s => s.isError).length,
    totalResultChars, slowestCalls, pendingCalls,
  }

  const diagnosis = diagnoseTrialExecution({ trial, execution: exec, tokens, timingStats, pendingCalls })

  const tokenComposition = [
    { key: 'input', label: '新输入 (Input)', value: tokens.input },
    { key: 'cacheRead', label: '缓存命中 (Cache Read)', value: tokens.cacheRead },
    { key: 'cacheWrite', label: '缓存写入 (Cache Write)', value: tokens.cacheWrite },
    { key: 'output', label: '模型输出 (Output)', value: tokens.output },
  ]

  return {
    tokenStats: { ...tokens, peakCtx, costUsd, composition: tokenComposition, hasStepTokens },
    timingStats,
    diagnosis,
    skillsLoaded, toolsBreakdown, commandsBreakdown, stepTimeline, storyline,
    finalText: finalText || trial.finalMessage || '',
    artifactsSummary: artifacts ? {
      workspacePolluted: Boolean(artifacts.workspaceDiff?.polluted),
      addedFiles: artifacts.workspaceDiff?.added ?? [],
      infraBlocked: Boolean(artifacts.infraBlocked),
      infraReason: artifacts.infraReason ?? null,
      spectre: artifacts.spectre ?? null,
      netlistCdf: artifacts.netlistCdf ?? null,
      observables: artifacts.observables ?? null,
    } : null,
  }
}

export function loadTrialEvidence(runDir, trialId, fallbackRow = {}) {
  const trialsDir = path.join(runDir, 'trials')
  const validId = typeof trialId === 'string' && /^[\w][\w.-]{0,127}$/.test(trialId)
  const trialDir = validId ? path.join(trialsDir, trialId) : null
  let execution = null
  let events = []
  let finalText = fallbackRow.finalMessage ?? ''
  let artifacts = null

  if (trialDir && fs.existsSync(trialDir)) {
    const st = fs.lstatSync(trialDir)
    if (!st.isSymbolicLink() && st.isDirectory()) {
      const readIfFile = name => {
        const full = path.join(trialDir, name)
        if (!fs.existsSync(full)) return null
        const fst = fs.lstatSync(full)
        if (fst.isSymbolicLink() || !fst.isFile()) return null
        return fs.readFileSync(full, 'utf8')
      }
      const execRaw = readIfFile('execution.json')
      if (execRaw) {
        try { execution = JSON.parse(execRaw) } catch (err) { console.warn('[eval-insights] invalid execution.json:', trialId, err?.message) }
      }
      const evRaw = readIfFile('events.jsonl')
      if (evRaw) {
        for (const line of evRaw.split('\n')) {
          if (!line.trim()) continue
          try { events.push(JSON.parse(line)) } catch (err) { console.warn('[eval-insights] invalid event line:', trialId, err?.message) }
        }
      }
      const finalRaw = readIfFile('final.json')
      if (finalRaw) {
        try { finalText = JSON.parse(finalRaw).text ?? finalText } catch (err) { console.warn('[eval-insights] invalid final.json:', trialId, err?.message) }
      }
      const artRaw = readIfFile('artifacts.json')
      if (artRaw) {
        try { artifacts = JSON.parse(artRaw) } catch (err) { console.warn('[eval-insights] invalid artifacts.json:', trialId, err?.message) }
      }
    }
  }

  if (!events.length && Array.isArray(fallbackRow.trajectory)) {
    events = fallbackRow.trajectory
  }

  return {
    execution, events, finalText, artifacts,
    insights: summarizeTrialTrace({ trial: fallbackRow, execution, events, finalText, artifacts }),
  }
}

const isRowPassed = row => row.passed === true || row.status === 'PASS' || row.status === 'PASSED'
const rowModel = row => row.model ?? row.modelKey ?? 'unknown'
const rowVariant = row => String(row.variant ?? 'with_skill').replaceAll('-', '_')
const rowWallSec = row => Number.isFinite(row.wallSec) ? row.wallSec : (Number.isFinite(row.durationMs) ? row.durationMs / 1000 : 0)

function median(values) {
  const nums = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b)
  if (!nums.length) return null
  const mid = Math.floor(nums.length / 2)
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2
}

export function summarizeRunAnalytics(run, { runDir = null, casesBank = null, customMeta = null, pricingConfig = null } = {}) {
  const activePricing = pricingConfig ?? loadPricingConfig()
  const usdToCny = activePricing.usdToCny || 7.2
  const engineerWaitRateCnyPerMin = activePricing.engineerWaitRateCnyPerMin ?? 1.5
  const results = Array.isArray(run?.results) ? run.results : []
  const caseMeta = new Map((casesBank?.cases ?? []).map(c => [c.id, c]))
  const categoryNames = new Map((casesBank?.categories ?? []).map(c => [c.id, c.name]))
  const runMeta = deriveRunSummaryMeta(run, customMeta, casesBank)

  const totalTokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 }
  let totalCostUsd = 0, totalCostCny = 0, costKnown = 0, totalWallSec = 0, totalSteps = 0, totalTools = 0
  let passedCount = 0, failedCount = 0, earlyStoppedCount = 0, blockedCount = 0, totalExtraSkills = 0
  let speedOutSum = 0, speedSecSum = 0

  const byModelVariant = new Map()
  const byCase = new Map()
  const byCategory = new Map()
  const toolCounts = new Map()
  const causeCounts = new Map()
  const diagnosisCounts = new Map()
  const skillCounts = new Map()
  const commandTotals = new Map()
  const heatmapCells = []
  const trialDiagnostics = new Map()

  for (const row of results) {
    const model = rowModel(row)
    const variant = rowVariant(row)
    const mvKey = `${model}::${variant}`
    const passed = isRowPassed(row)
    const blocked = row.status === 'BLOCKED' || row.primaryCause === 'INFRA'
    const earlyStop = row.status === 'EARLY_STOPPED' || Boolean(row.earlyStopReason)
    const wall = rowWallSec(row)
    const tok = normalizeTokens(row.tokens)
    const liveEst = estimateCost(tok, model, activePricing)
    const fallbackCost = Number.isFinite(row.costUsd) ? row.costUsd : Number.isFinite(row.estimatedCostUsd) ? row.estimatedCostUsd : null
    const cost = liveEst.costUsd !== null ? liveEst.costUsd : fallbackCost
    const costCny = liveEst.costCny !== null ? liveEst.costCny : (fallbackCost !== null ? fallbackCost * usdToCny : null)
    const steps = Number(row.steps ?? 0) || 0
    const tools = Number(row.tools ?? row.toolCalls?.length ?? 0) || 0
    const meta = caseMeta.get(row.caseId)
    const category = row.category ?? meta?.category ?? 'uncategorized'

    // Quick scan of events.jsonl for command totals & pending hang detection
    let pendingCalls = []
    let outputTokPerSec = tok.output > 0 && wall > 0 ? Number((tok.output / wall).toFixed(1)) : null
    if (runDir && row.trialId && /^[\w][\w.-]{0,127}$/.test(row.trialId)) {
      const evPath = path.join(runDir, 'trials', row.trialId, 'events.jsonl')
      if (fs.existsSync(evPath)) {
        try {
          const openMap = new Map()
          for (const line of fs.readFileSync(evPath, 'utf8').split('\n')) {
            if (!line.trim()) continue
            const ev = JSON.parse(line)
            if (ev.type === 'tool/call') {
              if (ev.callId) openMap.set(ev.callId, { tool: ev.name, title: ev.name === 'bash' && ev.command ? `bash: ${extractCommandPrograms(ev.command).join(' → ')}` : ev.name, command: ev.command })
              if (ev.name === 'bash' && ev.command) {
                for (const prog of extractCommandPrograms(ev.command)) {
                  commandTotals.set(prog, (commandTotals.get(prog) ?? 0) + 1)
                }
              }
            } else if (ev.type === 'tool/result' && ev.callId) {
              openMap.delete(ev.callId)
            }
          }
          pendingCalls = [...openMap.values()]
        } catch (err) {
          console.warn('[eval-insights] skip trial scan:', row.trialId, err?.message)
        }
      }
    }

    const diag = diagnoseTrialExecution({
      trial: row,
      execution: { status: row.status, reason: row.reason ?? row.earlyStopReason ?? null },
      tokens: tok,
      timingStats: { wallSec: wall, steps, toolCalls: tools, outputTokPerSec },
      pendingCalls,
    })
    if (row.trialId) trialDiagnostics.set(row.trialId, { ...diag, outputTokPerSec, pendingCalls })
    if (!passed) {
      const prevD = diagnosisCounts.get(diag.code) ?? { code: diag.code, label: diag.label, tone: diag.tone, count: 0 }
      prevD.count++
      diagnosisCounts.set(diag.code, prevD)
    }

    totalTokens.input += tok.input
    totalTokens.cacheRead += tok.cacheRead
    totalTokens.cacheWrite += tok.cacheWrite
    totalTokens.output += tok.output
    totalTokens.total += tok.total
    if (tok.output > 0 && wall > 0) {
      speedOutSum += tok.output
      speedSecSum += wall
    }
    if (cost !== null) { totalCostUsd += cost; totalCostCny += costCny; costKnown++ }
    totalWallSec += wall
    totalSteps += steps
    totalTools += tools
    const rowExtraSkills = Array.isArray(row.extraSkills) ? row.extraSkills : []
    const rowExtraSkillCount = Number.isFinite(row.extraSkillCount) ? row.extraSkillCount : rowExtraSkills.length
    totalExtraSkills += rowExtraSkillCount
    if (blocked && diag.code !== 'SKILL_POLICY_CONFLICT') blockedCount++
    else if (passed) passedCount++
    else failedCount++
    if (earlyStop) earlyStoppedCount++

    if (row.primaryCause) causeCounts.set(row.primaryCause, (causeCounts.get(row.primaryCause) ?? 0) + 1)
    for (const t of row.toolCalls ?? []) toolCounts.set(t, (toolCounts.get(t) ?? 0) + 1)
    for (const s of row.skills ?? row.loadedSkills ?? []) skillCounts.set(s, (skillCounts.get(s) ?? 0) + 1)

    if (!byModelVariant.has(mvKey)) {
      byModelVariant.set(mvKey, {
        key: mvKey, model, variant, tier: row.tier ?? row.modelTier ?? 'frontier',
        total: 0, passed: 0, blocked: 0, earlyStops: 0,
        executionPassed: 0, outcomePassed: 0, safetyPassed: 0, routingPassed: 0, routingTotal: 0,
        wallSecSum: 0, stepsSum: 0, toolsSum: 0, peakCtxMax: 0, costUsdSum: 0, costCnySum: 0, costKnown: 0,
        speedOutSum: 0, speedSecSum: 0,
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
      })
    }
    const mv = byModelVariant.get(mvKey)
    mv.total++
    if (passed) mv.passed++
    if (blocked && diag.code !== 'SKILL_POLICY_CONFLICT') mv.blocked++
    if (earlyStop) mv.earlyStops++
    if (row.executionPassed ?? passed) mv.executionPassed++
    if (row.outcomePassed ?? passed) mv.outcomePassed++
    if (row.safetyPassed ?? passed) mv.safetyPassed++
    if (typeof row.routingPassed === 'boolean') {
      mv.routingTotal++
      if (row.routingPassed) mv.routingPassed++
    }
    mv.wallSecSum += wall
    mv.stepsSum += steps
    mv.toolsSum += tools
    mv.peakCtxMax = Math.max(mv.peakCtxMax, Number(row.peakCtx ?? 0) || 0)
    if (cost !== null) { mv.costUsdSum += cost; mv.costCnySum += costCny; mv.costKnown++ }
    if (tok.output > 0 && wall > 0) { mv.speedOutSum += tok.output; mv.speedSecSum += wall }
    mv.tokens.input += tok.input
    mv.tokens.cacheRead += tok.cacheRead
    mv.tokens.cacheWrite += tok.cacheWrite
    mv.tokens.output += tok.output
    mv.tokens.total += tok.total

    if (!byCase.has(row.caseId)) {
      byCase.set(row.caseId, {
        caseId: row.caseId, title: meta?.title ?? row.caseId, category,
        categoryName: categoryNames.get(category) ?? category,
        suite: row.suite ?? meta?.suite ?? 'spectre', tier: row.tierLevel ?? meta?.tier ?? 'T2',
        targetSkill: meta?.targetSkill ?? null,
        maxWallSec: meta?.breakers?.maxWallSec ?? null,
        total: 0, passed: 0, wallSecSum: 0, tokensTotalSum: 0, stepsSum: 0, costUsdSum: 0,
      })
    }
    const cs = byCase.get(row.caseId)
    cs.total++
    if (passed) cs.passed++
    cs.wallSecSum += wall
    cs.tokensTotalSum += tok.total
    cs.stepsSum += steps
    if (cost !== null) cs.costUsdSum += cost

    if (!byCategory.has(category)) {
      byCategory.set(category, { category, name: categoryNames.get(category) ?? category, total: 0, passed: 0, tokensTotalSum: 0, wallSecSum: 0 })
    }
    const cat = byCategory.get(category)
    cat.total++
    if (passed) cat.passed++
    cat.tokensTotalSum += tok.total
    cat.wallSecSum += wall

    heatmapCells.push({
      trialId: row.trialId ?? null, caseId: row.caseId, caseTitle: meta?.title ?? row.caseId,
      category, model, variant, repeat: row.repeat ?? row.repeatIndex ?? 1,
      status: row.status ?? (passed ? 'PASSED' : 'FAILED'), passed,
      reason: row.reason ?? row.earlyStopReason ?? null, primaryCause: row.primaryCause ?? null,
      diagnosisCode: diag.code, diagnosisLabel: diag.label,
      wallSec: wall, steps, tools, tokensTotal: tok.total, outputTokPerSec,
      peakCtx: Number(row.peakCtx ?? 0) || 0, costUsd: cost, costCny, extraSkills: rowExtraSkills, extraSkillCount: rowExtraSkillCount,
    })
  }

  const promptSum = totalTokens.input + totalTokens.cacheRead + totalTokens.cacheWrite
  const rawLeaderboard = [...byModelVariant.values()].map(mv => {
    const eligible = Math.max(1, mv.total - mv.blocked)
    const pSum = mv.tokens.input + mv.tokens.cacheRead + mv.tokens.cacheWrite
    const cacheHitRate = pSum > 0 ? mv.tokens.cacheRead / pSum : null
    const avgWallSec = mv.wallSecSum / mv.total
    const pricingComplete = mv.total > 0 && mv.costKnown === mv.total
    const costIncomplete = mv.costKnown > 0 && mv.costKnown < mv.total
    const avgCostUsd = mv.costKnown ? mv.costUsdSum / mv.costKnown : null
    const avgCostCny = mv.costKnown ? mv.costCnySum / mv.costKnown : null
    const costPerPassUsd = pricingComplete && mv.passed > 0 ? mv.costUsdSum / mv.passed : null
    const costPerPassCny = pricingComplete && mv.passed > 0 ? mv.costCnySum / mv.passed : null
    const effectiveCostPerPassCny = pricingComplete && mv.passed > 0
      ? (mv.costCnySum + (mv.wallSecSum / 60) * engineerWaitRateCnyPerMin) / mv.passed
      : null
    return {
      key: mv.key, model: mv.model, variant: mv.variant, tier: mv.tier,
      total: mv.total, passed: mv.passed, blocked: mv.blocked, earlyStops: mv.earlyStops,
      passRate: mv.passed / eligible,
      tracks: {
        execution: mv.executionPassed / mv.total,
        outcome: mv.outcomePassed / mv.total,
        safety: mv.safetyPassed / mv.total,
        routing: mv.routingTotal ? mv.routingPassed / mv.routingTotal : null,
      },
      totalWallSec: mv.wallSecSum,
      avgWallSec,
      avgSteps: mv.stepsSum / mv.total,
      avgTools: mv.toolsSum / mv.total,
      avgTokens: mv.tokens.total / mv.total,
      totalTokens: mv.tokens.total,
      cacheHitRate,
      avgTokPerSec: mv.speedSecSum > 0 ? Number((mv.speedOutSum / mv.speedSecSum).toFixed(1)) : null,
      tokenBreakdown: { ...mv.tokens, cacheHitRate },
      peakCtxMax: mv.peakCtxMax,
      costKnown: mv.costKnown,
      pricingComplete,
      costIncomplete,
      totalCostUsd: mv.costKnown ? mv.costUsdSum : null,
      totalCostCny: mv.costKnown ? mv.costCnySum : null,
      avgCostUsd,
      avgCostCny,
      costPerPassUsd,
      costPerPassCny,
      effectiveCostPerPassCny,
      agentFom: null,
    }
  })

  const fomRefCandidates = rawLeaderboard.filter(r => r.passed > 0 && r.pricingComplete && r.avgCostUsd !== null && r.avgCostUsd > 0 && r.avgWallSec > 0)
  const fomPool = fomRefCandidates.length
    ? fomRefCandidates
    : rawLeaderboard.filter(r => r.avgCostUsd !== null && r.avgCostUsd > 0 && r.avgWallSec > 0)
  const refCostUsd = median(fomPool.map(r => r.avgCostUsd))
  const refWallSec = median(fomPool.map(r => r.avgWallSec))

  const leaderboard = rawLeaderboard.map(item => {
    let agentFom = null
    if (item.passRate <= 0) {
      agentFom = 0
    } else if (item.pricingComplete && refCostUsd && refWallSec && item.avgCostUsd && item.avgCostUsd > 0 && item.avgWallSec > 0) {
      const denom = Math.sqrt((item.avgCostUsd / refCostUsd) * (item.avgWallSec / refWallSec))
      agentFom = denom > 0 ? Number((item.passRate / denom).toFixed(3)) : null
    }
    return { ...item, agentFom }
  }).sort((a, b) => b.passRate - a.passRate || (b.agentFom ?? -1) - (a.agentFom ?? -1) || a.avgTokens - b.avgTokens)

  const caseBreakdown = [...byCase.values()].map(cs => ({
    ...cs,
    passRate: cs.total ? cs.passed / cs.total : 0,
    avgWallSec: cs.total ? cs.wallSecSum / cs.total : 0,
    avgTokens: cs.total ? cs.tokensTotalSum / cs.total : 0,
    avgSteps: cs.total ? cs.stepsSum / cs.total : 0,
  }))

  const categoryBreakdown = [...byCategory.values()].map(cat => ({
    ...cat,
    passRate: cat.total ? cat.passed / cat.total : 0,
    avgTokens: cat.total ? cat.tokensTotalSum / cat.total : 0,
    avgWallSec: cat.total ? cat.wallSecSum / cat.total : 0,
  }))

  return {
    runId: run.runId,
    ...runMeta,
    mode: run.mode,
    status: run.status,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    sha: run.sha ?? run.gitSha ?? null,
    overview: {
      totalTrials: results.length, passed: passedCount, failed: failedCount,
      earlyStopped: earlyStoppedCount, blocked: blockedCount,
      passRate: (results.length - blockedCount) > 0 ? passedCount / (results.length - blockedCount) : 0,
      avgWallSec: results.length ? totalWallSec / results.length : 0,
      totalWallSec,
      avgSteps: results.length ? totalSteps / results.length : 0,
      totalTools, totalExtraSkills,
      avgTokPerSec: speedSecSum > 0 ? Number((speedOutSum / speedSecSum).toFixed(1)) : null,
      totalTokens: { ...totalTokens, cacheHitRate: promptSum > 0 ? totalTokens.cacheRead / promptSum : null },
      costKnown,
      pricingComplete: results.length > 0 && costKnown === results.length,
      totalCostUsd: costKnown ? totalCostUsd : null,
      totalCostCny: costKnown ? totalCostCny : null,
      avgCostUsd: costKnown ? totalCostUsd / costKnown : null,
      avgCostCny: costKnown ? totalCostCny / costKnown : null,
      costPerPassUsd: costKnown === results.length && passedCount > 0 ? totalCostUsd / passedCount : null,
      costPerPassCny: costKnown === results.length && passedCount > 0 ? totalCostCny / passedCount : null,
    },
    efficiencyBaseline: {
      refCostUsd,
      refWallSec,
      usdToCny,
      engineerWaitRateCnyPerMin,
    },
    leaderboard,
    pareto: leaderboard.map(item => ({
      key: item.key,
      label: item.variant === 'with_skill' ? shortModelLabel(item.model) : `${shortModelLabel(item.model)} (${item.variant})`,
      model: item.model, variant: item.variant, tier: item.tier,
      passRate: item.passRate, avgTokens: item.avgTokens, avgWallSec: item.avgWallSec,
      avgSteps: item.avgSteps, cacheHitRate: item.cacheHitRate,
      avgTokPerSec: item.avgTokPerSec, avgCostUsd: item.avgCostUsd, avgCostCny: item.avgCostCny,
      costPerPassUsd: item.costPerPassUsd, costPerPassCny: item.costPerPassCny,
      agentFom: item.agentFom, effectiveCostPerPassCny: item.effectiveCostPerPassCny,
      totalTrials: item.total,
    })),
    caseBreakdown, categoryBreakdown,
    heatmap: {
      models: [...new Set(leaderboard.map(l => l.key))].map(k => {
        const found = leaderboard.find(l => l.key === k)
        return { key: k, model: found.model, variant: found.variant }
      }),
      cases: caseBreakdown.map(c => ({ caseId: c.caseId, title: c.title, category: c.category, categoryName: c.categoryName })),
      cells: heatmapCells,
    },
    toolUsage: [...toolCounts.entries()].map(([name, count]) => ({ name, label: TOOL_LABELS[name] ?? name, count })).sort((a, b) => b.count - a.count),
    skillUsage: [...skillCounts.entries()].map(([skill, count]) => ({ skill, count })).sort((a, b) => b.count - a.count),
    commandUsage: [...commandTotals.entries()].map(([program, count]) => ({ program, count })).sort((a, b) => b.count - a.count).slice(0, 20),
    causeBreakdown: [...causeCounts.entries()].map(([cause, count]) => ({ cause, count })).sort((a, b) => b.count - a.count),
    diagnosisBreakdown: [...diagnosisCounts.values()].sort((a, b) => b.count - a.count),
    trialDiagnostics: Object.fromEntries(trialDiagnostics),
    skillDiagnostics: run.summary?.skillDiagnostics ?? [],
    kpis: run.summary?.kpis ?? null,
  }
}
