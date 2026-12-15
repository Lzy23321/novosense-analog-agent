import React, { useEffect, useMemo, useState } from 'react'
import { Activity, CheckCircle2, ChevronDown, ChevronRight, Clock, Cpu, Layers, Loader2, Sparkles, Terminal, XCircle, Zap } from 'lucide-react'
import { fmtSec, fmtTokens, shortModel, statusInfo, variantLabel } from '../api'
import type { AnalysisScope, LivePlanItem, LiveTrialProgress, RunLiveProgress, TrialRow } from '../types'
import { DualCost } from './DualCost'

function clampPct(value: number, max: number | null | undefined): number {
  if (!max || max <= 0) return 0
  return Math.max(0, Math.min(100, (value / max) * 100))
}

function budgetBarColor(pct: number): string {
  if (pct >= 90) return 'var(--fail-bar)'
  if (pct >= 70) return 'var(--warn-bar)'
  return 'var(--accent)'
}

function trialKey(caseId: string, variant: string, model: string, repeat: number): string {
  return `${caseId}::${String(variant).replace('_', '-')}::${model}::${repeat}`
}

export function LiveProgressCard({
  startedAt,
  live,
  results,
  logTail,
  onOpenTrial,
  onAnalyzeScope,
}: {
  startedAt: string
  live: RunLiveProgress | null | undefined
  results: TrialRow[]
  logTail?: string
  onOpenTrial: (trialId: string) => void
  onAnalyzeScope?: (scope: AnalysisScope) => void
}) {
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [showLog, setShowLog] = useState(false)
  const [groupMode, setGroupMode] = useState<'case' | 'model' | 'flat'>('case')
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'done' | 'failed'>('all')
  const [expandedActiveIdx, setExpandedActiveIdx] = useState<number | null>(0)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  const activeTrials: LiveTrialProgress[] = useMemo(() => {
    if (Array.isArray(live?.activeTrials) && live.activeTrials.length) return live.activeTrials
    return live?.current ? [live.current] : []
  }, [live?.activeTrials, live?.current])

  const total = Math.max(live?.total ?? 0, live?.plan?.length ?? 0, results.length, 1)
  const completed = results.length
  const donePct = Math.min(100, (completed / total) * 100)
  const activeSlicePct = activeTrials.length && completed < total
    ? Math.min(100 - donePct, (activeTrials.length / total) * 100)
    : 0

  const totalElapsedSec = useMemo(() => {
    const startMs = Date.parse(startedAt)
    if (Number.isNaN(startMs)) return 0
    return Math.max(0, (nowMs - startMs) / 1000)
  }, [startedAt, nowMs])

  const resultMap = useMemo(() => {
    const map = new Map<string, TrialRow>()
    for (const r of results) {
      map.set(trialKey(r.caseId, r.variant ?? 'with-skill', r.modelKey ?? r.model ?? '', r.repeatIndex ?? r.repeat ?? 1), r)
    }
    return map
  }, [results])

  const activeMap = useMemo(() => {
    const map = new Map<string, LiveTrialProgress>()
    for (const a of activeTrials) {
      map.set(trialKey(a.caseId, a.variant, a.model, a.repeat), a)
    }
    return map
  }, [activeTrials])

  // Deduplicated live tokens across completed + active trials
  const grandTotalTokens = useMemo(() => {
    let sum = 0
    for (const r of results) sum += Number(r.tokens?.total) || 0
    for (const a of activeTrials) {
      if (resultMap.has(trialKey(a.caseId, a.variant, a.model, a.repeat))) continue
      sum += Number(a.tokens?.total) || 0
    }
    return sum
  }, [results, activeTrials, resultMap])

  const usdToCny = live?.usdToCny ?? 7.2
  const liveCostUsd = useMemo(() => {
    if (live?.liveCostUsd !== undefined) return live.liveCostUsd
    let sum = 0, cnt = 0
    for (const r of results) {
      const c = r.costUsd ?? r.estimatedCostUsd
      if (typeof c === 'number' && Number.isFinite(c)) { sum += c; cnt++ }
    }
    for (const a of activeTrials) {
      if (resultMap.has(trialKey(a.caseId, a.variant, a.model, a.repeat))) continue
      if (typeof a.costUsd === 'number' && Number.isFinite(a.costUsd)) { sum += a.costUsd; cnt++ }
    }
    return cnt > 0 ? sum : null
  }, [live?.liveCostUsd, results, activeTrials, resultMap])

  const liveCostCny = live?.liveCostCny ?? (liveCostUsd !== null ? liveCostUsd * usdToCny : null)
  const costIncompleteNote = live?.pricedCount !== undefined && live?.totalCountForCost && live.pricedCount > 0 && live.pricedCount < live.totalCountForCost
    ? `已计价 ${live.pricedCount}/${live.totalCountForCost}`
    : null

  const passedCount = useMemo(() => results.filter(r => r.passed || String(r.status).toUpperCase() === 'PASSED').length, [results])
  const earlyStopCount = useMemo(() => results.filter(r => String(r.status).toUpperCase() === 'EARLY_STOPPED').length, [results])
  const blockedCount = useMemo(() => results.filter(r => String(r.status).toUpperCase() === 'BLOCKED').length, [results])
  const failedCount = Math.max(0, completed - passedCount - earlyStopCount - blockedCount)

  const planItems: LivePlanItem[] = useMemo(() => {
    if (live?.plan && live.plan.length > 0) return live.plan
    return results.map((r, idx) => ({
      index: idx + 1,
      caseId: r.caseId,
      caseTitle: r.caseId,
      variant: String(r.variant ?? 'with-skill').replace('_', '-'),
      model: r.modelKey ?? r.model ?? '',
      repeat: r.repeatIndex ?? r.repeat ?? 1,
      maxWallSec: null,
      maxTokens: null,
    }))
  }, [live?.plan, results])

  const filteredPlan = useMemo(() => {
    return planItems.filter(item => {
      const k = trialKey(item.caseId, item.variant, item.model, item.repeat)
      const done = resultMap.get(k)
      const act = !done ? activeMap.get(k) : undefined
      if (statusFilter === 'active') return Boolean(act)
      if (statusFilter === 'done') return Boolean(done)
      if (statusFilter === 'failed') return Boolean(done && !(done.passed || String(done.status).toUpperCase() === 'PASSED'))
      return true
    })
  }, [planItems, resultMap, activeMap, statusFilter])

  const groupedPlan = useMemo(() => {
    if (groupMode === 'flat') return []
    const map = new Map<string, {
      key: string
      title: string
      subtitle: string
      scope: AnalysisScope
      items: LivePlanItem[]
      doneCount: number
      passCount: number
      failCount: number
      activeCount: number
      tokensSum: number
    }>()
    for (const item of filteredPlan) {
      const gk = groupMode === 'case' ? item.caseId : `${item.model}::${item.variant}`
      if (!map.has(gk)) {
        map.set(gk, {
          key: gk,
          title: groupMode === 'case' ? (item.caseTitle || item.caseId) : `${shortModel(item.model)} · ${variantLabel(item.variant)}`,
          subtitle: groupMode === 'case' ? item.caseId : item.model,
          scope: groupMode === 'case'
            ? { kind: 'case', caseId: item.caseId }
            : { kind: 'model', model: item.model, variant: item.variant.replace('-', '_') },
          items: [],
          doneCount: 0,
          passCount: 0,
          failCount: 0,
          activeCount: 0,
          tokensSum: 0,
        })
      }
      const g = map.get(gk)!
      g.items.push(item)
      const k = trialKey(item.caseId, item.variant, item.model, item.repeat)
      const done = resultMap.get(k)
      const act = !done ? activeMap.get(k) : undefined
      if (done) {
        g.doneCount++
        if (done.passed || String(done.status).toUpperCase() === 'PASSED') g.passCount++
        else g.failCount++
        g.tokensSum += Number(done.tokens?.total) || 0
      } else if (act) {
        g.activeCount++
        g.tokensSum += Number(act.tokens?.total) || 0
      }
    }
    return [...map.values()]
  }, [filteredPlan, groupMode, resultMap, activeMap])

  const elapsedOf = (a: LiveTrialProgress) => {
    const startMs = Date.parse(a.startedAt)
    if (Number.isNaN(startMs)) return a.elapsedSec ?? 0
    return Math.max(a.elapsedSec ?? 0, (nowMs - startMs) / 1000)
  }

  const concurrency = live?.concurrency ?? 1

  const renderPlanRow = (item: LivePlanItem) => {
    const k = trialKey(item.caseId, item.variant, item.model, item.repeat)
    const done = resultMap.get(k)
    const act = !done ? activeMap.get(k) : undefined
    const tok = done ? (Number(done.tokens?.total) || 0) : act ? (Number(act.tokens?.total) || 0) : 0
    const wall = done ? (done.wallSec ?? (done.durationMs ? done.durationMs / 1000 : 0)) : act ? elapsedOf(act) : null
    const st = done ? statusInfo(done.status, done.passed) : act ? { label: '运行中', tone: 'warn' as const } : { label: '排队中', tone: 'muted' as const }
    return (
      <div
        key={`${item.index}-${k}`}
        className="row-between"
        style={{
          padding: '6px 10px',
          borderRadius: 6,
          border: act ? '1px solid var(--accent)' : '1px solid var(--border-subtle)',
          background: act ? 'var(--accent-soft)' : '#ffffff',
          cursor: done?.trialId ? 'pointer' : 'default',
          fontSize: 12,
          gap: 8,
          flexWrap: 'wrap',
        }}
        onClick={() => { if (done?.trialId) onOpenTrial(done.trialId) }}
      >
        <div className="row" style={{ gap: 7, minWidth: 0, flexWrap: 'wrap' }}>
          {done ? (
            st.tone === 'pass' ? <CheckCircle2 size={13} color="#059669" /> : <XCircle size={13} color="#e11d48" />
          ) : act ? (
            <Loader2 size={13} className="live-spin" color="#2563eb" />
          ) : (
            <span style={{ width: 13, textAlign: 'center', color: 'var(--text-quaternary)' }}>•</span>
          )}
          <span className="num" style={{ color: 'var(--text-tertiary)', fontSize: 11 }}>#{item.index}</span>
          <strong style={{ color: 'var(--text-primary)' }}>
            {groupMode === 'case' ? `${shortModel(item.model)} · ${variantLabel(item.variant)}` : (item.caseTitle || item.caseId)}
          </strong>
          {groupMode === 'flat' && (
            <span style={{ color: 'var(--text-secondary)' }}>{shortModel(item.model)} · {variantLabel(item.variant)}</span>
          )}
          {item.repeat > 1 && <span className="badge badge-muted mono">R{item.repeat}</span>}
          <span className={`badge badge-${st.tone}`}>{st.label}</span>
        </div>
        <div className="row" style={{ gap: 10, color: 'var(--text-secondary)' }}>
          {act?.lastAction && <span style={{ fontSize: 11, color: 'var(--accent)' }}>{act.lastAction}</span>}
          <span className="num">{tok > 0 ? `${fmtTokens(tok)} tok` : '—'}</span>
          <span className="num">{wall !== null ? fmtSec(wall) : '—'}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="card live-card">
      {/* Top Status & Dual-Currency Cost Strip */}
      <div className="live-head">
        <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <span className="live-dot-pulse" aria-hidden="true" />
          <strong style={{ fontSize: 14, color: 'var(--text-primary)' }}>
            {concurrency > 1 ? `正在并行测评（${concurrency} 路并发）` : '正在运行测评'}
          </strong>
          <span className="badge badge-accent num">
            {completed} / {total} 项 ({Math.round(donePct)}%)
          </span>
          {passedCount > 0 && <span className="badge badge-pass num">{passedCount} 通过</span>}
          {failedCount > 0 && <span className="badge badge-fail num">{failedCount} 未通过</span>}
          {earlyStopCount > 0 && <span className="badge badge-warn num">{earlyStopCount} 提前中止</span>}
          {blockedCount > 0 && <span className="badge badge-muted num">{blockedCount} 阻塞</span>}
        </div>
        <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
          <span className="live-metric-pill num" title="已完成试跑 + 当前运行中的实时累计 Token">
            <Cpu size={12} /> 累计 Token <strong>{fmtTokens(grandTotalTokens)}</strong>
          </span>
          <span className="live-metric-pill num" title="本次测评从启动到当前的墙钟耗时">
            <Clock size={12} /> 批次已用 <strong>{fmtSec(totalElapsedSec)}</strong>
          </span>
          <span className="live-metric-pill num" title="按当前模型价目表实时估算的累计 API 费用（美元 & 人民币）">
            累计费用 <DualCost usd={liveCostUsd} cny={liveCostCny} usdToCny={usdToCny} incompleteText={costIncompleteNote} />
          </span>
          {logTail && (
            <button type="button" className="btn btn-xs btn-ghost" onClick={() => setShowLog(v => !v)}>
              <Terminal size={12} /> {showLog ? '收起日志' : '日志'}
            </button>
          )}
        </div>
      </div>

      {/* Main Progress Bar */}
      <div className="live-bar-track" role="progressbar" aria-valuenow={completed} aria-valuemin={0} aria-valuemax={total} aria-label="测评总进度">
        <div className="live-bar-done" style={{ width: `${donePct.toFixed(1)}%` }} />
        {activeSlicePct > 0 && (
          <div className="live-bar-active" style={{ width: `${activeSlicePct.toFixed(1)}%` }} />
        )}
      </div>

      {/* Pinned Active Trials Strip (supports 1 or N concurrent workers!) */}
      {activeTrials.length > 0 ? (
        <div className="stack-sm" style={{ gap: 6 }}>
          <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>
            正在执行中（{activeTrials.length} 项置顶，点击展开步数 / Token / 耗时仪表）
          </div>
          {activeTrials.map((cur, idx) => {
            const expanded = expandedActiveIdx === idx || activeTrials.length === 1
            const curTokens = Number(cur.tokens?.total) || 0
            const curSec = elapsedOf(cur)
            const curTokPct = clampPct(curTokens, cur.maxTokens)
            const curWallPct = clampPct(curSec, cur.maxWallSec)
            const curStepPct = clampPct(cur.steps, cur.maxSteps)
            return (
              <div key={`act-${cur.index}-${idx}`} className="live-current-box" style={{ padding: expanded ? undefined : '8px 12px' }}>
                <div className="live-current-head" style={{ cursor: 'pointer' }} onClick={() => setExpandedActiveIdx(prev => prev === idx ? null : idx)}>
                  <div className="live-current-ident">
                    <Loader2 size={14} className="live-spin" />
                    <span className="badge badge-accent" style={{ fontSize: 11 }}>第 {cur.index}/{total} 项</span>
                    <strong className="live-current-title" title={cur.caseId}>{cur.caseTitle}</strong>
                    <span className="badge badge-muted" style={{ fontSize: 11 }}>{variantLabel(cur.variant)}</span>
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>{shortModel(cur.model)}</span>
                    {cur.repeat > 1 && <span className="badge badge-muted" style={{ fontSize: 10.5 }}>R{cur.repeat}</span>}
                  </div>
                  <div className="live-current-action">
                    <Activity size={12} />
                    <span>{cur.lastAction || '正在执行…'}</span>
                    <span className="num" style={{ color: 'var(--text-secondary)' }}>{fmtSec(curSec)} · {fmtTokens(curTokens)}</span>
                  </div>
                </div>
                {expanded && (
                  <div className="live-gauges" style={{ marginTop: 10 }}>
                    <div className="live-gauge">
                      <div className="live-gauge-head">
                        <span><Cpu size={11} /> Token 消耗</span>
                        <span className="num">
                          <strong>{fmtTokens(curTokens)}</strong>
                          {cur.maxTokens ? <span className="live-gauge-cap"> / {fmtTokens(cur.maxTokens)}</span> : null}
                        </span>
                      </div>
                      <div className="live-gauge-bar"><div style={{ width: `${Math.max(curTokPct, curTokens > 0 ? 3 : 0)}%`, background: budgetBarColor(curTokPct) }} /></div>
                    </div>
                    <div className="live-gauge">
                      <div className="live-gauge-head">
                        <span><Clock size={11} /> 已耗时</span>
                        <span className="num">
                          <strong>{fmtSec(curSec)}</strong>
                          {cur.maxWallSec ? <span className="live-gauge-cap"> / {fmtSec(cur.maxWallSec)}</span> : null}
                        </span>
                      </div>
                      <div className="live-gauge-bar"><div style={{ width: `${Math.max(curWallPct, curSec > 0 ? 3 : 0)}%`, background: budgetBarColor(curWallPct) }} /></div>
                    </div>
                    <div className="live-gauge">
                      <div className="live-gauge-head">
                        <span><Layers size={11} /> 轮次与工具</span>
                        <span className="num">
                          <strong>{cur.steps}</strong>{cur.maxSteps ? <span className="live-gauge-cap">/{cur.maxSteps}</span> : null} 步 · {cur.tools} 工具
                        </span>
                      </div>
                      <div className="live-gauge-bar"><div style={{ width: `${Math.max(curStepPct, cur.steps > 0 ? 4 : 0)}%`, background: budgetBarColor(curStepPct) }} /></div>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="live-current-box" style={{ padding: '10px 14px' }}>
          <div className="row" style={{ gap: 8, fontSize: 12.5, color: 'var(--text-secondary)' }}>
            <Loader2 size={14} className="live-spin" />
            <span>{completed >= total ? '所有评测项已执行完毕，正在汇总最终报告…' : '正在准备沙箱环境并启动模型会话…'}</span>
          </div>
        </div>
      )}

      {/* Grouped Queue & Progress List */}
      <div className="live-queue-section">
        <div className="row-between" style={{ marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
              <Zap size={12} style={{ verticalAlign: -2, marginRight: 3 }} /> 进度与 Token 清单 ({filteredPlan.length}/{planItems.length})
            </span>
            {(['case', 'model', 'flat'] as const).map(m => (
              <button key={m} type="button" className={`chip-btn ${groupMode === m ? 'active' : ''}`} style={{ padding: '2px 8px', fontSize: 11 }} onClick={() => setGroupMode(m)}>
                {m === 'case' ? '按题目分组' : m === 'model' ? '按模型分组' : '平铺'}
              </button>
            ))}
          </div>
          <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
            {([
              ['all', '全部'],
              ['active', '运行中'],
              ['done', '已完成'],
              ['failed', '未通过'],
            ] as const).map(([f, label]) => (
              <button key={f} type="button" className={`chip-btn ${statusFilter === f ? 'active' : ''}`} style={{ padding: '2px 8px', fontSize: 11 }} onClick={() => setStatusFilter(f)}>
                {label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ maxHeight: 360, overflowY: 'auto' }} className="stack-sm">
          {groupMode === 'flat' ? (
            filteredPlan.map(renderPlanRow)
          ) : (
            groupedPlan.map(g => {
              const open = expandedGroups[g.key] ?? (g.activeCount > 0 || groupedPlan.length <= 3)
              return (
                <div key={g.key} style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, overflow: 'hidden' }}>
                  <div
                    className="row-between"
                    style={{ padding: '7px 10px', background: 'var(--bg-subtle)', cursor: 'pointer', flexWrap: 'wrap', gap: 6 }}
                    onClick={() => setExpandedGroups(prev => ({ ...prev, [g.key]: !open }))}
                  >
                    <div className="row" style={{ gap: 7, flexWrap: 'wrap' }}>
                      {open ? <ChevronDown size={13} color="#475569" /> : <ChevronRight size={13} color="#475569" />}
                      <strong style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>{g.title}</strong>
                      <span className="badge badge-muted num">{g.doneCount}/{g.items.length} 完成</span>
                      {g.activeCount > 0 && <span className="badge badge-accent num">{g.activeCount} 运行中</span>}
                      {g.passCount > 0 && <span className="badge badge-pass num">{g.passCount} 通过</span>}
                      {g.failCount > 0 && <span className="badge badge-fail num">{g.failCount} 未通过</span>}
                    </div>
                    <div className="row" style={{ gap: 8, fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      <span className="num">{fmtTokens(g.tokensSum)} tok</span>
                      {g.doneCount > 0 && onAnalyzeScope && (
                        <button
                          type="button"
                          className="btn btn-xs"
                          style={{ borderColor: 'rgba(124,58,237,0.3)', color: '#6d28d9', background: '#ffffff' }}
                          onClick={e => { e.stopPropagation(); onAnalyzeScope(g.scope) }}
                        >
                          <Sparkles size={10} /> AI 分析此组
                        </button>
                      )}
                    </div>
                  </div>
                  {open && (
                    <div className="stack-sm" style={{ padding: '6px 8px', background: '#ffffff', gap: 4 }}>
                      {g.items.map(renderPlanRow)}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>

      {showLog && logTail && (
        <pre className="live-log-pre mono">{logTail}</pre>
      )}
    </div>
  )
}
