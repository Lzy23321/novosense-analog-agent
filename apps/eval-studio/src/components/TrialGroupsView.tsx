import React, { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Sparkles } from 'lucide-react'
import { fmtSec, fmtSpeed, fmtTokens, shortModel, statusInfo, variantLabel } from '../api'
import type { AnalysisScope, DiagnosisInfo, TrialRow } from '../types'
import { DualCost } from './DualCost'

type GroupMode = 'case' | 'model' | 'flat'
type StatusFilter = 'all' | 'passed' | 'failed' | 'early_stopped' | 'blocked'

function normVariant(v?: string): string {
  return String(v ?? 'with_skill').replaceAll('-', '_')
}

function classifyTrial(row: TrialRow): 'passed' | 'failed' | 'early_stopped' | 'blocked' {
  const st = String(row.status ?? '').toUpperCase()
  if (st === 'BLOCKED' || row.primaryCause === 'INFRA') return 'blocked'
  if (st === 'EARLY_STOPPED' || Boolean(row.earlyStopReason)) return 'early_stopped'
  if (row.passed === true || st === 'PASS' || st === 'PASSED') return 'passed'
  return 'failed'
}

interface ConvergedSubGroup {
  subKey: string
  caseId: string
  caseTitle: string
  model: string
  variant: string
  rows: TrialRow[]
  passed: number
  failed: number
  earlyStopped: number
  blocked: number
  avgWallSec: number
  avgTokens: number
  totalCostUsd: number | null
}

interface TopGroup {
  groupKey: string
  title: string
  subtitle: string
  scope: AnalysisScope
  rows: TrialRow[]
  subGroups: ConvergedSubGroup[]
  passed: number
  failed: number
  earlyStopped: number
  blocked: number
  avgWallSec: number
  avgTokens: number
}

export function TrialGroupsView({
  rows,
  caseTitleMap,
  diagnostics,
  usdToCny = 7.2,
  onOpenTrial,
  onAnalyzeScope,
  title = '任务明细',
}: {
  rows: TrialRow[]
  caseTitleMap: Map<string, string>
  diagnostics?: Record<string, DiagnosisInfo>
  usdToCny?: number
  onOpenTrial?: (trialId: string) => void
  onAnalyzeScope?: (scope: AnalysisScope) => void
  title?: string
}) {
  const [groupMode, setGroupMode] = useState<GroupMode>('case')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [expandedTop, setExpandedTop] = useState<Record<string, boolean>>({})
  const [expandedSub, setExpandedSub] = useState<Record<string, boolean>>({})

  const counts = useMemo(() => {
    let passed = 0, failed = 0, earlyStopped = 0, blocked = 0
    for (const r of rows) {
      const c = classifyTrial(r)
      if (c === 'passed') passed++
      else if (c === 'blocked') blocked++
      else if (c === 'early_stopped') earlyStopped++
      else failed++
    }
    return { all: rows.length, passed, failed, earlyStopped, blocked }
  }, [rows])

  const filtered = useMemo(() => {
    if (statusFilter === 'all') return rows
    return rows.filter(r => classifyTrial(r) === statusFilter)
  }, [rows, statusFilter])

  const topGroups = useMemo<TopGroup[]>(() => {
    if (groupMode === 'flat') return []
    const map = new Map<string, TrialRow[]>()
    for (const r of filtered) {
      const model = r.model ?? r.modelKey ?? 'unknown'
      const variant = normVariant(r.variant)
      const k = groupMode === 'case' ? r.caseId : `${model}::${variant}`
      const arr = map.get(k) ?? []
      arr.push(r)
      map.set(k, arr)
    }

    const out: TopGroup[] = []
    for (const [groupKey, groupRows] of map) {
      const subMap = new Map<string, TrialRow[]>()
      for (const r of groupRows) {
        const model = r.model ?? r.modelKey ?? 'unknown'
        const variant = normVariant(r.variant)
        const sk = `${r.caseId}::${model}::${variant}`
        const arr = subMap.get(sk) ?? []
        arr.push(r)
        subMap.set(sk, arr)
      }
      const subGroups: ConvergedSubGroup[] = [...subMap.entries()].map(([subKey, sRows]) => {
        const first = sRows[0]
        const model = first.model ?? first.modelKey ?? 'unknown'
        const variant = normVariant(first.variant)
        let passed = 0, failed = 0, earlyStopped = 0, blocked = 0, wallSum = 0, tokSum = 0, costSum = 0, costCnt = 0
        for (const r of sRows) {
          const c = classifyTrial(r)
          if (c === 'passed') passed++
          else if (c === 'blocked') blocked++
          else if (c === 'early_stopped') earlyStopped++
          else failed++
          wallSum += r.wallSec ?? (r.durationMs ? r.durationMs / 1000 : 0)
          tokSum += r.tokens?.total ?? 0
          const cost = r.costUsd ?? r.estimatedCostUsd
          if (typeof cost === 'number' && Number.isFinite(cost)) { costSum += cost; costCnt++ }
        }
        return {
          subKey,
          caseId: first.caseId,
          caseTitle: caseTitleMap.get(first.caseId) ?? first.caseId,
          model,
          variant,
          rows: [...sRows].sort((a, b) => (a.repeat ?? a.repeatIndex ?? 1) - (b.repeat ?? b.repeatIndex ?? 1)),
          passed,
          failed,
          earlyStopped,
          blocked,
          avgWallSec: sRows.length ? wallSum / sRows.length : 0,
          avgTokens: sRows.length ? tokSum / sRows.length : 0,
          totalCostUsd: costCnt > 0 ? costSum : null,
        }
      })

      let passed = 0, failed = 0, earlyStopped = 0, blocked = 0, wallSum = 0, tokSum = 0
      for (const r of groupRows) {
        const c = classifyTrial(r)
        if (c === 'passed') passed++
        else if (c === 'blocked') blocked++
        else if (c === 'early_stopped') earlyStopped++
        else failed++
        wallSum += r.wallSec ?? (r.durationMs ? r.durationMs / 1000 : 0)
        tokSum += r.tokens?.total ?? 0
      }

      const first = groupRows[0]
      const model = first.model ?? first.modelKey ?? 'unknown'
      const variant = normVariant(first.variant)
      out.push({
        groupKey,
        title: groupMode === 'case' ? (caseTitleMap.get(first.caseId) ?? first.caseId) : `${shortModel(model)} · ${variantLabel(variant)}`,
        subtitle: groupMode === 'case' ? first.caseId : model,
        scope: groupMode === 'case'
          ? { kind: 'case', caseId: first.caseId }
          : { kind: 'model', model, variant },
        rows: groupRows,
        subGroups,
        passed,
        failed,
        earlyStopped,
        blocked,
        avgWallSec: groupRows.length ? wallSum / groupRows.length : 0,
        avgTokens: groupRows.length ? tokSum / groupRows.length : 0,
      })
    }
    return out
  }, [filtered, groupMode, caseTitleMap])

  const isTopOpen = (k: string, idx: number) => expandedTop[k] ?? (topGroups.length <= 4 || idx === 0)
  const toggleTop = (k: string, idx: number) => setExpandedTop(prev => ({ ...prev, [k]: !isTopOpen(k, idx) }))
  const toggleSub = (k: string) => setExpandedSub(prev => ({ ...prev, [k]: !prev[k] }))

  const renderTrialLine = (row: TrialRow, idx: number, compact = false) => {
    const st = statusInfo(row.status, row.passed)
    const diag = row.trialId ? diagnostics?.[row.trialId] : null
    const wall = row.wallSec ?? (row.durationMs ? row.durationMs / 1000 : 0)
    const tokTotal = row.tokens?.total ?? 0
    const stepsVal = row.steps ?? 0
    const toolsVal = row.tools ?? row.toolCalls?.length ?? 0
    const speed = row.outputTokPerSec ?? null
    const cost = row.costUsd ?? row.estimatedCostUsd ?? null
    const rep = row.repeat ?? row.repeatIndex ?? 1
    return (
      <div
        key={row.trialId ?? idx}
        className="row-between"
        style={{
          padding: compact ? '6px 10px' : '8px 12px',
          borderRadius: 7,
          background: '#ffffff',
          border: '1px solid var(--border-subtle)',
          cursor: row.trialId && onOpenTrial ? 'pointer' : 'default',
          flexWrap: 'wrap',
          gap: 8,
        }}
        onClick={() => { if (row.trialId && onOpenTrial) onOpenTrial(row.trialId) }}
      >
        <div className="row" style={{ gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
          {compact ? (
            <span className="badge badge-muted mono">第 {rep} 轮</span>
          ) : (
            <>
              <strong style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>{caseTitleMap.get(row.caseId) ?? row.caseId}</strong>
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{shortModel(row.model ?? row.modelKey ?? '')}</span>
              <span className="badge badge-muted">{variantLabel(row.variant ?? 'with_skill')}</span>
              {rep > 1 && <span className="badge badge-muted mono">R{rep}</span>}
            </>
          )}
          <span className={`badge badge-${st.tone}`}>{st.label}</span>
          {diag && diag.code !== 'OK' && (
            <span className={`badge badge-${diag.tone}`} title={diag.summary}>{diag.label}</span>
          )}
        </div>
        <div className="row" style={{ gap: 12, fontSize: 12, color: 'var(--text-secondary)' }}>
          <span className="num">{fmtTokens(tokTotal)} tok</span>
          <span className="num">{fmtSec(wall)}</span>
          <span className="num">{stepsVal} 步 / {toolsVal} 工具</span>
          {speed ? <span className="num">{fmtSpeed(speed)}</span> : null}
          {cost !== null && <DualCost usd={cost} usdToCny={usdToCny} />}
          {row.trialId && onAnalyzeScope && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title="让 AI 仅分析这一次试跑"
              onClick={e => { e.stopPropagation(); onAnalyzeScope({ kind: 'trial', trialId: row.trialId! }) }}
            >
              <Sparkles size={11} />
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="card">
      <div className="row-between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <h3 className="card-title">{title} ({filtered.length}/{rows.length})</h3>
          <div className="row" style={{ gap: 4 }}>
            {([
              ['case', '按题目分组'],
              ['model', '按模型分组'],
              ['flat', '平铺视图'],
            ] as const).map(([m, label]) => (
              <button key={m} type="button" className={`chip-btn ${groupMode === m ? 'active' : ''}`} onClick={() => setGroupMode(m)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
          {([
            ['all', `全部 (${counts.all})`],
            ['passed', `通过 (${counts.passed})`],
            ['failed', `失败 (${counts.failed})`],
            ['early_stopped', `早停 (${counts.earlyStopped})`],
            ...(counts.blocked > 0 ? [['blocked', `环境阻塞 (${counts.blocked})`]] : []),
          ] as Array<[StatusFilter, string]>).map(([st, label]) => (
            <button key={st} type="button" className={`chip-btn ${statusFilter === st ? 'active' : ''}`} style={{ fontSize: 11 }} onClick={() => setStatusFilter(st)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state" style={{ padding: 24 }}>当前筛选条件下没有试跑记录</div>
      ) : groupMode === 'flat' ? (
        <div className="stack-sm">
          {filtered.map((r, i) => renderTrialLine(r, i, false))}
        </div>
      ) : (
        <div className="stack-sm" style={{ gap: 10 }}>
          {topGroups.map((g, gIdx) => {
            const open = isTopOpen(g.groupKey, gIdx)
            const eligible = Math.max(1, g.rows.length - g.blocked)
            const tone = g.passed === eligible ? 'pass' : g.passed === 0 ? 'fail' : 'warn'
            return (
              <div key={g.groupKey} style={{ border: '1px solid var(--border-default)', borderRadius: 9, overflow: 'hidden' }}>
                <div
                  className="row-between"
                  style={{ padding: '9px 12px', background: 'var(--bg-subtle)', cursor: 'pointer', flexWrap: 'wrap', gap: 8 }}
                  onClick={() => toggleTop(g.groupKey, gIdx)}
                >
                  <div className="row" style={{ gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                    {open ? <ChevronDown size={15} color="#475569" /> : <ChevronRight size={15} color="#475569" />}
                    <strong style={{ fontSize: 13.5, color: 'var(--text-primary)' }}>{g.title}</strong>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{g.subtitle}</span>
                    <span className={`badge badge-${tone} num`}>{g.passed}/{g.rows.length} 通过</span>
                    {g.earlyStopped > 0 && <span className="badge badge-warn num">{g.earlyStopped} 早停</span>}
                    {g.blocked > 0 && <span className="badge badge-muted num">{g.blocked} 阻塞</span>}
                  </div>
                  <div className="row" style={{ gap: 10, fontSize: 12, color: 'var(--text-secondary)' }}>
                    <span className="num">均 {fmtSec(g.avgWallSec)} · 均 {fmtTokens(g.avgTokens)} tok</span>
                    {onAnalyzeScope && (
                      <button
                        type="button"
                        className="btn btn-xs"
                        style={{ borderColor: 'rgba(124,58,237,0.35)', color: '#6d28d9', background: 'rgba(124,58,237,0.06)' }}
                        onClick={e => { e.stopPropagation(); onAnalyzeScope(g.scope) }}
                      >
                        <Sparkles size={11} /> AI 分析此组
                      </button>
                    )}
                  </div>
                </div>

                {open && (
                  <div className="stack-sm" style={{ padding: '8px 10px', background: '#ffffff', gap: 6 }}>
                    {g.subGroups.map(sg => {
                      const hasRepeats = sg.rows.length > 1
                      const subOpen = Boolean(expandedSub[sg.subKey])
                      const subTone = sg.passed === sg.rows.length ? 'pass' : sg.passed === 0 ? 'fail' : 'warn'
                      if (!hasRepeats) {
                        const r = sg.rows[0]
                        const st = statusInfo(r.status, r.passed)
                        const diag = r.trialId ? diagnostics?.[r.trialId] : null
                        const wall = r.wallSec ?? (r.durationMs ? r.durationMs / 1000 : 0)
                        const tokTotal = r.tokens?.total ?? 0
                        const cost = r.costUsd ?? r.estimatedCostUsd ?? null
                        return (
                          <div
                            key={sg.subKey}
                            className="row-between"
                            style={{
                              padding: '7px 10px', borderRadius: 7, border: '1px solid var(--border-subtle)',
                              cursor: r.trialId && onOpenTrial ? 'pointer' : 'default', flexWrap: 'wrap', gap: 8,
                            }}
                            onClick={() => { if (r.trialId && onOpenTrial) onOpenTrial(r.trialId) }}
                          >
                            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                              <strong style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>
                                {groupMode === 'case' ? `${shortModel(sg.model)} · ${variantLabel(sg.variant)}` : sg.caseTitle}
                              </strong>
                              <span className={`badge badge-${st.tone}`}>{st.label}</span>
                              {diag && diag.code !== 'OK' && <span className={`badge badge-${diag.tone}`}>{diag.label}</span>}
                            </div>
                            <div className="row" style={{ gap: 10, fontSize: 12, color: 'var(--text-secondary)' }}>
                              <span className="num">{fmtTokens(tokTotal)} tok</span>
                              <span className="num">{fmtSec(wall)}</span>
                              <span className="num">{r.steps ?? 0} 步</span>
                              {cost !== null && <DualCost usd={cost} usdToCny={usdToCny} />}
                              {r.trialId && onAnalyzeScope && (
                                <button
                                  type="button"
                                  className="btn btn-xs btn-ghost"
                                  title="AI 分析此试跑"
                                  onClick={e => { e.stopPropagation(); onAnalyzeScope({ kind: 'trial', trialId: r.trialId! }) }}
                                >
                                  <Sparkles size={11} />
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      }
                      return (
                        <div key={sg.subKey} style={{ border: '1px solid var(--border-subtle)', borderRadius: 7, overflow: 'hidden' }}>
                          <div
                            className="row-between"
                            style={{ padding: '7px 10px', background: '#fafbfc', cursor: 'pointer', flexWrap: 'wrap', gap: 8 }}
                            onClick={() => toggleSub(sg.subKey)}
                          >
                            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                              {subOpen ? <ChevronDown size={13} color="#64748b" /> : <ChevronRight size={13} color="#64748b" />}
                              <strong style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>
                                {groupMode === 'case' ? `${shortModel(sg.model)} · ${variantLabel(sg.variant)}` : sg.caseTitle}
                              </strong>
                              <span className={`badge badge-${subTone} num`}>{sg.passed}/{sg.rows.length} 通过（{sg.rows.length} 轮收敛）</span>
                              {sg.earlyStopped > 0 && <span className="badge badge-warn num">{sg.earlyStopped} 早停</span>}
                            </div>
                            <div className="row" style={{ gap: 10, fontSize: 12, color: 'var(--text-secondary)' }}>
                              <span className="num">均 {fmtSec(sg.avgWallSec)} · 均 {fmtTokens(sg.avgTokens)} tok</span>
                              {sg.totalCostUsd !== null && <DualCost usd={sg.totalCostUsd} usdToCny={usdToCny} />}
                              {onAnalyzeScope && (
                                <button
                                  type="button"
                                  className="btn btn-xs"
                                  style={{ borderColor: 'rgba(124,58,237,0.3)', color: '#6d28d9', background: '#ffffff' }}
                                  onClick={e => {
                                    e.stopPropagation()
                                    onAnalyzeScope({ kind: 'group', caseId: sg.caseId, model: sg.model, variant: sg.variant })
                                  }}
                                >
                                  <Sparkles size={11} /> 分析这 {sg.rows.length} 轮
                                </button>
                              )}
                            </div>
                          </div>
                          {subOpen && (
                            <div className="stack-sm" style={{ padding: '6px 10px', background: '#ffffff', gap: 5 }}>
                              {sg.rows.map((r, ri) => renderTrialLine(r, ri, true))}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
