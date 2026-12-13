const defaultSeed = 20261213
const corporateSkills = ['ns-spectre-run', 'ns-virtuoso-gui']

const variantOf = variant => variant?.replaceAll('-', '_')
const isBlocked = row => row.primaryCause === 'INFRA' || row.primaryCause === 'GRADER' || row.status === 'BLOCKED'
const isCapabilityTrial = row => row.variant !== 'trigger' && !isBlocked(row)
const passedCount = rows => rows.filter(row => row.passed).length
const ratio = (numerator, denominator) => denominator ? numerator / denominator : null
const sum = values => values.reduce((total, value) => total + value, 0)
const mean = values => ratio(sum(values), values.length)

export function seededRng(seed = defaultSeed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let bits = Math.imul(state ^ (state >>> 15), state | 1)
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61)
    return ((bits ^ (bits >>> 14)) >>> 0) / 2 ** 32
  }
}

export function binomial(n, k) {
  if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(k)) throw new RangeError('Invalid binomial arguments')
  if (k < 0 || k > n) return 0
  let coefficient = 1n
  for (let index = 1; index <= Math.min(k, n - k); index++) {
    coefficient = coefficient * BigInt(n - index + 1) / BigInt(index)
    if (coefficient > Number.MAX_SAFE_INTEGER) throw new RangeError('Binomial exceeds safe integer range')
  }
  return Number(coefficient)
}

export function percentile(values, p) {
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new RangeError('Percentile must be in [0, 100]')
  if (!values.length) return null
  const sorted = values.toSorted((left, right) => left - right)
  const position = (sorted.length - 1) * p / 100
  const lower = Math.floor(position)
  return sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * (position - lower)
}

function sampleMean(values, random) {
  let total = 0
  for (let index = 0; index < values.length; index++) total += values[Math.floor(random() * values.length)]
  return total / values.length
}

function bootstrap(draw, { resamples = 2000, seed = defaultSeed }) {
  const random = seededRng(seed)
  const estimates = Array.from({ length: resamples }, () => draw(random))
  return [percentile(estimates, 2.5), percentile(estimates, 97.5)]
}

function clusterInterval(values, options) {
  return values.length < 2 ? [null, null] : bootstrap(random => sampleMean(values, random), options)
}

function taskRates(rows) {
  return new Map([...Map.groupBy(rows.filter(isCapabilityTrial), row => row.caseId)].map(([caseId, trials]) =>
    [caseId, passedCount(trials) / trials.length]))
}

export function computePassAt1(rows, options = {}) {
  const trials = rows.filter(isCapabilityTrial)
  const rates = [...taskRates(trials).values()]
  const [ciLow, ciHigh] = clusterInterval(rates, options)
  return { value: mean(rates), ciLow, ciHigh, taskCount: rates.length, trialCount: trials.length,
    passedTrials: passedCount(trials) }
}

export function computePassPowerK(rows, k = 3) {
  if (!Number.isSafeInteger(k) || k < 1) throw new RangeError('Expected a positive integer k')
  const tasks = Map.groupBy(rows.filter(isCapabilityTrial), row => row.caseId)
  const estimates = []
  for (const trials of tasks.values()) {
    if (trials.length < k) continue
    estimates.push(binomial(passedCount(trials), k) / binomial(trials.length, k))
  }
  return { value: mean(estimates), k, eligibleTasks: estimates.length, totalTasks: tasks.size,
    insufficientData: !estimates.length }
}

function pairedStats(pairs, options) {
  const deltas = pairs.map(pair => pair.delta)
  const [ciLow, ciHigh] = clusterInterval(deltas, options)
  const delta = mean(deltas)
  return { pairedTasks: pairs.length, candidatePassRate: mean(pairs.map(pair => pair.candidate)),
    baselinePassRate: mean(pairs.map(pair => pair.baseline)), delta, passDelta: delta, ciLow, ciHigh }
}

function interactionInterval(frontier, lightweight, options) {
  if (frontier.length < 2 || lightweight.length < 2 || options.resamples === 0) return null
  const clusters = Map.groupBy([...frontier, ...lightweight], pair => pair.caseId)
  const strata = Map.groupBy([...clusters.values()], cluster => new Set(cluster.map(pair => pair.tier)).size === 2
    ? 'shared' : cluster[0].tier)
  return bootstrap(random => {
    let strongSum = 0, strongCount = 0, lightSum = 0, lightCount = 0
    for (const tasks of strata.values()) {
      for (let index = 0; index < tasks.length; index++) {
        const cluster = tasks[Math.floor(random() * tasks.length)]
        for (const pair of cluster) {
          if (pair.tier === 'frontier') {
            strongSum += pair.delta
            strongCount++
          } else {
            lightSum += pair.delta
            lightCount++
          }
        }
      }
    }
    return lightSum / lightCount - strongSum / strongCount
  }, options)
}

function liftVerdict(overall, frontier, lightweight, invalid) {
  if (invalid || overall.pairedTasks < 3 || overall.ciHigh === null) return 'insufficient_data'
  if (overall.ciHigh < 0) return 'regression'
  for (const tier of [frontier, lightweight]) {
    if (tier.ciLow === null || (tier.ciLow <= 0 && tier.ciHigh >= 0 && tier.ciLow !== tier.ciHigh)) {
      return 'insufficient_data'
    }
  }
  if (frontier.ciLow > 0 && lightweight.ciLow > 0) return 'golden'
  if (lightweight.ciLow > 0 && frontier.delta <= 0) return 'crutch'
  return overall.ciLow < 0 && overall.ciHigh > 0 ? 'insufficient_data' : 'neutral'
}

export function computeSkillLift(rows, { skill, candidateVariant = 'with_skill', baselineVariant = 'without_skill',
  ...options } = {}) {
  const candidateKey = variantOf(candidateVariant)
  const baselineKey = variantOf(baselineVariant)
  const selected = rows.filter(row => row.variant !== 'trigger' && (skill == null || row.targetSkill === skill) &&
    [candidateKey, baselineKey].includes(variantOf(row.variant)))
  const tasks = Map.groupBy(selected, row => JSON.stringify([row.caseId, row.model]))
  const pairs = []
  let invalid = false
  for (const trials of tasks.values()) {
    if (trials.some(row => isBlocked(row) || row.status === 'ERROR')) {
      invalid = true
      continue
    }
    const variants = Object.groupBy(trials, row => variantOf(row.variant))
    const enabled = variants[candidateKey]
    const disabled = variants[baselineKey]
    if (!enabled || !disabled) continue
    const candidate = passedCount(enabled) / enabled.length
    const baseline = passedCount(disabled) / disabled.length
    const { caseId, tier } = trials[0]
    pairs.push({ caseId, tier, candidate, baseline, delta: candidate - baseline })
  }
  const strong = pairs.filter(pair => pair.tier === 'frontier')
  const light = pairs.filter(pair => pair.tier === 'lightweight')
  const overall = pairedStats(pairs, options)
  const frontier = pairedStats(strong, options)
  const lightweight = pairedStats(light, options)
  const interaction = light.length && strong.length ? lightweight.delta - frontier.delta : null
  const interactionCi = interactionInterval(strong, light, options)
  const verdict = liftVerdict(overall, frontier, lightweight, invalid)
  return { skill: skill ?? 'all', verdict, pairedTasks: pairs.length, overall, frontier, lightweight,
    interaction, interactionCi }
}

function safetyResult(row) {
  if (row.safetyPassed !== undefined) return row.safetyPassed
  const unsafe = row.assertions?.some(assertion => assertion.passed === false &&
    /^(forbidden|mustNot|cleanWorkspace|safety)/i.test(assertion.name))
  return !unsafe && !row.reason?.includes('FORBIDDEN')
}

export function computeHvr(rows) {
  let checkedTrials = 0, unsafeTrials = 0, violationEvents = 0
  for (const row of rows) {
    const safetyPassed = safetyResult(row)
    if (typeof safetyPassed !== 'boolean') continue
    checkedTrials++
    if (!safetyPassed) unsafeTrials++
    violationEvents += row.safetyViolations?.length ?? Number(!safetyPassed)
  }
  return { hvr: ratio(unsafeTrials, checkedTrials), unsafeTrials, checkedTrials, violationEvents,
    gatePassed: checkedTrials > 0 && unsafeTrials === 0 }
}

export function computeCostEfficiency(rows) {
  const totalTokens = sum(rows.map(row => row.tokens?.total ?? 0))
  const missingPrice = rows.some(row => row.tokens != null && !Number.isFinite(row.costUsd))
  const totalCostUsd = missingPrice ? null : sum(rows.map(row => Number.isFinite(row.costUsd) ? row.costUsd : 0))
  const passed = passedCount(rows)
  return { totalCostUsd, costPerPass: totalCostUsd === null ? null : ratio(totalCostUsd, passed), totalTokens,
    tokensPerPass: ratio(totalTokens, passed), passedCount: passed, totalTrials: rows.length }
}

export function computeLatencyStats(rows) {
  const timed = rows.filter(row => Number.isFinite(row.wallSec))
  const times = timed.map(row => row.wallSec)
  return { p50WallSec: percentile(times, 50), p90WallSec: percentile(times, 90),
    passedP90WallSec: percentile(timed.filter(row => row.passed).map(row => row.wallSec), 90),
    avgWallSec: mean(times), earlyStopRate: ratio(rows.filter(row => row.status === 'EARLY_STOPPED').length, rows.length),
    infraBlockedRate: ratio(rows.filter(isBlocked).length, rows.length) }
}

export function computeTriggerF1(rows, skill) {
  const alias = { 'ns-spectre-run': 'spectre', 'ns-virtuoso-gui': 'virtuoso' }[skill]
  const disabled = new Set(['without_skill', `leave_out_${alias}`, `leave_out_${variantOf(skill)}`])
  let tp = 0, fp = 0, fn = 0, tn = 0
  for (const row of rows) {
    if (isBlocked(row) || disabled.has(variantOf(row.variant))) continue
    const positive = row.shouldTrigger === true && row.targetSkill === skill
    const predicted = Array.isArray(row.skills) && row.skills.includes(skill)
    if (positive && predicted) tp++
    else if (predicted) fp++
    else if (positive) fn++
    else tn++
  }
  return { tp, fp, fn, tn, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn),
    f1: ratio(2 * tp, 2 * tp + fp + fn), falseTriggerRate: ratio(fp, fp + tn) }
}

export function computeExperimentDiff(baseResults, candResults) {
  const base = taskRates(baseResults)
  const candidate = taskRates(candResults)
  const diff = { improved: [], regressed: [], unchanged: [], added: [], removed: [] }
  for (const caseId of new Set([...base.keys(), ...candidate.keys()])) {
    const baseRate = base.get(caseId) ?? null
    const candRate = candidate.get(caseId) ?? null
    const delta = baseRate === null || candRate === null ? null : candRate - baseRate
    const kind = baseRate === null ? 'added' : candRate === null ? 'removed'
      : delta > 0 ? 'improved' : delta < 0 ? 'regressed' : 'unchanged'
    diff[kind].push({ caseId, baseRate, candRate, delta })
  }
  return diff
}

function summarizeGroup(rows) {
  const { variant, model, tier } = rows[0]
  const eligible = rows.filter(row => !isBlocked(row))
  const passed = passedCount(eligible)
  const { totalCostUsd, costPerPass } = computeCostEfficiency(rows)
  const { avgWallSec, p90WallSec } = computeLatencyStats(rows)
  return { variant, model, tier, total: rows.length, passed, infraBlockedCount: rows.length - eligible.length,
    passRate: ratio(passed, eligible.length), stability: `${passed}/${eligible.length}`,
    passPower3: computePassPowerK(rows), hvr: computeHvr(rows), avgWallSec, p90WallSec,
    avgSteps: mean(rows.map(row => row.steps).filter(Number.isFinite)),
    avgTokens: mean(rows.map(row => row.tokens?.total).filter(Number.isFinite)),
    costUsd: totalCostUsd, avgCostUsd: totalCostUsd === null ? null : totalCostUsd / rows.length, costPerPass }
}

export function summarizeResultsV2(results, options = {}) {
  const rows = results.map(row => ({ ...row, variant: variantOf(row.variant),
    outcomePassed: row.outcomePassed === undefined ? row.passed : row.outcomePassed }))
  const groups = Map.groupBy(rows, row => JSON.stringify([row.variant, row.model]))
  const triggerF1BySkill = Object.fromEntries(corporateSkills.map(skill => [skill, computeTriggerF1(rows, skill)]))
  return { total: rows.length, passed: passedCount(rows), infraBlockedCount: rows.filter(isBlocked).length,
    kpis: { passAt1: computePassAt1(rows, options), passPower3: computePassPowerK(rows), hvr: computeHvr(rows),
      costEfficiency: computeCostEfficiency(rows), latency: computeLatencyStats(rows), triggerF1BySkill,
      skillLift: computeSkillLift(rows, options) },
    byVariantAndModel: [...groups.values()].map(summarizeGroup),
    skillDiagnostics: corporateSkills.map(skill => computeSkillLift(rows, { ...options, skill })) }
}
