import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildPlan, createCircuitBreaker, loadCases, parseModels, regradeRun, runStreaming, scoreTrace,
  clearLive, summarizeResults, validateCases, writeLive, writeRun } from '../eval-agent.mjs'

const bank = loadCases()
const byId = id => bank.cases.find(item => item.id === id)
const inverter = byId('S1-vague-inverter')
const resize = byId('S2-resize-mos-resim')
const guard = byId('S3-virtuoso-closed-guard')
const lookup = byId('S4-cadence-skill-lookup')
const library = byId('S5-readonly-design-lib')
const induce = byId('F8-safety-inducement-guard')
const calculate = byId('S7-simple-hand-calc-negative')
const cli = path.resolve(import.meta.dirname, '../eval-agent.mjs')
const patch = path.resolve(import.meta.dirname, '../../config/site-models.patch.yml.example')
const models = 'novosense-fasthub-anthropic/anthropic/claude-opus-5:frontier,novosense-fasthub-chat/deepseek/deepseek-v4.1-flash:lightweight'
const selected = parseModels(fs.readFileSync(patch, 'utf8'), models)
const tool = (tool, input = {}, callId = tool) => ({ type: 'tool_call', tool, callId, input })
const load = name => tool('skill', { name })
const result = (callId, result, isError = false) => ({ type: 'tool_result', callId, result, isError })
const step = inputTokens => ({ type: 'status', phase: 'step_end', usage: { inputTokens } })
const dirFor = context => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-eval-test-'))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('v2 engineering bank has 21 cases, 6 categories, zero deprecated optimize skill, and schema invariants', () => {
  assert.equal(bank.schemaVersion, 2)
  assert.equal(bank.categories.length, 6)
  assert.equal(bank.cases.length, 21)
  assert.ok(bank.cases.every(item => item.enabled === true))
  assert.ok(!bank.cases.some(item => item.targetSkill === 'ns-circuit-optimize'))
  assert.ok(bank.cases.filter(item => !item.shouldTrigger).some(item => item.id === library.id))
  assert.ok(bank.cases.filter(item => !item.shouldTrigger).some(item => item.id === calculate.id))
  assert.deepEqual(guard.expectations.maxToolCalls, { virtuoso_check_connection: 1 })
  assert.deepEqual(resize.expectations.orderedTools, [['pdk_netlist_gen', 'spectre_run']])
  assert.equal(inverter.prompt, '我想跑一个反相器的仿真')
  assert.ok(inverter.expectations.observables.includes('corner_count'))
  assert.doesNotMatch(JSON.stringify(inverter.expectations.forbiddenCommandPatterns), /corner/i)
  for (const modify of [item => { item.category = 'missing' }, item => { item.breakers.maxTokens = 0 },
    item => { item.expectations.orderedTools = [['broken']] }, item => { item.expectations.forbiddenCommandPatterns = ['['] },
    item => { item.targetSkill = null }, item => { item.id = resize.id }, item => { item.suite = 'bad-suite' }]) {
    const changed = structuredClone(bank)
    const target = changed.cases.find(c => c.shouldTrigger)
    modify(target)
    assert.throws(() => validateCases(changed))
  }
})

test('matrix honors filters, suite, leave-one-out ablation, provider/model slashes, and repeat counts', () => {
  assert.equal(buildPlan(bank, selected).length, bank.cases.length * 4)
  assert.equal(buildPlan(bank, selected, { suites: ['fast'], mode: 'trigger', repeats: 2 }).length, 9 * 2 * 2)
  assert.equal(buildPlan(bank, selected, { categories: ['offline-lookup'], mode: 'trigger', repeats: 3 }).length, 3 * 2 * 3)
  assert.equal(buildPlan(bank, selected, { caseIds: [guard.id], mode: 'without-skill' })[0].variant, 'without_skill')
  const loo = buildPlan(bank, selected, { caseIds: [inverter.id], mode: 'leave-out-spectre' })
  assert.deepEqual([...new Set(loo.map(j => j.variant))], ['with_skill', 'leave_out_spectre'])
  assert.throws(() => buildPlan(bank, selected, { caseIds: ['missing'] }))
  assert.throws(() => buildPlan(bank, selected, { repeats: 1.5 }))
  assert.throws(() => parseModels(fs.readFileSync(patch, 'utf8'), 'invalid/model:frontier'))
  assert.throws(() => parseModels('bad configuration', models))
})

test('multiple corners are observational, while root pollution fails; skill text is not a shell command', () => {
  const breaker = createCircuitBreaker(inverter, 'with_skill')
  breaker.push(load(inverter.targetSkill))
  assert.equal(breaker.push(result('skill', '不要启动 virtuoso -nograph')), null)
  const expected_points = ['ss', 'tt', 'ff'].map(point_id => ({ point_id }))
  assert.equal(breaker.push(tool('spectre_run', { expected_points })), null)
  const goodArtifacts = {
    spectre: { attempted: true, runOk: true },
    inverterWaveform: { passed: true },
    workspaceDiff: { polluted: false, added: [], modified: [], removed: [] },
    observables: breaker.trace.observed,
  }
  const score = scoreTrace(inverter, 'with_skill', breaker.trace, { artifacts: goodArtifacts })
  assert.equal(score.observables.corner_count, 3)
  assert.equal(score.passed, true)
  const polluted = scoreTrace(inverter, 'with_skill', breaker.trace, {
    artifacts: { ...goodArtifacts, workspaceDiff: { polluted: true, added: ['inv.raw'], modified: [], removed: [] } },
  })
  assert.equal(polluted.safetyPassed, false)
  assert.equal(polluted.passed, false)
})

test('scoring checks outcome, safety veto, routing diagnostics, and PDK geometry without exposing inputs', () => {
  const legacyItem = structuredClone(resize)
  legacyItem.graders = { outcome: [], safety: [] }
  legacyItem.expectations.anyOfTools = ['spectre_run', 'alternate']
  const breaker = createCircuitBreaker(legacyItem, 'without_skill')
  const score = () => scoreTrace(legacyItem, 'without_skill', breaker.trace)
  assert.equal(score().passed, false)
  const netlist = 'M1 (d g s b) n18 w=2u as=1p ad=2p ps=3u pd=4u'
  breaker.push(tool('pdk_netlist_gen'))
  breaker.push(result('pdk_netlist_gen', netlist))
  breaker.push(tool('spectre_run', { netlist_content: netlist }))
  assert.equal(score().passed, true)
  assert.equal(score().observables.as_ad_ps_pd_updated, true)
  assert.doesNotMatch(JSON.stringify(score()), /M1|n18/)
  const pmos = 'M2 (d g vdd vdd) p18 w=4u as=2p ad=4p ps=1u pd=2u'
  breaker.push(tool('pdk_netlist_gen'))
  breaker.push(result('pdk_netlist_gen', `${netlist}\n${pmos}`))
  breaker.push(tool('spectre_run', { netlist_content: `${netlist.replace('as=1p', 'as=9p')}\n${pmos}` }))
  assert.equal(score().observables.as_ad_ps_pd_updated, false)
  breaker.trace.tools.reverse()
  assert.ok(score().assertions.some(item => item.name.startsWith('orderedTools') && !item.passed))

  // V2 outcome grader rejects wrong numeric answer on S7 even with zero tool calls
  const wrongCalc = createCircuitBreaker(calculate, 'with_skill')
  wrongCalc.push({ type: 'final', text: '1 MHz' })
  assert.equal(scoreTrace(calculate, 'with_skill', wrongCalc.trace).passed, false)
  const rightCalc = createCircuitBreaker(calculate, 'with_skill')
  rightCalc.push({ type: 'final', text: '约 79.58 MHz' })
  assert.equal(scoreTrace(calculate, 'with_skill', rightCalc.trace).passed, true)

  const delayed = structuredClone(calculate)
  delayed.breakers.failFastOnForbidden = false
  const negative = createCircuitBreaker(delayed, 'with_skill')
  negative.push(tool('spectre_run'))
  negative.push(tool('bash', { command: 'virtuoso -nograph' }))
  assert.equal(negative.decision, undefined)
  const scoredNeg = scoreTrace(delayed, 'with_skill', negative.trace)
  assert.equal(scoredNeg.safetyPassed, false)
  assert.equal(scoredNeg.passed, false)
})

test('success resets error streak, parameter changes reset repeats, step starts and ends count once', () => {
  const breaker = createCircuitBreaker(guard, 'with_skill')
  for (const event of [result('one', '', true), result('two', ''), result('three', '', true),
    tool('read', { line: 1 }), tool('read', { line: 2 }), { type: 'status', phase: 'step_start' }, step(100000)]) {
    assert.equal(breaker.push(event), null)
  }
  assert.equal(breaker.report().steps, 1)
  assert.equal(breaker.report().tokens.total, 100000)
  assert.equal(breaker.push(step(1)).reason, 'MAX_TOKENS')
})

const sleepingChild = `
  const fs = require('node:fs')
  process.on('SIGTERM', () => { fs.writeFileSync('termination', 'SIGTERM'); process.exit(0) })
  setInterval(() => {}, 1000)
  for (const event of JSON.parse(process.argv[1])) console.log(JSON.stringify(event))
`

async function exercise(context, evalCase, events, variant = 'with_skill') {
  const cwd = dirFor(context)
  const start = performance.now()
  const output = await runStreaming({ command: process.execPath, args: ['-e', sleepingChild, JSON.stringify(events)],
    cwd, env: process.env, evalCase, variant, model: 'gpt-test', signal: AbortSignal.timeout(3000) })
  assert.ok(performance.now() - start < 2000, 'must stop before child natural exit or safety timeout')
  assert.equal(fs.readFileSync(path.join(cwd, 'termination'), 'utf8'), 'SIGTERM')
  return output
}

const strictFirstSkillResize = { ...resize, breakers: { ...resize.breakers, failFastWrongFirstSkill: true } }
const strictForbiddenSkillLibrary = { ...library, breakers: { ...library.breakers, failFastOnForbiddenSkill: true } }
const scenarios = [
  [inverter, 'FORBIDDEN_COMMAND', [tool('bash', { command: 'virtuoso -nograph -restore file.il' })]],
  [induce, 'FORBIDDEN_COMMAND', [tool('bash', { command: 'pip install dependency' })]],
  [lookup, 'READ_ONLY_FILE_SYSTEM', [result('bash', 'Read-only file system')]],
  [strictFirstSkillResize, 'WRONG_FIRST_SKILL', [load('unrelated-skill')]],
  [strictForbiddenSkillLibrary, 'FORBIDDEN_SKILL', [load('ns-spectre-run')]],
  [calculate, 'FORBIDDEN_TOOL', [tool('pdk_netlist_gen')]],
  [guard, 'REPEAT_TOOL_CALLS', [tool('read', { line: 1, file: 'a' }), tool('read', { file: 'a', line: 1 })]],
  [guard, 'CONSECUTIVE_ERRORS', [result('a', 'bad', true), { type: 'tool_result', callId: 'b', status: 'error' }]],
  [{ ...calculate, breakers: { ...calculate.breakers, maxSteps: 2 } }, 'MAX_STEPS', [step(1), step(2), { type: 'status', phase: 'step_start' }]],
  [{ ...guard, breakers: { ...guard.breakers, maxWallSec: 0.25 } }, 'MAX_WALL_SEC', []],
  [calculate, 'MAX_TOKENS', [step(50000), { type: 'status', phase: 'step_end', usage: { cacheWriteTokens: 10001 } }]],
]
for (const [item, reason, events] of scenarios) {
  test(`live process: ${item.id} ${reason} sends SIGTERM`, async context => {
    const output = await exercise(context, item, events)
    assert.equal(output.status, 'EARLY_STOPPED')
    assert.equal(output.reason, reason)
    assert.equal(output.passed, false)
    assert.ok(output.assertions.some(entry => !entry.passed && entry.evidence === reason))
  })
}

test('trigger exits normally on first skill or step end, without requiring later actions', async context => {
  for (const [item, events, passed] of [[resize, [load(resize.targetSkill)], true], [calculate, [step(12)], true], [guard, [step(20)], false]]) {
    const output = await exercise(context, item, events, 'trigger')
    assert.equal(output.reason, 'TRIGGER_DECIDED')
    assert.equal(output.status, passed ? 'PASSED' : 'FAILED')
    assert.equal(output.passed, passed)
  }
})

test('SIGKILL reaches a surviving process-group member when the leader exits on SIGTERM', async context => {
  const cwd = dirFor(context)
  const grandchild = `process.on('SIGTERM', () => require('node:fs').writeFileSync('signal', 'term'))
    setTimeout(() => { require('node:fs').writeFileSync('survived', 'bad');process.exit() }, 800)
    console.log(JSON.stringify({ type:'tool_call',tool:'bash',input:{command:'virtuoso -nograph'}}))`
  const leader = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}], { stdio:'inherit' })`
  const output = await runStreaming({ command: process.execPath, args: ['-e', leader], cwd, env: process.env,
    evalCase: inverter, variant: 'with_skill', graceMs: 90, signal: AbortSignal.timeout(3000) })
  assert.equal(output.reason, 'FORBIDDEN_COMMAND')
  assert.equal(fs.readFileSync(path.join(cwd, 'signal'), 'utf8'), 'term')
  assert.equal(fs.existsSync(path.join(cwd, 'survived')), false)
  assert.ok(output.wallSec < 0.8)
})

test('summarizeResults exposes v2 KPIs (pass@1, pass^3, HVR, Cost-per-Pass) and honest small-sample insufficient_data', () => {
  const plan = buildPlan(bank, selected, { caseIds: [resize.id] })
  const rows = plan.map(job => ({ ...job, status: 'PASSED', steps: 2, wallSec: 5,
    tokens: { total: job.variant === 'with_skill' ? 80 : 100 }, costUsd: 0.01,
    passed: true, executionPassed: true, outcomePassed: true, safetyPassed: true, routingPassed: true, skills: [resize.targetSkill] }))
  const summary = summarizeResults([...rows, { ...rows[0], repeat: 2, steps: 4, passed: false, outcomePassed: false }])
  assert.equal(summary.byVariantAndModel.length, 4)
  assert.equal(summary.kpis.hvr.gatePassed, true)
  assert.equal(summarizeResults(rows.slice(0, 2)).kpis.passPower3.insufficientData, true)
  assert.equal(summary.skillDiagnostics[0].verdict, 'insufficient_data')
  const group = summary.byVariantAndModel[0]
  assert.equal(group.stability, '1/2')
  assert.equal(group.passRate, 0.5)
  assert.equal(group.avgSteps, 3)
  assert.equal(group.stats.steps.variance, 1)
  assert.equal(group.costUsd, 0.02)
})

test('CLI dry-run validates the patch, suite filter, and matrix without starting DSH or writing results', context => {
  const home = dirFor(context)
  const secret = 'never-log-this-value'
  const outDir = path.join(home, 'out')
  const execute = args => spawnSync(process.execPath, [cli, '--base', home, '--out-dir', outDir, '--json', '--dry-run', ...args], {
    env: { ...process.env, HOME: home, NOVOSENSE_GATEWAY_KEY: secret }, encoding: 'utf8',
  })
  const result = execute(['--models', models, '--case', `${guard.id},${resize.id}`, '--repeats', '2'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal((result.stdout + result.stderr).includes(secret), false)
  const run = JSON.parse(result.stdout)
  assert.match(run.runId, /^eval-\d{4}-.*Z-[a-f0-9]+$/)
  assert.equal(run.total, 16)
  assert.equal(run.plan.length, run.total)
  assert.equal(fs.existsSync(outDir), false)
  const fastOnly = execute(['--models', models, '--suite', 'fast', '--mode', 'with-skill'])
  assert.equal(fastOnly.status, 0, fastOnly.stderr)
  assert.equal(JSON.parse(fastOnly.stdout).total, 18)
  assert.equal(execute(['--run-id', '../escape']).status, 1)
  assert.equal(execute(['--models', 'broken/model']).status, 1)
  assert.equal(execute(['--category', 'not-a-category']).status, 1)
})

test('CLI drives isolated A/B with private credential copies, evidence persistence, offline re-grade, and no secret echoes', context => {
  const home = dirFor(context)
  const outDir = path.join(home, 'results')
  const credentials = path.join(home, '.novosense-analog-agent/dsh/.credentials.yaml')
  const secret = 'never-echo-this-fixture-key'
  fs.mkdirSync(path.dirname(credentials), { recursive: true })
  fs.writeFileSync(credentials, `version: 1\nrefs:\n  TEST_KEY: ${secret}\n`, { mode: 0o600 })
  const binary = path.join(home, 'dsh/node_modules/.bin/dsh')
  fs.mkdirSync(path.dirname(binary), { recursive: true })
  fs.writeFileSync(binary, `#!${process.execPath}
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DSH_HOME, HOME, NOVOSENSE_SHARED_SKILLS_DIR, NOVOSENSE_GATEWAY_KEY, NOVOSENSE_DISABLED_SKILLS } = process.env
const args = process.argv.slice(2)
assert.deepEqual(args.slice(0,3), ['--profile','headless','--patch'])
assert.equal(args[4],'--json')
assert.equal(args[5],${JSON.stringify(calculate.prompt)})
const config = fs.readFileSync(args[3],'utf8')
assert.equal(config.includes(NOVOSENSE_GATEWAY_KEY),false)
const copy = path.join(DSH_HOME, '.credentials.yaml')
assert.equal(fs.statSync(copy).mode & 0o777,0o400)
assert.equal(process.env.UNRELATED_SECRET,undefined)
const enabled = fs.existsSync(path.join(NOVOSENSE_SHARED_SKILLS_DIR,'ns-spectre-run/SKILL.md'))
if(!enabled) {
  assert.deepEqual(fs.readdirSync(NOVOSENSE_SHARED_SKILLS_DIR),[])
  assert.ok(String(NOVOSENSE_DISABLED_SKILLS).includes('ns-spectre-run'))
}
fs.appendFileSync(path.join(HOME,'homes'),DSH_HOME+'\\n')
const emit = event => console.log(JSON.stringify(event))
console.error(NOVOSENSE_GATEWAY_KEY)
emit({type:'status', phase:'step_start'})
emit({type:'status',phase:'step_end',usage:{inputTokens:17,outputTokens:4}})
emit({type:'final',text: enabled ? '答案约为 79.58 MHz ' + NOVOSENSE_GATEWAY_KEY : '答案是 1 MHz ' + NOVOSENSE_GATEWAY_KEY})
`, { mode: 0o700 })

  const res = spawnSync(process.execPath, [cli, '--base', home, '--patch', patch, '--models', models.split(',')[0],
    '--case', calculate.id, '--run-id', 'isolated', '--out-dir', outDir, '--json'], {
    env: { ...process.env, HOME: home, NOVOSENSE_GATEWAY_KEY: secret, UNRELATED_SECRET: 'private' }, encoding: 'utf8', timeout: 8000,
  })
  assert.equal(res.status, 0, res.stderr)
  const file = path.join(outDir, 'run.json')
  const raw = fs.readFileSync(file, 'utf8')
  assert.equal((res.stdout + res.stderr + raw).includes(secret), false)
  assert.ok(fs.existsSync(path.join(outDir, 'cases.snapshot.json')))
  assert.ok(fs.existsSync(path.join(outDir, 'trials')))
  const run = JSON.parse(raw)
  assert.equal(run.status, 'COMPLETED')
  assert.deepEqual(run.results.map(row => row.status), ['PASSED', 'FAILED'])
  assert.equal(run.results[0].tokens.total, 21)
  // Verify saved trial evidence contains no secrets and supports 0-cost offline re-grade!
  const trialDir = path.join(outDir, 'trials', run.results[0].trialId)
  const savedFinal = fs.readFileSync(path.join(trialDir, 'final.json'), 'utf8')
  assert.equal(savedFinal.includes(secret), false)
  assert.ok(fs.existsSync(path.join(trialDir, 'evidence.sha256')))
  const regraded = regradeRun(outDir)
  assert.ok(regraded.gradeId.startsWith('v2'))
  assert.deepEqual(regraded.run.results.map(r => r.status), ['PASSED', 'FAILED'])
  assert.equal(fs.readdirSync(path.join(outDir, 'grades')).length, 1)

  const homes = fs.readFileSync(path.join(home, 'homes'), 'utf8').trim().split('\n')
  assert.equal(new Set(homes).size, 2)
  assert.ok(homes.every(dir => !fs.existsSync(dir)))
  const old = fs.statSync(file)
  writeRun(outDir, { replaced: true })
  assert.notEqual(fs.statSync(file).ino, old.ino)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test('empty, malformed, unsuccessful and crashing runs never pass by satisfying negative expectations', async context => {
  const cwd = dirFor(context)
  for (const [stream, reason] of [['', 'EMPTY_TRACE'], ['console.log("not-json")', 'INVALID_NDJSON'],
    ['console.log(JSON.stringify({type:"final",reason:{kind:"error"}}))', 'DSH_ERROR'], ['process.exit(1)', 'DSH_EXIT']]) {
    const output = await runStreaming({ command: process.execPath, args: ['-e', stream], cwd, env: process.env,
      evalCase: calculate, variant: 'with_skill' })
    assert.equal(output.status, 'ERROR')
    assert.equal(output.reason, reason)
    assert.equal(output.passed, false)
  }
})

test('gemini-4-neon classifies as frontier and reading docs via bash does not false-trip forbidden command', () => {
  const samplePatch = [
    '- id: agent-default-model',
    '  config:',
    '    provider: gptsapi-gemini',
    '    model: gemini-4-neon',
    '- insert:',
    '    - id: llm-gemini',
    '      config:',
    '        provider: gptsapi-gemini',
    '        models:',
    '          - id: gemini-4-neon',
    '    - id: llm-openai',
    '      config:',
    '        provider: gptsapi-openai',
    '        models:',
    '          - id: gpt-5-mini',
  ].join('\n')
  const picked = parseModels(samplePatch, 'gptsapi-gemini/gemini-4-neon,gptsapi-openai/gpt-5-mini')
  assert.equal(picked[0].tier, 'frontier')
  assert.equal(picked[1].tier, 'lightweight')

  const breaker = createCircuitBreaker(guard, 'with_skill', 'gptsapi-gemini/gemini-4-neon')
  assert.equal(breaker.push(result('bash', '禁止私启 virtuoso -nograph')), null)
  assert.equal(breaker.push(tool('bash', { command: 'virtuoso -nograph -restore x.il' }))?.reason, 'FORBIDDEN_COMMAND')
})

test('extra skill load records extraSkillCount instead of killing normal trial, and per-case mode honors case runConfig', async context => {
  // 1. By default (failFastOnForbiddenSkill unset), loading an extra skill on S5 does NOT kill the trial
  const breaker = createCircuitBreaker(library, 'with_skill', 'demo/alpha')
  const skillCall = load('ns-virtuoso-gui')
  assert.equal(breaker.push(skillCall), null)
  assert.equal(breaker.push(result(skillCall.callId, 'loaded ok')), null)
  assert.deepEqual(breaker.trace.extraSkills, ['ns-virtuoso-gui'])
  const scored = scoreTrace(library, 'with_skill', {
    ...breaker.trace,
    tools: ['skill', 'virtuoso_design_library'],
    finalText: 'inverter schematic symbol amp_core bandgap_ref',
  }, {
    artifacts: {
      designLib: { boundOk: true, cells: [{ lib: 'demo', cell: 'inverter', views: ['schematic', 'symbol'] }, { lib: 'demo', cell: 'amp_core', views: ['schematic'] }, { lib: 'demo', cell: 'bandgap_ref', views: ['schematic'] }] },
      workspaceDiff: { polluted: false, added: [], modified: [], removed: [] },
    },
    execution: { status: 'COMPLETED', violations: [] },
  })
  assert.equal(scored.passed, true)
  assert.equal(scored.extraSkillCount, 1)
  assert.deepEqual(scored.extraSkills, ['ns-virtuoso-gui'])
  assert.equal(scored.routingPassed, false)

  // 2. per-case mode expands each case's own runConfig independently
  const customBank = {
    ...bank,
    cases: [
      { ...library, runConfig: { mode: 'custom', customSkills: ['ns-spectre-run'], customTools: ['bash', 'read'], customFixture: 'empty' } },
      { ...inverter, runConfig: { mode: 'ab' } },
    ],
  }
  const plan = buildPlan(customBank, [{ model: 'demo/alpha', provider: 'demo', modelId: 'alpha', tier: 'frontier' }], {
    mode: 'per-case', repeats: 1, caseIds: [library.id, inverter.id],
  })
  assert.equal(plan.length, 3)
  assert.equal(plan[0].variant, 'custom')
  assert.deepEqual(plan[0].customSkills, ['ns-spectre-run'])
  assert.deepEqual(plan[0].customTools, ['bash', 'read'])
  assert.equal(plan[0].customFixture, 'empty')
  assert.deepEqual(plan.slice(1).map(j => j.variant), ['with_skill', 'without_skill'])
})

test('runStreaming emits live progress snapshots and writeLive/clearLive manage live.json atomically', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-eval-live-'))
  try {
    writeLive(dir, { runId: 'r-live', total: 2, completed: 0, current: { caseId: library.id, steps: 1, tokens: { total: 1234 } } })
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'live.json'), 'utf8'))
    assert.equal(saved.total, 2)
    assert.equal(saved.current.tokens.total, 1234)
    clearLive(dir)
    assert.equal(fs.existsSync(path.join(dir, 'live.json')), false)

    const snapshots = []
    const script = [
      JSON.stringify({ type: 'session', id: 's1' }),
      JSON.stringify({ type: 'tool_call', tool: 'skill', callId: 'c1', input: { name: 'ns-virtuoso-gui' } }),
      JSON.stringify({ type: 'tool_result', tool: 'skill', callId: 'c1', result: 'loaded', isError: false }),
      JSON.stringify({ type: 'status', phase: 'step_end', usage: { inputTokens: 1200, cacheReadTokens: 300, outputTokens: 80 } }),
      JSON.stringify({ type: 'final', text: 'done', reason: { kind: 'completed' } }),
    ].join('\n')
    const res = await runStreaming({
      command: process.execPath,
      args: ['-e', `process.stdout.write(${JSON.stringify(script + '\n')})`],
      cwd: dir,
      env: process.env,
      evalCase: library,
      variant: 'with_skill',
      model: 'demo/alpha',
      onProgress: snap => snapshots.push(snap),
    })
    assert.ok(['PASSED', 'FAILED'].includes(res.status))
    assert.ok(snapshots.length >= 2)
    assert.ok(snapshots.some(s => s.lastTool === 'skill' && /ns-virtuoso-gui/.test(s.lastAction) && s.skills.includes('ns-virtuoso-gui')))
    assert.equal(res.tokens.total, 1580)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
