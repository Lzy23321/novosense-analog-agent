import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildChatContext, runSessionChat } from '../lib/eval-audit.mjs'
import { normalizeAnalysisScope, scopeKeyOf } from '../lib/eval-analysis-scope.mjs'
import { summarizeRunAnalytics } from '../lib/eval-insights.mjs'
import { estimateCost, loadPricingConfig, resolveModelPricing, savePricingConfig } from '../lib/eval-pricing.mjs'

test('模型级定价优先级：完整键 > 裸模型名 > 家族兜底，支持 USD 与 CNY 互转', () => {
  const cfg = {
    schemaVersion: 1,
    usdToCny: 7.0,
    engineerWaitRateCnyPerMin: 2.0,
    familyDefaults: {
      deepseek: { currency: 'USD', input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 0.42 },
      'claude-opus': { currency: 'USD', input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
      claude: { currency: 'USD', input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
    },
    models: {
      'novosense-fasthub-chat/deepseek/deepseek-v4.1-flash': { currency: 'CNY', input: 1.4, cacheRead: 0.14, cacheWrite: 1.4, output: 2.8 },
      'deepseek/deepseek-v4-pro': { currency: 'USD', input: 0.55, cacheRead: 0.055, cacheWrite: 0.55, output: 1.68 },
    },
  }

  // Exact full-key CNY match: ¥1.4/M input @ 7.0 => $0.20/M USD
  const exact = resolveModelPricing('novosense-fasthub-chat/deepseek/deepseek-v4.1-flash', cfg)
  assert.equal(exact.matchType, 'exact')
  assert.equal(exact.rule.currency, 'CNY')
  assert.ok(Math.abs(exact.usdPerMillion.input - 0.2) < 1e-6)
  assert.ok(Math.abs(exact.cnyPerMillion.output - 2.8) < 1e-6)

  // Bare model match beats family default so pro and flash have distinct prices
  const pro = resolveModelPricing('novosense-fasthub-chat/deepseek/deepseek-v4-pro', cfg)
  assert.equal(pro.matchType, 'model')
  assert.equal(pro.usdPerMillion.output, 1.68)

  // Family fallback prefers claude-opus over claude
  const opus = resolveModelPricing('gptsapi/claude-opus-5-5', cfg)
  assert.equal(opus.matchType, 'family')
  assert.equal(opus.matchedKey, 'claude-opus')
  assert.equal(opus.usdPerMillion.output, 25)

  // Cost calculation in both USD and CNY
  const tokens = { input: 500_000, cacheRead: 500_000, cacheWrite: 0, output: 250_000, total: 1_250_000 }
  const est = estimateCost(tokens, 'novosense-fasthub-chat/deepseek/deepseek-v4.1-flash', cfg)
  // CNY = 0.5*1.4 + 0.5*0.14 + 0.25*2.8 = 0.70 + 0.07 + 0.70 = 1.47 CNY => 0.21 USD
  assert.ok(Math.abs(est.costCny - 1.47) < 1e-6)
  assert.ok(Math.abs(est.costUsd - 0.21) < 1e-6)
})

test('savePricingConfig 原子持久化并校验非法输入', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-pricing-'))
  try {
    const file = path.join(dir, 'eval-pricing.json')
    const saved = savePricingConfig({
      usdToCny: 7.25,
      engineerWaitRateCnyPerMin: 1.8,
      familyDefaults: { deepseek: { currency: 'CNY', input: 2, cacheRead: 0.2, cacheWrite: 2, output: 3 } },
      models: { 'gptsapi-gemini/gemini-4-neon': { currency: 'USD', input: 1.5, cacheRead: 0.15, cacheWrite: 1.5, output: 12 } },
    }, file)
    assert.ok(saved.updatedAt)
    const loaded = loadPricingConfig(file)
    assert.equal(loaded.usdToCny, 7.25)
    assert.equal(loaded.engineerWaitRateCnyPerMin, 1.8)
    assert.equal(loaded.models['gptsapi-gemini/gemini-4-neon'].output, 12)

    assert.throws(() => savePricingConfig({ usdToCny: -1 }, file), /汇率/)
    assert.throws(() => savePricingConfig({
      usdToCny: 7.2,
      models: { bad: { currency: 'EUR', input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } },
    }, file), /USD 或 CNY/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('summarizeRunAnalytics 实时按价目表重算 9 项核心指标（含 Agent FoM 与综合经济成本）', () => {
  const pricing = {
    schemaVersion: 1,
    usdToCny: 7.2,
    engineerWaitRateCnyPerMin: 1.5,
    familyDefaults: {
      deepseek: { currency: 'USD', input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 0.42 },
      gemini: { currency: 'USD', input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0 },
    },
    models: {},
  }
  const run = {
    runId: 'metrics-9-test',
    mode: 'ab',
    status: 'COMPLETED',
    results: [
      {
        trialId: 't1', caseId: 'C1', model: 'deepseek/flash', variant: 'with-skill',
        status: 'PASS', passed: true, wallSec: 12, steps: 4, tools: 3,
        tokens: { input: 20_000, cacheRead: 60_000, cacheWrite: 0, output: 2_000, total: 82_000 },
        costUsd: 999, // intentionally stale stored cost to prove live recomputation overrides it
      },
      {
        trialId: 't2', caseId: 'C1', model: 'gemini/neon', variant: 'with-skill',
        status: 'PASS', passed: true, wallSec: 24, steps: 5, tools: 4,
        tokens: { input: 20_000, cacheRead: 20_000, cacheWrite: 0, output: 2_000, total: 42_000 },
        costUsd: 999,
      },
      {
        trialId: 't3', caseId: 'C1', model: 'deepseek/flash', variant: 'without-skill',
        status: 'EARLY_STOPPED', passed: false, wallSec: 60, steps: 9, tools: 8,
        tokens: { input: 40_000, cacheRead: 120_000, cacheWrite: 0, output: 4_000, total: 164_000 },
      },
    ],
  }

  const ana = summarizeRunAnalytics(run, { pricingConfig: pricing })
  assert.equal(ana.leaderboard.length, 3)
  assert.equal(ana.efficiencyBaseline.usdToCny, 7.2)
  assert.equal(ana.efficiencyBaseline.engineerWaitRateCnyPerMin, 1.5)

  const dsPass = ana.leaderboard.find(r => r.model === 'deepseek/flash' && r.variant === 'with_skill')
  const gmPass = ana.leaderboard.find(r => r.model === 'gemini/neon' && r.variant === 'with_skill')
  const dsFail = ana.leaderboard.find(r => r.model === 'deepseek/flash' && r.variant === 'without_skill')

  // Live recomputed cost (not 999!)
  assert.ok(dsPass.avgCostUsd < 0.02)
  assert.ok(Math.abs(dsPass.cacheHitRate - 0.75) < 1e-6)
  assert.ok(dsPass.agentFom > gmPass.agentFom)
  assert.ok(dsPass.effectiveCostPerPassCny < gmPass.effectiveCostPerPassCny)
  // Failed row: FoM = 0, Cost/Pass = null, Effective Cost/Pass = null
  assert.equal(dsFail.agentFom, 0)
  assert.equal(dsFail.costPerPassUsd, null)
  assert.equal(dsFail.effectiveCostPerPassCny, null)
})

test('AI 助手上下文 buildChatContext 为所有试跑（含通过与失败）补全单次 trialTraces 命令轨迹', () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-chat-trace-'))
  try {
    fs.mkdirSync(path.join(runDir, 'trials', 't-pass'), { recursive: true })
    fs.mkdirSync(path.join(runDir, 'trials', 't-fail'), { recursive: true })
    fs.writeFileSync(path.join(runDir, 'trials', 't-pass', 'events.jsonl'), [
      JSON.stringify({ type: 'tool/call', callId: 'c1', name: 'bash', elapsedMs: 500, argsSummary: 'command=ns-cadence-search opamp', command: 'ns-cadence-search opamp' }),
      JSON.stringify({ type: 'tool/result', callId: 'c1', tool: 'bash', elapsedMs: 820, durationMs: 320, isError: false, resultChars: 10, text: 'found docs' }),
    ].join('\n') + '\n')
    fs.writeFileSync(path.join(runDir, 'trials', 't-fail', 'events.jsonl'), [
      JSON.stringify({ type: 'tool/call', callId: 'c2', name: 'bash', elapsedMs: 400, argsSummary: 'command=ls /eda', command: 'ls /eda' }),
      JSON.stringify({ type: 'tool/result', callId: 'c2', tool: 'bash', elapsedMs: 520, durationMs: 120, isError: false, resultChars: 7, text: 'cadence' }),
    ].join('\n') + '\n')
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
      schemaVersion: 2, runId: 'chat-trace-run', mode: 'ab', status: 'COMPLETED',
      results: [
        {
          trialId: 't-pass', caseId: 'S4', model: 'gptsapi-gemini/gemini-4-neon', variant: 'with-skill',
          status: 'PASS', passed: true, wallSec: 12, steps: 2, tools: 1,
          tokens: { input: 1000, cacheRead: 2000, cacheWrite: 0, output: 300, total: 3300 },
        },
        {
          trialId: 't-fail', caseId: 'S4', model: 'deepseek/flash', variant: 'without-skill',
          status: 'EARLY_STOPPED', passed: false, wallSec: 60, steps: 9, tools: 1,
          tokens: { input: 5000, cacheRead: 1000, cacheWrite: 0, output: 500, total: 6500 },
        },
      ],
    }))

    const ctx = buildChatContext(runDir)
    assert.equal(ctx.trialTraces.length, 2)
    const passTrace = ctx.trialTraces.find(t => t.trialId === 't-pass')
    assert.equal(passTrace.passed, true)
    assert.ok(passTrace.commands.some(c => c.program === 'ns-cadence-search'))
    assert.ok(passTrace.actions.some(a => a.summary.includes('ns-cadence-search opamp')))

    const failTrace = ctx.trialTraces.find(t => t.trialId === 't-fail')
    assert.equal(failTrace.passed, false)
    assert.ok(failTrace.actions.some(a => a.summary.includes('ls /eda')))
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true })
  }
})

test('AnalysisScope 严格校验、按作用域先过滤再聚合并禁止跨作用域复用 chatId', async () => {
  assert.throws(() => normalizeAnalysisScope({ kind: 'unknown' }), /不支持的分析作用域/)
  assert.throws(() => normalizeAnalysisScope({ kind: 'case' }), /scope.caseId/)
  assert.equal(scopeKeyOf({ kind: 'group', caseId: 'S1', model: 'demo/a', variant: 'with-skill' }), 'group:S1::demo/a::with_skill')

  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-scope-chat-'))
  try {
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
      schemaVersion: 2, runId: 'scope-test', mode: 'ab', status: 'COMPLETED',
      results: [
        { trialId: 't1', caseId: 'C1', model: 'deepseek/flash', variant: 'with-skill', status: 'PASS', passed: true, wallSec: 10, steps: 2, tools: 1, tokens: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100, total: 1100 } },
        { trialId: 't2', caseId: 'C2', model: 'gemini/neon', variant: 'with-skill', status: 'FAIL', passed: false, wallSec: 20, steps: 4, tools: 2, tokens: { input: 2000, cacheRead: 0, cacheWrite: 0, output: 200, total: 2200 } },
      ],
    }))

    const caseCtx = buildChatContext(runDir, { scope: { kind: 'case', caseId: 'C1' } })
    assert.equal(caseCtx.coverage.matchedInScope, 1)
    assert.equal(caseCtx.coverage.totalInRun, 2)
    assert.equal(caseCtx.trialTraces.length, 1)
    assert.equal(caseCtx.trialTraces[0].caseId, 'C1')

    const thread = await runSessionChat({
      runDir,
      question: '分析 C1',
      scope: { kind: 'case', caseId: 'C1' },
      executor: async ({ contextData }) => ({ text: `共 ${contextData.coverage.matchedInScope} 条`, model: 'mock/test' }),
    })
    assert.equal(thread.scopeKey, 'case:C1')

    await assert.rejects(
      () => runSessionChat({
        runDir,
        chatId: thread.chatId,
        question: '换个作用域',
        scope: { kind: 'case', caseId: 'C2' },
        executor: async () => ({ text: 'should fail', model: 'mock/test' }),
      }),
      /不能切换为/,
    )
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true })
  }
})

test('零输入样本 cacheHitRate 返回 null 且部分缺价分组不参与 FoM 与 Cost/Pass 排名', () => {
  const pricing = {
    schemaVersion: 1, usdToCny: 7.2, engineerWaitRateCnyPerMin: 1.5,
    familyDefaults: { deepseek: { currency: 'USD', input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 0.42 } },
    models: {},
  }
  const run = {
    runId: 'edge-metrics', mode: 'with-skill', status: 'COMPLETED',
    results: [
      { trialId: 'e1', caseId: 'C1', model: 'unknown/unpriced-a', variant: 'with-skill', status: 'PASS', passed: true, wallSec: 5, steps: 1, tools: 0, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 50, total: 50 } },
      { trialId: 'e2', caseId: 'C1', model: 'deepseek/flash', variant: 'with-skill', status: 'PASS', passed: true, wallSec: 10, steps: 2, tools: 1, tokens: { input: 1000, cacheRead: 1000, cacheWrite: 0, output: 100, total: 2100 } },
      { trialId: 'e3', caseId: 'C2', model: 'deepseek/flash', variant: 'with-skill', status: 'PASS', passed: true, wallSec: 10, steps: 2, tools: 1, tokens: { total: 500 } }, // total-only unpriced!
    ],
  }
  const ana = summarizeRunAnalytics(run, { pricingConfig: pricing })
  const unpriced = ana.leaderboard.find(r => r.model === 'unknown/unpriced-a')
  assert.equal(unpriced.cacheHitRate, null)
  assert.equal(unpriced.avgCostUsd, null)
  assert.equal(unpriced.agentFom, null)

  const partial = ana.leaderboard.find(r => r.model === 'deepseek/flash')
  assert.equal(partial.costIncomplete, true)
  assert.equal(partial.pricingComplete, false)
  assert.equal(partial.costPerPassUsd, null)
  assert.equal(partial.effectiveCostPerPassCny, null)
  assert.equal(partial.agentFom, null)
})
