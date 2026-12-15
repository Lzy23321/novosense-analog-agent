import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { filterResultsByScope, normalizeAnalysisScope, normalizeVariantKey, scopeKeyOf, scopeLabelOf } from './eval-analysis-scope.mjs'
import { loadTrialEvidence, summarizeRunAnalytics } from './eval-insights.mjs'
import { loadPricingConfig } from './eval-pricing.mjs'

const SECRET_RE = /(?:api[_-]?key|authorization|bearer\s+|sk-[\w-]{8,}|password|secret)/i

export function sanitizeText(text, maxLen = 4000) {
  if (typeof text !== 'string') return ''
  const cleaned = text.split('\n').map(line => SECRET_RE.test(line) ? '[REDACTED]' : line).join('\n')
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...[truncated]` : cleaned
}

const sanitize = sanitizeText

export function sanitizeDeep(value, maxStrLen = 4000, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return value
  if (typeof value === 'string') return sanitizeText(value, maxStrLen)
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => sanitizeDeep(item, maxStrLen, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_RE.test(k)) {
      out[k] = '[REDACTED]'
    } else {
      out[k] = sanitizeDeep(v, maxStrLen, depth + 1)
    }
  }
  return out
}

function safeId(raw, prefix) {
  const slug = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || prefix
  const hash = createHash('sha256').update(String(raw ?? '')).digest('hex').slice(0, 8)
  return `${slug}-${hash}`
}

function chmodTreeReadOnly(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      chmodTreeReadOnly(full)
      fs.chmodSync(full, 0o500)
    } else if (entry.isFile()) {
      fs.chmodSync(full, 0o400)
    }
  }
  fs.chmodSync(dir, 0o500)
}

export function chmodTreeWritable(dir) {
  if (!fs.existsSync(dir)) return
  try { fs.chmodSync(dir, 0o700) } catch (err) { if (err?.code !== 'ENOENT') console.warn('[analysis-index] chmod dir:', err?.code) }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      chmodTreeWritable(full)
    } else if (entry.isFile()) {
      try { fs.chmodSync(full, 0o600) } catch (err) { if (err?.code !== 'ENOENT') console.warn('[analysis-index] chmod file:', err?.code) }
    }
  }
}

/**
 * Materializes a sanitized, read-only categorized analysis directory for a run & scope:
 *   analysis-index/
 *   ├── INDEX.md
 *   ├── summary.json
 *   ├── by-case/<id>.json
 *   ├── by-model/<id>.json
 *   ├── by-group/<id>.json
 *   └── trials/<id>.json
 *
 * Returns a closed manifestMap (virtualPath -> { absPath, size, summary }) so read-only tools
 * NEVER accept arbitrary host paths.
 */
export function materializeAnalysisIndex(runDir, { scope = null, trialId = null, pricingConfig = null, destDir }) {
  if (!destDir) throw new Error('destDir is required for materializeAnalysisIndex')
  const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'))
  const snapPath = path.join(runDir, 'cases.snapshot.json')
  let casesBank = null
  if (fs.existsSync(snapPath)) {
    try { casesBank = JSON.parse(fs.readFileSync(snapPath, 'utf8')) } catch (err) { console.warn('[analysis-index] snapshot read:', err?.message) }
  }

  const normalizedScope = normalizeAnalysisScope(scope, trialId)
  const scopeKey = scopeKeyOf(normalizedScope)
  const allResults = Array.isArray(run.results) ? run.results : []
  const scopedResults = filterResultsByScope(allResults, normalizedScope)
  if (normalizedScope.kind !== 'run' && scopedResults.length === 0) {
    throw Object.assign(new Error(`未找到该分析作用域对应的试跑记录（${scopeKey}）`), { status: 404 })
  }

  const activePricing = pricingConfig ?? loadPricingConfig()
  const scopedRun = normalizedScope.kind === 'run' ? run : { ...run, results: scopedResults }
  const analytics = summarizeRunAnalytics(scopedRun, { runDir, casesBank, pricingConfig: activePricing })
  const caseTitleMap = new Map((casesBank?.cases ?? []).map(c => [c.id, c.title]))
  const caseLimitMap = new Map((casesBank?.cases ?? []).map(c => [c.id, c.breakers?.maxWallSec ?? null]))
  const scopeLabel = scopeLabelOf(normalizedScope, caseTitleMap)

  const indexRoot = path.join(destDir, 'analysis-index')
  for (const sub of ['', 'by-case', 'by-model', 'by-group', 'trials']) {
    fs.mkdirSync(path.join(indexRoot, sub), { recursive: true, mode: 0o700 })
  }

  const manifest = {}
  const writeVirtual = (relPath, content, summary) => {
    const vpath = `analysis-index/${relPath}`
    const absPath = path.join(indexRoot, relPath)
    fs.mkdirSync(path.dirname(absPath), { recursive: true, mode: 0o700 })
    const text = typeof content === 'string'
      ? sanitizeText(content, 200000)
      : `${JSON.stringify(sanitizeDeep(content, 4000), null, 2)}\n`
    fs.writeFileSync(absPath, text, { mode: 0o600 })
    manifest[vpath] = {
      absPath,
      size: Buffer.byteLength(text, 'utf8'),
      summary: sanitizeText(String(summary ?? ''), 240),
    }
    return vpath
  }

  const isPassed = r => r.passed === true || r.status === 'PASS' || r.status === 'PASSED'
  const trialIndex = []
  const byCaseMap = new Map()
  const byModelMap = new Map()
  const byGroupMap = new Map()

  for (let i = 0; i < scopedResults.length; i++) {
    const r = scopedResults[i]
    const model = r.model ?? r.modelKey ?? 'unknown'
    const variant = normalizeVariantKey(r.variant)
    const passed = isPassed(r)
    const caseTitle = caseTitleMap.get(r.caseId) ?? r.caseId
    const diag = r.trialId ? analytics.trialDiagnostics?.[r.trialId] : null
    const cell = r.trialId ? analytics.heatmap?.cells?.find(c => c.trialId === r.trialId) : null

    let commands = []
    let actions = []
    let finalSnippet = ''
    let stepTimeline = []
    if (r.trialId) {
      try {
        const ev = loadTrialEvidence(runDir, r.trialId, r)
        commands = (ev.insights?.commandsBreakdown ?? []).slice(0, 15)
        stepTimeline = (ev.insights?.stepTimeline ?? []).slice(0, 40)
        actions = (ev.insights?.storyline ?? []).slice(0, 40).map(s => ({
          step: s.step,
          tool: s.tool,
          title: sanitize(s.title, 160),
          summary: sanitize(s.summary, 280),
          durationMs: s.durationMs,
          isError: Boolean(s.isError),
          pending: Boolean(s.pending),
          resultChars: s.resultChars ?? null,
          ...(s.isError && s.resultPreview ? { errorPreview: sanitize(s.resultPreview, 360) } : {}),
        }))
        finalSnippet = sanitize(ev.insights?.finalText ?? '', 1200)
      } catch (err) {
        console.warn('[analysis-index] trial evidence read:', r.trialId, err?.message)
      }
    }

    const trialSlug = safeId(r.trialId ?? `${r.caseId}-${model}-${variant}-${i}`, 'trial')
    const trialVPath = writeVirtual(`trials/${trialSlug}.json`, {
      trialId: r.trialId ?? null,
      caseId: r.caseId,
      caseTitle,
      model,
      variant,
      repeat: r.repeat ?? r.repeatIndex ?? 1,
      passed,
      status: r.status,
      reason: r.reason ?? r.earlyStopReason ?? null,
      primaryCause: r.primaryCause ?? null,
      diagnosis: diag ?? null,
      wallSec: r.wallSec ?? null,
      maxWallSecBudget: caseLimitMap.get(r.caseId) ?? null,
      steps: r.steps ?? 0,
      tools: r.tools ?? 0,
      tokens: r.tokens ?? {},
      costUsd: cell?.costUsd ?? r.costUsd ?? null,
      costCny: cell?.costCny ?? null,
      skills: r.skills ?? r.loadedSkills ?? [],
      assertions: (r.assertions ?? []).map(a => ({ name: a.name, track: a.track, passed: a.passed, evidence: a.evidence })),
      commands,
      stepTimeline,
      actions,
      finalSnippet,
      truncationNote: '单步命令预览≤400字符、普通结果≤320字符、错误≤600字符，超出部分已截断。',
    }, `${caseTitle} | ${model} (${variant}) | ${passed ? 'PASS' : r.status}`)

    const brief = {
      trialId: r.trialId ?? null,
      file: trialVPath,
      caseId: r.caseId,
      caseTitle,
      model,
      variant,
      repeat: r.repeat ?? r.repeatIndex ?? 1,
      passed,
      status: r.status,
      wallSec: r.wallSec ?? null,
      steps: r.steps ?? 0,
      tokensTotal: r.tokens?.total ?? 0,
      costUsd: cell?.costUsd ?? r.costUsd ?? null,
      costCny: cell?.costCny ?? null,
      diagnosisCode: diag?.code ?? null,
      topCommands: commands.slice(0, 5).map(c => c.program),
    }
    trialIndex.push(brief)

    if (!byCaseMap.has(r.caseId)) byCaseMap.set(r.caseId, { caseId: r.caseId, caseTitle, trials: [] })
    byCaseMap.get(r.caseId).trials.push(brief)

    if (!byModelMap.has(model)) byModelMap.set(model, { model, trials: [] })
    byModelMap.get(model).trials.push(brief)

    const gKey = `${r.caseId}::${model}::${variant}`
    if (!byGroupMap.has(gKey)) byGroupMap.set(gKey, { caseId: r.caseId, caseTitle, model, variant, trials: [] })
    byGroupMap.get(gKey).trials.push(brief)
  }

  const caseFiles = []
  for (const [cid, data] of byCaseMap) {
    const passed = data.trials.filter(t => t.passed).length
    const vpath = writeVirtual(`by-case/${safeId(cid, 'case')}.json`, {
      ...data,
      total: data.trials.length,
      passed,
      failed: data.trials.length - passed,
    }, `题目 ${data.caseTitle} (${passed}/${data.trials.length} 通过)`)
    caseFiles.push({ caseId: cid, caseTitle: data.caseTitle, passed, total: data.trials.length, file: vpath })
  }

  const modelFiles = []
  for (const [m, data] of byModelMap) {
    const passed = data.trials.filter(t => t.passed).length
    const vpath = writeVirtual(`by-model/${safeId(m, 'model')}.json`, {
      ...data,
      total: data.trials.length,
      passed,
      failed: data.trials.length - passed,
    }, `模型 ${m} (${passed}/${data.trials.length} 通过)`)
    modelFiles.push({ model: m, passed, total: data.trials.length, file: vpath })
  }

  for (const [gk, data] of byGroupMap) {
    const passed = data.trials.filter(t => t.passed).length
    writeVirtual(`by-group/${safeId(gk, 'group')}.json`, {
      ...data,
      total: data.trials.length,
      passed,
      failed: data.trials.length - passed,
    }, `分组 ${data.caseTitle} × ${data.model} (${data.variant}) ${passed}/${data.trials.length}`)
  }

  writeVirtual('summary.json', {
    runId: run.runId,
    displayName: analytics.displayName,
    mode: run.mode,
    status: run.status,
    scope: normalizedScope,
    scopeKey,
    scopeLabel,
    overview: analytics.overview,
    efficiencyBaseline: analytics.efficiencyBaseline,
    leaderboard: analytics.leaderboard,
    diagnosisBreakdown: analytics.diagnosisBreakdown,
    caseFiles,
    modelFiles,
  }, '当前作用域 9 项指标总览与分类文件索引')

  const ov = analytics.overview
  const failedBriefs = trialIndex.filter(t => !t.passed).slice(0, 16)
  const indexMdLines = [
    `# 评测分析索引：${analytics.displayName ?? run.runId}`,
    `- **分析作用域**：${scopeLabel}（${scopedResults.length}/${allResults.length} 项）`,
    `- **总体结果**：通过 ${ov.passed}/${ov.totalTrials}（通过率 ${(ov.passRate * 100).toFixed(1)}%），失败 ${ov.failed}，早停 ${ov.earlyStopped}，阻塞 ${ov.blocked}`,
    `- **消耗与费用**：总 Token ${ov.totalTokens.total}，均耗时 ${ov.avgWallSec.toFixed(1)}s，预估总费用 ${ov.totalCostUsd !== null ? `$${ov.totalCostUsd.toFixed(4)} (¥${(ov.totalCostCny ?? 0).toFixed(2)})` : '未配置价格'}`,
    '',
    '## 模型排行摘要',
    ...analytics.leaderboard.slice(0, 10).map((r, idx) =>
      `${idx + 1}. **${r.model}** (${r.variant})：通过 ${r.passed}/${r.total} (${(r.passRate * 100).toFixed(0)}%) · 均耗时 ${r.avgWallSec.toFixed(1)}s · 均步数 ${r.avgSteps.toFixed(1)} · Cost/Task ${r.avgCostUsd !== null ? `$${r.avgCostUsd.toFixed(4)}` : '未定价'} · Agent FoM ${r.agentFom ?? '—'}`),
    '',
    '## 按题目索引文件（可用 analysis_read 按需读取）',
    ...caseFiles.slice(0, 20).map(c => `- ${c.caseTitle} (${c.passed}/${c.total}): \`${c.file}\``),
    '',
    '## 按模型索引文件',
    ...modelFiles.slice(0, 15).map(m => `- ${m.model} (${m.passed}/${m.total}): \`${m.file}\``),
    ...(failedBriefs.length ? [
      '',
      '## 失败 / 早停试跑快速入口',
      ...failedBriefs.map(t => `- [${t.status}] ${t.caseTitle} · ${t.model} (${t.variant}) R${t.repeat} · ${t.wallSec ?? '?'}s · \`${t.file}\``),
    ] : []),
    '',
    '## 只读检索说明',
    '- 可调用 `analysis_list` 列出全部虚拟文件，`analysis_read` 读取任意题目/模型/单次试跑完整命令与断言详情，`analysis_search` 按关键字搜索。',
    '- 单步命令预览≤400字符、普通输出≤320字符、错误≤600字符；缺失部分禁止臆测。',
  ]
  const indexMarkdown = sanitize(indexMdLines.join('\n'), 11500)
  writeVirtual('INDEX.md', indexMarkdown, '分析总索引（排行榜、失败入口与目录清单）')

  // Write closed manifest file outside analysis-index/ (only read by trusted dsh-analysis-tools plugin)
  const manifestPath = path.join(destDir, 'analysis-manifest.json')
  fs.writeFileSync(manifestPath, `${JSON.stringify({ runId: run.runId, indexRoot, scopeKey, scopeLabel, files: manifest }, null, 2)}\n`, { mode: 0o600 })
  fs.chmodSync(manifestPath, 0o400)
  chmodTreeReadOnly(indexRoot)

  return {
    indexRoot,
    manifestPath,
    manifest,
    indexMarkdown,
    scope: normalizedScope,
    scopeKey,
    scopeLabel,
    coverage: {
      scopeKind: normalizedScope.kind,
      scopeKey,
      scopeLabel,
      totalInRun: allResults.length,
      matchedInScope: scopedResults.length,
      fileCount: Object.keys(manifest).length,
    },
    cleanup() {
      chmodTreeWritable(indexRoot)
      try { if (fs.existsSync(manifestPath)) fs.chmodSync(manifestPath, 0o600) } catch (err) { console.warn('[eval-analysis-index] chmod manifest:', err?.message) }
      fs.rmSync(indexRoot, { recursive: true, force: true })
      fs.rmSync(manifestPath, { force: true })
    },
  }
}
