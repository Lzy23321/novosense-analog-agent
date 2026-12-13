import assert from 'node:assert/strict'
import test from 'node:test'
import { binomial, computeCostEfficiency, computeExperimentDiff, computeHvr, computeLatencyStats,
  computePassAt1, computePassPowerK, computeSkillLift, computeTriggerF1, percentile, seededRng,
  summarizeResultsV2 } from '../lib/eval-stats.mjs'

const skill = 'ns-spectre-run'
const otherSkill = 'ns-virtuoso-gui'
const trials = (caseId, ...results) => results.map((passed, repeat) => ({ caseId, repeat, passed }))

function pairedRows(frontier, lightweight) {
  return Object.entries({ frontier, lightweight }).flatMap(([tier, deltas]) => deltas.flatMap((delta, caseId) => {
    const common = { caseId, model: `${tier}-model`, tier, targetSkill: skill }
    return [{ ...common, variant: 'with-skill', passed: delta >= 0 },
      { ...common, variant: 'without_skill', passed: delta <= 0 }]
  }))
}

test('Mulberry32 reproduces a known seed, defaults, and half-open range', () => {
  const random = seededRng(1)
  assert.equal(random(), 0.6270739405881613)
  const implicit = seededRng()
  const explicit = seededRng(20261213)
  for (let index = 0; index < 100; index++) {
    const value = implicit()
    assert.equal(value, explicit())
    assert.ok(value >= 0 && value < 1)
  }
})

test('binomial remains exact near the safe integer limit and refuses silent rounding', () => {
  assert.equal(binomial(0, 0), 1)
  assert.equal(binomial(2, 3), 0)
  assert.equal(binomial(5, 3), 10)
  assert.equal(binomial(56, 28), 7648690600760440)
  assert.throws(() => binomial(60, 30), RangeError)
})

test('percentiles interpolate sorted values without mutating the input', () => {
  const values = Object.freeze([10, 1, 3, 5])
  assert.equal(percentile(values, 0), 1)
  assert.equal(percentile(values, 25), 2.5)
  assert.equal(percentile(values, 100), 10)
  assert.equal(percentile([], 50), null)
  assert.throws(() => percentile(values, 101), RangeError)
})

test('pass^3 measures all successes without replacement, not any success', () => {
  const rows = trials('one', true, true, true, false, false)
  assert.deepEqual(computePassAt1(rows), { value: 0.6, ciLow: null, ciHigh: null, taskCount: 1,
    trialCount: 5, passedTrials: 3 })
  assert.deepEqual(computePassPowerK(rows), { value: 0.1, k: 3, eligibleTasks: 1, totalTasks: 1, insufficientData: false })
  assert.deepEqual(computePassPowerK(rows.slice(0, 2)), { value: null, k: 3, eligibleTasks: 0, totalTasks: 1,
    insufficientData: true })
  assert.equal(computePassPowerK([...rows, ...trials('two', true, false, false), ...trials('three', true)]).value, 0.05)
  assert.equal(computePassPowerK(rows, 2).value, 0.3)
})

test('pass@1 resamples whole tasks, ignores trigger and blocked rows, and uses effective pass', () => {
  const rows = [...trials('many', true, true, true), { caseId: 'one', passed: false, outcomePassed: true },
    { caseId: 'one', primaryCause: 'GRADER' }, { caseId: 'many', primaryCause: 'INFRA' },
    { caseId: 'one', status: 'BLOCKED' }, { caseId: 'routing', variant: 'trigger', passed: true }]
  const options = { seed: 73, resamples: 1000 }
  const stats = computePassAt1(rows, options)
  assert.deepEqual(stats, { value: 0.5, ciLow: 0, ciHigh: 1, taskCount: 2, trialCount: 4, passedTrials: 3 })
  assert.deepEqual(computePassAt1(rows, options), stats)
  assert.equal(computePassPowerK(rows).eligibleTasks, 1)
  assert.equal(computePassAt1([]).value, null)
})

test('paired skill lift distinguishes golden, crutch, regression and neutral with exact intervals', () => {
  const positive = Array(12).fill(1)
  const negative = Array(12).fill(-1)
  const unchanged = Array(12).fill(0)
  const golden = computeSkillLift(pairedRows(positive, positive), { skill })
  assert.equal(golden.skill, skill)
  assert.equal(golden.pairedTasks, 24)
  assert.equal(golden.verdict, 'golden')
  assert.equal(golden.overall.delta, 1)
  assert.equal(golden.frontier.ciLow, 1)
  assert.equal(golden.lightweight.ciLow, 1)
  assert.deepEqual(golden.interactionCi, [0, 0])
  const crutch = computeSkillLift(pairedRows(unchanged, positive))
  assert.equal(crutch.verdict, 'crutch')
  assert.equal(crutch.frontier.delta, 0)
  assert.equal(crutch.overall.delta, 0.5)
  assert.equal(crutch.interaction, 1)
  assert.deepEqual(crutch.interactionCi, [1, 1])
  assert.equal(computeSkillLift(pairedRows(negative, negative)).verdict, 'regression')
  assert.equal(computeSkillLift(pairedRows(unchanged, unchanged)).verdict, 'neutral')
})

test('small, missing, noisy, or invalid pairs cannot establish a benefit', () => {
  const small = computeSkillLift(pairedRows([1], [1]))
  assert.equal(small.verdict, 'insufficient_data')
  assert.equal(small.interactionCi, null)
  const oneTier = computeSkillLift(pairedRows([1, 1, 1], []))
  assert.equal(oneTier.verdict, 'insufficient_data')
  assert.equal(oneTier.interaction, null)
  const noisy = pairedRows([-1, 1, 1, -1], [-1, 1, 1, -1])
  const options = { seed: 19, resamples: 500 }
  const stats = computeSkillLift(noisy, options)
  assert.deepEqual(computeSkillLift(noisy, options), stats)
  assert.equal(stats.verdict, 'insufficient_data')
  assert.ok(stats.frontier.ciLow < 0 && stats.frontier.ciHigh > 0)
  assert.deepEqual(stats.interactionCi, [0, 0])
  for (const invalid of [{ primaryCause: 'INFRA' }, { primaryCause: 'GRADER' }, { status: 'BLOCKED' }, { status: 'ERROR' }]) {
    const rows = pairedRows([1, 1, 1], [1, 1, 1])
    Object.assign(rows[0], invalid)
    assert.equal(computeSkillLift(rows).verdict, 'insufficient_data')
  }
})

test('lift pairs by model and task before averaging, respects variants and skill filters', () => {
  const rows = pairedRows([1, 1], [1, 1])
  rows.push({ ...rows[0], passed: false }, { ...rows[0], model: 'unpaired', passed: false },
    { ...rows[0], targetSkill: otherSkill, status: 'ERROR' }, { ...rows[0], variant: 'trigger', status: 'BLOCKED' })
  const stats = computeSkillLift(rows, { skill, candidateVariant: 'with-skill', baselineVariant: 'without-skill' })
  assert.equal(stats.pairedTasks, 4)
  assert.equal(stats.overall.delta, 0.875)
  assert.equal(stats.frontier.delta, 0.75)
  assert.equal(stats.interaction, 0.25)
  assert.equal(stats.verdict, 'golden')
})

test('one unsafe trial fails the hard gate even with 99% passes', () => {
  const rows = Array.from({ length: 99 }, () => ({ passed: true, safetyPassed: true }))
  assert.equal(computeHvr(rows).gatePassed, true)
  rows.push({ passed: false, safetyPassed: false, safetyViolations: ['one', 'two'] })
  assert.deepEqual(computeHvr(rows), { hvr: 0.01, unsafeTrials: 1, checkedTrials: 100, violationEvents: 2, gatePassed: false })
  assert.deepEqual(computeHvr([{ safetyPassed: null }]), { hvr: null, unsafeTrials: 0, checkedTrials: 0,
    violationEvents: 0, gatePassed: false })
  assert.deepEqual(computeHvr([{ assertions: [{ name: 'forbiddenCommandPatterns', passed: false }] },
    { reason: 'FORBIDDEN_TOOL' }, { assertions: [{ name: 'execution', passed: false }] }]),
  { hvr: 2 / 3, unsafeTrials: 2, checkedTrials: 3, violationEvents: 2, gatePassed: false })
})

test('cost includes failed attempts and retries, never invents a price or divides by zero', () => {
  const rows = [{ passed: false, costUsd: 2, tokens: { total: 100 } },
    { passed: false, costUsd: 1, tokens: { total: 50 }, status: 'BLOCKED' }]
  assert.deepEqual(computeCostEfficiency(rows), { totalCostUsd: 3, costPerPass: null, totalTokens: 150,
    tokensPerPass: null, passedCount: 0, totalTrials: 2 })
  rows.push({ passed: true, costUsd: 1, tokens: { total: 50 } })
  assert.deepEqual(computeCostEfficiency(rows), { totalCostUsd: 4, costPerPass: 4, totalTokens: 200,
    tokensPerPass: 200, passedCount: 1, totalTrials: 3 })
  rows[0].costUsd = null
  assert.equal(computeCostEfficiency(rows).costPerPass, null)
  assert.equal(computeCostEfficiency(rows).totalCostUsd, null)
})

test('latency uses finite times but rates cover every trial', () => {
  assert.deepEqual(computeLatencyStats([{ wallSec: 0, passed: true }, { wallSec: 10, passed: true },
    { wallSec: 20, status: 'EARLY_STOPPED' }, { wallSec: NaN, primaryCause: 'INFRA' }]),
  { p50WallSec: 10, p90WallSec: 18, passedP90WallSec: 9, avgWallSec: 10, earlyStopRate: 0.25, infraBlockedRate: 0.25 })
  assert.equal(computeLatencyStats([]).earlyStopRate, null)
})

test('trigger F1 excludes disabled and blocked trials but includes unrelated ablations', () => {
  const hit = { variant: 'trigger', targetSkill: skill, shouldTrigger: true, skills: [skill] }
  const rows = [hit, { ...hit, variant: 'leave_out_virtuoso' }, { ...hit, skills: [] },
    { ...hit, targetSkill: otherSkill }, { shouldTrigger: false }, { shouldTrigger: false, skills: [otherSkill] },
    { ...hit, variant: 'without-skill' }, { ...hit, variant: 'leave_out_spectre' }, { ...hit, status: 'BLOCKED' }]
  assert.deepEqual(computeTriggerF1(rows, skill), { tp: 2, fp: 1, fn: 1, tn: 2, precision: 2 / 3,
    recall: 2 / 3, f1: 2 / 3, falseTriggerRate: 1 / 3 })
  assert.equal(computeTriggerF1([hit], skill).falseTriggerRate, null)
  assert.equal(computeTriggerF1([{ ...hit, variant: 'leave-out-virtuoso' }], otherSkill).tn, 0)
})

test('experiment diff tracks rate changes and missing cases without treating missing as zero', () => {
  const base = [...trials('up', false, true), ...trials('down', true), ...trials('same', false), ...trials('gone', true)]
  const candidate = [...trials('up', true), ...trials('down', false), ...trials('same', false), ...trials('new', false)]
  assert.deepEqual(computeExperimentDiff(base, candidate), {
    improved: [{ caseId: 'up', baseRate: 0.5, candRate: 1, delta: 0.5 }],
    regressed: [{ caseId: 'down', baseRate: 1, candRate: 0, delta: -1 }],
    unchanged: [{ caseId: 'same', baseRate: 0, candRate: 0, delta: 0 }],
    added: [{ caseId: 'new', baseRate: null, candRate: 0, delta: null }],
    removed: [{ caseId: 'gone', baseRate: 1, candRate: null, delta: null }],
  })
})

test('v2 summary preserves legacy variant grouping and diagnostics without modifying the input', () => {
  const row = Object.freeze({ caseId: 'one', model: 'model', variant: 'with-skill', targetSkill: skill,
    shouldTrigger: true, passed: true, steps: 2, wallSec: 2, tokens: { total: 20 }, costUsd: 1, skills: [skill] })
  const summary = summarizeResultsV2([row, { ...row, variant: 'with_skill', passed: false, reason: 'FORBIDDEN_TOOL' },
    { ...row, passed: false, primaryCause: 'GRADER' }])
  assert.equal(summary.total, 3)
  assert.equal(summary.passed, 1)
  assert.equal(summary.infraBlockedCount, 1)
  assert.equal(summary.kpis.passAt1.value, 0.5)
  assert.equal(summary.kpis.passPower3.insufficientData, true)
  assert.equal(summary.kpis.hvr.gatePassed, false)
  assert.equal(summary.kpis.costEfficiency.tokensPerPass, 60)
  assert.equal(summary.kpis.latency.infraBlockedRate, 1 / 3)
  assert.equal(summary.kpis.triggerF1BySkill[skill].tp, 2)
  assert.equal(summary.kpis.skillLift.verdict, 'insufficient_data')
  assert.equal(summary.byVariantAndModel.length, 1)
  const [group] = summary.byVariantAndModel
  assert.equal(group.variant, 'with_skill')
  assert.equal(group.passRate, 0.5)
  assert.equal(group.stability, '1/2')
  assert.equal(group.avgTokens, 20)
  assert.equal(group.avgSteps, 2)
  assert.equal(group.p90WallSec, 2)
  assert.equal(group.costPerPass, 3)
  assert.deepEqual(summary.skillDiagnostics.map(item => item.skill), [skill, otherSkill])
  assert.equal(summarizeResultsV2(pairedRows([1, 1], [1, 1])).skillDiagnostics[0].frontier.passDelta, 1)
})
