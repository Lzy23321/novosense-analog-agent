import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { listSessionAudits } from './eval-audit.mjs'
import { loadTrialEvidence, summarizeRunAnalytics } from './eval-insights.mjs'

const VALID_ID = /^[\w][\w.-]{0,127}$/
const SECRET_RE = /(?:api[_-]?key|authorization|bearer\s+|sk-[\w-]{8,}|password|secret)[^\n]*/gi

function scrub(text) {
  return typeof text === 'string' ? text.replace(SECRET_RE, '[REDACTED]') : ''
}

function writeAtomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true })
  }
}

function readIndex(publishedDir) {
  const indexPath = path.join(publishedDir, 'index.json')
  if (!fs.existsSync(indexPath)) return { schemaVersion: 1, releases: [] }
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    return { schemaVersion: 1, releases: Array.isArray(parsed?.releases) ? parsed.releases : [] }
  } catch (err) {
    console.warn('[eval-releases] unreadable index.json:', err?.message)
    return { schemaVersion: 1, releases: [] }
  }
}

export function listReleases(publishedDir) {
  const index = readIndex(publishedDir)
  return [...index.releases].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
    return String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? ''))
  })
}

export function readRelease(publishedDir, releaseId) {
  if (!VALID_ID.test(String(releaseId ?? ''))) {
    const err = new Error('无效的发布快照 ID')
    err.status = 400
    throw err
  }
  const file = path.join(publishedDir, `${releaseId}.json`)
  if (!fs.existsSync(file)) {
    const err = new Error('未找到对应的发布快照')
    err.status = 404
    throw err
  }
  const st = fs.lstatSync(file)
  if (st.isSymbolicLink() || !st.isFile()) {
    const err = new Error('非法的发布快照路径')
    err.status = 400
    throw err
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function slugify(text) {
  const base = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const rand = randomBytes(3).toString('hex')
  return base ? `${stamp}-${base}-${rand}` : `release-${stamp}-${rand}`
}

export function publishRelease({
  publishedDir,
  runDir,
  title,
  subtitle = '',
  notes = '',
  tags = [],
  pinned = false,
  auditId = null,
  aiSummary = '',
  casesBank = null,
  pricingConfig = null,
}) {
  const runPath = path.join(runDir, 'run.json')
  if (!fs.existsSync(runPath)) {
    const err = new Error('源评测批次不存在')
    err.status = 404
    throw err
  }
  const cleanTitle = String(title ?? '').trim()
  if (!cleanTitle) {
    const err = new Error('发布标题不能为空')
    err.status = 400
    throw err
  }
  const run = JSON.parse(fs.readFileSync(runPath, 'utf8'))
  const snapshotCasesPath = path.join(runDir, 'cases.snapshot.json')
  let resolvedBank = casesBank
  if (!resolvedBank && fs.existsSync(snapshotCasesPath)) {
    try {
      resolvedBank = JSON.parse(fs.readFileSync(snapshotCasesPath, 'utf8'))
    } catch (err) {
      console.warn('[eval-releases] unreadable cases.snapshot.json:', err?.message)
    }
  }

  const analytics = summarizeRunAnalytics(run, { runDir, casesBank: resolvedBank, pricingConfig })
  let resolvedSummary = scrub(String(aiSummary ?? '').trim())
  if (!resolvedSummary && auditId) {
    const audits = listSessionAudits(runDir)
    const found = audits.find(a => a.auditId === auditId)
    if (found?.markdown) resolvedSummary = scrub(found.markdown)
  }

  const trials = (run.results ?? []).map(row => {
    const ev = row.trialId ? loadTrialEvidence(runDir, row.trialId, row) : null
    const insights = ev?.insights
    return {
      trialId: row.trialId ?? `${row.caseId}__${row.variant ?? 'with_skill'}__r${row.repeat ?? 1}`,
      caseId: row.caseId,
      category: row.category ?? null,
      suite: row.suite ?? null,
      model: row.model ?? row.modelKey ?? 'unknown',
      tier: row.tier ?? row.modelTier ?? 'frontier',
      variant: String(row.variant ?? 'with_skill').replaceAll('-', '_'),
      repeat: row.repeat ?? row.repeatIndex ?? 1,
      status: row.status ?? (row.passed ? 'PASSED' : 'FAILED'),
      passed: row.passed === true || row.status === 'PASS' || row.status === 'PASSED',
      executionPassed: row.executionPassed ?? null,
      outcomePassed: row.outcomePassed ?? null,
      safetyPassed: row.safetyPassed ?? null,
      routingPassed: row.routingPassed ?? null,
      primaryCause: row.primaryCause ?? null,
      reason: row.reason ?? row.earlyStopReason ?? null,
      assertions: (row.assertions ?? []).slice(0, 24),
      tokenStats: insights?.tokenStats ?? null,
      timingStats: insights?.timingStats ?? null,
      skillsLoaded: insights?.skillsLoaded ?? [],
      toolsBreakdown: insights?.toolsBreakdown ?? [],
      commandsBreakdown: insights?.commandsBreakdown ?? [],
      stepTimeline: (insights?.stepTimeline ?? []).slice(0, 80),
      storyline: (insights?.storyline ?? []).slice(0, 80).map(item => ({
        ...item,
        command: item.command ? scrub(item.command).slice(0, 240) : null,
        resultPreview: item.resultPreview ? scrub(item.resultPreview).slice(0, 320) : '',
      })),
      finalText: scrub(insights?.finalText ?? row.finalMessage ?? '').slice(0, 2400),
    }
  })

  const releaseId = slugify(cleanTitle)
  const publishedAt = new Date().toISOString()
  const cleanTags = Array.isArray(tags)
    ? [...new Set(tags.map(t => String(t).trim()).filter(Boolean))].slice(0, 10)
    : []

  const snapshot = {
    schemaVersion: 1,
    releaseId,
    title: cleanTitle,
    subtitle: String(subtitle ?? '').trim(),
    notes: scrub(String(notes ?? '').trim()),
    tags: cleanTags,
    pinned: Boolean(pinned),
    publishedAt,
    sourceRunId: run.runId,
    mode: run.mode,
    pdkProfile: run.pdkProfile ?? 'smic18mmrf',
    sha: run.sha ?? run.gitSha ?? null,
    versions: run.versions ?? null,
    aiSummary: resolvedSummary,
    analytics,
    trials,
  }

  fs.mkdirSync(publishedDir, { recursive: true })
  writeAtomicJson(path.join(publishedDir, `${releaseId}.json`), snapshot)

  const index = readIndex(publishedDir)
  const meta = {
    releaseId,
    title: snapshot.title,
    subtitle: snapshot.subtitle,
    tags: snapshot.tags,
    pinned: snapshot.pinned,
    publishedAt,
    sourceRunId: snapshot.sourceRunId,
    mode: snapshot.mode,
    sha: snapshot.sha,
    modelCount: new Set(analytics.leaderboard.map(l => l.model)).size,
    caseCount: analytics.caseBreakdown.length,
    totalTrials: analytics.overview.totalTrials,
    passRate: analytics.overview.passRate,
    totalTokens: analytics.overview.totalTokens.total,
    avgWallSec: analytics.overview.avgWallSec,
    totalCostUsd: analytics.overview.totalCostUsd,
    hasAiSummary: Boolean(snapshot.aiSummary),
  }
  index.releases = [meta, ...index.releases.filter(r => r.releaseId !== releaseId)]
  writeAtomicJson(path.join(publishedDir, 'index.json'), index)
  return snapshot
}

export function updateRelease(publishedDir, releaseId, patch = {}) {
  const snapshot = readRelease(publishedDir, releaseId)
  if (typeof patch.title === 'string' && patch.title.trim()) snapshot.title = patch.title.trim()
  if (typeof patch.subtitle === 'string') snapshot.subtitle = patch.subtitle.trim()
  if (typeof patch.notes === 'string') snapshot.notes = scrub(patch.notes.trim())
  if (typeof patch.aiSummary === 'string') snapshot.aiSummary = scrub(patch.aiSummary.trim())
  if (typeof patch.pinned === 'boolean') snapshot.pinned = patch.pinned
  if (Array.isArray(patch.tags)) {
    snapshot.tags = [...new Set(patch.tags.map(t => String(t).trim()).filter(Boolean))].slice(0, 10)
  }
  snapshot.updatedAt = new Date().toISOString()
  writeAtomicJson(path.join(publishedDir, `${releaseId}.json`), snapshot)

  const index = readIndex(publishedDir)
  index.releases = index.releases.map(item => item.releaseId !== releaseId ? item : {
    ...item,
    title: snapshot.title,
    subtitle: snapshot.subtitle,
    tags: snapshot.tags,
    pinned: snapshot.pinned,
    hasAiSummary: Boolean(snapshot.aiSummary),
  })
  writeAtomicJson(path.join(publishedDir, 'index.json'), index)
  return snapshot
}

export function deleteRelease(publishedDir, releaseId) {
  readRelease(publishedDir, releaseId)
  const file = path.join(publishedDir, `${releaseId}.json`)
  fs.rmSync(file, { force: true })
  const index = readIndex(publishedDir)
  index.releases = index.releases.filter(item => item.releaseId !== releaseId)
  writeAtomicJson(path.join(publishedDir, 'index.json'), index)
  return { deleted: releaseId }
}

function escapeHtml(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

const fmtPct = v => Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—'
const fmtTok = n => !Number.isFinite(n) ? '0' : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(Math.round(n))

export function exportReleaseHtml(release) {
  const { analytics } = release
  const ov = analytics.overview
  const usdToCny = analytics.efficiencyBaseline?.usdToCny ?? 7.2
  const fmtDual = (usd, cny) => {
    if (usd === null || usd === undefined || !Number.isFinite(usd)) return '未配置价格'
    const c = Number.isFinite(cny) ? cny : usd * usdToCny
    const uStr = usd > 0 && usd < 0.001 ? `${usd.toFixed(5)}` : usd < 0.1 ? `${usd.toFixed(4)}` : `${usd.toFixed(2)}`
    const cStr = c > 0 && c < 0.01 ? `¥${c.toFixed(4)}` : c < 1 ? `¥${c.toFixed(3)}` : `¥${c.toFixed(2)}`
    return `${uStr} (${cStr})`
  }
  const rows = analytics.leaderboard.map((item, idx) => `
    <tr>
      <td class="num">${idx + 1}</td>
      <td><div class="model-name">${escapeHtml(item.model)}</div><div class="sub">${escapeHtml(item.variant)} · ${escapeHtml(item.tier)}</div></td>
      <td class="num strong">${fmtPct(item.passRate)}</td>
      <td><div class="bar-track"><div class="bar-fill" style="width:${(item.passRate * 100).toFixed(1)}%"></div></div></td>
      <td class="num">${item.passed}/${item.total}</td>
      <td class="num">${fmtTok(item.avgTokens)}</td>
      <td class="num">${item.avgWallSec.toFixed(1)}s</td>
      <td class="num">${fmtDual(item.avgCostUsd, item.avgCostCny)}</td>
    </tr>`).join('')

  const tok = ov.totalTokens
  const tokTotal = Math.max(1, tok.total)
  const segs = [
    { label: '新输入', value: tok.input, color: '#D97706' },
    { label: '缓存命中', value: tok.cacheRead, color: '#059669' },
    { label: '缓存写入', value: tok.cacheWrite, color: '#6D28D9' },
    { label: '模型输出', value: tok.output, color: '#0284C7' },
  ]
  const segBar = segs.map(s => `<div style="width:${(s.value / tokTotal * 100).toFixed(2)}%;background:${s.color}" title="${s.label}: ${fmtTok(s.value)}"></div>`).join('')
  const segLegend = segs.map(s => `<span><i style="background:${s.color}"></i>${s.label} <b>${fmtTok(s.value)}</b></span>`).join('')

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(release.title)} · Novosense Analog Benchmark</title>
<style>
  :root { --bg:#fafafa; --card:#fff; --ink:#111827; --muted:#6b7280; --line:#e5e7eb; --accent:#1d4ed8; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; line-height:1.6; }
  .wrap { max-width:1120px; margin:0 auto; padding:36px 24px 64px; }
  .eyebrow { font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:var(--accent); font-weight:600; }
  h1 { margin:8px 0 6px; font-size:30px; letter-spacing:-.02em; }
  .meta { color:var(--muted); font-size:13px; display:flex; flex-wrap:wrap; gap:14px; margin-bottom:24px; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:14px; margin-bottom:24px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px 20px; margin-bottom:18px; }
  .kpi-label { font-size:12px; color:var(--muted); }
  .kpi-val { font-size:26px; font-weight:700; font-variant-numeric:tabular-nums; margin-top:4px; }
  .seg-bar { height:12px; border-radius:999px; overflow:hidden; display:flex; background:#f3f4f6; margin:12px 0; }
  .seg-legend { display:flex; flex-wrap:wrap; gap:16px; font-size:13px; color:var(--muted); }
  .seg-legend i { display:inline-block; width:10px; height:10px; border-radius:3px; margin-right:6px; vertical-align:middle; }
  table { width:100%; border-collapse:collapse; font-size:14px; }
  th { text-align:left; font-size:12px; color:var(--muted); border-bottom:1px solid var(--line); padding:10px 8px; }
  td { border-bottom:1px solid #f3f4f6; padding:12px 8px; }
  .num { text-align:right; font-variant-numeric:tabular-nums; }
  .strong { font-weight:700; color:var(--accent); }
  .model-name { font-weight:600; }
  .sub { font-size:12px; color:var(--muted); }
  .bar-track { width:140px; height:8px; background:#eff6ff; border-radius:999px; overflow:hidden; }
  .bar-fill { height:100%; background:var(--accent); border-radius:999px; }
  pre.summary { white-space:pre-wrap; font-family:inherit; background:#f9fafb; border:1px solid var(--line); border-radius:8px; padding:16px; font-size:14px; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="eyebrow">Novosense Analog Agent · Published Benchmark Snapshot</div>
    <h1>${escapeHtml(release.title)}</h1>
    ${release.subtitle ? `<p style="margin:0 0 12px;color:#374151">${escapeHtml(release.subtitle)}</p>` : ''}
    <div class="meta">
      <span>发布时间：${escapeHtml(release.publishedAt)}</span>
      <span>测试模式：${escapeHtml(release.mode)}</span>
      <span>PDK：${escapeHtml(release.pdkProfile)}</span>
      <span>Commit：${escapeHtml(release.sha ?? 'unknown')}</span>
      <span>源批次：${escapeHtml(release.sourceRunId)}</span>
    </div>
    <div class="kpis">
      <div class="card"><div class="kpi-label">综合通过率</div><div class="kpi-val">${fmtPct(ov.passRate)}</div><div class="sub">${ov.passed}/${ov.totalTrials} 通过</div></div>
      <div class="card"><div class="kpi-label">总 Token 消耗</div><div class="kpi-val">${fmtTok(tok.total)}</div><div class="sub">缓存命中率 ${fmtPct(tok.cacheHitRate)}</div></div>
      <div class="card"><div class="kpi-label">平均单题耗时</div><div class="kpi-val">${ov.avgWallSec.toFixed(1)}s</div><div class="sub">累计 ${ov.totalWallSec.toFixed(0)}s · 平均 ${ov.avgSteps.toFixed(1)} 步</div></div>
      <div class="card"><div class="kpi-label">预估总成本</div><div class="kpi-val">${ov.totalCostUsd === null ? '—' : `$${ov.totalCostUsd.toFixed(4)}`}</div><div class="sub">工具调用 ${ov.totalTools} 次</div></div>
    </div>
    <div class="card">
      <h2 style="margin:0 0 6px;font-size:16px">Token 消耗构成</h2>
      <div class="seg-bar">${segBar}</div>
      <div class="seg-legend">${segLegend}</div>
    </div>
    <div class="card">
      <h2 style="margin:0 0 12px;font-size:16px">模型与配置榜单</h2>
      <table>
        <thead><tr><th class="num">#</th><th>模型 / 变体</th><th class="num">通过率</th><th></th><th class="num">通过/总数</th><th class="num">平均 Token</th><th class="num">平均耗时</th><th class="num">平均费用</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${release.notes ? `<div class="card"><h2 style="margin:0 0 8px;font-size:16px">发布备注</h2><pre class="summary">${escapeHtml(release.notes)}</pre></div>` : ''}
    ${release.aiSummary ? `<div class="card"><h2 style="margin:0 0 8px;font-size:16px">AI 评测总结</h2><pre class="summary">${escapeHtml(release.aiSummary)}</pre></div>` : ''}
  </div>
</body>
</html>`
}
