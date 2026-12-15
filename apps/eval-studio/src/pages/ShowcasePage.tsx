import React, { useEffect, useRef, useState } from 'react'
import {
  Award, Download, ExternalLink, GitCommit, Pin, Sparkles, Trash2, X,
} from 'lucide-react'
import { api, fmtCost, fmtDate, fmtPct, fmtSec, fmtSpeed, fmtTokens, variantLabel } from '../api'
import type { HeatmapCell, ReleaseMeta, ReleaseSnapshot, TrialInsights } from '../types'
import { CaseHeatmapMatrix, ParetoScatterChart, TokenBreakdownBar } from '../components/Charts'
import { LeaderboardTable } from '../components/LeaderboardTable'
import { CaptureToolbar } from '../components/CaptureToolbar'
import { DualCost } from '../components/DualCost'
import { MarkdownView } from '../components/MarkdownView'
import { TraceInsightsPanel } from '../components/TraceInsightsPanel'

const VERDICT_LABEL: Record<string, { text: string; cls: string }> = {
  golden: { text: 'Golden · 强弱模型均提分', cls: 'badge-pass' },
  crutch: { text: 'Crutch · 仅助轻量模型', cls: 'badge-warn' },
  neutral: { text: 'Neutral · 无显著差异', cls: 'badge-muted' },
  regression: { text: 'Regression · 负向退化', cls: 'badge-fail' },
  insufficient_data: { text: '样本不足（需 ≥3 配对）', cls: 'badge-muted' },
}

export function ShowcasePage({
  releases,
  onReloadReleases,
  onGoToRuns,
  notify,
}: {
  releases: ReleaseMeta[]
  onReloadReleases: () => Promise<void>
  onGoToRuns: (runId?: string) => void
  notify: (msg: string, isError?: boolean) => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(releases[0]?.releaseId ?? null)
  const [snapshot, setSnapshot] = useState<ReleaseSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [paretoAxis, setParetoAxis] = useState<'cost' | 'tokens' | 'time'>('cost')
  const [drillTrialId, setDrillTrialId] = useState<string | null>(null)
  const reportRef = useRef<HTMLDivElement | null>(null)
  const paretoRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!selectedId && releases.length) setSelectedId(releases[0].releaseId)
    else if (selectedId && !releases.some(r => r.releaseId === selectedId)) setSelectedId(releases[0]?.releaseId ?? null)
  }, [releases, selectedId])

  useEffect(() => {
    if (!selectedId) { setSnapshot(null); return }
    let cancelled = false
    setLoading(true)
    api.releaseDetail(selectedId)
      .then(data => { if (!cancelled) setSnapshot(data) })
      .catch(err => { if (!cancelled) notify(err.message, true) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [selectedId])

  const handleTogglePin = async () => {
    if (!snapshot) return
    try {
      const updated = await api.updateRelease(snapshot.releaseId, { pinned: !snapshot.pinned })
      setSnapshot(updated)
      await onReloadReleases()
      notify(updated.pinned ? '已置顶该发布榜单' : '已取消置顶')
    } catch (err: any) { notify(err.message, true) }
  }

  const handleDelete = async () => {
    if (!snapshot) return
    if (!window.confirm(`确认撤销并删除固定快照「${snapshot.title}」吗？（原始测评记录不会被删除）`)) return
    try {
      await api.deleteRelease(snapshot.releaseId)
      setSelectedId(null)
      setSnapshot(null)
      await onReloadReleases()
      notify('已删除该发布快照')
    } catch (err: any) { notify(err.message, true) }
  }

  const drillTrial = drillTrialId && snapshot ? snapshot.trials.find(t => t.trialId === drillTrialId) ?? null : null
  const buildDrillInsights = (t: NonNullable<typeof drillTrial>): TrialInsights => ({
    tokenStats: t.tokenStats ?? {
      input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: t.tokens?.total ?? 0,
      cacheHitRate: 0, peakCtx: t.peakCtx ?? 0, costUsd: t.costUsd ?? null,
      composition: [], hasStepTokens: false,
    },
    timingStats: t.timingStats ?? {
      wallSec: t.wallSec ?? 0, wallMs: Math.round((t.wallSec ?? 0) * 1000),
      bootMs: null, firstEventMs: null, toolMs: 0, modelMs: Math.round((t.wallSec ?? 0) * 1000),
      hasTimingSplit: false, outputTokPerSec: t.outputTokPerSec ?? null, totalTokPerSec: null,
      steps: t.steps ?? 0, toolCalls: t.tools ?? 0, errors: 0, totalResultChars: 0, slowestCalls: [],
    },
    diagnosis: t.diagnosis,
    skillsLoaded: t.skillsLoaded ?? [],
    toolsBreakdown: t.toolsBreakdown ?? [],
    commandsBreakdown: t.commandsBreakdown ?? [],
    stepTimeline: t.stepTimeline ?? [],
    storyline: t.storyline ?? [],
    finalText: t.finalText ?? t.finalMessage ?? '',
    artifactsSummary: null,
  })

  if (!releases.length) {
    return (
      <div className="card" style={{ padding: '60px 24px', textAlign: 'center' }}>
        <div style={{ width: 46, height: 46, borderRadius: 11, background: 'var(--accent-soft)', color: 'var(--accent)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 14 }}>
          <Award size={22} />
        </div>
        <h2 style={{ margin: '0 0 8px', fontSize: 19, fontWeight: 600 }}>还没有固定发布的 Benchmark 榜单</h2>
        <p style={{ margin: '0 auto 20px', maxWidth: 520, color: 'var(--text-tertiary)' }}>
          在「测评透视」里选择一次满意的测评结果，点击「发布固定」，快照将存入 Git 仓库（<code className="inline-code">docs/evals/published/</code>），作为正式版本榜单永久展示与导出。
        </p>
        <button type="button" className="btn btn-primary" onClick={() => onGoToRuns()}>
          前往测评透视选择结果发布
        </button>
      </div>
    )
  }

  const ov = snapshot?.analytics.overview

  return (
    <div className="stack">
      <div className="release-strip">
        {releases.map(item => (
          <button
            key={item.releaseId}
            type="button"
            className={`release-pill ${selectedId === item.releaseId ? 'active' : ''}`}
            onClick={() => { setSelectedId(item.releaseId); setDrillTrialId(null) }}
          >
            <div className="row-between" style={{ gap: 8 }}>
              <strong style={{ fontSize: 13, color: 'var(--text-primary)' }}>{item.title}</strong>
              {item.pinned && <Pin size={12} color="#2563eb" />}
            </div>
            <div className="row" style={{ marginTop: 6, gap: 6, fontSize: 11.5, color: 'var(--text-tertiary)' }}>
              <span className="badge badge-pass">{fmtPct(item.passRate)}</span>
              <span>{item.mode}</span>
              <span>· {fmtTokens(item.totalTokens)}</span>
            </div>
          </button>
        ))}
      </div>

      {loading || !snapshot || !ov ? (
        <div className="card empty-state">正在加载发布快照…</div>
      ) : (
        <div className="stack" ref={reportRef}>
          <div className="card" style={{ padding: '24px 26px' }}>
            <div className="row-between" style={{ alignItems: 'flex-start' }}>
              <div>
                
                <h1 className="hero-title">{snapshot.title}</h1>
                {snapshot.subtitle && <p className="hero-desc">{snapshot.subtitle}</p>}
                <div className="row" style={{ marginTop: 12, gap: 10, fontSize: 12, color: 'var(--text-tertiary)' }}>
                  <span className="badge badge-accent">{snapshot.mode}</span>
                  <span className="badge badge-muted">PDK: {snapshot.pdkProfile}</span>
                  {snapshot.sha && <span className="row" style={{ gap: 4 }}><GitCommit size={13} /><span className="mono">{snapshot.sha}</span></span>}
                  <span>发布于 {fmtDate(snapshot.publishedAt)}</span>
                  {snapshot.tags.map(t => <span key={t} className="badge badge-purple">#{t}</span>)}
                </div>
              </div>
              <div className="row" style={{ gap: 7, flexWrap: 'wrap' }} data-capture-ignore="true">
                <CaptureToolbar
                  targetRef={reportRef}
                  title={snapshot.title}
                  subtitle={`${snapshot.mode} · PDK: ${snapshot.pdkProfile}`}
                  fileBaseName={`release-${snapshot.releaseId}`}
                  notify={notify}
                />
                <button type="button" className="btn btn-sm" onClick={() => onGoToRuns(snapshot.sourceRunId)}>
                  <ExternalLink size={13} /> 溯源批次
                </button>
                <button type="button" className="btn btn-sm" onClick={handleTogglePin}>
                  <Pin size={13} /> {snapshot.pinned ? '取消置顶' : '置顶'}
                </button>
                <a className="btn btn-sm btn-primary" href={`/api/releases/${encodeURIComponent(snapshot.releaseId)}/export-html`} download={`${snapshot.releaseId}.html`} style={{ textDecoration: 'none' }}>
                  <Download size={13} /> 导出离线 HTML
                </a>
                <button type="button" className="btn btn-sm btn-danger" onClick={handleDelete}>
                  <Trash2 size={13} />
                </button>
              </div>
            </div>

            <div className="kpi-grid" style={{ marginTop: 20 }}>
              <div className="kpi-card">
                <div className="kpi-label">综合通过率</div>
                <div className="kpi-value" style={{ color: 'var(--accent)' }}>{fmtPct(ov.passRate)}</div>
                <div className="kpi-foot">{ov.passed} / {ov.totalTrials} 通过{ov.earlyStopped ? ` · ${ov.earlyStopped} 早停` : ''}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">输出速度</div>
                <div className="kpi-value">
                  {ov.avgTokPerSec ? <>{ov.avgTokPerSec.toFixed(1)}<span className="kpi-unit">tok/s</span></> : '—'}
                </div>
                <div className="kpi-foot">平均耗时 {fmtSec(ov.avgWallSec)} · 均 {ov.avgSteps.toFixed(1)} 步</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">总 Token 消耗</div>
                <div className="kpi-value">{fmtTokens(ov.totalTokens.total)}</div>
                <div className="kpi-foot">缓存命中率 {fmtPct(ov.totalTokens.cacheHitRate)}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">预估总费用</div>
                <div className="kpi-value" style={{ fontSize: 18 }}><DualCost usd={ov.totalCostUsd} cny={ov.totalCostCny} usdToCny={snapshot.analytics.efficiencyBaseline?.usdToCny} /></div>
                <div className="kpi-foot">{snapshot.analytics.caseBreakdown.length} 题 · {snapshot.analytics.leaderboard.length} 组配置</div>
              </div>
            </div>
          </div>

          <LeaderboardTable
            rows={snapshot.analytics.leaderboard}
            baseline={snapshot.analytics.efficiencyBaseline}
            notify={notify}
          />

          <div className="card">
            <div className="card-header" style={{ marginBottom: 10 }}>
              <h3 className="card-title">效率对比（Artificial Analysis 帕累托视图）</h3>
            </div>
            <ParetoScatterChart points={snapshot.analytics.pareto} xAxis={paretoAxis} onAxisChange={setParetoAxis} />
          </div>

          <div className="grid-2">
            <div className="card">
              <div className="card-header" style={{ marginBottom: 10 }}>
                <h3 className="card-title">Token 消耗结构</h3>
              </div>
              <TokenBreakdownBar tokens={ov.totalTokens} />
            </div>

            <div className="card">
              <div className="card-header" style={{ marginBottom: 10 }}>
                <h3 className="card-title">分类通过率</h3>
              </div>
              {snapshot.analytics.skillDiagnostics.length > 0 && (
                <div className="row" style={{ gap: 8, marginBottom: 12 }}>
                  {snapshot.analytics.skillDiagnostics.map(d => {
                    const v = VERDICT_LABEL[d.verdict] ?? { text: d.verdict, cls: 'badge-muted' }
                    return (
                      <div key={d.skill} className="badge badge-muted" style={{ padding: '4px 9px' }}>
                        <strong>{d.skill}</strong>
                        <span className={`badge ${v.cls}`} style={{ marginLeft: 4 }}>{v.text}</span>
                      </div>
                    )
                  })}
                </div>
              )}
              <div className="stack-sm">
                {snapshot.analytics.categoryBreakdown.map(cat => (
                  <div key={cat.category} className="row-between" style={{ fontSize: 12.5 }}>
                    <span style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{cat.name}</span>
                    <div className="row" style={{ gap: 10 }}>
                      <div className="bar-track" style={{ width: 105 }}>
                        <div className="bar-fill" style={{ width: `${(cat.passRate * 100).toFixed(1)}%`, background: 'var(--pass-bar)' }} />
                      </div>
                      <strong className="num" style={{ width: 46, textAlign: 'right' }}>{fmtPct(cat.passRate)}</strong>
                      <span className="num" style={{ color: 'var(--text-tertiary)', width: 54, textAlign: 'right' }}>{fmtTokens(cat.avgTokens)}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-header" style={{ marginBottom: 10 }}>
              <h3 className="card-title">题目 × 模型 结果矩阵</h3>
            </div>
            <CaseHeatmapMatrix
              models={snapshot.analytics.heatmap.models}
              cases={snapshot.analytics.heatmap.cases}
              cells={snapshot.analytics.heatmap.cells}
              onSelectCell={(cell: HeatmapCell) => { if (cell.trialId) setDrillTrialId(cell.trialId) }}
            />
          </div>

          {drillTrial && (
            <div className="card" style={{ borderColor: 'var(--accent)' }}>
              <div className="row-between" style={{ marginBottom: 14 }}>
                <h3 className="card-title">样本轨迹透视 · {drillTrial.caseId}</h3>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setDrillTrialId(null)}>
                  <X size={15} /> 关闭
                </button>
              </div>
              <TraceInsightsPanel trial={drillTrial} insights={buildDrillInsights(drillTrial)} />
            </div>
          )}

          {(snapshot.notes || snapshot.aiSummary) && (
            <div className="grid-2">
              {snapshot.notes && (
                <div className="card">
                  <div className="card-header"><h3 className="card-title">发布备注</h3></div>
                  <MarkdownView text={snapshot.notes} />
                </div>
              )}
              {snapshot.aiSummary && (
                <div className="card" style={{ gridColumn: snapshot.notes ? undefined : '1 / -1' }}>
                  <div className="card-header"><h3 className="card-title"><Sparkles size={15} color="#6d28d9" /> AI 评测总结纪要</h3></div>
                  <MarkdownView text={snapshot.aiSummary} />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
