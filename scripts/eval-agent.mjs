#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import fs from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { createSessionAnalyzer, nograph, readOnly, readVersions } from './bench-session-report.mjs'

const root = path.resolve(import.meta.dirname, '..')
const defaultCases = path.join(root, 'docs/evals/cases.json')
const userRoot = () => path.join(os.homedir(), '.novosense-analog-agent')
const identifier = /^[\w][\w.-]{0,127}$/
const isText = value => typeof value === 'string' && value.trim().length > 0
const isId = value => isText(value) && identifier.test(value)
const isList = (value, test = isId) => Array.isArray(value) && value.every(test)
const isObject = value => value && typeof value === 'object' && !Array.isArray(value)
const observables = ['corner_count', 'workspace_polluted', 'as_ad_ps_pd_updated']

export function validateCases(bank) {
  if (bank?.schemaVersion !== 1 || !bank.categories?.length || !bank.cases?.length ||
      !isList(bank.categories, item => isId(item?.id) && isText(item.name)) || !Array.isArray(bank.cases)) {
    throw new Error('Invalid case bank schema')
  }
  const categories = new Set(bank.categories.map(item => item.id))
  if (categories.size !== bank.categories.length) throw new Error('Duplicate category')
  const seen = new Set()
  for (const item of bank.cases) {
    const { id, category, targetSkill, shouldTrigger, expectations, breakers } = item
    if (!isId(id) || seen.has(id) || !categories.has(category) || typeof item.enabled !== 'boolean' ||
        ![item.title, item.prompt, item.description].every(isText) || typeof shouldTrigger !== 'boolean' ||
        (shouldTrigger ? !isId(targetSkill) : targetSkill !== null)) throw new Error('Invalid or duplicate case')
    seen.add(id)
    const lists = ['mustLoadSkills', 'mustNotLoadSkills', 'mustCallTools', 'mustNotCallTools', 'anyOfTools']
    if (!lists.every(key => isList(expectations?.[key])) ||
        !isList(expectations.forbiddenCommandPatterns, isText) ||
        !isList(expectations.orderedTools, pair => isList(pair) && pair.length === 2) ||
        !isList(expectations.observables, key => observables.includes(key)) ||
        !isObject(expectations.maxToolCalls) || !Object.entries(expectations.maxToolCalls).every(
          ([tool, limit]) => isId(tool) && Number.isSafeInteger(limit) && limit >= 0) ||
        expectations.mustLoadSkills.some(skill => expectations.mustNotLoadSkills.includes(skill)) ||
        expectations.mustCallTools.some(tool => expectations.mustNotCallTools.includes(tool))) {
      throw new Error(`Invalid expectations: ${id}`)
    }
    for (const pattern of expectations.forbiddenCommandPatterns) new RegExp(pattern, 'i')
    const limits = ['maxSteps', 'maxTokens', 'maxConsecutiveErrors', 'maxRepeatToolCalls']
    if (!limits.every(key => Number.isSafeInteger(breakers?.[key]) && breakers[key] > 0) ||
        !Number.isFinite(breakers.maxWallSec) || breakers.maxWallSec <= 0 || breakers.maxWallSec > 2147483 ||
        typeof breakers.failFastOnForbidden !== 'boolean' || typeof breakers.failFastWrongFirstSkill !== 'boolean') {
      throw new Error(`Invalid breakers: ${id}`)
    }
  }
  return bank
}

export function loadCases(file = defaultCases) {
  return validateCases(JSON.parse(fs.readFileSync(file, 'utf8')))
}

function geometry(text) {
  const devices = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/).filter(line => /\bas\s*=/i.test(line))
  const nmos = devices.find(line => /\b(?:n18\w*|nmos\w*)\b/i.test(line)) ?? (devices.length === 1 ? devices[0] : '')
  const values = Object.fromEntries([...nmos.matchAll(/\b(as|ad|ps|pd)\s*=\s*([\w.+-]+)/gi)]
    .map(([, key, value]) => [key.toLowerCase(), value]))
  return Object.keys(values).length === 4 ? values : null
}

function observe(trace, event) {
  if (event.type === 'tool/result' && event.tool === 'pdk_netlist_gen' && !event.isError) {
    trace.geometry = geometry(event.text)
  }
  if (event.type !== 'tool/call') return
  const { name, input, skill } = event
  trace.tools.push(name)
  if (skill) trace.skills.push(skill)
  if (name !== 'spectre_run') return
  const points = input?.expected_points ?? input?.corners
  trace.observed.corner_count += Array.isArray(points) && points.length ? points.length : 1
  trace.observed.as_ad_ps_pd_updated = trace.geometry && typeof input?.netlist_content === 'string'
    ? isDeepStrictEqual(trace.geometry, geometry(input.netlist_content)) : null
}

export function createCircuitBreaker(evalCase, mode, model = '') {
  const { expectations, breakers, targetSkill } = evalCase
  const patterns = expectations.forbiddenCommandPatterns.map(pattern => new RegExp(pattern, 'i'))
  const analyzer = createSessionAnalyzer({ model })
  const trace = { tools: [], skills: [], violations: new Set(),
    observed: { corner_count: 0, as_ad_ps_pd_updated: null, workspace_polluted: false } }
  let previousCall
  let repeats = 0
  let errors = 0
  let decision
  const started = performance.now()
  function stop(reason, status = 'EARLY_STOPPED') {
    decision ??= { status, reason }
    return decision
  }
  function push(raw) {
    if (decision) return decision
    if (performance.now() - started > breakers.maxWallSec * 1000) return stop('MAX_WALL_SEC')
    const event = analyzer.push(raw)
    const { type, name, skill, input } = event
    observe(trace, event)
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
      if (skill && (expectations.mustNotLoadSkills.includes(skill) || (mode === 'without_skill' && skill === targetSkill))) {
        return stop('FORBIDDEN_SKILL')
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
  return { push, stop, trace, report: analyzer.report, get decision() { return decision } }
}

export function scoreTrace(evalCase, mode, trace) {
  const { expectations, targetSkill, shouldTrigger } = evalCase
  const { tools, skills, observed, violations } = trace
  const assertions = []
  const check = (name, passed, evidence) => assertions.push({ name, passed, evidence })
  const count = tool => tools.filter(name => name === tool).length
  if (mode === 'trigger') {
    check('shouldTrigger', shouldTrigger ? skills[0] === targetSkill : skills.length === 0, skills.length)
  } else {
    if (mode !== 'without_skill') {
      for (const skill of expectations.mustLoadSkills) check(`mustLoadSkills:${skill}`, skills.includes(skill), skills.indexOf(skill))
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
  return { assertions, observables: recorded, passed: assertions.every(item => item.passed) }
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

function compareTier(rows) {
  const byVariant = Object.groupBy(rows, row => row.variant)
  const withRows = byVariant.with_skill
  const withoutRows = byVariant.without_skill
  if (!withRows?.length || withRows.length !== withoutRows?.length) return null
  const pairKey = row => JSON.stringify([row.caseId, row.model, row.repeat])
  if (!isDeepStrictEqual(withRows.map(pairKey).sort(), withoutRows.map(pairKey).sort())) return null
  const enabled = summarizeRows(withRows)
  const disabled = summarizeRows(withoutRows)
  const passDelta = enabled.passRate - disabled.passRate
  const reduced = key => disabled[key] > 0 && enabled[key] <= disabled[key] * 0.9
  const gain = passDelta > 0 || (passDelta === 0 && (reduced('avgTokens') || reduced('avgWallSec')))
  const overhead = passDelta === 0 && (enabled.avgSteps > disabled.avgSteps || enabled.avgTokens > disabled.avgTokens)
  return { passDelta, gain, overhead, withSkill: enabled, withoutSkill: disabled }
}

export function summarizeResults(results) {
  const byVariantAndModel = Object.values(Object.groupBy(results, row => `${row.variant}:${row.model}`))
    .map(rows => ({ variant: rows[0].variant, model: rows[0].model, tier: rows[0].tier, ...summarizeRows(rows) }))
  const positive = results.filter(row => row.targetSkill && row.variant !== 'trigger')
  const skillDiagnostics = Object.entries(Object.groupBy(positive, row => row.targetSkill)).map(([skill, rows]) => {
    const frontier = compareTier(rows.filter(row => row.tier === 'frontier'))
    const lightweight = compareTier(rows.filter(row => row.tier === 'lightweight'))
    let verdict = 'insufficient_data'
    if (frontier && lightweight && !rows.some(row => row.status === 'ERROR')) {
      if (frontier.gain && lightweight.gain) verdict = 'golden'
      else if (lightweight.gain && frontier.overhead) verdict = 'crutch'
      else if (!frontier.gain && !lightweight.gain) verdict = 'ineffective'
    }
    return { skill, verdict, frontier, lightweight }
  })
  return { total: results.length, passed: results.filter(row => row.passed).length, byVariantAndModel, skillDiagnostics }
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

export function buildPlan(bank, models, { mode = 'ab', repeats = 1, caseIds, categories } = {}) {
  const variants = { ab: ['with_skill', 'without_skill'], 'with-skill': ['with_skill'],
    'without-skill': ['without_skill'], trigger: ['trigger'] }
  if (!Object.hasOwn(variants, mode) || !Number.isSafeInteger(repeats) || repeats < 1) throw new Error('Invalid mode or repeats')
  const selected = bank.cases.filter(item => item.enabled && (!caseIds || caseIds.includes(item.id)) &&
    (!categories || categories.includes(item.category)))
  if (!selected.length || caseIds?.some(id => !selected.some(item => item.id === id)) ||
      categories?.some(id => !bank.categories.some(item => item.id === id))) throw new Error('No matching enabled cases or unknown filter')
  if (selected.length * models.length * repeats * variants[mode].length > 10000) throw new Error('Evaluation matrix too large')
  const plan = []
  for (const item of selected) {
    for (const model of models) {
      for (let repeat = 1; repeat <= repeats; repeat++) {
        for (const variant of variants[mode]) {
          plan.push({ caseId: item.id, category: item.category, targetSkill: item.targetSkill, variant, ...model, repeat })
        }
      }
    }
  }
  return plan
}

function signalGroup(pid, signal) {
  try {
    return process.kill(-pid, signal)
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

export async function runStreaming({ command, args, cwd, env, evalCase, variant, model, signal, graceMs = 250 }) {
  const breaker = createCircuitBreaker(evalCase, variant, model)
  const started = performance.now()
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let escalation, resolveShutdown, escalated = false, evidence = false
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
      if (decision) terminate(decision.reason, decision.status)
    } catch (error) {
      terminate(error instanceof SyntaxError ? 'INVALID_NDJSON' : 'INVALID_EVENT', 'ERROR')
    }
  })
  child.on('error', () => terminate('SPAWN_FAILED', 'ERROR'))
  lines.on('error', () => terminate('STREAM_ERROR', 'ERROR'))
  const exitCode = await new Promise(resolve => child.once('close', resolve))
  clearTimeout(timeout)
  signal?.removeEventListener('abort', abort)
  if (escalation && !escalated && signalGroup(child.pid, 0)) await new Promise(resolve => { resolveShutdown = resolve })
  clearTimeout(escalation)
  const wallSec = (performance.now() - started) / 1000
  if (!breaker.decision && (exitCode !== 0 || !evidence)) breaker.stop(exitCode !== 0 ? 'DSH_EXIT' : 'EMPTY_TRACE', 'ERROR')
  const { trace, decision } = breaker
  trace.observed.workspace_polluted = fs.readdirSync(cwd).some(name => /\.(?:scs|sp|spi|spice|cir|raw|psf|tr[0-9]+|png|out)$|^(?:netlist|psf)$/i.test(name))
  const score = scoreTrace(evalCase, variant, trace)
  const { steps, tools, tokens, peakCtx, errors, costUsd } = breaker.report()
  if (decision && decision.status !== 'COMPLETED') {
    score.assertions.push({ name: 'execution', passed: false, evidence: decision.reason })
    score.passed = false
  }
  const status = decision && decision.status !== 'COMPLETED' ? decision.status : score.passed ? 'PASSED' : 'FAILED'
  const knownTools = new Set(['bash', 'read', 'write', 'edit', 'skill', 'present', 'spectre_run', 'pdk_netlist_gen',
    'virtuoso_check_connection', 'virtuoso_design_library', ...evalCase.expectations.mustCallTools, ...evalCase.expectations.anyOfTools])
  const knownSkills = new Set([evalCase.targetSkill, ...evalCase.expectations.mustLoadSkills, ...evalCase.expectations.mustNotLoadSkills])
  return { ...score, status, reason: decision?.reason ?? null, steps, tools, wallSec, tokens, peakCtx, errors, costUsd,
    skills: trace.skills.map(name => knownSkills.has(name) ? name : 'other'),
    toolCalls: trace.tools.map(name => knownTools.has(name) ? name : 'other') }
}

function copyCredentials(home) {
  const credentials = path.join(userRoot(), 'dsh/.credentials.yaml')
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants
  let descriptor
  try {
    descriptor = fs.openSync(credentials, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch (error) {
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

async function closedBridgePort(attempts = 8) {
  const port = randomInt(26000, 32000)
  const probe = createServer()
  try {
    await new Promise((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', resolve)
    })
  } catch (error) {
    if (error.code === 'EADDRINUSE' && attempts > 1) return closedBridgePort(attempts - 1)
    throw error
  }
  await new Promise(resolve => probe.close(resolve))
  return String(port)
}

async function configureWorkspace(temp, base, patch, job) {
  const cwd = path.join(temp, 'workspace')
  const home = path.join(temp, 'dsh')
  const empty = path.join(temp, 'empty')
  for (const dir of [cwd, home, empty]) fs.mkdirSync(dir, { mode: 0o700 })
  const hasCredentials = copyCredentials(home)
  if (['offline-lookup', 'guard-safety'].includes(job.category)) {
    fs.writeFileSync(path.join(cwd, 'cds.lib'), 'DEFINE 2026_5 ./2026_5\n')
    for (const view of ['schematic', 'symbol']) fs.mkdirSync(path.join(cwd, '2026_5/inverter', view), { recursive: true })
  }
  const corporate = path.join(root, 'skills/corporate')
  const shared = fs.existsSync(corporate) ? corporate : path.join(base, 'skills-default/current')
  const skills = job.variant === 'without_skill' ? empty : shared
  const python = path.join(base, 'runtime/python/bin')
  const allowed = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'NOVOSENSE_EDA_ENV_SCRIPT',
    'CDS_LIC_FILE', 'LM_LICENSE_FILE', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']
  for (const [, key] of patch.matchAll(/^\s*apiKeyEnv:\s*['"]?([A-Za-z_]\w*)/gm)) allowed.push(key)
  const inherited = Object.fromEntries(allowed.filter(key => Object.hasOwn(process.env, key)).map(key => [key, process.env[key]]))
  const port = await closedBridgePort()
  const env = { ...inherited, PWD: cwd, PATH: `${python}:${process.env.PATH}`, DSH_HOME: home, DSH_AGENTS_HOME: empty,
    NOVOSENSE_BASE_DIR: base, NOVOSENSE_SHARED_SKILLS_DIR: skills, NOVOSENSE_PROJECT_SKILLS_DIR: empty,
    NOVOSENSE_CADENCE_INDEX_DIR: path.join(base, 'cadence-index'), NOVOSENSE_SIM_SCRATCH: path.join(temp, 'sim'),
    VB_CACHE_DIR: path.join(temp, 'cache'), VB_REMOTE_HOST: '127.0.0.1', VB_DAEMON_HOST: '127.0.0.1',
    VB_LOCAL_PORT: port, VB_REMOTE_PORT: port, NOVOSENSE_BRIDGE_PORT: port, RB_PORT: port, RB_PORT_OVERRIDE: port }
  for (const key of ['LD_LIBRARY_PATH', 'LD_PRELOAD', 'DSH_PERMISSION_MODE', 'DSH_BUNDLED_SKILL_DIR']) delete env[key]
  fs.mkdirSync(env.VB_CACHE_DIR, { mode: 0o700 })
  const library = path.join(root, 'plugins/novosense-design-library/lib/index.js')
  const simulation = path.join(root, 'plugins/novosense-sim/lib/index.js')
  const adapter = path.join(temp, 'library-headless.mjs')
  fs.writeFileSync(adapter, `export { name, provide, apply } from ${JSON.stringify(pathToFileURL(library).href)}
export const inject = ['sessions', 'tools', 'systemPrompt']\n`)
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
- insert:
    - id: novosense-design-library
      name: ${JSON.stringify(adapter)}
    - id: novosense-sim
      name: ${JSON.stringify(simulation)}
`, { mode: 0o600 })
  return { cwd, env, overlay }
}

export async function runCase(evalCase, job, { base, patch, signal }) {
  const temp = fs.mkdtempSync('/var/tmp/ns-eval-')
  try {
    const { cwd, env, overlay } = await configureWorkspace(temp, base, patch, job)
    const command = path.join(base, 'dsh/node_modules/.bin/dsh')
    const args = ['--profile', 'headless', '--patch', overlay, '--json']
    if (evalCase.prompt.startsWith('-')) args.push('--')
    args.push(evalCase.prompt)
    return { ...job, ...await runStreaming({ command, args, cwd, env, evalCase, variant: job.variant, model: job.model, signal }) }
  } finally {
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

export async function runEvaluation(options, signal) {
  const bank = loadCases(options.cases)
  const userPatch = path.join(userRoot(), 'gptsapi-models.patch.yml')
  const patchPath = options.patch ?? (fs.existsSync(userPatch) ? userPatch : path.join(root, 'config/site-models.patch.yml.example'))
  const patch = fs.readFileSync(patchPath, 'utf8')
  const models = parseModels(patch, options.models)
  const mode = options.mode ?? 'ab'
  const repeats = Number(options.repeats ?? 1)
  const plan = buildPlan(bank, models, { mode, repeats, caseIds: options.case?.split(','), categories: options.category?.split(',') })
  const installed = '/var/tmp/novosense-analog-agent-base'
  const base = path.resolve(options.base ?? (fs.existsSync(installed) ? installed : path.join(root, '.runtime/base-dist')))
  const runId = options['run-id'] ?? `eval-${new Date().toISOString().replace(/[:.]/g, '')}-${randomBytes(4).toString('hex')}`
  if (!isId(runId)) throw new Error('Invalid run ID')
  const outDir = path.resolve(options['out-dir'] ?? path.join(root, '.runtime/evals/runs', runId))
  const run = { schemaVersion: 1, runId, mode, models, repeats, total: plan.length, plan, ...readVersions() }
  if (options['dry-run']) return { ...run, dryRun: true }
  fs.accessSync(path.join(base, 'dsh/node_modules/.bin/dsh'), fs.constants.X_OK)
  Object.assign(run, { status: 'RUNNING', startedAt: new Date().toISOString(), completed: 0, results: [], summary: summarizeResults([]) })
  writeRun(outDir, run)
  try {
    for (const job of plan) {
      if (signal?.aborted) break
      const evalCase = bank.cases.find(item => item.id === job.caseId)
      const result = await runCase(evalCase, job, { base, patch, signal })
      run.results.push(result)
      run.completed++
      run.summary = summarizeResults(run.results)
      writeRun(outDir, run)
    }
    run.status = signal?.aborted ? 'CANCELLED' : 'COMPLETED'
    return run
  } finally {
    if (run.status === 'RUNNING') run.status = 'ERROR'
    run.finishedAt = new Date().toISOString()
    writeRun(outDir, run)
  }
}

if (import.meta.main) {
  const controller = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort())
  try {
    const keys = ['cases', 'out-dir', 'run-id', 'mode', 'case', 'category', 'models', 'repeats', 'patch', 'base']
    const { values } = parseArgs({ options: {
      ...Object.fromEntries(keys.map(key => [key, { type: 'string' }])),
      'dry-run': { type: 'boolean' }, json: { type: 'boolean' },
    } })
    const run = await runEvaluation(values, controller.signal)
    if (values.json || values['dry-run']) console.log(JSON.stringify(run, null, 2))
    else console.log(`${run.runId}: ${run.summary.passed}/${run.total} passed`)
    if (controller.signal.aborted) process.exitCode = 130
  } catch (error) {
    console.error('Evaluation failed:', error.code || (error instanceof SyntaxError ? 'Invalid JSON or pattern' : error.message))
    process.exitCode = 1
  }
}
