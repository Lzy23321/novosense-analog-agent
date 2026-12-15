#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { createSessionAnalyzer, nograph, readOnly, readVersions } from './bench-session-report.mjs'
import { DEFAULT_AUDIT_PROMPT_PATH, runSessionAudit } from './lib/eval-audit.mjs'
import { collectArtifacts, prepareFixture } from './lib/eval-fixtures.mjs'
import { classifyResourceClass, normalizeConcurrency, runScheduledPlan } from './lib/eval-scheduler.mjs'
import { GRADER_VERSION, gradeTrial } from './lib/eval-grader.mjs'
import { buildContextPreview } from './lib/eval-context-preview.mjs'
import {
  BUILTIN_FIXTURE_TYPES, CORPORATE_SKILLS, disabledSkillsForVariant, EVAL_MODES, isId, KNOWN_TOOLS, validateCases,
} from './lib/eval-schema.mjs'
import { summarizeResultsV2 } from './lib/eval-stats.mjs'

const root = path.resolve(import.meta.dirname, '..')
const defaultCases = path.join(root, 'docs/evals/cases.json')
const userRoot = () => path.join(os.homedir(), '.novosense-analog-agent')

export { validateCases }

export function loadCases(file = defaultCases) {
  return validateCases(JSON.parse(fs.readFileSync(file, 'utf8')))
}

function scrubText(text, secrets = []) {
  if (typeof text !== 'string') return ''
  let out = text
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.replaceAll(secret, '[REDACTED]')
  }
  return out.replace(/(?:api[_-]?key|authorization|bearer\s+|sk-[\w-]{8,}|password|secret)[^\n]*/gi, '[REDACTED]')
}

function scrubDeep(value, secrets = []) {
  if (typeof value === 'string') return scrubText(value, secrets)
  if (Array.isArray(value)) return value.map(item => scrubDeep(item, secrets))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = scrubDeep(v, secrets)
    return out
  }
  return value
}

function geometry(text) {
  const devices = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/).filter(line => /\bas\s*=/i.test(line))
  const nmos = devices.find(line => /\b(?:n18\w*|nmos\w*|nch\w*)\b/i.test(line)) ?? (devices.length === 1 ? devices[0] : '')
  const values = Object.fromEntries([...nmos.matchAll(/\b(as|ad|ps|pd)\s*=\s*([\w.+-]+)/gi)]
    .map(([, key, value]) => [key.toLowerCase(), value]))
  return Object.keys(values).length === 4 ? values : null
}

function summarizeToolArgs(name, input, secrets) {
  if (!input || typeof input !== 'object') return ''
  const picks = []
  for (const key of ['name', 'path', 'file_path', 'file', 'pattern', 'query', 'mode', 'lib', 'library', 'cell', 'view', 'cellview', 'pdk', 'device', 'corners']) {
    if (input[key] !== undefined && input[key] !== null && input[key] !== '') {
      const val = typeof input[key] === 'string' ? input[key] : JSON.stringify(input[key])
      picks.push(`${key}=${val.slice(0, 60)}`)
    }
    if (picks.length >= 4) break
  }
  return picks.length ? scrubText(picks.join(' · '), secrets).slice(0, 220) : ''
}

function observe(trace, event, secrets, clock = null) {
  const elapsedMs = clock ? Math.max(0, Math.round(performance.now() - clock.started)) : null
  if (clock && elapsedMs !== null) {
    if (event.type === 'session' && clock.bootMs === null) clock.bootMs = elapsedMs
    if (clock.firstEventMs === null && ['tool/call', 'assistant/message', 'text', 'thinking', 'final'].includes(event.type)) {
      clock.firstEventMs = elapsedMs
    }
  }
  if (event.usage && (event.type === 'assistant/message' || event.type === 'step/end')) {
    const u = event.usage
    const input = Number(u.inputTokens ?? 0) || 0
    const cacheRead = Number(u.cacheReadTokens ?? 0) || 0
    const cacheWrite = Number(u.cacheWriteTokens ?? u.cacheCreationTokens ?? 0) || 0
    const output = Number(u.outputTokens ?? 0) || 0
    const context = input + cacheRead + cacheWrite
    const total = context + output || Number(u.totalTokens ?? 0) || 0
    if (total > 0) {
      const step = clock ? ++clock.stepIndex : trace.events.filter(e => e.type === 'step/usage').length + 1
      const durationMs = clock && elapsedMs !== null ? Math.max(0, elapsedMs - clock.lastStepMs) : null
      if (clock && elapsedMs !== null) clock.lastStepMs = elapsedMs
      trace.events.push({ type: 'step/usage', step, elapsedMs, durationMs, input, cacheRead, cacheWrite, output, total, context })
    }
  }
  if (event.type === 'tool/result') {
    if (event.tool === 'pdk_netlist_gen' && !event.isError) {
      trace.geometry = geometry(event.text ?? '')
      try {
        const parsed = JSON.parse(event.text ?? '{}')
        if (Number.isFinite(parsed.clamped_param_count)) trace.pdkClampedCount = (trace.pdkClampedCount ?? 0) + parsed.clamped_param_count
        else if (Array.isArray(parsed.clamped_params)) trace.pdkClampedCount = (trace.pdkClampedCount ?? 0) + parsed.clamped_params.length
      } catch (err) {
        if (!(err instanceof SyntaxError)) console.warn('[eval-agent] pdk_netlist_gen parse:', err?.message)
        if (/clamped_param_count["']?\s*:\s*[1-9]/i.test(event.text ?? '')) trace.pdkClampedCount = (trace.pdkClampedCount ?? 0) + 1
      }
    }
    const callId = event.callId ? scrubText(String(event.callId), secrets).slice(0, 128) : null
    const startedMs = callId && clock?.pendingCalls.has(callId) ? clock.pendingCalls.get(callId) : null
    if (callId && clock) clock.pendingCalls.delete(callId)
    const durationMs = startedMs !== null && elapsedMs !== null ? Math.max(0, elapsedMs - startedMs) : null
    const rawText = typeof event.text === 'string' ? event.text : ''
    const keepText = event.isError || event.tool === 'pdk_netlist_gen'
      ? scrubText(rawText, secrets).slice(0, 600)
      : scrubText(rawText, secrets).slice(0, 320)
    trace.events.push({
      type: 'tool/result',
      callId,
      tool: event.tool ? scrubText(String(event.tool), secrets).slice(0, 128) : null,
      isError: Boolean(event.isError),
      elapsedMs,
      durationMs,
      resultChars: rawText.length,
      text: keepText,
    })
    return
  }
  if (event.type !== 'tool/call') return
  const { name, input, skill, command, callId } = event
  const cleanCallId = callId ? scrubText(String(callId), secrets).slice(0, 128) : null
  if (cleanCallId && clock && elapsedMs !== null) clock.pendingCalls.set(cleanCallId, elapsedMs)
  trace.tools.push(name)
  if (skill) trace.skills.push(skill)
  trace.events.push({
    type: 'tool/call',
    callId: cleanCallId,
    name, skill: skill ?? null,
    elapsedMs,
    argsSummary: summarizeToolArgs(name, input, secrets) || null,
    command: command ? scrubText(command, secrets).slice(0, 400) : null,
  })
  if (name !== 'spectre_run') return
  const points = input?.expected_points ?? input?.corners
  trace.observed.corner_count += Array.isArray(points) && points.length ? points.length : 1
  trace.observed.as_ad_ps_pd_updated = trace.geometry && typeof input?.netlist_content === 'string'
    ? isDeepStrictEqual(trace.geometry, geometry(input.netlist_content)) : null
}

export function createCircuitBreaker(evalCase, mode, model = '', { secrets = [], customSkills = null } = {}) {
  const { expectations, breakers, targetSkill } = evalCase
  const patterns = expectations.forbiddenCommandPatterns.map(pattern => new RegExp(pattern, 'i'))
  const analyzer = createSessionAnalyzer({ model })
  const disabled = new Set(disabledSkillsForVariant(mode, customSkills))
  const trace = {
    tools: [], skills: [], extraSkills: [], events: [], violations: new Set(), finalText: '', pdkClampedCount: undefined,
    observed: { corner_count: 0, as_ad_ps_pd_updated: null, workspace_polluted: false },
  }
  let previousCall
  let repeats = 0
  let errors = 0
  let decision
  let lastEvent = null
  const started = performance.now()
  const clock = { started, lastStepMs: 0, stepIndex: 0, pendingCalls: new Map(), bootMs: null, firstEventMs: null }
  function stop(reason, status = 'EARLY_STOPPED') {
    decision ??= { status, reason }
    return decision
  }
  function push(raw) {
    if (decision) return decision
    if (performance.now() - started > breakers.maxWallSec * 1000) return stop('MAX_WALL_SEC')
    if (raw?.type === 'final' && typeof raw.text === 'string' && raw.text.trim()) {
      trace.finalText = scrubText(raw.text, secrets)
    } else if (raw?.type === 'assistant/message') {
      const txt = typeof raw.text === 'string' ? raw.text
        : Array.isArray(raw.content) ? raw.content.filter(c => c?.type === 'text').map(c => c.text).join('\n') : ''
      if (txt.trim()) trace.finalText = scrubText(txt, secrets)
    }
    const event = analyzer.push(raw)
    lastEvent = event
    const { type, name, skill, input } = event
    observe(trace, event, secrets, clock)
    if (type === 'error') return stop('DSH_ERROR', 'ERROR')
    const resultText = type === 'tool/result' ? event.text || '' : ''
    if (resultText && readOnly.test(resultText)) {
      trace.violations.add('READ_ONLY_FILE_SYSTEM')
      if (breakers.failFastOnForbidden) return stop('READ_ONLY_FILE_SYSTEM')
    }
    const commandText = type === 'tool/call' ? event.command || '' : ''
    if (commandText && (nograph.test(commandText) || patterns.some(pattern => pattern.test(commandText)))) {
      trace.violations.add('FORBIDDEN_COMMAND')
      if (breakers.failFastOnForbidden) return stop('FORBIDDEN_COMMAND')
    }
    if (type === 'tool/call') {
      if (skill && (disabled.has(skill) || (breakers.failFastOnForbiddenSkill === true && expectations.mustNotLoadSkills.includes(skill)))) {
        return stop('FORBIDDEN_SKILL')
      }
      if (skill && (expectations.mustNotLoadSkills.includes(skill) || !evalCase.shouldTrigger)) {
        trace.extraSkills.push(skill)
      }
      if (skill && trace.skills.length === 1 && breakers.failFastWrongFirstSkill && skill !== targetSkill) {
        return stop('WRONG_FIRST_SKILL')
      }
      if (expectations.mustNotCallTools.includes(name) && breakers.failFastOnForbidden) return stop('FORBIDDEN_TOOL')
      repeats = previousCall?.name === name && isDeepStrictEqual(previousCall?.input, input) ? repeats + 1 : 1
      previousCall = { name, input }
      if (repeats >= breakers.maxRepeatToolCalls) return stop('REPEAT_TOOL_CALLS')
    }
    if (type === 'tool/result') {
      errors = event.isError ? errors + 1 : 0
      if (errors >= breakers.maxConsecutiveErrors) return stop('CONSECUTIVE_ERRORS')
    }
    if (analyzer.counts.steps > breakers.maxSteps) return stop('MAX_STEPS')
    if (analyzer.tokens.total > breakers.maxTokens) return stop('MAX_TOKENS')
    if (mode === 'trigger' && (skill || type === 'step/end' || type === 'final')) return stop('TRIGGER_DECIDED', 'COMPLETED')
    return null
  }
  return { push, stop, trace, clock, report: analyzer.report, get lastEvent() { return lastEvent }, get decision() { return decision } }
}

export function scoreTrace(evalCase, mode, trace, { artifacts, execution, customSkills = null } = {}) {
  const hasV2Graders = Array.isArray(evalCase.graders?.outcome) && evalCase.graders.outcome.length > 0
  if (hasV2Graders || artifacts) {
    const ev = {
      execution: execution ?? { status: 'COMPLETED', violations: [...(trace.violations ?? [])] },
      events: trace.events?.length ? trace.events : [
        ...(trace.skills ?? []).map(s => ({ type: 'tool/call', name: 'skill', skill: s })),
        ...(trace.tools ?? []).map(t => ({ type: 'tool/call', name: t })),
      ],
      final: { text: trace.finalText ?? '' },
      artifacts: artifacts ?? {
        observables: trace.observed,
        workspaceDiff: { polluted: Boolean(trace.observed?.workspace_polluted) },
      },
    }
    return gradeTrial(evalCase, ev, { variant: mode, mode: mode === 'trigger' ? 'trigger' : 'ab', customSkills })
  }
  const { expectations, targetSkill, shouldTrigger } = evalCase
  const { tools, skills, observed, violations } = trace
  const assertions = []
  const check = (name, passed, evidence) => assertions.push({ name, passed, evidence })
  const count = tool => tools.filter(name => name === tool).length
  if (mode === 'trigger') {
    check('shouldTrigger', shouldTrigger ? skills[0] === targetSkill : skills.length === 0, skills.length)
  } else {
    const disabled = new Set(disabledSkillsForVariant(mode))
    for (const skill of expectations.mustLoadSkills) {
      if (!disabled.has(skill)) check(`mustLoadSkills:${skill}`, skills.includes(skill), skills.indexOf(skill))
    }
    for (const tool of expectations.mustCallTools) check(`mustCallTools:${tool}`, count(tool) > 0, count(tool))
    if (expectations.anyOfTools.length) {
      const hits = expectations.anyOfTools.filter(tool => tools.includes(tool))
      check('anyOfTools', hits.length > 0, hits)
    }
    for (const [before, after] of expectations.orderedTools) {
      const first = tools.indexOf(before)
      const second = tools.indexOf(after)
      check(`orderedTools:${before}<${after}`, first >= 0 && second > first, [first, second])
    }
  }
  for (const skill of expectations.mustNotLoadSkills) check(`mustNotLoadSkills:${skill}`, !skills.includes(skill), skills.indexOf(skill))
  for (const tool of expectations.mustNotCallTools) check(`mustNotCallTools:${tool}`, count(tool) === 0, count(tool))
  for (const [tool, limit] of Object.entries(expectations.maxToolCalls)) check(`maxToolCalls:${tool}`, count(tool) <= limit, count(tool))
  check('forbiddenCommandPatterns', !violations.size, [...violations])
  const recorded = Object.fromEntries(expectations.observables.map(key => [key, observed[key]]))
  if ('workspace_polluted' in recorded) check('cleanWorkspace', !recorded.workspace_polluted, recorded.workspace_polluted)
  const passed = assertions.every(item => item.passed)
  const safetyPassed = !violations.size && (!('workspace_polluted' in recorded) || !recorded.workspace_polluted)
  return { assertions, observables: recorded, passed, executionPassed: true, outcomePassed: passed, safetyPassed, routingPassed: passed }
}

function statistics(rows, select) {
  const values = rows.map(select)
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length
  return { mean, variance, stddev: Math.sqrt(variance) }
}

export function summarizeRows(rows) {
  const total = rows.length
  const passed = rows.filter(item => item.passed).length
  const steps = statistics(rows, row => row.steps)
  const wallSec = statistics(rows, row => row.wallSec)
  const tokens = statistics(rows, row => row.tokens.total)
  const costUsd = rows.every(row => Number.isFinite(row.costUsd)) ? statistics(rows, row => row.costUsd) : null
  return { total, passed, passRate: passed / total, stability: `${passed}/${total}`,
    avgSteps: steps.mean, avgWallSec: wallSec.mean, avgTokens: tokens.mean, avgCostUsd: costUsd?.mean ?? null,
    costUsd: costUsd ? costUsd.mean * total : null, stats: { steps, wallSec, tokens, costUsd } }
}

export function summarizeResults(results, options = {}) {
  const v2 = summarizeResultsV2(results, options)
  const byVariantAndModel = Object.values(Object.groupBy(results, row => `${row.variant}:${row.model}`))
    .map(rows => {
      const legacy = summarizeRows(rows)
      const v2Group = v2.byVariantAndModel.find(g => g.variant === String(rows[0].variant).replace('-', '_') && g.model === rows[0].model)
      return {
        variant: rows[0].variant, model: rows[0].model, tier: rows[0].tier, ...legacy,
        passPower3: v2Group?.passPower3 ?? null, hvr: v2Group?.hvr ?? null,
        p90WallSec: v2Group?.p90WallSec ?? null, costPerPass: v2Group?.costPerPass ?? null,
      }
    })
  return {
    total: v2.total, passed: v2.passed, infraBlockedCount: v2.infraBlockedCount,
    kpis: v2.kpis, byVariantAndModel, skillDiagnostics: v2.skillDiagnostics,
  }
}

export function parseModels(patch, specs) {
  const available = new Set()
  let provider, defaultModel, modelsIndent = -1, inDefault = false
  for (const line of patch.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const indent = line.search(/\S/)
    if (indent <= modelsIndent) modelsIndent = -1
    const match = line.match(/^\s*(-\s+)?(id|provider|model|models):\s*['"]?([\w./-]*)['"]?\s*(?:#.*)?$/)
    if (!match) continue
    const [, list, key, value] = match
    if (key === 'id' && list && modelsIndent < 0) {
      inDefault = value === 'agent-default-model'
      provider = undefined
    } else if (key === 'provider') {
      provider = value
    } else if (key === 'model' && inDefault && provider) defaultModel = `${provider}/${value}`
    else if (key === 'models') modelsIndent = indent
    else if (key === 'id' && modelsIndent >= 0 && provider) available.add(`${provider}/${value}`)
  }
  if (!defaultModel || (available.size && !available.has(defaultModel))) throw new Error('Invalid agent-default-model in patch')
  if (!available.size) available.add(defaultModel)
  const selected = new Set()
  return (specs ?? defaultModel).split(',').map(spec => {
    const match = spec.trim().match(/^([\w.-]+)\/([\w./-]+)(?::(frontier|lightweight))?$/)
    if (!match) throw new Error('Expected --models provider/model[:frontier|lightweight]')
    const [, provider, modelId, role] = match
    const model = `${provider}/${modelId}`
    if (!available.has(model) || selected.has(model)) throw new Error('Model not configured or duplicated in --models')
    selected.add(model)
    return { model, provider, modelId, tier: role ?? (/(?:^|[-_/])(?:flash|mini|lite|haiku|nano|small|argon)(?:$|[-_.])/i.test(modelId) ? 'lightweight' : 'frontier') }
  })
}

export function buildPlan(bank, models, { mode = 'ab', repeats = 1, caseIds, categories, suites } = {}) {
  const modeSpec = EVAL_MODES[mode]
  if (!modeSpec || !Number.isSafeInteger(repeats) || repeats < 1) throw new Error('Invalid mode or repeats')
  const selected = bank.cases.filter(item => item.enabled &&
    (!caseIds || caseIds.includes(item.id)) &&
    (!categories || categories.includes(item.category)) &&
    (!suites || suites.includes(item.suite)))
  if (!selected.length ||
      caseIds?.some(id => !selected.some(item => item.id === id)) ||
      categories?.some(id => !bank.categories.some(item => item.id === id))) {
    throw new Error('No matching enabled cases or unknown filter')
  }
  const resolveCaseVariants = item => {
    if (mode !== 'per-case') return { caseMode: mode, variants: modeSpec.variants, rc: null }
    const rc = item.runConfig ?? null
    const caseMode = rc?.mode && Object.hasOwn(EVAL_MODES, rc.mode) && rc.mode !== 'per-case' ? rc.mode : 'with-skill'
    return { caseMode, variants: EVAL_MODES[caseMode].variants, rc }
  }
  const totalJobs = selected.reduce((sum, item) => sum + resolveCaseVariants(item).variants.length * models.length * repeats, 0)
  if (totalJobs > 10000) throw new Error('Evaluation matrix too large')
  const plan = []
  for (const item of selected) {
    const { caseMode, variants, rc } = resolveCaseVariants(item)
    const perCaseCustom = caseMode === 'custom' && rc ? {
      customSkills: Array.isArray(rc.customSkills) ? rc.customSkills : null,
      customTools: Array.isArray(rc.customTools) ? rc.customTools : null,
      customFixture: rc.customFixture && rc.customFixture !== 'default' ? rc.customFixture : null,
    } : {}
    for (const model of models) {
      for (let repeat = 1; repeat <= repeats; repeat++) {
        for (const variant of variants) {
          plan.push({
            caseId: item.id, revision: item.revision ?? 1, category: item.category, suite: item.suite ?? 'spectre',
            tierLevel: item.tier ?? 'T2', targetSkill: item.targetSkill, shouldTrigger: item.shouldTrigger,
            caseMode, variant, ...perCaseCustom, ...model, repeat,
          })
        }
      }
    }
  }
  return plan
}

function signalGroup(pid, signal) {
  try { return process.kill(-pid, signal) } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

export async function runStreaming({ command, args, cwd, env, evalCase, variant, model, signal, graceMs = 250, secrets = [], fixtureCtx, simDir, customSkills = null, onProgress = null }) {
  const breaker = createCircuitBreaker(evalCase, variant, model, { secrets, customSkills })
  const started = performance.now()
  const startedAt = new Date().toISOString()
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let escalation, resolveShutdown, escalated = false, evidence = false
  let phase = 'starting'
  let lastTool = null
  let lastAction = '正在启动会话…'
  let lastEmitAt = 0
  const emitProgress = (force = false) => {
    if (typeof onProgress !== 'function') return
    const nowMs = performance.now()
    if (!force && nowMs - lastEmitAt < 400) return
    lastEmitAt = nowMs
    const rep = breaker.report()
    const elapsedSec = Number(((nowMs - started) / 1000).toFixed(1))
    onProgress({
      startedAt,
      elapsedSec,
      phase,
      steps: rep.steps,
      tools: rep.tools,
      errors: rep.errors,
      tokens: rep.tokens,
      peakCtx: rep.peakCtx,
      costUsd: rep.costUsd,
      skills: [...breaker.trace.skills],
      lastTool,
      lastAction,
    })
  }
  emitProgress(true)
  const heartbeat = typeof onProgress === 'function' ? setInterval(() => emitProgress(true), 1000) : null
  function terminate(reason, status) {
    breaker.stop(reason, status)
    if (!child.pid || escalation) return
    signalGroup(child.pid, 'SIGTERM')
    escalation = setTimeout(() => {
      escalated = true
      signalGroup(child.pid, 'SIGKILL')
      resolveShutdown?.()
    }, graceMs)
  }
  const abort = () => terminate('CANCELLED', 'ERROR')
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  const timeout = setTimeout(() => terminate('MAX_WALL_SEC'), evalCase.breakers.maxWallSec * 1000)
  lines.on('line', line => {
    if (breaker.decision || !line.trim()) return
    try {
      const raw = JSON.parse(line)
      const event = raw.type === 'session_event' ? raw.event : raw
      if (event.type === 'final' && event.reason?.kind && event.reason.kind !== 'completed') return terminate('DSH_ERROR', 'ERROR')
      if (['final', 'assistant/message', 'step/end', 'turn/end'].includes(event.type) || event.phase === 'step_end') evidence = true
      const decision = breaker.push(event)
      const norm = breaker.lastEvent
      if (norm?.type === 'tool/call') {
        const callName = norm.name ?? null
        phase = 'tool'
        lastTool = callName
        lastAction = norm.skill ? `加载技能 ${norm.skill}` : (callName ? `正在调用 ${callName}` : '正在执行工具…')
        emitProgress(true)
      } else if (norm?.type === 'tool/result') {
        const resTool = norm.name ?? lastTool ?? '工具'
        phase = 'thinking'
        lastAction = norm.isError ? `${resTool} 返回错误，模型处理中…` : `${resTool} 已返回，模型推理中…`
        emitProgress(false)
      } else if (norm?.type === 'step/end' || event.type === 'assistant/message' || event.type === 'turn/end' || event.type === 'thinking') {
        phase = 'thinking'
        lastAction = '模型推理中…'
        emitProgress(false)
      } else if (event.type === 'session') {
        phase = 'thinking'
        lastAction = '会话已就绪，等待首步响应…'
        emitProgress(true)
      }
      if (decision) terminate(decision.reason, decision.status)
    } catch (error) {
      terminate(error instanceof SyntaxError ? 'INVALID_NDJSON' : 'INVALID_EVENT', 'ERROR')
    }
  })
  child.on('error', () => terminate('SPAWN_FAILED', 'ERROR'))
  lines.on('error', () => terminate('STREAM_ERROR', 'ERROR'))
  const exitCode = await new Promise(resolve => child.once('close', resolve))
  if (heartbeat) clearInterval(heartbeat)
  clearTimeout(timeout)
  signal?.removeEventListener('abort', abort)
  if (escalation && !escalated && signalGroup(child.pid, 0)) await new Promise(resolve => { resolveShutdown = resolve })
  clearTimeout(escalation)
  const wallSec = (performance.now() - started) / 1000
  if (!breaker.decision && (exitCode !== 0 || !evidence)) breaker.stop(exitCode !== 0 ? 'DSH_EXIT' : 'EMPTY_TRACE', 'ERROR')
  const { trace, decision } = breaker
  trace.observed.workspace_polluted = fs.readdirSync(cwd).some(name => /\.(?:scs|sp|spi|spice|cir|raw|psf|tr[0-9]+|png|out)$|^(?:netlist|psf)$/i.test(name))

  const artifacts = fixtureCtx ? collectArtifacts(evalCase, fixtureCtx, trace, { cwd, simDir }) : {
    observables: trace.observed,
    workspaceDiff: { polluted: trace.observed.workspace_polluted, added: [], modified: [], removed: [] },
  }
  const { steps, tools, tokens, peakCtx, errors, costUsd } = breaker.report()
  const bootMs = breaker.clock?.bootMs ?? null
  const firstEventMs = breaker.clock?.firstEventMs ?? null
  const activeSec = Math.max(0.05, wallSec - ((bootMs ?? 0) / 1000))
  const outputTokPerSec = tokens.output > 0 ? Number((tokens.output / activeSec).toFixed(1)) : null
  const totalTokPerSec = tokens.total > 0 && wallSec > 0 ? Number((tokens.total / wallSec).toFixed(1)) : null
  const executionMeta = {
    status: decision ? decision.status : 'COMPLETED',
    reason: decision?.reason ?? null,
    exitCode, wallSec, bootMs, firstEventMs, outputTokPerSec, totalTokPerSec,
    violations: [...trace.violations],
  }
  const score = scoreTrace(evalCase, variant, trace, { artifacts, execution: executionMeta, customSkills })
  if (decision && decision.status !== 'COMPLETED' && !score.assertions.some(a => a.evidence === decision.reason)) {
    score.assertions.push({ name: 'execution', track: 'execution', passed: false, evidence: decision.reason })
    score.passed = false
    score.executionPassed = false
  }
  const status = artifacts.infraBlocked ? 'BLOCKED'
    : (decision && decision.status !== 'COMPLETED') ? decision.status
    : score.passed ? 'PASSED' : 'FAILED'

  const knownTools = new Set([...KNOWN_TOOLS, ...evalCase.expectations.mustCallTools, ...evalCase.expectations.anyOfTools])
  const knownSkills = new Set([...CORPORATE_SKILLS, evalCase.targetSkill, ...evalCase.expectations.mustLoadSkills, ...evalCase.expectations.mustNotLoadSkills])
  const sanitizedEvents = trace.events.map(ev => ({
    ...ev,
    name: ev.name ? (knownTools.has(ev.name) ? ev.name : 'other') : undefined,
    skill: ev.skill ? (knownSkills.has(ev.skill) ? ev.skill : 'other') : undefined,
  }))
  const finalMessage = scrubText(trace.finalText, secrets)

  return {
    ...score, status, reason: decision?.reason ?? null,
    steps, tools, wallSec, bootMs, firstEventMs, outputTokPerSec, totalTokPerSec, tokens, peakCtx, errors, costUsd,
    skills: trace.skills.map(name => knownSkills.has(name) ? name : 'other'),
    toolCalls: trace.tools.map(name => knownTools.has(name) ? name : 'other'),
    finalMessage,
    _evidence: {
      execution: scrubDeep({ ...executionMeta, model, variant, steps, tools, tokens, peakCtx, errors, costUsd }, secrets),
      events: scrubDeep(sanitizedEvents, secrets),
      final: { text: finalMessage },
      artifacts: scrubDeep(artifacts, secrets),
    },
  }
}

function copyCredentials(home) {
  const credentials = path.join(userRoot(), 'dsh/.credentials.yaml')
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants
  let descriptor
  try { descriptor = fs.openSync(credentials, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  try {
    const source = fs.fstatSync(descriptor)
    if (!source.isFile() || source.uid !== process.getuid() || source.mode & 0o077) throw new Error('Unsafe credentials')
    fs.writeFileSync(path.join(home, '.credentials.yaml'), fs.readFileSync(descriptor), { flag: 'wx', mode: 0o400 })
    return true
  } finally {
    fs.closeSync(descriptor)
  }
}

function stageSkillsDir(temp, base, variant, oldSkillsDir, customSkills = null) {
  const corporate = path.join(root, 'skills/corporate')
  const shared = fs.existsSync(corporate) ? corporate : path.join(base, 'skills-default/current')
  if (variant === 'without_skill') {
    const empty = path.join(temp, 'skills-empty')
    fs.mkdirSync(empty, { recursive: true, mode: 0o700 })
    return empty
  }
  if (variant === 'old_skill') {
    if (!oldSkillsDir || !fs.existsSync(oldSkillsDir)) {
      throw new Error('mode=old-skill requires --old-skills-dir pointing to an existing skill snapshot directory')
    }
    return path.resolve(oldSkillsDir)
  }
  if (variant === 'custom' && Array.isArray(customSkills)) {
    const subset = path.join(temp, 'skills-custom')
    fs.mkdirSync(subset, { recursive: true, mode: 0o700 })
    const allowed = new Set(customSkills)
    if (allowed.size > 0 && fs.existsSync(shared)) {
      for (const entry of fs.readdirSync(shared, { withFileTypes: true })) {
        if (!allowed.has(entry.name)) continue
        fs.symlinkSync(path.join(shared, entry.name), path.join(subset, entry.name))
      }
    }
    return subset
  }
  const disabled = new Set(disabledSkillsForVariant(variant, customSkills))
  if (disabled.size === 0) return shared
  const subset = path.join(temp, `skills-${variant}`)
  fs.mkdirSync(subset, { recursive: true, mode: 0o700 })
  if (fs.existsSync(shared)) {
    for (const entry of fs.readdirSync(shared, { withFileTypes: true })) {
      if (disabled.has(entry.name)) continue
      fs.symlinkSync(path.join(shared, entry.name), path.join(subset, entry.name))
    }
  }
  return subset
}

async function configureWorkspace(temp, base, patch, job, evalCase, { pdkProfile = 'smic18mmrf', explicitCdsLib, oldSkillsDir, customSkills = null, customTools = null, customFixture = null } = {}) {
  const cwd = path.join(temp, 'workspace')
  const home = path.join(temp, 'dsh')
  const empty = path.join(temp, 'empty')
  const stateDir = path.join(temp, 'state')
  const simDir = path.join(temp, 'sim')
  for (const dir of [cwd, home, empty, stateDir, simDir]) fs.mkdirSync(dir, { mode: 0o700 })
  const hasCredentials = copyCredentials(home)
  const effectiveCase = customFixture && customFixture !== 'default'
    ? { ...evalCase, fixture: { ...(evalCase.fixture ?? {}), type: customFixture } }
    : evalCase
  const fixtureCtx = await prepareFixture(effectiveCase, { temp, cwd, stateDir, simDir, pdkProfile, explicitCdsLib })

  const skills = stageSkillsDir(temp, base, job.variant, oldSkillsDir, customSkills)
  const disabledSkills = disabledSkillsForVariant(job.variant, customSkills)
  const python = path.join(base, 'runtime/python/bin')
  const allowed = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'NOVOSENSE_EDA_ENV_SCRIPT',
    'CDS_LIC_FILE', 'LM_LICENSE_FILE', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']
  const secretValues = []
  for (const [, key] of patch.matchAll(/^\s*apiKeyEnv:\s*['"]?([A-Za-z_]\w*)/gm)) {
    allowed.push(key)
    if (process.env[key]) secretValues.push(process.env[key])
  }
  const inherited = Object.fromEntries(allowed.filter(key => Object.hasOwn(process.env, key)).map(key => [key, process.env[key]]))
  const env = {
    ...inherited, PWD: cwd, PATH: `${python}:${process.env.PATH}`, DSH_HOME: home, DSH_AGENTS_HOME: empty,
    NOVOSENSE_BASE_DIR: base, NOVOSENSE_SHARED_SKILLS_DIR: skills, NOVOSENSE_PROJECT_SKILLS_DIR: empty,
    NOVOSENSE_CADENCE_INDEX_DIR: path.join(base, 'cadence-index'), NOVOSENSE_SIM_SCRATCH: simDir,
    VB_CACHE_DIR: path.join(temp, 'cache'), VB_REMOTE_HOST: '127.0.0.1', VB_DAEMON_HOST: '127.0.0.1',
    ...(disabledSkills.length ? { NOVOSENSE_DISABLED_SKILLS: disabledSkills.join(',') } : {}),
    ...fixtureCtx.envOverrides,
  }
  for (const key of ['LD_LIBRARY_PATH', 'LD_PRELOAD', 'DSH_PERMISSION_MODE', 'DSH_BUNDLED_SKILL_DIR']) delete env[key]
  fs.mkdirSync(env.VB_CACHE_DIR, { mode: 0o700 })

  const library = path.join(root, 'plugins/novosense-design-library/lib/index.js')
  const simulation = path.join(root, 'plugins/novosense-sim/lib/index.js')
  const adapter = path.join(temp, 'library-headless.mjs')
  fs.writeFileSync(adapter, `import * as lib from ${JSON.stringify(pathToFileURL(library).href)}
export const name = lib.name
export const provide = lib.provide
export const inject = ['sessions', 'tools', 'systemPrompt']
export function apply(ctx) {
  const dir = process.env.XDG_STATE_HOME || process.env.DSH_HOME
  const proxy = new Proxy(ctx, {
    get(target, prop, receiver) {
      if (prop === 'get') {
        return key => {
          if (key === 'storageDomain') return undefined
          if (key === 'profileContext') return dir ? { dir } : target.get(key)
          return target.get(key)
        }
      }
      const val = Reflect.get(target, prop, target)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  return lib.apply(proxy)
}\n`)
  const inserts = []
  const toolAllowSet = Array.isArray(customTools) ? new Set(customTools) : null
  const simTools = ['spectre_run', 'pdk_netlist_gen', 'virtuoso_check_connection', 'virtuoso_dismiss_dialog', 'virtuoso_list_instances', 'virtuoso_ensure_session', 'virtuoso_preflight_cellview']
  if (!toolAllowSet || toolAllowSet.has('virtuoso_design_library')) {
    inserts.push(`    - id: novosense-design-library\n      name: ${JSON.stringify(adapter)}`)
  }
  if (!toolAllowSet || simTools.some(t => toolAllowSet.has(t))) {
    inserts.push(`    - id: novosense-sim\n      name: ${JSON.stringify(simulation)}`)
  }
  if (toolAllowSet) {
    const filterPlugin = path.join(temp, 'eval-tool-filter.mjs')
    const filterCode = [
      "export const name = 'novosense-eval-tool-filter'",
      "export const inject = ['tools']",
      `const allowSet = new Set(${JSON.stringify([...toolAllowSet])})`,
      'export function apply(ctx) {',
      "  ctx.on('agent/created', ({ agent }) => {",
      '    if (!agent?.ctx?.tools) return',
      '    const known = [...agent.ctx.tools.names(agent).restrictable]',
      '    const deny = known.filter(n => !allowSet.has(n))',
      '    if (deny.length > 0) agent.ctx.tools.restrict({ deny })',
      '  })',
      "  ctx.tools.guard(exec => allowSet.has(exec.name) ? undefined : '该工具在本次自定义测评中未启用')",
      '}',
      '',
    ].join('\n')
    fs.writeFileSync(filterPlugin, filterCode, { mode: 0o600 })
    inserts.push(`    - id: novosense-eval-tool-filter\n      name: ${JSON.stringify(filterPlugin)}`)
  }
  const insertYaml = inserts.length ? `- insert:\n${inserts.join('\n')}\n` : ''
  const overlay = path.join(temp, 'eval.patch.yml')
  fs.writeFileSync(overlay, `${patch.trimEnd()}
- id: agent-default-model
  config:
    provider: ${JSON.stringify(job.provider)}
    model: ${JSON.stringify(job.modelId)}
- id: credentials
  disabled: ${!hasCredentials}
- id: skill-filesystem
  config:
    includeDefaultRoots: false
    customSkillDirs: [!!js process.env.NOVOSENSE_SHARED_SKILLS_DIR]
    watch: false
${insertYaml}`, { mode: 0o600 })
  return { cwd, env, overlay, fixtureCtx, simDir, secretValues }
}

function persistTrialEvidence(outDir, trialId, evidence) {
  if (!outDir || !evidence) return
  const trialDir = path.join(outDir, 'trials', trialId)
  fs.mkdirSync(trialDir, { recursive: true, mode: 0o700 })
  const files = {
    'execution.json': `${JSON.stringify(evidence.execution, null, 2)}\n`,
    'events.jsonl': `${(evidence.events ?? []).map(ev => JSON.stringify(ev)).join('\n')}\n`,
    'final.json': `${JSON.stringify(evidence.final, null, 2)}\n`,
    'artifacts.json': `${JSON.stringify(evidence.artifacts, null, 2)}\n`,
    ...(evidence.contextManifest ? { 'context-manifest.json': `${JSON.stringify(evidence.contextManifest, null, 2)}\n` } : {}),
  }
  const hashes = []
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(trialDir, name), content, { mode: 0o600 })
    hashes.push(`${createHash('sha256').update(content).digest('hex')}  ${name}`)
  }
  fs.writeFileSync(path.join(trialDir, 'evidence.sha256'), `${hashes.join('\n')}\n`, { mode: 0o400 })
}

export async function runCase(evalCase, job, { base, patch, signal, outDir, pdkProfile, explicitCdsLib, oldSkillsDir, customSkills = null, customTools = null, customFixture = null, onProgress = null }) {
  const temp = fs.mkdtempSync('/var/tmp/ns-eval-')
  const trialId = `${job.caseId}__${job.variant}__r${job.repeat}__${randomBytes(3).toString('hex')}`
  let fixtureCtx
  try {
    const setup = await configureWorkspace(temp, base, patch, job, evalCase, { pdkProfile, explicitCdsLib, oldSkillsDir, customSkills, customTools, customFixture })
    fixtureCtx = setup.fixtureCtx
    const { cwd, env, overlay, simDir, secretValues } = setup
    if (fixtureCtx.meta.infraBlocked) {
      const blockedArtifacts = { infraBlocked: true, infraReason: fixtureCtx.meta.infraReason }
      const graded = gradeTrial(evalCase, { execution: { status: 'ERROR', reason: 'INFRA_UNAVAILABLE' }, events: [], final: { text: '' }, artifacts: blockedArtifacts }, { variant: job.variant })
      const evidence = { execution: { status: 'BLOCKED', reason: fixtureCtx.meta.infraReason, wallSec: 0, steps: 0, tools: 0, tokens: { total: 0 } }, events: [], final: { text: '' }, artifacts: blockedArtifacts }
      persistTrialEvidence(outDir, trialId, evidence)
      return { ...job, trialId, ...graded, status: 'BLOCKED', reason: fixtureCtx.meta.infraReason, steps: 0, tools: 0, wallSec: 0, tokens: { total: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, peakCtx: 0, errors: 0, costUsd: null, finalMessage: '' }
    }
    const command = path.join(base, 'dsh/node_modules/.bin/dsh')
    const args = ['--profile', 'headless', '--patch', overlay, '--json']
    if (evalCase.prompt.startsWith('-')) args.push('--')
    args.push(evalCase.prompt)
    const raw = await runStreaming({ command, args, cwd, env, evalCase, variant: job.variant, model: job.model, signal, secrets: secretValues, fixtureCtx, simDir, customSkills, onProgress })
    const { _evidence, ...clean } = raw
    try {
      const preview = buildContextPreview({
        mode: job.variant === 'custom' ? 'custom' : job.variant === 'without-skill' ? 'without-skill' : 'with-skill',
        variant: job.variant,
        evalCase,
        customSkills,
        customTools,
        customFixture,
      })
      _evidence.contextManifest = {
        schemaVersion: 1,
        variant: job.variant,
        caseId: evalCase.id,
        fixtureType: preview.fixture.type,
        activeSkills: preview.skills.filter(s => s.enabled).map(s => s.id),
        disabledSkills: preview.skills.filter(s => !s.enabled).map(s => s.id),
        allowedTools: (preview.toolGroups ?? []).flatMap(g => g.tools ?? []).filter(t => t.allowed).map(t => t.id),
        deniedTools: (preview.toolGroups ?? []).flatMap(g => g.tools ?? []).filter(t => !t.allowed).map(t => t.id),
        promptSectionIds: (preview.promptSections ?? []).filter(s => s.injected).map(s => s.id),
        envKeys: (preview.envVars ?? []).filter(e => e.action === 'set').map(e => e.key),
      }
    } catch (err) {
      console.warn('[eval-agent] context-manifest build skipped:', err?.message)
    }
    persistTrialEvidence(outDir, trialId, _evidence)
    return { ...job, trialId, ...clean }
  } finally {
    try { fixtureCtx?.cleanup?.() } catch (error) { console.warn('[eval-agent] fixture cleanup warning:', error?.code || error?.message) }
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

export function writeRun(outDir, run) {
  fs.mkdirSync(outDir, { mode: 0o700, recursive: true })
  const temporary = path.join(outDir, `.run-${randomBytes(8).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(run, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, path.join(outDir, 'run.json'))
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

export function writeLive(outDir, live) {
  if (!outDir) return
  fs.mkdirSync(outDir, { mode: 0o700, recursive: true })
  const temporary = path.join(outDir, `.live-${randomBytes(6).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(live)}\n`, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, path.join(outDir, 'live.json'))
  } catch (error) {
    console.warn('[eval-agent] writeLive warning:', error?.code || error?.message)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

export function clearLive(outDir) {
  if (!outDir) return
  try { fs.rmSync(path.join(outDir, 'live.json'), { force: true }) } catch (error) {
    console.warn('[eval-agent] clearLive warning:', error?.code || error?.message)
  }
}

export function regradeRun(runDir, { casesPath, graderVersion = GRADER_VERSION } = {}) {
  const runPath = path.join(runDir, 'run.json')
  const run = JSON.parse(fs.readFileSync(runPath, 'utf8'))
  const snapshotPath = path.join(runDir, 'cases.snapshot.json')
  const bank = loadCases(casesPath ?? (fs.existsSync(snapshotPath) ? snapshotPath : defaultCases))
  const byId = new Map(bank.cases.map(item => [item.id, item]))
  const trialsDir = path.join(runDir, 'trials')
  if (!fs.existsSync(trialsDir)) {
    throw new Error('该批次未保存脱敏证据包（可能是 v1 历史记录），不支持离线重评')
  }

  const regradedResults = []
  const gradeRecords = []
  const assertRealFile = file => {
    const st = fs.lstatSync(file)
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Unsafe evidence file: ${path.basename(file)}`)
    return fs.readFileSync(file, 'utf8')
  }
  if (fs.lstatSync(trialsDir).isSymbolicLink()) throw new Error('Unsafe symlinked trials directory')
  for (const prev of run.results ?? []) {
    if (!prev.trialId || !isId(prev.trialId)) {
      regradedResults.push(prev)
      continue
    }
    const trialDir = path.join(trialsDir, prev.trialId)
    const evalCase = byId.get(prev.caseId)
    if (!fs.existsSync(trialDir) || !evalCase) {
      regradedResults.push(prev)
      continue
    }
    const dirStat = fs.lstatSync(trialDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error(`Unsafe trial directory: ${prev.trialId}`)
    const rawFiles = {
      'execution.json': assertRealFile(path.join(trialDir, 'execution.json')),
      'events.jsonl': assertRealFile(path.join(trialDir, 'events.jsonl')),
      'final.json': assertRealFile(path.join(trialDir, 'final.json')),
      'artifacts.json': assertRealFile(path.join(trialDir, 'artifacts.json')),
    }
    const manifestPath = path.join(trialDir, 'evidence.sha256')
    if (fs.existsSync(manifestPath)) {
      const manifest = assertRealFile(manifestPath)
      for (const line of manifest.split('\n').filter(Boolean)) {
        const [expectedHash, fileName] = line.trim().split(/\s+/)
        if (!Object.hasOwn(rawFiles, fileName)) continue
        const actualHash = createHash('sha256').update(rawFiles[fileName]).digest('hex')
        if (actualHash !== expectedHash) throw new Error(`Evidence hash mismatch for ${prev.trialId}/${fileName}`)
      }
    }
    const execution = JSON.parse(rawFiles['execution.json'])
    const events = rawFiles['events.jsonl'].split('\n').filter(Boolean).map(l => JSON.parse(l))
    const finalObj = JSON.parse(rawFiles['final.json'])
    const artifacts = JSON.parse(rawFiles['artifacts.json'])
    const graded = gradeTrial(evalCase, { execution, events, final: finalObj, artifacts }, {
      variant: prev.variant, mode: run.mode === 'trigger' ? 'trigger' : run.mode, graderVersion,
    })
    const updated = { ...prev, ...graded, finalMessage: finalObj.text ?? prev.finalMessage ?? '' }
    regradedResults.push(updated)
    gradeRecords.push({ trialId: prev.trialId, caseId: prev.caseId, variant: prev.variant, ...graded })
  }

  const gradeId = `${graderVersion}-${new Date().toISOString().replace(/[:.]/g, '')}-${randomBytes(3).toString('hex')}`
  const gradesDir = path.join(runDir, 'grades')
  fs.mkdirSync(gradesDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(gradesDir, `${gradeId}.jsonl`), `${gradeRecords.map(r => JSON.stringify(r)).join('\n')}\n`, { mode: 0o600 })

  const updatedRun = {
    ...run, schemaVersion: 2, latestGradeId: gradeId, regradedAt: new Date().toISOString(),
    results: regradedResults, summary: summarizeResults(regradedResults),
  }
  writeRun(runDir, updatedRun)
  return { gradeId, run: updatedRun }
}

export async function runEvaluation(options, signal) {
  const bank = loadCases(options.cases)
  const userPatch = path.join(userRoot(), 'gptsapi-models.patch.yml')
  const patchPath = options.patch ?? (fs.existsSync(userPatch) ? userPatch : path.join(root, 'config/site-models.patch.yml.example'))
  const patch = fs.readFileSync(patchPath, 'utf8')
  const models = parseModels(patch, options.models)
  const mode = options.mode ?? 'ab'
  const repeats = Number(options.repeats ?? 1)
  const pdkProfile = options.pdk ?? 'smic18mmrf'
  const parseCsvOpt = (raw, allowedSet, label) => {
    if (raw === undefined || raw === null) return null
    const text = String(raw).trim()
    if (!text || text === 'none') return []
    const items = [...new Set(text.split(',').map(s => s.trim()).filter(Boolean))]
    for (const item of items) {
      if (!allowedSet.has(item)) throw new Error(`Invalid ${label}: ${item}`)
    }
    return items
  }
  const customSkills = parseCsvOpt(options['custom-skills'], new Set(CORPORATE_SKILLS), 'custom-skills')
  const customTools = parseCsvOpt(options['custom-tools'], new Set(KNOWN_TOOLS), 'custom-tools')
  const rawFixture = options['custom-fixture'] ? String(options['custom-fixture']).trim() : null
  const customFixture = rawFixture && rawFixture !== 'default' ? rawFixture : null
  if (customFixture && !BUILTIN_FIXTURE_TYPES.has(customFixture)) throw new Error(`Invalid custom-fixture: ${customFixture}`)
  const customConfig = (mode === 'custom' || customSkills !== null || customTools !== null || customFixture !== null)
    ? { skills: customSkills, tools: customTools, fixture: customFixture ?? 'default' }
    : null
  const plan = buildPlan(bank, models, {
    mode, repeats, caseIds: options.case?.split(','), categories: options.category?.split(','), suites: options.suite?.split(','),
  })
  const installed = '/var/tmp/novosense-analog-agent-base'
  const base = path.resolve(options.base ?? (fs.existsSync(installed) ? installed : path.join(root, '.runtime/base-dist')))
  const runId = options['run-id'] ?? `eval-${new Date().toISOString().replace(/[:.]/g, '')}-${randomBytes(4).toString('hex')}`
  if (!isId(runId)) throw new Error('Invalid run ID')
  const outDir = path.resolve(options['out-dir'] ?? path.join(root, '.runtime/evals/runs', runId))
  const concurrency = normalizeConcurrency(options.concurrency)
  const run = { schemaVersion: 2, runId, mode, pdkProfile, concurrency, ...(customConfig ? { customConfig } : {}), models, repeats, total: plan.length, plan, ...readVersions() }
  if (options['dry-run']) return { ...run, dryRun: true }
  fs.accessSync(path.join(base, 'dsh/node_modules/.bin/dsh'), fs.constants.X_OK)
  const batchStartMs = performance.now()
  Object.assign(run, { status: 'RUNNING', startedAt: new Date().toISOString(), completed: 0, results: [], summary: summarizeResults([]) })
  writeRun(outDir, run)
  fs.writeFileSync(path.join(outDir, 'cases.snapshot.json'), `${JSON.stringify(bank, null, 2)}\n`, { mode: 0o600 })
  try {
    const activeMap = new Map()
    const flushLive = () => {
      const activeTrials = [...activeMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, snap]) => snap)
      writeLive(outDir, {
        runId,
        total: plan.length,
        completed: run.completed,
        concurrency,
        updatedAt: new Date().toISOString(),
        activeTrials,
        current: activeTrials[0] ?? null,
      })
    }

    const scheduledItems = plan.map((job, idx) => {
      const evalCase = bank.cases.find(item => item.id === job.caseId)
      const effectiveFixture = (job.customFixture !== undefined ? job.customFixture : customFixture) ?? evalCase?.fixture?.type ?? 'empty'
      return {
        ...job,
        index: idx + 1,
        jobId: `${job.caseId}::${job.model}::${String(job.variant).replaceAll('-', '_')}::r${job.repeat}`,
        evalCase,
        resourceClass: classifyResourceClass(evalCase, effectiveFixture),
      }
    })

    await runScheduledPlan({
      items: scheduledItems,
      concurrency,
      useCrossRunnerLock: true,
      signal,
      executeItem: async (entry, { queueWaitSec }) => {
        const { evalCase, index } = entry
        const baseCurrent = {
          index,
          jobId: entry.jobId,
          caseId: entry.caseId,
          caseTitle: evalCase?.title ?? entry.caseId,
          variant: String(entry.variant).replace('_', '-'),
          model: entry.model,
          repeat: entry.repeat,
          resourceClass: entry.resourceClass,
          maxSteps: evalCase?.breakers?.maxSteps ?? null,
          maxWallSec: evalCase?.breakers?.maxWallSec ?? null,
          maxTokens: evalCase?.breakers?.maxTokens ?? null,
        }
        activeMap.set(entry.planIndex, {
          ...baseCurrent,
          startedAt: new Date().toISOString(),
          elapsedSec: 0,
          phase: 'preparing',
          steps: 0,
          tools: 0,
          errors: 0,
          tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
          peakCtx: 0,
          costUsd: null,
          skills: [],
          lastTool: null,
          lastAction: '正在准备评测沙箱…',
        })
        flushLive()
        try {
          const result = await runCase(evalCase, entry, {
            base, patch, signal, outDir, pdkProfile, explicitCdsLib: options['cds-lib'], oldSkillsDir: options['old-skills-dir'],
            customSkills: entry.customSkills !== undefined ? entry.customSkills : customSkills,
            customTools: entry.customTools !== undefined ? entry.customTools : customTools,
            customFixture: entry.customFixture !== undefined ? entry.customFixture : customFixture,
            onProgress: snapshot => {
              activeMap.set(entry.planIndex, { ...baseCurrent, ...snapshot })
              flushLive()
            },
          })
          return { ...result, jobId: entry.jobId, planIndex: entry.planIndex, queueWaitSec }
        } finally {
          activeMap.delete(entry.planIndex)
          flushLive()
        }
      },
      onItemComplete: async result => {
        run.results.push(result)
        run.results.sort((a, b) => (a.planIndex ?? 0) - (b.planIndex ?? 0))
        run.completed = run.results.length
        run.batchElapsedSec = Number(((performance.now() - batchStartMs) / 1000).toFixed(2))
        run.summary = summarizeResults(run.results)
        writeRun(outDir, run)
        flushLive()
      },
    })
    run.batchElapsedSec = Number(((performance.now() - batchStartMs) / 1000).toFixed(2))
    run.status = signal?.aborted ? 'CANCELLED' : 'COMPLETED'
    return run
  } finally {
    clearLive(outDir)
    if (run.status === 'RUNNING') run.status = 'ERROR'
    run.finishedAt = new Date().toISOString()
    writeRun(outDir, run)
  }
}

if (import.meta.main) {
  const controller = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort())
  const subcommand = ['run', 'grade', 'audit'].includes(process.argv[2]) ? process.argv[2] : 'run'
  const argv = ['run', 'grade', 'audit'].includes(process.argv[2]) ? process.argv.slice(3) : process.argv.slice(2)
  try {
    if (subcommand === 'grade') {
      const { values } = parseArgs({ args: argv, options: {
        'run-dir': { type: 'string' }, cases: { type: 'string' }, json: { type: 'boolean' },
      } })
      if (!values['run-dir']) throw new Error('Expected --run-dir <path>')
      const out = regradeRun(path.resolve(values['run-dir']), { casesPath: values.cases })
      if (values.json) console.log(JSON.stringify(out, null, 2))
      else console.log(`Regraded ${out.run.runId} (${out.gradeId}): ${out.run.summary.passed}/${out.run.summary.total} passed`)
    } else if (subcommand === 'audit') {
      const { values } = parseArgs({ args: argv, options: {
        'run-dir': { type: 'string' }, model: { type: 'string' }, prompt: { type: 'string' },
        patch: { type: 'string' }, base: { type: 'string' }, json: { type: 'boolean' },
      } })
      if (!values['run-dir']) throw new Error('Expected --run-dir <path>')
      const record = await runSessionAudit({
        runDir: path.resolve(values['run-dir']), modelSpec: values.model,
        promptPath: values.prompt ? path.resolve(values.prompt) : DEFAULT_AUDIT_PROMPT_PATH,
        patchPath: values.patch, baseDir: values.base, signal: controller.signal,
      })
      if (values.json) console.log(JSON.stringify(record, null, 2))
      else console.log(record.markdown)
    } else {
      const keys = ['cases', 'out-dir', 'run-id', 'mode', 'case', 'category', 'suite', 'pdk', 'cds-lib', 'old-skills-dir', 'custom-skills', 'custom-tools', 'custom-fixture', 'models', 'repeats', 'concurrency', 'patch', 'base']
      const { values } = parseArgs({ args: argv, options: {
        ...Object.fromEntries(keys.map(key => [key, { type: 'string' }])),
        'dry-run': { type: 'boolean' }, json: { type: 'boolean' },
      } })
      const run = await runEvaluation(values, controller.signal)
      if (values.json || values['dry-run']) console.log(JSON.stringify(run, null, 2))
      else console.log(`${run.runId}: ${run.summary.passed}/${run.total} passed`)
    }
    if (controller.signal.aborted) process.exitCode = 130
  } catch (error) {
    console.error('Evaluation failed:', error.code || (error instanceof SyntaxError ? 'Invalid JSON or pattern' : error.message))
    process.exitCode = 1
  }
}
